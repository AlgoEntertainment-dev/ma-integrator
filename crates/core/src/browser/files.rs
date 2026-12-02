//! 0.6.3（A）：内蔵ブラウザで、ファイルを上げる・落とす。
//!
//! - 上げてよいのは、その作業の作業用のコピーの中のファイルだけ（会話の添付は、計画で作業に渡したものが、作業用のコピーに置かれる）。
//!   秘密が入りがちな場所・.git の中・作業用のコピーの外（.. や、外を指すリンク）は、断る
//! - 上げる通信そのものは、0.6.1 の送信の関所で止めて人に聞く。帯に出すため、AI が欄に入れたファイルの名前と大きさを、タブごとに控える
//! - 落としたファイルは、作業用のコピーの assets/downloads/ に保存する。大きさの上限（200MB）・動かせるファイル（.exe など）は保存しない・
//!   名前の拡張子と中身の頭が合わないものは消す。名前・大きさ・どこから来たかを、作業の記録に残す
//! - 落とす先のサイトも、0.6.2（E1）の「開くサイト」の決まりに従う（計画の一覧に無ければ、人に聞く）

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::send::{now_ms, NavAnswer};
use super::{short_url, site_of, BrowserGrant, BrowserHub, Owner};

/// 上げる・落とすファイルの、大きさの上限
pub const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;
/// 一度に上げるファイルの数の上限
pub const MAX_UPLOAD_FILES: usize = 10;
/// 落としたファイルを置く場所（作業用のコピーの中）
pub const DOWNLOAD_DIR: &str = "assets/downloads";
/// 落とすことを、人に聞くときの送り方の名前（送信と同じ帯に出す）
pub const DOWNLOAD: &str = "download";
/// AI が欄に入れたファイルを、帯に出すあいだ（この時間が過ぎた控えは、使わない）
const STAGED_FOR: Duration = Duration::from_secs(10 * 60);
/// 覚えておく、落としたファイルの記録の数
const MAX_DOWNLOAD_RECORDS: usize = 100;

/// 動かせるファイル（保存しない）。Windows が、開いただけで動かすもの・入れるもの・つなぐもの
const BLOCKED_EXT: &[&str] = &[
    "exe",
    "msi",
    "msp",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "appinstaller",
    "bat",
    "cmd",
    "com",
    "scr",
    "pif",
    "cpl",
    "ps1",
    "psm1",
    "psd1",
    "ps1xml",
    "psc1",
    "vbs",
    "vbe",
    "vb",
    "js",
    "jse",
    "wsf",
    "wsh",
    "ws",
    "hta",
    "lnk",
    "url",
    "reg",
    "inf",
    "jar",
    "dll",
    "sys",
    "application",
    "gadget",
    "msc",
    "iso",
    "vhd",
    // 0.6.4（B3）：開くと動くもの・つなぐもの（Windows が「危ない種類」として扱うもの）
    "chm",
    "cab",
    "xll",
    "scf",
    "appref-ms",
    "settingcontent-ms",
    "library-ms",
    "search-ms",
    "searchconnector-ms",
    "msh",
    "msh1",
    "msh2",
    "mshxml",
    "msh1xml",
    "msh2xml",
    "mht",
    "mhtml",
];
/// 中を開くと、ディスクとしてつながるもの（動かせるファイルを中に持てる）
const MOUNT_EXT: [&str; 3] = ["img", "vhdx", "udf"];

/// 作業に許した、ファイルの置き場所
#[derive(Debug, Clone)]
pub struct BrowserFiles {
    /// 作業用のコピー（上げてよいファイルの場所・落としたファイルを置く場所）
    pub workdir: PathBuf,
    /// 落としたファイルの記録（1行に1つの JSON）
    pub log: Option<PathBuf>,
}

/// 落としたファイルの記録（作業の記録と、画面に出す）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRecord {
    pub run_id: String,
    pub task_id: String,
    /// 保存した名前（保存しなかったときは、元の名前）
    pub name: String,
    /// 大きさ（バイト。分からなければ 0）
    pub size: u64,
    /// どこから来たか（問い合わせの部分は落とし、秘密らしき文字は伏せた URL）
    pub from: String,
    /// saved（保存した）・executable（動かせるファイルなので保存しなかった）・too_large・wrong_type（名前と中身が合わない）・
    /// denied（人が止めた）・timeout（人の答えが無かった）・no_files（ファイルを置ける作業ではない）・outside_site・failed
    pub status: String,
    /// 保存した場所（作業用のコピーの中の、相対の場所）
    pub path: Option<String>,
    pub at: u64,
}

/// 落とし始めたときの、アプリの決め
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DownloadStart {
    /// この場所に保存する（id は、終わったときに知らせる印）
    Save { id: String, path: PathBuf },
    /// 保存しない（理由）
    Refuse(&'static str),
    /// 計画に無いサイトなので、人に聞く（ask は、送信と同じ問いの印。答えが出たら、asked = true でもう一度呼ぶ）
    Ask { ask: String },
}

/// AI が欄に入れたファイル（帯に出す）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedFile {
    pub name: String,
    pub size: u64,
}

struct Active {
    tab: String,
    run_id: String,
    task_id: String,
    name: String,
    rel: String,
    path: PathBuf,
    from: String,
    log: Option<PathBuf>,
    /// 途中で、大きさの上限を超えた（止めた）
    over: bool,
}

#[derive(Default)]
pub(super) struct Downloads {
    seq: u64,
    active: HashMap<String, Active>,
    pub(super) done: Vec<DownloadRecord>,
    /// タブごとの、AI が欄に入れたファイル（入れた時刻と一緒に）
    staged: HashMap<String, (Instant, Vec<StagedFile>)>,
}

/// ファイルの名前の、拡張子（小文字）
fn ext_of(name: &str) -> String {
    Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase()
}

/// 動かせるファイルの名前か（保存しない・上げない）
pub fn blocked_name(name: &str) -> bool {
    let ext = ext_of(name.trim_end_matches(['.', ' ']));
    BLOCKED_EXT.contains(&ext.as_str()) || MOUNT_EXT.contains(&ext.as_str())
}

/// 中身の頭が、動かせるファイル（Windows の .exe・.dll、Linux の ELF、Mac の Mach-O）か
pub fn executable_head(head: &[u8]) -> bool {
    head.starts_with(b"MZ") || head.starts_with(b"\x7fELF") || head.starts_with(&[0xCF, 0xFA, 0xED, 0xFE]) || head.starts_with(&[0xCE, 0xFA, 0xED, 0xFE]) || head.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE])
}

/// ファイルの頭（最大 limit バイト）
fn read_head(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path).ok()?.take(limit).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// 0.6.5（ISSUES 267）：開くとスクリプトが動きうるページの種類（HTML・SVG・XML の仲間）
const PAGE_EXT: &[&str] = &["html", "htm", "xhtml", "xht", "shtml", "svg", "xml", "xsl", "xslt"];

/// 0.6.5（ISSUES 267）：中にスクリプトのあるページか（HTML・SVG など。ブラウザで開くと、PC の中でスクリプトが動きうるので、保存しない）。
/// 見るのは、最初の 4MB の中の「<script」と「javascript:」と、要素の「on…=」（onload など）
pub fn active_page(name: &str, bytes: &[u8]) -> bool {
    let ext = ext_of(name);
    let text_like = PAGE_EXT.contains(&ext.as_str()) || {
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]).to_ascii_lowercase();
        let head = head.trim_start_matches('\u{feff}').trim_start();
        head.starts_with("<!doctype html") || head.starts_with("<html") || head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg"))
    };
    if !text_like {
        return false;
    }
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(4 * 1024 * 1024)]).to_ascii_lowercase();
    if text.contains("<script") || text.contains("javascript:") {
        return true;
    }
    // 要素の中の、on で始まる属性（onload= など）
    let b = text.as_bytes();
    (0..b.len().saturating_sub(4)).any(|i| {
        (b[i] == b' ' || b[i] == b'\t' || b[i] == b'\n' || b[i] == b'/') && b[i + 1] == b'o' && b[i + 2] == b'n' && {
            let rest = &b[i + 3..];
            let len = rest.iter().take_while(|c| c.is_ascii_lowercase()).count();
            len >= 3 && rest.get(len..).is_some_and(|r| r.iter().find(|c| !c.is_ascii_whitespace()) == Some(&b'='))
        }
    })
}

/// 名前の拡張子と、中身の頭が合うか（知っている種類だけを見る。知らない種類は、合うとみなす）
pub fn type_matches(name: &str, head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(&head[..head.len().min(64)]).to_string();
    let text = text.trim_start_matches('\u{feff}').trim_start();
    match ext_of(name).as_str() {
        "png" => head.starts_with(&[0x89, b'P', b'N', b'G']),
        "jpg" | "jpeg" => head.starts_with(&[0xFF, 0xD8, 0xFF]),
        "gif" => head.starts_with(b"GIF8"),
        "webp" => head.len() > 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP",
        "glb" | "vrm" => head.starts_with(b"glTF"),
        "fbx" => head.starts_with(b"Kaydara FBX Binary") || text.starts_with(';'),
        "zip" | "usdz" | "3mf" | "docx" | "xlsx" | "pptx" => head.starts_with(b"PK"),
        "pdf" => head.starts_with(b"%PDF"),
        "mp4" | "m4a" | "mov" => head.len() > 8 && &head[4..8] == b"ftyp",
        "webm" | "mkv" => head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]),
        "wav" => head.len() > 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WAVE",
        "ogg" => head.starts_with(b"OggS"),
        "mp3" => head.starts_with(b"ID3") || (head.len() > 1 && head[0] == 0xFF && head[1] & 0xE0 == 0xE0),
        "gltf" | "json" => text.starts_with('{') || text.starts_with('['),
        "svg" => text.starts_with("<svg") || text.starts_with("<?xml"),
        "obj" | "mtl" | "txt" | "csv" | "md" => !head.iter().take(512).any(|&b| b == 0),
        _ => true,
    }
}

/// 保存する名前（場所の区切り・Windows で使えない文字・前後の点と空白を落とす。空なら download）
pub fn safe_file_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base.chars().map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c }).collect();
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace()).to_string();
    let stem = Path::new(&cleaned).file_stem().and_then(|s| s.to_str()).unwrap_or_default().to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "LPT1", "LPT2", "LPT3"].contains(&stem.as_str());
    let name: String = cleaned.chars().take(120).collect();
    if name.is_empty() || reserved {
        format!("download{}", if name.is_empty() { String::new() } else { format!("-{name}") })
    } else {
        name
    }
}

/// 同じ名前があれば「名前 (2).拡張子」のようにずらす
pub(super) fn unique_path(dir: &Path, name: &str) -> (PathBuf, String) {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return (candidate, name.to_string());
    }
    let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or("download").to_string();
    let ext = Path::new(name).extension().and_then(|s| s.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    for n in 2..1000 {
        let next = format!("{stem} ({n}){ext}");
        if !dir.join(&next).exists() {
            return (dir.join(&next), next);
        }
    }
    let next = format!("{stem}-{}{ext}", now_ms());
    (dir.join(&next), next)
}

/// 上げるファイルを、作業用のコピーの中に見つける。返すのは、場所と大きさ。だめなら、理由
pub fn upload_source(files: &BrowserFiles, raw: &str) -> Result<(PathBuf, u64), &'static str> {
    let rel = raw.trim().replace('\\', "/");
    let rel = rel.trim_start_matches("./");
    if rel.is_empty() || Path::new(rel).is_absolute() || rel.contains(':') {
        return Err("outside_files");
    }
    let path = Path::new(rel);
    if path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("outside_files");
    }
    if crate::workspace::is_secret_path(rel) || rel.split('/').any(|p| p.eq_ignore_ascii_case(".git")) {
        return Err("secret_file");
    }
    let root = files.workdir.canonicalize().map_err(|_| "no_files")?;
    let full = root.join(path).canonicalize().map_err(|_| "missing_file")?;
    // リンクで、作業用のコピーの外を指していないか
    if !full.starts_with(&root) {
        return Err("outside_files");
    }
    let meta = std::fs::metadata(&full).map_err(|_| "missing_file")?;
    if !meta.is_file() {
        return Err("missing_file");
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("too_large");
    }
    Ok((full, meta.len()))
}

/// 大きさを、人が読む形に（1.2 MB など）
pub fn human_size(bytes: u64) -> String {
    match bytes {
        b if b >= 1024 * 1024 => format!("{:.1} MB", b as f64 / (1024.0 * 1024.0)),
        b if b >= 1024 => format!("{:.1} KB", b as f64 / 1024.0),
        b => format!("{b} B"),
    }
}

impl BrowserHub {
    /// AI が欄に入れたファイルを控える（このあとの送信の帯に、名前と大きさを出す）
    pub(super) fn stage_files(&self, tab: &str, files: Vec<StagedFile>) {
        self.downloads.lock().unwrap().staged.insert(tab.to_string(), (Instant::now(), files));
    }

    /// そのタブで、AI が少し前に欄に入れたファイル（帯に出す）
    pub fn staged_files(&self, tab: &str) -> Vec<StagedFile> {
        let mut downloads = self.downloads.lock().unwrap();
        match downloads.staged.get(tab) {
            Some((at, files)) if at.elapsed() < STAGED_FOR => files.clone(),
            Some(_) => {
                downloads.staged.remove(tab);
                Vec::new()
            }
            None => Vec::new(),
        }
    }

    pub(super) fn clear_staged(&self, tab: &str) {
        self.downloads.lock().unwrap().staged.remove(tab);
    }

    /// 窓の側から：AI のタブで、ファイルを落とし始めた。url はどこから、suggested は、ページが付けた名前（場所つきでもよい）、
    /// total は分かれば大きさ。asked は、人に聞いて「許す」をもらったあと
    pub fn download_starting(&self, tab: &str, url: &str, suggested: &str, total: Option<u64>, asked: bool) -> DownloadStart {
        let found = self.tabs.lock().unwrap().get(tab).and_then(|t| match (&t.owner, &t.allowed) {
            (Owner::Ai { run_id, task_id }, Some(grant)) => Some((run_id.clone(), task_id.clone(), grant.clone(), t.once.clone(), t.stopped, t.url.clone())),
            _ => None,
        });
        let name = safe_file_name(suggested);
        let from = short_url(url);
        let Some((run_id, task_id, grant, once, stopped, page_url)) = found else { return DownloadStart::Refuse("not_ai_tab") };
        let refuse = |hub: &BrowserHub, reason: &'static str, log: Option<&Path>| {
            hub.record_download(
                tab,
                DownloadRecord { run_id: run_id.clone(), task_id: task_id.clone(), name: name.clone(), size: total.unwrap_or(0), from: from.clone(), status: reason.into(), path: None, at: now_ms() },
                log,
            );
            DownloadStart::Refuse(reason)
        };
        let log = grant.files.as_ref().and_then(|f| f.log.clone());
        if stopped {
            return refuse(self, "stopped", log.as_deref());
        }
        let Some(files) = grant.files.clone() else { return refuse(self, "no_files", None) };
        if blocked_name(&name) {
            return refuse(self, "executable", log.as_deref());
        }
        if total.is_some_and(|t| t > MAX_FILE_BYTES) {
            return refuse(self, "too_large", log.as_deref());
        }
        // どこから来たか：ページの中で作ったもの（blob:・data:）は、そのページのサイト。ふつうの URL は、開くサイトの決まりに従う
        let lower = url.trim().to_ascii_lowercase();
        let web = if let Some(rest) = lower.strip_prefix("blob:") {
            Some(rest.to_string())
        } else if lower.starts_with("data:") {
            None
        } else if lower.starts_with("http://") || lower.starts_with("https://") {
            Some(url.trim().to_string())
        } else {
            return refuse(self, "outside_site", log.as_deref());
        };
        if let Some(web) = &web {
            if super::check_url(web, &grant).is_err() {
                return refuse(self, "outside_site", log.as_deref());
            }
            // 0.6.13：計画のサイトのページから落とすものは、置き場所（保存先・CDN）が別のドメインでも、聞かずに落とす
            let from_planned_page = page_url.starts_with("http") && self.nav_planned(&run_id, &task_id, &grant, &page_url, once.as_deref());
            if !asked && !lower.starts_with("blob:") && !from_planned_page && !self.nav_planned(&run_id, &task_id, &grant, web, once.as_deref()) {
                // 前に「この1回」と答えてあれば、それを使う
                let site = site_of(web).unwrap_or_default();
                let answer = self.sends.lock().unwrap().nav_answers.remove(&(run_id.clone(), task_id.clone(), site.clone()));
                match answer {
                    Some(NavAnswer::Once) => {}
                    Some(NavAnswer::Denied) => return refuse(self, "denied", log.as_deref()),
                    Some(NavAnswer::Timeout) => return refuse(self, "timeout", log.as_deref()),
                    None => {
                        let summary = format!("{name}{}", total.map(|t| format!("（{}）", human_size(t))).unwrap_or_default());
                        return match self.ask_send(tab, &run_id, &task_id, &site, "GET", web, DOWNLOAD, &summary) {
                            Some(ask) => DownloadStart::Ask { ask },
                            None => refuse(self, "denied", log.as_deref()),
                        };
                    }
                }
            }
        }
        // 区切りを、その OS の形にそろえる（0.6.3 の試しで、/ と \ が混ざった置き場所では、WebView2 の保存が失敗した）
        let dir = DOWNLOAD_DIR.split('/').fold(files.workdir.clone(), |dir, part| dir.join(part));
        if std::fs::create_dir_all(&dir).is_err() {
            return refuse(self, "failed", log.as_deref());
        }
        let (path, saved) = unique_path(&dir, &name);
        let mut downloads = self.downloads.lock().unwrap();
        downloads.seq += 1;
        let id = format!("d{}", downloads.seq);
        downloads.active.insert(
            id.clone(),
            Active { tab: tab.to_string(), run_id, task_id, name: saved.clone(), rel: format!("{DOWNLOAD_DIR}/{saved}"), path: path.clone(), from, log: files.log.clone(), over: false },
        );
        DownloadStart::Save { id, path }
    }

    /// 窓の側から：落としている途中の大きさ。上限を超えたら false（止める）
    pub fn download_progress_ok(&self, id: &str, received: u64) -> bool {
        if received <= MAX_FILE_BYTES {
            return true;
        }
        if let Some(a) = self.downloads.lock().unwrap().active.get_mut(id) {
            a.over = true;
        }
        false
    }

    /// 窓の側から：落とし終わった（ok でなければ、途中で止まった。reason は、止まった訳）。
    /// 終わったら、中身の頭を見て、動かせるファイル・名前と合わないものは消す
    pub fn download_finished(&self, id: &str, ok: bool, _reason: &str) {
        let Some(a) = self.downloads.lock().unwrap().active.remove(id) else { return };
        let size = std::fs::metadata(&a.path).map(|m| m.len()).unwrap_or(0);
        let status = if !ok {
            let _ = std::fs::remove_file(&a.path);
            if a.over || size > MAX_FILE_BYTES {
                "too_large".to_string()
            } else {
                "failed".to_string()
            }
        } else {
            let mut head = vec![0u8; 4096];
            let read = std::fs::File::open(&a.path).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
            head.truncate(read);
            if executable_head(&head) {
                let _ = std::fs::remove_file(&a.path);
                "executable".to_string()
            } else if size > MAX_FILE_BYTES {
                let _ = std::fs::remove_file(&a.path);
                "too_large".to_string()
            } else if !type_matches(&a.name, &head) {
                let _ = std::fs::remove_file(&a.path);
                "wrong_type".to_string()
            } else if let Some(reason) = super::archive::archive_problem(&a.path) {
                // 0.6.4（B3）：まとめたファイルは、中の名前の一覧だけを見る（展開しない）
                let _ = std::fs::remove_file(&a.path);
                reason.to_string()
            } else if read_head(&a.path, 4 * 1024 * 1024).is_some_and(|bytes| active_page(&a.name, &bytes)) {
                let _ = std::fs::remove_file(&a.path);
                "active_page".to_string()
            } else {
                "saved".to_string()
            }
        };
        let saved = status == "saved";
        self.record_download(&a.tab, DownloadRecord { run_id: a.run_id, task_id: a.task_id, name: a.name, size, from: a.from, path: saved.then_some(a.rel), status, at: now_ms() }, a.log.as_deref());
    }

    /// 落とすことへの、人の答えが出なかった・止められた（聞いたあと）
    pub fn download_refused_after_ask(&self, tab: &str, url: &str, suggested: &str, answer: super::SendAnswer) {
        let found = self.tabs.lock().unwrap().get(tab).and_then(|t| match (&t.owner, &t.allowed) {
            (Owner::Ai { run_id, task_id }, Some(grant)) => Some((run_id.clone(), task_id.clone(), grant.files.as_ref().and_then(|f| f.log.clone()))),
            _ => None,
        });
        let Some((run_id, task_id, log)) = found else { return };
        let status = if answer == super::SendAnswer::Timeout { "timeout" } else { "denied" };
        self.record_download(tab, DownloadRecord { run_id, task_id, name: safe_file_name(suggested), size: 0, from: short_url(url), status: status.into(), path: None, at: now_ms() }, log.as_deref());
    }

    /// 記録に足し、AI にも知らせる（次の道具の答えに添える）
    fn record_download(&self, tab: &str, record: DownloadRecord, log: Option<&Path>) {
        let text = match record.status.as_str() {
            "saved" => format!(
                "Downloaded {} ({}) from {} and saved it in your working copy at {}. You can use that file directly.",
                record.name,
                human_size(record.size),
                record.from,
                record.path.clone().unwrap_or_default()
            ),
            "executable" => format!("The app did not save the download {} from {}: programs and scripts (.exe, .msi, .bat, .ps1 and similar) are never saved.", record.name, record.from),
            "too_large" => format!("The app did not save the download {} from {}: it is larger than {}.", record.name, record.from, human_size(MAX_FILE_BYTES)),
            "wrong_type" => format!("The app deleted the download {} from {}: its contents do not match its file type.", record.name, record.from),
            "denied" => format!("The person did not allow downloading {} from {}. It was not saved.", record.name, record.from),
            "timeout" => format!("The person did not answer in time, so the app did not download {} from {}.", record.name, record.from),
            "no_files" => format!("The app did not save the download {}: this task has no working copy to save files in.", record.name),
            "outside_site" => format!("The app did not save the download {}: it comes from a place this task may not use.", record.name),
            "archive_executable" => format!("The app deleted the download {} from {}: the archive contains a program or script, which is never saved.", record.name, record.from),
            "archive_outside" => format!(
                "The app deleted the download {} from {}: a name inside the archive points outside the folder (../ or an absolute path), or a link inside it points outside.",
                record.name, record.from
            ),
            "active_page" => format!(
                "The app deleted the download {} from {}: it is a web page or SVG with scripts in it, which could run on the PC when opened. Pages with scripts are not kept.",
                record.name, record.from
            ),
            "archive_unreadable" => format!(
                "The app deleted the download {} from {}: the list of files inside the archive could not be read without unpacking it (7z, encrypted or broken archives are not kept).",
                record.name, record.from
            ),
            _ => format!("The download {} from {} failed and was not saved.", record.name, record.from),
        };
        self.keep_download(record, log);
        self.sends.lock().unwrap().note(tab, text);
        self.send_cv.notify_all();
    }

    /// 記録に足す（作業の記録のファイルと、画面に出す一覧）。AI には知らせない（道具の答えで伝えるとき。0.6.4 の save_image）
    pub(super) fn keep_download(&self, record: DownloadRecord, log: Option<&Path>) {
        if let Some(log) = log {
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
                let _ = writeln!(f, "{}", serde_json::to_string(&record).unwrap_or_default());
            }
        }
        let mut downloads = self.downloads.lock().unwrap();
        downloads.done.push(record);
        let over = downloads.done.len().saturating_sub(MAX_DOWNLOAD_RECORDS);
        downloads.done.drain(..over);
    }

    /// その作業の、落としたファイルの記録
    pub fn downloads_for(&self, run_id: &str, task_id: &str) -> Vec<DownloadRecord> {
        self.downloads.lock().unwrap().done.iter().filter(|d| d.run_id == run_id && d.task_id == task_id).cloned().collect()
    }

    /// 最近の、落としたファイルの記録（画面に出す）
    pub fn recent_downloads(&self) -> Vec<DownloadRecord> {
        self.downloads.lock().unwrap().done.iter().rev().take(20).cloned().collect()
    }

    /// その作業で、まだ落としている途中のものがあるか
    pub(super) fn downloading(&self, tab: &str) -> bool {
        self.downloads.lock().unwrap().active.values().any(|a| a.tab == tab)
    }
}

/// 許可から、ファイルの置き場所を取り出す（無ければ、上げる・落とすは使えない）
pub(super) fn files_of(grant: &BrowserGrant) -> Option<&BrowserFiles> {
    grant.files.as_ref()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_heads() {
        assert!(blocked_name("setup.exe"));
        assert!(blocked_name("run.PS1"));
        assert!(blocked_name("a.cmd."));
        assert!(blocked_name("disk.iso"));
        for name in ["help.chm", "a.cab", "d.vhdx", "d.img", "x.xll", "e.scf", "app.appref-ms", "s.settingcontent-ms", "l.library-ms", "q.search-ms", "m.msh", "page.mht", "page.MHTML"] {
            assert!(blocked_name(name), "{name}");
        }
        assert!(!blocked_name("model.glb"));
        assert!(executable_head(b"MZ\x90\x00"));
        assert!(!executable_head(b"glTF\x02\x00"));
        assert!(type_matches("a.png", &[0x89, b'P', b'N', b'G', 0, 0]));
        assert!(!type_matches("a.png", b"MZ"));
        assert!(type_matches("model.glb", b"glTF\x02\0\0\0"));
        assert!(!type_matches("model.glb", b"<html>"));
        assert!(type_matches("notes.unknown", b"anything"));
        assert_eq!(safe_file_name("..\\..\\evil:name.png"), "evil_name.png");
        assert_eq!(safe_file_name("C:/Users/x/Downloads/model.glb"), "model.glb");
        assert_eq!(safe_file_name("CON.txt"), "download-CON.txt");
        assert_eq!(safe_file_name(" .. "), "download");
        assert_eq!(human_size(1536), "1.5 KB");
    }

    #[test]
    fn pages_and_svgs_with_scripts_are_not_kept() {
        assert!(active_page("page.html", b"<html><body><script>alert(1)</script></body></html>"));
        assert!(active_page("icon.svg", b"<svg xmlns='http://www.w3.org/2000/svg' onload='x()'><circle r='4'/></svg>"));
        assert!(active_page("icon.svg", b"<svg><a href='javascript:x()'>go</a></svg>"));
        assert!(active_page("noext", b"<!DOCTYPE html><p>hi</p><SCRIPT src=a.js></SCRIPT>"), "名前に拡張子が無くても、中身がページなら見る");
        assert!(!active_page("icon.svg", b"<svg xmlns='http://www.w3.org/2000/svg'><circle r='4' fill='red'/></svg>"));
        assert!(!active_page("page.html", b"<html><body><p>one = two, online only</p></body></html>"));
        assert!(!active_page("data.json", b"{\"script\": \"<script>\"}"), "ページでない種類は見ない");
    }

    #[test]
    fn upload_only_from_the_working_copy() {
        let root = std::env::temp_dir().join(format!("maic-upload-{}", now_ms()));
        std::fs::create_dir_all(root.join("assets")).unwrap();
        std::fs::write(root.join("assets/in.png"), [0x89, b'P', b'N', b'G']).unwrap();
        std::fs::write(root.join(".env"), "SECRET=1").unwrap();
        let outside = root.with_extension("outside.txt");
        std::fs::write(&outside, "x").unwrap();
        let files = BrowserFiles { workdir: root.clone(), log: None };
        let (path, size) = upload_source(&files, "assets/in.png").unwrap();
        assert!(path.ends_with("in.png") && size == 4);
        assert_eq!(upload_source(&files, "./assets\\in.png").map(|(_, s)| s), Ok(4));
        assert_eq!(upload_source(&files, "../maic.txt"), Err("outside_files"));
        assert_eq!(upload_source(&files, outside.to_str().unwrap()), Err("outside_files"));
        assert_eq!(upload_source(&files, ".env"), Err("secret_file"));
        assert_eq!(upload_source(&files, ".git/config"), Err("secret_file"));
        assert_eq!(upload_source(&files, "assets/none.png"), Err("missing_file"));
        assert_eq!(upload_source(&files, "assets"), Err("missing_file"));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_file(&outside);
    }
}
