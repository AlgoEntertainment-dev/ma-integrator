//! エンジン（会話の進行。TypeScript をまとめた1つのファイル）を、組み込みの JS エンジン（QuickJS）の中で動かす。
//!
//! この中の JS には、ファイルも、通信も、プロセスの起動も、無い。外に出られるのは、ここで渡す2つの関数だけ：
//! - `__hostSend(json)`：Rust へ、JSON の文字列を1つ渡す（頼みごと、タイマー、イベント）
//! - `__hostRandom(n)`：暗号用の乱数を、n バイトぶん、16進の文字列でもらう
//!
//! Rust からは、`__maicReceive(json)` を呼んで、JSON の文字列を1つ渡す。
//! JS は、専用のスレッド1つの中で動く（JS エンジンは、1つのスレッドからしか触れないため）。

use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread::JoinHandle;

use rquickjs::{CatchResultExt, Context, Function, Runtime};
use serde_json::Value;

/// 埋め込んだエンジン（`npm run build:engine` が作る）
pub const ENGINE_SOURCE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../dist-engine/engine.js"));

/// JS が使えるメモリの上限（これを超えると、JS の中でエラーになる）
const MEMORY_LIMIT: usize = 1024 * 1024 * 1024;
const STACK_LIMIT: usize = 4 * 1024 * 1024;
/// 乱数として、1回に渡す長さの上限（バイト）
const MAX_RANDOM: usize = 1024;

/// JS へ渡すもの
enum ToJs {
    Message(String),
    Stop,
}

/// 動いているエンジン
pub struct Engine {
    to_js: Sender<ToJs>,
    thread: Option<JoinHandle<()>>,
}

fn random_hex(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes.min(MAX_RANDOM)];
    // OS の乱数が取れないことは、まず無い。取れなければ、空を返す（JS の側で、形の合わない ID になり、気づける）
    if getrandom::fill(&mut buffer).is_err() {
        return String::new();
    }
    buffer.iter().map(|b| format!("{b:02x}")).collect()
}

impl Engine {
    /// エンジンを起動する。`on_message` には、JS が渡してきた JSON が届く（JS のスレッドから呼ばれるので、すぐ戻ること）
    pub fn start(source: &'static str, on_message: impl Fn(Value) + Send + 'static) -> Result<Engine, String> {
        let (to_js, from_rust) = channel::<ToJs>();
        let (started, wait_started) = channel::<Result<(), String>>();
        let thread = std::thread::Builder::new()
            .name("engine".into())
            // JS の深い呼び出しに備えて、スタックを広めに取る
            .stack_size(STACK_LIMIT * 2)
            .spawn(move || run(source, on_message, from_rust, started))
            .map_err(|e| format!("engine_start_failed: {e}"))?;
        wait_started.recv().map_err(|_| "engine_start_failed".to_string())??;
        Ok(Engine { to_js, thread: Some(thread) })
    }

    /// JS へ、JSON を1つ渡す
    pub fn send(&self, message: &Value) {
        let _ = self.to_js.send(ToJs::Message(message.to_string()));
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.to_js.send(ToJs::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(source: &'static str, on_message: impl Fn(Value) + Send + 'static, from_rust: Receiver<ToJs>, started: Sender<Result<(), String>>) {
    let setup = || -> Result<(Runtime, Context), String> {
        let runtime = Runtime::new().map_err(|e| format!("engine_start_failed: {e}"))?;
        runtime.set_memory_limit(MEMORY_LIMIT);
        runtime.set_max_stack_size(STACK_LIMIT);
        let context = Context::full(&runtime).map_err(|e| format!("engine_start_failed: {e}"))?;
        context.with(|ctx| -> Result<(), String> {
            let globals = ctx.globals();
            let send = Function::new(ctx.clone(), move |json: String| {
                // JSON でないものは、捨てる
                if let Ok(value) = serde_json::from_str::<Value>(&json) {
                    on_message(value);
                }
            })
            .map_err(|e| format!("engine_start_failed: {e}"))?;
            globals.set("__hostSend", send).map_err(|e| format!("engine_start_failed: {e}"))?;
            let random = Function::new(ctx.clone(), |bytes: usize| random_hex(bytes)).map_err(|e| format!("engine_start_failed: {e}"))?;
            globals.set("__hostRandom", random).map_err(|e| format!("engine_start_failed: {e}"))?;
            ctx.eval::<(), _>(source).catch(&ctx).map_err(|e| format!("engine_start_failed: {e}"))
        })?;
        Ok((runtime, context))
    };
    let (runtime, context) = match setup() {
        Ok(pair) => {
            let _ = started.send(Ok(()));
            pair
        }
        Err(e) => {
            let _ = started.send(Err(e));
            return;
        }
    };
    let drain = |runtime: &Runtime| {
        // 約束（Promise）の続きを、残らず進める
        while let Ok(true) = runtime.execute_pending_job() {}
    };
    drain(&runtime);
    while let Ok(ToJs::Message(json)) = from_rust.recv() {
        context.with(|ctx| {
            let receive: Result<Function, _> = ctx.globals().get("__maicReceive");
            if let Ok(receive) = receive {
                if let Err(e) = receive.call::<_, ()>((json,)).catch(&ctx) {
                    eprintln!("エンジンの中でエラーが起きました：{e}");
                }
            }
        });
        drain(&runtime);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    fn wait_for(check: impl Fn() -> bool) -> bool {
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(10) {
            if check() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        false
    }

    #[test]
    fn js_can_only_reach_rust_through_the_two_functions_it_was_given() {
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink = seen.clone();
        // ファイル・通信・プロセスに触れる道具は、JS の中に無い。あるのは、渡した2つの関数だけ
        const SOURCE: &str = r#"
            const missing = ['fetch', 'XMLHttpRequest', 'require', 'process', 'Deno', 'WebSocket', 'importScripts', 'std', 'os'].filter((name) => typeof globalThis[name] !== 'undefined');
            __hostSend(JSON.stringify({ t: 'probe', present: missing, random: __hostRandom(8), big: __hostRandom(100000).length }));
            globalThis.__maicReceive = (json) => Promise.resolve().then(() => __hostSend(JSON.stringify({ t: 'echo', got: JSON.parse(json) })));
        "#;
        let engine = Engine::start(SOURCE, move |value| sink.lock().unwrap().push(value)).unwrap();
        engine.send(&serde_json::json!({ "hello": "こんにちは" }));
        assert!(wait_for(|| seen.lock().unwrap().len() == 2));
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0]["present"], serde_json::json!([]));
        assert_eq!(seen[0]["random"].as_str().unwrap().len(), 16);
        // 乱数は、決めた長さまでしか渡さない
        assert_eq!(seen[0]["big"], MAX_RANDOM * 2);
        assert_eq!(seen[1], serde_json::json!({ "t": "echo", "got": { "hello": "こんにちは" } }));
    }

    #[test]
    fn a_broken_script_is_reported_instead_of_starting() {
        let error = Engine::start("this is not javascript (", |_| {}).err().unwrap();
        assert!(error.starts_with("engine_start_failed"), "{error}");
        // 動いている途中の JS のエラーでは、エンジンは止まらない
        let seen = Arc::new(Mutex::new(0));
        let sink = seen.clone();
        let engine = Engine::start("globalThis.__maicReceive = (json) => { if (json === '\"boom\"') throw new Error('boom'); __hostSend('1') }", move |_| *sink.lock().unwrap() += 1).unwrap();
        engine.send(&serde_json::json!("boom"));
        engine.send(&serde_json::json!("ok"));
        assert!(wait_for(|| *seen.lock().unwrap() == 1));
    }
}
