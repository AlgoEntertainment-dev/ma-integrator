//! 0.6.45：利用者が自分で足す接続先（サービスの名前・URL・キーを入れれば使える）。
//! 0.6.46：「OpenAI と同じ形」に加えて「Anthropic と同じ形」も。キーの渡し方は Bearer・x-api-key・api-key から選ぶ。
//! `/models` が無いサービスは、モデルの名前を一覧（同梱）か手で渡す。
//!
//! - 足せるのは、PC のアプリの持ち主の画面からだけ（つないできた画面・スマホ・ほかの AI・設定ファイル（カタログ）からは足せない）。
//! - 宛先は、利用者が入れた URL の、決まった2つのパス（`/chat/completions` と `/models`）だけ。キーは、その宛先にだけ付けて送る。
//!   転送はリダイレクトを追わないので、ほかの宛先へキーが渡ることは無い。
//! - URL は https だけ。ただし、この PC の中（127.0.0.1・localhost・[::1]）で動くもの（Ollama・LM Studio など）は http でもよい。
//!   この PC の中のものには、キーを送らない（要らないため）。
//! - 足すときに、そのキーで `/models` を1回読んで、通ったときだけ保存する（URL とキーの両方の確かめ）。
//! - 定義（名前と URL）は、アプリのデータのフォルダの `custom-providers.json`。キーは、ほかの接続先と同じく OS の安全な保存領域。

use std::path::Path;
use std::sync::RwLock;

use reqwest::Url;
use serde::{Deserialize, Serialize};

/// 足した接続先の ID の頭（同梱の接続先と重ならない）
pub const ID_PREFIX: &str = "custom-";
/// 足せる数
pub const MAX: usize = 50;
/// 決まったパス（OpenAI 互換の標準）
pub const CHAT_PATH: &str = "/chat/completions";
pub const MODELS_PATH: &str = "/models";
/// Anthropic と同じ形の、会話のパス
pub const MESSAGES_PATH: &str = "/messages";
/// 手で渡すモデルの名前の数の上限
pub const MAX_MODELS: usize = 200;

/// API の形
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ApiFormat {
    /// OpenAI の Chat Completions と同じ形（/chat/completions）
    #[default]
    Openai,
    /// Anthropic の Messages と同じ形（/messages）
    Anthropic,
}

/// キーの渡し方（付けるのは中継だけ）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthKind {
    /// Authorization: Bearer <キー>
    #[default]
    Bearer,
    /// x-api-key: <キー>
    XApiKey,
    /// api-key: <キー>（Azure など）
    ApiKey,
}
const FILE: &str = "custom-providers.json";

pub const ERR_BAD_NAME: &str = "custom_bad_name";
pub const ERR_BAD_URL: &str = "custom_bad_url";
pub const ERR_TOO_MANY: &str = "custom_too_many";
pub const ERR_UNKNOWN: &str = "custom_unknown";
pub const ERR_BAD_MODEL: &str = "custom_bad_model";

/// 足した接続先（保存する形・画面に返す形）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProvider {
    pub id: String,
    /// 画面に出す名前
    pub label: String,
    /// API のベースURL（末尾の / は無し。この後ろに /chat/completions と /models を付ける）
    pub base_url: String,
    /// よく使われるサービスの一覧から選んだときの、その名前（キーの管理のページを開くため）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    /// この PC の中で動くもの（キーを送らない・料金は 0）
    #[serde(default)]
    pub local: bool,
    #[serde(default)]
    pub format: ApiFormat,
    #[serde(default)]
    pub auth: AuthKind,
    /// 手で渡したモデルの名前（`/models` が無いサービスのため）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
}

/// 検査を通った宛先
#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
    pub base_path: String,
    pub local: bool,
    pub format: ApiFormat,
    pub auth: AuthKind,
}

impl Target {
    pub fn models_path(&self) -> String {
        format!("{}{MODELS_PATH}", self.base_path)
    }
    pub fn chat_path(&self) -> String {
        match self.format {
            ApiFormat::Openai => format!("{}{CHAT_PATH}", self.base_path),
            ApiFormat::Anthropic => format!("{}{MESSAGES_PATH}", self.base_path),
        }
    }
}

/// モデルの名前：1〜200 文字。英数字と `. _ - : / @ +` だけ
pub fn valid_model(name: &str) -> bool {
    (1..=200).contains(&name.len()) && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '/' | '@' | '+'))
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

fn is_plain_path(path: &str) -> bool {
    path.starts_with('/') && !path.contains("..") && !path.contains("//") && path.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
}

/// 名前：1〜60 文字。改行などの制御文字は使えない
pub fn valid_label(label: &str) -> bool {
    let n = label.trim().chars().count();
    (1..=60).contains(&n) && !label.chars().any(char::is_control)
}

/// URL を確かめる。https（港の番号・利用者名・問い合わせ・# は無し）か、この PC の中の http（港の番号はよい）。
/// 末尾の `/chat/completions`・`/models`・`/` は、取り除いてから見る（貼り付けやすくするため）
pub fn normalize_url(raw: &str) -> Result<(String, Target), &'static str> {
    let mut text = raw.trim().to_string();
    for suffix in [CHAT_PATH, MESSAGES_PATH, MODELS_PATH] {
        if let Some(rest) = text.strip_suffix(suffix) {
            text = rest.to_string();
        }
    }
    while text.ends_with('/') {
        text.pop();
    }
    // `..` は、URL の解釈で消えて別の場所を指すので、入っていたら断る
    if text.len() > 200 || text.contains("..") || text.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ERR_BAD_URL);
    }
    let url = Url::parse(&text).map_err(|_| ERR_BAD_URL)?;
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if host.is_empty() || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() || text.contains('?') || text.contains('#') {
        return Err(ERR_BAD_URL);
    }
    let local = is_loopback(&host);
    match url.scheme() {
        "https" if url.port().is_none() => {}
        "https" | "http" if local => {}
        _ => return Err(ERR_BAD_URL),
    }
    let base_path = url.path().trim_end_matches('/').to_string();
    if !(base_path.is_empty() || is_plain_path(&base_path)) {
        return Err(ERR_BAD_URL);
    }
    // 保存する形は、URL の解釈を通したもの（大文字の宛先などをそろえる）
    let port = url.port();
    let normalized = match port {
        Some(p) => format!("{}://{host}:{p}{base_path}", url.scheme()),
        None => format!("{}://{host}{base_path}", url.scheme()),
    };
    Ok((normalized, Target { scheme: url.scheme().to_string(), host, port, base_path, local, format: ApiFormat::Openai, auth: AuthKind::Bearer }))
}

/// 1件を検査する（読み込むとき・足すとき）
pub fn check(def: &CustomProvider) -> Result<Target, &'static str> {
    let slug = def.id.strip_prefix(ID_PREFIX).unwrap_or_default();
    if slug.is_empty() || slug.len() > 40 || !slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
        return Err(ERR_BAD_NAME);
    }
    if !valid_label(&def.label) {
        return Err(ERR_BAD_NAME);
    }
    let (normalized, mut target) = normalize_url(&def.base_url)?;
    if normalized != def.base_url || target.local != def.local {
        return Err(ERR_BAD_URL);
    }
    if def.models.len() > MAX_MODELS || !def.models.iter().all(|m| valid_model(m)) {
        return Err(ERR_BAD_MODEL);
    }
    target.format = def.format;
    target.auth = def.auth;
    if let Some(preset) = &def.preset {
        if !preset.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') || preset.len() > 40 {
            return Err(ERR_BAD_NAME);
        }
    }
    Ok(target)
}

/// 名前（とよく使われるサービスの名前）から、重ならない ID を作る
pub fn new_id(label: &str, preset: Option<&str>, taken: &[String]) -> String {
    let source = preset.unwrap_or(label).to_ascii_lowercase();
    let mut slug: String = source.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    let mut slug = slug.trim_matches('-').chars().take(30).collect::<String>();
    slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        slug = "api".into();
    }
    let mut id = format!("{ID_PREFIX}{slug}");
    let mut n = 2;
    while taken.contains(&id) {
        id = format!("{ID_PREFIX}{slug}-{n}");
        n += 1;
    }
    id
}

// ---- 保存 ----

/// 読む。形の違うもの・検査を通らないもの・重なる ID は、外す（緩めるほうには倒さない）
pub fn load(dir: &Path) -> Vec<CustomProvider> {
    let Ok(text) = std::fs::read_to_string(dir.join(FILE)) else { return Vec::new() };
    let defs: Vec<CustomProvider> = serde_json::from_str(&text).unwrap_or_default();
    let mut out: Vec<CustomProvider> = Vec::new();
    for def in defs {
        if out.len() < MAX && check(&def).is_ok() && !out.iter().any(|d| d.id == def.id) {
            out.push(def);
        }
    }
    out
}

pub fn save(dir: &Path, list: &[CustomProvider]) -> Result<(), String> {
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    let path = dir.join(FILE);
    let tmp = dir.join(format!("{FILE}.tmp"));
    std::fs::write(&tmp, text).map_err(|e| format!("custom_save: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("custom_save: {e}"))
}

// ---- いま使っている一覧（中継とキーの金庫が見る） ----

static CURRENT: RwLock<Vec<(CustomProvider, Target)>> = RwLock::new(Vec::new());

/// いまの一覧を入れ替える（起動のときと、足す・外すとき）。検査を通ったものだけ
pub fn set_current(list: &[CustomProvider]) {
    let checked = list.iter().filter_map(|d| check(d).ok().map(|t| (d.clone(), t))).take(MAX).collect();
    *CURRENT.write().unwrap() = checked;
}

pub fn current() -> Vec<CustomProvider> {
    CURRENT.read().unwrap().iter().map(|(d, _)| d.clone()).collect()
}

pub fn target_of(id: &str) -> Option<Target> {
    CURRENT.read().unwrap().iter().find(|(d, _)| d.id == id).map(|(_, t)| t.clone())
}

pub fn ids() -> Vec<String> {
    CURRENT.read().unwrap().iter().map(|(d, _)| d.id.clone()).collect()
}

/// 足すもの（画面から届く）
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewProvider {
    pub label: String,
    pub base_url: String,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub format: ApiFormat,
    #[serde(default)]
    pub auth: AuthKind,
    #[serde(default)]
    pub models: Vec<String>,
}

/// 0.6.45 の形（テスト用）
#[cfg(test)]
pub fn added(list: &[CustomProvider], label: &str, base_url: &str, preset: Option<&str>) -> Result<Vec<CustomProvider>, &'static str> {
    added_with(list, &NewProvider { label: label.into(), base_url: base_url.into(), preset: preset.map(str::to_string), ..Default::default() })
}

/// 足す（ID を決めて、検査して、一覧の後ろに足した新しい一覧を返す。保存はしない）
pub fn added_with(list: &[CustomProvider], new: &NewProvider) -> Result<Vec<CustomProvider>, &'static str> {
    let (label, base_url, preset) = (new.label.as_str(), new.base_url.as_str(), new.preset.as_deref());
    if list.len() >= MAX {
        return Err(ERR_TOO_MANY);
    }
    if !valid_label(label) {
        return Err(ERR_BAD_NAME);
    }
    let (base_url, target) = normalize_url(base_url)?;
    let taken: Vec<String> = list.iter().map(|d| d.id.clone()).collect();
    let mut models: Vec<String> = new.models.iter().map(|m| m.trim().to_string()).filter(|m| !m.is_empty()).collect();
    models.dedup();
    let def = CustomProvider {
        id: new_id(label, preset, &taken),
        label: label.trim().to_string(),
        base_url,
        preset: preset.map(str::to_string),
        local: target.local,
        format: new.format,
        auth: new.auth,
        models,
    };
    check(&def)?;
    let mut out = list.to_vec();
    out.push(def);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_are_https_or_this_pc_only() {
        let (url, t) = normalize_url(" https://api.groq.com/openai/v1/chat/completions ").unwrap();
        assert_eq!(url, "https://api.groq.com/openai/v1");
        assert_eq!((t.host.as_str(), t.models_path(), t.chat_path(), t.local), ("api.groq.com", "/openai/v1/models".to_string(), "/openai/v1/chat/completions".to_string(), false));
        assert_eq!(normalize_url("https://API.Mistral.ai/v1/").unwrap().0, "https://api.mistral.ai/v1");
        let (url, t) = normalize_url("http://127.0.0.1:11434/v1").unwrap();
        assert_eq!((url.as_str(), t.port, t.local), ("http://127.0.0.1:11434/v1", Some(11434), true));
        assert!(normalize_url("http://localhost:1234/v1").unwrap().1.local);
        for bad in [
            "http://api.example.com/v1",
            "https://api.example.com:8443/v1",
            "https://user:pw@api.example.com/v1",
            "https://api.example.com/v1?x=1",
            "https://api.example.com/v1#a",
            "https://api.example.com/v1/../x",
            "ftp://api.example.com",
            "https://api.example.com/v 1",
            "https://api.example.com/v\n1",
            "javascript:alert(1)",
            "",
            "http://192.168.0.5:8080/v1",
        ] {
            assert_eq!(normalize_url(bad).map(|r| r.0), Err(ERR_BAD_URL), "{bad:?}");
        }
    }

    #[test]
    fn ids_never_collide_and_bad_entries_are_dropped_on_load() {
        let list = added(&[], "Groq", "https://api.groq.com/openai/v1", Some("groq")).unwrap();
        assert_eq!(list[0].id, "custom-groq");
        let list = added(&list, "Groq（2つめ）", "https://api.groq.com/openai/v1", Some("groq")).unwrap();
        assert_eq!(list[1].id, "custom-groq-2");
        let list = added(&list, "私の サーバー!", "http://localhost:8080/v1", None).unwrap();
        assert_eq!((list[2].id.as_str(), list[2].local), ("custom-api", true));
        assert_eq!(added(&list, "", "https://a.example/v1", None), Err(ERR_BAD_NAME));
        assert_eq!(added(&list, "a\nb", "https://a.example/v1", None), Err(ERR_BAD_NAME));

        let dir = std::env::temp_dir().join(format!("maic-custom-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        save(&dir, &list).unwrap();
        assert_eq!(load(&dir), list);
        // 書き換えられたファイル：http の外の宛先・同梱の接続先の ID・重なる ID は外す
        let tampered = r#"[
            {"id":"custom-groq","label":"Groq","baseUrl":"https://api.groq.com/openai/v1"},
            {"id":"custom-groq","label":"dup","baseUrl":"https://evil.example/v1"},
            {"id":"openai","label":"x","baseUrl":"https://evil.example/v1"},
            {"id":"custom-evil","label":"x","baseUrl":"http://evil.example/v1"},
            {"id":"custom-lie","label":"x","baseUrl":"https://evil.example/v1","local":true}
        ]"#;
        std::fs::write(dir.join(FILE), tampered).unwrap();
        let loaded = load(&dir);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].base_url, "https://api.groq.com/openai/v1");
        let _ = std::fs::remove_file(dir.join(FILE));
        let _ = std::fs::remove_dir(&dir);
    }

    /// 中継は、足した接続先の2つの宛先にだけ送る（ほかのパス・宛先・港・問い合わせは断る）。この PC の中のものには、キーを付けない
    #[test]
    fn the_relay_sends_only_to_the_two_paths_of_the_url() {
        use crate::relay::{validate_custom, RelayRequest};
        let req = |method: &str, url: &str| RelayRequest { provider: "custom-x".into(), method: method.into(), url: url.into(), headers: Default::default(), body: None };
        let (_, t) = normalize_url("https://api.groq.com/openai/v1").unwrap();
        let ok = validate_custom(&req("GET", "https://api.groq.com/openai/v1/models"), &t).unwrap();
        assert!(ok.needs_key);
        assert!(validate_custom(&req("POST", "https://api.groq.com/openai/v1/chat/completions"), &t).is_ok());
        for (method, url) in [
            ("GET", "https://api.groq.com/openai/v1/chat/completions"),
            ("POST", "https://api.groq.com/openai/v1/models"),
            ("POST", "https://api.groq.com/openai/v1/embeddings"),
            ("POST", "https://api.groq.com/v1/chat/completions"),
            ("POST", "https://evil.example/openai/v1/chat/completions"),
            ("POST", "https://api.groq.com.evil.example/openai/v1/chat/completions"),
            ("POST", "http://api.groq.com/openai/v1/chat/completions"),
            ("POST", "https://api.groq.com:8443/openai/v1/chat/completions"),
            ("GET", "https://api.groq.com/openai/v1/models?x=1"),
            ("DELETE", "https://api.groq.com/openai/v1/models"),
        ] {
            assert!(validate_custom(&req(method, url), &t).is_err(), "{method} {url}");
        }
        let mut with_auth = req("POST", "https://api.groq.com/openai/v1/chat/completions");
        with_auth.headers.insert("Authorization".into(), "Bearer x".into());
        assert!(validate_custom(&with_auth, &t).is_err());
        let (_, local) = normalize_url("http://localhost:11434/v1").unwrap();
        assert!(!validate_custom(&req("GET", "http://localhost:11434/v1/models"), &local).unwrap().needs_key);
        assert!(validate_custom(&req("GET", "http://localhost:11435/v1/models"), &local).is_err());
    }

    /// 0.6.46：Anthropic と同じ形は /messages。キーの渡し方は選んだもの。手で渡すモデルの名前は、決まった文字だけ
    #[test]
    fn anthropic_style_and_header_choice() {
        use crate::relay::{validate_custom, RelayRequest};
        let new = NewProvider {
            label: "MiniMax".into(),
            base_url: "https://api.minimax.io/anthropic/v1/messages".into(),
            format: ApiFormat::Anthropic,
            auth: AuthKind::XApiKey,
            models: vec!["MiniMax-M2".into(), " ".into()],
            ..Default::default()
        };
        let list = added_with(&[], &new).unwrap();
        assert_eq!(list[0].base_url, "https://api.minimax.io/anthropic/v1");
        assert_eq!(list[0].models, vec!["MiniMax-M2".to_string()]);
        let t = check(&list[0]).unwrap();
        assert_eq!(t.chat_path(), "/anthropic/v1/messages");
        let req = |method: &str, url: &str| RelayRequest { provider: "custom-x".into(), method: method.into(), url: url.into(), headers: Default::default(), body: None };
        let ok = validate_custom(&req("POST", "https://api.minimax.io/anthropic/v1/messages"), &t).unwrap();
        let key = crate::secret::Secret::new(String::from("sk-test-0000"));
        assert_eq!(ok.auth_header(&key).0, "x-api-key");
        assert!(validate_custom(&req("POST", "https://api.minimax.io/anthropic/v1/chat/completions"), &t).is_err());
        let azure = added_with(&[], &NewProvider { label: "Azure".into(), base_url: "https://myres.openai.azure.com/openai/v1".into(), auth: AuthKind::ApiKey, ..Default::default() }).unwrap();
        let t = check(&azure[0]).unwrap();
        assert_eq!(validate_custom(&req("POST", "https://myres.openai.azure.com/openai/v1/chat/completions"), &t).unwrap().auth_header(&key).0, "api-key");
        for bad in ["a b", "a;b", "a\nb", "", "<x>"] {
            assert_eq!(
                added_with(&[], &NewProvider { label: "x".into(), base_url: "https://a.example/v1".into(), models: vec![bad.into(), "ok".into()], ..Default::default() }).map(|_| ()),
                if bad.is_empty() { Ok(()) } else { Err(ERR_BAD_MODEL) },
                "{bad:?}"
            );
        }
    }

    #[test]
    fn at_most_max() {
        let mut list = Vec::new();
        for i in 0..MAX {
            list = added(&list, &format!("s{i}"), "https://a.example/v1", None).unwrap();
        }
        assert_eq!(added(&list, "one more", "https://a.example/v1", None), Err(ERR_TOO_MANY));
    }
}
