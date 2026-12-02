//! 0.6.7（C）：アプリのデータの大きさの内訳と、古い実行の記録（作業の記録・画面の写し）を消す。
//! 数えるのは、名前と大きさだけ。フォルダのリンク（ジャンクション・シンボリックリンク）は、たどらない。
//! 会話・作業ノート・キー・ログインは、消さない（ここで消すのは、agent-logs の下の、実行ごとのフォルダだけ）。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;

use crate::agents;

/// 内訳の1つ
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    /// conversations・attachments・records・shots・worktrees・largeKept・browser・webview・other
    pub key: String,
    pub bytes: u64,
    pub files: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSize {
    pub parts: Vec<Part>,
    pub total: u64,
}

/// 消せる（消した）古い実行の記録
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OldRecords {
    /// 実行の数
    pub runs: usize,
    pub bytes: u64,
    pub files: u64,
    /// そのうちの、画面の写しの枚数
    pub shots: u64,
    /// そのうちの、もう無い会話の実行の数（会話を消しても、記録が残っていたもの。0.6.6 まで）
    pub orphans: usize,
}

/// 消した会話の記録は、これより新しければ、消さない（保存の途中の実行を、消さないように）
const ORPHAN_MIN_AGE: Duration = Duration::from_secs(60 * 60);
/// 日数の上限（それより古い、は、実際には無い）
pub const MAX_DAYS: u32 = 3650;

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

/// フォルダの中を数える（大きさ・ファイルの数・いちばん新しい書きかえ）。skip に当たるフォルダは数えない。リンクは、たどらない
fn walk(dir: &Path, skip: &dyn Fn(&Path) -> bool, acc: &mut (u64, u64, Option<SystemTime>)) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if is_link(&meta) {
            continue;
        }
        if meta.is_dir() {
            if !skip(&path) {
                walk(&path, skip, acc);
            }
        } else {
            acc.0 += meta.len();
            acc.1 += 1;
            if let Ok(time) = meta.modified() {
                acc.2 = Some(acc.2.map_or(time, |t| t.max(time)));
            }
        }
    }
}

fn measure(dir: &Path, skip: &dyn Fn(&Path) -> bool) -> (u64, u64, Option<SystemTime>) {
    let mut acc = (0, 0, None);
    if fs::symlink_metadata(dir).map(|m| m.is_dir() && !is_link(&m)).unwrap_or(false) {
        walk(dir, skip, &mut acc);
    }
    acc
}

fn logs_dir(data_root: &Path) -> PathBuf {
    data_root.join("agent-logs")
}

/// agent-logs の下の、実行のフォルダ（名前が実行の ID の形のものだけ）
fn run_dirs(data_root: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = fs::read_dir(logs_dir(data_root)) else { return Vec::new() };
    let mut out: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            let meta = fs::symlink_metadata(e.path()).ok()?;
            (agents::valid_token(&name) && meta.is_dir() && !is_link(&meta)).then(|| (name, e.path()))
        })
        .collect();
    out.sort();
    out
}

/// その実行の、作業用のコピーのフォルダ（今の場所と、前の版の場所）
fn worktree_dirs(data_root: &Path, run_id: &str) -> [PathBuf; 2] {
    [agents::worktrees_root(data_root).join(run_id), data_root.join("worktrees").join(run_id)]
}

/// 会話のファイルに書いてある、実行の ID（アプリ自身のデータを読む。読めないファイルがあれば None：消した会話を見分けられない）
fn known_runs(data_root: &Path) -> Option<HashSet<String>> {
    let mut out = HashSet::new();
    let Ok(entries) = fs::read_dir(data_root.join("conversations")) else { return Some(out) };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
        for run in value.get("runs").and_then(|r| r.as_array()).into_iter().flatten() {
            if let Some(id) = run.get("id").and_then(|v| v.as_str()) {
                out.insert(id.to_string());
            }
        }
    }
    Some(out)
}

/// データの大きさの内訳。webview は、アプリの画面（WebView2）の保存場所（キャッシュなど。アプリのデータとは別の場所）
pub fn data_size(data_root: &Path, webview: Option<&Path>) -> DataSize {
    let mut parts = Vec::new();
    let mut push = |key: &str, (bytes, files, _): (u64, u64, Option<SystemTime>)| parts.push(Part { key: key.to_string(), bytes, files });
    let none = |_: &Path| false;
    push("conversations", measure(&data_root.join("conversations"), &none));
    push("attachments", measure(&data_root.join("attachments"), &none));
    let logs = logs_dir(data_root);
    let is_shots = |p: &Path| p.parent().and_then(Path::parent) == Some(logs.as_path()) && p.file_name().and_then(|n| n.to_str()) == Some("shots");
    push("records", measure(&logs, &is_shots));
    let mut shots = (0, 0, None);
    for (_, dir) in run_dirs(data_root) {
        let (b, f, _) = measure(&dir.join("shots"), &none);
        shots.0 += b;
        shots.1 += f;
    }
    push("shots", shots);
    // 作業用のコピー：この データの実行のものだけ（今の場所は、ホームの下で、ほかの識別子の版と同じ場所のため）
    let mut ids: HashSet<String> = run_dirs(data_root).into_iter().map(|(id, _)| id).collect();
    ids.extend(known_runs(data_root).unwrap_or_default());
    let mut trees = (0, 0, None);
    let legacy = data_root.join("worktrees");
    let (b, f, _) = measure(&legacy, &none);
    trees.0 += b;
    trees.1 += f;
    let root = agents::worktrees_root(data_root);
    if root != legacy {
        for id in ids.iter().filter(|id| agents::valid_token(id)) {
            let (b, f, _) = measure(&root.join(id), &none);
            trees.0 += b;
            trees.1 += f;
        }
    }
    push("worktrees", trees);
    push("largeKept", measure(&data_root.join("large-kept"), &none));
    push("browser", measure(&data_root.join("browser-profile"), &none));
    if let Some(webview) = webview {
        push("webview", measure(webview, &none));
    }
    let named = ["conversations", "attachments", "agent-logs", "worktrees", "large-kept", "browser-profile"];
    let other = measure(data_root, &|p: &Path| p.parent() == Some(data_root) && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| named.contains(&n)));
    push("other", other);
    let total = parts.iter().map(|p| p.bytes).sum();
    DataSize { parts, total }
}

/// 消してよい古い実行の記録を選ぶ：いちばん新しいファイルが days 日より前の実行（と、もう無い会話の、1時間より前の実行）。
/// 作業用のコピーが残っている実行（取り込む・捨てるを、まだ決めていないもの）は、選ばない
fn pick_old(data_root: &Path, days: u32, now: SystemTime) -> (OldRecords, Vec<PathBuf>) {
    let days = days.clamp(1, MAX_DAYS);
    let cutoff = now.checked_sub(Duration::from_secs(u64::from(days) * 24 * 60 * 60));
    let orphan_cutoff = now.checked_sub(ORPHAN_MIN_AGE);
    let known = known_runs(data_root);
    let mut out = OldRecords::default();
    let mut picked = Vec::new();
    for (id, dir) in run_dirs(data_root) {
        if worktree_dirs(data_root, &id).iter().any(|d| d.exists()) {
            continue;
        }
        let (bytes, files, newest) = measure(&dir, &|_| false);
        let older = |limit: Option<SystemTime>| match (newest, limit) {
            (Some(t), Some(limit)) => t < limit,
            // ファイルが1つも無い：フォルダの時刻で見る
            (None, Some(limit)) => fs::metadata(&dir).and_then(|m| m.modified()).map(|t| t < limit).unwrap_or(false),
            _ => false,
        };
        let orphan = known.as_ref().is_some_and(|k| !k.contains(&id));
        if older(cutoff) || (orphan && older(orphan_cutoff)) {
            out.runs += 1;
            out.bytes += bytes;
            out.files += files;
            out.shots += measure(&dir.join("shots"), &|_| false).1;
            if orphan {
                out.orphans += 1;
            }
            picked.push(dir);
        }
    }
    (out, picked)
}

/// 消す前に、何がどれだけ消えるかを数える
pub fn old_records(data_root: &Path, days: u32, now: SystemTime) -> OldRecords {
    pick_old(data_root, days, now).0
}

/// 古い実行の記録を消す（数えたときと同じ決まりで、もう一度選んでから消す）。消せたぶんを返す
pub fn delete_old_records(data_root: &Path, days: u32, now: SystemTime) -> OldRecords {
    let (picked, dirs) = pick_old(data_root, days, now);
    let mut done = OldRecords::default();
    let mut counted = picked;
    for dir in dirs {
        let (bytes, files, _) = measure(&dir, &|_| false);
        let shots = measure(&dir.join("shots"), &|_| false).1;
        if remove_run_dir(data_root, &dir) {
            done.runs += 1;
            done.bytes += bytes;
            done.files += files;
            done.shots += shots;
        }
    }
    // もう無い会話の数は、選んだときの数（消せなかったものがあれば、そのぶんは数えすぎになるが、表示の目安）
    counted.orphans = counted.orphans.min(done.runs);
    done.orphans = counted.orphans;
    done
}

/// 実行の記録のフォルダを消す（agent-logs の真下で、リンクでないものだけ。中のリンクは、リンクだけを外す）
fn remove_run_dir(data_root: &Path, dir: &Path) -> bool {
    let logs = logs_dir(data_root);
    if dir.parent() != Some(logs.as_path()) {
        return false;
    }
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() && !is_link(&meta) => fs::remove_dir_all(dir).is_ok(),
        _ => false,
    }
}

/// 会話を消すとき：その会話の実行の記録（作業の記録・画面の写し）と、とっておいた大きいファイルも消す（会話が無ければ、画面から開けない）
pub fn delete_run_data(data_root: &Path, run_ids: &[String]) {
    for id in run_ids.iter().filter(|id| agents::valid_token(id)) {
        let dir = logs_dir(data_root).join(id);
        remove_run_dir(data_root, &dir);
        let kept = data_root.join("large-kept");
        let target = kept.join(id);
        if let Ok(meta) = fs::symlink_metadata(&target) {
            if meta.is_dir() && !is_link(&meta) && target.parent() == Some(kept.as_path()) {
                let _ = fs::remove_dir_all(&target);
            }
        }
    }
}

/// 会話のファイルから、実行の ID を読む（会話を消す前に）
pub fn runs_of_conversation(data_root: &Path, conv_id: &str) -> Vec<String> {
    if !crate::storage::valid_id(conv_id) {
        return Vec::new();
    }
    let path = data_root.join("conversations").join(format!("{conv_id}.json"));
    let Ok(bytes) = fs::read(&path) else { return Vec::new() };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else { return Vec::new() };
    value.get("runs").and_then(|r| r.as_array()).into_iter().flatten().filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(str::to_string)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (crate::testdir::TestDir, PathBuf) {
        let dir = crate::testdir::TestDir::new("maic-datasize", "t");
        let root = dir.path().to_path_buf();
        fs::create_dir_all(root.join("conversations")).unwrap();
        fs::write(root.join("conversations").join("c1.json"), r#"{"id":"c1","runs":[{"id":"run-old"},{"id":"run-new"},{"id":"run-pending"}]}"#).unwrap();
        for (id, shots) in [("run-old", 2), ("run-new", 1), ("run-pending", 1), ("run-gone", 1)] {
            let d = root.join("agent-logs").join(id);
            fs::create_dir_all(d.join("shots").join("t1")).unwrap();
            fs::write(d.join("t1.jsonl"), "x".repeat(100)).unwrap();
            for i in 0..shots {
                fs::write(d.join("shots").join("t1").join(format!("t1-{i}.png")), "p".repeat(50)).unwrap();
            }
        }
        fs::create_dir_all(root.join("worktrees").join("run-pending").join("t1")).unwrap();
        fs::write(root.join("worktrees").join("run-pending").join("t1").join("a.txt"), "abc").unwrap();
        fs::write(root.join("settings.json"), "{}").unwrap();
        (dir, root)
    }

    #[test]
    fn data_size_splits_records_and_shots() {
        let (_d, root) = setup();
        let size = data_size(&root, None);
        let get = |k: &str| size.parts.iter().find(|p| p.key == k).cloned().unwrap();
        assert_eq!(get("records").bytes, 400);
        assert_eq!(get("shots"), Part { key: "shots".into(), bytes: 250, files: 5 });
        assert_eq!(get("worktrees").bytes, 3);
        assert_eq!(get("other").files, 1);
        assert_eq!(size.total, size.parts.iter().map(|p| p.bytes).sum::<u64>());
    }

    #[test]
    fn old_records_skip_new_and_undecided_runs_and_count_gone_conversations() {
        let (_d, root) = setup();
        // 今から 40 日先を「今」として数える：run-new も古くなるが、作業用のコピーがある run-pending は選ばない
        let later = SystemTime::now() + Duration::from_secs(40 * 24 * 60 * 60);
        let all = old_records(&root, 30, later);
        assert_eq!((all.runs, all.shots, all.orphans), (3, 4, 1));
        // 今：古いものは無いが、消した会話の記録（run-gone）は、1時間たつまで選ばない
        assert_eq!(old_records(&root, 30, SystemTime::now()).runs, 0);
        let soon = SystemTime::now() + Duration::from_secs(2 * 60 * 60);
        let gone = old_records(&root, 30, soon);
        assert_eq!((gone.runs, gone.orphans), (1, 1));
        // 消す：数えたものだけ消える。会話・作業用のコピーは残る
        let done = delete_old_records(&root, 30, soon);
        assert_eq!(done, gone);
        assert!(!root.join("agent-logs").join("run-gone").exists());
        assert!(root.join("agent-logs").join("run-old").exists() && root.join("agent-logs").join("run-pending").exists());
        assert!(root.join("conversations").join("c1.json").exists() && root.join("worktrees").join("run-pending").exists());
    }

    #[test]
    fn deleting_a_conversation_takes_its_run_records() {
        let (_d, root) = setup();
        fs::create_dir_all(root.join("large-kept").join("run-old").join("t1")).unwrap();
        let runs = runs_of_conversation(&root, "c1");
        assert_eq!(runs.len(), 3);
        delete_run_data(&root, &runs);
        assert!(!root.join("agent-logs").join("run-old").exists() && !root.join("large-kept").join("run-old").exists());
        assert!(root.join("agent-logs").join("run-gone").exists());
        // 形の悪い ID は、使わない
        delete_run_data(&root, &["..".to_string(), "../x".to_string()]);
        assert!(root.join("agent-logs").exists());
    }

    #[cfg(windows)]
    #[test]
    fn links_are_not_followed_or_deleted_through() {
        let (_d, root) = setup();
        let outside = root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "keep").unwrap();
        let link = root.join("agent-logs").join("run-gone").join("shots").join("link");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&outside).output().map(|o| o.status.success()).unwrap_or(false);
        if !made {
            return;
        }
        let soon = SystemTime::now() + Duration::from_secs(2 * 60 * 60);
        assert_eq!(old_records(&root, 30, soon).files, 2);
        delete_old_records(&root, 30, soon);
        assert!(outside.join("keep.txt").exists());
    }
}
