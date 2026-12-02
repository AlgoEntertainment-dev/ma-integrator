//! 端末の組み合わせ：どの端末（PC の画面・スマホ）が、このエンジンにつないでよいか。
//!
//! - 組み合わせは、エンジンの側で「受け付け」を開いたときだけ、できる。開いているあいだだけ使える合い言葉（1回きり・時間切れあり）を、
//!   QR コード（または、画面に出した文字）で、端末に渡す
//! - 合い言葉を間違えた回数が上限に達したら、受け付けを閉じる（総当たりを防ぐ）
//! - 組み合わせた端末は、公開鍵で見分ける。端末ごとに、取り消せる

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::noise::{decode_key, encode_key, fingerprint};

pub const ERR_NOT_OPEN: &str = "pairing_not_open";
pub const ERR_BAD_TOKEN: &str = "pairing_bad_token";
pub const ERR_TOO_MANY: &str = "pairing_too_many_devices";
pub const ERR_BAD_CODE: &str = "pairing_bad_code";

/// 組み合わせておける端末の数の上限
pub const MAX_DEVICES: usize = 32;
/// 合い言葉を間違えてよい回数。これに達したら、受け付けを閉じる
pub const MAX_FAILURES: u32 = 5;
/// 受け付けを開いておく時間の、既定
pub const PAIRING_TTL: Duration = Duration::from_secs(10 * 60);

/// 組み合わせた端末
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// 公開鍵から作った、短い名前（秘密ではない）
    pub id: String,
    /// 利用者が付けた、端末の名前
    pub name: String,
    pub public_key: String,
    /// 端末の種類（ios・android・windows・macos・linux）
    pub platform: String,
    pub added_at: u64,
    pub last_seen_at: u64,
    /// チームで動かすエンジンでの、メンバーの ID（1人で使うときは、無い）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// 名前を、表示してよい形にする（制御文字を除き、長さを切る）
pub fn tidy_name(name: &str, max: usize) -> String {
    let cleaned: String = name.chars().filter(|c| !c.is_control()).collect();
    let trimmed = cleaned.trim();
    trimmed.chars().take(max).collect()
}

/// 組み合わせた端末の一覧（ファイルに保存する。公開鍵だけが入り、秘密は入らない）
pub struct Devices {
    path: Option<PathBuf>,
    list: Mutex<Vec<Device>>,
}

impl Devices {
    pub fn load(path: PathBuf) -> Devices {
        let list = std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        Devices { path: Some(path), list: Mutex::new(list) }
    }

    pub fn in_memory() -> Devices {
        Devices { path: None, list: Mutex::new(Vec::new()) }
    }

    fn save(&self, list: &[Device]) {
        if let Some(path) = &self.path {
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(bytes) = serde_json::to_vec_pretty(list) {
                let _ = std::fs::write(path, bytes);
            }
        }
    }

    pub fn list(&self) -> Vec<Device> {
        self.list.lock().unwrap().clone()
    }

    pub fn find(&self, id: &str) -> Option<Device> {
        self.list.lock().unwrap().iter().find(|d| d.id == id).cloned()
    }

    /// その公開鍵の端末が、組み合わせ済みか
    pub fn find_by_key(&self, public: &[u8; 32]) -> Option<Device> {
        let key = encode_key(public);
        self.list.lock().unwrap().iter().find(|d| d.public_key == key).cloned()
    }

    /// 端末を足す。もう組み合わせ済みなら、名前だけを新しくする
    pub fn add(&self, public: &[u8; 32], name: &str, platform: &str, member: Option<String>) -> Result<Device, String> {
        let mut list = self.list.lock().unwrap();
        let key = encode_key(public);
        let name = tidy_name(name, 60);
        let name = if name.is_empty() { "名前のない端末".to_string() } else { name };
        let platform = tidy_name(platform, 20);
        if let Some(existing) = list.iter_mut().find(|d| d.public_key == key) {
            existing.name = name;
            existing.platform = platform;
            existing.last_seen_at = now();
            if member.is_some() {
                existing.member = member;
            }
            let device = existing.clone();
            self.save(&list);
            return Ok(device);
        }
        if list.len() >= MAX_DEVICES {
            return Err(ERR_TOO_MANY.into());
        }
        let device = Device { id: fingerprint(public), name, public_key: key, platform, added_at: now(), last_seen_at: now(), member };
        list.push(device.clone());
        self.save(&list);
        Ok(device)
    }

    /// 端末を取り消す。あったら true
    pub fn remove(&self, id: &str) -> bool {
        let mut list = self.list.lock().unwrap();
        let before = list.len();
        list.retain(|d| d.id != id);
        let removed = list.len() != before;
        if removed {
            self.save(&list);
        }
        removed
    }

    /// そのメンバーの端末を、全部取り消す。取り消した端末の ID を返す
    pub fn remove_member(&self, member: &str) -> Vec<String> {
        let mut list = self.list.lock().unwrap();
        let removed: Vec<String> = list.iter().filter(|d| d.member.as_deref() == Some(member)).map(|d| d.id.clone()).collect();
        if !removed.is_empty() {
            list.retain(|d| d.member.as_deref() != Some(member));
            self.save(&list);
        }
        removed
    }

    /// つないできた時刻を、控える
    pub fn touch(&self, id: &str) {
        let mut list = self.list.lock().unwrap();
        if let Some(device) = list.iter_mut().find(|d| d.id == id) {
            device.last_seen_at = now();
            self.save(&list);
        }
    }
}

// ---- 組み合わせの受け付け ----

struct Open {
    token: String,
    expires: Instant,
    failures: u32,
    member: Option<String>,
}

/// 組み合わせの受け付け。開いているのは、いちどに1つだけ
#[derive(Default)]
pub struct Pairing {
    open: Mutex<Option<Open>>,
}

/// 合い言葉に使う文字（読み間違えやすい文字は、入れない）
const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";
const TOKEN_LEN: usize = 24;

fn new_token() -> Result<String, String> {
    let mut out = String::with_capacity(TOKEN_LEN);
    let mut buffer = [0u8; 64];
    // かたよりが出ないように、範囲の外の値は捨てて、取り直す
    let limit = (256 / ALPHABET.len() * ALPHABET.len()) as u8;
    while out.len() < TOKEN_LEN {
        getrandom::fill(&mut buffer).map_err(|_| "random_failed".to_string())?;
        for byte in buffer {
            if byte < limit && out.len() < TOKEN_LEN {
                out.push(ALPHABET[byte as usize % ALPHABET.len()] as char);
            }
        }
    }
    Ok(out)
}

/// 長さによらず、同じ時間で比べる（比べる時間から、合い言葉を推し量られないように）
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        diff |= (*a.get(i).unwrap_or(&0) ^ *b.get(i).unwrap_or(&0)) as usize;
    }
    diff == 0
}

impl Pairing {
    /// 受け付けを開く。前に開いていたものは、閉じる。返すのは、合い言葉。
    /// `member` は、その合い言葉で組み合わせた端末を、どのメンバーのものにするか（チームでの招待）
    pub fn open(&self, ttl: Duration, member: Option<String>) -> Result<String, String> {
        let token = new_token()?;
        *self.open.lock().unwrap() = Some(Open { token: token.clone(), expires: Instant::now() + ttl, failures: 0, member });
        Ok(token)
    }

    pub fn close(&self) {
        *self.open.lock().unwrap() = None;
    }

    pub fn is_open(&self) -> bool {
        let mut open = self.open.lock().unwrap();
        if open.as_ref().is_some_and(|o| Instant::now() >= o.expires) {
            *open = None;
        }
        open.is_some()
    }

    /// 合い言葉を確かめる。合っていたら、受け付けを閉じて（1回きり）、招待先のメンバーを返す。
    /// 間違いが続いたら、受け付けを閉じる
    pub fn redeem(&self, token: &str) -> Result<Option<String>, String> {
        let mut open = self.open.lock().unwrap();
        let Some(current) = open.as_mut() else {
            return Err(ERR_NOT_OPEN.into());
        };
        if Instant::now() >= current.expires {
            *open = None;
            return Err(ERR_NOT_OPEN.into());
        }
        if same(&current.token, token.trim()) {
            let member = current.member.clone();
            *open = None;
            return Ok(member);
        }
        current.failures += 1;
        if current.failures >= MAX_FAILURES {
            *open = None;
        }
        Err(ERR_BAD_TOKEN.into())
    }
}

// ---- 端末に渡す、組み合わせの情報（QR コードの中身） ----

const CODE_PREFIX: &str = "maic1:";

/// 端末に渡す、組み合わせの情報。秘密は、合い言葉（1回きり）だけ
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PairingCode {
    /// 版
    pub v: u8,
    /// エンジンの公開鍵
    pub k: String,
    /// エンジンの名前（端末の画面に出す）
    pub n: String,
    /// 直接つなぐ宛先（社内ネットワーク・VPN）。無ければ、空
    #[serde(default)]
    pub d: Vec<String>,
    /// 中継のサーバーの宛先。使わなければ、無い
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r: Option<String>,
    /// 合い言葉
    pub t: String,
}

fn valid_address(url: &str) -> bool {
    (url.starts_with("ws://") || url.starts_with("wss://")) && url.len() <= 300 && !url.chars().any(|c| c.is_control() || c.is_whitespace())
}

impl PairingCode {
    pub fn new(engine_public: &[u8; 32], name: &str, direct: Vec<String>, relay: Option<String>, token: String) -> PairingCode {
        PairingCode { v: 1, k: encode_key(engine_public), n: tidy_name(name, 60), d: direct, r: relay, t: token }
    }

    /// QR コードに入れる文字列にする
    pub fn encode(&self) -> String {
        format!("{CODE_PREFIX}{}", URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).unwrap_or_default()))
    }

    /// 読み取った文字列を、確かめながら戻す
    pub fn decode(text: &str) -> Result<PairingCode, String> {
        let body = text.trim().strip_prefix(CODE_PREFIX).ok_or(ERR_BAD_CODE)?;
        if body.len() > 4096 {
            return Err(ERR_BAD_CODE.into());
        }
        let bytes = URL_SAFE_NO_PAD.decode(body).map_err(|_| ERR_BAD_CODE)?;
        let code: PairingCode = serde_json::from_slice(&bytes).map_err(|_| ERR_BAD_CODE)?;
        let ok = code.v == 1
            && decode_key(&code.k).is_ok()
            && code.t.len() == TOKEN_LEN
            && code.t.bytes().all(|b| ALPHABET.contains(&b))
            && code.d.len() <= 8
            && code.d.iter().all(|a| valid_address(a))
            // 中継は、暗号化された通り道（wss）だけ
            && code.r.as_deref().is_none_or(|r| r.starts_with("wss://") && valid_address(r))
            && (!code.d.is_empty() || code.r.is_some());
        if !ok {
            return Err(ERR_BAD_CODE.into());
        }
        Ok(PairingCode { n: tidy_name(&code.n, 60), ..code })
    }

    pub fn engine_key(&self) -> Result<[u8; 32], String> {
        decode_key(&self.k).map_err(|_| ERR_BAD_CODE.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::noise::Keypair;

    #[test]
    fn pairing_is_only_possible_while_open_and_the_code_works_once() {
        let pairing = Pairing::default();
        assert_eq!(pairing.redeem("ANYTHING").unwrap_err(), ERR_NOT_OPEN);
        let token = pairing.open(PAIRING_TTL, None).unwrap();
        assert_eq!(token.len(), TOKEN_LEN);
        assert!(pairing.is_open());
        assert_eq!(pairing.redeem(&token).unwrap(), None);
        // 同じ合い言葉は、2回は使えない
        assert_eq!(pairing.redeem(&token).unwrap_err(), ERR_NOT_OPEN);
        // 時間切れ
        let token = pairing.open(Duration::from_millis(0), None).unwrap();
        assert_eq!(pairing.redeem(&token).unwrap_err(), ERR_NOT_OPEN);
        assert!(!pairing.is_open());
        // 招待：合い言葉に、メンバーが結び付いている
        let token = pairing.open(PAIRING_TTL, Some("m1".into())).unwrap();
        assert_eq!(pairing.redeem(&token).unwrap(), Some("m1".into()));
    }

    #[test]
    fn guessing_the_code_closes_pairing_after_a_few_tries() {
        let pairing = Pairing::default();
        let token = pairing.open(PAIRING_TTL, None).unwrap();
        for _ in 0..MAX_FAILURES - 1 {
            assert_eq!(pairing.redeem("WRONGWRONGWRONGWRONGWRON").unwrap_err(), ERR_BAD_TOKEN);
        }
        assert!(pairing.is_open());
        assert_eq!(pairing.redeem("").unwrap_err(), ERR_BAD_TOKEN);
        // 上限に達したので、正しい合い言葉でも、もう通らない
        assert_eq!(pairing.redeem(&token).unwrap_err(), ERR_NOT_OPEN);
        // 合い言葉は、毎回違う
        let a = pairing.open(PAIRING_TTL, None).unwrap();
        let b = pairing.open(PAIRING_TTL, None).unwrap();
        assert_ne!(a, b);
        assert!(same("abc", "abc") && !same("abc", "abd") && !same("abc", "abcd") && !same("", "a"));
    }

    #[test]
    fn devices_are_remembered_by_public_key_and_can_be_revoked_one_by_one() {
        let dir = std::env::temp_dir().join(format!("maic-link-test-{}-devices", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _cleanup = crate::RemoveOnDrop(dir.clone());
        let path = dir.join("devices.json");
        let devices = Devices::load(path.clone());
        let phone = Keypair::generate().unwrap();
        let laptop = Keypair::generate().unwrap();
        let added = devices.add(&phone.public, "  わたしの\u{7}スマホ  ", "ios", None).unwrap();
        assert_eq!(added.name, "わたしのスマホ");
        assert_eq!(added.id, fingerprint(&phone.public));
        devices.add(&laptop.public, "", "windows", Some("m1".into())).unwrap();
        // 同じ端末を、もう一度組み合わせても、増えない（名前だけ新しくなる）
        devices.add(&phone.public, "新しい名前", "ios", None).unwrap();
        assert_eq!(devices.list().len(), 2);
        assert_eq!(devices.find_by_key(&phone.public).unwrap().name, "新しい名前");
        // 保存されていて、読み直せる。秘密鍵は、どこにも入っていない
        let reloaded = Devices::load(path.clone());
        assert_eq!(reloaded.list(), devices.list());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains(&URL_SAFE_NO_PAD.encode(phone.private)));
        // 端末ごとに、取り消せる
        assert!(devices.remove(&added.id));
        assert!(!devices.remove(&added.id));
        assert!(devices.find_by_key(&phone.public).is_none());
        assert!(devices.find_by_key(&laptop.public).is_some());
        assert_eq!(devices.remove_member("m1"), vec![fingerprint(&laptop.public)]);
        assert!(devices.list().is_empty());
    }

    #[test]
    fn there_is_a_limit_on_the_number_of_devices() {
        let devices = Devices::in_memory();
        for _ in 0..MAX_DEVICES {
            devices.add(&Keypair::generate().unwrap().public, "d", "android", None).unwrap();
        }
        assert_eq!(devices.add(&Keypair::generate().unwrap().public, "d", "android", None).unwrap_err(), ERR_TOO_MANY);
    }

    #[test]
    fn the_pairing_code_round_trips_and_odd_codes_are_refused() {
        let engine = Keypair::generate().unwrap();
        let token = Pairing::default().open(PAIRING_TTL, None).unwrap();
        let code = PairingCode::new(&engine.public, "自宅のサーバー", vec!["ws://192.168.1.10:8787".into()], Some("wss://relay.example.com/link".into()), token.clone());
        let text = code.encode();
        assert!(text.starts_with("maic1:"));
        let decoded = PairingCode::decode(&format!("  {text}\n")).unwrap();
        assert_eq!(decoded, code);
        assert_eq!(decoded.engine_key().unwrap(), engine.public);
        let with = |edit: &dyn Fn(&mut PairingCode)| {
            let mut changed = code.clone();
            edit(&mut changed);
            PairingCode::decode(&changed.encode())
        };
        // 版が違う、鍵の形が違う、合い言葉の形が違う、宛先が無い、宛先の形が違う、中継が暗号化されていない
        assert!(with(&|c| c.v = 2).is_err());
        assert!(with(&|c| c.k = "short".into()).is_err());
        assert!(with(&|c| c.t = "x".into()).is_err());
        assert!(with(&|c| {
            c.d.clear();
            c.r = None;
        })
        .is_err());
        assert!(with(&|c| c.d = vec!["http://example.com".into()]).is_err());
        assert!(with(&|c| c.r = Some("ws://relay.example.com".into())).is_err());
        assert!(PairingCode::decode("maic1:not-base64!!").is_err());
        assert!(PairingCode::decode("https://example.com/").is_err());
        assert!(PairingCode::decode(&format!("maic1:{}", "A".repeat(5000))).is_err());
    }
}

// ---- QR コード ----

/// 組み合わせの文字列を、QR コードの絵（SVG）にする（デスクトップの画面に出す）
pub fn qr_svg(code: &str) -> Result<String, String> {
    let qr = qrcode::QrCode::new(code.as_bytes()).map_err(|_| ERR_BAD_CODE.to_string())?;
    Ok(qr.render::<qrcode::render::svg::Color>().min_dimensions(240, 240).quiet_zone(true).build())
}

/// 組み合わせの文字列を、端末（ターミナル）に出せる QR コードにする（サーバー版が使う）
pub fn qr_text(code: &str) -> Result<String, String> {
    let qr = qrcode::QrCode::new(code.as_bytes()).map_err(|_| ERR_BAD_CODE.to_string())?;
    Ok(qr.render::<qrcode::render::unicode::Dense1x2>().quiet_zone(true).build())
}

#[cfg(test)]
mod qr_tests {
    use super::*;

    #[test]
    fn the_pairing_code_can_be_shown_as_a_qr_code() {
        let code = PairingCode::new(&[7u8; 32], "PC", vec!["ws://192.168.1.10:8787".into()], None, "ABCDEFGHJKMNPQRSTVWXYZ23".into()).encode();
        let svg = qr_svg(&code).unwrap();
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
        // 絵の中に、スクリプトや外部の読み込みは無い
        assert!(!svg.contains("<script") && !svg.contains("href"));
        assert!(qr_text(&code).unwrap().lines().count() > 10);
    }
}
