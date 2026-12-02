//! テストで使う一時フォルダ。テストが終わると（この値が無くなると）、フォルダごと消す。
//! テストを動かすたびに、一時フォルダ（TEMP）に、フォルダがたまっていかないように（ISSUES 167）。
//! 落ちたテストのフォルダも消す（中を見たいときは、`MAIC_KEEP_TEST_DIRS=1` を付けて動かす）。

use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

/// テストの一時フォルダ。`&TestDir` は `&Path` として使える。中のファイルは、消す前に開いたままでも、消せるだけ消す
#[derive(Debug)]
pub struct TestDir(PathBuf);

impl TestDir {
    /// 名前に、このプロセスの番号と、通し番号を入れた、空のフォルダを作る（同じ名前を、ほかのテストと同時に使っても、ぶつからない）
    pub fn new(prefix: &str, name: &str) -> TestDir {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{name}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("一時フォルダを作れない");
        TestDir(dir)
    }

    /// フォルダを作らずに、場所だけを決める（作るのは、試す側の仕事のとき）。消すのは、同じく終わったとき
    pub fn path_only(prefix: &str, name: &str) -> TestDir {
        let dir = TestDir::new(prefix, name);
        let _ = std::fs::remove_dir(&dir.0);
        dir
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Deref for TestDir {
    type Target = PathBuf;
    fn deref(&self) -> &PathBuf {
        &self.0
    }
}

impl AsRef<Path> for TestDir {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        if std::env::var_os("MAIC_KEEP_TEST_DIRS").is_none() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_folder_is_removed_when_the_test_ends() {
        let kept;
        {
            let dir = TestDir::new("multi-ai-chat-test", "testdir");
            std::fs::write(dir.join("a.txt"), "x").unwrap();
            assert!(dir.join("a.txt").is_file());
            kept = dir.to_path_buf();
        }
        assert!(!kept.exists());
        let a = TestDir::new("multi-ai-chat-test", "same");
        let b = TestDir::new("multi-ai-chat-test", "same");
        assert_ne!(a.path(), b.path());
        let later = TestDir::path_only("multi-ai-chat-test", "later");
        assert!(!later.exists());
    }
}
