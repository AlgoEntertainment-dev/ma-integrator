//! 0.6.0：作業場所の設定と、自分の MCP（B2）。
//!
//! 公式のアプリと同じく、作業者に、作業場所の設定（.claude の設定・フック・スキル、AGENTS.md など）と、
//! 利用者が CLI に登録した MCP を読ませる（作業場所ごとに切れる。既定はオン）。
//!
//! 守ること：
//! - その実行で作業者が書き換えた設定のファイルは、その実行では効かせない（始めたときの中身で動かす）。
//!   書き換わっていたら、それより後に起動するプロセスは、前と同じ「読ませない」形で動かす
//! - 自分の MCP は、名前だけを読む（設定の中の鍵・トークン・環境変数の値は、読まない・返さない）
//! - このアプリの見張り（Cursor・agy のフック）と、ぶつかるときは、見張りが勝つ（それらのツールは、今までどおり）

use std::path::Path;

use serde::Serialize;

use crate::agents::AgentKind;

/// 作業者の設定として読まれるフォルダ（どの深さにあっても）
const CONFIG_DIRS: &[&str] = &[".claude", ".codex", ".gemini", ".cursor", ".agents", ".agent", ".opencode", ".muse", ".grok", ".antigravity", ".deepseek", ".dsh", ".vscode"];
/// 作業者の設定・指示として読まれるファイル（どの深さにあっても）
const CONFIG_FILES: &[&str] =
    &[".mcp.json", "claude.md", "claude.local.md", "agents.md", "agents.override.md", "gemini.md", "opencode.json", "opencode.jsonc", ".cursorrules", ".geminiignore", ".cursorignore"];

/// 作業者の設定・指示のファイルか（場所は、`/` か `\` 区切りの相対の道）
pub fn is_agent_config_path(path: &str) -> bool {
    let p = path.replace('\\', "/").to_ascii_lowercase();
    let parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    let Some(name) = parts.last() else { return false };
    if CONFIG_FILES.contains(name) {
        return true;
    }
    parts[..parts.len() - 1].iter().any(|d| CONFIG_DIRS.contains(d))
}

/// その作業用のコピーで、作業者が書き換えた設定のファイル（base は、その実行の始まりのコミット）
pub fn changed_config_files(dir: &Path, base: &str) -> Vec<String> {
    crate::wsecrets::changed_files(dir, base).into_iter().filter(|f| is_agent_config_path(f)).collect()
}

/// MCP のサーバーの名前として、引数に入れてよい形か（英数字と - _ だけ）
pub fn valid_mcp_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 自分の MCP の名前を読める CLI（読み方を、公式の文書で確かめたもの）
pub fn lists_own_mcp(kind: AgentKind) -> bool {
    matches!(kind, AgentKind::Claude | AgentKind::Codex)
}

/// 作業場所の設定を、このアプリの起動のしかたで読ませられる CLI。
/// Cursor・agy は、このアプリの見張り（フック）が勝つので、今までどおり。WSL の中の Claude Code も、今までどおり
pub fn reads_project(kind: AgentKind) -> bool {
    matches!(kind, AgentKind::Claude | AgentKind::Codex | AgentKind::Muse | AgentKind::Opencode | AgentKind::Gemini)
}

/// JSON の、ある場所の下の mcpServers の名前だけ
fn json_server_names(value: &serde_json::Value) -> Vec<String> {
    value.get("mcpServers").and_then(|m| m.as_object()).map(|m| m.keys().cloned().collect()).unwrap_or_default()
}

/// Claude Code：利用者の MCP（~/.claude.json の mcpServers）と、作業場所の .mcp.json の名前。
/// ~/.claude.json からは、mcpServers の名前だけを取り出す（ほかの中身は、使わない・返さない）
pub fn claude_mcp_names(home: Option<&Path>, workspace: &Path) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    let read = |p: &Path| std::fs::read(p).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok());
    if let Some(user) = home.and_then(|h| read(&h.join(".claude.json"))) {
        names.extend(json_server_names(&user));
    }
    if let Some(project) = read(&workspace.join(".mcp.json")) {
        names.extend(json_server_names(&project));
    }
    tidy(names)
}

/// Codex CLI：利用者の設定（config.toml）の [mcp_servers.名前] の名前だけ
pub fn codex_mcp_names(config: &str) -> Vec<String> {
    let mut names = Vec::new();
    for line in config.lines().map(str::trim) {
        let Some(head) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) else { continue };
        let head = head.trim().trim_start_matches('[').trim_end_matches(']').trim();
        let Some(rest) = head.strip_prefix("mcp_servers.") else { continue };
        let name = if let Some(quoted) = rest.strip_prefix('"') { quoted.split('"').next().unwrap_or("") } else { rest.split('.').next().unwrap_or("") };
        names.push(name.trim().to_string());
    }
    tidy(names)
}

fn tidy(mut names: Vec<String>) -> Vec<String> {
    names.retain(|n| !n.trim().is_empty() && n.len() <= 128);
    let mut out: Vec<String> = Vec::new();
    for n in names {
        if !out.contains(&n) {
            out.push(n);
        }
    }
    out.truncate(50);
    out
}

/// 承認の画面に出す、自分の MCP（CLI ごとの名前）
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnMcp {
    pub claude: Vec<String>,
    pub codex: Vec<String>,
}

/// その作業場所で、作業者が読む自分の MCP の名前。作業場所の設定を読ませない（切った）ときは、空
pub fn own_mcp(workspace: &Path, on: bool) -> OwnMcp {
    if !on {
        return OwnMcp::default();
    }
    let home = crate::os::home_dir();
    OwnMcp { claude: claude_mcp_names(home.as_deref(), workspace), codex: crate::os::codex_user_config().map(|c| codex_mcp_names(&c)).unwrap_or_default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_paths_are_found_at_any_depth() {
        for p in [
            ".claude/settings.json",
            ".claude/hooks/x.sh",
            "CLAUDE.md",
            "sub/CLAUDE.md",
            "AGENTS.md",
            ".mcp.json",
            ".codex/config.toml",
            ".agents/skills/a/SKILL.md",
            "a\\.cursor\\rules.mdc",
            "opencode.json",
            "GEMINI.md",
            ".gemini/settings.json",
        ] {
            assert!(is_agent_config_path(p), "{p}");
        }
        for p in ["src/main.rs", "README.md", "claude.mdx", "docs/agents.txt", ".maic-notes.md", ".maic-shots/a.png", "settings.json"] {
            assert!(!is_agent_config_path(p), "{p}");
        }
    }

    #[test]
    fn codex_server_names_come_only_from_table_heads() {
        let config = "model = \"x\"\n[mcp_servers.docs]\ncommand = \"npx\"\n[mcp_servers.docs.env]\nAPI_KEY = \"secret-value\"\n[mcp_servers.\"my server\"]\nurl = \"http://x\"\n[profiles.a]\n";
        assert_eq!(codex_mcp_names(config), vec!["docs".to_string(), "my server".to_string()]);
    }

    #[test]
    fn claude_server_names_skip_everything_else() {
        let dir = crate::testdir::TestDir::new("maic-own-mcp", "names");
        let home = dir.path().join("home");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"x@example.com"},"mcpServers":{"github":{"env":{"TOKEN":"t"}}},"projects":{}}"#).unwrap();
        std::fs::write(ws.join(".mcp.json"), r#"{"mcpServers":{"db":{},"github":{}}}"#).unwrap();
        assert_eq!(claude_mcp_names(Some(&home), &ws), vec!["github".to_string(), "db".to_string()]);
        assert_eq!(claude_mcp_names(None, dir.path()), Vec::<String>::new());
        assert_eq!(own_mcp(&ws, false), OwnMcp::default());
    }

    #[test]
    fn only_plain_names_go_into_arguments() {
        assert!(valid_mcp_name("github-tools_2"));
        assert!(!valid_mcp_name("my server"));
        assert!(!valid_mcp_name("a\"b"));
        assert!(!valid_mcp_name(""));
    }
}
