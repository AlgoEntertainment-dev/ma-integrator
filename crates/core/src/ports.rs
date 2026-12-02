//! 0.6.17：作業用のコピーごとに、重ならないポートの範囲を割り当てる。
//! 準備の台本・作業者・開くときの台本・ターミナルに、環境変数（PORT と MAIC_PORT_BASE など）で渡す。
//! 割り当ては、作業用のコピーの置き場の ports.json に控える（アプリを開き直しても、同じ作業は同じ範囲）。
//! 作業用のコピーが無くなったものは、次に割り当てるときに外す。

use std::collections::BTreeMap;
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// 範囲の始まり（よく使われる 3000・5173・8080 などと重ならない所）
pub const FIRST_PORT: u16 = 41000;
/// 1つの作業の範囲の大きさ
pub const SPAN: u16 = 10;
/// 範囲の数（41000〜42990）
pub const SLOTS: u16 = 200;

const FILE: &str = "ports.json";

static LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortRange {
    pub base: u16,
    pub count: u16,
}

impl PortRange {
    pub fn contains(&self, port: u16) -> bool {
        port >= self.base && port < self.base + self.count
    }
}

fn file(root: &Path) -> PathBuf {
    root.join(FILE)
}

fn load(root: &Path) -> BTreeMap<String, u16> {
    fs::read(file(root)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save(root: &Path, map: &BTreeMap<String, u16>) {
    if fs::create_dir_all(root).is_ok() {
        if let Ok(bytes) = serde_json::to_vec_pretty(map) {
            let _ = fs::write(file(root), bytes);
        }
    }
}

fn range_of(slot: u16) -> PortRange {
    PortRange { base: FIRST_PORT + slot * SPAN, count: SPAN }
}

fn key(dir: &Path) -> String {
    let text = dir.to_string_lossy().into_owned();
    // Windows の場所は、大文字と小文字を区別しない
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

/// そのポートを、いま使えるか（127.0.0.1 で開けるか）
pub fn free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// その作業用のコピーの範囲（もう割り当てていれば、同じもの）。root は、作業用のコピーの置き場
pub fn assign(root: &Path, dir: &Path) -> PortRange {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut map = load(root);
    // 無くなった作業用のコピーの分は、外す
    map.retain(|k, _| Path::new(k).exists() || *k == key(dir));
    if let Some(slot) = map.get(&key(dir)).copied().filter(|s| *s < SLOTS) {
        return range_of(slot);
    }
    let used: Vec<u16> = map.values().copied().collect();
    // 始まりのポートが、ほかのプログラムに使われていない範囲を選ぶ。全部ふさがっていたら、空いている番号のうち最初のもの
    let open: Vec<u16> = (0..SLOTS).filter(|s| !used.contains(s)).collect();
    let slot = open.iter().copied().find(|s| free(range_of(*s).base)).or(open.first().copied()).unwrap_or(0);
    map.insert(key(dir), slot);
    save(root, &map);
    range_of(slot)
}

/// 割り当て済みの範囲（無ければ None）
pub fn of(root: &Path, dir: &Path) -> Option<PortRange> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    load(root).get(&key(dir)).copied().filter(|s| *s < SLOTS).map(range_of)
}

/// 作業用のコピーを消したとき、その範囲を空ける
pub fn release(root: &Path, dir: &Path) {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut map = load(root);
    if map.remove(&key(dir)).is_some() {
        save(root, &map);
    }
}

/// 範囲の中で、いま空いている最初のポート（全部使われていれば None）
pub fn first_free(range: PortRange) -> Option<u16> {
    (range.base..range.base + range.count).find(|p| free(*p))
}

/// 台本・作業者・ターミナルに渡す環境変数（作業場所・作業用のコピーの場所と、ポートの範囲）
pub fn env(workspace: &Path, worktree: &Path, range: Option<PortRange>) -> Vec<(String, String)> {
    let mut out = vec![("MAIC_WORKSPACE".to_string(), workspace.to_string_lossy().into_owned()), ("MAIC_WORKTREE".to_string(), worktree.to_string_lossy().into_owned())];
    if let Some(range) = range {
        out.push(("PORT".into(), range.base.to_string()));
        out.push(("MAIC_PORT".into(), range.base.to_string()));
        out.push(("MAIC_PORT_BASE".into(), range.base.to_string()));
        out.push(("MAIC_PORT_COUNT".into(), range.count.to_string()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir::TestDir;

    #[test]
    fn each_worktree_gets_its_own_range_and_keeps_it() {
        let root = TestDir::new("maic-ports", "root");
        let a = root.join("run/a");
        let b = root.join("run/b");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let ra = assign(&root, &a);
        let rb = assign(&root, &b);
        assert_ne!(ra.base, rb.base);
        assert!(!ra.contains(rb.base) && !rb.contains(ra.base));
        assert_eq!(assign(&root, &a), ra);
        assert_eq!(of(&root, &b), Some(rb));
        // 消えた作業の分は、次の割り当てで空く
        fs::remove_dir_all(&a).unwrap();
        let c = root.join("run/c");
        fs::create_dir_all(&c).unwrap();
        let rc = assign(&root, &c);
        assert_ne!(rc.base, rb.base);
        assert_eq!(of(&root, &a), None);
        release(&root, &b);
        assert_eq!(of(&root, &b), None);
        let env = env(Path::new("C:/ws"), &c, Some(rc));
        assert!(env.iter().any(|(k, v)| k == "PORT" && *v == rc.base.to_string()));
        assert!(env.iter().any(|(k, v)| k == "MAIC_PORT_COUNT" && v == "10"));
    }

    #[test]
    fn a_busy_base_port_is_skipped() {
        let root = TestDir::new("maic-ports", "busy");
        let dir = root.join("x");
        fs::create_dir_all(&dir).unwrap();
        // 最初の範囲の始まりを、ほかのプログラムが使っている
        let held = TcpListener::bind(("127.0.0.1", FIRST_PORT));
        let range = assign(&root, &dir);
        if held.is_ok() {
            assert_ne!(range.base, FIRST_PORT);
        }
    }
}
