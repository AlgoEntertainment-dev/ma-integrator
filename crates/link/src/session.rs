//! 暗号化された通り道の上で、画面（端末）とエンジンが、やり取りをする。
//!
//! 通り道そのもの（直接の WebSocket か、中継のサーバー経由か）は、ここでは問わない。どちらも「枠（バイトの列）を送る・受け取る」だけの `Pipe` として扱う。
//!
//! エンジンの側（`Hub`）：
//! 1. 握手をして、相手の公開鍵を知る
//! 2. 組み合わせ済みの端末でなければ、最初のメッセージが、正しい合い言葉つきの「組み合わせ」であることを確かめる。違えば、切る
//! 3. そのあとは、端末からのコマンドと頼みごとを受け、エンジンのイベントを配る。コマンドを通すかどうか（権限）は、`Backend` が決める
//!
//! やり取りするメッセージ（暗号化の中身。JSON）：
//! - 端末 → エンジン：`pair`（組み合わせ）、`hello`、`cmd`（コマンド）、`req`（頼みごと）、`ping`
//! - エンジン → 端末：`paired`、`denied`、`welcome`、`evt`（イベントの並び）、`res`（頼みごとの返事）、`refused`（通さなかったコマンド）、`resync`、`pong`

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, Notify};
use tokio::time::timeout;

use crate::devices::{Device, Devices, Pairing, PairingCode};
use crate::noise::{self, Channel, Initiator, Keypair};

pub const ERR_TIMEOUT: &str = "link_timeout";
pub const ERR_CLOSED: &str = "link_closed";
pub const ERR_DENIED: &str = "link_denied";
pub const ERR_BUSY: &str = "link_busy";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const PAIR_TIMEOUT: Duration = Duration::from_secs(15);
/// 同時につないでおける画面の数の上限
pub const MAX_SESSIONS: usize = 32;
/// イベントを、まとめて送るまでに待つ時間（文章の断片が続くときに、送る回数を減らす）
const BATCH_WINDOW: Duration = Duration::from_millis(40);
const BATCH_BYTES: usize = 256 * 1024;

/// 枠（バイトの列）を送る・受け取る、通り道の両端
pub struct Pipe {
    pub tx: mpsc::Sender<Vec<u8>>,
    pub rx: mpsc::Receiver<Vec<u8>>,
}

/// つながった2つの端（テストと、同じプロセスの中でのつなぎに使う）
pub fn pipe_pair() -> (Pipe, Pipe) {
    let (a_tx, b_rx) = mpsc::channel(64);
    let (b_tx, a_rx) = mpsc::channel(64);
    (Pipe { tx: a_tx, rx: a_rx }, Pipe { tx: b_tx, rx: b_rx })
}

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// エンジンの側が、つないできた端末のために、用意するもの
pub trait Backend: Send + Sync + 'static {
    /// つないだ直後に返す、エンジンの情報（名前・版・その端末の権限など）
    fn welcome(&self, device: &Device) -> Value;
    /// 端末からのコマンド。通さないときは、理由を返す（権限が無い、など）
    fn command(&self, device: &Device, command: Value) -> Result<(), String>;
    /// 端末からの頼みごと（作業場所の一覧、差分を読む、など）
    fn request(&self, device: &Device, op: String, args: Value) -> BoxFuture<Result<Value, String>>;
    /// エンジンが出すイベント（JSON の文字列）
    fn events(&self) -> broadcast::Receiver<Arc<str>>;
    /// 組み合わせてある端末を、入れてよいか（チームで動かすエンジンで、外したメンバーの端末を断るのに使う）。断るときは、理由
    fn admit(&self, _device: &Device) -> Result<(), String> {
        Ok(())
    }
    /// 端末を、新しく組み合わせた（記録のため）
    fn paired(&self, _device: &Device) {}
}

/// 暗号化された通り道と、そろったけれど、まだ読んでいない中身。
/// 中継は、枠の順番を保証しないので、1つの枠が届いたときに、いくつかの中身が、まとめてそろうことがある
struct Secure {
    channel: Channel,
    ready: VecDeque<Vec<u8>>,
}

impl Secure {
    fn new(channel: Channel) -> Secure {
        Secure { channel, ready: VecDeque::new() }
    }

    fn seal(&mut self, message: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        self.channel.seal(message)
    }

    /// 届いた枠を、渡す。そろった中身は、置き場に入る
    fn feed(&mut self, frame: &[u8]) -> Result<(), String> {
        self.ready.extend(self.channel.open(frame)?);
        Ok(())
    }

    /// そろった中身を、1つ取り出す
    fn pop(&mut self) -> Option<Vec<u8>> {
        self.ready.pop_front()
    }
}

async fn send_app(pipe: &Pipe, channel: &mut Secure, text: &str) -> Result<(), String> {
    for frame in channel.seal(text.as_bytes())? {
        pipe.tx.send(frame).await.map_err(|_| ERR_CLOSED.to_string())?;
    }
    Ok(())
}

/// 次のメッセージがそろうまで、枠を読む
async fn read_app(pipe: &mut Pipe, channel: &mut Secure) -> Result<Value, String> {
    loop {
        if let Some(bytes) = channel.pop() {
            return serde_json::from_slice(&bytes).map_err(|_| noise::ERR_CRYPTO.to_string());
        }
        let frame = pipe.rx.recv().await.ok_or(ERR_CLOSED)?;
        channel.feed(&frame)?;
    }
}

/// つながっている画面を、切るための合図。revoked は、端末を取り消したので切るのか（そうなら、相手に、そう知らせる）
#[derive(Default)]
struct Closer {
    notify: Notify,
    revoked: std::sync::atomic::AtomicBool,
}

/// エンジンの側の受け付け
pub struct Hub {
    pub keys: Keypair,
    pub devices: Devices,
    pub pairing: Pairing,
    backend: Arc<dyn Backend>,
    /// つながっている画面（番号 → 端末の ID と、切るための合図）
    sessions: Mutex<HashMap<u64, (String, Arc<Closer>)>>,
    next_session: AtomicU64,
}

impl Hub {
    pub fn new(keys: Keypair, devices: Devices, backend: Arc<dyn Backend>) -> Arc<Hub> {
        Arc::new(Hub { keys, devices, pairing: Pairing::default(), backend, sessions: Mutex::new(HashMap::new()), next_session: AtomicU64::new(1) })
    }

    /// 組み合わせの受け付けを開いて、端末に渡す文字列（QR コードの中身）を作る
    pub fn open_pairing(&self, name: &str, direct: Vec<String>, relay: Option<String>, ttl: Duration, member: Option<String>) -> Result<String, String> {
        let token = self.pairing.open(ttl, member)?;
        Ok(PairingCode::new(&self.keys.public, name, direct, relay, token).encode())
    }

    /// 端末を取り消す。つながっていれば、切る
    pub fn revoke(&self, device_id: &str) -> bool {
        let removed = self.devices.remove(device_id);
        self.close_sessions(device_id, true);
        removed
    }

    /// その端末の、つながっている画面を切る
    pub fn disconnect(&self, device_id: &str) {
        self.close_sessions(device_id, false);
    }

    fn close_sessions(&self, device_id: &str, revoked: bool) {
        for (id, closer) in self.sessions.lock().unwrap().values() {
            if id == device_id {
                closer.revoked.store(revoked, Ordering::SeqCst);
                closer.notify.notify_one();
            }
        }
    }

    /// いま、つながっている端末の ID
    pub fn connected(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.sessions.lock().unwrap().values().map(|(id, _)| id.clone()).collect();
        ids.sort();
        ids.dedup();
        ids
    }

    /// つないできた相手を、受け付ける。切れるまで戻らない。
    /// 握手に失敗した・組み合わせていない、などで断ったときは、Err を返す（回数を数えて、しつこい相手を締め出すのに使う）
    pub async fn serve(self: &Arc<Self>, mut pipe: Pipe) -> Result<(), String> {
        let first = timeout(HANDSHAKE_TIMEOUT, pipe.rx.recv()).await.map_err(|_| ERR_TIMEOUT)?.ok_or(ERR_CLOSED)?;
        let (remote, reply, channel) = noise::accept(&self.keys, &first)?;
        let mut channel = Secure::new(channel);
        pipe.tx.send(reply).await.map_err(|_| ERR_CLOSED)?;
        let device = match self.devices.find_by_key(&remote) {
            Some(device) => device,
            None => {
                let device = self.pair(&mut pipe, &mut channel, &remote).await?;
                self.backend.paired(&device);
                device
            }
        };
        if let Err(reason) = self.backend.admit(&device) {
            let _ = send_app(&pipe, &mut channel, &json!({ "t": "denied", "reason": reason }).to_string()).await;
            return Err(format!("{ERR_DENIED}: {reason}"));
        }
        self.devices.touch(&device.id);
        let closer = Arc::new(Closer::default());
        let session = self.next_session.fetch_add(1, Ordering::SeqCst);
        let admitted = {
            let mut sessions = self.sessions.lock().unwrap();
            let room = sessions.len() < MAX_SESSIONS;
            if room {
                sessions.insert(session, (device.id.clone(), closer.clone()));
            }
            room
        };
        if !admitted {
            let _ = send_app(&pipe, &mut channel, &json!({ "t": "denied", "reason": ERR_BUSY }).to_string()).await;
            return Err(ERR_BUSY.into());
        }
        let result = self.run(&device, pipe, channel, closer).await;
        self.sessions.lock().unwrap().remove(&session);
        result
    }

    /// 組み合わせていない相手：最初のメッセージが、正しい合い言葉つきの「組み合わせ」でなければ、切る
    async fn pair(&self, pipe: &mut Pipe, channel: &mut Secure, remote: &[u8; 32]) -> Result<Device, String> {
        let deny = |reason: &str| json!({ "t": "denied", "reason": reason }).to_string();
        let message = match timeout(PAIR_TIMEOUT, read_app(pipe, channel)).await {
            Ok(Ok(message)) => message,
            Ok(Err(e)) => return Err(e),
            Err(_) => return Err(ERR_TIMEOUT.into()),
        };
        if message["t"] != "pair" {
            let _ = send_app(pipe, channel, &deny("not_paired")).await;
            return Err(format!("{ERR_DENIED}: not_paired"));
        }
        let outcome = self
            .pairing
            .redeem(message["token"].as_str().unwrap_or_default())
            .and_then(|member| self.devices.add(remote, message["name"].as_str().unwrap_or_default(), message["platform"].as_str().unwrap_or_default(), member));
        match outcome {
            Ok(device) => {
                send_app(pipe, channel, &json!({ "t": "paired", "deviceId": device.id }).to_string()).await?;
                Ok(device)
            }
            Err(reason) => {
                let _ = send_app(pipe, channel, &deny(&reason)).await;
                Err(format!("{ERR_DENIED}: {reason}"))
            }
        }
    }

    async fn run(&self, device: &Device, mut pipe: Pipe, mut channel: Secure, closer: Arc<Closer>) -> Result<(), String> {
        let mut events = self.backend.events();
        let (reply_tx, mut reply_rx) = mpsc::channel::<String>(64);
        let mut batch: Vec<Arc<str>> = Vec::new();
        let mut batch_bytes = 0usize;
        let flush = tokio::time::sleep(BATCH_WINDOW);
        tokio::pin!(flush);
        loop {
            // そろった中身を、順に扱う（組み合わせのときに、先にそろっていたものも、ここで扱う）
            while let Some(bytes) = channel.pop() {
                let Ok(message) = serde_json::from_slice::<Value>(&bytes) else { continue };
                match message["t"].as_str() {
                    Some("hello") => {
                        let mut welcome = self.backend.welcome(device);
                        welcome["t"] = json!("welcome");
                        welcome["deviceId"] = json!(device.id);
                        send_app(&pipe, &mut channel, &welcome.to_string()).await?;
                    }
                    Some("cmd") => {
                        let command = message.get("command").cloned().unwrap_or(Value::Null);
                        let kind = command["type"].as_str().unwrap_or_default().to_string();
                        if let Err(reason) = self.backend.command(device, command) {
                            send_app(&pipe, &mut channel, &json!({ "t": "refused", "reason": reason, "command": kind }).to_string()).await?;
                        }
                    }
                    Some("req") => {
                        let id = message.get("id").cloned().unwrap_or(Value::Null);
                        let work = self.backend.request(device, message["op"].as_str().unwrap_or_default().to_string(), message.get("args").cloned().unwrap_or(Value::Null));
                        let reply_tx = reply_tx.clone();
                        tokio::spawn(async move {
                            let reply = match work.await {
                                Ok(value) => json!({ "t": "res", "id": id, "ok": true, "value": value }),
                                Err(error) => json!({ "t": "res", "id": id, "ok": false, "error": error }),
                            };
                            let _ = reply_tx.send(reply.to_string()).await;
                        });
                    }
                    Some("ping") => send_app(&pipe, &mut channel, r#"{"t":"pong"}"#).await?,
                    _ => {}
                }
            }
            tokio::select! {
                frame = pipe.rx.recv() => {
                    let Some(frame) = frame else { return Ok(()) };
                    channel.feed(&frame)?;
                }
                event = events.recv() => match event {
                    Ok(event) => {
                        if batch.is_empty() {
                            flush.as_mut().reset(tokio::time::Instant::now() + BATCH_WINDOW);
                        }
                        batch_bytes += event.len();
                        batch.push(event);
                        if batch_bytes >= BATCH_BYTES {
                            send_events(&pipe, &mut channel, &mut batch, &mut batch_bytes).await?;
                        }
                    }
                    // 送るのが追いつかず、取りこぼした：画面に、全体を取り直してもらう
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        batch.clear();
                        batch_bytes = 0;
                        send_app(&pipe, &mut channel, r#"{"t":"resync"}"#).await?;
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                },
                _ = &mut flush, if !batch.is_empty() => send_events(&pipe, &mut channel, &mut batch, &mut batch_bytes).await?,
                Some(reply) = reply_rx.recv() => send_app(&pipe, &mut channel, &reply).await?,
                _ = closer.notify.notified() => {
                    // 端末を取り消したときは、そう知らせてから切る（相手は、つなぎ直すのを、やめる）
                    if closer.revoked.load(Ordering::SeqCst) {
                        let _ = send_app(&pipe, &mut channel, &json!({ "t": "denied", "reason": "revoked" }).to_string()).await;
                    }
                    return Ok(());
                }
            }
        }
    }
}

/// ためたイベントを、1つのメッセージにまとめて送る（イベントは、もう JSON の文字列なので、そのまま並べる）
async fn send_events(pipe: &Pipe, channel: &mut Secure, batch: &mut Vec<Arc<str>>, bytes: &mut usize) -> Result<(), String> {
    let mut text = String::with_capacity(*bytes + batch.len() + 32);
    text.push_str(r#"{"t":"evt","events":["#);
    for (i, event) in batch.iter().enumerate() {
        if i > 0 {
            text.push(',');
        }
        text.push_str(event);
    }
    text.push_str("]}");
    batch.clear();
    *bytes = 0;
    send_app(pipe, channel, &text).await
}

// ---- 端末の側 ----

/// 組み合わせるときに、端末が渡すもの
pub struct PairRequest {
    pub token: String,
    pub name: String,
    pub platform: String,
}

/// 端末の側の、つながった通り道。`outgoing` に入れたメッセージがエンジンに届き、エンジンからのメッセージが `incoming` に届く。
/// `incoming` が閉じたら、切れている
pub struct ClientSession {
    pub outgoing: mpsc::Sender<Value>,
    pub incoming: mpsc::Receiver<Value>,
    /// 組み合わせたときに、エンジンが付けた、この端末の ID
    pub device_id: Option<String>,
}

/// 端末の側から、エンジンにつなぐ。`engine` は、組み合わせのときに受け取った、エンジンの公開鍵。
/// 別のエンジン（なりすまし）につながったときは、握手が通らずに、失敗する
pub async fn connect(mut pipe: Pipe, local: &Keypair, engine: &[u8; 32], pair: Option<PairRequest>) -> Result<ClientSession, String> {
    let (initiator, first) = Initiator::start(local, engine)?;
    pipe.tx.send(first).await.map_err(|_| ERR_CLOSED)?;
    let reply = timeout(HANDSHAKE_TIMEOUT, pipe.rx.recv()).await.map_err(|_| ERR_TIMEOUT)?.ok_or(ERR_CLOSED)?;
    let mut channel = Secure::new(initiator.finish(&reply)?);
    let mut device_id = None;
    if let Some(pair) = pair {
        send_app(&pipe, &mut channel, &json!({ "t": "pair", "token": pair.token, "name": pair.name, "platform": pair.platform }).to_string()).await?;
        let answer = timeout(PAIR_TIMEOUT, read_app(&mut pipe, &mut channel)).await.map_err(|_| ERR_TIMEOUT)??;
        if answer["t"] != "paired" {
            return Err(format!("{ERR_DENIED}: {}", answer["reason"].as_str().unwrap_or("unknown")));
        }
        device_id = answer["deviceId"].as_str().map(str::to_string);
    }
    let (outgoing, mut from_app) = mpsc::channel::<Value>(64);
    let (to_app, incoming) = mpsc::channel::<Value>(256);
    tokio::spawn(async move {
        // 送れなくなっても（相手が切った）、すでに届いているもの（断った理由など）は、最後まで読んで渡す
        let mut sending = true;
        'link: loop {
            // そろった中身を、順に渡す
            while let Some(bytes) = channel.pop() {
                if let Ok(message) = serde_json::from_slice::<Value>(&bytes) {
                    if to_app.send(message).await.is_err() {
                        break 'link;
                    }
                }
            }
            tokio::select! {
                message = from_app.recv(), if sending => {
                    let Some(message) = message else { break };
                    if send_app(&pipe, &mut channel, &message.to_string()).await.is_err() {
                        sending = false;
                    }
                }
                frame = pipe.rx.recv() => {
                    let Some(frame) = frame else { break };
                    // 開けられない枠が届いた（書き換えられている）：この通り道は、もう使わない
                    if channel.feed(&frame).is_err() {
                        break;
                    }
                }
            }
        }
    });
    Ok(ClientSession { outgoing, incoming, device_id })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::{ERR_BAD_TOKEN, ERR_NOT_OPEN, PAIRING_TTL};

    /// エンジンの代わり：届いたコマンドを覚え、イベントを流せる
    struct Fake {
        events: broadcast::Sender<Arc<str>>,
        commands: Mutex<Vec<(String, Value)>>,
    }

    impl Backend for Fake {
        fn welcome(&self, device: &Device) -> Value {
            json!({ "engine": { "name": "テスト" }, "role": if device.name == "見るだけ" { "viewer" } else { "admin" } })
        }
        fn command(&self, device: &Device, command: Value) -> Result<(), String> {
            if device.name == "見るだけ" && command["type"] != "hello" {
                return Err("role".into());
            }
            self.commands.lock().unwrap().push((device.id.clone(), command));
            Ok(())
        }
        fn request(&self, _device: &Device, op: String, args: Value) -> BoxFuture<Result<Value, String>> {
            Box::pin(async move {
                match op.as_str() {
                    "echo" => Ok(args),
                    _ => Err("not_allowed".to_string()),
                }
            })
        }
        fn events(&self) -> broadcast::Receiver<Arc<str>> {
            self.events.subscribe()
        }
    }

    fn hub() -> (Arc<Hub>, Arc<Fake>) {
        let (events, _) = broadcast::channel(64);
        let fake = Arc::new(Fake { events, commands: Mutex::new(Vec::new()) });
        (Hub::new(Keypair::generate().unwrap(), Devices::in_memory(), fake.clone()), fake)
    }

    /// 端末が、エンジンにつなぐ（同じプロセスの中の通り道で）。engine は、端末が知っている、エンジンの公開鍵
    async fn join_with(hub: &Arc<Hub>, keys: &Keypair, engine: &[u8; 32], pair: Option<PairRequest>) -> Result<ClientSession, String> {
        let (device_end, engine_end) = pipe_pair();
        let hub = hub.clone();
        tokio::spawn(async move {
            let _ = hub.serve(engine_end).await;
        });
        connect(device_end, keys, engine, pair).await
    }

    fn token_of(code: &str) -> String {
        PairingCode::decode(code).unwrap().t
    }

    fn request(token: &str, name: &str) -> Option<PairRequest> {
        Some(PairRequest { token: token.to_string(), name: name.to_string(), platform: "ios".into() })
    }

    async fn next(session: &mut ClientSession) -> Value {
        timeout(Duration::from_secs(5), session.incoming.recv()).await.expect("メッセージが、時間内に届くこと").expect("通り道が、開いていること")
    }

    #[tokio::test]
    async fn a_device_pairs_once_then_reconnects_with_its_key_alone() {
        let (hub, fake) = hub();
        let phone = Keypair::generate().unwrap();
        let code = hub.open_pairing("自宅の PC", vec!["ws://127.0.0.1:1".into()], None, PAIRING_TTL, None).unwrap();
        let mut session = join_with(&hub, &phone, &hub.keys.public, request(&token_of(&code), "わたしのスマホ")).await.unwrap();
        assert_eq!(session.device_id.as_deref(), Some(hub.devices.list()[0].id.as_str()));
        // つないだら、エンジンの情報が返る
        session.outgoing.send(json!({ "t": "hello" })).await.unwrap();
        let welcome = next(&mut session).await;
        assert_eq!(welcome["t"], "welcome");
        assert_eq!(welcome["engine"]["name"], "テスト");
        // コマンドは、エンジンに届く
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "conversation_new", "id": "c1" } })).await.unwrap();
        session.outgoing.send(json!({ "t": "ping" })).await.unwrap();
        assert_eq!(next(&mut session).await["t"], "pong");
        assert_eq!(fake.commands.lock().unwrap()[0].1["id"], "c1");
        drop(session);

        // 2回目からは、合い言葉は要らない（鍵で見分ける）。受け付けは、もう閉じている
        assert!(!hub.pairing.is_open());
        let mut again = join_with(&hub, &phone, &hub.keys.public, None).await.unwrap();
        again.outgoing.send(json!({ "t": "hello" })).await.unwrap();
        assert_eq!(next(&mut again).await["t"], "welcome");
        assert_eq!(hub.devices.list().len(), 1);
    }

    #[tokio::test]
    async fn strangers_wrong_codes_and_the_wrong_engine_are_all_turned_away() {
        let (hub, fake) = hub();
        let stranger = Keypair::generate().unwrap();
        // 組み合わせていない端末：受け付けが閉じていれば、合い言葉があっても通らない
        let denied = join_with(&hub, &stranger, &hub.keys.public, request("ABCDEFGHJKMNPQRSTVWXYZ23", "x")).await.err().unwrap();
        assert_eq!(denied, format!("{ERR_DENIED}: {ERR_NOT_OPEN}"));
        // 受け付けが開いていても、合い言葉が違えば通らない
        hub.open_pairing("PC", vec!["ws://127.0.0.1:1".into()], None, PAIRING_TTL, None).unwrap();
        let denied = join_with(&hub, &stranger, &hub.keys.public, request("ABCDEFGHJKMNPQRSTVWXYZ23", "x")).await.err().unwrap();
        assert_eq!(denied, format!("{ERR_DENIED}: {ERR_BAD_TOKEN}"));
        // 組み合わせをせずに、いきなりコマンドを送っても、通らない
        let mut session = join_with(&hub, &stranger, &hub.keys.public, None).await.unwrap();
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "send", "convId": "c1", "text": "x" } })).await.unwrap();
        let answer = next(&mut session).await;
        assert_eq!((answer["t"].as_str(), answer["reason"].as_str()), (Some("denied"), Some("not_paired")));
        assert!(timeout(Duration::from_secs(5), session.incoming.recv()).await.unwrap().is_none());
        assert!(fake.commands.lock().unwrap().is_empty());
        assert!(hub.devices.list().is_empty());
        // 端末が知っている公開鍵と、実際のエンジンが違う（なりすまし）：握手が通らない
        let other_engine = Keypair::generate().unwrap();
        assert!(join_with(&hub, &stranger, &other_engine.public, None).await.is_err());
    }

    #[tokio::test]
    async fn events_reach_every_connected_device_in_batches_and_requests_get_answers() {
        let (hub, fake) = hub();
        let phone = Keypair::generate().unwrap();
        let code = hub.open_pairing("PC", vec!["ws://127.0.0.1:1".into()], None, PAIRING_TTL, None).unwrap();
        let mut session = join_with(&hub, &phone, &hub.keys.public, request(&token_of(&code), "スマホ")).await.unwrap();
        session.outgoing.send(json!({ "t": "hello" })).await.unwrap();
        next(&mut session).await;
        // 続けて出たイベントは、まとめて届く（順番は、そのまま）
        for seq in 1..=3 {
            fake.events.send(Arc::from(json!({ "type": "entry_delta", "seq": seq, "text": "あ" }).to_string())).unwrap();
        }
        let mut seen = Vec::new();
        while seen.len() < 3 {
            let message = next(&mut session).await;
            assert_eq!(message["t"], "evt");
            seen.extend(message["events"].as_array().unwrap().iter().map(|e| e["seq"].as_u64().unwrap()));
        }
        assert_eq!(seen, [1, 2, 3]);
        // 頼みごとには、番号つきで返事が返る。知らない頼みごとは、断られる
        session.outgoing.send(json!({ "t": "req", "id": 7, "op": "echo", "args": { "x": 1 } })).await.unwrap();
        assert_eq!(next(&mut session).await, json!({ "t": "res", "id": 7, "ok": true, "value": { "x": 1 } }));
        session.outgoing.send(json!({ "t": "req", "id": 8, "op": "read_keys", "args": {} })).await.unwrap();
        assert_eq!(next(&mut session).await, json!({ "t": "res", "id": 8, "ok": false, "error": "not_allowed" }));
        assert_eq!(hub.connected(), vec![hub.devices.list()[0].id.clone()]);
    }

    #[tokio::test]
    async fn the_backend_decides_which_commands_pass_and_a_revoked_device_is_cut_off() {
        let (hub, fake) = hub();
        let viewer = Keypair::generate().unwrap();
        let code = hub.open_pairing("PC", vec!["ws://127.0.0.1:1".into()], None, PAIRING_TTL, None).unwrap();
        let mut session = join_with(&hub, &viewer, &hub.keys.public, request(&token_of(&code), "見るだけ")).await.unwrap();
        // 権限の無いコマンドは、通さずに、そのことを知らせる
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "send", "convId": "c1", "text": "x" } })).await.unwrap();
        assert_eq!(next(&mut session).await, json!({ "t": "refused", "reason": "role", "command": "send" }));
        assert!(fake.commands.lock().unwrap().is_empty());
        // 端末を取り消すと、つながっている画面は切れ、もう、つなげない
        let id = hub.devices.list()[0].id.clone();
        assert!(hub.revoke(&id));
        let last = next(&mut session).await;
        assert_eq!((last["t"].as_str(), last["reason"].as_str()), (Some("denied"), Some("revoked")));
        assert!(timeout(Duration::from_secs(5), session.incoming.recv()).await.unwrap().is_none());
        let mut retry = join_with(&hub, &viewer, &hub.keys.public, None).await.unwrap();
        retry.outgoing.send(json!({ "t": "hello" })).await.unwrap();
        assert_eq!(next(&mut retry).await["reason"], "not_paired");
        assert!(
            hub.connected().is_empty()
                || timeout(Duration::from_secs(2), async {
                    while !hub.connected().is_empty() {
                        tokio::time::sleep(Duration::from_millis(10)).await
                    }
                })
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn a_relay_that_replays_frames_cannot_make_a_command_run_twice() {
        let (hub, fake) = hub();
        let phone = Keypair::generate().unwrap();
        hub.devices.add(&phone.public, "スマホ", "ios", None).unwrap();
        // あいだに「悪い中継」をはさむ：端末からの枠を、握手のあとは、2回ずつ送る（使い回し）。順番も、入れ替える
        let (device_end, mut relay_device) = pipe_pair();
        let (mut relay_engine, engine_end) = pipe_pair();
        let serving = hub.clone();
        tokio::spawn(async move {
            let _ = serving.serve(engine_end).await;
        });
        tokio::spawn(async move {
            let mut count = 0;
            let mut held: Option<Vec<u8>> = None;
            loop {
                tokio::select! {
                    frame = relay_device.rx.recv() => {
                        let Some(frame) = frame else { break };
                        count += 1;
                        if count <= 1 {
                            // 握手の枠は、そのまま渡す
                            let _ = relay_engine.tx.send(frame).await;
                        } else if let Some(previous) = held.replace(frame.clone()) {
                            // 1つ前の枠を、あとから渡す（順番の入れ替え）。いまの枠は、2回渡す（使い回し）
                            let _ = relay_engine.tx.send(frame.clone()).await;
                            let _ = relay_engine.tx.send(frame).await;
                            let _ = relay_engine.tx.send(previous).await;
                            held = None;
                        }
                    }
                    frame = relay_engine.rx.recv() => {
                        let Some(frame) = frame else { break };
                        let _ = relay_device.tx.send(frame).await;
                    }
                }
            }
        });
        let session = connect(device_end, &phone, &hub.keys.public, None).await.unwrap();
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "conversation_new", "id": "once" } })).await.unwrap();
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "conversation_new", "id": "twice" } })).await.unwrap();
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "conversation_new", "id": "never" } })).await.unwrap();
        // 「悪い中継」は、枠を2つずつ入れ替えて渡すので、もう1つ送って、最後の枠も渡させる
        session.outgoing.send(json!({ "t": "ping" })).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        // 使い回された枠は、開けずに捨てる。同じコマンドが、2回届くことは無い（どれも、ちょうど1回）
        let ids: Vec<String> = fake.commands.lock().unwrap().iter().map(|(_, c)| c["id"].as_str().unwrap().to_string()).collect();
        assert_eq!(ids, ["once", "twice", "never"]);
    }
}
