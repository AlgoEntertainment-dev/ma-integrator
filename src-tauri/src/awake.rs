//! 0.5.5：マネージャー型・並列の実行中は、PC を眠らせない（OS の公式の方法だけを使う）。
//!
//! - 眠らないのは本体だけ。画面は、いつもどおり消える（画面を点けたままにする指定はしない）
//! - 実行ごとの id で頼み、全部の id が戻ったら、元に戻す
//! - Windows：電源の要求（PowerCreateRequest・PowerSetRequest の PowerRequestSystemRequired）。理由の文が `powercfg /requests` に出る。
//!   アプリが落ちても、OS が、そのプロセスの要求を消す
//! - macOS：`caffeinate -i -w <このアプリのプロセス番号>`（Apple の公式の道具。中で IOPMAssertion を使う）。アプリが落ちると、caffeinate も終わる
//! - Linux：`systemd-inhibit --what=idle:sleep`（ある環境だけ）。アプリが落ちると、待っている tail が終わり、止める要求も消える

use std::collections::HashSet;
use std::sync::Mutex;

/// 画面に出す理由（Windows の `powercfg /requests` に出る）
fn reason() -> String {
    format!("{}：作業者が動いています（実行が終わったら、元に戻します）", maic_core::app::DISPLAY_NAME)
}

#[derive(Default)]
pub struct Awake {
    inner: Mutex<State>,
}

#[derive(Default)]
struct State {
    ids: HashSet<String>,
    held: Option<Held>,
}

impl Awake {
    /// その id で、眠らないように頼む（初めての id のときだけ、OS に頼む）
    pub fn hold(&self, id: &str) -> Result<(), String> {
        let mut state = self.inner.lock().unwrap();
        state.ids.insert(id.to_string());
        if state.held.is_none() {
            state.held = Some(Held::acquire()?);
        }
        Ok(())
    }

    /// その id の頼みを戻す。どの id も残っていなければ、元に戻す
    pub fn release(&self, id: &str) {
        let mut state = self.inner.lock().unwrap();
        state.ids.remove(id);
        if state.ids.is_empty() {
            state.held = None;
        }
    }

    /// 全部を戻す（アプリを終わるとき）
    pub fn release_all(&self) {
        let mut state = self.inner.lock().unwrap();
        state.ids.clear();
        state.held = None;
    }

    #[cfg(test)]
    fn holding(&self) -> bool {
        self.inner.lock().unwrap().held.is_some()
    }
}

// ---- Windows ----

#[cfg(windows)]
struct Held(windows::Win32::Foundation::HANDLE);

// 電源の要求のハンドルは、どのスレッドから戻してもよい
#[cfg(windows)]
unsafe impl Send for Held {}

#[cfg(windows)]
impl Held {
    fn acquire() -> Result<Held, String> {
        use windows::Win32::System::Power::{PowerCreateRequest, PowerRequestSystemRequired, PowerSetRequest};
        use windows::Win32::System::Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0};
        let mut wide: Vec<u16> = reason().encode_utf16().chain(std::iter::once(0)).collect();
        // POWER_REQUEST_CONTEXT_VERSION は 0
        let context = REASON_CONTEXT { Version: 0, Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING, Reason: REASON_CONTEXT_0 { SimpleReasonString: windows::core::PWSTR(wide.as_mut_ptr()) } };
        // 理由の文は、作るときに写される（あとで wide を捨ててよい）
        let handle = unsafe { PowerCreateRequest(&context) }.map_err(|e| format!("awake_failed: {e}"))?;
        if let Err(e) = unsafe { PowerSetRequest(handle, PowerRequestSystemRequired) } {
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(handle);
            }
            return Err(format!("awake_failed: {e}"));
        }
        Ok(Held(handle))
    }
}

#[cfg(windows)]
impl Drop for Held {
    fn drop(&mut self) {
        use windows::Win32::System::Power::{PowerClearRequest, PowerRequestSystemRequired};
        unsafe {
            let _ = PowerClearRequest(self.0, PowerRequestSystemRequired);
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

// ---- macOS・Linux：公式の道具を、子のプロセスとして動かす ----

#[cfg(not(windows))]
struct Held(Option<std::process::Child>);

#[cfg(not(windows))]
impl Held {
    fn acquire() -> Result<Held, String> {
        use std::process::{Command, Stdio};
        let pid = std::process::id().to_string();
        let mut command = if cfg!(target_os = "macos") {
            // -i：本体を眠らせない（画面は消える）。-w：このアプリが終わったら、caffeinate も終わる
            let mut c = Command::new("/usr/bin/caffeinate");
            c.args(["-i", "-w", &pid]);
            c
        } else {
            let mut c = Command::new("systemd-inhibit");
            c.args(["--what=idle:sleep", &format!("--who={}", maic_core::app::DISPLAY_NAME), &format!("--why={}", reason()), "--mode=block", "tail", &format!("--pid={pid}"), "-f", "/dev/null"]);
            c
        };
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        match command.spawn() {
            Ok(child) => Ok(Held(Some(child))),
            // 道具が無い環境（Linux の一部）では、眠らせない仕組みを使えない。実行は止めない
            Err(e) => Err(format!("awake_failed: {e}")),
        }
    }
}

#[cfg(not(windows))]
impl Drop for Held {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 実行ごとに頼み、全部が戻ったら、元に戻す（同じ id を2回頼んでも、1回戻せば戻る）
    #[test]
    fn holds_until_every_run_has_released() {
        let awake = Awake::default();
        // 道具の無い環境（Linux の CI など）では、確かめられない
        if awake.hold("run-1").is_err() {
            return;
        }
        awake.hold("run-2").unwrap();
        awake.hold("run-1").unwrap();
        assert!(awake.holding());
        awake.release("run-1");
        assert!(awake.holding());
        awake.release("run-2");
        assert!(!awake.holding());
        // 頼んでいない id を戻しても、何も起きない
        awake.release("run-3");
        assert!(!awake.holding());
        awake.hold("run-4").unwrap();
        awake.release_all();
        assert!(!awake.holding());
    }
}
