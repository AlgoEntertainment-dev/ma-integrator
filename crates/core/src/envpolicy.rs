//! 子プロセス（エージェント・テストのコマンド・開くときの台本・MCP のサーバー）に渡す、この PC の環境変数の決まり。
//!
//! 扱うのは名前だけ。値は、画面に出さず、保存もしない（ここでは読まない）。
//! - 外せないもの（各 AI の会社の鍵とログインを切り替える名前・このアプリの鍵・外のセッションの名前）は、いつも渡さない。人が「渡す」に戻すこともできない
//! - 既定で渡さないもの：秘密らしい名前（KEY・TOKEN・SECRET など）と、個人の情報らしい名前（EMAIL・MAIL・PHONE など）
//! - 人が決めるもの：名前を足して「渡さない」にする（秘密らしくない名前に入った鍵のため）。既定で渡さないものを「渡す」に戻す

use std::path::Path;
use std::sync::RwLock;

use serde::{Deserialize, Serialize};

use crate::agents::{host_session_names, secret_like_name, server_secret_names, STRIPPED_ENV};

/// 人が決めた「渡さない」と「渡す」の名前
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EnvPolicy {
    /// 足して「渡さない」にした名前
    pub block: Vec<String>,
    /// 既定で渡さないものを、「渡す」に戻した名前
    pub allow: Vec<String>,
}

pub const ERR_BAD_NAME: &str = "env_bad_name";
/// 外せない名前（各 AI の会社の鍵とログイン・このアプリの鍵）は、「渡す」に戻せない
pub const ERR_LOCKED: &str = "env_locked_name";
const FILE: &str = "env-policy.json";
const MAX_NAMES: usize = 200;

static CURRENT: RwLock<EnvPolicy> = RwLock::new(EnvPolicy { block: Vec::new(), allow: Vec::new() });

/// いま使っている決まり
pub fn current() -> EnvPolicy {
    CURRENT.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// 決まりを入れ替える（読み込んだとき・人が変えたとき）
pub fn install(policy: EnvPolicy) {
    *CURRENT.write().unwrap_or_else(|e| e.into_inner()) = policy;
}

/// 保存してある決まりを読む（無い・壊れているときは、空）
pub fn load(data_root: &Path) -> EnvPolicy {
    std::fs::read(data_root.join(FILE)).ok().and_then(|bytes| serde_json::from_slice::<EnvPolicy>(&bytes).ok()).and_then(|p| p.checked().ok()).unwrap_or_default()
}

pub fn save(data_root: &Path, policy: &EnvPolicy) -> Result<(), String> {
    std::fs::create_dir_all(data_root).map_err(|e| format!("storage: {e}"))?;
    std::fs::write(data_root.join(FILE), serde_json::to_vec_pretty(policy).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))
}

/// 環境変数の名前として、受け付ける形か（空・長すぎる・= や空白や制御文字を含む、を断る）
pub fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 128 && !name.contains('=') && !name.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// 個人の情報らしい名前か（メールアドレス・電話番号）。ツールの動きには要らないので、既定で渡さない。
/// GIT_AUTHOR_EMAIL なども入る（エージェントが git commit をするときは、git の設定の名前とメールが使われる）
pub fn personal_like_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    const INSIDE: &[&str] = &["EMAIL"];
    const WORDS: &[&str] = &["MAIL", "MAILADDRESS", "PHONE", "PHONENUMBER"];
    INSIDE.iter().any(|w| upper.contains(w)) || upper.split(|c: char| !c.is_ascii_alphanumeric()).any(|part| WORDS.contains(&part))
}

/// 渡す・渡さないの理由
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// 渡す（決まりに当たらない）
    Pass,
    /// 人が「渡す」に戻した
    Allowed,
    /// 各 AI の会社の鍵・ログインを切り替える名前（外せない）
    Provider,
    /// このアプリの鍵・ライセンスの番号（外せない）
    App,
    /// Claude Code の中から起動したときの、外のセッションの名前（外せない）
    Session,
    /// 秘密らしい名前
    Secret,
    /// 個人の情報らしい名前
    Personal,
    /// 人が「渡さない」にした
    User,
}

/// 一覧の1行（名前だけ。値は入らない）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvName {
    pub name: String,
    pub passed: bool,
    pub reason: Reason,
    /// 「渡す」に戻せない
    pub locked: bool,
    /// いまの環境にある（人が「渡さない」に足した名前は、環境に無くても出す）
    pub present: bool,
}

fn has(list: &[String], name: &str) -> bool {
    list.iter().any(|n| n.eq_ignore_ascii_case(name))
}

/// 外せない名前の理由（無ければ None）。session は、いまの環境の「外のセッションの名前」
fn locked_reason(name: &str, session: &[String]) -> Option<Reason> {
    if STRIPPED_ENV.iter().any(|n| n.eq_ignore_ascii_case(name)) {
        return Some(Reason::Provider);
    }
    if !server_secret_names(std::iter::once(name.to_string())).is_empty() {
        return Some(Reason::App);
    }
    has(session, name).then_some(Reason::Session)
}

/// 1つの名前を、渡すかどうか
pub fn decide(name: &str, policy: &EnvPolicy, session: &[String]) -> EnvName {
    let row = |passed: bool, reason: Reason, locked: bool| EnvName { name: name.to_string(), passed, reason, locked, present: true };
    if let Some(reason) = locked_reason(name, session) {
        return row(false, reason, true);
    }
    if has(&policy.block, name) {
        return row(false, Reason::User, false);
    }
    if secret_like_name(name) || personal_like_name(name) {
        let reason = if secret_like_name(name) { Reason::Secret } else { Reason::Personal };
        return if has(&policy.allow, name) { row(true, Reason::Allowed, false) } else { row(false, reason, false) };
    }
    row(true, Reason::Pass, false)
}

/// いまの環境の名前（値は読まない）
fn env_names() -> Vec<String> {
    std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned()).collect()
}

/// 子プロセスの環境から外す名前（いまの環境にあるもののうち、渡さないもの）
pub fn blocked_names(policy: &EnvPolicy) -> Vec<String> {
    let names = env_names();
    let session = host_session_names(names.clone().into_iter());
    names.into_iter().filter(|name| !decide(name, policy, &session).passed).collect()
}

/// 設定に出す一覧：いまの環境の名前と、人が「渡さない」に足した名前（環境に無いものも）。名前の順
pub fn listing(policy: &EnvPolicy) -> Vec<EnvName> {
    let names = env_names();
    let session = host_session_names(names.clone().into_iter());
    let mut rows: Vec<EnvName> = names.iter().map(|name| decide(name, policy, &session)).collect();
    for name in &policy.block {
        if !has(&names, name) {
            rows.push(EnvName { present: false, ..decide(name, policy, &session) });
        }
    }
    rows.sort_by_key(|row| row.name.to_ascii_uppercase());
    rows
}

impl EnvPolicy {
    /// 形を確かめて整える：空白を除き、同じ名前（大文字・小文字の違いだけのもの）を1つにする。
    /// 両方にある名前は「渡さない」にする。外せない名前を「渡す」に戻そうとしたら、断る
    pub fn checked(self) -> Result<EnvPolicy, String> {
        let tidy = |list: Vec<String>| -> Result<Vec<String>, String> {
            let mut out: Vec<String> = Vec::new();
            for name in list.into_iter().map(|n| n.trim().to_string()).filter(|n| !n.is_empty()) {
                if !valid_name(&name) {
                    return Err(ERR_BAD_NAME.into());
                }
                if !has(&out, &name) {
                    out.push(name);
                }
            }
            if out.len() > MAX_NAMES {
                return Err(ERR_BAD_NAME.into());
            }
            Ok(out)
        };
        let block = tidy(self.block)?;
        let mut allow = tidy(self.allow)?;
        if allow.iter().any(|name| locked_reason(name, &[]).is_some()) {
            return Err(ERR_LOCKED.into());
        }
        allow.retain(|name| !has(&block, name));
        Ok(EnvPolicy { block, allow })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(block: &[&str], allow: &[&str]) -> EnvPolicy {
        EnvPolicy { block: block.iter().map(|s| s.to_string()).collect(), allow: allow.iter().map(|s| s.to_string()).collect() }
    }

    #[test]
    fn mail_and_phone_names_are_not_passed_by_default() {
        for name in ["EMAIL", "GIT_AUTHOR_EMAIL", "UserEmail", "MAIL", "NOTIFY_MAIL", "MAIL_ADDRESS", "MAILADDRESS", "PHONE", "MY_PHONE_NUMBER"] {
            assert!(personal_like_name(name), "{name}");
            let row = decide(name, &EnvPolicy::default(), &[]);
            assert!(!row.passed && row.reason == Reason::Personal && !row.locked, "{name}");
        }
        for name in ["PATH", "MAILPATH", "GMAILX", "TELEPHONY_DIR", "HOME", "USERNAME"] {
            assert!(!personal_like_name(name), "{name}");
        }
        assert_eq!(decide("PATH", &EnvPolicy::default(), &[]).reason, Reason::Pass);
    }

    #[test]
    fn a_person_can_block_a_name_and_bring_back_a_default_one_but_not_the_ai_keys() {
        let p = policy(&["HTTP_PROXY"], &["GITHUB_TOKEN", "EMAIL"]).checked().unwrap();
        // 秘密らしくない名前に入った鍵を、渡さないにできる（大文字・小文字は区別しない）
        assert_eq!(decide("http_proxy", &p, &[]).reason, Reason::User);
        assert!(!decide("HTTP_PROXY", &p, &[]).passed);
        // 既定で渡さないものを、渡すに戻せる
        assert_eq!(decide("GITHUB_TOKEN", &p, &[]), EnvName { name: "GITHUB_TOKEN".into(), passed: true, reason: Reason::Allowed, locked: false, present: true });
        assert!(decide("EMAIL", &p, &[]).passed);
        // 各 AI の会社の鍵とログインを切り替える名前・このアプリの鍵は、戻せない
        for name in ["OPENAI_API_KEY", "anthropic_api_key", "CLAUDE_CODE_OAUTH_TOKEN", "MAIC_KEY_OPENAI", "MAIC_LICENSE_KEY"] {
            assert_eq!(policy(&[], &[name]).checked().unwrap_err(), ERR_LOCKED, "{name}");
            let row = decide(name, &policy(&[], &[]), &[]);
            assert!(!row.passed && row.locked, "{name}");
        }
        // 外のセッションの名前も、外せない
        let session = vec!["CLAUDECODE".to_string()];
        assert!(decide("CLAUDECODE", &p, &session).locked);
        // 両方にあれば、渡さない
        assert_eq!(policy(&["X_ID"], &["x_id"]).checked().unwrap(), policy(&["X_ID"], &[]));
        // 形の悪い名前は、断る
        for bad in ["A=B", "A B", "A\nB"] {
            assert_eq!(policy(&[bad], &[]).checked().unwrap_err(), ERR_BAD_NAME, "{bad:?}");
        }
        // 空白は除き、同じ名前は1つにする
        assert_eq!(policy(&[" A_ID ", "a_id", ""], &[]).checked().unwrap().block, vec!["A_ID".to_string()]);
    }

    #[test]
    fn the_listing_has_names_only_and_includes_blocked_names_not_in_the_environment() {
        let p = policy(&["MAIC_TEST_NOT_IN_ENV_9F2"], &[]);
        let rows = listing(&p);
        let extra = rows.iter().find(|r| r.name == "MAIC_TEST_NOT_IN_ENV_9F2").unwrap();
        assert!(!extra.present && !extra.passed && extra.reason == Reason::User);
        // 一覧を JSON にしても、名前と決まりだけ（値の欄は無い）
        let json = serde_json::to_value(&rows[0]).unwrap();
        let mut keys: Vec<&str> = json.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, vec!["locked", "name", "passed", "present", "reason"]);
    }

    #[test]
    fn added_names_and_mail_names_are_taken_out_of_child_processes() {
        // テストだけの名前（ほかのテストと、ぶつからないもの）
        std::env::set_var("MAIC_TEST_PROXY_PASS_7Q", "1");
        std::env::set_var("MAIC_TEST_NOTIFY_EMAIL_7Q", "1");
        let default = blocked_names(&EnvPolicy::default());
        assert!(!default.iter().any(|n| n == "MAIC_TEST_PROXY_PASS_7Q"));
        assert!(default.iter().any(|n| n == "MAIC_TEST_NOTIFY_EMAIL_7Q"));
        let blocked = blocked_names(&policy(&["maic_test_proxy_pass_7q"], &["MAIC_TEST_NOTIFY_EMAIL_7Q"]));
        assert!(blocked.iter().any(|n| n == "MAIC_TEST_PROXY_PASS_7Q"));
        assert!(!blocked.iter().any(|n| n == "MAIC_TEST_NOTIFY_EMAIL_7Q"));
        // PATH は、いつも渡す
        assert!(!blocked.iter().any(|n| n.eq_ignore_ascii_case("PATH")));
        std::env::remove_var("MAIC_TEST_PROXY_PASS_7Q");
        std::env::remove_var("MAIC_TEST_NOTIFY_EMAIL_7Q");
    }

    #[test]
    fn saved_policies_are_read_back_and_broken_files_are_ignored() {
        let dir = std::env::temp_dir().join(format!("maic-envpolicy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(load(&dir), EnvPolicy::default());
        let p = policy(&["HTTP_PROXY"], &["GITHUB_TOKEN"]);
        save(&dir, &p).unwrap();
        assert_eq!(load(&dir), p);
        std::fs::write(dir.join(FILE), b"{ broken").unwrap();
        assert_eq!(load(&dir), EnvPolicy::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
