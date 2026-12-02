//! APIキーの保管。
//!
//! キーは OS の安全な保存領域（macOS はキーチェーン、Windows は資格情報マネージャー、
//! Linux は Secret Service）に置き、読み書きは Rust 側だけで行う。
//! 画面に返すのは「設定済みかどうか」と末尾4文字だけ。

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;

use crate::relay::{all_provider_ids, provider_host, provider_ids};
use crate::secret::Secret;

/// OS の保存領域での、このアプリの名前
const SERVICE: &str = crate::app::IDENTIFIER;

pub const ERR_LOCKED: &str = "keys_locked";
pub const ERR_MISSING: &str = "missing_api_key";

/// キーの置き場所。本番は OS の保存領域、テストはメモリ。
pub trait SecretStore: Send + Sync {
    fn get(&self, provider: &str) -> Result<Option<String>, String>;
    fn set(&self, provider: &str, key: &str) -> Result<(), String>;
    fn delete(&self, provider: &str) -> Result<(), String>;
}

/// OS の安全な保存領域
pub struct OsStore {
    service: &'static str,
}

impl Default for OsStore {
    fn default() -> Self {
        OsStore { service: SERVICE }
    }
}

impl OsStore {
    fn entry(&self, provider: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(self.service, provider).map_err(|e| format!("keychain: {e}"))
    }
}

impl SecretStore for OsStore {
    fn get(&self, provider: &str) -> Result<Option<String>, String> {
        match self.entry(provider)?.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("keychain: {e}")),
        }
    }

    fn set(&self, provider: &str, key: &str) -> Result<(), String> {
        self.entry(provider)?.set_password(key).map_err(|e| format!("keychain: {e}"))
    }

    fn delete(&self, provider: &str) -> Result<(), String> {
        match self.entry(provider)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("keychain: {e}")),
        }
    }
}

pub const ERR_READ_ONLY: &str = "keys_read_only";
pub const ERR_TOO_OPEN: &str = "keys_file_too_open";

/// サーバー版の置き場所：環境変数（`MAIC_KEY_<接続先>`。例：`MAIC_KEY_OPENAI`）。
/// 各クラウドの秘密情報の仕組み（AWS Secrets Manager・Kubernetes の Secret など）は、環境変数として渡せる。
/// 読むだけ。ここからキーを登録・削除することは、できない（画面にも、つないでくる相手にも、渡さない）
pub struct EnvStore {
    values: HashMap<String, String>,
}

pub const ENV_KEY_PREFIX: &str = "MAIC_KEY_";

impl EnvStore {
    /// いまの環境変数から読む
    pub fn from_env() -> EnvStore {
        let values = provider_ids().iter().filter_map(|id| std::env::var(format!("{ENV_KEY_PREFIX}{}", id.to_uppercase())).ok().map(|key| (id.to_string(), key.trim().to_string()))).collect();
        EnvStore { values }
    }

    /// 決まった値から作る（テストと、設定ファイルからの読み込みに使う）
    pub fn from_pairs(pairs: &[(&str, &str)]) -> EnvStore {
        EnvStore { values: pairs.iter().map(|(id, key)| (id.to_string(), key.to_string())).collect() }
    }
}

impl SecretStore for EnvStore {
    fn get(&self, provider: &str) -> Result<Option<String>, String> {
        Ok(self.values.get(provider).cloned())
    }

    fn set(&self, _provider: &str, _key: &str) -> Result<(), String> {
        Err(ERR_READ_ONLY.into())
    }

    fn delete(&self, _provider: &str) -> Result<(), String> {
        Err(ERR_READ_ONLY.into())
    }
}

/// サーバー版の置き場所：フォルダの中の、接続先ごとのファイル（ファイル名が接続先の名前。例：`/run/secrets/openai`）。
/// Docker や Kubernetes の秘密情報は、この形で渡せる。Unix では、ほかの利用者が読めるファイル（権限が広すぎるもの）は、読まない。
/// 読むだけ
pub struct DirStore {
    dir: std::path::PathBuf,
}

impl DirStore {
    pub fn new(dir: std::path::PathBuf) -> DirStore {
        DirStore { dir }
    }

    /// 権限が広すぎないか（持ち主のほかに、読める人がいないか）
    #[cfg(unix)]
    fn tight_enough(path: &std::path::Path) -> bool {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o077 == 0)
    }

    #[cfg(not(unix))]
    fn tight_enough(_path: &std::path::Path) -> bool {
        true
    }
}

impl SecretStore for DirStore {
    fn get(&self, provider: &str) -> Result<Option<String>, String> {
        // 接続先の名前は、決まった一覧にあるものだけ（ほかの場所のファイルを、指させない）
        if !provider_ids().contains(&provider) {
            return Ok(None);
        }
        let path = self.dir.join(provider);
        if !path.is_file() {
            return Ok(None);
        }
        if !Self::tight_enough(&path) {
            return Err(ERR_TOO_OPEN.into());
        }
        std::fs::read_to_string(&path).map(|text| Some(text.trim().to_string())).map_err(|_| "keys_file_unreadable".to_string())
    }

    fn set(&self, _provider: &str, _key: &str) -> Result<(), String> {
        Err(ERR_READ_ONLY.into())
    }

    fn delete(&self, _provider: &str) -> Result<(), String> {
        Err(ERR_READ_ONLY.into())
    }
}

/// メモリの中だけの置き場所（テスト用）
#[cfg(test)]
#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, String>>);

#[cfg(test)]
impl SecretStore for MemoryStore {
    fn get(&self, provider: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(provider).cloned())
    }

    fn set(&self, provider: &str, key: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(provider.to_string(), key.to_string());
        Ok(())
    }

    fn delete(&self, provider: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(provider);
        Ok(())
    }
}

/// 画面に返す、接続先ごとのキーの状態。キーそのものは入らない。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyStatus {
    pub configured: bool,
    pub last4: String,
    /// そのキーを送る先のドメイン（中継の許可リストにある、実際の宛先）
    pub host: String,
}

/// キーの金庫。鍵が開いている間だけ、キーをメモリに持つ。
///
/// - 「起動時に本人確認」がオフ：起動時にすぐ開ける
/// - オン：本人確認が通るまで閉じたまま（保存領域からも読まない）。開けたら、アプリを閉じるまで開いたまま
pub struct KeyVault {
    store: Box<dyn SecretStore>,
    /// None = 閉じている
    cache: Mutex<Option<HashMap<String, Secret>>>,
}

impl KeyVault {
    pub fn new(store: Box<dyn SecretStore>) -> Self {
        KeyVault { store, cache: Mutex::new(None) }
    }

    pub fn is_locked(&self) -> bool {
        self.cache.lock().unwrap().is_none()
    }

    /// 保存領域からキーを読み込み、使える状態にする。
    /// 読めなかった接続先（保存領域が使えないなど）は、未設定として扱う。
    pub fn unlock(&self) {
        let mut loaded = HashMap::new();
        // 0.6.45：利用者が足した接続先も（起動のとき、足した接続先の一覧を、開ける前に読んでおく）
        for provider in all_provider_ids() {
            if let Ok(Some(key)) = self.store.get(&provider) {
                if !key.is_empty() {
                    loaded.insert(provider.to_string(), Secret::new(key));
                }
            }
        }
        *self.cache.lock().unwrap() = Some(loaded);
    }

    /// 通信に付けるキーを取り出す。
    pub fn get(&self, provider: &str) -> Result<Secret, String> {
        let cache = self.cache.lock().unwrap();
        let keys = cache.as_ref().ok_or(ERR_LOCKED)?;
        keys.get(provider).cloned().ok_or_else(|| ERR_MISSING.to_string())
    }

    pub fn set(&self, provider: &str, key: Secret) -> Result<(), String> {
        let mut cache = self.cache.lock().unwrap();
        let keys = cache.as_mut().ok_or(ERR_LOCKED)?;
        self.store.set(provider, key.expose())?;
        keys.insert(provider.to_string(), key);
        Ok(())
    }

    pub fn delete(&self, provider: &str) -> Result<(), String> {
        let mut cache = self.cache.lock().unwrap();
        let keys = cache.as_mut().ok_or(ERR_LOCKED)?;
        self.store.delete(provider)?;
        keys.remove(provider);
        Ok(())
    }

    /// 接続先ごとの状態。閉じている間は、どれも「未設定」として返す（保存領域を読まないため）。
    pub fn status(&self) -> HashMap<String, ProviderKeyStatus> {
        let cache = self.cache.lock().unwrap();
        all_provider_ids()
            .into_iter()
            .map(|provider| {
                let key = cache.as_ref().and_then(|keys| keys.get(&provider));
                // 0.6.10（D）：開発用の版の試しの偽の Tripo では、Tripo のキーがあることにする（キーは、決まった偽の文字）
                let trial = provider == "tripo" && cache.is_some() && crate::gen::trial_tripo_url().is_some();
                let status = ProviderKeyStatus { configured: key.is_some() || trial, last4: key.map(Secret::last4).unwrap_or_default(), host: provider_host(&provider).unwrap_or_default() };
                (provider, status)
            })
            .collect()
    }
}

/// 登録しようとしているキーの形を確かめる（空・空白や改行を含む・長すぎる、を断る）。
pub fn check_key_shape(key: &str) -> Result<(), String> {
    if key.is_empty() || key.len() > 512 || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("invalid_key_format".into());
    }
    Ok(())
}

// ---- 名前を付けた秘密（端末の鍵など） ----

/// 名前を付けた秘密（この端末の鍵、中継に名乗るときの合い言葉）を、読む。無ければ、`create` で作って、しまう。
/// `use_os` が true なら、OS の安全な保存領域に置く。使えない環境（と、テスト）では、データ用のフォルダの、持ち主だけが読めるファイルに置く
pub fn local_secret(data_root: &std::path::Path, name: &str, use_os: bool, create: impl FnOnce() -> Result<String, String>) -> Result<String, String> {
    let file = data_root.join(format!("{name}.secret"));
    let entry = if use_os { keyring::Entry::new(SERVICE, name).ok() } else { None };
    if let Some(entry) = &entry {
        match entry.get_password() {
            Ok(value) if !value.trim().is_empty() => return Ok(value),
            Ok(_) | Err(keyring::Error::NoEntry) => {}
            // 保存領域が使えない：ファイルのほうを使う
            Err(_) => {}
        }
    }
    if let Ok(value) = std::fs::read_to_string(&file) {
        if !value.trim().is_empty() {
            return Ok(value.trim().to_string());
        }
    }
    let value = create()?;
    if entry.as_ref().is_some_and(|entry| entry.set_password(&value).is_ok()) {
        return Ok(value);
    }
    maic_link::noise::write_private(&file, &value)?;
    Ok(value)
}

/// 0.6.40：名前を付けた秘密を、新しい値に替える（前の値は、どちらの置き場所からも消す）
pub fn replace_local_secret(data_root: &std::path::Path, name: &str, use_os: bool, value: &str) -> Result<(), String> {
    let file = data_root.join(format!("{name}.secret"));
    if use_os {
        if let Ok(entry) = keyring::Entry::new(SERVICE, name) {
            if entry.set_password(value).is_ok() {
                let _ = std::fs::remove_file(&file);
                return Ok(());
            }
            let _ = entry.delete_credential();
        }
    }
    maic_link::noise::write_private(&file, value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_keys_come_from_the_environment_or_a_secrets_folder_and_cannot_be_changed() {
        let env = EnvStore::from_pairs(&[("openai", "sk-env-0000")]);
        assert_eq!(env.get("openai").unwrap().as_deref(), Some("sk-env-0000"));
        assert_eq!(env.get("anthropic").unwrap(), None);
        assert_eq!(env.set("openai", "x").unwrap_err(), ERR_READ_ONLY);
        assert_eq!(env.delete("openai").unwrap_err(), ERR_READ_ONLY);

        let dir = crate::testdir::TestDir::new("multi-ai-chat-test", "keys-dir");
        std::fs::write(
            dir.join("anthropic"),
            "sk-ant-file-1111
",
        )
        .unwrap();
        // 接続先の名前でないファイルは、読まない
        std::fs::write(dir.join("other"), "secret").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.join("anthropic"), std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let files = DirStore::new(dir.clone());
        assert_eq!(files.get("anthropic").unwrap().as_deref(), Some("sk-ant-file-1111"));
        assert_eq!(files.get("openai").unwrap(), None);
        assert_eq!(files.get("other").unwrap(), None);
        assert_eq!(files.get("../anthropic").unwrap(), None);
        assert_eq!(files.set("anthropic", "x").unwrap_err(), ERR_READ_ONLY);
        // ほかの利用者が読めるファイルは、読まない（Unix）
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.join("anthropic"), std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(files.get("anthropic").unwrap_err(), ERR_TOO_OPEN);
        }
        // 金庫に入れると、状態（設定済みか、末尾4文字）だけが見える
        let vault = KeyVault::new(Box::new(EnvStore::from_pairs(&[("openai", "sk-env-0000")])));
        vault.unlock();
        assert!(vault.status()["openai"].configured);
        assert_eq!(vault.set("openai", Secret::new("sk-new")).unwrap_err(), ERR_READ_ONLY);
    }

    const KEY: &str = "sk-or-v1-0123456789abcdefWXYZ";

    fn vault() -> KeyVault {
        let vault = KeyVault::new(Box::new(MemoryStore::default()));
        vault.unlock();
        vault
    }

    #[test]
    fn registers_overwrites_and_deletes_keys() {
        let vault = vault();
        assert_eq!(vault.get("openrouter").unwrap_err(), ERR_MISSING);
        vault.set("openrouter", Secret::new(KEY)).unwrap();
        assert_eq!(vault.get("openrouter").unwrap().expose(), KEY);
        vault.set("openrouter", Secret::new("sk-or-v1-another-key-9999")).unwrap();
        assert_eq!(vault.get("openrouter").unwrap().expose(), "sk-or-v1-another-key-9999");
        vault.delete("openrouter").unwrap();
        assert_eq!(vault.get("openrouter").unwrap_err(), ERR_MISSING);
        // 無いものを消しても失敗しない
        vault.delete("openrouter").unwrap();
    }

    #[test]
    fn status_shows_only_configured_flag_and_last4() {
        let vault = vault();
        vault.set("anthropic", Secret::new(KEY)).unwrap();
        let status = vault.status();
        // 画面には、そのキーを送る先のドメインも返す（中継の許可リストにある、実際の宛先）
        assert_eq!(status["anthropic"], ProviderKeyStatus { configured: true, last4: "WXYZ".into(), host: "api.anthropic.com".into() });
        assert_eq!(status["openai"], ProviderKeyStatus { configured: false, last4: String::new(), host: "api.openai.com".into() });
        assert_eq!(status["deepseek"].host, "api.deepseek.com");
        assert_eq!(status.len(), provider_ids().len());
        // 画面に返す形（JSON）にも、デバッグ表示にも、キーは入らない
        let json = serde_json::to_string(&status).unwrap();
        assert!(!json.contains(KEY), "{json}");
        assert!(!json.contains("0123456789"), "{json}");
        assert!(!format!("{status:?}").contains("0123456789"));
    }

    #[test]
    fn a_locked_vault_gives_no_keys_and_reads_nothing() {
        let store = MemoryStore::default();
        store.set("openai", KEY).unwrap();
        let vault = KeyVault::new(Box::new(store));
        assert!(vault.is_locked());
        assert_eq!(vault.get("openai").unwrap_err(), ERR_LOCKED);
        assert_eq!(vault.set("openai", Secret::new(KEY)).unwrap_err(), ERR_LOCKED);
        assert_eq!(vault.delete("openai").unwrap_err(), ERR_LOCKED);
        assert!(vault.status().values().all(|s| !s.configured && s.last4.is_empty()));
        // 開けると、保存してあったキーが使える
        vault.unlock();
        assert!(!vault.is_locked());
        assert_eq!(vault.get("openai").unwrap().expose(), KEY);
    }

    #[test]
    fn keys_survive_a_restart_through_the_store() {
        let store = std::sync::Arc::new(MemoryStore::default());
        struct Shared(std::sync::Arc<MemoryStore>);
        impl SecretStore for Shared {
            fn get(&self, p: &str) -> Result<Option<String>, String> {
                self.0.get(p)
            }
            fn set(&self, p: &str, k: &str) -> Result<(), String> {
                self.0.set(p, k)
            }
            fn delete(&self, p: &str) -> Result<(), String> {
                self.0.delete(p)
            }
        }
        let first = KeyVault::new(Box::new(Shared(store.clone())));
        first.unlock();
        first.set("google", Secret::new(KEY)).unwrap();
        // アプリを起動し直したとする
        let second = KeyVault::new(Box::new(Shared(store)));
        second.unlock();
        assert_eq!(second.get("google").unwrap().expose(), KEY);
    }

    /// 実際の OS の保存領域に、テスト用の名前で書いて・読んで・消す。
    /// 保存領域が無い環境（一部の Linux など）では失敗するので、ふだんは走らせない：
    /// `cargo test -- --ignored os_store`
    #[test]
    #[ignore]
    fn os_store_round_trip_in_the_real_keychain() {
        let store = OsStore { service: "com.multiaichat.desktop.selftest" };
        store.delete("openrouter").unwrap();
        assert_eq!(store.get("openrouter").unwrap(), None);
        store.set("openrouter", KEY).unwrap();
        assert_eq!(store.get("openrouter").unwrap().as_deref(), Some(KEY));
        store.delete("openrouter").unwrap();
        assert_eq!(store.get("openrouter").unwrap(), None);
    }

    #[test]
    fn rejects_badly_shaped_keys() {
        assert!(check_key_shape(KEY).is_ok());
        for bad in ["", "has space", "line\nbreak", "tab\tkey"] {
            assert_eq!(check_key_shape(bad).unwrap_err(), "invalid_key_format");
        }
        assert!(check_key_shape(&"x".repeat(513)).is_err());
    }
}
