//! Antigravity CLI（agy）と Cursor CLI の道具の呼び出しを、1回ずつ確かめる見張り。
//!
//! Cursor CLI は、作業フォルダの `.cursor/hooks.json` のフック（beforeShellExecution・beforeReadFile・preToolUse・beforeMCPExecution）から、
//! 同じように起動する（決まりのファイルの format が "cursor"）。返事は `{"permission":"allow"|"deny",…}` の形（Cursor の公式の文書の形。
//! Cursor CLI は、この PC に入っていないので、本物では確かめていない）。
//!
//! agy は、作業フォルダの `.agents/hooks.json` に書いたフックを読む（agy 1.5.10 で確かめた）。
//! 道具を使う前（PreToolUse）に、このアプリ自身を `--agent-guard <決まりのファイル>` で起動し、
//! 標準入力で受け取った呼び出しを、ここで判定して、`{"decision":"deny","reason":…}` を返す。
//!
//! 決まり：
//! - コマンド：作業場所で「使ってよい」としたコマンドだけ。つなぐ記号（; && || | など）・別のコマンドを起動する書き方
//!   （Start-Process・cmd /c・powershell -Command・npx など）は断る。動かす場所（Cwd）は、作業フォルダの中だけ
//!   （agy 1.5.12 の run_command には Cwd が無い。そのときは、呼び出しの cwd＝agy がコマンドを動かす場所を見る）
//! - run_workflow（Python の台本で、道具や下請けを動かす。agy 1.5.9 から）は、いつも断る。使ってよいコマンドの決まりを、すり抜けるため
//! - 知っている道具（コマンド・読む・書く・画像・ネット）を通すときは、はっきり allow を返す（agy 1.5.12 は、決めない返事 `{}` を断る扱いにする）。
//!   知らない道具は、場所を確かめたうえで、決めない返事を返す（agy 自身の確認に任せる。印刷モードでは断られる）
//! - ファイル：作業フォルダ（と、その作業のための agy のメモの場所）の中だけ。`.agents/` と `.git/` は書き換えさせない
//! - ネットワーク・ブラウザ・MCP・定期実行・メッセージは使わせない（Web を読む道具は、ネットワークを許した作業場所だけ）
//! - 画像の生成は、画像が要る作業だけ。下請け（サブエージェント）は、許したときだけ
//!
//! 判定できないとき（決まりが読めない・入力が読めない）は、断る。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Component, Path, PathBuf};

/// 見張りの決まり（アプリが、作業ごとに、作業フォルダの外に書く）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GuardPolicy {
    /// 作業用のコピーの場所
    pub worktree: String,
    /// その作業のための agy のメモの場所（作業が終わると、片付ける）
    pub home: String,
    /// 使ってよいコマンド
    pub allowed: Vec<String>,
    pub network: bool,
    pub images: bool,
    pub subagents: bool,
    /// 呼び出しと返事の形："cursor" なら Cursor CLI のフック、それ以外は agy
    pub format: String,
    /// 中継の MCP の URL（その作業で MCP を許したときだけ。空なら、MCP は全部断る）
    pub mcp_url: String,
    /// この決まりを作ったときの、エージェントの版（作業の直前に読み直したもの。画面の表示と同じ。0.5.4）
    pub agent_version: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub allow: bool,
    pub reason: String,
    /// 通すとき、はっきり allow と返すか（知っている道具で、決まりを確かめたもの）。false なら、何も決めない返事
    pub sure: bool,
}

impl Decision {
    fn allow() -> Decision {
        Decision { allow: true, reason: String::new(), sure: false }
    }
    /// 知っている道具で、決まりを確かめて通すもの
    fn allow_sure() -> Decision {
        Decision { allow: true, reason: String::new(), sure: true }
    }
    fn deny(reason: impl Into<String>) -> Decision {
        Decision { allow: false, reason: reason.into(), sure: false }
    }
    /// agy に返す JSON。知っている道具を通すときは allow。知らない道具は、何も決めない（agy 自身の確認の決まりに任せる。二重の守り）
    pub fn to_json(&self) -> String {
        if self.allow && self.sure {
            serde_json::json!({ "decision": "allow" }).to_string()
        } else if self.allow {
            "{}".to_string()
        } else {
            serde_json::json!({ "decision": "deny", "reason": self.reason }).to_string()
        }
    }

    /// Cursor CLI に返す JSON。断るときは、理由を、AI にも人にも見せる
    pub fn to_cursor_json(&self) -> String {
        if self.allow {
            serde_json::json!({ "permission": "allow" }).to_string()
        } else {
            serde_json::json!({ "permission": "deny", "user_message": self.reason, "agent_message": self.reason }).to_string()
        }
    }
}

/// いつも使わせない道具（ネットワーク・ブラウザ・作業の外に何かを残すもの）
/// run_workflow・call_tool は、台本（Python）から道具や下請けを動かす（使ってよいコマンドの決まりを、すり抜ける）
const ALWAYS_DENIED: &[&str] = &["open_browser_url", "schedule", "send_message", "call_mcp_tool", "list_mcp_resources", "read_mcp_resource", "run_workflow", "call_tool"];
/// ネットワークを許した作業場所だけで使わせる道具
const NETWORK_TOOLS: &[&str] = &["read_url_content", "read_url", "search_web", "web_search", "web_fetch", "fetch_url"];
/// 下請けを起動する道具
const SUBAGENT_TOOLS: &[&str] = &["invoke_subagent", "spawn_subagent", "subagent"];
/// コマンドを動かす道具
const COMMAND_TOOLS: &[&str] = &["run_command", "run_shell_command", "shell", "execute_command"];
/// 読むだけの道具（`.agents/` と `.git/` の中も、読むのは許す）
const READ_TOOLS: &[&str] = &["view_file", "view_file_outline", "view_code_item", "list_dir", "grep_search", "find_by_name", "codebase_search", "read_file", "glob", "grep"];
/// 書く道具（場所を確かめたら、はっきり通す）。agy 1.5.10 まで：write_to_file・replace_file_content。1.5.12：write_file・edit_file
const WRITE_TOOLS: &[&str] = &["write_to_file", "replace_file_content", "multi_replace_file_content", "write_file", "edit_file"];

/// 別のコマンドを起動する書き方（使ってよいコマンドの後ろに付いていたら、断る）
const LAUNCHERS: &[&str] = &[
    "start-process",
    "saps",
    "start",
    "cmd",
    "cmd.exe",
    "/c",
    "/k",
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
    "-command",
    "-encodedcommand",
    "bash",
    "sh",
    "wsl",
    "wsl.exe",
    "npx",
    "pnpx",
    "bunx",
    "node",
    "node.exe",
    "deno",
    "python",
    "python.exe",
    "python3",
    "py",
    "iex",
    "invoke-expression",
    "invoke-command",
    "icm",
    "start-job",
    "invoke-item",
    "ii",
    "call",
    "mshta",
    "rundll32",
    "regsvr32",
    "wscript",
    "cscript",
    "certutil",
    "bitsadmin",
    "curl",
    "wget",
    "invoke-webrequest",
    "iwr",
    "invoke-restmethod",
    "irm",
];

/// 使ってよいコマンドとして、そもそも登録させない最初の語（後ろに何でも付けられて、何でも動かせてしまう）
pub const SHELL_HEADS: &[&str] =
    &["start-process", "saps", "start", "cmd", "powershell", "pwsh", "bash", "sh", "wsl", "iex", "invoke-expression", "invoke-command", "call", "mshta", "rundll32", "cscript", "wscript"];

/// コマンドの中に入っていたら断る記号（つなぐ・書き出す・変数や式を埋め込む）
const CHAIN_MARKS: &[&str] = &[";", "&", "|", "<", ">", "`", "$", "^", "%", "\n", "\r", "(", ")", "{", "}"];

fn lower(s: &str) -> String {
    s.trim().to_lowercase()
}

/// 呼び出しを判定する。input は、agy が PreToolUse のフックに渡す JSON（format が cursor なら、Cursor CLI のフックの JSON）
pub fn decide(policy: &GuardPolicy, input: &Value) -> Decision {
    if policy.worktree.trim().is_empty() {
        return Decision::deny("見張りの決まりが読めません");
    }
    if policy.format == "cursor" {
        return decide_cursor(policy, input);
    }
    let call = input.get("toolCall").or_else(|| input.get("tool_call"));
    let Some(name) = call.and_then(|c| c.get("name")).and_then(Value::as_str).or_else(|| input.get("tool_name").and_then(Value::as_str)) else {
        return Decision::deny("道具の名前が読めません");
    };
    let args = call.and_then(|c| c.get("args").or_else(|| c.get("arguments"))).or_else(|| input.get("tool_input")).cloned().unwrap_or(Value::Null);
    // agy がコマンドを動かす場所（公式の文書：PreToolUse の呼び出しに、いつも入る cwd）。道具の引数に Cwd が無いときに使う
    // 絶対の場所のときだけ使う（相対の場所は、どこを指すか分からないので、指定なしと同じに扱う）
    let here = input.get("cwd").and_then(Value::as_str).filter(|c| Path::new(c.trim()).is_absolute());
    decide_tool(policy, &lower(name), &args, here)
}

/// Cursor CLI の道具の名前（小文字）を、見張りの区分に直す
const CURSOR_SHELL_TOOLS: &[&str] = &["shell", "terminal", "run_terminal_cmd"];
const CURSOR_READ_TOOLS: &[&str] = &["read", "grep", "glob", "ls", "list", "search", "codebase_search", "read_file", "list_dir", "file_search", "grep_search"];

/// Cursor CLI のフックの呼び出しを判定する（hook_event_name で、種類が分かる）
fn decide_cursor(policy: &GuardPolicy, input: &Value) -> Decision {
    let text = |v: &Value, keys: &[&str]| keys.iter().find_map(|k| v.get(*k).and_then(Value::as_str)).map(str::to_string);
    let event = text(input, &["hook_event_name", "hookEventName"]).map(|e| lower(&e)).unwrap_or_default();
    // 作業フォルダが、動かす場所。指定が無ければ、作業フォルダで動く（Cursor CLI は、作業フォルダで起動している）
    let cwd_of = |v: &Value| text(v, &["cwd", "working_directory", "workingDirectory", "directory"]).unwrap_or_else(|| policy.worktree.clone());
    let verdict = |r: Result<(), String>| match r {
        Ok(()) => Decision::allow(),
        Err(reason) => Decision::deny(reason),
    };
    match event.as_str() {
        "beforeshellexecution" => verdict(check_command(policy, &text(input, &["command"]).unwrap_or_default(), Some(&cwd_of(input)))),
        // MCP は、中継の MCP（その作業で許したとき）だけ。利用者の設定にある、ほかのサーバーは断る
        "beforemcpexecution" => {
            let server = text(input, &["mcp_server_name", "server_name", "serverName", "server"]).unwrap_or_default();
            let url = text(input, &["url", "server_url", "serverUrl"]);
            let ours = !policy.mcp_url.is_empty() && server == crate::agents::RELAY_SERVER && url.as_deref().is_none_or(|u| u == policy.mcp_url);
            if ours {
                Decision::allow()
            } else {
                Decision::deny("この作業では、その MCP の道具は使えません（このアプリの決まり）")
            }
        }
        "beforereadfile" => match text(input, &["file_path", "filePath", "path"]) {
            Some(path) => verdict(check_path(policy, &path, false)),
            None => Decision::deny("読むファイルの場所が読めません"),
        },
        "pretooluse" => {
            let Some(name) = text(input, &["tool_name", "toolName"]) else {
                return Decision::deny("道具の名前が読めません");
            };
            let name = lower(&name);
            let args = input.get("tool_input").or_else(|| input.get("toolInput")).cloned().unwrap_or(Value::Null);
            if name.starts_with("mcp") {
                // どのサーバーかは、beforeMCPExecution で確かめる
                return if policy.mcp_url.is_empty() { Decision::deny("この作業では、MCP の道具は使えません（このアプリの決まり）") } else { Decision::allow() };
            }
            if CURSOR_SHELL_TOOLS.contains(&name.as_str()) {
                return verdict(check_command(policy, &text(&args, &["command", "commandLine", "cmd"]).unwrap_or_default(), Some(&cwd_of(&args))));
            }
            if matches!(name.as_str(), "websearch" | "webfetch" | "web_search" | "fetch") {
                return if policy.network { Decision::allow() } else { Decision::deny(format!("この作業場所では、ネットワークを使えません（{name}）")) };
            }
            if matches!(name.as_str(), "task" | "subagent") {
                return if policy.subagents { Decision::allow() } else { Decision::deny("この作業では、下請け（サブエージェント）を使えません") };
            }
            let read_only = CURSOR_READ_TOOLS.contains(&name.as_str());
            let mut paths = Vec::new();
            collect_paths(&args, None, &mut paths);
            for raw in paths {
                if let Err(reason) = check_path(policy, &raw, !read_only) {
                    return Decision::deny(reason);
                }
            }
            Decision::allow()
        }
        // ほかの知らせ（終わったあとの知らせなど）は、止めない
        _ => Decision::allow(),
    }
}

fn decide_tool(policy: &GuardPolicy, name: &str, args: &Value, here: Option<&str>) -> Decision {
    // 0.8.47：中継の MCP（その作業で許したときだけ）。agy の MCP の道具は、call_mcp_tool（ServerName にサーバーの名前）と、
    // mcp_<サーバー>_<道具> の2つの形（agy 1.5 の中の定義で確かめた）。中継（maic）のものだけを通し、ほかのサーバーは、下で断る
    if !policy.mcp_url.is_empty() {
        if name == "call_mcp_tool" {
            let server = ["ServerName", "serverName", "server_name", "server"].iter().find_map(|k| args.get(*k).and_then(Value::as_str)).unwrap_or_default();
            return if server == crate::agents::RELAY_SERVER {
                Decision::allow_sure()
            } else {
                Decision::deny("この作業では、その MCP の道具は使えません（このアプリの決まり）")
            };
        }
        if name.starts_with(&format!("mcp_{}_", crate::agents::RELAY_SERVER)) {
            return Decision::allow_sure();
        }
    }
    if name.starts_with("browser") || name.contains("mcp") || ALWAYS_DENIED.contains(&name) {
        return Decision::deny(format!("この作業では、{name} は使えません（このアプリの決まり）"));
    }
    if NETWORK_TOOLS.contains(&name) {
        return if policy.network { Decision::allow_sure() } else { Decision::deny(format!("この作業場所では、ネットワークを使えません（{name}）")) };
    }
    if SUBAGENT_TOOLS.contains(&name) && !policy.subagents {
        return Decision::deny("この作業では、下請け（サブエージェント）を使えません");
    }
    if name == "generate_image" {
        return if policy.images { Decision::allow_sure() } else { Decision::deny("この作業では、画像を作れません（画像が要る作業ではありません）") };
    }
    if COMMAND_TOOLS.contains(&name) {
        let line = ["CommandLine", "commandLine", "command", "Command", "cmd"].iter().find_map(|k| args.get(*k).and_then(Value::as_str)).unwrap_or_default();
        let cwd = ["Cwd", "cwd", "directory", "Directory", "workdir"].iter().find_map(|k| args.get(*k).and_then(Value::as_str)).or(here);
        return match check_command(policy, line, cwd) {
            Ok(()) => Decision::allow_sure(),
            Err(reason) => Decision::deny(reason),
        };
    }
    // それ以外の道具：引数に入っている場所を、全部確かめる
    let read_only = READ_TOOLS.contains(&name);
    let mut paths = Vec::new();
    collect_paths(args, None, &mut paths);
    for raw in paths {
        if let Err(reason) = check_path(policy, &raw, !read_only) {
            return Decision::deny(reason);
        }
    }
    if read_only || WRITE_TOOLS.contains(&name) {
        Decision::allow_sure()
    } else {
        Decision::allow()
    }
}

/// 引数の中の、場所らしい値を集める（名前に path・file・dir などを含む項目と、絶対パスの形の値）
fn collect_paths(value: &Value, key: Option<&str>, out: &mut Vec<String>) {
    match value {
        Value::String(s) => {
            let k = key.map(lower).unwrap_or_default();
            let named = ["path", "file", "dir", "cwd", "uri", "target", "folder", "location"].iter().any(|w| k.contains(w));
            if (named && !s.trim().is_empty() && !s.contains('\n')) || looks_absolute(s) {
                out.push(s.clone());
            }
        }
        Value::Array(items) => items.iter().for_each(|v| collect_paths(v, key, out)),
        Value::Object(map) => map.iter().for_each(|(k, v)| collect_paths(v, Some(k), out)),
        _ => {}
    }
}

fn looks_absolute(s: &str) -> bool {
    let s = s.trim();
    let b = s.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
        || s.starts_with("\\\\")
        || s.starts_with("file:")
        || (s.starts_with('/') && !s.contains(' ') && s.len() > 1)
}

/// 場所を、ふつうの形に直す（file: の形・相対の場所・.. ・リンクを解く）
fn resolve(base: &Path, raw: &str) -> PathBuf {
    let mut s = raw.trim().to_string();
    if let Some(rest) = s.strip_prefix("file:///") {
        s = rest.to_string();
    } else if let Some(rest) = s.strip_prefix("file://") {
        s = rest.to_string();
    }
    let s = s.replace("%20", " ");
    let p = PathBuf::from(&s);
    let joined = if p.is_absolute() || s.starts_with('/') || s.starts_with('\\') { p } else { base.join(p) };
    canonical(&joined)
}

/// あるところまでは、実際の場所に解き（リンク・短い名前）、残りは、字面で .. を畳む
fn canonical(path: &Path) -> PathBuf {
    let mut clean = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                clean.pop();
            }
            Component::CurDir => {}
            other => clean.push(other.as_os_str()),
        }
    }
    let mut existing = clean.clone();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(&existing) {
            let mut out = real;
            for r in rest.iter().rev() {
                out.push(r);
            }
            return out;
        }
        match (existing.file_name().map(|n| n.to_os_string()), existing.parent().map(Path::to_path_buf)) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                existing = parent;
            }
            _ => return clean,
        }
    }
}

fn key_of(path: &Path) -> String {
    let s = path.to_string_lossy().replace('/', "\\");
    let s = s.strip_prefix("\\\\?\\").unwrap_or(&s).trim_end_matches('\\').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

fn inside(path: &Path, root: &Path) -> bool {
    let (p, r) = (key_of(path), key_of(root));
    !r.is_empty() && (p == r || p.starts_with(&format!("{r}\\")))
}

/// その場所を使ってよいか。write なら、`.agents/`・`.cursor/`・`.git/` の中と、アプリが置いた指示とノートの写しは断る
pub fn check_path(policy: &GuardPolicy, raw: &str, write: bool) -> Result<(), String> {
    let worktree = canonical(Path::new(&policy.worktree));
    let target = resolve(&worktree, raw);
    let in_home = !policy.home.trim().is_empty() && inside(&target, &canonical(Path::new(&policy.home)));
    if !inside(&target, &worktree) && !in_home {
        return Err(format!("作業フォルダの外は、使えません：{raw}（作業フォルダは {}）", policy.worktree));
    }
    if write && !in_home {
        for protected in [".agents", ".cursor", ".git"] {
            if inside(&target, &worktree.join(protected)) {
                return Err(format!("{protected} の中は、書き換えられません：{raw}"));
            }
        }
        for file in [crate::agents::TASK_FILE, crate::agents::NOTES_FILE] {
            if key_of(&target) == key_of(&worktree.join(file)) {
                return Err(format!("{file} は、読むだけのファイルです：{raw}"));
            }
        }
    }
    Ok(())
}

/// コマンドを動かしてよいか
pub fn check_command(policy: &GuardPolicy, line: &str, cwd: Option<&str>) -> Result<(), String> {
    let line = line.trim();
    if line.is_empty() {
        return Err("コマンドが読めません".into());
    }
    match cwd.map(str::trim).filter(|c| !c.is_empty()) {
        None => return Err(format!("動かす場所（Cwd）に、作業フォルダ（{}）を指定してください", policy.worktree)),
        Some(dir) => check_path(policy, dir, false).map_err(|_| format!("コマンドは、作業フォルダ（{}）の中でだけ動かせます", policy.worktree))?,
    }
    if let Some(mark) = CHAIN_MARKS.iter().find(|m| line.contains(*m)) {
        return Err(format!("コマンドをつなぐ書き方や、記号（{}）は使えません。使ってよいコマンドを、1つずつ動かしてください", mark.escape_debug()));
    }
    let words: Vec<String> = line.split_whitespace().map(|w| lower(w.trim_matches(|c| c == '"' || c == '\''))).collect();
    let allowed = policy.allowed.iter().map(|a| a.split_whitespace().map(lower).collect::<Vec<_>>()).filter(|a| !a.is_empty()).find(|a| words.len() >= a.len() && words[..a.len()] == a[..]);
    let Some(allowed) = allowed else {
        let list = if policy.allowed.is_empty() { "（なし）".to_string() } else { policy.allowed.join("、") };
        return Err(format!("このコマンドは、この作業場所で許されていません。使ってよいコマンド：{list}"));
    };
    if let Some(bad) = words[allowed.len()..].iter().find(|w| LAUNCHERS.contains(&w.as_str())) {
        return Err(format!("別のコマンドを起動する書き方（{bad}）は使えません"));
    }
    // 後ろに付けた場所が、作業フォルダの外を指していたら断る
    for w in &line.split_whitespace().collect::<Vec<_>>()[allowed.len()..] {
        let w = w.trim_matches(|c| c == '"' || c == '\'');
        let value = w.split_once('=').map(|(_, v)| v).unwrap_or(w);
        if looks_absolute(value) || value.split(['/', '\\']).any(|part| part == "..") {
            check_path(policy, value, false)?;
        }
    }
    Ok(())
}

/// 使ってよいコマンドとして、登録させないものか（シェルや、別のコマンドを起動するものが先頭）
pub fn is_shell_head(command: &str) -> bool {
    command.split_whitespace().next().map(lower).is_some_and(|w| SHELL_HEADS.contains(&w.trim_end_matches(".exe")))
}

/// `--agent-guard <決まりのファイル>` の入口。標準入力の呼び出しを判定して、標準出力に JSON を書く
pub fn run_cli(policy_file: &Path) -> i32 {
    use std::io::{Read, Write};
    let mut cursor = false;
    let decision = (|| -> Decision {
        let Ok(bytes) = std::fs::read(policy_file) else {
            return Decision::deny("見張りの決まりが読めません");
        };
        let Ok(policy) = serde_json::from_slice::<GuardPolicy>(&bytes) else {
            return Decision::deny("見張りの決まりが読めません");
        };
        cursor = policy.format == "cursor";
        let mut text = String::new();
        if std::io::stdin().take(4 * 1024 * 1024).read_to_string(&mut text).is_err() {
            return Decision::deny("呼び出しが読めません");
        }
        match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
            Ok(input) => decide(&policy, &input),
            Err(_) => Decision::deny("呼び出しが読めません"),
        }
    })();
    let mut out = std::io::stdout();
    let _ = out.write_all(if cursor { decision.to_cursor_json() } else { decision.to_json() }.as_bytes());
    let _ = out.flush();
    // 断るときは、終わりの番号でも知らせる（出力を読めない作りのときのための控え）。
    // agy は、終わりの番号が 2 のとき、標準エラー出力だけを AI に見せる（2026-11-18、agy 1.5.11 で確かめた）ので、理由はそこにも書く。
    // 書かないと、AI には理由が届かず、「Cwd を指定する」などの直し方が分からない
    if decision.allow {
        0
    } else {
        let mut err = std::io::stderr();
        let _ = err.write_all(decision.reason.as_bytes());
        let _ = err.flush();
        2
    }
}

#[cfg(test)]
#[path = "agent_guard_tests.rs"]
mod tests;
