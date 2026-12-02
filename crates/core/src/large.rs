//! 0.6.4（A）：大きいファイルを git に入れない。
//!
//! - コミットする前に、コミットに入るファイル（インデックスの中身）の大きさを見る。上限（既定 50MB。設定で変えられる）を超えたものは入れない
//! - Git LFS：作業場所が .gitattributes で filter=lfs を使い、git lfs が入っていれば、git add のときに LFS の小さい指し示しになる。
//!   中身の大きさで見るので、LFS で入ったものは上限に当たらない（利用者の git の設定は変えず、その回の git にだけ -c で渡す）
//! - 作業者が自分で add・コミットしていても、作業の始まりからのコミットをまとめ直して、外す（作業のブランチは、アプリのもの）
//! - 外したファイルは、作業用のコピーに残る。取り込みのときに、作業場所の同じ場所へ写す
//! - push の前に、送るコミットに 100MiB を超えるファイルが無いかを見る（GitHub が断る大きさ）

use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// 既定の上限（MB）。GitHub は 50MiB を超えると注意を出し、100MiB を超えると断る
pub const DEFAULT_LIMIT_MB: u64 = 50;
/// 設定で選べる上限の幅（MB）。100MB より上は、GitHub が断る大きさに近いので、選ばせない
pub const MIN_LIMIT_MB: u64 = 1;
pub const MAX_LIMIT_MB: u64 = 95;
/// GitHub が push を断る大きさ（100MiB を超えるもの）
pub const PUSH_LIMIT: u64 = 100 * 1024 * 1024;

static LIMIT_MB: AtomicU64 = AtomicU64::new(DEFAULT_LIMIT_MB);

/// 上限を変える（設定の画面から）。幅の外は、幅に収める
pub fn set_limit_mb(mb: u64) -> u64 {
    let mb = clamp_mb(mb);
    LIMIT_MB.store(mb, Ordering::SeqCst);
    mb
}

pub fn clamp_mb(mb: u64) -> u64 {
    mb.clamp(MIN_LIMIT_MB, MAX_LIMIT_MB)
}

pub fn limit_mb() -> u64 {
    LIMIT_MB.load(Ordering::SeqCst)
}

/// 上限（バイト）。MB は 1,000,000 バイトで数える（MiB より小さいので、安全な側）
pub fn limit() -> u64 {
    limit_mb() * 1_000_000
}

/// git に入れなかった、大きいファイル
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFile {
    /// 作業用のコピーの中の場所（/ 区切り）
    pub path: String,
    pub size: u64,
    /// 取り込みのときに写した先（作業場所の中の場所）。同じ場所に別のファイルがあれば、名前を変えて写す
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copied_to: Option<String>,
    /// 写せなかった理由
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// `git ls-tree -r -l -z` の出力を読む（場所・blob・大きさ）。blob でないもの（サブモジュールなど）は飛ばす
pub fn parse_tree(text: &str) -> Vec<(String, String, u64)> {
    let mut out = Vec::new();
    for entry in text.split('\0').filter(|e| !e.is_empty()) {
        let Some((meta, path)) = entry.split_once('\t') else { continue };
        let fields: Vec<&str> = meta.split_whitespace().collect();
        if let [_, "blob", sha, size] = fields.as_slice() {
            if let Ok(size) = size.parse::<u64>() {
                out.push((path.to_string(), sha.to_string(), size));
            }
        }
    }
    out
}

/// git lfs が使えるとき、その回の git に渡す設定（`git lfs install` と同じ値。利用者の設定ファイルは変えない）
pub fn lfs_config(git: &dyn Fn(&[&str]) -> Result<String, String>) -> Vec<&'static str> {
    if git(&["lfs", "version"]).is_err() {
        return Vec::new();
    }
    vec!["-c", "filter.lfs.clean=git-lfs clean -- %f", "-c", "filter.lfs.smudge=git-lfs smudge -- %f", "-c", "filter.lfs.process=git-lfs filter-process", "-c", "filter.lfs.required=true"]
}

/// from..HEAD のコミットに、上限を超える中身があるか（from から届く中身は数えない）
fn history_has_large(git: &dyn Fn(&[&str]) -> Result<String, String>, from: &str, limit: u64) -> Result<bool, String> {
    let filter = format!("--filter=blob:limit={}", limit + 1);
    let range = format!("{from}..HEAD");
    let listed = git(&["rev-list", "--objects", &filter, "--filter-print-omitted", &range])?;
    Ok(listed.lines().any(|l| l.starts_with('~')))
}

/// 作業者のコミットに大きい中身があれば、作業の始まり（依存の作業を合わせたあと）まで戻して、変更をまとめ直す。
/// 戻すのは HEAD だけ（--soft）。作業用のコピーとインデックスの中身は、そのまま。まとめ直したら true
pub fn squash_if_large(git: &dyn Fn(&[&str]) -> Result<String, String>, base: &str) -> Result<bool, String> {
    let limit = limit();
    if !history_has_large(git, base, limit)? {
        return Ok(false);
    }
    // 依存の作業を合わせたコミット（いちばん新しいマージ）より前には戻らない。合わせた作業の中身は、もう外してある
    let range = format!("{base}..HEAD");
    let merge = git(&["rev-list", "--first-parent", "--merges", "-n", "1", &range])?.trim().to_string();
    let target = if merge.is_empty() { base.to_string() } else { merge };
    if !history_has_large(git, &target, limit)? {
        return Ok(false);
    }
    git(&["reset", "--soft", "--quiet", &target])?;
    Ok(true)
}

/// インデックスの中で、上限を超えるもの（作業の始まりと同じ中身のものは除く。もともとリポジトリにあるファイル）を、
/// コミットに入れないよう、インデックスから外す（作業用のコピーのファイルは、そのまま）。外したものを返す
pub fn unstage_large(git: &dyn Fn(&[&str]) -> Result<String, String>, base: &str) -> Result<Vec<LargeFile>, String> {
    let limit = limit();
    let tree = git(&["write-tree"])?.trim().to_string();
    let big: Vec<(String, String, u64)> = parse_tree(&git(&["ls-tree", "-r", "-l", "-z", &tree])?).into_iter().filter(|(_, _, size)| *size > limit).collect();
    if big.is_empty() {
        return Ok(Vec::new());
    }
    let mut args = vec!["ls-tree", "-r", "-l", "-z", base, "--"];
    args.extend(big.iter().map(|(p, _, _)| p.as_str()));
    let before = parse_tree(&git(&args).unwrap_or_default());
    let fresh: Vec<&(String, String, u64)> = big.iter().filter(|(p, sha, _)| !before.iter().any(|(bp, bsha, _)| bp == p && bsha == sha)).collect();
    if fresh.is_empty() {
        return Ok(Vec::new());
    }
    // HEAD の形に戻す（HEAD に無いファイルなら、インデックスから外れる。作業用のコピーのファイルは消えない）
    for chunk in fresh.chunks(100) {
        let mut args = vec!["reset", "-q", "HEAD", "--"];
        args.extend(chunk.iter().map(|(p, _, _)| p.as_str()));
        git(&args)?;
    }
    Ok(fresh.into_iter().map(|(path, _, size)| LargeFile { path: path.clone(), size: *size, ..Default::default() }).collect())
}

/// 送るコミット（local のうち、origin にまだ無いもの）に、100MiB を超える中身があれば、その場所と大きさ
pub fn too_large_to_push(git: &dyn Fn(&[&str]) -> Result<String, String>, local: &str) -> Result<Vec<LargeFile>, String> {
    let filter = format!("--filter=blob:limit={}", PUSH_LIMIT + 1);
    let listed = git(&["rev-list", "--objects", &filter, "--filter-print-omitted", local, "--not", "--remotes=origin"])?;
    let mut out = Vec::new();
    for sha in listed.lines().filter_map(|l| l.strip_prefix('~')).map(str::trim).take(20) {
        let size = git(&["cat-file", "-s", sha]).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
        // どのファイルかは、その中身を入れたコミットの中から探す
        let commit = git(&["log", "-1", "--format=%H", &format!("--find-object={sha}"), local]).unwrap_or_default().trim().to_string();
        let path = if commit.is_empty() { None } else { parse_tree(&git(&["ls-tree", "-r", "-l", "-z", &commit]).unwrap_or_default()).into_iter().find(|(_, s, _)| s == sha).map(|(p, _, _)| p) };
        out.push(LargeFile { path: path.unwrap_or_else(|| sha.to_string()), size, ..Default::default() });
    }
    Ok(out)
}

/// 大きさを、人が読む形に（MB）
pub fn mb(size: u64) -> String {
    format!("{:.1}MB", size as f64 / 1_000_000.0)
}

/// 作業場所の中で、写す先を決める。同じ場所に同じ大きさのものがあれば、そこ（写さない）。別のものがあれば、名前に印を付ける
pub fn copy_target(workspace: &std::path::Path, path: &str, size: u64, mark: &str) -> (String, bool) {
    let dest = workspace.join(path);
    match std::fs::metadata(&dest) {
        Err(_) => (path.to_string(), true),
        Ok(meta) if meta.len() == size => (path.to_string(), false),
        Ok(_) => {
            let (dir, name) = path.rsplit_once('/').map(|(d, n)| (format!("{d}/"), n)).unwrap_or((String::new(), path));
            let renamed = match name.rsplit_once('.') {
                Some((stem, ext)) if !stem.is_empty() => format!("{dir}{stem}.maic-{mark}.{ext}"),
                _ => format!("{dir}{name}.maic-{mark}"),
            };
            (renamed, true)
        }
    }
}

/// 作業場所の .gitignore に、その場所を足す（人がボタンを押したときだけ）。もうあるものは足さない。足した行を返す
pub fn add_to_gitignore(workspace: &std::path::Path, paths: &[String]) -> Result<Vec<String>, String> {
    let file = workspace.join(".gitignore");
    let current = std::fs::read_to_string(&file).unwrap_or_default();
    let have: Vec<&str> = current.lines().map(str::trim).collect();
    let mut added = Vec::new();
    for path in paths {
        let clean = path.trim().trim_start_matches('/');
        // 作業場所の外を指すもの・空のもの・記号で別の意味になるものは足さない
        if clean.is_empty() || clean.split('/').any(|p| p == ".." || p.is_empty()) || clean.contains(['\\', '\n', '\r', '!', '#', '*', '?', '[']) {
            continue;
        }
        let line = format!("/{clean}");
        if !have.contains(&line.as_str()) && !added.contains(&line) {
            added.push(line);
        }
    }
    if added.is_empty() {
        return Ok(added);
    }
    let mut text = current.clone();
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!("# {}：大きいので git に入れていないファイル\n", crate::app::DISPLAY_NAME));
    for line in &added {
        text.push_str(line);
        text.push('\n');
    }
    std::fs::write(&file, text).map_err(|e| format!("storage: {e}"))?;
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tree_listing_is_read_with_sizes_and_paths_with_spaces() {
        let text = "100644 blob aaa    3000\tassets/big model.glb\x00160000 commit bbb       -\tsub\x00100644 blob ccc       3\ts.txt\0";
        assert_eq!(parse_tree(text), vec![("assets/big model.glb".into(), "aaa".into(), 3000), ("s.txt".into(), "ccc".into(), 3)]);
    }

    #[test]
    fn the_limit_stays_in_range() {
        // 上限は、アプリ全体で1つ（ほかの試験とぶつからないよう、ここでは変えない）
        assert_eq!(clamp_mb(0), MIN_LIMIT_MB);
        assert_eq!(clamp_mb(500), MAX_LIMIT_MB);
        assert_eq!(clamp_mb(DEFAULT_LIMIT_MB), DEFAULT_LIMIT_MB);
    }

    #[test]
    fn gitignore_lines_are_added_once_and_odd_paths_are_skipped() {
        let dir = std::env::temp_dir().join(format!("maic-large-ignore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".gitignore"), "node_modules\n/assets/a.glb").unwrap();
        let added = add_to_gitignore(&dir, &["assets/a.glb".into(), "assets/b.mp4".into(), "../x".into(), "a*b".into(), "assets/b.mp4".into()]).unwrap();
        assert_eq!(added, vec!["/assets/b.mp4".to_string()]);
        let text = std::fs::read_to_string(dir.join(".gitignore")).unwrap();
        assert!(text.starts_with("node_modules\n/assets/a.glb\n# "), "{text}");
        assert!(text.ends_with("/assets/b.mp4\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_different_file_already_in_place_gets_a_marked_name() {
        let dir = std::env::temp_dir().join(format!("maic-large-target-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("assets").join("m.glb"), b"12345").unwrap();
        assert_eq!(copy_target(&dir, "assets/new.glb", 9, "r1"), ("assets/new.glb".into(), true));
        assert_eq!(copy_target(&dir, "assets/m.glb", 5, "r1"), ("assets/m.glb".into(), false));
        assert_eq!(copy_target(&dir, "assets/m.glb", 9, "r1"), ("assets/m.maic-r1.glb".into(), true));
        assert_eq!(copy_target(&dir, "assets/m.glb", 9, "r1").0, "assets/m.maic-r1.glb");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
