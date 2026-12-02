//! 0.6.20：前の版（識別子 com.multiaichat.desktop）のデータを、新しい置き場所に引き継ぐ。
//!
//! アプリの名前を「MA Integration」にして、識別子を変えた。識別子が変わると、OS が決めるデータの置き場所
//! （識別子の名前のフォルダ）と、キーの保存先の名前が変わるので、新しい版を初めて起動したときに、前の置き場所から写す。
//! - 写すもの：データの置き場所の全部（会話・設定・実行の記録・作業ノート・作業場所の秘密の名前・内蔵ブラウザの保存場所・同意の記録など）、
//!   画面の WebView の保存場所（言葉の設定など）、OS の資格情報の保管場所のキー（中身は、この中だけで移す。表に出さない）。
//! - 前のデータには触らない（写すだけ）。消すかは、人が設定で決める（`delete_previous`）。
//! - 写す先は、いったん別の名前のフォルダ（`<識別子>.migrating`）に作り、全部そろってから名前を変える。途中で止まっても、半端なものを使わない。
//! - リンク（シンボリックリンク・ジャンクション）は、たどらない・写さない。WebView の作り直せるキャッシュは、写さない。
//! - 失敗したら、写しかけたものを片づけて、理由を返す（呼ぶ側は、起動を止めて、理由を出す）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 前の版の識別子（データの置き場所のフォルダの名前と、キーの保存先の名前）
pub const PREVIOUS_IDENTIFIER: &str = "com.multiaichat.desktop";
/// 引き継いだ印（新しいデータの置き場所に置く）。中身は、時刻と数だけ
pub const MARKER_FILE: &str = "migrated-from-previous.json";
const STAGING_SUFFIX: &str = ".migrating";

pub const ERR_NEW_NOT_EMPTY: &str = "migrate_new_not_empty";
pub const ERR_NOT_MIGRATED: &str = "migrate_not_migrated";
pub const ERR_UNSAFE_PATH: &str = "migrate_unsafe_path";

/// WebView（画面・内蔵ブラウザ）の、作り直せるキャッシュのフォルダ。写さない（引き継ぎを速くするため）
const WEBVIEW_CACHES: &[&str] = &["Cache", "Code Cache", "GPUCache", "GrShaderCache", "GraphiteDawnCache", "ShaderCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache"];

/// 前と新しいの、置き場所。data は Tauri の app_data_dir、local は app_local_data_dir（Windows では別。Mac・Linux では同じ）
#[derive(Clone, Debug, PartialEq)]
pub struct Places {
    pub old_data: PathBuf,
    pub new_data: PathBuf,
    pub old_local: PathBuf,
    pub new_local: PathBuf,
}

impl Places {
    /// 新しい置き場所（OS が決めたもの）から、前の置き場所を決める（同じ親のフォルダの、前の識別子の名前）
    pub fn from_new(new_data: PathBuf, new_local: PathBuf) -> Option<Places> {
        let old_data = new_data.parent()?.join(PREVIOUS_IDENTIFIER);
        let old_local = new_local.parent()?.join(PREVIOUS_IDENTIFIER);
        if old_data == new_data || old_local == new_local {
            return None;
        }
        Some(Places { old_data, new_data, old_local, new_local })
    }

    fn separate_local(&self) -> bool {
        self.old_local != self.old_data
    }
}

/// 引き継いだ印の中身
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    /// 前の識別子
    pub from: String,
    /// 引き継いだ時刻（UNIX 秒）
    pub at: u64,
    /// 引き継いだ版
    pub version: String,
    pub files: u64,
    pub bytes: u64,
    /// たどらなかったリンクの数
    pub links_skipped: u64,
    /// 写したキーの数（名前も中身も、ここには書かない）
    pub keys: usize,
    /// 画面の WebView の保存場所も写したか
    pub local: bool,
    /// 「引き継ぎました」を、人に知らせたか
    #[serde(default)]
    pub notified: bool,
    /// 前のデータを、人が消したか
    #[serde(default)]
    pub previous_deleted: bool,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// 前のデータが無い（初めて入れた PC）
    NotNeeded,
    /// もう引き継いである
    AlreadyDone,
    Migrated(Marker),
}

/// OS の資格情報の保管場所（キー）を、保存先の名前（service）と名前（name）で読み書きする。本番は OS、テストはメモリ
pub trait KeyStore {
    /// その保存先にある名前の一覧
    fn names(&self, service: &str) -> Result<Vec<String>, String>;
    fn get(&self, service: &str, name: &str) -> Result<Option<String>, String>;
    fn set(&self, service: &str, name: &str, value: &str) -> Result<(), String>;
    fn delete(&self, service: &str, name: &str) -> Result<(), String>;
}

#[derive(Default)]
struct Count {
    files: u64,
    bytes: u64,
    links: u64,
}

fn io(what: &str, path: &Path, e: std::io::Error) -> String {
    format!("{what}: {}: {e}", path.display())
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        // FILE_ATTRIBUTE_REPARSE_POINT（ジャンクションも、これで見分ける）
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

/// リンクでない、本物のフォルダか
fn real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !is_link(&m))
}

fn is_empty_dir(path: &Path) -> bool {
    real_dir(path) && fs::read_dir(path).is_ok_and(|mut d| d.next().is_none())
}

/// WebView の保存場所の中の、作り直せるキャッシュか（rel は、写す元からの相対の場所）
fn is_webview_cache(rel: &Path) -> bool {
    let names: Vec<&str> = rel.components().filter_map(|c| c.as_os_str().to_str()).collect();
    let in_webview = names.contains(&"EBWebView") || names.first() == Some(&"browser-profile");
    in_webview && names.last().is_some_and(|last| WEBVIEW_CACHES.contains(last))
}

fn copy_tree(from: &Path, to: &Path, rel: &Path, count: &mut Count) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| io("create", to, e))?;
    for entry in fs::read_dir(from).map_err(|e| io("read", from, e))? {
        let entry = entry.map_err(|e| io("read", from, e))?;
        let src = entry.path();
        let meta = fs::symlink_metadata(&src).map_err(|e| io("read", &src, e))?;
        if is_link(&meta) {
            count.links += 1;
            continue;
        }
        let child = rel.join(entry.file_name());
        let dst = to.join(entry.file_name());
        if meta.is_dir() {
            if !is_webview_cache(&child) {
                copy_tree(&src, &dst, &child, count)?;
            }
        } else if meta.is_file() {
            fs::copy(&src, &dst).map_err(|e| io("copy", &src, e))?;
            count.files += 1;
            count.bytes += meta.len();
        }
    }
    Ok(())
}

/// 隣に作る、写しかけのフォルダの場所
fn staging_of(to: &Path) -> PathBuf {
    let mut name = to.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(STAGING_SUFFIX);
    to.with_file_name(name)
}

/// 写しかけのフォルダに全部を写し、finish（印を書くなど）のあとで、名前を変えて置く。失敗したら、写しかけたものを消す
fn copy_staged(from: &Path, to: &Path, count: &mut Count, finish: impl FnOnce(&Path, &Count) -> Result<(), String>) -> Result<(), String> {
    let staging = staging_of(to);
    // 前に写しかけて止まったもの（このアプリが作ったもの）。リンクなら、リンクだけを外す
    if fs::symlink_metadata(&staging).is_ok() {
        remove_tree(&staging)?;
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(|e| io("create", parent, e))?;
    }
    let result = copy_tree(from, &staging, Path::new(""), count).and_then(|()| finish(&staging, count)).and_then(|()| fs::rename(&staging, to).map_err(|e| io("rename", &staging, e)));
    if result.is_err() {
        let _ = remove_tree(&staging);
    }
    result
}

/// フォルダを消す。リンクはたどらない（リンクそのものだけを外す）
fn remove_tree(path: &Path) -> Result<(), String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(io("read", path, e)),
    };
    if is_link(&meta) {
        return fs::remove_dir(path).or_else(|_| fs::remove_file(path)).map_err(|e| io("remove", path, e));
    }
    // std の remove_dir_all は、中のリンクをたどらない（リンクそのものを消す）
    fs::remove_dir_all(path).map_err(|e| io("remove", path, e))
}

/// 前の保存先のキーを、新しい保存先に写す。新しい保存先に同じ名前があれば、上書きしない。写した数を返す
fn copy_keys(keys: &dyn KeyStore, from: &str, to: &str) -> Result<usize, String> {
    let mut copied = 0;
    for name in keys.names(from)? {
        if keys.get(to, &name)?.is_some() {
            continue;
        }
        if let Some(value) = keys.get(from, &name)? {
            keys.set(to, &name, &value)?;
            copied += 1;
        }
    }
    Ok(copied)
}

fn read_marker(places: &Places) -> Option<Marker> {
    fs::read(places.new_data.join(MARKER_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

fn write_marker(dir: &Path, marker: &Marker) -> Result<(), String> {
    let path = dir.join(MARKER_FILE);
    fs::write(&path, serde_json::to_vec_pretty(marker).unwrap_or_default()).map_err(|e| io("write", &path, e))
}

/// 引き継ぐ。new_service は、新しいキーの保存先の名前（新しい識別子）
pub fn run(places: &Places, keys: &dyn KeyStore, new_service: &str, version: &str, now: u64) -> Result<Outcome, String> {
    if places.new_data.join(MARKER_FILE).is_file() {
        return Ok(Outcome::AlreadyDone);
    }
    if !real_dir(&places.old_data) {
        return Ok(Outcome::NotNeeded);
    }
    // 新しい置き場所に、引き継いだ印の無い中身が、もうある：上書きも、混ぜることもしない
    if fs::symlink_metadata(&places.new_data).is_ok() {
        if !is_empty_dir(&places.new_data) {
            return Err(format!("{ERR_NEW_NOT_EMPTY}: {}", places.new_data.display()));
        }
        fs::remove_dir(&places.new_data).map_err(|e| io("remove", &places.new_data, e))?;
    }
    let copied_keys = copy_keys(keys, PREVIOUS_IDENTIFIER, new_service).map_err(|e| format!("keys: {e}"))?;
    let mut count = Count::default();
    // 画面の WebView の保存場所（Windows だけ別の場所）。新しいほうに中身があれば、そのまま使う
    let mut local = false;
    if places.separate_local() && real_dir(&places.old_local) {
        let exists = fs::symlink_metadata(&places.new_local).is_ok();
        if !exists || is_empty_dir(&places.new_local) {
            if exists {
                fs::remove_dir(&places.new_local).map_err(|e| io("remove", &places.new_local, e))?;
            }
            copy_staged(&places.old_local, &places.new_local, &mut count, |_, _| Ok(()))?;
            local = true;
        }
    }
    let mut marker = Marker { from: PREVIOUS_IDENTIFIER.into(), at: now, version: version.into(), keys: copied_keys, local, ..Marker::default() };
    copy_staged(&places.old_data, &places.new_data, &mut count, |staging, count| {
        marker.files = count.files;
        marker.bytes = count.bytes;
        marker.links_skipped = count.links;
        write_marker(staging, &marker)
    })?;
    Ok(Outcome::Migrated(marker))
}

/// 設定の画面に出す、引き継ぎの様子
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub migrated: bool,
    pub at: u64,
    pub notified: bool,
    pub keys: usize,
    pub files: u64,
    /// 前のデータ（前の置き場所のフォルダ）が、まだあるか
    pub previous_exists: bool,
    pub previous_deleted: bool,
}

pub fn status(places: &Places) -> Status {
    let previous_exists = real_dir(&places.old_data) || (places.separate_local() && real_dir(&places.old_local));
    match read_marker(places) {
        Some(m) => Status { migrated: true, at: m.at, notified: m.notified, keys: m.keys, files: m.files, previous_exists, previous_deleted: m.previous_deleted },
        None => Status { previous_exists, ..Status::default() },
    }
}

/// 「引き継ぎました」を知らせた（次からは、知らせない）
pub fn mark_notified(places: &Places) -> Result<Status, String> {
    let mut marker = read_marker(places).ok_or(ERR_NOT_MIGRATED)?;
    marker.notified = true;
    write_marker(&places.new_data, &marker)?;
    Ok(status(places))
}

fn tree_size(path: &Path) -> u64 {
    let Ok(dir) = fs::read_dir(path) else { return 0 };
    dir.flatten()
        .map(|entry| match fs::symlink_metadata(entry.path()) {
            Ok(meta) if is_link(&meta) => 0,
            Ok(meta) if meta.is_dir() => tree_size(&entry.path()),
            Ok(meta) => meta.len(),
            Err(_) => 0,
        })
        .sum()
}

/// 前のデータの大きさ（バイト）
pub fn previous_size(places: &Places) -> u64 {
    let mut total = if real_dir(&places.old_data) { tree_size(&places.old_data) } else { 0 };
    if places.separate_local() && real_dir(&places.old_local) {
        total += tree_size(&places.old_local);
    }
    total
}

/// 前のデータを消す（人が設定で決めたとき）。引き継いだあとだけ。前の置き場所のフォルダと、前の保存先のキー
pub fn delete_previous(places: &Places, keys: &dyn KeyStore) -> Result<Status, String> {
    let mut marker = read_marker(places).ok_or(ERR_NOT_MIGRATED)?;
    // 念のため：前の識別子の名前のフォルダだけを、新しい置き場所と違うときだけ、消す
    for (old, new) in [(&places.old_data, &places.new_data), (&places.old_local, &places.new_local)] {
        if old.file_name().and_then(|n| n.to_str()) != Some(PREVIOUS_IDENTIFIER) || old == new || new.starts_with(old) {
            return Err(ERR_UNSAFE_PATH.into());
        }
    }
    for name in keys.names(PREVIOUS_IDENTIFIER)? {
        keys.delete(PREVIOUS_IDENTIFIER, &name)?;
    }
    remove_tree(&places.old_data)?;
    if places.separate_local() {
        remove_tree(&places.old_local)?;
    }
    marker.previous_deleted = true;
    write_marker(&places.new_data, &marker)?;
    Ok(status(places))
}

/// 本番のキーの保管場所（OS の資格情報）
pub struct OsKeys;

impl KeyStore for OsKeys {
    fn names(&self, service: &str) -> Result<Vec<String>, String> {
        os_names(service)
    }

    fn get(&self, service: &str, name: &str) -> Result<Option<String>, String> {
        match keyring::Entry::new(service, name).map_err(|e| format!("keychain: {e}"))?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("keychain: {e}")),
        }
    }

    fn set(&self, service: &str, name: &str, value: &str) -> Result<(), String> {
        keyring::Entry::new(service, name).and_then(|entry| entry.set_password(value)).map_err(|e| format!("keychain: {e}"))
    }

    fn delete(&self, service: &str, name: &str) -> Result<(), String> {
        match keyring::Entry::new(service, name).map_err(|e| format!("keychain: {e}"))?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("keychain: {e}")),
        }
    }
}

/// Windows：資格情報マネージャーの一覧から、その保存先のもの（keyring が作った「名前.保存先」）の名前を拾う（中身は読まない）
#[cfg(windows)]
fn os_names(service: &str) -> Result<Vec<String>, String> {
    use windows::Win32::Security::Credentials::{CredEnumerateW, CredFree, CREDENTIALW, CRED_ENUMERATE_FLAGS};
    let suffix = format!(".{service}");
    let mut count = 0u32;
    let mut list: *mut *mut CREDENTIALW = std::ptr::null_mut();
    // 名前の終わりで絞る方法が無いので、全部の一覧を取って、ここで絞る
    if let Err(e) = unsafe { CredEnumerateW(windows::core::PCWSTR::null(), Some(CRED_ENUMERATE_FLAGS(0)), &mut count, &mut list) } {
        // ERROR_NOT_FOUND（1件も無い）
        if e.code() == windows::core::HRESULT::from_win32(1168) {
            return Ok(Vec::new());
        }
        return Err(format!("keychain: {e}"));
    }
    let mut names = Vec::new();
    for i in 0..count as usize {
        let credential = unsafe { &**list.add(i) };
        let target = unsafe { credential.TargetName.to_string() }.unwrap_or_default();
        let user = if credential.UserName.is_null() { String::new() } else { unsafe { credential.UserName.to_string() }.unwrap_or_default() };
        if !user.is_empty() && target == format!("{user}{suffix}") {
            names.push(user);
        }
    }
    unsafe { CredFree(list as *const std::ffi::c_void) };
    names.sort();
    names.dedup();
    Ok(names)
}

/// Mac・Linux：一覧を取る方法を使わず、このアプリが決まった名前で置くものを見る（MCP と作業場所の秘密は、入らない。ISSUES 363）
#[cfg(not(windows))]
fn os_names(service: &str) -> Result<Vec<String>, String> {
    let mut names: Vec<String> = crate::relay::provider_ids().iter().map(|id| id.to_string()).collect();
    names.extend(["license", "link-engine-key", "link-device-key", "link-relay-secret"].map(String::from));
    let keys = OsKeys;
    Ok(names.into_iter().filter(|name| keys.get(service, name).is_ok_and(|v| v.is_some())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir::TestDir;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    const NEW: &str = "com.example.new";

    #[derive(Default)]
    struct MemKeys {
        map: Mutex<BTreeMap<(String, String), String>>,
        fail_set: bool,
    }

    impl MemKeys {
        fn with(pairs: &[(&str, &str, &str)]) -> MemKeys {
            let keys = MemKeys::default();
            for (service, name, value) in pairs {
                keys.map.lock().unwrap().insert((service.to_string(), name.to_string()), value.to_string());
            }
            keys
        }
        fn value(&self, service: &str, name: &str) -> Option<String> {
            self.map.lock().unwrap().get(&(service.to_string(), name.to_string())).cloned()
        }
    }

    impl KeyStore for MemKeys {
        fn names(&self, service: &str) -> Result<Vec<String>, String> {
            Ok(self.map.lock().unwrap().keys().filter(|(s, _)| s == service).map(|(_, n)| n.clone()).collect())
        }
        fn get(&self, service: &str, name: &str) -> Result<Option<String>, String> {
            Ok(self.value(service, name))
        }
        fn set(&self, service: &str, name: &str, value: &str) -> Result<(), String> {
            if self.fail_set {
                return Err("keychain: locked".into());
            }
            self.map.lock().unwrap().insert((service.to_string(), name.to_string()), value.to_string());
            Ok(())
        }
        fn delete(&self, service: &str, name: &str) -> Result<(), String> {
            self.map.lock().unwrap().remove(&(service.to_string(), name.to_string()));
            Ok(())
        }
    }

    /// Windows と同じ形（data と local が別の親）の置き場所
    fn places(root: &Path) -> Places {
        Places::from_new(root.join("Roaming").join(NEW), root.join("Local").join(NEW)).unwrap()
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// 前の版のデータ（会話・設定・実行の記録・内蔵ブラウザ・画面の WebView）
    fn old_app(p: &Places) {
        write(&p.old_data.join("conversations").join("a.json"), "{\"id\":\"a\"}");
        write(&p.old_data.join("conversations").join("b.json"), "{\"id\":\"b\"}");
        write(&p.old_data.join("settings.json"), "{}");
        write(&p.old_data.join("runs").join("r1").join("record.json"), "{}");
        write(&p.old_data.join("browser-profile").join("EBWebView").join("Default").join("Network").join("Cookies"), "cookie");
        write(&p.old_data.join("browser-profile").join("EBWebView").join("Default").join("Cache").join("data_0"), "cache");
        write(&p.old_local.join("EBWebView").join("Default").join("Local Storage").join("leveldb").join("000003.log"), "lang=ja");
        write(&p.old_local.join("EBWebView").join("Default").join("Code Cache").join("js").join("x"), "cache");
    }

    fn files(dir: &Path) -> Vec<String> {
        fn walk(base: &Path, dir: &Path, out: &mut Vec<String>) {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(base, &path, out);
                } else {
                    out.push(path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/"));
                }
            }
        }
        let mut out = Vec::new();
        if dir.is_dir() {
            walk(dir, dir, &mut out);
        }
        out.sort();
        out
    }

    #[test]
    fn the_previous_data_and_keys_are_copied_once_and_the_previous_data_is_left_as_it_was() {
        let root = TestDir::new("maic-migrate", "copy");
        let p = places(&root);
        old_app(&p);
        let before = files(&p.old_data);
        let before_local = files(&p.old_local);
        let keys = MemKeys::with(&[
            (PREVIOUS_IDENTIFIER, "openai", "sk-old"),
            (PREVIOUS_IDENTIFIER, "link-engine-key", "engine"),
            (PREVIOUS_IDENTIFIER, "mcp:x:env:TOKEN", "tok"),
            (NEW, "anthropic", "kept"),
        ]);
        let Outcome::Migrated(marker) = run(&p, &keys, NEW, "0.8.0", 100).unwrap() else { panic!("引き継いでいない") };
        // データ：全部（キャッシュは除く）。印が入る
        let mut expected: Vec<String> = before.iter().filter(|f| !f.contains("/Cache/")).cloned().collect();
        expected.push(MARKER_FILE.into());
        expected.sort();
        assert_eq!(files(&p.new_data), expected);
        assert_eq!(fs::read_to_string(p.new_data.join("conversations").join("a.json")).unwrap(), "{\"id\":\"a\"}");
        assert_eq!(files(&p.new_local), vec!["EBWebView/Default/Local Storage/leveldb/000003.log".to_string()]);
        // 前のデータは、そのまま
        assert_eq!(files(&p.old_data), before);
        assert_eq!(files(&p.old_local), before_local);
        // キー：写した。新しいほうに前からあるものは、上書きしない。前のキーも残る
        assert_eq!(keys.value(NEW, "openai").as_deref(), Some("sk-old"));
        assert_eq!(keys.value(NEW, "link-engine-key").as_deref(), Some("engine"));
        assert_eq!(keys.value(NEW, "mcp:x:env:TOKEN").as_deref(), Some("tok"));
        assert_eq!(keys.value(NEW, "anthropic").as_deref(), Some("kept"));
        assert_eq!(keys.value(PREVIOUS_IDENTIFIER, "openai").as_deref(), Some("sk-old"));
        assert_eq!((marker.keys, marker.files, marker.local, marker.at, marker.version.as_str()), (3, 6, true, 100, "0.8.0"));
        // ファイルの数は、データ（5）と画面の WebView（1）。印の中に、キーの中身や名前は書かない
        let text = fs::read_to_string(p.new_data.join(MARKER_FILE)).unwrap();
        assert!(!text.contains("sk-old") && !text.contains("openai"));
        // 写しかけのフォルダは残らない
        assert!(!staging_of(&p.new_data).exists() && !staging_of(&p.new_local).exists());
        // 2回目は、何もしない
        assert_eq!(run(&p, &keys, NEW, "0.8.0", 200).unwrap(), Outcome::AlreadyDone);
        let s = status(&p);
        assert!(s.migrated && !s.notified && s.previous_exists && !s.previous_deleted);
        assert_eq!((s.keys, s.files), (3, 6));
    }

    #[test]
    fn nothing_happens_on_a_pc_that_never_had_the_previous_version() {
        let root = TestDir::new("maic-migrate", "fresh");
        let p = places(&root);
        let keys = MemKeys::default();
        assert_eq!(run(&p, &keys, NEW, "0.8.0", 1).unwrap(), Outcome::NotNeeded);
        assert!(!p.new_data.exists());
        assert_eq!(status(&p), Status::default());
        assert_eq!(mark_notified(&p).unwrap_err(), ERR_NOT_MIGRATED);
        assert_eq!(delete_previous(&p, &keys).unwrap_err(), ERR_NOT_MIGRATED);
    }

    #[test]
    fn data_already_in_the_new_place_without_the_mark_is_neither_overwritten_nor_mixed() {
        let root = TestDir::new("maic-migrate", "notempty");
        let p = places(&root);
        old_app(&p);
        write(&p.new_data.join("settings.json"), "{\"new\":true}");
        let keys = MemKeys::with(&[(PREVIOUS_IDENTIFIER, "openai", "sk-old")]);
        let err = run(&p, &keys, NEW, "0.8.0", 1).unwrap_err();
        assert!(err.starts_with(ERR_NEW_NOT_EMPTY), "{err}");
        assert_eq!(files(&p.new_data), vec!["settings.json".to_string()]);
        assert_eq!(keys.value(NEW, "openai"), None);
        // 空のフォルダだけなら、引き継ぐ
        let root2 = TestDir::new("maic-migrate", "empty");
        let p2 = places(&root2);
        old_app(&p2);
        fs::create_dir_all(&p2.new_data).unwrap();
        fs::create_dir_all(&p2.new_local).unwrap();
        assert!(matches!(run(&p2, &keys, NEW, "0.8.0", 1).unwrap(), Outcome::Migrated(_)));
        assert!(p2.new_data.join("conversations").join("b.json").is_file());
    }

    #[test]
    fn when_copying_the_keys_fails_it_stops_without_touching_the_previous_data_and_leaves_nothing_half_done() {
        let root = TestDir::new("maic-migrate", "fail");
        let p = places(&root);
        old_app(&p);
        let before = files(&p.old_data);
        let keys = MemKeys { fail_set: true, ..MemKeys::with(&[(PREVIOUS_IDENTIFIER, "openai", "sk-old")]) };
        let err = run(&p, &keys, NEW, "0.8.0", 1).unwrap_err();
        assert!(err.starts_with("keys: "), "{err}");
        assert!(!p.new_data.exists() && !p.new_local.exists());
        assert_eq!(files(&p.old_data), before);
        assert_eq!(keys.value(PREVIOUS_IDENTIFIER, "openai").as_deref(), Some("sk-old"));
    }

    #[test]
    fn a_half_copied_folder_from_an_earlier_try_is_cleaned_up_and_copied_again() {
        let root = TestDir::new("maic-migrate", "retry");
        let p = places(&root);
        old_app(&p);
        write(&staging_of(&p.new_data).join("conversations").join("half.json"), "x");
        let keys = MemKeys::default();
        assert!(matches!(run(&p, &keys, NEW, "0.8.0", 1).unwrap(), Outcome::Migrated(_)));
        assert!(!p.new_data.join("conversations").join("half.json").exists());
        assert!(!staging_of(&p.new_data).exists());
    }

    #[cfg(windows)]
    #[test]
    fn links_inside_the_previous_data_are_not_followed() {
        let root = TestDir::new("maic-migrate", "links");
        let p = places(&root);
        old_app(&p);
        let outside = root.join("outside");
        write(&outside.join("secret.txt"), "outside");
        // ジャンクション（管理者の権限が要らない）
        let link = p.old_data.join("linked");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&outside).output().unwrap();
        assert!(made.status.success());
        let Outcome::Migrated(marker) = run(&p, &MemKeys::default(), NEW, "0.8.0", 1).unwrap() else { panic!() };
        assert_eq!(marker.links_skipped, 1);
        assert!(fs::symlink_metadata(p.new_data.join("linked")).is_err());
        // 前のデータを消しても、リンクの先は消えない
        delete_previous(&p, &MemKeys::default()).unwrap();
        assert!(outside.join("secret.txt").is_file());
    }

    #[test]
    fn the_notice_is_shown_once_and_the_person_can_delete_the_previous_data_later() {
        let root = TestDir::new("maic-migrate", "delete");
        let p = places(&root);
        old_app(&p);
        let keys = MemKeys::with(&[(PREVIOUS_IDENTIFIER, "openai", "sk-old"), (PREVIOUS_IDENTIFIER, "license", "lic")]);
        run(&p, &keys, NEW, "0.8.0", 1).unwrap();
        assert!(previous_size(&p) > 0);
        assert!(mark_notified(&p).unwrap().notified);
        assert!(status(&p).notified);
        let s = delete_previous(&p, &keys).unwrap();
        assert!(s.previous_deleted && !s.previous_exists && s.migrated);
        assert!(!p.old_data.exists() && !p.old_local.exists());
        assert_eq!(keys.names(PREVIOUS_IDENTIFIER).unwrap(), Vec::<String>::new());
        // 新しいほうは、そのまま
        assert_eq!(keys.value(NEW, "openai").as_deref(), Some("sk-old"));
        assert!(p.new_data.join("conversations").join("a.json").is_file());
        assert!(p.new_local.join("EBWebView").is_dir());
        assert_eq!(previous_size(&p), 0);
        // 消したあとに起動しても、引き継ぎ直さない
        assert_eq!(run(&p, &keys, NEW, "0.8.0", 2).unwrap(), Outcome::AlreadyDone);
    }

    #[test]
    fn the_previous_place_is_next_to_the_new_one_and_mac_linux_have_one_place() {
        let p = Places::from_new(PathBuf::from("/home/u/.local/share").join(NEW), PathBuf::from("/home/u/.local/share").join(NEW)).unwrap();
        assert_eq!(p.old_data, PathBuf::from("/home/u/.local/share").join(PREVIOUS_IDENTIFIER));
        assert!(!p.separate_local());
        // 新しい識別子が前と同じなら、引き継がない
        assert_eq!(Places::from_new(PathBuf::from("/x").join(PREVIOUS_IDENTIFIER), PathBuf::from("/y").join(NEW)), None);
        assert!(is_webview_cache(Path::new("EBWebView/Default/Code Cache")));
        assert!(is_webview_cache(Path::new("browser-profile/EBWebView/Default/Cache")));
        assert!(!is_webview_cache(Path::new("conversations/Cache")));
        assert!(!is_webview_cache(Path::new("EBWebView/Default/Local Storage")));
    }
}
