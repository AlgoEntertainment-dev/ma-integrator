//! 添付と、作業場所（フォルダ）。
//!
//! - 添付：ユーザーが選んだファイル（テキスト・画像・PDF）を、アプリのデータ領域の `attachments/<会話ID>/` に写して持つ。
//!   画面には、名前・種類・大きさだけを返す。中身は、送るときにエンジンの窓が読む
//! - 作業場所：会話ごとに1つ選べるフォルダ。選ぶのは、画面の窓のフォルダ選択のダイアログだけ。
//!   アプリが読むのは、作業場所の中の、git が無視していない、秘密が入りがちでないファイルだけ
//!
//! git は、決まった引数で直接起動する（シェルを通さない）。

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::storage::valid_id;

/// 添付1つの大きさの上限（バイト）
pub const MAX_TEXT_BYTES: u64 = 200 * 1024;
pub const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
pub const MAX_PDF_BYTES: u64 = 20 * 1024 * 1024;
/// 作業場所のファイルの一覧に出す数の上限
pub const MAX_LISTED_FILES: usize = 5000;

pub const ERR_SECRET: &str = "attachment_secret_file";
pub const ERR_TOO_LARGE: &str = "attachment_too_large";
pub const ERR_UNSUPPORTED: &str = "attachment_unsupported_type";
pub const ERR_OUTSIDE: &str = "workspace_outside";
pub const ERR_NO_WORKSPACE: &str = "workspace_not_set";

/// 画面に返す、添付の控え（中身は入れない）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    pub id: String,
    pub name: String,
    /// "text" | "image" | "pdf"
    pub kind: String,
    pub mime: String,
    pub size: u64,
}

/// 添付できなかったファイルと、その理由
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickResult {
    pub attached: Vec<AttachmentMeta>,
    pub skipped: Vec<Skipped>,
}

/// 画面に返す、作業場所の情報
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub path: String,
    /// git のリポジトリの中か（そうでなければ、エージェントには使えない）
    pub git: bool,
    /// 隔離できないエージェントを、この作業場所で動かすことに同意したエージェントの種類（Rust 側の lib.rs が入れる）
    pub consent: Vec<String>,
    /// Windows で、Claude Code を WSL2 の中で動かすときの、Linux の名前（Rust 側の lib.rs が入れる）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wsl: Option<String>,
    /// いまのコミット（「比べる実行」で、A と B を同じところから始めるのに使う）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// この作業場所で、作ったものを動かして試す（作ったものを開く）ことに、同意したか（Rust 側の host.rs が入れる）
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub play: bool,
    /// エージェントのネット・MCP の許し方（Rust 側の host.rs が入れる。名刺に「承認があれば使える」を載せるかに使う）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net_policy: Option<crate::agents::NetPolicy>,
    /// この作業場所の秘密の名前（値は入らない。Rust 側の host.rs が入れる。承認の画面に「渡します」と出すのに使う）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<String>,
    /// 0.6.0：作業場所の設定と、自分の MCP を、作業者に読ませるか（Rust 側の host.rs が入れる）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_config: Option<bool>,
}

// ---- 秘密が入りがちなファイル ----

/// 秘密が入りがちなファイルか（一覧に出さず、送らない）。場所は、`/` 区切りの相対の道で渡す。
pub fn is_secret_path(path: &str) -> bool {
    let lower = path.replace('\\', "/").to_ascii_lowercase();
    let parts: Vec<&str> = lower.split('/').filter(|p| !p.is_empty()).collect();
    let Some(name) = parts.last() else {
        return true;
    };
    // 秘密の置き場になるフォルダの中
    if parts[..parts.len() - 1].iter().any(|dir| matches!(*dir, ".git" | ".ssh" | ".aws" | ".gnupg" | ".azure" | ".kube" | ".docker")) {
        return true;
    }
    *name == ".env"
        || name.starts_with(".env.")
        || name.ends_with(".env")
        || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk"].iter().any(|ext| name.ends_with(ext))
        || ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"].iter().any(|prefix| name.starts_with(prefix))
        || name.contains("credentials")
        || name.contains("secret")
        || matches!(*name, ".npmrc" | ".netrc" | ".pypirc" | ".htpasswd" | "token.json")
}

// ---- 添付の種類 ----

const TEXT_EXTENSIONS: &[&str] = &[
    "txt",
    "md",
    "markdown",
    "csv",
    "tsv",
    "json",
    "jsonl",
    "yaml",
    "yml",
    "toml",
    "ini",
    "xml",
    "html",
    "htm",
    "css",
    "scss",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "py",
    "rb",
    "rs",
    "go",
    "java",
    "kt",
    "swift",
    "c",
    "h",
    "cpp",
    "hpp",
    "cs",
    "php",
    "sh",
    "bash",
    "ps1",
    "bat",
    "sql",
    "tex",
    "log",
    "diff",
    "patch",
    "vue",
    "svelte",
    "dart",
    "lua",
    "r",
    "pl",
    "gradle",
    "cfg",
    "conf",
    "lock",
    "gitignore",
    "dockerfile",
    "makefile",
];

/// ファイルの名前と中身から、添付の種類（kind, mime）を決める。受け取れない種類・大きすぎるものは断る。
pub fn classify(name: &str, bytes: &[u8]) -> Result<(&'static str, String), String> {
    let lower = name.to_ascii_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or_default();
    let size = bytes.len() as u64;
    let image = match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    };
    if let Some(mime) = image {
        // 拡張子だけでなく、中身の先頭も確かめる（名前を変えただけの別のファイルを、画像として送らない）
        let looks_right = match mime {
            "image/png" => bytes.starts_with(&[0x89, b'P', b'N', b'G']),
            "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
            "image/gif" => bytes.starts_with(b"GIF8"),
            _ => bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        };
        if !looks_right {
            return Err(ERR_UNSUPPORTED.into());
        }
        if size > MAX_IMAGE_BYTES {
            return Err(ERR_TOO_LARGE.into());
        }
        return Ok(("image", mime.to_string()));
    }
    if ext == "pdf" {
        if !bytes.starts_with(b"%PDF-") {
            return Err(ERR_UNSUPPORTED.into());
        }
        if size > MAX_PDF_BYTES {
            return Err(ERR_TOO_LARGE.into());
        }
        return Ok(("pdf", "application/pdf".to_string()));
    }
    // それ以外は、テキストとして読めるものだけ（知っている拡張子か、拡張子なし）。中身が UTF-8 の文章であること
    let known = TEXT_EXTENSIONS.contains(&ext) || !lower.contains('.') || TEXT_EXTENSIONS.contains(&lower.trim_start_matches('.'));
    if !known || bytes.contains(&0) || std::str::from_utf8(bytes).is_err() {
        return Err(ERR_UNSUPPORTED.into());
    }
    if size > MAX_TEXT_BYTES {
        return Err(ERR_TOO_LARGE.into());
    }
    Ok(("text", "text/plain".to_string()))
}

// ---- 添付の置き場所 ----

fn attachments_dir(root: &Path, conv_id: &str) -> Result<PathBuf, String> {
    if !valid_id(conv_id) {
        return Err("invalid_id".into());
    }
    Ok(root.join("attachments").join(conv_id))
}

fn new_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    format!("a{:x}-{:x}-{:x}", nanos, std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed))
}

/// ファイルを添付として写す。秘密が入りがちなファイル、受け取れない種類、大きすぎるものは断る。
pub fn store_attachment(root: &Path, conv_id: &str, name: &str, bytes: &[u8]) -> Result<AttachmentMeta, String> {
    if is_secret_path(name) {
        return Err(ERR_SECRET.into());
    }
    let (kind, mime) = classify(name, bytes)?;
    let dir = attachments_dir(root, conv_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("storage: {e}"))?;
    let id = new_id();
    // 種類は、ファイルの名前に入れておく（読むときに、どう返すかを決めるため）
    fs::write(dir.join(format!("{id}.{kind}")), bytes).map_err(|e| format!("storage: {e}"))?;
    Ok(AttachmentMeta { id, name: name.to_string(), kind: kind.to_string(), mime, size: bytes.len() as u64 })
}

/// 生成の道具が作ったものの、大きさの上限（3D や動画は、画像より大きい）
pub const MAX_MEDIA_BYTES: usize = 64 * 1024 * 1024;

/// 生成の道具が作ったもの（音・3D・動画・SVG・画像）の種類を、中身の先頭で確かめる。知らない種類は、断る
pub fn media_mime(bytes: &[u8], claimed: &str) -> Result<&'static str, String> {
    let head = &bytes[..bytes.len().min(512)];
    let text = String::from_utf8_lossy(head);
    let text = text.trim_start_matches('\u{feff}').trim_start();
    let mime = if bytes.starts_with(b"ID3") || (bytes.len() > 1 && bytes[0] == 0xFF && bytes[1] & 0xE0 == 0xE0) {
        "audio/mpeg"
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        "audio/wav"
    } else if bytes.starts_with(b"OggS") {
        "audio/ogg"
    } else if bytes.starts_with(b"glTF") {
        "model/gltf-binary"
    } else if bytes.starts_with(b"Kaydara FBX Binary  \0") {
        // Tripo P2 の四角い面のモデル（バイナリの FBX だけ。文字の FBX は、受け付けない）
        "model/x-fbx"
    } else if bytes.len() > 12 && &bytes[4..8] == b"ftyp" {
        if claimed.starts_with("audio/") {
            "audio/mp4"
        } else {
            "video/mp4"
        }
    } else if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        "video/webm"
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if (text.starts_with("<svg") || text.starts_with("<?xml")) && std::str::from_utf8(bytes).is_ok_and(|t| t.contains("<svg")) {
        "image/svg+xml"
    } else {
        return Err(ERR_UNSUPPORTED.into());
    };
    if bytes.len() > MAX_MEDIA_BYTES {
        return Err(ERR_TOO_LARGE.into());
    }
    Ok(mime)
}

/// 生成の道具が作ったものを、その会話の添付の置き場所に保存する（種類は、中身で確かめる）
pub fn store_media(root: &Path, conv_id: &str, name: &str, bytes: &[u8], claimed: &str) -> Result<AttachmentMeta, String> {
    if is_secret_path(name) {
        return Err(ERR_SECRET.into());
    }
    let mime = media_mime(bytes, claimed)?;
    let dir = attachments_dir(root, conv_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("storage: {e}"))?;
    let id = new_id();
    fs::write(dir.join(format!("{id}.media")), bytes).map_err(|e| format!("storage: {e}"))?;
    Ok(AttachmentMeta { id, name: name.to_string(), kind: "media".into(), mime: mime.to_string(), size: bytes.len() as u64 })
}

/// AI が作った画像（base64）を、その会話の添付の置き場所に保存する。画像でないものは、断る。
pub fn store_image_base64(root: &Path, conv_id: &str, name: &str, data: &str) -> Result<AttachmentMeta, String> {
    let bytes = STANDARD.decode(data.trim()).map_err(|_| ERR_UNSUPPORTED.to_string())?;
    let (kind, _) = classify(name, &bytes)?;
    if kind != "image" {
        return Err(ERR_UNSUPPORTED.into());
    }
    store_attachment(root, conv_id, name, &bytes)
}

fn find_attachment(root: &Path, conv_id: &str, id: &str) -> Result<(PathBuf, String), String> {
    if !valid_id(id) {
        return Err("invalid_id".into());
    }
    let dir = attachments_dir(root, conv_id)?;
    for kind in ["text", "image", "pdf", "media"] {
        let path = dir.join(format!("{id}.{kind}"));
        if path.is_file() {
            return Ok((path, kind.to_string()));
        }
    }
    Err("attachment_not_found".into())
}

/// 画像の添付の、ファイルの場所（作業用のコピーに写すため）。画像と、生成の道具が作ったもの（音・3D・動画・SVG）のほかは、断る
pub fn image_attachment_path(root: &Path, conv_id: &str, id: &str) -> Result<PathBuf, String> {
    match find_attachment(root, conv_id, id)? {
        (path, kind) if kind == "image" || kind == "media" => Ok(path),
        _ => Err(ERR_UNSUPPORTED.into()),
    }
}

/// 添付の中身を読む。テキストは文字列そのまま、画像と PDF は base64。
pub fn load_attachment(root: &Path, conv_id: &str, id: &str) -> Result<String, String> {
    let (path, kind) = find_attachment(root, conv_id, id)?;
    let bytes = fs::read(path).map_err(|e| format!("storage: {e}"))?;
    if kind == "text" {
        String::from_utf8(bytes).map_err(|_| ERR_UNSUPPORTED.to_string())
    } else {
        Ok(STANDARD.encode(bytes))
    }
}

/// 送る前に外した添付を、置き場所から消す。
pub fn discard_attachment(root: &Path, conv_id: &str, id: &str) -> Result<(), String> {
    let (path, _) = find_attachment(root, conv_id, id)?;
    fs::remove_file(path).map_err(|e| format!("storage: {e}"))
}

/// 会話を消したときに、その会話の添付を消す。
pub fn delete_attachments(root: &Path, conv_id: &str) {
    if let Ok(dir) = attachments_dir(root, conv_id) {
        let _ = fs::remove_dir_all(dir);
    }
}

// ---- git ----

/// git を、決まった引数で起動して、標準出力を返す（シェルは通さない。入力を待たない）。
pub fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    git_env(cwd, args, &[])
}

/// git と同じ。そのうえで、環境変数を渡す（0.6.17：巻き戻しの控えを、人の索引に触らずに作るため。GIT_INDEX_FILE など）
pub fn git_env(cwd: &Path, args: &[&str], env: &[(&str, &Path)]) -> Result<String, String> {
    let mut command = Command::new("git");
    // 0.6.52：git と、git が動かすもの（フック・fsmonitor・フィルター）に、アプリの秘密の環境変数を渡さない
    // （作業者が、作業用のコピーの共通の .git にフックを仕込んでも、API キーなどを読めないように。エージェントと同じ外し方）
    crate::agents::prepare_env(&mut command, &[]);
    for (name, value) in env {
        command.env(name, value);
    }
    // macOS と Linux では、よく入る場所（Homebrew など）も PATH に足す（Finder から起動したアプリの PATH は、短いため）
    if let Some(path) = crate::os::child_path(&crate::os::search_dirs()) {
        command.env("PATH", path);
    }
    let output = command
        .args(["-c", "core.quotepath=off", "-c", "core.fsmonitor=false"])
        .args(git_hook_args(args))
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .output()
        .map_err(|_| "git_not_found".to_string())?;
    if !output.status.success() {
        return Err(format!("git_failed: {}", String::from_utf8_lossy(&output.stderr).trim().chars().take(400).collect::<String>()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// 0.6.52：アプリが動かす git では、フックを動かさない（フックの場所を、作れない場所にする）。
/// 送る（push）ときだけは、利用者のフック（Git LFS の pre-push など）を動かす。環境変数は、どれも外してある
const NO_HOOKS: &str = if cfg!(windows) { "core.hooksPath=NUL" } else { "core.hooksPath=/dev/null" };

fn git_hook_args(args: &[&str]) -> &'static [&'static str] {
    if args.first() == Some(&"push") {
        &[]
    } else {
        &["-c", NO_HOOKS]
    }
}

/// 外部のプログラム（git など）に渡せる形の場所にする（OS ごとの違いは os.rs）
pub fn plain_path(path: &Path) -> PathBuf {
    crate::os::plain_path(path)
}

/// そのフォルダが、git のリポジトリ（作業ツリー）の中か。
pub fn is_git_repo(path: &Path) -> bool {
    git(path, &["rev-parse", "--is-inside-work-tree"]).is_ok_and(|out| out.trim() == "true")
}

pub fn workspace_info(path: &Path) -> WorkspaceInfo {
    let is_git = is_git_repo(path);
    let head = if is_git { git(path, &["rev-parse", "HEAD"]).ok().map(|h| h.trim().to_string()).filter(|h| h.len() >= 40) } else { None };
    WorkspaceInfo { path: path.to_string_lossy().into_owned(), git: is_git, consent: Vec::new(), wsl: None, head, play: false, net_policy: None, secrets: Vec::new(), project_config: None }
}

// ---- 作業場所のファイル ----

/// git のリポジトリでないフォルダの中を、たどる（隠しフォルダと、依存物・生成物のフォルダは見ない）。
fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_LISTED_FILES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if !name.starts_with('.') && !matches!(name.as_str(), "node_modules" | "target" | "dist" | "build" | "__pycache__" | "venv") {
                walk(root, &entry.path(), out);
            }
        } else if let Ok(rel) = entry.path().strip_prefix(root) {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
}

/// 作業場所のファイルの一覧（添付の候補）。git が無視しているファイルと、秘密が入りがちなファイルは出さない。
pub fn list_files(workspace: &Path) -> Result<Vec<String>, String> {
    let mut files: Vec<String> = if is_git_repo(workspace) {
        // 追跡しているファイルと、追跡していないが無視もしていないファイル。作業場所からの相対の道で返る
        git(workspace, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"])?.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect()
    } else {
        let mut out = Vec::new();
        walk(workspace, workspace, &mut out);
        out
    };
    files.retain(|p| !is_secret_path(p));
    files.sort();
    files.dedup();
    files.truncate(MAX_LISTED_FILES);
    Ok(files)
}

// ---- 計画に添える、ファイルの中身の要点（0.5.6） ----

/// 計画を立てる席に渡す、ファイルの中身（頭の部分）
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileExcerpt {
    pub path: String,
    pub text: String,
    /// 頭の部分だけか
    pub truncated: bool,
    /// ファイル全体の大きさ（バイト）
    pub size: u64,
    /// 頭の部分だけのとき：ファイル全体から拾った、関数・クラス・主な処理の名前（「行番号 名前」。0.6.0・ISSUES 235）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub outline: Vec<String>,
}

/// 名前の一覧に入れる数の上限
const OUTLINE_MAX: usize = 80;
/// 名前の一覧のために読む、ファイルの大きさの上限（これより大きいファイルは、ここまでから拾う）
const OUTLINE_READ: u64 = 2 * 1024 * 1024;

/// 1行から、関数・クラスなどの名前を拾う（JavaScript・TypeScript・Python・Rust・Go・C#・GDScript のよくある書き方）
fn outline_name(line: &str) -> Option<String> {
    let t = line.trim_start();
    let ident = |s: &str| -> Option<String> {
        let name: String = s.trim_start().chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$').collect();
        (!name.is_empty() && !name.chars().next().is_some_and(|c| c.is_ascii_digit())).then_some(name)
    };
    let strip = |s: &str| -> String {
        let mut s = s;
        for prefix in ["export ", "default ", "pub(crate) ", "pub ", "public ", "private ", "protected ", "static ", "async ", "abstract "] {
            if let Some(rest) = s.strip_prefix(prefix) {
                s = rest;
            }
        }
        s.to_string()
    };
    let t = strip(&strip(&strip(t)));
    for (kw, label) in [
        ("function* ", "function"),
        ("function ", "function"),
        ("class ", "class"),
        ("def ", "def"),
        ("fn ", "fn"),
        ("func ", "func"),
        ("struct ", "struct"),
        ("enum ", "enum"),
        ("trait ", "trait"),
        ("interface ", "interface"),
    ] {
        if let Some(rest) = t.strip_prefix(kw) {
            return ident(rest).map(|n| format!("{label} {n}"));
        }
    }
    // const name = (…) => / const name = function / const name = async (
    for kw in ["const ", "let ", "var "] {
        if let Some(rest) = t.strip_prefix(kw) {
            let name = ident(rest)?;
            let after = rest.trim_start()[name.len()..].trim_start();
            let value = after.strip_prefix('=')?.trim_start();
            let value = value.strip_prefix("async ").unwrap_or(value).trim_start();
            // 矢印の前が「(引数)」か「引数1つ」のときだけ、関数とみなす（arr.map(x => …) のような値は数えない）
            let arrow = value.find("=>").map(|i| value[..i].trim());
            let head_ok = |h: &str| (h.starts_with('(') && h.ends_with(')')) || (!h.is_empty() && h.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '$'));
            if value.starts_with("function") || arrow.is_some_and(head_ok) {
                return Some(format!("function {name}"));
            }
        }
    }
    None
}

/// ファイル全体から、関数・クラス・主な処理の名前を拾う（「行番号 名前」）
fn outline_of(full: &Path) -> Vec<String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    if fs::File::open(full).and_then(|f| f.take(OUTLINE_READ).read_to_end(&mut bytes)).is_err() || bytes.contains(&0) {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut out = Vec::new();
    for (i, line) in text.lines().enumerate() {
        if let Some(name) = outline_name(line) {
            out.push(format!("{} {}", i + 1, name));
            if out.len() >= OUTLINE_MAX {
                break;
            }
        }
    }
    out
}

/// 全部で、このくらいまで（バイト）
pub const EXCERPT_TOTAL: usize = 30 * 1024;
/// 1つのファイルから渡す量の上限（バイト）。種類ごとに、これより小さくすることもある
const EXCERPT_FILE: usize = 8 * 1024;
/// 0.6.5（ISSUES 235）：入口のスクリプト（入口の HTML が最初に読み込むもの）は、ほかより多く見る（描く処理が頭の部分の外にあることが多いため）
const EXCERPT_ENTRY: usize = 16 * 1024;
/// 渡すファイルの数の上限
const EXCERPT_FILES: usize = 14;
/// 残りがこれより少なければ、もう足さない
const EXCERPT_MIN: usize = 512;

/// 設定のファイル（作業場所のいちばん上にあるものだけ）
const CONFIG_FILES: &[&str] = &[
    "package.json",
    "tsconfig.json",
    "vite.config.ts",
    "vite.config.js",
    "vite.config.mjs",
    "webpack.config.js",
    "cargo.toml",
    "pyproject.toml",
    "requirements.txt",
    "go.mod",
    "deno.json",
    "composer.json",
    "gemfile",
    "makefile",
];

/// よくある入口のスクリプト（入口の HTML から見つからなかったときに見る）
const ENTRY_SCRIPTS: &[&str] = &[
    "main.js",
    "game.js",
    "app.js",
    "script.js",
    "index.js",
    "main.ts",
    "index.ts",
    "src/main.js",
    "src/main.ts",
    "src/main.tsx",
    "src/index.js",
    "src/index.ts",
    "src/index.tsx",
    "src/app.js",
    "src/app.ts",
    "src/app.tsx",
    "src/game.js",
    "src/game.ts",
    "js/main.js",
    "js/game.js",
    "main.py",
    "app.py",
    "src/main.rs",
    "src/lib.rs",
    "main.go",
];

const SCRIPT_EXTENSIONS: &[&str] = &["js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rs", "go", "rb", "php", "lua", "gd", "cs", "java", "kt", "swift"];

fn depth(path: &str) -> usize {
    path.matches('/').count()
}

fn file_name(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase()
}

/// 入口の HTML が読み込むスクリプトの場所（`<script src="...">` の、作業場所の中を指すものだけ）
fn html_scripts(html_path: &str, html: &str) -> Vec<String> {
    let base = html_path.rsplit_once('/').map(|(dir, _)| format!("{dir}/")).unwrap_or_default();
    let lower = html.to_ascii_lowercase();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(at) = lower[from..].find("<script") {
        let start = from + at;
        let end = lower[start..].find('>').map(|e| start + e).unwrap_or(lower.len());
        let tag = &html[start..end];
        let tag_lower = &lower[start..end];
        if let Some(src_at) = tag_lower.find("src=") {
            let rest = &tag[src_at + 4..];
            let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'');
            let value: String = match quote {
                Some(q) => rest[1..].chars().take_while(|c| *c != q).collect(),
                None => rest.chars().take_while(|c| !c.is_whitespace() && *c != '>').collect(),
            };
            let value = value.split(['?', '#']).next().unwrap_or("").to_string();
            if !value.is_empty() && !value.contains("://") && !value.starts_with("//") && !value.starts_with("data:") {
                let joined = if let Some(abs) = value.strip_prefix('/') { abs.to_string() } else { format!("{base}{}", value.trim_start_matches("./")) };
                out.push(joined);
            }
        }
        from = end.max(start + 1);
    }
    out
}

/// ファイルの頭の部分を、文字として読む。文字でないもの（NUL を含むもの）は、読まない
fn read_head(workspace: &Path, path: &str, limit: usize) -> Option<FileExcerpt> {
    use std::io::Read;
    let full = resolve_inside(workspace, path).ok()?;
    let size = fs::metadata(&full).ok()?.len();
    let mut bytes = Vec::with_capacity(limit.min(size as usize) + 4);
    fs::File::open(&full).ok()?.take(limit as u64 + 4).read_to_end(&mut bytes).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let truncated = bytes.len() > limit || size as usize > limit;
    bytes.truncate(limit);
    // 途中で切れた文字は、捨てる
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => {
            let valid = err.utf8_error().valid_up_to();
            if valid + 4 < err.as_bytes().len() {
                return None;
            }
            String::from_utf8_lossy(&err.as_bytes()[..valid]).into_owned()
        }
    };
    let text = text.trim_start_matches('\u{feff}');
    // 切ったときは、行の終わりでそろえる
    let text = if truncated { text.rsplit_once('\n').map(|(head, _)| head).filter(|h| !h.is_empty()).unwrap_or(text) } else { text };
    // 頭の部分だけのときは、全体から、関数・クラスの名前を拾って添える（描く処理が後ろにあっても、どこにあるかが分かるように）
    let outline = if truncated { outline_of(&full) } else { Vec::new() };
    Some(FileExcerpt { path: path.to_string(), text: text.to_string(), truncated, size, outline })
}

/// 計画を立てる席に渡す、ファイルの中身の要点。README・設定・入口の HTML・主なスクリプト・作業ノートの順に、全部で約 30KB まで。
/// 秘密が入りがちなファイルと、git が無視しているファイルは、`list_files` の段階で外れている。
pub fn plan_excerpts(workspace: &Path) -> Result<Vec<FileExcerpt>, String> {
    let files = list_files(workspace)?;
    let mut picked: Vec<(String, usize)> = Vec::new();
    let add = |path: &str, cap: usize, picked: &mut Vec<(String, usize)>| {
        if files.iter().any(|f| f == path) && !picked.iter().any(|(p, _)| p == path) && !is_secret_path(path) {
            picked.push((path.to_string(), cap));
        }
    };
    // 1. README（上のほうにあるものを先に）
    let mut readmes: Vec<&String> = files.iter().filter(|f| file_name(f).starts_with("readme") && depth(f) <= 1).collect();
    readmes.sort_by_key(|f| (depth(f), f.len()));
    for readme in readmes.into_iter().take(2) {
        add(readme, 6 * 1024, &mut picked);
    }
    // 2. 設定（いちばん上のものだけ）
    for file in files.iter().filter(|f| depth(f) == 0 && CONFIG_FILES.contains(&file_name(f).as_str())) {
        add(file, 4 * 1024, &mut picked);
    }
    // 3. 入口の HTML（いちばん浅い index.html）と、それが読み込むスクリプト
    let mut htmls: Vec<&String> = files.iter().filter(|f| file_name(f) == "index.html" && depth(f) <= 2).collect();
    htmls.sort_by_key(|f| (depth(f), f.len()));
    let entry_html = htmls.first().map(|s| s.to_string());
    let mut scripts: Vec<String> = Vec::new();
    if let Some(html) = &entry_html {
        add(html, EXCERPT_FILE, &mut picked);
        if let Some(read) = read_head(workspace, html, 64 * 1024) {
            scripts = html_scripts(html, &read.text);
        }
    }
    // 4. 作業ノート
    add(crate::agents::NOTE_REPO_PATH, 6 * 1024, &mut picked);
    // 5. 主なスクリプト（入口の HTML が読み込むもの。無ければ、よくある名前）
    let mut entry_cap = EXCERPT_ENTRY;
    for script in scripts.iter().filter(|s| files.contains(s)) {
        add(script, entry_cap, &mut picked);
        entry_cap = EXCERPT_FILE;
    }
    if scripts.iter().all(|s| !files.contains(s)) {
        for entry in ENTRY_SCRIPTS {
            if let Some(file) = files.iter().find(|f| f.eq_ignore_ascii_case(entry)) {
                add(file, entry_cap, &mut picked);
                entry_cap = EXCERPT_FILE;
            }
        }
    }
    // 6. まだ何もスクリプトが無ければ、上のほうのスクリプトを、名前の順に
    let has_script = picked.iter().any(|(p, _)| SCRIPT_EXTENSIONS.iter().any(|ext| p.to_ascii_lowercase().ends_with(&format!(".{ext}"))));
    if !has_script {
        for file in files.iter().filter(|f| depth(f) <= 1 && SCRIPT_EXTENSIONS.iter().any(|ext| f.to_ascii_lowercase().ends_with(&format!(".{ext}")))).take(3) {
            add(file, EXCERPT_FILE, &mut picked);
        }
    }
    let mut out = Vec::new();
    let mut left = EXCERPT_TOTAL;
    for (path, cap) in picked.into_iter().take(EXCERPT_FILES) {
        if left < EXCERPT_MIN {
            break;
        }
        if let Some(excerpt) = read_head(workspace, &path, cap.min(left)) {
            left = left.saturating_sub(excerpt.text.len() + excerpt.outline.iter().map(|l| l.len() + 1).sum::<usize>());
            out.push(excerpt);
        }
    }
    Ok(out)
}

/// 作業場所の中の、相対の道で指定されたファイルの、実際の場所。作業場所の外を指すもの（`..`、絶対の道、外へのリンク）は断る。
pub fn resolve_inside(workspace: &Path, relative: &str) -> Result<PathBuf, String> {
    let rel = Path::new(relative);
    if relative.is_empty() || rel.is_absolute() || rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(ERR_OUTSIDE.into());
    }
    let root = workspace.canonicalize().map_err(|_| ERR_NO_WORKSPACE.to_string())?;
    let full = root.join(rel).canonicalize().map_err(|_| ERR_OUTSIDE.to_string())?;
    if !full.starts_with(&root) || !full.is_file() {
        return Err(ERR_OUTSIDE.into());
    }
    Ok(full)
}

/// ファイルを読んで、添付として写す（1件ぶん）。読む前に、大きさを確かめる。
pub fn attach_file(data_root: &Path, conv_id: &str, path: &Path, name: &str, result: &mut PickResult) {
    let outcome = (|| {
        let size = fs::metadata(path).map_err(|_| "attachment_unreadable".to_string())?.len();
        if size > MAX_PDF_BYTES {
            return Err(ERR_TOO_LARGE.to_string());
        }
        let bytes = fs::read(path).map_err(|_| "attachment_unreadable".to_string())?;
        store_attachment(data_root, conv_id, name, &bytes)
    })();
    match outcome {
        Ok(meta) => result.attached.push(meta),
        Err(reason) => result.skipped.push(Skipped { name: name.to_string(), reason }),
    }
}

/// 作業場所のファイルを、添付として写す。一覧に出していないファイル（無視されている・秘密が入りがち）は、指定されても送らない。
pub fn attach_from_workspace(data_root: &Path, conv_id: &str, workspace: &Path, paths: &[String]) -> Result<PickResult, String> {
    let allowed = list_files(workspace)?;
    let mut result = PickResult::default();
    for rel in paths {
        if !allowed.contains(rel) {
            result.skipped.push(Skipped { name: rel.clone(), reason: ERR_SECRET.into() });
            continue;
        }
        match resolve_inside(workspace, rel) {
            Ok(full) => attach_file(data_root, conv_id, &full, rel, &mut result),
            Err(reason) => result.skipped.push(Skipped { name: rel.clone(), reason }),
        }
    }
    Ok(result)
}

// ---- 会話ごとの作業場所の控え ----

const WORKSPACES_FILE: &str = "workspaces.json";

/// 会話ID → 作業場所（フォルダ）。アプリのデータ領域に控える。
pub fn load_workspaces(data_root: &Path) -> HashMap<String, PathBuf> {
    fs::read(data_root.join(WORKSPACES_FILE)).ok().and_then(|bytes| serde_json::from_slice::<HashMap<String, PathBuf>>(&bytes).ok()).unwrap_or_default()
}

pub fn save_workspaces(data_root: &Path, workspaces: &HashMap<String, PathBuf>) -> Result<(), String> {
    fs::create_dir_all(data_root).map_err(|e| format!("storage: {e}"))?;
    let bytes = serde_json::to_vec_pretty(workspaces).map_err(|e| format!("storage: {e}"))?;
    fs::write(data_root.join(WORKSPACES_FILE), bytes).map_err(|e| format!("storage: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> crate::testdir::TestDir {
        crate::testdir::TestDir::new("multi-ai-chat-test-ws", name)
    }

    const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];

    /// 0.6.52：アプリが動かす git は、フックを動かさず、秘密の環境変数も渡さない（送る push だけは、フックを動かす）
    #[test]
    fn app_git_runs_no_hooks_and_passes_no_secrets() {
        let dir = temp("git-hooks");
        let repo = dir.path();
        git(repo, &["init", "-q"]).unwrap();
        git(repo, &["config", "user.email", "test@example.invalid"]).unwrap();
        git(repo, &["config", "user.name", "test"]).unwrap();
        let hook = repo.join(".git").join("hooks").join("post-commit");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, "#!/bin/sh\necho ran > hook-ran.txt\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(repo.join("a.txt"), "a").unwrap();
        git(repo, &["add", "-A"]).unwrap();
        git(repo, &["commit", "-q", "--no-verify", "-m", "one"]).unwrap();
        assert!(!repo.join("hook-ran.txt").exists(), "the app's git ran a hook");
        // 比べるため：ふつうの git なら、同じフックが動く（このテストの仕掛けが、正しく動いている）
        fs::write(repo.join("b.txt"), "b").unwrap();
        git(repo, &["add", "b.txt"]).unwrap();
        let plain = Command::new("git").args(["commit", "-q", "--no-verify", "-m", "two"]).current_dir(repo).stdin(Stdio::null()).output().unwrap();
        assert!(plain.status.success());
        assert!(repo.join("hook-ran.txt").exists(), "the hook should run under plain git");
        assert!(git_hook_args(&["push", "origin"]).is_empty());
        // 秘密らしい名前の環境変数（サーバー版の API キーの形）は、git が動かすシェルにも、渡らない
        std::env::set_var("MAIC_KEY_GITTEST_52", "secret-value-52");
        let out = git(repo, &["-c", "alias.showkey=!echo [$MAIC_KEY_GITTEST_52]", "showkey"]).unwrap();
        std::env::remove_var("MAIC_KEY_GITTEST_52");
        assert!(out.contains("[]") && !out.contains("secret-value-52"), "{out}");
    }

    #[test]
    fn files_that_tend_to_hold_secrets_are_never_listed_or_sent() {
        for secret in [
            ".env",
            ".env.local",
            "config/.env.production",
            "prod.env",
            "server.pem",
            "deploy/private.key",
            "cert.p12",
            "id_rsa",
            "id_rsa.pub",
            "home/.ssh/config",
            "id_ed25519",
            "aws/credentials",
            "google-credentials.json",
            "client_secret.json",
            ".npmrc",
            ".netrc",
            ".git/config",
            "sub\\.aws\\config",
            "SECRETS.yaml",
            "",
        ] {
            assert!(is_secret_path(secret), "{secret}");
        }
        for fine in ["README.md", "src/main.rs", "src/env.ts", "docs/keys.md", "package.json", "src/keyboard.key.ts", "environment.md"] {
            assert!(!is_secret_path(fine), "{fine}");
        }
    }

    #[test]
    fn attachments_are_text_images_or_pdf_within_size_limits() {
        assert_eq!(classify("notes.md", "こんにちは".as_bytes()).unwrap(), ("text", "text/plain".to_string()));
        assert_eq!(classify("Makefile", b"all:\n").unwrap().0, "text");
        assert_eq!(classify("photo.PNG", PNG).unwrap(), ("image", "image/png".to_string()));
        assert_eq!(classify("a.jpg", &[0xFF, 0xD8, 0xFF, 0xE0]).unwrap().1, "image/jpeg");
        assert_eq!(classify("paper.pdf", b"%PDF-1.7\n...").unwrap(), ("pdf", "application/pdf".to_string()));
        // 名前を変えただけの別のファイル、テキストでない中身、知らない種類は断る
        assert_eq!(classify("fake.png", b"MZ\x90\x00").unwrap_err(), ERR_UNSUPPORTED);
        assert_eq!(classify("fake.pdf", b"hello").unwrap_err(), ERR_UNSUPPORTED);
        assert_eq!(classify("binary.txt", &[b'a', 0, b'b']).unwrap_err(), ERR_UNSUPPORTED);
        assert_eq!(classify("broken.txt", &[0xFF, 0xFE, 0xFD]).unwrap_err(), ERR_UNSUPPORTED);
        assert_eq!(classify("app.exe", b"MZ").unwrap_err(), ERR_UNSUPPORTED);
        assert_eq!(classify("archive.zip", b"PK").unwrap_err(), ERR_UNSUPPORTED);
        // 大きすぎるもの
        assert_eq!(classify("big.txt", &vec![b'a'; MAX_TEXT_BYTES as usize + 1]).unwrap_err(), ERR_TOO_LARGE);
        let mut big_png = PNG.to_vec();
        big_png.resize(MAX_IMAGE_BYTES as usize + 1, 0);
        assert_eq!(classify("big.png", &big_png).unwrap_err(), ERR_TOO_LARGE);
    }

    #[test]
    fn stored_attachments_are_read_back_as_text_or_base64_and_cleaned_up() {
        let root = temp("attachments");
        let text = store_attachment(&root, "conv-1", "notes.md", "メモ".as_bytes()).unwrap();
        let image = store_attachment(&root, "conv-1", "shot.png", PNG).unwrap();
        assert_eq!((text.kind.as_str(), text.size), ("text", 6));
        assert_eq!(load_attachment(&root, "conv-1", &text.id).unwrap(), "メモ");
        assert_eq!(load_attachment(&root, "conv-1", &image.id).unwrap(), STANDARD.encode(PNG));
        // ほかの会話の添付は読めない。変な ID は断る
        assert!(load_attachment(&root, "conv-2", &text.id).is_err());
        assert_eq!(load_attachment(&root, "conv-1", "../conv-1/x").unwrap_err(), "invalid_id");
        assert_eq!(load_attachment(&root, "../x", &text.id).unwrap_err(), "invalid_id");
        // 秘密が入りがちなファイルは、選ばれても写さない
        assert_eq!(store_attachment(&root, "conv-1", ".env", b"KEY=1").unwrap_err(), ERR_SECRET);
        discard_attachment(&root, "conv-1", &text.id).unwrap();
        assert!(load_attachment(&root, "conv-1", &text.id).is_err());
        delete_attachments(&root, "conv-1");
        assert!(load_attachment(&root, "conv-1", &image.id).is_err());
    }

    fn init_repo(dir: &Path) {
        git(dir, &["init", "-q"]).unwrap();
        fs::write(dir.join(".gitignore"), "ignored/\n*.log\n").unwrap();
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("ignored")).unwrap();
        fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        fs::write(dir.join("README.md"), "# readme\n").unwrap();
        fs::write(dir.join("debug.log"), "log\n").unwrap();
        fs::write(dir.join("ignored/data.txt"), "x\n").unwrap();
        fs::write(dir.join(".env"), "API_KEY=secret\n").unwrap();
        fs::write(dir.join("server.pem"), "-----BEGIN PRIVATE KEY-----\n").unwrap();
    }

    #[test]
    fn workspace_listing_skips_ignored_and_secret_files() {
        let dir = temp("workspace-list");
        // git のリポジトリでないフォルダ
        fs::write(dir.join("a.txt"), "a").unwrap();
        fs::write(dir.join(".env"), "K=1").unwrap();
        assert!(!is_git_repo(&dir));
        assert_eq!(list_files(&dir).unwrap(), vec!["a.txt"]);
        assert!(!workspace_info(&dir).git);
        fs::remove_file(dir.join("a.txt")).unwrap();
        fs::remove_file(dir.join(".env")).unwrap();

        init_repo(&dir);
        assert!(is_git_repo(&dir));
        // .gitignore の対象（ignored/、*.log）と、秘密が入りがちなファイル（.env、*.pem）は出ない
        assert_eq!(list_files(&dir).unwrap(), vec![".gitignore", "README.md", "src/main.rs"]);
    }

    #[test]
    fn plan_excerpts_pick_readme_config_entry_scripts_and_note_within_the_budget() {
        let dir = temp("workspace-excerpts");
        init_repo(&dir);
        fs::write(dir.join("package.json"), "{\"scripts\":{\"test\":\"vitest\"}}\n").unwrap();
        fs::write(dir.join("index.html"), "<html><canvas id=c></canvas><script src=\"./js/game.js?v=2\"></script><script src='https://cdn.example/x.js'></script></html>\n").unwrap();
        fs::create_dir_all(dir.join("js")).unwrap();
        // 大きいスクリプトは、頭の部分だけ（行の終わりでそろえる）
        let line = "ctx.fillText('score', 10, 20); // あいうえお\n";
        fs::write(dir.join("js/game.js"), line.repeat(2000)).unwrap();
        fs::create_dir_all(dir.join("docs")).unwrap();
        fs::write(dir.join("docs/maic-notes.md"), "# ノート\n").unwrap();
        fs::write(dir.join("ignored/secret-plan.md"), "x\n").unwrap();
        fs::write(dir.join("photo.png"), PNG).unwrap();

        let excerpts = plan_excerpts(&dir).unwrap();
        let paths: Vec<&str> = excerpts.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, vec!["README.md", "package.json", "index.html", "docs/maic-notes.md", "js/game.js"]);
        let game = &excerpts[4];
        assert!(game.truncated);
        // 入口のスクリプトは、ほかより多く見る（0.6.5）
        assert!(game.text.len() > EXCERPT_FILE && game.text.len() <= EXCERPT_ENTRY, "{}", game.text.len());
        assert!(game.text.ends_with("あいうえお"), "{}", &game.text[game.text.len() - 40..]);
        assert!(!excerpts[0].truncated);
        assert!(excerpts.iter().map(|e| e.text.len()).sum::<usize>() <= EXCERPT_TOTAL);
        // 秘密が入りがちなファイル・git が無視するファイル・文字でないファイルは、入らない
        for e in &excerpts {
            assert!(!e.text.contains("API_KEY") && !e.text.contains("PRIVATE KEY"), "{}", e.path);
        }

        // 入口の HTML が無ければ、よくある名前のスクリプトを見る
        fs::remove_file(dir.join("index.html")).unwrap();
        let paths: Vec<String> = plan_excerpts(&dir).unwrap().into_iter().map(|e| e.path).collect();
        assert!(paths.contains(&"js/game.js".to_string()) && paths.contains(&"src/main.rs".to_string()), "{paths:?}");
    }

    #[test]
    fn scripts_are_found_from_the_entry_html() {
        assert_eq!(
            html_scripts("game/index.html", "<SCRIPT type=module src=\"main.js\"></SCRIPT><script src='/lib/a.js'></script><script>inline()</script><script src=//cdn/x.js></script>"),
            vec!["game/main.js", "lib/a.js"]
        );
    }

    #[test]
    fn only_listed_files_inside_the_workspace_can_be_attached() {
        let dir = temp("workspace-attach");
        let data = temp("workspace-attach-data");
        init_repo(&dir);
        let outside = temp("workspace-outside");
        fs::write(outside.join("other.txt"), "外のファイル").unwrap();

        let picked = attach_from_workspace(&data, "conv-1", &dir, &["README.md".into(), ".env".into(), "ignored/data.txt".into(), "../other.txt".into(), "no-such.txt".into()]).unwrap();
        assert_eq!(picked.attached.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), vec!["README.md"]);
        assert_eq!(picked.skipped.len(), 4);
        assert_eq!(load_attachment(&data, "conv-1", &picked.attached[0].id).unwrap(), "# readme\n");

        // 作業場所の外を指す道は、どの形でも断る
        for bad in ["../other.txt", "..", "", "/etc/passwd", "C:\\Windows\\win.ini", "src/../../x"] {
            assert_eq!(resolve_inside(&dir, bad).unwrap_err(), ERR_OUTSIDE, "{bad}");
        }
        assert!(resolve_inside(&dir, "src/main.rs").is_ok());
    }

    #[test]
    fn big_files_get_an_outline_of_functions_and_classes() {
        let dir = temp("workspace-outline");
        init_repo(&dir);
        let mut game = String::from("// ゲーム\nconst W = 480;\n");
        for i in 0..400 {
            game.push_str(&format!("// 説明の行 {i} ……………………………………\n"));
        }
        game.push_str("function drawScore(ctx) {\n  ctx.fillText('x', 1, 2)\n}\nclass Paddle {}\nconst update = (dt) => dt\nconst list = items.map(x => x)\nexport async function start() {}\n");
        fs::write(dir.join("game.js"), &game).unwrap();
        fs::write(dir.join("index.html"), "<script src=\"game.js\"></script>").unwrap();
        let excerpts = plan_excerpts(&dir).unwrap();
        let js = excerpts.iter().find(|e| e.path == "game.js").unwrap();
        assert!(js.truncated);
        assert!(!js.text.contains("drawScore"));
        let names: Vec<&str> = js.outline.iter().map(|l| l.split_once(' ').unwrap().1).collect();
        assert_eq!(names, vec!["function drawScore", "class Paddle", "function update", "function start"]);
        assert!(js.outline[0].starts_with("403 "), "{:?}", js.outline);
        // 全部を渡せるファイルには、付けない
        assert!(excerpts.iter().find(|e| e.path == "index.html").unwrap().outline.is_empty());
        assert_eq!(outline_name("  pub fn build(x: u8) {"), Some("fn build".into()));
        assert_eq!(outline_name("def main():"), Some("def main".into()));
        assert_eq!(outline_name("let total = 3"), None);
    }

    #[test]
    fn workspaces_are_remembered_per_conversation() {
        let data = temp("workspaces-file");
        assert!(load_workspaces(&data).is_empty());
        let mut map = HashMap::new();
        map.insert("conv-1".to_string(), PathBuf::from("C:/work/project"));
        save_workspaces(&data, &map).unwrap();
        assert_eq!(load_workspaces(&data), map);
    }
}
