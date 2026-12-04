//! コーディングエージェント（Claude Code・Codex CLI・Antigravity CLI・Gemini CLI）を、作業場所で動かす。
//!
//! このアプリは、エージェントの中身（考え方・道具・ログイン）には手を出さない。受け持つのは、
//! 見つけて登録する／作業用のコピー（git worktree）を用意する／決まった引数で起動する／途中経過を流す／
//! 止める／差分を取る／テストを動かす／取り込む・残す・捨てる、まで。
//!
//! 安全の決まり：
//! - 起動するのは、設定画面で見つけて登録したエージェントだけ。場所は、このプログラムが自分で探したものだけ
//! - 画面とエンジンから渡せるのは「どの作業を、どのエージェントで、どんな指示で」だけ。コマンド行は渡せない
//! - シェル（sh -c、cmd /c）は通さない。引数は、ここで決まった形に組み立てる。指示の文章は、標準入力で渡す
//! - 書き換えは、作業用のコピー（worktree）の中だけ。ユーザーの作業中のフォルダ（いまのブランチ・未コミットの変更）には触れない
//! - このアプリに登録した API キーは、渡さない。各ツールのログインを切り替えてしまう環境変数も、渡さない
//! - エージェントの出力に出た秘密らしき文字列は、画面に渡す前・記録に残す前に伏せる
//! - git worktree は、作業を分けるだけで、隔離ではない。各エージェントの OS レベルの囲い（sandbox）が使えるときは、必ず使う。
//!   使えない組み合わせ（OS とエージェント）では、作業場所ごとの同意が無ければ、起動しない
//! - このアプリが管理者の権限で動いているときは、起動しない

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::os::{self, find_in, search_dirs};
use crate::proctree::{self, ProcessTree};
use crate::secret::Secret;
use crate::workspace::git;
use crate::wsl;

/// アプリが作るコミットの、作った人の名前（app.config.json から）
pub(crate) const AUTHOR_NAME: &str = concat!("user.name=", env!("MAIC_GIT_AUTHOR_NAME"));
pub(crate) const AUTHOR_EMAIL: &str = concat!("user.email=", env!("MAIC_GIT_AUTHOR_EMAIL"));

// ---- エージェントの種類と、起動のしかた ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentKind {
    Claude,
    Codex,
    /// Antigravity CLI（コマンドは agy）。Google の個人向けの提供は、Gemini CLI からこちらに移った
    Antigravity,
    /// Gemini CLI。企業向けの契約（Gemini Code Assist）・API キー・Vertex AI で、いまも使える
    Gemini,
    /// OpenCode（コマンドは opencode）。モデルは、利用者が OpenCode に登録したもの（ChatGPT のログイン・各社の API キー）
    Opencode,
    /// Cursor CLI（コマンドは cursor-agent か agent）。Cursor の契約で動く
    Cursor,
    /// DeepSeek Harness（コマンドは dsh）。DeepSeek の API キーでだけ動く
    Deepseek,
    /// Grok Build（コマンドは grok）。xAI の CLI
    Grok,
    /// Muse Code（コマンドは muse）。Meta の CLI。利用者が自分でログインした Meta のアカウント（または、自分の環境の API キー）で動く
    Muse,
    /// 0.6.33：GitHub Copilot CLI（コマンドは copilot）。利用者が `copilot login` でログインした GitHub の契約で動く。
    /// 契約の席（読むだけ）にだけ使う。作業者（ファイルを書き換える役）には、しない（build_args が断る）
    Copilot,
    /// 0.6.33：Kiro CLI（コマンドは kiro-cli）。AWS の CLI。利用者が `kiro-cli login` でログインしたアカウントで動く。
    /// 設定でオンにしたときだけ、契約の席（読むだけ）にする。作業者には、しない
    Kiro,
}

impl AgentKind {
    pub const ALL: [AgentKind; 11] = [
        AgentKind::Claude,
        AgentKind::Codex,
        AgentKind::Antigravity,
        AgentKind::Gemini,
        AgentKind::Opencode,
        AgentKind::Cursor,
        AgentKind::Deepseek,
        AgentKind::Grok,
        AgentKind::Muse,
        AgentKind::Copilot,
        AgentKind::Kiro,
    ];

    /// 0.6.33：契約の席にだけ使い、作業者にはしない種類（GitHub Copilot CLI・Kiro CLI）
    pub fn seat_only(self) -> bool {
        matches!(self, AgentKind::Copilot | AgentKind::Kiro)
    }

    /// 実行ファイルの名前（拡張子なし）。Cursor CLI は、新しい版が agent、古い版が cursor-agent
    fn commands(self) -> &'static [&'static str] {
        match self {
            AgentKind::Claude => &["claude"],
            AgentKind::Codex => &["codex"],
            AgentKind::Antigravity => &["agy"],
            AgentKind::Gemini => &["gemini"],
            AgentKind::Opencode => &["opencode"],
            AgentKind::Cursor => &["cursor-agent", "agent"],
            AgentKind::Deepseek => &["dsh"],
            AgentKind::Grok => &["grok"],
            AgentKind::Muse => &["muse"],
            AgentKind::Copilot => &["copilot"],
            AgentKind::Kiro => &["kiro-cli"],
        }
    }

    /// npm で入れたときのパッケージ名（npm で配っていないものは、空）
    fn npm_packages(self) -> &'static [&'static str] {
        match self {
            AgentKind::Claude => &["@anthropic-ai/claude-code"],
            AgentKind::Codex => &["@openai/codex"],
            // npm では配られていない（公式のインストーラーだけ）
            AgentKind::Antigravity | AgentKind::Cursor | AgentKind::Grok | AgentKind::Muse | AgentKind::Kiro => &[],
            AgentKind::Gemini => &["@google/gemini-cli"],
            // 0.6.33：公式の入れ方の1つ（npm install -g @github/copilot）。winget で入れたものは、copilot.exe
            AgentKind::Copilot => &["@github/copilot"],
            // 1.x は opencode-ai、2.x は @opencode/cli
            AgentKind::Opencode => &["@opencode/cli", "opencode-ai"],
            AgentKind::Deepseek => &["@deepseek-ai/dsh"],
        }
    }

    /// Windows の .cmd を、そのまま起動してよいツール（npm の入口ではなく、公式のインストーラーが置いた .cmd）。
    /// 引数は、決まった形のもの（英数字の指示・場所・モデルの名前）だけを渡す。
    /// 0.6.44：Muse Code の公式のインストーラーも、%LOCALAPPDATA%\Programs\muse に muse.cmd（PowerShell の起動台本を呼ぶ入口）を置く。
    /// npm の入口として本体を探すと見つからず、入れても「入っていません」のままだった
    fn direct_cmd(self) -> bool {
        matches!(self, AgentKind::Cursor | AgentKind::Muse)
    }

    /// Google のツールか。Google のツールは、API キーでだけ動かす
    /// （Google の規約が、ほかのアプリから動かすときは、個人の契約のログインではなく、API キーを使うよう求めているため）
    pub fn is_google(self) -> bool {
        matches!(self, AgentKind::Antigravity | AgentKind::Gemini)
    }
}

/// 見つけた（または登録した）エージェント。program は実行ファイルの場所、prefix は、その前に付ける引数
/// （npm で入れた JavaScript の入口を、node で動かすときの、その入口の場所）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub kind: AgentKind,
    pub program: String,
    #[serde(default)]
    pub prefix: Vec<String>,
    pub version: String,
    /** この OS で、OS の囲い（隔離）の中で動かせるか。保存はせず、読むたびに調べ直す */
    #[serde(default, skip_deserializing)]
    pub isolated: bool,
}

/// 各ツールのログインや接続先を切り替えてしまう環境変数。子プロセスには渡さない
/// （このアプリから起動したときも、ユーザーが自分でログインした契約で動くように）
pub const STRIPPED_ENV: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_PROFILE",
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_ORGANIZATION_ID",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_APPLICATION_CREDENTIALS",
    // Google のツールの、認証の方法を切り替える環境変数（個人の契約のログインや、gcloud の認証に、切り替わらないように）
    "GOOGLE_GENAI_USE_GCA",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "AGY_ADC_AUTH",
    "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
    // 0.6.9（D）：信頼の一覧・信頼の省略・既定の設定（利用者の環境のものは、渡さない。中継を渡すときは、アプリが決める）
    "GEMINI_CLI_TRUSTED_FOLDERS_PATH",
    "GEMINI_CLI_TRUST_WORKSPACE",
    "GEMINI_CLI_SYSTEM_DEFAULTS_PATH",
    "DEEPSEEK_API_KEY",
    "XAI_API_KEY",
    // Cursor CLI・OpenCode・Grok Build・DeepSeek Harness の、ログインや設定を切り替えるもの
    "CURSOR_API_KEY",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_PERMISSION",
    "OPENCODE_SERVER_PASSWORD",
    "GROK_API_KEY",
    "XAI_BASE_URL",
    "DEEPSEEK_BASE_URL",
    "DSH_HOME",
    // Muse Code の、ログインと枠（Contributor）を切り替えるもの。枠は、アプリが毎回、標準に決めて渡す
    "META_API_KEY",
    "MUSE_CONTRIBUTOR_MODE",
    "MUSE_HOME",
    // 0.6.33：GitHub Copilot CLI の、ログインを切り替えるもの（環境変数のトークンは、保存したログインより先に使われる）・
    // 設定の置き場・モデル・確認を全部飛ばす指定。GH_TOKEN・GITHUB_TOKEN は、ほかの道具でも使うので、ここには入れず、
    // 秘密らしい名前として外す（secret_like_name）。利用者が「渡す」にしていても、Copilot の席には渡さない（cli_seat）
    "COPILOT_GITHUB_TOKEN",
    "COPILOT_HOME",
    "COPILOT_MODEL",
    "COPILOT_ALLOW_ALL",
    // 0.6.33：Kiro CLI の、API キー（Pro 以上の、キーでの動かし方）と、設定の置き場
    "KIRO_API_KEY",
    "KIRO_HOME",
];

/// Google のツール（Antigravity CLI・Gemini CLI）に、渡してよい環境変数（API キーで動かすためのもの。それ以外は、渡さない）。
/// 値は、利用者が、自分の環境に入れたもの（このアプリに登録したキーは、ここには無い）
pub const GOOGLE_ENV: &[&str] = &["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"];

/// API キーで動かすのに、要るものが無い（後ろに、何が無いかを付ける。例：agent_key_required: GEMINI_API_KEY）
pub const ERR_KEY_REQUIRED: &str = "agent_key_required";
/// WSL の中の Claude Code は、API キーでは動かせない（環境変数を、WSL の中に渡していないため）
pub const ERR_KEY_WSL: &str = "agent_key_wsl_unsupported";

/// 認証に使う環境変数の読み方（テストで、差し替えられるように）
pub struct AuthSource {
    pub env: Box<dyn Fn(&str) -> Option<String>>,
}

impl AuthSource {
    /// このプロセスの環境変数と、利用者のホーム
    fn real() -> AuthSource {
        #[cfg(test)]
        if let Some(source) = tests::auth_override() {
            return source;
        }
        AuthSource { env: Box::new(|name| std::env::var(name).ok().filter(|v| !v.trim().is_empty())) }
    }
}

/// Antigravity CLI を、API キーで動かすための、その回だけの設定（起動の引数 --settings で渡す。保存されず、利用者の設定ファイルより強い）。
/// 公式の決まり：設定の modelProvider が gemini のときだけ、GEMINI_API_KEY を使う（環境変数だけでは、ログインのほうが使われる）。
/// 2026-11 に agy 1.5.10 で確かめた：これを渡すと、キーが無いときは「GEMINI_API_KEY が無い」と断り、ログインには進まない
pub const AGY_KEY_SETTINGS: &str = r#"{"modelProvider":"gemini"}"#;

/// Antigravity CLI に、その回だけ渡す設定（--settings。公式の文書の settings.json の項目）。利用者の設定より強い：
/// - API キーで動かす（AGY_KEY_SETTINGS）
/// - 確認の扱いを「たずねる」（request-review）に固定する。利用者の設定が「確認を全部飛ばす」でも、この回は飛ばさない。
///   画面を出さない動かし方なので、たずねる操作は、断られる（許したコマンドと、ファイルの書き換えだけが動く）
/// - 作業フォルダの外のファイルを、読ませない・書かせない
/// - 作業場所で「使ってよい」としたコマンドだけを許す（command(…) の形。引数を付けた形も足す。読めない決まりは、ツールが無視する）
/// - 0.6.29：login（利用者が設定で「契約のログインで動かす」にしたとき）は、API キーの指定を付けず、
///   契約の上限のあとに、買い足しの AI クレジットを使わない（useG1Credits。公式の docs/cli/credits）
/// - 0.8.47：mcp（中継の MCP を渡すとき）は、中継のサーバーの道具だけを許す（mcp(maic/*)。公式の docs/permissions）。
///   画面を出さない動かし方では、許していない MCP の道具は「たずねる」になり、断られるため
fn agy_session_settings(allowed: &[String], login: bool, mcp: bool) -> String {
    let mut settings: serde_json::Value = if login { serde_json::json!({ "useG1Credits": false }) } else { serde_json::from_str(AGY_KEY_SETTINGS).unwrap_or_else(|_| serde_json::json!({})) };
    settings["toolPermission"] = serde_json::json!("request-review");
    settings["allowNonWorkspaceAccess"] = serde_json::json!(false);
    let mut allow: Vec<String> = allowed.iter().map(|c| c.trim()).filter(|c| !c.is_empty()).flat_map(|c| [format!("command({c})"), format!("command({c} *)")]).collect();
    if mcp {
        allow.push(format!("mcp({RELAY_SERVER}/*)"));
    }
    if !allow.is_empty() {
        settings["permissions"] = serde_json::json!({ "allow": allow });
    }
    settings.to_string()
}

/// 0.8.47：agy の MCP の設定（公式の docs/mcp：全体は ~/.gemini/config/mcp_config.json、作業場所は .agents/mcp_config.json）
const AGY_MCP_HOME_FILE: &str = ".gemini/config/mcp_config.json";
const AGY_MCP_WORKSPACE_FILE: &str = ".agents/mcp_config.json";

/// 0.8.47：中継の MCP を、agy に渡す。この作業のためのホーム（作業用のコピーの外）の、全体の MCP の設定に、中継のサーバーだけを書く。
/// - ホームを作業ごとに替えているので、利用者の全体の MCP の設定（利用者のホームの下）は読まれない
/// - 設定のファイルの中で環境変数を置き換えるかは、公式の文書に無いので、合言葉はファイルに書く（DeepSeek Harness と同じ。
///   その作業だけで使える合言葉で、ファイルは作業用のコピーの外・持ち主だけが読める形。作業を片付けると、ホームごと消える）
/// - 作業場所が、もともと .agents/mcp_config.json を持っていれば、この回は、空の設定に替える（同じ名前のサーバーで、中継を上書きさせない。
///   終わったら、remove_agy_guard で元に戻す）。見張りも、中継の道具だけを通す
fn install_agy_mcp(home: &Path, worktree: &Path, ticket: &McpTicket) -> Result<(), String> {
    let storage = |e: std::io::Error| format!("storage: {e}");
    let config = serde_json::json!({
        "mcpServers": {
            RELAY_SERVER: {
                "serverUrl": ticket.url,
                "headers": { "Authorization": format!("Bearer {}", ticket.token.expose()) },
                "timeoutSeconds": RELAY_TOOL_TIMEOUT_SECS,
            }
        }
    });
    let file = home.join(AGY_MCP_HOME_FILE);
    fs::create_dir_all(file.parent().unwrap()).map_err(storage)?;
    maic_link::noise::write_private(&file, &serde_json::to_string_pretty(&config).map_err(|e| format!("storage: {e}"))?)?;
    let local = worktree.join(AGY_MCP_WORKSPACE_FILE);
    if local.exists() {
        fs::write(&local, br#"{"mcpServers":{}}"#).map_err(storage)?;
    }
    Ok(())
}

// ---- agy の見張り（.agents/hooks.json）と、作業ごとのメモの場所 ----
//
// 2026-11 に agy 1.5.10 で確かめた：
// - agy は、作業フォルダの .agents/hooks.json を読み、道具を使う前（PreToolUse）に、そこに書いたコマンドを動かす。
//   コマンドが {"decision":"deny","reason":…} を返すと、その呼び出しは断られる。設定の側には、断る決まりの一覧は無い
// - USERPROFILE と HOME を変えると、agy のメモ（brain・scratch・会話の記録・ログ）は、その下の .gemini/antigravity-cli に置かれる。
//   API キーで動かすので、ログインの情報は要らない（利用者のログインの情報がある場所は、動かさない・触らない）
// - 0.6.29：2026-12-01 に agy 1.5.12 で確かめた：USERPROFILE と HOME を変えても、利用者の契約のログインのまま動く
//   （ログインの情報は、このホームの下には無い。このアプリは、ログインの情報を読まない・写さない）。だから、契約で動かすときも、メモは作業ごとに分ける

/// その作業のための、見張りの決まりと agy のメモを置くフォルダ（作業用のコピーの外。作業を片付けると、消す）
pub fn agent_home_dir(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    data_root.join("agent-homes").join(run_id).join(task_id)
}

const AGY_HOOKS_FILE: &str = ".agents/hooks.json";

/// agy の作業用のコピーに、見張りのフックを置く。返すのは、agy に使わせるホームの場所。
/// 作業場所が、もともと .agents/hooks.json を持っていても、その中身は使わない（作業場所のフックは動かさない。終わったら、元に戻す）
fn install_agy_guard(data_root: &Path, run_id: &str, task_id: &str, worktree: &Path, commands: &WorkspaceCommands, request: &AgentRequest, version: &str) -> Result<PathBuf, String> {
    let storage = |e: std::io::Error| format!("storage: {e}");
    let root = agent_home_dir(data_root, run_id, task_id);
    let home = root.join("home");
    fs::create_dir_all(&home).map_err(storage)?;
    let policy = crate::agent_guard::GuardPolicy {
        worktree: worktree.to_string_lossy().into_owned(),
        home: home.to_string_lossy().into_owned(),
        allowed: commands.allowed.clone(),
        network: task_network(commands, request),
        images: request.images,
        subagents: request.subagents == Some(true),
        format: String::new(),
        // 0.8.47：中継の MCP（その作業で許したときだけ）。見張りは、中継の道具だけを通す
        mcp_url: request.mcp_ticket.as_ref().map(|t| t.url.clone()).unwrap_or_default(),
        agent_version: version.to_string(),
    };
    let policy_file = root.join("guard.json");
    fs::write(&policy_file, serde_json::to_vec_pretty(&policy).map_err(|e| format!("storage: {e}"))?).map_err(storage)?;
    let guard = write_guard_script(&root, &policy_file)?;
    let hooks = serde_json::json!({
        "maic-guard": {
            "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": format!("\"{}\"", guard.to_string_lossy()), "timeout": 30 }] }]
        }
    });
    let file = worktree.join(AGY_HOOKS_FILE);
    fs::create_dir_all(file.parent().unwrap()).map_err(storage)?;
    fs::write(&file, serde_json::to_vec_pretty(&hooks).map_err(|e| format!("storage: {e}"))?).map_err(storage)?;
    Ok(home)
}

const CURSOR_HOOKS_FILE: &str = ".cursor/hooks.json";
const CURSOR_CLI_FILE: &str = ".cursor/cli.json";
const CURSOR_MCP_FILE: &str = ".cursor/mcp.json";
/// Grok Build のプロジェクトの設定（中継の MCP を渡すときだけ置く。終わったら、元に戻す）
const GROK_CONFIG_FILE: &str = ".grok/config.toml";

/// Grok Build に、中継の MCP を渡す（作業用のコピーの .grok/config.toml。プロジェクトの設定が足せるのは、MCP と権限などだけ）。
/// 合言葉は、環境変数から読ませる（${MAIC_MCP_TOKEN}）。
/// 0.6.4（B5）：作業場所が、もともと同じファイルを持っていれば、その中身（作業場所の MCP・権限など）を残して、中継の分を足す
/// （作業場所の設定を読ませる方針。0.6.0 の B2）。安全に足せない形のときは、いままでどおり、中継の分だけにする
fn install_grok_mcp(worktree: &Path, url: &str) -> Result<(), String> {
    restore_or_remove(worktree, GROK_CONFIG_FILE);
    let file = worktree.join(GROK_CONFIG_FILE);
    let original = fs::read_to_string(&file).ok();
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
    let quote = |v: &str| serde_json::to_string(v).unwrap_or_default();
    let ours = format!(
        "[mcp_servers.{RELAY_SERVER}]\nurl = {}\nenabled = true\ntool_timeout_sec = {RELAY_TOOL_TIMEOUT_SECS}\n\n[mcp_servers.{RELAY_SERVER}.headers]\nAuthorization = {}\n",
        quote(url),
        quote(&format!("Bearer ${{{RELAY_TOKEN_ENV}}}"))
    );
    let text = original.as_deref().and_then(|o| merge_grok_config(o, &ours)).unwrap_or(ours);
    fs::write(&file, text).map_err(|e| format!("storage: {e}"))
}

/// 0.6.4（B5）：作業場所の .grok/config.toml に、中継の表を足す。作業場所が同じ名前（maic）の表を持っていれば、それは外す
/// （名前はアプリのもの）。mcp_servers を1行の表（mcp_servers = { … }）や、点でつないだ名前（mcp_servers.maic.url = …）で書いているときは、
/// 表を足すと TOML として壊れることがあるので、足さない（None）
fn merge_grok_config(original: &str, ours: &str) -> Option<String> {
    let ours_header = |name: &str| name == format!("mcp_servers.{RELAY_SERVER}") || name.starts_with(&format!("mcp_servers.{RELAY_SERVER}."));
    let mut kept = Vec::new();
    let mut table = String::new();
    let mut skipping = false;
    for line in original.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            // [表] と [[表の並び]]。名前の空白と引用符は外して比べる
            let name: String = trimmed.trim_start_matches('[').split(']').next().unwrap_or_default().chars().filter(|c| !c.is_whitespace() && *c != '"' && *c != '\'').collect();
            if trimmed.starts_with("[[") && name.starts_with("mcp_servers") {
                return None;
            }
            table = name;
            skipping = ours_header(&table);
            if skipping {
                continue;
            }
        } else if !skipping && !trimmed.starts_with('#') && !trimmed.is_empty() {
            let key: String = trimmed.split('=').next().unwrap_or_default().chars().filter(|c| !c.is_whitespace() && *c != '"' && *c != '\'').collect();
            let full = if table.is_empty() { key.clone() } else { format!("{table}.{key}") };
            // mcp_servers を1行の表や、点でつないだ名前で書いている
            if full == "mcp_servers" || (full.starts_with("mcp_servers.") && table != "mcp_servers" && !table.starts_with("mcp_servers.")) || full == format!("mcp_servers.{RELAY_SERVER}") {
                return None;
            }
        }
        if !skipping {
            kept.push(line);
        }
    }
    let mut text = kept.join("\n");
    while text.ends_with('\n') {
        text.pop();
    }
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str(&format!("# {}：この作業のあいだだけ足した中継（終わったら、元のファイルに戻す）\n", crate::app::DISPLAY_NAME));
    text.push_str(ours);
    Some(text)
}

/// DeepSeek Harness に、その回だけ重ねる設定（--patch の YAML）：モデル・Web の道具・中継の MCP。
/// dsh の MCP の設定は、環境変数を展開しないので、合言葉は、このファイルに書く（作業用のコピーの外。その作業だけで使えて、終わると無効になる。作業が終わったら、ファイルも消す）
pub fn deepseek_patch(model: Option<&str>, network: bool, mcp: Option<(&str, &str)>) -> String {
    let quote = |v: &str| serde_json::to_string(v).unwrap_or_default();
    let mut lines = Vec::new();
    if let Some(model) = model {
        lines.push(format!("- id: agent-default-model\n  config: {{ provider: deepseek-official, model: {} }}", quote(model)));
    }
    if !network {
        lines.push("- id: tool-web\n  config: { search: false, fetch: false }".to_string());
    }
    if let Some((url, token)) = mcp {
        lines.push(format!(
            "- id: mcp-{RELAY_SERVER}\n  name: '@deepseek-ai/dsh-mcp-client'\n  config: {{ serverName: {RELAY_SERVER}, transport: streamable-http, url: {}, headers: {{ Authorization: {} }}, toolCallTimeoutMs: {} }}",
            quote(url),
            quote(&format!("Bearer {token}")),
            RELAY_TOOL_TIMEOUT_SECS * 1000
        ));
    }
    if lines.is_empty() {
        String::new()
    } else {
        lines.join("\n") + "\n"
    }
}

/// 見張りの入口（このアプリ自身を --agent-guard で起動する、小さなスクリプト）を書く。返すのは、その場所
fn write_guard_script(root: &Path, policy_file: &Path) -> Result<PathBuf, String> {
    let storage = |e: std::io::Error| format!("storage: {e}");
    let exe = std::env::current_exe().map_err(storage)?;
    if cfg!(windows) {
        // バッチの中では、% が変数の印になるので、2つ重ねる
        let quote = |p: &Path| format!("\"{}\"", p.to_string_lossy().replace('%', "%%"));
        let guard = root.join("guard.cmd");
        fs::write(&guard, format!("@{} --agent-guard {}\r\n", quote(&exe), quote(policy_file))).map_err(storage)?;
        Ok(guard)
    } else {
        let quote = |p: &Path| format!("'{}'", p.to_string_lossy().replace('\'', "'\\''"));
        let guard = root.join("guard.sh");
        fs::write(&guard, format!("#!/bin/sh\nexec {} --agent-guard {}\n", quote(&exe), quote(policy_file))).map_err(storage)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&guard, fs::Permissions::from_mode(0o700)).map_err(storage)?;
        }
        Ok(guard)
    }
}

/// Cursor CLI の作業用のコピーに、見張りのフック（.cursor/hooks.json）と、コマンドの決まり（.cursor/cli.json）を置く。
/// フックは、コマンドを動かす前・ファイルを読む前・道具を使う前・MCP を使う前に、このアプリを起動する。判定できないときは、断る（failClosed）。
/// 作業場所が、もともと .cursor/ を持っていても、その中身は使わない（終わったら、元に戻す）
fn install_cursor_guard(data_root: &Path, run_id: &str, task_id: &str, worktree: &Path, commands: &WorkspaceCommands, request: &AgentRequest) -> Result<(), String> {
    let storage = |e: std::io::Error| format!("storage: {e}");
    let root = agent_home_dir(data_root, run_id, task_id);
    fs::create_dir_all(&root).map_err(storage)?;
    let policy = crate::agent_guard::GuardPolicy {
        worktree: worktree.to_string_lossy().into_owned(),
        home: String::new(),
        allowed: commands.allowed.clone(),
        network: task_network(commands, request),
        images: request.images,
        subagents: request.subagents == Some(true),
        format: "cursor".into(),
        // 中継の MCP（その作業で許したときだけ）。見張りは、このサーバーへの呼び出しだけを通す
        mcp_url: request.mcp_ticket.as_ref().map(|t| t.url.clone()).unwrap_or_default(),
        agent_version: String::new(),
    };
    let policy_file = root.join("guard.json");
    fs::write(&policy_file, serde_json::to_vec_pretty(&policy).map_err(|e| format!("storage: {e}"))?).map_err(storage)?;
    let guard = write_guard_script(&root, &policy_file)?;
    let hook = serde_json::json!([{ "command": format!("\"{}\"", guard.to_string_lossy()), "timeout": 30, "failClosed": true }]);
    let hooks = serde_json::json!({
        "version": 1,
        "hooks": { "beforeShellExecution": hook, "beforeReadFile": hook, "preToolUse": hook, "beforeMCPExecution": hook }
    });
    // 使ってよいコマンドだけを許し、秘密が入りがちな場所と、見張りのファイルを、読ませない・書かせない（deny が勝つ）
    let allow: Vec<String> = commands.allowed.iter().map(|c| c.trim()).filter(|c| !c.is_empty()).flat_map(|c| [format!("Shell({c})"), format!("Shell({c} *)")]).collect();
    let mut deny: Vec<String> = SECRET_DIRS.iter().map(|dir| format!("Read({dir}/**)")).collect();
    deny.extend(["Write(.cursor/**)", "Write(.git/**)", "Write(MAIC_TASK.md)", "Write(MAIC_NOTES.md)"].map(String::from));
    let cli = serde_json::json!({ "permissions": { "allow": allow, "deny": deny } });
    let mut files = vec![(CURSOR_HOOKS_FILE, hooks), (CURSOR_CLI_FILE, cli)];
    // 中継の MCP：作業用のコピーの .cursor/mcp.json に、そのサーバーだけを書く。合言葉は、環境変数から読ませる
    if let Some(ticket) = &request.mcp_ticket {
        let mcp = serde_json::json!({ "mcpServers": { RELAY_SERVER: { "url": ticket.url, "headers": { "Authorization": format!("Bearer ${{env:{RELAY_TOKEN_ENV}}}") } } } });
        restore_or_remove(worktree, CURSOR_MCP_FILE);
        files.push((CURSOR_MCP_FILE, mcp));
    }
    for (name, value) in files {
        let file = worktree.join(name);
        fs::create_dir_all(file.parent().unwrap()).map_err(storage)?;
        fs::write(&file, serde_json::to_vec_pretty(&value).map_err(|e| format!("storage: {e}"))?).map_err(storage)?;
    }
    Ok(())
}

/// 指示の文章を、作業用のコピーに、読むだけのファイルとして置く（Cursor CLI。コミットの前に外す）
fn write_task_file(worktree: &Path, prompt: &str) -> Result<(), String> {
    restore_or_remove(worktree, TASK_FILE);
    let file = worktree.join(TASK_FILE);
    fs::write(&file, prompt).map_err(|e| format!("storage: {e}"))?;
    if let Ok(meta) = fs::metadata(&file) {
        let mut perms = meta.permissions();
        perms.set_readonly(true);
        let _ = fs::set_permissions(&file, perms);
    }
    Ok(())
}

/// アプリが置いたファイルを外す。作業場所が、もともと同じ名前のファイルを持っていれば、元に戻す
fn restore_or_remove(worktree: &Path, name: &str) {
    let file = worktree.join(name);
    if !file.exists() {
        return;
    }
    if let Ok(meta) = fs::metadata(&file) {
        let mut perms = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        let _ = fs::set_permissions(&file, perms);
    }
    if git(worktree, &["ls-files", "--error-unmatch", name]).is_ok() {
        let _ = git(worktree, &["checkout", "HEAD", "--", name]);
    } else {
        let _ = fs::remove_file(&file);
        // そのために作ったフォルダが空なら、消す（ほかのファイルがあれば、残す）
        if let Some(parent) = file.parent().filter(|p| *p != worktree) {
            let _ = fs::remove_dir(parent);
        }
    }
}

/// 見張りのフック（agy・Cursor CLI）と、指示のファイルを、全部外す。コミットと差分の前に、必ず呼ぶ
fn remove_guards(worktree: &Path) {
    remove_agy_guard(worktree);
    for name in [CURSOR_HOOKS_FILE, CURSOR_CLI_FILE, CURSOR_MCP_FILE, GROK_CONFIG_FILE, TASK_FILE] {
        restore_or_remove(worktree, name);
    }
}

/// エージェントに読ませる、作業ノートの「決めたこと」の写し（作業用のコピーの中。読むだけ。コミットと差分には入れない）
pub const NOTES_FILE: &str = "MAIC_NOTES.md";
/// 作業ノートの写しの長さの上限（文字）
const MAX_NOTES_CHARS: usize = 20_000;

fn write_notes(worktree: &Path, text: &str) -> Result<(), String> {
    let file = worktree.join(NOTES_FILE);
    remove_notes(worktree);
    let body: String = text.chars().take(MAX_NOTES_CHARS).collect();
    fs::write(&file, format!("# この会話の決めたこと（{} の作業ノートの写し。読むだけ。書き換えても、記録には入りません）\n\n{body}\n", crate::app::DISPLAY_NAME))
        .map_err(|e| format!("storage: {e}"))?;
    if let Ok(meta) = fs::metadata(&file) {
        let mut perms = meta.permissions();
        perms.set_readonly(true);
        let _ = fs::set_permissions(&file, perms);
    }
    Ok(())
}

/// 作業ノートの写しを外す（作業場所が、同じ名前のファイルを持っていれば、元に戻す）
fn remove_notes(worktree: &Path) {
    let file = worktree.join(NOTES_FILE);
    if !file.exists() {
        return;
    }
    if let Ok(meta) = fs::metadata(&file) {
        let mut perms = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        let _ = fs::set_permissions(&file, perms);
    }
    if git(worktree, &["ls-files", "--error-unmatch", NOTES_FILE]).is_ok() {
        let _ = git(worktree, &["checkout", "HEAD", "--", NOTES_FILE]);
    } else {
        let _ = fs::remove_file(&file);
    }
}

/// 0.5.6：差し戻しの写しを置くフォルダ（作業用のコピーの中。読むだけ。コミットの前に外す）
pub const SHOTS_DIR: &str = ".maic-shots";
/// 置く写しの数の上限
const MAX_PLACED_SHOTS: usize = 6;

/// 写しのファイルの名前か（英数字と - _ . だけ。画像の拡張子）
pub fn valid_shot_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.is_empty()
        && name.len() <= 80
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && (lower.ends_with(".jpg") || lower.ends_with(".jpeg") || lower.ends_with(".png") || lower.ends_with(".webp"))
}

/// 0.6.52：リンク（シンボリックリンク・ジャンクション）か。たどらずに見る
fn is_link_at(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt as _;
            // FILE_ATTRIBUTE_REPARSE_POINT（ジャンクションも、これで見分ける）
            if meta.file_attributes() & 0x400 != 0 {
                return true;
            }
        }
        meta.file_type().is_symlink()
    })
}

/// 0.6.52：リンクそのものだけを外す（指している先には、触らない）
fn unlink_only(path: &Path) -> Result<(), String> {
    if fs::remove_dir(path).is_ok() || fs::remove_file(path).is_ok() {
        return Ok(());
    }
    Err(ERR_BAD_PATH.into())
}

fn write_shots(worktree: &Path, sources: &[(String, PathBuf)]) -> Result<(), String> {
    let dir = worktree.join(SHOTS_DIR);
    // 0.6.52：作業者が、置き場を、外のフォルダへのリンクに変えていたら、たどらずに外す（アプリが、作業用のコピーの外に書かないように）
    if is_link_at(&dir) {
        unlink_only(&dir)?;
    }
    fs::create_dir_all(&dir).map_err(|e| format!("storage: {e}"))?;
    for (name, source) in sources.iter().take(MAX_PLACED_SHOTS) {
        if !valid_shot_file(name) {
            return Err(ERR_BAD_PATH.into());
        }
        let target = dir.join(name);
        // 0.6.52：同じ名前のものが先にあれば、外してから写す（リンクなら、リンクだけを外す。たどって、外のファイルを上書きしない）
        if fs::symlink_metadata(&target).is_ok() {
            if is_link_at(&target) {
                unlink_only(&target)?;
            } else {
                if let Ok(meta) = fs::metadata(&target) {
                    let mut perms = meta.permissions();
                    #[allow(clippy::permissions_set_readonly_false)]
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(&target, perms);
                }
                fs::remove_file(&target).map_err(|e| format!("storage: {e}"))?;
            }
        }
        fs::copy(source, &target).map_err(|e| format!("storage: {e}"))?;
        if let Ok(meta) = fs::metadata(&target) {
            let mut perms = meta.permissions();
            perms.set_readonly(true);
            let _ = fs::set_permissions(&target, perms);
        }
    }
    Ok(())
}

/// 差し戻しの写しを外す（作業場所が、同じ名前のフォルダを git で持っていれば、触らない）
fn remove_shots(worktree: &Path) {
    let dir = worktree.join(SHOTS_DIR);
    // 0.6.52：置き場がリンクなら、リンクだけを外す（指している先のファイルの、読むだけの印を外さない）
    if is_link_at(&dir) {
        if git(worktree, &["ls-files", "--error-unmatch", SHOTS_DIR]).is_err() {
            let _ = unlink_only(&dir);
        }
        return;
    }
    if !dir.is_dir() || git(worktree, &["ls-files", "--error-unmatch", SHOTS_DIR]).is_ok() {
        return;
    }
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if is_link_at(&entry.path()) {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                let mut perms = meta.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = fs::set_permissions(entry.path(), perms);
            }
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

/// 見張りのフックを外す（作業場所がもともと持っていた .agents/hooks.json は、元に戻す）。コミットと差分の前に、必ず呼ぶ
/// 0.8.47：中継の MCP のために空にした .agents/mcp_config.json も、元に戻す
fn remove_agy_guard(worktree: &Path) {
    if worktree.join(AGY_MCP_WORKSPACE_FILE).exists() && git(worktree, &["ls-files", "--error-unmatch", AGY_MCP_WORKSPACE_FILE]).is_ok() {
        let _ = git(worktree, &["checkout", "HEAD", "--", AGY_MCP_WORKSPACE_FILE]);
    }
    let file = worktree.join(AGY_HOOKS_FILE);
    if !file.exists() {
        return;
    }
    if git(worktree, &["ls-files", "--error-unmatch", AGY_HOOKS_FILE]).is_ok() {
        let _ = git(worktree, &["checkout", "HEAD", "--", AGY_HOOKS_FILE]);
    } else {
        let _ = fs::remove_file(&file);
        // 見張りのために作ったフォルダが空なら、消す（ほかのファイルがあれば、残す）
        let _ = fs::remove_dir(file.parent().unwrap());
    }
}

/// エージェントを、どの認証で動かすかを決めて、子プロセスに足す環境変数を返す。
/// - Claude Code・Codex CLI：ふだんは、何も足さない（利用者が、そのツールで自分でログインした契約で動く）。
///   `api_key_auth`（サーバーの設定で決める。画面やエンジンからは、指定できない）のときだけ、この PC・サーバーの環境変数の API キーを渡す
/// - Google のツール（Antigravity CLI・Gemini CLI）：**API キーでだけ動かす。** 個人の契約のログインでは、起動しない。
///   （0.6.29：Antigravity CLI は、利用者が設定で「契約のログインで動かす」にしたときだけ、ここを通らず、キーを渡さずに動かす。run_agent）
///   API キーが無いときは、起動の前に断る。`app_google_key` は、このアプリに登録した Google のキー
///   （利用者が設定で「使わせる」にしたときだけ、Rust 側が渡す。画面やエンジンからは、指定できない）。あれば、環境変数より先に使う
/// - OpenCode・Grok Build：ふだんは、何も足さない（利用者が、そのツールでログインした契約・登録したキーで動く）。
///   `app_key`（利用者が設定で「このアプリのキーを渡す」にしたときだけ、Rust 側が入れる）があれば、それを渡す
/// - Cursor CLI：何も足さない（Cursor の契約のログインで動く）
/// - DeepSeek Harness：API キーでだけ動く。`app_key` か、利用者の環境変数の DEEPSEEK_API_KEY。
///   画面を出さない動かし方（headless）は、dsh の画面で保存したキーを使わない（公式の headless の説明。環境変数・<作業フォルダ>/.env・$DSH_HOME/.env の順）
/// - Muse Code：何も足さない（利用者が `muse` を起動してサインインした Meta のアカウントで動く。このアプリに Meta のキーは無い）
fn agent_auth_env(
    kind: AgentKind,
    api_key_auth: bool,
    app_google_key: Option<&Secret>,
    app_key: Option<&(String, Secret)>,
    data_root: &Path,
    source: &AuthSource,
) -> Result<Vec<(String, String)>, String> {
    let get = |name: &str| (source.env)(name);
    let need = |name: &str| get(name).ok_or_else(|| format!("{ERR_KEY_REQUIRED}: {name}"));
    let pair = |name: &str, value: String| (name.to_string(), value);
    let app_key_pair = app_key.filter(|(_, key)| !key.expose().trim().is_empty()).map(|(name, key)| pair(name, key.expose().to_string()));
    let app_key = app_google_key.map(|key| key.expose().to_string()).filter(|key| !key.trim().is_empty());
    match kind {
        AgentKind::Opencode | AgentKind::Grok => Ok(app_key_pair.into_iter().collect()),
        // 0.6.33：GitHub Copilot CLI・Kiro CLI は、作業者にしない（build_args が断る）。席は、利用者のログインのまま
        AgentKind::Cursor | AgentKind::Muse | AgentKind::Copilot | AgentKind::Kiro => Ok(Vec::new()),
        AgentKind::Deepseek => Ok(app_key_pair.or_else(|| get("DEEPSEEK_API_KEY").map(|key| pair("DEEPSEEK_API_KEY", key))).into_iter().collect()),
        AgentKind::Claude if api_key_auth => Ok(vec![pair("ANTHROPIC_API_KEY", need("ANTHROPIC_API_KEY")?)]),
        // Codex CLI は、画面を出さない動かし方（codex exec）でだけ、CODEX_API_KEY を読む
        AgentKind::Codex if api_key_auth => Ok(vec![pair("CODEX_API_KEY", get("CODEX_API_KEY").or_else(|| get("OPENAI_API_KEY")).ok_or_else(|| format!("{ERR_KEY_REQUIRED}: CODEX_API_KEY"))?)]),
        AgentKind::Claude | AgentKind::Codex => Ok(Vec::new()),
        // 「API キーで動かす」設定は、起動の引数（AGY_KEY_SETTINGS）で、その回だけ渡す（build_args）
        AgentKind::Antigravity => Ok(vec![pair(
            "GEMINI_API_KEY",
            match app_key {
                Some(key) => key,
                None => need("GEMINI_API_KEY")?,
            },
        )]),
        AgentKind::Gemini => {
            // Google AI Studio のキー（このアプリに登録したもの・GEMINI_API_KEY）か、Vertex AI のキー（GOOGLE_API_KEY）
            let (auth, mut env) = match (app_key.or_else(|| get("GEMINI_API_KEY")), get("GOOGLE_API_KEY")) {
                (Some(key), _) => ("gemini-api-key", vec![pair("GEMINI_API_KEY", key)]),
                (None, Some(key)) => ("vertex-ai", vec![pair("GOOGLE_API_KEY", key), pair("GOOGLE_GENAI_USE_VERTEXAI", "true".into())]),
                (None, None) => return Err(format!("{ERR_KEY_REQUIRED}: GEMINI_API_KEY")),
            };
            if auth == "vertex-ai" {
                for name in ["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"] {
                    if let Some(value) = get(name) {
                        env.push(pair(name, value));
                    }
                }
            }
            // 認証の種類を、設定で固定する（Gemini CLI の「システムの設定」は、利用者の設定より強い。
            // 保存してあるログインがあっても、API キー以外では、動かない）。利用者の設定ファイルには、触れない
            let dir = data_root.join("agents");
            fs::create_dir_all(&dir).map_err(|e| format!("storage: {e}"))?;
            let file = dir.join(format!("gemini-auth-{auth}.json"));
            let settings = serde_json::json!({ "security": { "auth": { "selectedType": auth, "enforcedType": auth } } });
            fs::write(&file, serde_json::to_vec_pretty(&settings).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
            env.push(pair("GEMINI_CLI_SYSTEM_SETTINGS_PATH", file.to_string_lossy().into_owned()));
            Ok(env)
        }
    }
}

/// そのモデルは、この組み合わせでは使えない（OpenCode で Anthropic のモデル：Claude の契約を、ほかのツールで使わせないため）
pub const ERR_MODEL_FORBIDDEN: &str = "agent_model_forbidden";
pub const ERR_BAD_MODEL: &str = "agent_bad_model";

/// モデルの名前の形（提供元/モデル・版の番号など）。引数に、そのまま入るので、決まった文字だけ
pub fn valid_model(model: &str) -> bool {
    model.len() <= 100 && model.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) && model.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '@'))
}

/// モデルを、そのエージェントで使ってよいか。
/// OpenCode で、Anthropic のモデル（anthropic/…・claude を含む名前）は、選べない。
/// Anthropic は、Claude の個人の契約（Free・Pro・Max）のログインを、ほかのツールで使うことを認めていない。
/// OpenCode が、どのログインで Anthropic につなぐかは、このアプリからは分からないので、モデルごと断る（DECISIONS「0.5.0」）
pub fn check_model(kind: AgentKind, model: Option<&str>) -> Result<(), String> {
    let Some(model) = model else {
        return Ok(());
    };
    if !valid_model(model) {
        return Err(ERR_BAD_MODEL.into());
    }
    let lower = model.to_ascii_lowercase();
    if kind == AgentKind::Opencode && (lower.starts_with("anthropic/") || lower.contains("claude")) {
        return Err(ERR_MODEL_FORBIDDEN.into());
    }
    Ok(())
}

/// 「このアプリのキーを渡す」にしたとき、どの会社のキーを、どの環境変数で渡すか（このアプリの接続先のID と、環境変数の名前）。
/// OpenCode は、モデルの提供元（provider/model の provider）で決まる。分からない提供元には、渡さない
pub fn app_key_target(kind: AgentKind, model: Option<&str>) -> Option<(&'static str, &'static str)> {
    match kind {
        AgentKind::Deepseek => Some(("deepseek", "DEEPSEEK_API_KEY")),
        AgentKind::Grok => Some(("xai", "XAI_API_KEY")),
        AgentKind::Opencode => match model?.split('/').next()?.to_ascii_lowercase().as_str() {
            "openai" => Some(("openai", "OPENAI_API_KEY")),
            "deepseek" => Some(("deepseek", "DEEPSEEK_API_KEY")),
            "xai" => Some(("xai", "XAI_API_KEY")),
            "google" => Some(("google", "GOOGLE_GENERATIVE_AI_API_KEY")),
            "openrouter" => Some(("openrouter", "OPENROUTER_API_KEY")),
            _ => None,
        },
        _ => None,
    }
}

pub const ERR_UNSAFE_MODE: &str = "agent_unsafe_mode";
pub const ERR_PROMPT_TOO_LONG: &str = "agent_prompt_too_long";

/// 指示の文章を引数で渡すエージェントでの、指示の長さの上限（バイト）。Windows は、コマンド行の全体が約3万2千字までのため
pub const MAX_ARG_PROMPT: usize = 24_000;

/// Antigravity CLI が「確認を全部飛ばす」設定で動いていることを示す、出力の中の印。
/// このアプリは、その指定を付けない。利用者の設定で有効になっていたら、動かさずに止める
pub fn is_unsafe_mode_line(kind: AgentKind, line: &str) -> bool {
    kind == AgentKind::Antigravity && line.contains("\"permission_mode\"") && line.replace(' ', "").contains("\"permission_mode\":\"always-proceed\"")
}

pub const ERR_NOT_REGISTERED: &str = "agent_not_registered";
/// 0.6.33：契約の席にだけ使う CLI（GitHub Copilot CLI・Kiro CLI）を、作業者として動かそうとした
pub const ERR_SEAT_ONLY: &str = "agent_seat_only";
pub const ERR_BAD_ID: &str = "agent_bad_id";
pub const ERR_BAD_COMMAND: &str = "agent_bad_command";
pub const ERR_NOT_GIT: &str = "workspace_not_git";
/// 0.6.13：作業場所の git に、コミットが1つも無い（作業用のコピーを作る元が無い）
pub const ERR_NO_COMMITS: &str = "workspace_no_commits";
pub const ERR_NEEDS_CONSENT: &str = "agent_needs_consent";
pub const ERR_ADMIN: &str = "agent_admin_refused";

// ---- 隔離（OS の囲い） ----
//
// 調べたこと（2026-11、各ツールの公式ドキュメントと、入っている版の --help）：
// - Codex CLI：macOS は Seatbelt、Linux は bubblewrap＋seccomp、Windows は専用の囲い（config.toml の [windows] sandbox で設定済みのとき）。
//   `--sandbox workspace-write` で、書き込みは作業フォルダと一時フォルダだけ、ネットワークは既定で使えない
// - Claude Code：macOS は Seatbelt、Linux は bubblewrap（bubblewrap と socat が要る）。Windows には、囲いが無い。
//   囲いは、設定（--settings の JSON）で有効にする。囲いが効くのはシェルのコマンドだけなので、ファイルを読む道具には、別に「読ませない場所」を指定する
// - Antigravity CLI：macOS は Seatbelt、Linux は名前空間、Windows は AppContainer（新しい Windows 11 だけ）。`--sandbox` を付けるが、
//   使えない環境では、黙って囲いなしで動く（公式の文書）。入っていないので確かめられず、どの OS でも「隔離できない」として扱う
// - Gemini CLI：macOS は Seatbelt、それ以外は Docker などが要る。入っていないので確かめられず、どの OS でも「隔離できない」として扱う

/** この OS で、そのエージェントを OS の囲いの中で動かせるか。動かせないものは、作業場所ごとの同意が無ければ起動しない（OS ごとの違いは os.rs） */
pub fn is_isolated(kind: AgentKind) -> bool {
    match kind {
        AgentKind::Codex => os::codex_sandbox(),
        AgentKind::Claude => os::claude_sandbox(),
        // 入っていないので、囲いの効き方を確かめられない。どの OS でも「隔離できない」として扱う。
        // OpenCode・DeepSeek Harness・Grok Build には、OS の囲いが無い。Cursor CLI は、Windows に囲いが無く、ほかの OS でも確かめていない
        // Muse Code の囲い（Windows の独自の囲いなど）も、入っていないので確かめられない
        // GitHub Copilot CLI・Kiro CLI は、作業者にしない（席は、読むだけ）
        AgentKind::Antigravity | AgentKind::Gemini | AgentKind::Opencode | AgentKind::Cursor | AgentKind::Deepseek | AgentKind::Grok | AgentKind::Muse | AgentKind::Copilot | AgentKind::Kiro => false,
    }
}

/**
 * 起動してよいかを確かめる：
 * - 管理者の権限で動いているときは、起動しない
 * - 隔離できないエージェントは、その作業場所で使うことに同意していなければ、起動しない
 */
pub fn check_launch(kind: AgentKind, commands: &WorkspaceCommands, isolated: bool, elevated: bool) -> Result<(), String> {
    if elevated {
        return Err(ERR_ADMIN.into());
    }
    if !isolated && !commands.consent.contains(&kind) {
        return Err(ERR_NEEDS_CONSENT.into());
    }
    Ok(())
}

/** 秘密が入りがちな場所。囲いの中のコマンドにも、ファイルを読む道具にも、読ませない */
const SECRET_DIRS: &[&str] = &["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gcloud", "~/.azure", "~/.kube", "~/.docker"];

/** Claude Code に渡す設定（--settings の JSON）。囲いを有効にし、囲いの外でのコマンドの実行を許さない */
fn claude_settings(sandbox: bool, allowed: Option<&[String]>, network: bool) -> String {
    let deny: Vec<String> = SECRET_DIRS.iter().map(|dir| format!("Read({dir}/**)")).collect();
    let mut settings = serde_json::json!({ "permissions": { "deny": deny } });
    // 使ってよいコマンドを、引数ではなく設定に書く（WSL の中で動かすとき。記号を含む引数を、wsl.exe 越しに渡さないため）
    if let Some(allowed) = allowed {
        let allow: Vec<String> = allowed.iter().flat_map(|c| [format!("Bash({})", c.trim()), format!("Bash({} *)", c.trim())]).collect();
        settings["permissions"]["allow"] = serde_json::json!(allow);
    }
    if sandbox {
        settings["sandbox"] = serde_json::json!({
            "enabled": true,
            // 囲いを使えない環境では、動かさずに終わる（囲いなしで動かさない）
            "failIfUnavailable": true,
            "autoAllowBashIfSandboxed": true,
            // 囲いの外でコマンドを動かす抜け道を、使わせない
            "allowUnsandboxedCommands": false,
            "filesystem": { "denyRead": SECRET_DIRS },
            // ネットワークは、その作業でネットを許したときだけ、部品の置き場（よく使われるもの）を許す。許していなければ、1つも書かない
            "network": { "allowedDomains": if network { PACKAGE_HOSTS.to_vec() } else { Vec::new() } },
        });
    }
    settings.to_string()
}

/// ネットを許した作業で、囲いの中のコマンドに許す宛先（部品の置き場。Claude Code の sandbox.network.allowedDomains）
pub const PACKAGE_HOSTS: [&str; 12] = [
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "pypi.org",
    "files.pythonhosted.org",
    "crates.io",
    "index.crates.io",
    "static.crates.io",
    "github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "proxy.golang.org",
    "repo.maven.apache.org",
];

/// 中継の MCP を、その回だけ渡せるエージェント（公式の文書・ソースで、渡し方を確かめられたもの。DECISIONS.md）。
/// Muse Code（-c での書き方が未確認）は、渡さない
pub fn relay_supported(kind: AgentKind) -> bool {
    // 0.6.9（D）：Gemini CLI は、その回だけの「システムの設定」の mcpServers と、その回だけの信頼の一覧（GEMINI_CLI_TRUSTED_FOLDERS_PATH）で渡す
    // 0.8.47：Antigravity CLI は、作業ごとのホームの全体の MCP の設定（install_agy_mcp）と、その回だけの許可（--settings の mcp(maic/*)）で渡す
    matches!(kind, AgentKind::Claude | AgentKind::Codex | AgentKind::Opencode | AgentKind::Cursor | AgentKind::Deepseek | AgentKind::Grok | AgentKind::Gemini | AgentKind::Antigravity)
}

/// OpenCode の版の、いちばん上の数（読めなければ 1）
pub fn opencode_major(version: &str) -> u32 {
    version.trim_start_matches(|c: char| !c.is_ascii_digit()).split('.').next().and_then(|v| v.parse().ok()).unwrap_or(1)
}

/// 0.6.3（B）：中継の MCP の道具の呼び出しを、その回だけ待つ時間（内蔵ブラウザで、人の答えを 10 分まで待つため。少し余らせる）
pub const RELAY_TOOL_TIMEOUT_SECS: u64 = 12 * 60;

/// 0.6.3（B）：道具の呼び出しの待ち時間を、その回だけ（利用者の設定を書き換えずに）延ばせる CLI。
/// Claude Code（--mcp-config のサーバーの timeout）・Codex（-c の tool_timeout_sec）・Grok Build（作業用のコピーの .grok/config.toml）・
/// DeepSeek Harness（--patch の toolCallTimeoutMs）・OpenCode（既定が 12 時間）。Cursor は、公式の設定が無い
pub fn relay_tool_timeout_extended(kind: AgentKind) -> bool {
    // 0.6.9（D）：Gemini CLI は、mcpServers の timeout（ミリ秒）。0.8.47：Antigravity CLI は、timeoutSeconds
    matches!(kind, AgentKind::Claude | AgentKind::Codex | AgentKind::Opencode | AgentKind::Grok | AgentKind::Deepseek | AgentKind::Gemini | AgentKind::Antigravity)
}

/// 0.6.9（D）：Gemini CLI は、信頼したフォルダでは .env（`.gemini/.env`・`.env`）を読む。.env は git が無視することが多く、
/// 設定の書き換えの見張り（changed_config_files）には出ないので、ここで見る。作業用のコピーは git が追うファイルだけで作るので、
/// 追っていない・無視される・変わった .env は、作業者が作ったもの。あれば（git で確かめられないときも）信頼しない
pub fn gemini_env_files_clean(dir: &Path) -> bool {
    [".env", ".gemini/.env"].iter().all(|rel| {
        if !dir.join(rel).exists() {
            return true;
        }
        matches!(crate::workspace::git(dir, &["status", "--porcelain", "--ignored", "--", rel]), Ok(out) if out.trim().is_empty())
    })
}

/// 0.6.10（C・ISSUES 312）：Gemini CLI は、.env を、動かしたフォルダから上へ探し（どのフォルダでも `.gemini/.env`→`.env` の順。
/// 最初に見つかった1つだけを読む）、根まで無ければ `~/.gemini/.env`・`~/.env` を読む（公式の settings.ts の findEnvFile。2026-11-22 に確かめた）。
/// Windows では、作業用のコピーはホームの下（~/.multiaichat-worktrees/<実行>/<作業>）にあるので、そのままだと、上へ探す途中で利用者のホームの .env に届く。
/// そこで、作業用のコピーのすぐ上（実行のフォルダ。アプリの置き場で、リポジトリの外）に、空の .env を置いて、そこで探すのを止める。
/// 中身は空なので、何も読まれない。リポジトリの外なので、取り込み・コミットには入らない。実行を片付けると、一緒に消える。
/// 置けないとき（そこに、フォルダ・リンク・.gemini がある）は、Gemini CLI を動かさない
pub fn gemini_env_stop(worktree: &Path) -> Result<PathBuf, String> {
    let parent = worktree.parent().ok_or_else(|| ERR_GEMINI_ENV.to_string())?;
    if fs::symlink_metadata(parent.join(".gemini")).is_ok() {
        return Err(ERR_GEMINI_ENV.into());
    }
    let stop = parent.join(".env");
    match fs::symlink_metadata(&stop) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => return Err(ERR_GEMINI_ENV.into()),
        Ok(meta) if meta.len() == 0 => return Ok(stop),
        _ => {}
    }
    fs::write(&stop, b"").map_err(|e| format!("storage: {e}"))?;
    Ok(stop)
}

/// Gemini CLI が、利用者のホームの .env を読まないようにできなかった
pub const ERR_GEMINI_ENV: &str = "agent_gemini_env";

/// 中継の MCP の、作業者から見えるサーバーの名前（どの CLI でも、この名前で渡す）
pub const RELAY_SERVER: &str = "maic";
/// 中継の MCP の合言葉を、作業者に渡す環境変数の名前（設定の中では、この名前で参照させる。値は、引数やファイルに書かない）
pub const RELAY_TOKEN_ENV: &str = "MAIC_MCP_TOKEN";
/// 0.6.15：Claude Code に、MCP のサーバーにつながるまで待ってから答えさせる（既定は、裏でつなぎ、待たない）
pub const CLAUDE_MCP_WAIT: (&str, &str) = ("MCP_CONNECTION_NONBLOCKING", "false");

/** エージェントの起動のしかたに関わる決まり（作業場所ごとにユーザーが決めたものと、この OS で囲いを使えるか） */
#[derive(Debug, Clone, Copy)]
pub struct Policy<'a> {
    /** エージェントが使ってよいコマンド */
    pub allowed: &'a [String],
    /** ネットワークを使わせる（既定は、使わせない） */
    pub network: bool,
    /** OS の囲いを使う（使える組み合わせでは、必ず true） */
    pub sandbox: bool,
    /** Claude Code の設定を、引数ではなくファイルで渡すときの、その場所（WSL の中で動かすとき） */
    pub settings_file: Option<&'a str>,
    /**
     * エージェントの中の下請け（サブエージェント）を、使わせるか。None は、そのツールの既定のまま。
     * Some(false) のときだけ、止める指定を足す（止め方を、公式の文書で確かめられたツールだけ。subagent_switch を参照）。
     * 比較検証で、どの組み合わせも同じ条件にするために使う
     */
    pub subagents: Option<bool>,
    /**
     * エージェントの自前の画像の機能を、使わせるか（計画で、画像が要る作業だけ true）。
     * false のとき、切り方を確かめられたツールでは、切る（Codex CLI：機能 image_generation を止める。2026-11-18、0.170.0 で確かめた）。
     * Antigravity CLI の generate_image は、切り方を確かめられていないので、指示で「使わない」と頼むだけ（ISSUES に書いた）
     */
    pub images: bool,
    /** 使うモデル（check_model を通ったもの）。無ければ、そのツールの既定 */
    pub model: Option<&'a str>,
    /** 中継の MCP の URL（その作業で MCP を許したときだけ。合言葉は、環境変数 RELAY_TOKEN_ENV で渡す） */
    pub mcp_url: Option<&'a str>,
    /**
     * 0.6.0：作業場所の設定（.claude の設定・フック・スキル、.mcp.json など）と、利用者の MCP を読ませる（公式のアプリと同じ）。
     * false は、前と同じ「読ませない」形（作業場所で切ったとき・その実行で作業者が設定のファイルを書き換えたとき）
     */
    pub project: bool,
    /** 0.6.0：利用者が CLI に登録した MCP を読ませる（project で、作業場所が「いつも断る」でないとき） */
    pub own_mcp: bool,
    /** 0.6.0：人が、承認の画面で外した、自分の MCP の名前（own_mcp のときだけ効く） */
    pub own_mcp_off: &'a [String],
    /** 0.6.29：Antigravity CLI を、利用者の契約のログインで動かす（API キーの指定を付けない。ほかのエージェントでは、使わない） */
    pub agy_login: bool,
}

/**
 * 下請け（サブエージェント）を止める指定を、このアプリが付けられるツールか（公式の文書で、止め方を確かめられたものだけ）。
 * - Claude Code：下請けを起動する道具（Agent）を、使わせない（--disallowedTools）
 * - Codex CLI：設定の agents.enabled を false にする
 * - Antigravity CLI・Gemini CLI：止め方を確かめられていないので、付けない（そのツールの既定のまま動く）
 */
pub fn subagent_switch(kind: AgentKind) -> bool {
    matches!(kind, AgentKind::Claude | AgentKind::Codex | AgentKind::Gemini)
}

/// Gemini CLI の下請けを止める：その回の「システムの設定」（GEMINI_CLI_SYSTEM_SETTINGS_PATH。利用者の設定より強い）に、
/// 公式の設定 `experimental.enableAgents: false` を足した写しを作って、そちらを渡す（公式の文書 docs/core/subagents.md、2026-11-19 に確かめた）。
/// 利用者の ~/.gemini には、触れない。Gemini CLI は、この PC に入っていないので、本物では確かめていない
pub fn gemini_without_subagents(env: &mut [(String, String)]) -> Result<(), String> {
    let Some(pair) = env.iter_mut().find(|(k, _)| k == "GEMINI_CLI_SYSTEM_SETTINGS_PATH") else {
        return Ok(());
    };
    let from = PathBuf::from(&pair.1);
    let mut settings: serde_json::Value = serde_json::from_slice(&fs::read(&from).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
    settings["experimental"]["enableAgents"] = serde_json::json!(false);
    let name = from.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "gemini".into());
    let to = from.with_file_name(format!("{name}-noagents.json"));
    fs::write(&to, serde_json::to_vec_pretty(&settings).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
    pair.1 = to.to_string_lossy().into_owned();
    Ok(())
}

/// 0.6.9（D）：Gemini CLI に、中継の MCP を渡す。
/// - その回の「システムの設定」（GEMINI_CLI_SYSTEM_SETTINGS_PATH。利用者・作業場所の設定より強い）の写しに、mcpServers を足す。
///   合言葉は、環境変数（MAIC_MCP_TOKEN）から読ませる（Gemini CLI は、設定の文字の $VAR・${VAR} を、環境変数で置き換える）。ファイルには書かない
/// - mcp.allowed で、つなぐサーバーを中継だけにする（作業場所の設定にある MCP は、つながない）。trust で、中継の道具の確認を省く
///   （画面を出さない動かし方では、確認が要る道具は断られるため。決まりは、中継が守る）
/// - その回だけの信頼の一覧（GEMINI_CLI_TRUSTED_FOLDERS_PATH）で、作業用のコピーだけを信頼する（信頼していないフォルダでは、MCP がつながらない）。
///   利用者の ~/.gemini の設定と信頼の一覧には、触れない
pub fn gemini_with_relay(env: &mut Vec<(String, String)>, data_root: &Path, run_id: &str, task_id: &str, worktree: &Path, url: &str) -> Result<(), String> {
    let Some(pair) = env.iter_mut().find(|(k, _)| k == "GEMINI_CLI_SYSTEM_SETTINGS_PATH") else {
        return Ok(());
    };
    let from = PathBuf::from(&pair.1);
    let mut settings: serde_json::Value = serde_json::from_slice(&fs::read(&from).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
    settings["mcpServers"] = serde_json::json!({
        RELAY_SERVER: {
            "httpUrl": url,
            "headers": { "Authorization": format!("Bearer ${{{RELAY_TOKEN_ENV}}}") },
            "timeout": RELAY_TOOL_TIMEOUT_SECS * 1000,
            "trust": true,
        }
    });
    settings["mcp"] = serde_json::json!({ "allowed": [RELAY_SERVER] });
    if !settings["security"].is_object() {
        settings["security"] = serde_json::json!({});
    }
    settings["security"]["folderTrust"] = serde_json::json!({ "enabled": true });
    let dir = data_root.join("agent-logs").join(run_id).join("gemini");
    fs::create_dir_all(&dir).map_err(|e| format!("storage: {e}"))?;
    let to = dir.join(format!("{task_id}-settings.json"));
    fs::write(&to, serde_json::to_vec_pretty(&settings).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
    let shown = worktree.to_string_lossy();
    let folder = shown.strip_prefix(r"\\?\").unwrap_or(&shown).to_string();
    let trust = dir.join(format!("{task_id}-trusted.json"));
    let list = serde_json::json!({ folder: "TRUST_FOLDER" });
    fs::write(&trust, serde_json::to_vec_pretty(&list).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
    pair.1 = to.to_string_lossy().into_owned();
    env.retain(|(k, _)| k != GEMINI_TRUST_ENV);
    env.push((GEMINI_TRUST_ENV.into(), trust.to_string_lossy().into_owned()));
    Ok(())
}

/// 0.6.9（D）：Gemini CLI の、信頼するフォルダの一覧のファイルの場所（公式の環境変数）
pub const GEMINI_TRUST_ENV: &str = "GEMINI_CLI_TRUSTED_FOLDERS_PATH";

/// Claude Code に使わせない道具。ネットワークを使うもの（WebFetch・WebSearch）と、その作業が終わったあとにも残るもの・作業の外に出るもの：
/// 定期実行（CronCreate・CronDelete・ScheduleWakeup）、クラウドでの起動（RemoteTrigger）、通知（PushNotification）、
/// 作業用のコピーの外への切り替え（EnterWorktree・ExitWorktree）。その版に無い名前は、Claude Code が無視する
pub const CLAUDE_NETWORK_TOOLS: &[&str] = &["WebFetch", "WebSearch"];
pub const CLAUDE_BLOCKED_TOOLS: &[&str] = &["WebFetch", "WebSearch", "CronCreate", "CronDelete", "ScheduleWakeup", "RemoteTrigger", "PushNotification", "EnterWorktree", "ExitWorktree"];

/// 1つの作業の上限
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// 時間の上限
    pub time: Duration,
    /// 回数（ターン）の上限。エージェントが自分で数えて止まる（指定できるツールだけ）。0 は無制限（0.6.14。指定を付けない）
    pub turns: u32,
    /// 費用の上限（米ドル）。エージェントが自分で数えて止まる（指定できるツールだけ）
    pub budget_usd: Option<f64>,
}

pub const DEFAULT_TIME_SECS: u64 = 20 * 60;
pub const MAX_TIME_SECS: u64 = 4 * 60 * 60;
pub const DEFAULT_TURNS: u32 = 40;
pub const MAX_TURNS: u32 = 200;
/// 0.6.14：時間の上限を「無制限」にしたときの長さ（30 日。止めるのは人）
pub const UNLIMITED_TIME_SECS: u64 = 30 * 24 * 60 * 60;

impl Default for Limits {
    fn default() -> Self {
        Limits { time: Duration::from_secs(DEFAULT_TIME_SECS), turns: DEFAULT_TURNS, budget_usd: None }
    }
}

/// 実行ID・タスクID・続きの依頼に使うセッションIDは、決まった文字だけを許す（場所や引数に、そのまま入るため）
pub fn valid_token(id: &str) -> bool {
    id.len() <= 64 && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 0.6.35：人が引き継げない種類（いまは Claude Code・Codex CLI だけ。本物で、続きの頼み方を確かめた2つ）
pub const ERR_HANDOVER_KIND: &str = "agent_handover_unsupported";
/// 0.6.35：作業者が、まだ動いている（止まってから、引き継ぐ）
pub const ERR_HANDOVER_BUSY: &str = "agent_handover_busy";
/// 0.6.35：WSL の中の作業用のコピーは、アプリの中のターミナルで開けない
pub const ERR_HANDOVER_WSL: &str = "agent_handover_wsl";

/// 0.6.35：人が、作業者の会話を、アプリの中のターミナルで、対話のまま続けるときの引数（画面ありの続き）。
/// 画面なしの続き（build_args の resume）とは、形が違う。Claude Code は `claude --resume <id>`、Codex CLI は `codex resume <id>`。
/// セッションIDが無ければ、その作業用のコピーで、新しい会話として開く。読むだけ・確認を飛ばす、などの指定は付けない
/// （人が、ふだんの CLI と同じに、確認に答えながら進める）
pub fn handover_args(kind: AgentKind, session: Option<&str>) -> Result<Vec<String>, String> {
    if let Some(id) = session {
        if !valid_token(id) {
            return Err(ERR_BAD_ID.into());
        }
    }
    let s = |x: &str| x.to_string();
    match (kind, session) {
        (AgentKind::Claude, Some(id)) => Ok(vec![s("--resume"), s(id)]),
        (AgentKind::Codex, Some(id)) => Ok(vec![s("resume"), s(id)]),
        (AgentKind::Claude | AgentKind::Codex, None) => Ok(Vec::new()),
        _ => Err(ERR_HANDOVER_KIND.into()),
    }
}

/// 「使ってよいコマンド」（テスト・ビルドなど）の形を確かめる。
/// シェルの記号（| & ; > < $ ` など）や、引用符・括弧・改行を含むものは断る（シェルを通さずに、そのまま起動するため）
pub fn valid_command(command: &str) -> bool {
    let trimmed = command.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 200
        && trimmed.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '-' | '.' | '/' | ':' | '=' | '@' | ','))
        && !trimmed.split(' ').any(|part| part == "..")
        // シェルや、別のコマンドを起動するものを先頭にしたコマンドは、何でも動かせてしまうので、登録させない
        && !crate::agent_guard::is_shell_head(trimmed)
}

/**
 * Codex CLI で、作業のときに止める機能（2026-11-18、0.170.0 の `codex features list` で確かめた名前）。
 * apps＝ChatGPT につないだアプリ（Google ドライブなど）／plugins・remote_plugin＝プラグイン／computer_use＝画面の操作／
 * browser_use・browser_use_external・in_app_browser＝ブラウザの操作
 */
pub const CODEX_OFF_FEATURES: [&str; 7] = ["apps", "plugins", "remote_plugin", "computer_use", "browser_use", "browser_use_external", "in_app_browser"];

/// エージェントに渡す引数を、決まった形で組み立てる（指示の文章は、ここには入れない。標準入力で渡す）。
/// allowed は、作業場所ごとにユーザーが決めた「使ってよいコマンド」。resume は、続きを頼むときのセッションID。
pub fn build_args(kind: AgentKind, limits: Limits, policy: Policy, resume: Option<&str>, worktree: &Path) -> Result<Vec<String>, String> {
    // 0.6.33：GitHub Copilot CLI・Kiro CLI は、契約の席（読むだけ）にだけ使う。作業者としては、起動しない
    if kind.seat_only() {
        return Err(ERR_SEAT_ONLY.into());
    }
    let allowed = policy.allowed;
    if let Some(id) = resume {
        if !valid_token(id) {
            return Err(ERR_BAD_ID.into());
        }
    }
    if allowed.iter().any(|c| !valid_command(c)) {
        return Err(ERR_BAD_COMMAND.into());
    }
    check_model(kind, policy.model)?;
    let s = |text: &str| text.to_string();
    let mut args: Vec<String> = Vec::new();
    match kind {
        AgentKind::Claude => {
            // 画面を出さずに動かし、途中経過を1行ずつの JSON で受け取る
            args.extend(["-p", "--output-format", "stream-json", "--verbose"].map(s));
            // ファイルの書き換えは、作業フォルダの中だけ、確認なしで許す。それ以外で確認が要る操作は、断られる
            args.extend(["--permission-mode", "acceptEdits"].map(s));
            if limits.turns > 0 {
                args.extend([s("--max-turns"), limits.turns.to_string()]);
            }
            // 残りの予算を伝えて、超える前にエージェント自身に止まってもらう
            if let Some(budget) = limits.budget_usd.filter(|b| b.is_finite() && *b > 0.0) {
                args.extend([s("--max-budget-usd"), format!("{:.2}", budget.max(0.01))]);
            }
            // 0.6.0：作業場所の設定（フック・スキル・.mcp.json）と、利用者の MCP も、公式のアプリと同じく読ませる。
            // フックは、起動したときの中身で固まる（公式の文書）。書き換えたら、それより後の起動は、前と同じ「読ませない」形にする。
            // 外す MCP の名前に、引数に入れられない文字があるときは、利用者の MCP を全部読ませない（中継だけ）
            let own_off_ok = policy.own_mcp && policy.own_mcp_off.iter().all(|n| crate::project_config::valid_mcp_name(n));
            if policy.project {
                args.extend(["--setting-sources", "user,project,local"].map(s));
                if !own_off_ok {
                    args.push(s("--strict-mcp-config"));
                }
            } else {
                // 作業場所に置いてある設定（フックや、外部の道具の定義）は読ませない。ユーザー自身の設定だけを使う
                args.extend(["--setting-sources", "user", "--strict-mcp-config"].map(s));
            }
            // ネットワークを使う道具（その作業でネットを許したときは、使わせる）と、作業の外に何かを残す道具
            // （定期実行・通知・クラウドでの起動・作業場所の切り替え）は、使わせない
            args.push(s("--disallowedTools"));
            args.extend(CLAUDE_BLOCKED_TOOLS.iter().filter(|t| !(policy.network && CLAUDE_NETWORK_TOOLS.contains(*t))).map(|t| s(t)));
            // 下請け（サブエージェント）を使わせない設定のときは、下請けを起動する道具も、使わせない
            if policy.subagents == Some(false) {
                args.push(s("Agent"));
            }
            // 人が承認の画面で外した、自分の MCP の道具は、全部使わせない
            if policy.project && own_off_ok {
                args.extend(policy.own_mcp_off.iter().map(|n| format!("mcp__{n}")));
            }
            // OS の囲い（使える OS だけ）と、秘密が入りがちな場所を読ませない決まり
            match policy.settings_file {
                // ファイルで渡すときは、使ってよいコマンドも、そのファイルに書いてある
                Some(file) => args.extend([s("--settings"), s(file)]),
                None => args.extend([s("--settings"), claude_settings(policy.sandbox, None, policy.network)]),
            }
            // 中継の MCP（その作業で許したときだけ）。合言葉は、環境変数から読ませる（引数には書かない）
            if let Some(url) = policy.mcp_url {
                // 0.6.3（B）：timeout は、このサーバーの道具の呼び出しの待ち時間（ミリ秒。この回だけ。利用者の設定は書き換えない）
                let config = serde_json::json!({ "mcpServers": { RELAY_SERVER: { "type": "http", "url": url, "headers": { "Authorization": format!("Bearer ${{{RELAY_TOKEN_ENV}}}") }, "timeout": RELAY_TOOL_TIMEOUT_SECS * 1000 } } });
                args.extend([s("--mcp-config"), config.to_string()]);
            }
            let commands = if policy.settings_file.is_none() { allowed } else { &[] };
            if !commands.is_empty() || policy.mcp_url.is_some() {
                args.push(s("--allowedTools"));
                for command in commands {
                    let command = command.trim();
                    // その通りのコマンドと、後ろに引数を付けた形だけを許す
                    args.push(format!("Bash({command})"));
                    args.push(format!("Bash({command} *)"));
                }
                // 中継の MCP の道具は、全部許す（見せる道具は、中継の側で、その作業で許したものだけに絞ってある）
                if policy.mcp_url.is_some() {
                    args.push(format!("mcp__{RELAY_SERVER}"));
                }
            }
            if let Some(model) = policy.model {
                args.extend([s("--model"), s(model)]);
            }
            if let Some(id) = resume {
                args.extend([s("--resume"), s(id)]);
            }
        }
        AgentKind::Codex => {
            // 書き込みは作業フォルダの中だけ、ネットワークは使えない（Codex の既定の囲い）。確認が要る操作は、断られる
            // 最後の「-」は、「指示は標準入力から読む」の意味。ネットワークは、作業場所で許したときだけ使わせる
            // 0.6.0：作業場所の設定を読ませるときは、利用者の設定（MCP など）も読ませる（--ignore-user-config を付けない）。
            // 囲い・承認・止める機能は、下の -c で上書きする（引数の指定が、設定のファイルより強い）。
            // 外す MCP の名前に、引数に入れられない文字があるときは、前と同じく、利用者の設定を読ませない
            let own = policy.project && policy.own_mcp && policy.own_mcp_off.iter().all(|n| crate::project_config::valid_mcp_name(n));
            match resume {
                None => args.extend([s("exec"), s("--json")]),
                Some(id) => args.extend([s("exec"), s("resume"), s(id), s("--json")]),
            }
            if !own {
                args.push(s("--ignore-user-config"));
            }
            match resume {
                None => args.extend([s("--sandbox"), s("workspace-write"), s("-c"), s("approval_policy=\"never\"")]),
                Some(_) => args.extend([s("-c"), s("sandbox_mode=\"workspace-write\""), s("-c"), s("approval_policy=\"never\"")]),
            }
            if own {
                for name in policy.own_mcp_off {
                    args.extend([s("-c"), format!("mcp_servers.{name}.enabled=false")]);
                }
            }
            // 利用者の設定は読ませない（上の --ignore-user-config）。そのうえで、アカウントにつながる機能（つないだアプリ・プラグイン・
            // 画面の操作・ブラウザ）を止める。作業に要るのは、作業フォルダの中のファイルとコマンドだけ
            for feature in CODEX_OFF_FEATURES {
                args.extend([s("-c"), format!("features.{feature}=false")]);
            }
            if policy.network {
                args.extend([s("-c"), s("sandbox_workspace_write.network_access=true")]);
            } else {
                // Web 検索の道具は、既定でオン（cached）なので、ネットを許していない作業では、切る（公式の設定の説明）
                args.extend([s("-c"), s("web_search=\"disabled\"")]);
            }
            // 中継の MCP（その作業で許したときだけ）。合言葉は、環境変数の名前だけを渡す
            if let Some(url) = policy.mcp_url {
                args.extend([s("-c"), format!("mcp_servers.{RELAY_SERVER}.url=\"{url}\"")]);
                args.extend([s("-c"), format!("mcp_servers.{RELAY_SERVER}.bearer_token_env_var=\"{RELAY_TOKEN_ENV}\"")]);
                // 中継の道具は、たずねずに使わせる（見せているのは、人が計画の承認で、この作業に許したサーバーの道具だけ）。
                // 0.5.2：本物で試したら、Codex は、読むだけの印の無い道具（DBHub の execute_sql など）を
                // 「承認が要るが、approval_policy が never」として、全部断っていた
                args.extend([s("-c"), format!("mcp_servers.{RELAY_SERVER}.default_tools_approval_mode=\"approve\"")]);
                // 0.6.3（B）：道具の呼び出しの待ち時間（既定は 60 秒）を、この回だけ延ばす
                args.extend([s("-c"), format!("mcp_servers.{RELAY_SERVER}.tool_timeout_sec={RELAY_TOOL_TIMEOUT_SECS}")]);
            }
            // 下請け（サブエージェント）を使わせない設定のときは、その道具を止める
            if policy.subagents == Some(false) {
                args.extend([s("-c"), s("agents.enabled=false")]);
            }
            // 画像が要らない作業では、画像の生成の機能を止める（契約の枠を使わないように）
            if !policy.images {
                args.extend([s("-c"), s("features.image_generation=false")]);
            }
            if let Some(model) = policy.model {
                args.extend([s("-m"), s(model)]);
            }
            if resume.is_none() {
                args.extend([s("-C"), worktree.to_string_lossy().into_owned()]);
            }
            args.push(s("-"));
        }
        AgentKind::Antigravity => {
            // 途中経過を、1行ずつの JSON で受け取る。ファイルの書き換えだけを、確認なしで許す（既定は、もっと広い「auto」なので、必ず指定する）。
            // それ以外で確認が要る操作は、断られて、先へ進む。確認を全部飛ばす指定は、付けない
            args.extend(["--output-format", "stream-json", "--mode", "accept-edits"].map(s));
            // その回だけの設定（利用者の設定ファイルには、触れない）：API キーで動かす（0.6.29：契約のログインで動かす設定なら、付けない）・確認の扱い・使ってよいコマンド
            args.extend([s("--settings"), agy_session_settings(allowed, policy.agy_login, policy.mcp_url.is_some())]);
            // エージェントが動かすコマンドを、OS の囲いに入れる（使えない環境では、効かない。だから、同意が要る扱いのまま）
            args.push(s("--sandbox"));
            // 0.8.48：モデル（公式の docs/cli/headless の --model <slug>。無い名前なら、別のモデルに替えずに失敗する）
            if let Some(model) = policy.model {
                args.extend([s("--model"), s(model)]);
            }
            // 時間の上限は、このアプリも数えて止める。こちらは、念のための控え
            if limits.time.as_secs() < UNLIMITED_TIME_SECS {
                args.extend([s("--print-timeout"), format!("{}s", limits.time.as_secs() + 30)]);
            }
            if let Some(id) = resume {
                args.extend([s("--conversation"), s(id)]);
            }
        }
        AgentKind::Gemini => {
            // ファイルの書き換えだけを、確認なしで許す。それ以外で確認が要る操作は、断られる
            args.extend(["--output-format", "stream-json", "--approval-mode", "auto_edit"].map(s));
            // macOS では、Seatbelt の囲いを使う（ほかの OS では Docker などが要るので、使わない）。
            // 囲いの効き方を確かめられていないので、同意が要る扱いは、そのまま
            if os::gemini_seatbelt() {
                args.push(s("--sandbox"));
            }
            if let Some(id) = resume {
                args.extend([s("--resume"), s(id)]);
            }
        }
        AgentKind::Opencode => {
            // 画面を出さずに動かし、途中経過を1行ずつの JSON で受け取る。指示は標準入力で渡す。
            // 決まり（使ってよいコマンド・作業フォルダの外・ネットワーク）は、その回だけの設定（環境変数 OPENCODE_CONFIG_CONTENT）で渡す（opencode_config）
            args.extend(["run", "--format", "json"].map(s));
            if let Some(model) = policy.model {
                args.extend([s("--model"), s(model)]);
            }
            if let Some(id) = resume {
                args.extend([s("--session"), s(id)]);
            }
        }
        AgentKind::Cursor => {
            // 画面を出さずに動かす（-p）。ファイルの書き換えを許す（--force）。コマンドとファイルの読み書きは、見張りのフック（.cursor/hooks.json）が
            // 1回ずつ確かめ、判定できないときは断る（failClosed）。作業フォルダを信頼する確認は、出さずに通す（--trust。作業用のコピーだけ）
            args.extend(["-p", "--output-format", "stream-json", "--force", "--trust"].map(s));
            args.extend([s("--workspace"), worktree.to_string_lossy().into_owned()]);
            // 中継の MCP は、作業用のコピーに置いた .cursor/mcp.json（install_cursor_guard）。つなぐことを、たずねずに許す。
            // 利用者の全体の設定にある MCP は、見張り（beforeMCPExecution）が断る
            if policy.mcp_url.is_some() {
                args.push(s("--approve-mcps"));
            }
            if let Some(model) = policy.model {
                args.extend([s("--model"), s(model)]);
            }
            if let Some(id) = resume {
                args.extend([s("--resume"), s(id)]);
            }
        }
        AgentKind::Deepseek => {
            // 画面を出さない動かし方（プロファイル headless）。書き込みは作業フォルダの中だけ、確認が要る操作は、たずねずに断る。
            // モデル・Web の道具・中継の MCP は、その回だけの重ね書き（--patch。run_agent が、--profile headless のすぐ後ろに足す）。
            // dsh に --model の指定は無い（2026-11-19、公式のソースの引数の定義で確かめた）。最後の「-」は、指示を標準入力から読む印
            args.extend(["--profile", "headless", "--json", "--permission-mode", "workspace-write", "--approval-policy", "never"].map(s));
            if let Some(id) = resume {
                args.extend([s("--session-id"), s(id)]);
            }
            args.push(s("-"));
        }
        AgentKind::Grok => {
            // 途中経過を、1行ずつの JSON で受け取る。確認を全部飛ばす指定は、付けない（確認が要る操作は、断られる）。
            // 指示は、公式の -p（--single）で渡す（run_agent が足す）。ネットを許していない作業では、Web 検索を切る
            args.extend([s("--output-format"), s("streaming-json")]);
            if limits.turns > 0 {
                args.extend([s("--max-turns"), limits.turns.to_string()]);
            }
            if !policy.network {
                args.push(s("--disable-web-search"));
            }
            if let Some(model) = policy.model {
                args.extend([s("-m"), s(model)]);
            }
            if let Some(id) = resume {
                args.extend([s("-r"), s(id)]);
            }
        }
        AgentKind::Muse => {
            // 画面を出さない動かし方。途中経過を、1行ずつの JSON で受け取る。
            // 枠は、いつも標準（Contributor ＝ データが Meta の改善に使われる安い枠は、使わない）。確認を全部飛ばす指定は、付けない。
            // 作業場所を信頼する指定（--trust-workspace）は、作業場所の設定を読ませるときだけ付ける（0.6.0。AGENTS.md・スキル・ルール・フック）。
            // 自前の作業用のコピー（--worktree）も、作らせない。たずねる操作は、たずねずに断る
            args.extend(["exec", "--json", "--contributor-mode", "off", "--approval-mode", "never", "--approval-judge", "off", "--disable-request-user-input"].map(s));
            if policy.project {
                args.push(s("--trust-workspace"));
            }
            args.extend([s("--sandbox-network"), s(if policy.network { "enabled" } else { "restricted" })]);
            if limits.turns > 0 {
                args.extend([s("--max-model-steps"), limits.turns.to_string()]);
            }
            // 下請けを使わせない設定のときは、裏で動く見張り役（思い出し・確かめ役など）も止める
            if policy.subagents == Some(false) {
                args.push(s("--disable-reminders"));
            }
            if let Some(model) = policy.model {
                args.extend([s("--model"), s(model)]);
            }
            if let Some(id) = resume {
                args.extend([s("--session-id"), s(id)]);
            }
            args.extend([s("--workspace"), worktree.to_string_lossy().into_owned()]);
        }
        AgentKind::Copilot | AgentKind::Kiro => return Err(ERR_SEAT_ONLY.into()),
    }
    Ok(args)
}

/**
 * OpenCode に、その回だけ渡す設定（環境変数 OPENCODE_CONFIG_CONTENT。利用者の設定より強い）。版で、決まりの書き方が違う：
 * - 1.x：permission（edit・bash・webfetch・external_directory など。bash は、コマンドの形ごとに allow / deny）
 * - 2.x：permissions（action・resource・effect の並び。external_directory は、既定で許されているので、必ず断る）
 *
 * どちらも、作業フォルダの外・ネットワーク（許した作業場所だけ）・下請け（許したときだけ）を断り、共有と自動の更新を切る
 */
pub fn opencode_config(version: &str, allowed: &[String], network: bool, subagents: bool, mcp_url: Option<&str>) -> String {
    let net = if network { "allow" } else { "deny" };
    let sub = if subagents { "allow" } else { "deny" };
    let commands: Vec<String> = allowed.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect();
    let major = opencode_major(version);
    let mut config = serde_json::json!({ "share": "disabled", "autoupdate": false });
    if major >= 2 {
        let rule = |action: &str, resource: &str, effect: &str| serde_json::json!({ "action": action, "resource": resource, "effect": effect });
        let mut rules = vec![rule("read", "*", "allow"), rule("edit", "*", "allow"), rule("shell", "*", "deny")];
        for c in &commands {
            rules.push(rule("shell", c, "allow"));
            rules.push(rule("shell", &format!("{c} *"), "allow"));
        }
        rules.extend([rule("external_directory", "*", "deny"), rule("webfetch", "*", net), rule("websearch", "*", net), rule("subagent", "*", sub)]);
        // 設定と見張りのファイルは、書き換えさせない
        rules.extend([rule("edit", "opencode.json", "deny"), rule("edit", ".opencode/*", "deny"), rule("edit", ".git/*", "deny")]);
        config["permissions"] = serde_json::json!(rules);
        // 中継の MCP（その作業で許したときだけ）。合言葉は、環境変数から読ませる
        if let Some(url) = mcp_url {
            config["mcp"] =
                serde_json::json!({ "servers": { RELAY_SERVER: { "type": "remote", "url": url, "headers": { "Authorization": format!("Bearer {{env:{RELAY_TOKEN_ENV}}}") }, "oauth": false } } });
        }
    } else {
        let mut bash = serde_json::Map::new();
        bash.insert("*".into(), serde_json::json!("deny"));
        for c in &commands {
            bash.insert(c.clone(), serde_json::json!("allow"));
            bash.insert(format!("{c} *"), serde_json::json!("allow"));
        }
        config["permission"] = serde_json::json!({
            "edit": "allow",
            "bash": bash,
            "webfetch": net,
            "websearch": net,
            "external_directory": "deny",
            "task": sub,
            "doom_loop": "deny",
        });
        if let Some(url) = mcp_url {
            config["mcp"] =
                serde_json::json!({ RELAY_SERVER: { "type": "remote", "url": url, "headers": { "Authorization": format!("Bearer {{env:{RELAY_TOKEN_ENV}}}") }, "enabled": true, "oauth": false } });
        }
    }
    config.to_string()
}

/// 指示の文章を、標準入力で渡すか。Antigravity CLI と Gemini CLI は、引数（-p）で受け取る。
/// Cursor CLI は、作業用のコピーに置いたファイル（TASK_FILE）を読むように、短い英語の指示を引数で渡す（Windows の .cmd を通すため、
/// 長い文章や記号を引数に入れない）。Grok Build は、公式の -p で、Muse Code は、作業用のコピーの外に置いたファイル（--prompt-file）で渡す
fn prompt_on_stdin(kind: AgentKind) -> bool {
    !matches!(kind, AgentKind::Antigravity | AgentKind::Gemini | AgentKind::Cursor | AgentKind::Grok | AgentKind::Muse)
}

/// Cursor CLI に読ませる、指示の文章のファイル（作業用のコピーの中。読むだけ。コミットと差分には入れない）
pub const TASK_FILE: &str = "MAIC_TASK.md";
/// Cursor CLI に、引数で渡す短い指示（英数字と、決まった記号だけ）
pub const CURSOR_POINTER: &str = "Read the file MAIC_TASK.md in the current workspace folder and do the task written there. Do not edit or delete MAIC_TASK.md or MAIC_NOTES.md.";

// ---- 秘密らしき文字列を伏せる ----

// 0.6.5（ISSUES 32）：各社のキーの書き出しを足した（Google の OAuth・Slack のアプリ・npm・PyPI・Groq・Replicate・SendGrid・DigitalOcean・Shopify・Atlassian）
const SECRET_PREFIXES: &[&str] = &[
    "sk-",
    "sk_",
    "pk_live_",
    "rk_live_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "xoxe-",
    "xapp-",
    "AKIA",
    "ASIA",
    "AIza",
    "ya29.",
    "glpat-",
    "hf_",
    "eyJ",
    "npm_",
    "pypi-",
    "gsk_",
    "r8_",
    "SG.",
    "dop_v1_",
    "shpat_",
    "shpss_",
    "ATATT",
];

/// 0.6.5（ISSUES 32）：書き出しが分からないキーの形（32 文字以上で、大文字・小文字・数字がどれも 4 つ以上混ざる、記号の少ない語）。
/// git のコミットの番号（16 進の小文字）・UUID・ふつうの名前は、当たらない
fn random_key_shaped(word: &str) -> bool {
    if word.len() < 32 || !word.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return false;
    }
    let count = |f: fn(&char) -> bool| word.chars().filter(f).count();
    count(char::is_ascii_uppercase) >= 4 && count(char::is_ascii_lowercase) >= 4 && count(char::is_ascii_digit) >= 4
}
const SECRET_NAMES: &[&str] = &["api_key", "apikey", "api-key", "secret", "token", "password", "passwd", "authorization", "private_key", "access_key"];

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '+' | '=')
}

/// 秘密らしき文字列（各社のキーの形、「api_key=…」のような名前つきの値、秘密鍵のブロック）を伏せる。
/// 簡単な見分け方なので、取りこぼしも、伏せすぎもある（伏せすぎるほうに倒してある）。
pub fn redact_secrets(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    // 秘密鍵のブロックは、まるごと伏せる
    while let Some(start) = rest.find("-----BEGIN ") {
        let Some(end_rel) = rest[start..].find("-----END ") else {
            break;
        };
        let after = start + end_rel;
        let close = rest[after + 9..].find("-----").map(|i| after + 9 + i + 5).unwrap_or(rest.len());
        if rest[start..after].contains("PRIVATE KEY") {
            out.push_str(&redact_words(&rest[..start]));
            out.push_str("***");
        } else {
            out.push_str(&redact_words(&rest[..close]));
        }
        rest = &rest[close..];
    }
    out.push_str(&redact_words(rest));
    out
}

fn redact_words(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if !is_token_char(chars[i]) {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && is_token_char(chars[i]) {
            i += 1;
        }
        let word: String = chars[start..i].iter().collect();
        // (1) 各社のキーの形：決まった書き出しで、十分に長い
        let key_shaped = |w: &str| (w.len() >= 20 && SECRET_PREFIXES.iter().any(|p| w.starts_with(p))) || random_key_shaped(w);
        let looks_like_key = key_shaped(&word);
        // (2) 「token=値」「"api_key": "値"」のように、秘密の名前のすぐ後ろにある値。「名前=キーの形」も
        let lower = word.to_ascii_lowercase();
        if let Some((name, value)) = lower.split_once('=') {
            if (value.len() >= 8 && SECRET_NAMES.iter().any(|n| name.ends_with(n))) || key_shaped(&word[name.len() + 1..]) {
                out.push_str(&word[..name.len() + 1]);
                out.push_str("***");
                continue;
            }
        }
        let named = {
            let before: String = chars[..start].iter().rev().take(40).collect::<Vec<_>>().into_iter().rev().collect::<String>().to_ascii_lowercase();
            let trimmed = before.trim_end_matches(['"', '\'', ' ', ':', '=']);
            trimmed.len() < before.len() && (before.contains(':') || before.contains('=')) && SECRET_NAMES.iter().any(|n| trimmed.ends_with(n)) && word.len() >= 8
        };
        if looks_like_key || named {
            out.push_str("***");
        } else {
            out.push_str(&word);
        }
    }
    out
}

// ---- 見つける・登録する ----

/// npm が置いた起動用のファイル（Windows の .cmd）から、本体の場所を突き止める。
/// .cmd は、シェル（cmd.exe）を通さないと起動できないので、使わない。パッケージの package.json の bin を見て、
/// 実行ファイルならそれを、JavaScript なら「node ＋ その場所」を、起動のしかたにする。
pub fn resolve_npm_shim(shim_dir: &Path, kind: AgentKind, node: Option<&Path>) -> Option<(PathBuf, Vec<String>)> {
    kind.npm_packages().iter().find_map(|package| resolve_npm_package(shim_dir, kind, package, node))
}

fn resolve_npm_package(shim_dir: &Path, kind: AgentKind, package_name: &str, node: Option<&Path>) -> Option<(PathBuf, Vec<String>)> {
    let package = package_name.split('/').fold(shim_dir.join("node_modules"), |dir, part| dir.join(part));
    let manifest: serde_json::Value = serde_json::from_slice(&fs::read(package.join("package.json")).ok()?).ok()?;
    let bin = match manifest.get("bin")? {
        serde_json::Value::String(path) => path.clone(),
        serde_json::Value::Object(map) => kind.commands().iter().find_map(|name| map.get(*name)?.as_str())?.to_string(),
        _ => return None,
    };
    // パッケージの外を指す場所は、使わない
    if bin.contains("..") || Path::new(&bin).is_absolute() {
        return None;
    }
    let entry = bin.trim_start_matches("./").split('/').fold(package, |dir, part| dir.join(part));
    if !entry.is_file() {
        return None;
    }
    let is_node_script = || fs::read(&entry).ok().is_some_and(|bytes| bytes.starts_with(b"#!") && bytes.iter().take(120).copied().collect::<Vec<u8>>().windows(4).any(|w| w == b"node"));
    match entry.extension().and_then(|e| e.to_str()) {
        Some("exe") => Some((entry, Vec::new())),
        Some("js" | "mjs" | "cjs") => node.map(|node| (node.to_path_buf(), vec![entry.to_string_lossy().into_owned()])),
        // 拡張子の無い入口（OpenCode の bin/opencode など）は、先頭が「node で動かす」の印のときだけ、node で動かす
        None if is_node_script() => node.map(|node| (node.to_path_buf(), vec![entry.to_string_lossy().into_owned()])),
        _ => None,
    }
}

/// その場所にあるエージェントの、起動のしかた（実行ファイルと、その前に付ける引数）。OS ごとの違いは os.rs。
/// Cursor CLI の「agent」という名前は、ほかのツールと重なりやすいので、場所に cursor を含むときだけ使う
pub fn launch_in(dir: &Path, kind: AgentKind, node: Option<&Path>) -> Option<(PathBuf, Vec<String>)> {
    kind.commands().iter().find_map(|name| {
        if kind == AgentKind::Cursor && *name == "agent" && !dir.components().rev().take(2).any(|part| part.as_os_str().to_string_lossy().to_ascii_lowercase().contains("cursor")) {
            return None;
        }
        match os::find_agent(dir, name)? {
            os::Found::Program(program) => Some((program, Vec::new())),
            // 公式のインストーラーが置いた .cmd は、そのまま起動する（中身は、決まった引数だけを渡す）
            os::Found::NpmShim if kind.direct_cmd() => Some((dir.join(format!("{name}.cmd")), Vec::new())),
            os::Found::NpmShim => resolve_npm_shim(dir, kind, node),
        }
    })
}

/// 環境変数の名前のうち、サーバー版が自分で読む秘密のもの：このアプリに登録した API キー（MAIC_KEY_<接続先>）と、ライセンスの番号。
/// エージェントにも、テストのコマンドにも、渡さない（サーバー版では、キーが環境変数にあるので、外さないと、子プロセスに写ってしまう）
pub fn server_secret_names(names: impl Iterator<Item = String>) -> Vec<String> {
    names.filter(|name| name.to_ascii_uppercase().starts_with(crate::keys::ENV_KEY_PREFIX) || name.eq_ignore_ascii_case("MAIC_LICENSE_KEY")).collect()
}

/// 名前から、秘密らしいと分かる環境変数か（…_API_KEY・…_TOKEN・…_SECRET・…_PASSWORD・…_PRIVATE_KEY・DATABASE_URL など）。
/// 利用者の PC の環境にある、ほかのサービスの鍵を、エージェント・テストのコマンド・開くときの台本・MCP のサーバーに写さないため
/// （0.5.2 で、本物で試して見つけた）。子プロセスに要る値は、アプリが、外したあとで足す（auth_env・MCP の設定の env）
pub fn secret_like_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    // 名前に含まれていたら、秘密とみなすもの
    const INSIDE: &[&str] = &["SECRET", "PASSWORD", "PASSWD", "PASSPHRASE", "TOKEN", "APIKEY", "ACCESSKEY", "CREDENTIAL"];
    // 区切り（_ など）で分けた語として出てきたら、秘密とみなすもの（KEYBOARD などを外すため）
    const WORDS: &[&str] = &["KEY", "PRIVATE", "DSN", "PAT"];
    const NAMES: &[&str] = &["DATABASE_URL"];
    INSIDE.iter().any(|w| upper.contains(w)) || upper.split(|c: char| !c.is_ascii_alphanumeric()).any(|part| WORDS.contains(&part)) || NAMES.contains(&upper.as_str())
}

/// アプリが Claude Code のセッションの中から起動されたとき（CLAUDECODE がある）に、そのセッションが入れた環境変数の名前。
/// エージェントに渡すと、作業者の Claude Code が、外のセッションの一部として動こうとする（ふつうに起動したときは、無い）。
/// 利用者が自分で決める設定（Windows の Git Bash の場所）は、残す
pub fn host_session_names(names: impl Iterator<Item = String>) -> Vec<String> {
    let names: Vec<String> = names.collect();
    if !names.iter().any(|n| n == "CLAUDECODE") {
        return Vec::new();
    }
    const KEEP: &[&str] = &["CLAUDE_CODE_GIT_BASH_PATH"];
    names.into_iter().filter(|n| n.starts_with("CLAUDE") && !KEEP.contains(&n.as_str())).collect()
}

/// 子プロセスの環境を整える：各ツールのログインや接続先を切り替えてしまう環境変数は、全部外す。
/// そのうえで、`auth_env`（agent_auth_env が決めた、API キーで動かすための環境変数）だけを足す。
/// macOS と Linux では、PATH に、各ツールがよく入る場所を足す（Finder から起動したアプリの PATH は、短いため）
pub(crate) fn prepare_env(command: &mut Command, auth_env: &[(String, String)]) {
    let (removed, set) = env_changes(auth_env);
    for name in removed {
        command.env_remove(name);
    }
    for (name, value) in set {
        command.env(name, value);
    }
}

/// 0.6.18：子に渡さない環境変数の名前と、足す（上書きする）もの。prepare_env と、ターミナルの疑似端末（コマンドの形が違う）で使う
pub(crate) fn env_changes(auth_env: &[(String, String)]) -> (Vec<String>, Vec<(String, std::ffi::OsString)>) {
    let mut removed: Vec<String> = STRIPPED_ENV.iter().map(|n| n.to_string()).collect();
    // いまの環境にあるもののうち、渡さないもの（envpolicy）：
    // サーバー版が自分の環境変数から読む秘密（API キー MAIC_KEY_… と、ライセンスの番号）・Claude Code の中から起動したときの外のセッションの名前・
    // 秘密らしい名前（ほかのサービスの鍵・合言葉・接続文字列）・個人の情報らしい名前（メール・電話）・人が「渡さない」に足した名前
    removed.extend(crate::envpolicy::blocked_names(&crate::envpolicy::current()));
    // 0.6.33：値が空のものは、足さずに外す（GitHub Copilot CLI の席で、利用者が「渡す」にした GH_TOKEN・GITHUB_TOKEN も外すため）
    removed.extend(auth_env.iter().filter(|(_, v)| v.is_empty()).map(|(n, _)| n.clone()));
    let mut set: Vec<(String, std::ffi::OsString)> = auth_env.iter().filter(|(_, v)| !v.is_empty()).map(|(n, v)| (n.clone(), v.into())).collect();
    if let Some(path) = os::child_path(&search_dirs()) {
        set.push(("PATH".to_string(), path));
    }
    (removed, set)
}

/// このアプリが、管理者の権限で動いているか（動いていたら、エージェントも、MCP のサーバーも、起動しない）
pub fn elevated() -> bool {
    // 自動テストを、管理者の権限でしか動かせない環境（GitHub Actions の Windows）のための切り替え。
    // テストのビルドにしか入らない（#[cfg(test)]）ので、配るアプリでは、いつも、本当の状態を見る。
    // 「管理者の権限なら断る」こと自体は、check_launch のテストで確かめている
    #[cfg(test)]
    if std::env::var_os(tests::ELEVATED_OK).is_some_and(|v| !v.is_empty()) {
        return false;
    }
    os::is_elevated()
}

/// プログラムを起動して、決まった時間だけ待ち、標準出力を返す（版の確認に使う）
fn run_briefly(program: &Path, args: &[String], timeout: Duration, env: &[(String, String)]) -> Option<String> {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    prepare_env(&mut command, env);
    proctree::prepare(&mut command);
    let mut child = command.spawn().ok()?;
    let tree = ProcessTree::attach(&child).ok();
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                if let Some(tree) = &tree {
                    tree.kill();
                }
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    reader.join().ok()
}

/// agy の自動の入れ替えを止める、公式の環境変数（antigravity.google/docs/cli/troubleshooting。2026-11-19 に確かめた）
pub const AGY_NO_UPDATE_ENV: &str = "AGY_CLI_DISABLE_AUTO_UPDATE";

/// 0.6.41：版を聞くときに、自分で入れ替え（自動の更新）を始めないようにする公式の指定。
/// 入れ替えが始まると、版の答えが 15 秒に間に合わず、入っているのに「入っていません」と出ることがある
pub(crate) fn version_env(kind: AgentKind) -> Vec<(String, String)> {
    match kind {
        AgentKind::Antigravity => vec![(AGY_NO_UPDATE_ENV.into(), "true".into())],
        AgentKind::Muse => vec![("MUSE_NO_AUTO_UPDATE".into(), "1".into())],
        // 0.6.44：版を聞くときに、自分を新しくしに行かない（公式の GROK_DISABLE_AUTOUPDATER。席で動かすときと同じ）
        AgentKind::Grok => vec![("GROK_DISABLE_AUTOUPDATER".into(), "1".into())],
        _ => Vec::new(),
    }
}

/// 登録したエージェントの、いまの版を読む（--version の1行目）。読めなければ、無し
pub fn read_version(agent: &AgentInfo) -> Option<String> {
    let mut args = agent.prefix.clone();
    args.push("--version".into());
    let output = run_briefly(Path::new(&agent.program), &args, Duration::from_secs(15), &version_env(agent.kind))?;
    let version: String = output.lines().next().unwrap_or_default().chars().filter(|c| !c.is_control()).take(80).collect();
    let version = version.trim().to_string();
    (!version.is_empty()).then_some(version)
}

/// PATH と、よくある置き場所から、エージェントを探す。見つけたものは、版を確かめて返す。
pub fn discover() -> Vec<AgentInfo> {
    let dirs = search_dirs();
    let node = find_in(&dirs, &os::node_names());
    let mut found = Vec::new();
    for kind in AgentKind::ALL {
        for dir in &dirs {
            let Some((program, prefix)) = launch_in(dir, kind, node.as_deref()) else {
                continue;
            };
            let program_text = program.to_string_lossy().into_owned();
            if found.iter().any(|a: &AgentInfo| a.kind == kind && a.program == program_text && a.prefix == prefix) {
                continue;
            }
            let mut args = prefix.clone();
            args.push("--version".into());
            let Some(output) = run_briefly(&program, &args, Duration::from_secs(15), &version_env(kind)) else {
                continue;
            };
            let version: String = output.lines().next().unwrap_or_default().chars().filter(|c| !c.is_control()).take(80).collect();
            if version.trim().is_empty() {
                continue;
            }
            found.push(AgentInfo { kind, program: program_text, prefix, version: version.trim().to_string(), isolated: is_isolated(kind) });
        }
    }
    found
}

const AGENTS_FILE: &str = "agents.json";

pub fn load_registered(data_root: &Path) -> Vec<AgentInfo> {
    let agents: Vec<AgentInfo> = fs::read(data_root.join(AGENTS_FILE)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    with_isolation(agents)
}

/// 0.6.51：作業者の一覧の1行。登録した中身に、「このアプリの設定で、API キー（使ったぶんだけ料金がかかる）で動かすか」を添える。
/// 画面は、これを見て、定額（CLI）と従量（API）の欄に分ける。保存はせず、読むたびに決める
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentListItem {
    #[serde(flatten)]
    pub info: AgentInfo,
    pub key_billed: bool,
}

/// 0.6.51：このアプリが、その作業者に API キーを渡して動かすか（agent_auth_env と同じ決まり）。
/// - Gemini CLI・DeepSeek Harness：いつも API キー
/// - Antigravity CLI：設定で「API キーで動かす」にしたときだけ（既定は、契約のログイン）
/// - OpenCode・Grok Build：設定で「このアプリのキーを渡す」にしたときだけ
/// - Claude Code・Codex CLI：サーバーの設定で API キーにしたときだけ
/// - ほか：渡さない。ただし、CLI に API キーでログインしてあれば、CLI がそれで動く（それは、ログインの状態で見分ける）
pub fn key_billed(kind: AgentKind, api_key_auth: bool, agy_api_key: bool, app_keys: &[AgentKind]) -> bool {
    match kind {
        AgentKind::Gemini | AgentKind::Deepseek => true,
        AgentKind::Antigravity => agy_api_key,
        AgentKind::Opencode | AgentKind::Grok => app_keys.contains(&kind),
        AgentKind::Claude | AgentKind::Codex => api_key_auth,
        AgentKind::Cursor | AgentKind::Muse | AgentKind::Copilot | AgentKind::Kiro => false,
    }
}

/// 隔離できるかを、いまの環境で調べ直して付ける（保存してある値は、使わない）
pub fn with_isolation(agents: Vec<AgentInfo>) -> Vec<AgentInfo> {
    agents.into_iter().map(|a| AgentInfo { isolated: is_isolated(a.kind), ..a }).collect()
}

pub fn save_registered(data_root: &Path, agents: &[AgentInfo]) -> Result<(), String> {
    fs::create_dir_all(data_root).map_err(|e| format!("storage: {e}"))?;
    fs::write(data_root.join(AGENTS_FILE), serde_json::to_vec_pretty(agents).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))
}

/// 見つけた候補の中から、ユーザーが選んだものを登録する。候補に無い場所は、登録できない。
pub fn register(registered: &mut Vec<AgentInfo>, candidates: &[AgentInfo], kind: AgentKind, program: &str) -> Result<(), String> {
    let chosen = candidates.iter().find(|c| c.kind == kind && c.program == program).ok_or(ERR_NOT_REGISTERED)?;
    registered.retain(|a| a.kind != kind);
    registered.push(chosen.clone());
    Ok(())
}

// ---- 作業場所ごとの「使ってよいコマンド」 ----

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkspaceCommands {
    /// 作業用のコピーを作った直後に、アプリが1回だけ動かす準備のコマンド（依存物を入れる、など。無ければ、動かさない）
    pub setup: Option<String>,
    /// エージェントが終わったあと、アプリが作業用のコピーで動かすテストのコマンド（無ければ、動かさない）
    pub test: Option<String>,
    /// エージェントが使ってよいコマンド（テスト・ビルドなど）
    pub allowed: Vec<String>,
    /// 古い形の「ネットワークを使わせる」（0.5.0 まで）。読むときだけ使う（オン＝いつも許す、オフ＝計画に任せる）。
    /// 今は net_policy を使う（checked で、こちらも合わせて書く）
    pub network: bool,
    /// ネット・MCP の許し方：計画に任せる（既定）／いつも許す／いつも断る（計画と承認より強い）
    pub net_policy: Option<NetPolicy>,
    /// 隔離できないエージェントを、この作業場所で動かすことに、ユーザーが同意したエージェントの種類
    pub consent: Vec<AgentKind>,
    /// Windows で、Claude Code を WSL2 の中で動かすときの、Linux の名前（選んでいなければ、Windows でそのまま動かす）
    pub wsl: Option<String>,
    /// この作業場所で、作ったものを動かして試す（作ったものを開く）ことに、ユーザーが同意した
    pub play: bool,
    /// この作業場所の秘密の名前（値は OS の安全な保存領域。wsecrets）。準備・テストのコマンドと、開くときの台本にだけ渡す
    pub secrets: Vec<String>,
    /// 0.6.0：作業場所の設定と、利用者の MCP を、作業者に読ませるか（None は、既定のオン。Some(false) で切る）
    pub project_config: Option<bool>,
    /// 0.6.17：新しい作業用のコピーへ、元の作業場所から写すファイルのパターン（git に入らないもの。秘密らしいものは写さない）
    pub copy: Vec<String>,
    /// 0.6.17：作業用のコピーを消す前に、アプリが動かす片づけの台本（任意）
    pub cleanup: Option<String>,
    /// 0.6.17：人が確かめて OK した、共有の設定（.multiaichat/workspace.json）の中身の SHA-256
    pub shared_ok: Option<String>,
}

impl WorkspaceCommands {
    pub fn checked(self) -> Result<WorkspaceCommands, String> {
        let net = self.net();
        let tidy = |c: Option<String>| c.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let (setup, test, cleanup) = (tidy(self.setup), tidy(self.test), tidy(self.cleanup));
        let allowed: Vec<String> = self.allowed.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect();
        if setup.iter().chain(test.iter()).chain(cleanup.iter()).chain(allowed.iter()).any(|c| !valid_command(c)) || allowed.len() > 20 {
            return Err(ERR_BAD_COMMAND.into());
        }
        let copy = crate::wsconfig::checked_patterns(&self.copy)?;
        let shared_ok = self.shared_ok.map(|h| h.trim().to_ascii_lowercase()).filter(|h| h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit()));
        let mut consent = self.consent;
        consent.dedup();
        let wsl = self.wsl.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
        if wsl.as_deref().is_some_and(|d| !wsl::valid_distro(d)) {
            return Err(ERR_BAD_COMMAND.into());
        }
        let mut secrets: Vec<String> = Vec::new();
        for name in self.secrets.iter().map(|n| n.trim()) {
            if !crate::wsecrets::valid_name(name) {
                return Err(crate::wsecrets::ERR_BAD_NAME.into());
            }
            if !secrets.iter().any(|s| s == name) {
                secrets.push(name.to_string());
            }
        }
        if secrets.len() > crate::wsecrets::MAX_SECRETS {
            return Err(crate::wsecrets::ERR_TOO_MANY.into());
        }
        Ok(WorkspaceCommands {
            setup,
            test,
            allowed,
            network: net == NetPolicy::Always,
            net_policy: Some(net),
            consent,
            wsl,
            play: self.play,
            secrets,
            project_config: self.project_config,
            copy,
            cleanup,
            shared_ok,
        })
    }

    /// 作業場所の設定と、利用者の MCP を、作業者に読ませるか（既定はオン）
    pub fn project(&self) -> bool {
        self.project_config != Some(false)
    }

    /// この作業場所での、ネット・MCP の許し方（古い形の値も、読み替える）
    pub fn net(&self) -> NetPolicy {
        self.net_policy.unwrap_or(if self.network { NetPolicy::Always } else { NetPolicy::Plan })
    }
}

/// 作業場所ごとの、ネット・MCP の許し方
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NetPolicy {
    /// 計画の承認で、その作業だけ許す（既定）
    #[default]
    Plan,
    /// ネットは、いつも許す（MCP は、計画の承認で）
    Always,
    /// いつも断る（計画と承認より強い）。ネット・MCP・外のサイトを開くブラウザ、全部
    Never,
}

/// その作業で、ネットを使わせるか（作業場所の決まりと、承認した計画から）
pub fn task_network(commands: &WorkspaceCommands, request: &AgentRequest) -> bool {
    match commands.net() {
        NetPolicy::Never => false,
        NetPolicy::Always => true,
        NetPolicy::Plan => request.access.network,
    }
}

/// その作業で、MCP を使わせてよいか（使うサーバーは、承認した計画で決まる）
pub fn task_mcp(commands: &WorkspaceCommands, request: &AgentRequest) -> bool {
    // 内蔵ブラウザの「この PC の中だけ」は、ネットを使わないので、作業場所が「ネットはいつも断る」でも渡せる。
    // 0.6.9（A）：生成の道具は、頼みの文を外のサービスに送るので、作業場所が「ネットはいつも断る」なら渡さない
    (commands.net() != NetPolicy::Never && (!request.access.mcp.is_empty() || request.access.browser.is_some() || request.access.gen.as_ref().is_some_and(|g| !g.tools.is_empty())))
        || request.access.browser == Some(crate::browser::BrowserReach::Local)
        || request.access.open
}

const COMMANDS_FILE: &str = "workspace-commands.json";

/// 作業場所（フォルダの場所）→ 使ってよいコマンド
pub fn load_commands(data_root: &Path) -> HashMap<String, WorkspaceCommands> {
    fs::read(data_root.join(COMMANDS_FILE)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

pub fn save_commands(data_root: &Path, commands: &HashMap<String, WorkspaceCommands>) -> Result<(), String> {
    fs::create_dir_all(data_root).map_err(|e| format!("storage: {e}"))?;
    fs::write(data_root.join(COMMANDS_FILE), serde_json::to_vec_pretty(commands).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))
}

// ---- 作業用のコピー（git worktree） ----

pub fn branch_name(run_id: &str, task_id: &str) -> String {
    format!("maic/{run_id}/{task_id}")
}

/**
 * 作業用のコピーを置く場所。ふつうは、アプリのデータの下（worktrees）。
 * Windows で、アプリのデータが %APPDATA% の下にあるときは、ホームの下（~\.<名前>-worktrees）に置く（~\.<名前> には、ほかのものがあるので、分ける）。
 * Codex CLI の Windows の囲い（elevated）は、AppData の下の作業フォルダでは、コマンドを1つも起動できない
 * （CreateProcessWithLogonW が 267 で失敗する。2026-11-18、0.170.0 で確かめた。一時フォルダとホームの下では動く）
 */
pub fn worktrees_root(data_root: &Path) -> PathBuf {
    if cfg!(windows) {
        let roaming = std::env::var_os("APPDATA").map(PathBuf::from).filter(|p| !p.as_os_str().is_empty());
        if let (Some(roaming), Some(home)) = (roaming, os::home_dir()) {
            if data_root.starts_with(&roaming) {
                return home.join(format!(".{}-worktrees", crate::app::SLUG));
            }
        }
    }
    data_root.join("worktrees")
}

/// その実行の作業用のコピーの置き場所。前の版で作った実行（アプリのデータの下に、もうあるもの）は、そのままの場所を使う
fn run_root(data_root: &Path, run_id: &str) -> PathBuf {
    let legacy = data_root.join("worktrees").join(run_id);
    if legacy.exists() {
        return legacy;
    }
    worktrees_root(data_root).join(run_id)
}

pub fn worktree_dir(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    run_root(data_root, run_id).join(task_id)
}

fn base_file(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    run_root(data_root, run_id).join(format!("{task_id}.base"))
}

/// その実行の、始まりのコミット（初めの、依存の無い作業を始めたところ）を控えるファイル
fn root_base_file(data_root: &Path, run_id: &str) -> PathBuf {
    run_root(data_root, run_id).join("root.base")
}

/// 0.6.15：その実行の、始まりのコミット（控えがあるときだけ）。取り込んだあとの作業場所で、書き換わった台本を比べるのに使う
pub fn root_base(data_root: &Path, run_id: &str) -> Option<String> {
    if !valid_token(run_id) {
        return None;
    }
    fs::read_to_string(root_base_file(data_root, run_id)).ok().map(|s| s.trim().to_string()).filter(|s| valid_commit(s))
}

/// その実行で作業者が書き換えたものを比べる、元のコミット。控えが無ければ（前の版で始めた実行）、その作業の始まり
pub fn run_base(data_root: &Path, run_id: &str, task_id: &str) -> Option<String> {
    fs::read_to_string(root_base_file(data_root, run_id)).or_else(|_| fs::read_to_string(base_file(data_root, run_id, task_id))).ok().map(|s| s.trim().to_string()).filter(|s| valid_commit(s))
}

/// 秘密を渡してよいか：その実行で作業者が書き換えた台本のうち、人がまだ OK していないもの（空なら、渡してよい）
pub fn held_scripts_in(data_root: &Path, run_id: &str, task_id: &str, commands: &WorkspaceCommands) -> Vec<String> {
    if commands.secrets.is_empty() {
        return Vec::new();
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    match run_base(data_root, run_id, task_id) {
        Some(base) if dir.join(".git").exists() => crate::wsecrets::held_scripts(data_root, run_id, &dir, &base, commands),
        _ => Vec::new(),
    }
}

/// 0.6.0：その実行で、作業者が書き換えた設定のファイル（作業場所の設定・指示のファイル）。始まりのコミットが分からなければ、空
pub fn config_changes(data_root: &Path, run_id: &str, task_id: &str, dir: &Path) -> Vec<String> {
    match run_base(data_root, run_id, task_id) {
        Some(base) if dir.join(".git").exists() => crate::project_config::changed_config_files(dir, &base),
        _ => Vec::new(),
    }
}

/// 人が、その作業用のコピーの、書き換わった台本を確かめて OK した
pub fn approve_scripts_in(data_root: &Path, run_id: &str, task_id: &str, commands: &WorkspaceCommands) -> Result<Vec<String>, String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(ERR_BAD_ID.into());
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    let base = run_base(data_root, run_id, task_id).ok_or("worktree_not_found")?;
    if !dir.join(".git").exists() {
        return Err("worktree_not_found".into());
    }
    crate::wsecrets::approve_scripts(data_root, run_id, &dir, &base, commands)
}

/// 0.6.17：ポートの割り当ての控えを置く場所（作業用のコピーの置き場。<置き場>/<実行>/<作業>）
fn ports_root(dir: &Path) -> Option<&Path> {
    dir.parent()?.parent()
}

/// 0.6.17：作業用のコピーの、元の作業場所（.git のファイルの gitdir: <作業場所>/.git/worktrees/<名前> から）
pub fn main_workspace_of(dir: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(dir.join(".git")).ok()?;
    let gitdir = PathBuf::from(text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim());
    let git_dir = gitdir.parent()?.parent()?;
    git_dir.file_name().filter(|n| n.eq_ignore_ascii_case(".git"))?;
    git_dir.parent().map(Path::to_path_buf)
}

/// 0.6.17：その作業用のコピーのポートの範囲（まだ無ければ割り当てる）。作業用のコピーでないフォルダ（作業場所そのもの）には、無し
pub fn task_ports(dir: &Path) -> Option<crate::ports::PortRange> {
    main_workspace_of(dir)?;
    ports_root(dir).map(|root| crate::ports::assign(root, dir))
}

/// 0.6.17：作業者に添える、ポートの英語の知らせ
pub fn ports_note(range: crate::ports::PortRange) -> String {
    format!(
        "Ports for this work copy: {}-{} (environment variables PORT={}, MAIC_PORT_BASE, MAIC_PORT_COUNT). \
If you start a dev server or any other local server, use $PORT (or another port in that range) and bind it to 127.0.0.1. \
Do not use default ports such as 3000, 5173 or 8080: other work may be running at the same time.",
        range.base,
        range.base + range.count - 1,
        range.base
    )
}

/// 0.6.17：作業用のコピーで動かす台本・作業者・ターミナルに渡す環境変数（作業場所・作業用のコピーの場所と、その作業のポート）。
/// WSL の中で動かすものには、渡さない（環境変数を WSL の中に渡していないため）
pub fn task_env(spot: &Spot) -> Vec<(String, String)> {
    match spot {
        Spot::Native(dir) => crate::ports::env(&main_workspace_of(dir).unwrap_or_else(|| dir.clone()), dir, task_ports(dir)),
        Spot::Wsl(_) => Vec::new(),
    }
}

/// 0.6.17：準備の台本が失敗したときに、作業者に伝える英語の知らせ（出力の最後。秘密の値は伏せてある）
pub fn setup_failed_note(setup: &TestResult) -> String {
    let tail: String = setup.output.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
    let how = match (setup.timed_out, setup.exit_code) {
        (true, _) => "it timed out".to_string(),
        (false, Some(code)) => format!("exit code {code}"),
        (false, None) => "it could not start".to_string(),
    };
    format!(
        "Note from the app: the workspace setup script (`{}`) failed in this work copy before you started ({how}). The last part of its output:\n```\n{}\n```\n\
First decide what to do: if you can fix the cause inside this work copy, fix it and then do the task. \
If you cannot or should not fix it yourself (for example, it needs a secret, a tool that is not installed, or network access you do not have), \
do not work around it; say clearly in your final report that the setup failed and why, so a person can handle it.",
        setup.command,
        tail.trim()
    )
}

/// 0.6.17：作業用のコピーを消す前に、片づけの台本を動かす（その作業用のコピーがあって、台本が決まっているときだけ）
pub fn run_cleanup_script(data_root: &Path, run_id: &str, task_id: &str, commands: &WorkspaceCommands, running: &Running, secrets: &[(String, Secret)]) -> Option<TestResult> {
    let command = commands.cleanup.as_ref()?;
    if !valid_token(run_id) || !valid_token(task_id) || wsl_mark(data_root, run_id, task_id).is_some() {
        return None;
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    if !dir.join(".git").exists() {
        return None;
    }
    Some(run_guarded(command, &Spot::Native(dir), running, data_root, run_id, task_id, commands, secrets))
}

/// 0.6.17：その実行の、作業用のコピーがある作業の名前
pub fn run_task_ids(data_root: &Path, run_id: &str) -> Vec<String> {
    if !valid_token(run_id) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(run_root(data_root, run_id)) else { return Vec::new() };
    let mut out: Vec<String> = entries.flatten().filter(|e| e.path().join(".git").exists()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| valid_token(n)).collect();
    out.sort();
    out
}

/// 秘密を渡して動かす。人がまだ OK していない台本があれば、渡さずに動かして、そのことを結果に書く
#[allow(clippy::too_many_arguments)]
fn run_guarded(command: &str, spot: &Spot, running: &Running, data_root: &Path, run_id: &str, task_id: &str, commands: &WorkspaceCommands, secrets: &[(String, Secret)]) -> TestResult {
    let held = match spot {
        Spot::Native(_) if !secrets.is_empty() => held_scripts_in(data_root, run_id, task_id, commands),
        _ => Vec::new(),
    };

    let extra = task_env(spot);
    if held.is_empty() {
        return run_command_env(command, spot, TEST_TIMEOUT, running, run_id, task_id, secrets, &extra);
    }
    let mut result = run_command_env(command, spot, TEST_TIMEOUT, running, run_id, task_id, &[], &extra);
    result.output = format!("{}\n{}", crate::wsecrets::held_note(&held), result.output);
    result.secrets_held = held;
    result
}

/// 作業用のコピーを用意する。もうあれば（差し戻しの続き）、そのまま使う。
/// 新しく作るときは、依存する作業があればそのブランチから、無ければ作業場所のいまのコミットから、新しいブランチを切る。
/// ユーザーの作業中のフォルダ（いまのブランチ・未コミットの変更）には触れない。無視されているファイルは、写らない。
pub fn prepare_worktree(data_root: &Path, workspace: &Path, run_id: &str, task_id: &str, depends_on: &[String], base: Option<&str>) -> Result<PathBuf, String> {
    if !valid_token(run_id) || !valid_token(task_id) || depends_on.iter().any(|d| !valid_token(d)) || base.is_some_and(|b| !valid_commit(b)) {
        return Err(ERR_BAD_ID.into());
    }
    if !crate::workspace::is_git_repo(workspace) {
        return Err(ERR_NOT_GIT.into());
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    if dir.join(".git").exists() {
        return Ok(dir);
    }
    fs::create_dir_all(dir.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
    let start = start_point(workspace, run_id, depends_on, base)?;
    let base = git(workspace, &["rev-parse", &start])?.trim().to_string();
    let branch = branch_name(run_id, task_id);
    git(workspace, &["worktree", "add", "--quiet", "-b", &branch, &dir.to_string_lossy(), &start])?;
    // 依存する作業が2つ以上あるときは、残りも取り込んでから始める（ぶつかったら、この作業は始められない）
    for dep in depends_on.iter().skip(1) {
        if let Err(e) = git(&dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "merge", "--no-edit", "--quiet", &branch_name(run_id, dep)]) {
            let _ = git(&dir, &["merge", "--abort"]);
            return Err(format!("dependency_conflict: {e}"));
        }
    }
    // 0.6.14：依存する作業が git に入れなかった大きいファイル（glb・動画など）を、この作業のコピーにも写す（次の作業で使えるように）
    carry_large_files(data_root, run_id, depends_on, &dir);
    fs::write(base_file(data_root, run_id, task_id), &base).map_err(|e| format!("storage: {e}"))?;
    if depends_on.is_empty() && task_id != INTEG && !root_base_file(data_root, run_id).exists() {
        fs::write(root_base_file(data_root, run_id), &base).map_err(|e| format!("storage: {e}"))?;
    }
    Ok(dir)
}

/// 0.6.14：依存する作業の、git に入れなかった大きいファイルを、新しい作業用のコピーの同じ場所へ写す。
/// 0.6.14 の本物の Tripo の試しで、66MB の glb が git に入らず、それを使うゲームの作業のコピーに無かった。
/// 写したものは、この作業のコミットにも入らない（大きいので、コミットのときに、また外す）。そのため、さらに後の作業にも渡る。
/// すでに同じ場所にファイルがあれば、写さない。WSL の中の作業用のコピーには写さない（ISSUES に書いた）
fn carry_large_files(data_root: &Path, run_id: &str, depends_on: &[String], dir: &Path) -> Vec<String> {
    let mut carried = Vec::new();
    for dep in depends_on {
        let sources = [worktree_dir(data_root, run_id, dep), kept_large_dir(data_root, run_id).join(dep)];
        for file in large_files(data_root, run_id, dep).into_iter().filter(|f| safe_large_path(&f.path)) {
            let dest = dir.join(&file.path);
            if dest.exists() {
                continue;
            }
            let Some(src) = sources.iter().map(|root| root.join(&file.path)).find(|p| p.is_file()) else { continue };
            if dest.parent().map(fs::create_dir_all).transpose().is_ok() && fs::copy(&src, &dest).is_ok() {
                carried.push(file.path);
            }
        }
    }
    carried
}

/// コミットの番号（16進の40桁か64桁）の形をしているか
pub fn valid_commit(id: &str) -> bool {
    (id.len() == 40 || id.len() == 64) && id.chars().all(|c| c.is_ascii_hexdigit())
}

/// 新しい作業を、どこから始めるか：依存する作業があればそのブランチ、指定のコミットがあればそこ（「比べる実行」）、無ければ、いまのコミット
fn start_point(workspace: &Path, run_id: &str, depends_on: &[String], base: Option<&str>) -> Result<String, String> {
    match (depends_on.first(), base) {
        (Some(dep), _) => Ok(branch_name(run_id, dep)),
        (None, Some(base)) => {
            // そのコミットが、この作業場所にあることを確かめる
            git(workspace, &["cat-file", "-e", &format!("{base}^{{commit}}")]).map_err(|_| ERR_BAD_ID.to_string())?;
            Ok(base.to_string())
        }
        // 0.6.13：コミットが1つも無いと HEAD が無い。git の英語のエラーではなく、分かりやすい知らせにする
        (None, None) => match git(workspace, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) {
            Ok(head) if !head.trim().is_empty() => Ok(head.trim().to_string()),
            _ => Err(ERR_NO_COMMITS.to_string()),
        },
    }
}

// ---- WSL の中の、作業用のコピー（Windows で、Claude Code を囲いの中で動かすとき） ----

/// WSL の中に作った作業用のコピーの控え（どの Linux の、どこに作ったか）。これがある作業は、git も、片付けも、WSL の中で行う
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WslMark {
    pub session: wsl::Session,
    /// 作業用のコピーの場所（Linux の側の場所）
    pub dir: String,
    /// 作業場所（Windows のフォルダ）を、Linux の側から見た場所
    pub workspace: String,
}

fn wsl_mark_file(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    run_root(data_root, run_id).join(format!("{task_id}.wsl"))
}

pub fn wsl_mark(data_root: &Path, run_id: &str, task_id: &str) -> Option<WslMark> {
    fs::read(wsl_mark_file(data_root, run_id, task_id)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
}

/// WSL の中に、作業用のコピーを用意する（決まりは、prepare_worktree と同じ）
pub fn prepare_worktree_wsl(data_root: &Path, workspace: &Path, session: &wsl::Session, run_id: &str, task_id: &str, depends_on: &[String], base: Option<&str>) -> Result<WslMark, String> {
    if !valid_token(run_id) || !valid_token(task_id) || depends_on.iter().any(|d| !valid_token(d)) || base.is_some_and(|b| !valid_commit(b)) {
        return Err(ERR_BAD_ID.into());
    }
    if !crate::workspace::is_git_repo(workspace) {
        return Err(ERR_NOT_GIT.into());
    }
    if let Some(mark) = wsl_mark(data_root, run_id, task_id) {
        return Ok(mark);
    }
    let linux_workspace = wsl::linux_path(&session.distro, workspace)?;
    let parent = format!("{}/{run_id}", wsl::worktree_root(session));
    let dir = format!("{parent}/{task_id}");
    wsl::make_dir(session, &parent)?;
    let start = start_point(workspace, run_id, depends_on, base)?;
    let base = git(workspace, &["rev-parse", &start])?.trim().to_string();
    wsl::git(session, &linux_workspace, &["worktree", "add", "--quiet", "-b", &branch_name(run_id, task_id), &dir, &start])?;
    let mark = WslMark { session: session.clone(), dir: dir.clone(), workspace: linux_workspace };
    let record = || -> Result<(), String> {
        let file = wsl_mark_file(data_root, run_id, task_id);
        fs::create_dir_all(file.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
        fs::write(&file, serde_json::to_vec(&mark).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
        fs::write(base_file(data_root, run_id, task_id), &base).map_err(|e| format!("storage: {e}"))
    };
    record()?;
    for dep in depends_on.iter().skip(1) {
        if let Err(e) = wsl::git(session, &dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "merge", "--no-edit", "--quiet", &branch_name(run_id, dep)]) {
            let _ = wsl::git(session, &dir, &["merge", "--abort"]);
            return Err(format!("dependency_conflict: {e}"));
        }
    }
    Ok(mark)
}

/// その作業の、作業用のコピーの中で git を動かす（WSL の中のコピーなら、WSL の git で）
fn task_git(data_root: &Path, run_id: &str, task_id: &str, args: &[&str]) -> Result<String, String> {
    match wsl_mark(data_root, run_id, task_id) {
        Some(mark) => wsl::git(&mark.session, &mark.dir, args),
        None => git(&worktree_dir(data_root, run_id, task_id), args),
    }
}

/// その作業の、作業用のコピーがあるか
fn task_worktree_exists(data_root: &Path, run_id: &str, task_id: &str) -> bool {
    wsl_mark(data_root, run_id, task_id).is_some() || worktree_dir(data_root, run_id, task_id).join(".git").exists()
}

/// その作業の変更を、そのブランチにコミットする（エージェントが自分でコミットしていれば、何もしない）
pub fn commit_task(data_root: &Path, run_id: &str, task_id: &str, message: &str) -> Result<(), String> {
    // agy の見張りのフックが残っていたら（途中でアプリが落ちた、など）、コミットに入れないよう、先に外す
    if wsl_mark(data_root, run_id, task_id).is_none() {
        let dir = worktree_dir(data_root, run_id, task_id);
        remove_agy_guard(&dir);
        remove_notes(&dir);
        remove_shots(&dir);
    }
    let g = |args: &[&str]| task_git(data_root, run_id, task_id, args);
    // マージの途中（ぶつかりを直す作業）なら、変更が無くても、マージを記録する
    let merging = g(&["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok();
    // 0.6.4（A）：作業の始まり。作業者が自分でコミットした大きいファイルも外すため、ここからのコミットを見る
    let base = fs::read_to_string(base_file(data_root, run_id, task_id)).ok().map(|b| b.trim().to_string()).filter(|b| valid_commit(b));
    let squashed = match (&base, merging) {
        (Some(base), false) => crate::large::squash_if_large(&g, base)?,
        _ => false,
    };
    // git lfs が使えれば、その回の git にだけ LFS の設定を渡す（.gitattributes の filter=lfs に当たるものが、LFS で入る）
    let mut add = crate::large::lfs_config(&g);
    add.extend(["add", "-A"]);
    g(&add)?;
    let large = crate::large::unstage_large(&g, base.as_deref().unwrap_or("HEAD"))?;
    write_large(data_root, run_id, task_id, &large);
    if !merging && g(&["diff", "--cached", "--quiet", "HEAD"]).is_ok() {
        return Ok(());
    }
    let message = if squashed { format!("{message}\n\n（大きいファイルを git に入れないため、作業者のコミットを1つにまとめました）") } else { message.to_string() };
    g(&["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "commit", "--quiet", "--no-verify", "-m", &message]).map(|_| ())
}

/// 0.6.4（A）：その作業で、大きいので git に入れなかったファイルの控え
fn large_file(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    run_root(data_root, run_id).join(format!("{task_id}.large.json"))
}

fn write_large(data_root: &Path, run_id: &str, task_id: &str, large: &[crate::large::LargeFile]) {
    let file = large_file(data_root, run_id, task_id);
    if large.is_empty() {
        let _ = fs::remove_file(file);
    } else if let Ok(bytes) = serde_json::to_vec(large) {
        let _ = fs::write(file, bytes);
    }
}

/// その作業で、大きいので git に入れなかったファイル
pub fn large_files(data_root: &Path, run_id: &str, task_id: &str) -> Vec<crate::large::LargeFile> {
    fs::read(large_file(data_root, run_id, task_id)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// 0.6.5（ISSUES 270）：「ブランチのまま残す」とき、git に入れなかった大きいファイルを置いておく場所（作業用のコピーは片付けるので）
pub fn kept_large_dir(data_root: &Path, run_id: &str) -> PathBuf {
    data_root.join("large-kept").join(run_id)
}

/// 控えの名前が、作業用のコピーの中を指しているか（../ や、絶対の場所は使わない）
fn safe_large_path(path: &str) -> bool {
    !(path.split('/').any(|p| p == ".." || p.is_empty()) || path.starts_with(['/', '\\']) || path.contains(':'))
}

/// 大きいファイルの控えがある作業（.large.json のある作業）
fn large_tasks(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut tasks: Vec<String> = entries.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".large.json")).map(str::to_string)).filter(|t| valid_token(t)).collect();
    tasks.sort();
    tasks
}

/// 「ブランチのまま残す」とき：git に入れなかった大きいファイルを、作業用のコピーから、アプリの置き場所へ移す（あとで取り込むときに写すため）。
/// WSL の中の作業用のコピーのものは、移さない（ISSUES に書いた）
fn keep_large_files(data_root: &Path, run_id: &str) {
    let kept = kept_large_dir(data_root, run_id);
    for task_id in large_tasks(&run_root(data_root, run_id)) {
        if wsl_mark(data_root, run_id, &task_id).is_some() {
            continue;
        }
        let files = large_files(data_root, run_id, &task_id);
        let worktree = worktree_dir(data_root, run_id, &task_id);
        let mut moved = Vec::new();
        for file in files.into_iter().filter(|f| safe_large_path(&f.path)) {
            let src = worktree.join(&file.path);
            let dest = kept.join(&task_id).join(&file.path);
            let done = src.is_file() && dest.parent().map(fs::create_dir_all).transpose().is_ok() && (fs::rename(&src, &dest).is_ok() || fs::copy(&src, &dest).is_ok());
            if done {
                moved.push(file);
            }
        }
        if let Ok(bytes) = serde_json::to_vec(&moved) {
            if !moved.is_empty() {
                let _ = fs::write(kept.join(format!("{task_id}.large.json")), bytes);
            }
        }
    }
}

/// 取り込みのとき：その実行の作業で、git に入れなかった大きいファイルを、作業用のコピー（「残す」を選んだあとなら、アプリの置き場所）から、
/// 作業場所の同じ場所へ写す（同じ場所に別のファイルがあれば、名前に印を付けて写す。作業場所の .gitignore には足さない）
fn copy_large_files(data_root: &Path, workspace: &Path, run_id: &str) -> Vec<crate::large::LargeFile> {
    let mut out = Vec::new();
    let kept = kept_large_dir(data_root, run_id);
    let mut tasks: Vec<(String, bool)> = large_tasks(&run_root(data_root, run_id)).into_iter().map(|t| (t, false)).collect();
    for task_id in large_tasks(&kept) {
        if !tasks.iter().any(|(t, _)| *t == task_id) {
            tasks.push((task_id, true));
        }
    }
    let mark: String = run_id.chars().take(8).collect();
    for (task_id, from_kept) in tasks {
        let listed = if from_kept {
            fs::read(kept.join(format!("{task_id}.large.json"))).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
        } else {
            large_files(data_root, run_id, &task_id)
        };
        for mut file in listed {
            if !safe_large_path(&file.path) {
                file.problem = Some("bad_path".into());
                out.push(file);
                continue;
            }
            let (target, copy) = crate::large::copy_target(workspace, &file.path, file.size, &mark);
            let copied = if !copy {
                Ok(())
            } else if from_kept {
                let src = kept.join(&task_id).join(&file.path);
                let dest = workspace.join(&target);
                dest.parent().map(fs::create_dir_all).transpose().and_then(|_| fs::rename(&src, &dest).or_else(|_| fs::copy(&src, &dest).map(|_| ()))).map_err(|e| e.to_string())
            } else if let Some(wsl_mark) = wsl_mark(data_root, run_id, &task_id) {
                wsl::linux_path(&wsl_mark.session.distro, &workspace.join(&target)).and_then(|dest| {
                    let src = format!("{}/{}", wsl_mark.dir, file.path);
                    let parent = dest.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
                    wsl::make_dir(&wsl_mark.session, &parent)?;
                    match wsl::run(&wsl_mark.session.distro, None, &["cp", "--no-clobber", "--", &src, &dest])? {
                        (0, _) => Ok(()),
                        (_, text) => Err(text.chars().take(200).collect()),
                    }
                })
            } else {
                let src = worktree_dir(data_root, run_id, &task_id).join(&file.path);
                let dest = workspace.join(&target);
                dest.parent().map(fs::create_dir_all).transpose().and_then(|_| fs::copy(&src, &dest)).map(|_| ()).map_err(|e| e.to_string())
            };
            match copied {
                Ok(()) => file.copied_to = Some(target),
                Err(e) => file.problem = Some(e),
            }
            out.push(file);
        }
    }
    // 全部写せたら、置いておいたものを片付ける（写せなかったものがあれば、消さずに残す。理由は画面に出る）
    if out.iter().all(|f| f.problem.is_none()) {
        let _ = fs::remove_dir_all(&kept);
    }
    out
}

/// その作業の、作業用のコピーを片付ける（ブランチには触らない）
fn remove_task_worktree(data_root: &Path, workspace: &Path, run_id: &str, task_id: &str) {
    if let Some(mark) = wsl_mark(data_root, run_id, task_id) {
        let _ = wsl::git(&mark.session, &mark.workspace, &["worktree", "remove", "--force", &mark.dir]);
        wsl::remove_under_root(&mark.session, &mark.dir);
        wsl::remove_under_root(&mark.session, &format!("{}.settings.json", mark.dir));
        let _ = wsl::git(&mark.session, &mark.workspace, &["worktree", "prune"]);
        let _ = fs::remove_file(wsl_mark_file(data_root, run_id, task_id));
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    remove_agy_guard(&dir);
    // 0.6.17：巻き戻しの控え（アプリ専用の参照）も外す
    crate::checkpoint::drop_refs(workspace, data_root, run_id, Some(task_id));
    remove_worktree(workspace, &dir);
    // agy のメモ（brain・scratch・会話の記録）と、見張りの決まりも消す
    let _ = fs::remove_dir_all(agent_home_dir(data_root, run_id, task_id));
}

/// 作業用のコピーの中の変更を、そのブランチにコミットする（エージェントが自分でコミットしていれば、何もしない）
pub fn commit_worktree(dir: &Path, message: &str) -> Result<(), String> {
    git(dir, &["add", "-A"])?;
    if git(dir, &["status", "--porcelain"])?.trim().is_empty() {
        return Ok(());
    }
    git(dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "commit", "--quiet", "--no-verify", "-m", message]).map(|_| ())
}

/// 差分に入れる長さの上限（文字数）。超えたぶんは切り、切ったことを知らせる
pub const MAX_DIFF_CHARS: usize = 300_000;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffResult {
    pub diff: String,
    pub truncated: bool,
    pub files: Vec<String>,
    pub additions: u64,
    pub deletions: u64,
    /// 0.6.4（A）：大きいので git に入れなかったファイル（作業用のコピーには残っている。取り込みのときに写す）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub large: Vec<crate::large::LargeFile>,
}

/// その作業が始まったときから、いままでの差分
pub fn diff_worktree(data_root: &Path, run_id: &str, task_id: &str) -> Result<DiffResult, String> {
    let base = fs::read_to_string(base_file(data_root, run_id, task_id)).map_err(|_| "worktree_not_found".to_string())?;
    let base = base.trim();
    let full = task_git(data_root, run_id, task_id, &["diff", "--no-color", "--no-ext-diff", base, "HEAD"])?;
    let mut result = DiffResult { truncated: full.chars().count() > MAX_DIFF_CHARS, large: large_files(data_root, run_id, task_id), ..Default::default() };
    result.diff = full.chars().take(MAX_DIFF_CHARS).collect();
    for line in task_git(data_root, run_id, task_id, &["diff", "--numstat", base, "HEAD"])?.lines() {
        let mut parts = line.split('\t');
        let (added, deleted, path) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
        result.additions += added.parse::<u64>().unwrap_or(0);
        result.deletions += deleted.parse::<u64>().unwrap_or(0);
        if !path.is_empty() {
            result.files.push(path.to_string());
        }
    }
    Ok(result)
}

// ---- 起動・途中経過・停止 ----

/// 動いている子プロセスの控え（プロセスID と、プログラムの場所）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Leftover {
    pub pid: u32,
    pub program: String,
    /// WSL の中で動かしたときの、止めるための手がかり（Linux の名前と、目印）
    #[serde(default)]
    pub wsl: Option<(String, String)>,
}

const RUNNING_FILE: &str = "agent-running.json";

/// 動いている子プロセスを、手元のファイルに控える。アプリが落ちても、次に起動したときに、残ったプロセスを見つけて止められるように
#[derive(Default)]
pub(crate) struct Records {
    path: Option<PathBuf>,
    entries: Mutex<HashMap<String, Leftover>>,
}

impl Records {
    fn write(&self, entries: &HashMap<String, Leftover>) {
        if let Some(path) = &self.path {
            if let Ok(bytes) = serde_json::to_vec(entries) {
                let _ = fs::write(path, bytes);
            }
        }
    }

    fn add(&self, key: &str, leftover: Leftover) {
        let mut entries = self.entries.lock().unwrap();
        entries.insert(key.to_string(), leftover);
        self.write(&entries);
    }

    pub(crate) fn remove(&self, key: &str) {
        let mut entries = self.entries.lock().unwrap();
        if entries.remove(key).is_some() {
            self.write(&entries);
        }
    }
}

/// アプリを起動したときに、前回の実行で残ったエージェントのプロセスを見つけて、止める。止めた数を返す
pub fn sweep_leftovers(data_root: &Path) -> usize {
    let path = data_root.join(RUNNING_FILE);
    let entries: HashMap<String, Leftover> = fs::read(&path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let mut killed = 0;
    for leftover in entries.values() {
        // WSL の中で動かしたものは、Linux の側も止める（目印を持つプロセスだけが止まる）
        if let Some((distro, tag)) = &leftover.wsl {
            wsl::kill(distro, tag);
        }
        // プロセスID の使い回しで、別のプログラムを止めないように、控えたプログラムと同じものかを確かめる
        if os::program_is_running(leftover.pid, &leftover.program) {
            os::kill_tree(leftover.pid);
            killed += 1;
        }
    }
    let _ = fs::remove_file(&path);
    killed
}

/// 実行中の作業（実行ID/タスクID → 止めるための手がかり）
#[derive(Default)]
pub struct Running {
    tasks: Mutex<HashMap<String, Arc<RunningTask>>>,
    records: Arc<Records>,
}

/// 0.6.0（A）：Claude Code の公式の差し込み（--input-format stream-json）。標準入力を開けたままにして、人の話しかけを、
/// 決まった形の1行（user のメッセージ）で書き足す。最初の result が返ったら、標準入力を閉じる（終わる）。
/// 途中で差し込んだメッセージは、いまの答えにまとめられて、result が1つしか返らないことがある（0.6.0 の試しで、そうなった）。
/// 書いたメッセージの数だけ result を待つと、終わらない。閉じても、書き終えた行は、Claude Code が読んでから終わる
struct Injector {
    sender: Option<std::sync::mpsc::Sender<String>>,
}

/// Claude Code の stream-json の入力の、user のメッセージの1行
pub fn claude_user_line(text: &str) -> String {
    serde_json::json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": text }] } }).to_string()
}

/// stream-json の出力の、1回の答えの終わり（result）の行か
fn is_result_line(line: &str) -> bool {
    line.trim_start().starts_with('{') && serde_json::from_str::<serde_json::Value>(line).ok().is_some_and(|v| v.get("type").and_then(|t| t.as_str()) == Some("result"))
}

pub const ERR_NOT_LISTENING: &str = "agent_not_listening";

struct RunningTask {
    run_id: String,
    key: String,
    stop: AtomicBool,
    /// 0.6.0（A）：公式の差し込みができる作業（Claude Code）。無ければ、差し込めない
    input: Mutex<Option<Injector>>,
    input_rx: Mutex<Option<std::sync::mpsc::Receiver<String>>>,
    tree: Mutex<Option<ProcessTree>>,
    records: Arc<Records>,
    /// WSL の中で動かしているときの、止めるための手がかり（Linux の名前と、目印）
    wsl: Mutex<Option<(String, String)>>,
}

impl Running {
    /// 動いている子プロセスを、アプリのデータ用フォルダに控えながら動かす
    pub fn new(data_root: &Path) -> Running {
        Running { tasks: Mutex::new(HashMap::new()), records: Arc::new(Records { path: Some(data_root.join(RUNNING_FILE)), entries: Mutex::new(HashMap::new()) }) }
    }

    fn start(&self, run_id: &str, task_id: &str) -> Arc<RunningTask> {
        let key = format!("{run_id}/{task_id}");
        let task = Arc::new(RunningTask {
            run_id: run_id.to_string(),
            key: key.clone(),
            stop: AtomicBool::new(false),
            input: Mutex::new(None),
            input_rx: Mutex::new(None),
            tree: Mutex::new(None),
            records: self.records.clone(),
            wsl: Mutex::new(None),
        });
        self.tasks.lock().unwrap().insert(key, task.clone());
        task
    }

    fn finish(&self, run_id: &str, task_id: &str) {
        let key = format!("{run_id}/{task_id}");
        self.tasks.lock().unwrap().remove(&key);
        self.records.remove(&key);
    }

    /// 0.6.17：その作業（と、その作業のテスト・準備）が、いま動いているか
    pub fn busy(&self, run_id: &str, task_id: &str) -> bool {
        let key = format!("{run_id}/{task_id}");
        self.tasks.lock().unwrap().keys().any(|k| *k == key || k.starts_with(&format!("{key}#")))
    }

    /// その実行の作業を、全部止める（子プロセスを、その子の子まで終わらせる）
    pub fn stop_run(&self, run_id: &str) {
        for task in self.tasks.lock().unwrap().values().filter(|t| t.run_id == run_id) {
            task.kill();
        }
    }

    /// 0.6.0（A）：1つの作業だけを止める（「今すぐ割り込む」。止めたあと、続きとして、人の話しかけを渡す）
    pub fn stop_task(&self, run_id: &str, task_id: &str) -> bool {
        match self.tasks.lock().unwrap().get(&format!("{run_id}/{task_id}")) {
            Some(task) => {
                task.kill();
                true
            }
            None => false,
        }
    }

    /// 0.6.0（A）：動いている作業に、人の話しかけを、公式の差し込みで渡す（Claude Code だけ）。差し込めなければ、断る
    pub fn inject(&self, run_id: &str, task_id: &str, text: &str) -> Result<(), String> {
        let task = self.tasks.lock().unwrap().get(&format!("{run_id}/{task_id}")).cloned().ok_or(ERR_NOT_LISTENING)?;
        let mut input = task.input.lock().unwrap();
        let injector = input.as_mut().ok_or(ERR_NOT_LISTENING)?;
        let sender = injector.sender.as_ref().ok_or(ERR_NOT_LISTENING)?;
        sender.send(claude_user_line(text)).map_err(|_| ERR_NOT_LISTENING.to_string())?;
        Ok(())
    }

    /// 全部止める（アプリを終えるとき）
    pub fn stop_all(&self) {
        for task in self.tasks.lock().unwrap().values() {
            task.kill();
        }
    }

    pub fn count(&self) -> usize {
        self.tasks.lock().unwrap().len()
    }

    /// 長く動かしておく子プロセス（作ったものを開く）を控える。アプリが落ちても、次に起動したときに止められるように
    pub(crate) fn note_leftover(&self, key: &str, pid: u32, program: &Path) {
        self.records.add(key, Leftover { pid, program: program.to_string_lossy().into_owned(), wsl: None });
    }

    /// 控えを消すための手がかり（子プロセスが終わったときに、見張りのスレッドが使う）
    pub(crate) fn leftover_handle(&self) -> Arc<Records> {
        self.records.clone()
    }
}

impl RunningTask {
    /// 公式の差し込みを、始める（最初の指示を、1行目として書く）
    fn open_input(&self, first: &str) {
        let (sender, receiver) = std::sync::mpsc::channel();
        let _ = sender.send(claude_user_line(first));
        *self.input.lock().unwrap() = Some(Injector { sender: Some(sender) });
        *self.input_rx.lock().unwrap() = Some(receiver);
    }

    /// 1回の答えが終わった。標準入力を閉じる（それ以上は、差し込めない。書き終えたメッセージは、Claude Code が読む）
    fn answered(&self) {
        if let Some(injector) = self.input.lock().unwrap().as_mut() {
            injector.sender = None;
        }
    }

    fn close_input(&self) {
        if let Some(injector) = self.input.lock().unwrap().as_mut() {
            injector.sender = None;
        }
    }

    fn kill(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.close_input();
        // WSL の中で動かしているときは、先に Linux の側を止める（wsl.exe を止めるだけでは、Linux の側が残ることがある）
        if let Some((distro, tag)) = self.wsl.lock().unwrap().as_ref() {
            wsl::kill(distro, tag);
        }
        if let Some(tree) = self.tree.lock().unwrap().as_ref() {
            tree.kill();
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessOutcome {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub stopped: bool,
    /// 標準エラー出力の最後の部分（秘密らしき文字列は伏せてある）
    pub stderr: String,
}

const STDERR_TAIL: usize = 4000;

/// プログラムを、決まった引数で起動して、終わるまで待つ。標準出力は、1行ずつ on_line に渡す（秘密らしき文字列は伏せてから）。
/// 時間の上限を過ぎるか、止める合図が来たら、子の子まで終わらせる。
#[allow(clippy::too_many_arguments)]
fn run_process(
    program: &Path,
    args: &[String],
    cwd: &Path,
    stdin_text: Option<&str>,
    timeout: Duration,
    task: &RunningTask,
    auth_env: &[(String, String)],
    mut on_line: impl FnMut(&str),
) -> Result<ProcessOutcome, String> {
    // 0.6.0（A）：公式の差し込みをする作業は、標準入力を開けたままにして、1行ずつ書く
    let stream_input = task.input_rx.lock().unwrap().take();
    let mut command = Command::new(program);
    command.args(args).current_dir(cwd).stdin(if stdin_text.is_some() || stream_input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    prepare_env(&mut command, auth_env);
    proctree::prepare(&mut command);
    let mut child = command.spawn().map_err(|e| format!("agent_spawn_failed: {e}"))?;
    match ProcessTree::attach(&child) {
        Ok(tree) => *task.tree.lock().unwrap() = Some(tree),
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("agent_spawn_failed: {e}"));
        }
    }
    // アプリが落ちても、次に起動したときに止められるように、控えておく
    task.records.add(&task.key, Leftover { pid: child.id(), program: program.to_string_lossy().into_owned(), wsl: task.wsl.lock().unwrap().clone() });
    if let Some((receiver, mut stdin)) = stream_input.and_then(|r| child.stdin.take().map(|s| (r, s))) {
        // 差し込みの1行ずつを書く。送り手が全部いなくなったら（全部に答えた・止めた）、閉じる
        std::thread::spawn(move || {
            for line in receiver {
                if stdin.write_all(line.as_bytes()).and_then(|_| stdin.write_all(b"\n")).and_then(|_| stdin.flush()).is_err() {
                    break;
                }
            }
        });
    } else if let (Some(text), Some(mut stdin)) = (stdin_text, child.stdin.take()) {
        let text = text.to_string();
        // 書き終えたら閉じる（閉じないと、エージェントが入力の続きを待ち続ける）
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    let stdout = child.stdout.take().ok_or("agent_spawn_failed: no stdout")?;
    let mut stderr = child.stderr.take().ok_or("agent_spawn_failed: no stderr")?;
    let (sender, receiver) = std::sync::mpsc::channel::<String>();
    let out_reader = std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
    });
    let err_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    });

    let started = Instant::now();
    let mut outcome = ProcessOutcome::default();
    let status = loop {
        while let Ok(line) = receiver.try_recv() {
            if is_result_line(&line) {
                task.answered();
            }
            on_line(&redact_secrets(&line));
        }
        if let Some(status) = child.try_wait().map_err(|e| format!("agent_wait_failed: {e}"))? {
            break status;
        }
        let stop_requested = task.stop.load(Ordering::SeqCst);
        if !stop_requested && started.elapsed() >= timeout {
            outcome.timed_out = true;
        }
        if stop_requested || outcome.timed_out {
            task.kill();
            let _ = child.kill();
            break child.wait().map_err(|e| format!("agent_wait_failed: {e}"))?;
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    task.close_input();
    // 止める合図で終わったのか、時間切れで終わったのか（止める合図のほうが先に子を終わらせていることもある）
    outcome.stopped = !outcome.timed_out && task.stop.load(Ordering::SeqCst);
    // 子の子が残っていれば、ここで終わらせる（残っていると、出力の読み取りが終わらない）
    if let Some(tree) = task.tree.lock().unwrap().take() {
        drop(tree);
    }
    let _ = out_reader.join();
    while let Ok(line) = receiver.try_recv() {
        on_line(&redact_secrets(&line));
    }
    let stderr_text = redact_secrets(&err_reader.join().unwrap_or_default());
    outcome.stderr = stderr_text.chars().rev().take(STDERR_TAIL).collect::<Vec<_>>().into_iter().rev().collect();
    outcome.exit_code = status.code();
    Ok(outcome)
}

/// 作業用のコピーに置くファイル：置く場所（作業用のコピーの中の、相対の場所）と、写す元（その会話の添付の ID）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceFile {
    pub path: String,
    pub attachment: String,
    /// 0.6.10（A）：元が、同じ実行の API キーの席の置き場にあるとき、その作業の ID（attachment は、置き場の中の場所）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seat: Option<String>,
    /// 0.6.10（A）：元が、同じ実行のエージェントの作業用のコピーにあるとき、その作業の ID（attachment は、コピーの中の場所）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// 0.6.10（A）：API キーのチャットの席の、その作業だけの置き場（作業用のフォルダ。assets/ の形）。
/// 内蔵ブラウザで上げる・落とすのは、ここの中だけ。実行の記録（agent-logs/<実行>）の中なので、記録と一緒に消える
pub fn seat_dir(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    data_root.join("agent-logs").join(run_id).join("seats").join(task_id)
}

/// 席の置き場に、前の作業から写したファイルの一覧（席が作ったものと分けるため。置き場の外に置く：上げられないように）
fn seat_prepared_path(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    data_root.join("agent-logs").join(run_id).join("seats").join(format!("{task_id}.prepared.json"))
}

/// 席の置き場のファイル（その作業の成果物として、次の作業・確認・取り込みに渡す）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatFile {
    /// 置き場の中の場所
    pub path: String,
    /// 次の作業・取り込みで置く場所（決まった文字だけに直したもの）
    pub place: String,
    pub size: u64,
}

/// 席の置き場で、作業の成果物として数えるファイルの数の上限
pub const MAX_SEAT_FILES: usize = 30;

/// 置く場所に使える形に直す（決まった文字だけ。ほかは _ に）
fn seat_place_name(rel: &str) -> String {
    rel.split('/')
        .map(|part| {
            let cleaned: String = part.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' }).take(80).collect();
            let cleaned = cleaned.trim_matches('.').to_string();
            if cleaned.is_empty() {
                "_".to_string()
            } else {
                cleaned
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// 0.6.10（A）：席の置き場にファイルを置き（prepared なら、前の作業から写したものとして控える）、置き場のファイルの一覧を返す。
/// 一覧は、席が作った・落としたものだけ（前の作業から写したものは、元の作業の成果物なので、入れない）。リンクはたどらない
pub fn seat_files(data_root: &Path, run_id: &str, task_id: &str, sources: &[(String, PathBuf)], prepared: bool) -> Result<Vec<SeatFile>, String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(ERR_BAD_ID.into());
    }
    let dir = seat_dir(data_root, run_id, task_id);
    let marks = seat_prepared_path(data_root, run_id, task_id);
    let mut done: Vec<String> = fs::read(&marks).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    if !sources.is_empty() {
        fs::create_dir_all(dir.join("assets")).map_err(|e| format!("storage: {e}"))?;
        let placed = place_files(&dir, sources)?;
        if prepared {
            for p in placed {
                if !done.contains(&p) {
                    done.push(p);
                }
            }
            fs::write(&marks, serde_json::to_vec(&done).unwrap_or_default()).map_err(|e| format!("storage: {e}"))?;
        } else {
            done.retain(|p| !placed.contains(p));
            fs::write(&marks, serde_json::to_vec(&done).unwrap_or_default()).map_err(|e| format!("storage: {e}"))?;
        }
    }
    let mut found = Vec::new();
    seat_walk(&dir, "", 0, &mut found);
    found.retain(|(rel, _)| !done.contains(rel));
    found.sort();
    Ok(found.into_iter().take(MAX_SEAT_FILES).map(|(path, size)| SeatFile { place: seat_place_name(&path), path, size }).collect())
}

fn seat_walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<(String, u64)>) {
    if depth > 6 || out.len() >= 200 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            seat_walk(&entry.path(), &rel, depth + 1, out);
        } else if meta.is_file() && meta.len() > 0 && !crate::browser::blocked_name(&name) {
            out.push((rel, meta.len()));
        }
    }
}

/// 0.6.10（A）：置くファイルの元が、同じ実行の席の置き場・エージェントの作業用のコピーにあるとき、その本当の場所（中だけ。外を指すリンクは断る）
pub fn run_file_source(data_root: &Path, run_id: &str, file: &PlaceFile) -> Option<Result<PathBuf, String>> {
    let (root, task) = match (&file.seat, &file.agent) {
        (Some(task), _) => (seat_dir(data_root, run_id, task), task),
        (None, Some(task)) => (worktree_dir(data_root, run_id, task), task),
        _ => return None,
    };
    if !valid_token(run_id) || !valid_token(task) {
        return Some(Err(ERR_BAD_ID.into()));
    }
    if file.agent.is_some() && file.seat.is_none() && wsl_mark(data_root, run_id, task).is_some() {
        return Some(Err(ERR_BAD_PATH.into()));
    }
    Some(crate::mcp::relay_gen::inside(&root, &file.attachment).map_err(|_| ERR_BAD_PATH.to_string()))
}

pub const ERR_BAD_PATH: &str = "agent_bad_path";

/// 置く場所の形を確かめる：相対の場所で、.. や、.git・.agents の中を含まず、決まった文字だけ
pub fn valid_place_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    !path.is_empty()
        && path.len() <= 200
        && !path.starts_with('/')
        && parts.iter().all(|p| !p.is_empty() && *p != "." && *p != ".." && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
        && !matches!(parts[0].to_ascii_lowercase().as_str(), ".git" | ".agents")
}

/// ファイルの頭が JPEG か（頭の 3 バイトだけ読む）
fn jpeg_head(path: &Path) -> bool {
    use std::io::Read as _;
    let mut head = [0u8; 3];
    fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok() && crate::imgconv::is_jpeg(&head)
}

/// ファイルを、作業用のコピー（または、合わせるための作業用のコピー）に置く。sources は、置く場所と、写す元のファイル
pub fn place_files(dir: &Path, sources: &[(String, PathBuf)]) -> Result<Vec<String>, String> {
    let mut placed = Vec::new();
    for (path, source) in sources {
        if !valid_place_path(path) {
            return Err(ERR_BAD_PATH.into());
        }
        let target = dir.join(path.replace('/', std::path::MAIN_SEPARATOR_STR));
        fs::create_dir_all(target.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
        // 0.6.10（E1）：置く場所が .png で、元が JPEG（Gemini の画像など）なら、PNG に直して置く（名前は、計画のまま）。直せなければ、そのまま写す
        let png = path.to_ascii_lowercase().ends_with(".png") && jpeg_head(source) && fs::metadata(source).map(|m| m.len() <= 32 * 1024 * 1024).unwrap_or(false);
        match png.then(|| fs::read(source).ok().and_then(|b| crate::imgconv::jpeg_to_png(&b).ok())).flatten() {
            Some(bytes) => fs::write(&target, bytes).map_err(|e| format!("storage: {e}"))?,
            None => {
                fs::copy(source, &target).map_err(|e| format!("storage: {e}"))?;
            }
        }
        placed.push(path.clone());
    }
    Ok(placed)
}

/// 画面とエンジンから頼める、1つの作業
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRequest {
    pub run_id: String,
    pub task_id: String,
    pub agent: AgentKind,
    /// 指示の文章（指示書・完成の条件など）
    pub prompt: String,
    /// 続きを頼むときの、エージェントのセッションID
    #[serde(default)]
    pub resume: Option<String>,
    /// 先に終わっている必要がある作業（そのブランチから続ける）
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// 時間の上限（秒）・回数の上限・費用の上限。決まった範囲に収めて使う。時間と回数の 0 は「無制限」（0.6.14）
    #[serde(default)]
    pub time_limit_sec: Option<u64>,
    #[serde(default)]
    pub max_turns: Option<u32>,
    #[serde(default)]
    pub budget_usd: Option<f64>,
    /// 始めるコミット（「比べる実行」で、A と B を同じところから始めるため）。無ければ、作業場所のいまのコミット
    #[serde(default)]
    pub base: Option<String>,
    /// エージェントの自前の画像の機能を、使わせるか（計画で、画像が要る作業だけ。既定は、使わせない）
    #[serde(default)]
    pub images: bool,
    /// 始める前に、作業用のコピーに置くファイル（先行のチャットの作業が作った画像など。会話の添付から写す）
    #[serde(default)]
    pub files: Vec<PlaceFile>,
    /// files の、写す元のファイルの場所（Rust 側が、その会話の添付から見つけて入れる。エンジンや画面からは、指定できない）
    #[serde(skip)]
    pub file_sources: Vec<(String, PathBuf)>,
    /// 作業ノートの「決めたこと」（作業用のコピーに、読むだけの写しとして置く）
    #[serde(default)]
    pub notes: Option<String>,
    /// 0.5.6：差し戻しの理由に使った、確認で撮った画面の写し（縮小した写しの添付）。path は、ファイルの名前だけ。
    /// 作業用のコピーの SHOTS_DIR に、読むだけで置き、コミットの前に外す
    #[serde(default)]
    pub shots: Vec<PlaceFile>,
    /// shots の、写す元のファイル（Rust 側が、その会話の添付から見つけて入れる）
    #[serde(skip)]
    pub shot_sources: Vec<(String, PathBuf)>,
    /// Claude Code・Codex CLI も、API キー（この PC・サーバーの環境変数）で動かす。
    /// 決めるのは、サーバーの設定だけ（窓口が入れる）。エンジンや画面からは、指定できない（読み込まない）
    #[serde(skip)]
    pub api_key_auth: bool,
    /// エージェントの中の下請け（サブエージェント）を、使わせるか（None は、そのツールの既定のまま）。
    /// 決めるのは、サーバーの設定だけ（窓口が入れる）。エンジンや画面からは、指定できない（読み込まない）
    #[serde(skip)]
    pub subagents: Option<bool>,
    /// Google のエージェントに使わせる、このアプリに登録した Google のキー。
    /// 入れるのは Rust 側だけ（利用者が設定で「使わせる」にしたとき）。エンジンや画面からは、指定できない（読み込まない）
    #[serde(skip)]
    pub app_google_key: Option<Secret>,
    /// 0.6.29：Antigravity CLI を、利用者の契約のログインで動かす（キーを渡さない）。
    /// 入れるのは Rust 側だけ（0.6.30 から、利用者が設定で「API キーで動かす」にしていないとき）。エンジンや画面からは、指定できない（読み込まない）
    #[serde(skip)]
    pub agy_login: bool,
    /// 使うモデル（OpenCode は「提供元/モデル」、ほかは、そのツールのモデルの名前）。無ければ、そのツールの既定
    #[serde(default)]
    pub model: Option<String>,
    /// OpenCode・DeepSeek Harness・Grok Build に使わせる、このアプリに登録したキー（環境変数の名前と、キー）。
    /// 入れるのは Rust 側だけ（利用者が設定で「このアプリのキーを渡す」にしたとき）。エンジンや画面からは、指定できない（読み込まない）
    #[serde(skip)]
    pub app_key: Option<(String, Secret)>,
    /// 承認した計画で、この作業に許したもの（ネット・MCP のサーバーの名前）。作業場所の「いつも断る」が、これより強い
    #[serde(default)]
    pub access: AccessRequest,
    /// 中継の MCP の URL と、その作業だけの合言葉（Rust 側だけが入れる。エンジンや画面からは、指定できない）
    #[serde(skip)]
    pub mcp_ticket: Option<McpTicket>,
    /// この作業場所の秘密（名前と値）。準備とテストのコマンドにだけ渡す（作業者には渡さない）。
    /// 入れるのは Rust 側だけ（Host が OS の保存領域から読む）。エンジンや画面からは、指定できない（読み込まない）
    #[serde(skip)]
    pub workspace_env: Vec<(String, Secret)>,
}

/// 承認した計画で、その作業に許したもの
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccessRequest {
    /// ネット（部品のダウンロード・Web のページを読む、など）
    pub network: bool,
    /// 使う MCP のサーバーの名前
    pub mcp: Vec<String>,
    /// 0.6.0：人が、承認の画面で外した、自分の MCP（利用者が CLI に登録したもの）の名前
    pub own_mcp_off: Vec<String>,
    /// 0.6.0（B）：アプリの内蔵ブラウザを使わせる（この PC の中だけか、外も）。無ければ、使わせない
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser: Option<crate::browser::BrowserReach>,
    /// 0.6.2（E1）：外のサイトも使える作業で、計画に書いた、開くサイト（ドメイン）。ここに無いサイトは、開く前に人に聞く
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sites: Option<Vec<String>>,
    /// 0.6.4（C）：エディターを開いて、MCP で操作させるエンジン（blender・godot）。計画の承認で、人が作業ごとに許したものだけ
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub engines: Vec<String>,
    /// 0.6.9（A）：アプリの生成の道具（画像・3D・音楽・動画）。計画の承認で許した数と額まで。無ければ、渡さない
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gen: Option<crate::mcp::relay_gen::GenGrant>,
    /// 0.6.15：言葉で開く・止める道具（その会話の作業場所と成果だけ。開くのは、画面の側の今の仕組み）
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub open: bool,
}

/// 中継の MCP につなぐためのもの（作業者に渡す。合言葉は、その作業が終わると使えなくなる）
#[derive(Debug, Clone)]
pub struct McpTicket {
    pub url: String,
    pub token: Secret,
}

/// 何を許して、何を使ったか（作業の記録に残す）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccessReport {
    pub network: bool,
    /// 見せた MCP のサーバー（名前）
    pub mcp: Vec<String>,
    pub calls: Vec<crate::mcp::relay::ToolCount>,
    pub refused: u32,
    /// MCP を渡せなかった理由（その CLI では渡せない、など）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_note: Option<String>,
    /// 作業者の出力に、この作業場所の秘密の名前が出ていたときの注意（秘密は、アプリが動かすテストでだけ使える）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secrets_note: Option<String>,
    /// 0.6.4（C）：エディター（Blender・Godot）を開いたか・開かなかった理由
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_note: Option<String>,
    /// 0.6.0（B）：内蔵ブラウザで開いたサイト
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sites: Vec<String>,
    /// 0.6.0（B）：内蔵ブラウザで撮った画面の写し（「作業の名前-browser-N.png」）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shots: Vec<String>,
    /// 0.6.9（A）：アプリの生成の道具で作ったもの（その作業の、前の回を含めた合計）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub gen: Vec<crate::mcp::relay_gen::GenUse>,
    /// 0.6.13：内蔵ブラウザで、聞かずに通した・黙って止めた送信（行き先ごとの数。前の回を含めた合計）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sends: Vec<crate::browser::SendTally>,
}

impl AccessReport {
    /// 同じ作業のやり直し・続きでは、前の回に呼んだ道具も残す（回数と失敗は足し、見せたサーバーは合わせる）。
    /// 許可（ネット）と注意は、今の回のものにする
    pub fn add_earlier(&mut self, earlier: &AccessReport) {
        let mut calls = earlier.calls.clone();
        for call in self.calls.drain(..) {
            match calls.iter_mut().find(|c| c.server == call.server && c.tool == call.tool) {
                Some(same) => {
                    same.count = same.count.saturating_add(call.count);
                    same.errors = same.errors.saturating_add(call.errors);
                    same.paid |= call.paid;
                }
                None => calls.push(call),
            }
        }
        self.calls = calls;
        self.refused = self.refused.saturating_add(earlier.refused);
        let mut mcp = earlier.mcp.clone();
        for name in self.mcp.drain(..) {
            if !mcp.contains(&name) {
                mcp.push(name);
            }
        }
        self.mcp = mcp;
        let mut sites = earlier.sites.clone();
        for site in self.sites.drain(..) {
            if !sites.contains(&site) {
                sites.push(site);
            }
        }
        self.sites = sites;
        let mut shots = earlier.shots.clone();
        shots.append(&mut self.shots);
        self.shots = shots;
        let mut sends = earlier.sends.clone();
        for item in self.sends.drain(..) {
            match sends.iter_mut().find(|s| s.site == item.site) {
                Some(same) => {
                    same.passed = same.passed.saturating_add(item.passed);
                    same.blocked = same.blocked.saturating_add(item.blocked);
                }
                None => sends.push(item),
            }
        }
        self.sends = sends;
        let mut gen = earlier.gen.clone();
        for item in self.gen.drain(..) {
            match gen.iter_mut().find(|g| g.kind == item.kind) {
                Some(same) => {
                    same.count = same.count.saturating_add(item.count);
                    same.errors = same.errors.saturating_add(item.errors);
                    same.refused = same.refused.saturating_add(item.refused);
                    same.cost_usd += item.cost_usd;
                    same.estimated |= item.estimated;
                    same.model = item.model;
                    same.files.extend(item.files);
                }
                None => gen.push(item),
            }
        }
        self.gen = gen;
    }
}

impl AgentRequest {
    pub fn limits(&self) -> Limits {
        Limits {
            // 0.6.14：0 は「無制限」（画面で選んだとき）。時間は 30 日、回数はエージェントに指定を付けない
            time: Duration::from_secs(match self.time_limit_sec {
                Some(0) => UNLIMITED_TIME_SECS,
                other => other.unwrap_or(DEFAULT_TIME_SECS).clamp(10, MAX_TIME_SECS),
            }),
            turns: match self.max_turns {
                Some(0) => 0,
                other => other.unwrap_or(DEFAULT_TURNS).clamp(1, MAX_TURNS),
            },
            // 費用の上限は、アプリが API キーを渡すとき（お金がかかるとき）だけ伝える。
            // エージェント自身のログイン（月額の契約）で動くときに伝えると、ふつうの大きさの作業でも、
            // エージェントの見積もり（API で動かした場合の額）が上限に届いて、途中で止まるため
            budget_usd: self.budget_usd.filter(|_| self.api_key_auth),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub command: String,
    pub passed: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    /// 出力の最後の部分
    pub output: String,
    /// この作業場所の秘密を渡さなかった理由の、書き換わった台本（人がまだ確かめていないもの）。渡したとき・秘密が無いときは、空
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub secrets_held: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOutcome {
    pub process: ProcessOutcome,
    pub branch: String,
    pub diff: DiffResult,
    /// 準備のコマンドの結果（今回、作業用のコピーを新しく作って、動かしたときだけ）
    pub setup: Option<TestResult>,
    pub test: Option<TestResult>,
    /// 0.6.17：元の作業場所から写したファイル（今回、作業用のコピーを新しく作って、写すパターンがあるときだけ）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy: Option<crate::wsconfig::CopyReport>,
    /// 0.6.17：その作業のポートの範囲（この PC の中の作業用のコピーだけ）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ports: Option<crate::ports::PortRange>,
    /// 0.6.17：この回に控えた、巻き戻しの控え（作業者が動く前と、終わったあと）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub checkpoints: Vec<crate::checkpoint::Checkpoint>,
    /// 何を許して、何を使ったか
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<AccessReport>,
}

const TEST_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const TEST_OUTPUT_TAIL: usize = 8000;

/// コマンドの名前から、実行ファイルの場所と、その前に付ける引数を探す（PATH と、Windows では拡張子の候補）。シェルには探させない。
/// Windows の npm・npx は .cmd なので、その隣の node.exe と、本体の JavaScript を直接動かす。
/// それ以外の .cmd / .bat は、Rust の標準ライブラリが cmd.exe 経由で起動する（引数は valid_command を通った、記号を含まないものだけ）。
pub(crate) fn resolve_program(name: &str) -> Option<(PathBuf, Vec<String>)> {
    if name.contains('/') || name.contains('\\') {
        return None;
    }
    let found = find_in(&search_dirs(), &os::executable_names(name))?;
    if cfg!(windows) && found.extension().is_some_and(|e| e == "cmd") && (name == "npm" || name == "npx") {
        let dir = found.parent()?;
        let (node, cli) = (dir.join("node.exe"), dir.join("node_modules").join("npm").join("bin").join(format!("{name}-cli.js")));
        if node.is_file() && cli.is_file() {
            return Some((node, vec![cli.to_string_lossy().into_owned()]));
        }
    }
    Some((found, Vec::new()))
}

/// 作業用のコピーの場所：この PC のフォルダか、WSL の中か
pub enum Spot {
    Native(PathBuf),
    Wsl(WslMark),
}

/// 「使ってよいコマンド」を、作業用のコピーの中で、シェルを通さずに動かす（テスト・ビルドなど）
pub fn run_command(command_line: &str, cwd: &Path, timeout: Duration, task_flag: &Running, run_id: &str, task_id: &str) -> TestResult {
    run_command_at(command_line, &Spot::Native(cwd.to_path_buf()), timeout, task_flag, run_id, task_id)
}

/// run_command と同じ。作業用のコピーが WSL の中にあるときは、WSL の中で動かす
pub fn run_command_at(command_line: &str, spot: &Spot, timeout: Duration, task_flag: &Running, run_id: &str, task_id: &str) -> TestResult {
    run_command_with(command_line, spot, timeout, task_flag, run_id, task_id, &[])
}

/// run_command_at と同じ。そのうえで、この作業場所の秘密（名前と値）を、環境変数で渡す（アプリが動かす準備・テストのコマンドだけ）。
/// 出力に値がそのまま出たら伏せ、先頭に「秘密を渡して動かした」ことを書き添える。
/// WSL の中で動かすときは、渡さない（環境変数を、WSL の中に渡していないため）。そのことも書き添える
pub fn run_command_with(command_line: &str, spot: &Spot, timeout: Duration, task_flag: &Running, run_id: &str, task_id: &str, secrets: &[(String, Secret)]) -> TestResult {
    run_command_env(command_line, spot, timeout, task_flag, run_id, task_id, secrets, &[])
}

/// 0.6.17：run_command_with と同じ。そのうえで、作業場所・作業用のコピーの場所と、その作業のポートを、環境変数で渡す（秘密ではない）
#[allow(clippy::too_many_arguments)]
pub fn run_command_env(command_line: &str, spot: &Spot, timeout: Duration, task_flag: &Running, run_id: &str, task_id: &str, secrets: &[(String, Secret)], extra: &[(String, String)]) -> TestResult {
    let native = matches!(spot, Spot::Native(_));
    let mut result = run_command_inner(command_line, spot, timeout, task_flag, run_id, task_id, if native { secrets } else { &[] }, if native { extra } else { &[] });
    if !secrets.is_empty() {
        let names: Vec<String> = secrets.iter().map(|(n, _)| n.clone()).collect();
        let note = match spot {
            Spot::Native(_) => crate::wsecrets::command_note(&names),
            Spot::Wsl(_) => format!("（この作業場所の秘密 {} は、WSL の中で動かすコマンドには渡していません）", names.join("・")),
        };
        result.output = format!("{note}\n{}", crate::wsecrets::redact(&result.output, secrets));
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn run_command_inner(command_line: &str, spot: &Spot, timeout: Duration, task_flag: &Running, run_id: &str, task_id: &str, secrets: &[(String, Secret)], extra: &[(String, String)]) -> TestResult {
    let mut result = TestResult { command: command_line.trim().to_string(), ..Default::default() };
    if !valid_command(command_line) {
        result.output = ERR_BAD_COMMAND.into();
        return result;
    }
    let mut parts = command_line.split_whitespace();
    let task = task_flag.start(run_id, &format!("{task_id}#test"));
    let (program, args, cwd) = match spot {
        Spot::Native(dir) => {
            let Some((program, mut args)) = parts.next().and_then(resolve_program) else {
                task_flag.finish(run_id, &format!("{task_id}#test"));
                result.output = "command_not_found".into();
                return result;
            };
            args.extend(parts.map(str::to_string));
            (program, args, dir.clone())
        }
        Spot::Wsl(mark) => {
            // プログラムは、WSL の中の PATH から探させる（Windows の側の場所は、PATH に入れていない）
            let name = parts.next().unwrap_or_default().to_string();
            let rest: Vec<String> = parts.map(str::to_string).collect();
            let tag = wsl::new_tag();
            *task.wsl.lock().unwrap() = Some((mark.session.distro.clone(), tag.clone()));
            let (program, args) = wsl_launch(mark, timeout, &tag, &name, &rest);
            (program, args, std::env::temp_dir())
        }
    };
    let mut lines: Vec<String> = Vec::new();
    let mut env = extra.to_vec();
    env.extend(crate::wsecrets::env_pairs(secrets));
    let outcome = run_process(&program, &args, &cwd, None, timeout, &task, &env, |line| lines.push(line.to_string()));
    task_flag.finish(run_id, &format!("{task_id}#test"));
    match outcome {
        Ok(process) => {
            // 切り詰める前に、秘密の値を伏せる（値の途中で切れて、残りが出ないように）
            let text = crate::wsecrets::redact(&format!("{}\n{}", lines.join("\n"), process.stderr), secrets);
            result.output = text.chars().rev().take(TEST_OUTPUT_TAIL).collect::<Vec<_>>().into_iter().rev().collect::<String>().trim().to_string();
            result.exit_code = process.exit_code;
            result.timed_out = process.timed_out;
            result.passed = process.exit_code == Some(0) && !process.timed_out && !process.stopped;
        }
        Err(e) => result.output = e,
    }
    result
}

/// 1つの作業を、エージェントにさせる：作業用のコピーを用意 → 起動 → 途中経過を流す → 終わったら変更をコミット → 差分 → テスト。
/// on_line には、エージェントの出力（1行ずつ。秘密らしき文字列は伏せてある）を渡す。同じ内容を、手元の記録にも残す。
#[allow(clippy::too_many_arguments)]
pub fn run_agent(
    data_root: &Path,
    workspace: &Path,
    agent: &AgentInfo,
    request: &AgentRequest,
    commands: &WorkspaceCommands,
    limits: Limits,
    running: &Running,
    mut on_line: impl FnMut(&str),
) -> Result<AgentOutcome, String> {
    // Windows で、この作業場所が「Claude Code を WSL の中で動かす」になっていれば、WSL の中の囲いを使う。
    // そろっていないもの（WSL2・Claude Code・git・bubblewrap・socat）があれば、囲いなしでは動かさずに、理由を返す
    let wsl_session = match (&commands.wsl, agent.kind) {
        (Some(distro), AgentKind::Claude) if cfg!(windows) => Some(wsl::session(distro)?),
        _ => None,
    };
    // 管理者の権限では、起動しない。隔離できないエージェントは、この作業場所での同意が無ければ、起動しない
    let isolated = wsl_session.is_some() || is_isolated(agent.kind);
    check_launch(agent.kind, commands, isolated, elevated())?;
    // どの認証で動かすか。Google のツールは、API キーが無ければ、ここで断る（個人の契約のログインでは、起動しない）
    if wsl_session.is_some() && request.api_key_auth {
        return Err(ERR_KEY_WSL.into());
    }
    check_model(agent.kind, request.model.as_deref())?;
    // この作業で、ネットを使わせるか（作業場所の「いつも断る」は、承認より強い）
    let network = task_network(commands, request);
    // 中継の MCP（Host が、その作業だけの合言葉を開けたときだけ。WSL の中からは、この PC の 127.0.0.1 に届かないので、渡さない）
    let mcp = request.mcp_ticket.as_ref().filter(|_| wsl_session.is_none() && relay_supported(agent.kind));
    let mcp_url = mcp.map(|t| t.url.as_str());
    // 0.6.29：Antigravity CLI を契約のログインで動かすとき（0.6.30 から、こちらが既定）は、キーを渡さない（各社のキーの環境変数は、いつもどおり外す）
    let agy_login = agent.kind == AgentKind::Antigravity && request.agy_login;
    let mut auth_env =
        if agy_login { Vec::new() } else { agent_auth_env(agent.kind, request.api_key_auth, request.app_google_key.as_ref(), request.app_key.as_ref(), data_root, &AuthSource::real())? };
    if agent.kind == AgentKind::Gemini && request.subagents == Some(false) {
        gemini_without_subagents(&mut auth_env)?;
    }
    if let Some(ticket) = mcp {
        auth_env.push((RELAY_TOKEN_ENV.into(), ticket.token.expose().to_string()));
    }
    match agent.kind {
        // DeepSeek Harness の使用状況の送信を止める
        AgentKind::Deepseek => auth_env.push(("DSH_TELEMETRY_DISABLED".into(), "1".into())),
        // Muse Code の枠は、いつも標準（引数でも指定する）
        AgentKind::Muse => auth_env.push(("MUSE_CONTRIBUTOR_MODE".into(), "0".into())),
        // Grok Build の Web を読む道具は、ネットを許した作業だけ
        AgentKind::Grok => auth_env.push(("GROK_WEB_FETCH".into(), if network { "1" } else { "0" }.into())),
        // agy は、自分で新しい版に入れ替わる。この回の間だけ止める（公式の環境変数。利用者の設定には触れない。0.5.4）
        AgentKind::Antigravity => auth_env.push((AGY_NO_UPDATE_ENV.into(), "true".into())),
        _ => {}
    }
    let fresh = !task_worktree_exists(data_root, &request.run_id, &request.task_id);
    let mut own_mcp_off: Vec<String> = request.access.own_mcp_off.iter().map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).take(50).collect();
    // 0.6.52：このアプリを操作する MCP（設定の「外から操作」で、利用者が Claude Code などに足すもの）は、作業者には、いつも使わせない
    // （作業者が、ほかの会話を読んだり、利用者として送ったりできないように）
    if !own_mcp_off.iter().any(|n| n == crate::control::MCP_NAME) {
        own_mcp_off.push(crate::control::MCP_NAME.to_string());
    }
    // Codex CLI：設定に無い名前を -c で外すと、足りない項目のあるサーバーができて、起動できない。いまの設定にある名前だけを外す
    if agent.kind == AgentKind::Codex && !own_mcp_off.is_empty() {
        let present = os::codex_user_config().map(|c| crate::project_config::codex_mcp_names(&c)).unwrap_or_default();
        own_mcp_off.retain(|n| present.contains(n));
    }
    let base = request.base.as_deref();
    let spot = match &wsl_session {
        Some(session) => Spot::Wsl(prepare_worktree_wsl(data_root, workspace, session, &request.run_id, &request.task_id, &request.depends_on, base)?),
        None => Spot::Native(prepare_worktree(data_root, workspace, &request.run_id, &request.task_id, &request.depends_on, base)?),
    };
    // 先行の作業が作った画像などを、置く（WSL の中のコピーには、まだ置けない）
    if let (Spot::Native(dir), false) = (&spot, request.file_sources.is_empty()) {
        place_files(dir, &request.file_sources)?;
    }
    // 作業ノートの「決めたこと」を、読むだけの写しとして置く（コミットの前に外す）
    if let (Spot::Native(dir), Some(notes)) = (&spot, request.notes.as_deref().filter(|n| !n.trim().is_empty())) {
        write_notes(dir, notes)?;
    }
    // 差し戻しの理由に使った画面の写しを、読むだけで置く（前の回の写しは、外す。コミットの前にも外す）
    if let Spot::Native(dir) = &spot {
        remove_shots(dir);
        if !request.shot_sources.is_empty() {
            write_shots(dir, &request.shot_sources)?;
        }
    }
    // 0.6.17：新しい作業用のコピーに、元の作業場所から、git に入らないファイルを写す（準備の台本より先に。秘密らしいものは写さない）
    let copy = match (&spot, fresh) {
        (Spot::Native(dir), true) if !commands.copy.is_empty() => Some(crate::wsconfig::copy_files(workspace, dir, &commands.copy)),
        _ => None,
    };
    // 0.6.17：作業場所・作業用のコピーの場所と、その作業のポートを、作業者にも渡す（開発用のサーバーは、このポートを使う）
    let ports = match &spot {
        Spot::Native(dir) => task_ports(dir),
        Spot::Wsl(_) => None,
    };
    auth_env.extend(task_env(&spot));
    // 準備のコマンド（依存物を入れる、など）は、作業用のコピーを新しく作ったときに1回だけ動かす
    let setup = match (&commands.setup, fresh) {
        (Some(command), true) => Some(run_guarded(command, &spot, running, data_root, &request.run_id, &request.task_id, commands, &request.workspace_env)),
        _ => None,
    };
    // 0.6.17：巻き戻しの控え（作業者が動き出す前の状態）。控えられなくても、作業は止めない
    let mut checkpoints: Vec<crate::checkpoint::Checkpoint> = Vec::new();
    if let Spot::Native(_) = &spot {
        checkpoints.extend(crate::checkpoint::take(data_root, &request.run_id, &request.task_id, "start").ok());
    }
    // 0.6.17：準備に失敗したら、作業者に、そのことと出力の要約を伝えて、直すか人に任せるかを決めさせる。
    // 作業のポートも伝える（開発用のサーバーは、渡されたポートを使う）
    let noted;
    let request = match (setup.as_ref().filter(|s| !s.passed), ports) {
        (None, None) => request,
        (failed, ports) => {
            let mut prompt = String::new();
            if let Some(failed) = failed {
                prompt.push_str(&setup_failed_note(failed));
                prompt.push_str("\n\n");
            }
            prompt.push_str(&request.prompt);
            if let Some(range) = ports {
                prompt.push_str("\n\n");
                prompt.push_str(&ports_note(range));
            }
            noted = AgentRequest { prompt, ..request.clone() };
            &noted
        }
    };
    // agy：道具の呼び出しを1回ずつ確かめる見張りを置き、メモの場所を、この作業のためのフォルダにする
    let guarded = match (&spot, agent.kind) {
        (Spot::Native(dir), AgentKind::Antigravity) => {
            // 0.8.47：見張りには、中継の MCP を許したときだけ、その URL を渡す（中継の道具だけを通す）
            let scoped = AgentRequest { mcp_ticket: mcp.cloned(), ..request.clone() };
            let home = install_agy_guard(data_root, &request.run_id, &request.task_id, dir, commands, &scoped, &agent.version)?;
            if let Some(ticket) = mcp {
                install_agy_mcp(&home, dir, ticket)?;
            }
            let home = home.to_string_lossy().into_owned();
            auth_env.push(("USERPROFILE".into(), home.clone()));
            auth_env.push(("HOME".into(), home));
            Some(dir.clone())
        }
        // Cursor CLI：コマンド・ファイルの読み書き・MCP を、1回ずつ確かめる見張り（.cursor/hooks.json）と、使ってよいコマンドの決まり（.cursor/cli.json）
        (Spot::Native(dir), AgentKind::Cursor) => {
            let scoped = AgentRequest { mcp_ticket: mcp.cloned(), ..request.clone() };
            install_cursor_guard(data_root, &request.run_id, &request.task_id, dir, commands, &scoped)?;
            write_task_file(dir, &request.prompt)?;
            Some(dir.clone())
        }
        // Grok Build：中継の MCP を渡すときだけ、プロジェクトの設定を置く
        (Spot::Native(dir), AgentKind::Grok) if mcp_url.is_some() => {
            install_grok_mcp(dir, mcp_url.unwrap_or_default())?;
            Some(dir.clone())
        }
        _ => None,
    };
    // 0.6.4（C）：人が許したエンジンのエディターを、作業用のコピーで開く（この PC の中のコピーだけ。終わったら、閉じる）
    let engines: Vec<String> = request.access.engines.iter().filter(|k| crate::engine::valid(k)).cloned().collect();
    let (editors, engine_note) = match &spot {
        _ if engines.is_empty() => (None, None),
        Spot::Native(dir) => {
            let (editors, notes) = crate::engine::open_editors(&engines, dir);
            (Some(editors), Some(notes.join("\n")).filter(|n| !n.is_empty()))
        }
        Spot::Wsl(_) => (None, Some("WSL の中のコピーでは、エディターを開きません".to_string())),
    };
    // 0.6.0：作業場所の設定を読ませるか。その実行で、作業者が設定のファイルを書き換えていたら、読ませない（始めたときの中身で動かすため）
    let project = match &spot {
        Spot::Native(dir) => commands.project() && crate::project_config::reads_project(agent.kind) && config_changes(data_root, &request.run_id, &request.task_id, dir).is_empty(),
        Spot::Wsl(_) => false,
    };
    // 0.6.9（D）：Gemini CLI に中継を渡す（信頼すると、作業場所の Gemini の設定も読まれるので、作業場所の設定を読ませてよいときだけ）
    let mut gemini_note = None;
    // 0.6.10（C）：Gemini CLI に、利用者のホームの .env を読ませない（作業用のコピーのすぐ上に、空の .env を置く。中継を渡さないときも）
    if let (AgentKind::Gemini, Spot::Native(dir)) = (agent.kind, &spot) {
        gemini_env_stop(dir)?;
    }
    if let (AgentKind::Gemini, Some(url), Spot::Native(dir)) = (agent.kind, mcp_url, &spot) {
        if project && !gemini_env_files_clean(dir) {
            auth_env.retain(|(k, _)| k != RELAY_TOKEN_ENV);
            gemini_note = Some(
                "作業用のコピーに、始めたときと違う .env（作業者が作った・変えた・git が無視するもの）があるので、Gemini CLI には中継の MCP を渡しませんでした（信頼すると、.env も読まれるため）"
                    .to_string(),
            );
        } else if project {
            gemini_with_relay(&mut auth_env, data_root, &request.run_id, &request.task_id, dir, url)?;
        } else {
            auth_env.retain(|(k, _)| k != RELAY_TOKEN_ENV);
            gemini_note = Some(
                "作業場所の設定を読ませない（設定でオフか、この実行で作業者が設定を書き換えた）ので、Gemini CLI には中継の MCP を渡しませんでした（信頼すると、作業場所の設定も読まれるため）"
                    .to_string(),
            );
        }
    }
    // OpenCode：その回だけの決まりを渡す。作業場所の設定（opencode.json・.opencode の中のプラグイン）は、読ませるときだけ読ませる
    if agent.kind == AgentKind::Opencode {
        auth_env.push(("OPENCODE_CONFIG_CONTENT".into(), opencode_config(&agent.version, &commands.allowed, network, request.subagents == Some(true), mcp_url)));
        if !project {
            auth_env.push(("OPENCODE_DISABLE_PROJECT_CONFIG".into(), "1".into()));
        }
        auth_env.push(("OPENCODE_DISABLE_AUTOUPDATE".into(), "1".into()));
        auth_env.push(("OPENCODE_DISABLE_SHARE".into(), "1".into()));
    }
    let task = running.start(&request.run_id, &request.task_id);
    let launch = (|| -> Result<(PathBuf, Vec<String>, PathBuf, Option<&str>), String> {
        match &spot {
            Spot::Native(dir) => {
                let mut args = agent.prefix.clone();
                let policy = Policy {
                    allowed: &commands.allowed,
                    network,
                    sandbox: isolated,
                    settings_file: None,
                    subagents: request.subagents,
                    images: request.images,
                    model: request.model.as_deref(),
                    mcp_url,
                    project,
                    // 作業場所が「いつも断る」のときは、自分の MCP も読ませない（ネット・MCP を全部断る決まり）
                    own_mcp: project && commands.net() != NetPolicy::Never,
                    own_mcp_off: &own_mcp_off,
                    agy_login,
                };
                args.extend(build_args(agent.kind, limits, policy, request.resume.as_deref(), dir)?);
                // OpenCode 2.x：作業場所の外の仕組み（常駐の作業役）を使わず、その回だけで動かす（2.x の run に要る。公式のソースで確かめた）
                if agent.kind == AgentKind::Opencode && opencode_major(&agent.version) >= 2 {
                    let at = args.iter().position(|a| a == "run").map(|i| i + 1).unwrap_or(args.len());
                    args.insert(at, "--standalone".to_string());
                }
                // DeepSeek Harness：その回だけの重ね書き（--patch）を、プロファイルの指定のすぐ後ろ（ランチャーの旗の場所）に入れる
                if agent.kind == AgentKind::Deepseek {
                    let text = deepseek_patch(request.model.as_deref(), network, mcp.map(|t| (t.url.as_str(), t.token.expose())));
                    if !text.is_empty() {
                        let file = agent_home_dir(data_root, &request.run_id, &request.task_id).join("dsh-patch.yml");
                        fs::create_dir_all(file.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
                        fs::write(&file, text).map_err(|e| format!("storage: {e}"))?;
                        let at = args.iter().position(|a| a == "headless").map(|i| i + 1).unwrap_or(0);
                        args.splice(at..at, ["--patch".to_string(), file.to_string_lossy().into_owned()]);
                    }
                }
                // Codex CLI：利用者の設定を読ませないときは、囲いの種類・モデル・考える深さだけを引き継ぐ（最後の「-」の前に入れる）
                if agent.kind == AgentKind::Codex && args.iter().any(|a| a == "--ignore-user-config") {
                    let carry = os::codex_user_config().map(|c| os::codex_user_args(&c)).unwrap_or_default();
                    let at = args.len().saturating_sub(1);
                    args.splice(at..at, carry);
                }
                let stdin_text = if agent.kind == AgentKind::Claude {
                    // 0.6.0（A）：Claude Code は、公式の stream-json の入力で渡す（作業の途中で、人の話しかけを差し込めるように）
                    let at = args.iter().position(|a| a == "--verbose").map(|i| i + 1).unwrap_or(args.len());
                    args.splice(at..at, ["--input-format".to_string(), "stream-json".to_string()]);
                    task.open_input(&request.prompt);
                    None
                } else if prompt_on_stdin(agent.kind) {
                    Some(request.prompt.as_str())
                } else if agent.kind == AgentKind::Cursor {
                    // 指示は、作業用のコピーに置いたファイル（上の write_task_file）。引数は、それを読むようにという短い英語だけ
                    args.push(CURSOR_POINTER.to_string());
                    None
                } else if agent.kind == AgentKind::Muse {
                    // 指示は、作業用のコピーの外のファイルで渡す（公式の --prompt-file。Muse Code が自分で読む）
                    let file = agent_home_dir(data_root, &request.run_id, &request.task_id).join("prompt.md");
                    fs::create_dir_all(file.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
                    fs::write(&file, &request.prompt).map_err(|e| format!("storage: {e}"))?;
                    args.extend(["--prompt-file".to_string(), file.to_string_lossy().into_owned()]);
                    None
                } else {
                    // 引数で渡すので、長すぎる指示は、起動の前に断る（OS のコマンド行の長さの上限のため）
                    if request.prompt.len() > MAX_ARG_PROMPT {
                        return Err(ERR_PROMPT_TOO_LONG.into());
                    }
                    args.extend(["-p".to_string(), request.prompt.clone()]);
                    None
                };
                Ok((PathBuf::from(&agent.program), args, dir.clone(), stdin_text))
            }
            Spot::Wsl(mark) => {
                // 設定（囲い・読ませない場所・使ってよいコマンド）は、WSL の中のファイルに書いて渡す。指示の文章は、標準入力で渡す
                let settings = format!("{}.settings.json", mark.dir);
                wsl::write_file(&mark.session, &settings, &claude_settings(true, Some(&commands.allowed), network))?;
                let policy = Policy {
                    allowed: &commands.allowed,
                    network,
                    sandbox: true,
                    settings_file: Some(&settings),
                    subagents: request.subagents,
                    images: request.images,
                    model: request.model.as_deref(),
                    mcp_url: None,
                    project: false,
                    own_mcp: false,
                    own_mcp_off: &[],
                    agy_login: false,
                };
                let inner = build_args(agent.kind, limits, policy, request.resume.as_deref(), Path::new(&mark.dir))?;
                let tag = wsl::new_tag();
                *task.wsl.lock().unwrap() = Some((mark.session.distro.clone(), tag.clone()));
                // 時間の上限は、このアプリが数える。Linux の側の上限は、念のための控え（少し長め）
                let (program, args) = wsl_launch(mark, limits.time + Duration::from_secs(60), &tag, &mark.session.claude, &inner);
                Ok((program, args, std::env::temp_dir(), Some(request.prompt.as_str())))
            }
        }
    })();
    let (program, args, cwd, stdin_text) = match launch {
        Ok(launch) => launch,
        Err(e) => {
            running.finish(&request.run_id, &request.task_id);
            if let Some(dir) = &guarded {
                remove_guards(dir);
            }
            return Err(e);
        }
    };

    // 全部の出力を、手元の記録に残す（画面の「ログを開く」で見られる）
    let log_path = log_file(data_root, &request.run_id, &request.task_id);
    fs::create_dir_all(log_path.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
    let mut log = fs::OpenOptions::new().create(true).append(true).open(&log_path).map_err(|e| format!("storage: {e}"))?;

    // 「確認を全部飛ばす」設定で動いていたら、そこで止める（このアプリは、その指定を付けない。利用者の設定で有効になっていることがある）
    let unsafe_mode = std::cell::Cell::new(false);
    let process = run_process(&program, &args, &cwd, stdin_text, limits.time, &task, &auth_env, |line| {
        let _ = writeln!(log, "{line}");
        if is_unsafe_mode_line(agent.kind, line) {
            unsafe_mode.set(true);
            task.kill();
        }
        on_line(line);
    });
    running.finish(&request.run_id, &request.task_id);
    // 見張りのフックと、指示のファイルは、コミットと差分に入れない
    if let Some(dir) = &guarded {
        remove_guards(dir);
    }
    // 合言葉を書いた重ね書きのファイルは、すぐ消す（合言葉は、Host が作業のあとで無効にする）
    let _ = fs::remove_file(agent_home_dir(data_root, &request.run_id, &request.task_id).join("dsh-patch.yml"));
    // 下請け・見張り役（Muse Code の reminder など）のプロセスが残っていても、run_process が、終わったときに、ジョブ（Unix はグループ）ごと止めてある
    let process = process?;
    if unsafe_mode.get() {
        // そこまでの変更は、ブランチに残す（何が起きたかを、あとで確かめられるように）
        let _ = commit_task(data_root, &request.run_id, &request.task_id, &format!("maic: {}", request.task_id));
        return Err(ERR_UNSAFE_MODE.into());
    }

    // Codex が作った画像を、作業フォルダに写していなければ、アプリが images/ に写す（その回のセッションのフォルダだけを見て、写したら消す）
    if let (Spot::Native(dir), AgentKind::Codex, true) = (&spot, agent.kind, request.images) {
        if let Some(session) = codex_session_id(&log_path) {
            let codex_home = std::env::var_os("CODEX_HOME").map(PathBuf::from).or_else(|| os::home_dir().map(|h| h.join(".codex")));
            if let Some(home) = codex_home {
                let _ = collect_codex_images(dir, &home, &session);
            }
        }
    }
    // 0.6.4（C）：アプリが開いたエディターを、コミットの前に閉じる（保存していない変更は、残らない。作業者に、保存するように伝えてある）
    drop(editors);
    // 途中で止めたときも、そこまでの変更は、ブランチに残す
    commit_task(data_root, &request.run_id, &request.task_id, &format!("maic: {}", request.task_id))?;
    // 0.6.17：巻き戻しの控え（作業者が終わったあとの状態）
    if let Spot::Native(_) = &spot {
        checkpoints.extend(crate::checkpoint::take(data_root, &request.run_id, &request.task_id, "end").ok());
    }
    let diff = diff_worktree(data_root, &request.run_id, &request.task_id)?;
    // 差分は、手元に取っておく（作業用のコピーを片付けたあとも、画面で見られるように）
    let _ = fs::write(diff_file(data_root, &request.run_id, &request.task_id), &diff.diff);
    let test = match (&commands.test, process.stopped || process.timed_out) {
        (Some(command), false) => Some(run_guarded(command, &spot, running, data_root, &request.run_id, &request.task_id, commands, &request.workspace_env)),
        _ => None,
    };
    let mcp_note = match (&request.mcp_ticket, mcp) {
        _ if gemini_note.is_some() => gemini_note,
        (Some(_), None) if wsl_session.is_some() => Some("WSL の中の Claude Code には、中継の MCP を渡せません（この PC の 127.0.0.1 に届かないため）".to_string()),
        (Some(_), None) => Some("このエージェントには、中継の MCP を渡せません".to_string()),
        _ => None,
    };
    let access = AccessReport { network, mcp_note, engine_note, ..AccessReport::default() };
    Ok(AgentOutcome { process, branch: branch_name(&request.run_id, &request.task_id), diff, setup, test, copy, ports, checkpoints, access: Some(access) })
}

/// WSL の中の作業用のコピーで、プログラムを動かすときの、起動のしかた（wsl.exe と、その引数）
fn wsl_launch(mark: &WslMark, limit: Duration, tag: &str, program: &str, args: &[String]) -> (PathBuf, Vec<String>) {
    let inner = wsl::timed(&mark.session, limit, tag, program, args);
    let command = wsl::command(&mark.session.distro, Some(&mark.dir), &inner);
    (PathBuf::from(command.get_program()), command.get_args().map(|a| a.to_string_lossy().into_owned()).collect())
}

pub fn log_file(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    data_root.join("agent-logs").join(run_id).join(format!("{task_id}.jsonl"))
}

pub fn diff_file(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    data_root.join("agent-logs").join(run_id).join(format!("{task_id}.diff"))
}

/// 画面に渡す、ログの長さの上限（文字数）。長いときは、最後の部分だけを返す
pub const MAX_LOG_CHARS: usize = 400_000;

/// 取っておいた差分（what = "diff"）か、エージェントの全部の出力（what = "log"）を読む。まだ無ければ、空の文字列
/// 作業用のコピーの中の画像（確認する側に、画像として見せるため）
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TaskImageFile {
    pub base64: String,
    pub mime: String,
}

/// 作業用のコピーの中の画像のファイルを読む。場所は、作業用のコピーからの相対の場所だけ（.. や、絶対の場所は断る）。
/// 画像でないもの（中身の先頭でも確かめる）・大きすぎるもの（5MB まで）・作業用のコピーの外を指すものは、断る
/// エージェントが作った画像を置く、作業フォルダの中の場所（エンジンの AGENT_IMAGE_DIR と同じ）
const AGENT_IMAGE_DIR: &str = "images";

/// Codex の記録（1行ずつの JSON）から、セッションの ID（thread.started の thread_id）を読む。形が正しくなければ、無し
pub fn codex_session_id(log: &Path) -> Option<String> {
    let text = fs::read_to_string(log).ok()?;
    text.lines().rev().find_map(|line| {
        let v: serde_json::Value = serde_json::from_str(line).ok()?;
        let id = (v["type"] == "thread.started").then(|| v["thread_id"].as_str())??;
        valid_token(id).then(|| id.to_string())
    })
}

/// Codex の画像の道具は、作った画像を $CODEX_HOME/generated_images/<セッション>/ に置く。
/// 作業フォルダの images/ に、同じ中身の画像が無ければ、そこに写す。写し終えたら、そのセッションのフォルダだけを消す
/// （ほかのセッションのフォルダと、ログインの情報には、触らない）。返すのは、写した場所
pub fn collect_codex_images(worktree: &Path, codex_home: &Path, session: &str) -> Result<Vec<String>, String> {
    if !valid_token(session) {
        return Err(ERR_BAD_ID.into());
    }
    let folder = codex_home.join("generated_images").join(session);
    let Ok(entries) = fs::read_dir(&folder) else {
        return Ok(Vec::new());
    };
    let target = worktree.join(AGENT_IMAGE_DIR);
    let existing: Vec<Vec<u8>> = fs::read_dir(&target).map(|it| it.flatten().filter(|e| e.path().is_file()).filter_map(|e| fs::read(e.path()).ok()).collect()).unwrap_or_default();
    let mut copied = Vec::new();
    let mut files: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_file()).collect();
    files.sort();
    for file in files {
        let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let Ok(bytes) = fs::read(&file) else { continue };
        if bytes.len() as u64 > crate::workspace::MAX_IMAGE_BYTES || !matches!(crate::workspace::classify(&name, &bytes), Ok(("image", _))) {
            continue;
        }
        if existing.iter().any(|e| e == &bytes) {
            continue;
        }
        fs::create_dir_all(&target).map_err(|e| format!("storage: {e}"))?;
        // 名前は、決まった文字だけにする。同じ名前があれば、番号を足す
        let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }).collect();
        let (stem, ext) = safe.rsplit_once('.').map(|(s, e)| (s.to_string(), format!(".{e}"))).unwrap_or((safe.clone(), String::new()));
        let mut path = target.join(&safe);
        let mut n = 2;
        while path.exists() {
            path = target.join(format!("{stem}-{n}{ext}"));
            n += 1;
        }
        fs::write(&path, &bytes).map_err(|e| format!("storage: {e}"))?;
        copied.push(format!("{AGENT_IMAGE_DIR}/{}", path.file_name().unwrap().to_string_lossy()));
    }
    let _ = fs::remove_dir_all(&folder);
    Ok(copied)
}

pub fn read_task_image(data_root: &Path, run_id: &str, task_id: &str, path: &str) -> Result<TaskImageFile, String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(ERR_BAD_ID.into());
    }
    read_image_in(worktree_dir(data_root, run_id, task_id), path)
}

/// 0.6.10（A）：API キーの席の置き場の中の画像・3D モデルを読む（確認の絵にするため）
pub fn read_seat_image(data_root: &Path, run_id: &str, task_id: &str, path: &str) -> Result<TaskImageFile, String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(ERR_BAD_ID.into());
    }
    read_image_in(seat_dir(data_root, run_id, task_id), path)
}

fn read_image_in(root: PathBuf, path: &str) -> Result<TaskImageFile, String> {
    use base64::Engine as _;
    let rel = path.trim();
    if rel.is_empty() || rel.len() > 400 || rel.starts_with('/') || rel.starts_with('\\') || rel.contains(':') || rel.split(['/', '\\']).any(|p| p == "..") {
        return Err(ERR_BAD_ID.into());
    }
    let file = root.join(rel);
    let (Ok(root), Ok(file)) = (root.canonicalize(), file.canonicalize()) else {
        return Err("image_not_found".into());
    };
    if !file.starts_with(&root) || !file.is_file() {
        return Err(ERR_BAD_ID.into());
    }
    let size = fs::metadata(&file).map(|m| m.len()).unwrap_or(u64::MAX);
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // 0.6.9（B）：3D モデル（glb）も読む（画面で4つの向きから描いて、確認に絵として渡すため）。中身の先頭が glTF のものだけ
    let model = name.to_ascii_lowercase().ends_with(".glb");
    let limit = if model { crate::workspace::MAX_MEDIA_BYTES as u64 } else { crate::workspace::MAX_IMAGE_BYTES };
    if size > limit {
        return Err("too_large".into());
    }
    let bytes = fs::read(&file).map_err(|e| format!("storage: {e}"))?;
    if model {
        return if bytes.starts_with(b"glTF") {
            Ok(TaskImageFile { base64: base64::engine::general_purpose::STANDARD.encode(bytes), mime: "model/gltf-binary".into() })
        } else {
            Err("unsupported".into())
        };
    }
    match crate::workspace::classify(&name, &bytes)? {
        ("image", mime) => Ok(TaskImageFile { base64: base64::engine::general_purpose::STANDARD.encode(bytes), mime }),
        _ => Err("unsupported".into()),
    }
}

pub fn read_view(data_root: &Path, run_id: &str, task_id: &str, what: &str) -> Result<String, String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(ERR_BAD_ID.into());
    }
    let path = match what {
        "diff" => diff_file(data_root, run_id, task_id),
        "log" => log_file(data_root, run_id, task_id),
        _ => return Err(ERR_BAD_ID.into()),
    };
    let text = fs::read(&path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default();
    let count = text.chars().count();
    Ok(if count > MAX_LOG_CHARS { text.chars().skip(count - MAX_LOG_CHARS).collect() } else { text })
}

// ---- 取り込む・残す・捨てる ----

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrateOutcome {
    pub ok: bool,
    /// 取り込まなかった理由："dirty"（作業中の変更が残っている）／"conflict"（作業同士、またはいまのブランチとぶつかった）
    pub reason: Option<String>,
    /// 作業中の変更が残っているファイル、または、ぶつかったファイル
    pub files: Vec<String>,
    /// ぶつかった作業（タスクID）
    pub task: Option<String>,
    /// 0.6.4（A）：大きいので git に入れず、作業場所へファイルとして写したもの
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub large: Vec<crate::large::LargeFile>,
    /// 0.6.13：取り込む前と、取り込んだあとのコミット（取り込めたときだけ）。「取り消す」で戻す範囲
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

/// 作業中の変更が残っているファイル。0.6.4（A）：上限を超える、git に入っていないファイルは数えない
/// （前の取り込みで写した大きいファイル。アプリはコミットに入れないので、取り込みとぶつからない）
fn dirty_files(workspace: &Path) -> Result<Vec<String>, String> {
    let status = git(workspace, &["status", "--porcelain", "-z", "--untracked-files=all"])?;
    let limit = crate::large::limit();
    let mut out = Vec::new();
    let mut entries = status.split('\0').filter(|e| e.len() > 3);
    while let Some(entry) = entries.next() {
        let (code, path) = entry.split_at(3);
        // 名前を変えたもの（R・C）は、もとの名前が次に来る
        if code.starts_with('R') || code.starts_with('C') {
            entries.next();
        }
        if code == "?? " && fs::metadata(workspace.join(path)).is_ok_and(|m| m.len() > limit) {
            continue;
        }
        out.push(path.to_string());
    }
    Ok(out)
}

fn remove_worktree(workspace: &Path, dir: &Path) {
    if dir.exists() {
        // 0.6.17：準備の台本が作ったリンク（node_modules の共有など）は、先を消さないよう、先に外す
        // （git worktree remove --force は、ジャンクションの先までたどって消すことがある）
        crate::wsconfig::unlink_links(dir);
        let _ = git(workspace, &["worktree", "remove", "--force", &dir.to_string_lossy()]);
        let _ = fs::remove_dir_all(dir);
    }
    if let Some(root) = ports_root(dir) {
        crate::ports::release(root, dir);
    }
    let _ = git(workspace, &["worktree", "prune"]);
}

/// その実行の成果を、ユーザーのいまのブランチに取り込む。
/// - 作業中の変更（コミットしていない変更）が残っていたら、取り込まない
/// - 先に、別の作業用のコピーで、いまのコミットに全部の作業を合わせてみる。ぶつかったら、どこがぶつかったかを返して、取り込まない
/// - うまく合わさったら、ユーザーのブランチを、その結果まで進める（早送り）。ユーザーのフォルダでは、ぶつかりを起こさない
pub fn integrate(data_root: &Path, workspace: &Path, run_id: &str, task_ids: &[String]) -> Result<IntegrateOutcome, String> {
    integrate_with(data_root, workspace, run_id, task_ids, &|_| {})
}

/// integrate と同じ。0.6.17：作業用のコピーを消す前に、before_remove（片づけの台本）を呼ぶ
pub fn integrate_with(data_root: &Path, workspace: &Path, run_id: &str, task_ids: &[String], before_remove: &dyn Fn(&str)) -> Result<IntegrateOutcome, String> {
    if !valid_token(run_id) || task_ids.is_empty() || task_ids.iter().any(|t| !valid_token(t)) {
        return Err(ERR_BAD_ID.into());
    }
    let dirty = dirty_files(workspace)?;
    if !dirty.is_empty() {
        return Ok(IntegrateOutcome { ok: false, reason: Some("dirty".into()), files: dirty, ..Default::default() });
    }
    let head = git(workspace, &["rev-parse", "HEAD"])?.trim().to_string();
    let merge_dir = worktree_dir(data_root, run_id, "_integrate");
    let merge_branch = branch_name(run_id, "_integrate");
    remove_worktree(workspace, &merge_dir);
    let _ = git(workspace, &["branch", "-D", &merge_branch]);
    fs::create_dir_all(merge_dir.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
    git(workspace, &["worktree", "add", "--quiet", "-b", &merge_branch, &merge_dir.to_string_lossy(), &head])?;
    let cleanup = |keep_branch: bool| {
        remove_worktree(workspace, &merge_dir);
        if !keep_branch {
            let _ = git(workspace, &["branch", "-D", &merge_branch]);
        }
    };
    for task_id in task_ids {
        let merged = git(&merge_dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "merge", "--no-edit", "--quiet", &branch_name(run_id, task_id)]);
        if merged.is_err() {
            let files: Vec<String> = git(&merge_dir, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default().lines().map(str::to_string).collect();
            let _ = git(&merge_dir, &["merge", "--abort"]);
            cleanup(false);
            return Ok(IntegrateOutcome { ok: false, reason: Some("conflict".into()), files, task: Some(task_id.clone()), ..Default::default() });
        }
    }
    cleanup(true);
    // ユーザーのブランチを、合わせた結果まで進める。途中でユーザーが何か変えていたら、進められないので、取り込まない
    let forwarded = git(workspace, &["merge", "--ff-only", "--quiet", &merge_branch]);
    let _ = git(workspace, &["branch", "-D", &merge_branch]);
    match forwarded {
        Ok(_) => {
            // 0.6.4（A）：git に入れなかった大きいファイルを、片付ける前に、作業場所へ写す
            let large = copy_large_files(data_root, workspace, run_id);
            // 取り込んだ作業の、作業用のコピーとブランチを片付ける。ブランチは「取り込み済みのときだけ消す」指定（-d）で消すので、
            // 取り込んでいない変更が残っているブランチは、消えない。取り込まなかった作業（中止したものなど）のブランチは、触らない
            for task_id in task_ids {
                before_remove(task_id);
                remove_task_worktree(data_root, workspace, run_id, task_id);
                let _ = git(workspace, &["branch", "-d", &branch_name(run_id, task_id)]);
            }
            // 仕上げで合わせた実行では、合わせ終わった作業（と、直す作業）のブランチも、片付ける（取り込み済みのものだけ。-d）
            if task_ids.iter().any(|t| t == INTEG) {
                for branch in git(workspace, &["for-each-ref", "--format=%(refname:short)", &format!("refs/heads/maic/{run_id}")]).unwrap_or_default().lines() {
                    if let Some(task_id) = branch.strip_prefix(&format!("maic/{run_id}/")) {
                        before_remove(task_id);
                        remove_task_worktree(data_root, workspace, run_id, task_id);
                        let _ = git(workspace, &["branch", "-d", branch]);
                    }
                }
            }
            let after = git(workspace, &["rev-parse", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| valid_commit(s));
            Ok(IntegrateOutcome { ok: true, large, before: Some(head).filter(|s| valid_commit(s)), after, ..Default::default() })
        }
        Err(_) => Ok(IntegrateOutcome { ok: false, reason: Some("dirty".into()), ..Default::default() }),
    }
}

// ---- 0.6.13：自動で取り込んだものを、取り消す ----

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertOutcome {
    pub ok: bool,
    /// 取り消さなかった理由："dirty"（作業中の変更が残っている）／"conflict"（あとの変更とぶつかった）／"missing"（取り込んだコミットが、いまのブランチに無い）
    pub reason: Option<String>,
    /// 作業中の変更が残っているファイル、または、ぶつかったファイル
    pub files: Vec<String>,
    /// 取り消しのコミット（変えるものが無かったときは、無い）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

/// 取り込み（before から after まで）を、取り消す。取り込みのあとに人がコミットを足していても、取り込みの分だけを戻す。
/// - 作業中の変更（コミットしていない変更）が残っていたら、取り消さない
/// - after が、いまのブランチに入っていなければ、取り消さない
/// - 別の作業用のコピー（いまのコミットから）で、取り込みの逆の変更を、3通りの合わせ方で当てて、1つのコミットにする。
///   取り込みの中にマージのコミットがあっても、まとめて戻せる。ぶつかったら、何も変えずに、ぶつかったファイルを返す
/// - うまく当たったら、ユーザーのブランチを、そのコミットまで進める（早送り）
pub fn revert_integration(data_root: &Path, workspace: &Path, run_id: &str, before: &str, after: &str) -> Result<RevertOutcome, String> {
    if !valid_token(run_id) || !valid_commit(before) || !valid_commit(after) {
        return Err(ERR_BAD_ID.into());
    }
    let dirty = dirty_files(workspace)?;
    if !dirty.is_empty() {
        return Ok(RevertOutcome { ok: false, reason: Some("dirty".into()), files: dirty, ..Default::default() });
    }
    let missing = || Ok(RevertOutcome { ok: false, reason: Some("missing".into()), ..Default::default() });
    if git(workspace, &["merge-base", "--is-ancestor", after, "HEAD"]).is_err() || git(workspace, &["merge-base", "--is-ancestor", before, after]).is_err() {
        return missing();
    }
    if before == after {
        return Ok(RevertOutcome { ok: true, ..Default::default() });
    }
    let head = git(workspace, &["rev-parse", "HEAD"])?.trim().to_string();
    let dir = worktree_dir(data_root, run_id, "_revert");
    let branch = branch_name(run_id, "_revert");
    let patch = run_root(data_root, run_id).join("_revert.patch");
    remove_worktree(workspace, &dir);
    let _ = git(workspace, &["branch", "-D", &branch]);
    fs::create_dir_all(dir.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
    let cleanup = || {
        remove_worktree(workspace, &dir);
        let _ = git(workspace, &["branch", "-D", &branch]);
        let _ = fs::remove_file(&patch);
    };
    // 取り込みの逆の変更（after → before）。文字コードを変えないよう、git にファイルへ書かせる。
    // 人の git の設定（差分の頭の印・変換など）に左右されないよう、下回りのコマンド（diff-tree）で作る
    let output = format!("--output={}", patch.to_string_lossy());
    if let Err(e) = git(workspace, &["diff-tree", "-r", "-p", "--binary", "--full-index", "--no-renames", &output, after, before]) {
        cleanup();
        return Err(e);
    }
    if fs::metadata(&patch).map(|m| m.len()).unwrap_or(0) == 0 {
        cleanup();
        return Ok(RevertOutcome { ok: true, ..Default::default() });
    }
    if let Err(e) = git(workspace, &["worktree", "add", "--quiet", "-b", &branch, &dir.to_string_lossy(), &head]) {
        cleanup();
        return Err(e);
    }
    if git(&dir, &["apply", "--3way", "--whitespace=nowarn", &patch.to_string_lossy()]).is_err() {
        let files: Vec<String> = git(&dir, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default().lines().map(str::to_string).collect();
        cleanup();
        return Ok(RevertOutcome { ok: false, reason: Some("conflict".into()), files, ..Default::default() });
    }
    let message = format!("maic: 取り込みを取り消す（{run_id}）\n\nRevert {}..{}", &before[..12], &after[..12]);
    let committed = git(&dir, &["add", "-A"]).and_then(|_| git(&dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "commit", "--quiet", "--no-verify", "-m", &message]));
    if let Err(e) = committed {
        cleanup();
        return Err(e);
    }
    let commit = git(&dir, &["rev-parse", "HEAD"]).ok().map(|s| s.trim().to_string());
    remove_worktree(workspace, &dir);
    // ユーザーのブランチを、取り消しのコミットまで進める。途中でユーザーが何か変えていたら、進められないので、取り消さない
    let forwarded = git(workspace, &["merge", "--ff-only", "--quiet", &branch]);
    cleanup();
    match forwarded {
        Ok(_) => Ok(RevertOutcome { ok: true, commit, ..Default::default() }),
        Err(_) => Ok(RevertOutcome { ok: false, reason: Some("dirty".into()), ..Default::default() }),
    }
}

// ---- 仕上げ：全部の作業を、合わせるための作業用のコピー（maic/<実行>/integ）で合わせる ----
//
// ユーザーのブランチには触らない。合わせた結果で、テストを動かし、全体の条件を確かめる。
// ぶつかったら、直す作業（エージェント）の作業用のコピーを、合わせるためのコピーから作り、ぶつかった状態（マージの途中）で渡す。
// 直す作業が終わると、そのコミットが、マージのコミットになる。合わせるためのコピーを、そこまで進める（早送り）

/// 合わせるための作業の名前
pub const INTEG: &str = "integ";

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationConflict {
    pub task: String,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationBuild {
    pub ok: bool,
    /// ぶつかった作業と、ファイル（ぶつかったら、その作業の手前で止める）
    pub conflict: Option<IntegrationConflict>,
    /// 合わせ終わった作業
    pub merged: Vec<String>,
    /// 置いたファイル（チャットの作業者の画像など）
    pub placed: Vec<String>,
}

/// 作業のブランチを、合わせるためのコピーに、順に合わせる。もう合わせてあるものは、飛ばす。
/// files は、合わせる前に置くファイル（置く場所と、写す元）。ぶつかったら、その作業の手前で止めて、ぶつかったファイルを返す
pub fn integration_build(data_root: &Path, workspace: &Path, run_id: &str, task_ids: &[String], files: &[(String, PathBuf)]) -> Result<IntegrationBuild, String> {
    if !valid_token(run_id) || task_ids.iter().any(|t| !valid_token(t) || t == INTEG) {
        return Err(ERR_BAD_ID.into());
    }
    let dir = prepare_worktree(data_root, workspace, run_id, INTEG, &[], None)?;
    let mut out = IntegrationBuild::default();
    if !files.is_empty() {
        out.placed = place_files(&dir, files)?;
        commit_task(data_root, run_id, INTEG, "maic: files")?;
    }
    for task_id in task_ids {
        let branch = branch_name(run_id, task_id);
        if git(&dir, &["merge-base", "--is-ancestor", &branch, "HEAD"]).is_ok() {
            out.merged.push(task_id.clone());
            continue;
        }
        if git(&dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "merge", "--no-edit", "--quiet", &branch]).is_err() {
            let files: Vec<String> = git(&dir, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default().lines().map(str::to_string).collect();
            let _ = git(&dir, &["merge", "--abort"]);
            out.conflict = Some(IntegrationConflict { task: task_id.clone(), files });
            return Ok(out);
        }
        out.merged.push(task_id.clone());
    }
    out.ok = true;
    Ok(out)
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationCheck {
    pub setup: Option<TestResult>,
    pub test: Option<TestResult>,
    /// ユーザーのブランチ（合わせ始めたときのコミット）からの差分
    pub diff: DiffResult,
}

/// 合わせた結果で、準備のコマンド（初めの1回）とテストを動かし、差分を返す
pub fn integration_check(data_root: &Path, run_id: &str, commands: &WorkspaceCommands, running: &Running, secrets: &[(String, Secret)]) -> Result<IntegrationCheck, String> {
    if !valid_token(run_id) {
        return Err(ERR_BAD_ID.into());
    }
    let dir = worktree_dir(data_root, run_id, INTEG);
    if !dir.join(".git").exists() {
        return Err("worktree_not_found".into());
    }
    let spot = Spot::Native(dir.clone());
    let marker = run_root(data_root, run_id).join(format!("{INTEG}.setup"));
    let setup = match (&commands.setup, marker.exists()) {
        (Some(command), false) => {
            let result = run_guarded(command, &spot, running, data_root, run_id, INTEG, commands, secrets);
            let _ = fs::write(&marker, b"1");
            Some(result)
        }
        _ => None,
    };
    let test = commands.test.as_ref().map(|command| run_guarded(command, &spot, running, data_root, run_id, INTEG, commands, secrets));
    Ok(IntegrationCheck { setup, test, diff: diff_worktree(data_root, run_id, INTEG)? })
}

/// 0.6.0（E）：人が、公式のアプリ（VS Code・Claude Code）で直したあとの、作業の読み直しの結果
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RereadOutcome {
    /// 人が直したものがあって、コミットした
    pub changed: bool,
    pub files: Vec<String>,
    pub additions: u64,
    pub deletions: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test: Option<TestResult>,
}

/// 0.6.0（E）：人が、作業用のコピーを公式のアプリで直した。その変更を、その作業のブランチにコミットし、差分とテストを取り直す
pub fn reread_task(data_root: &Path, run_id: &str, task_id: &str, commands: &WorkspaceCommands, running: &Running, secrets: &[(String, Secret)]) -> Result<RereadOutcome, String> {
    if !valid_token(run_id) || !valid_token(task_id) || task_id == INTEG {
        return Err(ERR_BAD_ID.into());
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    if !dir.join(".git").exists() {
        return Err("worktree_not_found".into());
    }
    let before = git(&dir, &["rev-parse", "HEAD"])?;
    commit_task(data_root, run_id, task_id, "人が直した（公式のアプリで）")?;
    let changed = git(&dir, &["rev-parse", "HEAD"])? != before;
    let diff = diff_worktree(data_root, run_id, task_id)?;
    let test = retest_task(data_root, run_id, task_id, commands, running, secrets)?;
    Ok(RereadOutcome { changed, files: diff.files, additions: diff.additions, deletions: diff.deletions, test })
}

/// その作業用のコピーで、テストのコマンドを、もう一度動かす（人が台本を確かめたあと）。テストのコマンドが無ければ、無し
pub fn retest_task(data_root: &Path, run_id: &str, task_id: &str, commands: &WorkspaceCommands, running: &Running, secrets: &[(String, Secret)]) -> Result<Option<TestResult>, String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(ERR_BAD_ID.into());
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    if !dir.join(".git").exists() {
        return Err("worktree_not_found".into());
    }
    let spot = Spot::Native(dir);
    Ok(commands.test.as_ref().map(|command| run_guarded(command, &spot, running, data_root, run_id, task_id, commands, secrets)))
}

/// ぶつかりを直す作業の、作業用のコピーを用意する：合わせるためのコピーから作り、ぶつかった作業のブランチを、マージの途中の状態にして渡す。
/// 返すのは、ぶつかったファイル
pub fn integration_prepare_fix(data_root: &Path, workspace: &Path, run_id: &str, fix_id: &str, task_id: &str) -> Result<Vec<String>, String> {
    if !valid_token(run_id) || !valid_token(fix_id) || !valid_token(task_id) || fix_id == INTEG {
        return Err(ERR_BAD_ID.into());
    }
    let dir = prepare_worktree(data_root, workspace, run_id, fix_id, &[INTEG.to_string()], None)?;
    // もうマージの途中なら（続きの頼み）、そのまま
    if git(&dir, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok() {
        return Ok(git(&dir, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default().lines().map(str::to_string).collect());
    }
    let merged = git(&dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "merge", "--no-commit", "--no-ff", &branch_name(run_id, task_id)]);
    let files: Vec<String> = git(&dir, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default().lines().map(str::to_string).collect();
    if merged.is_err() && files.is_empty() {
        let _ = git(&dir, &["merge", "--abort"]);
        return Err("merge_failed".into());
    }
    Ok(files)
}

/// 作業ノートを置く場所（リポジトリの中。「リポジトリにも置く」をオンにしたときだけ）
pub const NOTE_REPO_PATH: &str = "docs/maic-notes.md";

/// 合わせた結果に、作業ノートを置いて、記録する（取り込むと、ユーザーのブランチに入る）
pub fn integration_write_note(data_root: &Path, run_id: &str, text: &str) -> Result<(), String> {
    if !valid_token(run_id) {
        return Err(ERR_BAD_ID.into());
    }
    let dir = worktree_dir(data_root, run_id, INTEG);
    if !dir.join(".git").exists() {
        return Err("worktree_not_found".into());
    }
    let text: String = text.chars().take(MAX_NOTES_CHARS).collect();
    let file = dir.join(NOTE_REPO_PATH);
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| format!("storage: {e}"))?;
    fs::write(&file, text).map_err(|e| format!("storage: {e}"))?;
    commit_task(data_root, run_id, INTEG, "maic: notes")
}

/// 直す作業の結果を、合わせるためのコピーに入れる（早送り）。ぶつかりの印（<<<<<<< など）が残っていたら、入れずに、その場所を返す
pub fn integration_merge_fix(data_root: &Path, run_id: &str, fix_id: &str) -> Result<Vec<String>, String> {
    if !valid_token(run_id) || !valid_token(fix_id) || fix_id == INTEG {
        return Err(ERR_BAD_ID.into());
    }
    let fix = worktree_dir(data_root, run_id, fix_id);
    let _ = commit_task(data_root, run_id, fix_id, &format!("maic: {fix_id}"));
    // マージの途中のまま（直す作業が、何も変えなかった）なら、入れない
    if git(&fix, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok() {
        return Ok(vec!["(merge not finished)".into()]);
    }
    let markers: Vec<String> =
        git(&fix, &["grep", "-n", "-I", "-E", "^(<<<<<<<|>>>>>>>)( |$)", "HEAD", "--"]).unwrap_or_default().lines().take(20).map(|l| l.trim_start_matches("HEAD:").to_string()).collect();
    if !markers.is_empty() {
        return Ok(markers);
    }
    git(&worktree_dir(data_root, run_id, INTEG), &["merge", "--ff-only", "--quiet", &branch_name(run_id, fix_id)])?;
    Ok(Vec::new())
}

/// 1つの作業の、作業用のコピーを片付ける。delete_branch が true なら、ブランチも消す（「捨てる」）。false なら、ブランチは残す
pub fn cleanup_task(data_root: &Path, workspace: &Path, run_id: &str, task_id: &str, delete_branch: bool) -> Result<(), String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(ERR_BAD_ID.into());
    }
    if !delete_branch && task_worktree_exists(data_root, run_id, task_id) {
        // 残すときは、途中までの変更を、ブランチに記録してから片付ける
        let _ = commit_task(data_root, run_id, task_id, &format!("maic: {task_id}"));
    }
    remove_task_worktree(data_root, workspace, run_id, task_id);
    let _ = fs::remove_file(base_file(data_root, run_id, task_id));
    if delete_branch {
        let _ = git(workspace, &["branch", "-D", &branch_name(run_id, task_id)]);
    }
    Ok(())
}

/// その実行の作業用のコピーを片付ける。delete_branches が true なら、ブランチも消す（「捨てる」）。false なら、ブランチは残す
pub fn cleanup_run(data_root: &Path, workspace: &Path, run_id: &str, delete_branches: bool) -> Result<(), String> {
    if !valid_token(run_id) {
        return Err(ERR_BAD_ID.into());
    }
    let root = run_root(data_root, run_id);
    if let Ok(entries) = fs::read_dir(&root) {
        // 作業の名前：フォルダ（ふつうの作業用のコピー）か、WSL の中のコピーの控え（<名前>.wsl）
        let mut tasks: Vec<String> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                if entry.path().is_dir() {
                    Some(name)
                } else {
                    name.strip_suffix(".wsl").map(str::to_string)
                }
            })
            .filter(|name| valid_token(name))
            .collect();
        tasks.sort();
        tasks.dedup();
        for task_id in &tasks {
            if !delete_branches && task_worktree_exists(data_root, run_id, task_id) {
                // 残すときは、途中までの変更を、ブランチに記録してから片付ける
                let _ = commit_task(data_root, run_id, task_id, "maic: work in progress");
            }
        }
        // 0.6.5（ISSUES 270）：残すときは、git に入れなかった大きいファイルを、片付ける前にアプリの置き場所へ移す（あとで取り込むときに写す）
        if !delete_branches {
            keep_large_files(data_root, run_id);
        }
        for task_id in &tasks {
            remove_task_worktree(data_root, workspace, run_id, task_id);
        }
    }
    if delete_branches {
        let _ = fs::remove_dir_all(kept_large_dir(data_root, run_id));
    }
    // 0.6.17：巻き戻しの控え（アプリ専用の参照）を、残りも外す
    crate::checkpoint::drop_refs(workspace, data_root, run_id, None);
    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(data_root.join("agent-homes").join(run_id));
    let _ = git(workspace, &["worktree", "prune"]);
    if delete_branches {
        let prefix = format!("maic/{run_id}/");
        for branch in git(workspace, &["for-each-ref", "--format=%(refname:short)", &format!("refs/heads/maic/{run_id}")])?.lines() {
            // 念のため、このアプリが作ったブランチだけを消す
            if branch.starts_with(&prefix) {
                let _ = git(workspace, &["branch", "-D", branch]);
            }
        }
    }
    Ok(())
}

#[path = "cli_seat.rs"]
pub mod cli_seat;

#[cfg(test)]
#[path = "agents_tests.rs"]
mod tests;
