//! デスクトップアプリ（Tauri 2）の Rust 側。
//!
//! 役割：
//! - `relay`：各社APIへの薄い中継（キーを付けて、決まった宛先に転送する）
//! - `agents` / `proctree`：登録したコーディングエージェントを、作業用のコピー（git worktree）で動かす・止める
//! - `workspace`：添付と、会話ごとの作業場所
//! - `keys` / `auth`：APIキーを OS の安全な保存領域に置き、必要なら本人確認をする
//! - `storage`：会話と設定を、アプリのデータ領域のファイルに保存する
//! - このファイル：画面（main の窓）とエンジン（host の窓）のあいだで、コマンドとイベントを運ぶ
//!
//! エンジン（会話の進行）は TypeScript のまま、目に見えない host の窓で動く。
//! 画面の窓を閉じても host の窓は残るので、実行は続く。

mod auth;
mod awake;
mod browser;
mod control;
mod mcp;
mod open_chat;
mod remote;
mod report;
mod update;

use maic_core::{agents, app, keys, providers, relay, secret, storage, workspace};

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use keys::{check_key_shape, KeyVault, OsStore, ProviderKeyStatus, ERR_LOCKED};
use maic_core::host::Host;
use relay::{forward, is_known_provider, validate, RelayEvent, RelayRequest, ERR_ENDPOINT};
use secret::Secret;
use storage::{AppConfig, Loaded, Storage};

const HOST: &str = "host";
/// 0.6.65：サインインで起動したときの引数。画面の窓は開かず、トレイに入って動く（予約・作業は、エンジンの窓で続く）
const AUTOSTART_ARG: &str = "--autostart";
pub(crate) const MAIN: &str = "main";
const EVENT_CORE_COMMAND: &str = "core:command";
const EVENT_CORE_EVENT: &str = "core:event";
const EVENT_KEYS_CHANGED: &str = "keys:changed";
const EVENT_AGENTS_CHANGED: &str = "agents:changed";
/// 0.6.1（A）：内蔵ブラウザの、人に聞く送信が変わった（画面の窓にだけ送る）
pub(crate) const EVENT_BROWSER_CHANGED: &str = "browser:changed";
const ERR_NOT_ALLOWED: &str = "not_allowed";

pub(crate) struct AppState {
    /// 0.6.0（B）：内蔵ブラウザ（決まりとタブの持ち主。窓は browser.rs が動かす）
    browser: Arc<maic_core::browser::BrowserHub>,
    /// エンジンが Rust に頼むことの窓口（中継・キー・保存・作業場所・エージェント）。サーバー版と同じもの
    host: Arc<Host>,
    config: Mutex<AppConfig>,
    /// エンジンの窓が、コマンドを受け取れる状態になったか
    core_ready: AtomicBool,
    /// エンジンの窓の準備ができる前に届いたコマンド
    pending_commands: Mutex<Vec<Value>>,
    /// トレイのアイコンを出せたか（出せない環境では、画面を閉じたらアプリも終える）
    has_tray: AtomicBool,
    auth_supported: OnceLock<bool>,
    /// アプリ本体の更新（見つけた更新と、通知した版）
    update: update::UpdateState,
    /// 設定画面で最後に探して見つけた候補（登録できるのは、この中のものだけ）
    agent_candidates: Mutex<Vec<agents::AgentInfo>>,
    /// 外のサービスとつなぐ（MCP）。サーバーの一覧と、つながり
    mcp: Arc<maic_core::mcp::Hub>,
    /// 0.5.5：実行中は PC を眠らせない（実行ごとの頼み）
    awake: awake::Awake,
}

/// 画面に返す、キーの状態。キーそのものは入らない。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyStatus {
    available: bool,
    locked: bool,
    auth_supported: bool,
    require_auth: bool,
    providers: HashMap<String, ProviderKeyStatus>,
    /// 0.6.45：利用者が足した接続先（名前と URL。キーは入らない）
    custom: Vec<maic_core::custom_providers::CustomProvider>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeySetOutcome {
    status: KeyStatus,
    /// "ok" = 提供元の確認が通った / "unverified" = 提供元に届かず確認できなかった（保存はした）
    check: &'static str,
    detail: String,
}

/// キーの登録・削除・本人確認は、画面の窓からだけ受け付ける。
pub(crate) fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == MAIN {
        Ok(())
    } else {
        Err(ERR_NOT_ALLOWED.into())
    }
}

/// 通信と保存は、エンジンの窓からだけ受け付ける。
pub(crate) fn require_host(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == HOST {
        Ok(())
    } else {
        Err(ERR_NOT_ALLOWED.into())
    }
}

async fn auth_supported(state: &AppState) -> bool {
    if let Some(v) = state.auth_supported.get() {
        return *v;
    }
    // OS への問い合わせは待ちが入るので、別のスレッドで行う
    let v = tauri::async_runtime::spawn_blocking(auth::supported).await.unwrap_or(false);
    *state.auth_supported.get_or_init(|| v)
}

async fn key_status_of(state: &AppState) -> KeyStatus {
    KeyStatus {
        available: true,
        locked: state.host.vault.is_locked(),
        auth_supported: auth_supported(state).await,
        require_auth: state.config.lock().unwrap().require_auth,
        providers: state.host.vault.status(),
        custom: maic_core::custom_providers::current(),
    }
}

fn window_handle(window: &WebviewWindow) -> isize {
    #[cfg(windows)]
    {
        window.hwnd().map(|h| h.0 as isize).unwrap_or(0)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        0
    }
}

async fn verify_user(window: &WebviewWindow, message: &'static str) -> Result<(), String> {
    let hwnd = window_handle(window);
    tauri::async_runtime::spawn_blocking(move || auth::verify(hwnd, message)).await.map_err(|_| auth::ERR_FAILED.to_string())?
}

// ---- 中継 ----

/// 画面側が組み立てた要求を、キーを付けて、決まった宛先に転送する。応答はそのまま `on_event` に流す。
#[tauri::command]
async fn relay_fetch(window: WebviewWindow, state: State<'_, AppState>, request: RelayRequest, request_id: String, on_event: Channel<RelayEvent>) -> Result<u16, String> {
    require_host(&window)?;
    state
        .host
        .relay_fetch(request, request_id, |event| {
            let _ = on_event.send(event);
        })
        .await
}

#[tauri::command]
fn relay_cancel(state: State<'_, AppState>, request_id: String) {
    state.host.relay_cancel(&request_id);
}

/// 生成の道具（音楽・3D・画像・動画）。宛先とキーは、Rust の側で決める（画面は、サービスの名前とモデルと頼みだけを渡す）
#[tauri::command]
async fn gen_run(window: WebviewWindow, state: State<'_, AppState>, request: maic_core::gen::GenRequest) -> Result<maic_core::gen::GenOutcome, String> {
    require_host(&window)?;
    state.host.gen_run(request).await
}

// ---- キー ----

#[tauri::command]
async fn key_status(state: State<'_, AppState>) -> Result<KeyStatus, String> {
    Ok(key_status_of(&state).await)
}

/// キーを登録（上書き）する。保存の前に1回だけ、そのキーで提供元に疎通確認をする。
#[tauri::command]
async fn key_set(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, provider: String, key: String, check: RelayRequest) -> Result<KeySetOutcome, String> {
    require_main(&window)?;
    if state.host.vault.is_locked() {
        return Err(ERR_LOCKED.into());
    }
    if !is_known_provider(&provider) || check.provider != provider {
        return Err(ERR_ENDPOINT.into());
    }
    let key = key.trim().to_string();
    check_key_shape(&key)?;
    let secret = Secret::new(key);
    // 疎通確認の宛先も、ふだんの通信と同じ許可リストで確かめる
    let validated = validate(&check)?;
    if !validated.needs_key || validated.method != reqwest::Method::GET {
        return Err(ERR_ENDPOINT.into());
    }
    let (check, detail) = match forward(&state.host.client, validated, Some(&secret), |_| {}).await {
        // 提供元が「このキーは受け付けない」と答えた：保存しない
        Ok(400 | 401 | 403) => return Err("invalid_key".into()),
        Ok(status) if (200..300).contains(&status) => ("ok", String::new()),
        Ok(status) => ("unverified", format!("HTTP {status}")),
        Err(e) => ("unverified", e),
    };
    state.host.vault.set(&provider, secret)?;
    let _ = app.emit(EVENT_KEYS_CHANGED, ());
    Ok(KeySetOutcome { status: key_status_of(&state).await, check, detail })
}

#[tauri::command]
async fn key_delete(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, provider: String) -> Result<KeyStatus, String> {
    require_main(&window)?;
    if !is_known_provider(&provider) {
        return Err(ERR_ENDPOINT.into());
    }
    state.host.vault.delete(&provider)?;
    let _ = app.emit(EVENT_KEYS_CHANGED, ());
    Ok(key_status_of(&state).await)
}

/// 0.6.45：接続先を、自分で足す。名前・URL・キーを受け取り、そのキーで /models を1回読んで、通ったときだけ保存する。
/// 0.6.46：Anthropic と同じ形・キーの渡し方を選べる。`/models` が無いサービス（404・405）は、モデルの名前があるとき
/// （同梱の一覧にある・手で渡した）だけ足す（キーは、使うときに確かめる）。足せるのは、PC のアプリの持ち主の画面からだけ
#[tauri::command]
async fn custom_provider_add(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    provider: maic_core::custom_providers::NewProvider,
    catalog: bool,
    key: String,
) -> Result<KeySetOutcome, String> {
    use maic_core::custom_providers as custom;
    require_main(&window)?;
    if state.host.vault.is_locked() {
        return Err(ERR_LOCKED.into());
    }
    let dir = app.path().app_data_dir().map_err(|_| "custom_save".to_string())?;
    let before = custom::current();
    let next = custom::added_with(&before, &provider).map_err(str::to_string)?;
    let def = next.last().cloned().ok_or(custom::ERR_BAD_URL)?;
    let target = custom::check(&def).map_err(str::to_string)?;
    // この PC の中のもの（Ollama など）には、キーを送らない
    let secret = if def.local {
        None
    } else {
        let key = key.trim().to_string();
        check_key_shape(&key)?;
        Some(Secret::new(key))
    };
    let mut headers = HashMap::new();
    if def.format == custom::ApiFormat::Anthropic {
        headers.insert("anthropic-version".to_string(), "2023-06-01".to_string());
    }
    let check = RelayRequest { provider: def.id.clone(), method: "GET".into(), url: format!("{}{}", def.base_url, custom::MODELS_PATH), headers, body: None };
    let validated = relay::validate_custom(&check, &target)?;
    let verdict = match forward(&state.host.client, validated, secret.as_ref(), |_| {}).await {
        Ok(400 | 401 | 403) => return Err("invalid_key".into()),
        Ok(status) if (200..300).contains(&status) => "ok",
        // モデルの一覧が無いサービス：モデルの名前が分かるときだけ足す
        Ok(404 | 405) if catalog || !def.models.is_empty() => "unverified",
        Ok(404 | 405) => return Err("custom_no_models".into()),
        Ok(status) => return Err(format!("custom_unreachable: HTTP {status}")),
        Err(e) => return Err(format!("custom_unreachable: {e}")),
    };
    custom::save(&dir, &next)?;
    custom::set_current(&next);
    if let Some(secret) = secret {
        if let Err(e) = state.host.vault.set(&def.id, secret) {
            // キーを保存できなければ、足すのもやめる
            custom::set_current(&before);
            let _ = custom::save(&dir, &before);
            return Err(e);
        }
    }
    let _ = app.emit(EVENT_KEYS_CHANGED, ());
    Ok(KeySetOutcome { status: key_status_of(&state).await, check: verdict, detail: def.id })
}

/// 0.6.45：自分で足した接続先を外す（そのキーも、OS の保存領域から消す）
#[tauri::command]
async fn custom_provider_remove(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, id: String) -> Result<KeyStatus, String> {
    use maic_core::custom_providers as custom;
    require_main(&window)?;
    if state.host.vault.is_locked() {
        return Err(ERR_LOCKED.into());
    }
    let before = custom::current();
    if !before.iter().any(|d| d.id == id) {
        return Err(custom::ERR_UNKNOWN.into());
    }
    let dir = app.path().app_data_dir().map_err(|_| "custom_save".to_string())?;
    state.host.vault.delete(&id)?;
    let next: Vec<_> = before.into_iter().filter(|d| d.id != id).collect();
    custom::save(&dir, &next)?;
    custom::set_current(&next);
    let _ = app.emit(EVENT_KEYS_CHANGED, ());
    Ok(key_status_of(&state).await)
}

/// 本人確認をして、保存してあるキーを使えるようにする（アプリを閉じるまで有効）。
#[tauri::command]
async fn auth_unlock(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>) -> Result<KeyStatus, String> {
    require_main(&window)?;
    if state.host.vault.is_locked() {
        // OS の本人確認が使えなくなっていたら（設定を消したなど）、確認なしで開ける。
        // 閉め出されてキーを消せなくなるのを避けるため。この設定は、アプリの中での確認であって、暗号ではない
        if auth_supported(&state).await {
            verify_user(&window, "保存してあるAPIキーを使えるようにします").await?;
        }
        state.host.vault.unlock();
        let _ = app.emit(EVENT_KEYS_CHANGED, ());
    }
    Ok(key_status_of(&state).await)
}

/// 「起動時に本人確認してからキーを使う」を切り替える。切り替えるときにも本人確認をする。
#[tauri::command]
async fn auth_set_required(window: WebviewWindow, state: State<'_, AppState>, required: bool) -> Result<KeyStatus, String> {
    require_main(&window)?;
    if state.host.vault.is_locked() {
        return Err(ERR_LOCKED.into());
    }
    if !auth_supported(&state).await {
        return Err(auth::ERR_UNSUPPORTED.into());
    }
    verify_user(&window, if required { "起動時の本人確認をオンにします" } else { "起動時の本人確認をオフにします" }).await?;
    let config = {
        let mut config = state.config.lock().unwrap();
        config.require_auth = required;
        config.clone()
    };
    state.host.storage.save_config(&config)?;
    Ok(key_status_of(&state).await)
}

// ---- 外部のページ ----

/// 各社の決まったページ（キーの管理・残高の追加・利用上限）を、既定のブラウザで開く。
/// 開けるのは、アプリに同梱した接続先の定義にあるページだけ。画面の窓からだけ受け付ける。
#[tauri::command]
fn open_page(window: WebviewWindow, app: AppHandle, url: String) -> Result<(), String> {
    require_main(&window)?;
    if !providers::is_allowed_page(&url) {
        return Err(ERR_NOT_ALLOWED.into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|_| "open_failed".to_string())
}

/// 返事の中のリンクや、検索の出典を、既定のブラウザで開く。画面の窓からだけ受け付ける。
/// 開くのは、https の普通の宛先だけ（画面の側で、宛先を見せて確かめてから呼ぶ）。
#[tauri::command]
fn open_link(window: WebviewWindow, app: AppHandle, url: String) -> Result<(), String> {
    require_main(&window)?;
    if !providers::is_openable_link(&url) {
        return Err(ERR_NOT_ALLOWED.into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|_| "open_failed".to_string())
}

/// Google の「検索の候補」を、既定のブラウザで開く。画面の窓からだけ受け付ける。
/// 開くのは、Google の検索の宛先だけ（規約で、確かめの画面をはさまずに開くことになっているので、宛先のほうを絞る）。
#[tauri::command]
fn open_search_suggestion(window: WebviewWindow, app: AppHandle, url: String) -> Result<(), String> {
    require_main(&window)?;
    if !providers::is_search_suggestion_link(&url) {
        return Err(ERR_NOT_ALLOWED.into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|_| "open_failed".to_string())
}

// ---- 保存 ----

#[tauri::command]
async fn storage_load(window: WebviewWindow, state: State<'_, AppState>) -> Result<Loaded, String> {
    require_host(&window)?;
    Ok(state.host.storage.load())
}

#[tauri::command]
async fn storage_save_conversation(window: WebviewWindow, state: State<'_, AppState>, conversation: Value) -> Result<(), String> {
    require_host(&window)?;
    state.host.storage.save_conversation(&conversation)
}

#[tauri::command]
async fn storage_delete_conversation(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<(), String> {
    require_host(&window)?;
    // その会話の添付と、作業場所の控えも消す
    state.host.delete_conversation(&id)
}

// ---- 添付と作業場所 ----
// ファイルやフォルダを選ぶダイアログは、画面の窓からの要求でだけ開く。選んだ結果（場所）は Rust 側で持ち、
// 画面には、名前・種類・大きさだけを返す。エンジンの窓は、選ばれた添付の中身を読むことだけができる。

fn workspace_of(state: &AppState, conv_id: &str) -> Option<std::path::PathBuf> {
    state.host.workspace_of(conv_id)
}

/// ファイルを選ぶダイアログを開き、選ばれたファイルを添付として写す。
#[tauri::command]
async fn attach_pick(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String) -> Result<workspace::PickResult, String> {
    require_main(&window)?;
    if !storage::valid_id(&conv_id) {
        return Err("invalid_id".into());
    }
    let dialog = app.dialog().file().set_parent(&window).set_title("添付するファイルを選ぶ");
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_files()).await.map_err(|_| "dialog_failed".to_string())?;
    let root = state.host.storage.root().to_path_buf();
    let mut result = workspace::PickResult::default();
    for file in picked.unwrap_or_default().into_iter().take(10) {
        let Ok(path) = file.into_path() else {
            continue;
        };
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        workspace::attach_file(&root, &conv_id, &path, &name, &mut result);
    }
    Ok(result)
}

/// 書き出すファイルの大きさの上限
const MAX_EXPORT_BYTES: usize = 50 * 1024 * 1024;

/// 書き出し：保存先を選ぶダイアログを開いて、画面が作ったファイル（会話の Markdown、文書、表）を保存する。
/// 保存先を決めるのは、ダイアログで選んだ人だけ（画面からは、場所を渡せない）。保存したら、その場所を返す。やめたら、None。
#[tauri::command]
async fn export_save(window: WebviewWindow, app: AppHandle, name: String, data: Vec<u8>) -> Result<Option<String>, String> {
    require_main(&window)?;
    if data.len() > MAX_EXPORT_BYTES {
        return Err("export_too_large".into());
    }
    // 名前は、ファイル名だけ（フォルダの区切りや、使えない文字は、除く）
    let clean: String = name.chars().filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') && !c.is_control()).take(120).collect();
    let clean = if clean.trim().is_empty() { "export.txt".to_string() } else { clean.trim().to_string() };
    let mut dialog = app.dialog().file().set_parent(&window).set_title("保存する場所を選ぶ").set_file_name(&clean);
    if let Some(ext) = std::path::Path::new(&clean).extension().and_then(|e| e.to_str()) {
        dialog = dialog.add_filter(ext, &[ext]);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file()).await.map_err(|_| "dialog_failed".to_string())?;
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    std::fs::write(&path, &data).map_err(|_| "export_failed".to_string())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// 送る前に外した添付を消す。
#[tauri::command]
fn attach_discard(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, id: String) -> Result<(), String> {
    require_main(&window)?;
    workspace::discard_attachment(state.host.storage.root(), &conv_id, &id)
}

/// 添付の中身を読む（送るときに、エンジンの窓が使う）。
#[tauri::command]
async fn attach_load(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, id: String) -> Result<String, String> {
    require_host(&window)?;
    workspace::load_attachment(state.host.storage.root(), &conv_id, &id)
}

/// AI が作った画像を、その会話の添付の置き場所に保存する（エンジンの窓だけ）。
#[tauri::command]
async fn image_store(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, name: String, data: String) -> Result<workspace::AttachmentMeta, String> {
    require_host(&window)?;
    workspace::store_image_base64(state.host.storage.root(), &conv_id, &name, &data)
}

/// フォルダを選ぶダイアログを開き、その会話の作業場所にする。選ばなかったときは、いまのまま。
#[tauri::command]
async fn workspace_pick(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String) -> Result<Option<workspace::WorkspaceInfo>, String> {
    require_main(&window)?;
    if !storage::valid_id(&conv_id) {
        return Err("invalid_id".into());
    }
    let dialog = app.dialog().file().set_parent(&window).set_title("作業場所にするフォルダを選ぶ");
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder()).await.map_err(|_| "dialog_failed".to_string())?;
    let Some(path) = picked.and_then(|p| p.into_path().ok()).and_then(|p| p.canonicalize().ok()).map(|p| workspace::plain_path(&p)).filter(|p| p.is_dir()) else {
        return Ok(workspace_of(&state, &conv_id).map(|p| workspace_view(&state, &p)));
    };
    let map = {
        let mut map = state.host.workspaces.lock().unwrap();
        map.insert(conv_id, path.clone());
        map.clone()
    };
    workspace::save_workspaces(state.host.storage.root(), &map)?;
    Ok(Some(workspace_view(&state, &path)))
}

/// その会話の作業場所を外す（フォルダそのものには触らない）。
#[tauri::command]
fn workspace_clear(window: WebviewWindow, state: State<'_, AppState>, conv_id: String) -> Result<(), String> {
    require_main(&window)?;
    let map = {
        let mut map = state.host.workspaces.lock().unwrap();
        map.remove(&conv_id);
        map.clone()
    };
    workspace::save_workspaces(state.host.storage.root(), &map)
}

/// その会話の作業場所（どの窓からでも読める。変えられるのは、上の2つだけ）。
#[tauri::command]
fn workspace_get(state: State<'_, AppState>, conv_id: String) -> Option<workspace::WorkspaceInfo> {
    workspace_of(&state, &conv_id).map(|p| workspace_view(&state, &p))
}

/// 作業場所の情報に、隔離できないエージェントへの同意（作業場所ごと）を添える
fn workspace_view(state: &AppState, path: &std::path::Path) -> workspace::WorkspaceInfo {
    state.host.workspace_view(path)
}

/// 作業場所のファイルの一覧（添付の候補と、マネージャーの計画に添える名前）。画面の窓とエンジンの窓から。
#[tauri::command]
async fn workspace_files(window: WebviewWindow, state: State<'_, AppState>, conv_id: String) -> Result<Vec<String>, String> {
    if require_main(&window).is_err() {
        require_host(&window)?;
    }
    let path = workspace_of(&state, &conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
    tauri::async_runtime::spawn_blocking(move || workspace::list_files(&path)).await.map_err(|_| "list_failed".to_string())?
}

/// 計画を立てる席に渡す、ファイルの中身の要点（0.5.6）。エンジンの窓からだけ。
#[tauri::command]
async fn workspace_excerpts(window: WebviewWindow, state: State<'_, AppState>, conv_id: String) -> Result<Vec<workspace::FileExcerpt>, String> {
    require_host(&window)?;
    let path = workspace_of(&state, &conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
    tauri::async_runtime::spawn_blocking(move || workspace::plan_excerpts(&path)).await.map_err(|_| "list_failed".to_string())?
}

/// 0.6.0：作業者が読む、自分の MCP の名前（承認の画面に出す。名前だけ）。エンジンの窓からだけ。
#[tauri::command]
async fn own_mcp(window: WebviewWindow, state: State<'_, AppState>, conv_id: String) -> Result<maic_core::project_config::OwnMcp, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.own_mcp(&conv_id)).await.map_err(|_| "list_failed".to_string())?
}

/// 作業場所のファイルを、添付として写す。
#[tauri::command]
async fn workspace_attach(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, paths: Vec<String>) -> Result<workspace::PickResult, String> {
    require_main(&window)?;
    let path = workspace_of(&state, &conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
    let root = state.host.storage.root().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || workspace::attach_from_workspace(&root, &conv_id, &path, &paths[..paths.len().min(10)])).await.map_err(|_| "attach_failed".to_string())?
}

// ---- コーディングエージェント ----
// 起動は Rust だけが行う。画面とエンジンから渡せるのは「どの作業を、どのエージェントで、どんな指示で」だけ。
// 登録と「使ってよいコマンド」を変えられるのは、画面の窓だけ。実行・取り込み・片付けを頼めるのは、エンジンの窓だけ。

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentsView {
    /// いま探して見つけたもの（場所と版）
    candidates: Vec<agents::AgentInfo>,
    registered: Vec<agents::AgentInfo>,
}

/// PATH と、よくある置き場所から、エージェントを探す（設定画面の「探す」）。
#[tauri::command]
async fn agent_discover(window: WebviewWindow, state: State<'_, AppState>) -> Result<AgentsView, String> {
    require_main(&window)?;
    let found = tauri::async_runtime::spawn_blocking(agents::discover).await.map_err(|_| "agent_discover_failed".to_string())?;
    *state.agent_candidates.lock().unwrap() = found.clone();
    Ok(AgentsView { candidates: found, registered: agents::with_isolation(state.host.agents.lock().unwrap().clone()) })
}

/// 見つけた候補の中から、ユーザーが「使う」を選んだものを登録する。
#[tauri::command]
fn agent_register(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, kind: agents::AgentKind, program: String) -> Result<Vec<agents::AgentInfo>, String> {
    require_main(&window)?;
    let registered = {
        let candidates = state.agent_candidates.lock().unwrap();
        let mut registered = state.host.agents.lock().unwrap();
        agents::register(&mut registered, &candidates, kind, &program)?;
        registered.clone()
    };
    agents::save_registered(state.host.storage.root(), &registered)?;
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(registered)
}

/// 登録を外す（エージェントそのものには触らない）。
#[tauri::command]
fn agent_unregister(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, kind: agents::AgentKind) -> Result<Vec<agents::AgentInfo>, String> {
    require_main(&window)?;
    let registered = {
        let mut registered = state.host.agents.lock().unwrap();
        registered.retain(|a| a.kind != kind);
        registered.clone()
    };
    agents::save_registered(state.host.storage.root(), &registered)?;
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(registered)
}

/// 登録してあるエージェント（どの窓からでも読める）。
#[tauri::command]
fn agent_list(state: State<'_, AppState>) -> Vec<agents::AgentListItem> {
    // 隔離できるかは、読むたびに、いまの環境で調べ直す。0.6.51：API キーで動かすか（従量）も添える
    state.host.agent_list()
}

fn commands_of(state: &AppState, workspace: &std::path::Path) -> agents::WorkspaceCommands {
    state.host.commands_of(workspace)
}

/// その会話の作業場所で、使ってよいコマンド（準備・テスト・エージェントに許すコマンド）。
#[tauri::command]
fn workspace_commands_get(state: State<'_, AppState>, conv_id: String) -> agents::WorkspaceCommands {
    workspace_of(&state, &conv_id).map(|path| commands_of(&state, &path)).unwrap_or_default()
}

/// 使ってよいコマンドを決める。決められるのは、画面の窓だけ。シェルの記号を含むものは、断る。
#[tauri::command]
fn workspace_commands_set(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, commands: agents::WorkspaceCommands) -> Result<agents::WorkspaceCommands, String> {
    require_main(&window)?;
    let path = workspace_of(&state, &conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
    let commands = state.host.set_commands(&path, commands)?;
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(commands)
}

/// 0.6.17：その会話の作業場所の、共有の設定（.multiaichat/workspace.json）の様子
#[tauri::command]
fn workspace_shared_get(state: State<'_, AppState>, conv_id: String) -> Result<maic_core::wsconfig::SharedView, String> {
    state.host.workspace_shared(&conv_id)
}

/// 0.6.17：共有の設定の中身を確かめて OK する（画面の窓からだけ。画面で見た中身の SHA-256 が、いまのものと同じときだけ）
#[tauri::command]
fn workspace_shared_approve(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, hash: String) -> Result<maic_core::wsconfig::SharedView, String> {
    require_main(&window)?;
    let view = state.host.workspace_shared_approve(&conv_id, &hash)?;
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(view)
}

/// 0.6.17：共有の設定を書く（画面の窓からだけ。書いた中身は、そのまま OK にする）
#[tauri::command]
fn workspace_shared_save(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    conv_id: String,
    config: maic_core::wsconfig::SharedConfig,
) -> Result<maic_core::wsconfig::SharedView, String> {
    require_main(&window)?;
    let view = state.host.workspace_shared_save(&conv_id, config)?;
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(view)
}

/// その会話の作業場所に、秘密（名前と値）を登録する。画面の窓からだけ。値は OS の安全な保存領域へ入れ、画面には返さない（名前だけを返す）
#[tauri::command]
fn workspace_secret_set(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, name: String, value: String) -> Result<agents::WorkspaceCommands, String> {
    require_main(&window)?;
    let commands = state.host.workspace_secret_set(&conv_id, &name, maic_core::secret::Secret::new(value))?;
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(commands)
}

/// その会話の作業場所の秘密を、消す（値と名前の両方）。画面の窓からだけ
#[tauri::command]
fn workspace_secret_delete(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, name: String) -> Result<agents::WorkspaceCommands, String> {
    require_main(&window)?;
    let commands = state.host.workspace_secret_delete(&conv_id, &name)?;
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(commands)
}

/// 子プロセスに渡す、この PC の環境変数の一覧（名前と、渡すかどうかだけ。値は読まず、返さない）。画面の窓からだけ
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvView {
    names: Vec<maic_core::envpolicy::EnvName>,
    policy: maic_core::envpolicy::EnvPolicy,
}

fn env_view() -> EnvView {
    let policy = maic_core::envpolicy::current();
    EnvView { names: maic_core::envpolicy::listing(&policy), policy }
}

#[tauri::command]
fn env_names(window: WebviewWindow) -> Result<EnvView, String> {
    require_main(&window)?;
    Ok(env_view())
}

/// 「渡さない」に足した名前と、「渡す」に戻した名前を決める。画面の窓からだけ。各 AI の会社の鍵とログインの名前は、渡すに戻せない
#[tauri::command]
fn env_policy_set(window: WebviewWindow, state: State<'_, AppState>, block: Vec<String>, allow: Vec<String>) -> Result<EnvView, String> {
    require_main(&window)?;
    let policy = maic_core::envpolicy::EnvPolicy { block, allow }.checked()?;
    maic_core::envpolicy::save(state.host.storage.root(), &policy)?;
    maic_core::envpolicy::install(policy);
    Ok(env_view())
}

/// Windows で、Claude Code を WSL2 の中で動かせるか（入っている Linux と、それぞれに足りないもの）。Windows でなければ、空
#[tauri::command]
async fn wsl_status(window: WebviewWindow) -> Result<Vec<maic_core::wsl::Status>, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(maic_core::wsl::statuses).await.map_err(|_| "wsl_failed".to_string())
}

/// 画面に返す、道具の場所（node）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolsView {
    /// ユーザーが指定した node の場所（指定していなければ、無い）
    node_path: Option<String>,
    /// いま、実際に見つかる node の場所（見つからなければ、無い）
    node_found: Option<String>,
    /// Google のエージェントに、このアプリに登録した Google のキーを使わせるか
    google_app_key: bool,
    /// 0.6.30：Antigravity CLI の作業者を、API キーで動かすか（既定は、契約のログイン）
    agy_api_key: bool,
    /// このアプリに登録したキーを渡すエージェント（OpenCode・DeepSeek Harness・Grok Build）
    agent_app_keys: Vec<maic_core::agents::AgentKind>,
    /// 0.6.4（A）：これより大きいファイルは、git に入れない（MB）
    large_file_mb: u64,
}

fn tools_view(state: &AppState) -> ToolsView {
    let dirs = maic_core::os::search_dirs();
    let config = state.config.lock().unwrap();
    ToolsView {
        node_path: config.node_path.clone(),
        node_found: maic_core::os::find_in(&dirs, &maic_core::os::node_names()).map(|p| p.to_string_lossy().into_owned()),
        google_app_key: config.google_agent_key,
        agy_api_key: config.agy_agent_api_key,
        agent_app_keys: config.agent_app_keys.clone(),
        large_file_mb: maic_core::large::limit_mb(),
    }
}

/// 0.6.4（A）：これより大きいファイルを git に入れない、の上限（MB）を決める。画面の窓からだけ
#[tauri::command]
fn tools_set_large_limit(window: WebviewWindow, state: State<'_, AppState>, mb: u64) -> Result<ToolsView, String> {
    require_main(&window)?;
    let mb = maic_core::large::set_limit_mb(mb);
    let config = {
        let mut config = state.config.lock().unwrap();
        config.large_file_mb = Some(mb);
        config.clone()
    };
    state.host.storage.save_config(&config)?;
    Ok(tools_view(&state))
}

/// 0.6.4（A）：git に入れなかった大きいファイルを、作業場所の .gitignore に足す（人がボタンを押したときだけ。画面の窓からだけ）
#[tauri::command]
fn agent_ignore_large(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, paths: Vec<String>) -> Result<Vec<String>, String> {
    require_main(&window)?;
    state.host.agent_ignore_large(&conv_id, &paths)
}

/// OpenCode・DeepSeek Harness・Grok Build に、このアプリに登録したキーを渡すかを決める。画面の窓からだけ。
/// キーそのものは、ここでは読まない（起動するときに、Rust 側で、そのモデルの会社のキーだけを読んで、そのエージェントにだけ渡す）
#[tauri::command]
fn tools_set_agent_app_key(app: AppHandle, window: WebviewWindow, state: State<'_, AppState>, kind: maic_core::agents::AgentKind, enabled: bool) -> Result<ToolsView, String> {
    require_main(&window)?;
    use maic_core::agents::AgentKind;
    if !matches!(kind, AgentKind::Opencode | AgentKind::Deepseek | AgentKind::Grok) {
        return Err("bad_args: kind".into());
    }
    let config = {
        let mut config = state.config.lock().unwrap();
        config.agent_app_keys.retain(|k| *k != kind);
        if enabled {
            config.agent_app_keys.push(kind);
        }
        config.clone()
    };
    state.host.storage.save_config(&config)?;
    *state.host.agent_app_keys.lock().unwrap() = config.agent_app_keys.clone();
    // 0.6.51：作業者の一覧の払い方（定額・従量）が変わるので、読み直してもらう
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(tools_view(&state))
}

/// Google のエージェントに、このアプリに登録した Google のキーを使わせるかを決める。画面の窓からだけ。
/// キーそのものは、ここでは読まない（起動するときに、Rust 側で読んで、そのエージェントにだけ渡す）
#[tauri::command]
fn tools_set_google_key(window: WebviewWindow, state: State<'_, AppState>, enabled: bool) -> Result<ToolsView, String> {
    require_main(&window)?;
    let config = {
        let mut config = state.config.lock().unwrap();
        config.google_agent_key = enabled;
        config.clone()
    };
    state.host.storage.save_config(&config)?;
    state.host.agent_google_app_key.store(enabled, std::sync::atomic::Ordering::SeqCst);
    Ok(tools_view(&state))
}

/// 0.6.30：Antigravity CLI の作業者を、API キーで動かすかを決める（既定は、利用者の契約のログイン）。画面の窓からだけ。
/// ログインの情報は、このアプリは読まない（agy が、自分のログインで動く）
#[tauri::command]
fn tools_set_agy_api_key(app: AppHandle, window: WebviewWindow, state: State<'_, AppState>, enabled: bool) -> Result<ToolsView, String> {
    require_main(&window)?;
    let config = {
        let mut config = state.config.lock().unwrap();
        config.agy_agent_api_key = enabled;
        config.clone()
    };
    state.host.storage.save_config(&config)?;
    state.host.agent_agy_api_key.store(enabled, std::sync::atomic::Ordering::SeqCst);
    // 0.6.51：作業者の一覧の払い方（定額・従量）が変わるので、読み直してもらう
    let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    Ok(tools_view(&state))
}

#[tauri::command]
fn tools_get(state: State<'_, AppState>) -> ToolsView {
    tools_view(&state)
}

/// node の場所を指定する（空にすると、指定を外す）。受け付けるのは、名前が node の、実行できるファイルだけ。画面の窓からだけ
#[tauri::command]
fn tools_set_node(window: WebviewWindow, state: State<'_, AppState>, path: Option<String>) -> Result<ToolsView, String> {
    require_main(&window)?;
    let path = path.map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
    let dirs = match &path {
        Some(path) => vec![maic_core::os::node_dir_of(path)?],
        None => Vec::new(),
    };
    let config = {
        let mut config = state.config.lock().unwrap();
        config.node_path = path;
        config.clone()
    };
    state.host.storage.save_config(&config)?;
    maic_core::os::set_extra_dirs(dirs);
    Ok(tools_view(&state))
}

/// 1つの作業を、登録したエージェントにさせる。途中経過（秘密らしき文字列を伏せた、1行ずつの出力）は on_line に流す。
#[tauri::command]
async fn agent_run(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    conv_id: String,
    request: agents::AgentRequest,
    on_line: Channel<String>,
) -> Result<agents::AgentOutcome, String> {
    require_host(&window)?;
    let host = state.host.clone();
    let versions = |h: &Host| h.agents.lock().unwrap().iter().map(|a| a.version.clone()).collect::<Vec<_>>();
    let before = versions(&host);
    let after_host = host.clone();
    // 最後に、出力の終わりの合図が流れる（コマンドの戻り値は、出力の行より先に画面側へ届くことがあるため）
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        host.agent_run(&conv_id, &request, |line| {
            let _ = on_line.send(line.to_string());
        })
    })
    .await
    .map_err(|_| "agent_failed".to_string())?;
    // 作業の直前に読み直した版が変わっていたら、画面に知らせる（agy は、自分で新しい版に入れ替わる）
    if versions(&after_host) != before {
        let _ = app.emit(EVENT_AGENTS_CHANGED, ());
    }
    outcome
}

/// 契約の CLI の席で、1回の呼び出しをする（読むだけで起動する）。頼めるのは、エンジンの窓だけ
#[tauri::command]
async fn cli_chat(window: WebviewWindow, state: State<'_, AppState>, request: agents::cli_seat::CliChatRequest) -> Result<agents::cli_seat::CliChatOutcome, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.cli_chat(&request)).await.map_err(|_| "cli_failed".to_string())?
}

/// 0.5.5「動かして確かめる」：確認の前に、その作業用のコピーを 127.0.0.1 で動かす（エンジンの窓から。窓は開かない）
#[tauri::command]
async fn check_start(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_id: String) -> Result<maic_core::host::CheckView, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.check_start(&conv_id, &run_id, &task_id)).await.map_err(|_| "check_failed".to_string())?
}

/// 動かして確かめるのを終える（動かしたものを止め、使ったブラウザを閉じる）
#[tauri::command]
async fn check_stop(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<(), String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.check_stop(&id)).await.map_err(|_| "check_failed".to_string())
}

/// 0.5.6：API キーの席が、動かして確かめる呼び出しを始める（見せる道具の定義を返す。合言葉は Rust の中だけ）
#[tauri::command]
async fn check_open(window: WebviewWindow, state: State<'_, AppState>, id: String, request_id: String, label: String) -> Result<Vec<Value>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.check_open(&id, &request_id, &label)).await.map_err(|_| "check_failed".to_string())?
}

/// 0.6.9（C）：API キーのチャットの席が、ふだんの作業で内蔵ブラウザを使う呼び出しを始める（呼ぶのは check_call、終えるのは check_close）
#[tauri::command]
async fn seat_browser_open(window: WebviewWindow, state: State<'_, AppState>, run_id: String, task_id: String, request_id: String, external: bool, sites: Vec<String>) -> Result<Vec<Value>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.seat_browser_open(&run_id, &task_id, &request_id, external, sites)).await.map_err(|_| "check_failed".to_string())?
}

/// API キーの席の、ブラウザの道具の呼び出し（決まりは、契約の CLI の席と同じ中継で守る）
#[tauri::command]
async fn check_call(window: WebviewWindow, state: State<'_, AppState>, request_id: String, name: String, arguments: Value) -> Result<Value, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.check_call(&request_id, &name, arguments)).await.map_err(|_| "check_failed".to_string())?
}

/// API キーの席の、動かして確かめる呼び出しを終える（写しの名前と回数）
#[tauri::command]
fn check_close(window: WebviewWindow, state: State<'_, AppState>, request_id: String) -> Result<maic_core::host::CheckSessionEnd, String> {
    require_host(&window)?;
    Ok(state.host.check_close(&request_id))
}

/// 動かして確かめたときの画面の写し（種類と base64）
#[tauri::command]
fn check_shot(window: WebviewWindow, state: State<'_, AppState>, run_id: String, shot: String) -> Result<Value, String> {
    require_host(&window)?;
    let (mime, base64) = state.host.check_shot(&run_id, &shot)?;
    Ok(serde_json::json!({ "mime": mime, "base64": base64 }))
}

/// 0.6.8（B）：不具合の報告に使う、OS の名前と版（利用者の名前・場所は入れない）。画面からだけ
#[tauri::command]
async fn report_os(window: WebviewWindow) -> Result<String, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(report::os_version).await.map_err(|_| "report_failed".to_string())
}

/// 0.6.7（C）：データの大きさの内訳（アプリの画面の保存場所〈WebView2 のキャッシュなど〉も数える）。画面からだけ
#[tauri::command]
async fn data_size(window: WebviewWindow, state: State<'_, AppState>) -> Result<maic_core::datasize::DataSize, String> {
    require_main(&window)?;
    let root = state.host.storage.root().to_path_buf();
    let webview = window.app_handle().path().app_local_data_dir().ok().map(|d| d.join("EBWebView"));
    tauri::async_runtime::spawn_blocking(move || maic_core::datasize::data_size(&root, webview.as_deref())).await.map_err(|_| "data_size_failed".to_string())
}

/// 0.6.7（C）：days 日より古い実行の記録を数える（消す前に、何がどれだけ消えるかを見せる）
#[tauri::command]
async fn data_old_records(window: WebviewWindow, state: State<'_, AppState>, days: u32) -> Result<maic_core::datasize::OldRecords, String> {
    require_main(&window)?;
    let root = state.host.storage.root().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || maic_core::datasize::old_records(&root, days, std::time::SystemTime::now())).await.map_err(|_| "data_size_failed".to_string())
}

/// 0.6.7（C）：days 日より古い実行の記録を消す（人が押したときだけ。会話・作業ノート・キー・ログインは消さない）
#[tauri::command]
async fn data_delete_old_records(window: WebviewWindow, state: State<'_, AppState>, days: u32) -> Result<maic_core::datasize::OldRecords, String> {
    require_main(&window)?;
    let root = state.host.storage.root().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || maic_core::datasize::delete_old_records(&root, days, std::time::SystemTime::now())).await.map_err(|_| "data_size_failed".to_string())
}

/// 0.5.5：実行中は PC を眠らせない（エンジンの窓から。実行ごとの id）
#[tauri::command]
fn power_hold(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<(), String> {
    require_host(&window)?;
    if !agents::valid_token(&id) {
        return Err(agents::ERR_BAD_ID.into());
    }
    state.awake.hold(&id)
}

#[tauri::command]
fn power_release(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<(), String> {
    require_host(&window)?;
    state.awake.release(&id);
    Ok(())
}

#[tauri::command]
fn cli_stop(window: WebviewWindow, state: State<'_, AppState>, request_id: String) -> Result<(), String> {
    require_host(&window)?;
    state.host.cli_stop(&request_id);
    Ok(())
}

/// 登録してある CLI の、ログインの状態（ログインしているか・契約かキーか、だけ。CLI の出力そのものは、返さない）
#[tauri::command]
async fn cli_status(state: State<'_, AppState>, kind: Option<agents::AgentKind>) -> Result<Vec<agents::cli_seat::CliStatus>, String> {
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.cli_status(kind)).await.map_err(|_| "cli_failed".to_string())
}

/// その CLI のログインのコマンドを、新しいターミナルで開く。画面の窓からだけ
#[tauri::command]
fn cli_login(window: WebviewWindow, state: State<'_, AppState>, kind: agents::AgentKind) -> Result<(), String> {
    require_main(&window)?;
    state.host.cli_login(kind)
}

/// 0.6.58：ログインを前もって確かめられない CLI（GitHub Copilot CLI）が動くかを、1回だけ聞いて確かめる。画面の窓からだけ（人がボタンを押したときだけ）
#[tauri::command]
async fn cli_try(window: WebviewWindow, state: State<'_, AppState>, kind: agents::AgentKind) -> Result<agents::cli_seat::CliTry, String> {
    require_main(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.cli_try(kind)).await.map_err(|_| "cli_failed".to_string())?
}

/// 0.6.41：入っていない CLI を、公式の入れ方で、新しいターミナルで入れる（人がボタンを押したときだけ。動かす1行は、決まった表から）
#[tauri::command]
fn cli_install(window: WebviewWindow, kind: agents::AgentKind) -> Result<(), String> {
    require_main(&window)?;
    agents::cli_seat::open_install_terminal(kind)
}

/// 0.6.41：この PC で使える、公式の入れ方の1行（画面で、押す前に見せる）
#[tauri::command]
fn cli_install_lines(window: WebviewWindow) -> Result<Vec<agents::cli_seat::InstallLine>, String> {
    require_main(&window)?;
    Ok(agents::cli_seat::install_lines())
}

/// 0.6.43：SSH で別の PC のサーバー版につなぐ1行（押す前に見せる。動かすのも、同じ組み立て）
#[tauri::command]
fn ssh_line(window: WebviewWindow, plan: maic_core::ssh::SshPlan) -> Result<String, String> {
    require_main(&window)?;
    maic_core::ssh::command_line(&plan).map_err(str::to_string)
}

/// 0.6.43：新しいターミナルで、SSH を始める（人が1行を確かめたときだけ）
#[tauri::command]
fn ssh_open(window: WebviewWindow, plan: maic_core::ssh::SshPlan) -> Result<(), String> {
    require_main(&window)?;
    maic_core::ssh::open(&plan)
}

/// その実行のエージェントを、全部止める（子プロセスを、その子の子まで終わらせる）。
#[tauri::command]
fn agent_stop(state: State<'_, AppState>, run_id: String) {
    state.host.agent_stop(&run_id);
}

/// その実行の成果を、ユーザーのいまのブランチに取り込む（作業中の変更が残っているか、ぶつかったら、取り込まない）。
#[tauri::command]
async fn agent_integrate(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_ids: Vec<String>) -> Result<agents::IntegrateOutcome, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_integrate(&conv_id, &run_id, &task_ids)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.13：自動で取り込んだもの（before から after まで）を、取り消す（取り込みの分だけを戻すコミットを足す）
#[tauri::command]
async fn agent_revert_integration(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, before: String, after: String) -> Result<agents::RevertOutcome, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_revert_integration(&conv_id, &run_id, &before, &after)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.0（D）：PR 用のブランチを作る（ユーザーのブランチには触らない）。頼めるのは、エンジンの窓だけ
#[tauri::command]
async fn agent_pr_prepare(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_ids: Vec<String>) -> Result<maic_core::pr::PrPrepared, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_pr_prepare(&conv_id, &run_id, &task_ids)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.24：作業場所の origin の、持ち主と名前（Issue の一覧を読むため）。頼めるのは、エンジンの窓だけ
#[tauri::command]
async fn agent_repo(window: WebviewWindow, state: State<'_, AppState>, conv_id: String) -> Result<Option<maic_core::pr::RepoRef>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_repo(&conv_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.0（D）：PR 用のブランチを送る（人が「PR にする」「PR を更新」を押したときだけ、エンジンが頼む）
#[tauri::command]
async fn agent_pr_push(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String) -> Result<(), String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_pr_push(&conv_id, &run_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// 仕上げ：全部の作業を、合わせるための作業用のコピーで合わせる（ユーザーのブランチには、触らない）。頼めるのは、エンジンの窓だけ
#[tauri::command]
async fn agent_integration_build(
    window: WebviewWindow,
    state: State<'_, AppState>,
    conv_id: String,
    run_id: String,
    task_ids: Vec<String>,
    files: Vec<agents::PlaceFile>,
) -> Result<agents::IntegrationBuild, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_integration_build(&conv_id, &run_id, &task_ids, &files)).await.map_err(|_| "agent_failed".to_string())?
}

/// 仕上げ：合わせた結果で、テストを動かす
#[tauri::command]
async fn agent_integration_check(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String) -> Result<agents::IntegrationCheck, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_integration_check(&conv_id, &run_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// 人が、その作業用のコピーの、書き換わった台本を確かめて、秘密を渡すことを OK した
#[tauri::command]
async fn agent_secrets_approve(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_id: String) -> Result<Vec<String>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_secrets_approve(&conv_id, &run_id, &task_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.0（A）：1つの作業だけを止める（「今すぐ割り込む」）。エンジンの窓からだけ
#[tauri::command]
fn agent_stop_task(window: WebviewWindow, state: State<'_, AppState>, run_id: String, task_id: String) -> Result<bool, String> {
    require_host(&window)?;
    Ok(state.host.agent_stop_task(&run_id, &task_id))
}

/// 0.6.0（A）：動いている作業に、人の話しかけを、公式の差し込みで渡す（Claude Code だけ）。エンジンの窓からだけ
#[tauri::command]
fn agent_inject(window: WebviewWindow, state: State<'_, AppState>, run_id: String, task_id: String, text: String) -> Result<(), String> {
    require_host(&window)?;
    state.host.agent_inject(&run_id, &task_id, &text)
}

/// 0.6.0（E）：人が公式のアプリで直した変更を、読み直す。エンジンの窓からだけ
#[tauri::command]
async fn agent_reread(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_id: String) -> Result<agents::RereadOutcome, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_reread(&conv_id, &run_id, &task_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.0（E）：作業用のコピーを、公式のアプリ（VS Code・Claude Code）で開く。画面の窓から
#[tauri::command]
fn open_worktree_in(window: WebviewWindow, state: State<'_, AppState>, run_id: String, task_id: String, app: maic_core::open_in::OpenApp) -> Result<(), String> {
    require_main(&window)?;
    state.host.open_worktree_in(&run_id, &task_id, app)
}

/// その作業用のコピーで、テストをもう一度動かす（人が台本を確かめたあと）
#[tauri::command]
async fn agent_retest(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_id: String) -> Result<Option<agents::TestResult>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_retest(&conv_id, &run_id, &task_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// 仕上げ：ぶつかりを直す作業の、作業用のコピーを用意する
#[tauri::command]
async fn agent_integration_prepare_fix(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, fix_id: String, task_id: String) -> Result<Vec<String>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_integration_prepare_fix(&conv_id, &run_id, &fix_id, &task_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// 仕上げ：合わせた結果に、作業ノートを置く
#[tauri::command]
async fn agent_integration_note(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, text: String) -> Result<(), String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_integration_note(&conv_id, &run_id, &text)).await.map_err(|_| "agent_failed".to_string())?
}

/// 仕上げ：直す作業の結果を、合わせた結果に入れる
#[tauri::command]
async fn agent_integration_merge_fix(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, fix_id: String) -> Result<Vec<String>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_integration_merge_fix(&conv_id, &run_id, &fix_id)).await.map_err(|_| "agent_failed".to_string())?
}

/// その実行の作業用のコピーを片付ける。delete_branches が true なら、ブランチも消す（「捨てる」）。
#[tauri::command]
async fn agent_cleanup(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, delete_branches: bool) -> Result<(), String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_cleanup(&conv_id, &run_id, delete_branches)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.17：巻き戻し。その会話の実行の、残っている作業用のコピーのファイルを、その時刻の状態に戻す。エンジンの窓からだけ
#[tauri::command]
async fn agent_rewind(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_ids: Vec<String>, at: u64) -> Result<Vec<maic_core::host::RewindItem>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_rewind(&conv_id, &run_ids, at)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.17：作業ごとの巻き戻し。エンジンの窓からだけ
#[tauri::command]
async fn agent_rewind_task(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_id: String, seq: u32) -> Result<maic_core::host::RewindItem, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_rewind_task(&conv_id, &run_id, &task_id, seq)).await.map_err(|_| "agent_failed".to_string())?
}

/// 0.6.17：戻すのをやめる。エンジンの窓からだけ
#[tauri::command]
async fn agent_rewind_undo(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, items: Vec<maic_core::host::RewindItem>) -> Result<Vec<maic_core::host::RewindItem>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_rewind_undo(&conv_id, &items)).await.map_err(|_| "agent_failed".to_string())?
}

/// 1つの作業の、作業用のコピーを片付ける（中断した作業を「ブランチのまま残す」「捨てる」）。
#[tauri::command]
async fn agent_cleanup_task(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: String, task_id: String, delete_branch: bool) -> Result<(), String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.agent_cleanup_task(&conv_id, &run_id, &task_id, delete_branch)).await.map_err(|_| "agent_failed".to_string())?
}

/// 作業用のコピーの中の画像を読む（確認する側に、画像として見せるため）。頼めるのは、エンジンの窓だけ
#[tauri::command]
async fn agent_read_image(window: WebviewWindow, state: State<'_, AppState>, run_id: String, task_id: String, path: String, seat: Option<bool>) -> Result<agents::TaskImageFile, String> {
    require_host(&window)?;
    let root = state.host.storage.root().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        // 0.6.10（A）：API キーの席の置き場の中のもの（確認の絵にする）
        if seat == Some(true) {
            agents::read_seat_image(&root, &run_id, &task_id, &path)
        } else {
            agents::read_task_image(&root, &run_id, &task_id, &path)
        }
    })
    .await
    .map_err(|_| "agent_failed".to_string())?
}

/// 0.6.10（A）：API キーのチャットの席の置き場に、ファイルを置き（前の作業の成果物・その席が作った画像）、置き場の成果物の一覧を返す。頼めるのは、エンジンの窓だけ
#[tauri::command]
async fn seat_files(
    window: WebviewWindow,
    state: State<'_, AppState>,
    conv_id: String,
    run_id: String,
    task_id: String,
    files: Vec<agents::PlaceFile>,
    prepared: bool,
) -> Result<Vec<agents::SeatFile>, String> {
    require_host(&window)?;
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.seat_files(&conv_id, &run_id, &task_id, &files, prepared)).await.map_err(|_| "agent_failed".to_string())?
}

/// 取っておいた差分（what = "diff"）か、エージェントの全部の出力（what = "log"）を読む。
#[tauri::command]
async fn agent_view(state: State<'_, AppState>, run_id: String, task_id: String, what: String) -> Result<String, String> {
    agents::read_view(state.host.storage.root(), &run_id, &task_id, &what)
}

// ---- 開く（作ったものを、この PC の中だけで動かす。頼めるのは、エンジンの窓だけ） ----

const PLAY_PREFIX: &str = "play-";

/// 開いたものの窓を出す（もう出ていれば、前に出す）。見てよいのは、その番号の、この PC の中の住所だけ
fn open_play_window(app: &AppHandle, id: &str, url: &str) -> Result<(), String> {
    let label = format!("{PLAY_PREFIX}{id}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let parsed: tauri::Url = url.parse().map_err(|_| "play_bad_url".to_string())?;
    let (host, port) = (parsed.host_str().map(str::to_string), parsed.port());
    if parsed.scheme() != "http" || !matches!(host.as_deref(), Some("127.0.0.1" | "[::1]")) {
        return Err("play_bad_url".into());
    }
    fit_on_screen(WebviewWindowBuilder::new(app, &label, WebviewUrl::External(parsed)))
        .title(format!("開いたもの — {}", app::DISPLAY_NAME))
        .inner_size(1100.0, 800.0)
        .min_inner_size(320.0, 240.0)
        // ほかの場所へは、動かさない（この PC の中の、同じ番号だけ）
        .on_navigation(move |u| u.scheme() == "http" && u.host_str() == host.as_deref() && u.port() == port)
        .build()
        .map(|_| ())
        .map_err(|e| format!("play_window: {e}"))
}

/// 開き方：window＝アプリの別の窓／browser＝既定のブラウザ／none＝開かない（あとで「開く」で）
fn show_play(app: &AppHandle, view: &maic_core::play::PlayView, how: &str) -> Result<(), String> {
    let Some(url) = view.url.as_deref() else { return Ok(()) };
    match how {
        "window" => open_play_window(app, &view.id, url),
        "browser" => app.opener().open_url(url, None::<&str>).map_err(|_| "open_failed".to_string()),
        _ => Ok(()),
    }
}

#[tauri::command]
async fn play_start(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, run_id: String, task_id: String, open: String) -> Result<maic_core::play::PlayView, String> {
    require_host(&window)?;
    let host = state.host.clone();
    let view = tauri::async_runtime::spawn_blocking(move || host.play_start(&conv_id, &run_id, &task_id)).await.map_err(|_| "play_failed".to_string())??;
    show_play(&app, &view, &open)?;
    Ok(view)
}

#[tauri::command]
fn play_open(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, id: String, how: String) -> Result<(), String> {
    require_host(&window)?;
    let view = state.host.plays.status(&id).filter(|v| v.running).ok_or("play_not_running")?;
    state.host.plays.touch(&id);
    show_play(&app, &view, &how)
}

#[tauri::command]
async fn play_stop(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    require_host(&window)?;
    if let Some(w) = app.get_webview_window(&format!("{PLAY_PREFIX}{id}")) {
        let _ = w.destroy();
    }
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || host.plays.stop(&id)).await.map_err(|_| "play_failed".to_string())
}

#[tauri::command]
fn play_status(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<Option<maic_core::play::PlayView>, String> {
    require_host(&window)?;
    Ok(state.host.plays.status(&id))
}

/// 0.6.15：言葉で「開く」：その会話の作業場所（取り込んだあとのもの）を動かして、開く。エンジンの窓から
#[tauri::command]
async fn play_start_workspace(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, base_run: Option<String>, open: String) -> Result<maic_core::play::PlayView, String> {
    require_host(&window)?;
    let host = state.host.clone();
    let view = tauri::async_runtime::spawn_blocking(move || host.play_start_workspace(&conv_id, base_run.as_deref())).await.map_err(|_| "play_failed".to_string())??;
    show_play(&app, &view, &open)?;
    Ok(view)
}

/// 0.6.15：作業場所の、書き換わった台本を、人が確かめた。エンジンの窓から
#[tauri::command]
fn workspace_secrets_approve(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, base_run: String) -> Result<Vec<String>, String> {
    require_host(&window)?;
    state.host.workspace_secrets_approve(&conv_id, &base_run)
}

/// 0.6.15：言葉で「フォルダを開く」「VS Code で開く」。開けるのは、その会話の作業場所か、その会話の実行の作業用のコピーだけ。
/// 返すのは、開いた場所（チャットの1行に出す）。エンジンの窓から
#[tauri::command]
fn chat_open_in(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, run_id: Option<String>, task_id: Option<String>, how: String) -> Result<String, String> {
    require_host(&window)?;
    let dir = state.host.chat_open_dir(&conv_id, run_id.as_deref().zip(task_id.as_deref()))?;
    match how.as_str() {
        "folder" => app.opener().open_path(dir.to_string_lossy().into_owned(), None::<&str>).map_err(|_| "open_failed".to_string())?,
        "vscode" => maic_core::open_in::open_in(maic_core::open_in::OpenApp::Vscode, &dir)?,
        _ => return Err("open_failed".into()),
    }
    Ok(dir.to_string_lossy().into_owned())
}

/// 0.6.16：言葉で「開いて」：その場所の中身の見立て（Web のものか・既定のアプリで開けるファイル）。エンジンの窓から
#[tauri::command]
fn chat_open_probe(window: WebviewWindow, state: State<'_, AppState>, conv_id: String, run_id: Option<String>, task_id: Option<String>) -> Result<maic_core::open_file::Probe, String> {
    require_host(&window)?;
    state.host.chat_open_probe(&conv_id, run_id.as_deref().zip(task_id.as_deref()))
}

/// 0.6.16：言葉で「開いて」：1つのファイルを、この PC の既定のアプリで開く。開けるのは、その会話の作業場所か、
/// その会話の実行の作業用のコピーの中の、決まった種類のファイルだけ（プログラムや .html は開かない）。返すのは、開いた場所。エンジンの窓から
#[tauri::command]
fn chat_open_file(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, run_id: Option<String>, task_id: Option<String>, path: String) -> Result<String, String> {
    require_host(&window)?;
    let file = state.host.chat_open_file(&conv_id, run_id.as_deref().zip(task_id.as_deref()), &path)?;
    app.opener().open_path(file.to_string_lossy().into_owned(), None::<&str>).map_err(|_| "open_failed".to_string())?;
    Ok(file.to_string_lossy().into_owned())
}

// ---- 0.6.17：ターミナル（人のためのもの） ----
// 開くのは、画面の窓（ボタン）か、エンジンの窓（チャットの「ターミナル開いて」）。読む・打つ・止める・閉じる・会話に貼るは、画面の窓からだけ。
// スマホ・サーバー・中継からは使えない（このコマンドは、team の許す一覧に入れない）。AI には出力を見せない。

const EVENT_TERMINALS_CHANGED: &str = "terminals-changed";

fn require_main_or_host(window: &WebviewWindow) -> Result<(), String> {
    require_main(window).or_else(|_| require_host(window))
}

#[tauri::command]
fn terminal_open(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, conv_id: String, run_id: Option<String>, task_id: Option<String>) -> Result<maic_core::terminal::TermView, String> {
    require_main_or_host(&window)?;
    let view = state.host.terminal_open(&conv_id, run_id.as_deref().zip(task_id.as_deref()))?;
    let _ = app.emit(EVENT_TERMINALS_CHANGED, serde_json::json!({ "convId": conv_id, "focus": view.id }));
    Ok(view)
}

/// 0.6.35：人が、作業者（Claude Code・Codex CLI）の会話を、アプリの中のターミナルで、対話のまま引き継ぐ。
/// 開くのは、エンジンの窓（作業者を止めたあと）と画面の窓（「ターミナルを開き直す」）だけ
#[tauri::command]
fn terminal_handover(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    conv_id: String,
    run_id: String,
    task_id: String,
    kind: agents::AgentKind,
    session: Option<String>,
) -> Result<maic_core::terminal::TermView, String> {
    require_main_or_host(&window)?;
    let view = state.host.terminal_handover(&conv_id, &run_id, &task_id, kind, session.as_deref())?;
    let _ = app.emit(EVENT_TERMINALS_CHANGED, serde_json::json!({ "convId": conv_id, "focus": view.id }));
    Ok(view)
}

#[tauri::command]
fn terminal_list(window: WebviewWindow, state: State<'_, AppState>, conv_id: String) -> Result<Vec<maic_core::terminal::TermView>, String> {
    // 0.6.18：エンジンの窓も、数を確かめるために読む（一覧だけ。出力は読まない）
    require_main_or_host(&window)?;
    Ok(state.host.terminals.list(&conv_id))
}

#[tauri::command]
fn terminal_read(window: WebviewWindow, state: State<'_, AppState>, id: String, from: u64) -> Result<maic_core::terminal::TermOutput, String> {
    require_main(&window)?;
    state.host.terminals.read(&id, from)
}

/// 0.6.18：打った文字を、そのまま疑似端末に送る（Enter・Ctrl+C・矢印なども、画面の xterm.js が作った形のまま）
#[tauri::command]
fn terminal_write(window: WebviewWindow, state: State<'_, AppState>, id: String, data: String) -> Result<(), String> {
    require_main(&window)?;
    state.host.terminals.write(&id, &data)
}

/// 0.6.18：窓の大きさ（列・行）を、中で動いているもの（vim など）に伝える
#[tauri::command]
fn terminal_resize(window: WebviewWindow, state: State<'_, AppState>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    require_main(&window)?;
    state.host.terminals.resize(&id, cols, rows)
}

#[tauri::command]
fn terminal_interrupt(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<maic_core::terminal::TermView, String> {
    require_main(&window)?;
    state.host.terminals.interrupt(&id)
}

#[tauri::command]
fn terminal_close(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    require_main(&window)?;
    state.host.terminals.close(&id)?;
    let _ = app.emit(EVENT_TERMINALS_CHANGED, serde_json::json!({}));
    Ok(())
}

/// 「会話に貼る」：選んだ部分（0.6.18：画面が、選んだ部分か、画面に出ている最後の部分を渡す。無ければ、覚えている出力の最後の 50 行）を、
/// 色などの指示を外し、秘密らしき文字を伏せて返す（画面が入力欄に入れる。送るのは人）
#[tauri::command]
fn terminal_paste(window: WebviewWindow, state: State<'_, AppState>, id: String, selected: Option<String>) -> Result<String, String> {
    require_main(&window)?;
    state.host.terminals.paste_text(&id, selected.as_deref(), 50)
}

#[tauri::command]
fn terminal_shell_get(window: WebviewWindow, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    require_main(&window)?;
    Ok(serde_json::json!({ "shell": state.host.terminal_shell(), "shells": maic_core::terminal::shells(), "loadProfile": state.host.terminal_load_profile() }))
}

#[tauri::command]
fn terminal_shell_set(window: WebviewWindow, state: State<'_, AppState>, shell: String) -> Result<(), String> {
    require_main(&window)?;
    state.host.set_terminal_shell(&shell)
}

/// 0.6.19：シェルの自分用の設定（プロファイル・.bashrc など）を読むか。次に開くターミナルから効く
#[tauri::command]
fn terminal_profile_set(window: WebviewWindow, state: State<'_, AppState>, load: bool) -> Result<(), String> {
    require_main(&window)?;
    state.host.set_terminal_load_profile(load)
}

/// 0.6.15：中継の「言葉で開く」の道具に、コアが答える。エンジンの窓から
#[tauri::command]
fn open_tool_answer(window: WebviewWindow, bridge: State<'_, Arc<open_chat::OpenBridge>>, req_id: String, content: String, is_error: bool) -> Result<(), String> {
    require_host(&window)?;
    bridge.answer(&req_id, content.chars().take(4000).collect(), is_error);
    Ok(())
}

/// 0.6.40：ほかの AI から操作する MCP の道具に、コアが答える。エンジンの窓から
#[tauri::command]
fn control_answer(window: WebviewWindow, control: State<'_, control::ControlState>, req_id: String, content: String, is_error: bool) -> Result<(), String> {
    require_host(&window)?;
    control.bridge.answer(&req_id, content.chars().take(200_000).collect(), is_error);
    Ok(())
}

/// 0.6.40：ほかの AI から操作する MCP の様子（合言葉そのものは入れない）。画面の窓から
#[tauri::command]
fn control_status(window: WebviewWindow, control: State<'_, control::ControlState>) -> Result<control::ControlView, String> {
    require_main(&window)?;
    Ok(control.view())
}

/// 0.6.40：入れる・切る・番号を変える。画面の窓から
#[tauri::command]
fn control_set(window: WebviewWindow, control: State<'_, control::ControlState>, enabled: bool, port: u16) -> Result<control::ControlView, String> {
    require_main(&window)?;
    control.set(enabled, port)
}

/// 0.6.40：写すボタン（URL と合言葉。画面は、表示せずにクリップボードに写すだけ）。画面の窓から
#[tauri::command]
fn control_connect_info(window: WebviewWindow, control: State<'_, control::ControlState>) -> Result<control::ConnectInfo, String> {
    require_main(&window)?;
    control.connect_info()
}

/// 0.6.40：合言葉を作り直す。画面の窓から
#[tauri::command]
fn control_reset_token(window: WebviewWindow, control: State<'_, control::ControlState>) -> Result<control::ControlView, String> {
    require_main(&window)?;
    control.reset_token()
}

/// 動かせないもの（Godot・Unity など）のために、作業用のコピーのフォルダを開く。画面の窓から
#[tauri::command]
fn play_folder(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, run_id: String, task_id: String) -> Result<(), String> {
    require_main(&window)?;
    let dir = state.host.play_folder(&run_id, &task_id)?;
    app.opener().open_path(dir.to_string_lossy().into_owned(), None::<&str>).map_err(|_| "open_failed".to_string())
}

/// 開いた窓が前に出ていれば、使っている合図にする。しばらく何もしていないものは止めて、窓を閉じる
fn watch_plays(app: &AppHandle) {
    let state = app.state::<AppState>();
    for id in state.host.plays.running_ids() {
        if app.get_webview_window(&format!("{PLAY_PREFIX}{id}")).and_then(|w| w.is_focused().ok()).unwrap_or(false) {
            state.host.plays.touch(&id);
        }
    }
    for id in state.host.plays.stop_idle(maic_core::play::IDLE_LIMIT) {
        if let Some(w) = app.get_webview_window(&format!("{PLAY_PREFIX}{id}")) {
            let _ = w.destroy();
        }
    }
}

// ---- 記憶のメモ（PC の中の Markdown。読み書きするのは、エンジンの窓だけ） ----

#[tauri::command]
async fn memory_list(window: WebviewWindow, state: State<'_, AppState>) -> Result<Vec<String>, String> {
    require_host(&window)?;
    Ok(state.host.storage.list_notes())
}

#[tauri::command]
async fn memory_load(window: WebviewWindow, state: State<'_, AppState>, name: String) -> Result<String, String> {
    require_host(&window)?;
    state.host.storage.load_note(&name)
}

#[tauri::command]
async fn memory_save(window: WebviewWindow, state: State<'_, AppState>, name: String, text: String) -> Result<(), String> {
    require_host(&window)?;
    state.host.storage.save_note(&name, &text)
}

#[tauri::command]
async fn memory_delete(window: WebviewWindow, state: State<'_, AppState>, name: String) -> Result<(), String> {
    require_host(&window)?;
    state.host.storage.delete_note(&name)
}

/// 記憶のメモのフォルダを、OS のファイルの画面で開く（人が、メモを開いて直せるように）
#[tauri::command]
async fn memory_open_folder(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.host.storage.notes_dir();
    std::fs::create_dir_all(&dir).map_err(|_| "open_failed".to_string())?;
    app.opener().open_path(dir.to_string_lossy().into_owned(), None::<&str>).map_err(|_| "open_failed".to_string())
}

#[tauri::command]
async fn storage_save_settings(window: WebviewWindow, state: State<'_, AppState>, settings: Value) -> Result<(), String> {
    require_host(&window)?;
    state.host.storage.save_settings(&settings)
}

#[tauri::command]
async fn storage_load_blob(window: WebviewWindow, state: State<'_, AppState>, name: String) -> Result<Value, String> {
    require_host(&window)?;
    state.host.storage.load_blob(&name)
}

#[tauri::command]
async fn storage_save_blob(window: WebviewWindow, state: State<'_, AppState>, name: String, value: Value) -> Result<(), String> {
    require_host(&window)?;
    state.host.storage.save_blob(&name, &value)
}

// ---- PC にサインインしたら、裏で起動する（0.6.65） ----

/// OS への登録の窓口。名前はアプリの名前（インストールした版と同じ登録を指す）。起動のときに --autostart を付ける。
/// Windows は、使っている人だけ（HKCU の Run）に、場所を引用符で囲んで登録する（空白を含む場所でも、正しく起動する）
fn autolaunch(app: &AppHandle) -> Result<auto_launch::AutoLaunch, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let path = format!("\"{}\"", exe.display());
    #[cfg(not(windows))]
    let path = exe.display().to_string();
    #[cfg(target_os = "linux")]
    let path = app.env().appimage.and_then(|p| p.to_str().map(str::to_string)).unwrap_or(path);
    let mut builder = auto_launch::AutoLaunchBuilder::new();
    builder.set_app_name(&app.package_info().name).set_app_path(&path).set_args(&[AUTOSTART_ARG]);
    #[cfg(windows)]
    builder.set_windows_enable_mode(auto_launch::WindowsEnableMode::CurrentUser);
    #[cfg(target_os = "macos")]
    builder.set_macos_launch_mode(auto_launch::MacOSLaunchMode::LaunchAgent);
    builder.build().map_err(|e| e.to_string())
}

/// 0.6.65：PC にサインインしたら、裏で起動するか（OS に登録してあるか）。画面の窓からだけ受け付ける。
#[tauri::command]
fn autostart_get(window: WebviewWindow, app: AppHandle) -> Result<bool, String> {
    require_main(&window)?;
    autolaunch(&app)?.is_enabled().map_err(|e| e.to_string())
}

/// 0.6.65：サインインで起動する・しないを、OS に登録する・外す。登録したあとの状態を返す
#[tauri::command]
fn autostart_set(window: WebviewWindow, app: AppHandle, on: bool) -> Result<bool, String> {
    require_main(&window)?;
    let auto = autolaunch(&app)?;
    if on { auto.enable() } else { auto.disable() }.map_err(|e| e.to_string())?;
    auto.is_enabled().map_err(|e| e.to_string())
}

// ---- アプリ本体の更新 ----

/// 更新の配布元が設定されているか（仮の値のままなら false。画面は、確認しにいかない）。
#[tauri::command]
fn update_configured(app: AppHandle) -> bool {
    update::endpoints_configured(app.config().plugins.0.get("updater"), update::ALLOW_LOCAL_ENDPOINTS)
}

/// 新しい版があるかを確かめる。画面の窓からだけ受け付ける。
#[tauri::command]
async fn update_check(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>) -> Result<Option<update::UpdateInfo>, String> {
    require_main(&window)?;
    update::check(&app, &state.update).await
}

/// 見つけてある更新を適用して、起動し直す。画面の窓からだけ受け付ける。
#[tauri::command]
async fn update_install(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, on_event: Channel<update::InstallEvent>) -> Result<(), String> {
    require_main(&window)?;
    update::install(&state.update, |event| {
        let _ = on_event.send(event);
    })
    .await?;
    // 入れ替えが済んだら、新しい版で起動し直す（Windows では、インストーラーを起動した時点でアプリが終わっている）
    app.restart()
}

// ---- 画面とエンジンのあいだの、コマンドとイベントの受け渡し ----
// 将来、スマホの画面をつなぐときも、ここが受け渡しの場所になる。

/// コマンドを、エンジンの窓に渡す（この PC の画面からも、つないできたスマホからも、ここを通る）
pub(crate) fn dispatch_command(app: &AppHandle, command: Value) {
    let state = app.state::<AppState>();
    if state.core_ready.load(Ordering::SeqCst) {
        let _ = app.emit_to(HOST, EVENT_CORE_COMMAND, command);
    } else {
        // エンジンの窓の準備ができるまで、ためておく
        state.pending_commands.lock().unwrap().push(command);
    }
}

/// 画面からのコマンドを、エンジンの窓に渡す。
#[tauri::command]
fn core_dispatch(app: AppHandle, command: Value) {
    dispatch_command(&app, command);
}

/// エンジンの窓が、コマンドを受け取れるようになった。
#[tauri::command]
fn core_ready(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    require_host(&window)?;
    state.core_ready.store(true, Ordering::SeqCst);
    for command in state.pending_commands.lock().unwrap().drain(..) {
        let _ = app.emit_to(HOST, EVENT_CORE_COMMAND, command);
    }
    Ok(())
}

/// エンジンが出したイベントを、すべての画面に配る。
#[tauri::command]
fn core_publish(window: WebviewWindow, app: AppHandle, event: Value) -> Result<(), String> {
    require_host(&window)?;
    // つないでいるスマホにも、同じイベントを配る（暗号化された通り道で）
    if let Some(remote) = app.try_state::<remote::RemoteState>() {
        remote.publish(&event);
    }
    let _ = app.emit(EVENT_CORE_EVENT, event);
    Ok(())
}

// ---- 窓とトレイ ----

/// 0.6.6（B）：窓の WebView2 に、メモリの使い方の目安を伝える（公式の MemoryUsageTargetLevel。low は、見えない・しまった窓だけ）。
/// 目安なので、動きは変わらない（使わない画像の控えなどを手放す）。古い WebView2 で使えなければ、何もしない
#[cfg(windows)]
fn set_memory_low(window: &tauri::WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL};
    use windows::core::Interface;
    let _ = window.with_webview(move |webview| unsafe {
        if let Ok(core) = webview.controller().CoreWebView2() {
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19.SetMemoryUsageTargetLevel(if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL });
            }
        }
    });
}

#[cfg(not(windows))]
fn set_memory_low(_window: &tauri::WebviewWindow, _low: bool) {}

/// 0.6.22：画面のふちと窓のあいだに空ける分（論理の大きさ）
pub(crate) const FIT_MARGIN: f64 = 32.0;

/// 0.6.22：新しく開く窓を、画面の使える広さ（タスクバーを除く）に収め、真ん中に置く。
/// 決まりの大きさ（高さ 860 など）は、小さい画面や、文字を大きくしている PC（125%・150%）では、下がはみ出して切れるため。
/// 収まるときは、決まりの大きさのまま。
pub(crate) fn fit_on_screen<'a, R: tauri::Runtime, M: Manager<R>>(builder: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    builder.center().prevent_overflow_with_margin(tauri::LogicalSize::new(FIT_MARGIN, FIT_MARGIN))
}

/// 画面の窓を前に出す。閉じてあれば、作り直す（エンジンは動いたままなので、途中経過が見える）。
fn open_main(app: &AppHandle) {
    // 0.6.20：引き継ぎに失敗して止めるところ（準備をしていないので、画面を出さない）
    if MIGRATION_FAILED.load(Ordering::SeqCst) {
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let _ = fit_on_screen(WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into())).title(app::DISPLAY_NAME).inner_size(1280.0, 860.0).min_inner_size(360.0, 480.0)).build();
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", format!("{} を開く", app::DISPLAY_NAME), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "終了（実行中の作業も止まります）", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main-tray")
        .tooltip(app::DISPLAY_NAME)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => open_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                open_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// 0.6.0（B）：アプリのコマンドの入口。内蔵ブラウザの窓と、開いた窓（外のページ・作ったものを開く窓）からは、どのコマンドも呼ばせない
/// （その窓のページが、アプリの中身を読んだり、動かしたりできないように。プラグインのコマンドは、窓ごとの許可で、もともと呼べない）
fn guarded<F>(handler: F) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static
where
    F: Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        let label = invoke.message.webview_ref().label().to_string();
        if !command_window_allowed(&label) {
            invoke.resolver.reject(ERR_NOT_ALLOWED);
            return true;
        }
        handler(invoke)
    }
}

/// コマンドを呼んでよい窓か（内蔵ブラウザ・開いた窓は、だめ）
fn command_window_allowed(label: &str) -> bool {
    !browser::is_browser_label(label) && !label.starts_with(PLAY_PREFIX)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// WebView2（Windows で、画面を出している部品）の動きを、外から変えられる環境変数。
/// - ADDITIONAL_BROWSER_ARGUMENTS：起動オプションを足せる。「--remote-debugging-port」を足すと、画面を外から操作できる口が開く
///   （会話を読む・席を変える・送信する、ができる。API キーは、画面には無いので、読めない）
/// - BROWSER_EXECUTABLE_FOLDER：WebView2 の本体を、別の場所のものに差し替えられる
/// - USER_DATA_FOLDER：画面の側のデータの置き場所を、差し替えられる
/// - RELEASE_CHANNEL_PREFERENCE：WebView2 の本体を、試しの版（Canary など）に差し替えられる
/// - WEBKIT_INSPECTOR_SERVER / WEBKIT_INSPECTOR_HTTP_SERVER：Linux の画面の部品（WebKitGTK）で、同じように、外から調べる口を開く
///
/// 0.6.52：main.rs（窓を作る前に、配る版で消す）も、この一覧を使う（前は、2つの一覧が少しずつ違っていた）
pub const WEBVIEW_ENV_OVERRIDES: [&str; 6] = [
    "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
    "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
    "WEBVIEW2_USER_DATA_FOLDER",
    "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
    "WEBKIT_INSPECTOR_SERVER",
    "WEBKIT_INSPECTOR_HTTP_SERVER",
];

/// 上の環境変数を、このプロセスから外す（画面を作る前に呼ぶ。外したものの名前を返す）
fn scrub_webview_env() -> Vec<&'static str> {
    let mut removed = Vec::new();
    for name in WEBVIEW_ENV_OVERRIDES {
        if std::env::var_os(name).is_some() {
            std::env::remove_var(name);
            removed.push(name);
        }
    }
    removed
}

/// 0.6.1（D）：起動の速さの控え。プロセスが始まった時刻（run の最初）
static STARTED: OnceLock<std::time::Instant> = OnceLock::new();
/// 控えのファイル（このアプリのデータの置き場所。外には送らない）と、残す数
const STARTUP_FILE: &str = "startup-times.json";
const STARTUP_KEEP: usize = 20;
static STARTUP_RECORDED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 画面が使えるようになったら、画面から1回呼ぶ：プロセスの開始からの時間（ミリ秒）を控えて、返す。
/// 配る版でも、デバッグの口を開けずに、起動の速さを測れるようにするため（中身は、時刻と時間だけ）
/// 0.6.20：前の版のデータの引き継ぎ（前と新しいの置き場所。前の版のデータが置けない環境では None）
struct Migration(Option<maic_core::migrate::Places>);

/// 0.6.20：引き継ぎに失敗して、止めるところか
static MIGRATION_FAILED: AtomicBool = AtomicBool::new(false);

/// 引き継ぎに失敗したときに出す文（日本語と英語。言葉の設定は、画面の保存場所にあり、まだ読めないため）
fn migration_failed_text(reason: &str, places: &maic_core::migrate::Places) -> String {
    let (ja, en) = if reason.starts_with(maic_core::migrate::ERR_NEW_NOT_EMPTY) {
        (
            format!(
                "新しい置き場所（{}）に、引き継いだ印の無いデータがあります。上書きしないように止めました。そのフォルダを別の場所へ動かしてから、もう一度起動してください。",
                places.new_data.display()
            ),
            "The new data folder already has data without the carry-over mark. To avoid overwriting it, the app stopped. Move that folder elsewhere, then start the app again.".to_string(),
        )
    } else {
        (
            "前の版（マルチAIチャット）が動いていれば、止めてから、もう一度起動してください。直らないときは、この文を添えて知らせてください。".to_string(),
            "If the previous version (MultiAIChat) is running, quit it, then start the app again. If it keeps failing, report this message.".to_string(),
        )
    };
    format!(
        "前の版のデータを、新しい置き場所に引き継げませんでした。前のデータ（{}）には触っていません。\n{ja}\n\n理由：{reason}\n\nCould not carry over the data of the previous version. The previous data was not touched. {en}",
        places.old_data.display()
    )
}

/// 0.6.20：引き継ぎの様子（設定の「このアプリについて」と、1回だけの知らせ）
#[tauri::command]
fn migration_status(window: WebviewWindow, migration: State<'_, Migration>) -> Result<maic_core::migrate::Status, String> {
    require_main(&window)?;
    Ok(migration.0.as_ref().map(maic_core::migrate::status).unwrap_or_default())
}

/// 0.6.20：「引き継ぎました」を知らせた
#[tauri::command]
fn migration_seen(window: WebviewWindow, migration: State<'_, Migration>) -> Result<maic_core::migrate::Status, String> {
    require_main(&window)?;
    let places = migration.0.as_ref().ok_or(maic_core::migrate::ERR_NOT_MIGRATED)?;
    maic_core::migrate::mark_notified(places)
}

/// 0.6.20：前のデータの大きさ（バイト）
#[tauri::command]
async fn migration_previous_size(window: WebviewWindow, migration: State<'_, Migration>) -> Result<u64, String> {
    require_main(&window)?;
    let Some(places) = migration.0.clone() else { return Ok(0) };
    tauri::async_runtime::spawn_blocking(move || maic_core::migrate::previous_size(&places)).await.map_err(|_| "data_size_failed".to_string())
}

/// 0.6.20：前のデータを消す（人が設定で決めたとき。前の置き場所のフォルダと、前の保存先のキー）
#[tauri::command]
async fn migration_delete_previous(window: WebviewWindow, migration: State<'_, Migration>) -> Result<maic_core::migrate::Status, String> {
    require_main(&window)?;
    let places = migration.0.clone().ok_or(maic_core::migrate::ERR_NOT_MIGRATED)?;
    tauri::async_runtime::spawn_blocking(move || maic_core::migrate::delete_previous(&places, &maic_core::migrate::OsKeys)).await.map_err(|_| "migrate_failed".to_string())?
}

#[tauri::command]
fn startup_ready(app: AppHandle, window: WebviewWindow) -> Result<u64, String> {
    require_main(&window)?;
    let ms = STARTED.get().map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
    // 控えるのは、プロセスごとに最初の1回だけ（画面を読み直したときの呼び出しは、起動の時間ではない）
    if STARTUP_RECORDED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Ok(ms);
    }
    let dir = app.path().app_data_dir().map_err(|e| format!("startup_ready: {e}"))?;
    let path = dir.join(STARTUP_FILE);
    let mut list: Vec<Value> = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    list.push(serde_json::json!({ "at": at, "ms": ms, "release": !cfg!(debug_assertions) }));
    let keep = &list[list.len().saturating_sub(STARTUP_KEEP)..];
    std::fs::create_dir_all(&dir).map_err(|e| format!("startup_ready: {e}"))?;
    std::fs::write(&path, serde_json::to_vec_pretty(keep).unwrap_or_default()).map_err(|e| format!("startup_ready: {e}"))?;
    Ok(ms)
}

pub fn run() {
    STARTED.get_or_init(std::time::Instant::now);
    // 配る版では、WebView2 の動きを外から変える環境変数を、受け付けない（画面を外から操作する口を、開けさせない）。
    // 開発のときの版（npm run app:dev）では、そのまま通す（画面の調査に使えるように）
    if !cfg!(debug_assertions) {
        scrub_webview_env();
    }
    tauri::Builder::default()
        // 二重に起動したら、新しく立ち上げずに、動いているほうの画面を前に出す
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| open_main(app)))
        .plugin(tauri_plugin_opener::init())
        // アプリ本体の更新。配布元と公開鍵は tauri.conf.json の plugins.updater に書く
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // 0.6.20：前の版（識別子 com.multiaichat.desktop）のデータを、窓を作る前に引き継ぐ（画面の WebView の保存場所も写すため、
            // 窓は tauri.conf.json で create: false にして、この最後で作る）。失敗したら、前のデータには触らずに、理由を出して止める
            let places = maic_core::migrate::Places::from_new(app.path().app_data_dir()?, app.path().app_local_data_dir()?);
            if let Some(places) = &places {
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
                if let Err(reason) = maic_core::migrate::run(places, &maic_core::migrate::OsKeys, app::IDENTIFIER, app::VERSION, now) {
                    MIGRATION_FAILED.store(true, Ordering::SeqCst);
                    let handle = app.handle().clone();
                    app.dialog()
                        .message(migration_failed_text(&reason, places))
                        .title(format!("{}：前の版のデータを引き継げませんでした", app::DISPLAY_NAME))
                        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
                        .show(move |_| handle.exit(1));
                    return Ok(());
                }
            }
            app.manage(Migration(places));
            let storage = Storage::new(app.path().app_data_dir()?);
            let config = storage.load_config();
            // 設定で指定した node の場所を、探す場所に足す（もう無くなっていたら、足さない）
            if let Some(dir) = config.node_path.as_deref().and_then(|p| maic_core::os::node_dir_of(p).ok()) {
                maic_core::os::set_extra_dirs(vec![dir]);
            }
            // 前回、アプリが落ちたときに残ったエージェントのプロセスがあれば、ここで止める
            agents::sweep_leftovers(storage.root());
            // 0.6.45：自分で足した接続先を、キーの金庫を開ける前に読む（そのキーも読むため）
            maic_core::custom_providers::set_current(&maic_core::custom_providers::load(&app.path().app_data_dir()?));
            let vault = KeyVault::new(Box::new(OsStore::default()));
            // 「起動時に本人確認」がオフなら、すぐにキーを使える状態にする。
            // オンなら、画面で本人確認が通るまで閉じたままにする（保存領域からも読まない）
            if !config.require_auth {
                vault.unlock();
            }
            drop(storage);
            let data_dir = app.path().app_data_dir()?;
            let mcp_hub = mcp::create(app.handle(), data_dir.clone());
            let host = Arc::new(Host::new(data_dir, vault));
            host.agent_google_app_key.store(config.google_agent_key, std::sync::atomic::Ordering::SeqCst);
            host.agent_agy_api_key.store(config.agy_agent_api_key, std::sync::atomic::Ordering::SeqCst);
            if let Some(mb) = config.large_file_mb {
                maic_core::large::set_limit_mb(mb);
            }
            *host.agent_app_keys.lock().unwrap() = config.agent_app_keys.clone();
            // エージェントの作業者に MCP を渡す中継（127.0.0.1 だけ。待ち受けは、最初に許可を出したときに始める）
            let _ = host.mcp_relay.set(maic_core::mcp::relay::Relay::new(Arc::new(maic_core::mcp::relay::HubBackend::new(mcp_hub.clone(), tauri::async_runtime::handle().inner().clone()))));
            // 0.6.0（B）：内蔵ブラウザ（データは、アプリ専用の置き場所）。0.6.59：持ち主の「内蔵ブラウザ許可いらんやろ使うのに」から、
            // いつも使えるようにした（「使う」のチェックを無くした）。AI の作業者が使うのは、これまでどおり、計画で許したときだけ。
            // 設定の builtin_browser は、前の版の設定を読めるように残す（読まない）
            let browser_hub = maic_core::browser::BrowserHub::new(Some(app.path().app_data_dir()?));
            browser_hub.set_enabled(true);
            // 0.6.65：保管したログイン（パスワードは OS の安全な保存場所。設定のファイルには、サイトと名前だけ）
            browser_hub.set_vault(maic_core::vault::Vault::new(Some(app.path().app_data_dir()?), Arc::new(maic_core::keys::OsStore::default())));
            if cfg!(windows) {
                let profile = app.path().app_data_dir()?.join("browser-profile");
                browser_hub.set_driver(Arc::new(browser::TauriBrowser::new(app.handle(), profile, &browser_hub)));
                // 0.6.1（A）：AI のタブの送信を人に聞くとき：画面に知らせ、新しく聞いたときだけ、スマホにも「承認待ち」を知らせる（中身は入れない）
                let handle = app.handle().clone();
                browser_hub.set_on_change(Arc::new(move |asked| {
                    let _ = handle.emit_to(MAIN, EVENT_BROWSER_CHANGED, ());
                    if asked {
                        if let Some(remote) = handle.try_state::<remote::RemoteState>() {
                            remote.notify("approval");
                        }
                    }
                }));
            }
            if let Some(relay) = host.mcp_relay.get() {
                relay.set_browser(browser_hub.clone());
                // 0.6.9（A）：アプリの生成の道具（画像・3D・音楽・動画）を、承認した作業の作業者にも渡す
                relay.set_gen(host.gen_backend(tauri::async_runtime::handle().inner().clone()));
            }
            // 0.6.15：言葉で開く・止める（中継の道具の呼び出しを、コアに渡して、答えを待つ）
            let open_bridge = Arc::new(open_chat::OpenBridge::new(app.handle().clone()));
            if let Some(relay) = host.mcp_relay.get() {
                relay.set_open(open_bridge.clone());
            }
            app.manage(open_bridge);
            // 0.6.40：ほかの AI から操作する MCP（既定は切ってある。入れてあれば、この PC の中だけで待ち受ける）
            app.manage(control::ControlState::new(app.handle(), host.data_root()));
            app.manage(AppState {
                browser: browser_hub,
                host,
                config: Mutex::new(config),
                core_ready: AtomicBool::new(false),
                pending_commands: Mutex::new(Vec::new()),
                has_tray: AtomicBool::new(false),
                auth_supported: OnceLock::new(),
                update: update::UpdateState::default(),
                agent_candidates: Mutex::new(Vec::new()),
                mcp: mcp_hub.clone(),
                awake: awake::Awake::default(),
            });
            // オンにしてある MCP のサーバーを、うしろでつなぐ
            mcp::start(mcp_hub);
            // 画面を閉じてトレイに残っているあいだも、決まった間隔で更新を確認する
            // （起動した直後の確認は、画面の窓が行う。配布元が仮の値のままなら、確認しない）
            if update::endpoints_configured(app.config().plugins.0.get("updater"), update::ALLOW_LOCAL_ENDPOINTS) {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(update::CHECK_INTERVAL).await;
                        update::background_check(&handle, &handle.state::<AppState>().update, MAIN).await;
                    }
                });
            }
            // つなぎ方：この PC から自分のサーバーにつなぐ・この PC にスマホをつなぐ。鍵を用意できなければ、この機能だけを使えなくする
            match remote::RemoteState::new(app.handle(), app.state::<AppState>().host.clone()) {
                Ok(remote) => {
                    app.manage(remote);
                    app.state::<remote::RemoteState>().start_relay();
                }
                Err(e) => eprintln!("つなぎ方の準備に失敗しました：{e}"),
            }
            // 開いたもの：しばらく何もしていないものを止める
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                        watch_plays(&handle);
                    }
                });
            }
            let has_tray = build_tray(app.handle()).is_ok();
            app.state::<AppState>().has_tray.store(has_tray, Ordering::SeqCst);
            // 0.6.20：窓（エンジン・画面）は、引き継ぎと準備が終わってから作る
            // 0.6.65：サインインで起動したときは、画面の窓を作らない（トレイから開く）。トレイが出せないときは、戻る手段が無いので作る
            let hidden = has_tray && std::env::args().any(|a| a == AUTOSTART_ARG);
            for config in app.config().app.windows.iter().filter(|w| !w.create && !(hidden && w.label == MAIN)) {
                let builder = WebviewWindowBuilder::from_config(app.handle(), config)?;
                // 0.6.22：画面の窓は、画面に収める（エンジンの窓は見えないので、そのまま）
                let builder = if config.label == MAIN { fit_on_screen(builder) } else { builder };
                builder.build()?;
            }
            // 0.6.6（B）：エンジンの窓は、人に見えない。WebView2 に「メモリは少なめでよい」と伝える
            if let Some(host) = app.get_webview_window(HOST) {
                set_memory_low(&host, true);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                // エンジンの窓は閉じさせない（閉じると実行が止まるため）
                WindowEvent::CloseRequested { api, .. } if window.label() == HOST => api.prevent_close(),
                // 画面の窓を閉じても、アプリはトレイに残って実行を続ける。
                // トレイを出せない環境では、戻る手段が無いので、アプリごと終える
                WindowEvent::Destroyed if window.label() == MAIN && !app.state::<AppState>().has_tray.load(Ordering::SeqCst) => app.exit(0),
                // 開いた窓を閉じたら、動かしているものも止める
                WindowEvent::Destroyed if browser::is_browser_label(window.label()) => app.state::<AppState>().browser.closed(window.label()),
                WindowEvent::Destroyed => {
                    if let Some(id) = window.label().strip_prefix(PLAY_PREFIX) {
                        let host = app.state::<AppState>().host.clone();
                        let id = id.to_string();
                        std::thread::spawn(move || host.plays.stop_because(&id, Some("closed")));
                    }
                }
                // 0.6.6（B）：画面の窓をしまっている（最小化）あいだは、メモリを少なめに。戻したら、ふつうに戻す
                WindowEvent::Resized(_) if window.label() == MAIN => {
                    if let Some(main) = app.get_webview_window(MAIN) {
                        set_memory_low(&main, main.is_minimized().unwrap_or(false));
                    }
                }
                WindowEvent::Focused(true) => {
                    if let Some(id) = window.label().strip_prefix(PLAY_PREFIX) {
                        app.state::<AppState>().host.plays.touch(id);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(guarded(tauri::generate_handler![
            startup_ready,
            migration_status,
            migration_seen,
            migration_previous_size,
            migration_delete_previous,
            browser::browser_status,
            browser::browser_set_enabled,
            browser::browser_open,
            browser::browser_tab,
            browser::browser_pick,
            browser::browser_tile,
            browser::browser_forget,
            browser::browser_send,
            browser::browser_send_background,
            browser::vault_get,
            browser::vault_add_login,
            browser::vault_remove_login,
            browser::vault_add_mailbox,
            browser::vault_remove_mailbox,
            browser::vault_test_mailbox,
            browser::vault_watch_mail,
            relay_fetch,
            relay_cancel,
            gen_run,
            key_status,
            key_set,
            key_delete,
            custom_provider_add,
            custom_provider_remove,
            auth_unlock,
            auth_set_required,
            open_page,
            open_link,
            open_search_suggestion,
            storage_load,
            storage_save_conversation,
            storage_delete_conversation,
            storage_save_settings,
            storage_load_blob,
            storage_save_blob,
            memory_list,
            memory_load,
            memory_save,
            memory_delete,
            memory_open_folder,
            attach_pick,
            export_save,
            attach_discard,
            attach_load,
            image_store,
            workspace_pick,
            workspace_clear,
            workspace_get,
            workspace_files,
            workspace_excerpts,
            own_mcp,
            workspace_attach,
            agent_discover,
            agent_register,
            agent_unregister,
            agent_list,
            workspace_commands_get,
            workspace_commands_set,
            workspace_shared_get,
            agent_rewind,
            agent_rewind_undo,
            agent_rewind_task,
            terminal_open,
            terminal_handover,
            terminal_list,
            terminal_read,
            terminal_write,
            terminal_resize,
            terminal_interrupt,
            terminal_close,
            terminal_paste,
            terminal_shell_get,
            terminal_shell_set,
            terminal_profile_set,
            workspace_shared_approve,
            workspace_shared_save,
            workspace_secret_set,
            workspace_secret_delete,
            env_names,
            env_policy_set,
            wsl_status,
            tools_get,
            tools_set_node,
            tools_set_google_key,
            tools_set_agy_api_key,
            tools_set_large_limit,
            agent_ignore_large,
            tools_set_agent_app_key,
            agent_run,
            cli_chat,
            cli_stop,
            power_hold,
            power_release,
            check_start,
            check_stop,
            check_shot,
            data_size,
            report_os,
            data_old_records,
            data_delete_old_records,
            check_open,
            seat_browser_open,
            seat_files,
            check_call,
            check_close,
            cli_status,
            cli_login,
            cli_try,
            agent_stop,
            agent_integrate,
            agent_revert_integration,
            agent_pr_prepare,
            agent_pr_push,
            agent_repo,
            agent_integration_build,
            agent_integration_check,
            agent_secrets_approve,
            agent_retest,
            agent_reread,
            agent_stop_task,
            agent_inject,
            open_worktree_in,
            agent_integration_prepare_fix,
            agent_integration_merge_fix,
            agent_integration_note,
            agent_cleanup,
            agent_cleanup_task,
            agent_view,
            agent_read_image,
            play_start,
            play_open,
            play_stop,
            play_status,
            play_folder,
            play_start_workspace,
            workspace_secrets_approve,
            chat_open_in,
            chat_open_probe,
            chat_open_file,
            open_tool_answer,
            control_answer,
            cli_install,
            cli_install_lines,
            ssh_line,
            ssh_open,
            control_status,
            control_set,
            control_connect_info,
            control_reset_token,
            update_configured,
            update_check,
            autostart_get,
            autostart_set,
            update_install,
            remote::remote_profiles,
            remote::remote_pair,
            remote::remote_forget,
            remote::remote_open,
            remote::remote_close,
            remote::remote_send,
            remote::host_status,
            remote::host_pairing_open,
            remote::host_pairing_close,
            remote::host_device_revoke,
            core_dispatch,
            core_ready,
            core_publish,
            mcp::mcp_list,
            mcp::mcp_add,
            mcp::mcp_remove,
            mcp::mcp_set_enabled,
            mcp::mcp_set_tool,
            mcp::mcp_set_read_only,
            mcp::mcp_connect,
            mcp::mcp_login,
            mcp::mcp_logout,
            mcp::mcp_call,
            mcp::mcp_pick_folder,
        ]))
        .build(tauri::generate_context!())
        .expect("アプリの起動に失敗しました")
        .run(|app, event| {
            // アプリを終えるときは、動いているエージェントを、子の子まで止める
            if let tauri::RunEvent::Exit = event {
                app.state::<AppState>().host.running.stop_all();
                // 開くために動かしているものも、止める
                app.state::<AppState>().host.plays.stop_all();
                // 0.6.17：ターミナルで動いているものも、子の子まで止める
                app.state::<AppState>().host.terminals.stop_all();
                // 起こした MCP のサーバーも、止める
                mcp::shutdown(app);
                // 眠らせない頼みも、戻す
                app.state::<AppState>().awake.release_all();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_and_play_windows_cannot_call_app_commands() {
        assert!(command_window_allowed(MAIN) && command_window_allowed(HOST));
        // 0.6.11：人のタブの子の窓（ログインの窓など）も、アプリのコマンドを呼べない
        let popup = browser::popup_label("human-1", 1);
        for label in ["ai-r1-t1", "human-1", "play-abc", popup.as_str()] {
            assert!(!command_window_allowed(label), "{label}");
        }
    }

    #[test]
    fn webview_env_overrides_are_scrubbed() {
        // 環境変数は、プロセスの全体で1つなので、このテストの中だけで、入れて、外す
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--remote-debugging-port=9333");
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", "C:/somewhere");
        let removed = scrub_webview_env();
        assert!(removed.contains(&"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") && removed.contains(&"WEBVIEW2_USER_DATA_FOLDER"));
        for name in WEBVIEW_ENV_OVERRIDES {
            assert!(std::env::var_os(name).is_none(), "{name} が残っている");
        }
        // もう無ければ、何もしない
        assert!(scrub_webview_env().is_empty());
    }
}
