//! 0.6.0（E）：作業用のコピーを、公式のアプリ（VS Code・Claude Code）で開く。
//! 人が PC の画面で押したときだけ（つないできた画面・スマホ・サーバーからは、開かない）。
//! アプリは入れない（この PC に入っているものを探して、使うだけ）。開いたあと、人が直したものは、「変更を読み直す」で取り込む

use std::path::Path;
use std::process::{Command, Stdio};

use serde::Deserialize;

/// 開くアプリ
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OpenApp {
    /// VS Code（code コマンド。macOS では、入っていればアプリの ID でも開く）
    Vscode,
    /// Claude Code（新しい端末の窓で、そのフォルダで claude を起動する。macOS では、そのフォルダで端末を開く）
    Claude,
}

pub const ERR_APP_NOT_FOUND: &str = "app_not_found";

/// 作業用のコピーを、そのアプリで開く
pub fn open_in(app: OpenApp, dir: &Path) -> Result<(), String> {
    if !dir.is_dir() {
        return Err("worktree_not_found".into());
    }
    let dirs = crate::os::search_dirs();
    let find = |name: &str| crate::os::find_in(&dirs, &crate::os::executable_names(name));
    match app {
        OpenApp::Vscode => match find("code") {
            Some(code) => {
                let mut command = Command::new(code);
                command.arg(dir);
                quiet(&mut command);
                spawn(command)
            }
            None if cfg!(target_os = "macos") => {
                let mut command = Command::new("open");
                command.args(["-b", "com.microsoft.VSCode"]).arg(dir);
                spawn(command)
            }
            None => Err(ERR_APP_NOT_FOUND.into()),
        },
        OpenApp::Claude => {
            let claude = find("claude").ok_or(ERR_APP_NOT_FOUND)?;
            let mut command = claude_terminal(&claude, dir);
            // 0.6.52：API キーの環境変数・外のセッションの名前・アプリの秘密を渡さない（CLI の席と同じ。API キーで動いて料金がかかるのを防ぐ）
            crate::agents::prepare_env(&mut command, &[]);
            spawn(command)
        }
    }
}

/// 新しい端末の窓で、そのフォルダで Claude Code を起動する
#[cfg(windows)]
fn claude_terminal(claude: &Path, dir: &Path) -> Command {
    // start の最初の引用符つきの引数は、窓の題名。/K で、終わっても窓を残す
    let mut command = Command::new("cmd");
    command.args(["/C", "start", "Claude Code", "cmd", "/K"]).arg(claude).current_dir(dir);
    quiet(&mut command);
    command
}

#[cfg(target_os = "macos")]
fn claude_terminal(_claude: &Path, dir: &Path) -> Command {
    // 端末に、コマンドを打たせる口は使わない。そのフォルダで端末を開くだけ（そこで claude と打つ）
    let mut command = Command::new("open");
    command.args(["-a", "Terminal"]).arg(dir);
    command
}

#[cfg(all(unix, not(target_os = "macos")))]
fn claude_terminal(claude: &Path, dir: &Path) -> Command {
    let mut command = Command::new("x-terminal-emulator");
    command.arg("-e").arg(claude).current_dir(dir);
    command
}

/// Windows で、間に入る cmd の黒い窓を出さない（Claude Code の端末の窓は、start が新しく開く）
fn quiet(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = command;
}

fn spawn(mut command: Command) -> Result<(), String> {
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map(|_| ()).map_err(|_| "open_failed".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_folders_that_exist_are_opened_and_app_names_are_fixed() {
        assert_eq!(open_in(OpenApp::Vscode, Path::new("/no/such/folder/maic")), Err("worktree_not_found".to_string()));
        assert_eq!(serde_json::from_str::<OpenApp>("\"vscode\"").unwrap(), OpenApp::Vscode);
        assert_eq!(serde_json::from_str::<OpenApp>("\"claude\"").unwrap(), OpenApp::Claude);
        assert!(serde_json::from_str::<OpenApp>("\"cmd\"").is_err());
    }
}
