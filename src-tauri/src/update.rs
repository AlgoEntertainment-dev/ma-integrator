//! アプリ本体の更新（tauri-plugin-updater）。
//!
//! 更新の確認・ダウンロード・署名の検証・入れ替えは、プラグインが行う。ここで受け持つのは、
//! - 「更新の配布元が、もう設定されているか」の確認（仮の値のままなら、確認しにいかない）
//! - 画面を閉じてトレイに残っているあいだも、定期的に確認すること（見つけたら、画面へ知らせるか、OS の通知を出す）
//! - 画面の窓からの「確認」と「適用」の受け口
//! - 失敗の理由を、画面で「原因」と「次にすること」に直せる分類にすること
//!
//! 更新の確認と適用は、画面の窓からだけ受け付ける（コマンドとイベントの取り決めには入れていない。
//! 将来の遠隔の経路から、PC のアプリを入れ替えられないようにするため）。

use std::sync::Mutex;
use std::time::Duration;

use reqwest::Url;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::{Error, Update, UpdaterExt};

/// 起動中に更新を確認する間隔
pub const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// 新しい版を見つけたことを、画面の窓へ知らせるイベント
pub const EVENT_AVAILABLE: &str = "update:available";

/// 更新の配布元が設定されているか。
/// 配布元が1つも無い、`https` でない、仮の値（`.invalid` で終わるホスト）が混ざっている、のどれかなら false。
/// allow_local が true のとき（開発ビルドだけ）は、手元のサーバー（http://127.0.0.1）も配布元として扱う（動作確認のため）。
pub fn endpoints_configured(updater: Option<&Value>, allow_local: bool) -> bool {
    let Some(endpoints) = updater.and_then(|u| u.get("endpoints")).and_then(Value::as_array) else {
        return false;
    };
    !endpoints.is_empty()
        && endpoints.iter().all(|endpoint| {
            endpoint.as_str().and_then(|text| Url::parse(text).ok()).is_some_and(|url| {
                let host = url.host_str().unwrap_or_default();
                match url.scheme() {
                    "https" => !host.is_empty() && !host.ends_with(".invalid") && host != "invalid",
                    "http" => allow_local && host == "127.0.0.1",
                    _ => false,
                }
            })
        })
}

/// このビルドで、手元のサーバーを配布元として扱ってよいか（開発ビルドだけ）
pub const ALLOW_LOCAL_ENDPOINTS: bool = cfg!(debug_assertions);

/// 画面に渡す、新しい版の情報
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    /// 更新内容（リリースノート）
    pub notes: String,
    pub date: Option<String>,
}

/// 適用の進み具合
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "event", content = "data")]
pub enum InstallEvent {
    Progress {
        downloaded: u64,
        total: Option<u64>,
    },
    /// ダウンロードと署名の検証が済んだ（このあと、入れ替えて起動し直す）
    Downloaded,
}

/// 見つけた更新と、OS の通知を出した版の記録
#[derive(Default)]
pub struct UpdateState {
    found: Mutex<Option<Update>>,
    notified: Mutex<Option<String>>,
}

// ---- 失敗の理由 ----

pub const ERR_DOWNLOAD: &str = "update_download";
pub const ERR_SIGNATURE: &str = "update_signature";
pub const ERR_INSTALL: &str = "update_install";
pub const ERR_OTHER: &str = "update_failed";

/// 失敗の理由を、画面の対応表（src/app/errors.ts）にある分類にする。
pub fn error_code(error: &Error) -> &'static str {
    match error {
        // 配布元につながらない、ファイルが無い、この PC 向けの版が載っていない
        Error::Reqwest(_) | Error::Network(_) | Error::ReleaseNotFound | Error::TargetNotFound(_) | Error::TargetsNotFound(_) => ERR_DOWNLOAD,
        // 署名を検証できない（配布元のファイルが壊れているか、書き換えられている）
        Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) | Error::SignedVersionMismatch { .. } | Error::MissingSignedVersion => ERR_SIGNATURE,
        // ダウンロードはできたが、入れ替えられない（書き込めない、空きが無い、インストーラーが失敗した）
        Error::Io(_)
        | Error::TempDirNotOnSameMountPoint
        | Error::PreviousAppNotRestored(_)
        | Error::BinaryNotFoundInArchive
        | Error::TempDirNotFound
        | Error::FailedToDetermineExtractPath
        | Error::AuthenticationFailed
        | Error::DebInstallFailed
        | Error::PackageInstallFailed
        | Error::InvalidUpdaterFormat => ERR_INSTALL,
        #[cfg(windows)]
        Error::Extract(_) => ERR_INSTALL,
        _ => ERR_OTHER,
    }
}

/// 画面に返す文面：`分類: 元の文面`
pub fn describe(error: &Error) -> String {
    format!("{}: {error}", error_code(error))
}

// ---- 確認と適用 ----

fn info_of(update: &Update) -> UpdateInfo {
    UpdateInfo { version: update.version.clone(), notes: update.body.clone().unwrap_or_default(), date: update.date.map(|date| date.to_string()) }
}

/// 新しい版があるかを確かめる。見つけたものは、適用のために覚えておく。
pub async fn check(app: &AppHandle, state: &UpdateState) -> Result<Option<UpdateInfo>, String> {
    let updater = app.updater().map_err(|e| describe(&e))?;
    let update = match updater.check().await {
        Ok(update) => update,
        // お知らせのファイルに、この OS 向けの版が無い（たとえば、Windows だけの版を出したとき）。エラーではなく、「更新なし」として扱う
        Err(Error::TargetNotFound(_)) => None,
        Err(e) => return Err(describe(&e)),
    };
    let info = update.as_ref().map(info_of);
    *state.found.lock().unwrap() = update;
    Ok(info)
}

/// 見つけてある更新を、ダウンロードして（署名を検証して）入れ替える。
/// Windows では、インストーラーを起動したところでアプリが終わる。ほかの OS では、戻ってきたら呼び出し側が起動し直す。
pub async fn install(state: &UpdateState, mut on_event: impl FnMut(InstallEvent)) -> Result<(), String> {
    let update = state.found.lock().unwrap().clone().ok_or_else(|| format!("{ERR_OTHER}: no update found"))?;
    let mut downloaded = 0u64;
    let mut finished = false;
    let result = update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk as u64;
                on_event(InstallEvent::Progress { downloaded, total });
            },
            || finished = true,
        )
        .await;
    if finished {
        on_event(InstallEvent::Downloaded);
    }
    result.map_err(|e| describe(&e))
}

// ---- 画面を閉じているあいだの確認と、OS の通知 ----

/// OS の通知を出すか：画面が見えていない（閉じてトレイに残っている、最小化している）ときに、版ごとに1回だけ。
/// 画面が見えているときは、画面の上のお知らせで足りる。
pub fn should_notify(version: &str, notified: &mut Option<String>, window_visible: bool) -> bool {
    if window_visible || notified.as_deref() == Some(version) {
        return false;
    }
    *notified = Some(version.to_string());
    true
}

pub const NOTIFICATION_TITLE: &str = maic_core::app::DISPLAY_NAME;

pub fn notification_body(version: &str) -> String {
    format!("新しい版（{version}）があります。トレイのアイコンから画面を開くと、更新できます。")
}

/// 定期の確認を1回行う。見つけたら、画面の窓へ知らせ、画面が見えていなければ OS の通知を出す。
pub async fn background_check(app: &AppHandle, state: &UpdateState, main_label: &str) {
    let Ok(Some(info)) = check(app, state).await else {
        // 失敗は、ここでは知らせない（次の定期の確認で、また試す。画面からの確認は、理由を表示する）
        return;
    };
    let window = app.get_webview_window(main_label);
    let visible = window.as_ref().is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
    if window.is_some() {
        let _ = app.emit_to(main_label, EVENT_AVAILABLE, &info);
    }
    let notify = should_notify(&info.version, &mut state.notified.lock().unwrap(), visible);
    if notify {
        let _ = app.notification().builder().title(NOTIFICATION_TITLE).body(notification_body(&info.version)).show();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn placeholder_or_missing_endpoints_count_as_not_configured() {
        assert!(!endpoints_configured(None, false));
        assert!(!endpoints_configured(Some(&json!({})), false));
        assert!(!endpoints_configured(Some(&json!({ "endpoints": [] })), false));
        assert!(!endpoints_configured(Some(&json!({ "endpoints": ["https://example.invalid/multiaichat/latest.json"] })), false));
        assert!(!endpoints_configured(Some(&json!({ "endpoints": ["http://example.com/latest.json"] })), false));
        assert!(!endpoints_configured(Some(&json!({ "endpoints": ["not a url"] })), false));
        assert!(!endpoints_configured(Some(&json!({ "endpoints": ["https://example.com/latest.json", "https://example.invalid/latest.json"] })), false));
    }

    #[test]
    fn a_local_server_counts_only_in_development_builds() {
        let local = json!({ "endpoints": ["http://127.0.0.1:8787/latest.json"] });
        assert!(!endpoints_configured(Some(&local), false));
        assert!(endpoints_configured(Some(&local), true));
        // 開発ビルドでも、手元でない http の宛先と、仮の値は、配布元として扱わない
        assert!(!endpoints_configured(Some(&json!({ "endpoints": ["http://example.com/latest.json"] })), true));
        assert!(!endpoints_configured(Some(&json!({ "endpoints": ["https://example.invalid/latest.json"] })), true));
    }

    #[test]
    fn real_https_endpoints_count_as_configured() {
        assert!(endpoints_configured(Some(&json!({ "endpoints": ["https://example.com/multiaichat/latest.json"] })), false));
        assert!(endpoints_configured(Some(&json!({ "endpoints": ["https://a.example.com/latest.json", "https://b.example.com/latest.json"] })), false));
    }

    #[test]
    fn the_shipped_config_says_whether_updates_are_set_up() {
        // リポジトリの設定が読めること（仮の値のあいだは false、配布元を書いたら true になる）
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = config.get("plugins").and_then(|p| p.get("updater"));
        assert!(updater.is_some());
        assert!(updater.unwrap().get("pubkey").and_then(Value::as_str).is_some_and(|key| !key.is_empty()));
        let _ = endpoints_configured(updater, false);
    }

    #[test]
    fn failures_are_sorted_into_the_classes_the_screen_explains() {
        assert_eq!(error_code(&Error::Network("404".into())), ERR_DOWNLOAD);
        assert_eq!(error_code(&Error::ReleaseNotFound), ERR_DOWNLOAD);
        assert_eq!(error_code(&Error::TargetNotFound("windows-x86_64".into())), ERR_DOWNLOAD);
        assert_eq!(error_code(&Error::SignatureUtf8("x".into())), ERR_SIGNATURE);
        assert_eq!(error_code(&Error::MissingSignedVersion), ERR_SIGNATURE);
        assert_eq!(error_code(&Error::SignedVersionMismatch { signed: "1.0.0".into(), announced: "9.9.9".into() }), ERR_SIGNATURE);
        assert_eq!(error_code(&Error::Io(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"))), ERR_INSTALL);
        assert_eq!(error_code(&Error::TempDirNotFound), ERR_INSTALL);
        assert_eq!(error_code(&Error::InvalidUpdaterFormat), ERR_INSTALL);
        assert_eq!(error_code(&Error::EmptyEndpoints), ERR_OTHER);
        assert_eq!(error_code(&Error::InsecureTransportProtocol), ERR_OTHER);
        // 画面に返す文面は「分類: 元の文面」
        assert_eq!(describe(&Error::Network("HTTP 404".into())), "update_download: `HTTP 404`");
    }

    #[test]
    fn the_os_notification_is_shown_once_per_version_and_only_while_the_window_is_hidden() {
        let mut notified = None;
        // 画面が見えているあいだは、通知しない（画面の上のお知らせで足りる）
        assert!(!should_notify("0.3.0", &mut notified, true));
        assert_eq!(notified, None);
        // 画面を閉じてトレイに残っているあいだに見つけたら、通知する。同じ版では、2回目は出さない
        assert!(should_notify("0.3.0", &mut notified, false));
        assert!(!should_notify("0.3.0", &mut notified, false));
        // さらに新しい版が出たら、もう一度通知する
        assert!(should_notify("0.4.0", &mut notified, false));
        assert!(notification_body("0.4.0").contains("0.4.0"));
    }

    #[test]
    fn the_events_sent_to_the_screen_have_the_agreed_shape() {
        let info = UpdateInfo { version: "0.3.0".into(), notes: "直したこと".into(), date: None };
        assert_eq!(serde_json::to_value(&info).unwrap(), json!({ "version": "0.3.0", "notes": "直したこと", "date": null }));
        assert_eq!(serde_json::to_value(InstallEvent::Progress { downloaded: 10, total: Some(100) }).unwrap(), json!({ "event": "progress", "data": { "downloaded": 10, "total": 100 } }));
        assert_eq!(serde_json::to_value(InstallEvent::Downloaded).unwrap(), json!({ "event": "downloaded" }));
    }
}
