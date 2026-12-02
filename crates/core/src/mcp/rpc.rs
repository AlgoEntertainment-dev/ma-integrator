//! MCP のやりとりの形（JSON-RPC の組み立てと、読み取り）。通信はしない。
//!
//! 仕様は 2026-07-28 版（https://modelcontextprotocol.io/specification/2026-07-28）で確かめた。
//! - 新しい形（2026-07-28 から）：つなぐ前の挨拶（initialize）は、無い。**毎回の要求**の `params._meta` に、版・クライアントの名前・できることを書く。
//!   サーバーは、`server/discover` で、対応している版を答える。結果には `resultType`（"complete" か "input_required"）が付く
//! - 古い形（2025-11-25 まで）：最初に `initialize` を送り、`notifications/initialized` を送ってから、使う
//! - 両方に対応するクライアントは、新しい形を先に試して、だめなら古い形に下がる（下がるかどうかは、通信の種類ごとの決まり。stdio.rs・http.rs）

use base64::Engine as _;
use serde_json::{json, Map, Value};

/// 新しい形の版（毎回の要求に書く）と、古い形で名乗る版
pub const MODERN_VERSION: &str = "2026-07-28";
pub const LEGACY_VERSION: &str = "2025-11-25";

pub const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
pub const META_CLIENT: &str = "io.modelcontextprotocol/clientInfo";
pub const META_CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";

/// 仕様が決めているエラーの番号（この範囲のエラーが返ってきたら、相手は、新しい形のサーバー）
pub const ERR_HEADER_MISMATCH: i64 = -32020;
pub const ERR_MISSING_CAPABILITY: i64 = -32021;
pub const ERR_UNSUPPORTED_VERSION: i64 = -32022;

/// 1つのサーバーから受け取る道具の数・説明の長さ・引数の形の大きさの上限（大きすぎるものは、受け取らない）
pub const MAX_TOOLS: usize = 200;
pub const MAX_DESCRIPTION: usize = 2000;
pub const MAX_SCHEMA_BYTES: usize = 20_000;
/// 道具の結果として受け取る文字数の上限
pub const MAX_RESULT_CHARS: usize = 100_000;

/// サーバーが、どちらの形で話すか
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Era {
    /// 新しい形（版つき）
    Modern(String),
    /// 古い形（挨拶で決まった版）
    Legacy(String),
}

impl Era {
    pub fn version(&self) -> &str {
        match self {
            Era::Modern(v) | Era::Legacy(v) => v,
        }
    }
}

fn client_info() -> Value {
    json!({ "name": crate::app::SLUG, "version": crate::app::VERSION })
}

/// 要求を作る。新しい形では、params の `_meta` に、版・名前・できること（何も無い）を入れる
pub fn request(id: u64, method: &str, params: Value, era: &Era) -> Value {
    let mut params = match params {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    if let Era::Modern(version) = era {
        let mut meta = match params.remove("_meta") {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        meta.insert(META_VERSION.into(), json!(version));
        meta.insert(META_CLIENT.into(), client_info());
        // サーバーからの頼みごと（聞き返し・サンプリング・roots）には、対応していない
        meta.insert(META_CAPABILITIES.into(), json!({}));
        params.insert("_meta".into(), Value::Object(meta));
    }
    let mut message = json!({ "jsonrpc": "2.0", "id": id, "method": method });
    if !params.is_empty() || matches!(era, Era::Modern(_)) {
        message["params"] = Value::Object(params);
    }
    message
}

/// 古い形の、最初の挨拶
pub fn initialize_request(id: u64) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": { "protocolVersion": LEGACY_VERSION, "capabilities": {}, "clientInfo": client_info() },
    })
}

pub fn initialized_notification() -> Value {
    json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })
}

/// 取り消しの知らせ（stdio で、待つのをやめたとき）
pub fn cancelled_notification(id: u64) -> Value {
    json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": id } })
}

/// 応答のエラーが、「新しい形のサーバーが返すもの」か（仕様が決めた番号）
pub fn is_modern_error(error: &Value) -> bool {
    matches!(error.get("code").and_then(Value::as_i64), Some(ERR_HEADER_MISMATCH | ERR_MISSING_CAPABILITY | ERR_UNSUPPORTED_VERSION))
}

/// 「その版には、対応していない」というエラーに書いてある、対応している版
pub fn supported_versions(error: &Value) -> Vec<String> {
    error.get("data").and_then(|d| d.get("supported")).and_then(Value::as_array).map(|list| list.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// エラーを、短い文にする
pub fn error_text(error: &Value) -> String {
    let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
    let message = error.get("message").and_then(Value::as_str).unwrap_or("error");
    format!("mcp_error {code}: {}", message.chars().take(500).collect::<String>())
}

/// サーバーが教えてきた道具
#[derive(Debug, Clone, PartialEq)]
pub struct ToolInfo {
    pub name: String,
    pub title: Option<String>,
    pub description: String,
    pub input_schema: Value,
    /// サーバーが「読むだけ」と言っているか（参考。これだけでは、信用しない）
    pub read_only: bool,
    /// 引数のうち、HTTP のヘッダーにも写すもの（引数の場所 → ヘッダーの名前の、うしろの部分）。HTTP のときだけ使う
    pub headers: Vec<(Vec<String>, String)>,
}

/// `tools/list` の結果を読む。形のおかしい道具は、外す（外した理由を返す）。次のページがあれば、その印も返す
pub fn parse_tools(result: &Value) -> (Vec<ToolInfo>, Vec<String>, Option<String>) {
    let mut tools = Vec::new();
    let mut rejected = Vec::new();
    for item in result.get("tools").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        let Some(name) = item.get("name").and_then(Value::as_str).filter(|n| !n.is_empty() && n.len() <= 200) else {
            rejected.push("（名前の無い道具）".to_string());
            continue;
        };
        let schema = item.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object" }));
        if !schema.is_object() || schema.to_string().len() > MAX_SCHEMA_BYTES {
            rejected.push(format!("{name}：引数の形が、読めないか、大きすぎます"));
            continue;
        }
        let headers = match header_params(&schema) {
            Ok(headers) => headers,
            Err(reason) => {
                rejected.push(format!("{name}：{reason}"));
                continue;
            }
        };
        tools.push(ToolInfo {
            name: name.to_string(),
            title: item.get("title").and_then(Value::as_str).or_else(|| item.get("annotations").and_then(|a| a.get("title")).and_then(Value::as_str)).map(|t| t.chars().take(100).collect()),
            description: item.get("description").and_then(Value::as_str).unwrap_or_default().chars().take(MAX_DESCRIPTION).collect(),
            input_schema: schema,
            read_only: item.get("annotations").and_then(|a| a.get("readOnlyHint")).and_then(Value::as_bool).unwrap_or(false),
            headers,
        });
        if tools.len() >= MAX_TOOLS {
            break;
        }
    }
    let next = result.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_string);
    (tools, rejected, next)
}

/// HTTP の「フィールドの名前」に使える文字か（RFC 9110 の tchar）
fn is_token(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// 引数の形の中の `x-mcp-header`（その引数を、HTTP のヘッダーにも写す、という印）を集める。
/// 仕様の決まりに合わない印があれば、その道具は使わない（エラーを返す）：
/// 名前が空でない・ヘッダーの名前に使える文字だけ・大文字小文字を区別せずに重ならない・基本の型（文字・整数・真偽）だけ・
/// `properties` だけをたどって届く場所にあること
fn header_params(schema: &Value) -> Result<Vec<(Vec<String>, String)>, String> {
    fn walk(schema: &Value, path: &mut Vec<String>, out: &mut Vec<(Vec<String>, String)>, reachable: bool) -> Result<(), String> {
        let Some(object) = schema.as_object() else { return Ok(()) };
        if let Some(mark) = object.get("x-mcp-header") {
            let name = mark.as_str().ok_or("x-mcp-header が、文字ではありません")?;
            if !reachable || path.is_empty() {
                return Err("x-mcp-header が、使えない場所にあります".into());
            }
            if !is_token(name) {
                return Err("x-mcp-header の名前に、使えない文字があります".into());
            }
            if !matches!(object.get("type").and_then(Value::as_str), Some("string" | "integer" | "boolean")) {
                return Err("x-mcp-header は、文字・整数・真偽の引数にだけ、付けられます".into());
            }
            if out.iter().any(|(_, other)| other.eq_ignore_ascii_case(name)) {
                return Err("x-mcp-header の名前が、重なっています".into());
            }
            out.push((path.clone(), name.to_string()));
        }
        for (key, child) in object {
            match key.as_str() {
                "properties" => {
                    for (name, property) in child.as_object().into_iter().flatten() {
                        path.push(name.clone());
                        walk(property, path, out, reachable)?;
                        path.pop();
                    }
                }
                // 配列・組み合わせ・条件・参照の中は、「届かない場所」。そこに印があれば、決まりに合わない
                "items" | "prefixItems" | "oneOf" | "anyOf" | "allOf" | "not" | "if" | "then" | "else" | "$defs" | "definitions" | "additionalProperties" | "patternProperties" => {
                    let children: Vec<&Value> = match child {
                        Value::Array(list) => list.iter().collect(),
                        Value::Object(map) if matches!(key.as_str(), "$defs" | "definitions" | "patternProperties") => map.values().collect(),
                        other => vec![other],
                    };
                    for inner in children {
                        walk(inner, path, out, false)?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(schema, &mut Vec::new(), &mut out, true)?;
    Ok(out)
}

/// ヘッダーの値にする。そのまま入れられない値（ASCII でない・前後に空白・改行など・「=?base64?…?=」の形）は、決まった形で包む
pub fn header_value(value: &str) -> String {
    let plain = !value.is_empty()
        && value.bytes().all(|b| (0x21..=0x7e).contains(&b) || b == b' ' || b == b'\t')
        && !value.starts_with([' ', '\t'])
        && !value.ends_with([' ', '\t'])
        && !(value.starts_with("=?base64?") && value.ends_with("?="));
    if plain {
        value.to_string()
    } else {
        format!("=?base64?{}?=", base64::engine::general_purpose::STANDARD.encode(value.as_bytes()))
    }
}

/// 道具を呼ぶときに、引数から作るヘッダー（`Mcp-Param-名前: 値`）。値が無い・null の引数は、付けない
pub fn param_headers(tool: &ToolInfo, arguments: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (path, name) in &tool.headers {
        let mut at = arguments;
        let mut found = true;
        for step in path {
            match at.get(step) {
                Some(next) => at = next,
                None => {
                    found = false;
                    break;
                }
            }
        }
        if !found {
            continue;
        }
        let text = match at {
            Value::String(s) => s.clone(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) if n.is_i64() || n.is_u64() => n.to_string(),
            _ => continue,
        };
        out.push((format!("Mcp-Param-{name}"), header_value(&text)));
    }
    out
}

/// `tools/call` の結果を、AI に返す文にする。返すのは（文、失敗か）。
/// 文の部品は、そのまま。画像・音声は、「あった」ことだけ。リソースは、文があれば、その文。
/// 追加の入力を求める結果（input_required）には、対応していないので、失敗として返す
pub fn call_result_text(result: &Value) -> (String, bool) {
    if result.get("resultType").and_then(Value::as_str) == Some("input_required") {
        return ("このサーバーは、道具を動かす途中で、追加の入力を求めました。このアプリは、まだ、それに対応していません。".to_string(), true);
    }
    let mut parts: Vec<String> = Vec::new();
    for item in result.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        match item.get("type").and_then(Value::as_str) {
            Some("text") => parts.push(item.get("text").and_then(Value::as_str).unwrap_or_default().to_string()),
            Some("image") => parts.push("（画像が返ってきましたが、ここでは見せられません）".to_string()),
            Some("audio") => parts.push("（音声が返ってきましたが、ここでは聞けません）".to_string()),
            Some("resource") => {
                let resource = item.get("resource");
                match resource.and_then(|r| r.get("text")).and_then(Value::as_str) {
                    Some(text) => parts.push(text.to_string()),
                    None => parts.push(format!("（リソース：{}）", resource.and_then(|r| r.get("uri")).and_then(Value::as_str).unwrap_or("?"))),
                }
            }
            Some("resource_link") => parts.push(format!("（リソースへのリンク：{}）", item.get("uri").and_then(Value::as_str).unwrap_or("?"))),
            _ => {}
        }
    }
    // 文の部品が無く、形のある結果（structuredContent）だけがあるときは、それを JSON の文字にして返す
    if parts.is_empty() {
        if let Some(structured) = result.get("structuredContent").filter(|v| !v.is_null()) {
            parts.push(structured.to_string());
        }
    }
    let mut text = parts.join("\n");
    if text.chars().count() > MAX_RESULT_CHARS {
        text = text.chars().take(MAX_RESULT_CHARS).collect::<String>() + "\n（長いため、ここで切っています）";
    }
    (text, result.get("isError").and_then(Value::as_bool).unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modern_requests_carry_version_and_identity_in_meta() {
        let message = request(7, "tools/call", json!({ "name": "read", "arguments": { "path": "a" } }), &Era::Modern(MODERN_VERSION.into()));
        assert_eq!(message["id"], 7);
        assert_eq!(message["method"], "tools/call");
        assert_eq!(message["params"]["name"], "read");
        let meta = &message["params"]["_meta"];
        assert_eq!(meta[META_VERSION], MODERN_VERSION);
        assert_eq!(meta[META_CLIENT]["name"], crate::app::SLUG);
        assert_eq!(meta[META_CAPABILITIES], json!({}));
        // 引数の無い要求にも、_meta は付く
        assert_eq!(request(1, "server/discover", Value::Null, &Era::Modern(MODERN_VERSION.into()))["params"]["_meta"][META_VERSION], MODERN_VERSION);
    }

    #[test]
    fn legacy_requests_have_no_meta_and_start_with_initialize() {
        let message = request(3, "tools/list", Value::Null, &Era::Legacy(LEGACY_VERSION.into()));
        assert!(message.get("params").is_none());
        assert!(request(3, "tools/call", json!({ "name": "x" }), &Era::Legacy(LEGACY_VERSION.into()))["params"].get("_meta").is_none());
        let hello = initialize_request(1);
        assert_eq!(hello["method"], "initialize");
        assert_eq!(hello["params"]["protocolVersion"], LEGACY_VERSION);
        assert_eq!(initialized_notification()["method"], "notifications/initialized");
        assert!(initialized_notification().get("id").is_none());
    }

    #[test]
    fn modern_errors_are_recognised_by_their_reserved_codes() {
        let unsupported = json!({ "code": -32022, "message": "Unsupported protocol version", "data": { "supported": ["2026-07-28", "2025-11-25"], "requested": "1900-01-01" } });
        assert!(is_modern_error(&unsupported));
        assert_eq!(supported_versions(&unsupported), vec!["2026-07-28", "2025-11-25"]);
        // 古い形のサーバーが、知らない要求に返すエラー（-32601 など）は、新しい形の印ではない
        assert!(!is_modern_error(&json!({ "code": -32601, "message": "Method not found" })));
        assert!(!is_modern_error(&json!({ "code": -32602, "message": "Invalid params" })));
        assert!(supported_versions(&json!({ "code": -32601 })).is_empty());
    }

    #[test]
    fn tools_are_read_and_oversized_or_malformed_ones_are_dropped() {
        let result = json!({
            "resultType": "complete",
            "tools": [
                { "name": "read_file", "title": "ファイルを読む", "description": "読む", "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } } }, "annotations": { "readOnlyHint": true } },
                { "name": "write_file", "description": "書く", "inputSchema": { "type": "object" } },
                { "description": "名前が無い" },
                { "name": "huge", "inputSchema": { "type": "object", "description": "x".repeat(MAX_SCHEMA_BYTES) } },
            ],
            "nextCursor": "page2",
        });
        let (tools, rejected, next) = parse_tools(&result);
        assert_eq!(tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["read_file", "write_file"]);
        assert_eq!(tools[0].title.as_deref(), Some("ファイルを読む"));
        assert!(tools[0].read_only && !tools[1].read_only);
        assert_eq!(rejected.len(), 2);
        assert_eq!(next.as_deref(), Some("page2"));
        assert_eq!(parse_tools(&json!({ "tools": [] })), (vec![], vec![], None));
    }

    #[test]
    fn header_annotations_are_collected_and_invalid_ones_reject_the_tool() {
        let ok = json!({ "type": "object", "properties": {
            "region": { "type": "string", "x-mcp-header": "Region" },
            "options": { "type": "object", "properties": { "dry": { "type": "boolean", "x-mcp-header": "Dry-Run" } } },
            "query": { "type": "string" },
        } });
        let mut headers = header_params(&ok).unwrap();
        headers.sort();
        assert_eq!(headers, vec![(vec!["options".to_string(), "dry".to_string()], "Dry-Run".to_string()), (vec!["region".to_string()], "Region".to_string())]);

        for bad in [
            json!({ "type": "object", "properties": { "a": { "type": "string", "x-mcp-header": "" } } }),
            json!({ "type": "object", "properties": { "a": { "type": "string", "x-mcp-header": "bad name" } } }),
            json!({ "type": "object", "properties": { "a": { "type": "number", "x-mcp-header": "N" } } }),
            json!({ "type": "object", "properties": { "a": { "type": "string", "x-mcp-header": "Same" }, "b": { "type": "string", "x-mcp-header": "same" } } }),
            json!({ "type": "object", "properties": { "list": { "type": "array", "items": { "type": "string", "x-mcp-header": "Item" } } } }),
            json!({ "type": "object", "properties": { "a": { "oneOf": [{ "type": "string", "x-mcp-header": "A" }] } } }),
        ] {
            assert!(header_params(&bad).is_err(), "{bad}");
            let (tools, rejected, _) = parse_tools(&json!({ "tools": [{ "name": "t", "inputSchema": bad }] }));
            assert!(tools.is_empty() && rejected.len() == 1);
        }
    }

    #[test]
    fn header_values_are_encoded_when_they_cannot_be_sent_as_plain_ascii() {
        // 仕様の例のとおり
        assert_eq!(header_value("us-west1"), "us-west1");
        assert_eq!(header_value("Hello, 世界"), "=?base64?SGVsbG8sIOS4lueVjA==?=");
        assert_eq!(header_value(" padded "), "=?base64?IHBhZGRlZCA=?=");
        assert_eq!(header_value("line1\nline2"), "=?base64?bGluZTEKbGluZTI=?=");
        assert_eq!(header_value("=?base64?literal?="), "=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=");

        let (tools, _, _) = parse_tools(&json!({ "tools": [{ "name": "sql", "inputSchema": { "type": "object", "properties": {
            "region": { "type": "string", "x-mcp-header": "Region" }, "limit": { "type": "integer", "x-mcp-header": "Limit" }, "note": { "type": "string", "x-mcp-header": "Note" } } } }] }));
        let mut headers = param_headers(&tools[0], &json!({ "region": "東京", "limit": 42, "note": null }));
        headers.sort();
        assert_eq!(headers, vec![("Mcp-Param-Limit".to_string(), "42".to_string()), ("Mcp-Param-Region".to_string(), header_value("東京"))]);
    }

    #[test]
    fn call_results_become_text_for_the_model() {
        assert_eq!(
            call_result_text(&json!({ "resultType": "complete", "content": [{ "type": "text", "text": "晴れ" }, { "type": "text", "text": "22度" }], "isError": false })),
            ("晴れ\n22度".to_string(), false)
        );
        assert_eq!(call_result_text(&json!({ "content": [{ "type": "text", "text": "日付が違います" }], "isError": true })), ("日付が違います".to_string(), true));
        let (mixed, _) =
            call_result_text(&json!({ "content": [{ "type": "image", "data": "xxxx", "mimeType": "image/png" }, { "type": "resource", "resource": { "uri": "file:///a.txt", "text": "中身" } }] }));
        assert!(mixed.contains("画像") && mixed.contains("中身") && !mixed.contains("xxxx"));
        assert_eq!(call_result_text(&json!({ "content": [], "structuredContent": { "n": 1 } })), ("{\"n\":1}".to_string(), false));
        let (asked, failed) = call_result_text(&json!({ "resultType": "input_required", "inputRequests": {} }));
        assert!(failed && asked.contains("追加の入力"));
        let (long, _) = call_result_text(&json!({ "content": [{ "type": "text", "text": "あ".repeat(MAX_RESULT_CHARS + 10) }] }));
        assert!(long.chars().count() < MAX_RESULT_CHARS + 30 && long.contains("切っています"));
    }
}
