//! エンジンと、Rust の窓口（中継・キー・保存・作業場所・エージェント）を、つなぐ。
//!
//! - エンジンからの頼みごとは、共通の窓口（`maic_core::host::Host`）に渡す。デスクトップ版と、同じ関数が動く
//! - エンジンが出したイベントは、聞いている相手（つないできた画面）に配る
//! - つないできた画面からのコマンドは、認証と権限を確かめた呼び出し側が、ここに渡す

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use maic_core::host::Host;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio::sync::{broadcast, Notify};
use tokio::task::AbortHandle;

use crate::engine::Engine;

/// 配るイベントを、ためておける数（これより遅れた相手は、取りこぼしに気づいて、全体を取り直す）
const EVENT_BUFFER: usize = 1024;

/// エンジンの置き場所。起動の途中に届いた返事は、ためておいて、起動が済んだら渡す
/// （エンジンは、読み込まれた直後から頼みごとを出す。その返事が、置き場所に入る前に届いても、取りこぼさないため）
enum Slot {
    Starting(Vec<Value>),
    Running(Engine),
    Stopped,
}

/// 動いているサーバー版のエンジン
pub struct Service {
    pub host: Arc<Host>,
    engine: Mutex<Slot>,
    events: broadcast::Sender<Arc<str>>,
    ready: AtomicBool,
    ready_signal: Notify,
    /// エンジンの準備ができる前に届いたコマンド
    pending: Mutex<Vec<Value>>,
    /// 待っているタイマー（番号 → 取り消すための手がかり）
    timers: Mutex<HashMap<u64, AbortHandle>>,
}

impl Service {
    /// エンジンを起動する。tokio の実行環境の中で呼ぶこと
    pub fn start(host: Arc<Host>, source: &'static str) -> Result<Arc<Service>, String> {
        let (events, _) = broadcast::channel(EVENT_BUFFER);
        let service = Arc::new(Service {
            host,
            engine: Mutex::new(Slot::Starting(Vec::new())),
            events,
            ready: AtomicBool::new(false),
            ready_signal: Notify::new(),
            pending: Mutex::new(Vec::new()),
            timers: Mutex::new(HashMap::new()),
        });
        let handle = Handle::current();
        let weak = Arc::downgrade(&service);
        let engine = Engine::start(source, move |message| {
            if let Some(service) = weak.upgrade() {
                service.from_engine(&handle, message);
            }
        })?;
        {
            let mut slot = service.engine.lock().unwrap();
            if let Slot::Starting(early) = std::mem::replace(&mut *slot, Slot::Stopped) {
                for message in &early {
                    engine.send(message);
                }
            }
            *slot = Slot::Running(engine);
        }
        Ok(service)
    }

    fn to_engine(&self, message: &Value) {
        match &mut *self.engine.lock().unwrap() {
            Slot::Starting(early) => early.push(message.clone()),
            Slot::Running(engine) => engine.send(message),
            Slot::Stopped => {}
        }
    }

    /// エンジンから届いたもの（JS のスレッドから呼ばれる。時間のかかることは、別の作業に回す）
    fn from_engine(self: &Arc<Self>, handle: &Handle, message: Value) {
        match message.get("t").and_then(Value::as_str) {
            Some("call") => {
                let Some(id) = message.get("id").and_then(Value::as_u64) else {
                    return;
                };
                let op = message.get("op").and_then(Value::as_str).unwrap_or_default().to_string();
                let args = message.get("args").cloned().unwrap_or(Value::Null);
                let service = self.clone();
                handle.spawn(async move {
                    let stream_to = service.clone();
                    let result = service.host.call(&op, args, move |data| stream_to.to_engine(&json!({ "t": "stream", "id": id, "data": data }))).await;
                    service.to_engine(&match result {
                        Ok(value) => json!({ "t": "result", "id": id, "ok": true, "value": value }),
                        Err(error) => json!({ "t": "result", "id": id, "ok": false, "error": error }),
                    });
                });
            }
            Some("timer") => {
                let (Some(id), Some(ms)) = (message.get("id").and_then(Value::as_u64), message.get("ms").and_then(Value::as_f64)) else {
                    return;
                };
                let service = self.clone();
                let task = handle.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(ms.clamp(0.0, 86_400_000.0) as u64)).await;
                    service.timers.lock().unwrap().remove(&id);
                    service.to_engine(&json!({ "t": "timer", "id": id }));
                });
                self.timers.lock().unwrap().insert(id, task.abort_handle());
            }
            Some("timer_clear") => {
                if let Some(task) = message.get("id").and_then(Value::as_u64).and_then(|id| self.timers.lock().unwrap().remove(&id)) {
                    task.abort();
                }
            }
            Some("event") => {
                if let Some(event) = message.get("event") {
                    let _ = self.events.send(Arc::from(event.to_string()));
                }
            }
            Some("ready") => {
                self.ready.store(true, Ordering::SeqCst);
                for command in self.pending.lock().unwrap().drain(..) {
                    self.to_engine(&command);
                }
                self.ready_signal.notify_waiters();
            }
            // エンジンの中の記録。エンジンはキーを持たないので、ここにキーが出ることは無い
            Some("log") => eprintln!("[engine] {}", message.get("text").and_then(Value::as_str).unwrap_or_default()),
            _ => {}
        }
    }

    /// エンジンの準備ができるまで待つ
    pub async fn wait_ready(&self) {
        loop {
            let waiting = self.ready_signal.notified();
            if self.ready.load(Ordering::SeqCst) {
                return;
            }
            waiting.await;
        }
    }

    /// 画面からのコマンドを、エンジンに渡す。`actor` は、だれからか（チームで動かすときだけ）。
    /// 認証と権限は、呼び出す側が、先に確かめておくこと
    pub fn command(&self, command: Value, actor: Option<Value>) {
        let mut message = json!({ "t": "command", "command": command });
        if let Some(actor) = actor {
            message["actor"] = actor;
        }
        if self.ready.load(Ordering::SeqCst) {
            self.to_engine(&message);
        } else {
            self.pending.lock().unwrap().push(message);
        }
    }

    /// エンジンが出すイベント（JSON の文字列）を、聞く
    pub fn subscribe(&self) -> broadcast::Receiver<Arc<str>> {
        self.events.subscribe()
    }

    /// キーや、エージェントの登録が変わったことを、エンジンに知らせる
    pub fn notify(&self, what: &str) {
        self.to_engine(&json!({ "t": "notify", "what": what }));
    }

    /// 止める：動いているエージェントを、子の子まで止めてから、エンジンを止める
    pub fn shutdown(&self) {
        self.host.running.stop_all();
        for (_, task) in self.timers.lock().unwrap().drain() {
            task.abort();
        }
        // エンジンのスレッドが終わるのを待つので、置き場所の鍵を持ったままにしない
        let engine = std::mem::replace(&mut *self.engine.lock().unwrap(), Slot::Stopped);
        drop(engine);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::ENGINE_SOURCE;
    use maic_core::keys::{EnvStore, KeyVault};

    fn temp(name: &str) -> maic_core::testdir::TestDir {
        maic_core::testdir::TestDir::new("multi-ai-chat-test-service", name)
    }

    /// テスト用：外への通信をしない窓口で、本物のエンジンを動かす
    async fn service(name: &str, keys: &[(&str, &str)]) -> (Arc<Service>, maic_core::testdir::TestDir) {
        let vault = KeyVault::new(Box::new(EnvStore::from_pairs(keys)));
        vault.unlock();
        let dir = temp(name);
        let host = Host::new(dir.to_path_buf(), vault);
        host.set_offline(true);
        let service = Service::start(Arc::new(host), ENGINE_SOURCE).unwrap();
        tokio::time::timeout(Duration::from_secs(20), service.wait_ready()).await.expect("エンジンの準備が、時間内に終わること");
        (service, dir)
    }

    async fn next_of(events: &mut broadcast::Receiver<Arc<str>>, kind: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let event: Value = serde_json::from_str(&events.recv().await.unwrap()).unwrap();
                if event["type"] == kind {
                    return event;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{kind} のイベントが、時間内に届くこと"))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_real_engine_runs_inside_the_embedded_js_engine_and_answers_commands() {
        let (service, _dir) = service("hello", &[("openai", "sk-test-0000000000000000000000001234")]).await;
        let mut events = service.subscribe();
        // 画面を開いたときのコマンド：状態の全体が返る
        service.command(json!({ "type": "hello" }), None);
        let snapshot = next_of(&mut events, "snapshot").await;
        assert_eq!(snapshot["state"]["protocol"], 3);
        // キーは、登録してあるかどうかだけが見える。キーそのものは、エンジンにも、イベントにも、出ない
        assert_eq!(snapshot["state"]["keys"]["ready"]["openai"], true);
        assert_eq!(snapshot["state"]["keys"]["ready"]["anthropic"], false);
        assert!(!snapshot.to_string().contains("sk-test"));
        // カタログ（テンプレートなど）は、同梱したものが入っている
        assert_eq!(snapshot["state"]["catalog"]["format"], 2);
        assert!(snapshot["state"]["catalog"]["templates"].is_array());

        // 会話を作ると、イベントが出て、サーバーのデータ用のフォルダに保存される
        service.command(json!({ "type": "conversation_new", "id": "c1" }), None);
        let event = next_of(&mut events, "conversation").await;
        assert_eq!(event["conversation"]["id"], "c1");
        service.command(json!({ "type": "conversation_rename", "id": "c1", "title": "サーバーの会話" }), None);
        let renamed = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let event = next_of(&mut events, "conversation").await;
                if event["conversation"]["title"] == "サーバーの会話" {
                    return event;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(renamed["conversation"]["id"], "c1");
        let saved = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let loaded = serde_json::to_value(service.host.storage.load()).unwrap();
                if loaded["conversations"].as_array().is_some_and(|list| list.iter().any(|c| c["title"] == "サーバーの会話")) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        assert!(saved.is_ok(), "会話が、ファイルに保存されること");
        service.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_restart_brings_back_saved_conversations() {
        let dir = temp("restart");
        for round in 0..2 {
            let vault = KeyVault::new(Box::new(EnvStore::from_pairs(&[])));
            vault.unlock();
            let host = Host::new(dir.clone(), vault);
            host.set_offline(true);
            let service = Service::start(Arc::new(host), ENGINE_SOURCE).unwrap();
            tokio::time::timeout(Duration::from_secs(20), service.wait_ready()).await.unwrap();
            let mut events = service.subscribe();
            if round == 0 {
                service.command(json!({ "type": "conversation_new", "id": "keep" }), None);
                next_of(&mut events, "conversation").await;
                // 中身のある会話にする（空の新しい会話は、まだ保存されない）
                service.command(json!({ "type": "conversation_rename", "id": "keep", "title": "残す会話" }), None);
                // 保存が終わるまで待つ
                tokio::time::timeout(Duration::from_secs(10), async {
                    while service.host.storage.load().conversations.is_empty() {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                })
                .await
                .unwrap();
            } else {
                service.command(json!({ "type": "hello" }), None);
                let snapshot = next_of(&mut events, "snapshot").await;
                assert_eq!(snapshot["state"]["conversations"][0]["id"], "keep");
            }
            service.shutdown();
        }
    }
}
