//! 0.6.43：SSH で、別の PC（自分のサーバー・家のデスクトップなど）のサーバー版につなぐ。
//!
//! - この PC の OpenSSH の `ssh` を、新しいターミナルで、見えるように動かす（パスワード・鍵の合言葉・ワンタイムの番号は、ターミナルで人が入れる）。
//! - トンネルは、この PC の 127.0.0.1 だけで待ち受け、向こうの 127.0.0.1（サーバー版の入口。既定で、外からは届かない）へ通す。
//!   どちらの PC にも、外から入る口は開けない。
//! - アプリは、SSH の鍵・`~/.ssh/config`・パスワードを読まない（ssh と ssh-agent に任せる）。
//! - 動かすのは、ここで組み立てた1行だけ。画面から来る宛先と設定ファイルの場所は、使ってよい文字だけに限る（コマンドの差し込みを防ぐ）。
//! - つないだあとは、今までの「直接つなぐ」（組み合わせのコードと、端から端までの暗号化）を、そのまま使う。

use serde::{Deserialize, Serialize};

/// サーバー版の入口の既定（crates/server の listen.address の既定と同じ）
pub const DEFAULT_PORT: u16 = 8787;
/// 向こうの設定ファイルの、既定の場所
pub const DEFAULT_CONFIG: &str = "~/.config/multiaichat/server.toml";

/// 画面から来る、SSH でつなぐ内容
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPlan {
    /// `~/.ssh/config` の名前か、`利用者@宛先`
    pub host: String,
    /// この PC で待ち受ける口（127.0.0.1 だけ）
    pub local_port: u16,
    /// 向こうのサーバー版の入口
    pub remote_port: u16,
    /// start＝このターミナルで、向こうのサーバー版を起動する／tunnel＝トンネルだけ（向こうで、いつも動いているとき）
    pub mode: SshMode,
    /// 向こうの設定ファイルの場所（start のとき）
    #[serde(default)]
    pub config: String,
    /// 組み合わせのコードを出す（初めてつなぐとき。start のとき）
    #[serde(default)]
    pub pair: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SshMode {
    Start,
    Tunnel,
}

/// 宛先：`~/.ssh/config` の名前か `利用者@宛先`。英数字と `. _ - @` だけ。`-` で始まらない（ssh の指定に化けない）
pub fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 255
        && !host.starts_with('-')
        && !host.starts_with('@')
        && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@'))
        && host.matches('@').count() <= 1
}

/// 向こうの設定ファイルの場所：英数字と `~ / . _ -` だけ。`-` で始まらない（空白・引用符・`;`・`$` などは、使えない）
pub fn valid_config(path: &str) -> bool {
    !path.is_empty() && path.len() <= 300 && !path.starts_with('-') && path.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '~' | '/' | '.' | '_' | '-'))
}

/// 口：1024〜65535（管理者の権限が要る口は、使わない）
pub fn valid_port(port: u16) -> bool {
    port >= 1024
}

/// ターミナルで動かす1行。形が違えば、訳（画面の言葉の鍵）
pub fn command_line(plan: &SshPlan) -> Result<String, &'static str> {
    if !valid_host(&plan.host) {
        return Err("ssh_bad_host");
    }
    if !valid_port(plan.local_port) || !valid_port(plan.remote_port) {
        return Err("ssh_bad_port");
    }
    let forward = format!("-L 127.0.0.1:{}:127.0.0.1:{}", plan.local_port, plan.remote_port);
    let common = format!("ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 {forward}");
    Ok(match plan.mode {
        SshMode::Tunnel => format!("{common} -N {}", plan.host),
        SshMode::Start => {
            if !valid_config(&plan.config) {
                return Err("ssh_bad_config");
            }
            let pair = if plan.pair { " --pair" } else { "" };
            format!("{common} -t {} {} run --config {}{pair}", plan.host, crate::app::SERVER_NAME, plan.config)
        }
    })
}

/// 新しいターミナルで、SSH を始める（人がボタンを押して、1行を確かめたときだけ）。管理者の権限で動いているときは、しない
pub fn open(plan: &SshPlan) -> Result<(), String> {
    let line = command_line(plan).map_err(str::to_string)?;
    if crate::agents::elevated() {
        return Err(crate::agents::ERR_ADMIN.into());
    }
    crate::agents::cli_seat::open_shell(&line)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(host: &str, mode: SshMode) -> SshPlan {
        SshPlan { host: host.into(), local_port: 8787, remote_port: 8787, mode, config: DEFAULT_CONFIG.into(), pair: true }
    }

    #[test]
    fn the_line_only_forwards_between_the_two_loopbacks() {
        let line = command_line(&plan("devbox", SshMode::Tunnel)).unwrap();
        assert_eq!(line, "ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:8787:127.0.0.1:8787 -N devbox");
        let line = command_line(&plan("me@10.0.0.5", SshMode::Start)).unwrap();
        assert!(line.starts_with("ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:8787:127.0.0.1:8787 -t me@10.0.0.5 "));
        assert!(line.ends_with(" run --config ~/.config/multiaichat/server.toml --pair"));
        // 外から届く口（0.0.0.0・-g・-R）は、作らない
        assert!(!line.contains("0.0.0.0") && !line.contains(" -g") && !line.contains(" -R"));
    }

    #[test]
    fn hosts_and_paths_that_could_inject_are_refused() {
        for bad in ["", "-oProxyCommand=calc", "a b", "a;calc", "a|b", "a$(x)", "a`x`", "a\"b", "a'b", "@host", "a@b@c", "a&b", "a\nb", "ホスト"] {
            assert!(!valid_host(bad), "{bad:?}");
            assert_eq!(command_line(&plan(bad, SshMode::Tunnel)), Err("ssh_bad_host"));
        }
        for good in ["devbox", "me@10.0.0.5", "build-server.example.com", "u_1@h"] {
            assert!(valid_host(good), "{good}");
        }
        for bad in ["", "-c x", "a b", "a;b", "$HOME/x", "a`b`", "a|b", "a\"b"] {
            assert!(!valid_config(bad), "{bad:?}");
            assert_eq!(command_line(&SshPlan { config: bad.into(), ..plan("devbox", SshMode::Start) }), Err("ssh_bad_config"));
        }
        assert!(valid_config("~/.config/multiaichat/server.toml") && valid_config("/etc/multiaichat/server.toml"));
        // トンネルだけのときは、設定ファイルを見ない
        assert!(command_line(&SshPlan { config: String::new(), ..plan("devbox", SshMode::Tunnel) }).is_ok());
        assert_eq!(command_line(&SshPlan { local_port: 80, ..plan("devbox", SshMode::Tunnel) }), Err("ssh_bad_port"));
    }
}
