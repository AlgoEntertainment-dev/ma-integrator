//! 接続先の定義のうち、アプリ本体に同梱するもの。
//!
//! - `providers/openai-compatible.json`：「OpenAI 互換」の接続先（名前・ベースURL・認証方式・許可するエンドポイント）
//! - `providers/pages.json`：専用の実装を持つ接続先の、既定のブラウザで開くページ
//!
//! どちらも、ビルド時にこのプログラムへ埋め込む。キーを送ってよい宛先と、開いてよいページは、
//! ここ（と `relay.rs` の決め打ちの一覧）だけで決まる。画面側からも、設定ファイル（カタログ）からも変えられない。
//! 接続先を足すときは、そのファイルに数行を書いて、アプリの更新で届ける。

use std::collections::HashMap;
use std::sync::OnceLock;

use reqwest::Url;
use serde::Deserialize;

/// キーの渡し方
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthDef {
    /// Authorization: Bearer <key>
    Bearer,
    /// 指定の名前のヘッダーに、キーをそのまま入れる
    Header(String),
}

#[derive(Debug, Clone, Deserialize)]
pub struct EndpointsDef {
    pub chat: String,
    pub models: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct PagesDef {
    pub keys: Option<String>,
    pub credits: Option<String>,
    pub limits: Option<String>,
}

impl PagesDef {
    fn all(&self) -> impl Iterator<Item = &String> {
        [&self.keys, &self.credits, &self.limits].into_iter().flatten()
    }
}

/// 「OpenAI 互換」の接続先の定義（画面側だけが使う項目は、ここでは読まない）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatDef {
    pub id: String,
    pub base_url: String,
    pub auth: AuthDef,
    pub endpoints: EndpointsDef,
    #[serde(default)]
    pub pages: PagesDef,
    /// false なら、使わない（仕組みだけ用意して、まだ使えない接続先。例：日本から使えない Meta Muse）
    #[serde(default = "enabled_default")]
    pub enabled: bool,
}

fn enabled_default() -> bool {
    true
}

/// 検査を通った「OpenAI 互換」の接続先
#[derive(Debug, Clone)]
pub struct CompatProvider {
    pub id: String,
    pub host: String,
    pub auth: AuthDef,
    /// モデル一覧（GET）のパス
    pub models_path: String,
    /// 会話（POST）のパス
    pub chat_path: String,
}

const COMPAT_JSON: &str = include_str!("../../../providers/openai-compatible.json");
const PAGES_JSON: &str = include_str!("../../../providers/pages.json");
/// 0.6.65：外のサービス（MCP）をつなぐときの、手引きと管理画面のページ（Google の設定の手引き・Zoho MCP の地域ごとの管理画面）
const MCP_PAGES_JSON: &str = include_str!("../../../providers/mcp-pages.json");
/// 0.6.45：自分で足すときに選べる、よく使われる「OpenAI 互換」のサービス（名前・URL・キーの管理のページ）
const PRESETS_JSON: &str = include_str!("../../../providers/presets.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetDef {
    pub id: String,
    pub base_url: String,
    /// キーの管理のページ（確かめ済みのものだけ）
    #[serde(default)]
    pub keys: Option<String>,
    /// そのサービスの文書のページ（公開の一覧から）
    #[serde(default)]
    pub doc: Option<String>,
}

#[derive(Deserialize)]
struct PresetFile {
    providers: Vec<PresetDef>,
}

/// 探せる AI のサービスの一覧（同梱。0.6.46：公開の一覧 models.dev と、確かめ済みのもの）
pub fn presets() -> Vec<PresetDef> {
    serde_json::from_str::<PresetFile>(PRESETS_JSON).map(|f| f.providers).unwrap_or_default()
}

/// 専用の実装を持つ接続先（`relay.rs` に宛先の一覧がある）
pub const BUILTIN_IDS: [&str; 4] = ["openrouter", "openai", "anthropic", "google"];

fn is_plain_path(path: &str) -> bool {
    path.starts_with('/') && !path.contains("..") && path.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
}

fn is_header_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// 定義の1件を検査する。少しでもおかしければ、その接続先は使わない（緩めるほうには倒さない）。
pub fn check_compat(def: &CompatDef, taken: &[String]) -> Result<CompatProvider, String> {
    let id_ok = !def.id.is_empty() && def.id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !id_ok || BUILTIN_IDS.contains(&def.id.as_str()) || taken.contains(&def.id) {
        return Err(format!("bad or duplicate id: {}", def.id));
    }
    let url = Url::parse(&def.base_url).map_err(|_| format!("bad baseUrl: {}", def.id))?;
    let host = url.host_str().unwrap_or_default().to_string();
    if url.scheme() != "https"
        || host.is_empty()
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || def.base_url.ends_with('/')
    {
        return Err(format!("bad baseUrl: {}", def.id));
    }
    let base_path = url.path().trim_end_matches('/');
    if !(base_path.is_empty() || is_plain_path(base_path)) || !is_plain_path(&def.endpoints.chat) || !is_plain_path(&def.endpoints.models) {
        return Err(format!("bad endpoint path: {}", def.id));
    }
    if let AuthDef::Header(name) = &def.auth {
        if !is_header_name(name) {
            return Err(format!("bad auth header: {}", def.id));
        }
    }
    Ok(CompatProvider { id: def.id.clone(), host, auth: def.auth.clone(), models_path: format!("{base_path}{}", def.endpoints.models), chat_path: format!("{base_path}{}", def.endpoints.chat) })
}

fn parse_compat(json: &str) -> (Vec<CompatProvider>, Vec<PagesDef>) {
    let defs: Vec<CompatDef> = serde_json::from_str(json).unwrap_or_default();
    let mut providers = Vec::new();
    let mut pages = Vec::new();
    let mut taken = Vec::new();
    for def in defs.iter().filter(|d| d.enabled) {
        if let Ok(provider) = check_compat(def, &taken) {
            taken.push(provider.id.clone());
            providers.push(provider);
            pages.push(def.pages.clone());
        }
    }
    (providers, pages)
}

struct Embedded {
    compat: Vec<CompatProvider>,
    pages: Vec<String>,
}

fn embedded() -> &'static Embedded {
    static EMBEDDED: OnceLock<Embedded> = OnceLock::new();
    EMBEDDED.get_or_init(|| {
        let (compat, compat_pages) = parse_compat(COMPAT_JSON);
        let builtin: HashMap<String, PagesDef> = serde_json::from_str(PAGES_JSON).unwrap_or_default();
        let preset_pages: Vec<String> = presets().into_iter().flat_map(|p| [p.keys, p.doc]).flatten().collect();
        let mcp_pages: Vec<String> = serde_json::from_str(MCP_PAGES_JSON).unwrap_or_default();
        let mut pages: Vec<String> = builtin
            .values()
            .chain(compat_pages.iter())
            .flat_map(PagesDef::all)
            .chain(preset_pages.iter())
            .chain(mcp_pages.iter())
            // 開くのは https のページだけ
            .filter(|url| Url::parse(url).is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some()))
            .cloned()
            .collect();
        pages.sort();
        pages.dedup();
        Embedded { compat, pages }
    })
}

/// 「OpenAI 互換」の接続先（同梱の定義のうち、検査を通ったもの）
pub fn compat_providers() -> &'static [CompatProvider] {
    &embedded().compat
}

/// 既定のブラウザで開いてよいページ
pub fn allowed_pages() -> &'static [String] {
    &embedded().pages
}

pub fn is_allowed_page(url: &str) -> bool {
    allowed_pages().iter().any(|page| page == url)
}

#[cfg(test)]
mod mcp_pages_tests {
    #[test]
    fn the_mcp_guide_pages_can_be_opened() {
        let pages: Vec<String> = serde_json::from_str(super::MCP_PAGES_JSON).unwrap();
        assert!(pages.len() >= 3);
        for page in &pages {
            assert!(super::is_allowed_page(page), "{page}");
        }
        assert!(!super::is_allowed_page("https://mcp.zoho.com/evil"));
    }
}

/// 返事の中のリンクや、検索の出典として、既定のブラウザで開いてよい宛先か。
/// https の、普通のドメインあての URL だけ（ユーザー名つき・ポートつき・IP アドレス・手元のホストは開かない）。
pub fn is_openable_link(url: &str) -> bool {
    if url.len() > 2048 || url.chars().any(|c| c.is_control()) {
        return false;
    }
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    // IP アドレスあての URL では、domain() は None になる
    let Some(domain) = parsed.domain() else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.port().is_none()
        && domain.contains('.')
        && !domain.ends_with(".local")
        && !domain.ends_with(".localhost")
        && !domain.ends_with(".internal")
}

/// Google の「検索の候補」から、確かめの画面なしで開いてよい宛先か。Google の検索の宛先だけ
/// （Google の規約で、押したら、あいだに何もはさまずに、検索結果のページを開くことになっているため）
pub fn is_search_suggestion_link(url: &str) -> bool {
    is_openable_link(url)
        && Url::parse(url).ok().and_then(|u| u.domain().map(str::to_string)).is_some_and(|d| matches!(d.as_str(), "www.google.com" | "google.com" | "vertexaisearch.cloud.google.com"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_compat_entries_are_skipped() {
        let json = r#"[
          {"id":"on","label":"On","baseUrl":"https://api.on.example/v1","auth":"bearer","endpoints":{"chat":"/chat/completions","models":"/models"}},
          {"id":"off","label":"Off","enabled":false,"baseUrl":"https://api.off.example/v1","auth":"bearer","endpoints":{"chat":"/chat/completions","models":"/models"},"pages":{"keys":"https://off.example/keys"}}
        ]"#;
        let (providers, pages) = parse_compat(json);
        assert_eq!(providers.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec!["on"]);
        assert_eq!(pages.len(), 1);
        // 同梱の Meta Muse は、仕組みだけ（使えない）
        assert!(compat_providers().iter().all(|p| p.id != "meta"));
        assert!(!is_allowed_page("https://developers.meta.ai/"));
    }

    #[test]
    fn search_suggestions_open_only_google_search_pages() {
        for ok in ["https://www.google.com/search?q=rust", "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", "https://google.com/search?q=x"] {
            assert!(is_search_suggestion_link(ok), "{ok}");
        }
        for bad in [
            "https://example.com/search?q=x",
            "http://www.google.com/search?q=x",
            "https://www.google.com.evil.example/search",
            "https://evil.example/?u=https://www.google.com/",
            "https://user@www.google.com/",
            "javascript:alert(1)",
            "",
        ] {
            assert!(!is_search_suggestion_link(bad), "{bad}");
        }
    }

    #[test]
    fn links_in_answers_open_only_plain_https_pages() {
        for ok in ["https://example.com/", "https://docs.example.co.jp/a/b?q=1#top", "https://ja.wikipedia.org/wiki/%E6%97%A5%E6%9C%AC"] {
            assert!(is_openable_link(ok), "{ok}");
        }
        for bad in [
            "http://example.com/",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "ms-settings:privacy",
            "https://user:pw@example.com/",
            "https://example.com:8443/",
            "https://127.0.0.1/",
            "https://[::1]/",
            "https://localhost/",
            "https://printer.local/",
            "https://intranet/",
            "https://example.com/\r\nX: y",
            "not a url",
            "",
        ] {
            assert!(!is_openable_link(bad), "{bad}");
        }
        assert!(!is_openable_link(&format!("https://example.com/{}", "a".repeat(3000))));
    }

    fn def(json: &str) -> CompatDef {
        serde_json::from_str(json).unwrap()
    }

    const GOOD: &str = r#"{"id":"acme","label":"Acme","baseUrl":"https://api.acme.example/v1","auth":"bearer",
        "endpoints":{"chat":"/chat/completions","models":"/models"},"maxTokensParam":"max_tokens","jsonSchema":true,
        "pages":{"keys":"https://acme.example/keys"}}"#;

    #[test]
    fn a_definition_is_a_few_lines_and_yields_the_exact_destinations() {
        let p = check_compat(&def(GOOD), &[]).unwrap();
        assert_eq!(p.host, "api.acme.example");
        assert_eq!(p.chat_path, "/v1/chat/completions");
        assert_eq!(p.models_path, "/v1/models");
        assert_eq!(p.auth, AuthDef::Bearer);

        let header = GOOD.replace(r#""auth":"bearer""#, r#""auth":{"header":"x-api-key"}"#);
        assert_eq!(check_compat(&def(&header), &[]).unwrap().auth, AuthDef::Header("x-api-key".into()));
    }

    #[test]
    fn unsafe_definitions_are_dropped() {
        let bad = [
            GOOD.replace("https://api.acme.example/v1", "http://api.acme.example/v1"),
            GOOD.replace("https://api.acme.example/v1", "https://api.acme.example:8443/v1"),
            GOOD.replace("https://api.acme.example/v1", "https://user:pw@api.acme.example/v1"),
            GOOD.replace("https://api.acme.example/v1", "https://api.acme.example/v1?x=1"),
            GOOD.replace("https://api.acme.example/v1", "https://api.acme.example/v1/"),
            GOOD.replace("https://api.acme.example/v1", "not a url"),
            GOOD.replace("/chat/completions", "chat/completions"),
            GOOD.replace("/chat/completions", "/../other"),
            GOOD.replace("/chat/completions", "/chat?key=1"),
            GOOD.replace(r#""auth":"bearer""#, r#""auth":{"header":"x api\r\nkey"}"#),
            // 専用の実装を持つ接続先と同じ名前は使えない（その宛先を差し替えられないように）
            GOOD.replace(r#""id":"acme""#, r#""id":"openai""#),
            GOOD.replace(r#""id":"acme""#, r#""id":"Acme Corp""#),
        ];
        for json in bad {
            assert!(check_compat(&def(&json), &[]).is_err(), "{json}");
        }
        // 同じ名前の2つ目は使わない
        assert!(check_compat(&def(GOOD), &["acme".to_string()]).is_err());
        let (providers, _) = parse_compat(&format!("[{GOOD},{GOOD}]"));
        assert_eq!(providers.len(), 1);
        // 形の違うファイルは、何も足さない
        assert!(parse_compat("{ not json").0.is_empty());
    }

    /// 0.6.45：よく使われるサービスの一覧は、自分で足すときと同じ検査を通り、キーのページは開ける
    #[test]
    fn the_presets_pass_the_same_checks_as_a_url_typed_by_hand() {
        let presets = presets();
        assert!(presets.len() >= 200, "{}", presets.len());
        for p in &presets {
            // 利用者ごとに変わる部分（{名前}）は、試しの値で埋めて確かめる
            let filled = p.base_url.replace(['{', '}'], "").to_ascii_lowercase().replace('_', "-");
            let (normalized, _) = crate::custom_providers::normalize_url(&filled).unwrap_or_else(|e| panic!("{} {e}", p.id));
            assert_eq!(normalized, filled, "{}", p.id);
            for page in [&p.keys, &p.doc].into_iter().flatten() {
                assert!(is_allowed_page(page), "{page}");
            }
        }
    }

    #[test]
    fn the_shipped_definitions_are_all_valid() {
        let defs: Vec<CompatDef> = serde_json::from_str(COMPAT_JSON).expect("providers/openai-compatible.json を読めること");
        assert!(!defs.is_empty());
        // 使う定義は、1つも落とされていない（enabled: false のものは、仕組みだけ。検査は通る形で書いておく）
        assert_eq!(compat_providers().len(), defs.iter().filter(|d| d.enabled).count());
        for def in &defs {
            assert!(check_compat(def, &[]).is_ok(), "{}", def.id);
        }
        let deepseek = compat_providers().iter().find(|p| p.id == "deepseek").unwrap();
        assert_eq!((deepseek.host.as_str(), deepseek.chat_path.as_str(), deepseek.models_path.as_str()), ("api.deepseek.com", "/chat/completions", "/models"));
        let xai = compat_providers().iter().find(|p| p.id == "xai").unwrap();
        assert_eq!((xai.host.as_str(), xai.chat_path.as_str(), xai.models_path.as_str()), ("api.x.ai", "/v1/chat/completions", "/v1/models"));
    }

    #[test]
    fn only_listed_https_pages_can_be_opened() {
        assert!(is_allowed_page("https://openrouter.ai/credits"));
        assert!(is_allowed_page("https://platform.deepseek.com/api_keys"));
        assert!(!is_allowed_page("https://openrouter.ai/credits?next=https://evil.example"));
        assert!(!is_allowed_page("https://evil.example/"));
        assert!(!is_allowed_page("file:///C:/Windows/System32/calc.exe"));
        assert!(allowed_pages().iter().all(|p| p.starts_with("https://")));
    }
}
