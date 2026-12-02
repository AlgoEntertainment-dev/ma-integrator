//! テスト用の、小さな中継。`docs/design/cloud-api.md` の取り決めのうち、通り道に要る部分だけを、このプロセスの中で演じる
//! （本物の中継は、`cloud/` にある。自動テストでは、本物のサービスを呼ばない）。
//! 枠の中身は、開けない。見るのは、宛先（どのエンジンの、どの端末か）だけ。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

#[derive(Default)]
pub struct RelayState {
    engines: HashMap<String, EngineEntry>,
    /// エンジンごとの、初めて見たときの secret
    secrets: HashMap<String, String>,
    /// 中継が見た、枠の文字列（暗号化されたまま）
    pub seen_frames: Vec<String>,
    /// 頼まれた通知（どの端末に、どの種類を）
    pub notices: Vec<(Vec<String>, String)>,
    /// 登録された通知の宛先（端末の ID → 種類とトークン）
    pub push: HashMap<String, (String, String)>,
    next_sid: u64,
}

struct EngineEntry {
    tx: mpsc::Sender<Value>,
    allow: HashSet<String>,
    pairing: bool,
    devices: HashMap<String, mpsc::Sender<Value>>,
}

fn list(value: &Value) -> HashSet<String> {
    value.as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// 中継を起動して、宛先（ws://127.0.0.1:…）と、中の状態を返す
pub async fn start() -> (String, Arc<Mutex<RelayState>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new(RelayState::default()));
    let shared = state.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = shared.clone();
            tokio::spawn(async move {
                let Ok(ws) = tokio_tungstenite::accept_async(stream).await else { return };
                let (mut sink, mut stream) = ws.split();
                let (tx, mut rx) = mpsc::channel::<Value>(256);
                let writer = tokio::spawn(async move {
                    while let Some(message) = rx.recv().await {
                        if sink.send(Message::text(message.to_string())).await.is_err() {
                            break;
                        }
                    }
                });
                // この接続の役割：エンジン（engineId）か、端末（engineId, sid）か
                let mut engine: Option<String> = None;
                let mut device: Option<(String, String, String)> = None;
                while let Some(Ok(Message::Text(text))) = stream.next().await {
                    let Ok(message) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                    let field = |name: &str| message[name].as_str().unwrap_or_default().to_string();
                    let mut state = state.lock().unwrap();
                    match message["a"].as_str() {
                        Some("engine_hello") => {
                            let (id, secret) = (field("engine"), field("secret"));
                            let known = state.secrets.entry(id.clone()).or_insert_with(|| secret.clone()).clone();
                            if known != secret {
                                let _ = tx.try_send(json!({ "a": "error", "code": "bad_secret" }));
                                continue;
                            }
                            state.engines.insert(id.clone(), EngineEntry { tx: tx.clone(), allow: list(&message["devices"]), pairing: message["pairing"] == true, devices: HashMap::new() });
                            engine = Some(id);
                            let _ = tx.try_send(json!({ "a": "ready" }));
                        }
                        Some("allow") => {
                            if let Some(entry) = engine.as_ref().and_then(|id| state.engines.get_mut(id)) {
                                entry.allow = list(&message["devices"]);
                                entry.pairing = message["pairing"] == true;
                            }
                        }
                        Some("join") => {
                            let (id, device_id) = (field("engine"), field("device"));
                            state.next_sid += 1;
                            let sid = format!("s{}", state.next_sid);
                            let answer = match state.engines.get_mut(&id) {
                                None => json!({ "a": "error", "code": "offline" }),
                                Some(entry) if !entry.pairing && !entry.allow.contains(&device_id) => json!({ "a": "error", "code": "not_allowed" }),
                                Some(entry) => {
                                    entry.devices.insert(sid.clone(), tx.clone());
                                    let _ = entry.tx.try_send(json!({ "a": "open", "sid": sid, "device": device_id }));
                                    device = Some((id, sid, device_id));
                                    json!({ "a": "joined" })
                                }
                            };
                            let _ = tx.try_send(answer);
                        }
                        Some("frame") => {
                            let data = field("d");
                            state.seen_frames.push(data.clone());
                            if let Some(id) = &engine {
                                if let Some(to_device) = state.engines.get(id).and_then(|e| e.devices.get(&field("sid"))) {
                                    let _ = to_device.try_send(json!({ "a": "frame", "d": data }));
                                }
                            } else if let Some((id, sid, _)) = &device {
                                if let Some(entry) = state.engines.get(id) {
                                    let _ = entry.tx.try_send(json!({ "a": "frame", "sid": sid, "d": data }));
                                }
                            }
                        }
                        Some("close") => {
                            if let Some(to_device) = engine.as_ref().and_then(|id| state.engines.get_mut(id)).and_then(|e| e.devices.remove(&field("sid"))) {
                                let _ = to_device.try_send(json!({ "a": "closed" }));
                            }
                        }
                        Some("notify") if engine.is_some() => {
                            let devices: Vec<String> = list(&message["devices"]).into_iter().collect();
                            state.notices.push((devices, field("kind")));
                        }
                        Some("push_register") => {
                            if let Some((_, _, device_id)) = &device {
                                state.push.insert(device_id.clone(), (field("provider"), field("token")));
                            }
                        }
                        Some("ping") => {
                            let _ = tx.try_send(json!({ "a": "pong" }));
                        }
                        _ => {}
                    }
                }
                // 切れた：エンジンなら、その端末たちに知らせる。端末なら、エンジンに知らせる
                let mut state = state.lock().unwrap();
                if let Some(entry) = engine.and_then(|id| state.engines.remove(&id)) {
                    for to_device in entry.devices.values() {
                        let _ = to_device.try_send(json!({ "a": "closed" }));
                    }
                }
                if let Some((id, sid, _)) = device {
                    if let Some(entry) = state.engines.get_mut(&id) {
                        entry.devices.remove(&sid);
                        let _ = entry.tx.try_send(json!({ "a": "close", "sid": sid }));
                    }
                }
                drop(state);
                writer.abort();
            });
        }
    });
    (url, state)
}
