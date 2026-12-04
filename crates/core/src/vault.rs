//! 0.6.65：ログインの情報の保管と、メールで届くワンタイムのコード。
//!
//! - 持ち主が登録したサイトだけ。内蔵ブラウザの AI のタブで、そのサイトのページにいるときだけ、アプリが欄に入れて送る
//! - パスワード・メールのアプリ パスワードは、OS の安全な保存場所（Windows は資格情報マネージャー）に入れる。
//!   設定のファイル（vault.json）には、サイト・ユーザー名・名前・どの受け箱か・送り主だけを書く
//! - AI には、パスワードもコードも見せない（道具の答え・記録・画面の写しに出さない）
//! - メールは、読むだけ（IMAP の EXAMINE と BODY.PEEK。既読にしない・消さない・送らない）

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::keys::SecretStore;

pub mod imap;
pub mod mail;

const FILE: &str = "vault.json";
const MAX_LOGINS: usize = 200;
const MAX_MAILBOXES: usize = 20;

/// 保管したログイン（パスワードは入っていない）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginEntry {
    pub id: String,
    /// サイト（住所の名前。小文字・www. なし）。そのサイトと、その下の名前（accounts.example.com など）で使える
    pub site: String,
    pub username: String,
    /// 同じサイトに、いくつかあるときの名前（AI は、これで選ぶ）
    #[serde(default)]
    pub label: String,
    /// ワンタイムのコードが届く受け箱（無ければ、メールのコードは使わない）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mailbox: Option<String>,
    /// コードのメールの送り主（メールの住所か、その一部。例：noreply@zoho.com・zoho.com）
    #[serde(default)]
    pub sender: String,
}

/// メールの受け箱（IMAP。アプリ パスワードは入っていない）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mailbox {
    pub id: String,
    pub label: String,
    pub host: String,
    pub port: u16,
    pub user: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VaultView {
    pub logins: Vec<LoginEntry>,
    pub mailboxes: Vec<Mailbox>,
}

/// 足す・直すときに、画面から受け取るもの
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewLogin {
    /// あれば、そのログインを直す（パスワードが空なら、前のまま）
    pub id: Option<String>,
    pub site: String,
    pub username: String,
    pub password: String,
    pub label: String,
    pub mailbox: Option<String>,
    pub sender: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewMailbox {
    pub id: Option<String>,
    pub label: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
}

pub struct Vault {
    path: Option<PathBuf>,
    store: Arc<dyn SecretStore>,
    data: Mutex<VaultView>,
}

fn secret_login(id: &str) -> String {
    format!("vault:{id}:password")
}

fn secret_mail(id: &str) -> String {
    format!("mail:{id}:password")
}

fn new_id() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|_| "random_unavailable".to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// この PC の中の住所か（試しのページ・手元のメールの中継〈Proton Mail Bridge など〉）
pub fn local_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

/// 画面に入れたサイト（URL でも、住所の名前でも）を、住所の名前にそろえる。だめなら None
pub fn normalize_site(input: &str) -> Option<String> {
    let s = input.trim().to_ascii_lowercase();
    let s = s.strip_prefix("https://").or_else(|| s.strip_prefix("http://")).unwrap_or(&s);
    let host = s.split(['/', '?', '#']).next().unwrap_or_default();
    let host = host.rsplit('@').next().unwrap_or_default();
    let host = host.split(':').next().unwrap_or_default();
    let host = host.strip_prefix("www.").unwrap_or(host).trim_end_matches('.');
    if host.is_empty() || host.len() > 253 || !host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return None;
    }
    // 「com」のような、1つだけの名前は、広すぎるので断る（この PC の中は、試しのため許す）
    if !host.contains('.') && !local_host(host) {
        return None;
    }
    if host.split('.').any(|label| label.is_empty() || label.starts_with('-') || label.ends_with('-')) {
        return None;
    }
    Some(host.to_string())
}

/// そのページの住所の名前が、保管したサイトか、その下の名前か
pub fn site_matches(host: &str, site: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == site || host.ends_with(&format!(".{site}"))
}

fn clean(s: &str, max: usize) -> String {
    s.trim().chars().filter(|c| !c.is_control()).take(max).collect()
}

impl Vault {
    /// dir：設定のファイルを置くフォルダ（None なら、メモリの中だけ。テスト用）
    pub fn new(dir: Option<PathBuf>, store: Arc<dyn SecretStore>) -> Arc<Vault> {
        let path = dir.map(|d| d.join(FILE));
        let data = path.as_ref().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice::<VaultView>(&b).ok()).unwrap_or_default();
        Arc::new(Vault { path, store, data: Mutex::new(data) })
    }

    fn save(&self, data: &VaultView) -> Result<(), String> {
        let Some(path) = &self.path else { return Ok(()) };
        let bytes = serde_json::to_vec_pretty(data).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes).map_err(|e| format!("vault_save: {e}"))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("vault_save: {e}"))
    }

    pub fn view(&self) -> VaultView {
        self.data.lock().unwrap().clone()
    }

    pub fn is_empty(&self) -> bool {
        self.data.lock().unwrap().logins.is_empty()
    }

    /// メールのコードを使えるログインがあるか
    pub fn has_mail_codes(&self) -> bool {
        self.data.lock().unwrap().logins.iter().any(|l| l.mailbox.is_some() && !l.sender.is_empty())
    }

    pub fn add_login(&self, new: NewLogin) -> Result<VaultView, String> {
        let site = normalize_site(&new.site).ok_or("vault_bad_site")?;
        let username = clean(&new.username, 320);
        let label = clean(&new.label, 60);
        let sender = clean(&new.sender, 200).to_ascii_lowercase();
        if new.password.len() > 1000 || new.password.contains(['\r', '\n', '\0']) {
            return Err("vault_bad_password".into());
        }
        let mut data = self.data.lock().unwrap();
        if let Some(mailbox) = &new.mailbox {
            if !data.mailboxes.iter().any(|m| &m.id == mailbox) {
                return Err("vault_no_mailbox".into());
            }
            if sender.is_empty() || sender.contains(char::is_whitespace) {
                return Err("vault_no_sender".into());
            }
        }
        let existing = new.id.as_ref().and_then(|id| data.logins.iter().position(|l| &l.id == id));
        if new.id.is_some() && existing.is_none() {
            return Err("vault_not_found".into());
        }
        if existing.is_none() && new.password.is_empty() {
            return Err("vault_no_password".into());
        }
        if existing.is_none() && data.logins.len() >= MAX_LOGINS {
            return Err("vault_full".into());
        }
        // 同じサイトに同じ名前のログインが2つあると、AI が選べない
        if data.logins.iter().any(|l| Some(&l.id) != new.id.as_ref() && l.site == site && l.label == label) {
            return Err("vault_duplicate".into());
        }
        let id = match &new.id {
            Some(id) => id.clone(),
            None => new_id()?,
        };
        if !new.password.is_empty() {
            self.store.set(&secret_login(&id), &new.password)?;
        }
        let entry = LoginEntry { id, site, username, label, mailbox: new.mailbox.clone(), sender: if new.mailbox.is_some() { sender } else { String::new() } };
        match existing {
            Some(i) => data.logins[i] = entry,
            None => data.logins.push(entry),
        }
        self.save(&data)?;
        Ok(data.clone())
    }

    pub fn remove_login(&self, id: &str) -> Result<VaultView, String> {
        let mut data = self.data.lock().unwrap();
        self.store.delete(&secret_login(id))?;
        data.logins.retain(|l| l.id != id);
        self.save(&data)?;
        Ok(data.clone())
    }

    pub fn add_mailbox(&self, new: NewMailbox) -> Result<VaultView, String> {
        let host = normalize_site(&new.host).ok_or("vault_bad_host")?;
        let user = clean(&new.user, 320);
        if user.is_empty() {
            return Err("vault_no_user".into());
        }
        let port = if new.port == 0 { 993 } else { new.port };
        if new.password.len() > 1000 || new.password.contains(['\r', '\n', '\0']) || !new.password.is_ascii() {
            return Err("vault_bad_password".into());
        }
        let mut data = self.data.lock().unwrap();
        let existing = new.id.as_ref().and_then(|id| data.mailboxes.iter().position(|m| &m.id == id));
        if new.id.is_some() && existing.is_none() {
            return Err("vault_not_found".into());
        }
        if existing.is_none() && new.password.is_empty() {
            return Err("vault_no_password".into());
        }
        if existing.is_none() && data.mailboxes.len() >= MAX_MAILBOXES {
            return Err("vault_full".into());
        }
        let id = match &new.id {
            Some(id) => id.clone(),
            None => new_id()?,
        };
        if !new.password.is_empty() {
            self.store.set(&secret_mail(&id), &new.password)?;
        }
        let label = clean(&new.label, 60);
        let mailbox = Mailbox { id, label: if label.is_empty() { user.clone() } else { label }, host, port, user };
        match existing {
            Some(i) => data.mailboxes[i] = mailbox,
            None => data.mailboxes.push(mailbox),
        }
        self.save(&data)?;
        Ok(data.clone())
    }

    /// 受け箱を消す。その受け箱を使っていたログインは、メールのコードを使わない形に戻す
    pub fn remove_mailbox(&self, id: &str) -> Result<VaultView, String> {
        let mut data = self.data.lock().unwrap();
        self.store.delete(&secret_mail(id))?;
        data.mailboxes.retain(|m| m.id != id);
        for login in data.logins.iter_mut().filter(|l| l.mailbox.as_deref() == Some(id)) {
            login.mailbox = None;
            login.sender.clear();
        }
        self.save(&data)?;
        Ok(data.clone())
    }

    /// そのページの住所の名前で使えるログイン
    pub fn logins_for(&self, host: &str) -> Vec<LoginEntry> {
        self.data.lock().unwrap().logins.iter().filter(|l| site_matches(host, &l.site)).cloned().collect()
    }

    pub fn login(&self, id: &str) -> Option<LoginEntry> {
        self.data.lock().unwrap().logins.iter().find(|l| l.id == id).cloned()
    }

    /// パスワード（アプリの中だけで使う。AI・画面・記録には出さない）
    pub(crate) fn password(&self, id: &str) -> Result<String, String> {
        self.store.get(&secret_login(id))?.filter(|p| !p.is_empty()).ok_or_else(|| "vault_no_password".to_string())
    }

    fn mailbox_access(&self, id: &str) -> Result<(Mailbox, String), String> {
        let mailbox = self.data.lock().unwrap().mailboxes.iter().find(|m| m.id == id).cloned().ok_or("vault_no_mailbox")?;
        let password = self.store.get(&secret_mail(id))?.filter(|p| !p.is_empty()).ok_or("vault_no_password")?;
        Ok((mailbox, password))
    }

    /// 受け箱に入れるかを試す（読むだけ。受信箱のメールの数を返す）
    pub fn test_mailbox(&self, id: &str) -> Result<u32, String> {
        let (mailbox, password) = self.mailbox_access(id)?;
        imap::check(&mailbox.host, mailbox.port, &mailbox.user, &password)
    }

    /// 0.6.65：出来事で動かす。受け箱から、since（エポックからの秒）より後に、決めた送り主から届いたメール（読むだけ。skip の UID は除く）
    /// 0.8.46：sender が空なら、送り主を問わない（決まった時間に、届いたメールを全部見る）。limit は、読む数の上限
    pub fn list_mail(&self, mailbox: &str, sender: &str, since: u64, skip: &[u64], limit: usize) -> Result<Vec<imap::MailItem>, String> {
        let sender = sender.trim();
        if sender.chars().any(|c| c.is_control() || c == '"' || c == '\\') {
            return Err("vault_no_sender".into());
        }
        let (mailbox, password) = self.mailbox_access(mailbox)?;
        imap::list_mail(&mailbox.host, mailbox.port, &mailbox.user, &password, sender, since, skip, limit)
    }

    /// そのログインの受け箱から、since（エポックからの秒）より後に、決めた送り主から届いた、新しいコードを探す。
    /// skip：もう使ったコード
    pub(crate) fn find_code(&self, entry: &LoginEntry, since: u64, skip: &[String]) -> Result<Option<String>, String> {
        let mailbox = entry.mailbox.as_deref().ok_or("vault_no_mailbox")?;
        if entry.sender.is_empty() {
            return Err("vault_no_sender".into());
        }
        let (mailbox, password) = self.mailbox_access(mailbox)?;
        imap::find_code(&mailbox.host, mailbox.port, &mailbox.user, &password, &entry.sender, since, skip)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::MemoryStore;

    fn vault() -> (Arc<Vault>, Arc<MemoryStore>) {
        let store = Arc::new(MemoryStore::default());
        (Vault::new(None, store.clone()), store)
    }

    #[test]
    fn sites_are_host_names_and_match_only_themselves_and_their_subdomains() {
        assert_eq!(normalize_site("https://www.Zoho.com/signin?x=1").as_deref(), Some("zoho.com"));
        assert_eq!(normalize_site("accounts.zoho.jp").as_deref(), Some("accounts.zoho.jp"));
        assert_eq!(normalize_site("http://127.0.0.1:8123/login").as_deref(), Some("127.0.0.1"));
        assert_eq!(normalize_site("com"), None);
        assert_eq!(normalize_site("exa mple.com"), None);
        assert_eq!(normalize_site(""), None);
        assert!(site_matches("accounts.zoho.com", "zoho.com"));
        assert!(site_matches("zoho.com", "zoho.com"));
        assert!(!site_matches("evilzoho.com", "zoho.com"));
        assert!(!site_matches("zoho.com.evil.example", "zoho.com"));
    }

    #[test]
    fn passwords_go_to_the_secret_store_and_never_into_the_file() {
        let dir = crate::testdir::TestDir::new("maic-vault", "store");
        let store = Arc::new(MemoryStore::default());
        let v = Vault::new(Some(dir.path().to_path_buf()), store.clone());
        let mb = v.add_mailbox(NewMailbox { label: "仕事".into(), host: "imap.gmail.com".into(), user: "me@example.com".into(), password: "abcdabcdabcdabcd".into(), ..Default::default() }).unwrap();
        let mb_id = mb.mailboxes[0].id.clone();
        assert_eq!(mb.mailboxes[0].port, 993);
        let view = v
            .add_login(NewLogin {
                site: "https://www.zoho.com/".into(),
                username: "me@example.com".into(),
                password: "p@ss w0rd!".into(),
                mailbox: Some(mb_id.clone()),
                sender: "NoReply@Zoho.com".into(),
                ..Default::default()
            })
            .unwrap();
        let login = &view.logins[0];
        assert_eq!(login.site, "zoho.com");
        assert_eq!(login.sender, "noreply@zoho.com");
        let file = std::fs::read_to_string(dir.path().join(FILE)).unwrap();
        assert!(!file.contains("p@ss") && !file.contains("abcdabcd"));
        assert_eq!(v.password(&login.id).unwrap(), "p@ss w0rd!");
        // 読み直しても同じ
        let again = Vault::new(Some(dir.path().to_path_buf()), store.clone());
        assert_eq!(again.view().logins, view.logins);
        assert_eq!(again.logins_for("accounts.zoho.com").len(), 1);
        assert!(again.logins_for("zoho.jp").is_empty());
        // 直す：パスワードが空なら、前のまま
        let edited = v.add_login(NewLogin { id: Some(login.id.clone()), site: "zoho.com".into(), username: "other@example.com".into(), ..Default::default() }).unwrap();
        assert_eq!(edited.logins[0].username, "other@example.com");
        assert_eq!(edited.logins[0].mailbox, None);
        assert_eq!(v.password(&login.id).unwrap(), "p@ss w0rd!");
        // 消すと、秘密も消える
        v.remove_login(&login.id).unwrap();
        assert!(v.password(&login.id).is_err());
        v.remove_mailbox(&mb_id).unwrap();
        assert!(store.get(&secret_mail(&mb_id)).unwrap().is_none());
    }

    #[test]
    fn bad_inputs_are_refused() {
        let (v, _) = vault();
        let err = |r: Result<VaultView, String>| r.unwrap_err();
        assert_eq!(err(v.add_login(NewLogin { site: "zoho.com".into(), ..Default::default() })), "vault_no_password");
        assert_eq!(err(v.add_login(NewLogin { site: "zoho".into(), password: "x".into(), ..Default::default() })), "vault_bad_site");
        assert_eq!(err(v.add_login(NewLogin { site: "zoho.com".into(), password: "a\nb".into(), ..Default::default() })), "vault_bad_password");
        assert_eq!(err(v.add_login(NewLogin { site: "zoho.com".into(), password: "x".into(), mailbox: Some("nope".into()), ..Default::default() })), "vault_no_mailbox");
        v.add_login(NewLogin { site: "zoho.com".into(), password: "x".into(), ..Default::default() }).unwrap();
        assert_eq!(err(v.add_login(NewLogin { site: "zoho.com".into(), password: "y".into(), ..Default::default() })), "vault_duplicate");
        v.add_login(NewLogin { site: "zoho.com".into(), password: "y".into(), label: "仕事".into(), ..Default::default() }).unwrap();
        assert_eq!(err(v.add_mailbox(NewMailbox { host: "imap.gmail.com".into(), password: "x".into(), ..Default::default() })), "vault_no_user");
        let mb = v.add_mailbox(NewMailbox { host: "imap.gmail.com".into(), user: "me".into(), password: "x".into(), ..Default::default() }).unwrap().mailboxes[0].id.clone();
        assert_eq!(err(v.add_login(NewLogin { site: "a.example".into(), password: "x".into(), mailbox: Some(mb), ..Default::default() })), "vault_no_sender");
    }
}
