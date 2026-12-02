//! 0.6.17：作業場所の中のターミナル（人のためのもの）。0.6.18：本物の疑似端末にした（ISSUES 350）。
//!
//! - 作業場所と作業用のコピーごとに開ける（タブで複数）。Windows では PowerShell（設定で、pwsh・cmd にも変えられる）。
//! - 0.6.18：疑似端末（Windows は ConPTY、Mac・Linux は OS の疑似端末。どれも portable-pty という同じ部品）でつなぐ。
//!   色・カーソルの移動・画面を使うもの（vim・less・対話で入力を待つもの）・Ctrl+C・窓の大きさの変更が、ふつうのターミナルと同じに動く。
//!   画面の側は xterm.js で、打った文字（Ctrl+C も）を、そのまま疑似端末に送る。
//! - 作業用のコピーで開いたときは、その作業のポート（PORT・MAIC_PORT_BASE など）も渡す。
//! - 人のためのもの：AI には出力を見せない。画面（PC のアプリの窓）だけが読める。「会話に貼る」を押したときだけ、
//!   選んだ部分（か、画面に出ている最後の部分）を、秘密らしき文字を伏せて、入力欄に入れる（送るのは人）。
//! - このアプリのキー・ライセンスの番号・この作業場所の秘密は、渡さない（作業者と同じ決まりで、環境変数を外す）。
//! - 外から操作できる口は作らない（Tauri のコマンドだけ。スマホ・サーバーからは使えない）。
//! - 作業用のコピーを消すとき・アプリを閉じるときに、そのターミナルで動いているものを、子の子まで止める。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::{CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};

use crate::proctree::ProcessTree;

/// 1つのターミナルで覚えておく出力の長さ（越えたら、古いほうから捨てる）。色やカーソルの指示も入るので、0.6.17 より長め
const MAX_BUFFER: usize = 1024 * 1024;
/// 1回の入力の長さ（打った文字と、貼り付け。長い貼り付けは、画面の側で分けて送る）
pub const MAX_INPUT: usize = 64 * 1024;
/// 同時に開けるターミナルの数
const MAX_TERMINALS: usize = 12;
/// 会話に貼るときの長さの上限
pub const MAX_PASTE: usize = 8000;
/// 開いたときの大きさ（画面の側が、すぐに本当の大きさに合わせる）
const START_SIZE: (u16, u16) = (120, 30);

pub const ERR_NOT_FOUND: &str = "terminal_not_found";
pub const ERR_TOO_MANY: &str = "terminal_too_many";
pub const ERR_SHELL: &str = "terminal_shell_not_found";

/// 使えるシェル（Windows：powershell・pwsh・cmd。ほかの OS：bash・zsh・sh）
pub fn shells() -> &'static [&'static str] {
    if cfg!(windows) {
        &["powershell", "pwsh", "cmd"]
    } else {
        &["bash", "zsh", "sh"]
    }
}

pub fn default_shell() -> &'static str {
    shells()[0]
}

/// PowerShell の出力を UTF-8 にする（ほかのプログラムの日本語が化けないように）。起動のときに1回だけ動かす
const PS_UTF8: &str = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Text.UTF8Encoding]::new($false)";

/// シェルの引数。profile が true なら、ふつうのターミナルと同じに、人の自分用の設定
/// （PowerShell のプロファイル・cmd の AutoRun・.bashrc・.zshrc。Mac は、ふつうのターミナルと同じにログインのシェルで .bash_profile・.zprofile も）を読む。
/// false なら、読まない（0.6.18 までと同じ。cmd の AutoRun も読まない）。DECISIONS 0.6.19
pub(crate) fn shell_args(shell: &str, profile: bool, mac: bool) -> Option<Vec<&'static str>> {
    let mut args: Vec<&'static str> = match shell {
        "powershell" | "pwsh" => vec!["-NoLogo", "-NoExit", "-Command", PS_UTF8],
        "cmd" => vec!["/K", "chcp 65001 >nul"],
        "bash" | "zsh" | "sh" => vec!["-i"],
        _ => return None,
    };
    match (shell, profile) {
        ("powershell" | "pwsh", false) => args.insert(1, "-NoProfile"),
        ("cmd", false) => args.insert(0, "/D"),
        // bash は、長い名前の指定を先に書く
        ("bash", false) => {
            args.insert(0, "--norc");
            args.insert(0, "--noprofile");
        }
        ("zsh", false) => args.insert(0, "-f"),
        ("bash" | "zsh" | "sh", true) if mac => args.insert(0, "-l"),
        _ => {}
    }
    Some(args)
}

/// 0.6.35：そのシェルで、1つのプログラムを動かす1行（人が引き継ぐときに、ターミナルに打ち込む）。
/// どの言葉も、シェルの記号として読まれないように囲む。囲んでも危ない文字（cmd の " と %・改行）があれば、断る
pub fn command_line(shell: &str, words: &[String]) -> Result<String, String> {
    if words.is_empty() || words.iter().any(|w| w.is_empty() || w.contains(['\r', '\n', '\0'])) {
        return Err("terminal_bad_command".into());
    }
    match shell {
        "powershell" | "pwsh" => Ok(format!("& {}", words.iter().map(|w| format!("'{}'", w.replace('\'', "''"))).collect::<Vec<_>>().join(" "))),
        "cmd" => {
            if words.iter().any(|w| w.contains(['"', '%'])) {
                return Err("terminal_bad_command".into());
            }
            Ok(words.iter().map(|w| format!("\"{w}\"")).collect::<Vec<_>>().join(" "))
        }
        "bash" | "zsh" | "sh" => Ok(words.iter().map(|w| format!("'{}'", w.replace('\'', "'\\''"))).collect::<Vec<_>>().join(" ")),
        _ => Err(ERR_SHELL.into()),
    }
}

/// シェルの起動のしかた（プログラムと引数）
fn shell_command(shell: &str, profile: bool) -> Result<(PathBuf, Vec<String>), String> {
    let args = shell_args(shell, profile, cfg!(target_os = "macos")).ok_or(ERR_SHELL)?;
    let (program, mut prefix) = crate::agents::resolve_program(shell).ok_or(ERR_SHELL)?;
    prefix.extend(args.iter().map(|a| a.to_string()));
    Ok((program, prefix))
}

/// 画面に出す、ターミナルの様子
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TermView {
    pub id: String,
    pub conv_id: String,
    pub title: String,
    /// 開いた場所（作業場所か、作業用のコピー）
    pub dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub shell: String,
    /// 0.6.19：人の自分用の設定（プロファイル・.bashrc など）を読んで起動したか
    #[serde(default = "yes")]
    pub load_profile: bool,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ports: Option<crate::ports::PortRange>,
}

fn yes() -> bool {
    true
}

/// 読んだ出力（from からあと。next を次の from に使う）。text は、疑似端末の出力そのまま（色・カーソルの指示を含む）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TermOutput {
    pub text: String,
    pub next: u64,
    pub running: bool,
    /// 古いものを捨てたので、from から先の一部が無い
    pub truncated: bool,
}

struct Live {
    master: Box<dyn MasterPty + Send>,
    writer: Option<Box<dyn Write + Send>>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    tree: Option<ProcessTree>,
}

struct Term {
    view: Mutex<TermView>,
    env: Vec<(String, String)>,
    buf: Mutex<(String, u64)>,
    live: Mutex<Option<Live>>,
    /// いまの大きさ（列・行）。開き直すときにも使う
    size: Mutex<(u16, u16)>,
    /// 開き直した回数（古い読み手の出力を、捨てるため）
    generation: AtomicU64,
}

impl Term {
    fn push(&self, text: &str) {
        let mut guard = self.buf.lock().unwrap();
        let (buf, start) = &mut *guard;
        buf.push_str(text);
        if buf.len() > MAX_BUFFER {
            let mut cut = buf.len() - MAX_BUFFER;
            // 行の始まりで切る（色やカーソルの指示の途中で切らないように）。近くに無ければ、文字の境目で
            if let Some(nl) = buf[cut..].find('\n').filter(|nl| *nl < 4096) {
                cut += nl + 1;
            }
            while !buf.is_char_boundary(cut) {
                cut += 1;
            }
            buf.drain(..cut);
            *start += cut as u64;
        }
    }

    /// シェルが終わったか（疑似端末は、シェルが終わっても読み口が閉じないことがあるので、ここで見る）
    fn check_exit(&self) {
        let mut live = self.live.lock().unwrap();
        let exited = live.as_mut().is_some_and(|l| matches!(l.child.try_wait(), Ok(Some(_))));
        if exited {
            let mut view = self.view.lock().unwrap();
            if view.running {
                view.running = false;
                drop(view);
                drop(live);
                self.push("\r\n\u{1b}[0m（シェルが終わりました）\r\n");
            }
        }
    }

    fn kill(&self) {
        let taken = self.live.lock().unwrap().take();
        if let Some(mut live) = taken {
            drop(live.writer.take());
            if let Some(tree) = live.tree.take() {
                tree.kill();
            }
            let _ = live.child.kill();
            // 疑似端末を閉じるのは、読み手が残りを読み終えるまで待つことがあるので、別のスレッドで（画面を止めない）
            std::thread::spawn(move || {
                let _ = live.child.wait();
                drop(live.master);
            });
        }
        self.view.lock().unwrap().running = false;
    }
}

#[derive(Default)]
pub struct Terminals {
    terms: Mutex<HashMap<String, Arc<Term>>>,
    next: AtomicU64,
}

/// 開くときの頼み
pub struct OpenSpec<'a> {
    pub conv_id: &'a str,
    pub dir: &'a Path,
    pub run_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub title: String,
    pub shell: &'a str,
    /// 人の自分用の設定を読むか（設定。既定は読む）
    pub load_profile: bool,
    pub env: Vec<(String, String)>,
    pub ports: Option<crate::ports::PortRange>,
}

impl Terminals {
    pub fn open(&self, spec: OpenSpec<'_>) -> Result<TermView, String> {
        if self.terms.lock().unwrap().len() >= MAX_TERMINALS {
            return Err(ERR_TOO_MANY.into());
        }
        if !shells().contains(&spec.shell) {
            return Err(ERR_SHELL.into());
        }
        let id = format!("term{}", self.next.fetch_add(1, Ordering::SeqCst) + 1);
        let view = TermView {
            id: id.clone(),
            conv_id: spec.conv_id.to_string(),
            title: spec.title,
            dir: spec.dir.to_string_lossy().into_owned(),
            run_id: spec.run_id.map(str::to_string),
            task_id: spec.task_id.map(str::to_string),
            shell: spec.shell.to_string(),
            load_profile: spec.load_profile,
            running: false,
            ports: spec.ports,
        };
        let term = Arc::new(Term { view: Mutex::new(view), env: spec.env, buf: Mutex::new((String::new(), 0)), live: Mutex::new(None), size: Mutex::new(START_SIZE), generation: AtomicU64::new(0) });
        start(&term)?;
        self.terms.lock().unwrap().insert(id, term.clone());
        let view = term.view.lock().unwrap().clone();
        Ok(view)
    }

    pub fn list(&self, conv_id: &str) -> Vec<TermView> {
        let terms: Vec<Arc<Term>> = self.terms.lock().unwrap().values().cloned().collect();
        let mut out: Vec<TermView> = terms
            .iter()
            .filter(|t| t.view.lock().unwrap().conv_id == conv_id)
            .map(|t| {
                t.check_exit();
                t.view.lock().unwrap().clone()
            })
            .collect();
        out.sort_by_key(|v| v.id.trim_start_matches("term").parse::<u64>().unwrap_or_default());
        out
    }

    fn get(&self, id: &str) -> Result<Arc<Term>, String> {
        self.terms.lock().unwrap().get(id).cloned().ok_or_else(|| ERR_NOT_FOUND.to_string())
    }

    pub fn read(&self, id: &str, from: u64) -> Result<TermOutput, String> {
        let term = self.get(id)?;
        term.check_exit();
        let running = term.view.lock().unwrap().running;
        let guard = term.buf.lock().unwrap();
        let (buf, start) = &*guard;
        let end = start + buf.len() as u64;
        let truncated = from < *start;
        let mut at = from.clamp(*start, end) - start;
        while !buf.is_char_boundary(at as usize) {
            at += 1;
        }
        Ok(TermOutput { text: buf[at as usize..].to_string(), next: end, running, truncated })
    }

    /// 打った文字を、そのまま疑似端末に送る（Enter は「\r」、Ctrl+C は「\x03」。画面の xterm.js が作る）
    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        if data.len() > MAX_INPUT {
            return Err("terminal_input_too_long".into());
        }
        let term = self.get(id)?;
        let mut live = term.live.lock().unwrap();
        let writer = live.as_mut().and_then(|l| l.writer.as_mut()).ok_or(ERR_NOT_FOUND)?;
        writer.write_all(data.as_bytes()).and_then(|_| writer.flush()).map_err(|e| format!("terminal_write: {e}"))
    }

    /// 窓の大きさ（列・行）を変える。中で動いているもの（vim など）に伝わる
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let term = self.get(id)?;
        let size = (cols.clamp(10, 1000), rows.clamp(2, 500));
        *term.size.lock().unwrap() = size;
        let live = term.live.lock().unwrap();
        let live = live.as_ref().ok_or(ERR_NOT_FOUND)?;
        live.master.resize(PtySize { cols: size.0, rows: size.1, pixel_width: 0, pixel_height: 0 }).map_err(|e| format!("terminal_resize: {e}"))
    }

    /// 動いているものを止めて、同じ場所で開き直す（Ctrl+C で止まらないとき）
    pub fn interrupt(&self, id: &str) -> Result<TermView, String> {
        let term = self.get(id)?;
        term.kill();
        // 画面を使うもの（vim など）の途中で止めたときのために、ふつうの画面に戻して、消す
        // （新しいシェルは、画面の1行1列から描くので、残すと上書きされて混ざる。「開き直しました」は、画面の欄の下に出す）
        term.push("\u{1b}[?1049l\u{1b}[0m\u{1b}[2J\u{1b}[3J\u{1b}[H");
        start(&term)?;
        let view = term.view.lock().unwrap().clone();
        Ok(view)
    }

    pub fn close(&self, id: &str) -> Result<(), String> {
        let term = self.terms.lock().unwrap().remove(id).ok_or(ERR_NOT_FOUND)?;
        term.kill();
        Ok(())
    }

    /// その実行（task があれば、その作業）の作業用のコピーで開いたものを、止めて閉じる
    pub fn stop_run(&self, run_id: &str, task_id: Option<&str>) {
        let ids: Vec<String> = self
            .terms
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, t)| {
                let v = t.view.lock().unwrap();
                v.run_id.as_deref() == Some(run_id) && task_id.is_none_or(|task| v.task_id.as_deref() == Some(task))
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            let _ = self.close(&id);
        }
    }

    /// その会話のものを、全部止めて閉じる（会話を消したとき）
    pub fn stop_conv(&self, conv_id: &str) {
        let ids: Vec<String> = self.terms.lock().unwrap().iter().filter(|(_, t)| t.view.lock().unwrap().conv_id == conv_id).map(|(id, _)| id.clone()).collect();
        for id in ids {
            let _ = self.close(&id);
        }
    }

    /// 全部止める（アプリを閉じるとき）
    pub fn stop_all(&self) {
        let all: Vec<Arc<Term>> = self.terms.lock().unwrap().drain().map(|(_, t)| t).collect();
        for term in all {
            term.kill();
        }
    }

    /// 会話に貼る文：選んだ部分（画面の側が、選んだ部分か、画面に出ている最後の部分を渡す）。
    /// 渡されなければ、覚えている出力の最後の lines 行。どちらも、色などの指示を外して、秘密らしき文字は伏せる
    pub fn paste_text(&self, id: &str, selected: Option<&str>, lines: usize) -> Result<String, String> {
        let text = match selected.filter(|s| !s.trim().is_empty()) {
            Some(s) => {
                let _ = self.get(id)?;
                s.to_string()
            }
            None => {
                let term = self.get(id)?;
                let guard = term.buf.lock().unwrap();
                let plain = plain_text(&guard.0);
                let all: Vec<&str> = plain.lines().collect();
                all[all.len().saturating_sub(lines.clamp(1, 400))..].join("\n")
            }
        };
        let text = crate::agents::redact_secrets(&plain_text(&text));
        let tail: String = text.chars().rev().take(MAX_PASTE).collect::<Vec<_>>().into_iter().rev().collect();
        Ok(tail)
    }
}

/// 疑似端末の出力から、色・カーソルなどの指示を外した文（会話に貼るとき）。行の中の「\r」は、そのあとの文で上書きされたとみる
pub fn plain_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut line = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                // CSI：ESC [ … 終わりの文字（@ から ~）
                Some('[') => {
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                // OSC など：ESC ] … BEL か ESC \
                Some(']') | Some('P') | Some('_') | Some('^') => {
                    while let Some(next) = chars.next() {
                        if next == '\u{7}' {
                            break;
                        }
                        if next == '\u{1b}' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                // 文字の組の指定（ESC ( B など）は、もう1文字
                Some('(') | Some(')') | Some('*') | Some('+') => {
                    chars.next();
                }
                _ => {}
            },
            '\n' => {
                out.push_str(line.trim_end());
                out.push('\n');
                line.clear();
            }
            '\r' => {
                // 「\r\n」は改行。それ以外の「\r」は、行の頭に戻って上書き
                if chars.peek() != Some(&'\n') {
                    line.clear();
                }
            }
            '\t' => line.push('\t'),
            c if c.is_control() => {}
            c => line.push(c),
        }
    }
    out.push_str(line.trim_end());
    out
}

/// 届いた分のうち、UTF-8 として読めるところを文にする（途中で切れた文字は、次に回す）
fn take_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => {
                out.push_str(s);
                pending.clear();
                return out;
            }
            Err(e) => {
                let good = e.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[..good]).unwrap_or_default());
                match e.error_len() {
                    // 文字の途中で切れている：残りは次に
                    None => {
                        pending.drain(..good);
                        return out;
                    }
                    // 読めないバイト：置き換えて、先へ
                    Some(bad) => {
                        out.push('\u{fffd}');
                        pending.drain(..good + bad);
                    }
                }
            }
        }
    }
}

/// カーソルの位置を聞く指示
const DSR: &str = "\u{1b}[6n";

/// ConPTY の始めの問いに答える（起動の直後は、まだ書き口を置いていないことがあるので、少し待つ）
fn answer_dsr(term: &Arc<Term>) {
    for _ in 0..50 {
        {
            let mut live = term.live.lock().unwrap();
            if let Some(writer) = live.as_mut().and_then(|l| l.writer.as_mut()) {
                let _ = writer.write_all(b"\x1b[1;1R").and_then(|_| writer.flush());
                return;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
}

/// Windows：このアプリが「Ctrl+C を無視する」印を持っていると、子（シェル）に受け継がれて、Ctrl+C で止められない
/// （0.6.18 の試しで、Start-Sleep が止まらなかった）。起動の前に1回だけ外す。このアプリは窓のアプリで、コンソールを持たないので、ほかに影響しない
fn allow_ctrl_c() {
    #[cfg(windows)]
    {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| unsafe {
            let _ = windows::Win32::System::Console::SetConsoleCtrlHandler(None, false);
        });
    }
}

/// シェルを疑似端末で起動して、出力を読み始める
fn start(term: &Arc<Term>) -> Result<(), String> {
    let (dir, shell, profile) = {
        let v = term.view.lock().unwrap();
        (PathBuf::from(&v.dir), v.shell.clone(), v.load_profile)
    };
    let (program, args) = shell_command(&shell, profile)?;
    let (cols, rows) = *term.size.lock().unwrap();
    let pty = portable_pty::native_pty_system();
    let pair = pty.openpty(PtySize { cols, rows, pixel_width: 0, pixel_height: 0 }).map_err(|e| format!("terminal_spawn_failed: {e}"))?;
    let mut command = CommandBuilder::new(&program);
    command.args(&args);
    command.cwd(&dir);
    // このアプリのキー・ライセンスの番号・ログインを切り替える環境変数・秘密らしい名前は、渡さない（作業者と同じ決まり）
    let (removed, set) = crate::agents::env_changes(&term.env);
    for name in removed {
        command.env_remove(name);
    }
    for (name, value) in set {
        command.env(name, value);
    }
    // sh は、対話のときに ENV の台本を読む。読まない設定のときは、渡さない
    if !profile && shell == "sh" {
        command.env_remove("ENV");
    }
    // 色を使ってよい印（Mac・Linux。Windows の ConPTY は、TERM を見ない）
    if !cfg!(windows) {
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
    }
    allow_ctrl_c();
    let child = pair.slave.spawn_command(command).map_err(|e| format!("terminal_spawn_failed: {e}"))?;
    drop(pair.slave);
    #[cfg(windows)]
    let tree = child.as_raw_handle().and_then(|h| ProcessTree::attach_handle(h).ok());
    #[cfg(unix)]
    let tree = child.process_id().map(|pid| ProcessTree::from_group(pid as i32));
    #[cfg(not(any(windows, unix)))]
    let tree = None;
    let mut reader = pair.master.try_clone_reader().map_err(|e| format!("terminal_spawn_failed: {e}"))?;
    let writer = pair.master.take_writer().map_err(|e| format!("terminal_spawn_failed: {e}"))?;
    let generation = term.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let reading = term.clone();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 16 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        // Windows の ConPTY は、始めに「カーソルの位置は？」（ESC[6n）と聞き、答えるまで何も出さない。
        // 開いたばかりの画面なので、その1回だけは、ここで「1行1列」と答えて、出力からも外す
        // （画面の xterm.js に任せると、欄を開いていないあいだ止まったままになり、開き直すたびに、古い問いにまた答えてしまう）
        let mut handshake = cfg!(windows);
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    // 開き直したあとの古い読み手は、読み続けて（疑似端末を閉じられるように）、捨てる
                    if reading.generation.load(Ordering::SeqCst) != generation {
                        continue;
                    }
                    pending.extend_from_slice(&chunk[..n]);
                    let mut text = take_utf8(&mut pending);
                    if handshake {
                        if let Some(at) = text.find(DSR) {
                            handshake = false;
                            text.replace_range(at..at + DSR.len(), "");
                            answer_dsr(&reading);
                        } else if plain_text(&text).trim() != "" {
                            handshake = false;
                        }
                    }
                    if !text.is_empty() {
                        reading.push(&text);
                    }
                }
            }
        }
        if reading.generation.load(Ordering::SeqCst) == generation {
            reading.view.lock().unwrap().running = false;
        }
    });
    *term.live.lock().unwrap() = Some(Live { master: pair.master, writer: Some(writer), child, tree });
    term.view.lock().unwrap().running = true;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir::TestDir;
    use std::time::{Duration, Instant};

    /// 出力（指示を外したもの）に needle が出るまで待つ
    fn wait_for(terms: &Terminals, id: &str, needle: &str) -> String {
        let started = Instant::now();
        loop {
            let out = plain_text(&terms.read(id, 0).unwrap().text);
            if out.contains(needle) || started.elapsed() > Duration::from_secs(30) {
                return out;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    // テストでは、動かす人の自分用の設定を読まない（結果が人の設定で変わらないように）
    fn open(terms: &Terminals, dir: &Path, env: Vec<(String, String)>) -> TermView {
        terms.open(OpenSpec { conv_id: "c1", dir, run_id: Some("r1"), task_id: Some("t1"), title: "t".into(), shell: default_shell(), load_profile: false, env, ports: None }).unwrap()
    }

    /// 0.6.35：引き継ぐときに打ち込む1行。どの言葉も囲み、シェルの記号として読ませない
    #[test]
    fn a_handover_line_quotes_every_word_for_the_shell() {
        let w = |xs: &[&str]| xs.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(command_line("powershell", &w(&["C:/A B/codex.exe", "resume", "019a"])).unwrap(), "& 'C:/A B/codex.exe' 'resume' '019a'");
        assert_eq!(command_line("pwsh", &w(&["C:/it's/claude.exe", "--resume", "s1"])).unwrap(), "& 'C:/it''s/claude.exe' '--resume' 's1'");
        assert_eq!(command_line("cmd", &w(&["C:/A&B/codex.exe", "resume", "s1"])).unwrap(), "\"C:/A&B/codex.exe\" \"resume\" \"s1\"");
        assert!(command_line("cmd", &w(&["C:/%PATH%/codex.exe"])).is_err());
        assert!(command_line("cmd", &w(&["C:/a\"b/codex.exe"])).is_err());
        assert_eq!(command_line("bash", &w(&["/opt/it's/claude", "--resume", "s1"])).unwrap(), "'/opt/it'\\''s/claude' '--resume' 's1'");
        assert!(command_line("bash", &w(&["claude", "a\nb"])).is_err());
        assert!(command_line("bash", &[]).is_err());
        assert!(command_line("fish", &w(&["claude"])).is_err());
    }

    #[test]
    fn the_shell_reads_the_persons_own_settings_unless_turned_off() {
        let args = |shell: &str, profile: bool, mac: bool| shell_args(shell, profile, mac).unwrap().join(" ");
        // 読む（既定）：ふつうのターミナルと同じ
        assert_eq!(args("powershell", true, false), format!("-NoLogo -NoExit -Command {PS_UTF8}"));
        assert_eq!(args("pwsh", true, false), format!("-NoLogo -NoExit -Command {PS_UTF8}"));
        assert_eq!(args("cmd", true, false), "/K chcp 65001 >nul");
        assert_eq!(args("bash", true, false), "-i");
        assert_eq!(args("zsh", true, false), "-i");
        // Mac は、ふつうのターミナルと同じに、ログインのシェル
        assert_eq!(args("bash", true, true), "-l -i");
        assert_eq!(args("zsh", true, true), "-l -i");
        assert_eq!(args("sh", true, true), "-l -i");
        // 読まない
        assert_eq!(args("powershell", false, false), format!("-NoLogo -NoProfile -NoExit -Command {PS_UTF8}"));
        assert_eq!(args("pwsh", false, false), format!("-NoLogo -NoProfile -NoExit -Command {PS_UTF8}"));
        assert_eq!(args("cmd", false, false), "/D /K chcp 65001 >nul");
        assert_eq!(args("bash", false, true), "--noprofile --norc -i");
        assert_eq!(args("zsh", false, true), "-f -i");
        assert_eq!(args("sh", false, true), "-i");
        assert!(shell_args("fish", true, false).is_none());
    }

    #[test]
    fn a_terminal_runs_lines_keeps_its_place_and_stops() {
        let dir = TestDir::new("maic-term", "ws");
        let terms = Terminals::default();
        let env = vec![("MAIC_PORT_BASE".to_string(), "41230".to_string())];
        let view = open(&terms, &dir, env);
        assert!(view.running);
        let echo = if cfg!(windows) { "Write-Output (\"port=\" + $env:MAIC_PORT_BASE)\r" } else { "echo port=$MAIC_PORT_BASE\r" };
        terms.write(&view.id, echo).unwrap();
        let text = wait_for(&terms, &view.id, "port=41230");
        assert!(text.contains("port=41230"), "{text}");
        // 会話に貼る文は、秘密らしき文字を伏せる
        // （打った行に、秘密の値そのものが出ないように、シェルに作らせる）
        terms.write(&view.id, if cfg!(windows) { "Write-Output ('API_KEY=' + 'q' * 20)\r" } else { "echo API_KEY=$(echo qqqqq | sed 's/q/qqqq/g')\r" }).unwrap();
        wait_for(&terms, &view.id, "API_KEY=qqqqqqqqqqqqqqqqqqqq");
        let pasted = terms.paste_text(&view.id, None, 5).unwrap();
        assert!(pasted.contains("API_KEY=***") && !pasted.contains("qqqqqqqqqq"), "{pasted}");
        // 画面の側が選んだ部分を渡したときも、伏せる
        let pasted = terms.paste_text(&view.id, Some("\u{1b}[31mTOKEN=zzzz9999yyyy8888\u{1b}[0m"), 5).unwrap();
        assert!(pasted.contains("TOKEN=***") && !pasted.contains("\u{1b}"), "{pasted}");
        assert_eq!(terms.list("c1").len(), 1);
        assert!(terms.list("c2").is_empty());
        // 大きさを変えられる
        terms.resize(&view.id, 100, 40).unwrap();
        // 作業用のコピーを消すときに止まる
        terms.stop_run("r1", Some("t1"));
        assert!(terms.list("c1").is_empty());
        assert!(terms.read(&view.id, 0).is_err());
    }

    #[test]
    fn ctrl_c_stops_the_running_command_but_keeps_the_shell() {
        let dir = TestDir::new("maic-term", "ctrlc");
        let terms = Terminals::default();
        let view = open(&terms, &dir, vec![]);
        let (long, after) = if cfg!(windows) { ("Start-Sleep -Seconds 60\r", "Write-Output ('after-' + 'ctrl-c')\r") } else { ("sleep 60\r", "echo after-\"\"ctrl-c\r") };
        // プロンプトが出てから打つ
        std::thread::sleep(Duration::from_millis(3000));
        terms.write(&view.id, long).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        let started = Instant::now();
        terms.write(&view.id, "\u{3}").unwrap();
        // 止まって、プロンプトが戻るのを待ってから打つ（Ctrl+C の直後に打った文字は、シェルが捨てることがある）
        std::thread::sleep(Duration::from_millis(2000));
        terms.write(&view.id, after).unwrap();
        let text = wait_for(&terms, &view.id, "after-ctrl-c");
        assert!(text.contains("after-ctrl-c"), "{text}");
        assert!(started.elapsed() < Duration::from_secs(30), "Ctrl+C did not stop the command");
        assert!(terms.list("c1")[0].running);
        terms.stop_all();
    }

    #[test]
    fn plain_text_drops_escape_sequences_and_overwritten_parts() {
        let raw = "\u{1b}]0;title\u{7}\u{1b}[1;32mok\u{1b}[0m done\r\nprogress 10%\rprogress 100%\r\n\u{1b}(Bplain\u{1b}[K";
        assert_eq!(plain_text(raw), "ok done\nprogress 100%\nplain");
    }

    #[test]
    fn utf8_split_across_reads_is_kept_whole() {
        let bytes = "日本語".as_bytes();
        let mut pending = bytes[..4].to_vec();
        assert_eq!(take_utf8(&mut pending), "日");
        pending.extend_from_slice(&bytes[4..]);
        assert_eq!(take_utf8(&mut pending), "本語");
        let mut bad = vec![b'a', 0xff, b'b'];
        assert_eq!(take_utf8(&mut bad), "a\u{fffd}b");
    }
}
