//! ネットの向こうの MCP のサーバーへの、ログイン（OAuth 2.1）。
//!
//! 仕様（2026-07-28 版の Authorization）で確かめた流れ：
//! 1. サーバーが 401 を返す。`WWW-Authenticate` に、`resource_metadata`（保護されたリソースの説明の場所）と、要る `scope` が書いてあることがある
//! 2. 保護されたリソースの説明（RFC 9728）を取って、認可サーバーの場所を知る
//! 3. 認可サーバーの説明（RFC 8414 か、OpenID Connect Discovery）を取って、認可・トークン・登録の宛先を知る
//! 4. クライアントの番号を用意する：あらかじめ決めた番号（設定で渡されたもの）／動的な登録（RFC 7591。古いやり方だが、対応していないサーバーのために残っている）
//! 5. 認可コードの流れ（PKCE・S256）。戻り先は、この PC の中（http://127.0.0.1:番号/callback）。ブラウザは、OS の既定のものを開く
//! 6. 戻ってきた `state` を確かめる。`iss` が付いていれば、認可サーバーの名乗り（issuer）と同じかを確かめる
//! 7. コードを、トークンに替える。認可の要求にも、トークンの要求にも、`resource`（MCP のサーバーの宛先）を付ける（RFC 8707）
//!
//! トークンは、呼ぶ側が、OS の安全な保存場所に置く。ここでは、ファイルにも、ログにも、出さない。

use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const ERR_DISCOVERY: &str = "mcp_oauth_discovery_failed";
pub const ERR_NO_PKCE: &str = "mcp_oauth_pkce_unsupported";
pub const ERR_NO_CLIENT: &str = "mcp_oauth_client_id_needed";
pub const ERR_STATE: &str = "mcp_oauth_state_mismatch";
pub const ERR_ISSUER: &str = "mcp_oauth_issuer_mismatch";
pub const ERR_DENIED: &str = "mcp_oauth_denied";
pub const ERR_LOGIN_TIMEOUT: &str = "mcp_oauth_timeout";
pub const ERR_TOKEN: &str = "mcp_oauth_token_failed";

const STEP_TIMEOUT: Duration = Duration::from_secs(30);
/// ブラウザでのログインを待つ時間
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

/// 認可サーバーの説明のうち、使うところ
#[derive(Debug, Clone, PartialEq)]
pub struct AuthServer {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: Option<String>,
}

/// 受け取ったトークンと、取り直すのに要るもの。JSON にして、OS の安全な保存場所に置く
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// 期限（1970年からの秒）。分からなければ、無い
    #[serde(default)]
    pub expires_at: Option<u64>,
    /// 認可サーバーの名乗り。クライアントの番号は、これと組で覚える（別の認可サーバーには、使い回さない）
    pub issuer: String,
    pub client_id: String,
    pub token_endpoint: String,
    /// トークンを使う相手（MCP のサーバーの宛先）
    pub resource: String,
    #[serde(default)]
    pub scope: Option<String>,
}

impl Tokens {
    /// もう切れているか（切れる1分前から、切れている扱いにする）
    pub fn expired(&self, now: u64) -> bool {
        self.expires_at.is_some_and(|at| now + 60 >= at)
    }
}

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// `WWW-Authenticate: Bearer resource_metadata="…", scope="…"` から、説明の場所と、要る範囲を読む
pub fn parse_challenge(header: &str) -> (Option<String>, Option<String>) {
    let find = |key: &str| -> Option<String> {
        let lower = header.to_ascii_lowercase();
        let at = lower.find(&format!("{key}="))? + key.len() + 1;
        let rest = &header[at..];
        let value = match rest.strip_prefix('"') {
            Some(quoted) => quoted.split('"').next()?,
            None => rest.split([',', ' ']).next()?,
        };
        (!value.is_empty()).then(|| value.to_string())
    };
    (find("resource_metadata"), find("scope"))
}

/// 保護されたリソースの説明の、探す場所（宛先の道のりを含むものを先に、次に、根のもの）
pub fn resource_metadata_urls(endpoint: &reqwest::Url) -> Vec<String> {
    let origin = endpoint.origin().ascii_serialization();
    let path = endpoint.path().trim_end_matches('/');
    let mut urls = Vec::new();
    if !path.is_empty() {
        urls.push(format!("{origin}/.well-known/oauth-protected-resource{path}"));
    }
    urls.push(format!("{origin}/.well-known/oauth-protected-resource"));
    urls
}

/// 認可サーバーの説明の、探す場所（RFC 8414 と、OpenID Connect Discovery。名乗りに道のりがあるときの形も）
pub fn auth_metadata_urls(issuer: &reqwest::Url) -> Vec<String> {
    let origin = issuer.origin().ascii_serialization();
    let path = issuer.path().trim_end_matches('/');
    if path.is_empty() {
        vec![format!("{origin}/.well-known/oauth-authorization-server"), format!("{origin}/.well-known/openid-configuration")]
    } else {
        vec![format!("{origin}/.well-known/oauth-authorization-server{path}"), format!("{origin}/.well-known/openid-configuration{path}"), format!("{origin}{path}/.well-known/openid-configuration")]
    }
}

async fn get_json(client: &reqwest::Client, url: &str) -> Option<Value> {
    super::http::check_url(url).ok()?;
    let response = tokio::time::timeout(STEP_TIMEOUT, client.get(url).header("Accept", "application/json").send()).await.ok()?.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = tokio::time::timeout(STEP_TIMEOUT, response.bytes()).await.ok()?.ok()?;
    (bytes.len() <= 1024 * 1024).then(|| serde_json::from_slice(&bytes).ok()).flatten()
}

/// 認可サーバーの説明を読む。PKCE（S256）に対応していると書いていないサーバーは、使わない
pub fn read_auth_server(meta: &Value, expected_issuer: &str) -> Result<AuthServer, String> {
    let text = |key: &str| meta.get(key).and_then(Value::as_str).map(str::to_string);
    let issuer = text("issuer").ok_or(ERR_DISCOVERY)?;
    if issuer.trim_end_matches('/') != expected_issuer.trim_end_matches('/') {
        return Err(ERR_ISSUER.into());
    }
    let s256 = meta.get("code_challenge_methods_supported").and_then(Value::as_array).is_some_and(|m| m.iter().any(|v| v.as_str() == Some("S256")));
    if !s256 {
        return Err(ERR_NO_PKCE.into());
    }
    let server = AuthServer {
        issuer,
        authorization_endpoint: text("authorization_endpoint").ok_or(ERR_DISCOVERY)?,
        token_endpoint: text("token_endpoint").ok_or(ERR_DISCOVERY)?,
        registration_endpoint: text("registration_endpoint"),
    };
    for url in [Some(&server.authorization_endpoint), Some(&server.token_endpoint), server.registration_endpoint.as_ref()].into_iter().flatten() {
        super::http::check_url(url).map_err(|_| ERR_DISCOVERY.to_string())?;
    }
    Ok(server)
}

/// 認可サーバーを見つける。返すのは（認可サーバー、トークンを使う相手の名前、サーバーが勧める範囲）
pub async fn discover(client: &reqwest::Client, endpoint: &reqwest::Url, challenge: Option<&str>) -> Result<(AuthServer, String, Option<String>), String> {
    let (hinted, scope) = challenge.map(parse_challenge).unwrap_or((None, None));
    let mut candidates: Vec<String> = hinted.into_iter().collect();
    candidates.extend(resource_metadata_urls(endpoint));
    let mut resource_meta = None;
    for url in candidates {
        if let Some(meta) = get_json(client, &url).await {
            resource_meta = Some(meta);
            break;
        }
    }
    let Some(resource_meta) = resource_meta else {
        // 0.6.65：保護されたリソースの説明が無いサーバー（2025-03-26 版の形。Atlassian など）は、宛先の場所（オリジン）を、認可サーバーとして探す
        let origin = endpoint.origin().ascii_serialization();
        let origin_url = super::http::check_url(&origin).map_err(|_| ERR_DISCOVERY.to_string())?;
        let mut plain = endpoint.clone();
        plain.set_fragment(None);
        for url in auth_metadata_urls(&origin_url) {
            if let Some(meta) = get_json(client, &url).await {
                return Ok((read_auth_server(&meta, &origin)?, plain.to_string(), scope));
            }
        }
        return Err(ERR_DISCOVERY.into());
    };
    let issuer = resource_meta.get("authorization_servers").and_then(Value::as_array).and_then(|list| list.first()).and_then(Value::as_str).ok_or(ERR_DISCOVERY)?.to_string();
    let issuer_url = super::http::check_url(&issuer).map_err(|_| ERR_DISCOVERY.to_string())?;
    // トークンを使う相手：説明に書いてある名前が、宛先と同じ場所（オリジン）を指していれば、それ。そうでなければ、宛先そのもの
    let mut plain = endpoint.clone();
    plain.set_fragment(None);
    let resource = resource_meta
        .get("resource")
        .and_then(Value::as_str)
        .filter(|r| reqwest::Url::parse(r).is_ok_and(|u| u.origin() == endpoint.origin()))
        .map(str::to_string)
        .unwrap_or_else(|| plain.to_string());
    let scope = scope.or_else(|| {
        let listed: Vec<&str> = resource_meta.get("scopes_supported").and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        (!listed.is_empty()).then(|| listed.join(" "))
    });
    for url in auth_metadata_urls(&issuer_url) {
        if let Some(meta) = get_json(client, &url).await {
            return Ok((read_auth_server(&meta, &issuer)?, resource, scope));
        }
    }
    Err(ERR_DISCOVERY.into())
}

fn random_token(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).map_err(|_| "random_unavailable".to_string())?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buffer))
}

/// PKCE の、合言葉（verifier）と、その写し（challenge。SHA-256 を、URL 用の Base64 にしたもの）
pub fn pkce() -> Result<(String, String), String> {
    let verifier = random_token(48)?;
    Ok((verifier.clone(), challenge_of(&verifier)))
}

pub fn challenge_of(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// ブラウザで開く、認可の要求の URL
pub fn authorize_url(server: &AuthServer, client_id: &str, redirect_uri: &str, challenge: &str, state: &str, scope: Option<&str>, resource: &str, extra: &[(&str, &str)]) -> Result<String, String> {
    let mut params = vec![
        ("response_type", "code"),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
        ("state", state),
        ("resource", resource),
    ];
    if let Some(scope) = scope.filter(|s| !s.trim().is_empty()) {
        params.push(("scope", scope));
    }
    params.extend_from_slice(extra);
    reqwest::Url::parse_with_params(&server.authorization_endpoint, &params).map(|u| u.to_string()).map_err(|_| ERR_DISCOVERY.to_string())
}

/// 動的な登録（RFC 7591）。PC のアプリなので、秘密は持たない（token_endpoint_auth_method: none）。application_type は native
pub async fn register(client: &reqwest::Client, server: &AuthServer, redirect_uri: &str) -> Result<String, String> {
    let endpoint = server.registration_endpoint.as_ref().ok_or(ERR_NO_CLIENT)?;
    let body = json!({
        "client_name": crate::app::DISPLAY_NAME,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "application_type": "native",
    });
    let response = tokio::time::timeout(STEP_TIMEOUT, client.post(endpoint).json(&body).send()).await.map_err(|_| ERR_NO_CLIENT.to_string())?.map_err(|_| ERR_NO_CLIENT.to_string())?;
    if !response.status().is_success() {
        return Err(ERR_NO_CLIENT.into());
    }
    let value: Value = response.json().await.map_err(|_| ERR_NO_CLIENT.to_string())?;
    value.get("client_id").and_then(Value::as_str).map(str::to_string).ok_or_else(|| ERR_NO_CLIENT.to_string())
}

fn tokens_from(value: &Value, server_issuer: &str, client_id: &str, token_endpoint: &str, resource: &str, previous_refresh: Option<&str>, scope: Option<&str>) -> Result<Tokens, String> {
    let access_token = value.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty()).ok_or(ERR_TOKEN)?.to_string();
    Ok(Tokens {
        access_token,
        // 取り直しのトークンが返ってこなければ、前のものを使い続ける
        refresh_token: value.get("refresh_token").and_then(Value::as_str).map(str::to_string).or_else(|| previous_refresh.map(str::to_string)),
        expires_at: value.get("expires_in").and_then(Value::as_u64).map(|secs| now_secs() + secs),
        issuer: server_issuer.to_string(),
        client_id: client_id.to_string(),
        token_endpoint: token_endpoint.to_string(),
        resource: resource.to_string(),
        scope: value.get("scope").and_then(Value::as_str).map(str::to_string).or_else(|| scope.map(str::to_string)),
    })
}

async fn token_request(client: &reqwest::Client, endpoint: &str, form: &[(&str, &str)]) -> Result<Value, String> {
    super::http::check_url(endpoint).map_err(|_| ERR_TOKEN.to_string())?;
    let response = tokio::time::timeout(STEP_TIMEOUT, client.post(endpoint).header("Accept", "application/json").form(form).send())
        .await
        .map_err(|_| ERR_TOKEN.to_string())?
        .map_err(|_| ERR_TOKEN.to_string())?;
    if !response.status().is_success() {
        return Err(ERR_TOKEN.into());
    }
    response.json().await.map_err(|_| ERR_TOKEN.to_string())
}

/// 認可コードを、トークンに替える（`client_secret` は、人が自分で作ったクライアントの秘密。あれば）
#[allow(clippy::too_many_arguments)]
pub async fn exchange(
    client: &reqwest::Client,
    server: &AuthServer,
    client_id: &str,
    client_secret: Option<&str>,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
    resource: &str,
    scope: Option<&str>,
) -> Result<Tokens, String> {
    let mut form = vec![("grant_type", "authorization_code"), ("code", code), ("redirect_uri", redirect_uri), ("client_id", client_id), ("code_verifier", verifier), ("resource", resource)];
    form.extend(client_secret.map(|secret| ("client_secret", secret)));
    let value = token_request(client, &server.token_endpoint, &form).await?;
    tokens_from(&value, &server.issuer, client_id, &server.token_endpoint, resource, None, scope)
}

/// 切れたトークンを、取り直す。`client_secret` は、人が自分で作ったクライアントの秘密（Google など。OS の安全な保存場所から読んだもの）
pub async fn refresh(client: &reqwest::Client, tokens: &Tokens, client_secret: Option<&str>) -> Result<Tokens, String> {
    let refresh_token = tokens.refresh_token.as_deref().ok_or(ERR_TOKEN)?;
    let mut form = vec![("grant_type", "refresh_token"), ("refresh_token", refresh_token), ("client_id", tokens.client_id.as_str()), ("resource", tokens.resource.as_str())];
    form.extend(client_secret.map(|secret| ("client_secret", secret)));
    let value = token_request(client, &tokens.token_endpoint, &form).await?;
    tokens_from(&value, &tokens.issuer, &tokens.client_id, &tokens.token_endpoint, &tokens.resource, Some(refresh_token), tokens.scope.as_deref())
}

/// ブラウザから戻ってきた要求の、問い合わせの部分（`GET /callback?code=…&state=… HTTP/1.1` の、? のうしろ）を読む
pub fn read_callback(request_line: &str, state: &str, issuer: &str) -> Result<String, String> {
    let target = request_line.split_whitespace().nth(1).ok_or(ERR_STATE)?;
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).map_err(|_| ERR_STATE.to_string())?;
    let get = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    if get("state").as_deref() != Some(state) {
        return Err(ERR_STATE.into());
    }
    if get("error").is_some() {
        return Err(ERR_DENIED.into());
    }
    // iss が付いていれば、認可サーバーの名乗りと同じかを確かめる（別の認可サーバーからの戻りを、受け取らない）
    if let Some(iss) = get("iss") {
        if iss.trim_end_matches('/') != issuer.trim_end_matches('/') {
            return Err(ERR_ISSUER.into());
        }
    }
    get("code").filter(|c| !c.is_empty()).ok_or_else(|| ERR_DENIED.to_string())
}

const DONE_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>OK</title><body style=\"font-family:sans-serif;padding:2em\"><p>ログインが済みました。この画面を閉じて、アプリに戻ってください。</p><p>Login finished. You can close this tab and go back to the app.</p>";
const FAILED_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>NG</title><body style=\"font-family:sans-serif;padding:2em\"><p>ログインできませんでした。アプリに戻って、もう一度お試しください。</p><p>Login failed. Please go back to the app and try again.</p>";

/// この PC の中で、ブラウザからの戻りを待つ。戻ってきた要求の1行目を、`read` に渡して、コードを受け取る
fn wait_callback(listener: TcpListener, read: impl Fn(&str) -> Result<String, String>) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| format!("network: {e}"))?;
    let started = Instant::now();
    while started.elapsed() < LOGIN_TIMEOUT {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buffer = [0u8; 8192];
                let n = stream.read(&mut buffer).unwrap_or(0);
                let text = String::from_utf8_lossy(&buffer[..n]);
                let line = text.lines().next().unwrap_or_default().to_string();
                // /callback 以外（favicon など）は、相手にしない
                if !line.contains("/callback") {
                    let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    continue;
                }
                let result = read(&line);
                let page = if result.is_ok() { DONE_PAGE } else { FAILED_PAGE };
                let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len()).as_bytes());
                return result;
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(format!("network: {e}")),
        }
    }
    Err(ERR_LOGIN_TIMEOUT.into())
}

/// 0.6.65：認可サーバーごとの、認可の要求への足し。Google は、`access_type=offline` が無いと取り直しのトークンをくれない
/// （1時間ごとにログインし直すことになる）。`prompt=consent` は、2回目からも取り直しのトークンを返してもらうため
pub fn extra_params(issuer: &str) -> &'static [(&'static str, &'static str)] {
    let host = reqwest::Url::parse(issuer).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase));
    match host.as_deref() {
        Some("accounts.google.com") => &[("access_type", "offline"), ("prompt", "consent")],
        _ => &[],
    }
}

/// ログインの全体。`open` は、OS の既定のブラウザで、URL を開く関数。`preset_client_id` は、設定で渡された、クライアントの番号。
/// `client_secret` は、そのクライアントの秘密（あれば）。`scope` は、見本で決めた範囲（あれば、サーバーが勧める範囲より、こちらを使う。
/// Google はサーバーが全部の範囲を勧めるので、見本では「読むだけ」に絞る）
#[allow(clippy::too_many_arguments)]
pub async fn login(
    client: &reqwest::Client,
    endpoint: &reqwest::Url,
    challenge: Option<&str>,
    preset_client_id: Option<&str>,
    client_secret: Option<&str>,
    scope: Option<&str>,
    open: &(dyn Fn(&str) -> Result<(), String> + Send + Sync),
) -> Result<Tokens, String> {
    let (server, resource, suggested) = discover(client, endpoint, challenge).await?;
    let scope = scope.filter(|s| !s.trim().is_empty()).map(str::to_string).or(suggested);
    // 戻り先：この PC の中の、空いている番号
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("network: {e}"))?;
    let port = listener.local_addr().map_err(|e| format!("network: {e}"))?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let preset = preset_client_id.map(str::trim).filter(|id| !id.is_empty());
    let client_id = match preset {
        Some(id) => id.to_string(),
        None => register(client, &server, &redirect_uri).await?,
    };
    // 秘密は、人が決めたクライアントのときだけ使う（動的に登録したクライアントは、秘密を持たない）
    let client_secret = preset.and(client_secret.map(str::trim).filter(|s| !s.is_empty()));
    let (verifier, challenge_code) = pkce()?;
    let state = random_token(24)?;
    open(&authorize_url(&server, &client_id, &redirect_uri, &challenge_code, &state, scope.as_deref(), &resource, extra_params(&server.issuer))?)?;
    let (expected_state, issuer) = (state.clone(), server.issuer.clone());
    let code = tokio::task::spawn_blocking(move || wait_callback(listener, |line| read_callback(line, &expected_state, &issuer))).await.map_err(|_| ERR_LOGIN_TIMEOUT.to_string())??;
    exchange(client, &server, &client_id, client_secret, &code, &verifier, &redirect_uri, &resource, scope.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_challenge_header_is_read_for_the_metadata_location_and_scope() {
        let header = r#"Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="files:read files:write", error="invalid_token""#;
        assert_eq!(parse_challenge(header), (Some("https://mcp.example.com/.well-known/oauth-protected-resource".into()), Some("files:read files:write".into())));
        assert_eq!(parse_challenge("Bearer"), (None, None));
        assert_eq!(parse_challenge("Bearer scope=read"), (None, Some("read".into())));
    }

    #[test]
    fn metadata_is_looked_up_at_the_well_known_places() {
        let endpoint = reqwest::Url::parse("https://mcp.example.com/server/mcp").unwrap();
        assert_eq!(resource_metadata_urls(&endpoint), vec!["https://mcp.example.com/.well-known/oauth-protected-resource/server/mcp", "https://mcp.example.com/.well-known/oauth-protected-resource"]);
        assert_eq!(resource_metadata_urls(&reqwest::Url::parse("https://mcp.example.com").unwrap()), vec!["https://mcp.example.com/.well-known/oauth-protected-resource"]);
        assert_eq!(
            auth_metadata_urls(&reqwest::Url::parse("https://auth.example.com/tenant1").unwrap()),
            vec![
                "https://auth.example.com/.well-known/oauth-authorization-server/tenant1",
                "https://auth.example.com/.well-known/openid-configuration/tenant1",
                "https://auth.example.com/tenant1/.well-known/openid-configuration"
            ]
        );
        assert_eq!(auth_metadata_urls(&reqwest::Url::parse("https://auth.example.com").unwrap()).len(), 2);
    }

    #[test]
    fn an_authorization_server_without_pkce_or_with_another_issuer_is_refused() {
        let meta = json!({ "issuer": "https://auth.example.com", "authorization_endpoint": "https://auth.example.com/authorize", "token_endpoint": "https://auth.example.com/token",
            "registration_endpoint": "https://auth.example.com/register", "code_challenge_methods_supported": ["S256"] });
        let server = read_auth_server(&meta, "https://auth.example.com/").unwrap();
        assert_eq!(server.token_endpoint, "https://auth.example.com/token");
        assert_eq!(read_auth_server(&meta, "https://evil.example.com").unwrap_err(), ERR_ISSUER);
        let mut no_pkce = meta.clone();
        no_pkce["code_challenge_methods_supported"] = json!(["plain"]);
        assert_eq!(read_auth_server(&no_pkce, "https://auth.example.com").unwrap_err(), ERR_NO_PKCE);
        let mut plain_http = meta.clone();
        plain_http["token_endpoint"] = json!("http://auth.example.com/token");
        assert_eq!(read_auth_server(&plain_http, "https://auth.example.com").unwrap_err(), ERR_DISCOVERY);
    }

    #[test]
    fn pkce_uses_s256_and_the_authorize_url_carries_the_resource() {
        // RFC 7636 の付録 B の例
        assert_eq!(challenge_of("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let (verifier, challenge) = pkce().unwrap();
        assert!(verifier.len() >= 43 && challenge == challenge_of(&verifier));
        let server = AuthServer {
            issuer: "https://auth.example.com".into(),
            authorization_endpoint: "https://auth.example.com/authorize".into(),
            token_endpoint: "https://auth.example.com/token".into(),
            registration_endpoint: None,
        };
        let url =
            reqwest::Url::parse(&authorize_url(&server, "client-1", "http://127.0.0.1:5555/callback", &challenge, "st", Some("files:read"), "https://mcp.example.com/mcp", &[]).unwrap()).unwrap();
        let get = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
        assert_eq!(get("response_type").as_deref(), Some("code"));
        assert_eq!(get("code_challenge_method").as_deref(), Some("S256"));
        assert_eq!(get("resource").as_deref(), Some("https://mcp.example.com/mcp"));
        assert_eq!(get("redirect_uri").as_deref(), Some("http://127.0.0.1:5555/callback"));
        assert_eq!(get("scope").as_deref(), Some("files:read"));
    }

    #[test]
    fn google_is_asked_for_a_refresh_token_and_others_get_nothing_extra() {
        assert_eq!(extra_params("https://accounts.google.com"), &[("access_type", "offline"), ("prompt", "consent")]);
        assert_eq!(extra_params("https://accounts.google.com/"), &[("access_type", "offline"), ("prompt", "consent")]);
        assert!(extra_params("https://mcp.notion.com").is_empty());
        assert!(extra_params("https://accounts.google.com.evil.example").is_empty());
    }

    #[test]
    fn the_callback_must_carry_our_state_and_the_right_issuer() {
        let issuer = "https://auth.example.com";
        assert_eq!(read_callback("GET /callback?code=abc&state=st HTTP/1.1", "st", issuer).unwrap(), "abc");
        assert_eq!(read_callback("GET /callback?code=abc&state=st&iss=https%3A%2F%2Fauth.example.com HTTP/1.1", "st", issuer).unwrap(), "abc");
        assert_eq!(read_callback("GET /callback?code=abc&state=other HTTP/1.1", "st", issuer).unwrap_err(), ERR_STATE);
        assert_eq!(read_callback("GET /callback?code=abc&state=st&iss=https%3A%2F%2Fevil.example.com HTTP/1.1", "st", issuer).unwrap_err(), ERR_ISSUER);
        assert_eq!(read_callback("GET /callback?error=access_denied&state=st HTTP/1.1", "st", issuer).unwrap_err(), ERR_DENIED);
        assert_eq!(read_callback("GET /callback?state=st HTTP/1.1", "st", issuer).unwrap_err(), ERR_DENIED);
    }

    #[test]
    fn tokens_know_when_they_expire() {
        let tokens =
            Tokens { access_token: "a".into(), refresh_token: None, expires_at: Some(1000), issuer: "i".into(), client_id: "c".into(), token_endpoint: "t".into(), resource: "r".into(), scope: None };
        assert!(!tokens.expired(900) && tokens.expired(950) && tokens.expired(2000));
        assert!(!Tokens { expires_at: None, ..tokens }.expired(u64::MAX - 100));
    }
}
