//! OS ごとに違う処理を、ここに集める。
//!
//! - エージェントの探し方（どこを探すか、実行ファイルの名前、実行できるファイルかどうか）と、起動のしかた
//! - 残ったプロセスの見つけ方と、止め方
//! - 隔離（OS の囲い）が使えるか
//! - 管理者の権限で動いているか
//! - パスの扱い
//!
//! 動いている子プロセスを「まとめて止める」仕組み（Windows のジョブ／Unix のプロセスグループ）は、proctree.rs にある。
//!
//! 中の分け方：
//! - `windows`：Windows
//! - `unix`：macOS と Linux に共通のもの
//! - `macos` / `linux`：それぞれだけのもの（探す場所と、隔離の仕組み）
//!
//! ここ以外のファイルは、OS の違いを意識せずに、ここの関数を呼ぶ。

use std::ffi::OsString;
use std::path::{Path, PathBuf};

#[cfg(all(unix, not(target_os = "macos")))]
use linux as imp;
#[cfg(target_os = "macos")]
use macos as imp;
#[cfg(windows)]
use windows as imp;

pub use imp::{child_path, claude_sandbox, codex_sandbox, executable_names, find_agent, gemini_seatbelt, is_elevated, is_executable, kill_tree, plain_path, program_is_running};

/// その場所で見つかった、エージェントの起動のしかた
#[derive(Debug, PartialEq)]
pub enum Found {
    /// そのまま起動できるプログラム
    Program(PathBuf),
    /// npm が置いた、起動用のファイル（Windows の .cmd）。シェルを通さないと起動できないので、本体を突き止めて、それを起動する
    NpmShim,
}

/// ユーザーのホームのフォルダ
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os(imp::HOME_VAR).map(PathBuf::from).filter(|p| !p.as_os_str().is_empty())
}

/// node の実行ファイルの名前
pub fn node_names() -> Vec<String> {
    executable_names("node").into_iter().take(1).collect()
}

/// 探す場所：PATH と、各ツールがよく入る場所（OS ごとに違う）。
/// macOS では、Finder から起動したアプリの PATH は短い（/usr/bin など）ので、よく入る場所を自分で足す
pub fn search_dirs() -> Vec<PathBuf> {
    // 設定で指定した場所（node の場所）を、いちばん先に見る
    let mut dirs: Vec<PathBuf> = EXTRA_DIRS.lock().unwrap().clone();
    dirs.extend(std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect::<Vec<_>>()).unwrap_or_default());
    // 0.6.41：アプリを開いたあとに入れた CLI のインストーラーが足した場所（アプリの PATH は、開いたときのまま）
    dirs.extend(imp::saved_path_dirs());
    if let Some(home) = home_dir().filter(|_| !hide_home_tools()) {
        dirs.extend(imp::home_dirs(&home));
    }
    dirs.extend(imp::system_dirs());
    let mut seen = Vec::new();
    dirs.retain(|d| {
        let key = d.to_string_lossy().to_lowercase();
        !d.as_os_str().is_empty() && !seen.contains(&key) && {
            seen.push(key);
            true
        }
    });
    dirs
}

/// 0.6.6（C）：開発用の版だけ、試しのために MAIC_TRIAL_NO_HOME_TOOLS があれば、ホームの下（CLI がよく入る場所）を探さない
/// （CLI が1つも無い PC のまね。ホームの場所を変えると、アプリのデータの場所が決まらない）。配る版では、効かない
fn hide_home_tools() -> bool {
    cfg!(debug_assertions) && std::env::var_os("MAIC_TRIAL_NO_HOME_TOOLS").is_some_and(|v| !v.is_empty())
}

/// 設定で指定した、探す場所（node が見つからないときに、ユーザーが場所を指定する）
static EXTRA_DIRS: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

pub fn set_extra_dirs(dirs: Vec<PathBuf>) {
    *EXTRA_DIRS.lock().unwrap() = dirs;
}

pub const ERR_BAD_NODE: &str = "node_not_found";

/// ユーザーが指定した node の場所を確かめて、そのフォルダを返す。
/// 受け付けるのは、名前が node（Windows では node.exe）の、実行できるファイルの、絶対の場所だけ
pub fn node_dir_of(path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path.trim());
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !path.is_absolute() || !node_names().iter().any(|n| n.to_lowercase() == name) || !is_executable(path) {
        return Err(ERR_BAD_NODE.into());
    }
    path.parent().map(Path::to_path_buf).ok_or_else(|| ERR_BAD_NODE.to_string())
}

/// 版の番号つきのフォルダ（v22.1.0 など）を、新しい順に並べる
#[cfg_attr(windows, allow(dead_code))]
fn newest_first(mut versions: Vec<PathBuf>) -> Vec<PathBuf> {
    let key = |p: &PathBuf| -> Vec<u64> {
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        name.trim_start_matches(|c: char| !c.is_ascii_digit()).split(|c: char| !c.is_ascii_digit()).map(|n| n.parse().unwrap_or(0)).collect()
    };
    versions.sort_by_key(|v| std::cmp::Reverse(key(v)));
    versions
}

/// 探す場所の中から、その名前の、実行できるファイルを探す
pub fn find_in(dirs: &[PathBuf], names: &[String]) -> Option<PathBuf> {
    dirs.iter().flat_map(|dir| names.iter().map(move |name| dir.join(name))).find(|path| is_executable(path))
}

/// Codex CLI の、Windows 用の囲いが設定済みか（~/.codex/config.toml の [windows] sandbox）
#[cfg_attr(not(windows), allow(dead_code))]
pub fn codex_windows_sandbox_configured(config: &str) -> bool {
    codex_windows_sandbox_mode(config).is_some()
}

/// Codex CLI の、Windows 用の囲いの種類（elevated・unelevated）。設定していなければ None
pub fn codex_windows_sandbox_mode(config: &str) -> Option<&'static str> {
    codex_setting(config, Some("[windows]"), "sandbox").and_then(|value| ["elevated", "unelevated"].into_iter().find(|m| *m == value))
}

/// config.toml の1つの値（table が None なら、どの表より前の、いちばん上の値）。引用符は外す
fn codex_setting<'a>(config: &'a str, table: Option<&str>, key: &str) -> Option<&'a str> {
    let mut here = table.is_none();
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            here = table == Some(line);
        } else if here {
            if let Some((k, value)) = line.split_once('=') {
                if k.trim() == key {
                    return Some(value.trim().trim_matches(|c| c == '"' || c == '\''));
                }
            }
        }
    }
    None
}

/// Codex CLI の利用者の設定（$CODEX_HOME/config.toml、無ければ ~/.codex/config.toml）の中身
pub fn codex_user_config() -> Option<String> {
    let dir = std::env::var_os("CODEX_HOME").map(PathBuf::from).filter(|p| !p.as_os_str().is_empty()).or_else(|| home_dir().map(|h| h.join(".codex")))?;
    std::fs::read_to_string(dir.join("config.toml")).ok()
}

/**
 * Codex CLI は、利用者の設定を読ませずに動かす（--ignore-user-config。利用者が入れたプラグイン・MCP サーバー・通知のコマンドを、作業に持ち込まない）。
 * そのかわり、利用者の設定から、次のものだけを引き継ぐ：Windows の囲いの種類・モデル・考える深さ。値は、決まった文字のものだけ
 */
pub fn codex_user_args(config: &str) -> Vec<String> {
    let plain = |v: &str| !v.is_empty() && v.len() <= 64 && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    let mut args = Vec::new();
    if let Some(mode) = codex_windows_sandbox_mode(config) {
        args.extend(["-c".to_string(), format!("windows.sandbox=\"{mode}\"")]);
    }
    for key in ["model", "model_reasoning_effort"] {
        if let Some(value) = codex_setting(config, None, key).filter(|v| plain(v)) {
            args.extend(["-c".to_string(), format!("{key}=\"{value}\"")]);
        }
    }
    args
}

// ---- Windows ----

#[cfg(windows)]
mod windows {
    use super::*;
    use std::process::{Command, Stdio};

    pub const HOME_VAR: &str = "USERPROFILE";

    /// 0.6.41：保存されている PATH（ユーザーのものと、PC のもの）の場所の一覧。CLI のインストーラーは、ここに足す。
    /// アプリの PATH は開いたときのままなので、入れたあとに開き直さなくても見つけられるように読む（場所の名前を、探すのに使うだけ）
    pub fn saved_path_dirs() -> Vec<PathBuf> {
        use ::windows::core::PCWSTR;
        use ::windows::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
        use std::os::windows::ffi::OsStringExt;
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let read = |root: HKEY, key: &str| -> Option<OsString> {
            let (key, name) = (wide(key), wide("Path"));
            let mut size: u32 = 0;
            // REG_EXPAND_SZ は、%USERPROFILE% などを開いた形で返る
            unsafe { RegGetValueW(root, PCWSTR(key.as_ptr()), PCWSTR(name.as_ptr()), RRF_RT_REG_SZ, None, None, Some(&mut size)) }.ok().ok()?;
            let mut buf = vec![0u16; size as usize / 2 + 1];
            let mut bytes = (buf.len() * 2) as u32;
            unsafe { RegGetValueW(root, PCWSTR(key.as_ptr()), PCWSTR(name.as_ptr()), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr().cast()), Some(&mut bytes)) }.ok().ok()?;
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            Some(OsString::from_wide(&buf[..len]))
        };
        let mut dirs = Vec::new();
        for (root, key) in [(HKEY_CURRENT_USER, "Environment"), (HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")] {
            if let Some(value) = read(root, key) {
                dirs.extend(std::env::split_paths(&value).filter(|p| p.is_absolute()));
            }
        }
        dirs
    }

    /// ホームの下の、各ツールがよく入る場所
    pub fn home_dirs(home: &Path) -> Vec<PathBuf> {
        vec![
            // Claude Code のインストーラー
            home.join(".local").join("bin"),
            // npm（既定の置き場所と、自分で決めた置き場所）
            home.join("AppData").join("Roaming").join("npm"),
            home.join(".npm-global"),
            home.join(".volta").join("bin"),
            home.join(".bun").join("bin"),
            // Antigravity CLI のインストーラー
            home.join("AppData").join("Local").join("agy").join("bin"),
            // Cursor CLI・OpenCode・Grok Build のインストーラー（公式の手順が置く場所）
            home.join("AppData").join("Local").join("cursor-agent"),
            home.join(".opencode").join("bin"),
            home.join(".grok").join("bin"),
            // Muse Code のインストーラー（置く場所は、公式の文書に無い。よくある場所を見る。見つからなければ、PATH から探す）
            home.join(".muse").join("bin"),
            home.join("AppData").join("Local").join("Programs").join("muse"),
            // 0.6.33：winget で入れたもの（GitHub Copilot CLI の公式の入れ方の1つ：winget install GitHub.Copilot）
            home.join("AppData").join("Local").join("Microsoft").join("WinGet").join("Links"),
        ]
    }

    pub fn system_dirs() -> Vec<PathBuf> {
        Vec::new()
    }

    /// コマンドの名前から、探すファイルの名前（Windows は、拡張子の候補を順に試す）
    pub fn executable_names(name: &str) -> Vec<String> {
        ["exe", "cmd", "bat"].iter().map(|ext| format!("{name}.{ext}")).collect()
    }

    pub fn is_executable(path: &Path) -> bool {
        path.is_file()
    }

    /// その場所にあるエージェント。`.exe` は、そのまま起動する。`.cmd` は、本体を突き止めてから起動する
    pub fn find_agent(dir: &Path, name: &str) -> Option<Found> {
        let exe = dir.join(format!("{name}.exe"));
        if exe.is_file() {
            return Some(Found::Program(exe));
        }
        dir.join(format!("{name}.cmd")).is_file().then_some(Found::NpmShim)
    }

    /// 子プロセスに渡す PATH（Windows では、アプリの PATH をそのまま使う）
    pub fn child_path(_dirs: &[PathBuf]) -> Option<OsString> {
        None
    }

    /// このアプリが、管理者の権限（昇格）で動いているか
    pub fn is_elevated() -> bool {
        use ::windows::Win32::Foundation::{CloseHandle, HANDLE};
        use ::windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
        use ::windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        unsafe {
            let mut token = HANDLE::default();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
                return false;
            }
            let mut elevation = TOKEN_ELEVATION::default();
            let mut size = 0u32;
            let ok = GetTokenInformation(token, TokenElevation, Some(&mut elevation as *mut _ as *mut core::ffi::c_void), std::mem::size_of::<TOKEN_ELEVATION>() as u32, &mut size).is_ok();
            let _ = CloseHandle(token);
            ok && elevation.TokenIsElevated != 0
        }
    }

    /// Claude Code：Windows には、OS の囲いが無い
    pub fn claude_sandbox() -> bool {
        false
    }

    /// Codex CLI：専用の囲いが、設定済みのときだけ
    pub fn codex_sandbox() -> bool {
        codex_user_config().is_some_and(|c| codex_windows_sandbox_configured(&c))
    }

    /// Gemini CLI：Seatbelt は、macOS だけ
    pub fn gemini_seatbelt() -> bool {
        false
    }

    /// そのプロセスID のプロセスが、いまも動いていて、控えたプログラムと同じものか
    pub fn program_is_running(pid: u32, program: &str) -> bool {
        use ::windows::core::PWSTR;
        use ::windows::Win32::Foundation::CloseHandle;
        use ::windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut buffer = [0u16; 1024];
            let mut size = buffer.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut size).is_ok();
            let _ = CloseHandle(handle);
            ok && String::from_utf16_lossy(&buffer[..size as usize]).eq_ignore_ascii_case(program)
        }
    }

    /// そのプロセスを、子の子まで止める。taskkill は、プロセスID を指定して、その子の子まで終わらせる（シェルは通さない）
    pub fn kill_tree(pid: u32) {
        let system = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("C:\\Windows"));
        let mut command = Command::new(system.join("System32").join("taskkill.exe"));
        command.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        crate::proctree::prepare(&mut command);
        let _ = command.status();
    }

    /// 場所の先頭に付く「\\?\」を外す（付いたままだと、git などの外部のプログラムが、場所を読めないことがある）
    pub fn plain_path(path: &Path) -> PathBuf {
        let text = path.to_string_lossy();
        match text.strip_prefix(r"\\?\") {
            Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
            _ => path.to_path_buf(),
        }
    }
}

// ---- macOS と Linux に共通 ----

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};

    pub const HOME_VAR: &str = "HOME";

    /// ホームの下の、各ツールがよく入る場所（macOS と Linux に共通）
    pub fn common_home_dirs(home: &Path) -> Vec<PathBuf> {
        let mut dirs = vec![
            // Claude Code のインストーラー
            home.join(".local").join("bin"),
            home.join(".claude").join("local"),
            // OpenCode・Grok Build のインストーラー
            home.join(".opencode").join("bin"),
            home.join(".grok").join("bin"),
            home.join(".muse").join("bin"),
            // npm（自分で決めた置き場所）、volta、bun
            home.join(".npm-global").join("bin"),
            home.join(".volta").join("bin"),
            home.join(".bun").join("bin"),
            // 版を切り替える道具が置く、入口のフォルダ（asdf・mise・nodenv・nodebrew・n）
            home.join(".asdf").join("shims"),
            home.join(".local").join("share").join("mise").join("shims"),
            home.join(".nodenv").join("shims"),
            home.join(".nodebrew").join("current").join("bin"),
            home.join("n").join("bin"),
        ];
        // 版ごとのフォルダに入る道具（新しい版を先に）。npm で入れたエージェントは、その node の隣に入る
        //   nvm：~/.nvm/versions/node/<版>/bin
        //   fnm：<fnm のフォルダ>/node-versions/<版>/installation/bin（フォルダは OS と設定で違う）
        let versioned = [
            (home.join(".nvm").join("versions").join("node"), "bin"),
            (home.join(".local").join("share").join("fnm").join("node-versions"), "installation/bin"),
            (home.join(".fnm").join("node-versions"), "installation/bin"),
            (home.join("Library").join("Application Support").join("fnm").join("node-versions"), "installation/bin"),
        ];
        for (root, inner) in versioned {
            if let Ok(entries) = std::fs::read_dir(&root) {
                let versions = newest_first(entries.flatten().map(|e| e.path()).collect());
                dirs.extend(versions.into_iter().map(|v| inner.split('/').fold(v, |dir, part| dir.join(part))).filter(|p| p.is_dir()));
            }
        }
        dirs
    }

    pub fn executable_names(name: &str) -> Vec<String> {
        vec![name.to_string()]
    }

    /// ふつうのファイルで、実行の許可が付いているか（別名のリンクは、たどる）
    pub fn is_executable(path: &Path) -> bool {
        std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }

    /// その場所にあるエージェント。実行できるファイルなら、そのまま起動する
    /// （npm で入れたものは、先頭の行が「node で動かす」指定のスクリプトで、OS がそのまま起動する。シェルは通らない）
    pub fn find_agent(dir: &Path, name: &str) -> Option<Found> {
        let path = dir.join(name);
        is_executable(&path).then_some(Found::Program(path))
    }

    /// 子プロセスに渡す PATH：アプリの PATH に、各ツールがよく入る場所を足したもの。
    /// 「node で動かす」指定のスクリプトが node を見つけられるように、また、エージェントが git などを見つけられるようにする
    pub fn child_path(dirs: &[PathBuf]) -> Option<OsString> {
        std::env::join_paths(dirs.iter()).ok()
    }

    /// このアプリが、管理者の権限（root）で動いているか
    pub fn is_elevated() -> bool {
        unsafe { libc::geteuid() == 0 }
    }

    /// そのプロセスID のプロセスが、いまも動いていて、控えたプログラムと同じものか
    pub fn program_is_running(pid: u32, program: &str) -> bool {
        let output = Command::new("ps").args(["-p", &pid.to_string(), "-o", "comm="]).stdin(Stdio::null()).output();
        let name = output.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
        let file_name = |text: &str| Path::new(text).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (running, wanted) = (file_name(&name), file_name(program));
        // ps の名前は、短く切られていることがある（Linux は15文字まで）
        !running.is_empty() && !wanted.is_empty() && (wanted == running || wanted.starts_with(&running))
    }

    /// そのプロセスを、子の子まで止める。起動のときに、新しいプロセスグループにしてある（グループID＝プロセスID）
    pub fn kill_tree(pid: u32) {
        unsafe {
            libc::killpg(pid as i32, libc::SIGKILL);
        }
    }

    /// Unix では、場所をそのまま使える
    pub fn plain_path(path: &Path) -> PathBuf {
        path.to_path_buf()
    }
}

// ---- macOS ----

#[cfg(target_os = "macos")]
mod macos {
    pub use super::unix::{child_path, executable_names, find_agent, is_elevated, is_executable, kill_tree, plain_path, program_is_running, HOME_VAR};
    use super::*;

    /// 0.6.41：保存されている PATH（Windows だけ。ほかの OS は、ログインのシェルが決める）
    pub fn saved_path_dirs() -> Vec<PathBuf> {
        Vec::new()
    }

    pub fn home_dirs(home: &Path) -> Vec<PathBuf> {
        let mut dirs = super::unix::common_home_dirs(home);
        dirs.push(home.join("Library").join("pnpm"));
        dirs
    }

    /// Homebrew（Apple シリコンと Intel）、MacPorts
    pub fn system_dirs() -> Vec<PathBuf> {
        ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"].iter().map(PathBuf::from).collect()
    }

    /// Claude Code：Seatbelt（OS に入っている）
    pub fn claude_sandbox() -> bool {
        true
    }

    /// Codex CLI：Seatbelt（OS に入っている）
    pub fn codex_sandbox() -> bool {
        true
    }

    /// Gemini CLI：Seatbelt を使える
    pub fn gemini_seatbelt() -> bool {
        true
    }
}

// ---- Linux ----

#[cfg(all(unix, not(target_os = "macos")))]
mod linux {
    pub use super::unix::{child_path, executable_names, find_agent, is_elevated, is_executable, kill_tree, plain_path, program_is_running, HOME_VAR};
    use super::*;

    /// 0.6.41：保存されている PATH（Windows だけ。ほかの OS は、ログインのシェルが決める）
    pub fn saved_path_dirs() -> Vec<PathBuf> {
        Vec::new()
    }

    pub fn home_dirs(home: &Path) -> Vec<PathBuf> {
        let mut dirs = super::unix::common_home_dirs(home);
        dirs.push(home.join(".local").join("share").join("pnpm"));
        dirs
    }

    pub fn system_dirs() -> Vec<PathBuf> {
        ["/usr/local/bin", "/snap/bin", "/home/linuxbrew/.linuxbrew/bin"].iter().map(PathBuf::from).collect()
    }

    /// Claude Code：bubblewrap。`bwrap` と `socat` が入っているときだけ
    pub fn claude_sandbox() -> bool {
        let dirs = search_dirs();
        find_in(&dirs, &["bwrap".to_string()]).is_some() && find_in(&dirs, &["socat".to_string()]).is_some()
    }

    /// Codex CLI：bubblewrap＋seccomp（無ければ、同梱の仕組みを使う）
    pub fn codex_sandbox() -> bool {
        true
    }

    /// Gemini CLI：Seatbelt は、macOS だけ（Linux では Docker などが要る）
    pub fn gemini_seatbelt() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp(name: &str) -> crate::testdir::TestDir {
        crate::testdir::TestDir::new("multi-ai-chat-test-os", name)
    }

    /// 探す場所の設定は、プロセス全体で1つなので、それを触るテストと、探す場所の並びを確かめるテストは、同時に動かさない
    static SEARCH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn a_node_location_given_in_settings_is_checked_and_searched_first() {
        let _guard = SEARCH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp("os-node");
        let name = node_names().remove(0);
        let node = dir.join(&name);
        fs::write(&node, "x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
        }
        // 名前が node の、実行できるファイルの、絶対の場所だけを受け付ける
        assert_eq!(node_dir_of(&node.to_string_lossy()).unwrap(), *dir);
        let other = dir.join(if cfg!(windows) { "evil.exe" } else { "evil" });
        fs::write(&other, "x").unwrap();
        assert_eq!(node_dir_of(&other.to_string_lossy()).unwrap_err(), ERR_BAD_NODE);
        assert_eq!(node_dir_of(&name).unwrap_err(), ERR_BAD_NODE);
        assert_eq!(node_dir_of(&dir.join("missing").join(&name).to_string_lossy()).unwrap_err(), ERR_BAD_NODE);
        // 指定した場所は、探す場所の先頭に入る
        set_extra_dirs(vec![dir.clone()]);
        assert_eq!(search_dirs().first(), Some(&*dir));
        assert_eq!(find_in(&search_dirs(), &node_names()), Some(node));
        set_extra_dirs(Vec::new());
        assert_ne!(search_dirs().first(), Some(&*dir));
    }

    #[test]
    fn version_folders_are_ordered_newest_first_by_number() {
        let list = newest_first(["v9.11.2", "v22.3.0", "v10.0.0", "v22.12.1"].iter().map(PathBuf::from).collect());
        assert_eq!(list, ["v22.12.1", "v22.3.0", "v10.0.0", "v9.11.2"].iter().map(PathBuf::from).collect::<Vec<_>>());
    }

    #[test]
    fn the_search_path_is_the_apps_path_plus_the_usual_install_places_without_duplicates() {
        let _guard = SEARCH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dirs = search_dirs();
        // PATH の場所は、先に、そのままの順で入る
        let first = std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).find(|d| !d.as_os_str().is_empty())).unwrap();
        assert_eq!(dirs[0], first);
        // ホームの下の、よく入る場所が足されている（Finder から起動した Mac のアプリの PATH は短いので、自分で足す）
        let home = home_dir().unwrap();
        assert!(dirs.contains(&home.join(".local").join("bin")), "{dirs:?}");
        #[cfg(target_os = "macos")]
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")) && dirs.contains(&PathBuf::from("/usr/local/bin")));
        #[cfg(windows)]
        assert!(dirs.contains(&home.join("AppData").join("Roaming").join("npm")));
        let mut keys: Vec<String> = dirs.iter().map(|d| d.to_string_lossy().to_lowercase()).collect();
        let total = keys.len();
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), total);
    }

    #[test]
    fn an_agent_is_found_only_where_it_can_really_be_started() {
        let dir = temp("os-find");
        assert_eq!(find_agent(&dir, "claude"), None);
        #[cfg(windows)]
        {
            // npm が置いた .cmd は、そのままでは起動しない（本体を突き止める）。.exe があれば、そちらを使う
            fs::write(dir.join("claude.cmd"), "@echo off").unwrap();
            assert_eq!(find_agent(&dir, "claude"), Some(Found::NpmShim));
            fs::write(dir.join("claude.exe"), "x").unwrap();
            assert_eq!(find_agent(&dir, "claude"), Some(Found::Program(dir.join("claude.exe"))));
            assert_eq!(executable_names("npm"), vec!["npm.exe", "npm.cmd", "npm.bat"]);
            assert_eq!(child_path(std::slice::from_ref(&dir)), None);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // 実行の許可が無いファイルは、見つけたことにしない
            let path = dir.join("claude");
            fs::write(&path, "#!/bin/sh\necho 1.0.0\n").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(find_agent(&dir, "claude"), None);
            assert_eq!(find_in(std::slice::from_ref(&dir), &executable_names("claude")), None);
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(find_agent(&dir, "claude"), Some(Found::Program(path.clone())));
            // 別名のリンク（npm や Homebrew が置く形）も、たどって見つける
            std::os::unix::fs::symlink(&path, dir.join("codex")).unwrap();
            assert_eq!(find_agent(&dir, "codex"), Some(Found::Program(dir.join("codex"))));
            assert_eq!(executable_names("npm"), vec!["npm"]);
            // 子プロセスには、探す場所を PATH として渡す（「node で動かす」指定のスクリプトが、node を見つけられるように）
            let path_var = child_path(&[dir.clone(), PathBuf::from("/usr/bin")]).unwrap();
            assert_eq!(std::env::split_paths(&path_var).collect::<Vec<_>>(), vec![dir.clone(), PathBuf::from("/usr/bin")]);
        }
    }

    #[test]
    fn paths_are_handed_to_other_programs_in_a_form_they_can_read() {
        #[cfg(windows)]
        {
            assert_eq!(plain_path(Path::new(r"\\?\C:\work\repo")), PathBuf::from(r"C:\work\repo"));
            assert_eq!(plain_path(Path::new(r"\\?\UNC\server\share")), PathBuf::from(r"\\?\UNC\server\share"));
            assert_eq!(plain_path(Path::new(r"C:\work\repo")), PathBuf::from(r"C:\work\repo"));
        }
        #[cfg(unix)]
        assert_eq!(plain_path(Path::new("/Users/me/My Project")), PathBuf::from("/Users/me/My Project"));
    }

    #[test]
    fn isolation_differs_by_os() {
        // Claude Code：macOS は Seatbelt がある。Windows には無い。Codex CLI：macOS と Linux は、いつも使える
        assert_eq!(claude_sandbox(), cfg!(target_os = "macos") || (cfg!(target_os = "linux") && claude_sandbox()));
        assert!(!cfg!(windows) || !claude_sandbox());
        assert!(cfg!(windows) || codex_sandbox());
        assert_eq!(gemini_seatbelt(), cfg!(target_os = "macos"));
        // このテストは、管理者の権限では動かしていない前提（管理者の権限でしか動かせない環境では、確かめない）
        assert!(std::env::var_os("MAIC_TEST_ELEVATED_OK").is_some_and(|v| !v.is_empty()) || !is_elevated());
        // 動いていないプロセスID は、「動いている」とは言わない
        assert!(!program_is_running(u32::MAX - 7, "nothing"));
        // 自分自身は、動いている（プログラムの場所が同じとき）。違うプログラムの名前では、同じものとはみなさない
        let me = std::env::current_exe().unwrap();
        assert!(program_is_running(std::process::id(), &me.to_string_lossy()));
        assert!(!program_is_running(std::process::id(), "/somewhere/else/agent"));
    }
}
