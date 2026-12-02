//! 0.6.40：ほかの AI（Claude Code など）から、このアプリを操作する MCP の、アプリの側。
//!
//! - 受け口そのもの（127.0.0.1 だけ・合言葉つき・ブラウザからは断る）は `maic_core::control`
//! - ここは、設定（入れたか・番号）と合言葉の置き場所と、道具の呼び出しをエンジンの窓（コア）に渡して答えを待つ橋
//! - 設定を変える・合言葉を写す・作り直すは、PC の画面の窓からだけ。スマホ・チームの人からは、できない
//! - 合言葉は、入れたときに初めて作り、OS の安全な保存場所に置く。画面に渡すのは、写すボタンを押したときだけ

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use maic_core::control::{new_token, CallLog, ControlBackend, ControlServer, DEFAULT_PORT};
use maic_core::keys;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

const TOKEN_NAME: &str = "control-token";
const SETTINGS_FILE: &str = "control.json";
/// コアの答えを待つ長さ（返事を待つ道具は、その分を足す）
const ANSWER_WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Saved {
    enabled: bool,
    port: u16,
}

impl Default for Saved {
    fn default() -> Saved {
        Saved { enabled: false, port: DEFAULT_PORT }
    }
}

/// 道具の呼び出しを、コアに渡して、答えを待つ
pub(crate) struct Bridge {
    app: AppHandle,
    pending: Mutex<HashMap<String, mpsc::Sender<(String, bool)>>>,
    next: AtomicU64,
}

impl Bridge {
    /// コアの答え（知らない番号は、捨てる）
    pub(crate) fn answer(&self, req_id: &str, content: String, is_error: bool) {
        if let Some(tx) = self.pending.lock().unwrap().remove(req_id) {
            let _ = tx.send((content, is_error));
        }
    }
}

impl ControlBackend for Bridge {
    fn call(&self, tool: &str, arguments: Value) -> (String, bool) {
        let req_id = format!("control-{}", self.next.fetch_add(1, Ordering::SeqCst));
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(req_id.clone(), tx);
        let extra = if tool == "wait_for_reply" { arguments.get("timeout_seconds").and_then(Value::as_u64).unwrap_or(60).min(120) } else { 0 };
        crate::dispatch_command(&self.app, json!({ "type": "control_tool", "reqId": req_id, "tool": tool, "args": arguments, "origin": "mcp" }));
        let out = rx.recv_timeout(ANSWER_WAIT + Duration::from_secs(extra));
        self.pending.lock().unwrap().remove(&req_id);
        out.unwrap_or_else(|_| ("The app did not answer in time. The app may be starting or busy; try again.".into(), true))
    }
}

/// 画面に渡す様子（合言葉そのものは入れない。末尾の4文字だけ）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ControlView {
    enabled: bool,
    port: u16,
    listening: bool,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    token_last4: Option<String>,
    recent: Vec<CallLog>,
}

/// 写すボタンで渡すもの（画面は、表示せずにクリップボードに写すだけ）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectInfo {
    url: String,
    token: String,
}

pub(crate) struct ControlState {
    data_root: PathBuf,
    pub(crate) bridge: Arc<Bridge>,
    server: Arc<ControlServer>,
    saved: Mutex<Saved>,
    error: Mutex<Option<String>>,
    token_last4: Mutex<Option<String>>,
}

fn load(data_root: &Path) -> Saved {
    std::fs::read_to_string(data_root.join(SETTINGS_FILE)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn last4(token: &str) -> String {
    token.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect()
}

impl ControlState {
    pub(crate) fn new(app: &AppHandle, data_root: &Path) -> ControlState {
        let bridge = Arc::new(Bridge { app: app.clone(), pending: Mutex::new(HashMap::new()), next: AtomicU64::new(1) });
        // 合言葉は、入れるまで持たない（空の合言葉では、全部断る）
        let server = ControlServer::new(bridge.clone(), String::new());
        let state = ControlState { data_root: data_root.to_path_buf(), bridge, server, saved: Mutex::new(load(data_root)), error: Mutex::new(None), token_last4: Mutex::new(None) };
        if state.saved.lock().unwrap().enabled {
            state.apply();
        }
        state
    }

    fn token(&self) -> Result<String, String> {
        let token = keys::local_secret(&self.data_root, TOKEN_NAME, true, new_token)?;
        *self.token_last4.lock().unwrap() = Some(last4(&token));
        Ok(token)
    }

    /// 設定のとおりに、待ち受ける・やめる
    fn apply(&self) {
        let saved = *self.saved.lock().unwrap();
        let result = if saved.enabled {
            self.token().and_then(|token| {
                self.server.set_token(token);
                self.server.start(saved.port).map(|_| ())
            })
        } else {
            self.server.stop();
            self.server.set_token(String::new());
            Ok(())
        };
        *self.error.lock().unwrap() = result.err();
    }

    pub(crate) fn view(&self) -> ControlView {
        let saved = *self.saved.lock().unwrap();
        ControlView {
            enabled: saved.enabled,
            port: saved.port,
            listening: self.server.port().is_some(),
            url: format!("http://127.0.0.1:{}/mcp", saved.port),
            error: self.error.lock().unwrap().clone(),
            token_last4: if saved.enabled { self.token_last4.lock().unwrap().clone() } else { None },
            recent: self.server.recent(),
        }
    }

    pub(crate) fn set(&self, enabled: bool, port: u16) -> Result<ControlView, String> {
        if port < 1024 {
            return Err("control_bad_port".into());
        }
        let next = Saved { enabled, port };
        let text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        std::fs::write(self.data_root.join(SETTINGS_FILE), text).map_err(|e| format!("control_save: {e}"))?;
        *self.saved.lock().unwrap() = next;
        self.apply();
        Ok(self.view())
    }

    /// 写すボタン：URL と合言葉（入れていないときは渡さない）
    pub(crate) fn connect_info(&self) -> Result<ConnectInfo, String> {
        let saved = *self.saved.lock().unwrap();
        if !saved.enabled {
            return Err("control_disabled".into());
        }
        Ok(ConnectInfo { url: format!("http://127.0.0.1:{}/mcp", saved.port), token: self.token()? })
    }

    /// 合言葉を作り直す（前の合言葉は、すぐ使えなくなる）
    pub(crate) fn reset_token(&self) -> Result<ControlView, String> {
        let token = new_token()?;
        keys::replace_local_secret(&self.data_root, TOKEN_NAME, true, &token)?;
        *self.token_last4.lock().unwrap() = Some(last4(&token));
        if self.saved.lock().unwrap().enabled {
            self.server.set_token(token);
        }
        Ok(self.view())
    }
}
