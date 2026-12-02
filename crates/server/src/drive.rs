//! 画面なしで、エンジンを動かす（比較検証を、まとめて回す仕組みが使う）。使い方は `docs/benchmark.md`。
//!
//! エンジンは、`run` と同じように起動する。違うのは、つなぎ方だけ：
//! - 入口（直接つなぐ宛先）も、中継も、開かない。端末の組み合わせの受け付けも、開かない
//! - やり取りは、標準入力と標準出力の、1行ずつの JSON だけ。人に向けた知らせは、標準エラー出力に出す
//!
//! 受け取る行：
//!   {"t":"cmd","command":{…}}                 エンジンへのコマンド（画面とエンジンの取り決めにある種類だけ）
//!   {"t":"req","id":1,"op":"…","args":{…}}    頼みごと（つないできた画面と、同じ窓口が受ける）
//!   {"t":"bye"}                                止める（入力が閉じたときも、止める）
//! 返す行：
//!   {"t":"ready",…}                            準備ができた（エンジンの名前と版）
//!   {"t":"evt","event":{…}}                    エンジンが出したイベント
//!   {"t":"res","id":1,"ok":true,"value":…} ／ {"t":"res","id":1,"ok":false,"error":"…"}
//!   {"t":"refused","reason":"…","command":"…"} 通さなかったコマンド
//!   {"t":"lagged"}                             イベントを取りこぼした（hello で、全体を取り直すこと）
//!
//! 安全の決まりは、つないできた画面と同じ：
//! - コマンドは、取り決めにある種類だけ（表は `maic_core::team::command_role`）
//! - 頼みごとは、`backend` が受ける種類だけ。キーを読む・登録する頼みごとは、無い。作業場所は、設定ファイルにあるものを、名前で選ぶだけ
//! - エージェントを起動するのは、Rust 側だけ（`maic_core::agents::run_agent`）。ここから、コマンド行は渡せない

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

use maic_link::devices::Device;
use maic_link::session::Backend;
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

use crate::backend::{Shared, ERR_NOT_ALLOWED};
use crate::config::Config;
use crate::run::Running;

pub const ERR_TEAM: &str = "drive_team_unsupported";

/// 画面なしで動かすときには、受けない頼みごと（端末の組み合わせと、端末の一覧。つなぎ方が無いので、意味が無い）
const NO_LINK_OPS: &[&str] = &["pairing_open", "pairing_close", "devices", "device_revoke"];

/// 画面なしで動かすための設定にする：入口も、中継も、開かない。チームで動かす設定は、受けない（だれの操作かが、決まらないため）
pub fn headless(mut config: Config) -> Result<Config, String> {
    if config.team {
        return Err(format!("{ERR_TEAM}: チームで動かす設定（team = true）は、画面なしでは動かせません"));
    }
    config.listen = None;
    config.relay = None;
    Ok(config)
}

/// 標準入力の向こうにいる相手（組み合わせた端末ではない。権限の確かめに使う、形だけのもの）
fn local_device() -> Device {
    Device { id: "drive".into(), name: "drive".into(), public_key: String::new(), platform: "headless".into(), added_at: 0, last_seen_at: 0, member: None }
}

/// 返す行の出口（イベントと、頼みごとの返事が、別々の作業から書くので、1行ずつ、順に書く）
#[derive(Clone)]
struct Out(Arc<Mutex<Box<dyn Write + Send>>>);

impl Out {
    fn line(&self, text: &str) {
        let mut out = self.0.lock().unwrap();
        // 相手が先に閉じていたら、書けない（それでよい。入力が閉じたところで、止まる）
        let _ = writeln!(out, "{text}");
        let _ = out.flush();
    }

    fn json(&self, value: Value) {
        self.line(&value.to_string());
    }
}

/// 入力が閉じるか、止める合図が来るまで、1行ずつ受けて、返す。終わったら、エンジンを止める（動いているエージェントも、止める）
pub async fn serve(running: &Running, input: impl BufRead + Send + 'static, output: impl Write + Send + 'static) -> Result<(), String> {
    let backend = Arc::new(Shared(running.backend.clone()));
    let device = local_device();
    // ライセンスの決まりは、つないでくる画面と同じ
    backend.admit(&device)?;
    let out = Out(Arc::new(Mutex::new(Box::new(output))));

    // イベントは、準備ができた合図より前から、聞いておく（取りこぼさないため）
    let mut events = backend.events();
    let mut ready = backend.welcome(&device);
    ready["t"] = json!("ready");
    out.json(ready);
    let forward = {
        let out = out.clone();
        tokio::spawn(async move {
            loop {
                match events.recv().await {
                    // イベントは、もう JSON の文字列になっている。読み直さずに、そのまま包む
                    Ok(event) => out.line(&format!("{{\"t\":\"evt\",\"event\":{event}}}")),
                    Err(broadcast::error::RecvError::Lagged(_)) => out.line(r#"{"t":"lagged"}"#),
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        })
    };

    // 標準入力は、待つあいだ止まるので、別のスレッドで読む
    let (lines, mut incoming) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in input.lines() {
            // 読めなくなったか、受け取る側が終わっていたら、やめる
            let Ok(line) = line else { break };
            if lines.send(line).is_err() {
                break;
            }
        }
    });

    while let Some(line) = incoming.recv().await {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            out.json(json!({ "t": "error", "error": "bad_json" }));
            continue;
        };
        match message["t"].as_str() {
            Some("cmd") => {
                let command = message["command"].clone();
                let kind = command["type"].as_str().map(str::to_string);
                // 取り決めにある種類かどうかは、つないできた画面と同じところ（backend）が確かめる
                if let Err(reason) = backend.command(&device, command) {
                    out.json(json!({ "t": "refused", "reason": reason, "command": kind }));
                }
            }
            Some("req") => {
                let Some(id) = message["id"].as_u64() else {
                    out.json(json!({ "t": "error", "error": "bad_message" }));
                    continue;
                };
                let op = message["op"].as_str().unwrap_or_default().to_string();
                let args = message.get("args").cloned().unwrap_or(Value::Null);
                if NO_LINK_OPS.contains(&op.as_str()) {
                    out.json(json!({ "t": "res", "id": id, "ok": false, "error": ERR_NOT_ALLOWED }));
                    continue;
                }
                // 時間のかかる頼みごとで、ほかの行を待たせない
                let (backend, device, out) = (backend.clone(), device.clone(), out.clone());
                tokio::spawn(async move {
                    out.json(match backend.request(&device, op, args).await {
                        Ok(value) => json!({ "t": "res", "id": id, "ok": true, "value": value }),
                        Err(error) => json!({ "t": "res", "id": id, "ok": false, "error": error }),
                    });
                });
            }
            Some("bye") => break,
            _ => out.json(json!({ "t": "error", "error": "bad_message" })),
        }
    }
    forward.abort();
    running.service.shutdown();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run;
    use maic_core::agents::{AgentInfo, AgentKind};
    use maic_core::workspace;
    use std::io::Read;
    use std::path::Path;
    use std::time::Duration;

    fn temp(name: &str) -> maic_core::testdir::TestDir {
        maic_core::testdir::TestDir::new("multi-ai-chat-test-drive", name)
    }

    fn toml_path(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    /// テスト用の入力：送った行が、読む側に届く。送る側を捨てると、入力の終わりになる
    struct Source {
        lines: std::sync::mpsc::Receiver<String>,
        rest: Vec<u8>,
    }

    impl Read for Source {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.rest.is_empty() {
                match self.lines.recv() {
                    Ok(line) => self.rest = format!("{line}\n").into_bytes(),
                    Err(_) => return Ok(0),
                }
            }
            let n = buf.len().min(self.rest.len());
            buf[..n].copy_from_slice(&self.rest[..n]);
            self.rest.drain(..n);
            Ok(n)
        }
    }

    /// テスト用の出力：書かれた行を、1行ずつ JSON として受け取る
    struct Sink {
        lines: mpsc::UnboundedSender<Value>,
        rest: Vec<u8>,
    }

    impl Write for Sink {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.rest.extend_from_slice(buf);
            while let Some(at) = self.rest.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.rest.drain(..=at).collect();
                let value = serde_json::from_slice(&line).expect("出力は、1行ずつの JSON であること");
                let _ = self.lines.send(value);
            }
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    struct Client {
        input: Option<std::sync::mpsc::Sender<String>>,
        output: mpsc::UnboundedReceiver<Value>,
        next_id: u64,
    }

    impl Client {
        fn send(&self, message: Value) {
            self.input.as_ref().unwrap().send(message.to_string()).unwrap();
        }

        fn raw(&self, line: &str) {
            self.input.as_ref().unwrap().send(line.to_string()).unwrap();
        }

        fn command(&self, command: Value) {
            self.send(json!({ "t": "cmd", "command": command }));
        }

        async fn next(&mut self) -> Value {
            tokio::time::timeout(Duration::from_secs(60), self.output.recv()).await.expect("時間内に届くこと").expect("出力が開いていること")
        }

        /// 条件に合う行が届くまで読む（あいだに届く行は、読み飛ばす）
        async fn line_where(&mut self, check: impl Fn(&Value) -> bool) -> Value {
            loop {
                let message = self.next().await;
                if check(&message) {
                    return message;
                }
            }
        }

        async fn event(&mut self, check: impl Fn(&Value) -> bool) -> Value {
            self.line_where(|m| m["t"] == "evt" && check(&m["event"])).await["event"].clone()
        }

        /// 状態の全体を取り直しながら、条件に合うまで待つ（返事とイベントの順は、決まっていないため）
        async fn state_where(&mut self, check: impl Fn(&Value) -> bool) -> Value {
            for _ in 0..400 {
                self.command(json!({ "type": "hello" }));
                let snapshot = self.event(|e| e["type"] == "snapshot").await;
                if check(&snapshot["state"]) {
                    return snapshot["state"].clone();
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("状態が、条件に合わなかった");
        }

        async fn ask(&mut self, op: &str, args: Value) -> Value {
            self.next_id += 1;
            let id = self.next_id;
            self.send(json!({ "t": "req", "id": id, "op": op, "args": args }));
            self.line_where(|m| m["t"] == "res" && m["id"] == id).await
        }
    }

    /// サーバー版を起動して、標準入力と標準出力の代わりの通り道で、つなぐ
    async fn start(config: Config) -> (Arc<Running>, Client, tokio::task::JoinHandle<Result<(), String>>) {
        let running = Arc::new(run::start(config, true).await.unwrap());
        let (input, lines) = std::sync::mpsc::channel();
        let (sink, output) = mpsc::unbounded_channel();
        let task = {
            let running = running.clone();
            tokio::spawn(async move { serve(&running, std::io::BufReader::new(Source { lines, rest: Vec::new() }), Sink { lines: sink, rest: Vec::new() }).await })
        };
        (running, Client { input: Some(input), output, next_id: 0 }, task)
    }

    /// Codex CLI と同じ形の出力を出す、疑似エージェント（node で動く）。本物のエージェントは、呼ばない
    const FAKE_CODEX: &str = r#"
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  const fs = require('fs');
  fs.writeFileSync('answer.txt', 'done\n');
  // 子プロセスに写った環境変数のうち、このアプリの秘密の名前のもの（あっては、いけない）を、作業フォルダの外に控える
  fs.writeFileSync(require('path').join(__dirname, 'seen-env.json'), JSON.stringify(Object.keys(process.env).filter((name) => /^MAIC_(KEY_|LICENSE_KEY)/i.test(name))));
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 10 } }));
});
"#;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_headless_engine_is_driven_by_lines_and_keeps_the_same_rules_as_a_connected_screen() {
        let data = temp("data");
        let repo = temp("repo");
        workspace::git(&repo, &["init", "-q", "-b", "main"]).unwrap();
        std::fs::write(repo.join("README.md"), "# repo\n").unwrap();
        workspace::git(&repo, &["add", "-A"]).unwrap();
        workspace::git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]).unwrap();
        let head = workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        // 設定に、入口と中継が書いてあっても、画面なしでは、開かない
        let config = Config::parse(&format!(
            "name = \"比較検証のエンジン\"\ndata_dir = \"{}\"\n\n[listen]\naddress = \"127.0.0.1:0\"\nadvertise = [\"ws://127.0.0.1:1\"]\n\n[relay]\nurl = \"wss://relay.example.com\"\n\n[agents]\nsubagents = false\n\n[[workspace]]\nname = \"bench\"\npath = \"{}\"\nconsent = [\"codex\"]\n",
            toml_path(&data),
            toml_path(&repo)
        ))
        .unwrap();
        let config = headless(config).unwrap();
        assert!(config.listen.is_none() && config.relay.is_none());
        let (running, mut client, task) = start(config).await;
        assert!(running.address.is_none() && running.notices.is_none());
        assert_eq!(*running.service.host.agent_subagents.lock().unwrap(), Some(false));

        // 最初の行は、準備ができた合図（エンジンの名前と版）
        let ready = client.next().await;
        assert_eq!((ready["t"].as_str(), ready["engine"]["kind"].as_str(), ready["engine"]["name"].as_str()), (Some("ready"), Some("server"), Some("比較検証のエンジン")));
        assert_eq!(ready["engine"]["version"], maic_core::app::VERSION);

        // コマンド：取り決めにある種類だけが通る
        client.command(json!({ "type": "hello" }));
        let snapshot = client.event(|e| e["type"] == "snapshot").await;
        assert_eq!(snapshot["state"]["protocol"], 3);
        client.command(json!({ "type": "team_sync", "team": { "members": [] } }));
        assert_eq!(client.line_where(|m| m["t"] == "refused").await, json!({ "t": "refused", "reason": "bad_command", "command": "team_sync" }));
        client.command(json!({ "type": "shell", "command": "rm -rf /" }));
        assert_eq!(client.line_where(|m| m["t"] == "refused").await["reason"], "bad_command");
        client.command(json!("hello"));
        assert_eq!(client.line_where(|m| m["t"] == "refused").await["reason"], "bad_command");
        client.raw("{broken");
        assert_eq!(client.line_where(|m| m["t"] == "error").await["error"], "bad_json");
        client.send(json!({ "t": "something" }));
        assert_eq!(client.line_where(|m| m["t"] == "error").await["error"], "bad_message");

        // 頼みごと：キーを読む・登録する、エージェントを直接動かす・登録する、端末を組み合わせる、は、無い
        for op in ["key_get", "key_set", "relay_fetch", "storage_load", "agent_run", "agent_register", "workspace_commands_set", "pairing_open", "devices", "team_get"] {
            let refused = client.ask(op, json!({})).await;
            assert_eq!((refused["ok"].as_bool(), refused["error"].as_str()), (Some(false), Some("not_allowed")), "{op}");
        }
        // キーは、登録してあるかどうかだけが見える
        let keys = client.ask("key_status", json!({})).await;
        assert_eq!(keys["value"]["available"], false);
        assert!(!keys.to_string().contains("sk-"));

        // 作業場所は、設定にあるものから、名前で選ぶだけ
        client.command(json!({ "type": "conversation_new", "id": "c1" }));
        let made = client.event(|e| e["type"] == "conversation" && e["conversation"]["id"] == "c1").await;
        let seat = made["conversation"]["seats"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(client.ask("workspace_list", json!({})).await["value"], json!([{ "name": "bench", "git": true }]));
        assert_eq!(client.ask("workspace_choose", json!({ "convId": "c1", "name": toml_path(&repo) })).await["error"], "not_allowed");
        let chosen = client.ask("workspace_choose", json!({ "convId": "c1", "name": "bench" })).await;
        assert_eq!((chosen["value"]["name"].as_str(), chosen["value"]["workspace"]["git"].as_bool()), (Some("bench"), Some(true)));

        // 比較検証の実行：登録したエージェント（ここでは、node で動く疑似エージェント）だけが、Rust 側から起動される
        let Some(node) = maic_core::os::find_in(&maic_core::os::search_dirs(), &maic_core::os::node_names()) else {
            drop(client.input.take());
            task.await.unwrap().unwrap();
            return;
        };
        let script = data.join("fake-codex.js");
        std::fs::write(&script, FAKE_CODEX).unwrap();
        // サーバー版では、API キーが環境変数にある。その形の名前を、このテストのあいだだけ置く（中身は、キーではない。接続先の名前でもないので、ほかのテストには効かない）
        std::env::set_var("MAIC_KEY_DRIVETEST", "not-a-key");
        *running.service.host.agents.lock().unwrap() =
            vec![AgentInfo { kind: AgentKind::Codex, program: node.to_string_lossy().into_owned(), prefix: vec![script.to_string_lossy().into_owned()], version: "fake 1.0".into(), isolated: false }];
        running.service.notify("agents");
        let agents = client.ask("agent_list", json!({})).await;
        assert_eq!((agents["value"][0]["kind"].as_str(), agents["value"][0]["version"].as_str()), (Some("codex"), Some("fake 1.0")));
        client.command(json!({ "type": "seat_update", "convId": "c1", "seatId": seat, "patch": { "name": "作業者", "providerId": "agent", "modelId": "codex" } }));
        // エンジンに、登録したエージェントと、作業場所と、席が伝わるまで待つ
        let of_c1 = |state: &Value| state["conversations"].as_array().and_then(|list| list.iter().find(|c| c["id"] == "c1").cloned()).unwrap_or(Value::Null);
        client
            .state_where(|state| {
                let conv = of_c1(state);
                state["models"]["agent"]["status"] == "ready" && state["models"]["agent"]["list"][0]["id"] == "codex" && conv["workspace"]["git"] == true && conv["seats"][0]["modelId"] == "codex"
            })
            .await;

        client.command(json!({ "type": "bench_start", "convId": "c1", "text": "answer.txt を作ってください", "plan": "fixed", "solo": true }));
        let state = client.state_where(|state| of_c1(state)["runs"][0]["status"].as_str().is_some_and(|status| status != "running")).await;
        let conversation = of_c1(&state);
        let run_id = conversation["runs"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(conversation["runs"][0]["bench"], json!({ "plan": "fixed", "solo": true, "base": head }));
        let branch = format!("maic/{run_id}/t1");
        match conversation["runs"][0]["status"].as_str() {
            Some("completed") => {
                // 作業は、その実行のブランチにある。作業場所のフォルダと、いまのブランチには、触れていない
                assert_eq!(conversation["runs"][0]["board"][0]["agent"]["branch"], branch.as_str());
                assert_eq!(workspace::git(&repo, &["show", &format!("{branch}:answer.txt")]).unwrap().trim(), "done");
                // トークン数が、実行の記録に入っている（費用の計算に使う）
                let work = conversation["entries"].as_array().unwrap().iter().find(|e| e["kind"] == "task").unwrap();
                assert_eq!(work["agentUsage"]["models"][0], json!({ "inputTokens": 600, "cachedInputTokens": 400, "cacheWriteTokens": 0, "outputTokens": 50, "reasoningTokens": 10 }));
                // サーバー版が環境変数から読む API キー（MAIC_KEY_…）は、エージェントの子プロセスには、写っていない
                assert_eq!(std::fs::read_to_string(data.join("seen-env.json")).unwrap(), "[]");
            }
            // 管理者の権限で動いている環境（一部の CI）では、エージェントは起動しない。その決まりが、ここでも効いている
            Some("failed") => assert!(conversation["runs"][0]["board"][0]["error"].as_str().unwrap_or_default().contains(maic_core::agents::ERR_ADMIN), "{conversation}"),
            other => panic!("思っていない終わり方：{other:?}"),
        }
        assert!(!repo.join("answer.txt").exists());
        assert_eq!(workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap().trim(), head);
        // 成果は、取り込まれていない（決めるのを、待っている）
        assert_eq!(conversation["runs"][0]["integration"]["status"], "pending");

        // 入力を閉じると、エンジンを止めて、終わる
        drop(client.input.take());
        tokio::time::timeout(Duration::from_secs(30), task).await.unwrap().unwrap().unwrap();
    }

    #[test]
    fn a_team_engine_is_not_driven_headless() {
        let team_dir = temp("team");
        let config = Config::parse(&format!("data_dir = \"{}\"\nteam = true\n", toml_path(&team_dir))).unwrap();
        assert!(headless(config).unwrap_err().starts_with(ERR_TEAM));
    }
}
