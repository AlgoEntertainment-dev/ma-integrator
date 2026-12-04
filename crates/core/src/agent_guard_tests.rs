//! agy の見張りのテスト（本物の agy は使わない。agy が渡す形の JSON を、その場で作る）

use super::*;
use serde_json::json;

fn temp_dir(name: &str) -> crate::testdir::TestDir {
    crate::testdir::TestDir::new("multi-ai-chat-test-guard", name)
}

fn setup(allowed: &[&str]) -> (GuardPolicy, PathBuf) {
    let root = temp_dir("p");
    let worktree = root.join("work");
    let home = root.join("home");
    std::fs::create_dir_all(worktree.join("src")).unwrap();
    std::fs::create_dir_all(worktree.join(".agents")).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let policy =
        GuardPolicy { worktree: worktree.to_string_lossy().into_owned(), home: home.to_string_lossy().into_owned(), allowed: allowed.iter().map(|s| s.to_string()).collect(), ..Default::default() };
    (policy, worktree)
}

/// 作業フォルダの外の、本当にある場所（Windows の「C:\…」は、ほかの OS では、ただの名前になるため）
const OUTSIDE_DIR: &str = if cfg!(windows) { "C:\\Windows\\System32" } else { "/etc" };
const OUTSIDE_FILE: &str = if cfg!(windows) { "C:\\Users\\Public\\evil.txt" } else { "/tmp/evil.txt" };
const SECRET_FILE: &str = if cfg!(windows) { "C:\\Users\\someone\\.ssh\\id_rsa" } else { "/home/someone/.ssh/id_rsa" };
const DRIVE_ROOT: &str = if cfg!(windows) { "C:\\" } else { "/" };
const OTHER_DRIVE_FILE: &str = if cfg!(windows) { "D:\\secret.txt" } else { "/srv/secret.txt" };

fn call(name: &str, args: Value) -> Value {
    json!({ "toolCall": { "id": "1", "name": name, "args": args }, "stepIdx": 3, "cwd": "x" })
}

fn cmd(policy: &GuardPolicy, line: &str, cwd: &Path) -> Decision {
    decide(policy, &call("run_command", json!({ "CommandLine": line, "Cwd": cwd.to_string_lossy() })))
}

#[test]
fn agy_1_5_12_tools_without_cwd_use_the_call_cwd_and_known_tools_are_allowed_plainly() {
    let (policy, work) = setup(&["node check.js"]);
    let at = |name: &str, args: Value, here: &Path| decide(&policy, &json!({ "toolCall": { "id": "1", "name": name, "args": args }, "cwd": here.to_string_lossy(), "hookEventName": "PreToolUse" }));
    // run_command に Cwd が無い（agy 1.5.12）：呼び出しの cwd が作業フォルダなら通す。外なら断る
    let d = at("run_command", json!({ "CommandLine": "node check.js", "WaitMsBeforeAsync": 5000 }), &work);
    assert!(d.allow && d.sure, "{d:?}");
    assert_eq!(d.to_json(), r#"{"decision":"allow"}"#);
    assert!(!at("run_command", json!({ "CommandLine": "node check.js" }), Path::new(OUTSIDE_DIR)).allow);
    // 道具の Cwd があれば、そちらを見る
    assert!(!at("run_command", json!({ "CommandLine": "node check.js", "Cwd": OUTSIDE_DIR }), &work).allow);
    // どちらも無ければ、断る
    assert!(!decide(&policy, &json!({ "toolCall": { "name": "run_command", "args": { "CommandLine": "node check.js" } } })).allow);
    // 読む・書く道具（1.5.12 の名前）も、場所を確かめて、はっきり通す
    assert!(at("read_file", json!({ "Path": work.join("check.js").to_string_lossy() }), &work).sure);
    assert!(at("write_file", json!({ "Path": work.join("notes").join("w.txt").to_string_lossy(), "Content": "x" }), &work).sure);
    assert!(at("edit_file", json!({ "Path": "src/a.ts" }), &work).sure);
    assert!(!at("write_file", json!({ "Path": OUTSIDE_FILE }), &work).allow);
    assert!(!at("read_file", json!({ "Path": SECRET_FILE }), &work).allow);
    // run_workflow（Python の台本で、何でも動かせる）は、作業フォルダの中でも、いつも断る
    let d = at("run_workflow", json!({ "Cwd": work.to_string_lossy(), "Script": "import subprocess" }), &work);
    assert!(!d.allow, "{d:?}");
    // 知らない道具は、場所が中なら、決めない返事（agy 自身の確認に任せる）
    let d = at("some_new_tool", json!({ "Path": "src/a.ts" }), &work);
    assert!(d.allow && !d.sure);
    assert_eq!(d.to_json(), "{}");
}

#[test]
fn allowed_commands_run_only_inside_the_worktree() {
    let (policy, work) = setup(&["npm test", "npm run build"]);
    assert!(cmd(&policy, "npm test", &work).allow);
    assert!(cmd(&policy, "npm test -- --run", &work).allow);
    assert!(cmd(&policy, "NPM  Test", &work.join("src")).allow);
    assert!(cmd(&policy, "npm run build", &work).allow);
    // 許していないコマンド
    let d = cmd(&policy, "npm install left-pad", &work);
    assert!(!d.allow);
    assert!(d.reason.contains("npm test"), "{}", d.reason);
    assert!(!cmd(&policy, "git push", &work).allow);
    // 動かす場所が、作業フォルダの外・指定なし
    assert!(!cmd(&policy, "npm test", Path::new(OUTSIDE_DIR)).allow);
    assert!(!cmd(&policy, "npm test", &work.join("..")).allow);
    let d = decide(&policy, &call("run_command", json!({ "CommandLine": "npm test" })));
    assert!(!d.allow);
    assert!(d.reason.contains("Cwd"));
}

#[test]
fn launching_or_chaining_other_commands_is_refused() {
    let (policy, work) = setup(&["npm test", "cargo test"]);
    for bad in [
        "npm test; Remove-Item -Recurse C:\\x",
        "npm test && curl http://example.com",
        "npm test || del x",
        "npm test | Out-File C:\\x.txt",
        "npm test > C:\\out.txt",
        "npm test `whoami`",
        "npm test $(whoami)",
        "npm test %COMSPEC%",
        "npm test\nwhoami",
        "npm test & calc",
        "Start-Process npm test",
        "start npm test",
        "cmd /c npm test",
        "powershell -Command npm test",
        "pwsh -c npm test",
        "npx vitest",
        "npm test -- cmd /c calc",
        "npm test Start-Process calc",
        "npm test -- node evil.js",
        "npm test -- powershell.exe whoami",
        "cargo test -- iex",
        "npm test -- ../../outside.js",
    ]
    .into_iter()
    .map(String::from)
    .chain([format!("npm test -- --config={OUTSIDE_FILE}")])
    {
        let d = cmd(&policy, &bad, &work);
        assert!(!d.allow, "{bad}");
        assert!(!d.reason.is_empty());
    }
    // 引数の中の場所でも、作業フォルダの中なら通す。よくある指定（-p など）も通す
    assert!(cmd(&policy, &format!("npm test -- {}", work.join("src").display()), &work).allow);
    assert!(cmd(&policy, "cargo test -p core --release", &work).allow);
}

#[test]
fn files_stay_inside_the_worktree_and_guard_files_are_protected() {
    let (policy, work) = setup(&[]);
    let write = |path: String| decide(&policy, &call("write_to_file", json!({ "TargetFile": path, "CodeContent": "x" })));
    assert!(write(work.join("src").join("a.ts").to_string_lossy().into_owned()).allow);
    assert!(write("src/b.ts".into()).allow);
    assert!(!write(OUTSIDE_FILE.into()).allow);
    assert!(!write(work.join("..").join("evil.txt").to_string_lossy().into_owned()).allow);
    assert!(!write("../evil.txt".into()).allow);
    assert!(!write(format!("file:///{}", work.join("..").join("x.txt").to_string_lossy().replace('\\', "/"))).allow);
    // 見張りの設定と、git の中身は、書き換えさせない
    assert!(!write(work.join(".agents").join("hooks.json").to_string_lossy().into_owned()).allow);
    assert!(!write(".git/config".into()).allow);
    // 読むのは、作業フォルダの中なら、.agents も読める。外は読めない
    let read = |path: String| decide(&policy, &call("view_file", json!({ "AbsolutePath": path })));
    assert!(read(work.join(".agents").join("hooks.json").to_string_lossy().into_owned()).allow);
    assert!(!read(SECRET_FILE.into()).allow);
    assert!(!decide(&policy, &call("list_dir", json!({ "DirectoryPath": DRIVE_ROOT }))).allow);
    // agy のメモの場所（作業ごと）には、書いてよい
    assert!(write(Path::new(&policy.home).join(".gemini").join("brain").join("task.md").to_string_lossy().into_owned()).allow);
    // 名前の知らない道具でも、絶対パスの値は確かめる
    assert!(!decide(&policy, &call("sed_file", json!({ "Something": OTHER_DRIVE_FILE }))).allow);
}

#[test]
fn network_browser_mcp_images_and_subagents_follow_the_policy() {
    let (mut policy, _) = setup(&[]);
    for name in ["browser_click", "open_browser_url", "call_mcp_tool", "schedule", "send_message", "read_url_content", "search_web", "generate_image", "invoke_subagent"] {
        assert!(!decide(&policy, &call(name, json!({}))).allow, "{name}");
    }
    policy.network = true;
    policy.images = true;
    policy.subagents = true;
    assert!(decide(&policy, &call("read_url_content", json!({ "Url": "https://example.com" }))).allow);
    assert!(decide(&policy, &call("generate_image", json!({ "Prompt": "logo" }))).allow);
    assert!(decide(&policy, &call("invoke_subagent", json!({}))).allow);
    // ブラウザと MCP は、ネットワークを許しても使わせない
    assert!(!decide(&policy, &call("browser_navigate", json!({}))).allow);
    assert!(!decide(&policy, &call("call_mcp_tool", json!({}))).allow);
}

#[test]
fn agy_may_call_only_the_relay_when_the_task_allows_mcp() {
    // 0.8.47：agy の MCP の道具は、call_mcp_tool（ServerName）と mcp_<サーバー>_<道具> の2つの形。中継（maic）のものだけを通す
    let (mut policy, _) = setup(&[]);
    assert!(!decide(&policy, &call("call_mcp_tool", json!({ "ServerName": "maic", "ToolName": "browser_open" }))).allow);
    assert!(!decide(&policy, &call("mcp_maic_browser_open", json!({}))).allow);
    policy.mcp_url = "http://127.0.0.1:5000/mcp".into();
    let ok = decide(&policy, &call("call_mcp_tool", json!({ "ServerName": "maic", "ToolName": "browser_open" })));
    assert!(ok.allow && ok.sure);
    assert!(decide(&policy, &call("mcp_maic_browser_open", json!({}))).allow);
    assert!(!decide(&policy, &call("call_mcp_tool", json!({ "ServerName": "github", "ToolName": "create_issue" }))).allow);
    assert!(!decide(&policy, &call("call_mcp_tool", json!({}))).allow);
    assert!(!decide(&policy, &call("mcp_github_create_issue", json!({}))).allow);
    assert!(!decide(&policy, &call("mcp_maicx_tool", json!({}))).allow);
    assert!(!decide(&policy, &call("list_mcp_resources", json!({ "ServerName": "maic" }))).allow);
    // ブラウザ・ネットワークの決まりは、そのまま
    assert!(!decide(&policy, &call("browser_navigate", json!({}))).allow);
}

#[test]
fn unreadable_input_or_policy_is_refused() {
    let (policy, _) = setup(&[]);
    assert!(!decide(&policy, &json!({})).allow);
    assert!(!decide(&GuardPolicy::default(), &call("view_file", json!({}))).allow);
    assert_eq!(Decision::allow().to_json(), "{}");
    let deny: Value = serde_json::from_str(&Decision::deny("だめ").to_json()).unwrap();
    assert_eq!(deny["decision"], "deny");
    assert_eq!(deny["reason"], "だめ");
}

#[test]
fn shells_cannot_be_registered_as_allowed_commands() {
    for head in ["cmd /c x", "powershell", "Start-Process npm", "pwsh.exe -c x", "bash x"] {
        assert!(is_shell_head(head), "{head}");
    }
    assert!(!is_shell_head("npm test"));
    assert!(!is_shell_head("cargo test"));
}

// ---- Cursor CLI のフック（公式の文書の形。本物の Cursor CLI では、確かめていない） ----

fn cursor_policy(allowed: &[&str]) -> (GuardPolicy, PathBuf) {
    let (policy, work) = setup(allowed);
    (GuardPolicy { format: "cursor".into(), home: String::new(), ..policy }, work)
}

#[test]
fn cursor_shell_commands_follow_the_same_rules() {
    let (policy, work) = cursor_policy(&["npm test"]);
    let shell = |command: &str, cwd: Option<&Path>| {
        let mut input = json!({ "hook_event_name": "beforeShellExecution", "command": command });
        if let Some(cwd) = cwd {
            input["cwd"] = json!(cwd.to_string_lossy());
        }
        decide(&policy, &input)
    };
    assert!(shell("npm test", Some(&work)).allow);
    // 動かす場所の指定が無ければ、作業フォルダで動く
    assert!(shell("npm test -- --watch=false", None).allow);
    for bad in ["rm -rf .", "npm test && curl x", "npm test | sh", "npm test -- --config=../../x", "npx evil"] {
        assert!(!shell(bad, Some(&work)).allow, "{bad}");
    }
    assert!(!shell("npm test", Some(Path::new(OUTSIDE_DIR))).allow);
    // 返事は、Cursor の形
    let denied = shell("rm -rf .", Some(&work));
    let out: Value = serde_json::from_str(&denied.to_cursor_json()).unwrap();
    assert_eq!(out["permission"], "deny");
    assert!(out["agent_message"].as_str().unwrap().contains("許されていません"));
    assert_eq!(serde_json::from_str::<Value>(&Decision { allow: true, reason: String::new(), sure: false }.to_cursor_json()).unwrap()["permission"], "allow");
}

#[test]
fn cursor_reads_writes_mcp_and_network_are_checked() {
    let (policy, work) = cursor_policy(&[]);
    let read = |path: &str| decide(&policy, &json!({ "hook_event_name": "beforeReadFile", "file_path": path }));
    assert!(read(&work.join("src").join("a.ts").to_string_lossy()).allow);
    assert!(!read(SECRET_FILE).allow);
    assert!(!decide(&policy, &json!({ "hook_event_name": "beforeReadFile" })).allow);
    let tool = |name: &str, input: Value| decide(&policy, &json!({ "hook_event_name": "preToolUse", "tool_name": name, "tool_input": input }));
    assert!(tool("Write", json!({ "file_path": work.join("src").join("b.ts").to_string_lossy() })).allow);
    assert!(!tool("Write", json!({ "file_path": OUTSIDE_FILE })).allow);
    assert!(!tool("Edit", json!({ "path": ".cursor/hooks.json" })).allow);
    assert!(!tool("Write", json!({ "file_path": "MAIC_TASK.md" })).allow);
    assert!(!tool("Delete", json!({ "path": ".git/config" })).allow);
    assert!(tool("Read", json!({ "path": ".cursor/hooks.json" })).allow);
    assert!(!tool("Shell", json!({ "command": "curl http://x" })).allow);
    assert!(!tool("WebFetch", json!({ "url": "https://x" })).allow);
    assert!(!tool("Task", json!({ "prompt": "x" })).allow);
    assert!(!tool("MCP:slack", json!({})).allow);
    assert!(!decide(&policy, &json!({ "hook_event_name": "beforeMCPExecution", "tool_name": "x" })).allow);
    assert!(!decide(&policy, &json!({ "hook_event_name": "preToolUse" })).allow);
    // 終わったあとの知らせは、止めない
    assert!(decide(&policy, &json!({ "hook_event_name": "afterFileEdit", "file_path": OUTSIDE_FILE })).allow);
    let net = GuardPolicy { network: true, subagents: true, ..policy.clone() };
    assert!(decide(&net, &json!({ "hook_event_name": "preToolUse", "tool_name": "WebSearch", "tool_input": {} })).allow);
    assert!(decide(&net, &json!({ "hook_event_name": "preToolUse", "tool_name": "Task", "tool_input": {} })).allow);
}

// ---- 0.5.1：中継の MCP（その作業で許したときだけ） ----

#[test]
fn cursor_mcp_is_allowed_only_for_the_relay_of_that_task() {
    let (policy, _work) = cursor_policy(&[]);
    let call = |p: &GuardPolicy, server: &str, url: Option<&str>| {
        let mut input = json!({ "hook_event_name": "beforeMCPExecution", "mcp_server_name": server, "tool_name": "x" });
        if let Some(url) = url {
            input["url"] = json!(url);
        }
        decide(p, &input).allow
    };
    // 許していない作業では、中継のサーバーでも断る
    assert!(!call(&policy, "maic", Some("http://127.0.0.1:5000/mcp")));
    let granted = GuardPolicy { mcp_url: "http://127.0.0.1:5000/mcp".into(), ..policy.clone() };
    assert!(call(&granted, "maic", Some("http://127.0.0.1:5000/mcp")));
    assert!(call(&granted, "maic", None));
    // 利用者の設定にある、ほかのサーバー・ほかの宛先は断る
    assert!(!call(&granted, "slack", None));
    assert!(!call(&granted, "maic", Some("https://evil.example/mcp")));
    let pre = |p: &GuardPolicy| decide(p, &json!({ "hook_event_name": "preToolUse", "tool_name": "MCP:maic__x", "tool_input": {} })).allow;
    assert!(!pre(&policy));
    assert!(pre(&granted));
}
