//! 0.6.1（A・ISSUES 244）：AI のタブからの「状態を変える通信」を、仕組みで止めて、人に聞く。
//!
//! - 捕まえるのは、ブラウザの部品（WebView2 の WebResourceRequested）。言葉で見分ける今の決まり（refuse_click など）は、その手前に重ねて残す
//! - 対象：外のサイトへの POST・PUT・PATCH・DELETE（フォームの送信・fetch・XHR・アップロード）と、WebSocket のつなぎ始め
//! - 止めないもの：この PC の中（127.0.0.1・localhost）・GET などの読むだけの通信・人のタブ・人が触って AI が待っているタブ
//! - 人が「許す」を押したときだけ通す。「この作業の間、このサイトへの送信は許す」も選べる。答えが無いまま時間が過ぎたら、止める
//! - 0.6.13：計画で承認した「開くサイト」のページから出る送信は、行き先が別のドメイン（保存先・CDN・API など）でも、聞かずに通す。
//!   広告・計測のサイトへの送信は、聞かずに黙って止める。人に聞くのは、お金・共有や公開や削除・ログインやアカウント・計画に無いサイトだけ。
//!   聞かずに通した・止めた送信は、行き先と件数を作業の記録に残す（send_gate）
//! - 中身の要点は、パスワード・カード・トークンらしき値を伏せて、短くして見せる

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::{short_url, site_of, BrowserHub, Owner};

/// 人の答えを待つ時間の上限（過ぎたら、止める）
pub const SEND_WAIT: Duration = Duration::from_secs(10 * 60);

/// 人の答えを待つ時間。0.6.2（F）：開発用の版だけ、試しのために MAIC_SEND_WAIT_SECS（1〜600 秒）で短くできる。配る版では、いつも 10 分
pub fn send_wait() -> Duration {
    #[cfg(debug_assertions)]
    if let Some(secs) = std::env::var("MAIC_SEND_WAIT_SECS").ok().and_then(|v| v.trim().parse::<u64>().ok()).filter(|s| (1..=600).contains(s)) {
        return Duration::from_secs(secs);
    }
    SEND_WAIT
}

/// 送信への、人の答え
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendAnswer {
    Allowed,
    /// 人が止めた（タブを閉じた・止めたも、ここ）
    Denied,
    /// 答えが無いまま、時間が過ぎた
    Timeout,
}

impl SendAnswer {
    pub fn allowed(self) -> bool {
        self == SendAnswer::Allowed
    }
}

/// 0.6.2（E1）：計画に無いサイトを開くことへの、人の答え（AI が次に開こうとしたときに使う）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NavAnswer {
    /// 許す（この1回）
    Once,
    Denied,
    Timeout,
}

/// サイトを開くことを聞くときの送り方の名前（送信と同じ帯に出す）
pub const NAVIGATE: &str = "navigate";
/// 一度に待たせておく送信の数の上限（超えたら、聞かずに止める）
const MAX_PENDING: usize = 50;
/// 画面に出す、最近の答えの数
const MAX_RECENT: usize = 20;
/// 0.6.12（ISSUES 323）：AI の操作（押す・打つ・キー・上げる・ドラッグ）から、この時間のうちに出た送信は「AI の操作のあと」。
/// それより後の送信は、ページが自分で出す裏の送信（解析・ログインの更新など）として、別にまとめて聞く
pub const ACTION_WINDOW: Duration = Duration::from_secs(10);
/// 0.6.13：AI が押したあと、ページが遅れて別の場所へ動いても、人が動かしたことにしない時間
pub const AI_MOVE_WINDOW: Duration = Duration::from_secs(30);
/// 中身の要点の長さ（文字）
const SUMMARY_CHARS: usize = 400;

/// 0.6.13：AI のタブの送信の扱い
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendGate {
    /// 見張りの外（人のタブ・読むだけの通信・この PC の中・人が触って AI が待っているあいだ）。記録もしない
    Free,
    /// 聞かずに通す：計画で承認した「開くサイト」のページから出た送信。行き先が別のドメイン
    /// （保存先・CDN・API など）でも通す。人が「この作業の間は許す」を選んだサイトも、ここ。行き先と件数は、作業の記録に残す
    Pass,
    /// 広告・計測のサイトへの送信：聞かずに、黙って止める（帯には出さない。止めた行き先と件数だけ、作業の記録に残す）
    Block,
    /// 人に聞く。reason：money（お金）・share（共有・公開・投稿・削除）・account（ログイン・パスワード・アカウント）・offplan（計画に無いサイト）
    Ask { run_id: String, task_id: String, site: String, reason: &'static str },
}

/// 0.6.13：作業ごとの、聞かずに通した送信・黙って止めた送信の数（行き先のサイトごと）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTally {
    pub site: String,
    /// 聞かずに通した数
    pub passed: u32,
    /// 広告・計測として、黙って止めた数
    pub blocked: u32,
}

/// 0.6.13：広告・計測のサイト（よく知られたもの。その名前か、その下の名前）
const AD_HOSTS: &[&str] = &[
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "google-analytics.com",
    "googletagmanager.com",
    "googletagservices.com",
    "analytics.google.com",
    "adservice.google.com",
    "connect.facebook.net",
    "bat.bing.com",
    "clarity.ms",
    "alb.reddit.com",
    "events.redditmedia.com",
    "ads-twitter.com",
    "analytics.twitter.com",
    "analytics.tiktok.com",
    "ads.linkedin.com",
    "snap.licdn.com",
    "ct.pinterest.com",
    "tr.snapchat.com",
    "sc-static.net",
    "mc.yandex.ru",
    "mc.yandex.com",
    "hotjar.com",
    "hotjar.io",
    "fullstory.com",
    "mixpanel.com",
    "amplitude.com",
    "segment.io",
    "heapanalytics.com",
    "posthog.com",
    "plausible.io",
    "mouseflow.com",
    "crazyegg.com",
    "quantserve.com",
    "scorecardresearch.com",
    "criteo.com",
    "criteo.net",
    "taboola.com",
    "outbrain.com",
    "adnxs.com",
    "adsrvr.org",
    "rubiconproject.com",
    "pubmatic.com",
    "amazon-adsystem.com",
    "moatads.com",
    "nr-data.net",
    "browser-intake-datadoghq.com",
    "appsflyer.com",
    "adjust.com",
    "yjtag.jp",
    "tr.line.me",
    "microad.jp",
    "ladsp.com",
    "socdm.com",
    "ptengine.jp",
];

/// 0.6.13：広告・計測の宛先（ほかの用にも使うサイトの、その道だけ）。(サイト, 道の頭)
const AD_PATHS: &[(&str, &str)] = &[("google.com", "/rmkt/"), ("google.com", "/ccm/"), ("google.com", "/pagead/"), ("google.co.jp", "/rmkt/"), ("google.co.jp", "/pagead/"), ("facebook.com", "/tr")];

/// 0.6.13：決済の会社（ここへの送信は、いつも人に聞く）
const PAYMENT_HOSTS: &[&str] = &[
    "stripe.com",
    "stripe.network",
    "paypal.com",
    "paypalobjects.com",
    "braintreegateway.com",
    "braintree-api.com",
    "adyen.com",
    "adyenpayments.com",
    "checkout.com",
    "squareup.com",
    "paddle.com",
    "lemonsqueezy.com",
    "klarna.com",
    "razorpay.com",
    "2checkout.com",
    "fastspring.com",
    "chargebee.com",
    "recurly.com",
    "pay.google.com",
    "payments.google.com",
    "pay.amazon.com",
    "payments.amazon.com",
    "checkout.shopify.com",
    "shop.app",
    "alipay.com",
    "pay.weixin.qq.com",
    "paypay.ne.jp",
    "pay.line.me",
    "pay.rakuten.co.jp",
    "gmo-pg.com",
    "komoju.com",
    "pay.jp",
    "sbpayment.jp",
    "veritrans.co.jp",
    "xsolla.com",
    "commerce.coinbase.com",
];

/// 道の言葉（送り先）：お金
const DEST_MONEY: &[&str] = &["checkout", "payment", "payments", "purchase", "pay"];
/// 道の言葉（いまのページ）：お金（支払い・申し込みの画面）
const PAGE_MONEY: &[&str] = &["checkout", "payment", "payments", "purchase", "pay", "billing", "subscribe", "subscription", "subscriptions", "upgrade", "pricing", "cart"];
/// 道の言葉（送り先・いまのページ）：共有・公開・削除
const PATH_SHARE: &[&str] = &["share", "publish", "unpublish", "delete", "remove", "destroy", "invite"];
/// 道の言葉（送り先・いまのページ）：ログイン・パスワード
const PATH_ACCOUNT: &[&str] = &["login", "signin", "signup", "logout", "signout", "password", "passwd", "oauth", "mfa", "2fa", "register"];
/// 道の言葉（いまのページ）：アカウントの設定
const PAGE_ACCOUNT: &[&str] = &["account", "accounts", "settings", "security"];
/// AI の操作の名前（押したボタンなど）の言葉
const CAUSE_MONEY: &[&str] =
    &["購入", "買う", "支払", "決済", "申し込", "申込", "契約", "課金", "アップグレード", "プラン", "チャージ", "buy", "purchase", "checkout", "subscribe", "upgrade", "pay now", "place order"];
const CAUSE_SHARE: &[&str] = &["共有", "公開", "投稿", "削除", "シェア", "share", "publish", "delete"];
const CAUSE_ACCOUNT: &[&str] =
    &["ログイン", "ログアウト", "サインイン", "サインアップ", "パスワード", "アカウント", "log in", "login", "sign in", "sign up", "log out", "logout", "password", "account"];

/// その住所の名前が、一覧の名前そのものか、その下の名前か
fn host_in(host: &str, list: &[&str]) -> bool {
    list.iter().any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// URL の道（? と # より前）を、言葉に分ける（英数字のかたまり。続く2つをつないだもの〈sign・in → signin〉も入れる）
fn path_words(url: &str) -> Vec<String> {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let path = rest.find('/').map(|i| &rest[i..]).unwrap_or("");
    let path = path.split(['?', '#']).next().unwrap_or_default().to_ascii_lowercase();
    let words: Vec<String> = path.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect();
    let mut out = words.clone();
    for pair in words.windows(2) {
        out.push(format!("{}{}", pair[0], pair[1]));
    }
    out
}

fn has_word(words: &[String], list: &[&str]) -> bool {
    words.iter().any(|w| list.contains(&w.as_str()))
}

/// 0.6.13：広告・計測のサイトへの送信か
pub fn ad_destination(url: &str) -> bool {
    let Some(host) = super::host_of(url) else { return false };
    if host_in(&host, AD_HOSTS) {
        return true;
    }
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let path = rest.find('/').map(|i| &rest[i..]).unwrap_or("/").to_ascii_lowercase();
    AD_PATHS.iter().any(|(site, head)| (host == *site || host.ends_with(&format!(".{site}"))) && path.starts_with(head))
}

/// 0.6.13：人に聞く送信か。聞くなら、その理由（money・share・account）。
/// 見るのは、送り先（決済の会社・道の言葉）・いまのページ（支払い・申し込み・ログイン・アカウントの設定の画面）・AI の操作の名前・送る中身の欄の名前（パスワード・カード）・送り方（DELETE）
pub fn sensitive_send(method: &str, url: &str, page_url: &str, cause: &str, summary: &str) -> Option<&'static str> {
    let host = super::host_of(url).unwrap_or_default();
    let dest = path_words(url);
    let page = path_words(page_url);
    let cause = cause.to_lowercase();
    let fields: Vec<String> = summary.split('、').filter_map(|p| p.split_once('=').map(|(k, _)| k.trim().to_lowercase())).collect();
    let field_has = |words: &[&str]| fields.iter().any(|f| words.iter().any(|w| f.contains(w)));
    if host_in(&host, PAYMENT_HOSTS) || has_word(&dest, DEST_MONEY) || has_word(&page, PAGE_MONEY) || CAUSE_MONEY.iter().any(|w| cause.contains(w)) || field_has(&["card", "cvc", "cvv", "ccnum"]) {
        return Some("money");
    }
    if method.eq_ignore_ascii_case("DELETE") || has_word(&dest, PATH_SHARE) || has_word(&page, PATH_SHARE) || CAUSE_SHARE.iter().any(|w| cause.contains(w)) {
        return Some("share");
    }
    if has_word(&dest, PATH_ACCOUNT)
        || has_word(&page, PATH_ACCOUNT)
        || has_word(&page, PAGE_ACCOUNT)
        || CAUSE_ACCOUNT.iter().any(|w| cause.contains(w))
        || field_has(&["pass", "pwd", "パスワード", "暗証"])
    {
        return Some("account");
    }
    None
}

/// 人に聞いている送信
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSend {
    pub id: String,
    pub tab: String,
    pub run_id: String,
    pub task_id: String,
    /// 行き先のサイト（住所の名前）
    pub site: String,
    pub method: String,
    /// 行き先（秘密らしき部分を伏せて、短くしたもの）
    pub url: String,
    /// form（ページの移動を伴う送信）・fetch・upload・websocket・beacon・other
    pub kind: String,
    /// 中身の要点（伏せて、短くしたもの）
    pub summary: String,
    /// 聞き始めた時刻（エポックからのミリ秒）
    pub at: u64,
    /// 0.6.3（A）：AI が少し前に、そのタブのファイルの欄に入れたファイル（名前と大きさ。帯に出す）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<super::StagedFile>,
    /// 0.6.12（ISSUES 323）：AI の操作のあとではない送信（ページが自分で出す裏の送信）。帯では、まとめて出す
    pub background: bool,
    /// 0.6.12：この送信の前の AI の操作（「押す「生成」」など。裏の送信では空）
    #[serde(skip_serializing_if = "String::is_empty")]
    pub cause: String,
    /// 0.6.13：人に聞く理由（money・share・account・offplan。開く・落とす・今までの形では空）
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
}

/// 答えた送信（画面に出す。中身の要点は残さない）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRecord {
    pub task_id: String,
    pub site: String,
    pub method: String,
    pub kind: String,
    /// allowed（人が許した）・site（サイトごと許してあった）・denied（人が止めた）・timeout（答えが無かった）・closed（タブを閉じた・止めた）・quiet（裏の送信を、聞かずに止めた）
    pub answer: String,
    pub at: u64,
}

#[derive(Default)]
pub(super) struct Sends {
    pub(super) pending: Vec<PendingSend>,
    answers: HashMap<String, bool>,
    /// (実行, 作業, サイト)：人が「この作業の間、このサイトへの送信は許す」を選んだ
    allowed: HashSet<(String, String, String)>,
    recent: Vec<SendRecord>,
    seq: u64,
    /// 0.6.2（E1）：(実行, 作業, サイト)：人が「この作業の間は、このサイトを開いてよい」を選んだ
    pub(super) nav_allowed: HashSet<(String, String, String)>,
    /// 0.6.2（E1）：サイトを開くことへの答え（AI が次に開こうとしたときに、1度だけ使う）
    pub(super) nav_answers: HashMap<(String, String, String), NavAnswer>,
    /// 0.6.2（E3）：タブごとの、AI への知らせ（送信を止めた・許した。次の道具の答えに添える）
    pub(super) notes: HashMap<String, Vec<String>>,
    /// 0.6.3（B）：答えが出た問い（印 → once・site・denied・timeout・closed）。道具の中で答えを待つときに見る
    pub(super) answered: HashMap<String, &'static str>,
    /// 0.6.12（ISSUES 323）：タブごとの、AI の最後の操作（時刻と、人に見せる名前）
    pub(super) acts: HashMap<String, (Instant, String)>,
    /// 0.6.12：(実行, 作業)：人が「この作業の間、裏の送信は聞かずに止める」を選んだ
    quiet: HashSet<(String, String)>,
    /// 0.6.13：(実行, 作業) → 行き先のサイト → (聞かずに通した数, 黙って止めた数)
    tally: HashMap<(String, String), BTreeMap<String, (u32, u32)>>,
}

impl Sends {
    pub(super) fn note(&mut self, tab: &str, text: String) {
        let list = self.notes.entry(tab.to_string()).or_default();
        list.push(text);
        let over = list.len().saturating_sub(5);
        list.drain(..over);
    }
}

/// 読むだけの通信か（止めない）
pub fn read_only_method(method: &str) -> bool {
    matches!(method.to_ascii_uppercase().as_str(), "GET" | "HEAD" | "OPTIONS")
}

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 伏せる欄の名前（パスワード・カード・トークン・ワンタイムのコード・秘密）
fn secret_field(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    ["pass", "pwd", "token", "secret", "card", "cvc", "cvv", "ccnum", "otp", "code", "auth", "key", "session", "csrf", "暗証", "パスワード"].iter().any(|w| n.contains(w))
}

fn clip(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

/// 送る中身の要点。フォーム（urlencoded）は「名前=値」、マルチパートは欄の名前とファイルの名前、JSON は鍵と値、それ以外は頭の部分。
/// パスワード・トークンらしき欄の値は「＊＊＊」にし、全体に秘密らしき文字を伏せる決まり（redact_secrets）をかける
pub fn send_summary(content_type: &str, body: &[u8]) -> String {
    let ct = content_type.to_ascii_lowercase();
    let text = String::from_utf8_lossy(&body[..body.len().min(16 * 1024)]).to_string();
    let field = |name: &str, value: &str| -> String {
        let value = if secret_field(name) { "＊＊＊".to_string() } else { clip(value, 60) };
        format!("{}={}", clip(name, 40), value)
    };
    let summary = if body.is_empty() {
        String::new()
    } else if ct.contains("application/x-www-form-urlencoded") {
        text.split('&')
            .filter(|p| !p.is_empty())
            .take(20)
            .map(|pair| {
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                let decode = |s: &str| urlencoding_decode(&s.replace('+', " "));
                field(&decode(k), &decode(v))
            })
            .collect::<Vec<_>>()
            .join("、")
    } else if ct.contains("multipart/form-data") {
        // 欄の名前と、ファイルの名前だけ（ファイルの中身は見せない）
        let mut parts = Vec::new();
        for header in text.split("\r\n").filter(|l| l.to_ascii_lowercase().starts_with("content-disposition")) {
            let get = |key: &str| header.split(';').map(str::trim).find_map(|p| p.strip_prefix(&format!("{key}=\"")).map(|v| v.trim_end_matches('"').to_string()));
            match (get("name"), get("filename")) {
                (Some(n), Some(f)) => parts.push(format!("ファイル {}（{}）", clip(&f, 60), clip(&n, 40))),
                (Some(n), None) => parts.push(clip(&n, 40)),
                _ => {}
            }
            if parts.len() >= 20 {
                break;
            }
        }
        parts.join("、")
    } else if ct.contains("json") {
        match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(serde_json::Value::Object(map)) => map.iter().take(20).map(|(k, v)| field(k, &v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()))).collect::<Vec<_>>().join("、"),
            _ => clip(&text, 200),
        }
    } else if text.chars().all(|c| !c.is_control() || c.is_whitespace()) {
        clip(&text, 200)
    } else {
        format!("（{} バイト）", body.len())
    };
    clip(&crate::agents::redact_secrets(&summary), SUMMARY_CHARS)
}

/// %xx をほどく（ほどけないところは、そのまま）
fn urlencoding_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

impl BrowserHub {
    /// 画面と通知に、送信の待ちが変わったことを知らせる口（デスクトップ版が付ける）
    pub fn set_on_change(&self, f: std::sync::Arc<dyn Fn(bool) + Send + Sync>) {
        *self.on_change.lock().unwrap() = Some(f);
    }

    pub(super) fn changed(&self, asked: bool) {
        let f = self.on_change.lock().unwrap().clone();
        if let Some(f) = f {
            f(asked);
        }
    }

    /// 窓の側から：この通信を、人に聞くべきか。聞くなら、その作業（実行・作業）と、行き先のサイト。
    /// kind は送り方（form・fetch・upload・websocket・beacon・other）。websocket は、つなぎ始め（GET でも、つないだあと送れるので、聞く）。
    /// 0.6.13：中身の要点を見ない、今までの形（send_gate の「人に聞く」だけを返す）
    pub fn send_needs_ask(&self, tab: &str, method: &str, url: &str, kind: &str) -> Option<(String, String, String)> {
        match self.send_gate(tab, method, url, kind, "") {
            SendGate::Ask { run_id, task_id, site, .. } => Some((run_id, task_id, site)),
            _ => None,
        }
    }

    /// 0.6.13：窓の側から：この通信を、どう扱うか（聞かずに通す・黙って止める・人に聞く）。summary は、送る中身の要点（send_summary）。
    /// 1. 見張りの外（人のタブ・読むだけ・この PC の中・人が触っているあいだ）は Free
    /// 2. 人が「この作業の間は許す」を選んだサイトは Pass
    /// 3. 広告・計測のサイトは Block（どのページからでも）
    /// 4. お金・共有や公開や削除・ログインやアカウントは、人に聞く
    /// 5. 計画で承認した「開くサイト」のページからの送信は、行き先が別のドメインでも Pass
    /// 6. それ以外（計画に無いサイトのページから）は、人に聞く
    pub fn send_gate(&self, tab: &str, method: &str, url: &str, kind: &str, summary: &str) -> SendGate {
        if !tab.starts_with("ai-") {
            return SendGate::Free;
        }
        let websocket = kind == "websocket";
        let lower = url.trim().to_ascii_lowercase();
        // ふつうのネットの通信だけ（data:・blob: などは、外に出ない）
        if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("ws://") || lower.starts_with("wss://")) {
            return SendGate::Free;
        }
        let http_url = if let Some(rest) = lower.strip_prefix("ws://") {
            format!("http://{rest}")
        } else if let Some(rest) = lower.strip_prefix("wss://") {
            format!("https://{rest}")
        } else {
            url.trim().to_string()
        };
        if crate::mcp::relay::url_is_local(&http_url) {
            return SendGate::Free;
        }
        if read_only_method(method) && !websocket {
            return SendGate::Free;
        }
        let (run_id, task_id, paused, page_url, page_site, grant) = match self.tabs.lock().unwrap().get(tab) {
            Some(t) => match &t.owner {
                Owner::Ai { run_id, task_id } => (run_id.clone(), task_id.clone(), t.paused, t.url.clone(), t.host.clone(), t.allowed.clone()),
                Owner::Human => return SendGate::Free,
            },
            // まだ控えていない AI のタブ（開いている途中）：作業は分からないが、聞く
            None => (String::new(), String::new(), false, String::new(), String::new(), None),
        };
        // 人が触って、AI が待っているあいだは、人が操作している（止めない）
        if paused {
            return SendGate::Free;
        }
        let site = site_of(&http_url).unwrap_or_default();
        if self.sends.lock().unwrap().allowed.contains(&(run_id.clone(), task_id.clone(), site.clone())) {
            self.record(&task_id, &site, method, kind, "site");
            self.tally(&run_id, &task_id, &site, false);
            return SendGate::Pass;
        }
        if ad_destination(&http_url) {
            self.tally(&run_id, &task_id, &site, true);
            return SendGate::Block;
        }
        let cause = match self.sends.lock().unwrap().acts.get(tab) {
            Some((at, label)) if at.elapsed() <= ACTION_WINDOW => label.clone(),
            _ => String::new(),
        };
        if let Some(reason) = sensitive_send(method, &http_url, &page_url, &cause, summary) {
            // 0.6.65：アプリが保管したログインやコードを入れて送った直後の、そのサイトへのログインの送信は、聞かない（お金・共有・削除は聞く）
            if reason == "account" && self.vault_pass(tab, &site) {
                self.record(&task_id, &site, method, kind, "vault");
                self.tally(&run_id, &task_id, &site, false);
                return SendGate::Pass;
            }
            return SendGate::Ask { run_id, task_id, site, reason };
        }
        // 計画で承認した「開くサイト」のページか。人が開くのを許しただけのサイト（計画に無かったもの）は、開くことの同意で、送ることの同意ではないので、今までどおり聞く。
        // 一覧を持たない許可（古い計画）・動かして確かめる許可も、今までどおり聞く
        let planned = grant
            .as_ref()
            .is_some_and(|g| g.origin.is_none() && g.reach == super::BrowserReach::External && g.sites.as_ref().is_some_and(|sites| !page_site.is_empty() && super::site_listed(sites, &page_site)));
        if planned || self.vault_pass(tab, &site) {
            self.tally(&run_id, &task_id, &site, false);
            return SendGate::Pass;
        }
        SendGate::Ask { run_id, task_id, site, reason: "offplan" }
    }

    /// 0.6.13：聞かずに通した（blocked なら、黙って止めた）送信を、作業ごと・行き先ごとに数える
    fn tally(&self, run_id: &str, task_id: &str, site: &str, blocked: bool) {
        let mut sends = self.sends.lock().unwrap();
        let per = sends.tally.entry((run_id.to_string(), task_id.to_string())).or_default();
        if per.len() >= 200 && !per.contains_key(site) {
            return;
        }
        let n = per.entry(site.to_string()).or_default();
        if blocked {
            n.1 = n.1.saturating_add(1);
        } else {
            n.0 = n.0.saturating_add(1);
        }
    }

    /// 0.6.13：その作業の、聞かずに通した・黙って止めた送信の数（行き先ごと。多い順）。取り出したら消す（作業の記録に移す）
    pub fn take_send_tally(&self, run_id: &str, task_id: &str) -> Vec<SendTally> {
        let per = self.sends.lock().unwrap().tally.remove(&(run_id.to_string(), task_id.to_string())).unwrap_or_default();
        let mut out: Vec<SendTally> = per.into_iter().map(|(site, (passed, blocked))| SendTally { site, passed, blocked }).collect();
        out.sort_by(|a, b| (b.passed + b.blocked).cmp(&(a.passed + a.blocked)).then(a.site.cmp(&b.site)));
        out
    }

    /// 0.6.13：その作業の、いまの数（取り出さない。画面に出す）
    pub fn send_tally(&self, run_id: &str, task_id: &str) -> Vec<SendTally> {
        let sends = self.sends.lock().unwrap();
        let mut out: Vec<SendTally> = sends
            .tally
            .get(&(run_id.to_string(), task_id.to_string()))
            .map(|per| per.iter().map(|(site, (passed, blocked))| SendTally { site: site.clone(), passed: *passed, blocked: *blocked }).collect())
            .unwrap_or_default();
        out.sort_by(|a, b| (b.passed + b.blocked).cmp(&(a.passed + a.blocked)).then(a.site.cmp(&b.site)));
        out
    }

    pub(super) fn record(&self, task_id: &str, site: &str, method: &str, kind: &str, answer: &str) {
        let mut sends = self.sends.lock().unwrap();
        sends.recent.push(SendRecord { task_id: task_id.to_string(), site: site.to_string(), method: method.to_ascii_uppercase(), kind: kind.to_string(), answer: answer.to_string(), at: now_ms() });
        let over = sends.recent.len().saturating_sub(MAX_RECENT);
        sends.recent.drain(..over);
    }

    /// 窓の側から：人に聞く送信を足す。返すのは、その印（待ちが多すぎるときは None。そのときは、聞かずに止める）
    #[allow(clippy::too_many_arguments)]
    pub fn ask_send(&self, tab: &str, run_id: &str, task_id: &str, site: &str, method: &str, url: &str, kind: &str, summary: &str) -> Option<String> {
        self.ask_send_why(tab, run_id, task_id, site, method, url, kind, summary, "")
    }

    /// 0.6.13：人に聞く送信を足す（聞く理由つき。帯に出す）
    #[allow(clippy::too_many_arguments)]
    pub fn ask_send_why(&self, tab: &str, run_id: &str, task_id: &str, site: &str, method: &str, url: &str, kind: &str, summary: &str, reason: &str) -> Option<String> {
        // 0.6.3（A）：AI がファイルの欄に入れたあとの送信には、そのファイルの名前と大きさを添える
        // ファイルを運べる送信（upload・form）にだけ添え、添えたら控えを消す（あとの送信に、同じファイルを出さない）
        let files = if kind == "upload" || kind == "form" { self.staged_files(tab) } else { Vec::new() };
        if !files.is_empty() {
            self.clear_staged(tab);
        }
        let summary = if files.is_empty() {
            summary.to_string()
        } else {
            let names = files.iter().map(|f| format!("{}（{}）", f.name, super::human_size(f.size))).collect::<Vec<_>>().join("、");
            if summary.is_empty() {
                format!("上げるファイル：{names}")
            } else {
                format!("上げるファイル：{names} ／ {summary}")
            }
        };
        let summary = summary.as_str();
        let mut evicted: Option<PendingSend> = None;
        let mut quiet = false;
        let mut tell_phone = true;
        let id = {
            let mut sends = self.sends.lock().unwrap();
            // 0.6.12（ISSUES 323）：開く・落とすは、いつも AI の操作。送信は、AI の操作から ACTION_WINDOW のうちなら「AI の操作のあと」
            let cause = match sends.acts.get(tab) {
                Some((at, label)) if at.elapsed() <= ACTION_WINDOW => label.clone(),
                _ => String::new(),
            };
            let background = kind != NAVIGATE && kind != super::DOWNLOAD && cause.is_empty();
            if background && sends.quiet.contains(&(run_id.to_string(), task_id.to_string())) {
                // 人が「この作業の間、裏の送信は聞かずに止める」を選んでいる
                quiet = true;
            } else if sends.pending.len() >= MAX_PENDING && !background {
                // 待ちがいっぱいでも、AI の操作のあとの送信は聞く（いちばん古い裏の送信を止めて、場所を空ける）
                if let Some(at) = sends.pending.iter().position(|p| p.background) {
                    let old = sends.pending.remove(at);
                    sends.answers.insert(old.id.clone(), false);
                    sends.answered.insert(old.id.clone(), "denied");
                    evicted = Some(old);
                }
            }
            if quiet || sends.pending.len() >= MAX_PENDING {
                None
            } else {
                // 裏の送信は、そのタブで最初の1件のときだけ、スマホに知らせる（ほかは、画面を読み直すだけ）
                tell_phone = !background || !sends.pending.iter().any(|p| p.background && p.tab == tab);
                sends.seq += 1;
                let id = format!("s{}", sends.seq);
                sends.pending.push(PendingSend {
                    id: id.clone(),
                    tab: tab.to_string(),
                    run_id: run_id.to_string(),
                    task_id: task_id.to_string(),
                    site: site.to_string(),
                    method: method.to_ascii_uppercase(),
                    url: short_url(url),
                    kind: kind.to_string(),
                    summary: clip(summary, SUMMARY_CHARS),
                    at: now_ms(),
                    files,
                    background,
                    cause,
                    reason: reason.to_string(),
                });
                Some(id)
            }
        };
        if let Some(old) = &evicted {
            self.record(&old.task_id, &old.site, &old.method, &old.kind, "denied");
            self.send_cv.notify_all();
        }
        match &id {
            Some(_) => self.changed(tell_phone),
            None => self.record(task_id, site, method, kind, if quiet { "quiet" } else { "denied" }),
        }
        id
    }

    /// 窓の側から：人の答えを待つ（待つのは、窓の部品の外の糸で）。時間が過ぎたら、止める（Timeout）
    pub fn wait_send(&self, id: &str, timeout: Duration) -> SendAnswer {
        let started = Instant::now();
        let mut sends = self.sends.lock().unwrap();
        loop {
            if let Some(answer) = sends.answers.remove(id) {
                return if answer { SendAnswer::Allowed } else { SendAnswer::Denied };
            }
            let left = timeout.saturating_sub(started.elapsed());
            if left.is_zero() {
                break;
            }
            sends = self.send_cv.wait_timeout(sends, left.min(Duration::from_secs(1))).unwrap().0;
        }
        // 答えが無かった：待ちから外して、止める。0.6.2（E3）：AI には、次の道具の答えで「答えが無かったので止めた」と知らせる
        let gone = sends.pending.iter().position(|p| p.id == id).map(|at| sends.pending.remove(at));
        // 0.6.12：裏の送信は、AI の操作ではないので、AI には知らせない
        if let Some(p) = gone.as_ref().filter(|p| !p.background) {
            sends.answered.insert(p.id.clone(), "timeout");
            let text = if p.kind == super::DOWNLOAD {
                format!("The app asked the person about downloading from {}, and the person did not answer in time, so it was not downloaded. Continue with work that does not need it, or finish and report why.", p.site)
            } else {
                format!("The app asked the person about the {} to {}, and the person did not answer in time, so the app stopped it. It was NOT sent. Do not try to send it again. Continue with work that does not need it, or finish and report why it could not be sent.", p.method, p.site)
            };
            sends.note(&p.tab, text);
        }
        drop(sends);
        if let Some(p) = gone {
            self.record(&p.task_id, &p.site, &p.method, &p.kind, "timeout");
            self.changed(false);
        }
        SendAnswer::Timeout
    }

    /// 人が答える：allow（許す）・site（この作業の間、このサイトへの送信は許す。allow のときだけ効く）。答えた送信があれば true
    pub fn decide_send(&self, id: &str, allow: bool, site: bool) -> bool {
        let mut decided: Vec<PendingSend> = Vec::new();
        {
            let mut sends = self.sends.lock().unwrap();
            let Some(at) = sends.pending.iter().position(|p| p.id == id) else { return false };
            let first = sends.pending.remove(at);
            let nav = first.kind == NAVIGATE;
            let key = (first.run_id.clone(), first.task_id.clone(), first.site.clone());
            // 0.6.3（A）：落とすことは、開くことと同じ許し（「この作業の間は許す」は、そのサイトを開く・落とすのを許す）
            let opens = |kind: &str| kind == NAVIGATE || kind == super::DOWNLOAD;
            if allow && site {
                // 同じ作業・同じサイトで待っているもの（開く・送るの別が同じもの）も、まとめて許す
                let (same, rest): (Vec<_>, Vec<_>) =
                    std::mem::take(&mut sends.pending).into_iter().partition(|p| p.run_id == key.0 && p.task_id == key.1 && p.site == key.2 && opens(&p.kind) == opens(&first.kind));
                sends.pending = rest;
                if opens(&first.kind) {
                    sends.nav_allowed.insert(key.clone());
                } else {
                    sends.allowed.insert(key.clone());
                }
                decided.extend(same);
            }
            decided.insert(0, first);
            if nav {
                // 0.6.2（E1）：開くことへの答えは、AI が次に開こうとしたときに使う。0.6.3（B）：リンクから開こうとして待っている道具にも知らせる
                for p in &decided {
                    sends.answered.insert(
                        p.id.clone(),
                        if !allow {
                            "denied"
                        } else if site {
                            "site"
                        } else {
                            "once"
                        },
                    );
                }
                if !(allow && site) {
                    sends.nav_answers.insert(key, if allow { NavAnswer::Once } else { NavAnswer::Denied });
                }
            } else {
                for p in &decided {
                    sends.answers.insert(p.id.clone(), allow);
                    if p.background {
                        // 0.6.12（ISSUES 323）：裏の送信の答えは、AI には知らせない（AI の操作ではないので、AI を迷わせない）
                        continue;
                    }
                    if allow {
                        // 0.6.12：AI の操作のあとの送信を許したら、続けて出る送信（上げる鍵をもらう → 上げる、など）も「AI の操作のあと」にする
                        if let Some(act) = sends.acts.get_mut(&p.tab) {
                            act.0 = Instant::now();
                        }
                    }
                    sends.answered.insert(
                        p.id.clone(),
                        if !allow {
                            "denied"
                        } else if site {
                            "site"
                        } else {
                            "once"
                        },
                    );
                    // 0.6.3（B）：人に聞いたこと・人の答え（この1回か、この作業の間か）を、AI に分かる形で伝える
                    let what = if p.kind == super::DOWNLOAD { format!("downloading from {}", p.site) } else { format!("the {} to {}", p.method, p.site) };
                    let text = match (allow, site) {
                        (true, false) => format!("The app asked the person about {what}, and the person allowed it (this once)."),
                        (true, true) => format!("The app asked the person about {what}, and the person allowed it for the rest of this task (for this site)."),
                        _ if p.kind == super::DOWNLOAD => format!("The app asked the person about {what}, and the person stopped it. It was not downloaded."),
                        _ => format!("The app asked the person about {what}, and the person stopped it. It was NOT sent."),
                    };
                    sends.note(&p.tab, text);
                }
            }
        }
        for p in &decided {
            self.record(&p.task_id, &p.site, &p.method, &p.kind, if allow { "allowed" } else { "denied" });
        }
        self.send_cv.notify_all();
        self.changed(false);
        true
    }

    /// そのタブ（か、その実行）の待っている送信を、全部止める（タブを閉じた・AI を止めた・実行が終わった）
    pub(super) fn deny_sends_where(&self, pick: impl Fn(&PendingSend) -> bool) {
        let gone: Vec<PendingSend> = {
            let mut sends = self.sends.lock().unwrap();
            let (gone, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut sends.pending).into_iter().partition(|p| pick(p));
            sends.pending = rest;
            for p in gone.iter().filter(|p| p.kind != NAVIGATE) {
                sends.answers.insert(p.id.clone(), false);
                sends.answered.insert(p.id.clone(), "closed");
            }
            gone
        };
        if gone.is_empty() {
            return;
        }
        for p in &gone {
            self.record(&p.task_id, &p.site, &p.method, &p.kind, "closed");
        }
        self.send_cv.notify_all();
        self.changed(false);
    }

    /// その実行の「このサイトは許す」を消す（実行が終わった）
    pub(super) fn forget_send_sites(&self, run_id: &str) {
        let mut sends = self.sends.lock().unwrap();
        sends.allowed.retain(|(r, _, _)| r != run_id);
        sends.nav_allowed.retain(|(r, _, _)| r != run_id);
        sends.nav_answers.retain(|(r, _, _), _| r != run_id);
        sends.quiet.retain(|(r, _)| r != run_id);
        sends.tally.retain(|(r, _), _| r != run_id);
    }

    /// 0.6.12（ISSUES 323）：AI が操作した（押す・打つ・キー・上げる・ドラッグ）。label は人に見せる名前（「押す「生成」」など）。
    /// 空なら、前の名前のまま、時刻だけ新しくする（前の操作が無ければ、何もしない）
    /// 0.6.13：そのタブで、AI が within のうちに操作したか（押したあと、ページが遅れて動くのを、人が動かしたのと分ける）
    pub fn acted_within(&self, tab: &str, within: Duration) -> bool {
        self.sends.lock().unwrap().acts.get(tab).is_some_and(|(at, _)| at.elapsed() <= within)
    }

    pub fn mark_action(&self, tab: &str, label: &str) {
        let mut sends = self.sends.lock().unwrap();
        if label.trim().is_empty() {
            if let Some(act) = sends.acts.get_mut(tab) {
                act.0 = Instant::now();
            }
            return;
        }
        sends.acts.insert(tab.to_string(), (Instant::now(), clip(label.trim(), 80)));
    }

    /// 0.6.12（ISSUES 323）：そのタブの、ページが自分で出す裏の送信（待っているもの）を、まとめて止める。
    /// quiet なら、その作業の間、これからの裏の送信も聞かずに止める（AI の操作のあとの送信は、今までどおり聞く）。返すのは、止めた数
    pub fn deny_background(&self, tab: &str, quiet: bool) -> usize {
        let owner = match self.tabs.lock().unwrap().get(tab) {
            Some(t) => match &t.owner {
                Owner::Ai { run_id, task_id } => Some((run_id.clone(), task_id.clone())),
                Owner::Human => None,
            },
            None => None,
        };
        let gone: Vec<PendingSend> = {
            let mut sends = self.sends.lock().unwrap();
            if quiet {
                if let Some(key) = owner {
                    sends.quiet.insert(key);
                }
            }
            let (gone, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut sends.pending).into_iter().partition(|p| p.background && p.tab == tab);
            sends.pending = rest;
            for p in &gone {
                sends.answers.insert(p.id.clone(), false);
            }
            gone
        };
        for p in &gone {
            self.record(&p.task_id, &p.site, &p.method, &p.kind, "denied");
        }
        self.send_cv.notify_all();
        self.changed(false);
        gone.len()
    }

    /// 0.6.3（B）：道具の呼び出しの中で、その問いへの人の答えを待つ（hold まで）。返すのは、答え（once・site・denied・timeout・closed）
    pub(super) fn wait_answer(&self, id: &str, hold: Duration) -> Option<&'static str> {
        let started = Instant::now();
        let mut sends = self.sends.lock().unwrap();
        loop {
            if let Some(answer) = sends.answered.remove(id) {
                return Some(answer);
            }
            let left = hold.saturating_sub(started.elapsed());
            if left.is_zero() {
                return None;
            }
            sends = self.send_cv.wait_timeout(sends, left.min(Duration::from_secs(1))).unwrap().0;
        }
    }

    /// 0.6.3（B）：帯に出す、人の答えを待つ時間（秒）
    pub fn send_wait_secs(&self) -> u64 {
        send_wait().as_secs()
    }

    /// 0.6.2（E3）：そのタブの、AI への知らせを取り出す（次の道具の答えに添える）
    pub(super) fn take_notes(&self, tab: &str) -> Vec<String> {
        self.sends.lock().unwrap().notes.remove(tab).unwrap_or_default()
    }

    /// 人に聞いている送信（画面に出す）。時間が過ぎた「開く」の問いは、ここで片づける
    pub fn pending_sends(&self) -> Vec<PendingSend> {
        self.expire_navs();
        self.sends.lock().unwrap().pending.clone()
    }

    /// そのタブで、AI の操作のあとの送信を人に聞いているか（AI に「人の答えを待っている」と返すため）。
    /// 0.6.12（ISSUES 323）：ページが自分で出す裏の送信は、AI の操作ではないので、AI には返さない（AI は待たない）
    pub fn pending_send_for(&self, tab: &str) -> Option<PendingSend> {
        self.sends.lock().unwrap().pending.iter().find(|p| p.tab == tab && !p.background).cloned()
    }

    /// 最近の答え（画面に出す）
    pub fn recent_sends(&self) -> Vec<SendRecord> {
        self.sends.lock().unwrap().recent.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::{ai_tab, Tab};
    use std::sync::Arc;

    fn hub_with_ai_tab(run: &str, task: &str) -> (Arc<BrowserHub>, String) {
        let (hub, tab) = hub_quiet_tab(run, task);
        // 今までの試験は、AI が押したあとの送信（0.6.12 から、裏の送信は別に聞く）
        hub.mark_action(&tab, "押す「送る」");
        (hub, tab)
    }

    /// AI がまだ何も操作していないタブ（開いただけ）
    fn hub_quiet_tab(run: &str, task: &str) -> (Arc<BrowserHub>, String) {
        let hub = BrowserHub::new(None);
        let tab = ai_tab(run, task);
        hub.tabs.lock().unwrap().insert(
            tab.clone(),
            Tab { owner: Owner::Ai { run_id: run.into(), task_id: task.into() }, url: String::new(), host: String::new(), paused: false, stopped: false, expected: None, allowed: None, once: None },
        );
        (hub, tab)
    }

    /// 0.6.13：計画のサイト（plan）を持つ AI のタブ。page はいまのページ
    fn hub_planned_tab(run: &str, task: &str, plan: Option<&[&str]>, page: &str) -> (Arc<BrowserHub>, String) {
        let hub = BrowserHub::new(None);
        let tab = ai_tab(run, task);
        let grant = crate::browser::BrowserGrant {
            reach: crate::browser::BrowserReach::External,
            shots: std::path::PathBuf::new(),
            label: "t".into(),
            origin: None,
            sites: plan.map(|p| p.iter().map(|s| s.to_string()).collect()),
            files: None,
            hold: Duration::from_secs(1),
        };
        hub.tabs.lock().unwrap().insert(
            tab.clone(),
            Tab {
                owner: Owner::Ai { run_id: run.into(), task_id: task.into() },
                url: page.into(),
                host: crate::browser::site_of(page).unwrap_or_default(),
                paused: false,
                stopped: false,
                expected: None,
                allowed: Some(grant),
                once: None,
            },
        );
        (hub, tab)
    }

    #[test]
    fn sends_from_a_planned_site_pass_even_to_other_domains_and_are_counted() {
        // 0.6.13：計画で承認したサイトのページからの送信は、保存先・CDN・API が別のドメインでも、聞かずに通す（Tripo 専用ではない）
        let (hub, tab) = hub_planned_tab("r1", "t2", Some(&["tripo3d.ai"]), "https://studio.tripo3d.ai/ja/workspace/generate");
        hub.mark_action(&tab, "上げる：chest_front.png");
        assert_eq!(hub.send_gate(&tab, "POST", "https://api.tripo3d.ai/v2/studio/storage/temporary_token", "fetch", "client=aws"), SendGate::Pass);
        assert_eq!(hub.send_gate(&tab, "PUT", "https://tripo-data.s3-accelerate.amazonaws.com/tripo-studio/x/input.png", "fetch", "（16384 バイト）"), SendGate::Pass);
        assert_eq!(hub.send_gate(&tab, "PUT", "https://tripo-data.s3-accelerate.amazonaws.com/tripo-studio/y/input.png", "fetch", ""), SendGate::Pass);
        hub.mark_action(&tab, "押す「生成 100」");
        assert_eq!(hub.send_gate(&tab, "POST", "https://api.tripo3d.ai/v2/studio/operation/multiview_to_model", "fetch", "face_limit=5000、visibility=shareable"), SendGate::Pass);
        // ページが自分で出す裏の送信（AI の操作のあとではない）も、計画のサイトのページからなら通す
        hub.sends.lock().unwrap().acts.clear();
        assert_eq!(hub.send_gate(&tab, "POST", "https://e-p.tripo3d.ai/i/v0/e/", "beacon", ""), SendGate::Pass);
        // 聞いていないので、帯にも、最近の答えにも出さない。数は、作業ごとに残す
        assert!(hub.pending_sends().is_empty());
        assert!(hub.recent_sends().is_empty());
        let tally = hub.send_tally("r1", "t2");
        assert_eq!(tally[0], SendTally { site: "api.tripo3d.ai".into(), passed: 2, blocked: 0 });
        assert!(tally.contains(&SendTally { site: "tripo-data.s3-accelerate.amazonaws.com".into(), passed: 2, blocked: 0 }));
        // 作業の記録に移したら、消える
        assert_eq!(hub.take_send_tally("r1", "t2").len(), 3);
        assert!(hub.send_tally("r1", "t2").is_empty());
        // 人が開くのを許しただけのサイト（計画に無かったもの）のページからの送信は、聞く（開くことの同意は、送ることの同意ではない）
        let (hub, tab) = hub_planned_tab("r1", "t2", Some(&["tripo3d.ai"]), "https://docs.other.example/page");
        hub.sends.lock().unwrap().nav_allowed.insert(("r1".into(), "t2".into(), "docs.other.example".into()));
        assert!(matches!(hub.send_gate(&tab, "POST", "https://api.other.example/x", "fetch", ""), SendGate::Ask { reason: "offplan", .. }));
    }

    #[test]
    fn ads_and_tracking_are_stopped_quietly_from_any_page() {
        let (hub, tab) = hub_planned_tab("r1", "t1", Some(&["shop.example"]), "https://shop.example/");
        hub.mark_action(&tab, "押す「作成を開始」");
        for url in [
            "https://www.google-analytics.com/g/collect",
            "https://analytics.google.com/g/s/collect",
            "https://bat.bing.com/actionp/0",
            "https://alb.reddit.com/rp",
            "https://n.clarity.ms/collect",
            "https://ad.doubleclick.net/ccm/s/collect",
            "https://www.google.com/rmkt/collect/123/",
            "https://www.google.com/ccm/collect",
            "https://www.facebook.com/tr/",
            "https://us.i.posthog.com/e/",
        ] {
            assert_eq!(hub.send_gate(&tab, "POST", url, "fetch", ""), SendGate::Block, "{url}");
        }
        // google.com・facebook.com のほかの道は、広告ではない
        assert_eq!(hub.send_gate(&tab, "POST", "https://www.google.com/search", "fetch", ""), SendGate::Pass);
        // 帯には出さない。止めた数だけ残す
        assert!(hub.pending_sends().is_empty());
        let tally = hub.send_tally("r1", "t1");
        assert_eq!(tally.iter().map(|s| s.blocked).sum::<u32>(), 10);
        // 計画に無いサイトのページからでも、黙って止める（聞かない）
        let (hub, tab) = hub_planned_tab("r1", "t1", Some(&["shop.example"]), "https://elsewhere.example/");
        assert_eq!(hub.send_gate(&tab, "POST", "https://connect.facebook.net/x", "fetch", ""), SendGate::Block);
        assert!(!ad_destination("https://notdoubleclick.net/x"));
    }

    #[test]
    fn money_sharing_and_accounts_are_still_asked_on_planned_sites() {
        let (hub, tab) = hub_planned_tab("r1", "t1", Some(&["shop.example"]), "https://shop.example/items/1");
        let reason = |hub: &Arc<BrowserHub>, tab: &str, method: &str, url: &str, summary: &str| match hub.send_gate(tab, method, url, "fetch", summary) {
            SendGate::Ask { reason, .. } => reason,
            other => panic!("{url}: {other:?}"),
        };
        // お金：決済の会社・支払いの道・カードの欄・押したボタン・支払いや申し込みの画面
        assert_eq!(reason(&hub, &tab, "POST", "https://api.stripe.com/v1/payment_intents", ""), "money");
        assert_eq!(reason(&hub, &tab, "POST", "https://shop.example/api/checkout", ""), "money");
        assert_eq!(reason(&hub, &tab, "POST", "https://shop.example/api/x", "card_number=＊＊＊"), "money");
        hub.mark_action(&tab, "押す「プランをアップグレード」");
        assert_eq!(reason(&hub, &tab, "POST", "https://shop.example/api/x", ""), "money");
        hub.sends.lock().unwrap().acts.clear();
        // 共有・公開・削除
        assert_eq!(reason(&hub, &tab, "DELETE", "https://shop.example/api/items/1", ""), "share");
        assert_eq!(reason(&hub, &tab, "POST", "https://shop.example/api/items/1/share", ""), "share");
        hub.mark_action(&tab, "押す「公開する」");
        assert_eq!(reason(&hub, &tab, "POST", "https://shop.example/api/x", ""), "share");
        hub.sends.lock().unwrap().acts.clear();
        // ログイン・パスワード・アカウントの設定
        assert_eq!(reason(&hub, &tab, "POST", "https://shop.example/auth/sign-in", ""), "account");
        assert_eq!(reason(&hub, &tab, "POST", "https://shop.example/api/x", "email=a、password=＊＊＊"), "account");
        // 支払い・アカウントの設定の画面からの送信
        let (hub2, tab2) = hub_planned_tab("r1", "t1", Some(&["shop.example"]), "https://shop.example/billing/subscription");
        assert_eq!(reason(&hub2, &tab2, "POST", "https://cdn.shop.example/x", ""), "money");
        let (hub3, tab3) = hub_planned_tab("r1", "t1", Some(&["shop.example"]), "https://shop.example/account/settings");
        assert_eq!(reason(&hub3, &tab3, "POST", "https://shop.example/api/x", ""), "account");
        // 言葉のまぎらわしいもの（design・token・price）は、聞かない
        assert_eq!(hub.send_gate(&tab, "POST", "https://shop.example/api/designing/temporary_token", "fetch", "price=3"), SendGate::Pass);
        // 聞くときは、理由を帯に出す
        let SendGate::Ask { run_id, task_id, site, reason: why } = hub.send_gate(&tab, "POST", "https://shop.example/api/checkout", "fetch", "") else { panic!() };
        let id = hub.ask_send_why(&tab, &run_id, &task_id, &site, "POST", "https://shop.example/api/checkout", "fetch", "", why).unwrap();
        assert_eq!(hub.pending_sends().into_iter().find(|p| p.id == id).unwrap().reason, "money");
    }

    #[test]
    fn pages_outside_the_plan_and_old_grants_still_ask() {
        // 計画に無いサイトのページからの送信は聞く（offplan）
        let (hub, tab) = hub_planned_tab("r1", "t1", Some(&["shop.example"]), "https://other.example/");
        assert!(matches!(hub.send_gate(&tab, "POST", "https://other.example/api", "fetch", ""), SendGate::Ask { reason: "offplan", .. }));
        // 一覧を持たない許可（古い計画）は、今までどおり聞く
        let (hub, tab) = hub_planned_tab("r1", "t1", None, "https://shop.example/");
        assert!(matches!(hub.send_gate(&tab, "POST", "https://shop.example/api", "fetch", ""), SendGate::Ask { reason: "offplan", .. }));
        // 「この作業の間は許す」を選んだサイトは、通す（今までどおり。記録の答えは site）
        hub.sends.lock().unwrap().allowed.insert(("r1".into(), "t1".into(), "shop.example".into()));
        assert_eq!(hub.send_gate(&tab, "POST", "https://shop.example/api", "fetch", ""), SendGate::Pass);
        assert_eq!(hub.recent_sends().last().unwrap().answer, "site");
        // 実行が終わったら、数も消える
        hub.forget_send_sites("r1");
        assert!(hub.send_tally("r1", "t1").is_empty());
    }

    #[test]
    fn sends_without_a_recent_ai_action_are_background_and_the_ai_does_not_wait_for_them() {
        // 0.6.12（ISSUES 323）：開いただけのページが出す送信（解析・ログインの更新など）は、裏の送信。人には聞くが、AI には返さない
        let (hub, tab) = hub_quiet_tab("r1", "t1");
        let bg = hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/telemetry", "fetch", "").unwrap();
        let p = hub.pending_sends();
        assert!(p[0].background && p[0].cause.is_empty());
        assert!(hub.pending_send_for(&tab).is_none(), "AI は裏の送信を待たない");
        // 開く・落とすは、いつも AI の操作
        let nav = hub.ask_send(&tab, "r1", "t1", "other.example", "GET", "https://other.example/", NAVIGATE, "").unwrap();
        assert!(!hub.pending_sends().iter().find(|p| p.id == nav).unwrap().background);
        // AI が押したあと（ACTION_WINDOW のうち）は、AI の操作のあと。押したものの名前が付く
        hub.mark_action(&tab, "押す「生成」");
        let act = hub.ask_send(&tab, "r1", "t1", "api.site.example", "POST", "https://api.site.example/task", "fetch", "").unwrap();
        let p = hub.pending_sends().into_iter().find(|p| p.id == act).unwrap();
        assert!(!p.background);
        assert_eq!(p.cause, "押す「生成」");
        assert_eq!(hub.pending_send_for(&tab).unwrap().id, nav);
        // 時刻だけを新しくするとき（名前が空）は、前の名前のまま
        hub.mark_action(&tab, "");
        assert_eq!(hub.sends.lock().unwrap().acts.get(&tab).unwrap().1, "押す「生成」");
        // 時間が過ぎたら、また裏の送信
        hub.sends.lock().unwrap().acts.get_mut(&tab).unwrap().0 = Instant::now() - ACTION_WINDOW - Duration::from_secs(1);
        let late = hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/refresh", "fetch", "").unwrap();
        assert!(hub.pending_sends().iter().find(|p| p.id == late).unwrap().background);
        // 裏の送信を止めても許しても、AI には知らせない（AI の操作ではないので、迷わせない）
        assert!(hub.decide_send(&bg, false, false));
        assert_eq!(hub.wait_send(&bg, Duration::from_millis(10)), SendAnswer::Denied);
        assert!(hub.decide_send(&late, true, false));
        assert!(hub.wait_send(&late, Duration::from_millis(10)).allowed());
        assert!(hub.take_notes(&tab).is_empty());
        // AI の操作のあとの送信の答えは、今までどおり知らせる
        assert!(hub.decide_send(&act, false, false));
        assert_eq!(hub.take_notes(&tab).len(), 1);
    }

    #[test]
    fn allowing_an_action_send_keeps_the_chain_as_ai_action() {
        // 上げる鍵をもらう送信を許したあとの、本当の上げる送信も「AI の操作のあと」（人が答えるまでの時間で、裏の送信にならない）
        let (hub, tab) = hub_quiet_tab("r1", "t1");
        hub.mark_action(&tab, "上げる：front.png");
        let token = hub.ask_send(&tab, "r1", "t1", "api.site.example", "POST", "https://api.site.example/storage/token", "fetch", "").unwrap();
        hub.sends.lock().unwrap().acts.get_mut(&tab).unwrap().0 = Instant::now() - ACTION_WINDOW - Duration::from_secs(5);
        assert!(hub.decide_send(&token, true, false));
        let upload = hub.ask_send(&tab, "r1", "t1", "files.site.example", "PUT", "https://files.site.example/obj", "fetch", "").unwrap();
        let p = hub.pending_sends().into_iter().find(|p| p.id == upload).unwrap();
        assert!(!p.background);
        assert_eq!(p.cause, "上げる：front.png");
    }

    #[test]
    fn background_sends_can_be_stopped_together_and_kept_quiet_for_the_task() {
        let (hub, tab) = hub_quiet_tab("r1", "t1");
        let phone = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = phone.clone();
        hub.set_on_change(Arc::new(move |asked| seen.lock().unwrap().push(asked)));
        let a = hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/a", "beacon", "").unwrap();
        let b = hub.ask_send(&tab, "r1", "t1", "cdn.example", "POST", "https://cdn.example/b", "fetch", "").unwrap();
        // スマホには、裏の送信の最初の1件だけ知らせる
        assert_eq!(phone.lock().unwrap().iter().filter(|&&x| x).count(), 1);
        hub.mark_action(&tab, "押す「生成」");
        let act = hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/generate", "fetch", "").unwrap();
        assert_eq!(phone.lock().unwrap().iter().filter(|&&x| x).count(), 2);
        // まとめて止める（AI の操作のあとの送信は残す）。この作業の間は、これからの裏の送信も聞かずに止める
        assert_eq!(hub.deny_background(&tab, true), 2);
        assert_eq!(hub.wait_send(&a, Duration::from_millis(10)), SendAnswer::Denied);
        assert_eq!(hub.wait_send(&b, Duration::from_millis(10)), SendAnswer::Denied);
        assert_eq!(hub.pending_sends().iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), [act.as_str()]);
        hub.sends.lock().unwrap().acts.get_mut(&tab).unwrap().0 = Instant::now() - ACTION_WINDOW - Duration::from_secs(1);
        assert!(hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/c", "fetch", "").is_none());
        assert_eq!(hub.recent_sends().last().unwrap().answer, "quiet");
        // AI の操作のあとの送信は、今までどおり聞く
        hub.mark_action(&tab, "押す「生成」");
        assert!(hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/d", "fetch", "").is_some());
        // ほかの作業には効かない。実行が終わったら、消える
        let other = ai_tab("r1", "t2");
        hub.tabs.lock().unwrap().insert(
            other.clone(),
            Tab { owner: Owner::Ai { run_id: "r1".into(), task_id: "t2".into() }, url: String::new(), host: String::new(), paused: false, stopped: false, expected: None, allowed: None, once: None },
        );
        assert!(hub.ask_send(&other, "r1", "t2", "site.example", "POST", "https://site.example/e", "fetch", "").is_some());
        hub.forget_send_sites("r1");
        hub.sends.lock().unwrap().acts.clear();
        assert!(hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/f", "fetch", "").is_some());
    }

    #[test]
    fn a_full_queue_still_asks_about_ai_action_sends() {
        // 裏の送信で待ちがいっぱいでも、AI の操作のあとの送信は聞く（いちばん古い裏の送信を止める）
        let (hub, tab) = hub_quiet_tab("r1", "t1");
        let first = hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/0", "fetch", "").unwrap();
        for i in 1..MAX_PENDING {
            hub.ask_send(&tab, "r1", "t1", "site.example", "POST", &format!("https://site.example/{i}"), "fetch", "").unwrap();
        }
        assert!(hub.ask_send(&tab, "r1", "t1", "site.example", "POST", "https://site.example/over", "fetch", "").is_none());
        hub.mark_action(&tab, "上げる：front.png");
        let act = hub.ask_send(&tab, "r1", "t1", "api.site.example", "POST", "https://api.site.example/token", "fetch", "").unwrap();
        assert_eq!(hub.wait_send(&first, Duration::from_millis(10)), SendAnswer::Denied);
        assert_eq!(hub.pending_send_for(&tab).unwrap().id, act);
        assert_eq!(hub.pending_sends().len(), MAX_PENDING);
    }

    #[test]
    fn only_state_changing_requests_to_outside_sites_from_ai_tabs_are_asked() {
        let (hub, tab) = hub_with_ai_tab("r1", "t1");
        assert!(hub.send_needs_ask(&tab, "POST", "https://shop.example/cart", "form").is_some());
        assert!(hub.send_needs_ask(&tab, "delete", "https://shop.example/item/1", "form").is_some());
        assert!(hub.send_needs_ask(&tab, "GET", "wss://chat.example/socket", "websocket").is_some());
        // 読むだけ・この PC の中・人のタブ・data: は、止めない
        assert!(hub.send_needs_ask(&tab, "GET", "https://shop.example/", "form").is_none());
        assert!(hub.send_needs_ask(&tab, "POST", "http://127.0.0.1:5173/api", "form").is_none());
        assert!(hub.send_needs_ask(&tab, "POST", "http://localhost:3000/api", "form").is_none());
        assert!(hub.send_needs_ask(&tab, "POST", "ws://127.0.0.1:9000/", "websocket").is_none());
        assert!(hub.send_needs_ask("human-1", "POST", "https://shop.example/cart", "form").is_none());
        assert!(hub.send_needs_ask(&tab, "POST", "data:text/plain,hi", "form").is_none());
        // 人が触って、AI が待っているあいだは、人の操作（止めない）
        hub.tabs.lock().unwrap().get_mut(&tab).unwrap().paused = true;
        assert!(hub.send_needs_ask(&tab, "POST", "https://shop.example/cart", "form").is_none());
    }

    #[test]
    fn a_held_send_passes_only_when_the_person_allows_it() {
        let (hub, tab) = hub_with_ai_tab("r1", "t1");
        let (run, task, site) = hub.send_needs_ask(&tab, "POST", "https://shop.example/cart?token=abc", "form").unwrap();
        assert_eq!((run.as_str(), task.as_str(), site.as_str()), ("r1", "t1", "shop.example"));
        let id = hub.ask_send(&tab, &run, &task, &site, "post", "https://shop.example/cart", "form", "q=x").unwrap();
        assert_eq!(hub.pending_sends().len(), 1);
        assert_eq!(hub.pending_send_for(&tab).unwrap().method, "POST");
        // 止める
        let waiter = {
            let hub = hub.clone();
            let id = id.clone();
            std::thread::spawn(move || hub.wait_send(&id, Duration::from_secs(5)))
        };
        std::thread::sleep(Duration::from_millis(50));
        assert!(hub.decide_send(&id, false, false));
        assert_eq!(waiter.join().unwrap(), SendAnswer::Denied);
        assert!(hub.pending_sends().is_empty());
        // 許す
        let id = hub.ask_send(&tab, &run, &task, &site, "POST", "https://shop.example/cart", "form", "").unwrap();
        assert!(hub.decide_send(&id, true, false));
        assert!(hub.wait_send(&id, Duration::from_secs(1)).allowed());
        // 一度だけ許したので、次も聞く
        assert!(hub.send_needs_ask(&tab, "POST", "https://shop.example/cart", "form").is_some());
        // 答えが無いまま時間が過ぎたら、止める
        let id = hub.ask_send(&tab, &run, &task, &site, "POST", "https://shop.example/cart", "form", "").unwrap();
        assert_eq!(hub.wait_send(&id, Duration::from_millis(30)), SendAnswer::Timeout);
        assert!(hub.pending_sends().is_empty());
        let answers: Vec<String> = hub.recent_sends().into_iter().map(|r| r.answer).collect();
        assert_eq!(answers, ["denied", "allowed", "timeout"]);
        // 0.6.2（E3）：AI には、止めた・許した・答えが無かったを、次の道具の答えで知らせる
        let notes = hub.take_notes(&tab);
        assert_eq!(notes.len(), 3, "{notes:?}");
        assert!(notes[0].contains("the POST to shop.example, and the person stopped it") && notes[0].contains("NOT sent"));
        assert!(notes[1].contains("asked the person about the POST") && notes[1].contains("allowed it (this once)"));
        assert!(notes[2].contains("did not answer in time") && notes[2].contains("NOT sent"));
        assert!(hub.take_notes(&tab).is_empty());
    }

    #[test]
    fn allowing_a_site_lets_later_sends_of_that_task_through() {
        let (hub, tab) = hub_with_ai_tab("r1", "t1");
        let a = hub.ask_send(&tab, "r1", "t1", "search.example", "POST", "https://search.example/q", "fetch", "").unwrap();
        let b = hub.ask_send(&tab, "r1", "t1", "search.example", "POST", "https://search.example/q2", "fetch", "").unwrap();
        let c = hub.ask_send(&tab, "r1", "t1", "other.example", "POST", "https://other.example/", "fetch", "").unwrap();
        assert!(hub.decide_send(&a, true, true));
        // 同じサイトで待っていたものも、まとめて許す。ほかのサイトは、まだ待つ
        assert!(hub.wait_send(&b, Duration::from_millis(10)).allowed());
        assert_eq!(hub.pending_sends().iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), [c.as_str()]);
        assert!(hub.send_needs_ask(&tab, "POST", "https://search.example/more", "fetch").is_none());
        // 許したサイトへの送信も、送り方といっしょに記録に残す
        let last = hub.recent_sends().pop().unwrap();
        assert_eq!((last.kind.as_str(), last.answer.as_str()), ("fetch", "site"));
        // ほかの作業には、効かない
        let other = ai_tab("r1", "t2");
        hub.tabs.lock().unwrap().insert(
            other.clone(),
            Tab { owner: Owner::Ai { run_id: "r1".into(), task_id: "t2".into() }, url: String::new(), host: String::new(), paused: false, stopped: false, expected: None, allowed: None, once: None },
        );
        assert!(hub.send_needs_ask(&other, "POST", "https://search.example/more", "form").is_some());
        // 実行が終わったら、許しも消える。待っていたものは止める
        hub.close_run("r1");
        assert_eq!(hub.wait_send(&c, Duration::from_millis(10)), SendAnswer::Denied);
        assert!(hub.pending_sends().is_empty());
        let (hub2, tab2) = (hub.clone(), ai_tab("r1", "t1"));
        hub2.tabs.lock().unwrap().insert(
            tab2.clone(),
            Tab { owner: Owner::Ai { run_id: "r1".into(), task_id: "t1".into() }, url: String::new(), host: String::new(), paused: false, stopped: false, expected: None, allowed: None, once: None },
        );
        assert!(hub2.send_needs_ask(&tab2, "POST", "https://search.example/more", "form").is_some());
    }

    #[test]
    fn only_a_new_question_tells_the_phone() {
        // 新しく聞いたとき（true）だけ、スマホに「承認待ち」を知らせる。答えたとき（false）は、画面を読み直すだけ
        let (hub, tab) = hub_with_ai_tab("r1", "t1");
        let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = calls.clone();
        hub.set_on_change(Arc::new(move |asked| seen.lock().unwrap().push(asked)));
        let a = hub.ask_send(&tab, "r1", "t1", "shop.example", "POST", "https://shop.example/cart", "form", "").unwrap();
        assert!(hub.decide_send(&a, false, false));
        assert_eq!(calls.lock().unwrap().first(), Some(&true));
        assert_eq!(calls.lock().unwrap().iter().filter(|&&x| x).count(), 1);
    }

    #[test]
    fn the_summary_hides_secrets_and_file_contents() {
        let form = send_summary("application/x-www-form-urlencoded", b"q=%E3%81%BF%E3%81%8B%E3%82%93&password=hunter2&card_number=4111&csrf_token=zz");
        assert!(form.contains("q=みかん") && form.contains("password=＊＊＊") && form.contains("card_number=＊＊＊") && !form.contains("hunter2") && !form.contains("4111"), "{form}");
        let multipart = send_summary(
            "multipart/form-data; boundary=x",
            b"--x\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nhello\r\n--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"secret.pdf\"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 TOPSECRET\r\n--x--",
        );
        assert!(multipart.contains("ファイル secret.pdf（file）") && multipart.contains("title") && !multipart.contains("TOPSECRET"), "{multipart}");
        let json = send_summary("application/json", br#"{"message":"hi","apiKey":"sk-abcdefghijklmnopqrstuvwxyz"}"#);
        assert!(json.contains("message=hi") && json.contains("apiKey=＊＊＊") && !json.contains("sk-abc"), "{json}");
        assert_eq!(send_summary("application/octet-stream", &[0, 1, 2, 3]), "（4 バイト）");
        assert_eq!(send_summary("text/plain", b""), "");
    }
}
