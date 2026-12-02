//! ライセンス：署名つきの札を、手元で確かめて、プランごとに使える機能を決める。
//!
//! - ライセンスのサーバー（運営）に送るのは、**ライセンスの番号と、端末の識別子だけ**（試用と購入のときだけ、メールアドレス）。
//!   会話・コード・API キー・使い方の記録は、送らない
//! - 札（token）は、サーバーが Ed25519 で署名したもの。アプリに埋め込んだ公開鍵で、手元で確かめる。
//!   カタログ用・アップデート用の鍵とは、別の鍵
//! - 1日に1回、札を取り直す。取り直せないあいだも、札の期限までは使える（オフラインの猶予。最長14日）
//! - 期限が切れても、データは消さない。有料の機能が、新しく使えなくなるだけ
//! - ライセンスの番号は、秘密として扱う（OS の安全な保存領域か、持ち主だけが読めるファイル）。画面には、末尾4文字だけを返す。記録には出さない
//! - 予算の上限などの安全の機能は、どのプランでも使える（ここでは、何も止めない）

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use maic_link::noise::{random_secret, write_private};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const ERR_BAD_TOKEN: &str = "license_bad_token";
pub const ERR_UNKNOWN_KEY: &str = "license_unknown_key";
pub const ERR_BAD_SIGNATURE: &str = "license_bad_signature";
pub const ERR_WRONG_DEVICE: &str = "license_wrong_device";
pub const ERR_EXPIRED: &str = "license_expired";
pub const ERR_BAD_KEY: &str = "license_bad_key";
pub const ERR_NOT_CONFIGURED: &str = "license_not_configured";
pub const ERR_NO_LICENSE: &str = "license_none";
pub const ERR_NETWORK: &str = "license_network";
pub const ERR_BAD_INPUT: &str = "license_bad_input";
/// いまのプランでは、使えない機能
pub const ERR_PLAN: &str = "plan_required";

/// 札を取り直す間隔
const REFRESH_EVERY: u64 = 24 * 60 * 60;
/// ライセンスの番号に使う文字（読み間違えにくい英数字）
const KEY_ALPHABET: &str = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Plan {
    /// 無料：チャットの全モード・Web 検索・添付・安全の機能
    Free,
    /// 開発者向け：エージェントの指揮、スマホからの遠隔操作、自前のサーバーで動かすエンジン
    Dev,
    /// チーム：開発者向け＋チームの機能（人数分）
    Team,
}

/// プランで分かれる機能
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Feature {
    /// エージェントの指揮（作業用ブランチの管理、別の会社のレビュー、比べる実行を含む）
    Agents,
    /// スマホからの遠隔操作
    Remote,
    /// 自前のサーバーで動かすエンジン
    Server,
    /// チームの機能
    Team,
    /// 外のサービスとつなぐ（MCP）
    Mcp,
    /// 記憶
    Memory,
    /// 文書と表
    Docs,
    /// 画像の生成
    Images,
}

/// app.config.json の featurePlans に書いた名前を、プランにする（build.rs が、名前を確かめてある）
fn plan_named(name: &str) -> Plan {
    match name {
        "team" => Plan::Team,
        "dev" => Plan::Dev,
        _ => Plan::Free,
    }
}

impl Feature {
    pub fn plan(self) -> Plan {
        match self {
            Feature::Agents | Feature::Remote | Feature::Server => Plan::Dev,
            Feature::Team => Plan::Team,
            // 新しい機能の要るプランは、app.config.json で決める（最初は、全部、無料）
            Feature::Mcp => plan_named(env!("MAIC_PLAN_MCP")),
            Feature::Memory => plan_named(env!("MAIC_PLAN_MEMORY")),
            Feature::Docs => plan_named(env!("MAIC_PLAN_DOCS")),
            Feature::Images => plan_named(env!("MAIC_PLAN_IMAGES")),
        }
    }
}

/// 札の中身
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Claims {
    pub v: u32,
    pub kid: String,
    pub lic: String,
    pub plan: Plan,
    #[serde(default = "one")]
    pub seats: u32,
    pub sub: String,
    #[serde(default)]
    pub trial: bool,
    pub iat: u64,
    pub exp: u64,
    pub paid_until: u64,
}

fn one() -> u32 {
    1
}

/// 札を確かめるための公開鍵
#[derive(Debug, Clone)]
pub struct VerifyKey {
    pub kid: String,
    pub key: [u8; 32],
}

/// 埋め込んである公開鍵の一覧（`app.config.json` の `licenseKeys`）を読む。形のおかしいものは、捨てる
pub fn parse_keys(text: &str) -> Vec<VerifyKey> {
    let list: Vec<Value> = serde_json::from_str(text).unwrap_or_default();
    list.iter()
        .filter_map(|item| {
            let kid = item["kid"].as_str()?.to_string();
            let key: [u8; 32] = STANDARD.decode(item["key"].as_str()?).ok()?.try_into().ok()?;
            // 鍵の名前は、公開鍵の SHA-256 の先頭8バイト（16進）。合わないものは、使わない
            (kid == kid_of(&key)).then_some(VerifyKey { kid, key })
        })
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn kid_of(public: &[u8; 32]) -> String {
    hex(&Sha256::digest(public)[..8])
}

/// 札を確かめる：署名、版、この端末のものか、期限。合っていれば、中身を返す
pub fn verify(token: &str, keys: &[VerifyKey], device: &str, now: u64) -> Result<Claims, String> {
    let (body, signature) = token.trim().split_once('.').ok_or(ERR_BAD_TOKEN)?;
    if body.len() > 4096 || signature.len() > 200 {
        return Err(ERR_BAD_TOKEN.into());
    }
    let claims: Claims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body).map_err(|_| ERR_BAD_TOKEN)?).map_err(|_| ERR_BAD_TOKEN)?;
    if claims.v != 1 {
        return Err(ERR_BAD_TOKEN.into());
    }
    let key = keys.iter().find(|k| k.kid == claims.kid).ok_or(ERR_UNKNOWN_KEY)?;
    let signature: [u8; 64] = URL_SAFE_NO_PAD.decode(signature).map_err(|_| ERR_BAD_TOKEN)?.try_into().map_err(|_| ERR_BAD_TOKEN)?;
    // 署名されているのは、中身の文字列（base64url のままの、ASCII のバイト列）
    VerifyingKey::from_bytes(&key.key).map_err(|_| ERR_UNKNOWN_KEY)?.verify(body.as_bytes(), &Signature::from_bytes(&signature)).map_err(|_| ERR_BAD_SIGNATURE)?;
    if claims.sub != device {
        return Err(ERR_WRONG_DEVICE.into());
    }
    if claims.plan == Plan::Free || claims.seats == 0 {
        return Err(ERR_BAD_TOKEN.into());
    }
    if claims.exp <= now {
        return Err(ERR_EXPIRED.into());
    }
    Ok(claims)
}

/// ライセンスの番号を、決まった形（MAIC-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX）にそろえる。形が違えば None
pub fn normalize_key(text: &str) -> Option<String> {
    let compact: String = text.trim().to_ascii_uppercase().chars().filter(|c| !c.is_whitespace() && *c != '-').collect();
    let rest = compact.strip_prefix("MAIC")?;
    if rest.len() != 25 || !rest.chars().all(|c| KEY_ALPHABET.contains(c)) {
        return None;
    }
    let groups: Vec<&str> = (0..5).map(|i| &rest[i * 5..i * 5 + 5]).collect();
    Some(format!("MAIC-{}", groups.join("-")))
}

/// いま、どのプランで、いつまで使えるか
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entitlement {
    pub plan: Plan,
    pub trial: bool,
    pub seats: u32,
    /// 契約（または試用）の期限（秒）
    pub paid_until: Option<u64>,
    /// いまの札で使える期限（秒）。取り直せないときの、猶予の終わり
    pub valid_until: Option<u64>,
    /// none＝ライセンスなし（無料）／active＝有効／expired＝期限切れ
    pub status: &'static str,
}

impl Entitlement {
    fn free(status: &'static str) -> Entitlement {
        Entitlement { plan: Plan::Free, trial: false, seats: 1, paid_until: None, valid_until: None, status }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    /// 最後に、サーバーに確かめた時刻
    #[serde(default)]
    checked_at: u64,
    /// これまでに見た、いちばん新しい時刻（時計を戻して、期限をごまかせないように）
    #[serde(default)]
    seen_at: u64,
    /// 購入の途中：番号を受け取るための、合い言葉
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claim_secret: Option<String>,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// ライセンスのサーバーの宛先として、使ってよいか（https だけ。開発のときの、この PC の中の宛先は、http でもよい）
fn valid_base(url: &str) -> bool {
    let local = ["http://127.0.0.1:", "http://localhost:", "http://[::1]:"];
    (url.starts_with("https://") && url.len() > 10 && !url.contains('@')) || local.iter().any(|p| url.starts_with(p))
}

/// 開いてよいページか（支払い・契約の管理）。https だけ（開発のときの、この PC の中の宛先は、http でもよい）
pub fn openable(url: &str) -> bool {
    valid_base(url) && !url.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// ライセンスの持ち方と、サーバーとのやり取り。デスクトップ版もサーバー版も、同じもの
pub struct Licensing {
    dir: PathBuf,
    url: String,
    keys: Vec<VerifyKey>,
    enforced: bool,
    /// この端末（エンジン）の識別子
    device: String,
    /// ライセンスの番号を、OS の安全な保存領域に置く（使えなければ、持ち主だけが読めるファイル）
    use_os_store: bool,
    saved: Mutex<Saved>,
    client: reqwest::Client,
}

const SECRET_NAME: &str = "license";

impl Licensing {
    /// アプリに埋め込んだ設定（app.config.json）で作る
    pub fn new(dir: &Path, device: &str, use_os_store: bool) -> Licensing {
        Licensing::with(dir, device, crate::app::LICENSE_URL, parse_keys(crate::app::LICENSE_KEYS), crate::app::LICENSE_ENFORCED == "true", use_os_store)
    }

    pub fn with(dir: &Path, device: &str, url: &str, keys: Vec<VerifyKey>, enforced: bool, use_os_store: bool) -> Licensing {
        let saved = std::fs::read_to_string(dir.join("license.json")).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(20)).build().unwrap_or_default();
        Licensing { dir: dir.to_path_buf(), url: url.trim_end_matches('/').to_string(), keys, enforced, device: device.to_string(), use_os_store, saved: Mutex::new(saved), client }
    }

    /// ライセンスのサーバーと、公開鍵が、設定されているか（されていなければ、買うことも、確かめることも、できない）
    pub fn configured(&self) -> bool {
        valid_base(&self.url) && !self.keys.is_empty()
    }

    /// プランごとの出し分けを、するか（しない設定のあいだは、全部の機能が使える）
    pub fn enforced(&self) -> bool {
        self.enforced
    }

    fn save(&self, saved: &Saved) {
        if let Ok(text) = serde_json::to_string_pretty(saved) {
            let _ = write_private(&self.dir.join("license.json"), &text);
        }
    }

    // ---- ライセンスの番号（秘密） ----

    fn secret_file(&self) -> PathBuf {
        self.dir.join(format!("{SECRET_NAME}.secret"))
    }

    fn os_entry(&self) -> Option<keyring::Entry> {
        if self.use_os_store {
            keyring::Entry::new(crate::app::IDENTIFIER, SECRET_NAME).ok()
        } else {
            None
        }
    }

    fn key(&self) -> Option<String> {
        if let Some(Ok(value)) = self.os_entry().map(|e| e.get_password()) {
            if let Some(key) = normalize_key(&value) {
                return Some(key);
            }
        }
        std::fs::read_to_string(self.secret_file()).ok().and_then(|text| normalize_key(&text))
    }

    fn set_key(&self, key: &str) -> Result<(), String> {
        if self.os_entry().is_some_and(|e| e.set_password(key).is_ok()) {
            let _ = std::fs::remove_file(self.secret_file());
            return Ok(());
        }
        write_private(&self.secret_file(), key)
    }

    fn clear_key(&self) {
        if let Some(entry) = self.os_entry() {
            let _ = entry.delete_credential();
        }
        let _ = std::fs::remove_file(self.secret_file());
    }

    /// その番号を、もう、この端末に持っているか
    pub fn holds(&self, key: &str) -> bool {
        normalize_key(key).is_some_and(|key| self.key().as_deref() == Some(key.as_str()))
    }

    // ---- いまの状態 ----

    /// 期限を見るときの「いま」。時計を戻しても、前に見た時刻より前には、戻らない
    fn clock(&self, saved: &mut Saved) -> u64 {
        let now = now();
        if now > saved.seen_at + 3600 {
            saved.seen_at = now;
            self.save(saved);
        }
        now.max(saved.seen_at)
    }

    pub fn entitlement(&self) -> Entitlement {
        let mut saved = self.saved.lock().unwrap();
        let now = self.clock(&mut saved);
        let Some(token) = saved.token.clone() else {
            return Entitlement::free("none");
        };
        match verify(&token, &self.keys, &self.device, now) {
            Ok(claims) => Entitlement { plan: claims.plan, trial: claims.trial, seats: claims.seats, paid_until: Some(claims.paid_until), valid_until: Some(claims.exp), status: "active" },
            Err(_) => Entitlement::free("expired"),
        }
    }

    /// その機能を、いま使ってよいか
    pub fn allows(&self, feature: Feature) -> bool {
        !self.enforced || self.entitlement().plan >= feature.plan()
    }

    /// 使ってよくなければ、ERR_PLAN
    pub fn require(&self, feature: Feature) -> Result<(), String> {
        if self.allows(feature) {
            Ok(())
        } else {
            Err(ERR_PLAN.into())
        }
    }

    /// 中継に見せる、有効な札（あれば）
    pub fn token(&self) -> Option<String> {
        let mut saved = self.saved.lock().unwrap();
        let now = self.clock(&mut saved);
        saved.token.clone().filter(|token| verify(token, &self.keys, &self.device, now).is_ok())
    }

    /// 画面に返す状態（番号は、末尾4文字だけ）
    pub fn status(&self) -> Value {
        let entitlement = self.entitlement();
        let key = self.key();
        let saved = self.saved.lock().unwrap();
        json!({
            "configured": self.configured(),
            "enforced": self.enforced,
            "plan": entitlement.plan,
            "trial": entitlement.trial,
            "seats": entitlement.seats,
            "paidUntil": entitlement.paid_until,
            "validUntil": entitlement.valid_until,
            "status": entitlement.status,
            "hasKey": key.is_some(),
            "keyLast4": key.as_deref().map(|k| k[k.len() - 4..].to_string()),
            "checkedAt": saved.checked_at,
            "pendingCheckout": saved.claim_secret.is_some(),
        })
    }

    // ---- サーバーとのやり取り ----

    async fn post(&self, path: &str, body: Value) -> Result<Value, String> {
        if !self.configured() {
            return Err(ERR_NOT_CONFIGURED.into());
        }
        let response = self.client.post(format!("{}{path}", self.url)).json(&body).send().await.map_err(|_| ERR_NETWORK.to_string())?;
        let status = response.status();
        let value: Value = response.json().await.unwrap_or(Value::Null);
        if status.is_success() {
            Ok(value)
        } else {
            // サーバーの返す種類（not_found、too_many_devices、trial_used、pending、gone など）だけを、そのまま返す
            let kind = value["error"].as_str().filter(|e| e.len() <= 40 && e.chars().all(|c| c.is_ascii_lowercase() || c == '_')).unwrap_or("unavailable");
            Err(format!("license_{kind}"))
        }
    }

    fn accept(&self, token: &str) -> Result<Entitlement, String> {
        verify(token, &self.keys, &self.device, now())?;
        let mut saved = self.saved.lock().unwrap();
        saved.token = Some(token.to_string());
        saved.checked_at = now();
        self.save(&saved);
        drop(saved);
        Ok(self.entitlement())
    }

    /// 番号を入れて、この端末を登録する
    pub async fn activate(&self, key: &str) -> Result<Entitlement, String> {
        let key = normalize_key(key).ok_or(ERR_BAD_KEY)?;
        let reply = self.post("/v1/activate", json!({ "licenseKey": key, "device": self.device })).await?;
        let entitlement = self.accept(reply["token"].as_str().ok_or(ERR_BAD_TOKEN)?)?;
        self.set_key(&key)?;
        Ok(entitlement)
    }

    /// 2週間の試用を始める（メールアドレス1つにつき、1回）
    pub async fn trial(&self, email: &str) -> Result<Entitlement, String> {
        let email = email.trim();
        if email.len() < 3 || email.len() > 254 || !email.contains('@') || email.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(ERR_BAD_INPUT.into());
        }
        let reply = self.post("/v1/trial", json!({ "email": email, "device": self.device })).await?;
        self.activate(reply["licenseKey"].as_str().ok_or(ERR_BAD_TOKEN)?).await
    }

    /// 札を取り直す。サーバーが「もう無い・止まっている」と答えたら、札を捨てる。つながらないだけなら、いまの札を、期限まで使い続ける
    pub async fn refresh(&self) -> Result<Entitlement, String> {
        let key = self.key().ok_or(ERR_NO_LICENSE)?;
        match self.post("/v1/refresh", json!({ "licenseKey": key, "device": self.device })).await {
            Ok(reply) => self.accept(reply["token"].as_str().ok_or(ERR_BAD_TOKEN)?),
            Err(e) if e == "license_not_found" || e == "license_not_activated" => {
                let mut saved = self.saved.lock().unwrap();
                saved.token = None;
                saved.checked_at = now();
                self.save(&saved);
                Err(e)
            }
            Err(e) => Err(e),
        }
    }

    /// 前に確かめてから1日たっていたら、取り直す（起動のときと、ときどき呼ぶ）
    pub async fn refresh_if_due(&self) {
        let due = {
            let saved = self.saved.lock().unwrap();
            now() >= saved.checked_at + REFRESH_EVERY
        };
        if due && self.configured() && self.key().is_some() {
            let _ = self.refresh().await;
        }
    }

    /// この端末の登録を外して、番号と札を、この端末から消す
    pub async fn deactivate(&self) -> Result<(), String> {
        if let Some(key) = self.key() {
            // サーバーに届かなくても、この端末からは消す
            let _ = self.post("/v1/deactivate", json!({ "licenseKey": key, "device": self.device })).await;
        }
        self.clear_key();
        let mut saved = self.saved.lock().unwrap();
        saved.token = None;
        saved.checked_at = 0;
        self.save(&saved);
        Ok(())
    }

    /// 購入：支払いのページの URL を作ってもらう。番号を受け取るための合い言葉を、この端末に控える
    pub async fn checkout(&self, plan: Plan, seats: u32, email: Option<&str>) -> Result<String, String> {
        if plan == Plan::Free || seats == 0 || seats > 500 {
            return Err(ERR_BAD_INPUT.into());
        }
        let secret = random_secret()?;
        let claim = hex(&Sha256::digest(secret.as_bytes()));
        let mut body = json!({ "plan": plan, "seats": if plan == Plan::Team { seats } else { 1 }, "claim": claim });
        if let Some(email) = email.map(str::trim).filter(|e| !e.is_empty()) {
            body["email"] = json!(email);
        }
        let reply = self.post("/v1/checkout", body).await?;
        let url = reply["url"].as_str().filter(|u| openable(u)).ok_or(ERR_BAD_TOKEN)?.to_string();
        let mut saved = self.saved.lock().unwrap();
        saved.claim_secret = Some(secret);
        self.save(&saved);
        Ok(url)
    }

    /// 購入のあと：支払いが済んでいれば、番号を受け取って、この端末を登録する。まだなら Ok(None)
    pub async fn claim(&self) -> Result<Option<Entitlement>, String> {
        let secret = self.saved.lock().unwrap().claim_secret.clone().ok_or(ERR_NO_LICENSE)?;
        let forget = || {
            let mut saved = self.saved.lock().unwrap();
            saved.claim_secret = None;
            self.save(&saved);
        };
        match self.post("/v1/claim", json!({ "claimSecret": secret })).await {
            Ok(reply) => {
                let key = normalize_key(reply["licenseKey"].as_str().unwrap_or_default()).ok_or(ERR_BAD_KEY)?;
                // 番号は、1回しか受け取れない。先に、この端末にしまう
                self.set_key(&key)?;
                forget();
                self.activate(&key).await.map(Some)
            }
            Err(e) if e == "license_pending" => Ok(None),
            Err(e) if e == "license_gone" => {
                forget();
                Err(e)
            }
            Err(e) => Err(e),
        }
    }

    /// 購入の途中の控えを、捨てる（やめたとき）
    pub fn cancel_checkout(&self) {
        let mut saved = self.saved.lock().unwrap();
        saved.claim_secret = None;
        self.save(&saved);
    }

    /// 契約の管理のページ（解約、支払い方法、領収書）
    pub async fn portal(&self) -> Result<String, String> {
        let key = self.key().ok_or(ERR_NO_LICENSE)?;
        let reply = self.post("/v1/portal", json!({ "licenseKey": key })).await?;
        reply["url"].as_str().filter(|u| openable(u)).map(str::to_string).ok_or_else(|| ERR_BAD_TOKEN.to_string())
    }

    /// プランと値段の一覧（値段は、サーバーの設定から。決まっていなければ null）
    pub async fn plans(&self) -> Result<Value, String> {
        if !self.configured() {
            return Err(ERR_NOT_CONFIGURED.into());
        }
        let response = self.client.get(format!("{}/v1/plans", self.url)).send().await.map_err(|_| ERR_NETWORK.to_string())?;
        if !response.status().is_success() {
            return Err("license_unavailable".into());
        }
        response.json().await.map_err(|_| ERR_NETWORK.to_string())
    }
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    /// テスト用の署名の鍵（決まった値）と、その公開鍵
    pub fn signer() -> (SigningKey, VerifyKey) {
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let public = signing.verifying_key().to_bytes();
        (signing, VerifyKey { kid: kid_of(&public), key: public })
    }

    /// サーバーと同じ作り方で、札を作る
    pub fn token(signing: &SigningKey, claims: Value) -> String {
        let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
        let signature = signing.sign(body.as_bytes());
        format!("{body}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
    }

    pub fn claims(kid: &str, device: &str, plan: &str, seats: u32, exp: u64) -> Value {
        json!({ "v": 1, "kid": kid, "lic": "lic_test", "plan": plan, "seats": seats, "sub": device, "trial": false, "iat": 1, "exp": exp, "paidUntil": exp })
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const DEVICE: &str = "0123456789abcdef0123456789abcdef";

    fn temp(name: &str) -> crate::testdir::TestDir {
        crate::testdir::TestDir::new("multi-ai-chat-test-license", name)
    }

    const FAR: u64 = 4_000_000_000;

    #[test]
    fn a_token_is_checked_for_signature_device_and_expiry() {
        let (signing, key) = signer();
        let keys = vec![key.clone()];
        let good = token(&signing, claims(&key.kid, DEVICE, "dev", 1, FAR));
        let read = verify(&good, &keys, DEVICE, 1000).unwrap();
        assert_eq!((read.plan, read.seats, read.trial, read.paid_until), (Plan::Dev, 1, false, FAR));

        // ほかの端末に写しても、使えない
        assert_eq!(verify(&good, &keys, "another-device-0000", 1000).unwrap_err(), ERR_WRONG_DEVICE);
        // 期限を過ぎたら、使えない
        assert_eq!(verify(&token(&signing, claims(&key.kid, DEVICE, "team", 5, 2000)), &keys, DEVICE, 2000).unwrap_err(), ERR_EXPIRED);
        // 中身を書き換えると、署名が合わない（プランを上げる、期限を延ばす）
        let forged = format!("{}.{}", URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims(&key.kid, DEVICE, "team", 99, FAR)).unwrap()), good.split_once('.').unwrap().1);
        assert_eq!(verify(&forged, &keys, DEVICE, 1000).unwrap_err(), ERR_BAD_SIGNATURE);
        // 別の鍵で署名したもの（鍵の名前だけ合わせても）は、通らない
        let other = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
        assert_eq!(verify(&token(&other, claims(&key.kid, DEVICE, "dev", 1, FAR)), &keys, DEVICE, 1000).unwrap_err(), ERR_BAD_SIGNATURE);
        // 知らない鍵の名前、形のおかしい札、知らない版、無料の札は、通らない
        assert_eq!(verify(&token(&signing, claims("ffffffffffffffff", DEVICE, "dev", 1, FAR)), &keys, DEVICE, 1000).unwrap_err(), ERR_UNKNOWN_KEY);
        for odd in ["", "abc", "a.b", "....", &format!("{good}x")] {
            assert!(verify(odd, &keys, DEVICE, 1000).is_err(), "{odd}");
        }
        let mut v2 = claims(&key.kid, DEVICE, "dev", 1, FAR);
        v2["v"] = json!(2);
        assert_eq!(verify(&token(&signing, v2), &keys, DEVICE, 1000).unwrap_err(), ERR_BAD_TOKEN);
        assert_eq!(verify(&token(&signing, claims(&key.kid, DEVICE, "free", 1, FAR)), &keys, DEVICE, 1000).unwrap_err(), ERR_BAD_TOKEN);
        // 公開鍵が1つも無ければ、どの札も通らない
        assert_eq!(verify(&good, &[], DEVICE, 1000).unwrap_err(), ERR_UNKNOWN_KEY);
    }

    #[test]
    fn embedded_keys_are_read_and_odd_ones_dropped() {
        let (_, key) = signer();
        let good = json!({ "kid": key.kid, "key": STANDARD.encode(key.key) });
        let text = json!([good, { "kid": "0000000000000000", "key": STANDARD.encode(key.key) }, { "kid": key.kid, "key": "short" }, "x"]).to_string();
        let keys = parse_keys(&text);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].kid, key.kid);
        assert!(parse_keys("").is_empty() && parse_keys("[]").is_empty() && parse_keys("{}").is_empty());
        // いまのアプリの設定（app.config.json）は、読める形になっている
        let _ = parse_keys(crate::app::LICENSE_KEYS);
    }

    #[test]
    fn license_keys_are_normalized_and_odd_ones_refused() {
        let key = "MAIC-ABCDE-FGHJK-MNPQR-STVWX-YZ234";
        assert_eq!(normalize_key(key).as_deref(), Some(key));
        assert_eq!(normalize_key("  maic-abcde-fghjk mnpqr-stvwx-yz234\n").as_deref(), Some(key));
        assert_eq!(normalize_key("maicabcdefghjkmnpqrstvwxyz234").as_deref(), Some(key));
        // 読み間違えやすい文字（I・L・O・U・0・1）は、番号には無い
        for odd in ["", "MAIC-", "MAIC-ABCDE-FGHJK-MNPQR-STVWX-YZ23", "MAIC-ABCDE-FGHJK-MNPQR-STVWX-YZ2340", "MAIC-ABCDE-FGHJK-MNPQR-STVWX-YZ23O", "XXXX-ABCDE-FGHJK-MNPQR-STVWX-YZ234"] {
            assert_eq!(normalize_key(odd), None, "{odd}");
        }
    }

    #[test]
    fn features_depend_on_the_plan_only_when_enforced() {
        let (signing, key) = signer();
        let dir = temp("plans");
        // 出し分けをしない設定：ライセンスが無くても、全部使える
        let open = Licensing::with(&dir, DEVICE, "", vec![key.clone()], false, false);
        assert!(open.allows(Feature::Agents) && open.allows(Feature::Team));
        assert_eq!(open.entitlement().status, "none");

        // 出し分けをする設定：無料では、エージェント・遠隔操作・サーバー・チームが使えない
        let strict = Licensing::with(&dir, DEVICE, "https://license.example.com", vec![key.clone()], true, false);
        for feature in [Feature::Agents, Feature::Remote, Feature::Server, Feature::Team] {
            assert_eq!(strict.require(feature).unwrap_err(), ERR_PLAN);
        }
        // 開発者向け：チーム以外は、使える
        strict.accept(&token(&signing, claims(&key.kid, DEVICE, "dev", 1, FAR))).unwrap();
        assert!(strict.allows(Feature::Agents) && strict.allows(Feature::Remote) && strict.allows(Feature::Server) && !strict.allows(Feature::Team));
        assert!(strict.token().is_some());
        // チーム：全部使える。人数が分かる
        let team = strict.accept(&token(&signing, claims(&key.kid, DEVICE, "team", 8, FAR))).unwrap();
        assert_eq!((team.plan, team.seats, team.status), (Plan::Team, 8, "active"));
        assert!(strict.allows(Feature::Team));
        // 札は、保存されて、開き直しても使える。番号は、状態には出ない
        let again = Licensing::with(&dir, DEVICE, "https://license.example.com", vec![key.clone()], true, false);
        assert!(again.allows(Feature::Team));
        let status = again.status();
        assert_eq!((status["plan"].as_str(), status["hasKey"].as_bool(), status["keyLast4"].is_null()), (Some("team"), Some(false), true));
        // ほかの端末のフォルダに写しても、使えない
        let copied = Licensing::with(&dir, "another-device-0000", "https://license.example.com", vec![key], true, false);
        assert_eq!(copied.entitlement().status, "expired");
        assert!(!copied.allows(Feature::Agents) && copied.token().is_none());
        // おかしな札は、受け取らない（前の札が、そのまま残る）
        assert!(again.accept("x.y").is_err());
        assert!(again.allows(Feature::Team));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_expired_token_falls_back_to_free_and_the_clock_cannot_be_turned_back() {
        let (signing, key) = signer();
        let dir = temp("expiry");
        let licensing = Licensing::with(&dir, DEVICE, "https://license.example.com", vec![key.clone()], true, false);
        // もう期限の切れた札は、受け取らない
        assert_eq!(licensing.accept(&token(&signing, claims(&key.kid, DEVICE, "dev", 1, 1000))).unwrap_err(), ERR_EXPIRED);
        // 有効な札でも、「前に見た時刻」が期限より後なら（時計を戻した）、切れているとみなす
        let exp = now() + 3600;
        licensing.accept(&token(&signing, claims(&key.kid, DEVICE, "dev", 1, exp))).unwrap();
        assert!(licensing.allows(Feature::Agents));
        licensing.saved.lock().unwrap().seen_at = exp + 10;
        assert_eq!(licensing.entitlement().status, "expired");
        assert!(!licensing.allows(Feature::Agents));
        // 期限が切れても、ファイルは消さない（札は残っていて、取り直せば、また使える）
        assert!(dir.join("license.json").is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_https_addresses_are_used_and_opened() {
        assert!(valid_base("https://license.example.com"));
        assert!(valid_base("http://127.0.0.1:8788") && valid_base("http://localhost:8788"));
        for odd in ["", "http://license.example.com", "ftp://x", "https://", "https://user@evil.example", "javascript:alert(1)", "file:///etc/passwd"] {
            assert!(!valid_base(odd), "{odd}");
        }
        assert!(openable("https://pay.example.com/checkout?_ptxn=txn_1"));
        assert!(!openable("https://pay.example.com/ x") && !openable("http://pay.example.com/") && !openable("https://a\nb"));
        let dir = temp("unconfigured");
        let (_, key) = signer();
        // 宛先か、公開鍵が無ければ、「設定されていない」（通信は、しない）
        assert!(!Licensing::with(&dir, DEVICE, "", vec![key.clone()], true, false).configured());
        assert!(!Licensing::with(&dir, DEVICE, "https://license.example.com", vec![], true, false).configured());
        assert!(Licensing::with(&dir, DEVICE, "https://license.example.com", vec![key], true, false).configured());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 手元に立てた、にせのライセンスのサーバー。届いた要求（道と本文）を覚えて、決まった返事を返す
    async fn fake_server(replies: Vec<(u16, Value)>) -> (String, std::sync::Arc<Mutex<Vec<(String, Value)>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            for (status, reply) in replies {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                // ヘッダーと、本文の全部が届くまで読む
                let (path, body) = loop {
                    let n = socket.read(&mut chunk).await.unwrap_or(0);
                    buffer.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buffer).to_string();
                    if let Some((head, body)) = text.split_once("\r\n\r\n") {
                        let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                        if body.len() >= length || n == 0 {
                            break (head.split_whitespace().nth(1).unwrap_or("").to_string(), body.to_string());
                        }
                    }
                    if n == 0 {
                        break (String::new(), String::new());
                    }
                };
                log.lock().unwrap().push((path, serde_json::from_str(&body).unwrap_or(Value::Null)));
                let text = reply.to_string();
                let response = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len());
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        (url, seen)
    }

    const KEY: &str = "MAIC-ABCDE-FGHJK-MNPQR-STVWX-YZ234";

    #[tokio::test]
    async fn activating_sends_only_the_key_and_the_device_and_keeps_the_key_out_of_the_status() {
        let (signing, key) = signer();
        let dir = temp("activate");
        let good = token(&signing, claims(&key.kid, DEVICE, "dev", 1, FAR));
        let (url, seen) = fake_server(vec![(200, json!({ "token": good })), (409, json!({ "error": "too_many_devices" }))]).await;
        let licensing = Licensing::with(&dir, DEVICE, &url, vec![key], true, false);
        // 形の違う番号は、送らない
        assert_eq!(licensing.activate("hello").await.unwrap_err(), ERR_BAD_KEY);
        let entitlement = licensing.activate(&KEY.to_lowercase()).await.unwrap();
        assert_eq!(entitlement.plan, Plan::Dev);
        // 送ったのは、番号と、端末の識別子だけ
        assert_eq!(seen.lock().unwrap()[0], ("/v1/activate".to_string(), json!({ "licenseKey": KEY, "device": DEVICE })));
        // 状態には、末尾4文字だけ。保存したファイル（license.json）に、番号は入っていない
        let status = licensing.status();
        assert_eq!((status["keyLast4"].as_str(), status["hasKey"].as_bool()), (Some("Z234"), Some(true)));
        assert!(!status.to_string().contains("ABCDE"));
        assert!(!std::fs::read_to_string(dir.join("license.json")).unwrap().contains("ABCDE"));
        // サーバーが断った理由は、種類だけが返る。前の札は、そのまま
        assert_eq!(licensing.activate(KEY).await.unwrap_err(), "license_too_many_devices");
        assert!(licensing.allows(Feature::Agents));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_refresh_that_cannot_reach_the_server_keeps_the_token_but_a_stopped_license_drops_it() {
        let (signing, key) = signer();
        let dir = temp("refresh");
        let good = token(&signing, claims(&key.kid, DEVICE, "dev", 1, FAR));
        let newer = token(&signing, claims(&key.kid, DEVICE, "team", 3, FAR));
        let (url, seen) = fake_server(vec![(200, json!({ "token": good })), (200, json!({ "token": newer })), (500, json!({ "error": "internal" })), (404, json!({ "error": "not_found" }))]).await;
        let licensing = Licensing::with(&dir, DEVICE, &url, vec![key.clone()], true, false);
        licensing.activate(KEY).await.unwrap();
        // 取り直すと、新しい札になる（プランが変わっていれば、それに従う）
        assert_eq!(licensing.refresh().await.unwrap().plan, Plan::Team);
        assert_eq!(seen.lock().unwrap()[1], ("/v1/refresh".to_string(), json!({ "licenseKey": KEY, "device": DEVICE })));
        // 確かめたばかりなら、取り直さない
        licensing.refresh_if_due().await;
        assert_eq!(seen.lock().unwrap().len(), 2);
        // サーバーの不調：いまの札を、期限まで使い続ける（オフラインの猶予）
        assert_eq!(licensing.refresh().await.unwrap_err(), "license_internal");
        assert!(licensing.allows(Feature::Team));
        // 「もう無い・止まっている」：札を捨てる。番号は、残す（契約し直したあと、取り直せるように）
        assert_eq!(licensing.refresh().await.unwrap_err(), "license_not_found");
        assert!(!licensing.allows(Feature::Agents));
        assert_eq!(licensing.status()["hasKey"], json!(true));
        // つながらないとき（サーバーが無い）も、札は消さない
        let offline_dir = temp("refresh-offline");
        let offline = Licensing::with(&offline_dir, DEVICE, "http://127.0.0.1:9", vec![key], true, false);
        offline.accept(&good).unwrap();
        offline.set_key(KEY).unwrap();
        assert_eq!(offline.refresh().await.unwrap_err(), ERR_NETWORK);
        assert!(offline.allows(Feature::Agents));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn buying_keeps_a_claim_secret_here_and_trades_it_for_the_key_once() {
        let (signing, key) = signer();
        let dir = temp("checkout");
        let good = token(&signing, claims(&key.kid, DEVICE, "team", 4, FAR));
        let (url, seen) = fake_server(vec![
            (200, json!({ "url": "https://pay.example.com/checkout?_ptxn=txn_1" })),
            (404, json!({ "error": "pending" })),
            (200, json!({ "licenseKey": KEY })),
            (200, json!({ "token": good })),
            (200, json!({ "url": "javascript:alert(1)" })),
        ])
        .await;
        let licensing = Licensing::with(&dir, DEVICE, &url, vec![key], true, false);
        assert_eq!(licensing.checkout(Plan::Free, 1, None).await.unwrap_err(), ERR_BAD_INPUT);
        assert_eq!(licensing.checkout(Plan::Team, 501, None).await.unwrap_err(), ERR_BAD_INPUT);
        assert_eq!(licensing.claim().await.unwrap_err(), ERR_NO_LICENSE);

        let page = licensing.checkout(Plan::Team, 4, Some(" me@example.com ")).await.unwrap();
        assert_eq!(page, "https://pay.example.com/checkout?_ptxn=txn_1");
        // 送ったのは、プラン・人数・合い言葉のハッシュ・メールアドレスだけ（合い言葉そのものは、送らない）
        let sent = seen.lock().unwrap()[0].1.clone();
        let secret = licensing.saved.lock().unwrap().claim_secret.clone().unwrap();
        assert_eq!(sent, json!({ "plan": "team", "seats": 4, "claim": hex(&Sha256::digest(secret.as_bytes())), "email": "me@example.com" }));
        assert_eq!(licensing.status()["pendingCheckout"], json!(true));
        // まだ支払いが済んでいない
        assert_eq!(licensing.claim().await.unwrap(), None);
        // 済んだ：番号を受け取って、そのまま登録する
        let entitlement = licensing.claim().await.unwrap().unwrap();
        assert_eq!((entitlement.plan, entitlement.seats), (Plan::Team, 4));
        assert_eq!(seen.lock().unwrap()[2], ("/v1/claim".to_string(), json!({ "claimSecret": secret })));
        assert_eq!(licensing.status()["pendingCheckout"], json!(false));
        assert_eq!(licensing.status()["keyLast4"], json!("Z234"));
        // 開けない形の URL が返ってきたら、使わない
        assert_eq!(licensing.portal().await.unwrap_err(), ERR_BAD_TOKEN);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 手元で動かしたライセンスのサーバー（`node cloud/dev-server.mjs`。AWS に置くものと、同じ決まりの本体）と、実際につないで確かめる。
    /// 自動テストでは動かさない。使い方： node cloud/dev-server.mjs を動かしてから、
    ///   cargo test -p maic-core interop_with_the_dev_license_server -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn interop_with_the_dev_license_server() {
        let url = std::env::var("MAIC_DEV_CLOUD").unwrap_or_else(|_| "http://127.0.0.1:8788".to_string());
        let http = reqwest::Client::new();
        let info: Value = http.get(format!("{url}/")).send().await.expect("手元のサーバーが動いていること").json().await.unwrap();
        let keys = parse_keys(&json!([{ "kid": info["kid"], "key": info["publicKey"] }]).to_string());
        assert_eq!(keys.len(), 1, "サーバーの公開鍵を、読めること");
        let dir = temp("interop");
        // 端末の識別子と、メールアドレスは、動かすたびに変える（試用は、1回きりのため）
        let unique = hex(&Sha256::digest(random_secret().unwrap().as_bytes())[..16]);
        let licensing = Licensing::with(&dir, &unique, &url, keys, true, false);
        assert!(licensing.configured());
        assert!(licensing.plans().await.unwrap()["plans"].is_array());

        // 試用：番号を受け取って、登録して、札を確かめるところまで
        let trial = licensing.trial(&format!("{unique}@example.com")).await.unwrap();
        assert_eq!((trial.plan, trial.trial, trial.status), (Plan::Dev, true, "active"));
        assert!(licensing.allows(Feature::Agents) && !licensing.allows(Feature::Team));
        assert_eq!(licensing.trial(&format!("{unique}@example.com")).await.unwrap_err(), "license_trial_used");
        // 取り直し
        assert_eq!(licensing.refresh().await.unwrap().plan, Plan::Dev);
        assert!(licensing.token().is_some());
        // 登録を外す
        licensing.deactivate().await.unwrap();
        assert_eq!(licensing.entitlement().plan, Plan::Free);

        // 購入（疑似の支払い）：申し込む → まだ → 支払う → 番号を受け取って、登録
        let page = licensing.checkout(Plan::Team, 3, None).await.unwrap();
        assert_eq!(licensing.claim().await.unwrap(), None);
        assert!(http.post(&page).send().await.unwrap().status().is_success());
        let bought = licensing.claim().await.unwrap().expect("支払いのあとは、受け取れること");
        assert_eq!((bought.plan, bought.seats, bought.trial), (Plan::Team, 3, false));
        assert!(licensing.allows(Feature::Team));
        // 契約の管理のページ
        assert!(openable(&licensing.portal().await.unwrap()));
        // ほかの端末では、この札は使えない。番号は、保存したファイル（license.json）には無い
        let token = licensing.token().unwrap();
        assert_eq!(verify(&token, &licensing.keys, "another-device-0000", now()).unwrap_err(), ERR_WRONG_DEVICE);
        assert!(!std::fs::read_to_string(dir.join("license.json")).unwrap().contains("MAIC-"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn removing_the_license_from_this_device_clears_the_key_and_the_token() {
        let (signing, key) = signer();
        let dir = temp("deactivate");
        let good = token(&signing, claims(&key.kid, DEVICE, "dev", 1, FAR));
        let (url, seen) = fake_server(vec![(200, json!({ "token": good })), (200, json!({}))]).await;
        let licensing = Licensing::with(&dir, DEVICE, &url, vec![key], true, false);
        licensing.activate(KEY).await.unwrap();
        licensing.deactivate().await.unwrap();
        assert_eq!(seen.lock().unwrap()[1].0, "/v1/deactivate");
        let status = licensing.status();
        assert_eq!((status["plan"].as_str(), status["hasKey"].as_bool(), status["status"].as_str()), (Some("free"), Some(false), Some("none")));
        assert!(!dir.join("license.secret").exists());
        // 設定されていないときは、通信をせずに、そう返す
        let unconfigured = Licensing::with(&dir, DEVICE, "", vec![], true, false);
        assert_eq!(unconfigured.activate(KEY).await.unwrap_err(), ERR_NOT_CONFIGURED);
        assert_eq!(unconfigured.plans().await.unwrap_err(), ERR_NOT_CONFIGURED);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
