//! 0.6.15：言葉で開く・止める・フォルダ・VS Code で開く を、契約の CLI の席とエージェントにも使わせる橋。
//!
//! 中継（Rust）が受けた道具の呼び出しを、エンジンの窓（コア）に、命令として渡す。コアが、今のボタンと同じ仕組みで開き、
//! AI に返す文を、`open_tool_answer` で返す。それまで、中継の道具の呼び出しは待つ（長くても OPEN_WAIT まで）。
//! スマホからは、この命令（open_tool）を送れない（team::command_role に無いので、断られる）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::json;
use tauri::AppHandle;

/// コアの答えを待つ長さ（Web のものの立ち上げを待つことがある）
const OPEN_WAIT: Duration = Duration::from_secs(180);

pub(crate) struct OpenBridge {
    app: AppHandle,
    pending: Mutex<HashMap<String, mpsc::Sender<(String, bool)>>>,
    next: AtomicU64,
}

impl OpenBridge {
    pub(crate) fn new(app: AppHandle) -> OpenBridge {
        OpenBridge { app, pending: Mutex::new(HashMap::new()), next: AtomicU64::new(1) }
    }

    /// コアの答え（知らない番号は、捨てる）
    pub(crate) fn answer(&self, req_id: &str, content: String, is_error: bool) {
        if let Some(tx) = self.pending.lock().unwrap().remove(req_id) {
            let _ = tx.send((content, is_error));
        }
    }
}

impl maic_core::mcp::relay_open::OpenBackend for OpenBridge {
    fn call(&self, conv_id: &str, action: &str, target: Option<&str>, file: Option<&str>) -> (String, bool) {
        // 番号は、答えを結びつけるためだけ（答えられるのは、エンジンの窓だけ）
        let req_id = format!("open-{}", self.next.fetch_add(1, Ordering::SeqCst));
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(req_id.clone(), tx);
        crate::dispatch_command(&self.app, json!({ "type": "open_tool", "reqId": req_id, "convId": conv_id, "action": action, "target": target, "file": file }));
        let out = rx.recv_timeout(OPEN_WAIT);
        self.pending.lock().unwrap().remove(&req_id);
        out.unwrap_or_else(|_| ("The app did not answer in time. Ask the person to check the screen.".into(), true))
    }
}
