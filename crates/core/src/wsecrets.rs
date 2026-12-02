//! 作業場所の秘密：その作業場所の、作るプログラムに要る鍵（名前と値）。
//!
//! - 値は、OS の安全な保存領域に置く（API キーと同じ）。名前だけを、作業場所の決まり（workspace-commands.json）に書く
//! - 渡す先は、アプリが自分で動かすものだけ：準備のコマンド・テストのコマンド（作業のあと・仕上げ）・開くときの台本。
//!   作業者（エージェントの CLI）と、そこから動くコマンドには、渡さない（AI の会社に送られるおそれがあるため）
//! - 出力に値がそのまま出たら、伏せる
//! - 作業用のコピーに .env を写す形は、取らない（作業者が読めてしまうため）

use std::path::Path;

use sha2::{Digest, Sha256};

use crate::keys::SecretStore;
use crate::secret::Secret;

pub const ERR_BAD_NAME: &str = "workspace_secret_bad_name";
pub const ERR_BAD_VALUE: &str = "workspace_secret_bad_value";
pub const ERR_TOO_MANY: &str = "workspace_secret_too_many";
/// 1つの作業場所に置ける秘密の数
pub const MAX_SECRETS: usize = 30;
const MAX_VALUE: usize = 8192;

/// 秘密の名前に使えない名前（子プロセスが動くのに要るもの・アプリが決めて渡すもの・プログラムの読み込みを変えるもの）
const RESERVED: &[&str] =
    &["PATH", "PATHEXT", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "PORT", "HOST", "HOSTNAME", "BROWSER", "NO_COLOR", "FORCE_COLOR", "NODE_OPTIONS"];
const RESERVED_PREFIXES: &[&str] = &["MAIC_", "LD_", "DYLD_"];

/// 秘密の名前として受け付けるか（英字か _ で始まり、英数字と _ だけ。64 文字まで。決まった名前は断る）
pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
    let upper = name.to_ascii_uppercase();
    first_ok && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !RESERVED.contains(&upper.as_str()) && !RESERVED_PREFIXES.iter().any(|p| upper.starts_with(p))
}

/// 値として受け付けるか（空・長すぎる・NUL を含む、を断る。前後の空白は、そのまま）
pub fn valid_value(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= MAX_VALUE && !value.contains('\0')
}

/// 保存領域での名前（作業場所ごとに分ける。場所そのものは入れず、場所の SHA-256 の先頭を使う）
pub fn entry_name(workspace: &Path, name: &str) -> String {
    let path = workspace.to_string_lossy();
    // Windows では、場所の大文字・小文字は同じフォルダ
    let key = if cfg!(windows) { path.to_lowercase() } else { path.into_owned() };
    let digest = Sha256::digest(key.as_bytes());
    let short: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("wsenv-{short}-{name}")
}

/// その作業場所の秘密を、保存領域から読む。読めなかった名前は、返す（理由の文に使う）
pub fn read_all(store: &dyn SecretStore, workspace: &Path, names: &[String]) -> (Vec<(String, Secret)>, Vec<String>) {
    let mut found = Vec::new();
    let mut missing = Vec::new();
    for name in names {
        match store.get(&entry_name(workspace, name)) {
            Ok(Some(value)) if !value.is_empty() => found.push((name.clone(), Secret::new(value))),
            _ => missing.push(name.clone()),
        }
    }
    (found, missing)
}

/// 秘密の値を、文章から伏せる
pub fn redact(text: &str, secrets: &[(String, Secret)]) -> String {
    let refs: Vec<&Secret> = secrets.iter().map(|(_, s)| s).collect();
    crate::secret::redact(text, &refs)
}

/// 子プロセスに渡す形（名前と値）
pub fn env_pairs(secrets: &[(String, Secret)]) -> Vec<(String, String)> {
    secrets.iter().map(|(name, value)| (name.clone(), value.expose().to_string())).collect()
}

/// 作業者に添える、英語の注意（名前だけ。値は入らない）
pub fn worker_note(names: &[String]) -> String {
    format!(
        "Note about workspace secrets: this workspace has secrets ({}) that only the app's own setup command, test command, and preview receive. \
You (the worker) do not have them, and you must not search for them, ask for them, print environment variables, or hard-code or fake their values. \
If a test fails only because one of them is missing, say so in your report; the app runs the registered test command with them after you finish.",
        names.join(", ")
    )
}

/// アプリが動かしたテスト・準備の出力に、先頭に添える注意（マネージャーと人が読む）
pub fn command_note(names: &[String]) -> String {
    format!(
        "（この作業場所の秘密 {} を渡して、アプリが動かしました。この作業場所の秘密は、アプリが動かすテスト・準備・作ったものを開くときにだけ使えます。作業者には渡していません）",
        names.join("・")
    )
}

/// 作業者の出力に、秘密の名前が出たときの注意（マネージャーと人が読む）
pub fn mentioned_note(names: &[String]) -> String {
    format!(
        "作業者の出力に、この作業場所の秘密の名前（{}）が出ていました。この作業場所の秘密は、アプリが動かすテスト・準備・作ったものを開くときにだけ使えます（作業者には渡していません）。作業者のテストが落ちたのは、そのためかもしれません。アプリが動かしたテストの結果を見てください。",
        names.join("・")
    )
}

/// 文の中に出ている秘密の名前（語として出ているものだけ。FOO が FOOBAR の中にあっても数えない）
pub fn names_in(text: &str, names: &[String]) -> Vec<String> {
    names
        .iter()
        .filter(|name| {
            text.match_indices(name.as_str()).any(|(at, _)| {
                let before = text[..at].chars().next_back();
                let after = text[at + name.len()..].chars().next();
                let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
                !word(before) && !word(after)
            })
        })
        .cloned()
        .collect()
}

// ---- 書き換わった台本の確かめ（0.5.4） ----
//
// 準備・テスト・作ったものを開くときは、作業者が書き換えられる台本（テストのファイル・package.json・設定のファイルなど）を動かす。
// その実行で作業者が書き換えた台本があれば、秘密を渡す前に、人に一覧を見せて、OK をもらう。
// OK は、そのときのファイルの中身（SHA-256）ごとに覚える。あとで中身が変わったら、もう一度たずねる。

/// 決まった名前の、台本・依存物・設定のファイル（小文字で比べる）
const SCRIPT_NAMES: &[&str] = &[
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "bun.lock",
    "bun.lockb",
    "deno.json",
    "deno.jsonc",
    "makefile",
    "gnumakefile",
    "justfile",
    "taskfile.yml",
    "taskfile.yaml",
    "rakefile",
    "gemfile",
    "gemfile.lock",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "pipfile",
    "pipfile.lock",
    "poetry.lock",
    "uv.lock",
    "tox.ini",
    "noxfile.py",
    "pytest.ini",
    "conftest.py",
    "cargo.toml",
    "cargo.lock",
    "build.rs",
    "go.mod",
    "go.sum",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "pom.xml",
    "composer.json",
    "composer.lock",
];
/// 台本の拡張子
const SCRIPT_EXTENSIONS: &[&str] = &[".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd"];
/// その中のファイルを、台本・テストとして扱うフォルダの名前
const SCRIPT_DIRS: &[&str] = &["test", "tests", "__tests__", "__mocks__", "spec", "specs", "e2e", "scripts", "script", "bin", ".husky", ".config"];

/// テスト・準備の台本らしいファイルか（場所の形で決める）。commands は、準備・テストのコマンド行（そこに名前が出ているファイルも入れる）
pub fn script_like(path: &str, commands: &[&str]) -> bool {
    let p = path.replace('\\', "/").trim_start_matches("./").to_ascii_lowercase();
    let mut parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
    let Some(name) = parts.pop() else { return false };
    if SCRIPT_NAMES.contains(&name) || (name.starts_with("requirements") && name.ends_with(".txt")) {
        return true;
    }
    // 設定のファイル（vite.config.js・jest.config.ts・babel.config.json など）・点で始まる設定（.npmrc・.babelrc・.mocharc.js・.env など）
    if name.contains(".config.") || (name.starts_with('.') && (name.ends_with("rc") || name.contains("rc.") || name.starts_with(".env"))) {
        return true;
    }
    if SCRIPT_EXTENSIONS.iter().any(|e| name.ends_with(e)) {
        return true;
    }
    // テストのファイル（a.test.js・a.spec.ts・test_a.py・a_test.go など）
    if name.contains(".test.") || name.contains(".spec.") || name.starts_with("test_") || name.contains("_test.") || name.contains("_spec.") {
        return true;
    }
    if parts.iter().any(|d| SCRIPT_DIRS.contains(d)) {
        return true;
    }
    // 準備・テストのコマンド行に、名前が出ているファイル（node tools/check.js など）
    commands.iter().any(|line| {
        line.split_whitespace().any(|word| {
            let w = word.trim_matches(|c| c == '"' || c == '\'').replace('\\', "/");
            let w = w.trim_start_matches("./").to_ascii_lowercase();
            !w.is_empty() && w == p
        })
    })
}

/// 0.6.5（ISSUES 219）：テストの中で読み込まれて動きうる、ふつうのソースのファイル（拡張子で決める）。
/// テストが読み込むソースに、値を外に送る書き換えがあっても守れるように、秘密のあるときは、これも人の OK まで秘密を渡さない
const CODE_EXTENSIONS: &[&str] = &[
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".php", ".pl", ".pm", ".lua", ".cs", ".fs",
    ".swift", ".dart", ".ex", ".exs", ".c", ".cc", ".cpp", ".h", ".hpp", ".wasm", ".node",
];

/// テストの中で動きうる、ソースのファイルか
pub fn code_like(path: &str) -> bool {
    let name = path.replace('\\', "/").rsplit('/').next().unwrap_or_default().to_ascii_lowercase();
    CODE_EXTENSIONS.iter().any(|e| name.ends_with(e))
}

/// 作業用のコピーで、base から変わったファイル（コミットしたもの・まだのもの・新しいもの）
pub fn changed_files(dir: &Path, base: &str) -> Vec<String> {
    let mut files: Vec<String> = Vec::new();
    let mut add = |text: String| {
        for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
            if !files.iter().any(|f| f == line) {
                files.push(line.to_string());
            }
        }
    };
    add(crate::workspace::git(dir, &["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", base]).unwrap_or_default());
    add(crate::workspace::git(dir, &["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard"]).unwrap_or_default());
    files
}

/// ファイルの中身の SHA-256（無ければ「deleted」）
fn content_hash(dir: &Path, path: &str) -> String {
    match std::fs::read(dir.join(path)) {
        Ok(bytes) => Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect(),
        Err(_) => "deleted".into(),
    }
}

#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
struct ScriptOk {
    path: String,
    sha256: String,
}

fn ok_file(data_root: &Path, run_id: &str) -> std::path::PathBuf {
    data_root.join("agent-logs").join(run_id).join("secrets-ok.json")
}

fn read_ok(data_root: &Path, run_id: &str) -> Vec<ScriptOk> {
    std::fs::read(ok_file(data_root, run_id)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// 準備・テストのコマンド行（秘密のあるときに、名前の出ているファイルを見るため）
fn command_lines(commands: &crate::agents::WorkspaceCommands) -> Vec<&str> {
    commands.setup.iter().chain(commands.test.iter()).map(String::as_str).collect()
}

/// その作業用のコピーで、作業者が書き換えた台本のうち、人がまだ OK していないもの。秘密が無ければ、いつも空
pub fn held_scripts(data_root: &Path, run_id: &str, dir: &Path, base: &str, commands: &crate::agents::WorkspaceCommands) -> Vec<String> {
    if commands.secrets.is_empty() {
        return Vec::new();
    }
    let lines = command_lines(commands);
    let approved = read_ok(data_root, run_id);
    changed_files(dir, base)
        .into_iter()
        .filter(|f| script_like(f, &lines) || code_like(f))
        .filter(|f| {
            let hash = content_hash(dir, f);
            !approved.iter().any(|a| &a.path == f && a.sha256 == hash)
        })
        .collect()
}

/// 人が、いまの中身を確かめて OK した（その実行の中だけ）。OK したファイルを返す
pub fn approve_scripts(data_root: &Path, run_id: &str, dir: &Path, base: &str, commands: &crate::agents::WorkspaceCommands) -> Result<Vec<String>, String> {
    let held = held_scripts(data_root, run_id, dir, base, commands);
    if held.is_empty() {
        return Ok(held);
    }
    let mut approved = read_ok(data_root, run_id);
    for f in &held {
        let hash = content_hash(dir, f);
        approved.retain(|a| &a.path != f);
        approved.push(ScriptOk { path: f.clone(), sha256: hash });
    }
    let file = ok_file(data_root, run_id);
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("storage: {e}"))?;
    }
    std::fs::write(&file, serde_json::to_vec_pretty(&approved).map_err(|e| format!("storage: {e}"))?).map_err(|e| format!("storage: {e}"))?;
    Ok(held)
}

/// 秘密を渡さなかったことを、出力の先頭に添える注意（マネージャーと人が読む）
pub fn held_note(files: &[String]) -> String {
    format!(
        "（この作業場所の秘密は、渡さずに動かしました。この実行で作業者が書き換えた台本・コード（{}）を、人がまだ確かめていないためです。秘密が無くて落ちたのなら、作業者のせいではありません）",
        files.iter().take(10).cloned().collect::<Vec<_>>().join("・")
    )
}

#[cfg(test)]
mod tests {

    #[test]
    fn script_like_files_are_found_by_their_shape() {
        let lines = ["node tools/check.js", "npm test"];
        for yes in [
            "package.json",
            "web/package.json",
            "vite.config.ts",
            ".npmrc",
            ".mocharc.js",
            ".env.local",
            "run.sh",
            "build.ps1",
            "src/a.test.js",
            "a.spec.ts",
            "test_a.py",
            "a_test.go",
            "tests/helper.js",
            "scripts/x.mjs",
            "tools/check.js",
            "requirements-dev.txt",
            "Makefile",
            "conftest.py",
        ] {
            assert!(script_like(yes, &lines), "{yes}");
        }
        for no in ["src/game.js", "index.html", "README.md", "assets/ball.png", "src/style.css", "tools/other.js"] {
            assert!(!script_like(no, &lines), "{no}");
        }
        // 0.6.5（ISSUES 219）：テストが読み込むふつうのソースも、秘密のあるときは、人の OK まで止める
        for code in ["src/game.js", "src/a.TS", "lib\\util.py", "pkg/x.go", "web/App.vue", "mod.wasm"] {
            assert!(code_like(code), "{code}");
        }
        for not_code in ["index.html", "README.md", "assets/ball.png", "src/style.css", "data.json", "js"] {
            assert!(!code_like(not_code), "{not_code}");
        }
    }
    use super::*;
    use crate::keys::MemoryStore;

    #[test]
    fn names_are_plain_and_cannot_replace_what_child_processes_need() {
        for ok in ["OPENAI_API_KEY", "STRIPE_TEST_KEY", "_X", "db_password1"] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", "1ABC", "A-B", "A B", "A=B", "PATH", "path", "Home", "MAIC_RELAY_TOKEN", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", &"A".repeat(65)] {
            assert!(!valid_name(bad), "{bad}");
        }
        assert!(valid_value("sk-test-123"));
        assert!(!valid_value("  "));
        assert!(!valid_value("a\0b"));
        assert!(!valid_value(&"a".repeat(MAX_VALUE + 1)));
    }

    #[test]
    fn values_are_kept_per_workspace_and_hidden_from_text() {
        let store = MemoryStore::default();
        let (a, b) = (Path::new("C:/work/a"), Path::new("C:/work/b"));
        assert_ne!(entry_name(a, "K"), entry_name(b, "K"));
        // 保存領域の名前に、場所そのものは入らない
        assert!(!entry_name(a, "K").contains("work"));
        store.set(&entry_name(a, "K"), "value-of-a-1234").unwrap();
        let (found, missing) = read_all(&store, a, &["K".to_string(), "L".to_string()]);
        assert_eq!(found.len(), 1);
        assert_eq!(missing, vec!["L".to_string()]);
        let (found_b, _) = read_all(&store, b, &["K".to_string()]);
        assert!(found_b.is_empty());
        assert_eq!(redact("got value-of-a-1234 twice: value-of-a-1234", &found), "got *** twice: ***");
        assert_eq!(env_pairs(&found), vec![("K".to_string(), "value-of-a-1234".to_string())]);
        // 注意の文には、名前だけ
        for note in [worker_note(&["K".into()]), command_note(&["K".into()]), mentioned_note(&["K".into()])] {
            assert!(note.contains('K') && !note.contains("value-of-a"), "{note}");
        }
    }

    #[test]
    fn secret_names_are_found_only_as_whole_words() {
        let names = vec!["API_KEY".to_string(), "DB_URL".to_string()];
        assert_eq!(names_in("Error: API_KEY is not set", &names), vec!["API_KEY".to_string()]);
        assert!(names_in("MY_API_KEY_2 and DB_URLS", &names).is_empty());
        assert_eq!(names_in("process.env.DB_URL)", &names), vec!["DB_URL".to_string()]);
    }
}
