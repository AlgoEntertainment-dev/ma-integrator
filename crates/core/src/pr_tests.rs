//! 0.6.0（D）：PR 用のブランチを作って送る（ユーザーのブランチには触らない）

use std::fs;
use std::path::Path;

use crate::pr::*;
use crate::workspace::git;

const WHO: [&str; 4] = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

fn commit(dir: &Path, file: &str, text: &str) {
    fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", "-A"]).unwrap();
    git(dir, &[WHO[0], WHO[1], WHO[2], WHO[3], "commit", "-q", "-m", file]).unwrap();
}

/// 作業のブランチ（maic/<実行>/<作業>）を、ユーザーのフォルダで作って、main に戻る
fn task_branch(dir: &Path, run: &str, task: &str, file: &str, text: &str) {
    git(dir, &["checkout", "-q", "-b", &format!("maic/{run}/{task}"), "main"]).unwrap();
    commit(dir, file, text);
    git(dir, &["checkout", "-q", "main"]).unwrap();
}

#[test]
fn one_branch_for_the_whole_run_is_built_and_pushed_without_touching_the_users_branch() {
    let root = crate::testdir::TestDir::new("maic-test", "pr-flow");
    let bare = root.join("fake-github").join("trial").join("calc.git");
    fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "-q", "--bare", "-b", "main"]).unwrap();
    let work = root.join("work");
    fs::create_dir_all(&work).unwrap();
    git(&work, &["init", "-q", "-b", "main"]).unwrap();
    commit(&work, "shared.txt", "original\n");
    // origin が無ければ、PR にできない
    let data = root.join("data");
    task_branch(&work, "r1", "a", "a.txt", "A\n");
    task_branch(&work, "r1", "b", "b.txt", "B\n");
    assert_eq!(prepare(&data, &work, "r1", &["a".into(), "b".into()]).unwrap_err(), ERR_NO_REMOTE);
    git(&work, &["remote", "add", "origin", &bare.to_string_lossy()]).unwrap();
    git(&work, &["push", "-q", "origin", "main"]).unwrap();
    let head = git(&work, &["rev-parse", "HEAD"]).unwrap();

    let out = prepare(&data, &work, "r1", &["a".into(), "b".into()]).unwrap();
    assert!(out.ok, "{out:?}");
    assert_eq!((out.branch.as_str(), out.base.as_str(), out.owner.as_str(), out.repo.as_str()), ("maic-r1", "main", "trial", "calc"));
    // ユーザーのブランチと、フォルダは、そのまま
    assert_eq!(git(&work, &["rev-parse", "HEAD"]).unwrap(), head);
    assert!(!work.join("a.txt").exists());
    // 送ると、origin に、その実行のブランチが1つできる（両方の作業が入っている）
    push(&work, "r1").unwrap();
    let pushed = git(&bare, &["rev-parse", "refs/heads/maic-r1"]).unwrap();
    assert_eq!(pushed.trim(), out.head);
    let files = git(&bare, &["ls-tree", "--name-only", "maic-r1"]).unwrap();
    assert!(files.contains("a.txt") && files.contains("b.txt"), "{files}");

    // 直したあと：作り直して、送り直せる（前に送ったものを置き換える）
    git(&work, &["checkout", "-q", "maic/r1/a"]).unwrap();
    commit(&work, "a.txt", "A fixed\n");
    git(&work, &["checkout", "-q", "main"]).unwrap();
    let again = prepare(&data, &work, "r1", &["a".into(), "b".into()]).unwrap();
    assert!(again.ok && again.head != out.head);
    push(&work, "r1").unwrap();
    assert_eq!(git(&bare, &["show", "maic-r1:a.txt"]).unwrap().replace("\r\n", "\n"), "A fixed\n");

    // ぶつかったら、どの作業か・どのファイルかを返して、何も残さない
    task_branch(&work, "r2", "c", "shared.txt", "C\n");
    task_branch(&work, "r2", "d", "shared.txt", "D\n");
    let clash = prepare(&data, &work, "r2", &["c".into(), "d".into()]).unwrap();
    assert!(!clash.ok);
    assert_eq!((clash.conflict.as_deref(), clash.files.clone()), (Some("d"), vec!["shared.txt".to_string()]));
    assert!(git(&work, &["branch", "--list", "maic/r2/pr"]).unwrap().trim().is_empty());
    assert!(git(&work, &["status", "--porcelain"]).unwrap().trim().is_empty());
    // おかしな ID は、断る
    assert!(prepare(&data, &work, "../x", &["a".into()]).is_err());
    assert!(push(&work, "r9").is_err());
    forget(&work, "r1");
    assert!(git(&work, &["branch", "--list", "maic/r1/pr"]).unwrap().trim().is_empty());
}

#[test]
fn owner_and_repo_are_read_from_the_remote_and_secrets_in_urls_are_hidden() {
    assert_eq!(owner_repo("https://github.com/acme/app.git"), Some(("acme".into(), "app".into())));
    assert_eq!(owner_repo("git@github.com:acme/app.git"), Some(("acme".into(), "app".into())));
    assert_eq!(owner_repo("C:\\Users\\me\\fake-github\\trial\\calc.git"), Some(("trial".into(), "calc".into())));
    assert_eq!(owner_repo("https://github.com/acme/app/"), Some(("acme".into(), "app".into())));
    assert_eq!(owner_repo("app"), None);
    let text = hide_userinfo("fatal: unable to access 'https://me:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/app.git/'");
    assert!(!text.contains("ghp_") && !text.contains("me:") && text.contains("***@github.com/acme/app.git"), "{text}");
}

/// 0.6.24：Issue を読むために、作業場所の origin から、持ち主と名前を読む（読むだけ。origin が無ければ None）
#[test]
fn the_workspace_origin_gives_the_owner_and_repo_for_issues() {
    let root = crate::testdir::TestDir::new("maic-test", "pr-origin");
    let work = root.join("work");
    fs::create_dir_all(&work).unwrap();
    git(&work, &["init", "-q", "-b", "main"]).unwrap();
    assert_eq!(origin_repo(&work), None);
    git(&work, &["remote", "add", "origin", "https://github.com/acme/app.git"]).unwrap();
    assert_eq!(origin_repo(&work), Some(RepoRef { owner: "acme".into(), repo: "app".into() }));
}
