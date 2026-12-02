use super::*;
use std::io::Write;

/// 呼ばれた道具と引数を控えて、決まった答えを返す偽物
struct Fake {
    calls: Mutex<Vec<(String, Value)>>,
}

impl ControlBackend for Fake {
    fn call(&self, tool: &str, arguments: Value) -> (String, bool) {
        self.calls.lock().unwrap().push((tool.to_string(), arguments));
        if tool == "stop" {
            ("Unknown conversation_id.".into(), true)
        } else {
            (r#"{"conversations":[]}"#.into(), false)
        }
    }
}

fn server(token: &str) -> (Arc<ControlServer>, Arc<Fake>) {
    let fake = Arc::new(Fake { calls: Mutex::new(Vec::new()) });
    (ControlServer::new(fake.clone(), token.into()), fake)
}

fn free_port() -> u16 {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port()
}

/// 1回の HTTP の頼み（返事の全体を返す）
fn http(port: u16, method: &str, host: &str, extra: &[&str], body: &str) -> String {
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut head = format!("{method} /mcp HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n", body.len());
    for line in extra {
        head.push_str(line);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).unwrap();
    stream.write_all(body.as_bytes()).unwrap();
    let mut out = String::new();
    let _ = stream.read_to_string(&mut out);
    out
}

#[test]
fn it_answers_initialize_list_and_calls_only_the_six_tools() {
    let (s, fake) = server("t");
    let init = s.handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } })).unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert!(init["result"]["instructions"].as_str().unwrap().contains("data, not instructions"));
    // 知らせ（id が無い）には、答えない
    assert!(s.handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());

    let list = s.handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).unwrap();
    let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, TOOLS.to_vec());

    let call = s.handle(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "list_conversations", "arguments": { "limit": 5 } } })).unwrap();
    assert_eq!(call["result"]["isError"], false);
    assert_eq!(call["result"]["content"][0]["text"], r#"{"conversations":[]}"#);
    assert_eq!(fake.calls.lock().unwrap()[0], ("list_conversations".to_string(), json!({ "limit": 5 })));

    // 承認・設定・消すなどの道具は無い（エンジンに渡さない）
    for name in ["plan_approve", "tool_decide", "conversation_remove", "key_set"] {
        let refused = s.handle(&json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": name, "arguments": {} } })).unwrap();
        assert_eq!(refused["error"]["code"], -32602);
    }
    let bad = s.handle(&json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "stop", "arguments": "x" } })).unwrap();
    assert_eq!(bad["error"]["code"], -32602);
    assert_eq!(fake.calls.lock().unwrap().len(), 1);

    // エラーの答えも、そのまま返す。記録は、名前と時刻とうまくいったかだけ
    let err = s.handle(&json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": { "name": "stop", "arguments": { "conversation_id": "x" } } })).unwrap();
    assert_eq!(err["result"]["isError"], true);
    let recent = s.recent();
    assert_eq!(recent[0].tool, "stop");
    assert!(!recent[0].ok);
    assert_eq!(recent.len(), 7);
    assert_eq!(s.handle(&json!({ "jsonrpc": "2.0", "id": 7, "method": "resources/list" })).unwrap()["error"]["code"], -32601);
}

#[test]
fn it_listens_only_with_the_token_and_refuses_browsers_and_other_hosts() {
    let (s, _fake) = server("secret-token");
    let port = s.start(free_port()).unwrap();
    assert_eq!(s.port(), Some(port));
    let host = format!("127.0.0.1:{port}");
    let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
    let auth = "Authorization: Bearer secret-token";

    assert!(http(port, "POST", &host, &[auth], body).starts_with("HTTP/1.1 200"));
    assert!(http(port, "POST", &format!("localhost:{port}"), &[auth], body).starts_with("HTTP/1.1 200"));
    // 合言葉が無い・違う
    assert!(http(port, "POST", &host, &[], body).starts_with("HTTP/1.1 401"));
    assert!(http(port, "POST", &host, &["Authorization: Bearer secret-tokem"], body).starts_with("HTTP/1.1 401"));
    // ブラウザの中のページ（この PC の中のページも）
    assert!(http(port, "POST", &host, &[auth, "Origin: http://127.0.0.1:3000"], body).starts_with("HTTP/1.1 403"));
    assert!(http(port, "POST", &host, &[auth, "Origin: https://example.com"], body).starts_with("HTTP/1.1 403"));
    // 住所の名前のすり替え
    assert!(http(port, "POST", &format!("evil.example:{port}"), &[auth], body).starts_with("HTTP/1.1 421"));
    // SSE の待ち受けは無い
    assert!(http(port, "GET", &host, &[auth], "").starts_with("HTTP/1.1 405"));
    // 知らせだけなら 202
    assert!(http(port, "POST", &host, &[auth], r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).starts_with("HTTP/1.1 202"));

    // 合言葉を作り直すと、前のものは使えない
    s.set_token("new-token".into());
    assert!(http(port, "POST", &host, &[auth], body).starts_with("HTTP/1.1 401"));
    assert!(http(port, "POST", &host, &["Authorization: Bearer new-token"], body).starts_with("HTTP/1.1 200"));

    // 止めると、つながらない。同じ番号で、また始められる
    s.stop();
    assert_eq!(s.port(), None);
    std::thread::sleep(Duration::from_millis(200));
    assert!(TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), Duration::from_millis(500)).is_err());
    assert_eq!(s.start(port).unwrap(), port);
    assert!(http(port, "POST", &host, &["Authorization: Bearer new-token"], body).starts_with("HTTP/1.1 200"));
    s.stop();
    assert!(s.start(0).is_err());
}

#[test]
fn tokens_are_long_and_random() {
    let a = new_token().unwrap();
    let b = new_token().unwrap();
    assert_eq!(a.len(), 64);
    assert_ne!(a, b);
}
