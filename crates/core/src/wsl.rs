//! Windows で、Claude Code を WSL2（Windows の中の Linux）の中で動かすための部品。
//!
//! Claude Code の OS の囲い（隔離）は、Windows そのものには無く、WSL2 の中なら使える（bubblewrap と socat が要る）。
//! そこで、作業場所ごとに「WSL の中で動かす」を選べるようにする。
//!
//! 決まり：
//! - 起動は `wsl.exe -d <名前> --cd <場所> --exec <プログラム> <引数…>` の形だけ（`--exec` は、Linux の側でもシェルを通さない）
//! - 作業用のコピーは、WSL の中のファイルの場所（ホームの下）に作る。git も、WSL の中のものを使う
//! - 止めるときは、Linux の側のプロセスも止める（`wsl.exe` を止めるだけでは、Linux の側が残ることがあるため）
//! - WSL の中の Claude Code は、WSL の中で、利用者が自分でログインする（このアプリは、ログイン情報に触れない）

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::proctree;

pub const ERR_WSL: &str = "agent_wsl_unavailable";

/// WSL に入っている Linux（ディストリビューション）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Distro {
    pub name: String,
    /// WSL の版（囲いが使えるのは 2 だけ）
    pub version: u8,
    pub default: bool,
}

/// 名前に使える文字だけでできているか（引数にそのまま渡すので、記号や空白を含むものは断る）
pub fn valid_distro(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && !name.starts_with('-') && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `wsl.exe -l -v` の出力を読む（先頭の行は見出し。いまの既定には `*` が付く）
pub fn parse_list(text: &str) -> Vec<Distro> {
    let mut out = Vec::new();
    for line in text.lines().skip(1) {
        let default = line.trim_start().starts_with('*');
        let parts: Vec<&str> = line.trim_start().trim_start_matches('*').split_whitespace().collect();
        let (Some(name), Some(version)) = (parts.first(), parts.last().and_then(|v| v.parse::<u8>().ok())) else {
            continue;
        };
        if valid_distro(name) {
            out.push(Distro { name: name.to_string(), version, default });
        }
    }
    out
}

/// wsl.exe の場所。PATH からは探さず、Windows のフォルダの中のものを使う（別のプログラムにすり替えられないように）
fn wsl_exe() -> std::path::PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    Path::new(&root).join("System32").join("wsl.exe")
}

/// WSL の中でプログラムを動かすコマンド。シェルは通らない
pub fn command(distro: &str, cwd: Option<&str>, argv: &[String]) -> Command {
    let mut command = Command::new(wsl_exe());
    // 出力を UTF-8 にする（このプロセスだけ）
    command.env("WSL_UTF8", "1").args(["-d", distro]);
    if let Some(cwd) = cwd {
        command.args(["--cd", cwd]);
    }
    command.arg("--exec").args(argv);
    proctree::prepare(&mut command);
    command
}

/// 動かして、終わるまで待つ（時間の上限つき）。終了コードと、標準出力を返す
fn run_with(mut command: Command, stdin_text: Option<&str>, timeout: Duration) -> Result<(i32, String), String> {
    command.stdin(if stdin_text.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|_| format!("{ERR_WSL}: not_installed"))?;
    if let (Some(text), Some(mut stdin)) = (stdin_text, child.stdin.take()) {
        let text = text.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    let mut stdout = child.stdout.take().ok_or(ERR_WSL)?;
    let mut stderr = child.stderr.take().ok_or(ERR_WSL)?;
    let out = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let err = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{ERR_WSL}: timeout"));
            }
        }
    };
    let text = out.join().unwrap_or_default();
    let code = status.code().unwrap_or(-1);
    if code != 0 {
        let detail: String = err.join().unwrap_or_default().trim().chars().take(300).collect();
        if !detail.is_empty() && text.trim().is_empty() {
            return Ok((code, detail));
        }
    }
    Ok((code, text))
}

const SHORT: Duration = Duration::from_secs(20);

/// WSL の中で、短いコマンドを動かす
pub fn run(distro: &str, cwd: Option<&str>, argv: &[&str]) -> Result<(i32, String), String> {
    let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
    run_with(command(distro, cwd, &argv), None, SHORT)
}

/// 入っている Linux の一覧（Windows でなければ、空）
pub fn distros() -> Vec<Distro> {
    if !cfg!(windows) || !wsl_exe().is_file() {
        return Vec::new();
    }
    let mut command = Command::new(wsl_exe());
    command.env("WSL_UTF8", "1").args(["-l", "-v"]);
    proctree::prepare(&mut command);
    match run_with(command, None, SHORT) {
        Ok((0, text)) => parse_list(&text),
        _ => Vec::new(),
    }
}

/// WSL の中での動かし方（どの Linux で、Claude Code はどこにあり、PATH は何にするか）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub distro: String,
    pub home: String,
    /// Claude Code の実行ファイルの場所（Linux の側の場所）
    pub claude: String,
    /// 動かすときの PATH（Windows の側の場所は入れない）
    pub path_env: String,
}

/// 設定画面に出す、その Linux の状態
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub name: String,
    pub version: u8,
    pub default: bool,
    /// 見つけた Claude Code の版（見つからなければ、無い）
    pub claude: Option<String>,
    pub git: bool,
    pub bwrap: bool,
    pub socat: bool,
    /// 全部そろっていて、囲いの中で動かせる
    pub ready: bool,
}

const SYSTEM_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

fn is_linux_path(path: &str) -> bool {
    path.starts_with('/') && !path.starts_with("/mnt/") && !path.contains("..") && !path.chars().any(|c| c.is_control())
}

/// その Linux の状態を調べる。全部そろっていれば、動かし方も返す
pub fn probe(distro: &Distro) -> (Status, Option<Session>) {
    let mut status = Status { name: distro.name.clone(), version: distro.version, default: distro.default, ..Default::default() };
    if distro.version != 2 {
        return (status, None);
    }
    let name = distro.name.as_str();
    let Ok((0, home)) = run(name, None, &["printenv", "HOME"]) else {
        return (status, None);
    };
    let home = home.trim().to_string();
    if !is_linux_path(&home) {
        return (status, None);
    }
    // Claude Code がよく入る場所。nvm で入れた node の下も見る（新しい版から）
    let mut dirs = vec![format!("{home}/.local/bin"), format!("{home}/.claude/local"), "/usr/local/bin".to_string(), "/usr/bin".to_string()];
    let nvm = format!("{home}/.nvm/versions/node");
    if let Ok((0, list)) = run(name, None, &["ls", "-1", &nvm]) {
        let mut versions: Vec<&str> = list.lines().map(str::trim).filter(|v| v.starts_with('v') && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '.')).collect();
        versions.sort_by_key(|v| std::cmp::Reverse(version_key(v)));
        dirs.extend(versions.iter().take(3).map(|v| format!("{nvm}/{v}/bin")));
    }
    let found = dirs.iter().find(|dir| matches!(run(name, None, &["test", "-x", &format!("{dir}/claude")]), Ok((0, _))));
    let path_env = match found {
        Some(dir) => format!("{dir}:{home}/.local/bin:{SYSTEM_PATH}"),
        None => format!("{home}/.local/bin:{SYSTEM_PATH}"),
    };
    let has = |tool: &str| matches!(run(name, None, &["env", &format!("PATH={path_env}"), "which", tool]), Ok((0, _)));
    status.git = has("git");
    status.bwrap = has("bwrap");
    status.socat = has("socat");
    let Some(dir) = found else {
        return (status, None);
    };
    let claude = format!("{dir}/claude");
    if let Ok((0, text)) = run(name, None, &["env", &format!("PATH={path_env}"), &claude, "--version"]) {
        let version: String = text.lines().next().unwrap_or_default().chars().filter(|c| !c.is_control()).take(80).collect();
        if !version.trim().is_empty() {
            status.claude = Some(version.trim().to_string());
        }
    }
    status.ready = status.claude.is_some() && status.git && status.bwrap && status.socat;
    let session = status.ready.then(|| Session { distro: distro.name.clone(), home, claude, path_env });
    (status, session)
}

fn version_key(v: &str) -> Vec<u32> {
    v.trim_start_matches('v').split('.').map(|n| n.parse().unwrap_or(0)).collect()
}

/// 設定画面に出す一覧（入っている Linux と、それぞれの状態）
pub fn statuses() -> Vec<Status> {
    distros().iter().map(|d| probe(d).0).collect()
}

/// その Linux での動かし方。そろっていないものがあれば、何が足りないかを返す
pub fn session(name: &str) -> Result<Session, String> {
    if !valid_distro(name) {
        return Err(format!("{ERR_WSL}: bad_name"));
    }
    let distro = distros().into_iter().find(|d| d.name == name).ok_or_else(|| format!("{ERR_WSL}: not_found"))?;
    let (status, session) = probe(&distro);
    session.ok_or_else(|| {
        let missing = if status.version != 2 {
            "wsl1"
        } else if status.claude.is_none() {
            "no_claude"
        } else if !status.git {
            "no_git"
        } else if !status.bwrap {
            "no_bwrap"
        } else {
            "no_socat"
        };
        format!("{ERR_WSL}: {missing}")
    })
}

/// Windows の場所を、WSL の中から見た場所にする（C:\x → /mnt/c/x）
pub fn linux_path(distro: &str, path: &Path) -> Result<String, String> {
    let text = path.to_string_lossy();
    match run(distro, None, &["wslpath", "-a", "-u", &text]) {
        Ok((0, out)) if out.trim().starts_with('/') => Ok(out.trim().to_string()),
        _ => Err(format!("{ERR_WSL}: path")),
    }
}

/// 作業用のコピーを置く場所（WSL の中の、ホームの下）
pub fn worktree_root(session: &Session) -> String {
    format!("{}/.local/share/{}/worktrees", session.home, crate::app::SLUG)
}

/// PATH を決めて動かすための、引数の並びの先頭
fn with_path(session: &Session, argv: &[&str]) -> Vec<String> {
    let mut out = vec!["env".to_string(), format!("PATH={}", session.path_env)];
    out.extend(argv.iter().map(|a| a.to_string()));
    out
}

/// WSL の中の git を動かして、標準出力を返す
pub fn git(session: &Session, cwd: &str, args: &[&str]) -> Result<String, String> {
    // 作業場所は Windows の側にあるので、持ち主の確認（safe.directory）は、このコマンドに限って外す
    let mut argv = vec!["git", "-c", "safe.directory=*", "-c", "core.quotepath=off"];
    argv.extend(args);
    match run_with(command(&session.distro, Some(cwd), &with_path(session, &argv)), None, Duration::from_secs(120))? {
        (0, text) => Ok(text),
        (_, text) => Err(format!("git_failed: {}", text.trim().chars().take(400).collect::<String>())),
    }
}

/// WSL の中に、ファイルを書く（中身は標準入力で渡す）
pub fn write_file(session: &Session, path: &str, text: &str) -> Result<(), String> {
    let argv = with_path(session, &["tee", path]);
    match run_with(command(&session.distro, None, &argv), Some(text), SHORT)? {
        (0, _) => Ok(()),
        _ => Err(format!("{ERR_WSL}: write")),
    }
}

pub fn make_dir(session: &Session, path: &str) -> Result<(), String> {
    match run(&session.distro, None, &["mkdir", "-p", path])? {
        (0, _) => Ok(()),
        _ => Err(format!("{ERR_WSL}: mkdir")),
    }
}

/// 作業用のコピーの置き場所の下にあるものだけを、消す
pub fn remove_under_root(session: &Session, path: &str) {
    let root = format!("{}/", worktree_root(session));
    if path.starts_with(&root) && is_linux_path(path) && path.len() > root.len() {
        let _ = run(&session.distro, None, &["rm", "-rf", "--", path]);
    }
}

/// 止めるための目印（数字6桁）。時間の上限の小数部に入れて、あとで、その目印を持つプロセスを探す
pub fn new_tag() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    format!("{:06}", (nanos ^ std::process::id().wrapping_mul(2_654_435_761)) % 1_000_000)
}

/// 時間の上限つきで動かすための、引数の並び。
/// `timeout` が親になり、時間切れか、止める合図（TERM）で、子とその子のグループを終わらせる（10秒たっても残っていれば、強制的に）
pub fn timed(session: &Session, limit: Duration, tag: &str, program: &str, args: &[String]) -> Vec<String> {
    let mut out = with_path(session, &["timeout", "-k", "10", &format!("{}.{tag}s", limit.as_secs())]);
    out.push(program.to_string());
    out.extend(args.iter().cloned());
    out
}

/// 目印を持つプロセス（`timeout` と、その子）を、Linux の側で止める
pub fn kill(distro: &str, tag: &str) {
    if !valid_distro(distro) || tag.len() != 6 || !tag.chars().all(|c| c.is_ascii_digit()) {
        return;
    }
    let pattern = format!("^timeout -k 10 [0-9]+\\.{tag}s ");
    let _ = run(distro, None, &["pkill", "-TERM", "-f", &pattern]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_is_parsed_and_odd_names_are_dropped() {
        let text = "  NAME      STATE           VERSION\n* Ubuntu    Running         2\n  Debian-12 Stopped         1\n  bad;name  Stopped         2\n";
        assert_eq!(parse_list(text), vec![Distro { name: "Ubuntu".into(), version: 2, default: true }, Distro { name: "Debian-12".into(), version: 1, default: false }]);
        assert!(parse_list("").is_empty());
    }

    #[test]
    fn distro_names_are_checked() {
        assert!(valid_distro("Ubuntu-24.04"));
        for bad in ["", "-d", "a b", "a;b", "a$(x)", "a/b", "名前"] {
            assert!(!valid_distro(bad), "{bad}");
        }
    }

    fn session() -> Session {
        Session { distro: "Ubuntu".into(), home: "/home/u".into(), claude: "/home/u/.local/bin/claude".into(), path_env: "/home/u/.local/bin:/usr/bin".into() }
    }

    #[test]
    fn timed_command_has_a_tag_that_kill_can_find() {
        let argv = timed(&session(), Duration::from_secs(1200), "123456", "/home/u/.local/bin/claude", &["-p".to_string()]);
        assert_eq!(argv, ["env", "PATH=/home/u/.local/bin:/usr/bin", "timeout", "-k", "10", "1200.123456s", "/home/u/.local/bin/claude", "-p"]);
        let tag = new_tag();
        assert!(tag.len() == 6 && tag.chars().all(|c| c.is_ascii_digit()));
    }

    #[test]
    fn only_linux_paths_under_the_worktree_root_are_removed() {
        assert!(is_linux_path("/home/u/x"));
        for bad in ["/mnt/c/Users", "relative", "/home/u/../etc", "/home/u/\nx"] {
            assert!(!is_linux_path(bad), "{bad}");
        }
        assert_eq!(worktree_root(&session()), format!("/home/u/.local/share/{}/worktrees", crate::app::SLUG));
    }

    #[test]
    fn wsl_command_never_goes_through_a_shell() {
        let command = command("Ubuntu", Some("/home/u/w"), &["git".to_string(), "status".to_string()]);
        let args: Vec<String> = command.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["-d", "Ubuntu", "--cd", "/home/u/w", "--exec", "git", "status"]);
    }
}
