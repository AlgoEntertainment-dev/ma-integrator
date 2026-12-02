//! 0.6.16：チャットで「開いて」と頼まれたときに、1つのファイル（画像・3D・PDF・動画・音・Markdown など）を、
//! この PC の既定のアプリで開くための決まり。
//!
//! - 開けるのは、その会話の作業場所か、その会話の実行の作業用のコピーの**中の**ファイルだけ（場所は、AI に書かせない。
//!   AI が書けるのは、その中の相対パスだけ）。`..`・絶対パス・ドライブ名・`:`（別のデータの流れ）は断る。
//!   リンクをたどって外に出るもの（シンボリックリンク・ジャンクション）も断る（正規の場所が、中にあるかを確かめる）。
//! - 開けるのは、決まった種類（拡張子）だけ。プログラム（.exe・.bat・.ps1・.lnk・.js など）や、
//!   ブラウザで動く .html は、既定のアプリでは開かない（Web のものは、今までどおり、アプリの別の窓で開く）。
//! - 候補を探すときは、リンクをたどらない。node_modules・.git などの大きいフォルダは見ない。

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

pub const ERR_BAD_PATH: &str = "open_bad_path";
pub const ERR_NOT_FOUND: &str = "open_not_found";
pub const ERR_KIND: &str = "open_kind";
/// この PC に、その種類を開くアプリが無い（Windows は、無いときに何も出さないことがあるので、先に確かめる）
pub const ERR_NO_APP: &str = "open_no_app";

/// 相対パスの長さの上限
pub const MAX_REL: usize = 300;
/// 候補の数の上限
const MAX_FILES: usize = 50;
/// 候補を探すときに見る数の上限（大きい作業場所でも、すぐ終わるように）
const MAX_VISIT: usize = 5000;
/// 候補を探す深さ
const MAX_DEPTH: usize = 4;
/// 候補を探さないフォルダ
const SKIP_DIRS: [&str; 12] = ["node_modules", "target", "__pycache__", "venv", "Library", "Temp", "obj", "bin", "vendor", "Pods", "DerivedData", "Logs"];

/// 既定のアプリで開いてよい種類（拡張子 → 種類）
const KINDS: [(&str, &str); 42] = [
    ("png", "image"),
    ("jpg", "image"),
    ("jpeg", "image"),
    ("gif", "image"),
    ("webp", "image"),
    ("bmp", "image"),
    ("avif", "image"),
    ("tif", "image"),
    ("tiff", "image"),
    ("ico", "image"),
    ("svg", "image"),
    ("glb", "model"),
    ("gltf", "model"),
    ("obj", "model"),
    ("fbx", "model"),
    ("stl", "model"),
    ("ply", "model"),
    ("3mf", "model"),
    ("usdz", "model"),
    ("pdf", "pdf"),
    ("mp4", "video"),
    ("webm", "video"),
    ("mov", "video"),
    ("mkv", "video"),
    ("avi", "video"),
    ("m4v", "video"),
    ("mp3", "audio"),
    ("wav", "audio"),
    ("ogg", "audio"),
    ("flac", "audio"),
    ("m4a", "audio"),
    ("md", "text"),
    ("markdown", "text"),
    ("txt", "text"),
    ("csv", "text"),
    ("tsv", "text"),
    ("log", "text"),
    ("json", "text"),
    ("docx", "doc"),
    ("xlsx", "doc"),
    ("pptx", "doc"),
    ("odt", "doc"),
];

/// そのファイルの種類（開いてよいものだけ。ほかは None）
pub fn kind_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    KINDS.iter().find(|(e, _)| *e == ext).map(|(_, k)| *k)
}

/// その場所の中身の見立て（開き方を決めるため）
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    /// Web のもの（index.html か、package.json の台本）があって、アプリの別の窓で開ける
    pub web: bool,
    /// このアプリでは動かせないプロジェクト（godot・unity）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<&'static str>,
    /// 既定のアプリで開ける、1つのファイルの候補（相対パス。/ でつなぐ。見つけた順）
    pub files: Vec<ProbeFile>,
    /// 候補が多すぎて、全部は出していない
    pub more: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProbeFile {
    pub path: String,
    pub kind: &'static str,
}

/// その場所を見て、開き方の手がかりを返す（中身は読まない。名前だけ）
pub fn probe(dir: &Path) -> Probe {
    let (web, engine) = match crate::play::detect(dir) {
        crate::play::Plan::Script { .. } | crate::play::Plan::Static { .. } => (true, None),
        crate::play::Plan::Unsupported(engine) => (false, Some(engine)),
        crate::play::Plan::Nothing => (false, None),
    };
    let mut files = Vec::new();
    let mut visited = 0usize;
    let mut more = false;
    collect(dir, dir, 0, &mut files, &mut visited, &mut more);
    Probe { web, engine, files, more }
}

fn collect(root: &Path, dir: &Path, depth: usize, out: &mut Vec<ProbeFile>, visited: &mut usize, more: &mut bool) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    let mut subdirs = Vec::new();
    for entry in entries {
        *visited += 1;
        if *visited > MAX_VISIT {
            *more = true;
            return;
        }
        // リンクは、たどらない（シンボリックリンク・ジャンクションは、symlink_metadata で見分ける）
        let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
        if meta.file_type().is_symlink() || is_reparse(&meta) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if meta.is_dir() {
            if !name.starts_with('.') && !SKIP_DIRS.contains(&name.as_str()) && depth + 1 < MAX_DEPTH {
                subdirs.push(entry.path());
            }
            continue;
        }
        if !meta.is_file() || name.starts_with('.') {
            continue;
        }
        if let Some(kind) = kind_of(&entry.path()) {
            if out.len() >= MAX_FILES {
                *more = true;
                return;
            }
            if let Ok(rel) = entry.path().strip_prefix(root) {
                out.push(ProbeFile { path: rel.to_string_lossy().replace('\\', "/"), kind });
            }
        }
    }
    for sub in subdirs {
        collect(root, &sub, depth + 1, out, visited, more);
        if *more {
            return;
        }
    }
}

#[cfg(windows)]
fn is_reparse(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse(_meta: &fs::Metadata) -> bool {
    false
}

/// AI が書いた相対パスの形を確かめる（場所の中を指すものだけ。中身は見ない）
pub fn check_rel(rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim();
    if rel.is_empty() || rel.len() > MAX_REL || rel.chars().any(|c| c.is_control() || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|') {
        return Err(ERR_BAD_PATH.into());
    }
    if rel.starts_with('/') || rel.starts_with('\\') || rel.starts_with('~') {
        return Err(ERR_BAD_PATH.into());
    }
    let parts: Vec<&str> = rel.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    if parts.iter().any(|p| *p == "." || *p == "..") {
        return Err(ERR_BAD_PATH.into());
    }
    let path: PathBuf = parts.into_iter().collect();
    if path.as_os_str().is_empty() || !path.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(ERR_BAD_PATH.into());
    }
    // 名前の終わりの点と空白は、Windows では消えて、別のファイルを指すことがある
    if path.components().any(|c| c.as_os_str().to_string_lossy().ends_with(['.', ' '])) {
        return Err(ERR_BAD_PATH.into());
    }
    Ok(path)
}

/// その場所の中の、開いてよいファイルの、正規の場所。リンクで外に出るもの・種類が違うもの・無いものは断る
pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = check_rel(rel)?;
    if kind_of(&rel).is_none() {
        return Err(ERR_KIND.into());
    }
    let root = fs::canonicalize(root).map_err(|_| ERR_NOT_FOUND.to_string())?;
    let target = fs::canonicalize(root.join(&rel)).map_err(|_| ERR_NOT_FOUND.to_string())?;
    if !target.starts_with(&root) || !target.is_file() {
        return Err(ERR_NOT_FOUND.into());
    }
    // 正規の場所でも、種類を確かめ直す（リンクの先の名前が違うことがある）
    if kind_of(&target).is_none() {
        return Err(ERR_KIND.into());
    }
    Ok(plain(target))
}

/// この PC に、そのファイルの種類を開くアプリが決まっているか。
/// Windows では、既定のアプリが消えている（入れていたアプリを外した など）と、開いても何も出ずに「開いた」ことになる。
/// そのため、開く前に、種類に結び付いたアプリの名前を引けるかを確かめる（引けなければ、開かずに、無いと答える）。
#[cfg(windows)]
pub fn has_app(path: &Path) -> bool {
    use windows::core::{w, HSTRING, PWSTR};
    use windows::Win32::UI::Shell::{AssocQueryStringW, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_FRIENDLYAPPNAME};
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let ext = HSTRING::from(format!(".{ext}"));
    let mut buf = [0u16; 512];
    let mut n = buf.len() as u32;
    // SAFETY: 入れ物（buf）と、その長さ（n）を正しく渡している
    let hr = unsafe { AssocQueryStringW(ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_FRIENDLYAPPNAME, &ext, w!("open"), Some(PWSTR(buf.as_mut_ptr())), &mut n) };
    hr.is_ok() && n > 1
}

/// Windows 以外は、OS に任せる（開けなければ、開くときに失敗が返る）
#[cfg(not(windows))]
pub fn has_app(_path: &Path) -> bool {
    true
}

/// Windows の正規の場所の頭（`\\?\C:\…`）を、ふつうの形（`C:\…`）にする（既定のアプリに渡すため）。ネットワークの場所などは、そのまま
fn plain(path: PathBuf) -> PathBuf {
    let short = path.to_string_lossy().strip_prefix(r"\\?\").filter(|rest| rest.as_bytes().get(1) == Some(&b':')).map(PathBuf::from);
    short.unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_are_only_viewers_not_programs() {
        assert_eq!(kind_of(Path::new("a/b.PNG")), Some("image"));
        assert_eq!(kind_of(Path::new("chest.glb")), Some("model"));
        assert_eq!(kind_of(Path::new("doc.pdf")), Some("pdf"));
        assert_eq!(kind_of(Path::new("clip.mp4")), Some("video"));
        assert_eq!(kind_of(Path::new("README.md")), Some("text"));
        for bad in ["a.exe", "a.bat", "a.cmd", "a.ps1", "a.lnk", "a.url", "a.js", "a.vbs", "a.html", "a.htm", "a.msi", "a.hta", "a.scr", "a.jar", "a.docm", "a", "a.svg.exe"] {
            assert_eq!(kind_of(Path::new(bad)), None, "{bad}");
        }
    }

    /// 0.6.16：開くアプリが決まっていない種類は、開いたことにしない（Windows は、何も出さずに終わるため）
    #[cfg(windows)]
    #[test]
    fn a_kind_with_no_app_is_not_reported_as_opened() {
        assert!(!has_app(Path::new("a.maic-no-such-kind")));
        assert!(!has_app(Path::new("no-extension")));
    }

    #[test]
    fn relative_paths_must_stay_inside() {
        assert!(check_rel("images/a.png").is_ok());
        assert!(check_rel("images\\a.png").is_ok());
        for bad in [
            "",
            " ",
            "../a.png",
            "a/../../b.png",
            "/etc/a.png",
            "\\a.png",
            "C:\\a.png",
            "C:a.png",
            "a.png:zone",
            "~/a.png",
            "./a.png",
            "a/./b.png",
            "a.png.",
            "a/b /c.png",
            "a/b./c.png",
            "a\u{0}.png",
            "a?.png",
            "a*.png",
        ] {
            assert!(check_rel(bad).is_err(), "{bad:?}");
        }
        assert!(check_rel(&"a/".repeat(200)).is_err());
    }

    #[test]
    fn resolve_and_probe_stay_inside_the_folder() {
        let dir = crate::testdir::TestDir::new("maic-open", "files");
        let root = dir.path();
        fs::create_dir_all(root.join("out/sub")).unwrap();
        fs::create_dir_all(root.join("node_modules/x")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("out/chest.glb"), b"glb").unwrap();
        fs::write(root.join("out/sub/shot.png"), b"png").unwrap();
        fs::write(root.join("node_modules/x/logo.png"), b"png").unwrap();
        fs::write(root.join(".git/a.png"), b"png").unwrap();
        fs::write(root.join("run.bat"), b"echo").unwrap();
        fs::write(root.join("notes.md"), b"# hi").unwrap();

        let p = probe(root);
        assert!(!p.web);
        assert_eq!(p.engine, None);
        let names: Vec<_> = p.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(names, ["notes.md", "out/chest.glb", "out/sub/shot.png"]);
        assert!(!p.more);

        let glb = resolve(root, "out/chest.glb").unwrap();
        assert!(glb.ends_with("chest.glb"));
        assert!(!glb.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(resolve(root, "run.bat").unwrap_err(), ERR_KIND);
        assert_eq!(resolve(root, "out/missing.png").unwrap_err(), ERR_NOT_FOUND);
        assert_eq!(resolve(root, "out").unwrap_err(), ERR_KIND);
        assert_eq!(resolve(root, "../outside.png").unwrap_err(), ERR_BAD_PATH);

        // Web のものがあれば、web
        fs::write(root.join("index.html"), b"<html></html>").unwrap();
        assert!(probe(root).web);
    }

    #[cfg(windows)]
    #[test]
    fn links_out_of_the_folder_are_not_followed() {
        let outside = crate::testdir::TestDir::new("maic-open", "out");
        fs::write(outside.path().join("secret.png"), b"png").unwrap();
        let dir = crate::testdir::TestDir::new("maic-open", "link");
        let root = dir.path();
        // ジャンクション（管理者でなくても作れる）
        let status = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(root.join("link")).arg(outside.path()).output();
        if !status.map(|o| o.status.success()).unwrap_or(false) {
            return;
        }
        let files = probe(root).files;
        let resolved = resolve(root, "link/secret.png");
        // 片付け：確かめる前に、ジャンクションを、先をたどらずに外す
        let _ = std::process::Command::new("cmd").args(["/c", "rmdir"]).arg(root.join("link")).output();
        assert!(files.is_empty());
        assert_eq!(resolved.unwrap_err(), ERR_NOT_FOUND);
        assert!(outside.path().join("secret.png").is_file());
    }
}
