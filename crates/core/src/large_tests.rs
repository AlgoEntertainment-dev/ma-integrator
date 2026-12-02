//! 0.6.4（A）：大きいファイルを git に入れない（60MB と 120MB の、中身が 0 の偽のファイルで）

use std::fs;
use std::path::Path;

use crate::agents::{cleanup_run, commit_task, diff_worktree, integrate, kept_large_dir, large_files, prepare_worktree, worktree_dir};
use crate::workspace::git;

const WHO: [&str; 4] = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
const MB: u64 = 1_000_000;

fn zeros(path: &Path, size: u64) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::File::create(path).unwrap().set_len(size).unwrap();
}

fn repo(root: &Path, extra: &[(&str, &str)]) -> std::path::PathBuf {
    let dir = root.join("work");
    fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "-q", "-b", "main"]).unwrap();
    fs::write(dir.join("README.md"), "# project\n").unwrap();
    for (name, text) in extra {
        fs::write(dir.join(name), text).unwrap();
    }
    git(&dir, &["add", "-A"]).unwrap();
    git(&dir, &[WHO[0], WHO[1], WHO[2], WHO[3], "commit", "-q", "-m", "init"]).unwrap();
    dir
}

/// そのコミットの中の、場所と大きさ
fn tree(dir: &Path, rev: &str) -> Vec<(String, u64)> {
    crate::large::parse_tree(&git(dir, &["ls-tree", "-r", "-l", "-z", rev]).unwrap()).into_iter().map(|(p, _, s)| (p, s)).collect()
}

#[test]
fn large_files_stay_out_of_the_commit_even_if_the_worker_committed_them_and_are_copied_when_merged_in() {
    let root = crate::testdir::TestDir::new("maic-test", "large-files");
    let work = repo(&root, &[]);
    let data = root.join("data");
    let dir = prepare_worktree(&data, &work, "r1", "t1", &[], None).unwrap();
    // 作業者が、自分で add・コミットした 60MB（作業のブランチの履歴に入っている）
    zeros(&dir.join("assets").join("self.bin"), 60 * MB);
    fs::write(dir.join("first.txt"), "first\n").unwrap();
    git(&dir, &["add", "-A"]).unwrap();
    git(&dir, &[WHO[0], WHO[1], WHO[2], WHO[3], "commit", "-q", "-m", "worker"]).unwrap();
    // まだコミットしていない 60MB・120MB と、小さいファイル
    zeros(&dir.join("assets").join("downloads").join("model.glb"), 60 * MB);
    zeros(&dir.join("assets").join("video.mp4"), 120 * MB);
    fs::write(dir.join("small.txt"), "small\n").unwrap();
    commit_task(&data, "r1", "t1", "maic: t1").unwrap();

    let branch = "maic/r1/t1";
    let files: Vec<String> = tree(&work, branch).into_iter().map(|(p, _)| p).collect();
    assert_eq!(files, vec!["README.md", "first.txt", "small.txt"], "小さいものと、作業者のコミットの小さいものだけが入る");
    // 作業のブランチの履歴にも、大きい中身は残らない（作業者のコミットは、1つにまとめ直す）
    let omitted = git(&work, &["rev-list", "--objects", "--filter=blob:limit=50000001", "--filter-print-omitted", &format!("main..{branch}")]).unwrap();
    assert!(!omitted.lines().any(|l| l.starts_with('~')), "{omitted}");
    assert!(git(&work, &["log", "-1", "--format=%B", branch]).unwrap().contains("1つにまとめました"));
    // 作業用のコピーには残っている
    assert_eq!(fs::metadata(dir.join("assets").join("video.mp4")).unwrap().len(), 120 * MB);
    let large = large_files(&data, "r1", "t1");
    let mut listed: Vec<(&str, u64)> = large.iter().map(|f| (f.path.as_str(), f.size)).collect();
    listed.sort();
    assert_eq!(listed, vec![("assets/downloads/model.glb", 60 * MB), ("assets/self.bin", 60 * MB), ("assets/video.mp4", 120 * MB)]);
    // 差分の画面にも出す
    assert_eq!(diff_worktree(&data, "r1", "t1").unwrap().large.len(), 3);
    // もう一度コミットしても（続きを頼んだとき）、また外す。何も変わっていなければ、コミットしない
    let head = git(&work, &["rev-parse", branch]).unwrap();
    commit_task(&data, "r1", "t1", "maic: t1").unwrap();
    assert_eq!(git(&work, &["rev-parse", branch]).unwrap(), head);

    // 作業場所に、前に写した大きいファイル（git に入っていない）があっても、取り込める
    zeros(&work.join("old.bin"), 60 * MB);
    // 同じ場所に、別の中身のファイル（前に写した、別の大きいもの）があれば、名前に印を付けて写す
    zeros(&work.join("assets").join("video.mp4"), 70 * MB);
    let merged = integrate(&data, &work, "r1", &["t1".into()]).unwrap();
    assert!(merged.ok, "{merged:?}");
    let mut copied: Vec<(String, Option<String>)> = merged.large.iter().map(|f| (f.path.clone(), f.copied_to.clone())).collect();
    copied.sort();
    assert_eq!(
        copied,
        vec![
            ("assets/downloads/model.glb".into(), Some("assets/downloads/model.glb".into())),
            ("assets/self.bin".into(), Some("assets/self.bin".into())),
            ("assets/video.mp4".into(), Some("assets/video.maic-r1.mp4".into())),
        ]
    );
    assert_eq!(fs::metadata(work.join("assets").join("downloads").join("model.glb")).unwrap().len(), 60 * MB);
    assert_eq!(fs::metadata(work.join("assets").join("video.maic-r1.mp4")).unwrap().len(), 120 * MB);
    assert_eq!(fs::metadata(work.join("assets").join("video.mp4")).unwrap().len(), 70 * MB, "人のファイルは上書きしない");
    assert!(work.join("first.txt").exists() && work.join("small.txt").exists());
    // 作業場所の .gitignore には、勝手に足さない
    assert!(!work.join(".gitignore").exists());
    assert!(!worktree_dir(&data, "r1", "t1").exists());
}

/// 0.6.14：前の作業が git に入れなかった大きいファイルを、後の作業（そのまた後の作業）も使える。コミットには入らず、取り込みでは 1 つだけ写す
#[test]
fn later_tasks_get_the_large_files_of_the_tasks_they_depend_on() {
    let root = crate::testdir::TestDir::new("maic-test", "large-carry");
    let work = repo(&root, &[]);
    let data = root.join("data");
    let t1 = prepare_worktree(&data, &work, "r4", "t1", &[], None).unwrap();
    zeros(&t1.join("assets").join("models").join("chest.glb"), 60 * MB);
    fs::write(t1.join("notes.txt"), "model\n").unwrap();
    commit_task(&data, "r4", "t1", "maic: t1").unwrap();
    // t2 は t1 の後：大きいファイルも、同じ場所にある
    let t2 = prepare_worktree(&data, &work, "r4", "t2", &["t1".into()], None).unwrap();
    assert_eq!(fs::metadata(t2.join("assets").join("models").join("chest.glb")).unwrap().len(), 60 * MB);
    assert!(t2.join("notes.txt").exists());
    fs::write(t2.join("game.js"), "load('assets/models/chest.glb')\n").unwrap();
    commit_task(&data, "r4", "t2", "maic: t2").unwrap();
    let files: Vec<String> = tree(&work, "maic/r4/t2").into_iter().map(|(p, _)| p).collect();
    assert_eq!(files, vec!["README.md", "game.js", "notes.txt"], "写した大きいファイルは、コミットに入らない");
    // t3 は t2 の後（t1 の直接の後ではない）：それでも渡る
    let t3 = prepare_worktree(&data, &work, "r4", "t3", &["t2".into()], None).unwrap();
    assert_eq!(fs::metadata(t3.join("assets").join("models").join("chest.glb")).unwrap().len(), 60 * MB);
    // 取り込み：同じ大きいファイルは、1 つだけ写す
    commit_task(&data, "r4", "t3", "maic: t3").unwrap();
    let merged = integrate(&data, &work, "r4", &["t1".into(), "t2".into(), "t3".into()]).unwrap();
    assert!(merged.ok, "{merged:?}");
    assert_eq!(fs::metadata(work.join("assets").join("models").join("chest.glb")).unwrap().len(), 60 * MB);
    assert!(fs::read_dir(work.join("assets").join("models")).unwrap().count() == 1, "印を付けた写しを作らない");
    assert!(work.join("game.js").exists());
}

#[test]
fn kept_runs_hold_their_large_files_until_they_are_merged_in_later() {
    let root = crate::testdir::TestDir::new("maic-test", "large-kept");
    let work = repo(&root, &[]);
    let data = root.join("data");
    let dir = prepare_worktree(&data, &work, "r2", "t1", &[], None).unwrap();
    zeros(&dir.join("assets").join("model.glb"), 60 * MB);
    fs::write(dir.join("game.js"), "play()\n").unwrap();
    commit_task(&data, "r2", "t1", "maic: t1").unwrap();
    // 「ブランチのまま残す」：作業用のコピーは片付けるが、大きいファイルは、アプリの置き場所に移しておく
    cleanup_run(&data, &work, "r2", false).unwrap();
    assert!(!worktree_dir(&data, "r2", "t1").exists());
    let kept = kept_large_dir(&data, "r2");
    assert_eq!(fs::metadata(kept.join("t1").join("assets").join("model.glb")).unwrap().len(), 60 * MB);
    assert!(!work.join("assets").join("model.glb").exists(), "残すだけでは、作業場所に写さない");
    // あとで取り込むと、作業場所へ写して、置いておいたものは片付ける
    let merged = integrate(&data, &work, "r2", &["t1".into()]).unwrap();
    assert!(merged.ok, "{merged:?}");
    assert_eq!(merged.large.iter().map(|f| f.copied_to.clone()).collect::<Vec<_>>(), vec![Some("assets/model.glb".to_string())]);
    assert_eq!(fs::metadata(work.join("assets").join("model.glb")).unwrap().len(), 60 * MB);
    assert!(work.join("game.js").exists());
    assert!(!kept.exists());
    // 残してから捨てたものは、置いておいたものも消す
    let dir = prepare_worktree(&data, &work, "r3", "t1", &[], None).unwrap();
    zeros(&dir.join("assets").join("big.bin"), 60 * MB);
    commit_task(&data, "r3", "t1", "maic: t1").unwrap();
    cleanup_run(&data, &work, "r3", false).unwrap();
    assert!(kept_large_dir(&data, "r3").join("t1").join("assets").join("big.bin").is_file());
    cleanup_run(&data, &work, "r3", true).unwrap();
    assert!(!kept_large_dir(&data, "r3").exists());
}

#[test]
fn with_git_lfs_the_large_file_goes_in_as_a_pointer() {
    let root = crate::testdir::TestDir::new("maic-test", "large-lfs");
    if git(&root, &["lfs", "version"]).is_err() {
        eprintln!("git lfs が無いので、LFS ありの試験は飛ばす");
        return;
    }
    let work = repo(&root, &[(".gitattributes", "*.glb filter=lfs diff=lfs merge=lfs -text\n")]);
    let data = root.join("data");
    let dir = prepare_worktree(&data, &work, "r1", "t1", &[], None).unwrap();
    zeros(&dir.join("assets").join("model.glb"), 60 * MB);
    zeros(&dir.join("assets").join("video.mp4"), 60 * MB);
    commit_task(&data, "r1", "t1", "maic: t1").unwrap();
    let files = tree(&work, "maic/r1/t1");
    let glb = files.iter().find(|(p, _)| p == "assets/model.glb").expect("LFS のものは入る");
    assert!(glb.1 < 300, "中身は LFS の指し示し（{} バイト）", glb.1);
    let pointer = git(&work, &["show", "maic/r1/t1:assets/model.glb"]).unwrap();
    assert!(pointer.starts_with("version https://git-lfs.github.com/spec/v1"), "{pointer}");
    // LFS に当たらないもの（.mp4）は、入れない
    assert!(!files.iter().any(|(p, _)| p == "assets/video.mp4"));
    let large: Vec<String> = large_files(&data, "r1", "t1").into_iter().map(|f| f.path).collect();
    assert_eq!(large, vec!["assets/video.mp4"]);
    // 利用者の git の設定は変えない（その回の git にだけ渡した）
    assert!(git(&work, &["config", "--local", "--get", "filter.lfs.clean"]).is_err());
}

#[test]
fn a_push_with_a_file_over_100mib_is_stopped_before_it_is_sent() {
    let root = crate::testdir::TestDir::new("maic-test", "large-push");
    let bare = root.join("origin.git");
    fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "-q", "--bare", "-b", "main"]).unwrap();
    let work = repo(&root, &[]);
    git(&work, &["remote", "add", "origin", &bare.to_string_lossy()]).unwrap();
    git(&work, &["push", "-q", "origin", "main"]).unwrap();
    // PR 用のブランチに、120MB が入っている（人が自分で入れた、など）
    git(&work, &["checkout", "-q", "-b", "maic/r1/pr"]).unwrap();
    zeros(&work.join("assets").join("video.mp4"), 120 * MB);
    git(&work, &["add", "-A"]).unwrap();
    git(&work, &[WHO[0], WHO[1], WHO[2], WHO[3], "commit", "-q", "-m", "big"]).unwrap();
    git(&work, &["checkout", "-q", "main"]).unwrap();
    let err = crate::pr::push(&work, "r1").unwrap_err();
    assert!(err.starts_with(crate::pr::ERR_LARGE) && err.contains("assets/video.mp4") && err.contains("120.0MB"), "{err}");
    assert!(git(&bare, &["rev-parse", "--verify", "--quiet", "refs/heads/maic-r1"]).is_err(), "送っていない");
    // 100MiB 以下（60MB）なら、送る
    git(&work, &["branch", "-D", "maic/r1/pr"]).unwrap();
    git(&work, &["checkout", "-q", "-b", "maic/r1/pr"]).unwrap();
    zeros(&work.join("assets").join("video.mp4"), 60 * MB);
    git(&work, &["add", "-A"]).unwrap();
    git(&work, &[WHO[0], WHO[1], WHO[2], WHO[3], "commit", "-q", "-m", "ok"]).unwrap();
    git(&work, &["checkout", "-q", "main"]).unwrap();
    crate::pr::push(&work, "r1").unwrap();
    assert!(git(&bare, &["rev-parse", "--verify", "--quiet", "refs/heads/maic-r1"]).is_ok());
}
