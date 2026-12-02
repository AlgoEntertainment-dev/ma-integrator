//! ライセンスの、デスクトップ版の入口。中身は `maic_core::license`（サーバー版と同じ部品）。
//!
//! - 受け付けるのは、画面の窓からだけ
//! - ライセンスの番号は、Rust 側でだけ読み書きする。画面には、末尾4文字と、プランの状態だけを返す
//! - 支払い・契約の管理のページは、ライセンスのサーバーが返した https の宛先だけを、既定のブラウザで開く

use std::sync::Arc;
use std::time::Duration;

use maic_core::license::{Licensing, Plan};
use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::AppState;

fn licensing(app: &AppHandle) -> Arc<Licensing> {
    app.state::<AppState>().license.clone()
}

/// 起動のときと、そのあと6時間おきに、札を取り直す時期かを見る（取り直すのは、1日に1回）
pub fn start_refresh(app: &AppHandle) {
    let license = licensing(app);
    tauri::async_runtime::spawn(async move {
        loop {
            license.refresh_if_due().await;
            tokio::time::sleep(Duration::from_secs(6 * 60 * 60)).await;
        }
    });
}

#[tauri::command]
pub fn license_status(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    crate::require_main(&window)?;
    Ok(licensing(&app).status())
}

/// 番号を入れて、この PC を登録する
#[tauri::command]
pub async fn license_activate(window: WebviewWindow, app: AppHandle, key: String) -> Result<Value, String> {
    crate::require_main(&window)?;
    let license = licensing(&app);
    license.activate(&key).await?;
    Ok(license.status())
}

/// 2週間の試用を始める
#[tauri::command]
pub async fn license_trial(window: WebviewWindow, app: AppHandle, email: String) -> Result<Value, String> {
    crate::require_main(&window)?;
    let license = licensing(&app);
    license.trial(&email).await?;
    Ok(license.status())
}

/// いますぐ、札を取り直す
#[tauri::command]
pub async fn license_refresh(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    crate::require_main(&window)?;
    let license = licensing(&app);
    license.refresh().await?;
    Ok(license.status())
}

/// 購入：支払いのページを、既定のブラウザで開く
#[tauri::command]
pub async fn license_checkout(window: WebviewWindow, app: AppHandle, plan: String, seats: Option<u32>, email: Option<String>) -> Result<Value, String> {
    crate::require_main(&window)?;
    let plan = match plan.as_str() {
        "dev" => Plan::Dev,
        "team" => Plan::Team,
        _ => return Err(maic_core::license::ERR_BAD_INPUT.into()),
    };
    let license = licensing(&app);
    let url = license.checkout(plan, seats.unwrap_or(1), email.as_deref()).await?;
    app.opener().open_url(url, None::<&str>).map_err(|_| "open_failed".to_string())?;
    Ok(license.status())
}

/// 購入のあと：支払いが済んでいれば、番号を受け取って登録する。まだなら、状態だけを返す
#[tauri::command]
pub async fn license_claim(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    crate::require_main(&window)?;
    let license = licensing(&app);
    license.claim().await?;
    Ok(license.status())
}

/// 購入を、途中でやめる（控えを捨てる）
#[tauri::command]
pub fn license_cancel_checkout(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    crate::require_main(&window)?;
    let license = licensing(&app);
    license.cancel_checkout();
    Ok(license.status())
}

/// 契約の管理のページ（解約・支払い方法・領収書）を、既定のブラウザで開く
#[tauri::command]
pub async fn license_portal(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    crate::require_main(&window)?;
    let url = licensing(&app).portal().await?;
    app.opener().open_url(url, None::<&str>).map_err(|_| "open_failed".to_string())
}

/// この PC の登録を外して、番号を、この PC から消す
#[tauri::command]
pub async fn license_deactivate(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    crate::require_main(&window)?;
    let license = licensing(&app);
    license.deactivate().await?;
    Ok(license.status())
}

/// プランと値段の一覧
#[tauri::command]
pub async fn license_plans(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    crate::require_main(&window)?;
    licensing(&app).plans().await
}
