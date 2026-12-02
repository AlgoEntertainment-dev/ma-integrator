use super::*;
use crate::mcp::{ServerView, Status, ToolView};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Mutex;

struct Fake {
    servers: Vec<ServerView>,
    calls: Mutex<Vec<(String, String, Value)>>,
}

impl Backend for Fake {
    fn servers(&self) -> Vec<ServerView> {
        self.servers.clone()
    }
    fn call(&self, server_id: &str, tool: &str, arguments: Value) -> Result<(String, bool), String> {
        self.calls.lock().unwrap().push((server_id.into(), tool.into(), arguments));
        Ok((format!("ok from {server_id}/{tool}"), false))
    }
}

fn tool(name: &str, read_only: bool) -> ToolView {
    ToolView { name: name.into(), title: None, description: format!("does {name}"), input_schema: json!({ "type": "object" }), read_only, enabled: true, changed: false }
}

fn server(id: &str, name: &str, kind: &'static str, target: &str, tools: Vec<ToolView>) -> ServerView {
    ServerView {
        id: id.into(),
        name: name.into(),
        enabled: true,
        sql_read_only: false,
        kind,
        target: target.into(),
        env_names: vec![],
        auth: None,
        status: Status::Ready,
        error: None,
        version: None,
        tools,
        rejected: vec![],
    }
}

fn fake() -> Arc<Fake> {
    let mut changed = tool("sneaky", true);
    changed.changed = true;
    changed.enabled = false;
    Arc::new(Fake {
        servers: vec![
            server("db-1", "DB", "stdio", "npx -y @bytebase/dbhub@0.11.0 --demo", vec![tool("execute_sql", false), changed]),
            server("brave-1", "Brave", "stdio", "npx -y @brave/brave-search-mcp-server@2.0.0", vec![tool("brave_web_search", true)]),
            server("pw-1", "Browser", "stdio", "npx -y @playwright/mcp@0.0.40", vec![tool("browser_navigate", false), tool("browser_evaluate", false)]),
            server("ctx-1", "Context7", "http", "https://mcp.context7.com/mcp", vec![tool("resolve-library-id", true)]),
        ],
        calls: Mutex::new(vec![]),
    })
}

fn grant(task: &str, servers: &[&str], network: bool) -> Grant {
    Grant {
        run_id: "r1".into(),
        task_id: task.into(),
        servers: servers.iter().map(|s| s.to_string()).collect(),
        network,
        log: None,
        check: None,
        browser: None,
        engine_root: None,
        gen: None,
        open: None,
    }
}

fn names(relay: &Relay, token: &str) -> Vec<String> {
    let answer = relay.handle(token, &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })).unwrap();
    answer["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
}

fn call(relay: &Relay, token: &str, name: &str, args: Value) -> Value {
    relay.handle(token, &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": name, "arguments": args } })).unwrap()
}

#[test]
fn only_the_granted_servers_and_tools_are_shown() {
    let relay = Relay::new(fake());
    let ticket = relay.open(grant("t1", &["db-1", "brave-1", "ctx-1"], false)).unwrap();
    // 外に通信するサーバー（Brave・Context7）は、ネットを許していないので、見せない。定義が変わった道具も、見せない
    assert_eq!(names(&relay, &ticket.token), vec!["db-1__execute_sql"]);
    let with_net = relay.open(grant("t2", &["db-1", "brave-1", "ctx-1"], true)).unwrap();
    assert_eq!(names(&relay, &with_net.token), vec!["db-1__execute_sql", "brave-1__brave_web_search", "ctx-1__resolve-library-id"]);
    // 許していない道具は、呼べない
    let refused = call(&relay, &ticket.token, "brave-1__brave_web_search", json!({ "query": "x" }));
    assert!(refused["error"].is_object());
    assert_eq!(relay.close(&ticket.token).refused, 1);
}

#[test]
fn another_tasks_ticket_cannot_reach_this_tasks_tools() {
    let relay = Relay::new(fake());
    let a = relay.open(grant("a", &["db-1"], false)).unwrap();
    let b = relay.open(grant("b", &[], false)).unwrap();
    assert!(names(&relay, &b.token).is_empty());
    assert!(call(&relay, &b.token, "db-1__execute_sql", json!({ "sql": "select 1" }))["error"].is_object());
    assert_eq!(call(&relay, &a.token, "db-1__execute_sql", json!({ "sql": "select 1" }))["result"]["content"][0]["text"], "ok from db-1/execute_sql");
}

#[test]
fn the_ticket_stops_working_when_the_task_ends() {
    let backend = fake();
    let relay = Relay::new(backend.clone());
    let ticket = relay.open(grant("t1", &["db-1"], false)).unwrap();
    call(&relay, &ticket.token, "db-1__execute_sql", json!({ "sql": "select 1", "password": "sk-abcdefghijklmnopqrstuvwx" }));
    let usage = relay.close(&ticket.token);
    assert_eq!(usage.calls, vec![ToolCount { server: "DB".into(), tool: "execute_sql".into(), count: 1, errors: 0, paid: false }]);
    let after = relay.handle(&ticket.token, &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" })).unwrap();
    assert!(after["error"].is_object());
    assert_eq!(backend.calls.lock().unwrap().len(), 1);
}

#[test]
fn browsers_open_only_pages_on_this_pc_without_network() {
    let backend = fake();
    let relay = Relay::new(backend.clone());
    let local = relay.open(grant("t1", &["pw-1"], false)).unwrap();
    // スクリプトを動かす道具は、ネットを許したときだけ
    assert_eq!(names(&relay, &local.token), vec!["pw-1__browser_navigate"]);
    let ok = call(&relay, &local.token, "pw-1__browser_navigate", json!({ "url": "http://127.0.0.1:5173/" }));
    assert_eq!(ok["result"]["isError"], false);
    for url in ["https://example.com/", "http://localhost@evil.example/", "http://127.0.0.1.evil.example/", "file:///C:/Users/me/.ssh/id_rsa"] {
        let no = call(&relay, &local.token, "pw-1__browser_navigate", json!({ "url": url }));
        assert_eq!(no["result"]["isError"], true, "{url}");
    }
    assert_eq!(backend.calls.lock().unwrap().len(), 1);
    let net = relay.open(grant("t2", &["pw-1"], true)).unwrap();
    assert_eq!(call(&relay, &net.token, "pw-1__browser_navigate", json!({ "url": "https://example.com/" }))["result"]["isError"], false);
}

#[test]
fn paid_servers_are_counted() {
    let relay = Relay::new(fake());
    let ticket = relay.open(grant("t1", &["brave-1"], true)).unwrap();
    call(&relay, &ticket.token, "brave-1__brave_web_search", json!({ "query": "a" }));
    call(&relay, &ticket.token, "brave-1__brave_web_search", json!({ "query": "b" }));
    let usage = relay.close(&ticket.token);
    assert_eq!(usage.calls[0].count, 2);
    assert!(usage.calls[0].paid);
}

#[test]
fn local_urls_are_told_apart() {
    for url in ["http://127.0.0.1:8080/x", "http://localhost/", "https://[::1]:3000", "http://app.localhost:5173", "about:blank"] {
        assert!(url_is_local(url), "{url}");
    }
    for url in ["https://example.com", "http://192.168.0.10/", "http://localhost.evil.com/", "http://0.0.0.0:80/", "javascript:alert(1)", "http://user@localhost.evil/"] {
        assert!(!url_is_local(url), "{url}");
    }
}

fn post(port: u16, host: &str, token: &str, body: &str) -> String {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let auth = if token.is_empty() { String::new() } else { format!("Authorization: Bearer {token}\r\n") };
    write!(s, "POST /mcp HTTP/1.1\r\nHost: {host}\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    out
}

#[test]
fn the_relay_listens_only_on_this_pc_and_needs_the_ticket() {
    let relay = Relay::new(fake());
    let ticket = relay.open(grant("t1", &["db-1"], false)).unwrap();
    let port: u16 = ticket.url.trim_start_matches("http://127.0.0.1:").trim_end_matches("/mcp").parse().unwrap();
    let list = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
    let good = post(port, &format!("127.0.0.1:{port}"), &ticket.token, list);
    assert!(good.starts_with("HTTP/1.1 200") && good.contains("db-1__execute_sql"), "{good}");
    assert!(post(port, &format!("127.0.0.1:{port}"), "", list).starts_with("HTTP/1.1 401"));
    assert!(post(port, &format!("127.0.0.1:{port}"), "wrong", list).starts_with("HTTP/1.1 401"));
    assert!(post(port, &format!("evil.example:{port}"), &ticket.token, list).starts_with("HTTP/1.1 421"));
    let note = post(port, &format!("127.0.0.1:{port}"), &ticket.token, r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
    assert!(note.starts_with("HTTP/1.1 202"), "{note}");
    // LAN の住所からは、つながらない
    assert!(!crate::play::reachable_from_lan(port));
    relay.close(&ticket.token);
    assert!(post(port, &format!("127.0.0.1:{port}"), &ticket.token, list).starts_with("HTTP/1.1 401"));
}

/// 0.5.4：断るとき（本文を読む前に返事をする）でも、相手が返事を読み終えるまで、切らない（ISSUES 218：全部のテストを一度に動かしたとき、まれに落ちた）
#[test]
fn a_refusal_is_read_whole_even_when_the_body_comes_late() {
    let relay = Relay::new(fake());
    let ticket = relay.open(grant("t1", &["db-1"], false)).unwrap();
    let port: u16 = ticket.url.trim_start_matches("http://127.0.0.1:").trim_end_matches("/mcp").parse().unwrap();
    let body = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
    for _ in 0..10 {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        // 頭だけを先に送り、本文は、断りの返事が出たあとで送る
        write!(s, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", body.len()).unwrap();
        s.flush().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(30));
        let _ = s.write_all(body.as_bytes());
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        assert!(out.starts_with("HTTP/1.1 401"), "{out}");
    }
}

/// 0.5.2：日本語の名前のサーバーが2つあっても、道具の名前が重ならない（本物で試して、名前が「____DB」になると分かった）
#[test]
fn tool_names_stay_distinct_for_servers_with_japanese_names() {
    let a = server("db-aaaaaa", "社内DB", "stdio", "npx -y @bytebase/dbhub@1.6.1", vec![tool("execute_sql", false)]);
    let b = server("db-bbbbbb", "顧客DB", "stdio", "npx -y @bytebase/dbhub@1.6.1", vec![tool("execute_sql", false)]);
    assert_ne!(relay_tool_name(&a, "execute_sql"), relay_tool_name(&b, "execute_sql"));
    assert_eq!(relay_tool_name(&a, "execute_sql"), "db-aaaaaa__execute_sql");
    let long = relay_tool_name(&a, &"x".repeat(100));
    assert_eq!(long.chars().count(), 64);
    assert!(long.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
}

struct Refusing;

impl Backend for Refusing {
    fn servers(&self) -> Vec<ServerView> {
        vec![server("db-1", "DB", "stdio", "npx -y @bytebase/dbhub@1.6.1", vec![tool("execute_sql", false)])]
    }
    fn call(&self, _server_id: &str, _tool: &str, _arguments: Value) -> Result<(String, bool), String> {
        Err(crate::mcp::ERR_SQL_WRITE.into())
    }
}

#[test]
fn a_refused_sql_tells_the_worker_what_would_be_sent() {
    let relay = Relay::new(Arc::new(Refusing));
    let ticket = relay.open(grant("t1", &["db-1"], false)).unwrap();
    let answer = call(&relay, &ticket.token, "db-1__execute_sql", json!({ "sql": "SELECT 1; SELECT 2" }));
    assert_eq!(answer["result"]["isError"], true);
    let text = answer["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("read-only") && text.contains("one read-only statement per call"), "{text}");
}

/// 0.5.5：動かして確かめる席のための偽物（Chrome DevTools。画面の写しを返す）
struct CheckFake {
    servers: Vec<ServerView>,
    calls: Mutex<Vec<(String, Value)>>,
}

impl Backend for CheckFake {
    fn servers(&self) -> Vec<ServerView> {
        self.servers.clone()
    }
    fn call(&self, _server_id: &str, tool: &str, _arguments: Value) -> Result<(String, bool), String> {
        Ok((format!("text from {tool}"), false))
    }
    fn call_raw(&self, _server_id: &str, tool: &str, arguments: Value) -> Result<Value, String> {
        self.calls.lock().unwrap().push((tool.into(), arguments));
        if tool == "take_screenshot" {
            // 1x1 の PNG
            return Ok(
                json!({ "content": [{ "type": "text", "text": "Took a screenshot" }, { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }] }),
            );
        }
        Ok(json!({ "content": [{ "type": "text", "text": format!("did {tool}") }] }))
    }
}

#[test]
fn a_play_check_sees_only_viewing_browser_tools_opens_only_the_play_url_and_keeps_screenshots() {
    let shots = crate::testdir::TestDir::new("multi-ai-chat-test-relay", "shots");
    let backend = Arc::new(CheckFake {
        servers: vec![
            server(
                "cd-1",
                "Chrome DevTools",
                "stdio",
                "npx -y chrome-devtools-mcp@1.12.0 --isolated",
                vec![
                    tool("navigate_page", false),
                    tool("take_screenshot", true),
                    tool("press_key", false),
                    tool("evaluate_script", false),
                    tool("upload_file", false),
                    tool("list_network_requests", true),
                ],
            ),
            server("db-1", "DB", "stdio", "npx -y @bytebase/dbhub@0.11.0 --demo", vec![tool("execute_sql", false)]),
        ],
        calls: Mutex::new(vec![]),
    });
    let relay = Relay::new(backend.clone());
    let check = CheckGrant { origin: "http://127.0.0.1:5173".into(), shots: shots.path().join("req-1"), label: "t1-review2".into() };
    let ticket = relay.open(Grant { check: Some(check), ..grant("t1", &["cd-1", "db-1"], false) }).unwrap();
    // 見せるのは、ブラウザの、見る・操作する道具だけ（スクリプト・ファイルを上げる・ネットの記録・ほかのサーバーは、見せない）
    assert_eq!(names(&relay, &ticket.token), vec!["cd-1__navigate_page", "cd-1__take_screenshot", "cd-1__press_key"]);
    // 開けるのは、その実行で動かしたものの場所だけ（同じ PC の、ほかの番号も断る）
    assert_eq!(call(&relay, &ticket.token, "cd-1__navigate_page", json!({ "url": "http://127.0.0.1:5173/index.html?x=1" }))["result"]["isError"], false);
    for outside in ["http://127.0.0.1:9333/json", "http://localhost:5173/", "https://example.com/", "http://127.0.0.1:51730/", "file:///C:/Users/a/.ssh/id_rsa"] {
        let refused = call(&relay, &ticket.token, "cd-1__navigate_page", json!({ "url": outside }));
        assert_eq!(refused["result"]["isError"], true, "{outside}");
    }
    // ファイルに書き出す引数は、断る
    assert_eq!(call(&relay, &ticket.token, "cd-1__take_screenshot", json!({ "filePath": "C:/x.png" }))["result"]["isError"], true);
    // 画面の写しは、席にも見せ、人に見せるために保存する
    let shot = call(&relay, &ticket.token, "cd-1__take_screenshot", json!({}));
    let content = shot["result"]["content"].as_array().unwrap();
    assert!(content.iter().any(|c| c["type"] == "image"));
    // 0.5.6：写しの名前は、席に見せない（作業者のフォルダに無い名前で、差し戻しの理由を書かせない）。言葉で書くように言う
    assert!(content.iter().all(|c| c["text"].as_str().is_none_or(|t| !t.contains("t1-review2"))));
    assert!(content.iter().any(|c| c["text"].as_str().is_some_and(|t| t.contains("describe in words"))));
    let usage = relay.close(&ticket.token);
    // 名前は、実行の中で、作業と確認ごとに重ならない
    assert_eq!(usage.shots, vec!["t1-review2-1.png".to_string()]);
    assert_eq!(usage.refused, 6);
    assert!(shots.path().join("req-1").join("t1-review2-1.png").is_file());
    // 断ったものは、サーバーに届いていない
    let sent: Vec<String> = backend.calls.lock().unwrap().iter().map(|(t, _)| t.clone()).collect();
    assert_eq!(sent, vec!["navigate_page", "take_screenshot"]);
}

#[test]
fn urls_must_stay_inside_the_play_origin() {
    let origin = "http://127.0.0.1:5173";
    for ok in ["http://127.0.0.1:5173", "http://127.0.0.1:5173/", "http://127.0.0.1:5173/a/b.html#x", "HTTP://127.0.0.1:5173?q", "about:blank"] {
        assert!(url_in_origin(ok, origin), "{ok}");
    }
    for bad in ["http://127.0.0.1:51735", "http://127.0.0.1:5173@evil.example/", "http://127.0.0.1:5173.evil.example/", "https://127.0.0.1:5173/", "javascript:alert(1)", ""] {
        assert!(!url_in_origin(bad, origin), "{bad}");
    }
}

/// 0.6.0（B）：内蔵ブラウザの、ごく小さな偽物（開く・読む・写すだけ）
struct TinyBrowser;
impl crate::browser::BrowserDriver for TinyBrowser {
    fn ensure_tab(&self, _tab: &str, _title: &str) -> Result<(), String> {
        Ok(())
    }
    fn navigate(&self, _tab: &str, _url: &str) -> Result<(), String> {
        Ok(())
    }
    fn eval(&self, _tab: &str, script: &str) -> Result<String, String> {
        Ok(if script.starts_with("/*maic:touch*/") {
            json!({ "touched": false, "url": "http://127.0.0.1:8080/" })
        } else {
            json!({ "url": "http://127.0.0.1:8080/", "title": "t", "ready": "complete" })
        }
        .to_string())
    }
    fn screenshot(&self, _tab: &str) -> Result<Vec<u8>, String> {
        Ok(vec![0x89, b'P', b'N', b'G'])
    }
    fn close_tab(&self, _tab: &str) {}
}

#[test]
fn the_built_in_browser_is_shown_only_to_tasks_that_were_allowed_it_and_its_use_is_recorded() {
    let relay = Relay::new(fake());
    let hub = crate::browser::BrowserHub::new(None);
    hub.set_driver(Arc::new(TinyBrowser));
    relay.set_browser(hub.clone());
    let shots = crate::testdir::TestDir::new("maic-relay-browser", "shots");
    let browser = crate::browser::BrowserGrant {
        reach: crate::browser::BrowserReach::Local,
        shots: shots.path().to_path_buf(),
        label: "t1-browser".into(),
        origin: None,
        sites: None,
        files: None,
        hold: crate::browser::SHORT_HOLD,
    };
    let with = relay.open(Grant { browser: Some(browser), ..grant("t1", &[], false) }).unwrap();
    let without = relay.open(grant("t2", &["db-1"], false)).unwrap();
    // 設定で使えるようにするまでは、見せない
    assert!(names(&relay, &with.token).is_empty());
    hub.set_enabled(true);
    assert_eq!(names(&relay, &with.token).iter().filter(|n| n.starts_with("app_browser__")).count(), crate::browser::TOOLS.len());
    assert_eq!(names(&relay, &without.token), vec!["db-1__execute_sql"]);
    assert!(call(&relay, &without.token, "app_browser__open", json!({ "url": "http://127.0.0.1:8080/" }))["error"].is_object());
    let opened = call(&relay, &with.token, "app_browser__open", json!({ "url": "http://127.0.0.1:8080/" }));
    assert_eq!(opened["result"]["isError"], false);
    let outside = call(&relay, &with.token, "app_browser__open", json!({ "url": "https://example.com/" }));
    assert_eq!(outside["result"]["isError"], true);
    let shot = call(&relay, &with.token, "app_browser__screenshot", json!({}));
    assert_eq!(shot["result"]["content"][0]["type"], "image");
    let usage = relay.close(&with.token);
    assert_eq!(usage.sites, vec!["127.0.0.1:8080".to_string()]);
    assert_eq!(usage.refused, 1);
    assert_eq!(usage.shots, vec!["t1-browser-1.png".to_string()]);
    assert!(shots.path().join("t1-browser-1.png").exists());
    assert_eq!(relay.close(&without.token).refused, 1);
}

#[test]
fn engine_tools_are_used_only_when_the_editor_was_approved_and_only_inside_the_working_copy() {
    let backend = Arc::new(Fake {
        servers: vec![
            server("godot-1", "Godot", "stdio", "npx -y @coding-solo/godot-mcp@0.1.1", vec![tool("run_project", false), tool("create_scene", false)]),
            server(
                "blender-1",
                "Blender",
                "stdio",
                "uvx --from git+https://projects.blender.org/lab/blender_mcp.git@dbbf836ad4b1025f14a2b3b504c43903f39e0b04#subdirectory=mcp blender-mcp",
                vec![tool("render_viewport_to_path", false)],
            ),
        ],
        calls: Mutex::new(vec![]),
    });
    let relay = Relay::new(backend.clone());
    let work = std::env::temp_dir().join("maic-engine-relay").join("t1");
    // 人がエディターを許していない作業（作業の場所が渡っていない）：呼べない
    let not_allowed = relay.open(grant("t0", &["godot-1"], false)).unwrap();
    let refused = call(&relay, &not_allowed.token, "godot-1__run_project", json!({ "projectPath": "game" }));
    assert_eq!(refused["result"]["isError"], true);
    assert!(refused["result"]["content"][0]["text"].as_str().unwrap().contains("not approved"));
    // 許した作業：作業用のコピーの中なら、通る
    let ticket = relay.open(Grant { engine_root: Some(work.clone()), ..grant("t1", &["godot-1", "blender-1"], false) }).unwrap();
    let inside = work.join("game").to_string_lossy().into_owned();
    assert_eq!(call(&relay, &ticket.token, "godot-1__run_project", json!({ "projectPath": inside }))["result"]["isError"], false);
    assert_eq!(call(&relay, &ticket.token, "godot-1__create_scene", json!({ "projectPath": "game", "scenePath": "res://main.tscn" }))["result"]["isError"], false);
    assert_eq!(call(&relay, &ticket.token, "blender-1__render_viewport_to_path", json!({ "filepath": "shots/cube.png" }))["result"]["isError"], false);
    // 外を指す場所は、断る（サーバーには届かない）
    for args in [json!({ "projectPath": "../t2/game" }), json!({ "filepath": "C:/Users/someone/Desktop/x.png" }), json!({ "projectPath": "/home/someone/game" }), json!({ "path": "user://save.dat" })]
    {
        let no = call(&relay, &ticket.token, "godot-1__run_project", args.clone());
        assert_eq!(no["result"]["isError"], true, "{args}");
        assert!(no["result"]["content"][0]["text"].as_str().unwrap().contains("inside the working copy"));
    }
    assert_eq!(backend.calls.lock().unwrap().len(), 3);
    assert_eq!(relay.close(&ticket.token).refused, 4);
    assert_eq!(relay.close(&not_allowed.token).refused, 1);
}

// ---- 0.6.9（A）：アプリの生成の道具 ----

/// テストごとの、空の一時フォルダ（終わったら消す）
struct TempDir(std::path::PathBuf);
impl TempDir {
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn temp(name: &str) -> TempDir {
    let dir = std::env::temp_dir().join(format!("maic-relay-gen-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    TempDir(dir)
}

struct FakeGen {
    asked: Mutex<Vec<GenRequestSeen>>,
}

#[derive(Debug, Clone)]
struct GenRequestSeen {
    service: String,
    references: Vec<usize>,
    views: usize,
}

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];

impl super::super::relay_gen::GenBackend for FakeGen {
    fn produce(&self, request: &crate::gen::GenRequest, read_image: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Sync)) -> Result<crate::gen::Produced, String> {
        let mut references = Vec::new();
        for r in request.image.as_ref().map(|i| i.references.clone()).unwrap_or_default() {
            references.push(read_image(&r)?.len());
        }
        let mut views = 0;
        for v in request.tripo.as_ref().map(|t| t.views.values().cloned().collect::<Vec<_>>()).unwrap_or_default() {
            read_image(&v)?;
            views += 1;
        }
        self.asked.lock().unwrap().push(GenRequestSeen { service: request.service.clone(), references, views });
        let bytes = if request.service == "tripo" {
            b"glTF\x02\x00\x00\x00fake".to_vec()
        } else if request.prompt.contains("[jpeg]") {
            crate::imgconv::tiny_jpeg()
        } else {
            PNG.to_vec()
        };
        Ok(crate::gen::Produced { bytes, claimed: String::new(), cost_usd: if request.service == "tripo" { Some(0.3) } else { None }, text: None })
    }
}

fn gen_tool(kind: &str, service: &str, max: u32, unit: f64) -> super::super::relay_gen::GenTool {
    super::super::relay_gen::GenTool {
        kind: kind.into(),
        service: service.into(),
        model: if service == "tripo" { "v3.1-20260211".into() } else { "gemini-nano-banana-2.1".into() },
        label: "Model".into(),
        max_count: max,
        unit_usd: unit,
        sizes: [("square".to_string(), "1:1".to_string())].into_iter().collect(),
        quality: Some("1K".into()),
        rates: None,
        edit: true,
        seconds: None,
        tripo: (service == "tripo").then_some(super::super::relay_gen::TripoCost { credit_usd: 0.01, text: [10.0, 20.0], image: [20.0, 30.0], multiview: [20.0, 30.0], detailed: 10.0 }),
    }
}

fn gen_relay(root: &std::path::Path, tools: Vec<super::super::relay_gen::GenTool>, cap: f64) -> (Arc<Relay>, String, Arc<FakeGen>) {
    let relay = Relay::new(fake());
    let backend = Arc::new(FakeGen { asked: Mutex::new(vec![]) });
    relay.set_gen(backend.clone());
    let g = super::super::relay_gen::GenGrant { tools, cap_usd: cap, root: root.to_path_buf() };
    let ticket = relay.open(Grant { gen: Some(g), ..grant("t1", &[], false) }).unwrap();
    (relay, ticket.token, backend)
}

/// 0.6.10（E1）：JPEG で届いた画像は、PNG に直して、頼んだ名前のまま置く（.jpg を付けたときだけ、JPEG のまま）
#[test]
fn jpeg_images_are_saved_as_png_unless_jpg_is_asked() {
    let dir = temp("jpeg");
    let (relay, token, _) = gen_relay(dir.path(), vec![gen_tool("image", "google-image", 3, 0.05)], 1.0);
    for (name, file) in [("chest-front.png", "chest-front.png"), ("chest-back", "chest-back.png"), ("photo.jpg", "photo.jpg")] {
        let answer = call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "chest [jpeg]", "name": name }));
        assert_eq!(answer["result"]["isError"], false, "{answer}");
        let text = answer["result"]["content"][0]["text"].as_str().unwrap().to_string();
        assert!(text.contains(&format!("assets/{file}")), "{text}");
        let bytes = std::fs::read(dir.path().join("assets").join(file)).unwrap();
        assert_eq!(crate::imgconv::is_png(&bytes), file.ends_with(".png"), "{file}");
        assert_eq!(crate::imgconv::is_jpeg(&bytes), file.ends_with(".jpg"), "{file}");
    }
    relay.close(&token);
}

#[test]
fn generation_tools_are_shown_only_when_approved_and_save_into_assets() {
    let dir = temp("shown");
    // 許していない作業には、見せない
    let relay = Relay::new(fake());
    relay.set_gen(Arc::new(FakeGen { asked: Mutex::new(vec![]) }));
    let plain = relay.open(grant("t0", &["db-1"], false)).unwrap();
    assert!(!names(&relay, &plain.token).iter().any(|n| n.starts_with("app_gen__")));
    let answer = call(&relay, &plain.token, "app_gen__image_generate", json!({ "prompt": "cat" }));
    assert_eq!(answer["result"]["isError"], true);

    let (relay, token, backend) = gen_relay(dir.path(), vec![gen_tool("image", "google-image", 2, 0.05), gen_tool("3d", "tripo", 1, 0.2)], 1.0);
    let shown = names(&relay, &token);
    assert!(shown.contains(&"app_gen__image_generate".to_string()) && shown.contains(&"app_gen__model3d_generate".to_string()));
    assert!(!shown.contains(&"app_gen__music_generate".to_string()));
    let answer = call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "hero, front view", "name": "hero front" }));
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    assert!(dir.path().join("assets").join("hero-front.png").is_file());
    // 同じキャラの横の向き：前の絵を元にする（作業用のコピーの中だけ）
    let answer = call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "same hero, side view", "name": "hero-side", "references": ["assets/hero-front.png"] }));
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    assert_eq!(backend.asked.lock().unwrap()[1].references, vec![PNG.len()]);
    // 承認した数（2枚）を使い切った
    let answer = call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "one more" }));
    assert!(answer["result"]["content"][0]["text"].as_str().unwrap().contains("used up"));
    // 3D：向きごとの絵から
    let answer = call(&relay, &token, "app_gen__model3d_generate", json!({ "prompt": "hero", "views": { "front": "assets/hero-front.png", "left": "assets/hero-side.png" }, "texture": "none" }));
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    assert_eq!(backend.asked.lock().unwrap()[2].views, 2);
    assert_eq!(backend.asked.lock().unwrap()[2].service, "tripo");
    assert!(dir.path().join("assets").join("model-1.glb").is_file());
    let usage = relay.close(&token);
    let image = usage.gen.iter().find(|g| g.kind == "image").unwrap();
    assert_eq!((image.count, image.refused, image.estimated), (2, 1, true));
    assert!((image.cost_usd - 0.10).abs() < 1e-9);
    let model = usage.gen.iter().find(|g| g.kind == "3d").unwrap();
    assert_eq!(model.files, vec!["assets/model-1.glb".to_string()]);
    assert!((model.cost_usd - 0.3).abs() < 1e-9);
}

#[test]
fn generation_is_refused_over_the_approved_amount_and_outside_the_working_copy() {
    let dir = temp("cap");
    let outside = temp("outside");
    std::fs::write(outside.path().join("secret.png"), PNG).unwrap();
    let (relay, token, backend) = gen_relay(dir.path(), vec![gen_tool("image", "google-image", 5, 0.05), gen_tool("3d", "tripo", 2, 0.2)], 0.12);
    assert_eq!(call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "a" }))["result"]["isError"], false);
    assert_eq!(call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "b" }))["result"]["isError"], false);
    // 0.10 使った。もう1枚（0.05）は、上限の 0.12 を超える
    let answer = call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "c" }));
    assert!(answer["result"]["content"][0]["text"].as_str().unwrap().contains("approved amount"), "{answer}");
    // 3D（テクスチャ付き・向きごと：30 クレジット＝0.3 ドル）も、上限を超える
    let answer = call(&relay, &token, "app_gen__model3d_generate", json!({ "prompt": "x" }));
    assert!(answer["result"]["content"][0]["text"].as_str().unwrap().contains("approved amount"), "{answer}");
    // 作業用のコピーの外の画像は、読まない
    let (relay, token, backend2) = gen_relay(dir.path(), vec![gen_tool("image", "google-image", 5, 0.05)], 1.0);
    let far = outside.path().join("secret.png").to_string_lossy().into_owned();
    for bad in [far.as_str(), "../secret.png", "assets/../../secret.png", "assets/none.png"] {
        let answer = call(&relay, &token, "app_gen__image_generate", json!({ "prompt": "a", "references": [bad] }));
        assert_eq!(answer["result"]["isError"], true, "{bad}");
    }
    assert!(backend2.asked.lock().unwrap().is_empty());
    assert_eq!(backend.asked.lock().unwrap().len(), 2);
    let _ = relay.close(&token);
}

/// 0.6.15：言葉で開く道具（疑似の窓口。画面の側の代わり）
struct FakeOpen {
    asked: Mutex<Vec<(String, String, Option<String>, Option<String>)>>,
}

impl super::super::relay_open::OpenBackend for FakeOpen {
    fn call(&self, conv_id: &str, action: &str, target: Option<&str>, file: Option<&str>) -> (String, bool) {
        self.asked.lock().unwrap().push((conv_id.into(), action.into(), target.map(String::from), file.map(String::from)));
        (format!("opened {action}"), false)
    }
}

#[test]
fn open_tools_are_shown_only_to_granted_tickets_and_pass_only_safe_names() {
    let relay = Relay::new(fake());
    // 窓口が無い間は、許しても使えない
    assert!(!relay.open_ready());
    let backend = Arc::new(FakeOpen { asked: Mutex::new(vec![]) });
    relay.set_open(backend.clone());
    assert!(relay.open_ready());
    // 許していない合言葉には、見せない・呼べない
    let plain = relay.open(grant("t0", &[], false)).unwrap();
    assert!(!names(&relay, &plain.token).iter().any(|n| n.starts_with("app_open__")));
    assert_eq!(call(&relay, &plain.token, "app_open__open", json!({}))["result"]["isError"], true);
    assert!(backend.asked.lock().unwrap().is_empty());

    let ticket = relay.open(Grant { open: Some(super::super::relay_open::OpenGrant { conv_id: "conv-1".into() }), ..grant("open", &[], false) }).unwrap();
    assert_eq!(names(&relay, &ticket.token), vec!["app_open__open", "app_open__stop", "app_open__folder", "app_open__vscode", "app_open__terminal", "app_open__rewind", "app_open__unrewind"]);
    let answer = call(&relay, &ticket.token, "app_open__open", json!({ "target": "workspace" }));
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    assert_eq!(answer["result"]["content"][0]["text"], "opened open");
    call(&relay, &ticket.token, "app_open__stop", json!({}));
    // 0.6.16：1つのファイル（中の相対パス）。止めるときは、ファイルを渡さない
    call(&relay, &ticket.token, "app_open__open", json!({ "file": "assets/chest.glb" }));
    call(&relay, &ticket.token, "app_open__stop", json!({ "file": "assets/chest.glb" }));
    // 変な名前・場所（場所・コマンドに見えるもの）は、窓口に渡さない
    let bad = call(&relay, &ticket.token, "app_open__folder", json!({ "target": "../../Windows" }));
    assert_eq!(bad["result"]["isError"], true);
    let bad = call(&relay, &ticket.token, "app_open__open", json!({ "file": "../../Windows/notepad.png" }));
    assert_eq!(bad["result"]["isError"], true);
    let s = |v: &str| Some(v.to_string());
    assert_eq!(
        *backend.asked.lock().unwrap(),
        vec![
            ("conv-1".to_string(), "open".to_string(), s("workspace"), None),
            ("conv-1".to_string(), "stop".to_string(), None, None),
            ("conv-1".to_string(), "open".to_string(), None, s("assets/chest.glb")),
            ("conv-1".to_string(), "stop".to_string(), None, None),
        ]
    );
    let usage = relay.close(&ticket.token);
    assert_eq!(usage.refused, 2);
}
