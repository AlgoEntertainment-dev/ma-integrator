//! 通り道の、実際のつなぎ方。どれも、最後は「枠を送る・受け取る」だけの `Pipe` になる。
//!
//! - 直接つなぐ（社内ネットワーク・VPN）：エンジンが WebSocket の入口を開き、端末がつなぐ
//! - 中継を通す：エンジンも端末も、自分から中継のサーバーにつなぎに行く（エンジンの側に、入口は開けない）
//!
//! どちらでも、通り道の上を流れる中身は、端末とエンジンのあいだで暗号化されている（`noise`）。
//! 中継とのやり取りの形は、`docs/design/cloud-api.md` に書いてある。

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::noise::MAX_FRAME;
use crate::session::{pipe_pair, Hub, Pipe};

pub const ERR_CONNECT: &str = "link_connect_failed";
pub const ERR_RELAY: &str = "link_relay_refused";

/// 中継に、切れないように合図を送る間隔（中継は、10分やり取りが無いと切る）
const PING_EVERY: Duration = Duration::from_secs(4 * 60);
/// 中継に運んでもらう1通の、文字にした枠の長さの上限
const MAX_RELAY_FRAME_TEXT: usize = 30_000;

fn ws_config(max: usize) -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(max)).max_frame_size(Some(max))
}

// ---- しつこい相手を、締め出す ----

/// 握手や組み合わせに失敗した回数を、相手（IP アドレス）ごとに数える。続けて失敗する相手は、しばらく受け付けない
pub struct Limiter {
    failures: Mutex<HashMap<IpAddr, (u32, Instant)>>,
    max: u32,
    window: Duration,
}

impl Default for Limiter {
    fn default() -> Self {
        Limiter::new(10, Duration::from_secs(5 * 60))
    }
}

impl Limiter {
    pub fn new(max: u32, window: Duration) -> Limiter {
        Limiter { failures: Mutex::new(HashMap::new()), max, window }
    }

    /// その相手を、いま受け付けてよいか
    pub fn allowed(&self, ip: IpAddr) -> bool {
        let mut failures = self.failures.lock().unwrap();
        failures.retain(|_, (_, since)| since.elapsed() < self.window);
        failures.get(&ip).is_none_or(|(count, _)| *count < self.max)
    }

    pub fn failed(&self, ip: IpAddr) {
        let mut failures = self.failures.lock().unwrap();
        let entry = failures.entry(ip).or_insert((0, Instant::now()));
        entry.0 += 1;
    }
}

// ---- 直接つなぐ ----

/// WebSocket を、枠の通り道にする（バイナリの1通＝1つの枠）
fn ws_pipe<S>(ws: WebSocketStream<S>) -> Pipe
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (ours, theirs) = pipe_pair();
    let Pipe { tx: to_app, rx: mut from_app } = theirs;
    let (mut sink, mut stream) = ws.split();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                frame = from_app.recv() => {
                    let Some(frame) = frame else { break };
                    if sink.send(Message::binary(frame)).await.is_err() {
                        break;
                    }
                }
                message = stream.next() => match message {
                    Some(Ok(Message::Binary(bytes))) => {
                        if to_app.send(bytes.to_vec()).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    // 文字のメッセージや、切断：この通り道は、終わり
                    _ => break,
                },
            }
        }
        let _ = sink.close().await;
    });
    ours
}

/// エンジンの側：直接つなぐ入口で、待ち受ける。戻らない。
/// どのアドレスで待ち受けるか（このマシンの中からだけ、か、外からも、か）は、呼び出す側が `listener` で決める
pub async fn listen(listener: TcpListener, hub: Arc<Hub>, limiter: Arc<Limiter>) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let ip = peer.ip();
        if !limiter.allowed(ip) {
            // 続けて失敗した相手：何も返さずに、切る
            continue;
        }
        let (hub, limiter) = (hub.clone(), limiter.clone());
        tokio::spawn(async move {
            let Ok(Ok(ws)) = tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::accept_async_with_config(stream, Some(ws_config(MAX_FRAME)))).await else {
                limiter.failed(ip);
                return;
            };
            if hub.serve(ws_pipe(ws)).await.is_err() {
                limiter.failed(ip);
            }
        });
    }
}

/// 端末の側：エンジンの入口（ws:// か wss://）に、直接つなぐ
pub async fn dial(url: &str) -> Result<Pipe, String> {
    let connecting = tokio_tungstenite::connect_async_with_config(url, Some(ws_config(MAX_FRAME)), false);
    let (ws, _) = tokio::time::timeout(Duration::from_secs(15), connecting).await.map_err(|_| ERR_CONNECT)?.map_err(|_| ERR_CONNECT)?;
    Ok(ws_pipe(ws))
}

// ---- 中継を通す ----

async fn relay_socket(url: &str) -> Result<WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>, String> {
    let connecting = tokio_tungstenite::connect_async_with_config(url, Some(ws_config(128 * 1024)), false);
    let (ws, _) = tokio::time::timeout(Duration::from_secs(15), connecting).await.map_err(|_| ERR_CONNECT)?.map_err(|_| ERR_CONNECT)?;
    Ok(ws)
}

fn parse(message: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>) -> Option<Value> {
    match message {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).ok().or(Some(Value::Null)),
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => Some(Value::Null),
        _ => None,
    }
}

/// エンジンが、中継に名乗るときに要るもの
#[derive(Clone)]
pub struct RelayEngine {
    /// 中継の宛先（wss://）
    pub url: String,
    /// エンジンの ID（公開鍵から作った、短い名前）
    pub engine_id: String,
    /// このエンジンだけが知っている文字列（初めてつないだときに、中継が控える。なりすましを防ぐ）
    pub secret: String,
    /// 署名つきのライセンスの札（中継が、ライセンスを求める設定のとき）
    pub license: Option<String>,
}

/// スマホへの通知の頼み（どの端末に、どの種類の知らせを）。文面は、中継が決まった文を作る
pub struct Notice {
    pub devices: Vec<String>,
    /// done・approval・budget・play・watch のどれか
    pub kind: &'static str,
}

/// エンジンの側：中継につないで、端末からの接続を受け付ける。切れたら戻る（つなぎ直すのは、呼び出す側）。
/// 中継が断ったとき（`ERR_RELAY`）は、理由を付けて返す
pub async fn relay_serve(config: &RelayEngine, hub: Arc<Hub>, notices: &mut mpsc::Receiver<Notice>) -> Result<(), String> {
    let ws = relay_socket(&config.url).await?;
    let (mut sink, mut stream) = ws.split();
    let allowed = |hub: &Hub| -> (Vec<String>, bool) { (hub.devices.list().into_iter().map(|d| d.id).collect(), hub.pairing.is_open()) };
    let (mut devices, mut pairing) = allowed(&hub);
    let hello = json!({ "a": "engine_hello", "engine": config.engine_id, "secret": config.secret, "license": config.license, "devices": devices, "pairing": pairing });
    sink.send(Message::text(hello.to_string())).await.map_err(|_| ERR_CONNECT)?;
    loop {
        let answer = tokio::time::timeout(Duration::from_secs(15), stream.next()).await.map_err(|_| ERR_CONNECT)?;
        let answer = parse(answer).ok_or(ERR_CONNECT)?;
        match answer["a"].as_str() {
            Some("ready") => break,
            Some("error") => return Err(format!("{ERR_RELAY}: {}", answer["code"].as_str().unwrap_or("unknown"))),
            _ => {}
        }
    }
    // 端末の接続（sid）ごとに、エンジンの受け付けへの通り道を持つ
    let mut sessions: HashMap<String, mpsc::Sender<Vec<u8>>> = HashMap::new();
    let (outbound_tx, mut outbound) = mpsc::channel::<Value>(256);
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut refresh = tokio::time::interval(Duration::from_secs(3));
    loop {
        tokio::select! {
            message = stream.next() => {
                let Some(message) = parse(message) else { return Ok(()) };
                let sid = message["sid"].as_str().unwrap_or_default().to_string();
                match message["a"].as_str() {
                    Some("open") if !sid.is_empty() && sessions.len() < crate::session::MAX_SESSIONS => {
                        let (hub_end, relay_end) = pipe_pair();
                        let Pipe { tx: to_hub, rx: mut from_hub } = relay_end;
                        sessions.insert(sid.clone(), to_hub);
                        let (hub, outbound_tx) = (hub.clone(), outbound_tx.clone());
                        let serving_sid = sid.clone();
                        tokio::spawn(async move {
                            let forward_tx = outbound_tx.clone();
                            let forward_sid = serving_sid.clone();
                            let forward = tokio::spawn(async move {
                                while let Some(frame) = from_hub.recv().await {
                                    if forward_tx.send(json!({ "a": "frame", "sid": forward_sid, "d": STANDARD.encode(frame) })).await.is_err() {
                                        break;
                                    }
                                }
                            });
                            let _ = hub.serve(hub_end).await;
                            // 送り残しが出るまで、少し待ってから、端末の接続を切る
                            let _ = tokio::time::timeout(Duration::from_secs(2), forward).await;
                            let _ = outbound_tx.send(json!({ "a": "close", "sid": serving_sid })).await;
                        });
                    }
                    Some("frame") => {
                        let data = message["d"].as_str().filter(|d| d.len() <= MAX_RELAY_FRAME_TEXT).and_then(|d| STANDARD.decode(d).ok());
                        if let (Some(frame), Some(to_hub)) = (data, sessions.get(&sid)) {
                            // 受け付けが追いつかないときは、その端末の接続を切る（ほかの端末を、待たせない）
                            if to_hub.try_send(frame).is_err() {
                                sessions.remove(&sid);
                            }
                        }
                    }
                    Some("close") => {
                        sessions.remove(&sid);
                    }
                    _ => {}
                }
            }
            Some(message) = outbound.recv() => {
                if message["a"] == "close" {
                    sessions.remove(message["sid"].as_str().unwrap_or_default());
                }
                if sink.send(Message::text(message.to_string())).await.is_err() {
                    return Ok(());
                }
            }
            Some(notice) = notices.recv() => {
                let message = json!({ "a": "notify", "devices": notice.devices, "kind": notice.kind });
                if sink.send(Message::text(message.to_string())).await.is_err() {
                    return Ok(());
                }
            }
            _ = refresh.tick() => {
                // つないでよい端末が変わった・組み合わせの受け付けを開いた（閉じた）ら、中継に知らせる
                let (now_devices, now_pairing) = allowed(&hub);
                if now_devices != devices || now_pairing != pairing {
                    (devices, pairing) = (now_devices, now_pairing);
                    let message = json!({ "a": "allow", "devices": devices, "pairing": pairing });
                    if sink.send(Message::text(message.to_string())).await.is_err() {
                        return Ok(());
                    }
                }
            }
            _ = ping.tick() => {
                if sink.send(Message::text(r#"{"a":"ping"}"#)).await.is_err() {
                    return Ok(());
                }
            }
        }
    }
}

/// 端末の側の、中継を通した通り道。`control` には、中継そのものへの頼み（通知の宛先の登録）を入れる
pub struct RelayDevice {
    pub pipe: Pipe,
    pub control: mpsc::Sender<Value>,
}

/// 端末の側：中継につないで、エンジンへの通り道を作る
pub async fn relay_dial(url: &str, engine_id: &str, device_id: &str) -> Result<RelayDevice, String> {
    let ws = relay_socket(url).await?;
    let (mut sink, mut stream) = ws.split();
    sink.send(Message::text(json!({ "a": "join", "engine": engine_id, "device": device_id }).to_string())).await.map_err(|_| ERR_CONNECT)?;
    loop {
        let answer = tokio::time::timeout(Duration::from_secs(15), stream.next()).await.map_err(|_| ERR_CONNECT)?;
        let answer = parse(answer).ok_or(ERR_CONNECT)?;
        match answer["a"].as_str() {
            Some("joined") => break,
            Some("error") => return Err(format!("{ERR_RELAY}: {}", answer["code"].as_str().unwrap_or("unknown"))),
            _ => {}
        }
    }
    let (ours, theirs) = pipe_pair();
    let Pipe { tx: to_app, rx: mut from_app } = theirs;
    let (control, mut controls) = mpsc::channel::<Value>(8);
    tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_EVERY);
        loop {
            tokio::select! {
                frame = from_app.recv() => {
                    let Some(frame) = frame else { break };
                    if sink.send(Message::text(json!({ "a": "frame", "d": STANDARD.encode(frame) }).to_string())).await.is_err() {
                        break;
                    }
                }
                Some(message) = controls.recv() => {
                    // 中継への頼みは、決まった種類だけ
                    if matches!(message["a"].as_str(), Some("push_register" | "push_unregister")) && sink.send(Message::text(message.to_string())).await.is_err() {
                        break;
                    }
                }
                message = stream.next() => {
                    let Some(message) = parse(message) else { break };
                    match message["a"].as_str() {
                        Some("frame") => {
                            let Some(frame) = message["d"].as_str().filter(|d| d.len() <= MAX_RELAY_FRAME_TEXT).and_then(|d| STANDARD.decode(d).ok()) else { continue };
                            if to_app.send(frame).await.is_err() {
                                break;
                            }
                        }
                        Some("closed") => break,
                        _ => {}
                    }
                }
                _ = ping.tick() => {
                    if sink.send(Message::text(r#"{"a":"ping"}"#)).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = sink.close().await;
    });
    Ok(RelayDevice { pipe: ours, control })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::{Devices, PairingCode, PAIRING_TTL};
    use crate::noise::Keypair;
    use crate::session::{connect, Backend, BoxFuture, PairRequest};
    use std::net::Ipv4Addr;
    use tokio::sync::broadcast;

    struct Echo(broadcast::Sender<Arc<str>>);

    impl Backend for Echo {
        fn welcome(&self, _device: &crate::devices::Device) -> Value {
            json!({ "engine": { "name": "直接" } })
        }
        fn command(&self, _device: &crate::devices::Device, _command: Value) -> Result<(), String> {
            Ok(())
        }
        fn request(&self, _device: &crate::devices::Device, _op: String, args: Value) -> BoxFuture<Result<Value, String>> {
            Box::pin(async move { Ok(args) })
        }
        fn events(&self) -> broadcast::Receiver<Arc<str>> {
            self.0.subscribe()
        }
    }

    fn hub() -> Arc<Hub> {
        Hub::new(Keypair::generate().unwrap(), Devices::in_memory(), Arc::new(Echo(broadcast::channel(8).0)))
    }

    #[tokio::test]
    async fn a_device_reaches_the_engine_over_a_direct_websocket() {
        let hub = hub();
        // このマシンの中からだけ、つなげる入口（127.0.0.1）
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(listen(listener, hub.clone(), Arc::new(Limiter::default())));
        let phone = Keypair::generate().unwrap();
        let code = PairingCode::decode(&hub.open_pairing("PC", vec![address.clone()], None, PAIRING_TTL, None).unwrap()).unwrap();
        let pipe = dial(&code.d[0]).await.unwrap();
        let mut session = connect(pipe, &phone, &code.engine_key().unwrap(), Some(PairRequest { token: code.t, name: "スマホ".into(), platform: "ios".into() })).await.unwrap();
        // 大きな頼みごとも、分けて運ばれて、元どおりに戻る
        let big = "あ".repeat(40_000);
        session.outgoing.send(json!({ "t": "req", "id": 1, "op": "echo", "args": { "text": big } })).await.unwrap();
        let answer = tokio::time::timeout(Duration::from_secs(10), session.incoming.recv()).await.unwrap().unwrap();
        assert_eq!(answer["value"]["text"].as_str().unwrap().chars().count(), 40_000);
        assert!(dial("ws://127.0.0.1:1").await.is_err());
    }

    #[tokio::test]
    async fn someone_who_keeps_failing_is_shut_out_for_a_while() {
        let hub = hub();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = format!("ws://{}", listener.local_addr().unwrap());
        let limiter = Arc::new(Limiter::new(3, Duration::from_secs(60)));
        tokio::spawn(listen(listener, hub.clone(), limiter.clone()));
        // 組み合わせていない端末が、合い言葉なしでつなごうとする：断られるたびに、失敗として数える
        for _ in 0..3 {
            let stranger = Keypair::generate().unwrap();
            let pipe = dial(&address).await.unwrap();
            let mut session = connect(pipe, &stranger, &hub.keys.public, None).await.unwrap();
            session.outgoing.send(json!({ "t": "hello" })).await.unwrap();
            let denied = tokio::time::timeout(Duration::from_secs(10), session.incoming.recv()).await.unwrap().unwrap();
            assert_eq!(denied["reason"], "not_paired");
            // 切れるまで待つ
            let _ = tokio::time::timeout(Duration::from_secs(5), session.incoming.recv()).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!limiter.allowed(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        // 締め出されているあいだは、握手にも応じない
        let pipe = dial(&address).await;
        let refused = match pipe {
            Err(_) => true,
            Ok(pipe) => connect(pipe, &Keypair::generate().unwrap(), &hub.keys.public, None).await.is_err(),
        };
        assert!(refused);
        // 時間がたてば、また受け付ける
        let short = Limiter::new(1, Duration::from_millis(20));
        short.failed(IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert!(!short.allowed(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(short.allowed(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }

    /// 中継を通して、エンジンを動かし続ける（切れたら、つなぎ直す）
    fn run_engine(url: &str, hub: Arc<Hub>, secret: &str) -> mpsc::Sender<Notice> {
        let config = RelayEngine { url: url.to_string(), engine_id: crate::noise::fingerprint(&hub.keys.public), secret: secret.to_string(), license: None };
        let (notices_tx, mut notices) = mpsc::channel(8);
        tokio::spawn(async move {
            loop {
                let _ = relay_serve(&config, hub.clone(), &mut notices).await;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
        notices_tx
    }

    async fn until(check: impl Fn() -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !check() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("時間内に、そうなること");
    }

    #[tokio::test]
    async fn through_a_relay_the_device_pairs_and_talks_and_the_relay_sees_only_ciphertext() {
        let (url, relay) = crate::testrelay::start().await;
        let hub = hub();
        let engine_id = crate::noise::fingerprint(&hub.keys.public);
        let notices = run_engine(&url, hub.clone(), "engine-secret-1");
        let phone = Keypair::generate().unwrap();
        let device_id = crate::noise::fingerprint(&phone.public);
        // エンジンが中継につながるまで、少し待つ。組み合わせの受け付けを開く前は、知らない端末は、中継が通さない
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(relay_dial(&url, &engine_id, &device_id).await.err().unwrap(), format!("{ERR_RELAY}: not_allowed"));
        assert_eq!(relay_dial(&url, "0000", &device_id).await.err().unwrap(), format!("{ERR_RELAY}: offline"));

        // 受け付けを開く → 中継に伝わる → 端末がつないで、組み合わせる
        let code = PairingCode::decode(&hub.open_pairing("自宅の PC", vec![], Some("wss://relay.example.com".into()), PAIRING_TTL, None).unwrap()).unwrap();
        let joined = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(device) = relay_dial(&url, &engine_id, &device_id).await {
                    return device;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        let mut session = connect(joined.pipe, &phone, &code.engine_key().unwrap(), Some(PairRequest { token: code.t, name: "スマホ".into(), platform: "android".into() })).await.unwrap();
        session.outgoing.send(json!({ "t": "req", "id": 1, "op": "echo", "args": { "secret": "会話の中身：ひみつ" } })).await.unwrap();
        let answer = tokio::time::timeout(Duration::from_secs(10), session.incoming.recv()).await.unwrap().unwrap();
        assert_eq!(answer["value"]["secret"], "会話の中身：ひみつ");
        // 中継が見たのは、暗号化された枠だけ（中身も、合い言葉も、読めない）
        let seen = relay.lock().unwrap().seen_frames.join(
            "
",
        );
        assert!(!seen.is_empty());
        for frame in relay.lock().unwrap().seen_frames.iter() {
            let bytes = STANDARD.decode(frame).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("ひみつ"));
            assert!(!String::from_utf8_lossy(&bytes).contains("スマホ"));
        }
        // 通知の宛先は、端末が、中継に直接登録する。通知は、エンジンが、種類だけを頼む
        joined.control.send(json!({ "a": "push_register", "provider": "fcm", "token": "push-token-1" })).await.unwrap();
        notices.send(Notice { devices: vec![device_id.clone()], kind: "approval" }).await.unwrap();
        until(|| relay.lock().unwrap().push.contains_key(&device_id) && relay.lock().unwrap().notices.len() == 1).await;
        assert_eq!(relay.lock().unwrap().notices[0], (vec![device_id.clone()], "approval".to_string()));

        // 端末を取り消すと、つながっている画面は切れ、中継も、もう通さない
        assert!(hub.revoke(&device_id));
        tokio::time::timeout(Duration::from_secs(10), async { while session.incoming.recv().await.is_some() {} }).await.unwrap();
        let refused = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Err(e) = relay_dial(&url, &engine_id, &device_id).await {
                    return e;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(refused, format!("{ERR_RELAY}: not_allowed"));
    }

    #[tokio::test]
    async fn another_engine_cannot_take_over_an_engine_id_at_the_relay() {
        let (url, _relay) = crate::testrelay::start().await;
        let hub = hub();
        let engine_id = crate::noise::fingerprint(&hub.keys.public);
        let (_tx, mut notices) = mpsc::channel(1);
        let real = RelayEngine { url: url.clone(), engine_id: engine_id.clone(), secret: "the-real-secret".into(), license: None };
        let serving = hub.clone();
        tokio::spawn(async move {
            let (_keep, mut own) = mpsc::channel(1);
            let _ = relay_serve(&real, serving, &mut own).await;
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        // 同じ ID を名乗っても、最初に控えた secret と違えば、中継が断る
        let fake = RelayEngine { url, engine_id, secret: "guess".into(), license: None };
        assert_eq!(relay_serve(&fake, hub, &mut notices).await.unwrap_err(), format!("{ERR_RELAY}: bad_secret"));
    }
}
