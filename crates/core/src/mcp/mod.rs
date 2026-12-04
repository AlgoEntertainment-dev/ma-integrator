//! MCP（外のサービスとつなぐ仕組み）のクライアント。
//!
//! - `rpc`：やりとりの形（新しい版と、古い版）
//! - `stdio`：手元で動くサーバー（子プロセス）
//! - `http` / `oauth`：ネットの向こうのサーバー（Streamable HTTP）と、ログイン
//! - この中（`Hub`）：サーバーの一覧と、つなぐ・道具の一覧を取る・道具を呼ぶ
//!
//! 決まり：
//! - サーバーに渡す鍵・トークンは、OS の安全な保存場所に置く（設定のファイルには、名前だけ）。画面にも、エンジンにも、渡さない
//! - 画面に渡すのは、サーバーの名前・つなぎ先・状態・道具の一覧だけ（`ServerView`）
//! - 道具に付いている「読むだけ」の印は、そのまま画面に渡す（参考）。承認を省くかどうかは、アプリの側が、人の選択と合わせて決める

pub mod http;
pub mod oauth;
pub mod relay;
pub mod relay_gen;
pub mod relay_open;
pub mod rpc;
pub mod stdio;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::keys::SecretStore;
use crate::secret::{redact, Secret};
use rpc::{Era, ToolInfo};

pub const ERR_UNKNOWN_SERVER: &str = "mcp_unknown_server";
pub const ERR_UNKNOWN_TOOL: &str = "mcp_unknown_tool";
pub const ERR_TOOL_CHANGED: &str = "mcp_tool_changed";
pub const ERR_DISABLED: &str = "mcp_server_disabled";
pub const ERR_BAD_CONFIG: &str = "mcp_bad_config";
pub const ERR_NOT_READY: &str = "mcp_not_ready";
/// 読むだけにしてあるサーバーに、変更の SQL が届いた
pub const ERR_SQL_WRITE: &str = "mcp_sql_write_refused";

const LIST_TIMEOUT: Duration = Duration::from_secs(60);
const CALL_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_SERVERS: usize = 30;
const MAX_PAGES: usize = 10;

/// サーバーのつなぎ方
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Transport {
    /// 手元で動かす（子プロセス）。`env_names` は、渡す環境変数の名前だけ（値は、OS の安全な保存場所）
    #[serde(rename_all = "camelCase")]
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env_names: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
    },
    /// ネットの向こう（Streamable HTTP）
    #[serde(rename_all = "camelCase")]
    Http {
        url: String,
        #[serde(default)]
        auth: HttpAuth,
        /// OAuth で、あらかじめ決めてあるクライアントの番号（無ければ、動的に登録する）。秘密は、OS の安全な保存場所
        #[serde(default)]
        client_id: Option<String>,
        /// 0.6.65：OAuth で求める範囲（見本で決める。無ければ、サーバーが勧める範囲）
        #[serde(default)]
        scope: Option<String>,
        /// 0.6.65：URL そのものが鍵（Zoho MCP の `…/mcp/<鍵>/message` など）。本当の URL は OS の安全な保存場所に置き、
        /// 設定のファイルと画面には、場所（オリジン）だけを書く
        #[serde(default)]
        secret_url: bool,
    },
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HttpAuth {
    /// 認証なし
    #[default]
    None,
    /// 決まったトークン（Bearer）。値は、OS の安全な保存場所
    Token,
    /// OAuth でログインする
    Oauth,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: Transport,
    /// 使わない、と決めた道具の名前
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    /// 道具の定義（名前・説明・引数の形）の控え（道具の名前 → 指紋）。初めて見たときの定義を控えておき、
    /// あとから定義が変わった道具は、人が確かめ直すまで、AI に見せない（説明の文を、あとから書き換える手口への備え）
    #[serde(default)]
    pub tool_pins: HashMap<String, String>,
    /// SQL を読むだけにする（DB のサーバー。変更の SQL は、このアプリが断る）。外すのは、サーバーの設定で、人がはっきり選んだときだけ
    #[serde(default)]
    pub sql_read_only: bool,
}

/// 道具の定義の指紋（名前・説明・引数の形から作る。秘密ではない）
fn tool_fingerprint(tool: &ToolInfo) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(tool.name.as_bytes());
    hasher.update([0]);
    hasher.update(tool.title.as_deref().unwrap_or_default().as_bytes());
    hasher.update([0]);
    hasher.update(tool.description.as_bytes());
    hasher.update([0]);
    hasher.update(serde_json::to_string(&tool.input_schema).unwrap_or_default().as_bytes());
    hasher.finalize().iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// その道具の定義が、控えと違うか（控えが無い道具は、違わない）
fn tool_changed(config: &ServerConfig, tool: &ToolInfo) -> bool {
    config.tool_pins.get(&tool.name).is_some_and(|pin| *pin != tool_fingerprint(tool))
}

/// サーバーを足すときに、画面から渡すもの。`env` と `token` の値は、ここでだけ受け取って、OS の安全な保存場所に入れる
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewServer {
    pub name: String,
    pub transport: Transport,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub token: Option<String>,
    /// 0.6.65：OAuth のクライアントの秘密（人が自分で作ったクライアント。Google など）
    #[serde(default)]
    pub client_secret: Option<String>,
    /// SQL を読むだけにする（DB の見本は、いつも true で足す）
    #[serde(default)]
    pub sql_read_only: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Off,
    Connecting,
    Ready,
    Error,
    LoginNeeded,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolView {
    pub name: String,
    pub title: Option<String>,
    pub description: String,
    pub input_schema: Value,
    /// サーバーが「読むだけ」と言っているか（参考）
    pub read_only: bool,
    pub enabled: bool,
    /// 定義（説明・引数の形）が、前に確かめたときから変わった。人が確かめ直す（もう一度オンにする）まで、使わない
    pub changed: bool,
}

/// 画面とエンジンに渡す、サーバーの様子（鍵・トークンは、入っていない）
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    /// SQL を読むだけにしてある
    pub sql_read_only: bool,
    /// stdio か http
    pub kind: &'static str,
    /// つなぎ先（コマンドと引数、または URL）
    pub target: String,
    pub env_names: Vec<String>,
    pub auth: Option<HttpAuth>,
    pub status: Status,
    pub error: Option<String>,
    /// サーバーと話している版（分かったあと）
    pub version: Option<String>,
    pub tools: Vec<ToolView>,
    /// 形がおかしくて、外した道具（理由つき）
    pub rejected: Vec<String>,
}

enum Conn {
    Stdio(stdio::StdioClient),
    Http(http::HttpClient),
}

struct Live {
    status: Status,
    error: Option<String>,
    era: Option<Era>,
    tools: Vec<ToolInfo>,
    rejected: Vec<String>,
    conn: Option<Arc<Conn>>,
    /// 401 で返ってきた、ログインの手がかり（WWW-Authenticate）
    challenge: Option<String>,
}

impl Live {
    fn off() -> Live {
        Live { status: Status::Off, error: None, era: None, tools: Vec::new(), rejected: Vec::new(), conn: None, challenge: None }
    }
}

struct State {
    servers: Vec<ServerConfig>,
    live: HashMap<String, Live>,
    /// 0.5.6：動かして確かめるためだけの写し（保存しない。画面の一覧にも出さない。確かめが終わったら外す）
    copies: Vec<ServerConfig>,
    /// 写しの ID → 元のサーバーの ID（環境変数の値は、元のサーバーのものを、同じ PC の写しにも渡す）
    copy_sources: HashMap<String, String>,
}

/// 確かめ用の写しを立てられない（ネットの向こうのサーバー・いまのブラウザにつなぐ設定）
pub const ERR_NO_COPY: &str = "mcp_no_copy";
/// 写しを同時に立てる数の上限
const MAX_COPIES: usize = 4;
/// いま動いているブラウザにつなぐ引数（写しが、利用者のブラウザを操作してしまうので、写しを立てない）
const ATTACH_ARGS: [&str; 9] = ["--browser-url", "--browserurl", "--ws-endpoint", "--wsendpoint", "--autoconnect", "--auto-connect", "--cdp-endpoint", "--cdpendpoint", "--extension"];

/// 写しの引数：ブラウザの道具は、記録を残さない新しいブラウザ（--isolated。Chrome DevTools MCP と Playwright MCP の公式の引数）で動かす
fn copy_args(command: &str, args: &[String]) -> Result<Vec<String>, String> {
    if args.iter().any(|a| {
        let lower = a.to_ascii_lowercase();
        ATTACH_ARGS.iter().any(|flag| lower == *flag || lower.starts_with(&format!("{flag}=")))
    }) {
        return Err(ERR_NO_COPY.into());
    }
    let joined = format!("{command} {}", args.join(" ")).to_ascii_lowercase();
    let browser = joined.contains("chrome-devtools-mcp") || joined.contains("@playwright/mcp");
    let mut out = args.to_vec();
    if browser && !args.iter().any(|a| a.to_ascii_lowercase().starts_with("--isolated")) {
        out.push("--isolated".into());
    }
    Ok(out)
}

pub struct Hub {
    file: PathBuf,
    secrets: Arc<dyn SecretStore>,
    state: Mutex<State>,
    changed: Box<dyn Fn() + Send + Sync>,
}

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    #[serde(default)]
    servers: Vec<ServerConfig>,
}

fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name.len() <= 100
        // アプリが自分で読む秘密の名前と、プログラムの探し方を変える名前は、使わせない
        && !name.to_ascii_uppercase().starts_with("MAIC_")
        && !matches!(name.to_ascii_uppercase().as_str(), "PATH" | "LD_PRELOAD" | "LD_LIBRARY_PATH" | "DYLD_INSERT_LIBRARIES" | "NODE_OPTIONS")
}

fn check_transport(transport: &Transport) -> Result<(), String> {
    match transport {
        Transport::Stdio { command, args, env_names, .. } => {
            let clean = |s: &str| !s.contains(['\n', '\r', '\0']);
            if command.trim().is_empty() || command.len() > 500 || !clean(command) || args.len() > 60 || args.iter().any(|a| a.len() > 2000 || !clean(a)) {
                return Err(ERR_BAD_CONFIG.into());
            }
            if env_names.len() > 30 || env_names.iter().any(|n| !valid_env_name(n)) {
                return Err(ERR_BAD_CONFIG.into());
            }
            Ok(())
        }
        Transport::Http { url, scope, .. } => {
            if scope.as_deref().is_some_and(|s| s.len() > 2000 || s.contains(['\n', '\r', '\0'])) {
                return Err(ERR_BAD_CONFIG.into());
            }
            http::check_url(url).map(|_| ())
        }
    }
}

/// 0.6.65：鍵を含む URL の、画面と設定のファイルに書く形（場所だけ）
fn masked_url(url: &str) -> String {
    reqwest::Url::parse(url).map(|u| format!("{}/…", u.origin().ascii_serialization())).unwrap_or_else(|_| "…".to_string())
}

/// 番号を作る：名前のうち、英数字のところ ＋ 時刻からの短い印（ほかと重ならなければよい。秘密ではない）
fn new_id(name: &str, taken: &[ServerConfig]) -> String {
    let base: String = name.to_ascii_lowercase().chars().filter(|c| c.is_ascii_alphanumeric()).take(16).collect();
    let base = if base.is_empty() { "server".to_string() } else { base };
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let mut n = (nanos % 0xff_ffff) as u32;
    loop {
        let id = format!("{base}-{n:06x}");
        if !taken.iter().any(|s| s.id == id) {
            return id;
        }
        n = n.wrapping_add(1) % 0xff_ffff;
    }
}

/// 画面とエンジンに渡す、1つのサーバーの様子
fn view_of(config: &ServerConfig, live: Option<&Live>) -> ServerView {
    let (kind, target, env_names, auth) = match &config.transport {
        Transport::Stdio { command, args, env_names, .. } => ("stdio", std::iter::once(command.clone()).chain(args.iter().cloned()).collect::<Vec<_>>().join(" "), env_names.clone(), None),
        Transport::Http { url, auth, .. } => ("http", url.clone(), Vec::new(), Some(*auth)),
    };
    ServerView {
        id: config.id.clone(),
        name: config.name.clone(),
        enabled: config.enabled,
        sql_read_only: config.sql_read_only,
        kind,
        target,
        env_names,
        auth,
        status: live.map(|l| l.status).unwrap_or(Status::Off),
        error: live.and_then(|l| l.error.clone()),
        version: live.and_then(|l| l.era.as_ref().map(|e| e.version().to_string())),
        tools: live
            .map(|l| {
                l.tools
                    .iter()
                    .map(|t| ToolView {
                        name: t.name.clone(),
                        title: t.title.clone(),
                        description: t.description.clone(),
                        input_schema: t.input_schema.clone(),
                        read_only: t.read_only,
                        enabled: !config.disabled_tools.contains(&t.name) && !tool_changed(config, t),
                        changed: tool_changed(config, t),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        rejected: live.map(|l| l.rejected.clone()).unwrap_or_default(),
    }
}

fn secret_env(id: &str, name: &str) -> String {
    format!("mcp:{id}:env:{name}")
}
/// stdio の失敗を、HTTP と同じ種類に直す（サーバーが返したエラー／時間切れ／サーバーが終わった）
fn stdio_failure(client: &stdio::StdioClient, failure: stdio::Failure) -> http::Failure {
    match failure {
        stdio::Failure::Error(error) => http::Failure::Rpc(error),
        stdio::Failure::Timeout => http::Failure::Timeout,
        stdio::Failure::Closed => http::Failure::Network(client.closed()),
    }
}

fn secret_token(id: &str) -> String {
    format!("mcp:{id}:token")
}
fn secret_oauth(id: &str) -> String {
    format!("mcp:{id}:oauth")
}
fn secret_client(id: &str) -> String {
    format!("mcp:{id}:client-secret")
}
fn secret_url(id: &str) -> String {
    format!("mcp:{id}:url")
}

impl Hub {
    /// `dir` は、アプリのデータの置き場所。設定は、その中の `mcp.json`（鍵・トークンは、入れない）
    pub fn new(dir: PathBuf, secrets: Arc<dyn SecretStore>, changed: Box<dyn Fn() + Send + Sync>) -> Arc<Hub> {
        let file = dir.join("mcp.json");
        let saved: Saved = std::fs::read(&file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        let servers: Vec<ServerConfig> = saved.servers.into_iter().filter(|s| crate::storage::valid_id(&s.id) && check_transport(&s.transport).is_ok()).take(MAX_SERVERS).collect();
        let live = servers.iter().map(|s| (s.id.clone(), Live::off())).collect();
        Arc::new(Hub { file, secrets, state: Mutex::new(State { servers, live, copies: Vec::new(), copy_sources: HashMap::new() }), changed })
    }

    fn save(&self, servers: &[ServerConfig]) -> Result<(), String> {
        let text = serde_json::to_vec_pretty(&Saved { servers: servers.to_vec() }).map_err(|e| e.to_string())?;
        if let Some(parent) = self.file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("storage: {e}"))?;
        }
        let temp = self.file.with_extension("json.tmp");
        std::fs::write(&temp, text).and_then(|_| std::fs::rename(&temp, &self.file)).map_err(|e| format!("storage: {e}"))
    }

    /// サーバーの様子の一覧（利用者が足したものだけ。確かめ用の写しは、入れない）
    pub fn views(&self) -> Vec<ServerView> {
        let state = self.state.lock().unwrap();
        state.servers.iter().map(|config| view_of(config, state.live.get(&config.id))).collect()
    }

    /// 確かめ用の写しも入れた一覧（中継だけが使う）
    pub fn views_all(&self) -> Vec<ServerView> {
        let state = self.state.lock().unwrap();
        state.servers.iter().chain(state.copies.iter()).map(|config| view_of(config, state.live.get(&config.id))).collect()
    }

    fn config(&self, id: &str) -> Result<ServerConfig, String> {
        let state = self.state.lock().unwrap();
        state.servers.iter().chain(state.copies.iter()).find(|s| s.id == id).cloned().ok_or_else(|| ERR_UNKNOWN_SERVER.to_string())
    }

    /// 0.5.6：動かして確かめるためだけの、そのサーバーの写しを立てて、つなぐ（返すのは、写しの番号）。
    /// 写しは保存しない。使わないと決めた道具と、確かめた道具の定義は、元のものを引き継ぐ。
    /// 手元で動かすサーバーで、秘密の環境変数を使わないものだけ（ブラウザの道具は、そういうもの）
    pub async fn start_copy(&self, id: &str) -> Result<String, String> {
        let original = {
            let state = self.state.lock().unwrap();
            state.servers.iter().find(|s| s.id == id).cloned().ok_or(ERR_UNKNOWN_SERVER)?
        };
        let Transport::Stdio { command, args, env_names, cwd } = &original.transport else { return Err(ERR_NO_COPY.into()) };
        // 環境変数（アプリの見本の Chrome DevTools も、統計を送らない設定を持つ）は、元のサーバーと同じ値を渡す。
        // 写しは、同じ PC で、同じコマンドを、もう1つ動かすだけ（値は、Rust の外に出ない）
        let args = copy_args(command, args)?;
        let copy_id = {
            let mut state = self.state.lock().unwrap();
            if state.copies.len() >= MAX_COPIES {
                return Err(ERR_NO_COPY.into());
            }
            let taken: Vec<ServerConfig> = state.servers.iter().chain(state.copies.iter()).cloned().collect();
            let copy_id = new_id(&format!("{}check", original.id), &taken);
            let copy = ServerConfig {
                id: copy_id.clone(),
                name: format!("{}（確かめ用）", original.name),
                enabled: true,
                transport: Transport::Stdio { command: command.clone(), args, env_names: env_names.clone(), cwd: cwd.clone() },
                disabled_tools: original.disabled_tools.clone(),
                tool_pins: original.tool_pins.clone(),
                sql_read_only: original.sql_read_only,
            };
            state.copies.push(copy);
            state.copy_sources.insert(copy_id.clone(), original.id.clone());
            state.live.insert(copy_id.clone(), Live::off());
            copy_id
        };
        if let Err(e) = self.connect(&copy_id).await {
            self.remove_copy(&copy_id);
            return Err(e);
        }
        Ok(copy_id)
    }

    /// 確かめ用の写しを止めて、外す（写しでないサーバーには、何もしない）
    pub fn remove_copy(&self, copy_id: &str) {
        if !self.state.lock().unwrap().copies.iter().any(|s| s.id == copy_id) {
            return;
        }
        self.disconnect(copy_id);
        let mut state = self.state.lock().unwrap();
        state.copies.retain(|s| s.id != copy_id);
        state.copy_sources.remove(copy_id);
        state.live.remove(copy_id);
    }

    fn set_live(&self, id: &str, update: impl FnOnce(&mut Live)) {
        {
            let mut state = self.state.lock().unwrap();
            if let Some(live) = state.live.get_mut(id) {
                update(live);
            }
        }
        (self.changed)();
    }

    /// そのサーバーに渡している秘密の値（エラーの文面から、伏せるために集める）
    fn secret_values(&self, config: &ServerConfig) -> Vec<Secret> {
        let mut values = Vec::new();
        if let Transport::Stdio { env_names, .. } = &config.transport {
            for name in env_names {
                if let Ok(Some(value)) = self.secrets.get(&secret_env(&config.id, name)) {
                    values.push(Secret::new(value));
                }
            }
        }
        for key in [secret_client(&config.id), secret_url(&config.id)] {
            if let Ok(Some(value)) = self.secrets.get(&key) {
                // 鍵を含む URL は、道のりの長い区切り（鍵）も、ひとつずつ伏せる
                if key.ends_with(":url") {
                    if let Ok(url) = reqwest::Url::parse(&value) {
                        values.extend(url.path_segments().into_iter().flatten().filter(|s| s.len() >= 16).map(|s| Secret::new(s.to_string())));
                    }
                }
                values.push(Secret::new(value));
            }
        }
        for key in [secret_token(&config.id), secret_oauth(&config.id)] {
            if let Ok(Some(value)) = self.secrets.get(&key) {
                // OAuth のぶんは、JSON の中の、トークンだけを伏せる
                match serde_json::from_str::<oauth::Tokens>(&value) {
                    Ok(tokens) => {
                        values.push(Secret::new(tokens.access_token));
                        values.extend(tokens.refresh_token.map(Secret::new));
                    }
                    Err(_) => values.push(Secret::new(value)),
                }
            }
        }
        values
    }

    fn hide(&self, config: &ServerConfig, text: &str) -> String {
        let secrets = self.secret_values(config);
        redact(text, &secrets.iter().collect::<Vec<_>>())
    }

    /// サーバーを足す。値つきの環境変数と、トークンは、OS の安全な保存場所に入れる
    pub fn add(&self, new: NewServer) -> Result<String, String> {
        let name = new.name.trim().chars().take(60).collect::<String>();
        if name.is_empty() {
            return Err(ERR_BAD_CONFIG.into());
        }
        let mut transport = new.transport;
        if let Transport::Stdio { env_names, .. } = &mut transport {
            // 渡す環境変数は、値をもらったものだけ
            *env_names = new.env.keys().cloned().collect();
            env_names.sort();
        }
        check_transport(&transport)?;
        let id = {
            let state = self.state.lock().unwrap();
            if state.servers.len() >= MAX_SERVERS {
                return Err(ERR_BAD_CONFIG.into());
            }
            new_id(&name, &state.servers)
        };
        for (key, value) in &new.env {
            self.secrets.set(&secret_env(&id, key), value)?;
        }
        if let (Transport::Http { auth: HttpAuth::Token, .. }, Some(token)) = (&transport, new.token.as_deref().filter(|t| !t.trim().is_empty())) {
            self.secrets.set(&secret_token(&id), token.trim())?;
        }
        if let (Transport::Http { auth: HttpAuth::Oauth, client_id: Some(_), .. }, Some(secret)) = (&transport, new.client_secret.as_deref().map(str::trim).filter(|s| !s.is_empty())) {
            self.secrets.set(&secret_client(&id), secret)?;
        }
        if let Transport::Http { url, secret_url: true, .. } = &mut transport {
            self.secrets.set(&secret_url(&id), url.trim())?;
            *url = masked_url(url);
        }
        let config = ServerConfig { id: id.clone(), name, enabled: true, transport, disabled_tools: Vec::new(), tool_pins: HashMap::new(), sql_read_only: new.sql_read_only };
        let servers = {
            let mut state = self.state.lock().unwrap();
            state.servers.push(config);
            state.live.insert(id.clone(), Live::off());
            state.servers.clone()
        };
        self.save(&servers)?;
        (self.changed)();
        Ok(id)
    }

    /// サーバーを外す。つながりを切り、渡していた秘密も、消す
    pub fn remove(&self, id: &str) -> Result<(), String> {
        let config = self.config(id)?;
        self.disconnect(id);
        // DBHub の読むだけの設定のファイル（秘密は入っていないが、片付ける）
        let _ = std::fs::remove_file(self.file.with_file_name("mcp-dbhub").join(format!("{}.toml", file_safe(id))));
        if let Transport::Stdio { env_names, .. } = &config.transport {
            for name in env_names {
                let _ = self.secrets.delete(&secret_env(id, name));
            }
        }
        let _ = self.secrets.delete(&secret_token(id));
        let _ = self.secrets.delete(&secret_oauth(id));
        let _ = self.secrets.delete(&secret_client(id));
        let _ = self.secrets.delete(&secret_url(id));
        let servers = {
            let mut state = self.state.lock().unwrap();
            state.servers.retain(|s| s.id != id);
            state.live.remove(id);
            state.servers.clone()
        };
        self.save(&servers)?;
        (self.changed)();
        Ok(())
    }

    fn update_config(&self, id: &str, update: impl FnOnce(&mut ServerConfig)) -> Result<(), String> {
        let servers = {
            let mut state = self.state.lock().unwrap();
            let config = state.servers.iter_mut().find(|s| s.id == id).ok_or(ERR_UNKNOWN_SERVER)?;
            update(config);
            state.servers.clone()
        };
        self.save(&servers)?;
        (self.changed)();
        Ok(())
    }

    /// 道具ごとに、使う・使わないを決める
    pub fn set_tool_enabled(&self, id: &str, tool: &str, enabled: bool) -> Result<(), String> {
        // オンにする＝人が、いまの定義を確かめた、ということ。いまの定義を、控え直す
        let print = self.state.lock().unwrap().live.get(id).and_then(|live| live.tools.iter().find(|t| t.name == tool).map(tool_fingerprint));
        self.update_config(id, |config| {
            config.disabled_tools.retain(|t| t != tool);
            if !enabled {
                config.disabled_tools.push(tool.to_string());
            } else if let Some(print) = print {
                config.tool_pins.insert(tool.to_string(), print);
            }
        })
    }

    /// 初めて見た道具の定義を、控える（もう控えがある道具は、変えない）
    fn pin_new_tools(&self, id: &str, tools: &[ToolInfo]) {
        let fresh: Vec<(String, String)> = {
            let state = self.state.lock().unwrap();
            let Some(config) = state.servers.iter().find(|s| s.id == id) else { return };
            tools.iter().filter(|t| !config.tool_pins.contains_key(&t.name)).map(|t| (t.name.clone(), tool_fingerprint(t))).collect()
        };
        if fresh.is_empty() {
            return;
        }
        let _ = self.update_config(id, |config| {
            for (name, print) in fresh {
                config.tool_pins.entry(name).or_insert(print);
            }
        });
    }

    fn disconnect(&self, id: &str) {
        let conn = {
            let mut state = self.state.lock().unwrap();
            state.live.get_mut(id).and_then(|live| {
                *live = Live::off();
                live.conn.take()
            })
        };
        if let Some(conn) = conn {
            if let Conn::Stdio(client) = conn.as_ref() {
                client.shutdown();
            }
        }
    }

    /// SQL を読むだけにするか（画面の窓からだけ。外すのは、人がはっきり選んだときだけ）
    pub fn set_sql_read_only(&self, id: &str, on: bool) -> Result<(), String> {
        let dbhub = is_dbhub_config(&self.config(id)?);
        self.update_config(id, |config| {
            config.sql_read_only = on;
            // DBHub は、読むだけの設定で、execute_sql の説明が変わる。アプリ自身が変えたものなので、控えを取り直す（つなぎ直したときに、控える）
            if dbhub {
                config.tool_pins.retain(|name, _| !name.starts_with("execute_sql"));
            }
        })?;
        // DBHub は、起動のときに設定を読むので、つなぎ直す（次に使うときに、つながる）
        if dbhub {
            self.disconnect(id);
            (self.changed)();
        }
        Ok(())
    }

    /// オン・オフする。オフにしたら、つながりを切る（つなぐのは、`connect`）
    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        self.update_config(id, |config| config.enabled = enabled)?;
        if !enabled {
            self.disconnect(id);
            (self.changed)();
        }
        Ok(())
    }

    fn build(&self, config: &ServerConfig) -> Result<Conn, String> {
        match &config.transport {
            Transport::Stdio { command, args, env_names, cwd } => {
                let mut env = Vec::new();
                // 確かめ用の写しは、元のサーバーの値を使う
                let owner = self.state.lock().unwrap().copy_sources.get(&config.id).cloned().unwrap_or_else(|| config.id.clone());
                for name in env_names {
                    if let Some(value) = self.secrets.get(&secret_env(&owner, name))? {
                        env.push((name.clone(), value));
                    }
                }
                // 場所の指定が無いサーバーは、空のフォルダで動かす（その場所の設定ファイル、たとえば ./dbhub.toml を、勝手に読ませない）
                let cwd = match cwd {
                    Some(cwd) => PathBuf::from(cwd),
                    None => {
                        let empty = self.file.with_file_name("mcp-cwd");
                        let _ = std::fs::create_dir_all(&empty);
                        empty
                    }
                };
                // DBHub を読むだけにしてあるときは、DBHub 自身の読むだけの設定（TOML の readonly）も渡す（アプリの確かめと、重ねて守る）。
                // ファイルには、接続文字列を書かない（DBHub が、起動したときに、環境変数 DSN から読む）
                let mut args = args.clone();
                if dbhub_read_only_config(config) {
                    let file = self.file.with_file_name("mcp-dbhub").join(format!("{}.toml", file_safe(&config.id)));
                    std::fs::create_dir_all(file.parent().unwrap_or(&cwd)).map_err(|e| format!("mcp-dbhub: {e}"))?;
                    std::fs::write(&file, DBHUB_READ_ONLY_TOML).map_err(|e| format!("mcp-dbhub: {e}"))?;
                    args.extend(["--config".to_string(), file.to_string_lossy().into_owned()]);
                }
                Ok(Conn::Stdio(stdio::StdioClient::spawn(&stdio::StdioSpec { command: command.clone(), args, env, cwd: Some(cwd) })?))
            }
            Transport::Http { url, auth, secret_url: hidden, .. } => {
                // 鍵を含む URL は、OS の安全な保存場所から読む（確かめ用の写しは、元のサーバーのもの）
                let real;
                let url = if *hidden {
                    let owner = self.state.lock().unwrap().copy_sources.get(&config.id).cloned().unwrap_or_else(|| config.id.clone());
                    real = self.secrets.get(&secret_url(&owner))?.ok_or(ERR_BAD_CONFIG)?;
                    &real
                } else {
                    url
                };
                let token = match auth {
                    HttpAuth::None => None,
                    HttpAuth::Token => self.secrets.get(&secret_token(&config.id))?.map(Secret::new),
                    HttpAuth::Oauth => self.secrets.get(&secret_oauth(&config.id))?.and_then(|text| serde_json::from_str::<oauth::Tokens>(&text).ok()).map(|t| Secret::new(t.access_token)),
                };
                Ok(Conn::Http(http::HttpClient::new(url, token)?))
            }
        }
    }

    /// OAuth のトークンが切れていたら、取り直して、保存する。取り直せなければ、false
    async fn refresh_tokens(&self, config: &ServerConfig, client: &http::HttpClient, force: bool) -> bool {
        let Ok(Some(text)) = self.secrets.get(&secret_oauth(&config.id)) else { return false };
        let Ok(tokens) = serde_json::from_str::<oauth::Tokens>(&text) else { return false };
        if !force && !tokens.expired(oauth::now_secs()) {
            return true;
        }
        let Ok(http) = http::client() else { return false };
        let secret = self.secrets.get(&secret_client(&config.id)).ok().flatten();
        match oauth::refresh(&http, &tokens, secret.as_deref()).await {
            Ok(fresh) => {
                let saved = serde_json::to_string(&fresh).ok().is_some_and(|text| self.secrets.set(&secret_oauth(&config.id), &text).is_ok());
                client.set_token(Some(Secret::new(fresh.access_token)));
                saved
            }
            Err(_) => false,
        }
    }

    async fn list_tools(&self, config: &ServerConfig, conn: &Conn) -> Result<(Vec<ToolInfo>, Vec<String>, Option<Era>), http::Failure> {
        let (mut tools, mut rejected, mut cursor): (Vec<ToolInfo>, Vec<String>, Option<String>) = (Vec::new(), Vec::new(), None);
        for _ in 0..MAX_PAGES {
            let params = cursor.as_ref().map(|c| json!({ "cursor": c })).unwrap_or(Value::Null);
            let result = match conn {
                Conn::Stdio(client) => client.rpc("tools/list", params, LIST_TIMEOUT).await.map_err(|f| stdio_failure(client, f))?,
                Conn::Http(client) => client.rpc("tools/list", params, None, &[], LIST_TIMEOUT).await?,
            };
            let (page, bad, next) = rpc::parse_tools(&result);
            tools.extend(page);
            rejected.extend(bad);
            cursor = next;
            if cursor.is_none() || tools.len() >= rpc::MAX_TOOLS {
                break;
            }
        }
        tools.truncate(rpc::MAX_TOOLS);
        // stdio では、引数をヘッダーに写す決まりは、使わない
        if matches!(conn, Conn::Stdio(_)) {
            for tool in &mut tools {
                tool.headers.clear();
            }
        }
        let era = match conn {
            Conn::Http(client) => client.era(),
            Conn::Stdio(_) => None,
        };
        let _ = config;
        Ok((tools, rejected, era))
    }

    /// つなぐ：サーバーを起こして（または、宛先に送って）、道具の一覧を取る
    pub async fn connect(&self, id: &str) -> Result<(), String> {
        let config = self.config(id)?;
        if !config.enabled {
            return Err(ERR_DISABLED.into());
        }
        self.disconnect(id);
        self.set_live(id, |live| live.status = Status::Connecting);
        let outcome: Result<(Arc<Conn>, Vec<ToolInfo>, Vec<String>, Option<Era>), (Status, String, Option<String>)> = async {
            let conn = self.build(&config).map_err(|e| (Status::Error, e, None))?;
            let mut era = None;
            match &conn {
                Conn::Stdio(client) => era = Some(client.connect().await.map_err(|e| (Status::Error, e, None))?),
                Conn::Http(client) => {
                    if matches!(config.transport, Transport::Http { auth: HttpAuth::Oauth, .. }) {
                        self.refresh_tokens(&config, client, false).await;
                    }
                }
            }
            let listed = match self.list_tools(&config, &conn).await {
                Err(http::Failure::Auth(challenge)) if matches!((&conn, &config.transport), (Conn::Http(_), Transport::Http { auth: HttpAuth::Oauth, .. })) => {
                    // トークンが切れていたら、1回だけ取り直して、やり直す
                    let Conn::Http(client) = &conn else { unreachable!() };
                    if self.refresh_tokens(&config, client, true).await {
                        self.list_tools(&config, &conn).await
                    } else {
                        // 取り直せなければ、ログインが要る（サーバーが言ってきた手がかりは、ログインのときに使う）
                        Err(http::Failure::Auth(challenge))
                    }
                }
                other => other,
            };
            // 0.6.65：ログインしていなくても道具の一覧を返すサーバー（Google の MCP）がある。OAuth で、まだトークンが無ければ、ログインが要る
            let logged_out = matches!(config.transport, Transport::Http { auth: HttpAuth::Oauth, .. }) && !matches!(self.secrets.get(&secret_oauth(&config.id)), Ok(Some(_)));
            let listed = match listed {
                Ok(_) if logged_out => Err(http::Failure::Auth(None)),
                other => other,
            };
            match listed {
                Ok((tools, rejected, http_era)) => Ok((Arc::new(conn), tools, rejected, era.or(http_era))),
                Err(http::Failure::Auth(challenge)) => Err((Status::LoginNeeded, http::ERR_AUTH.to_string(), challenge)),
                Err(failure) => Err((Status::Error, failure.text(), None)),
            }
        }
        .await;
        match outcome {
            Ok((conn, tools, rejected, era)) => {
                self.pin_new_tools(id, &tools);
                self.set_live(id, |live| *live = Live { status: Status::Ready, error: None, era, tools, rejected, conn: Some(conn), challenge: None });
                Ok(())
            }
            Err((status, error, challenge)) => {
                let error = self.hide(&config, &error);
                let shown = error.clone();
                self.set_live(id, |live| *live = Live { status, error: Some(shown), challenge, ..Live::off() });
                Err(error)
            }
        }
    }

    /// オンにしてあるサーバーを、全部つなぐ（アプリを起動したとき）
    pub async fn connect_all(&self) {
        let ids: Vec<String> = self.state.lock().unwrap().servers.iter().filter(|s| s.enabled).map(|s| s.id.clone()).collect();
        for id in ids {
            let _ = self.connect(&id).await;
        }
    }

    /// 全部のサーバーを止める（アプリを終わるとき）
    pub fn shutdown(&self) {
        let ids: Vec<String> = {
            let state = self.state.lock().unwrap();
            state.servers.iter().chain(state.copies.iter()).map(|s| s.id.clone()).collect()
        };
        for id in ids {
            self.disconnect(&id);
        }
    }

    /// OAuth でログインする。`open` は、OS の既定のブラウザで、URL を開く関数。済んだら、つなぎ直す
    pub async fn login(&self, id: &str, open: &(dyn Fn(&str) -> Result<(), String> + Send + Sync)) -> Result<(), String> {
        let config = self.config(id)?;
        let Transport::Http { url, auth: HttpAuth::Oauth, client_id, scope, secret_url: hidden } = &config.transport else { return Err(ERR_BAD_CONFIG.into()) };
        let real = if *hidden { self.secrets.get(&secret_url(id))?.ok_or(ERR_BAD_CONFIG)? } else { url.clone() };
        let endpoint = http::check_url(&real)?;
        let challenge = self.state.lock().unwrap().live.get(id).and_then(|l| l.challenge.clone());
        let secret = self.secrets.get(&secret_client(id))?;
        let tokens = oauth::login(&http::client()?, &endpoint, challenge.as_deref(), client_id.as_deref(), secret.as_deref(), scope.as_deref(), open).await?;
        self.secrets.set(&secret_oauth(id), &serde_json::to_string(&tokens).map_err(|e| e.to_string())?)?;
        self.connect(id).await
    }

    /// ログアウトする（トークンを消して、つながりを切る）
    pub fn logout(&self, id: &str) -> Result<(), String> {
        self.config(id)?;
        self.secrets.delete(&secret_oauth(id))?;
        self.disconnect(id);
        self.set_live(id, |live| live.status = Status::LoginNeeded);
        Ok(())
    }

    /// 道具を呼ぶ。返すのは（AI に返す文、失敗か）。エンジンだけが呼ぶ（承認は、エンジンの側で済ませてある）
    pub async fn call(&self, id: &str, tool: &str, arguments: Value) -> Result<(String, bool), String> {
        self.call_raw(id, tool, arguments).await.map(|result| rpc::call_result_text(&result))
    }

    /// 道具を呼んで、サーバーの返事（content の並び）を、そのまま返す（0.5.5：動かして確かめるときの、画面の写しを渡すため）。
    /// 道具の側のエラーは、文の部品1つと isError の返事にする
    pub async fn call_raw(&self, id: &str, tool: &str, arguments: Value) -> Result<Value, String> {
        let config = self.config(id)?;
        if !config.enabled {
            return Err(ERR_DISABLED.into());
        }
        if config.disabled_tools.iter().any(|t| t == tool) {
            return Err(ERR_UNKNOWN_TOOL.into());
        }
        let arguments = if arguments.is_object() { arguments } else { json!({}) };
        // 読むだけにしてあるサーバー：変更の SQL は、送らずに断る（DBHub には、読むだけの設定も渡してある。重ねて守る）
        if config.sql_read_only && sql_arguments(&arguments).iter().any(|sql| !sql_reads_only(sql)) {
            return Err(ERR_SQL_WRITE.into());
        }
        for attempt in 0..2 {
            let (conn, info) = {
                let state = self.state.lock().unwrap();
                let live = state.live.get(id).ok_or(ERR_UNKNOWN_SERVER)?;
                (live.conn.clone(), live.tools.iter().find(|t| t.name == tool).cloned())
            };
            // 定義が、確かめたときから変わった道具は、動かさない
            if info.as_ref().is_some_and(|t| tool_changed(&config, t)) {
                return Err(ERR_TOOL_CHANGED.into());
            }
            let (Some(conn), Some(info)) = (conn, info) else {
                // つながっていなければ、1回だけ、つなぎ直す
                if attempt == 0 && self.connect(id).await.is_ok() {
                    continue;
                }
                return Err(if attempt == 0 { ERR_NOT_READY.into() } else { ERR_UNKNOWN_TOOL.into() });
            };
            let params = json!({ "name": tool, "arguments": arguments });
            let result = match conn.as_ref() {
                Conn::Stdio(client) => client.rpc("tools/call", params, CALL_TIMEOUT).await.map_err(|f| stdio_failure(client, f)),
                Conn::Http(client) => client.rpc("tools/call", params, Some(tool), &rpc::param_headers(&info, &arguments), CALL_TIMEOUT).await,
            };
            match result {
                Ok(result) => return Ok(result),
                // サーバーが落ちていたら、起こし直して、1回だけ、やり直す（やりとりは、状態を持たないので、やり直してよい）
                Err(http::Failure::Network(text)) if attempt == 0 && text.starts_with(stdio::ERR_CLOSED) => {
                    if self.connect(id).await.is_err() {
                        return Err(self.hide(&config, &text));
                    }
                }
                Err(http::Failure::Auth(challenge)) => {
                    let refreshed = match (conn.as_ref(), &config.transport) {
                        (Conn::Http(client), Transport::Http { auth: HttpAuth::Oauth, .. }) if attempt == 0 => self.refresh_tokens(&config, client, true).await,
                        _ => false,
                    };
                    if !refreshed {
                        self.set_live(id, |live| {
                            live.status = Status::LoginNeeded;
                            live.challenge = challenge;
                        });
                        return Err(http::ERR_AUTH.into());
                    }
                }
                // 道具の側のエラー（引数がおかしい、など）は、AI に見せて、直させる
                Err(http::Failure::Rpc(error)) => return Ok(json!({ "content": [{ "type": "text", "text": self.hide(&config, &rpc::error_text(&error)) }], "isError": true })),
                Err(failure) => return Err(self.hide(&config, &failure.text())),
            }
        }
        Err(ERR_NOT_READY.into())
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests;

// ---- SQL を読むだけにする（DB のサーバー） ----

/// DBHub（`@bytebase/dbhub`）を、読むだけで動かす設定（TOML）。1.6.1 で確かめた（2026-11-19）：
/// execute_sql の readonly で、読む文だけを通し、DB の側でも、読むだけのトランザクション（PostgreSQL の BEGIN READ ONLY など）で動かす。
/// 接続文字列は書かない（`${DSN}` は、DBHub が、起動したときに環境変数から埋める）
pub const DBHUB_READ_ONLY_TOML: &str =
    concat!("# ", env!("MAIC_DISPLAY_NAME"), " が作った、DBHub を読むだけで動かす設定（接続文字列は、環境変数 DSN から読む）\n[[sources]]\nid = \"db\"\ndsn = \"${DSN}\"\n\n[[tools]]\nname = \"execute_sql\"\nsource = \"db\"\nreadonly = true\n\n[[tools]]\nname = \"search_objects\"\nsource = \"db\"\n");

/// DBHub のサーバーか（コマンドか引数に、パッケージの名前がある）
pub fn is_dbhub_config(config: &ServerConfig) -> bool {
    match &config.transport {
        Transport::Stdio { command, args, .. } => std::iter::once(command).chain(args.iter()).any(|a| a.contains("@bytebase/dbhub")),
        Transport::Http { .. } => false,
    }
}

/// DBHub に、読むだけの設定（--config）を渡すか：読むだけにしてある・接続文字列を環境変数 DSN で渡している・
/// 試しのデータ（--demo）でない・自分で設定や接続先を引数に書いていない（DBHub は、--dsn と --config を一緒には使えない）
pub fn dbhub_read_only_config(config: &ServerConfig) -> bool {
    let Transport::Stdio { args, env_names, .. } = &config.transport else { return false };
    config.sql_read_only
        && is_dbhub_config(config)
        && env_names.iter().any(|n| n == "DSN")
        && !args.iter().any(|a| a == "--demo" || a.starts_with("--demo=") || a.starts_with("--config") || a.starts_with("--dsn") || a.starts_with("--id"))
}

/// ファイルの名前に使える形（英数字と - _ だけ）
fn file_safe(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

/// 道具の引数の中の、SQL らしい文字（sql・query・statement などの名前の値）
pub fn sql_arguments(arguments: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Value::Object(map) = arguments {
        for (key, value) in map {
            let k = key.to_ascii_lowercase();
            if matches!(k.as_str(), "sql" | "query" | "statement" | "statements" | "command") {
                match value {
                    Value::String(s) => out.push(s.clone()),
                    Value::Array(items) => out.extend(items.iter().filter_map(Value::as_str).map(str::to_string)),
                    _ => {}
                }
            }
        }
    }
    out
}

/// SELECT の中から呼べて、DB や、DB のサーバーを変える（または、ファイル・ほかのサーバーに触る）関数の名前（小文字）。
/// 読むだけのトランザクションでも止まらないものがあるので、名前で断る（DBHub の読むだけの設定と、重ねて守る。網羅ではない）
const CHANGING_FUNCTIONS: [&str; 51] = [
    // PostgreSQL
    "setval",
    "nextval",
    "pg_terminate_backend",
    "pg_cancel_backend",
    "pg_reload_conf",
    "pg_rotate_logfile",
    "pg_switch_wal",
    "pg_switch_xlog",
    "pg_create_restore_point",
    "pg_promote",
    "pg_wal_replay_pause",
    "pg_wal_replay_resume",
    "pg_create_logical_replication_slot",
    "pg_create_physical_replication_slot",
    "pg_drop_replication_slot",
    "pg_logical_emit_message",
    "pg_notify",
    "set_config",
    "pg_stat_reset",
    "pg_stat_reset_shared",
    "pg_stat_reset_single_table_counters",
    "pg_stat_reset_slru",
    "pg_import_system_collations",
    "pg_backup_start",
    "pg_backup_stop",
    "pg_start_backup",
    "pg_stop_backup",
    "pg_read_file",
    "pg_read_binary_file",
    "pg_ls_dir",
    "pg_stat_file",
    "lowrite",
    "query_to_xml",
    "query_to_xml_and_xmlschema",
    "cursor_to_xml",
    // MySQL・MariaDB
    "load_file",
    "get_lock",
    "release_lock",
    "release_all_locks",
    "sys_exec",
    "sys_eval",
    // SQL Server
    "openrowset",
    "opendatasource",
    "openquery",
    // SQLite
    "load_extension",
    "writefile",
    "readfile",
    "edit",
    "fts3_tokenizer",
    // ほか
    "sleep",
    "pg_sleep",
];
/// 頭がこれで始まる関数も断る（PostgreSQL の dblink・大きなオブジェクト・ファイル・勧告ロック、Oracle の DBMS_・UTL_、SQL Server の xp_・sp_）
const CHANGING_FUNCTION_PREFIXES: [&str; 9] = ["dblink", "lo_", "pg_file_", "pg_advisory", "pg_replication_origin", "dbms_", "utl_", "xp_", "sp_"];

/// 変える関数を呼んでいるか（名前のうしろに「(」があるものだけを、関数とみなす）
fn calls_changing_function(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if !(c.is_ascii_alphabetic() || c == '_') || (i > 0 && (chars[i - 1].is_ascii_alphanumeric() || chars[i - 1] == '_' || chars[i - 1] == '$')) {
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
            i += 1;
        }
        let word: String = chars[start..i].iter().collect::<String>().to_ascii_lowercase();
        let mut j = i;
        while j < chars.len() && chars[j].is_whitespace() {
            j += 1;
        }
        if j < chars.len() && chars[j] == '(' && (CHANGING_FUNCTIONS.contains(&word.as_str()) || CHANGING_FUNCTION_PREFIXES.iter().any(|p| word.starts_with(p))) {
            return true;
        }
    }
    false
}

/// 変更をしない SQL か（迷うものは、変更とみなす）。
/// 1つの文だけ・読む文（SELECT・WITH・SHOW・DESCRIBE・EXPLAIN・PRAGMA の読み取り）で始まる・変更の言葉を、どこにも含まない・変える関数を呼ばない
pub fn sql_reads_only(sql: &str) -> bool {
    // 注釈と、文字の値を外してから見る（文字の値の中の言葉で、断らないように。注釈の中に隠した文も、外す）。
    // 囲んだ名前（"setval" や `x`）は、関数の名前として見るために、中身を別に残す（MySQL では "…" が文字の値のこともあるが、迷うものは断る側に倒す）
    let mut plain = String::new();
    let mut names = String::new();
    let mut chars = sql.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' | '"' | '`' => {
                let close = c;
                let mut inner = String::new();
                for d in chars.by_ref() {
                    if d == close {
                        break;
                    }
                    inner.push(d);
                }
                plain.push_str(" x ");
                names.push(' ');
                if c != '\'' {
                    names.push_str(&inner);
                }
                names.push(' ');
                continue;
            }
            '-' if chars.peek() == Some(&'-') => {
                for d in chars.by_ref() {
                    if d == '\n' {
                        break;
                    }
                }
                plain.push(' ');
                names.push(' ');
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut last = ' ';
                for d in chars.by_ref() {
                    if last == '*' && d == '/' {
                        break;
                    }
                    last = d;
                }
                plain.push(' ');
                names.push(' ');
            }
            _ => {
                plain.push(c);
                names.push(c);
            }
        }
    }
    if calls_changing_function(&names) {
        return false;
    }
    let lower = plain.to_ascii_lowercase();
    let body = lower.trim().trim_end_matches(';').trim();
    if body.is_empty() || body.contains(';') {
        return false;
    }
    let words: Vec<&str> = body.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).collect();
    let Some(first) = words.first() else { return false };
    if !matches!(*first, "select" | "with" | "show" | "describe" | "desc" | "explain" | "pragma" | "values" | "table") {
        return false;
    }
    const WRITES: [&str; 26] = [
        "insert", "update", "delete", "merge", "upsert", "replace", "create", "alter", "drop", "truncate", "rename", "grant", "revoke", "copy", "call", "exec", "execute", "attach", "detach",
        "vacuum", "reindex", "lock", "set", "analyze", "analyse", "into",
    ];
    if words.iter().any(|w| WRITES.contains(w)) {
        return false;
    }
    // PRAGMA は、値を変える書き方（=）を断る
    !(*first == "pragma" && body.contains('='))
}
