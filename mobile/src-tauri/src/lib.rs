//! スマホ版（Tauri のモバイル版）の Rust 側。遠隔操作の画面だけ。
//!
//! ここにあるのは、つなぐ相手（PC のアプリ、または自分のサーバー）への、暗号化された通り道だけ（`maic-link`。デスクトップ版・サーバー版と同じ部品）。
//! - エンジンは、入っていない。中継（各社 API への通信）も、キーの保存も、エージェントの起動も、ここには無い
//! - **API キーは、このスマホには置かない。** この通り道を、キーが通ることも無い
//! - このスマホの鍵（つなぐ相手に、この端末だと分かってもらうための鍵）は、アプリのデータ用のフォルダ（ほかのアプリからは読めない場所）に置く
//! - 買う・契約する操作は、ここには無い

use maic_link::client::{Manager as LinkManager, Profile, Status};
use maic_link::noise::load_or_create_keypair;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

const EVENT_REMOTE_MESSAGE: &str = "remote:message";
const EVENT_REMOTE_STATUS: &str = "remote:status";

/// つなぎ先の控えと、いまのつながり
struct MobileState {
    manager: LinkManager,
}

/// この端末の種類（つなぐ相手の、端末の一覧に出る。スマホへの通知を、どの端末に送るかにも使う）
fn platform() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else {
        "desktop"
    }
}

/// つなぎ先の一覧
#[tauri::command]
fn remote_profiles(state: State<'_, MobileState>) -> Vec<Profile> {
    state.manager.profiles()
}

/// 組み合わせる：つなぐ相手が出したコード（QR コードの中身）で、このスマホを覚えてもらう
#[tauri::command]
async fn remote_pair(state: State<'_, MobileState>, code: String, name: String) -> Result<Profile, String> {
    state.manager.pair(&code, &name, platform()).await
}

/// つなぎ先を、忘れる
#[tauri::command]
fn remote_forget(state: State<'_, MobileState>, id: String) -> Result<Vec<Profile>, String> {
    state.manager.forget(&id)
}

/// つなぐ。切れたら、つなぎ直す
#[tauri::command]
async fn remote_open(app: AppHandle, state: State<'_, MobileState>, id: String) -> Result<(), String> {
    let (messages, statuses) = (app.clone(), app.clone());
    state.manager.open(
        &id,
        move |message| {
            let _ = messages.emit(EVENT_REMOTE_MESSAGE, message);
        },
        move |status: Status| {
            let _ = statuses.emit(EVENT_REMOTE_STATUS, status);
        },
    )
}

#[tauri::command]
fn remote_close(state: State<'_, MobileState>) {
    state.manager.close();
}

/// つないでいる相手へ、メッセージを送る（コマンドや、頼みごと）。つながっていなければ、false
#[tauri::command]
fn remote_send(state: State<'_, MobileState>, message: Value) -> bool {
    state.manager.send(message)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());
    // QR コードの読み取りと、通知は、スマホでだけ使う
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init()).plugin(tauri_plugin_notifications::init());
    builder
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            // このスマホの鍵。無ければ、作る（持ち主だけが読めるファイル。アプリのデータ用のフォルダは、ほかのアプリからは読めない）
            let keys = load_or_create_keypair(&data.join("device.key")).map_err(std::io::Error::other)?;
            app.manage(MobileState { manager: LinkManager::new(data, keys) });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![remote_profiles, remote_pair, remote_forget, remote_open, remote_close, remote_send])
        .run(tauri::generate_context!())
        .expect("アプリの起動に失敗しました");
}
