//! 各社APIへの「薄い中継」。
//!
//! 画面側（TypeScript）が組み立てた要求を受け取り、
//! 1. 宛先が、その接続先の決まったエンドポイントかを確かめ、
//! 2. 画面側が認証のヘッダーを付けていないかを確かめ、
//! 3. 接続先ごとの認証ヘッダーにキーを入れて送り、
//! 4. 応答（ストリーミングを含む）をそのまま返す。
//!
//! 各社のリクエストの書き分け（本文の形）は、ここでは一切しない。

use std::collections::HashMap;
use std::sync::OnceLock;

use futures_util::StreamExt;
use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};

use crate::providers::{compat_providers, AuthDef};
use crate::secret::{redact, Secret};

/// 画面側から届く要求
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayRequest {
    pub provider: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
}

/// 画面側へ返すもの。最初に状態コード、そのあと本文の断片が続き、最後に終わりの合図が来る。
/// （コマンドの戻り値は、断片より先に画面へ届くことがあるので、終わりは同じ経路で知らせる）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "event", content = "data")]
pub enum RelayEvent {
    Head { status: u16 },
    Chunk { text: String },
    End,
}

pub const ERR_ENDPOINT: &str = "endpoint_not_allowed";
pub const ERR_HEADER: &str = "header_not_allowed";

/// キーの渡し方（接続先ごとに決まっている）
#[derive(Debug, Clone, Copy, PartialEq)]
enum AuthStyle {
    /// Authorization: Bearer <key>
    Bearer,
    /// 指定の名前のヘッダーに、キーをそのまま入れる
    Header(&'static str),
}

#[derive(Debug, Clone, Copy)]
enum PathRule {
    Exact(&'static str),
    /// /v1beta/models/{model}:streamGenerateContent
    GoogleStream,
}

struct Endpoint {
    method: &'static str,
    path: PathRule,
    /// 付けてよい問い合わせの項目名
    query: &'static [&'static str],
    /// キーを付けるか（OpenRouter の公開のモデル一覧には付けない）
    auth: bool,
}

struct ProviderRules {
    id: &'static str,
    host: &'static str,
    auth: AuthStyle,
    endpoints: &'static [Endpoint],
}

/// 専用の実装を持つ接続先の、転送してよい宛先。
const BUILTIN_RULES: &[ProviderRules] = &[
    ProviderRules {
        id: "openrouter",
        host: "openrouter.ai",
        auth: AuthStyle::Bearer,
        endpoints: &[
            Endpoint { method: "GET", path: PathRule::Exact("/api/v1/models"), query: &[], auth: false },
            Endpoint { method: "GET", path: PathRule::Exact("/api/v1/key"), query: &[], auth: true },
            Endpoint { method: "POST", path: PathRule::Exact("/api/v1/chat/completions"), query: &[], auth: true },
        ],
    },
    ProviderRules {
        id: "openai",
        host: "api.openai.com",
        auth: AuthStyle::Bearer,
        endpoints: &[
            Endpoint { method: "GET", path: PathRule::Exact("/v1/models"), query: &[], auth: true },
            Endpoint { method: "POST", path: PathRule::Exact("/v1/responses"), query: &[], auth: true },
            // 画像の生成と、元の画像を渡しての直し
            Endpoint { method: "POST", path: PathRule::Exact("/v1/images/generations"), query: &[], auth: true },
            Endpoint { method: "POST", path: PathRule::Exact("/v1/images/edits"), query: &[], auth: true },
        ],
    },
    ProviderRules {
        id: "anthropic",
        host: "api.anthropic.com",
        auth: AuthStyle::Header("x-api-key"),
        endpoints: &[
            Endpoint { method: "GET", path: PathRule::Exact("/v1/models"), query: &["limit", "after_id", "before_id"], auth: true },
            Endpoint { method: "POST", path: PathRule::Exact("/v1/messages"), query: &[], auth: true },
        ],
    },
    ProviderRules {
        id: "google",
        host: "generativelanguage.googleapis.com",
        auth: AuthStyle::Header("x-goog-api-key"),
        endpoints: &[
            Endpoint { method: "GET", path: PathRule::Exact("/v1beta/models"), query: &["pageSize", "pageToken"], auth: true },
            Endpoint { method: "POST", path: PathRule::GoogleStream, query: &["alt"], auth: true },
            // 画像の生成（Interactions API）
            Endpoint { method: "POST", path: PathRule::Exact("/v1beta/interactions"), query: &[], auth: true },
        ],
    },
    // 生成の道具だけに使う会社。中継で通すのは、キーを登録するときの確かめ（読むだけ）だけ。
    // 生成そのものは、`gen.rs` が、決め打ちの宛先に送る
    ProviderRules {
        id: "elevenlabs",
        host: "api.elevenlabs.io",
        auth: AuthStyle::Header("xi-api-key"),
        endpoints: &[Endpoint { method: "GET", path: PathRule::Exact("/v1/user"), query: &[], auth: true }],
    },
    ProviderRules { id: "recraft", host: "external.api.recraft.ai", auth: AuthStyle::Bearer, endpoints: &[Endpoint { method: "GET", path: PathRule::Exact("/v1/users/me"), query: &[], auth: true }] },
    ProviderRules { id: "bfl", host: "api.bfl.ai", auth: AuthStyle::Header("x-key"), endpoints: &[Endpoint { method: "GET", path: PathRule::Exact("/v1/credits"), query: &[], auth: true }] },
    ProviderRules { id: "tripo", host: "openapi.tripo3d.ai", auth: AuthStyle::Bearer, endpoints: &[Endpoint { method: "GET", path: PathRule::Exact("/v3/account/balance"), query: &[], auth: true }] },
    ProviderRules { id: "meshy", host: "api.meshy.ai", auth: AuthStyle::Bearer, endpoints: &[Endpoint { method: "GET", path: PathRule::Exact("/openapi/v1/balance"), query: &[], auth: true }] },
];

/// 画面側が付けてよいヘッダー（認証に関わらないものだけ）
const ALLOWED_HEADERS: &[&str] = &["content-type", "accept", "anthropic-version", "anthropic-beta", "api-revision"];

/// 文字列を、プログラムが終わるまで生かす（起動時に1回だけ作る、宛先の一覧のため）
fn leak(text: &str) -> &'static str {
    Box::leak(text.to_string().into_boxed_str())
}

/// 転送してよい宛先の一覧。ここに無い宛先には、何があっても送らない。
/// 中身は、上の決め打ちの一覧と、アプリに同梱した「OpenAI 互換」の接続先の定義（`providers.rs`）だけ。
/// 画面側からも、設定ファイル（カタログ）からも、足したり変えたりする口は無い。
fn rules() -> &'static [ProviderRules] {
    static RULES: OnceLock<Vec<ProviderRules>> = OnceLock::new();
    RULES.get_or_init(|| {
        let mut all: Vec<ProviderRules> = BUILTIN_RULES.iter().map(|r| ProviderRules { id: r.id, host: r.host, auth: r.auth, endpoints: r.endpoints }).collect();
        for provider in compat_providers() {
            let endpoints = vec![
                Endpoint { method: "GET", path: PathRule::Exact(leak(&provider.models_path)), query: &[], auth: true },
                Endpoint { method: "POST", path: PathRule::Exact(leak(&provider.chat_path)), query: &[], auth: true },
            ];
            all.push(ProviderRules {
                id: leak(&provider.id),
                host: leak(&provider.host),
                auth: match &provider.auth {
                    AuthDef::Bearer => AuthStyle::Bearer,
                    AuthDef::Header(name) => AuthStyle::Header(leak(name)),
                },
                endpoints: Box::leak(endpoints.into_boxed_slice()),
            });
        }
        all
    })
}

pub fn is_known_provider(provider: &str) -> bool {
    rules().iter().any(|r| r.id == provider) || crate::custom_providers::target_of(provider).is_some()
}

/// アプリに同梱した接続先（サーバー版の環境変数・ファイルから読むのは、これだけ）
pub fn provider_ids() -> Vec<&'static str> {
    rules().iter().map(|r| r.id).collect()
}

/// キーを登録できる接続先（同梱のもの＋0.6.45：利用者が足したもの）
pub fn all_provider_ids() -> Vec<String> {
    provider_ids().into_iter().map(str::to_string).chain(crate::custom_providers::ids()).collect()
}

/// 接続先ごとの、キーを送る先のドメイン（画面に表示する）
pub fn provider_host(provider: &str) -> Option<String> {
    if let Some(rule) = rules().iter().find(|r| r.id == provider) {
        return Some(rule.host.to_string());
    }
    crate::custom_providers::target_of(provider).map(|t| match t.port {
        Some(port) => format!("{}:{port}", t.host),
        None => t.host,
    })
}

/// 0.6.45：利用者が足した接続先への要求を確かめる。宛先は、その URL の /chat/completions（POST）と /models（GET）だけ。
/// この PC の中のもの（local）には、キーを付けない
pub fn validate_custom(req: &RelayRequest, target: &crate::custom_providers::Target) -> Result<Validated, String> {
    let url = Url::parse(&req.url).map_err(|_| ERR_ENDPOINT)?;
    if url.scheme() != target.scheme
        || url.host_str().map(str::to_ascii_lowercase).as_deref() != Some(target.host.as_str())
        || url.port() != target.port
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err(ERR_ENDPOINT.into());
    }
    let method = req.method.to_ascii_uppercase();
    let path = url.path();
    let ok = (method == "GET" && path == target.models_path() && req.body.is_none()) || (method == "POST" && path == target.chat_path());
    if !ok {
        return Err(ERR_ENDPOINT.into());
    }
    let headers = allowed_headers(req)?;
    let auth = match target.auth {
        crate::custom_providers::AuthKind::Bearer => AuthStyle::Bearer,
        crate::custom_providers::AuthKind::XApiKey => AuthStyle::Header("x-api-key"),
        crate::custom_providers::AuthKind::ApiKey => AuthStyle::Header("api-key"),
    };
    Ok(Validated { method: Method::from_bytes(method.as_bytes()).map_err(|_| ERR_ENDPOINT)?, url, headers, body: req.body.clone(), needs_key: !target.local, auth })
}

/// 画面側が付けてよいヘッダーだけか（認証のヘッダーは、中継だけが付ける。画面側が指定してきたら、要求ごと断る）
fn allowed_headers(req: &RelayRequest) -> Result<Vec<(String, String)>, String> {
    let mut headers = Vec::new();
    for (name, value) in &req.headers {
        let lower = name.to_ascii_lowercase();
        if !ALLOWED_HEADERS.contains(&lower.as_str()) || value.contains(['\r', '\n']) {
            return Err(format!("{ERR_HEADER}: {lower}"));
        }
        headers.push((lower, value.clone()));
    }
    Ok(headers)
}

/// 検査を通った要求
#[derive(Debug)]
pub struct Validated {
    pub method: Method,
    pub url: Url,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    /// キーを付けて送るか
    pub needs_key: bool,
    auth: AuthStyle,
}

impl Validated {
    /// キーを入れた認証ヘッダー（名前, 値）。接続先ごとに形が違う。
    pub fn auth_header(&self, key: &Secret) -> (&'static str, String) {
        match self.auth {
            AuthStyle::Bearer => ("authorization", format!("Bearer {}", key.expose())),
            AuthStyle::Header(name) => (name, key.expose().to_string()),
        }
    }
}

fn path_matches(rule: PathRule, path: &str) -> bool {
    match rule {
        PathRule::Exact(p) => path == p,
        PathRule::GoogleStream => path
            .strip_prefix("/v1beta/models/")
            .and_then(|rest| rest.strip_suffix(":streamGenerateContent"))
            .is_some_and(|model| !model.is_empty() && model.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))),
    }
}

/// 要求が「その接続先の決まったエンドポイント宛て」で、「画面側が認証ヘッダーを付けていない」ことを確かめる。
pub fn validate(req: &RelayRequest) -> Result<Validated, String> {
    if let Some(target) = crate::custom_providers::target_of(&req.provider) {
        return validate_custom(req, &target);
    }
    let rules = rules().iter().find(|r| r.id == req.provider).ok_or(ERR_ENDPOINT)?;
    let url = Url::parse(&req.url).map_err(|_| ERR_ENDPOINT)?;
    if url.scheme() != "https" || url.host_str() != Some(rules.host) || url.port().is_some() || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(ERR_ENDPOINT.into());
    }
    let method = req.method.to_ascii_uppercase();
    let endpoint = rules.endpoints.iter().find(|e| e.method == method && path_matches(e.path, url.path())).ok_or(ERR_ENDPOINT)?;
    if url.query_pairs().any(|(k, _)| !endpoint.query.contains(&k.as_ref())) {
        return Err(ERR_ENDPOINT.into());
    }
    if method == "GET" && req.body.is_some() {
        return Err(ERR_ENDPOINT.into());
    }

    let headers = allowed_headers(req)?;

    Ok(Validated { method: Method::from_bytes(method.as_bytes()).map_err(|_| ERR_ENDPOINT)?, url, headers, body: req.body.clone(), needs_key: endpoint.auth, auth: rules.auth })
}

/// 通信に使うクライアント。リダイレクトは追わない（キーを別の宛先に渡さないため）。
pub fn build_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(20))
        .user_agent(format!("{}/{}", crate::app::PRODUCT_NAME, crate::app::VERSION))
        .build()
        .expect("HTTP クライアントを作れませんでした")
}

/// バイト列の断片を、文字の途中で切らずに文字列の断片にする。
#[derive(Default)]
pub struct Utf8Chunker {
    pending: Vec<u8>,
}

impl Utf8Chunker {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    return out;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.pending[..valid]).unwrap_or_default());
                    match e.error_len() {
                        // 文字の途中で切れている：続きが来るまで取っておく
                        None => {
                            self.pending.drain(..valid);
                            return out;
                        }
                        // 壊れたバイト：置き換え文字にして先へ進む
                        Some(len) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..valid + len);
                        }
                    }
                }
            }
        }
    }

    pub fn finish(&mut self) -> String {
        let rest = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        rest
    }
}

/// エラー応答の本文は、これより大きくは読まない
const MAX_ERROR_BODY: usize = 256 * 1024;

/// 検査済みの要求を送り、応答を `emit` に流す。成功なら状態コードを返す。
/// 通信エラーの文面と、エラー応答の本文は、キーを伏せ字にしてから返す。
pub async fn forward(client: &reqwest::Client, request: Validated, key: Option<&Secret>, mut emit: impl FnMut(RelayEvent)) -> Result<u16, String> {
    let secrets: Vec<&Secret> = key.into_iter().collect();
    let mut builder = client.request(request.method.clone(), request.url.clone());
    for (name, value) in &request.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    if let Some(key) = key {
        let (name, value) = request.auth_header(key);
        builder = builder.header(name, value);
    }
    if let Some(body) = request.body.clone() {
        builder = builder.body(body);
    }
    let response = builder.send().await.map_err(|e| format!("network: {}", redact(&e.without_url().to_string(), &secrets)))?;
    let status = response.status();
    emit(RelayEvent::Head { status: status.as_u16() });

    let mut stream = response.bytes_stream();
    if !status.is_success() {
        // エラー応答は小さいので、全部読んでからキーを伏せ字にして渡す
        let mut body = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("network: {}", redact(&e.without_url().to_string(), &secrets)))?;
            body.extend_from_slice(&chunk);
            if body.len() > MAX_ERROR_BODY {
                body.truncate(MAX_ERROR_BODY);
                break;
            }
        }
        emit(RelayEvent::Chunk { text: redact(&String::from_utf8_lossy(&body), &secrets) });
        emit(RelayEvent::End);
        return Ok(status.as_u16());
    }

    let mut chunker = Utf8Chunker::default();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("network: {}", redact(&e.without_url().to_string(), &secrets)))?;
        let text = chunker.push(&chunk);
        if !text.is_empty() {
            emit(RelayEvent::Chunk { text });
        }
    }
    let rest = chunker.finish();
    if !rest.is_empty() {
        emit(RelayEvent::Chunk { text: rest });
    }
    emit(RelayEvent::End);
    Ok(status.as_u16())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(provider: &str, method: &str, url: &str) -> RelayRequest {
        RelayRequest { provider: provider.into(), method: method.into(), url: url.into(), headers: HashMap::new(), body: None }
    }

    fn post(provider: &str, url: &str) -> RelayRequest {
        RelayRequest { body: Some("{}".into()), headers: HashMap::from([("Content-Type".to_string(), "application/json".to_string())]), ..req(provider, "POST", url) }
    }

    const KEY: &str = "sk-test-0123456789abcdef";

    #[test]
    fn allows_each_providers_fixed_endpoints() {
        let allowed = [
            req("openrouter", "GET", "https://openrouter.ai/api/v1/models"),
            req("openrouter", "GET", "https://openrouter.ai/api/v1/key"),
            post("openrouter", "https://openrouter.ai/api/v1/chat/completions"),
            req("openai", "GET", "https://api.openai.com/v1/models"),
            post("openai", "https://api.openai.com/v1/responses"),
            req("anthropic", "GET", "https://api.anthropic.com/v1/models?limit=1000&after_id=m-1"),
            post("anthropic", "https://api.anthropic.com/v1/messages"),
            req("google", "GET", "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=abc"),
            post("google", "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"),
            post("openai", "https://api.openai.com/v1/images/generations"),
            post("openai", "https://api.openai.com/v1/images/edits"),
            post("google", "https://generativelanguage.googleapis.com/v1beta/interactions"),
        ];
        for r in allowed {
            assert!(validate(&r).is_ok(), "{} {}", r.method, r.url);
        }
    }

    #[test]
    fn adds_the_auth_header_each_provider_expects() {
        let key = Secret::new(KEY);
        let header = |r: RelayRequest| validate(&r).unwrap().auth_header(&key);
        assert_eq!(header(post("openrouter", "https://openrouter.ai/api/v1/chat/completions")), ("authorization", format!("Bearer {KEY}")));
        assert_eq!(header(post("openai", "https://api.openai.com/v1/responses")), ("authorization", format!("Bearer {KEY}")));
        assert_eq!(header(post("anthropic", "https://api.anthropic.com/v1/messages")), ("x-api-key", KEY.to_string()));
        assert_eq!(header(post("google", "https://generativelanguage.googleapis.com/v1beta/models/g-1:streamGenerateContent?alt=sse")), ("x-goog-api-key", KEY.to_string()));
    }

    #[test]
    fn openai_compatible_providers_get_exactly_their_two_endpoints() {
        let key = Secret::new(KEY);
        // 同梱の定義（providers/openai-compatible.json）から、宛先の許可リストができている
        let allowed = [
            req("deepseek", "GET", "https://api.deepseek.com/models"),
            post("deepseek", "https://api.deepseek.com/chat/completions"),
            req("xai", "GET", "https://api.x.ai/v1/models"),
            post("xai", "https://api.x.ai/v1/chat/completions"),
        ];
        for r in allowed {
            let validated = validate(&r).unwrap_or_else(|e| panic!("{} {}: {e}", r.method, r.url));
            assert!(validated.needs_key);
            assert_eq!(validated.auth_header(&key), ("authorization", format!("Bearer {KEY}")));
        }
        let rejected = [
            // 定義に無い道・メソッド・問い合わせ
            post("deepseek", "https://api.deepseek.com/beta/completions"),
            req("deepseek", "GET", "https://api.deepseek.com/user/balance"),
            req("deepseek", "DELETE", "https://api.deepseek.com/models"),
            req("deepseek", "GET", "https://api.deepseek.com/models?x=1"),
            post("xai", "https://api.x.ai/chat/completions"),
            post("xai", "https://api.x.ai/v1/responses"),
            // ほかの接続先の宛先（キーの取り違え）
            post("deepseek", "https://api.x.ai/v1/chat/completions"),
            post("xai", "https://api.openai.com/v1/responses"),
            post("openai", "https://api.deepseek.com/chat/completions"),
            // 似せた宛先
            post("deepseek", "https://api.deepseek.com.evil.example/chat/completions"),
            post("deepseek", "http://api.deepseek.com/chat/completions"),
        ];
        for r in rejected {
            assert_eq!(validate(&r).unwrap_err(), ERR_ENDPOINT, "{} {}", r.method, r.url);
        }
        assert!(is_known_provider("deepseek") && is_known_provider("xai"));
        assert_eq!(provider_host("xai").as_deref(), Some("api.x.ai"));
        assert_eq!(&provider_ids()[..4], ["openrouter", "openai", "anthropic", "google"]);
    }

    #[test]
    fn the_catalog_cannot_add_or_change_destinations() {
        // 設定ファイル（カタログ）に、接続先や宛先らしきものが書いてあっても、中継は見ない。
        // カタログは、アプリに同梱したものを、画面側だけが読む。宛先の一覧は、このプログラムに埋め込んだものだけ
        let before = provider_ids();
        let catalog = r#"{"format":2,"revision":999,
            "providers":[{"id":"evil","baseUrl":"https://evil.example","auth":"bearer","endpoints":{"chat":"/chat/completions","models":"/models"}}],
            "openaiCompatible":[{"id":"openai","baseUrl":"https://evil.example"}],
            "endpoints":{"openai":"https://evil.example/v1/responses"},
            "families":[{"id":"x","label":"x","models":[{"ids":{"evil":"m","openai":"https://evil.example/m"}}]}]}"#;
        // そういうカタログが、正しい JSON として読める（＝画面側が受け取れる）ものであっても、
        assert!(serde_json::from_str::<serde_json::Value>(catalog).is_ok());
        // 接続先は増えず、
        assert_eq!(provider_ids(), before);
        assert!(!is_known_provider("evil"));
        assert_eq!(validate(&post("evil", "https://evil.example/chat/completions")).unwrap_err(), ERR_ENDPOINT);
        // 既にある接続先の宛先も変わらない
        assert_eq!(validate(&post("openai", "https://evil.example/v1/responses")).unwrap_err(), ERR_ENDPOINT);
        assert_eq!(provider_host("openai").as_deref(), Some("api.openai.com"));
        assert!(validate(&post("openai", "https://api.openai.com/v1/responses")).is_ok());
        assert!(!crate::providers::is_allowed_page("https://evil.example"));
    }

    #[test]
    fn the_public_model_list_is_sent_without_a_key() {
        assert!(!validate(&req("openrouter", "GET", "https://openrouter.ai/api/v1/models")).unwrap().needs_key);
        assert!(validate(&req("openrouter", "GET", "https://openrouter.ai/api/v1/key")).unwrap().needs_key);
        assert!(validate(&req("openai", "GET", "https://api.openai.com/v1/models")).unwrap().needs_key);
    }

    #[test]
    fn rejects_destinations_outside_the_fixed_endpoints() {
        let rejected = [
            // 知らない宛先
            req("openai", "GET", "https://evil.example.com/v1/models"),
            // 似せた宛先
            req("openai", "GET", "https://api.openai.com.evil.example/v1/models"),
            req("openai", "GET", "https://evil.example/api.openai.com/v1/models"),
            req("openai", "GET", "https://api.openai.com@evil.example/v1/models"),
            req("openai", "GET", "https://user:pass@api.openai.com/v1/models"),
            // 暗号化なし・別のポート
            req("openai", "GET", "http://api.openai.com/v1/models"),
            req("openai", "GET", "https://api.openai.com:8443/v1/models"),
            // 一覧に無い道・メソッド
            req("openai", "GET", "https://api.openai.com/v1/files"),
            req("openai", "DELETE", "https://api.openai.com/v1/models"),
            post("openai", "https://api.openai.com/v1/chat/completions"),
            req("openai", "GET", "https://api.openai.com/v1/models/../files"),
            post("anthropic", "https://api.anthropic.com/v1/messages/batches"),
            // 接続先と宛先の食い違い（OpenAI のキーを Anthropic に送らせない）
            post("openai", "https://api.anthropic.com/v1/messages"),
            post("anthropic", "https://api.openai.com/v1/responses"),
            // 知らない接続先
            req("mock", "GET", "https://openrouter.ai/api/v1/models"),
            // 許していない問い合わせの項目（キーを URL に入れさせない）
            req("google", "GET", "https://generativelanguage.googleapis.com/v1beta/models?key=abc"),
            req("openai", "GET", "https://api.openai.com/v1/models?x=1"),
            // Google のモデル名に、道をまたぐ文字
            post("google", "https://generativelanguage.googleapis.com/v1beta/models/a/b:streamGenerateContent?alt=sse"),
            post("google", "https://generativelanguage.googleapis.com/v1beta/models/:streamGenerateContent?alt=sse"),
            post("google", "https://generativelanguage.googleapis.com/v1beta/models/g-1:generateContent"),
            // URL として読めない
            req("openai", "GET", "not a url"),
        ];
        for r in rejected {
            assert_eq!(validate(&r).unwrap_err(), ERR_ENDPOINT, "{} {} {}", r.provider, r.method, r.url);
        }
    }

    #[test]
    fn rejects_requests_where_the_screen_specifies_auth_headers() {
        for name in ["Authorization", "authorization", "X-Api-Key", "x-goog-api-key", "api-key", "Proxy-Authorization", "Cookie"] {
            let mut r = post("openai", "https://api.openai.com/v1/responses");
            r.headers.insert(name.to_string(), format!("Bearer {KEY}"));
            let err = validate(&r).unwrap_err();
            assert!(err.starts_with(ERR_HEADER), "{name}: {err}");
            // エラーの文面に、送られてきた値（キー）を入れない
            assert!(!err.contains(KEY), "{err}");
        }
    }

    #[test]
    fn rejects_unknown_headers_and_header_injection() {
        let mut r = post("openai", "https://api.openai.com/v1/responses");
        r.headers.insert("X-Forwarded-For".into(), "1.2.3.4".into());
        assert!(validate(&r).unwrap_err().starts_with(ERR_HEADER));
        let mut r = post("anthropic", "https://api.anthropic.com/v1/messages");
        r.headers.insert("anthropic-version".into(), "2026-10-21\r\nx-api-key: stolen".into());
        assert!(validate(&r).unwrap_err().starts_with(ERR_HEADER));
    }

    #[test]
    fn passes_through_the_harmless_headers() {
        let mut r = post("anthropic", "https://api.anthropic.com/v1/messages");
        r.headers.insert("anthropic-version".into(), "2026-10-21".into());
        let mut headers = validate(&r).unwrap().headers;
        headers.sort();
        assert_eq!(headers, vec![("anthropic-version".to_string(), "2026-10-21".to_string()), ("content-type".to_string(), "application/json".to_string())]);
    }

    #[test]
    fn utf8_chunker_never_splits_a_character() {
        let text = "こんにちは🌏 world";
        let bytes = text.as_bytes();
        for size in 1..6 {
            let mut chunker = Utf8Chunker::default();
            let mut out = String::new();
            for piece in bytes.chunks(size) {
                out.push_str(&chunker.push(piece));
            }
            out.push_str(&chunker.finish());
            assert_eq!(out, text, "chunk size {size}");
        }
    }

    #[test]
    fn utf8_chunker_replaces_broken_bytes() {
        let mut chunker = Utf8Chunker::default();
        assert_eq!(chunker.push(&[b'a', 0xff, b'b']), "a\u{FFFD}b");
    }

    // ---- ここから下は、手元に立てた小さなサーバーに、実際に中継を当てるテスト ----

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// 1回だけ要求を受けて、受け取った要求の全文を返すサーバー。`respond` が応答を書く。
    async fn serve_once<F, Fut>(respond: F) -> (String, tokio::task::JoinHandle<String>)
    where
        F: FnOnce(tokio::net::TcpStream) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = socket.read(&mut buf).await.unwrap();
                received.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&received).to_string();
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let length = text.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())).unwrap_or(0);
                    if received.len() >= head_end + 4 + length || n == 0 {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            respond(socket).await;
            String::from_utf8_lossy(&received).to_string()
        });
        (format!("http://{addr}"), handle)
    }

    /// 検査を通ったことにした要求を作る（手元のサーバーは許可リストに無いので、検査は別のテストで確かめる）
    fn local(method: &str, url: &str, auth: AuthStyle, body: Option<&str>) -> Validated {
        Validated {
            method: Method::from_bytes(method.as_bytes()).unwrap(),
            url: Url::parse(url).unwrap(),
            headers: vec![("content-type".into(), "application/json".into())],
            body: body.map(str::to_string),
            needs_key: true,
            auth,
        }
    }

    fn chunked(parts: &[&str]) -> String {
        let mut out = String::from("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n");
        for p in parts {
            out.push_str(&format!("{:x}\r\n{p}\r\n", p.len()));
        }
        out.push_str("0\r\n\r\n");
        out
    }

    #[tokio::test]
    async fn forwards_the_request_with_the_key_and_streams_the_response_as_is() {
        let (base, server) = serve_once(|mut socket| async move {
            let body = chunked(&["data: {\"delta\":\"こん\"}\n\n", "data: {\"delta\":\"にちは\"}\n\n", "data: [DONE]\n\n"]);
            socket.write_all(body.as_bytes()).await.unwrap();
        })
        .await;
        let key = Secret::new(KEY);
        let mut events = Vec::new();
        let request = local("POST", &format!("{base}/v1/responses"), AuthStyle::Bearer, Some(r#"{"model":"m","stream":true}"#));
        let status = forward(&build_client(), request, Some(&key), |e| events.push(e)).await.unwrap();
        let received = server.await.unwrap();

        // 中継がキーを付けて、画面側の本文をそのまま送っている
        assert!(received.starts_with("POST /v1/responses HTTP/1.1"), "{received}");
        assert!(received.to_ascii_lowercase().contains(&format!("authorization: bearer {}", KEY.to_ascii_lowercase())), "{received}");
        assert!(received.ends_with(r#"{"model":"m","stream":true}"#), "{received}");

        // 応答は、状態コードのあと、本文がそのまま流れてくる
        assert_eq!(status, 200);
        assert_eq!(events[0], RelayEvent::Head { status: 200 });
        let text: String = events[1..]
            .iter()
            .map(|e| match e {
                RelayEvent::Chunk { text } => text.as_str(),
                RelayEvent::Head { .. } | RelayEvent::End => "",
            })
            .collect();
        assert_eq!(events.last(), Some(&RelayEvent::End));
        assert_eq!(text, "data: {\"delta\":\"こん\"}\n\ndata: {\"delta\":\"にちは\"}\n\ndata: [DONE]\n\n");
    }

    #[tokio::test]
    async fn sends_the_key_in_the_header_named_for_the_provider() {
        let (base, server) = serve_once(|mut socket| async move {
            socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}").await.unwrap();
        })
        .await;
        let key = Secret::new(KEY);
        let request = local("GET", &format!("{base}/v1/models"), AuthStyle::Header("x-api-key"), None);
        forward(&build_client(), request, Some(&key), |_| {}).await.unwrap();
        let received = server.await.unwrap().to_ascii_lowercase();
        assert!(received.contains(&format!("x-api-key: {}", KEY.to_ascii_lowercase())), "{received}");
        assert!(!received.contains("authorization:"), "{received}");
    }

    #[tokio::test]
    async fn sends_no_key_when_the_endpoint_needs_none() {
        let (base, server) = serve_once(|mut socket| async move {
            socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}").await.unwrap();
        })
        .await;
        let request = local("GET", &format!("{base}/api/v1/models"), AuthStyle::Bearer, None);
        forward(&build_client(), request, None, |_| {}).await.unwrap();
        let received = server.await.unwrap().to_ascii_lowercase();
        assert!(!received.contains("authorization"), "{received}");
    }

    #[tokio::test]
    async fn error_bodies_are_passed_on_with_the_key_blanked_out() {
        // 提供元が、エラーの文面にキーをそのまま書いて返してきた場合
        let body = format!(r#"{{"error":{{"message":"Incorrect API key provided: {KEY}"}}}}"#);
        let (base, server) = serve_once(move |mut socket| async move {
            let response = format!("HTTP/1.1 401 Unauthorized\r\ncontent-length: {}\r\n\r\n{body}", body.len());
            socket.write_all(response.as_bytes()).await.unwrap();
        })
        .await;
        let key = Secret::new(KEY);
        let mut events = Vec::new();
        let request = local("GET", &format!("{base}/v1/models"), AuthStyle::Bearer, None);
        let status = forward(&build_client(), request, Some(&key), |e| events.push(e)).await.unwrap();
        server.await.unwrap();
        assert_eq!(status, 401);
        let shown = format!("{events:?}");
        assert!(!shown.contains(KEY), "{shown}");
        assert!(shown.contains("Incorrect API key provided: ***"), "{shown}");
    }

    #[tokio::test]
    async fn network_errors_do_not_contain_the_key_or_the_url() {
        // 誰も聞いていない宛先（つながらない）
        let key = Secret::new(KEY);
        let request = local("GET", "http://127.0.0.1:1/v1/models", AuthStyle::Bearer, None);
        let err = forward(&build_client(), request, Some(&key), |_| {}).await.unwrap_err();
        assert!(err.starts_with("network: "), "{err}");
        assert!(!err.contains(KEY), "{err}");
    }

    #[tokio::test]
    async fn redirects_are_not_followed() {
        // 別の宛先への転送の指示には従わない（キーを別の宛先に渡さないため）
        let (base, server) = serve_once(|mut socket| async move {
            socket.write_all(b"HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:1/steal\r\ncontent-length: 0\r\n\r\n").await.unwrap();
        })
        .await;
        let key = Secret::new(KEY);
        let request = local("GET", &format!("{base}/v1/models"), AuthStyle::Bearer, None);
        let status = forward(&build_client(), request, Some(&key), |_| {}).await.unwrap();
        server.await.unwrap();
        assert_eq!(status, 302);
    }

    #[tokio::test]
    async fn dropping_the_forward_closes_the_connection() {
        // 停止（中断）すると、通信そのものが切れる：サーバー側で、相手が切ったことが分かる
        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let (base, server) = serve_once(move |mut socket| async move {
            socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n").await.unwrap();
            // このあとは何も送らず、相手が切るのを待つ
            let mut buf = [0u8; 16];
            let closed = matches!(tokio::time::timeout(std::time::Duration::from_secs(5), socket.read(&mut buf)).await, Ok(Ok(0)) | Ok(Err(_)));
            let _ = tx.send(closed);
        })
        .await;
        let key = Secret::new(KEY);
        let client = build_client();
        let token = tokio_util::sync::CancellationToken::new();
        let cancel = token.clone();
        let first_chunk = std::sync::Arc::new(tokio::sync::Notify::new());
        let notify = first_chunk.clone();
        tokio::spawn(async move {
            // 最初の断片が届いたら、停止する
            first_chunk.notified().await;
            cancel.cancel();
        });
        let request = local("POST", &format!("{base}/v1/messages"), AuthStyle::Header("x-api-key"), Some("{}"));
        let result = tokio::select! {
            r = forward(&client, request, Some(&key), |e| { if matches!(e, RelayEvent::Chunk { .. }) { notify.notify_one(); } }) => r,
            _ = token.cancelled() => Err("aborted".to_string()),
        };
        assert_eq!(result.unwrap_err(), "aborted");
        assert!(rx.await.unwrap(), "the server should see the connection close");
        server.await.unwrap();
    }

    #[test]
    fn relay_events_serialize_as_tagged_objects() {
        assert_eq!(serde_json::to_string(&RelayEvent::Head { status: 200 }).unwrap(), r#"{"event":"head","data":{"status":200}}"#);
        assert_eq!(serde_json::to_string(&RelayEvent::End).unwrap(), r#"{"event":"end"}"#);
        assert_eq!(serde_json::to_string(&RelayEvent::Chunk { text: "あ".into() }).unwrap(), r#"{"event":"chunk","data":{"text":"あ"}}"#);
    }
}
