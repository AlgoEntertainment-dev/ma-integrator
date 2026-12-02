//! ネットの向こうの MCP のサーバー（Streamable HTTP）とのやりとり。
//!
//! 仕様（2026-07-28 版）で確かめた決まり：
//! - 要求は、1つずつ、MCP の宛先への POST。`Accept: application/json, text/event-stream` を付ける
//! - 応答は、JSON 1つか、SSE（その要求のための流れ。途中の知らせのあと、最後に応答が来る）。どちらも、読めること
//! - 新しい形：毎回、`MCP-Protocol-Version`・`Mcp-Method`（と、道具を呼ぶときは `Mcp-Name`）のヘッダーを付ける。
//!   値は、本文と同じにする。セッション（Mcp-Session-Id）は、無い
//! - 道具の引数のうち、`x-mcp-header` の印が付いたものは、`Mcp-Param-名前` のヘッダーにも写す
//! - 古い形のサーバーかどうかは、新しい形で送ってみて、4xx が返り、本文が「新しい形のエラー」でなければ、古い形と決める。
//!   古い形では、`initialize` → `notifications/initialized` のあと、`Mcp-Session-Id`（返ってきていれば）を付けて送る
//! - 認証：`Authorization: Bearer …` を、毎回付ける。401 が返ったら、ログインが要る（oauth.rs）
//!
//! リダイレクトは、追わない（トークンを、別の宛先に送らないため）。宛先は、https か、この PC の中（localhost）だけ。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::Value;

use super::rpc::{self, Era};
use crate::secret::Secret;

pub const ERR_URL: &str = "mcp_url_not_allowed";
pub const ERR_AUTH: &str = "mcp_login_needed";
pub const ERR_TOO_LARGE: &str = "mcp_response_too_large";

const MAX_BODY: usize = 10 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// 宛先として使える URL か：https、または、この PC の中（http://localhost・127.0.0.1・[::1]）
pub fn check_url(url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| ERR_URL.to_string())?;
    let local = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    match parsed.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return Err(ERR_URL.into()),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ERR_URL.into());
    }
    Ok(parsed)
}

/// リダイレクトを追わない、通信の部品
pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(CONNECT_TIMEOUT).build().map_err(|e| format!("network: {e}"))
}

pub enum Failure {
    /// 401：ログインが要る（WWW-Authenticate の中身つき）
    Auth(Option<String>),
    /// サーバーが、エラーを返した（JSON-RPC の error）
    Rpc(Value),
    /// それ以外の HTTP の失敗
    Status(u16),
    Network(String),
    Timeout,
}

impl Failure {
    pub fn text(&self) -> String {
        match self {
            Failure::Auth(_) => ERR_AUTH.into(),
            Failure::Rpc(error) => rpc::error_text(error),
            Failure::Status(code) => format!("HTTP {code}"),
            Failure::Network(text) => text.clone(),
            Failure::Timeout => super::stdio::ERR_TIMEOUT.into(),
        }
    }
}

struct Reply {
    status: u16,
    /// 本文（JSON として読めたとき）。SSE のときは、その要求への応答
    json: Option<Value>,
    www_authenticate: Option<String>,
    session: Option<String>,
}

#[derive(Clone)]
struct Session {
    era: Era,
    /// 古い形で、サーバーが決めたセッションの番号
    id: Option<String>,
}

pub struct HttpClient {
    client: reqwest::Client,
    url: reqwest::Url,
    token: Mutex<Option<Secret>>,
    session: Mutex<Option<Session>>,
    next_id: AtomicU64,
}

impl HttpClient {
    pub fn new(url: &str, token: Option<Secret>) -> Result<HttpClient, String> {
        Ok(HttpClient { client: client()?, url: check_url(url)?, token: Mutex::new(token), session: Mutex::new(None), next_id: AtomicU64::new(1) })
    }

    pub fn url(&self) -> &reqwest::Url {
        &self.url
    }

    pub fn set_token(&self, token: Option<Secret>) {
        *self.token.lock().unwrap() = token;
    }

    pub fn era(&self) -> Option<Era> {
        self.session.lock().unwrap().as_ref().map(|s| s.era.clone())
    }

    fn id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::SeqCst)
    }

    /// POST を1つ送って、応答を読む。`want` は、SSE の中から探す応答の番号（知らせを送るときは、None）
    async fn post(&self, body: &Value, headers: &[(String, String)], want: Option<u64>, timeout: Duration) -> Result<Reply, Failure> {
        let mut request = self.client.post(self.url.clone()).header("Content-Type", "application/json").header("Accept", "application/json, text/event-stream");
        for (name, value) in headers {
            request = request.header(name.as_str(), value.as_str());
        }
        if let Some(token) = self.token.lock().unwrap().as_ref() {
            request = request.header("Authorization", format!("Bearer {}", token.expose()));
        }
        let work = async {
            let response = request.body(body.to_string()).send().await.map_err(|e| Failure::Network(format!("network: {}", e.without_url())))?;
            let status = response.status().as_u16();
            let header = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
            let (www_authenticate, session) = (header("www-authenticate"), header("mcp-session-id"));
            let event_stream = header("content-type").is_some_and(|t| t.to_ascii_lowercase().starts_with("text/event-stream"));
            let mut stream = response.bytes_stream();
            let mut buffer: Vec<u8> = Vec::new();
            let mut json = None;
            if event_stream {
                // SSE：1つの出来事は、空の行で終わる。data: の行をつないで、JSON として読む。この要求への応答が来たら、そこで読むのをやめる
                let mut data = String::new();
                'read: while let Some(chunk) = stream.next().await {
                    let chunk = chunk.map_err(|e| Failure::Network(format!("network: {}", e.without_url())))?;
                    buffer.extend_from_slice(&chunk);
                    if buffer.len() > MAX_BODY {
                        return Err(Failure::Network(ERR_TOO_LARGE.into()));
                    }
                    while let Some(at) = buffer.iter().position(|b| *b == b'\n') {
                        let line: Vec<u8> = buffer.drain(..=at).collect();
                        let line = String::from_utf8_lossy(&line);
                        let line = line.trim_end_matches(['\n', '\r']);
                        if let Some(rest) = line.strip_prefix("data:") {
                            if !data.is_empty() {
                                data.push('\n');
                            }
                            data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
                        } else if line.is_empty() && !data.is_empty() {
                            if let Ok(message) = serde_json::from_str::<Value>(&data) {
                                let is_reply = message.get("result").is_some() || message.get("error").is_some();
                                if is_reply && (want.is_none() || message.get("id").and_then(Value::as_u64) == want) {
                                    json = Some(message);
                                    break 'read;
                                }
                            }
                            data.clear();
                        }
                    }
                }
            } else {
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk.map_err(|e| Failure::Network(format!("network: {}", e.without_url())))?;
                    buffer.extend_from_slice(&chunk);
                    if buffer.len() > MAX_BODY {
                        return Err(Failure::Network(ERR_TOO_LARGE.into()));
                    }
                }
                json = serde_json::from_slice::<Value>(&buffer).ok();
            }
            Ok(Reply { status, json, www_authenticate, session })
        };
        match tokio::time::timeout(timeout, work).await {
            Ok(result) => result,
            Err(_) => Err(Failure::Timeout),
        }
    }

    /// 古い形の挨拶：initialize → notifications/initialized
    async fn handshake(&self, timeout: Duration) -> Result<Session, Failure> {
        let id = self.id();
        let reply = self.post(&rpc::initialize_request(id), &[], Some(id), timeout).await?;
        if reply.status == 401 {
            return Err(Failure::Auth(reply.www_authenticate));
        }
        let message = reply.json.ok_or(Failure::Status(reply.status))?;
        if let Some(error) = message.get("error") {
            return Err(Failure::Rpc(error.clone()));
        }
        if !(200..300).contains(&reply.status) {
            return Err(Failure::Status(reply.status));
        }
        let version = message.get("result").and_then(|r| r.get("protocolVersion")).and_then(Value::as_str).unwrap_or(rpc::LEGACY_VERSION).to_string();
        let session = Session { era: Era::Legacy(version), id: reply.session };
        let _ = self.post(&rpc::initialized_notification(), &legacy_headers(&session), None, timeout).await?;
        Ok(session)
    }

    /// 要求を送って、結果（result）を受け取る。`name` は、道具の名前（Mcp-Name のヘッダーに入れる）、`extra` は、引数から作ったヘッダー
    pub async fn rpc(&self, method: &str, params: Value, name: Option<&str>, extra: &[(String, String)], timeout: Duration) -> Result<Value, Failure> {
        for attempt in 0..3 {
            let known = self.session.lock().unwrap().clone();
            let session = known.clone().unwrap_or(Session { era: Era::Modern(rpc::MODERN_VERSION.into()), id: None });
            let id = self.id();
            let body = rpc::request(id, method, params.clone(), &session.era);
            let headers = match &session.era {
                Era::Modern(version) => {
                    let mut headers = vec![("MCP-Protocol-Version".to_string(), version.clone()), ("Mcp-Method".to_string(), method.to_string())];
                    if let Some(name) = name {
                        headers.push(("Mcp-Name".to_string(), rpc::header_value(name)));
                    }
                    headers.extend(extra.iter().cloned());
                    headers
                }
                Era::Legacy(_) => legacy_headers(&session),
            };
            let reply = self.post(&body, &headers, Some(id), timeout).await?;
            if reply.status == 401 {
                return Err(Failure::Auth(reply.www_authenticate));
            }
            let error = reply.json.as_ref().and_then(|m| m.get("error")).cloned();
            if (200..300).contains(&reply.status) {
                if known.is_none() {
                    *self.session.lock().unwrap() = Some(session);
                }
                let message = reply.json.ok_or(Failure::Status(reply.status))?;
                return match error {
                    Some(error) => Err(Failure::Rpc(error)),
                    None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                };
            }
            match (&session.era, known.is_some()) {
                // まだ、どちらの形か分からない：新しい形で送って、4xx が返った
                (Era::Modern(_), false) if (400..500).contains(&reply.status) => {
                    let modern_error = error.as_ref().is_some_and(rpc::is_modern_error);
                    // 「その要求は知らない」（404 と -32601）も、新しい形のサーバーの返事
                    let unknown_method = reply.status == 404 && error.as_ref().and_then(|e| e.get("code")).and_then(Value::as_i64) == Some(-32601);
                    if modern_error || unknown_method {
                        *self.session.lock().unwrap() = Some(session);
                        return Err(Failure::Rpc(error.unwrap_or(Value::Null)));
                    }
                    // 本文が、新しい形のエラーでない → 古い形のサーバー。挨拶をしてから、送り直す
                    let session = self.handshake(timeout).await?;
                    *self.session.lock().unwrap() = Some(session);
                }
                // 古い形で、セッションが切れた（404）→ 挨拶から、やり直す
                (Era::Legacy(_), true) if reply.status == 404 && session.id.is_some() && attempt == 0 => {
                    *self.session.lock().unwrap() = None;
                    let session = self.handshake(timeout).await?;
                    *self.session.lock().unwrap() = Some(session);
                }
                _ => {
                    return Err(match error {
                        Some(error) => Failure::Rpc(error),
                        None => Failure::Status(reply.status),
                    })
                }
            }
        }
        Err(Failure::Status(0))
    }
}

fn legacy_headers(session: &Session) -> Vec<(String, String)> {
    let mut headers = vec![("MCP-Protocol-Version".to_string(), session.era.version().to_string())];
    if let Some(id) = &session.id {
        headers.push(("Mcp-Session-Id".to_string(), id.clone()));
    }
    headers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_and_this_machine_are_allowed_as_endpoints() {
        assert!(check_url("https://mcp.example.com/mcp").is_ok());
        assert!(check_url("http://localhost:3001/mcp").is_ok());
        assert!(check_url("http://127.0.0.1:8080/").is_ok());
        for bad in ["http://mcp.example.com/mcp", "ftp://example.com", "file:///etc/passwd", "https://user:pass@example.com/mcp", "not a url", ""] {
            assert_eq!(check_url(bad).unwrap_err(), ERR_URL, "{bad}");
        }
    }
}
