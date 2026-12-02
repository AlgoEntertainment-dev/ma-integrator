//! 0.6.17：作業場所ごとの「準備の台本・写すファイル・片づけの台本」。
//!
//! 2段にする：
//! - 共有の設定：作業場所の `.multiaichat/workspace.json`（リポジトリに入れて共有できる）。
//!   人が中身を確かめて OK した中身（SHA-256 が同じもの）だけを使う。作業者やほかの人が書き換えたら、また OK が要る
//!   （クローンしただけのリポジトリの台本を、黙って動かさないため）。
//! - 自分だけの上書き：アプリのデータの作業場所の決まり（WorkspaceCommands。git に入らない）。項目ごとに、こちらが先。
//!
//! 設定は、いつも元の作業場所（作業用のコピーではない）から読む。作業者が作業用のコピーの中で書き換えても、その回には効かない。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::agents::{valid_command, WorkspaceCommands};

pub const SHARED_DIR: &str = ".multiaichat";
pub const SHARED_FILE: &str = "workspace.json";
/// 共有の設定の大きさの上限
const MAX_SHARED_BYTES: u64 = 16 * 1024;
/// 写すファイルのパターンの数と長さの上限
pub const MAX_PATTERNS: usize = 50;
const MAX_PATTERN_LEN: usize = 200;
/// 写すときの上限（見るファイルの数・写すファイルの数・1つの大きさ・合計の大きさ）
const MAX_VISIT: usize = 200_000;
const MAX_COPY_FILES: usize = 5_000;
const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;
const MAX_COPY_BYTES: u64 = 1024 * 1024 * 1024;
/// 画面に出す名前の数
const LIST_LIMIT: usize = 50;

pub const ERR_BAD_PATTERN: &str = "workspace_bad_pattern";
pub const ERR_SHARED_LINK: &str = "workspace_shared_link";
pub const ERR_SHARED_TOO_BIG: &str = "workspace_shared_too_big";
pub const ERR_SHARED_BAD: &str = "workspace_shared_bad";

/// 共有の設定の中身
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SharedConfig {
    pub setup: Option<String>,
    pub copy: Vec<String>,
    pub cleanup: Option<String>,
}

impl SharedConfig {
    /// 形を確かめる（台本は、今の「使ってよいコマンド」と同じ形。パターンは、作業場所の中の相対の場所だけ）
    pub fn checked(self) -> Result<SharedConfig, String> {
        let tidy = |c: Option<String>| c.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let (setup, cleanup) = (tidy(self.setup), tidy(self.cleanup));
        if setup.iter().chain(cleanup.iter()).any(|c| !valid_command(c)) {
            return Err(crate::agents::ERR_BAD_COMMAND.into());
        }
        Ok(SharedConfig { setup, copy: checked_patterns(&self.copy)?, cleanup })
    }
}

/// 画面に出す、共有の設定の様子
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedView {
    /// 作業場所の中の場所（いつも .multiaichat/workspace.json）
    pub path: String,
    pub exists: bool,
    pub config: Option<SharedConfig>,
    pub hash: Option<String>,
    /// 人が、この中身を確かめて OK したか
    pub approved: bool,
    /// 読めなかった・形が違う理由
    pub error: Option<String>,
}

/// パターンを確かめて、整える（空の行は外す。同じものは1つに）
pub fn checked_patterns(patterns: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for p in patterns.iter().map(|p| p.trim().replace('\\', "/")) {
        if p.is_empty() {
            continue;
        }
        if !valid_pattern(&p) {
            return Err(ERR_BAD_PATTERN.into());
        }
        if !out.contains(&p) {
            out.push(p);
        }
    }
    if out.len() > MAX_PATTERNS {
        return Err(ERR_BAD_PATTERN.into());
    }
    Ok(out)
}

/// パターンは、作業場所の中の相対の場所だけ（絶対の場所・ドライブ・..・.git の中は断る）
pub fn valid_pattern(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= MAX_PATTERN_LEN
        && !p.starts_with('/')
        && !p.contains(':')
        && !p.chars().any(|c| c.is_control() || matches!(c, '<' | '>' | '|' | '"'))
        && p.trim_end_matches('/').split('/').all(|seg| !seg.is_empty() && seg != ".." && seg != "." && !seg.eq_ignore_ascii_case(".git"))
}

fn shared_path(workspace: &Path) -> PathBuf {
    workspace.join(SHARED_DIR).join(SHARED_FILE)
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

pub fn hash_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// 共有の設定を読む（無ければ None）。フォルダとファイルがリンクなら、たどらずに断る
pub fn read_shared(workspace: &Path) -> Result<Option<(SharedConfig, String)>, String> {
    let dir = workspace.join(SHARED_DIR);
    match fs::symlink_metadata(&dir) {
        Err(_) => return Ok(None),
        Ok(meta) if is_link(&meta) => return Err(ERR_SHARED_LINK.into()),
        Ok(meta) if !meta.is_dir() => return Ok(None),
        Ok(_) => {}
    }
    let file = shared_path(workspace);
    let meta = match fs::symlink_metadata(&file) {
        Err(_) => return Ok(None),
        Ok(meta) => meta,
    };
    if is_link(&meta) || !meta.is_file() {
        return Err(ERR_SHARED_LINK.into());
    }
    if meta.len() > MAX_SHARED_BYTES {
        return Err(ERR_SHARED_TOO_BIG.into());
    }
    let bytes = fs::read(&file).map_err(|e| format!("storage: {e}"))?;
    let hash = hash_hex(&bytes);
    let text = String::from_utf8_lossy(&bytes);
    let config: SharedConfig = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| ERR_SHARED_BAD.to_string())?;
    Ok(Some((config.checked()?, hash)))
}

/// 画面に出す形
pub fn shared_view(workspace: &Path, commands: &WorkspaceCommands) -> SharedView {
    let path = format!("{SHARED_DIR}/{SHARED_FILE}");
    match read_shared(workspace) {
        Ok(None) => SharedView { path, ..Default::default() },
        Ok(Some((config, hash))) => {
            let approved = commands.shared_ok.as_deref() == Some(hash.as_str());
            SharedView { path, exists: true, config: Some(config), hash: Some(hash), approved, error: None }
        }
        Err(e) => SharedView { path, exists: true, error: Some(e), ..Default::default() },
    }
}

/// 共有の設定を書く（人が設定の画面で書いたとき）。書いた中身の SHA-256 を返す（人が書いたので、そのまま OK にする）
pub fn write_shared(workspace: &Path, config: SharedConfig) -> Result<String, String> {
    let config = config.checked()?;
    let dir = workspace.join(SHARED_DIR);
    match fs::symlink_metadata(&dir) {
        Ok(meta) if is_link(&meta) || !meta.is_dir() => return Err(ERR_SHARED_LINK.into()),
        Ok(_) => {}
        Err(_) => fs::create_dir_all(&dir).map_err(|e| format!("storage: {e}"))?,
    }
    let file = shared_path(workspace);
    if let Ok(meta) = fs::symlink_metadata(&file) {
        if is_link(&meta) || !meta.is_file() {
            return Err(ERR_SHARED_LINK.into());
        }
    }
    let mut text = serde_json::to_string_pretty(&config).map_err(|e| format!("storage: {e}"))?;
    text.push('\n');
    fs::write(&file, text.as_bytes()).map_err(|e| format!("storage: {e}"))?;
    Ok(hash_hex(text.as_bytes()))
}

/// 実際に使う決まり：項目ごとに、自分だけの上書きが先。無ければ、人が OK した共有の設定
pub fn effective(workspace: &Path, commands: &WorkspaceCommands) -> WorkspaceCommands {
    let mut out = commands.clone();
    if let Ok(Some((shared, hash))) = read_shared(workspace) {
        if commands.shared_ok.as_deref() == Some(hash.as_str()) {
            if out.setup.is_none() {
                out.setup = shared.setup;
            }
            if out.copy.is_empty() {
                out.copy = shared.copy;
            }
            if out.cleanup.is_none() {
                out.cleanup = shared.cleanup;
            }
        }
    }
    out
}

// ---- 写すファイル ----

/// 写した結果（作業のカードに出す）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CopyReport {
    /// 写したファイル（初めの 50 まで）
    pub copied: Vec<String>,
    pub copied_count: usize,
    pub bytes: u64,
    /// 秘密らしいので、写さなかったファイル（初めの 50 まで）
    pub secret: Vec<String>,
    pub secret_count: usize,
    /// リンク・大きすぎる・読めないなどで、写さなかったファイルの数
    pub skipped: usize,
    /// 上限に当たって、途中でやめた
    pub truncated: bool,
}

/// 1つの区切り（/ の間）の中で、* と ? を当てる
fn seg_match(pat: &[u8], name: &[u8]) -> bool {
    let (mut p, mut n) = (0usize, 0usize);
    let (mut star, mut mark) = (None::<usize>, 0usize);
    while n < name.len() {
        if p < pat.len() && (pat[p] == b'?' || pat[p].eq_ignore_ascii_case(&name[n])) {
            p += 1;
            n += 1;
        } else if p < pat.len() && pat[p] == b'*' {
            star = Some(p);
            mark = n;
            p += 1;
        } else if let Some(s) = star {
            p = s + 1;
            mark += 1;
            n = mark;
        } else {
            return false;
        }
    }
    while p < pat.len() && pat[p] == b'*' {
        p += 1;
    }
    p == pat.len()
}

fn segs_match(pat: &[&str], path: &[&str]) -> bool {
    match pat.first() {
        None => path.is_empty(),
        Some(&"**") => (0..=path.len()).any(|i| segs_match(&pat[1..], &path[i..])),
        Some(p) => !path.is_empty() && seg_match(p.as_bytes(), path[0].as_bytes()) && segs_match(&pat[1..], &path[1..]),
    }
}

/// パターンが、そのファイル（作業場所からの相対の場所。/ 区切り）に当たるか。
/// / を含まないパターンは、どの深さのファイルの名前にも当てる（.gitignore と同じ考え）。/ で終わるパターンは、そのフォルダの中の全部
pub fn pattern_matches(pattern: &str, rel: &str) -> bool {
    let rel_segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    let dir_only = pattern.ends_with('/');
    let pattern = pattern.trim_end_matches('/');
    let mut pat: Vec<&str> = pattern.split('/').collect();
    if !pattern.contains('/') && !dir_only {
        return rel_segs.last().is_some_and(|name| seg_match(pattern.as_bytes(), name.as_bytes()));
    }
    if !pattern.contains('/') {
        pat.insert(0, "**");
    }
    if dir_only {
        pat.push("**");
    }
    segs_match(&pat, &rel_segs)
}

/// そのフォルダの下に、パターンに当たるものが、ありえるか（無ければ、中を見ない）
fn could_match_under(pattern: &str, dir_segs: &[&str]) -> bool {
    let dir_only = pattern.ends_with('/');
    let pattern = pattern.trim_end_matches('/');
    if !pattern.contains('/') {
        // 名前だけのパターン：依存物・作ったものの置き場は、名前で指したとき以外は、中を見ない
        return !dir_segs.iter().any(|s| DEP_DIRS.iter().any(|d| s.eq_ignore_ascii_case(d))) || dir_only;
    }
    let pat: Vec<&str> = pattern.split('/').collect();
    prefix_possible(&pat, dir_segs)
}

/// パターンの頭が、そのフォルダまでの道に当たりうるか
fn prefix_possible(pat: &[&str], dir: &[&str]) -> bool {
    match (pat.first(), dir.first()) {
        (_, None) => true,
        (None, Some(_)) => false,
        (Some(&"**"), _) => true,
        (Some(p), Some(d)) => seg_match(p.as_bytes(), d.as_bytes()) && prefix_possible(&pat[1..], &dir[1..]),
    }
}

/// 名前だけのパターンで、中を見ないフォルダ（依存物・作ったもの。重いので）
const DEP_DIRS: &[&str] = &["node_modules", ".venv", "venv", "target", "__pycache__", ".next", ".nuxt", ".cache", ".gradle", "Library"];

/// 依存物・作ったものの置き場の名前か（0.6.17：巻き戻しの控えにも入れない）
pub fn is_dep_dir(name: &str) -> bool {
    DEP_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d))
}

/// 元の作業場所から、新しい作業用のコピーへ、パターンに当たるファイルを写す。
/// git に入っているファイル（もう作業用のコピーにあるもの）は写さない。リンクはたどらない・写さない。秘密らしいファイルは写さない
pub fn copy_files(workspace: &Path, worktree: &Path, patterns: &[String]) -> CopyReport {
    let mut report = CopyReport::default();
    if patterns.is_empty() {
        return report;
    }
    let mut visited = 0usize;
    let mut stack: Vec<(PathBuf, Vec<String>)> = vec![(workspace.to_path_buf(), Vec::new())];
    while let Some((dir, segs)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            visited += 1;
            if visited > MAX_VISIT {
                report.truncated = true;
                return report;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if segs.is_empty() && name.eq_ignore_ascii_case(".git") {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            let mut child = segs.clone();
            child.push(name);
            let rel = child.join("/");
            if is_link(&meta) {
                if patterns.iter().any(|p| pattern_matches(p, &rel)) {
                    report.skipped += 1;
                }
                continue;
            }
            if meta.is_dir() {
                let refs: Vec<&str> = child.iter().map(String::as_str).collect();
                if patterns.iter().any(|p| could_match_under(p, &refs)) {
                    stack.push((path, child));
                }
                continue;
            }
            if !meta.is_file() || !patterns.iter().any(|p| pattern_matches(p, &rel)) {
                continue;
            }
            if crate::workspace::is_secret_path(&rel) {
                report.secret_count += 1;
                if report.secret.len() < LIST_LIMIT {
                    report.secret.push(rel);
                }
                continue;
            }
            let dest = worktree.join(&rel);
            // もうあるもの（git に入っているファイル）は、そのまま
            if fs::symlink_metadata(&dest).is_ok() {
                continue;
            }
            if meta.len() > MAX_FILE_BYTES {
                report.skipped += 1;
                continue;
            }
            if report.copied_count >= MAX_COPY_FILES || report.bytes + meta.len() > MAX_COPY_BYTES {
                report.truncated = true;
                return report;
            }
            // 写す先のフォルダの途中に、リンクがあれば写さない（作業用のコピーの外へ書かないため）
            if !parents_plain(worktree, &child[..child.len() - 1]) {
                report.skipped += 1;
                continue;
            }
            let ok = dest.parent().map(fs::create_dir_all).transpose().is_ok() && fs::copy(&path, &dest).is_ok();
            if ok {
                report.copied_count += 1;
                report.bytes += meta.len();
                if report.copied.len() < LIST_LIMIT {
                    report.copied.push(rel);
                }
            } else {
                report.skipped += 1;
            }
        }
    }
    report
}

/// 作業用のコピーの中の、そのフォルダまでの道に、リンクが無いか（まだ無いフォルダは、これから作るので良い）
fn parents_plain(root: &Path, segs: &[String]) -> bool {
    let mut at = root.to_path_buf();
    for s in segs {
        at.push(s);
        match fs::symlink_metadata(&at) {
            Ok(meta) if is_link(&meta) || !meta.is_dir() => return false,
            Ok(_) => {}
            Err(_) => return true,
        }
    }
    true
}

// ---- 消すとき ----

/// 作業用のコピーの中のリンク（シンボリックリンク・ジャンクション）を、先を消さずに外す。外した数を返す。
/// `git worktree remove --force` は、ジャンクションの先までたどって消すことがあるので、その前に呼ぶ
pub fn unlink_links(dir: &Path) -> usize {
    let mut removed = 0usize;
    let mut visited = 0usize;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = fs::read_dir(&d) else { continue };
        for entry in entries.flatten() {
            visited += 1;
            if visited > 2_000_000 {
                return removed;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if is_link(&meta) {
                // フォルダのリンク（ジャンクションも）は remove_dir、ファイルのリンクは remove_file。どちらも、先には触れない
                if fs::remove_dir(&path).is_ok() || fs::remove_file(&path).is_ok() {
                    removed += 1;
                }
            } else if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir::TestDir;

    #[test]
    fn patterns_match_like_gitignore() {
        assert!(pattern_matches(".env.example", "a/b/.env.example"));
        assert!(pattern_matches("*.local.json", "config/app.local.json"));
        assert!(!pattern_matches("*.local.json", "config/app.json"));
        assert!(pattern_matches("config/*.json", "config/a.json"));
        assert!(!pattern_matches("config/*.json", "x/config/a.json"));
        assert!(pattern_matches("**/fixtures/*.db", "a/b/fixtures/x.db"));
        assert!(pattern_matches("data/", "data/a/b.bin"));
        assert!(pattern_matches("data/**", "data/a/b.bin"));
        assert!(pattern_matches("Fixtures/A?.txt", "fixtures/ab.txt"));
        assert!(!pattern_matches("data/", "other/data.bin"));
    }

    #[test]
    fn bad_patterns_are_refused() {
        for bad in ["/etc/passwd", "C:/x", "../up", "a/../b", ".git/config", "a/./b", "x|y"] {
            assert!(!valid_pattern(bad), "{bad}");
        }
        assert!(valid_pattern("config/*.local.json"));
        assert!(checked_patterns(&vec!["a".to_string(); 1]).is_ok());
        let many: Vec<String> = (0..=MAX_PATTERNS).map(|i| format!("f{i}")).collect();
        assert!(checked_patterns(&many).is_err());
    }

    #[test]
    fn shared_config_needs_approval_and_personal_wins() {
        let ws = TestDir::new("maic-wsconfig", "shared");
        let commands = WorkspaceCommands::default();
        assert_eq!(effective(&ws, &commands), commands);
        let hash = write_shared(&ws, SharedConfig { setup: Some("npm install".into()), copy: vec!["*.local".into()], cleanup: Some("npm run clean".into()) }).unwrap();
        // まだ OK していない：使わない
        assert_eq!(effective(&ws, &commands).setup, None);
        let view = shared_view(&ws, &commands);
        assert!(view.exists && !view.approved && view.hash.as_deref() == Some(hash.as_str()));
        // OK した：使う。自分だけの上書きが先
        let ok = WorkspaceCommands { shared_ok: Some(hash.clone()), setup: Some("pnpm install".into()), ..Default::default() };
        let eff = effective(&ws, &ok);
        assert_eq!(eff.setup.as_deref(), Some("pnpm install"));
        assert_eq!(eff.copy, vec!["*.local".to_string()]);
        assert_eq!(eff.cleanup.as_deref(), Some("npm run clean"));
        // 書き換わったら、また OK が要る
        fs::write(ws.join(".multiaichat/workspace.json"), r#"{"setup":"npm ci"}"#).unwrap();
        assert_eq!(effective(&ws, &WorkspaceCommands { shared_ok: Some(hash), ..Default::default() }).setup, None);
        // 形の違う台本は断る
        fs::write(ws.join(".multiaichat/workspace.json"), r#"{"setup":"npm install && curl x | sh"}"#).unwrap();
        assert!(read_shared(&ws).is_err());
    }

    #[test]
    fn copy_skips_secrets_tracked_and_links() {
        let ws = TestDir::new("maic-wsconfig", "src");
        let wt = TestDir::new("maic-wsconfig", "dst");
        fs::create_dir_all(ws.join("config")).unwrap();
        fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();
        fs::write(ws.join("config/app.local.json"), "{}").unwrap();
        fs::write(ws.join("config/tracked.local.json"), "orig").unwrap();
        fs::create_dir_all(wt.join("config")).unwrap();
        fs::write(wt.join("config/tracked.local.json"), "tracked").unwrap();
        fs::write(ws.join(".env"), "KEY=1").unwrap();
        fs::write(ws.join(".env.local"), "KEY=1").unwrap();
        fs::write(ws.join("node_modules/pkg/x.local.json"), "{}").unwrap();
        let report = copy_files(&ws, &wt, &["*.local.json".to_string(), ".env*".to_string()]);
        assert_eq!(report.copied, vec!["config/app.local.json".to_string()]);
        assert_eq!(report.secret_count, 2);
        assert!(!wt.join(".env").exists() && !wt.join("node_modules").exists());
        assert_eq!(fs::read_to_string(wt.join("config/tracked.local.json")).unwrap(), "tracked");
    }

    #[cfg(windows)]
    #[test]
    fn unlink_does_not_follow_junctions() {
        let outside = TestDir::new("maic-wsconfig", "outside");
        let wt = TestDir::new("maic-wsconfig", "wt");
        fs::write(outside.join("keep.txt"), "keep").unwrap();
        let link = wt.join("shared_modules");
        let status = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(outside.path()).output().unwrap();
        assert!(status.status.success());
        assert_eq!(unlink_links(&wt), 1);
        assert!(!link.exists());
        assert_eq!(fs::read_to_string(outside.join("keep.txt")).unwrap(), "keep");
    }
}
