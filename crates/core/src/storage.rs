//! 会話と設定の保存。アプリのデータ領域に、JSON のファイルとして置く。
//!
//! - 会話：`conversations/<id>.json`（1会話 = 1ファイル）
//! - 画面の設定：`settings.json`
//! - アプリの設定（起動時の本人確認など、Rust 側だけが使うもの）：`app-config.json`
//! - 記憶のメモ：`memory/<名前>.md`（Markdown。人が、開いて読める・直せる）
//!
//! 書き込みは、いったん別名で書いてから置き換える（途中で落ちても、壊れたファイルを残さない）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub struct Storage {
    root: PathBuf,
}

/// Rust 側だけが使う設定
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppConfig {
    /// 起動時に本人確認してからキーを使う
    pub require_auth: bool,
    /// node の場所（見つからないときに、ユーザーが設定で指定する）
    pub node_path: Option<String>,
    /// Google のエージェントに、このアプリに登録した Google のキーを使わせる（既定は、使わせない）
    pub google_agent_key: bool,
    /// 0.6.30：Antigravity CLI の作業者を、API キーで動かす（既定は、利用者の契約のログイン（Google AI Pro・Ultra など）で動かし、キーは渡さない）。
    /// オンのときだけ、上の google_agent_key（か、PC の環境変数のキー）を使う。0.6.29 の agy_agent_login（ログインがオプトイン）は、読まない
    pub agy_agent_api_key: bool,
    /// このアプリに登録したキーを渡すエージェント（OpenCode・DeepSeek Harness・Grok Build。既定は、どれにも渡さない）
    pub agent_app_keys: Vec<crate::agents::AgentKind>,
    /// 0.6.0（B）：内蔵ブラウザを使う（既定は、使わない）
    pub builtin_browser: bool,
    /// 0.6.4（A）：これより大きいファイルは、git に入れない（MB。無ければ既定の 50）
    pub large_file_mb: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct Loaded {
    pub conversations: Vec<Value>,
    pub settings: Value,
}

/// 会話の ID は、ファイル名に使える文字だけを許す（ほかの場所のファイルを指させない）。
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// 記憶のメモ1つの大きさの上限
const MAX_NOTE_BYTES: u64 = 1024 * 1024;

/// 0.6.11：書き込みを1つずつにする鍵（同じファイルを、2つの呼び出しが同時に書かない）
static WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// 0.6.11：一時のファイルの名前に付ける番号（書き込みごとに違う名前）
static WRITE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 一時のファイルに書いてから、名前を変えて置き換える。
/// 0.6.11：前は、一時のファイルの名前が、いつも同じ（settings.json.tmp）だった。設定の保存が2つ同時に来ると、
/// 同じ一時のファイルに、2つが同時に書き、短いほうのうしろに、長いほうの残りが付いて、壊れた JSON になった
/// （読めない設定は、ないものとして読まれ、内蔵ブラウザなどの設定が消えたように見えた）。
/// 書き込みごとに違う名前にし、書き込みを1つずつにする
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("storage: {e}"))?;
    }
    let seq = WRITE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.{}-{seq}.tmp", std::process::id()));
    if let Err(e) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("storage: {e}"));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("storage: {e}")
    })
}

impl Storage {
    pub fn new(root: PathBuf) -> Self {
        Storage { root }
    }

    /// アプリのデータ領域
    pub fn root(&self) -> &Path {
        &self.root
    }

    fn conversations_dir(&self) -> PathBuf {
        self.root.join("conversations")
    }

    fn conversation_path(&self, id: &str) -> Result<PathBuf, String> {
        if !valid_id(id) {
            return Err("storage: invalid id".into());
        }
        Ok(self.conversations_dir().join(format!("{id}.json")))
    }

    /// 保存してある会話と設定を全部読む。読めないファイルは飛ばす。
    pub fn load(&self) -> Loaded {
        let mut conversations = Vec::new();
        if let Ok(entries) = fs::read_dir(self.conversations_dir()) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                if let Some(value) = fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
                    conversations.push(value);
                }
            }
        }
        let settings = fs::read(self.root.join("settings.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or(Value::Null);
        Loaded { conversations, settings }
    }

    pub fn save_conversation(&self, conversation: &Value) -> Result<(), String> {
        let id = conversation.get("id").and_then(Value::as_str).ok_or("storage: missing id")?;
        let bytes = serde_json::to_vec(conversation).map_err(|e| format!("storage: {e}"))?;
        write_atomic(&self.conversation_path(id)?, &bytes)
    }

    pub fn delete_conversation(&self, id: &str) -> Result<(), String> {
        match fs::remove_file(self.conversation_path(id)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("storage: {e}")),
        }
    }

    pub fn save_settings(&self, settings: &Value) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(settings).map_err(|e| format!("storage: {e}"))?;
        write_atomic(&self.root.join("settings.json"), &bytes)
    }

    /// 名前を付けた小さなデータ（モデルを初めて見た時刻の記録など）。名前は、ファイル名に使える文字だけ
    pub fn load_blob(&self, name: &str) -> Result<Value, String> {
        if !valid_id(name) {
            return Err("storage: invalid name".into());
        }
        Ok(fs::read(self.root.join(format!("{name}.json"))).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or(Value::Null))
    }

    pub fn save_blob(&self, name: &str, value: &Value) -> Result<(), String> {
        if !valid_id(name) {
            return Err("storage: invalid name".into());
        }
        let bytes = serde_json::to_vec(value).map_err(|e| format!("storage: {e}"))?;
        write_atomic(&self.root.join(format!("{name}.json")), &bytes)
    }

    /// 記憶のメモの置き場所
    pub fn notes_dir(&self) -> PathBuf {
        self.root.join("memory")
    }

    fn note_path(&self, name: &str) -> Result<PathBuf, String> {
        if !valid_id(name) {
            return Err("storage: invalid name".into());
        }
        Ok(self.notes_dir().join(format!("{name}.md")))
    }

    /// 記憶のメモの名前の一覧（名前の順）
    pub fn list_notes(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.notes_dir())
            .map(|entries| {
                entries
                    .flatten()
                    .filter_map(|entry| {
                        let path = entry.path();
                        if path.extension().and_then(|e| e.to_str()) != Some("md") {
                            return None;
                        }
                        path.file_stem().and_then(|s| s.to_str()).filter(|s| valid_id(s)).map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    /// 記憶のメモを読む。無ければ、空。大きすぎるもの（1MB を超える）は、読まない
    pub fn load_note(&self, name: &str) -> Result<String, String> {
        let path = self.note_path(name)?;
        match fs::metadata(&path) {
            Ok(meta) if meta.len() > MAX_NOTE_BYTES => Err("storage: note too large".into()),
            Ok(_) => Ok(fs::read(&path).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()),
            Err(_) => Ok(String::new()),
        }
    }

    pub fn save_note(&self, name: &str, text: &str) -> Result<(), String> {
        if text.len() as u64 > MAX_NOTE_BYTES {
            return Err("storage: note too large".into());
        }
        write_atomic(&self.note_path(name)?, text.as_bytes())
    }

    pub fn delete_note(&self, name: &str) -> Result<(), String> {
        match fs::remove_file(self.note_path(name)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("storage: {e}")),
        }
    }

    pub fn load_config(&self) -> AppConfig {
        fs::read(self.root.join("app-config.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn save_config(&self, config: &AppConfig) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(config).map_err(|e| format!("storage: {e}"))?;
        write_atomic(&self.root.join("app-config.json"), &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// テストごとに別の、空のフォルダーを使う
    fn temp_storage(name: &str) -> (Storage, crate::testdir::TestDir) {
        let root = crate::testdir::TestDir::path_only("multi-ai-chat-test-storage", name);
        (Storage::new(root.to_path_buf()), root)
    }

    #[test]
    fn saves_loads_and_deletes_conversations() {
        let (storage, _dir) = temp_storage("conversations");
        assert!(storage.load().conversations.is_empty());
        storage.save_conversation(&json!({ "id": "conv-1", "title": "最初の会話" })).unwrap();
        storage.save_conversation(&json!({ "id": "conv-2", "title": "次の会話" })).unwrap();
        // 同じ ID は上書き
        storage.save_conversation(&json!({ "id": "conv-1", "title": "書き換えた" })).unwrap();
        let mut titles: Vec<String> = storage.load().conversations.iter().map(|c| c["title"].as_str().unwrap().to_string()).collect();
        titles.sort();
        assert_eq!(titles, vec!["書き換えた", "次の会話"]);
        storage.delete_conversation("conv-1").unwrap();
        storage.delete_conversation("conv-1").unwrap();
        assert_eq!(storage.load().conversations.len(), 1);
    }

    #[test]
    fn ids_cannot_point_outside_the_conversations_folder() {
        let (storage, _dir) = temp_storage("ids");
        for bad in ["../settings", "..\\x", "a/b", "", "a.b", "C:evil"] {
            assert!(!valid_id(bad), "{bad}");
            assert!(storage.save_conversation(&json!({ "id": bad })).is_err(), "{bad}");
            assert!(storage.delete_conversation(bad).is_err(), "{bad}");
        }
        assert!(valid_id("3f2b6c1e-8a4d-4e0f-9b7a-1c2d3e4f5a6b"));
        assert!(storage.save_conversation(&json!({ "title": "ID なし" })).is_err());
    }

    #[test]
    fn broken_files_are_skipped() {
        let (storage, _dir) = temp_storage("broken");
        storage.save_conversation(&json!({ "id": "ok" })).unwrap();
        fs::write(storage.conversations_dir().join("broken.json"), b"{ not json").unwrap();
        fs::write(storage.conversations_dir().join("note.txt"), b"ignored").unwrap();
        assert_eq!(storage.load().conversations.len(), 1);
    }

    #[test]
    fn named_blobs_round_trip_and_reject_bad_names() {
        let (storage, _dir) = temp_storage("blobs");
        assert_eq!(storage.load_blob("model-seen").unwrap(), Value::Null);
        storage.save_blob("model-seen", &json!({ "a": 1 })).unwrap();
        assert_eq!(storage.load_blob("model-seen").unwrap()["a"], 1);
        assert!(storage.save_blob("../evil", &json!({})).is_err());
        assert!(storage.load_blob("a/b").is_err());
    }

    #[test]
    fn notes_are_markdown_files_a_person_can_open() {
        let (storage, _dir) = temp_storage("notes");
        assert!(storage.list_notes().is_empty());
        assert_eq!(storage.load_note("global").unwrap(), "");
        storage.save_note("global", "# 全体\n\n- 返事は、短く\n").unwrap();
        storage.save_note("ws-1a2b3c4d", "# C:/work\n").unwrap();
        assert_eq!(storage.list_notes(), vec!["global", "ws-1a2b3c4d"]);
        // 置き場所は、memory フォルダの中の、.md のファイル
        assert_eq!(fs::read_to_string(storage.notes_dir().join("global.md")).unwrap(), "# 全体\n\n- 返事は、短く\n");
        // 人が置いた、ほかの種類のファイルは、数えない
        fs::write(storage.notes_dir().join("memo.txt"), b"x").unwrap();
        assert_eq!(storage.list_notes().len(), 2);
        storage.delete_note("global").unwrap();
        storage.delete_note("global").unwrap();
        assert_eq!(storage.list_notes(), vec!["ws-1a2b3c4d"]);
        for bad in ["../settings", "a/b", "", "a.b"] {
            assert!(storage.save_note(bad, "x").is_err(), "{bad}");
            assert!(storage.load_note(bad).is_err(), "{bad}");
            assert!(storage.delete_note(bad).is_err(), "{bad}");
        }
        assert!(storage.save_note("big", &"あ".repeat(400_000)).is_err());
    }

    #[test]
    fn settings_and_app_config_round_trip() {
        let (storage, _dir) = temp_storage("settings");
        assert_eq!(storage.load().settings, Value::Null);
        assert_eq!(storage.load_config(), AppConfig::default());
        storage.save_settings(&json!({ "defaultBudgetUsd": 1.5 })).unwrap();
        storage.save_config(&AppConfig { require_auth: true, ..Default::default() }).unwrap();
        assert_eq!(storage.load().settings["defaultBudgetUsd"], 1.5);
        assert!(storage.load_config().require_auth);
    }

    /// 0.6.11：長さの違う設定の保存が同時に来ても、ファイルは、どれか1つの完全な JSON になる（一時のファイルも残らない）
    #[test]
    fn concurrent_settings_saves_never_mix() {
        let (storage, _dir) = temp_storage("settings-race");
        let storage = std::sync::Arc::new(storage);
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let storage = storage.clone();
                std::thread::spawn(move || {
                    for n in 0..40 {
                        let long = "x".repeat((i * 37 + n * 13) % 300);
                        storage.save_settings(&json!({ "lastSeat": { "modelId": long, "providerId": "p" }, "refreshHours": 1 })).unwrap();
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        let bytes = fs::read(storage.root().join("settings.json")).unwrap();
        let value: Value = serde_json::from_slice(&bytes).expect("settings.json is one whole JSON");
        assert_eq!(value["refreshHours"], 1);
        let left: Vec<_> = fs::read_dir(storage.root()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).collect();
        assert!(left.is_empty());
    }
}
