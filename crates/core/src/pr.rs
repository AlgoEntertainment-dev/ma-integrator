//! 0.6.0（D）：実行の成果を、1つの PR にする。
//!
//! - ユーザーのブランチには触らない。いまのコミットから、PR 用のブランチ（maic/<実行>/pr）を作り、作業を順に合わせる
//! - 送る（push）のは、人が「PR にする」「PR を更新」を押したときだけ。送るのは、ユーザーの git（ユーザーが設定した認証を、git が使う）。
//!   アプリは、git や CLI のログイン情報を読まない
//! - PR を作る・CI とレビューのコメントを見るのは、アプリに登録した GitHub の MCP のサーバー（トークンは Rust の中だけ）。それは画面側（エンジン）が呼ぶ

use std::path::Path;

use serde::Serialize;

use crate::agents::{branch_name, valid_token, worktree_dir, AUTHOR_EMAIL, AUTHOR_NAME, ERR_BAD_ID};
use crate::workspace::git;

/// PR 用の、手元のブランチの作業の名前（maic/<実行>/pr）
pub const PR_TASK: &str = "pr";
pub const ERR_NO_REMOTE: &str = "pr_no_remote";
pub const ERR_DETACHED: &str = "pr_detached_head";
/// 0.6.4（A）：送るコミットに、GitHub が断る大きさ（100MiB を超える）のファイルがある
pub const ERR_LARGE: &str = "pr_large_file";

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrPrepared {
    pub ok: bool,
    /// 送り先のブランチの名前（maic-<実行>）
    pub branch: String,
    /// PR の向かう先（いまのブランチ）
    pub base: String,
    /// PR 用のブランチの、いまのコミット
    pub head: String,
    /// origin の持ち主とリポジトリの名前（URL から読む。読めなければ空）
    pub owner: String,
    pub repo: String,
    /// ぶつかった作業と、ファイル（ぶつかったら ok は false）
    pub conflict: Option<String>,
    pub files: Vec<String>,
}

fn remove_worktree_dir(workspace: &Path, dir: &Path) {
    if dir.exists() {
        let _ = git(workspace, &["worktree", "remove", "--force", &dir.to_string_lossy()]);
        let _ = std::fs::remove_dir_all(dir);
    }
    let _ = git(workspace, &["worktree", "prune"]);
}

/// 送り先のブランチの名前
pub fn remote_branch(run_id: &str) -> String {
    format!("maic-{run_id}")
}

/// origin の URL から、持ち主とリポジトリの名前を読む（https://host/o/r(.git)・git@host:o/r(.git)・手元のフォルダ …/o/r(.git)）
pub fn owner_repo(url: &str) -> Option<(String, String)> {
    let trimmed = url.trim().trim_end_matches('/');
    let trimmed = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    // git@host:owner/repo の「:」を「/」と同じに扱う（Windows のドライブ名 C: は、そのあとが / か \ なので、区切りの数で外れる）
    let parts: Vec<&str> = trimmed.split(['/', '\\', ':']).filter(|p| !p.is_empty()).collect();
    let ok = |s: &str| !s.is_empty() && s.len() <= 100 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    match parts.as_slice() {
        [.., owner, repo] if ok(owner) && ok(repo) => Some((owner.to_string(), repo.to_string())),
        _ => None,
    }
}

/// 0.6.24：リポジトリの持ち主と名前（GitHub の Issue を読むため）
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RepoRef {
    pub owner: String,
    pub repo: String,
}

/// 0.6.24：作業場所の origin の、持ち主と名前。origin が無い・読めない形なら None（読むだけ。git の設定は変えない）
pub fn origin_repo(workspace: &Path) -> Option<RepoRef> {
    let url = git(workspace, &["remote", "get-url", "origin"]).ok()?;
    owner_repo(&url).map(|(owner, repo)| RepoRef { owner, repo })
}

/// URL の中の、ユーザー名とパスワード（https://user:token@host）を伏せる
pub fn hide_userinfo(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (head, tail) = rest.split_at(at + 3);
        out.push_str(head);
        let end = tail.find(|c: char| c.is_whitespace() || c == '/' || c == '\'' || c == '"').unwrap_or(tail.len());
        match tail[..end].rfind('@') {
            Some(i) => {
                out.push_str("***@");
                rest = &tail[i + 1..];
            }
            None => rest = tail,
        }
    }
    out.push_str(rest);
    crate::agents::redact_secrets(&out)
}

/// PR 用のブランチを、いまのコミットから作り直して、作業（または、合わせ終わった結果 integ）を順に合わせる。
/// ユーザーのブランチと、作業中の変更には、触らない
pub fn prepare(data_root: &Path, workspace: &Path, run_id: &str, task_ids: &[String]) -> Result<PrPrepared, String> {
    if !valid_token(run_id) || task_ids.is_empty() || task_ids.iter().any(|t| !valid_token(t) || t == PR_TASK) {
        return Err(ERR_BAD_ID.into());
    }
    let base = git(workspace, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_string();
    if base == "HEAD" || base.is_empty() {
        return Err(ERR_DETACHED.into());
    }
    let url = git(workspace, &["remote", "get-url", "origin"]).map_err(|_| ERR_NO_REMOTE.to_string())?;
    let (owner, repo) = owner_repo(&url).unwrap_or_default();
    let dir = worktree_dir(data_root, run_id, PR_TASK);
    let local = branch_name(run_id, PR_TASK);
    remove_worktree_dir(workspace, &dir);
    let _ = git(workspace, &["branch", "-D", &local]);
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("storage: {e}"))?;
    }
    git(workspace, &["worktree", "add", "--quiet", "-b", &local, &dir.to_string_lossy(), "HEAD"])?;
    let mut out = PrPrepared { branch: remote_branch(run_id), base, owner, repo, ..PrPrepared::default() };
    for task_id in task_ids {
        if git(&dir, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "merge", "--no-edit", "--quiet", &branch_name(run_id, task_id)]).is_err() {
            out.files = git(&dir, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default().lines().map(str::to_string).collect();
            let _ = git(&dir, &["merge", "--abort"]);
            out.conflict = Some(task_id.clone());
            remove_worktree_dir(workspace, &dir);
            let _ = git(workspace, &["branch", "-D", &local]);
            return Ok(out);
        }
    }
    out.head = git(&dir, &["rev-parse", "HEAD"])?.trim().to_string();
    remove_worktree_dir(workspace, &dir);
    out.ok = true;
    Ok(out)
}

/// PR 用のブランチを、origin に送る（人が押したときだけ呼ぶ）。前に送ったものは、ほかの人が足していなければ、置き換える
pub fn push(workspace: &Path, run_id: &str) -> Result<(), String> {
    if !valid_token(run_id) {
        return Err(ERR_BAD_ID.into());
    }
    let local = branch_name(run_id, PR_TASK);
    git(workspace, &["rev-parse", "--verify", "--quiet", &local]).map_err(|_| "pr_not_prepared".to_string())?;
    // 0.6.4（A）：送るコミットに 100MiB を超えるファイルがあれば、送らない（GitHub が断る。一度送ろうとすると、履歴を直すまで送れない）
    let g = |args: &[&str]| git(workspace, args);
    let large = crate::large::too_large_to_push(&g, &local)?;
    if !large.is_empty() {
        let list: Vec<String> = large.iter().map(|f| format!("{}（{}）", f.path, crate::large::mb(f.size))).collect();
        return Err(format!("{ERR_LARGE}: {}", list.join("、")));
    }
    // LFS で入れたファイルがあれば、その中身を先に送る（git lfs の pre-push のフックが無い作業場所でも、指し示しだけが届かないように）
    if g(&["lfs", "version"]).is_ok() && !g(&["lfs", "ls-files", "--name-only", &local]).unwrap_or_default().trim().is_empty() {
        git(workspace, &["lfs", "push", "origin", &local]).map_err(|e| hide_userinfo(&e))?;
    }
    let refspec = format!("{local}:refs/heads/{}", remote_branch(run_id));
    git(workspace, &["push", "--force-with-lease", "--quiet", "origin", &refspec]).map(|_| ()).map_err(|e| hide_userinfo(&e))
}

/// PR を閉じたあと：手元の PR 用のブランチを消す（送った先のブランチは、消さない）
pub fn forget(workspace: &Path, run_id: &str) {
    if valid_token(run_id) {
        let _ = git(workspace, &["branch", "-D", &branch_name(run_id, PR_TASK)]);
    }
}
