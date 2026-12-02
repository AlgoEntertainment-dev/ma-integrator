//! 画面（PC の画面・スマホ）の側から、エンジンにつなぐ。デスクトップ版の「自分のサーバー」と、スマホ版が、同じものを使う。
//!
//! - つなぎ先（`Profile`）は、組み合わせのときに受け取った、エンジンの公開鍵と宛先。秘密は入らない
//! - つなぐときは、まず直接の宛先を順に試し、だめなら中継を通す
//! - 切れたら、間を空けて、つなぎ直す（やめる、と言われるまで）

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::devices::PairingCode;
use crate::noise::{decode_key, fingerprint, Keypair};
use crate::session::{connect, ClientSession, PairRequest};
use crate::transport::{dial, relay_dial};

/// つなぎ先の控え（公開してよいものだけ）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// エンジンの ID（公開鍵から作った、短い名前）
    pub id: String,
    /// 画面に出す名前（組み合わせのときの、エンジンの名前）
    pub name: String,
    pub engine_key: String,
    /// 直接つなぐ宛先
    #[serde(default)]
    pub direct: Vec<String>,
    /// 中継の宛先
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
}

/// つながっている通り道と、中継への頼みの口（中継を通しているときだけ）
pub struct Connected {
    pub session: ClientSession,
    pub relay_control: Option<mpsc::Sender<Value>>,
    /// どの道でつながったか（"direct" か "relay"）
    pub via: &'static str,
}

/// つなぐ：直接の宛先を順に試し、だめなら中継を通す
pub async fn open(profile: &Profile, keys: &Keypair, mut pair: Option<PairRequest>) -> Result<Connected, String> {
    let engine_key = decode_key(&profile.engine_key)?;
    let mut last_error = "link_connect_failed".to_string();
    for address in &profile.direct {
        let Ok(pipe) = dial(address).await else { continue };
        // 合い言葉は1回きりなので、つなげた最初の道で使う
        match connect(pipe, keys, &engine_key, pair.take()).await {
            Ok(session) => return Ok(Connected { session, relay_control: None, via: "direct" }),
            Err(e) => return Err(e),
        }
    }
    if let Some(relay) = &profile.relay {
        match relay_dial(relay, &profile.id, &fingerprint(&keys.public)).await {
            Ok(device) => {
                let session = connect(device.pipe, keys, &engine_key, pair.take()).await?;
                return Ok(Connected { session, relay_control: Some(device.control), via: "relay" });
            }
            Err(e) => last_error = e,
        }
    }
    Err(last_error)
}

/// 組み合わせる：受け取ったコードで、エンジンにつなぎ、この端末を覚えてもらう。返すのは、つなぎ先の控え
pub async fn pair(code: &str, keys: &Keypair, device_name: &str, platform: &str) -> Result<Profile, String> {
    let code = PairingCode::decode(code)?;
    let engine_key = code.engine_key()?;
    let profile = Profile { id: fingerprint(&engine_key), name: code.n.clone(), engine_key: code.k.clone(), direct: code.d.clone(), relay: code.r.clone() };
    let request = PairRequest { token: code.t, name: device_name.to_string(), platform: platform.to_string() };
    let connected = open(&profile, keys, Some(request)).await?;
    drop(connected);
    Ok(profile)
}

/// 画面に知らせる、つながりの状態
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum Status {
    Connecting,
    Online {
        via: String,
    },
    /// 切れた。`error` は理由。`fatal` が true なら、つなぎ直しても通らない（取り消された、など）ので、やめる
    Offline {
        error: String,
        fatal: bool,
    },
}

/// つなぎっぱなしにする通り道。切れたら、つなぎ直す
pub struct Link {
    outgoing: mpsc::Sender<Value>,
    stop: Arc<AtomicBool>,
}

/// つなぎ直しても通らない理由か（端末が取り消された、組み合わせていない、鍵が合わない）
fn is_fatal(error: &str) -> bool {
    error.contains("revoked") || error.contains("not_paired") || error.contains("link_crypto_failed") || error.contains("not_allowed") || error.contains("pairing_")
}

impl Link {
    /// つなぎ始める。エンジンからのメッセージは `on_message` に、つながりの状態は `on_status` に届く
    pub fn start(profile: Profile, keys: Keypair, on_message: impl Fn(Value) + Send + Sync + 'static, on_status: impl Fn(Status) + Send + Sync + 'static) -> Link {
        let (outgoing, mut from_app) = mpsc::channel::<Value>(256);
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        tokio::spawn(async move {
            let mut wait = Duration::from_millis(500);
            while !stopped.load(Ordering::SeqCst) {
                on_status(Status::Connecting);
                match open(&profile, &keys, None).await {
                    Ok(Connected { mut session, relay_control, via }) => {
                        wait = Duration::from_millis(500);
                        on_status(Status::Online { via: via.to_string() });
                        // つないだら、まず挨拶をして、エンジンの情報をもらう
                        let _ = session.outgoing.send(json!({ "t": "hello" })).await;
                        let mut reason = "link_closed".to_string();
                        loop {
                            tokio::select! {
                                message = session.incoming.recv() => {
                                    let Some(message) = message else { break };
                                    if message["t"] == "denied" {
                                        reason = format!("link_denied: {}", message["reason"].as_str().unwrap_or("unknown"));
                                    }
                                    on_message(message);
                                }
                                message = from_app.recv() => {
                                    let Some(message) = message else { return };
                                    // 中継そのものへの頼み（通知の宛先の登録）は、中継に渡す。それ以外は、エンジンに渡す
                                    if message["t"] == "relay" {
                                        if let Some(control) = &relay_control {
                                            let _ = control.send(message["message"].clone()).await;
                                        }
                                    } else if session.outgoing.send(message).await.is_err() {
                                        break;
                                    }
                                }
                                _ = tokio::time::sleep(Duration::from_millis(200)), if stopped.load(Ordering::SeqCst) => return,
                            }
                        }
                        let fatal = is_fatal(&reason);
                        on_status(Status::Offline { error: reason, fatal });
                        if fatal {
                            return;
                        }
                    }
                    Err(error) => {
                        let fatal = is_fatal(&error);
                        on_status(Status::Offline { error, fatal });
                        if fatal {
                            return;
                        }
                    }
                }
                // 間を空けて、つなぎ直す（失敗が続くほど長く。上限は30秒）
                let mut waited = Duration::ZERO;
                while waited < wait && !stopped.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    waited += Duration::from_millis(100);
                }
                wait = (wait * 2).min(Duration::from_secs(30));
            }
        });
        Link { outgoing, stop }
    }

    /// エンジンへ、メッセージを送る（つながっていないあいだは、送れずに false）
    pub fn send(&self, message: Value) -> bool {
        self.outgoing.try_send(message).is_ok()
    }

    /// つなぐのを、やめる
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.stop();
    }
}

// ---- つなぎ先の控えと、いまのつながりを、まとめて持つ（デスクトップ版とスマホ版の、Tauri のコマンドが使う） ----

const PROFILES_FILE: &str = "remote-profiles.json";

/// 画面の側の、つなぎ先の管理。控え（公開してよいものだけ）は、データ用のフォルダのファイルに置く
pub struct Manager {
    data_root: std::path::PathBuf,
    /// この端末の鍵（秘密鍵は、ここから外に出さない）
    keys: Keypair,
    profiles: std::sync::Mutex<Vec<Profile>>,
    /// いま、つないでいる通り道
    link: std::sync::Mutex<Option<Link>>,
}

impl Manager {
    pub fn new(data_root: std::path::PathBuf, keys: Keypair) -> Manager {
        let profiles = std::fs::read(data_root.join(PROFILES_FILE)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        Manager { data_root, keys, profiles: std::sync::Mutex::new(profiles), link: std::sync::Mutex::new(None) }
    }

    fn save(&self, profiles: &[Profile]) -> Result<(), String> {
        std::fs::create_dir_all(&self.data_root).map_err(|e| format!("storage: {e}"))?;
        std::fs::write(self.data_root.join(PROFILES_FILE), serde_json::to_vec_pretty(profiles).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))
    }

    /// この端末の ID（公開鍵から作った、短い名前）
    pub fn device_id(&self) -> String {
        fingerprint(&self.keys.public)
    }

    pub fn profiles(&self) -> Vec<Profile> {
        self.profiles.lock().unwrap().clone()
    }

    /// 組み合わせる：相手が出したコードで、この端末を覚えてもらい、つなぎ先の控えに足す
    pub async fn pair(&self, code: &str, name: &str, platform: &str) -> Result<Profile, String> {
        let profile = pair(code, &self.keys, name, platform).await?;
        let profiles = {
            let mut profiles = self.profiles.lock().unwrap();
            profiles.retain(|p| p.id != profile.id);
            profiles.push(profile.clone());
            profiles.clone()
        };
        self.save(&profiles)?;
        Ok(profile)
    }

    /// つなぎ先を、忘れる。つないでいたら、切る（相手の側の、この端末の登録は、相手の側で取り消す）
    pub fn forget(&self, id: &str) -> Result<Vec<Profile>, String> {
        let profiles = {
            let mut profiles = self.profiles.lock().unwrap();
            profiles.retain(|p| p.id != id);
            profiles.clone()
        };
        self.save(&profiles)?;
        Ok(profiles)
    }

    /// そのつなぎ先に、つなぐ（前につないでいたものは、切る）。切れたら、つなぎ直す。tokio の実行環境の中で呼ぶこと
    pub fn open(&self, id: &str, on_message: impl Fn(Value) + Send + Sync + 'static, on_status: impl Fn(Status) + Send + Sync + 'static) -> Result<(), String> {
        let profile = self.profiles.lock().unwrap().iter().find(|p| p.id == id).cloned().ok_or("remote_unknown_profile")?;
        *self.link.lock().unwrap() = Some(Link::start(profile, self.keys.clone(), on_message, on_status));
        Ok(())
    }

    pub fn close(&self) {
        *self.link.lock().unwrap() = None;
    }

    /// つないでいる相手へ、メッセージを送る。つながっていなければ、false
    pub fn send(&self, message: Value) -> bool {
        self.link.lock().unwrap().as_ref().is_some_and(|link| link.send(message))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::{Device, Devices, PAIRING_TTL};
    use crate::session::{Backend, BoxFuture, Hub};
    use crate::transport::{listen, Limiter};
    use std::sync::Mutex;
    use tokio::net::TcpListener;
    use tokio::sync::broadcast;

    struct Fake {
        events: broadcast::Sender<Arc<str>>,
        commands: Mutex<Vec<Value>>,
    }

    impl Backend for Fake {
        fn welcome(&self, _device: &Device) -> Value {
            json!({ "engine": { "name": "サーバー", "kind": "server" } })
        }
        fn command(&self, _device: &Device, command: Value) -> Result<(), String> {
            self.commands.lock().unwrap().push(command);
            Ok(())
        }
        fn request(&self, _device: &Device, _op: String, args: Value) -> BoxFuture<Result<Value, String>> {
            Box::pin(async move { Ok(args) })
        }
        fn events(&self) -> broadcast::Receiver<Arc<str>> {
            self.events.subscribe()
        }
    }

    async fn server() -> (Arc<Hub>, Arc<Fake>, String) {
        let fake = Arc::new(Fake { events: broadcast::channel(16).0, commands: Mutex::new(Vec::new()) });
        let hub = Hub::new(Keypair::generate().unwrap(), Devices::in_memory(), fake.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(listen(listener, hub.clone(), Arc::new(Limiter::default())));
        (hub, fake, address)
    }

    async fn wait_for<T>(rx: &mut mpsc::UnboundedReceiver<T>, check: impl Fn(&T) -> bool) -> T {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let item = rx.recv().await.expect("通り道が、開いていること");
                if check(&item) {
                    return item;
                }
            }
        })
        .await
        .expect("時間内に、届くこと")
    }

    #[tokio::test]
    async fn pairing_gives_a_profile_and_the_link_stays_up_and_reconnects() {
        let (hub, fake, address) = server().await;
        let keys = Keypair::generate().unwrap();
        // 死んでいる宛先が先にあっても、次の宛先でつながる
        let code = hub.open_pairing("自分のサーバー", vec!["ws://127.0.0.1:1".into(), address.clone()], None, PAIRING_TTL, None).unwrap();
        let profile = pair(&code, &keys, "わたしの PC", "windows").await.unwrap();
        assert_eq!((profile.name.as_str(), profile.id.as_str()), ("自分のサーバー", fingerprint(&hub.keys.public).as_str()));
        // 控えには、秘密（合い言葉や秘密鍵）は入らない
        let text = serde_json::to_string(&profile).unwrap();
        assert!(!text.contains(&PairingCode::decode(&code).unwrap().t));
        // 同じコードは、もう使えない
        assert!(pair(&code, &Keypair::generate().unwrap(), "別の端末", "ios").await.is_err());

        let (messages_tx, mut messages) = mpsc::unbounded_channel();
        let (status_tx, mut statuses) = mpsc::unbounded_channel();
        let link = Link::start(profile, keys, move |m| drop(messages_tx.send(m)), move |s| drop(status_tx.send(s)));
        wait_for(&mut statuses, |s| matches!(s, Status::Online { via } if via == "direct")).await;
        assert_eq!(wait_for(&mut messages, |m| m["t"] == "welcome").await["engine"]["kind"], "server");
        assert!(link.send(json!({ "t": "cmd", "command": { "type": "hello" } })));
        fake.events.send(Arc::from(r#"{"type":"snapshot","seq":1}"#)).unwrap();
        wait_for(&mut messages, |m| m["t"] == "evt").await;
        assert_eq!(fake.commands.lock().unwrap()[0]["type"], "hello");

        // 切れたら、つなぎ直す
        hub.disconnect(&hub.devices.list()[0].id);
        wait_for(&mut statuses, |s| matches!(s, Status::Offline { .. })).await;
        wait_for(&mut statuses, |s| matches!(s, Status::Online { .. })).await;
        // 端末を取り消されたら、つなぎ直すのを、やめる
        hub.revoke(&hub.devices.list()[0].id);
        let last = wait_for(&mut statuses, |s| matches!(s, Status::Offline { fatal: true, .. })).await;
        assert!(matches!(last, Status::Offline { ref error, .. } if error.contains("revoked") || error.contains("not_paired")));
        link.stop();
    }

    #[tokio::test]
    async fn the_manager_keeps_profiles_on_disk_and_one_link_at_a_time() {
        let (hub, _fake, address) = server().await;
        let dir = std::env::temp_dir().join(format!("maic-link-test-{}-manager", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _cleanup = crate::RemoveOnDrop(dir.clone());
        let keys = Keypair::generate().unwrap();
        let manager = Manager::new(dir.clone(), keys.clone());
        assert!(manager.profiles().is_empty());
        let code = hub.open_pairing("サーバー", vec![address], None, PAIRING_TTL, None).unwrap();
        let profile = manager.pair(&code, "PC", "windows").await.unwrap();
        assert_eq!(manager.device_id(), hub.devices.list()[0].id);
        // 控えは、ファイルに残る。秘密鍵は、入らない
        let again = Manager::new(dir.clone(), keys.clone());
        assert_eq!(again.profiles(), vec![profile.clone()]);
        let text = std::fs::read_to_string(dir.join(PROFILES_FILE)).unwrap();
        assert!(!text.contains(&keys.to_text()) && !text.contains(&crate::noise::encode_key(&keys.private)));
        // つなぐ・送る・切る
        let (status_tx, mut statuses) = mpsc::unbounded_channel();
        assert_eq!(manager.open("unknown", |_| {}, |_| {}).unwrap_err(), "remote_unknown_profile");
        assert!(!manager.send(json!({ "t": "ping" })));
        manager.open(&profile.id, |_| {}, move |s| drop(status_tx.send(s))).unwrap();
        wait_for(&mut statuses, |s| matches!(s, Status::Online { .. })).await;
        assert!(manager.send(json!({ "t": "ping" })));
        manager.close();
        assert!(!manager.send(json!({ "t": "ping" })));
        assert!(manager.forget(&profile.id).unwrap().is_empty());
        assert!(Manager::new(dir, keys).profiles().is_empty());
    }

    #[tokio::test]
    async fn the_link_falls_back_to_the_relay_when_no_direct_address_works() {
        let (url, _relay) = crate::testrelay::start().await;
        let fake = Arc::new(Fake { events: broadcast::channel(16).0, commands: Mutex::new(Vec::new()) });
        let hub = Hub::new(Keypair::generate().unwrap(), Devices::in_memory(), fake.clone());
        let engine = crate::transport::RelayEngine { url: url.clone(), engine_id: fingerprint(&hub.keys.public), secret: "s".into(), license: None };
        let serving = hub.clone();
        tokio::spawn(async move {
            let (_keep, mut notices) = mpsc::channel(1);
            loop {
                let _ = crate::transport::relay_serve(&engine, serving.clone(), &mut notices).await;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
        let keys = Keypair::generate().unwrap();
        // 組み合わせのコードは、本来は wss の中継だけを通す。テストでは、控えを直接作って、手元の中継に向ける
        let token = PairingCode::decode(&hub.open_pairing("PC", vec![], Some("wss://relay.example.com".into()), PAIRING_TTL, None).unwrap()).unwrap().t;
        let profile =
            Profile { id: fingerprint(&hub.keys.public), name: "PC".into(), engine_key: crate::noise::encode_key(&hub.keys.public), direct: vec!["ws://127.0.0.1:1".into()], relay: Some(url) };
        let connected = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let request = PairRequest { token: token.clone(), name: "スマホ".into(), platform: "ios".into() };
                if let Ok(connected) = open(&profile, &keys, Some(request)).await {
                    return connected;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(connected.via, "relay");
        assert!(connected.relay_control.is_some());
        assert_eq!(hub.devices.list()[0].name, "スマホ");
    }

    /// 手元で動かした、運営の中継（node cloud/dev-server.mjs）と、つながることを確かめる（自動テストでは動かさない）。
    /// 使い方： node cloud/dev-server.mjs を動かしてから、
    ///   MAIC_TEST_RELAY_URL=ws://127.0.0.1:8788/relay cargo test -p maic-link interop_with_the_dev_relay -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn interop_with_the_dev_relay() {
        let Ok(url) = std::env::var("MAIC_TEST_RELAY_URL") else {
            println!("MAIC_TEST_RELAY_URL が、設定されていません");
            return;
        };
        let fake = Arc::new(Fake { events: broadcast::channel(16).0, commands: Mutex::new(Vec::new()) });
        let hub = Hub::new(Keypair::generate().unwrap(), Devices::in_memory(), fake.clone());
        let engine = crate::transport::RelayEngine { url: url.clone(), engine_id: fingerprint(&hub.keys.public), secret: crate::noise::random_secret().unwrap(), license: None };
        let serving = hub.clone();
        let (notices_tx, mut notices) = mpsc::channel(4);
        tokio::spawn(async move {
            loop {
                if let Err(e) = crate::transport::relay_serve(&engine, serving.clone(), &mut notices).await {
                    println!("中継：{e}");
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        });
        let keys = Keypair::generate().unwrap();
        let profile = Profile { id: fingerprint(&hub.keys.public), name: "PC".into(), engine_key: crate::noise::encode_key(&hub.keys.public), direct: vec![], relay: Some(url) };
        // 組み合わせの受け付けを開く前は、知らない端末は、中継が通さない
        tokio::time::sleep(Duration::from_millis(500)).await;
        let refused = open(&profile, &keys, None).await.err().unwrap();
        println!("受け付けを開く前：{refused}");
        assert!(refused.contains("not_allowed"), "{refused}");
        let token = PairingCode::decode(&hub.open_pairing("PC", vec![], Some("wss://relay.example.com".into()), PAIRING_TTL, None).unwrap()).unwrap().t;
        let mut connected = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let request = PairRequest { token: token.clone(), name: "スマホ".into(), platform: "ios".into() };
                match open(&profile, &keys, Some(request)).await {
                    Ok(connected) => return connected,
                    Err(e) => println!("まだ：{e}"),
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        })
        .await
        .expect("中継を通して、組み合わせられること");
        assert_eq!(connected.via, "relay");
        // 大きな中身（いくつもの枠に分かれる）も、中継を通って、元どおりに届く
        let big = "あ".repeat(50_000);
        connected.session.outgoing.send(json!({ "t": "req", "id": 1, "op": "echo", "args": { "text": big } })).await.unwrap();
        let answer = tokio::time::timeout(Duration::from_secs(15), connected.session.incoming.recv()).await.unwrap().unwrap();
        assert_eq!(answer["value"]["text"].as_str().unwrap().chars().count(), 50_000);
        // 通知の宛先の登録と、通知の頼み（中継が受け付けて、切れないこと）
        connected.relay_control.as_ref().unwrap().send(json!({ "a": "push_register", "provider": "fcm", "token": "test-token-0123456789", "sandbox": true })).await.unwrap();
        notices_tx.send(crate::transport::Notice { devices: vec![fingerprint(&keys.public)], kind: "done" }).await.unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        connected.session.outgoing.send(json!({ "t": "ping" })).await.unwrap();
        let pong = tokio::time::timeout(Duration::from_secs(10), connected.session.incoming.recv()).await.unwrap().unwrap();
        assert_eq!(pong["t"], "pong");
        println!("中継を通した、組み合わせ・やり取り・通知の頼み：通りました");
    }
}
