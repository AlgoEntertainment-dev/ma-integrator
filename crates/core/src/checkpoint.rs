//! 0.6.17：巻き戻し（チェックポイント）。
//!
//! エージェントの作業（作業用のコピーがあるもの）で、やり取りの1回ごとに（作業者が動き出す前と、終わったあと）、その時点のファイルを控える。
//! - 控えは、アプリ専用の参照 `refs/maic-cp/<実行>/<作業>/<番号>` に置く（人のブランチ・人の索引には触らない。一時の索引で作る）。
//! - 入れるもの：git に入っているファイルと、まだコミットしていない変更・新しいファイル（.gitignore に当たらないもの）、
//!   それに .gitignore に当たる小さなファイル（1つ 1MB まで・合わせて 20MB・500 個まで）。
//! - 入れないもの：大きいファイル（今の「大きいファイル」の決まりのまま）・依存物の置き場（node_modules など）・秘密らしいファイル・
//!   アプリが置いた作業ノートと画面の写し。
//!
//! 戻すときは、先に今の状態を控えてから戻す（「戻すのをやめる」で、その控えに戻せる）。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::agents::{self, valid_token, worktree_dir, AUTHOR_EMAIL, AUTHOR_NAME};
use crate::workspace::{git, git_env};

/// 1つの作業で持つ控えの数（越えたら、いちばん初めのものを残して、古いものから外す）
const MAX_CHECKPOINTS: usize = 200;
/// .gitignore に当たるファイルを入れる上限
const EXTRA_FILE_MAX: u64 = 1024 * 1024;
const EXTRA_TOTAL_MAX: u64 = 20 * 1024 * 1024;
const EXTRA_COUNT_MAX: usize = 500;
/// 1回の git に渡す場所の長さ（Windows のコマンド行の長さの上限より、ずっと小さく）
const ARG_CHARS: usize = 16_000;

pub const ERR_NO_CHECKPOINT: &str = "checkpoint_not_found";
pub const ERR_NO_WORKTREE: &str = "worktree_not_found";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub seq: u32,
    /// 控えた時刻（1970 年からのミリ秒）
    pub at: u64,
    /// 控えのコミット（参照 refs/maic-cp/… が指すもの）
    pub commit: String,
    /// そのときの、作業のブランチの先
    pub head: String,
    /// start（作業者が動き出す前）・end（終わったあと）・before-rewind（戻す前の今の状態）
    pub label: String,
    /// 控えるのにかかった時間（ミリ秒。measurements のため）
    #[serde(default)]
    pub ms: u64,
    /// 控えに入れた、コミットの外のファイルの数
    #[serde(default)]
    pub files: usize,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_default()
}

fn index_file(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    worktree_dir(data_root, run_id, task_id).with_file_name(format!("{task_id}.cp.json"))
}

fn temp_index(data_root: &Path, run_id: &str, task_id: &str) -> PathBuf {
    worktree_dir(data_root, run_id, task_id).with_file_name(format!("{task_id}.cp.idx"))
}

pub fn ref_name(run_id: &str, task_id: &str, seq: u32) -> String {
    format!("refs/maic-cp/{run_id}/{task_id}/{seq}")
}

/// その作業の控え（古い順）
pub fn list(data_root: &Path, run_id: &str, task_id: &str) -> Vec<Checkpoint> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Vec::new();
    }
    fs::read(index_file(data_root, run_id, task_id)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_list(data_root: &Path, run_id: &str, task_id: &str, list: &[Checkpoint]) -> Result<(), String> {
    let file = index_file(data_root, run_id, task_id);
    fs::write(&file, serde_json::to_vec(list).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))
}

/// 場所の一覧を、git に渡せる長さに分ける
fn chunks(paths: &[String]) -> Vec<Vec<&str>> {
    let mut out: Vec<Vec<&str>> = Vec::new();
    let mut size = 0usize;
    for p in paths {
        if out.is_empty() || size + p.len() + 1 > ARG_CHARS {
            out.push(Vec::new());
            size = 0;
        }
        size += p.len() + 1;
        out.last_mut().unwrap().push(p);
    }
    out
}

fn split_z(text: &str) -> Vec<String> {
    text.split('\0').filter(|s| !s.is_empty()).map(str::to_string).collect()
}

/// アプリが置いたもの（作業ノートの写し・画面の写し）は、控えない
fn app_owned(path: &str) -> bool {
    path == agents::NOTES_FILE || path.starts_with(&format!("{}/", agents::SHOTS_DIR)) || path == agents::SHOTS_DIR
}

fn plain_file_size(path: &Path) -> Option<u64> {
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.is_file() && !meta.file_type().is_symlink()).then_some(meta.len())
}

/// .gitignore に当たる、小さいファイル（依存物の置き場・秘密らしいもの・大きいものは入れない）
fn ignored_extras(dir: &Path, env: &[(&str, &Path)]) -> Vec<String> {
    let listed = git_env(dir, &["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], env).unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    let mut total = 0u64;
    let mut keep = |rel: String, size: u64, out: &mut Vec<String>| -> bool {
        if out.len() >= EXTRA_COUNT_MAX || total + size > EXTRA_TOTAL_MAX {
            return false;
        }
        total += size;
        out.push(rel);
        true
    };
    for entry in split_z(&listed) {
        if app_owned(entry.trim_end_matches('/')) || entry.split('/').any(crate::wsconfig::is_dep_dir) {
            continue;
        }
        if let Some(sub) = entry.strip_suffix('/') {
            // まるごと無視されているフォルダ：中を歩く（リンクはたどらない）
            let mut stack = vec![sub.to_string()];
            while let Some(rel_dir) = stack.pop() {
                let Ok(entries) = fs::read_dir(dir.join(&rel_dir)) else { continue };
                for e in entries.flatten() {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let rel = format!("{rel_dir}/{name}");
                    let Ok(meta) = fs::symlink_metadata(e.path()) else { continue };
                    if meta.file_type().is_symlink() || crate::wsconfig::is_dep_dir(&name) {
                        continue;
                    }
                    if meta.is_dir() {
                        stack.push(rel);
                    } else if meta.is_file() && meta.len() <= EXTRA_FILE_MAX && !crate::workspace::is_secret_path(&rel) && !keep(rel, meta.len(), &mut out) {
                        return out;
                    }
                }
            }
            continue;
        }
        if crate::workspace::is_secret_path(&entry) {
            continue;
        }
        if let Some(size) = plain_file_size(&dir.join(&entry)).filter(|s| *s <= EXTRA_FILE_MAX) {
            if !keep(entry, size, &mut out) {
                return out;
            }
        }
    }
    out
}

/// LFS のフィルターを通さずに入れる（git lfs が無い環境でも、控えを作れるように。大きいファイルは、もともと入れない）
const NO_LFS: [&str; 8] = ["-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];

fn git_idx(dir: &Path, idx: &Path, args: &[&str]) -> Result<String, String> {
    let mut all: Vec<&str> = NO_LFS.to_vec();
    all.extend_from_slice(args);
    git_env(dir, &all, &[("GIT_INDEX_FILE", idx)])
}

/// その時点のファイルを控える。作業用のコピーが無い（WSL の中・片付けたあと）ときは、断る
pub fn take(data_root: &Path, run_id: &str, task_id: &str, label: &str) -> Result<Checkpoint, String> {
    if !valid_token(run_id) || !valid_token(task_id) {
        return Err(agents::ERR_BAD_ID.into());
    }
    let dir = worktree_dir(data_root, run_id, task_id);
    if !dir.join(".git").exists() {
        return Err(ERR_NO_WORKTREE.into());
    }
    let started = Instant::now();
    let head = git(&dir, &["rev-parse", "HEAD"])?.trim().to_string();
    let idx = temp_index(data_root, run_id, task_id);
    let _ = fs::remove_file(&idx);
    let result = (|| -> Result<(String, usize), String> {
        git_idx(&dir, &idx, &["read-tree", &head])?;
        let limit = crate::large::limit();
        // まだコミットしていない変更と、新しいファイル（.gitignore に当たらないもの）。大きいものは入れない
        let mut add: Vec<String> = split_z(&git_idx(&dir, &idx, &["ls-files", "-z", "--modified", "--others", "--exclude-standard"])?)
            .into_iter()
            .filter(|p| !app_owned(p) && !crate::workspace::is_secret_path(p))
            .filter(|p| fs::symlink_metadata(dir.join(p)).map(|m| m.file_type().is_symlink() || m.len() <= limit).unwrap_or(false))
            .collect();
        add.sort();
        add.dedup();
        let deleted = split_z(&git_idx(&dir, &idx, &["ls-files", "-z", "--deleted"])?);
        let extras = ignored_extras(&dir, &[("GIT_INDEX_FILE", idx.as_path())]);
        for chunk in chunks(&add) {
            let mut args = vec!["add", "--"];
            args.extend(chunk);
            git_idx(&dir, &idx, &args)?;
        }
        for chunk in chunks(&deleted) {
            let mut args = vec!["rm", "--cached", "-q", "--ignore-unmatch", "--"];
            args.extend(chunk);
            git_idx(&dir, &idx, &args)?;
        }
        for chunk in chunks(&extras) {
            let mut args = vec!["add", "-f", "--"];
            args.extend(chunk);
            git_idx(&dir, &idx, &args)?;
        }
        let files = add.len() + deleted.len() + extras.len();
        let tree = git_idx(&dir, &idx, &["write-tree"])?.trim().to_string();
        let head_tree = git(&dir, &["rev-parse", &format!("{head}^{{tree}}")])?.trim().to_string();
        if tree == head_tree {
            return Ok((head.clone(), 0));
        }
        let message = format!("maic checkpoint {label}");
        let commit = git(&dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "commit-tree", &tree, "-p", &head, "-m", &message])?.trim().to_string();
        Ok((commit, files))
    })();
    let _ = fs::remove_file(&idx);
    let (commit, files) = result?;
    let mut all = list(data_root, run_id, task_id);
    let seq = all.last().map(|c| c.seq + 1).unwrap_or(1);
    git(&dir, &["update-ref", &ref_name(run_id, task_id, seq), &commit])?;
    let checkpoint = Checkpoint { seq, at: now_ms(), commit, head, label: label.to_string(), ms: started.elapsed().as_millis() as u64, files };
    all.push(checkpoint.clone());
    // 多すぎたら、いちばん初めのもの（作業の始まり）を残して、古いものから外す
    while all.len() > MAX_CHECKPOINTS {
        let old = all.remove(1);
        let _ = git(&dir, &["update-ref", "-d", &ref_name(run_id, task_id, old.seq)]);
    }
    save_list(data_root, run_id, task_id, &all)?;
    Ok(checkpoint)
}

/// その時刻の状態の控え：その時刻までの、いちばん新しいもの。無ければ（その時刻には、まだ作業用のコピーが無かった）、いちばん初めのもの
pub fn at_time(data_root: &Path, run_id: &str, task_id: &str, at: u64) -> Option<Checkpoint> {
    let all = list(data_root, run_id, task_id);
    all.iter().rev().find(|c| c.at <= at).or(all.first()).cloned()
}

/// 作業用のコピーのファイルを、その控えの状態に戻す。先に今の状態を控えて、その控えを返す（「戻すのをやめる」で使う）
pub fn restore(data_root: &Path, run_id: &str, task_id: &str, seq: u32) -> Result<Checkpoint, String> {
    let target = list(data_root, run_id, task_id).into_iter().find(|c| c.seq == seq).ok_or(ERR_NO_CHECKPOINT)?;
    let dir = worktree_dir(data_root, run_id, task_id);
    if !dir.join(".git").exists() {
        return Err(ERR_NO_WORKTREE.into());
    }
    // 控えのコミットが無くなっていたら（人が参照を消した、など）、触らない
    git(&dir, &["cat-file", "-e", &format!("{}^{{commit}}", target.commit)]).map_err(|_| ERR_NO_CHECKPOINT.to_string())?;
    let undo = take(data_root, run_id, task_id, "before-rewind")?;
    // 作業のブランチを、そのときの先に戻す（git に入っているファイルが戻る）
    git(&dir, &["reset", "--hard", "-q", &target.head])?;
    // そのあとで作られた、まだ git に入っていないファイル（.gitignore に当たらないもの）を外す。今の状態は、上で控えてある。
    // 大きいファイル（控えに入らないもの）と、アプリが置いたものは、残す
    let limit = crate::large::limit();
    // 秘密らしいファイルも、控えに入らないので、残す
    for path in split_z(&git(&dir, &["ls-files", "-z", "--others", "--exclude-standard"])?).into_iter().filter(|p| !app_owned(p) && !crate::workspace::is_secret_path(p)) {
        let file = dir.join(&path);
        if fs::symlink_metadata(&file).is_ok_and(|m| m.file_type().is_symlink() || (m.is_file() && m.len() <= limit)) {
            let _ = fs::remove_file(&file);
        }
    }
    if target.commit != target.head {
        // そのとき、まだコミットしていなかった変更と、.gitignore に当たる小さなファイルを、一時の索引から書き出す（人の索引には触らない）
        let idx = temp_index(data_root, run_id, task_id);
        let _ = fs::remove_file(&idx);
        let result = (|| -> Result<(), String> {
            git_idx(&dir, &idx, &["read-tree", &target.commit])?;
            let changed = split_z(&git(&dir, &["diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", &target.head, &target.commit])?);
            for chunk in chunks(&changed) {
                let mut args = vec!["checkout-index", "-f", "-q", "--"];
                args.extend(chunk);
                git_idx(&dir, &idx, &args)?;
            }
            // そのときには消えていたファイル（git に入っているもの）
            for path in split_z(&git(&dir, &["diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", &target.head, &target.commit])?) {
                let file = dir.join(&path);
                if fs::symlink_metadata(&file).is_ok_and(|m| !m.is_dir()) {
                    let _ = fs::remove_file(&file);
                }
            }
            Ok(())
        })();
        let _ = fs::remove_file(&idx);
        result?;
    }
    Ok(undo)
}

/// その実行（task_id があれば、その作業）の控えを、全部外す（作業用のコピーを片付けるとき）
pub fn drop_refs(workspace: &Path, data_root: &Path, run_id: &str, task_id: Option<&str>) {
    if !valid_token(run_id) || task_id.is_some_and(|t| !valid_token(t)) {
        return;
    }
    let prefix = match task_id {
        Some(task) => format!("refs/maic-cp/{run_id}/{task}/"),
        None => format!("refs/maic-cp/{run_id}/"),
    };
    for name in git(workspace, &["for-each-ref", "--format=%(refname)", &prefix]).unwrap_or_default().lines().map(str::trim).filter(|l| l.starts_with(&prefix)) {
        let _ = git(workspace, &["update-ref", "-d", name]);
    }
    match task_id {
        Some(task) => {
            let _ = fs::remove_file(index_file(data_root, run_id, task));
        }
        None => {
            for task in agents::run_task_ids(data_root, run_id) {
                let _ = fs::remove_file(index_file(data_root, run_id, &task));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir::TestDir;

    fn repo() -> TestDir {
        let dir = TestDir::new("maic-cp", "ws");
        git(&dir, &["init", "-q", "-b", "main"]).unwrap();
        fs::write(dir.join(".gitignore"), "*.local\nnode_modules/\n.env\n").unwrap();
        fs::write(dir.join("a.txt"), "1").unwrap();
        git(&dir, &["add", "-A"]).unwrap();
        git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]).unwrap();
        dir
    }

    fn read(dir: &Path, name: &str) -> Option<String> {
        fs::read_to_string(dir.join(name)).ok()
    }

    #[test]
    fn rewind_restores_files_and_can_be_undone_without_touching_other_refs() {
        let ws = repo();
        let data = TestDir::new("maic-cp", "data");
        let dir = agents::prepare_worktree(&data, &ws, "r1", "t1", &[], None).unwrap();
        // 1回目の状態：変更・新しいファイル・無視される小さなファイル・依存物・秘密らしいファイル
        fs::write(dir.join("a.txt"), "2").unwrap();
        fs::write(dir.join("new.txt"), "n").unwrap();
        fs::write(dir.join("x.local"), "L1").unwrap();
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        fs::write(dir.join("node_modules/m.js"), "m").unwrap();
        fs::write(dir.join(".env"), "KEY=1").unwrap();
        let first = take(&data, "r1", "t1", "start").unwrap();
        assert_ne!(first.commit, first.head);
        // 控えに、秘密らしいファイルと依存物は入らない
        let tree = git(&dir, &["ls-tree", "-r", "--name-only", &first.commit]).unwrap();
        assert!(tree.contains("x.local") && tree.contains("new.txt") && !tree.contains(".env") && !tree.contains("node_modules"));
        // 2回目：書き換え・消す・足す（コミットもする）
        fs::write(dir.join("a.txt"), "3").unwrap();
        fs::remove_file(dir.join("new.txt")).unwrap();
        fs::write(dir.join("x.local"), "L2").unwrap();
        fs::write(dir.join("other.txt"), "o").unwrap();
        agents::commit_task(&data, "r1", "t1", "maic: t1").unwrap();
        take(&data, "r1", "t1", "end").unwrap();
        // まだ git に入っていない、秘密らしいファイル（控えに入らないので、戻しても消さない）
        fs::write(dir.join("api.secret.txt"), "S").unwrap();
        let branch_before = git(&ws, &["rev-parse", "main"]).unwrap();
        // 1回目に戻す
        let undo = restore(&data, "r1", "t1", first.seq).unwrap();
        assert_eq!(read(&dir, "a.txt").as_deref(), Some("2"));
        assert_eq!(read(&dir, "new.txt").as_deref(), Some("n"));
        assert_eq!(read(&dir, "x.local").as_deref(), Some("L1"));
        assert_eq!(read(&dir, "other.txt"), None);
        // 依存物と秘密らしいファイルは、そのまま
        assert!(dir.join("node_modules/m.js").exists() && dir.join(".env").exists() && dir.join("api.secret.txt").exists());
        // 人のブランチには触らない
        assert_eq!(git(&ws, &["rev-parse", "main"]).unwrap(), branch_before);
        // 戻すのをやめる
        restore(&data, "r1", "t1", undo.seq).unwrap();
        assert_eq!(read(&dir, "a.txt").as_deref(), Some("3"));
        assert_eq!(read(&dir, "new.txt"), None);
        assert_eq!(read(&dir, "x.local").as_deref(), Some("L2"));
        assert_eq!(read(&dir, "other.txt").as_deref(), Some("o"));
        // 時刻から選ぶ：その時刻より前のものが無ければ、いちばん初め
        assert_eq!(at_time(&data, "r1", "t1", 0).map(|c| c.seq), Some(first.seq));
        assert_eq!(at_time(&data, "r1", "t1", u64::MAX).map(|c| c.seq), list(&data, "r1", "t1").last().map(|c| c.seq));
        // 片付けると、参照も消える
        drop_refs(&ws, &data, "r1", None);
        assert!(git(&ws, &["for-each-ref", "refs/maic-cp/"]).unwrap().trim().is_empty());
        assert!(list(&data, "r1", "t1").is_empty());
    }

    /// 0.6.17：大きい作業場所での控えの時間（measurements 用。ふだんは動かさない：cargo test -p maic-core --lib checkpoint_speed -- --ignored --nocapture）
    #[test]
    #[ignore]
    fn checkpoint_speed_on_a_big_workspace() {
        let root = TestDir::new("maic-cp-speed", "big");
        let workspace = root.join("ws");
        let data = root.join("data");
        fs::create_dir_all(&workspace).unwrap();
        // 追っているファイル 20,000（各 2KB・約 40MB）と、node_modules（無視・控えに入れない）の 20,000 ファイル
        for d in 0..200 {
            let dir = workspace.join("src").join(format!("d{d:03}"));
            fs::create_dir_all(&dir).unwrap();
            for f in 0..100 {
                fs::write(dir.join(format!("f{f:03}.txt")), format!("{d}-{f}\n").repeat(300)).unwrap();
            }
        }
        for d in 0..200 {
            let dir = workspace.join("node_modules").join(format!("p{d:03}"));
            fs::create_dir_all(&dir).unwrap();
            for f in 0..100 {
                fs::write(dir.join(format!("i{f:03}.js")), "module.exports = 1\n").unwrap();
            }
        }
        fs::write(workspace.join(".gitignore"), "node_modules/\n").unwrap();
        crate::workspace::git(&workspace, &["init", "-q", "-b", "main"]).unwrap();
        crate::workspace::git(&workspace, &["add", "-A"]).unwrap();
        crate::workspace::git(&workspace, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]).unwrap();
        let wt = agents::prepare_worktree(&data, &workspace, "runspeed", "t1", &[], None).unwrap();
        // node_modules は、作業用のコピーにも置く（準備の台本が入れたもの）
        for d in 0..200 {
            let dir = wt.join("node_modules").join(format!("p{d:03}"));
            fs::create_dir_all(&dir).unwrap();
            for f in 0..100 {
                fs::write(dir.join(format!("i{f:03}.js")), "module.exports = 1\n").unwrap();
            }
        }
        let first = take(&data, "runspeed", "t1", "start").unwrap();
        // 作業者が 200 ファイルを書き換え、50 ファイルを足した
        for f in 0..200 {
            fs::write(wt.join("src").join(format!("d{:03}", f % 200)).join(format!("f{:03}.txt", f / 2)), "changed\n").unwrap();
        }
        for f in 0..50 {
            fs::write(wt.join(format!("new{f}.txt")), "new\n").unwrap();
        }
        let second = take(&data, "runspeed", "t1", "end").unwrap();
        let started = std::time::Instant::now();
        let undo = restore(&data, "runspeed", "t1", first.seq).unwrap();
        let restore_ms = started.elapsed().as_millis();
        println!("CHECKPOINT_SPEED start={}ms ({} files) end={}ms ({} files) restore={}ms (undo snapshot {}ms)", first.ms, first.files, second.ms, second.files, restore_ms, undo.ms);
        assert!(!wt.join("new0.txt").exists());
        drop_refs(&workspace, &data, "runspeed", None);
    }
}
