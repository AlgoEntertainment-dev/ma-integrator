//! MCP（外のサービスとつなぐ）の、デスクトップ版の入口。中身は `maic_core::mcp`（サーバー版と同じ部品）。
//!
//! - サーバーを足す・外す・オンオフする・道具ごとの許可・ログインは、画面の窓からだけ受け付ける
//! - 道具を呼ぶのは、エンジンの窓からだけ（承認は、エンジンの側で済ませてある）
//! - サーバーに渡す鍵・トークンは、OS の安全な保存場所に置く。画面には、名前と、状態だけを返す
//! - ログインのページは、認可サーバーが教えてきた https の宛先だけを、既定のブラウザで開く

use std::sync::Arc;

use maic_core::keys::OsStore;
use maic_core::license::Feature;
use maic_core::mcp::{Hub, NewServer, ServerView};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::{require_host, require_main, AppState};

pub const EVENT_MCP_CHANGED: &str = "mcp:changed";

/// 起動のときに作る。サーバーの様子が変わるたびに、全部の窓に知らせる
pub fn create(app: &AppHandle, data_dir: std::path::PathBuf) -> Arc<Hub> {
    let handle = app.clone();
    Hub::new(
        data_dir,
        Arc::new(OsStore::default()),
        Box::new(move || {
            let _ = handle.emit(EVENT_MCP_CHANGED, ());
        }),
    )
}

/// オンにしてあるサーバーを、うしろでつなぐ
pub fn start(hub: Arc<Hub>) {
    tauri::async_runtime::spawn(async move { hub.connect_all().await });
}

fn hub(state: &State<'_, AppState>) -> Result<Arc<Hub>, String> {
    // プランで使えない設定のときは、ここで断る（最初は、無料で使える）
    state.license.require(Feature::Mcp)?;
    Ok(state.mcp.clone())
}

/// サーバーの様子（どの窓からでも読める。鍵・トークンは、入っていない）
#[tauri::command]
pub fn mcp_list(state: State<'_, AppState>) -> Vec<ServerView> {
    if state.license.require(Feature::Mcp).is_err() {
        return Vec::new();
    }
    state.mcp.views()
}

#[tauri::command]
pub async fn mcp_add(window: WebviewWindow, state: State<'_, AppState>, server: NewServer) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    let id = hub.add(server)?;
    // つなげなくても、足したことは残す（状態に、理由が出る）
    let _ = hub.connect(&id).await;
    Ok(hub.views())
}

#[tauri::command]
pub fn mcp_remove(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    hub.remove(&id)?;
    Ok(hub.views())
}

#[tauri::command]
pub async fn mcp_set_enabled(window: WebviewWindow, state: State<'_, AppState>, id: String, enabled: bool) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    hub.set_enabled(&id, enabled)?;
    if enabled {
        let _ = hub.connect(&id).await;
    }
    Ok(hub.views())
}

/// 道具ごとに、使う・使わないを決める
/// SQL を読むだけにするか（画面の窓からだけ。外すのは、人がはっきり選んだときだけ）
#[tauri::command]
pub fn mcp_set_read_only(window: WebviewWindow, state: State<'_, AppState>, id: String, on: bool) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    hub.set_sql_read_only(&id, on)?;
    Ok(hub.views())
}

#[tauri::command]
pub fn mcp_set_tool(window: WebviewWindow, state: State<'_, AppState>, id: String, tool: String, enabled: bool) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    hub.set_tool_enabled(&id, &tool, enabled)?;
    Ok(hub.views())
}

/// つなぎ直す（道具の一覧を、取り直す）
#[tauri::command]
pub async fn mcp_connect(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    let _ = hub.connect(&id).await;
    Ok(hub.views())
}

/// OAuth でログインする。既定のブラウザで、認可サーバーのページを開き、戻りを、この PC の中で待つ
#[tauri::command]
pub async fn mcp_login(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, id: String) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    let opener = app.clone();
    let open = move |url: &str| -> Result<(), String> {
        // 開くのは、https の宛先だけ（認可サーバーの説明を読むときにも、確かめてある）
        if !url.starts_with("https://") && !cfg!(debug_assertions) {
            return Err("open_failed".into());
        }
        opener.opener().open_url(url, None::<&str>).map_err(|_| "open_failed".to_string())
    };
    hub.login(&id, &open).await?;
    Ok(hub.views())
}

#[tauri::command]
pub fn mcp_logout(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<Vec<ServerView>, String> {
    require_main(&window)?;
    let hub = hub(&state)?;
    hub.logout(&id)?;
    Ok(hub.views())
}

/// フォルダを選ぶダイアログを開いて、その場所を返す（「ファイル」のサーバーに、見せるフォルダを選ぶ）。選ばなければ、無い
#[tauri::command]
pub async fn mcp_pick_folder(window: WebviewWindow, app: AppHandle) -> Result<Option<String>, String> {
    require_main(&window)?;
    let dialog = app.dialog().file().set_parent(&window).set_title("AI に見せるフォルダを選ぶ");
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder()).await.map_err(|_| "dialog_failed".to_string())?;
    Ok(picked.and_then(|p| p.into_path().ok()).and_then(|p| p.canonicalize().ok()).map(|p| maic_core::workspace::plain_path(&p)).filter(|p| p.is_dir()).map(|p| p.to_string_lossy().into_owned()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallResult {
    content: String,
    is_error: bool,
}

/// 道具を呼ぶ。エンジンの窓からだけ受け付ける（画面の窓からは、呼べない。承認を通さずに動かせてしまうため）
#[tauri::command]
pub async fn mcp_call(window: WebviewWindow, state: State<'_, AppState>, id: String, tool: String, arguments: Value) -> Result<CallResult, String> {
    require_host(&window)?;
    let hub = hub(&state)?;
    let (content, is_error) = hub.call(&id, &tool, arguments).await?;
    Ok(CallResult { content, is_error })
}

/// アプリを終わるときに、起こしたサーバーを、全部止める
pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.mcp.shutdown();
    }
}
