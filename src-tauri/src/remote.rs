//! つなぎ方の、デスクトップ版での使い方。2つある。
//!
//! 1. **この PC の画面から、自分のサーバーのエンジンにつなぐ**（`remote_*` のコマンド）。
//!    つなぎ先の控え（公開鍵と宛先）は、アプリのデータ用のフォルダに置く。この PC の鍵は、OS の安全な保存領域に置く
//! 2. **この PC のエンジンに、スマホをつなぐ**（`host_*` のコマンド）。
//!    スマホは、運営の中継を通ってくる（この PC の側に、入口は開けない。この PC から、中継につなぎに行く）。
//!    中身は、スマホとこの PC のあいだで暗号化されていて、中継は読めない
//!
//! どちらのコマンドも、画面の窓からだけ受け付ける。API キーは、どちらの経路も通らない。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use maic_core::host::Host;
use maic_core::{app, keys, remote_ops};
use maic_link::client::{Manager as LinkManager, Profile, Status};
use maic_link::devices::{qr_svg, Device, Devices, PAIRING_TTL};
use maic_link::noise::{fingerprint, Keypair};
use maic_link::session::{Backend, BoxFuture, Hub};
use maic_link::transport::{self, Notice, RelayEngine};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{broadcast, mpsc};

pub const EVENT_REMOTE_MESSAGE: &str = "remote:message";
pub const EVENT_REMOTE_STATUS: &str = "remote:status";

pub struct RemoteState {
    data_root: PathBuf,
    /// つなぎ先の控えと、いま、つないでいるサーバーへの通り道（スマホ版と、同じ部品）
    manager: LinkManager,
    /// この PC のエンジンへの、スマホからの受け付け
    pub hub: Arc<Hub>,
    /// エンジンが出したイベント（つないでいるスマホに配る）
    events: broadcast::Sender<Arc<str>>,
    /// 中継に、スマホへの通知を頼む口
    notices: mpsc::Sender<Notice>,
    notices_rx: Mutex<Option<mpsc::Receiver<Notice>>>,
    /// 実行の状態の変化を見て、スマホに知らせるかを決める
    watcher: Mutex<maic_core::notices::NoticeWatcher>,
}

/// この PC のエンジンの ID（公開鍵から作った、短い名前）。ライセンスの「端末の識別子」にも使う
pub fn engine_id(data_root: &Path) -> Result<String, String> {
    Ok(fingerprint(&local_keys(data_root, "link-engine-key")?.public))
}

fn local_keys(data_root: &Path, name: &str) -> Result<Keypair, String> {
    let text = keys::local_secret(data_root, name, true, || Ok(Keypair::generate()?.to_text()))?;
    Keypair::from_text(&text)
}

/// つないできたスマホのために、この PC のエンジンが用意するもの
struct DesktopBackend {
    app: AppHandle,
    host: Arc<Host>,
    events: broadcast::Sender<Arc<str>>,
}

impl Backend for DesktopBackend {
    fn welcome(&self, _device: &Device) -> Value {
        json!({
            "engine": { "name": app::DISPLAY_NAME, "version": app::VERSION, "kind": "desktop", "protocol": 3 },
            // スマホからは、キー・エージェントの登録・作業場所の選択・決まりの変更は、できない（この PC の画面だけ）
            "caps": { "keys": "host", "agents": "host", "workspaces": "fixed", "attach": "upload", "devices": false },
        })
    }

    fn command(&self, _device: &Device, command: Value) -> Result<(), String> {
        // 取り決めにあるコマンドだけを通す（エンジンの中だけで使うコマンドや、知らない種類は、通さない。表は、サーバー版と同じもの）
        if !command.is_object() || command["type"].as_str().and_then(maic_core::team::command_role).is_none() {
            return Err("bad_command".into());
        }
        crate::dispatch_command(&self.app, command);
        Ok(())
    }

    fn request(&self, _device: &Device, op: String, args: Value) -> BoxFuture<Result<Value, String>> {
        let host = self.host.clone();
        Box::pin(async move {
            match tokio::time::timeout(Duration::from_secs(120), remote_ops::handle(&host, &op, &args)).await {
                Ok(Some(result)) => result,
                // 作業場所は、この PC の画面で選ぶ。スマホからは、選べない
                Ok(None) if op == "workspace_list" => Ok(json!([])),
                Ok(None) => Err("not_allowed".into()),
                Err(_) => Err("timeout".into()),
            }
        })
    }

    fn events(&self) -> broadcast::Receiver<Arc<str>> {
        self.events.subscribe()
    }
}

impl RemoteState {
    pub fn new(app: &AppHandle, host: Arc<Host>) -> Result<RemoteState, String> {
        let data_root = host.data_root().to_path_buf();
        let (events, _) = broadcast::channel(1024);
        let backend = DesktopBackend { app: app.clone(), host, events: events.clone() };
        let hub = Hub::new(local_keys(&data_root, "link-engine-key")?, Devices::load(data_root.join("devices.json")), Arc::new(backend));
        let (notices, notices_rx) = mpsc::channel(32);
        Ok(RemoteState {
            manager: LinkManager::new(data_root.clone(), local_keys(&data_root, "link-device-key")?),
            hub,
            events,
            notices,
            notices_rx: Mutex::new(Some(notices_rx)),
            watcher: Mutex::new(Default::default()),
            data_root,
        })
    }

    /// エンジンが出したイベントを、つないでいるスマホに配る
    pub fn publish(&self, event: &Value) {
        // 作業の終わり・承認待ち・予算超過を、スマホに知らせる（種類だけ。会話の中身は、入れない）
        if let Some(kind) = self.watcher.lock().unwrap().observe(event) {
            self.notify(kind);
        }
        if self.events.receiver_count() > 0 {
            let _ = self.events.send(Arc::from(event.to_string()));
        }
    }

    /// スマホへの通知を頼む（中継につないでいるときだけ、届く）。文面は、中継が決まった文を作る
    pub fn notify(&self, kind: &'static str) {
        let devices: Vec<String> = self.hub.devices.list().into_iter().filter(|d| d.platform == "ios" || d.platform == "android").map(|d| d.id).collect();
        if !devices.is_empty() {
            let _ = self.notices.try_send(Notice { devices, kind });
        }
    }

    /// 中継につなぎに行く。つなぐのは、組み合わせたスマホがあるか、組み合わせの受け付けを開いているあいだだけ
    pub fn start_relay(&self, license: Arc<maic_core::license::Licensing>) {
        let (Some(url), Some(mut notices)) = (app::relay_url(), self.notices_rx.lock().unwrap().take()) else {
            return;
        };
        let hub = self.hub.clone();
        let data_root = self.data_root.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(secret) = keys::local_secret(&data_root, "link-relay-secret", true, maic_link::noise::random_secret) else {
                return;
            };
            let mut wait = Duration::from_secs(1);
            loop {
                // スマホからの遠隔操作は、開発者向けのプランから（出し分けをする設定のときだけ、確かめる）
                if (hub.devices.list().is_empty() && !hub.pairing.is_open()) || !license.allows(maic_core::license::Feature::Remote) {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
                // 札は、つなぐたびに、いまのものを見せる（取り直したあとの札を使うため）
                let engine = RelayEngine { url: url.clone(), engine_id: fingerprint(&hub.keys.public), secret: secret.clone(), license: license.token() };
                let started = std::time::Instant::now();
                let _ = transport::relay_serve(&engine, hub.clone(), &mut notices).await;
                wait = if started.elapsed() > Duration::from_secs(60) { Duration::from_secs(1) } else { (wait * 2).min(Duration::from_secs(60)) };
                tokio::time::sleep(wait).await;
            }
        });
    }
}

fn state(app: &AppHandle) -> Result<tauri::State<'_, RemoteState>, String> {
    app.try_state::<RemoteState>().ok_or_else(|| "remote_unavailable".to_string())
}

// ---- 1. この PC の画面から、自分のサーバーにつなぐ ----

/// つなぎ先の一覧
#[tauri::command]
pub fn remote_profiles(window: tauri::WebviewWindow, app: AppHandle) -> Result<Vec<Profile>, String> {
    crate::require_main(&window)?;
    Ok(state(&app)?.manager.profiles())
}

/// 組み合わせる：サーバーが出したコードで、この PC を覚えてもらう
#[tauri::command]
pub async fn remote_pair(window: tauri::WebviewWindow, app: AppHandle, code: String, name: String) -> Result<Profile, String> {
    crate::require_main(&window)?;
    let platform = if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    state(&app)?.manager.pair(&code, &name, platform).await
}

/// つなぎ先を、忘れる（サーバーの側の、この PC の登録は、サーバーの側で取り消す）
#[tauri::command]
pub fn remote_forget(window: tauri::WebviewWindow, app: AppHandle, id: String) -> Result<Vec<Profile>, String> {
    crate::require_main(&window)?;
    state(&app)?.manager.forget(&id)
}

/// そのサーバーに、つなぐ（前につないでいたものは、切る）。切れたら、つなぎ直す
#[tauri::command]
pub async fn remote_open(window: tauri::WebviewWindow, app: AppHandle, id: String) -> Result<(), String> {
    crate::require_main(&window)?;
    let (messages, statuses) = (app.clone(), app.clone());
    state(&app)?.manager.open(
        &id,
        move |message| {
            let _ = messages.emit_to(crate::MAIN, EVENT_REMOTE_MESSAGE, message);
        },
        move |status: Status| {
            let _ = statuses.emit_to(crate::MAIN, EVENT_REMOTE_STATUS, status);
        },
    )
}

#[tauri::command]
pub fn remote_close(window: tauri::WebviewWindow, app: AppHandle) -> Result<(), String> {
    crate::require_main(&window)?;
    state(&app)?.manager.close();
    Ok(())
}

/// つないでいるサーバーへ、メッセージを送る（コマンドや、頼みごと）。つながっていなければ、false
#[tauri::command]
pub fn remote_send(window: tauri::WebviewWindow, app: AppHandle, message: Value) -> Result<bool, String> {
    crate::require_main(&window)?;
    Ok(state(&app)?.manager.send(message))
}

// ---- 2. この PC のエンジンに、スマホをつなぐ ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    /// 中継の宛先が決まっているか（決まっていなければ、スマホはつなげない）
    relay: bool,
    devices: Vec<Device>,
    connected: Vec<String>,
    pairing: bool,
}

#[tauri::command]
pub fn host_status(window: tauri::WebviewWindow, app: AppHandle) -> Result<HostStatus, String> {
    crate::require_main(&window)?;
    let state = state(&app)?;
    Ok(HostStatus { relay: app::relay_url().is_some(), devices: state.hub.devices.list(), connected: state.hub.connected(), pairing: state.hub.pairing.is_open() })
}

/// 組み合わせの受け付けを開いて、スマホに見せる QR コードを作る（10分間・1回きり）
#[tauri::command]
pub fn host_pairing_open(window: tauri::WebviewWindow, app: AppHandle) -> Result<Value, String> {
    crate::require_main(&window)?;
    app.state::<crate::AppState>().license.require(maic_core::license::Feature::Remote)?;
    let state = state(&app)?;
    let relay = app::relay_url().ok_or("pairing_no_address")?;
    let code = state.hub.open_pairing(app::DISPLAY_NAME, Vec::new(), Some(relay), PAIRING_TTL, None)?;
    Ok(json!({ "code": code, "svg": qr_svg(&code)?, "minutes": PAIRING_TTL.as_secs() / 60 }))
}

#[tauri::command]
pub fn host_pairing_close(window: tauri::WebviewWindow, app: AppHandle) -> Result<(), String> {
    crate::require_main(&window)?;
    state(&app)?.hub.pairing.close();
    Ok(())
}

/// スマホを取り消す。つながっていれば、切る
#[tauri::command]
pub fn host_device_revoke(window: tauri::WebviewWindow, app: AppHandle, id: String) -> Result<bool, String> {
    crate::require_main(&window)?;
    Ok(state(&app)?.hub.revoke(&id))
}
