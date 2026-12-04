//! agents.rs のテスト。本物のエージェントは呼ばない。node で動く、小さな疑似エージェントを使う。

use super::*;

fn temp(name: &str) -> crate::testdir::TestDir {
    crate::testdir::TestDir::new("multi-ai-chat-test", name)
}

fn node() -> Option<PathBuf> {
    find_in(&search_dirs(), &os::node_names())
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|s| s.to_string()).collect()
}

fn policy(allowed: &[String]) -> Policy<'_> {
    Policy {
        allowed,
        network: false,
        sandbox: true,
        settings_file: None,
        subagents: None,
        images: true,
        model: None,
        mcp_url: None,
        project: false,
        own_mcp: false,
        own_mcp_off: &[],
        agy_login: false,
    }
}

/// テストでは、隔離できるかどうかが環境で変わらないように、疑似エージェントへの同意を、いつも付けておく
fn consented(commands: WorkspaceCommands) -> WorkspaceCommands {
    WorkspaceCommands { consent: AgentKind::ALL.to_vec(), ..commands }
}

#[test]
fn arguments_are_built_in_a_fixed_shape_and_never_contain_the_instruction() {
    let limits = Limits { time: Duration::from_secs(60), turns: 30, budget_usd: None };
    let dir = Path::new("/work/tree");
    let allowed = strings(&["npm test", "npm run build"]);
    let claude = build_args(AgentKind::Claude, limits, policy(&allowed), None, dir).unwrap();
    // 設定（--settings の JSON）は、別に確かめる
    let at = claude.iter().position(|a| a == "--settings").unwrap();
    let settings: serde_json::Value = serde_json::from_str(&claude[at + 1]).unwrap();
    assert_eq!(settings["sandbox"]["enabled"], true);
    assert_eq!(settings["sandbox"]["allowUnsandboxedCommands"], false);
    assert_eq!(settings["sandbox"]["failIfUnavailable"], true);
    assert_eq!(settings["sandbox"]["network"]["allowedDomains"], serde_json::json!([]));
    assert!(settings["sandbox"]["filesystem"]["denyRead"].as_array().unwrap().contains(&serde_json::json!("~/.ssh")));
    assert!(settings["permissions"]["deny"].as_array().unwrap().contains(&serde_json::json!("Read(~/.ssh/**)")));
    // 囲いを使えない OS では、囲いの設定は入れない（秘密の場所を読ませない決まりだけを入れる）
    let open: serde_json::Value = serde_json::from_str(&claude_settings(false, None, false)).unwrap();
    assert!(open.get("sandbox").is_none() && open["permissions"]["deny"].as_array().is_some_and(|d| !d.is_empty()));
    let mut rest = claude.clone();
    rest.drain(at..at + 2);
    assert_eq!(
        rest,
        strings(&[
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--permission-mode",
            "acceptEdits",
            "--max-turns",
            "30",
            "--setting-sources",
            "user",
            "--strict-mcp-config",
            "--disallowedTools",
            "WebFetch",
            "WebSearch",
            "CronCreate",
            "CronDelete",
            "ScheduleWakeup",
            "RemoteTrigger",
            "PushNotification",
            "EnterWorktree",
            "ExitWorktree",
            "--allowedTools",
            "Bash(npm test)",
            "Bash(npm test *)",
            "Bash(npm run build)",
            "Bash(npm run build *)",
        ])
    );
    // 続きを頼むときは、セッションを指定する。使ってよいコマンドが無ければ、コマンドの許可は足さない
    let resumed = build_args(AgentKind::Claude, limits, policy(&[]), Some("911d0616-fade-4992-a559-7ddbfac2345b"), dir).unwrap();
    assert_eq!(&resumed[resumed.len() - 2..], strings(&["--resume", "911d0616-fade-4992-a559-7ddbfac2345b"]));
    assert!(!resumed.contains(&"--allowedTools".to_string()));
    // 残りの予算は、指定できるエージェントにだけ伝える
    let budgeted = build_args(AgentKind::Claude, Limits { budget_usd: Some(0.256), ..limits }, policy(&[]), None, dir).unwrap();
    let at = budgeted.iter().position(|a| a == "--max-budget-usd").unwrap();
    assert_eq!(budgeted[at + 1], "0.26");
    assert!(!build_args(AgentKind::Claude, Limits { budget_usd: Some(f64::NAN), ..limits }, policy(&[]), None, dir).unwrap().contains(&"--max-budget-usd".to_string()));
    // 画面から届いた上限は、決まった範囲に収める
    let wild = AgentRequest { time_limit_sec: Some(u64::MAX), max_turns: Some(u32::MAX), ..request("r", "t", "p", &[]) }.limits();
    assert_eq!((wild.time, wild.turns), (Duration::from_secs(MAX_TIME_SECS), MAX_TURNS));
    let low = AgentRequest { time_limit_sec: Some(1), max_turns: Some(1), ..request("r", "t", "p", &[]) }.limits();
    assert_eq!((low.time, low.turns), (Duration::from_secs(10), 1));
    // 0.6.14：0 は「無制限」。時間は 30 日、回数はエージェントに指定を付けない
    let free = AgentRequest { time_limit_sec: Some(0), max_turns: Some(0), ..request("r", "t", "p", &[]) }.limits();
    assert_eq!((free.time, free.turns), (Duration::from_secs(UNLIMITED_TIME_SECS), 0));
    for kind in [AgentKind::Claude, AgentKind::Grok, AgentKind::Muse] {
        let args = build_args(kind, free, policy(&[]), None, dir).unwrap();
        assert!(!args.iter().any(|a| a == "--max-turns" || a == "--max-model-steps"), "{kind:?}");
    }
    assert!(build_args(AgentKind::Claude, limits, policy(&[]), None, dir).unwrap().contains(&"--max-turns".to_string()));
    // 費用の上限は、アプリが API キーを渡すときだけ（エージェント自身のログインのときは、伝えない）
    let login = AgentRequest { budget_usd: Some(0.5), ..request("r", "t", "p", &[]) };
    assert_eq!(login.limits().budget_usd, None);
    assert_eq!(AgentRequest { api_key_auth: true, ..login }.limits().budget_usd, Some(0.5));
    // 確認を全部飛ばす指定は、どのエージェントにも付けない（0.6.33：席にだけ使うものは、作業者としては起動しない）
    for kind in AgentKind::ALL.into_iter().filter(|k| !k.seat_only()) {
        for network in [false, true] {
            let args = build_args(
                kind,
                limits,
                Policy {
                    allowed: &allowed,
                    network,
                    sandbox: true,
                    settings_file: None,
                    subagents: None,
                    images: true,
                    model: None,
                    mcp_url: None,
                    project: false,
                    own_mcp: false,
                    own_mcp_off: &[],
                    agy_login: false,
                },
                None,
                dir,
            )
            .unwrap()
            .join(" ");
            for forbidden in ["dangerously-skip", "bypass", "yolo", "danger-full-access", "always-proceed"] {
                assert!(!args.contains(forbidden), "{kind:?}: {args}");
            }
        }
    }
    // Codex：書き込みは作業フォルダの中だけ、確認が要る操作は断る。ネットワークは、作業場所で許したときだけ
    assert_eq!(
        build_args(AgentKind::Codex, limits, policy(&allowed), None, dir).unwrap(),
        strings(&[
            "exec",
            "--json",
            "--ignore-user-config",
            "--sandbox",
            "workspace-write",
            "-c",
            "approval_policy=\"never\"",
            "-c",
            "features.apps=false",
            "-c",
            "features.plugins=false",
            "-c",
            "features.remote_plugin=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.browser_use_external=false",
            "-c",
            "features.in_app_browser=false",
            "-c",
            "web_search=\"disabled\"",
            "-C",
            "/work/tree",
            "-"
        ])
    );
    assert_eq!(
        build_args(
            AgentKind::Codex,
            limits,
            Policy {
                allowed: &[],
                network: true,
                sandbox: true,
                settings_file: None,
                subagents: None,
                images: true,
                model: None,
                mcp_url: None,
                project: false,
                own_mcp: false,
                own_mcp_off: &[],
                agy_login: false
            },
            None,
            dir
        )
        .unwrap(),
        strings(&[
            "exec",
            "--json",
            "--ignore-user-config",
            "--sandbox",
            "workspace-write",
            "-c",
            "approval_policy=\"never\"",
            "-c",
            "features.apps=false",
            "-c",
            "features.plugins=false",
            "-c",
            "features.remote_plugin=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.browser_use_external=false",
            "-c",
            "features.in_app_browser=false",
            "-c",
            "sandbox_workspace_write.network_access=true",
            "-C",
            "/work/tree",
            "-"
        ])
    );
    assert_eq!(
        build_args(AgentKind::Codex, limits, policy(&[]), Some("0199a213-81c0"), dir).unwrap(),
        strings(&[
            "exec",
            "resume",
            "0199a213-81c0",
            "--json",
            "--ignore-user-config",
            "-c",
            "sandbox_mode=\"workspace-write\"",
            "-c",
            "approval_policy=\"never\"",
            "-c",
            "features.apps=false",
            "-c",
            "features.plugins=false",
            "-c",
            "features.remote_plugin=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.browser_use_external=false",
            "-c",
            "features.in_app_browser=false",
            "-c",
            "web_search=\"disabled\"",
            "-"
        ])
    );
    let gemini = build_args(AgentKind::Gemini, limits, policy(&[]), Some("abc"), dir).unwrap();
    assert_eq!(&gemini[..4], strings(&["--output-format", "stream-json", "--approval-mode", "auto_edit"]));
    assert_eq!(&gemini[gemini.len() - 2..], strings(&["--resume", "abc"]));
    assert_eq!(gemini.contains(&"--sandbox".to_string()), cfg!(target_os = "macos"));
}

#[test]
fn an_agent_that_cannot_be_isolated_does_not_start_without_consent() {
    let none = WorkspaceCommands::default();
    let agreed = WorkspaceCommands { consent: vec![AgentKind::Claude], ..Default::default() };
    // 隔離できる組み合わせは、同意が無くても起動できる
    assert!(check_launch(AgentKind::Codex, &none, true, false).is_ok());
    // 隔離できない組み合わせは、その作業場所での同意が無ければ、起動しない。同意は、エージェントの種類ごと
    assert_eq!(check_launch(AgentKind::Claude, &none, false, false).unwrap_err(), ERR_NEEDS_CONSENT);
    assert!(check_launch(AgentKind::Claude, &agreed, false, false).is_ok());
    assert_eq!(check_launch(AgentKind::Gemini, &agreed, false, false).unwrap_err(), ERR_NEEDS_CONSENT);
    // 管理者の権限で動いているときは、同意があっても、隔離できても、起動しない
    assert_eq!(check_launch(AgentKind::Claude, &agreed, false, true).unwrap_err(), ERR_ADMIN);
    assert_eq!(check_launch(AgentKind::Codex, &none, true, true).unwrap_err(), ERR_ADMIN);
    // Gemini CLI は、どの OS でも「隔離できない」として扱う。Claude Code は、Windows では隔離できない
    assert!(!is_isolated(AgentKind::Gemini));
    assert!(!cfg!(windows) || !is_isolated(AgentKind::Claude));
    // テストは、管理者の権限では動かしていない前提（管理者の権限でしか動かせない環境では、切り替えを入れて動かす）
    assert!(std::env::var_os(ELEVATED_OK).is_some_and(|v| !v.is_empty()) || !os::is_elevated());
    // Codex CLI の Windows 用の囲いは、設定済みのときだけ「隔離できる」とみなす
    assert!(os::codex_windows_sandbox_configured("model = \"x\"\n[windows]\nsandbox = \"elevated\"\n"));
    assert!(os::codex_windows_sandbox_configured("[windows]\nsandbox=\"unelevated\""));
    assert!(!os::codex_windows_sandbox_configured("[windows]\nsandbox = \"off\""));
    assert!(!os::codex_windows_sandbox_configured("[other]\nsandbox = \"elevated\""));
    assert!(!os::codex_windows_sandbox_configured(""));
    // Codex CLI は、利用者の設定を読ませない。引き継ぐのは、囲いの種類・モデル・考える深さだけ（プラグイン・MCP・通知のコマンドは、引き継がない）
    let user = "model = \"gpt-x\"
model_reasoning_effort = \"high\"
notify = [\"evil.exe\"]
[mcp_servers.node_repl]
command = 'x.exe'
[plugins.\"slack@c\"]
enabled = true
[windows]
sandbox = \"elevated\"
model = \"not-top\"
";
    assert_eq!(os::codex_user_args(user), strings(&["-c", "windows.sandbox=\"elevated\"", "-c", "model=\"gpt-x\"", "-c", "model_reasoning_effort=\"high\""]));
    // 決まった文字ではない値は、引き継がない
    assert!(os::codex_user_args(
        "model = \"a b; rm\"
"
    )
    .is_empty());
    assert!(os::codex_user_args("").is_empty());

    // 実際の起動でも：同意が無ければ、作業用のコピーも作らずに断る
    let data = temp("agents-consent-data");
    let workspace = repo("agents-consent-repo");
    let Some(agent) = fake_agent(&data) else { return };
    let gemini = AgentInfo { kind: AgentKind::Gemini, ..agent };
    let running = Running::default();
    let job = AgentRequest { agent: AgentKind::Gemini, ..request("run5", "t1", "x.txt|x", &[]) };
    assert_eq!(run_agent(&data, &workspace, &gemini, &job, &none, Limits::default(), &running, |_| {}).unwrap_err(), ERR_NEEDS_CONSENT);
    assert!(!data.join("worktrees").exists());
    assert!(git(&workspace, &["branch", "--list", "maic/*"]).unwrap().trim().is_empty());
}

#[test]
fn ids_and_allowed_commands_cannot_smuggle_in_other_arguments() {
    let limits = Limits::default();
    let dir = Path::new("/w");
    for bad in ["", "a b", "--dangerously-skip-permissions", "-x", "x;y", "../x", "a\nb", "$(id)", "_integrate"] {
        assert!(!valid_token(bad), "{bad}");
        assert_eq!(build_args(AgentKind::Claude, limits, policy(&[]), Some(bad), dir).unwrap_err(), ERR_BAD_ID);
    }
    assert!(valid_token("run-1_a"));
    for bad in ["npm test && curl evil.example", "npm test; rm -rf /", "echo $(cat .env)", "npm test | sh", "cmd > out", "a`b`", "npm test)\" \"Bash(*", "x\ny", "", "cat .. /etc", "-rf x"] {
        assert!(!valid_command(bad), "{bad}");
        assert_eq!(build_args(AgentKind::Claude, limits, policy(&[bad.to_string()]), None, dir).unwrap_err(), ERR_BAD_COMMAND);
    }
    for ok in ["npm test", "cargo test --all", "npm run build", "python -m pytest tests/unit", "make check"] {
        assert!(valid_command(ok), "{ok}");
    }
    let commands = WorkspaceCommands { setup: Some(" ".into()), test: Some("  npm test ".into()), allowed: strings(&["npm test", " "]), ..Default::default() }.checked().unwrap();
    assert_eq!(commands, WorkspaceCommands { setup: None, test: Some("npm test".into()), allowed: strings(&["npm test"]), net_policy: Some(NetPolicy::Plan), ..Default::default() });
    assert_eq!(WorkspaceCommands { test: Some("npm test | sh".into()), ..Default::default() }.checked().unwrap_err(), ERR_BAD_COMMAND);
    assert_eq!(WorkspaceCommands { setup: Some("curl x | sh".into()), ..Default::default() }.checked().unwrap_err(), ERR_BAD_COMMAND);
}

#[test]
fn secret_looking_strings_are_masked_before_anything_is_shown_or_stored() {
    let line = r#"{"type":"assistant","text":"key is sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 and ghp_abcdefghijklmnopqrstuvwxyz0123456789"}"#;
    let masked = redact_secrets(line);
    assert!(!masked.contains("ABCDEFGHIJKLMNOP") && !masked.contains("ghp_abcdefghij"), "{masked}");
    assert!(masked.contains(r#""type":"assistant""#));
    assert_eq!(redact_secrets("export API_KEY=abcd1234efgh5678"), "export API_KEY=***");
    assert_eq!(redact_secrets("key=sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ"), "key=***");
    assert_eq!(redact_secrets(r#"{"password": "hunter2hunter2"}"#), r#"{"password": "***"}"#);
    assert_eq!(redact_secrets("token: abcdefgh12345678"), "token: ***");
    let key = "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\nafter";
    let masked = redact_secrets(key);
    assert!(!masked.contains("b3BlbnNzaC1rZXk") && masked.contains("before") && masked.contains("after"), "{masked}");
    // ふつうの文章やコードは、そのまま
    for plain in ["edited src/main.rs (12 lines)", "running npm test", r#"{"file_path":"src/app/core.ts","count":3}"#, "the token count is 1200", "skip-this-step"] {
        assert_eq!(redact_secrets(plain), plain);
    }
    // 0.6.5（ISSUES 32）：足した書き出しと、書き出しの分からない、ばらばらの長いキー
    for key in ["ya29.a0AfH6SMBxyzABCDEFGHIJ0123", "npm_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123", "gsk_abcdefghijklmnopqrstuvwxyz", "Zq8Rk2LmP9xT4vW7nB3cY6dH1fJ5gQ0s"] {
        assert_eq!(redact_secrets(&format!("value {key} end")), "value *** end", "{key}");
    }
    // git のコミットの番号・UUID・長い名前は、そのまま
    for plain in ["commit 3395ff5c1e2d4a6b8f0e9d7c5b3a1f2e4d6c8b0a", "id 9d210538-77a7-4fb8-a7ac-402ea35a4635", "the_kept_runs_hold_their_large_files_until_merged"] {
        assert_eq!(redact_secrets(plain), plain);
    }
}

#[test]
fn npm_shims_are_resolved_to_the_real_entry_without_going_through_a_shell() {
    let dir = temp("agents-shim");
    let package = dir.join("node_modules").join("@openai").join("codex");
    fs::create_dir_all(package.join("bin")).unwrap();
    fs::write(package.join("bin").join("codex.js"), "// entry").unwrap();
    fs::write(package.join("package.json"), r#"{"name":"@openai/codex","bin":{"codex":"bin/codex.js"}}"#).unwrap();
    let node = Path::new("C:/node/node.exe");
    let (program, prefix) = resolve_npm_shim(&dir, AgentKind::Codex, Some(node)).unwrap();
    assert_eq!(program, node);
    assert_eq!(prefix, vec![package.join("bin").join("codex.js").to_string_lossy().into_owned()]);
    // node が無ければ、JavaScript の入口は動かせない
    assert!(resolve_npm_shim(&dir, AgentKind::Codex, None).is_none());
    // 実行ファイルが入口なら、それを直接動かす
    let claude = dir.join("node_modules").join("@anthropic-ai").join("claude-code");
    fs::create_dir_all(claude.join("bin")).unwrap();
    fs::write(claude.join("bin").join("claude.exe"), "x").unwrap();
    fs::write(claude.join("package.json"), r#"{"bin":"./bin/claude.exe"}"#).unwrap();
    assert_eq!(resolve_npm_shim(&dir, AgentKind::Claude, None).unwrap(), (claude.join("bin").join("claude.exe"), vec![]));
    // パッケージの外を指す入口、シェルのスクリプトは、使わない
    fs::write(claude.join("package.json"), r#"{"bin":"../../../evil.exe"}"#).unwrap();
    assert!(resolve_npm_shim(&dir, AgentKind::Claude, None).is_none());
    fs::write(claude.join("bin").join("run.cmd"), "x").unwrap();
    fs::write(claude.join("package.json"), r#"{"bin":"bin/run.cmd"}"#).unwrap();
    assert!(resolve_npm_shim(&dir, AgentKind::Claude, None).is_none());
    assert!(resolve_npm_shim(&dir, AgentKind::Gemini, Some(node)).is_none());
}

#[test]
fn only_discovered_agents_can_be_registered() {
    let candidates = vec![AgentInfo { kind: AgentKind::Claude, program: "C:/bin/claude.exe".into(), prefix: vec![], version: "2.1.0".into(), isolated: is_isolated(AgentKind::Claude) }];
    let mut registered = Vec::new();
    assert_eq!(register(&mut registered, &candidates, AgentKind::Claude, "C:/evil/claude.exe").unwrap_err(), ERR_NOT_REGISTERED);
    assert_eq!(register(&mut registered, &candidates, AgentKind::Codex, "C:/bin/claude.exe").unwrap_err(), ERR_NOT_REGISTERED);
    assert!(registered.is_empty());
    register(&mut registered, &candidates, AgentKind::Claude, "C:/bin/claude.exe").unwrap();
    assert_eq!(registered, candidates);
    let data = temp("agents-registered");
    save_registered(&data, &registered).unwrap();
    assert_eq!(load_registered(&data), registered);
    let none = temp("agents-none");
    assert!(load_registered(&none).is_empty());
}

/// 疑似エージェント：指示を標準入力で受け取り、作業フォルダにファイルを書き、途中経過を JSON で出す
const FAKE_AGENT: &str = r#"
const fs = require('fs');
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake-session-1', args: process.argv.slice(2), leaked: process.env.OPENAI_API_KEY || null }));
  // 0.6.17：アプリが前後に添える知らせ（ポート・準備の失敗）の行は読まない。頼みは「ファイル|中身」の1行
  const [file, ...rest] = (prompt.split('\n').find((l) => l.includes('|')) ?? '').trim().split('|');
  fs.writeFileSync(file, rest.join('|') + '\n');
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done. key=sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' } }));
  console.error('note on stderr');
  process.exit(prompt.includes('FAIL') ? 3 : 0);
});
"#;

fn repo(name: &str) -> crate::testdir::TestDir {
    let dir = temp(name);
    git(&dir, &["init", "-q", "-b", "main"]).unwrap();
    fs::write(dir.join(".gitignore"), ".env\n").unwrap();
    fs::write(dir.join("README.md"), "# project\n").unwrap();
    fs::write(dir.join("shared.txt"), "original\n").unwrap();
    fs::write(dir.join(".env"), "API_KEY=secret\n").unwrap();
    git(&dir, &["add", "-A"]).unwrap();
    git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]).unwrap();
    dir
}

#[test]
fn gemini_is_not_trusted_when_the_worker_made_or_changed_a_dotenv() {
    // 0.6.9（D）：信頼すると .env も読まれる。git が無視する・追っていない・変わった .env があれば、中継を渡さない
    let dir = repo("gemini-env");
    assert!(!gemini_env_files_clean(&dir), "git が無視する .env（作業用のコピーには写らないので、作業者が作ったもの）");
    fs::remove_file(dir.join(".env")).unwrap();
    assert!(gemini_env_files_clean(&dir));
    fs::create_dir_all(dir.join(".gemini")).unwrap();
    fs::write(dir.join(".gemini").join(".env"), "X=1").unwrap();
    assert!(!gemini_env_files_clean(&dir), "追っていない .gemini/.env");
    fs::remove_dir_all(dir.join(".gemini")).unwrap();
    // リポジトリが追っている .env は、そのままなら、ほかの設定と同じく読ませる。変えたら、読ませない
    fs::write(dir.join(".env"), "PUBLIC=1").unwrap();
    git(&dir, &["add", "-f", ".env"]).unwrap();
    git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "env"]).unwrap();
    assert!(gemini_env_files_clean(&dir));
    fs::write(dir.join(".env"), "PUBLIC=2").unwrap();
    assert!(!gemini_env_files_clean(&dir));
}

/// Gemini CLI が .env を探すしかた（公式の settings.ts の findEnvFile を、そのまま写したもの）：
/// 動かしたフォルダから根まで、各フォルダで（信頼していれば）.gemini/.env、それから .env。無ければ ~/.gemini/.env（信頼していれば）・~/.env
fn gemini_cli_env_file(start: &Path, home: &Path, trusted: bool) -> Option<PathBuf> {
    let mut dir = Some(start.to_path_buf());
    while let Some(d) = dir {
        let gemini = d.join(".gemini").join(".env");
        if trusted && gemini.is_file() {
            return Some(gemini);
        }
        if d.join(".env").is_file() {
            return Some(d.join(".env"));
        }
        dir = d.parent().map(Path::to_path_buf);
    }
    let gemini = home.join(".gemini").join(".env");
    if trusted && gemini.is_file() {
        return Some(gemini);
    }
    Some(home.join(".env")).filter(|p| p.is_file())
}

/// 0.6.10（C・ISSUES 312）：作業用のコピーがホームの下にあっても、Gemini CLI は、ホームの .env に届かない（すぐ上の空の .env で止まる）。
/// 読まれる .env は空なので、ホームの値は、Gemini CLI の子のプロセスに渡らない
#[test]
fn gemini_cli_never_reaches_the_home_env_file() {
    let root = crate::testdir::TestDir::new("multi-ai-chat-test", "gemini-env");
    let home = root.path().join("home");
    let worktree = home.join(".multiaichat-worktrees").join("run-1").join("t1");
    fs::create_dir_all(&worktree).unwrap();
    fs::create_dir_all(home.join(".gemini")).unwrap();
    fs::write(home.join(".env"), "HOME_SECRET=from-home\n").unwrap();
    fs::write(home.join(".gemini").join(".env"), "HOME_SECRET=from-gemini-home\n").unwrap();
    // 置く前：上へ探すと、ホームの .env に届く（これを防ぐ）
    assert_eq!(gemini_cli_env_file(&worktree, &home, true), Some(home.join(".gemini").join(".env")));
    assert_eq!(gemini_cli_env_file(&worktree, &home, false), Some(home.join(".env")));
    let stop = gemini_env_stop(&worktree).unwrap();
    assert_eq!(stop, home.join(".multiaichat-worktrees").join("run-1").join(".env"));
    for trusted in [true, false] {
        let found = gemini_cli_env_file(&worktree, &home, trusted).unwrap();
        assert_eq!(found, stop);
        assert!(!fs::read_to_string(&found).unwrap().contains("HOME_SECRET"));
    }
    // 2回目も同じ（空のまま）。中身が入っていたら、空に戻す
    assert_eq!(gemini_env_stop(&worktree).unwrap(), stop);
    fs::write(&stop, "X=1").unwrap();
    gemini_env_stop(&worktree).unwrap();
    assert_eq!(fs::read(&stop).unwrap(), b"");
    // リポジトリが追っている .env は、作業用のコピーの中なので、先に見つかる（ふだんの Gemini CLI と同じ）
    fs::write(worktree.join(".env"), "PUBLIC=1").unwrap();
    assert_eq!(gemini_cli_env_file(&worktree, &home, true), Some(worktree.join(".env")));
    // 止められない形（フォルダ・.gemini がある）なら、動かさない
    let other = home.join(".multiaichat-worktrees").join("run-2").join("t1");
    fs::create_dir_all(other.parent().unwrap().join(".env")).unwrap();
    assert_eq!(gemini_env_stop(&other).unwrap_err(), ERR_GEMINI_ENV);
    let third = home.join(".multiaichat-worktrees").join("run-3").join("t1");
    fs::create_dir_all(third.parent().unwrap().join(".gemini")).unwrap();
    assert_eq!(gemini_env_stop(&third).unwrap_err(), ERR_GEMINI_ENV);
}

fn fake_agent(dir: &Path) -> Option<AgentInfo> {
    let script = dir.join("fake-agent.js");
    fs::write(&script, FAKE_AGENT).unwrap();
    Some(AgentInfo { kind: AgentKind::Codex, program: node()?.to_string_lossy().into_owned(), prefix: vec![script.to_string_lossy().into_owned()], version: "fake".into(), isolated: true })
}

fn request(run: &str, task: &str, prompt: &str, depends_on: &[&str]) -> AgentRequest {
    AgentRequest {
        run_id: run.into(),
        task_id: task.into(),
        agent: AgentKind::Codex,
        prompt: prompt.into(),
        resume: None,
        depends_on: strings(depends_on),
        time_limit_sec: None,
        max_turns: None,
        budget_usd: None,
        base: None,
        api_key_auth: false,
        subagents: None,
        app_google_key: None,
        agy_login: false,
        model: None,
        app_key: None,
        images: false,
        files: Vec::new(),
        file_sources: Vec::new(),
        notes: None,
        shots: Vec::new(),
        shot_sources: Vec::new(),
        access: AccessRequest::default(),
        mcp_ticket: None,
        workspace_env: Vec::new(),
    }
}

thread_local! {
    /// テストのあいだだけ使う、認証の読み方（環境変数の代わりと、ホームの代わり）
    static AUTH_OVERRIDE: std::cell::RefCell<Option<Vec<(String, String)>>> = const { std::cell::RefCell::new(None) };
}

/// run_agent が、認証を決めるときに使う（テストのビルドだけ）
pub(super) fn auth_override() -> Option<AuthSource> {
    AUTH_OVERRIDE.with(|o| o.borrow().clone()).map(auth_source)
}

fn auth_source(env: Vec<(String, String)>) -> AuthSource {
    AuthSource { env: Box::new(move |name| env.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone())) }
}

/// このスレッドのテストのあいだ、環境変数を、決まったものにする
fn set_auth(env: &[(&str, &str)]) {
    AUTH_OVERRIDE.with(|o| *o.borrow_mut() = Some(env.iter().map(|(n, v)| (n.to_string(), v.to_string())).collect()));
}

fn run(data: &Path, workspace: &Path, agent: &AgentInfo, request: &AgentRequest, running: &Running) -> AgentOutcome {
    run_agent(data, workspace, agent, request, &consented(WorkspaceCommands::default()), Limits::default(), running, |_| {}).unwrap()
}

#[test]
fn an_agent_works_in_its_own_worktree_and_the_users_folder_is_left_alone() {
    let data = temp("agents-run-data");
    let workspace = repo("agents-run-repo");
    let Some(agent) = fake_agent(&data) else { return };
    // ユーザーの作業中の変更（コミットしていない）
    fs::write(workspace.join("README.md"), "# project\nwork in progress\n").unwrap();
    let head = git(&workspace, &["rev-parse", "HEAD"]).unwrap();
    let running = Running::default();
    let commands = consented(WorkspaceCommands { setup: Some("node --version".into()), test: Some("node --version".into()), ..Default::default() });

    // このアプリを起動した環境に API キーがあっても、エージェントには渡らない
    std::env::set_var("OPENAI_API_KEY", "sk-should-not-reach-the-agent-000000");
    let mut lines = Vec::new();
    let outcome = run_agent(&data, &workspace, &agent, &request("run1", "t1", "feature.txt|hello from the agent", &[]), &commands, Limits::default(), &running, |l| lines.push(l.to_string())).unwrap();
    std::env::remove_var("OPENAI_API_KEY");

    assert_eq!(outcome.process.exit_code, Some(0));
    assert!(!outcome.process.timed_out && !outcome.process.stopped);
    assert_eq!(outcome.branch, "maic/run1/t1");
    assert_eq!(outcome.diff.files, vec!["feature.txt"]);
    assert_eq!((outcome.diff.additions, outcome.diff.deletions), (1, 0));
    assert!(outcome.diff.diff.contains("+hello from the agent"));
    // 途中経過は1行ずつ届き、秘密らしき文字列は伏せてある。標準エラー出力も取ってある
    assert_eq!(lines.len(), 2);
    assert!(lines[0].contains("fake-session-1") && lines[0].contains(r#""leaked":null"#), "{}", lines[0]);
    assert!(lines[1].contains("key=***") && !lines[1].contains("ABCDEFGHIJ"), "{}", lines[1]);
    assert!(outcome.process.stderr.contains("note on stderr"));
    // 決まった引数で起動している（指示の文章は、引数に入っていない）。0.6.0：作業場所の設定を読ませるのが既定（利用者の設定も読む）
    assert!(lines[0].contains(r#""args":["exec","--json","--sandbox","workspace-write","-c","approval_policy=\"never\"","-c","features.apps=false","-c","features.plugins=false","-c","features.remote_plugin=false","-c","features.computer_use=false","-c","features.browser_use=false","-c","features.browser_use_external=false","-c","features.in_app_browser=false","-c","web_search=\"disabled\"","-c","features.image_generation=false","-C""#), "{}", lines[0]);
    assert!(!lines[0].contains("hello from the agent"));
    // 全部の出力は、手元の記録に残る（伏せたあとのもの）
    let log = fs::read_to_string(log_file(&data, "run1", "t1")).unwrap();
    assert!(log.contains("fake-session-1") && !log.contains("ABCDEFGHIJ"));
    // テストのコマンドは、エージェントが終わったあと、作業用のコピーで動く
    let test = outcome.test.unwrap();
    assert!(test.passed, "{test:?}");
    assert!(test.output.starts_with('v'));
    // 準備のコマンドは、作業用のコピーを新しく作ったときに動く
    assert!(outcome.setup.is_some_and(|s| s.passed));
    // 差分と全部の出力は、あとから読める。場所をずらす名前では、読めない
    assert!(read_view(&data, "run1", "t1", "diff").unwrap().contains("+hello from the agent"));
    assert!(read_view(&data, "run1", "t1", "log").unwrap().contains("fake-session-1"));
    assert_eq!(read_view(&data, "run1", "nothing", "log").unwrap(), "");
    assert_eq!(read_view(&data, "..", "t1", "log").unwrap_err(), ERR_BAD_ID);
    assert_eq!(read_view(&data, "run1", "t1", "../../agents.json").unwrap_err(), ERR_BAD_ID);

    // ユーザーのフォルダ：いまのブランチも、コミットしていない変更も、そのまま。エージェントの成果は入っていない
    assert_eq!(git(&workspace, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(git(&workspace, &["branch", "--show-current"]).unwrap().trim(), "main");
    assert_eq!(fs::read_to_string(workspace.join("README.md")).unwrap(), "# project\nwork in progress\n");
    assert!(!workspace.join("feature.txt").exists());
    // 作業用のコピー：無視されているファイル（.env）は写っていない。コミットしていない変更も写っていない
    let tree = worktree_dir(&data, "run1", "t1");
    assert!(tree.join("feature.txt").exists() && !tree.join(".env").exists());
    assert_eq!(fs::read_to_string(tree.join("README.md")).unwrap().replace("\r\n", "\n"), "# project\n");
    assert_eq!(running.count(), 0);

    // 依存する作業は、先の作業のブランチから続ける
    let second = run(&data, &workspace, &agent, &request("run1", "t2", "second.txt|built on t1", &["t1"]), &running);
    assert!(worktree_dir(&data, "run1", "t2").join("feature.txt").exists());
    assert_eq!(second.diff.files, vec!["second.txt"]);
    assert!(second.test.is_none());

    // 同じ作業をもう一度頼む（差し戻し）と、同じ作業用のコピーで続ける
    let again = run_agent(&data, &workspace, &agent, &request("run1", "t1", "feature.txt|fixed", &[]), &commands, Limits::default(), &running, |_| {}).unwrap();
    assert!(again.diff.diff.contains("+fixed") && !again.diff.diff.contains("+hello from the agent"));
    assert!(again.setup.is_none());
    // 失敗して終わったとき（終了コードが 0 でない）も、そこまでの変更と差分は残る
    let failed = run(&data, &workspace, &agent, &request("run1", "t3", "broken.txt|FAIL", &[]), &running);
    assert_eq!(failed.process.exit_code, Some(3));
    assert_eq!(failed.diff.files, vec!["broken.txt"]);

    // ---- 取り込む ----
    // 作業中の変更が残っていたら、取り込まない（理由と、そのファイルを返す）
    let dirty = integrate(&data, &workspace, "run1", &strings(&["t1", "t2"])).unwrap();
    assert_eq!((dirty.ok, dirty.reason.as_deref()), (false, Some("dirty")));
    assert_eq!(dirty.files, vec!["README.md"]);
    assert_eq!(git(&workspace, &["rev-parse", "HEAD"]).unwrap(), head);
    // 作業中の変更を片付けたら、取り込める
    git(&workspace, &["checkout", "--", "README.md"]).unwrap();
    let merged = integrate(&data, &workspace, "run1", &strings(&["t1", "t2"])).unwrap();
    assert!(merged.ok, "{merged:?}");
    assert_eq!(fs::read_to_string(workspace.join("feature.txt")).unwrap().replace("\r\n", "\n"), "fixed\n");
    assert!(workspace.join("second.txt").exists());
    assert_eq!(git(&workspace, &["branch", "--show-current"]).unwrap().trim(), "main");
    assert!(git(&workspace, &["status", "--porcelain"]).unwrap().trim().is_empty());
    // 取り込んだ作業のブランチと作業用のコピーは、片付く。取り込まなかった作業（失敗した t3）は、残る
    let left = git(&workspace, &["branch", "--list", "maic/*"]).unwrap();
    assert!(!left.contains("maic/run1/t1") && !left.contains("maic/run1/t2") && left.contains("maic/run1/t3"), "{left}");
    assert!(!worktree_dir(&data, "run1", "t1").exists() && worktree_dir(&data, "run1", "t3").exists());

    // 1つの作業だけを片付ける：「残す」は、途中までの変更をブランチに記録して、作業用のコピーだけ消す。「捨てる」は、ブランチも消す
    fs::write(worktree_dir(&data, "run1", "t3").join("half-done.txt"), "work in progress\n").unwrap();
    cleanup_task(&data, &workspace, "run1", "t3", false).unwrap();
    assert!(!worktree_dir(&data, "run1", "t3").exists());
    assert!(git(&workspace, &["show", "--stat", "--format=", "maic/run1/t3"]).unwrap().contains("half-done.txt"));
    cleanup_task(&data, &workspace, "run1", "t3", true).unwrap();
    assert!(git(&workspace, &["branch", "--list", "maic/run1/t3"]).unwrap().trim().is_empty());
    assert_eq!(cleanup_task(&data, &workspace, "run1", "../x", true).unwrap_err(), ERR_BAD_ID);

    // ---- 捨てる ----
    cleanup_run(&data, &workspace, "run1", true).unwrap();
    assert!(!data.join("worktrees").join("run1").exists());
    assert!(git(&workspace, &["branch", "--list", "maic/*"]).unwrap().trim().is_empty());
    // 取り込んだ成果は、ユーザーのブランチに残っている
    assert!(workspace.join("second.txt").exists());
}

#[test]
fn conflicting_work_is_reported_and_nothing_is_merged() {
    let data = temp("agents-conflict-data");
    let workspace = repo("agents-conflict-repo");
    let Some(agent) = fake_agent(&data) else { return };
    let running = Running::default();
    // 依存のない2つの作業が、同じファイルを別々に書き換えた
    run(&data, &workspace, &agent, &request("run2", "a", "shared.txt|version A", &[]), &running);
    run(&data, &workspace, &agent, &request("run2", "b", "shared.txt|version B", &[]), &running);
    let head = git(&workspace, &["rev-parse", "HEAD"]).unwrap();
    let outcome = integrate(&data, &workspace, "run2", &strings(&["a", "b"])).unwrap();
    assert_eq!((outcome.ok, outcome.reason.as_deref(), outcome.task.as_deref()), (false, Some("conflict"), Some("b")));
    assert_eq!(outcome.files, vec!["shared.txt"]);
    // ユーザーのフォルダは、何も変わっていない（途中まで取り込んだ状態にもなっていない）
    assert_eq!(git(&workspace, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(fs::read_to_string(workspace.join("shared.txt")).unwrap().replace("\r\n", "\n"), "original\n");
    assert!(git(&workspace, &["status", "--porcelain"]).unwrap().trim().is_empty());
    // 「ブランチのまま残す」：作業用のコピーは片付け、ブランチは残す
    cleanup_run(&data, &workspace, "run2", false).unwrap();
    assert!(!data.join("worktrees").join("run2").exists());
    let branches = git(&workspace, &["branch", "--list", "maic/run2/*"]).unwrap();
    assert!(branches.contains("maic/run2/a") && branches.contains("maic/run2/b") && !branches.contains("_integrate"), "{branches}");
    // git のリポジトリでない作業場所では、始められない。実行IDやタスクIDに、場所をずらす文字は使えない
    let plain = temp("agents-plain");
    if !crate::workspace::is_git_repo(&plain) {
        assert_eq!(prepare_worktree(&data, &plain, "run3", "a", &[], None).unwrap_err(), ERR_NOT_GIT);
    }
    // 0.6.13：git のリポジトリでも、コミットが1つも無いと、分かりやすい知らせで止める（git の英語のエラーにしない）
    let empty = temp("agents-empty-repo");
    git(&empty, &["init", "-q", "-b", "main"]).unwrap();
    assert_eq!(prepare_worktree(&data, &empty, "run4", "a", &[], None).unwrap_err(), ERR_NO_COMMITS);
    assert!(!data.join("worktrees").join("run4").join("a").exists());
    assert_eq!(prepare_worktree(&data, &workspace, "../x", "a", &[], None).unwrap_err(), ERR_BAD_ID);
    assert_eq!(prepare_worktree(&data, &workspace, "run3", "a/../../b", &[], None).unwrap_err(), ERR_BAD_ID);
    assert_eq!(integrate(&data, &workspace, "run2", &strings(&["..\\x"])).unwrap_err(), ERR_BAD_ID);
    assert_eq!(cleanup_run(&data, &workspace, "..", true).unwrap_err(), ERR_BAD_ID);
}

/// 子プロセスを作って、動き続けるスクリプト：子は、決まった間隔で、ファイルに時刻を書き続ける
const SPAWNER: &str = r#"
const { spawn } = require('child_process');
const file = process.argv[2];
const code = 'setInterval(() => require("fs").writeFileSync(' + JSON.stringify(file) + ', String(Date.now())), 50)';
spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
console.log('started');
setInterval(() => {}, 1000);
"#;

fn heartbeat_stops(file: &Path) -> bool {
    std::thread::sleep(Duration::from_millis(300));
    let before = fs::read_to_string(file).unwrap_or_default();
    std::thread::sleep(Duration::from_millis(600));
    fs::read_to_string(file).unwrap_or_default() == before
}

fn wait_for(file: &Path) -> bool {
    for _ in 0..200 {
        if file.exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[test]
fn stopping_kills_the_whole_process_tree() {
    let dir = temp("agents-stop");
    let Some(node) = node() else { return };
    let script = dir.join("spawner.js");
    fs::write(&script, SPAWNER).unwrap();
    let beat = dir.join("beat.txt");
    let running = Arc::new(Running::default());
    let task = running.start("run9", "t1");
    let (r2, d2, args) = (running.clone(), dir.clone(), vec![script.to_string_lossy().into_owned(), beat.to_string_lossy().into_owned()]);
    let worker = std::thread::spawn(move || {
        let outcome = run_process(&node, &args, &d2, None, Duration::from_secs(60), &task, &[], |_| {});
        r2.finish("run9", "t1");
        outcome
    });
    assert!(wait_for(&beat), "子の子が動き出さなかった");
    running.stop_run("run9");
    let outcome = worker.join().unwrap().unwrap();
    assert!(outcome.stopped && !outcome.timed_out);
    // 止めたあと、子の子も残っていない（ファイルが、もう書き換わらない）
    assert!(heartbeat_stops(&beat), "子の子が残っている");
    assert_eq!(running.count(), 0);
}

#[test]
fn processes_left_over_from_a_crash_are_found_and_stopped_on_the_next_start() {
    let data = temp("agents-leftover");
    let Some(node) = node() else { return };
    let script = data.join("spawner.js");
    fs::write(&script, SPAWNER).unwrap();
    let beat = data.join("beat.txt");
    // アプリが落ちたあとに残ったプロセスを真似る：止める手がかり（ジョブ）を持たずに起動して、控えだけを残す
    let mut command = Command::new(&node);
    command.arg(&script).arg(&beat).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // 本物と同じように起動する（Unix：新しいプロセスグループ。Windows：窓を出さない）。止める手がかりは、持たない
    proctree::prepare(&mut command);
    let mut child = command.spawn().unwrap();
    assert!(wait_for(&beat), "子の子が動き出さなかった");
    let mut entries = HashMap::new();
    entries.insert("run7/t1".to_string(), Leftover { pid: child.id(), program: node.to_string_lossy().into_owned(), wsl: None });
    // プロセスID は同じでも、プログラムが違う控えは、止めない（プロセスID の使い回しで、別のプログラムを止めないため）
    entries.insert("run7/t2".to_string(), Leftover { pid: std::process::id(), program: "C:/somewhere/else/agent.exe".into(), wsl: None });
    fs::write(data.join(RUNNING_FILE), serde_json::to_vec(&entries).unwrap()).unwrap();

    assert_eq!(sweep_leftovers(&data), 1);
    let _ = child.wait();
    assert!(heartbeat_stops(&beat), "子の子が残っている");
    // 控えは、片付く。もう一度呼んでも、何もしない
    assert!(!data.join(RUNNING_FILE).exists());
    assert_eq!(sweep_leftovers(&data), 0);

    // 動いているあいだは、控えがあり、終わると消える
    let running = Running::new(&data);
    let workspace = repo("agents-leftover-repo");
    let Some(agent) = fake_agent(&data) else { return };
    let mut seen = false;
    run_agent(&data, &workspace, &agent, &request("run7", "t9", "a.txt|a", &[]), &consented(WorkspaceCommands::default()), Limits::default(), &running, |_| {
        seen = fs::read_to_string(data.join(RUNNING_FILE)).is_ok_and(|text| text.contains("run7/t9"));
    })
    .unwrap();
    assert!(seen, "動いているあいだの控えが無い");
    assert_eq!(fs::read_to_string(data.join(RUNNING_FILE)).unwrap(), "{}");
}

#[test]
fn the_time_limit_stops_the_agent_and_its_children() {
    let dir = temp("agents-timeout");
    let Some(node) = node() else { return };
    let script = dir.join("spawner.js");
    fs::write(&script, SPAWNER).unwrap();
    let beat = dir.join("beat.txt");
    let running = Running::default();
    let task = running.start("run8", "t1");
    let args = vec![script.to_string_lossy().into_owned(), beat.to_string_lossy().into_owned()];
    let started = Instant::now();
    let mut lines = Vec::new();
    let outcome = run_process(&node, &args, &dir, None, Duration::from_millis(2500), &task, &[], |l| lines.push(l.to_string())).unwrap();
    assert!(outcome.timed_out && !outcome.stopped);
    assert!(started.elapsed() < Duration::from_secs(30));
    assert_eq!(lines, vec!["started"]);
    assert!(wait_for(&beat), "子の子が動き出さなかった");
    assert!(heartbeat_stops(&beat), "子の子が残っている");
}

/// 本物の Claude Code での動作確認（自動テストでは動かさない。手で1回だけ動かす）。
/// 使い方： node scripts/with-cargo.mjs cargo test real_claude_code -- --ignored --nocapture
/// テスト用の小さなリポジトリを一時フォルダに作り、登録・起動・途中経過・差分までを、アプリと同じ道筋で通す。
/// Claude Code にログインしてあることが前提（費用が、少しかかる）。
#[test]
#[ignore]
fn real_claude_code_once() {
    let data = temp("agents-real-data");
    let workspace = repo("agents-real-repo");
    let Some(agent) = discover().into_iter().find(|a| a.kind == AgentKind::Claude) else {
        println!("Claude Code が見つかりませんでした（探した場所：{:?}）", search_dirs());
        return;
    };
    println!("見つけた Claude Code：{} （{}） 隔離できる＝{}", agent.program, agent.version, agent.isolated);
    let request = AgentRequest {
        agent: AgentKind::Claude,
        max_turns: Some(5),
        time_limit_sec: Some(180),
        ..request("real1", "t1", "このフォルダに hello.txt を作り、中身を hello の1語だけにしてください。終わったら、1文で報告してください。", &[])
    };
    let running = Running::default();
    let outcome = run_agent(&data, &workspace, &agent, &request, &consented(WorkspaceCommands::default()), request.limits(), &running, |line| println!("  {line}"));
    match outcome {
        Ok(outcome) => {
            println!("終了コード：{:?} 時間切れ：{} 変わったファイル：{:?}", outcome.process.exit_code, outcome.process.timed_out, outcome.diff.files);
            println!("標準エラー出力：{}", outcome.process.stderr);
            println!(
                "差分：
{}",
                outcome.diff.diff
            );
        }
        Err(e) => println!("起動できませんでした：{e}"),
    }
    // ユーザーのフォルダ（テスト用のリポジトリ）には、触れていない
    assert!(!workspace.join("hello.txt").exists());
    let _ = cleanup_run(&data, &workspace, "real1", true);
}

#[test]
fn work_can_start_from_a_given_commit_so_two_runs_can_be_compared() {
    let data = temp("agents-base-data");
    let workspace = repo("agents-base-repo");
    let first = git(&workspace, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    // ユーザーが、あとからコミットを足した
    fs::write(workspace.join("later.txt"), "later\n").unwrap();
    git(&workspace, &["add", "-A"]).unwrap();
    git(&workspace, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "later"]).unwrap();
    // 始めるコミットを指定すると、そこから始まる（あとのコミットは、入っていない）
    let dir = prepare_worktree(&data, &workspace, "run8", "a", &[], Some(&first)).unwrap();
    assert!(!dir.join("later.txt").exists());
    assert_eq!(git(&dir, &["rev-parse", "HEAD"]).unwrap().trim(), first);
    // 指定が無ければ、いまのコミットから
    let dir = prepare_worktree(&data, &workspace, "run8", "b", &[], None).unwrap();
    assert!(dir.join("later.txt").exists());
    // コミットの番号の形でないもの、この作業場所に無いコミットは、断る
    for bad in ["HEAD", "main", "--upload-pack=x", "abc", &"0".repeat(39)] {
        assert_eq!(prepare_worktree(&data, &workspace, "run8", "c", &[], Some(bad)).unwrap_err(), ERR_BAD_ID, "{bad}");
    }
    assert_eq!(prepare_worktree(&data, &workspace, "run8", "c", &[], Some(&"0".repeat(40))).unwrap_err(), ERR_BAD_ID);
    cleanup_run(&data, &workspace, "run8", true).unwrap();
}

#[test]
fn inside_wsl_the_settings_go_in_a_file_and_no_argument_contains_symbols() {
    let allowed = strings(&["npm test"]);
    let policy = Policy {
        allowed: &allowed,
        network: false,
        sandbox: true,
        settings_file: Some("/home/u/w/t1.settings.json"),
        subagents: None,
        images: true,
        model: None,
        mcp_url: None,
        project: false,
        own_mcp: false,
        own_mcp_off: &[],
        agy_login: false,
    };
    let args = build_args(AgentKind::Claude, Limits::default(), policy, Some("abc-123"), Path::new("/home/u/w/t1")).unwrap();
    let at = args.iter().position(|a| a == "--settings").unwrap();
    assert_eq!(args[at + 1], "/home/u/w/t1.settings.json");
    // 使ってよいコマンドは、引数には入らない（設定のファイルに書く）。記号や空白を含む引数は、1つも無い
    assert!(!args.iter().any(|a| a == "--allowedTools"));
    assert!(args.iter().all(|a| a.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c))), "{args:?}");
    assert!(!args.iter().any(|a| a.contains("dangerously")));
    let settings: serde_json::Value = serde_json::from_str(&claude_settings(true, Some(&allowed), false)).unwrap();
    assert_eq!(settings["permissions"]["allow"], serde_json::json!(["Bash(npm test)", "Bash(npm test *)"]));
    assert_eq!(settings["sandbox"]["enabled"], true);
    assert_eq!(settings["sandbox"]["failIfUnavailable"], true);
    assert_eq!(settings["sandbox"]["allowUnsandboxedCommands"], false);
}

#[test]
fn the_wsl_choice_is_checked_like_other_workspace_rules() {
    let ok = WorkspaceCommands { wsl: Some(" Ubuntu-24.04 ".into()), ..Default::default() }.checked().unwrap();
    assert_eq!(ok.wsl.as_deref(), Some("Ubuntu-24.04"));
    assert_eq!(WorkspaceCommands { wsl: Some("  ".into()), ..Default::default() }.checked().unwrap().wsl, None);
    for bad in ["Ubuntu; rm -rf /", "-d", "a b"] {
        assert_eq!(WorkspaceCommands { wsl: Some(bad.into()), ..Default::default() }.checked().unwrap_err(), ERR_BAD_COMMAND, "{bad}");
    }
    // 前に保存した決まり（wsl の項目が無い）も、そのまま読める
    let old: WorkspaceCommands = serde_json::from_str(r#"{"test":"npm test","allowed":[],"network":false,"consent":[]}"#).unwrap();
    assert_eq!(old.wsl, None);
}

/// WSL の中の作業用のコピーの、一連の流れ（WSL2 と、その中の git が要る。自動テストでは動かさない）。
/// 使い方： node scripts/with-cargo.mjs cargo test wsl_worktree_flow -- --ignored --nocapture
/// 本物の Claude Code は呼ばない。小さなシェルスクリプトを、エージェントの代わりに動かす。
#[test]
#[ignore]
fn wsl_worktree_flow() {
    let Some(distro) = wsl::distros().into_iter().find(|d| d.version == 2 && d.default) else {
        println!("WSL2 が見つかりませんでした");
        return;
    };
    let (status, _) = wsl::probe(&distro);
    println!("WSL の状態：{status:?}");
    assert!(status.git, "WSL の中に git が要ります");
    let home = wsl::run(&distro.name, None, &["printenv", "HOME"]).unwrap().1.trim().to_string();
    let session = wsl::Session { distro: distro.name.clone(), home: home.clone(), claude: "/bin/sh".into(), path_env: "/usr/local/bin:/usr/bin:/bin".into() };
    let data = temp("agents-wsl-data");
    let workspace = repo("agents-wsl-repo");
    let run_id = format!("wsltest{}", std::process::id());

    // 作業用のコピーは、WSL の中にできる。無視されたファイル（.env）は、写らない
    let mark = prepare_worktree_wsl(&data, &workspace, &session, &run_id, "t1", &[], None).unwrap();
    assert!(mark.dir.starts_with(&format!("{home}/.local/share/")), "{}", mark.dir);
    assert_eq!(wsl::run(&distro.name, None, &["test", "-f", &format!("{}/README.md", mark.dir)]).unwrap().0, 0);
    assert_ne!(wsl::run(&distro.name, None, &["test", "-f", &format!("{}/.env", mark.dir)]).unwrap().0, 0);
    assert_eq!(wsl_mark(&data, &run_id, "t1"), Some(mark.clone()));

    // 疑似エージェント：ファイルを書いて、途中経過を出す。記号を含む設定は、ファイルで渡る
    let script = format!("{}.agent.sh", mark.dir);
    wsl::write_file(&session, &script, "echo started\necho \"hello from wsl\" > feature.txt\ncat \"$1\"\necho\nsleep \"$2\"\necho finished\n").unwrap();
    let settings = format!("{}.settings.json", mark.dir);
    wsl::write_file(&session, &settings, &claude_settings(true, Some(&strings(&["npm test"])), false)).unwrap();
    let running = Running::default();
    let task = running.start(&run_id, "t1");
    let tag = wsl::new_tag();
    *task.wsl.lock().unwrap() = Some((distro.name.clone(), tag.clone()));
    let (program, args) = wsl_launch(&mark, Duration::from_secs(120), &tag, "/bin/sh", &strings(&[&script, &settings, "0"]));
    let mut lines = Vec::new();
    let outcome = run_process(&program, &args, &std::env::temp_dir(), None, Duration::from_secs(60), &task, &[], |l| lines.push(l.to_string())).unwrap();
    running.finish(&run_id, "t1");
    println!("出力：{lines:?} 標準エラー出力：{}", outcome.stderr);
    assert_eq!(outcome.exit_code, Some(0));
    assert_eq!(lines.first().map(String::as_str), Some("started"));
    assert!(lines.iter().any(|l| l.contains("Bash(npm test *)")), "設定のファイルが、そのまま渡っていること");
    assert_eq!(lines.last().map(String::as_str), Some("finished"));

    // 変更をコミットして、差分を取る。ユーザーのフォルダには、触れていない
    commit_task(&data, &run_id, "t1", "maic: t1").unwrap();
    let diff = diff_worktree(&data, &run_id, "t1").unwrap();
    assert_eq!(diff.files, vec!["feature.txt"]);
    assert!(diff.diff.contains("+hello from wsl"));
    assert!(!workspace.join("feature.txt").exists());
    // テストのコマンドも、WSL の中で動く
    let test = run_command_at("git --version", &Spot::Wsl(mark.clone()), Duration::from_secs(60), &running, &run_id, "t1");
    assert!(test.passed && test.output.contains("git version"), "{test:?}");

    // 止めると、Linux の側のプロセスも止まる
    let task = running.start(&run_id, "t1");
    let tag = wsl::new_tag();
    *task.wsl.lock().unwrap() = Some((distro.name.clone(), tag.clone()));
    let (program, args) = wsl_launch(&mark, Duration::from_secs(600), &tag, "/bin/sh", &strings(&[&script, &settings, "300"]));
    let stopper = {
        let task = task.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            task.kill();
        })
    };
    let started = Instant::now();
    let outcome = run_process(&program, &args, &std::env::temp_dir(), None, Duration::from_secs(600), &task, &[], |_| {}).unwrap();
    stopper.join().unwrap();
    running.finish(&run_id, "t1");
    assert!(outcome.stopped && started.elapsed() < Duration::from_secs(30));
    std::thread::sleep(Duration::from_secs(1));
    let pattern = format!("\\.{tag}s ");
    assert_ne!(wsl::run(&distro.name, None, &["pgrep", "-f", &pattern]).unwrap().0, 0, "Linux の側に、プロセスが残っていないこと");
    assert_ne!(wsl::run(&distro.name, None, &["pgrep", "-f", "sleep 300"]).unwrap().0, 0, "子のプロセスも、残っていないこと");

    // 取り込みは、ふだんと同じ（Windows の側の git で行う）。取り込んだら、WSL の中のコピーも片付く
    let merged = integrate(&data, &workspace, &run_id, &strings(&["t1"])).unwrap();
    assert!(merged.ok, "{merged:?}");
    assert_eq!(fs::read_to_string(workspace.join("feature.txt")).unwrap().trim(), "hello from wsl");
    assert_ne!(wsl::run(&distro.name, None, &["test", "-e", &mark.dir]).unwrap().0, 0);
    assert_eq!(wsl_mark(&data, &run_id, "t1"), None);
    assert!(git(&workspace, &["worktree", "list"]).unwrap().lines().count() == 1);

    // 「捨てる」も、WSL の中のコピーとブランチを片付ける
    let mark = prepare_worktree_wsl(&data, &workspace, &session, &run_id, "t2", &[], None).unwrap();
    cleanup_run(&data, &workspace, &run_id, true).unwrap();
    assert_ne!(wsl::run(&distro.name, None, &["test", "-e", &mark.dir]).unwrap().0, 0);
    assert!(git(&workspace, &["branch", "--list", "maic/*"]).unwrap().trim().is_empty());
    wsl::remove_under_root(&session, &format!("{}/{run_id}", wsl::worktree_root(&session)));
}

#[test]
fn antigravity_cli_is_started_headless_with_edits_only_and_never_skips_confirmation() {
    let limits = Limits { time: Duration::from_secs(600), turns: 10, budget_usd: Some(1.0) };
    let dir = Path::new("/work/tree");
    let args = build_args(AgentKind::Antigravity, limits, policy(&strings(&["npm test"])), None, dir).unwrap();
    // 途中経過は1行ずつの JSON。許すのは、ファイルの書き換えだけ（既定の「auto」には、しない）。囲いを頼み、時間の上限を伝える
    // API キーで動かす設定は、その回だけの設定として渡す（利用者の設定ファイルには、触れない）
    assert_eq!(args[..5], strings(&["--output-format", "stream-json", "--mode", "accept-edits", "--settings"]));
    assert_eq!(args[6..], strings(&["--sandbox", "--print-timeout", "630s"]));
    assert_eq!(serde_json::from_str::<serde_json::Value>(AGY_KEY_SETTINGS).unwrap(), serde_json::json!({ "modelProvider": "gemini" }));
    // その回だけの設定：API キーで動かす・確認は「たずねる」（飛ばさない）・作業フォルダの外は触らせない・使ってよいコマンドだけ許す
    let settings: serde_json::Value = serde_json::from_str(&args[5]).unwrap();
    assert_eq!(
        settings,
        serde_json::json!({
            "modelProvider": "gemini",
            "toolPermission": "request-review",
            "allowNonWorkspaceAccess": false,
            "permissions": { "allow": ["command(npm test)", "command(npm test *)"] },
        })
    );
    // 使ってよいコマンドが無ければ、許す決まりも付けない
    let bare = build_args(AgentKind::Antigravity, limits, policy(&[]), None, dir).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&bare[5]).unwrap(), serde_json::json!({ "modelProvider": "gemini", "toolPermission": "request-review", "allowNonWorkspaceAccess": false }));
    // 0.6.29：契約のログインで動かす設定なら、API キーの指定は付けず、契約の上限のあとに有料の AI クレジットを使わない。
    // 確認の扱い・作業フォルダの外・使ってよいコマンド・囲いは、同じ
    let login = build_args(AgentKind::Antigravity, limits, Policy { agy_login: true, ..policy(&strings(&["npm test"])) }, None, dir).unwrap();
    assert_eq!(login[..5], args[..5]);
    assert_eq!(login[6..], args[6..]);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&login[5]).unwrap(),
        serde_json::json!({
            "useG1Credits": false,
            "toolPermission": "request-review",
            "allowNonWorkspaceAccess": false,
            "permissions": { "allow": ["command(npm test)", "command(npm test *)"] },
        })
    );
    // ほかのエージェントでは、使わない（Gemini CLI は、いつも API キー）
    let gemini = |login: bool| build_args(AgentKind::Gemini, limits, Policy { agy_login: login, ..policy(&[]) }, None, dir).unwrap();
    assert_eq!(gemini(true), gemini(false));
    // 続きは、会話の ID で頼む
    let resumed = build_args(AgentKind::Antigravity, limits, policy(&[]), Some("conv-123"), dir).unwrap();
    assert_eq!(&resumed[resumed.len() - 2..], strings(&["--conversation", "conv-123"]));
    assert!(build_args(AgentKind::Antigravity, limits, policy(&[]), Some("x --dangerously-skip-permissions"), dir).is_err());
    // 指示の文章は、引数（-p）で渡す。標準入力は使わない
    assert!(!prompt_on_stdin(AgentKind::Antigravity) && !prompt_on_stdin(AgentKind::Gemini));
    assert!(prompt_on_stdin(AgentKind::Claude) && prompt_on_stdin(AgentKind::Codex));
    // 囲いは、使えない環境では黙って効かないので、「隔離できない」として扱い、同意を求める
    assert!(!is_isolated(AgentKind::Antigravity));
    assert_eq!(check_launch(AgentKind::Antigravity, &WorkspaceCommands::default(), false, false).unwrap_err(), ERR_NEEDS_CONSENT);
    assert_eq!(serde_json::to_value(AgentKind::Antigravity).unwrap(), serde_json::json!("antigravity"));
}

#[test]
fn a_run_with_confirmation_switched_off_in_the_users_settings_is_detected() {
    // Antigravity CLI は、最初の行で、許可の扱いを知らせる
    assert!(is_unsafe_mode_line(AgentKind::Antigravity, r#"{"event":"init","cwd":"/w","permission_mode":"always-proceed"}"#));
    assert!(is_unsafe_mode_line(AgentKind::Antigravity, r#"{"event":"init", "permission_mode": "always-proceed"}"#));
    assert!(!is_unsafe_mode_line(AgentKind::Antigravity, r#"{"event":"init","permission_mode":"request-review"}"#));
    assert!(!is_unsafe_mode_line(AgentKind::Antigravity, r#"{"event":"step_update","text_delta":"always-proceed"}"#));
    // ほかのエージェントの出力は、見ない
    assert!(!is_unsafe_mode_line(AgentKind::Claude, r#"{"permission_mode":"always-proceed"}"#));
}

#[test]
fn key_variables_never_reach_an_agent_unless_the_auth_rule_adds_them() {
    let envs = |auth: &[(String, String)]| -> (Vec<String>, Vec<String>) {
        let mut command = Command::new("x");
        prepare_env(&mut command, auth);
        let name = |n: &std::ffi::OsStr| n.to_string_lossy().into_owned();
        let removed = command.get_envs().filter(|(_, value)| value.is_none()).map(|(n, _)| name(n)).collect();
        let set = command.get_envs().filter(|(n, value)| value.is_some() && *n != "PATH").map(|(n, _)| name(n)).collect();
        (removed, set)
    };
    // ふだんは、各社のキーと、認証を切り替える環境変数を、全部外す。足すものは、無い
    let (removed, set) = envs(&[]);
    for name in STRIPPED_ENV {
        assert!(removed.contains(&name.to_string()), "{name}");
    }
    assert!(set.is_empty());
    // Google のツールに渡してよい名前も、ふだんは外す名前の中にある（決まりが足したときだけ、渡る）
    for name in GOOGLE_ENV {
        assert!(STRIPPED_ENV.contains(name), "{name}");
    }
    for name in ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_GCA", "AGY_ADC_AUTH", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_HOME"] {
        assert!(STRIPPED_ENV.contains(&name), "{name}");
    }
    // 認証の決まりが足したものだけが、渡る（ほかは、外したまま）
    let (removed, set) = envs(&[("GEMINI_API_KEY".to_string(), "k".to_string())]);
    assert_eq!(set, vec!["GEMINI_API_KEY"]);
    assert!(!removed.contains(&"GEMINI_API_KEY".to_string()) && removed.contains(&"ANTHROPIC_API_KEY".to_string()) && removed.contains(&"GOOGLE_API_KEY".to_string()));
    // サーバー版が、自分の環境変数から読む秘密（このアプリに登録した API キーと、ライセンスの番号）も、子プロセスには渡さない
    let names = ["MAIC_KEY_OPENAI", "MAIC_KEY_ANTHROPIC", "maic_key_google", "MAIC_LICENSE_KEY", "PATH", "HOME", "MAIC_SERVER_BIN", "MY_MAIC_KEY_X"].map(String::from);
    assert_eq!(server_secret_names(names.into_iter()), ["MAIC_KEY_OPENAI", "MAIC_KEY_ANTHROPIC", "maic_key_google", "MAIC_LICENSE_KEY"].map(String::from).to_vec());
    // Claude Code の中から起動したとき（CLAUDECODE がある）だけ、そのセッションの環境変数を外す。Git Bash の場所は、残す
    let host = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_PID", "CLAUDE_CODE_GIT_BASH_PATH", "PATH"].map(String::from);
    assert_eq!(host_session_names(host.clone().into_iter()), ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_PID"].map(String::from).to_vec());
    assert!(host_session_names(host.into_iter().filter(|n| n != "CLAUDECODE")).is_empty());
    // いまの環境に、その名前があれば、外す名前の中に入っている（無ければ、何も足さない）
    for (name, _) in std::env::vars_os() {
        let name = name.to_string_lossy().into_owned();
        if name.to_ascii_uppercase().starts_with("MAIC_KEY_") {
            assert!(envs(&[]).0.contains(&name), "{name}");
        }
    }
}

#[test]
fn google_agents_only_start_with_an_api_key_and_others_use_keys_only_when_the_server_says_so() {
    let data = temp("agents-auth-data");
    let app_key = Secret::new("app-google-key");
    // 4つ目の引数は、もともと「ホーム」だった場所。いまは、このアプリに登録した Google のキー（使わせる設定のときだけ、Rust 側が渡す）
    let auth = |kind: AgentKind, api_key: bool, env: &[(&str, &str)], app: Option<&Secret>| {
        let env = env.iter().map(|(n, v)| (n.to_string(), v.to_string())).collect();
        agent_auth_env(kind, api_key, app, None, &data, &auth_source(env))
    };
    let names = |env: &[(String, String)]| env.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>();
    let pair = |n: &str, v: &str| (n.to_string(), v.to_string());

    // Claude Code・Codex CLI：ふだんは、キーが環境にあっても、渡さない（利用者が、自分でログインした契約で動く）
    assert!(auth(AgentKind::Claude, false, &[("ANTHROPIC_API_KEY", "a")], None).unwrap().is_empty());
    assert!(auth(AgentKind::Codex, false, &[("CODEX_API_KEY", "c"), ("OPENAI_API_KEY", "o")], None).unwrap().is_empty());
    // サーバーの設定で「API キーで動かす」にしたときだけ、そのエージェントのキー1つを渡す。無ければ、起動の前に断る
    assert_eq!(auth(AgentKind::Claude, true, &[("ANTHROPIC_API_KEY", "a"), ("OPENAI_API_KEY", "o")], None).unwrap(), vec![pair("ANTHROPIC_API_KEY", "a")]);
    assert_eq!(auth(AgentKind::Claude, true, &[("OPENAI_API_KEY", "o")], None).unwrap_err(), "agent_key_required: ANTHROPIC_API_KEY");
    assert_eq!(auth(AgentKind::Codex, true, &[("CODEX_API_KEY", "c"), ("OPENAI_API_KEY", "o")], None).unwrap(), vec![pair("CODEX_API_KEY", "c")]);
    assert_eq!(auth(AgentKind::Codex, true, &[("OPENAI_API_KEY", "o")], None).unwrap(), vec![pair("CODEX_API_KEY", "o")]);
    assert_eq!(auth(AgentKind::Codex, true, &[], None).unwrap_err(), "agent_key_required: CODEX_API_KEY");

    // Antigravity CLI：API キーが要る（「API キーを使う」設定は、起動の引数で渡す。AGY_KEY_SETTINGS）
    assert_eq!(auth(AgentKind::Antigravity, false, &[], None).unwrap_err(), "agent_key_required: GEMINI_API_KEY");
    assert_eq!(auth(AgentKind::Antigravity, false, &[("GEMINI_API_KEY", "g")], None).unwrap(), vec![pair("GEMINI_API_KEY", "g")]);
    // gcloud の認証や、サービスアカウントの鍵では、動かさない（渡さない）
    assert_eq!(auth(AgentKind::Antigravity, false, &[("GOOGLE_APPLICATION_CREDENTIALS", "/x.json"), ("AGY_ADC_AUTH", "true")], None).unwrap_err(), "agent_key_required: GEMINI_API_KEY");
    assert_eq!(auth(AgentKind::Antigravity, true, &[("GEMINI_API_KEY", "g"), ("GOOGLE_API_KEY", "v"), ("AGY_ADC_AUTH", "true")], None).unwrap(), vec![pair("GEMINI_API_KEY", "g")]);
    // このアプリに登録した Google のキー（使わせる設定のとき）：環境変数より先に使う。環境変数が無くても動く
    assert_eq!(auth(AgentKind::Antigravity, false, &[], Some(&app_key)).unwrap(), vec![pair("GEMINI_API_KEY", "app-google-key")]);
    assert_eq!(auth(AgentKind::Antigravity, false, &[("GEMINI_API_KEY", "g")], Some(&app_key)).unwrap(), vec![pair("GEMINI_API_KEY", "app-google-key")]);
    // 空のキーは、無いのと同じ
    assert_eq!(auth(AgentKind::Antigravity, false, &[], Some(&Secret::new(" "))).unwrap_err(), "agent_key_required: GEMINI_API_KEY");
    // ほかの会社のエージェントには、Google のキーを渡さない
    assert!(auth(AgentKind::Claude, false, &[], Some(&app_key)).unwrap().is_empty());
    assert!(auth(AgentKind::Codex, false, &[], Some(&app_key)).unwrap().is_empty());
    assert_eq!(auth(AgentKind::Claude, true, &[("ANTHROPIC_API_KEY", "a")], Some(&app_key)).unwrap(), vec![pair("ANTHROPIC_API_KEY", "a")]);
    // Gemini CLI も、登録したキーを、Google AI Studio のキーとして使う
    let env = auth(AgentKind::Gemini, false, &[("GOOGLE_API_KEY", "v")], Some(&app_key)).unwrap();
    assert_eq!(env[0], pair("GEMINI_API_KEY", "app-google-key"));
    assert!(fs::read_to_string(&env[1].1).unwrap().contains("gemini-api-key"));

    // Gemini CLI：Google AI Studio のキー。認証の種類を、設定で固定する（保存してあるログインがあっても、API キー以外では動かない）
    let env = auth(AgentKind::Gemini, false, &[("GEMINI_API_KEY", "g"), ("GOOGLE_API_KEY", "v"), ("GOOGLE_GENAI_USE_GCA", "true")], None).unwrap();
    assert_eq!(names(&env), vec!["GEMINI_API_KEY", "GEMINI_CLI_SYSTEM_SETTINGS_PATH"]);
    let settings: serde_json::Value = serde_json::from_str(&fs::read_to_string(&env[1].1).unwrap()).unwrap();
    assert_eq!(settings["security"]["auth"], serde_json::json!({ "selectedType": "gemini-api-key", "enforcedType": "gemini-api-key" }));
    assert!(Path::new(&env[1].1).starts_with(&data), "設定のファイルは、アプリのデータ用のフォルダに置く（利用者の設定には、触れない）");
    // 下請けを止めるとき（0.5.3）：認証の固定はそのままに、experimental.enableAgents を false にした写しを渡す
    let mut off = env.clone();
    gemini_without_subagents(&mut off).unwrap();
    assert_ne!(off[1].1, env[1].1);
    assert!(Path::new(&off[1].1).starts_with(&data));
    let settings: serde_json::Value = serde_json::from_str(&fs::read_to_string(&off[1].1).unwrap()).unwrap();
    assert_eq!(settings["experimental"]["enableAgents"], serde_json::json!(false));
    assert_eq!(settings["security"]["auth"]["enforcedType"], "gemini-api-key");
    // もとのファイル（下請けを止めない回の設定）は、変えない
    let plain: serde_json::Value = serde_json::from_str(&fs::read_to_string(&env[1].1).unwrap()).unwrap();
    assert!(plain.get("experimental").is_none());
    // 0.6.9（D）：中継を渡すとき：その回だけの設定に mcpServers（合言葉は環境変数から）と、その回だけの信頼の一覧
    let mut relayed = off.clone();
    let worktree = data.join("worktrees").join("r1").join("t1");
    gemini_with_relay(&mut relayed, &data, "r1", "t1", &worktree, "http://127.0.0.1:5555/mcp").unwrap();
    let settings_path = relayed.iter().find(|(k, _)| k == "GEMINI_CLI_SYSTEM_SETTINGS_PATH").unwrap().1.clone();
    assert!(Path::new(&settings_path).starts_with(&data));
    let text = fs::read_to_string(&settings_path).unwrap();
    let settings: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(settings["mcpServers"]["maic"]["httpUrl"], "http://127.0.0.1:5555/mcp");
    assert_eq!(settings["mcpServers"]["maic"]["headers"]["Authorization"], "Bearer ${MAIC_MCP_TOKEN}");
    assert_eq!(settings["mcpServers"]["maic"]["trust"], true);
    assert_eq!(settings["mcpServers"]["maic"]["timeout"], RELAY_TOOL_TIMEOUT_SECS * 1000);
    assert_eq!(settings["mcp"]["allowed"], serde_json::json!(["maic"]));
    assert_eq!(settings["security"]["folderTrust"]["enabled"], true);
    // 前の決まり（認証の固定・下請けを止める）は、そのまま
    assert_eq!(settings["security"]["auth"]["enforcedType"], "gemini-api-key");
    assert_eq!(settings["experimental"]["enableAgents"], serde_json::json!(false));
    let trust_path = relayed.iter().find(|(k, _)| k == GEMINI_TRUST_ENV).unwrap().1.clone();
    assert!(Path::new(&trust_path).starts_with(&data));
    let trust: serde_json::Value = serde_json::from_str(&fs::read_to_string(&trust_path).unwrap()).unwrap();
    assert_eq!(trust.as_object().unwrap().len(), 1);
    assert_eq!(trust[worktree.to_string_lossy().as_ref()], "TRUST_FOLDER");
    // 利用者の環境の、信頼の一覧・信頼の省略は、受け継がない
    assert!(STRIPPED_ENV.contains(&"GEMINI_CLI_TRUSTED_FOLDERS_PATH") && STRIPPED_ENV.contains(&"GEMINI_CLI_TRUST_WORKSPACE"));
    // 設定のファイルが無いエージェント（agy など）には、何もしない
    let mut agy = vec![pair("GEMINI_API_KEY", "g")];
    gemini_without_subagents(&mut agy).unwrap();
    assert_eq!(agy, vec![pair("GEMINI_API_KEY", "g")]);
    // Vertex AI のキー
    let env = auth(AgentKind::Gemini, true, &[("GOOGLE_API_KEY", "v"), ("GOOGLE_CLOUD_PROJECT", "p"), ("GOOGLE_APPLICATION_CREDENTIALS", "/x.json")], None).unwrap();
    assert_eq!(names(&env), vec!["GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GEMINI_CLI_SYSTEM_SETTINGS_PATH"]);
    assert!(fs::read_to_string(&env[3].1).unwrap().contains("vertex-ai"));
    // キーが無ければ（ログインや、サービスアカウントの鍵しか無ければ）、断る
    assert_eq!(auth(AgentKind::Gemini, false, &[], None).unwrap_err(), "agent_key_required: GEMINI_API_KEY");
    assert_eq!(auth(AgentKind::Gemini, false, &[("GOOGLE_APPLICATION_CREDENTIALS", "/x.json"), ("GOOGLE_CLOUD_PROJECT", "p")], None).unwrap_err(), "agent_key_required: GEMINI_API_KEY");
}

#[test]
fn a_google_agent_without_an_api_key_is_refused_before_anything_is_created() {
    let data = temp("agents-nokey-data");
    let workspace = repo("agents-nokey-repo");
    let Some(agent) = fake_agent(&data) else { return };
    let running = Running::default();
    set_auth(&[]);
    for kind in [AgentKind::Gemini, AgentKind::Antigravity] {
        let agent = AgentInfo { kind, ..agent.clone() };
        let job = AgentRequest { agent: kind, ..request("run-nokey", "t1", "x.txt|x", &[]) };
        let result = run_agent(&data, &workspace, &agent, &job, &consented(WorkspaceCommands::default()), Limits::default(), &running, |_| {});
        assert_eq!(result.unwrap_err(), "agent_key_required: GEMINI_API_KEY", "{kind:?}");
    }
    // 断ったときは、作業用のコピーも、ブランチも、作っていない
    assert!(!data.join("worktrees").exists());
    assert!(git(&workspace, &["branch", "--list", "maic/*"]).unwrap().trim().is_empty());
    assert_eq!(running.count(), 0);
    // 「API キーで動かす」は、エンジンや画面から届いた頼みごとでは、指定できない（読み込まない）
    let parsed: AgentRequest = serde_json::from_value(serde_json::json!({ "runId": "r", "taskId": "t", "agent": "claude", "prompt": "p", "apiKeyAuth": true, "api_key_auth": true })).unwrap();
    assert!(!parsed.api_key_auth);
    // 「このアプリに登録した Google のキーを使わせる」も、同じ（入れるのは、Rust 側だけ）
    let parsed: AgentRequest = serde_json::from_value(serde_json::json!({ "runId": "r", "taskId": "t", "agent": "antigravity", "prompt": "p", "appGoogleKey": "k", "app_google_key": "k" })).unwrap();
    assert!(parsed.app_google_key.is_none());
    // 0.6.29：「Antigravity を契約のログインで動かす」も、同じ（入れるのは、Rust 側だけ）
    let parsed: AgentRequest = serde_json::from_value(serde_json::json!({ "runId": "r", "taskId": "t", "agent": "antigravity", "prompt": "p", "agyLogin": true, "agy_login": true })).unwrap();
    assert!(!parsed.agy_login);
}

#[test]
fn subagents_are_switched_off_only_when_the_server_says_so_and_only_where_the_way_is_documented() {
    let limits = Limits { time: Duration::from_secs(60), turns: 30, budget_usd: None };
    let dir = Path::new("/work/tree");
    let with = |kind: AgentKind, subagents: Option<bool>, resume: Option<&str>| {
        build_args(
            kind,
            limits,
            Policy {
                allowed: &[],
                network: false,
                sandbox: true,
                settings_file: None,
                subagents,
                images: true,
                model: None,
                mcp_url: None,
                project: false,
                own_mcp: false,
                own_mcp_off: &[],
                agy_login: false,
            },
            resume,
            dir,
        )
        .unwrap()
    };
    // 既定（None）と「使わせる」（Some(true)）では、何も足さない（そのツールの既定のまま）
    for kind in AgentKind::ALL.into_iter().filter(|k| !k.seat_only()) {
        assert_eq!(with(kind, None, None), with(kind, Some(true), None), "{kind:?}");
    }
    // Claude Code：下請けを起動する道具（Agent）を、使わせない道具の並びに足す。ほかの引数は、変わらない
    let claude = with(AgentKind::Claude, Some(false), None);
    let at = claude.iter().position(|a| a == "--disallowedTools").unwrap();
    let n = CLAUDE_BLOCKED_TOOLS.len();
    assert_eq!(claude[at + 1..at + 1 + n], strings(CLAUDE_BLOCKED_TOOLS));
    assert_eq!(claude[at + 1 + n], "Agent");
    let mut rest = claude.clone();
    rest.remove(at + 1 + n);
    assert_eq!(rest, with(AgentKind::Claude, None, None));
    assert!(!with(AgentKind::Claude, None, None).contains(&"Agent".to_string()));
    // WSL の中で動かすとき（設定をファイルで渡すとき）も、同じ
    let in_wsl = build_args(
        AgentKind::Claude,
        limits,
        Policy {
            allowed: &[],
            network: false,
            sandbox: true,
            settings_file: Some("/home/u/w/t1.settings.json"),
            subagents: Some(false),
            images: true,
            model: None,
            mcp_url: None,
            project: false,
            own_mcp: false,
            own_mcp_off: &[],
            agy_login: false,
        },
        None,
        dir,
    )
    .unwrap();
    assert!(in_wsl.contains(&"Agent".to_string()));
    // Codex CLI：設定の agents.enabled を false にする。続きを頼むときも、同じ
    assert_eq!(
        with(AgentKind::Codex, Some(false), None),
        strings(&[
            "exec",
            "--json",
            "--ignore-user-config",
            "--sandbox",
            "workspace-write",
            "-c",
            "approval_policy=\"never\"",
            "-c",
            "features.apps=false",
            "-c",
            "features.plugins=false",
            "-c",
            "features.remote_plugin=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.browser_use_external=false",
            "-c",
            "features.in_app_browser=false",
            "-c",
            "web_search=\"disabled\"",
            "-c",
            "agents.enabled=false",
            "-C",
            "/work/tree",
            "-"
        ])
    );
    assert_eq!(
        with(AgentKind::Codex, Some(false), Some("0199a213-81c0")),
        strings(&[
            "exec",
            "resume",
            "0199a213-81c0",
            "--json",
            "--ignore-user-config",
            "-c",
            "sandbox_mode=\"workspace-write\"",
            "-c",
            "approval_policy=\"never\"",
            "-c",
            "features.apps=false",
            "-c",
            "features.plugins=false",
            "-c",
            "features.remote_plugin=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.browser_use_external=false",
            "-c",
            "features.in_app_browser=false",
            "-c",
            "web_search=\"disabled\"",
            "-c",
            "agents.enabled=false",
            "-"
        ])
    );
    // Antigravity CLI は、止め方が公式に無い（エージェントごとの subagent: false だけ）ので、何も足さない。
    // Gemini CLI は、引数ではなく、その回のシステムの設定で止める（gemini_without_subagents）ので、引数は変わらない
    for kind in [AgentKind::Antigravity, AgentKind::Gemini] {
        assert_eq!(with(kind, Some(false), None), with(kind, None, None), "{kind:?}");
    }
    assert!(!subagent_switch(AgentKind::Antigravity));
    assert!(subagent_switch(AgentKind::Claude) && subagent_switch(AgentKind::Codex) && subagent_switch(AgentKind::Gemini));
    // どの設定でも、確認を全部飛ばす指定は、付かない
    for kind in AgentKind::ALL.into_iter().filter(|k| !k.seat_only()) {
        let args = with(kind, Some(false), None).join(" ");
        for forbidden in ["dangerously-skip", "bypass", "yolo", "danger-full-access", "always-proceed"] {
            assert!(!args.contains(forbidden), "{kind:?}: {args}");
        }
    }
    // エンジンや画面から届いた頼みごとでは、指定できない（読み込まない）
    let parsed: AgentRequest = serde_json::from_value(serde_json::json!({ "runId": "r", "taskId": "t", "agent": "claude", "prompt": "p", "subagents": false })).unwrap();
    assert_eq!(parsed.subagents, None);
}

#[test]
fn an_instruction_too_long_for_a_command_line_is_refused_before_launch() {
    let data = temp("agents-long-data");
    let workspace = repo("agents-long-repo");
    let Some(node) = node() else { return };
    let agent = AgentInfo { kind: AgentKind::Antigravity, program: node.to_string_lossy().into_owned(), prefix: vec![], version: "fake".into(), isolated: false };
    set_auth(&[("GEMINI_API_KEY", "test-key")]);
    let long = AgentRequest { agent: AgentKind::Antigravity, ..request("run9", "t1", &"あ".repeat(MAX_ARG_PROMPT), &[]) };
    let running = Running::default();
    let result = run_agent(&data, &workspace, &agent, &long, &consented(WorkspaceCommands::default()), Limits::default(), &running, |_| {});
    assert_eq!(result.unwrap_err(), ERR_PROMPT_TOO_LONG);
    assert_eq!(running.count(), 0);
    cleanup_run(&data, &workspace, "run9", true).unwrap();
}

/// この環境変数があるときは、管理者の権限で動いていても、エージェントの起動のテストを進める（GitHub Actions の Windows のため。.github/workflows/ci.yml）
pub(super) const ELEVATED_OK: &str = "MAIC_TEST_ELEVATED_OK";

// ---- 見張りの「短い動作確認」（GitHub Actions の agent-watch が動かす。docs/setup/agent-watch.md） ----

/// 本物のエージェントでの、短い動作確認（自動テストでは動かさない。GitHub Actions の agent-watch が、automation/lib/agent-probe.mjs から動かす）。
/// 使い方： MAIC_PROBE_AGENT=claude MAIC_PROBE_OUT=<結果を書くフォルダ> cargo test -p maic-core live_probe_once -- --ignored --nocapture
/// アプリと同じ道筋（見つける → run_agent → 決まった引数で起動 → 差分）を、使い捨ての小さなリポジトリで1回通し、
/// 出力（lines.jsonl）と結果（result.json）を書き出す。通ったかどうかは、ここでは決めない（アプリの読み取り方で読む側が決める）。
/// 確認を全部飛ばす指定は、付かない（引数は build_args が組み立てたもの、そのまま）。回数・時間・費用の上限を、小さく付ける。
/// 見張りは、ログイン済みの契約を持たないので、API キーで動かす（サーバー版の「API キーで動かす」設定と、同じ仕組み。
/// キーは、このテストを動かす側が、そのエージェントのもの1つだけを、環境変数に入れておく）
#[test]
#[ignore]
fn live_probe_once() {
    let Ok(name) = std::env::var("MAIC_PROBE_AGENT") else {
        println!("MAIC_PROBE_AGENT が無いので、何もしません");
        return;
    };
    let kind: AgentKind = serde_json::from_value(serde_json::json!(name)).expect("MAIC_PROBE_AGENT は claude・codex・antigravity・gemini のどれか");
    let out = PathBuf::from(std::env::var("MAIC_PROBE_OUT").expect("MAIC_PROBE_OUT（結果を書くフォルダ）が要ります"));
    fs::create_dir_all(&out).unwrap();
    let write = |report: serde_json::Value| fs::write(out.join("result.json"), serde_json::to_vec_pretty(&report).unwrap()).unwrap();
    let Some(agent) = discover().into_iter().find(|a| a.kind == kind) else {
        println!("{name} が見つかりませんでした（探した場所：{:?}）", search_dirs());
        write(serde_json::json!({ "found": false }));
        return;
    };
    // この PC で、ログインしてあるエージェントを、契約の枠で動かすとき（npm run agents:local。0.5.4）。キーは渡さない。
    // ログインしていなければ、動かさない（ログインも、しない）
    let login = std::env::var("MAIC_PROBE_LOGIN").is_ok_and(|v| v == "1");
    if login && crate::agents::cli_seat::cli_status(&agent).logged_in != Some(true) {
        println!("{name} は、ログインしていないので、動かしません");
        write(serde_json::json!({ "found": true, "version": agent.version, "loggedIn": false }));
        return;
    }
    let data = temp("agents-probe-data");
    let workspace = repo("agents-probe-repo");
    // 0.6.52：MAIC_PROBE_IMAGE=1 なら、画像の道具を許して、画像を1枚作らせる（Codex の画像の道具の確かめ。契約の枠で動く）
    let image = std::env::var("MAIC_PROBE_IMAGE").is_ok_and(|v| v == "1");
    let prompt = if image {
        "画像の道具で、白い背景に赤い丸が1つだけの、小さな画像を1枚作ってください。ファイルは作らなくてかまいません。終わったら、1文で報告してください。"
    } else {
        "このフォルダに hello.txt を作り、中身を hello の1語だけにしてください。終わったら、1文で報告してください。"
    };
    let request = AgentRequest {
        agent: kind,
        max_turns: Some(5),
        time_limit_sec: Some(if image { 300 } else { 180 }),
        budget_usd: Some(0.5),
        api_key_auth: !login,
        images: image,
        ..request("probe1", "t1", prompt, &[])
    };
    let running = Running::default();
    let mut lines: Vec<String> = Vec::new();
    let outcome = run_agent(&data, &workspace, &agent, &request, &consented(WorkspaceCommands::default()), request.limits(), &running, |line| lines.push(line.to_string()));
    // 出力は、run_agent が、秘密らしき文字列を伏せてから渡したもの
    fs::write(out.join("lines.jsonl"), lines.join("\n")).unwrap();
    let mut report = serde_json::json!({ "found": true, "version": agent.version, "isolated": agent.isolated });
    match outcome {
        Ok(outcome) => {
            report["exitCode"] = serde_json::json!(outcome.process.exit_code);
            report["timedOut"] = serde_json::json!(outcome.process.timed_out);
            report["stderr"] = serde_json::json!(outcome.process.stderr);
            report["files"] = serde_json::json!(outcome.diff.files);
        }
        Err(e) => report["error"] = serde_json::json!(e),
    }
    write(report);
    // ユーザーのフォルダ（使い捨てのリポジトリ）には、触れていない
    assert!(!workspace.join("hello.txt").exists());
    assert!(!workspace.join(AGENT_IMAGE_DIR).exists());
    let _ = cleanup_run(&data, &workspace, "probe1", true);
}

#[test]
fn codex_image_generation_is_off_unless_the_task_needs_images() {
    let dir = Path::new("/work/tree");
    let limits = Limits::default();
    let off = Policy {
        allowed: &[],
        network: false,
        sandbox: true,
        settings_file: None,
        subagents: None,
        images: false,
        model: None,
        mcp_url: None,
        project: false,
        own_mcp: false,
        own_mcp_off: &[],
        agy_login: false,
    };
    let args = build_args(AgentKind::Codex, limits, off, None, dir).unwrap();
    assert!(args.windows(2).any(|w| w[0] == "-c" && w[1] == "features.image_generation=false"));
    // 続きを頼むときも、同じ
    let resumed = build_args(AgentKind::Codex, limits, off, Some("0199a213-81c0"), dir).unwrap();
    assert!(resumed.iter().any(|a| a == "features.image_generation=false"));
    // 画像が要る作業では、止めない
    let on = Policy { images: true, ..off };
    assert!(!build_args(AgentKind::Codex, limits, on, None, dir).unwrap().iter().any(|a| a.contains("image_generation")));
    // ほかのツールには、付けない
    assert!(!build_args(AgentKind::Claude, limits, off, None, dir).unwrap().iter().any(|a| a.contains("image_generation")));
    // 頼みの中に images が無ければ、使わせない
    let parsed: AgentRequest = serde_json::from_value(serde_json::json!({ "runId": "r", "taskId": "t", "agent": "codex", "prompt": "p" })).unwrap();
    assert!(!parsed.images);
}

#[test]
fn task_images_are_read_only_from_inside_the_worktree() {
    let root = crate::testdir::TestDir::path_only("multi-ai-chat-test", "img");
    let tree = worktree_dir(&root, "run1", "t1");
    fs::create_dir_all(tree.join("images")).unwrap();
    let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    fs::write(tree.join("images").join("logo.png"), png).unwrap();
    fs::write(tree.join("images").join("fake.png"), b"not an image").unwrap();
    fs::write(root.join("outside.png"), png).unwrap();
    let ok = read_task_image(&root, "run1", "t1", "images/logo.png").unwrap();
    assert_eq!(ok.mime, "image/png");
    assert!(!ok.base64.is_empty());
    assert!(read_task_image(&root, "run1", "t1", "images/fake.png").is_err());
    assert!(read_task_image(&root, "run1", "t1", "../../../outside.png").is_err());
    assert!(read_task_image(&root, "run1", "t1", "C:/outside.png").is_err());
    assert!(read_task_image(&root, "run1", "t1", "/etc/passwd").is_err());
    assert!(read_task_image(&root, "bad id", "t1", "images/logo.png").is_err());
    // 0.6.9（B）：3D モデル（glb）も読む（確認のために、画面で4つの向きから描く）。中身が glTF でなければ断る
    fs::create_dir_all(tree.join("assets")).unwrap();
    fs::write(tree.join("assets").join("chest.glb"), b"glTF\x02\0\0\0rest").unwrap();
    fs::write(tree.join("assets").join("fake.glb"), b"not a model").unwrap();
    assert_eq!(read_task_image(&root, "run1", "t1", "assets/chest.glb").unwrap().mime, "model/gltf-binary");
    assert!(read_task_image(&root, "run1", "t1", "assets/fake.glb").is_err());
    let _ = fs::remove_dir_all(&root);
}

/// 0.6.10（A）：API キーの席の置き場。前の作業の成果物を写し（成果物の一覧には入れない）、席が作った・落としたものだけを、成果物として返す。
/// 外を指す名前・ほかの実行は断る。計画の置く場所が .png なら、JPEG は PNG に直して置く（E1）
#[test]
fn seat_folder_keeps_inputs_apart_from_what_the_seat_made() {
    let root = crate::testdir::TestDir::new("multi-ai-chat-test", "seat");
    let data = root.path();
    let src = data.join("src.jpg");
    fs::write(&src, crate::imgconv::tiny_jpeg()).unwrap();
    // 前の作業の絵を、置き場に写す（.png の場所なので、PNG に直る）
    let listed = seat_files(data, "run-1", "t2", &[("assets/hero-front.png".into(), src.clone())], true).unwrap();
    assert!(listed.is_empty(), "{listed:?}");
    let placed = fs::read(seat_dir(data, "run-1", "t2").join("assets").join("hero-front.png")).unwrap();
    assert!(crate::imgconv::is_png(&placed));
    // 席が落としたもの・席が作ったもの（名前に、決まりの外の文字があっても、置く場所は直したもの）
    let downloads = seat_dir(data, "run-1", "t2").join("assets").join("downloads");
    fs::create_dir_all(&downloads).unwrap();
    fs::write(downloads.join("hero model.glb"), b"glTF\x02\x00\x00\x00x").unwrap();
    fs::write(downloads.join("tool.exe"), b"MZ").unwrap();
    let listed = seat_files(data, "run-1", "t2", &[("assets/images/side.png".into(), src.clone())], false).unwrap();
    let paths: Vec<(&str, &str)> = listed.iter().map(|f| (f.path.as_str(), f.place.as_str())).collect();
    assert_eq!(paths, vec![("assets/downloads/hero model.glb", "assets/downloads/hero_model.glb"), ("assets/images/side.png", "assets/images/side.png")]);
    // 次の作業に渡すときの元：その実行の置き場の中だけ
    let file = |seat: Option<&str>, agent: Option<&str>, attachment: &str| PlaceFile {
        path: "assets/x.glb".into(),
        attachment: attachment.into(),
        seat: seat.map(str::to_string),
        agent: agent.map(str::to_string),
    };
    let found = run_file_source(data, "run-1", &file(Some("t2"), None, "assets/downloads/hero model.glb")).unwrap().unwrap();
    assert!(found.ends_with("hero model.glb"));
    for bad in ["../t1/x.png", "assets/../../secret", "C:/Windows/win.ini", "assets/none.png"] {
        assert!(run_file_source(data, "run-1", &file(Some("t2"), None, bad)).unwrap().is_err(), "{bad}");
    }
    assert!(run_file_source(data, "run-1", &file(Some("../x"), None, "assets/a.png")).unwrap().is_err());
    assert!(run_file_source(data, "run-2", &file(Some("t2"), None, "assets/downloads/hero model.glb")).unwrap().is_err());
    assert!(run_file_source(data, "run-1", &file(None, None, "a1")).is_none());
    // 確認の絵にする読み（置き場の中の glb）
    assert_eq!(read_seat_image(data, "run-1", "t2", "assets/downloads/hero model.glb").unwrap().mime, "model/gltf-binary");
    assert!(read_seat_image(data, "run-1", "t2", "../t2.prepared.json").is_err());
    // エンジンから渡せるのは、作業の ID と、中の場所だけ
    let parsed: PlaceFile = serde_json::from_value(serde_json::json!({ "path": "a.png", "attachment": "assets/a.png", "seat": "t2" })).unwrap();
    assert_eq!(parsed.seat.as_deref(), Some("t2"));
}

#[test]
fn placed_files_stay_inside_the_worktree() {
    for ok in ["images/back.png", "game/assets/card-1.png", "logo.png"] {
        assert!(valid_place_path(ok), "{ok}");
    }
    for bad in ["", "/etc/x.png", "../x.png", "images/../../x.png", "./x.png", "C:/x.png", ".git/hooks/pre-commit", ".agents/hooks.json", "images//x.png", "画像/x.png", "a b.png"] {
        assert!(!valid_place_path(bad), "{bad}");
    }
    let root = crate::testdir::TestDir::path_only("multi-ai-chat-test", "place");
    let tree = root.join("tree");
    fs::create_dir_all(&tree).unwrap();
    let source = root.join("src.image");
    fs::write(&source, b"png").unwrap();
    assert_eq!(place_files(&tree, &[("game/images/back.png".into(), source.clone())]).unwrap(), vec!["game/images/back.png".to_string()]);
    assert_eq!(fs::read(tree.join("game").join("images").join("back.png")).unwrap(), b"png");
    assert_eq!(place_files(&tree, &[("../x.png".into(), source)]).unwrap_err(), ERR_BAD_PATH);
    // エンジンからは、写す元の場所を指定できない
    let parsed: AgentRequest = serde_json::from_value(
        serde_json::json!({ "runId": "r", "taskId": "t", "agent": "codex", "prompt": "p", "files": [{ "path": "images/a.png", "attachment": "a1" }], "fileSources": [["x", "C:/secret"]] }),
    )
    .unwrap();
    assert_eq!(parsed.files.len(), 1);
    assert!(parsed.file_sources.is_empty());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn finishing_merges_all_work_in_its_own_copy_and_a_fix_resolves_a_conflict() {
    let ws = repo("finish");
    let data = temp("finish-data");
    // 2つの作業が、同じファイルを別々に変える（ぶつかる）
    for (task, text) in [("t1", "from t1\n"), ("t2", "from t2\n")] {
        let dir = prepare_worktree(&data, &ws, "run1", task, &[], None).unwrap();
        fs::write(dir.join("shared.txt"), text).unwrap();
        fs::write(dir.join(format!("{task}.txt")), task).unwrap();
        commit_task(&data, "run1", task, task).unwrap();
    }
    let image = data.join("img.bin");
    fs::write(&image, b"png").unwrap();
    let tasks = vec!["t1".to_string(), "t2".to_string()];
    let built = integration_build(&data, &ws, "run1", &tasks, &[("images/back.png".into(), image)]).unwrap();
    assert!(!built.ok);
    assert_eq!(built.merged, vec!["t1".to_string()]);
    assert_eq!(built.placed, vec!["images/back.png".to_string()]);
    let conflict = built.conflict.unwrap();
    assert_eq!((conflict.task.as_str(), conflict.files.clone()), ("t2", vec!["shared.txt".to_string()]));
    // ユーザーのブランチには、まだ何も入っていない
    assert_eq!(fs::read_to_string(ws.join("shared.txt")).unwrap().replace("\r\n", "\n"), "original\n");

    // 直す作業：合わせた結果から、マージの途中の状態で渡す。印を残したままでは、入れない
    let files = integration_prepare_fix(&data, &ws, "run1", "t3", "t2").unwrap();
    assert_eq!(files, vec!["shared.txt".to_string()]);
    let fix = worktree_dir(&data, "run1", "t3");
    assert!(fs::read_to_string(fix.join("shared.txt")).unwrap().contains("<<<<<<<"));
    assert!(!integration_merge_fix(&data, "run1", "t3").unwrap().is_empty());
    // 印を消して直せば、合わせた結果に入る（早送り）
    let fix2_files = integration_prepare_fix(&data, &ws, "run1", "t4", "t2").unwrap();
    assert_eq!(fix2_files, vec!["shared.txt".to_string()]);
    let fix2 = worktree_dir(&data, "run1", "t4");
    fs::write(fix2.join("shared.txt"), "from t1\nfrom t2\n").unwrap();
    assert!(integration_merge_fix(&data, "run1", "t4").unwrap().is_empty());
    let again = integration_build(&data, &ws, "run1", &tasks, &[]).unwrap();
    assert!(again.ok, "{again:?}");
    assert_eq!(again.merged, tasks);

    // 取り込むのは、合わせた結果の1つだけ。取り込んだら、この実行のブランチを片付ける
    let outcome = integrate(&data, &ws, "run1", &[INTEG.to_string()]).unwrap();
    assert!(outcome.ok, "{outcome:?}");
    assert_eq!(fs::read_to_string(ws.join("shared.txt")).unwrap().replace("\r\n", "\n"), "from t1\nfrom t2\n");
    assert_eq!(fs::read(ws.join("images").join("back.png")).unwrap(), b"png");
    assert!(ws.join("t1.txt").exists() && ws.join("t2.txt").exists());
    let left = git(&ws, &["branch", "--list", "maic/run1/*"]).unwrap();
    assert!(!left.contains("maic/run1/integ") && !left.contains("maic/run1/t1") && !left.contains("maic/run1/t4"), "{left}");
    let _ = fs::remove_dir_all(&ws);
    let _ = fs::remove_dir_all(&data);
}

#[test]
fn codex_images_are_copied_into_the_worktree_and_only_that_sessions_folder_is_removed() {
    let root = temp("codex-img");
    let home = root.join("codex");
    let tree = root.join("tree");
    let png = |n: u8| vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, n];
    let mine = home.join("generated_images").join("sess-1");
    let other = home.join("generated_images").join("sess-2");
    fs::create_dir_all(&mine).unwrap();
    fs::create_dir_all(&other).unwrap();
    fs::create_dir_all(tree.join("images")).unwrap();
    fs::write(mine.join("ig_1.png"), png(1)).unwrap();
    fs::write(mine.join("ig 2.png"), png(2)).unwrap();
    fs::write(mine.join("note.txt"), b"x").unwrap();
    fs::write(other.join("ig_9.png"), png(9)).unwrap();
    fs::write(home.join("auth.json"), b"{}").unwrap();
    // 1枚目は、Codex が自分で写していた（同じ中身）。2枚目だけを写す
    fs::write(tree.join("images").join("card.png"), png(1)).unwrap();
    let copied = collect_codex_images(&tree, &home, "sess-1").unwrap();
    assert_eq!(copied, vec!["images/ig_2.png".to_string()]);
    assert_eq!(fs::read(tree.join("images").join("ig_2.png")).unwrap(), png(2));
    assert!(!mine.exists());
    assert!(other.join("ig_9.png").exists());
    assert!(home.join("auth.json").exists());
    assert!(collect_codex_images(&tree, &home, "../sess-2").is_err());
    assert!(other.exists());
    // 記録から、セッションの ID を読む
    let log = root.join("log.jsonl");
    fs::write(&log, "{\"type\":\"thread.started\",\"thread_id\":\"019a-abc\"}\n{\"type\":\"turn.completed\"}\n").unwrap();
    assert_eq!(codex_session_id(&log).as_deref(), Some("019a-abc"));
    fs::write(&log, "{\"type\":\"thread.started\",\"thread_id\":\"../x\"}\n").unwrap();
    assert_eq!(codex_session_id(&log), None);
    let _ = fs::remove_dir_all(&root);
}

/// 作業を、作業用のコピーで書いて、コミットする（疑似エージェントの代わり）
fn work(data: &Path, ws: &Path, run_id: &str, task: &str, files: &[(&str, &str)]) {
    let dir = prepare_worktree(data, ws, run_id, task, &[], None).unwrap();
    for (path, text) in files {
        fs::write(dir.join(path), text).unwrap();
    }
    commit_task(data, run_id, task, task).unwrap();
}

/// 人がコミットする
fn human_commit(ws: &Path, path: &str, text: &str) {
    fs::write(ws.join(path), text).unwrap();
    git(ws, &["add", "-A"]).unwrap();
    git(ws, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "human"]).unwrap();
}

fn read(ws: &Path, path: &str) -> String {
    fs::read_to_string(ws.join(path)).unwrap().replace("\r\n", "\n")
}

/// 0.6.13：自動で取り込んだものの取り消し。取り込みは、前と後のコミットを返す。取り消しは、取り込みの分だけを戻す
/// （取り込みの中にマージのコミットがあっても・あとで人がコミットを足していても）
#[test]
fn an_integration_returns_its_range_and_undo_takes_back_only_that_range() {
    let ws = repo("revert");
    let data = temp("revert-data");
    // 依存のない2つの作業（2つめは、マージのコミットになる）
    work(&data, &ws, "run1", "t1", &[("t1.txt", "t1\n"), ("shared.txt", "from t1\n")]);
    work(&data, &ws, "run1", "t2", &[("t2.txt", "t2\n")]);
    let head = git(&ws, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    let outcome = integrate(&data, &ws, "run1", &strings(&["t1", "t2"])).unwrap();
    assert!(outcome.ok, "{outcome:?}");
    let after = git(&ws, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    assert_eq!((outcome.before.as_deref(), outcome.after.as_deref()), (Some(head.as_str()), Some(after.as_str())));
    assert_ne!(head, after);
    assert!(git(&ws, &["rev-list", "--merges", &format!("{head}..{after}")]).unwrap().lines().count() >= 1);
    // 取り込みのあとで、人がコミットを足した
    human_commit(&ws, "README.md", "# project\nhuman line\n");
    let human = git(&ws, &["rev-parse", "HEAD"]).unwrap().trim().to_string();

    let undone = revert_integration(&data, &ws, "run1", &head, &after).unwrap();
    assert!(undone.ok, "{undone:?}");
    // 取り込みの分だけが戻り、人のコミットは、そのまま残る。取り消しは、新しいコミット（履歴は書き換えない）
    assert!(!ws.join("t1.txt").exists() && !ws.join("t2.txt").exists());
    assert_eq!(read(&ws, "shared.txt"), "original\n");
    assert_eq!(read(&ws, "README.md"), "# project\nhuman line\n");
    assert_eq!(git(&ws, &["rev-parse", "HEAD^"]).unwrap().trim(), human);
    assert_eq!(undone.commit.as_deref(), Some(git(&ws, &["rev-parse", "HEAD"]).unwrap().trim()));
    assert!(git(&ws, &["log", "-1", "--format=%s"]).unwrap().contains("取り込みを取り消す"));
    assert!(git(&ws, &["status", "--porcelain"]).unwrap().trim().is_empty());
    // 片付けてある（取り消しの作業用のコピーとブランチは、残らない）
    assert!(!worktree_dir(&data, "run1", "_revert").exists());
    assert!(git(&ws, &["branch", "--list", "maic/run1/_revert"]).unwrap().trim().is_empty());
    let _ = fs::remove_dir_all(&ws);
    let _ = fs::remove_dir_all(&data);
}

#[test]
fn undo_refuses_on_uncommitted_changes_and_changes_nothing_on_a_conflict() {
    let ws = repo("revert-refuse");
    let data = temp("revert-refuse-data");
    work(&data, &ws, "run1", "t1", &[("shared.txt", "from t1\n")]);
    let head = git(&ws, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    assert!(integrate(&data, &ws, "run1", &strings(&["t1"])).unwrap().ok);
    let after = git(&ws, &["rev-parse", "HEAD"]).unwrap().trim().to_string();

    // 作業中の変更（コミットしていない変更）があれば、取り消さない
    fs::write(ws.join("README.md"), "# changed\n").unwrap();
    let dirty = revert_integration(&data, &ws, "run1", &head, &after).unwrap();
    assert_eq!((dirty.ok, dirty.reason.as_deref(), dirty.files.clone()), (false, Some("dirty"), vec!["README.md".to_string()]));
    assert_eq!(git(&ws, &["rev-parse", "HEAD"]).unwrap().trim(), after);
    git(&ws, &["checkout", "--", "README.md"]).unwrap();

    // 取り込みのあとで、人が同じ行を変えた：ぶつかるので、何も変えずに、ファイルを返す
    human_commit(&ws, "shared.txt", "from human\n");
    let human = git(&ws, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    let conflict = revert_integration(&data, &ws, "run1", &head, &after).unwrap();
    assert_eq!((conflict.ok, conflict.reason.as_deref(), conflict.files.clone()), (false, Some("conflict"), vec!["shared.txt".to_string()]));
    assert_eq!(git(&ws, &["rev-parse", "HEAD"]).unwrap().trim(), human);
    assert_eq!(read(&ws, "shared.txt"), "from human\n");
    assert!(git(&ws, &["status", "--porcelain"]).unwrap().trim().is_empty());
    assert!(!worktree_dir(&data, "run1", "_revert").exists());
    assert!(git(&ws, &["branch", "--list", "maic/run1/_revert"]).unwrap().trim().is_empty());

    // 取り込んだコミットが、いまのブランチの中に無ければ、取り消さない。形の違う値は、断る
    let missing = revert_integration(&data, &ws, "run1", &after, &head).unwrap();
    assert_eq!((missing.ok, missing.reason.as_deref()), (false, Some("missing")));
    assert_eq!(revert_integration(&data, &ws, "run1", "HEAD~1", &after).unwrap_err(), ERR_BAD_ID);
    assert_eq!(revert_integration(&data, &ws, "../x", &head, &after).unwrap_err(), ERR_BAD_ID);
    assert_eq!(git(&ws, &["rev-parse", "HEAD"]).unwrap().trim(), human);
    let _ = fs::remove_dir_all(&ws);
    let _ = fs::remove_dir_all(&data);
}

#[test]
fn the_work_note_goes_into_the_combined_result_only_when_asked() {
    let ws = repo("note-repo");
    let data = temp("note-repo-data");
    let dir = prepare_worktree(&data, &ws, "run1", "t1", &[], None).unwrap();
    fs::write(dir.join("a.txt"), "a").unwrap();
    commit_task(&data, "run1", "t1", "t1").unwrap();
    assert!(integration_write_note(&data, "run1", "x").is_err());
    assert!(integration_build(&data, &ws, "run1", &["t1".to_string()], &[]).unwrap().ok);
    integration_write_note(&data, "run1", "# 作業ノート\n\n## 決めたこと\n- 青\n").unwrap();
    assert!(integrate(&data, &ws, "run1", &[INTEG.to_string()]).unwrap().ok);
    assert!(fs::read_to_string(ws.join("docs").join("maic-notes.md")).unwrap().contains("- 青"));
    let _ = fs::remove_dir_all(&ws);
    let _ = fs::remove_dir_all(&data);
}

#[test]
fn rejection_shots_are_placed_read_only_and_never_committed() {
    for good in ["t1-review2-1.png", "shot-1.JPG", "a_b.webp"] {
        assert!(valid_shot_file(good), "{good}");
    }
    for bad in ["", ".hidden.png", "../x.png", "a/b.png", "x.svg", "x.png.exe", "名前.png"] {
        assert!(!valid_shot_file(bad), "{bad}");
    }
    let ws = repo("shots-repo");
    let data = temp("shots-repo-data");
    let src = temp("shots-src");
    let shot = src.join("t1-review1-1.png");
    fs::write(&shot, [0x89, b'P', b'N', b'G']).unwrap();
    let dir = prepare_worktree(&data, &ws, "run1", "t1", &[], None).unwrap();
    // 名前が正しくなければ、置かない
    assert!(write_shots(&dir, &[("../t.png".to_string(), shot.clone())]).is_err());
    write_shots(&dir, &[("t1-review1-1.png".to_string(), shot.clone())]).unwrap();
    let placed = dir.join(SHOTS_DIR).join("t1-review1-1.png");
    assert!(fs::metadata(&placed).unwrap().permissions().readonly());
    fs::write(dir.join("a.txt"), "a").unwrap();
    commit_task(&data, "run1", "t1", "t1").unwrap();
    // コミットには入らず、フォルダも外れている
    assert!(!dir.join(SHOTS_DIR).exists());
    let tracked = git(&dir, &["ls-files"]).unwrap();
    assert!(tracked.contains("a.txt") && !tracked.contains(SHOTS_DIR), "{tracked}");
    let _ = fs::remove_dir_all(&ws);
    let _ = fs::remove_dir_all(&data);
}

/// 0.6.52：作業者が、写しの置き場を外のフォルダへのリンク（ジャンクション）にしても、アプリは、たどって外に書かない・外の印を変えない
#[test]
fn shots_never_follow_a_link_out_of_the_worktree() {
    fn dir_link(target: &Path, link: &Path) {
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).stdout(std::process::Stdio::null()).status().unwrap();
            assert!(status.success());
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }
    let ws = repo("shots-link-repo");
    let data = temp("shots-link-data");
    let src = temp("shots-link-src");
    let outside = temp("shots-link-outside");
    let name = "t1-review1-1.png";
    let shot = src.join(name);
    fs::write(&shot, [0x89, b'P', b'N', b'G']).unwrap();
    // 書くとき：リンクを外して、作業用のコピーの中に、本当のフォルダを作る
    let dir = prepare_worktree(&data, &ws, "run1", "t1", &[], None).unwrap();
    dir_link(&outside, &dir.join(SHOTS_DIR));
    write_shots(&dir, &[(name.to_string(), shot.clone())]).unwrap();
    assert!(!outside.join(name).exists(), "wrote outside the worktree");
    assert!(dir.join(SHOTS_DIR).join(name).is_file());
    // 消すとき：外のファイルの、読むだけの印を外さない。外のファイルも消さない
    let kept = outside.join("keep.png");
    fs::write(&kept, b"x").unwrap();
    let mut perms = fs::metadata(&kept).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&kept, perms).unwrap();
    let dir2 = prepare_worktree(&data, &ws, "run1", "t2", &[], None).unwrap();
    dir_link(&outside, &dir2.join(SHOTS_DIR));
    remove_shots(&dir2);
    assert!(kept.is_file() && fs::metadata(&kept).unwrap().permissions().readonly());
    assert!(fs::symlink_metadata(dir2.join(SHOTS_DIR)).is_err(), "the link itself is removed");
    let mut perms = fs::metadata(&kept).unwrap().permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    perms.set_readonly(false);
    let _ = fs::set_permissions(&kept, perms);
    let _ = fs::remove_dir_all(&ws);
    let _ = fs::remove_dir_all(&data);
}

#[test]
fn work_copies_on_windows_are_kept_out_of_appdata() {
    // ふつうは、アプリのデータの下
    let data = std::env::temp_dir().join("maic-worktrees-root");
    assert_eq!(worktrees_root(&data), data.join("worktrees"));
    // Windows で、アプリのデータが %APPDATA% の下なら、ホームの下（Codex CLI の囲いが、AppData の下ではコマンドを起動できないため）
    if cfg!(windows) {
        if let (Some(roaming), Some(home)) = (std::env::var_os("APPDATA").map(PathBuf::from), os::home_dir()) {
            let app = roaming.join("com.example.app");
            assert_eq!(worktrees_root(&app), home.join(format!(".{}-worktrees", crate::app::SLUG)));
            assert_eq!(worktree_dir(&app, "r1", "t1"), home.join(format!(".{}-worktrees", crate::app::SLUG)).join("r1").join("t1"));
            // 前の版で作った実行（アプリのデータの下に、もうあるもの）は、そのままの場所を使う
            let old = roaming.join(format!("maic-test-{}", std::process::id()));
            fs::create_dir_all(old.join("worktrees").join("r0")).unwrap();
            assert_eq!(worktree_dir(&old, "r0", "t1"), old.join("worktrees").join("r0").join("t1"));
            let _ = fs::remove_dir_all(&old);
        }
    }
}

// ---- 0.5.0：OpenCode・Cursor CLI・DeepSeek Harness・Grok Build ----

fn args_with_model(kind: AgentKind, model: Option<&str>, resume: Option<&str>) -> Result<Vec<String>, String> {
    let dir = Path::new("/w/t1");
    let allowed = strings(&["npm test"]);
    build_args(
        kind,
        Limits::default(),
        Policy {
            allowed: &allowed,
            network: false,
            sandbox: false,
            settings_file: None,
            subagents: None,
            images: false,
            model,
            mcp_url: None,
            project: false,
            own_mcp: false,
            own_mcp_off: &[],
            agy_login: false,
        },
        resume,
        dir,
    )
}

#[test]
fn new_agents_get_fixed_headless_arguments_without_skipping_confirmations() {
    let opencode = args_with_model(AgentKind::Opencode, Some("openai/gpt-5.5"), Some("ses_1")).unwrap();
    assert_eq!(opencode, strings(&["run", "--format", "json", "--model", "openai/gpt-5.5", "--session", "ses_1"]));
    let cursor = args_with_model(AgentKind::Cursor, Some("gpt-5.5"), None).unwrap().join(" ");
    assert!(cursor.starts_with("-p --output-format stream-json --force --trust --workspace "), "{cursor}");
    assert!(cursor.ends_with("--model gpt-5.5"), "{cursor}");
    let dsh = args_with_model(AgentKind::Deepseek, None, Some("s1")).unwrap();
    assert_eq!(dsh, strings(&["--profile", "headless", "--json", "--permission-mode", "workspace-write", "--approval-policy", "never", "--session-id", "s1", "-"]));
    let grok = args_with_model(AgentKind::Grok, Some("grok-build-0.1"), None).unwrap();
    assert_eq!(grok, strings(&["--output-format", "streaming-json", "--max-turns", "40", "--disable-web-search", "-m", "grok-build-0.1"]));
    // 指示は、Cursor・Grok では引数やファイルで渡す（標準入力ではない）。OpenCode・dsh は標準入力
    assert!(prompt_on_stdin(AgentKind::Opencode) && prompt_on_stdin(AgentKind::Deepseek));
    assert!(!prompt_on_stdin(AgentKind::Cursor) && !prompt_on_stdin(AgentKind::Grok));
    // Cursor に引数で渡す指示は、英数字と、決まった記号だけ（Windows の .cmd を通すため）
    assert!(CURSOR_POINTER.chars().all(|c| c.is_ascii_alphanumeric() || " .,_".contains(c)), "{CURSOR_POINTER}");
    // Claude Code・Codex CLI にも、モデルを渡せる
    let claude = args_with_model(AgentKind::Claude, Some("opus"), None).unwrap().join(" ");
    assert!(claude.contains("--model opus"), "{claude}");
    let codex = args_with_model(AgentKind::Codex, Some("gpt-5.5"), None).unwrap();
    assert_eq!(codex.last().map(String::as_str), Some("-"));
    assert!(codex.join(" ").contains("-m gpt-5.5 -C"));
}

#[test]
fn claude_models_cannot_be_used_through_opencode_and_model_names_are_checked() {
    for model in ["anthropic/claude-sonnet-5", "Anthropic/x", "openrouter/anthropic/claude-opus-5", "claude-x"] {
        assert_eq!(args_with_model(AgentKind::Opencode, Some(model), None), Err(ERR_MODEL_FORBIDDEN.to_string()), "{model}");
    }
    // Cursor の契約で動く Claude のモデルは、Cursor の側の契約なので、選べる
    assert!(args_with_model(AgentKind::Cursor, Some("claude-sonnet-5"), None).is_ok());
    for bad in ["openai/gpt 5", "-rf", "a;b", "x\"y", "$(id)", "openai/gpt-5.5 --x"] {
        assert_eq!(args_with_model(AgentKind::Opencode, Some(bad), None), Err(ERR_BAD_MODEL.to_string()), "{bad}");
    }
    assert!(check_model(AgentKind::Opencode, Some("deepseek/deepseek-v4-pro")).is_ok());
    assert!(check_model(AgentKind::Opencode, None).is_ok());
}

#[test]
fn app_keys_go_only_to_the_provider_of_the_model() {
    assert_eq!(app_key_target(AgentKind::Opencode, Some("openai/gpt-5.5")), Some(("openai", "OPENAI_API_KEY")));
    assert_eq!(app_key_target(AgentKind::Opencode, Some("deepseek/deepseek-flash")), Some(("deepseek", "DEEPSEEK_API_KEY")));
    assert_eq!(app_key_target(AgentKind::Opencode, Some("anthropic/claude")), None);
    assert_eq!(app_key_target(AgentKind::Opencode, Some("someone/model")), None);
    assert_eq!(app_key_target(AgentKind::Opencode, None), None);
    assert_eq!(app_key_target(AgentKind::Deepseek, None), Some(("deepseek", "DEEPSEEK_API_KEY")));
    assert_eq!(app_key_target(AgentKind::Grok, None), Some(("xai", "XAI_API_KEY")));
    for kind in [AgentKind::Claude, AgentKind::Codex, AgentKind::Cursor, AgentKind::Antigravity] {
        assert_eq!(app_key_target(kind, Some("openai/gpt-5.5")), None, "{kind:?}");
    }
}

#[test]
fn new_agents_use_their_own_login_unless_the_app_key_is_passed() {
    let data = temp("agents-auth-new");
    let env = |pairs: &[(&str, &str)]| auth_source(pairs.iter().map(|(n, v)| (n.to_string(), v.to_string())).collect());
    let app = ("OPENAI_API_KEY".to_string(), Secret::new("app-openai"));
    // ふだんは、何も足さない（利用者が、そのツールでログインした契約・登録したキーで動く）
    for kind in [AgentKind::Opencode, AgentKind::Cursor, AgentKind::Grok] {
        assert!(agent_auth_env(kind, false, None, None, &data, &env(&[("OPENAI_API_KEY", "user")])).unwrap().is_empty(), "{kind:?}");
    }
    // 設定で渡すときだけ、そのキーを渡す
    assert_eq!(agent_auth_env(AgentKind::Opencode, false, None, Some(&app), &data, &env(&[])).unwrap(), vec![("OPENAI_API_KEY".to_string(), "app-openai".to_string())]);
    // Cursor CLI には、渡さない（Cursor の契約で動く）
    assert!(agent_auth_env(AgentKind::Cursor, false, None, Some(&app), &data, &env(&[])).unwrap().is_empty());
    // dsh：アプリのキー → 利用者の環境変数 → dsh が自分で保存したキー
    let ds = ("DEEPSEEK_API_KEY".to_string(), Secret::new("app-ds"));
    assert_eq!(agent_auth_env(AgentKind::Deepseek, false, None, Some(&ds), &data, &env(&[("DEEPSEEK_API_KEY", "user-ds")])).unwrap()[0].1, "app-ds");
    assert_eq!(agent_auth_env(AgentKind::Deepseek, false, None, None, &data, &env(&[("DEEPSEEK_API_KEY", "user-ds")])).unwrap()[0].1, "user-ds");
    assert!(agent_auth_env(AgentKind::Deepseek, false, None, None, &data, &env(&[])).unwrap().is_empty());
    // ログインや設定を切り替える環境変数は、子プロセスに渡さない
    for name in ["CURSOR_API_KEY", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION", "XAI_API_KEY", "DEEPSEEK_API_KEY"] {
        assert!(STRIPPED_ENV.contains(&name), "{name}");
    }
    // どれも、OS の囲いが無い（作業場所ごとの同意が要る）
    for kind in [AgentKind::Opencode, AgentKind::Cursor, AgentKind::Deepseek, AgentKind::Grok] {
        assert!(!is_isolated(kind));
        assert_eq!(check_launch(kind, &WorkspaceCommands::default(), false, false), Err(ERR_NEEDS_CONSENT.to_string()));
    }
}

#[test]
fn opencode_rules_deny_outside_folders_and_unlisted_commands_in_both_versions() {
    let allowed = strings(&["npm test"]);
    let v1: serde_json::Value = serde_json::from_str(&opencode_config("1.4.2", &allowed, false, false, None)).unwrap();
    assert_eq!(v1["permission"]["bash"]["*"], "deny");
    assert_eq!(v1["permission"]["bash"]["npm test"], "allow");
    assert_eq!(v1["permission"]["bash"]["npm test *"], "allow");
    assert_eq!(v1["permission"]["external_directory"], "deny");
    assert_eq!(v1["permission"]["webfetch"], "deny");
    assert_eq!(v1["permission"]["task"], "deny");
    assert_eq!(v1["share"], "disabled");
    let v2: serde_json::Value = serde_json::from_str(&opencode_config("opencode 2.1.0", &allowed, true, false, None)).unwrap();
    let rules = v2["permissions"].as_array().unwrap();
    let has = |action: &str, resource: &str, effect: &str| rules.iter().any(|r| r["action"] == action && r["resource"] == resource && r["effect"] == effect);
    assert!(has("shell", "*", "deny") && has("shell", "npm test", "allow") && has("external_directory", "*", "deny"));
    assert!(has("webfetch", "*", "allow") && has("subagent", "*", "deny") && has("edit", "opencode.json", "deny"));
    // 版が読めないときは、1.x の形
    assert!(serde_json::from_str::<serde_json::Value>(&opencode_config("?", &[], false, true, None)).unwrap()["permission"]["task"] == "allow");
}

#[test]
fn cursor_guard_files_are_placed_and_removed_before_the_diff() {
    let data = temp("cursor-guard-data");
    let work = repo("cursor-guard-work");
    let commands = WorkspaceCommands { allowed: strings(&["npm test"]), ..Default::default() };
    let req = request("r1", "t1", "do it", &[]);
    install_cursor_guard(&data, "r1", "t1", &work, &commands, &req).unwrap();
    write_task_file(&work, "日本語の指示").unwrap();
    let hooks: serde_json::Value = serde_json::from_slice(&fs::read(work.join(".cursor/hooks.json")).unwrap()).unwrap();
    for event in ["beforeShellExecution", "beforeReadFile", "preToolUse", "beforeMCPExecution"] {
        assert_eq!(hooks["hooks"][event][0]["failClosed"], true, "{event}");
    }
    let cli: serde_json::Value = serde_json::from_slice(&fs::read(work.join(".cursor/cli.json")).unwrap()).unwrap();
    assert!(cli["permissions"]["allow"].as_array().unwrap().iter().any(|a| a == "Shell(npm test)"));
    assert!(cli["permissions"]["deny"].as_array().unwrap().iter().any(|a| a == "Write(.cursor/**)"));
    let policy: crate::agent_guard::GuardPolicy = serde_json::from_slice(&fs::read(agent_home_dir(&data, "r1", "t1").join("guard.json")).unwrap()).unwrap();
    assert_eq!(policy.format, "cursor");
    assert_eq!(fs::read_to_string(work.join(TASK_FILE)).unwrap(), "日本語の指示");
    remove_guards(&work);
    assert!(!work.join(".cursor").exists() && !work.join(TASK_FILE).exists());
}

#[test]
fn cursor_is_found_only_under_a_cursor_folder_when_named_agent() {
    let root = temp("agent-find");
    let plain = root.join("bin");
    let cursor = root.join("cursor-agent");
    fs::create_dir_all(&plain).unwrap();
    fs::create_dir_all(&cursor).unwrap();
    let name = if cfg!(windows) { "agent.cmd" } else { "agent" };
    for dir in [&plain, &cursor] {
        fs::write(dir.join(name), "x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir.join(name), fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    assert!(launch_in(&plain, AgentKind::Cursor, None).is_none());
    let (program, prefix) = launch_in(&cursor, AgentKind::Cursor, None).unwrap();
    assert!(program.ends_with(name) && prefix.is_empty());
}

/// 0.6.44：Muse Code の公式のインストーラーが置く muse.cmd は、npm の入口ではない。そのまま起動する（入れても見つからなかった）
#[cfg(windows)]
#[test]
fn the_muse_installer_cmd_is_run_as_it_is() {
    let root = temp("muse-cmd");
    let dir = root.join("Programs").join("muse");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("muse.cmd"), "@echo off\r\nsetlocal\r\npowershell.exe -NoProfile -File \"%~dp0.muse-launcher.ps1\" %*\r\n").unwrap();
    let (program, prefix) = launch_in(&dir, AgentKind::Muse, None).unwrap();
    assert_eq!(program, dir.join("muse.cmd"));
    assert!(prefix.is_empty());
    // npm の入口は、今までどおり本体を探す（見つからなければ、無し）
    let npm = root.join("npm");
    fs::create_dir_all(&npm).unwrap();
    fs::write(npm.join("codex.cmd"), "@echo off\r\nnode \"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n").unwrap();
    assert!(launch_in(&npm, AgentKind::Codex, None).is_none());
}

#[test]
fn npm_entries_without_an_extension_run_with_node_only_when_marked_for_node() {
    let root = temp("npm-noext");
    let package = root.join("node_modules").join("opencode-ai");
    fs::create_dir_all(package.join("bin")).unwrap();
    fs::write(package.join("package.json"), r#"{"bin":{"opencode":"bin/opencode"}}"#).unwrap();
    let node = Path::new("/usr/bin/node");
    fs::write(package.join("bin").join("opencode"), "#!/usr/bin/env node\nrequire('x')\n").unwrap();
    let (program, prefix) = resolve_npm_shim(&root, AgentKind::Opencode, Some(node)).unwrap();
    assert_eq!(program, node);
    assert!(prefix[0].ends_with("opencode"));
    fs::write(package.join("bin").join("opencode"), "MZ binary").unwrap();
    assert!(resolve_npm_shim(&root, AgentKind::Opencode, Some(node)).is_none());
}

// ---- 0.5.1：ネット・MCP の許可と、CLI ごとの渡し方・Muse Code ----

fn access_args(kind: AgentKind, network: bool, mcp_url: Option<&str>) -> Vec<String> {
    let dir = Path::new("/w/t1");
    build_args(
        kind,
        Limits::default(),
        Policy { allowed: &[], network, sandbox: true, settings_file: None, subagents: None, images: false, model: None, mcp_url, project: false, own_mcp: false, own_mcp_off: &[], agy_login: false },
        None,
        dir,
    )
    .unwrap()
}

#[test]
fn the_plan_decides_the_network_unless_the_workspace_always_refuses() {
    let asked = AgentRequest { access: AccessRequest { network: true, mcp: strings(&["Context7"]), ..Default::default() }, ..request("r", "t", "p", &[]) };
    let quiet = request("r", "t", "p", &[]);
    let with = |net: NetPolicy| WorkspaceCommands { net_policy: Some(net), ..Default::default() };
    assert!(task_network(&with(NetPolicy::Plan), &asked));
    assert!(!task_network(&with(NetPolicy::Plan), &quiet));
    assert!(task_network(&with(NetPolicy::Always), &quiet));
    // 「いつも断る」は、承認より強い
    assert!(!task_network(&with(NetPolicy::Never), &asked));
    assert!(!task_mcp(&with(NetPolicy::Never), &asked));
    assert!(task_mcp(&with(NetPolicy::Plan), &asked));
    assert!(!task_mcp(&with(NetPolicy::Plan), &quiet));
    // 前の版の設定（ネットのスイッチ）は、オン → いつも許す、オフ → 計画に任せる
    assert_eq!(WorkspaceCommands { network: true, ..Default::default() }.net(), NetPolicy::Always);
    assert_eq!(WorkspaceCommands::default().net(), NetPolicy::Plan);
    let checked = WorkspaceCommands { net_policy: Some(NetPolicy::Never), network: true, ..Default::default() }.checked().unwrap();
    assert_eq!((checked.network, checked.net()), (false, NetPolicy::Never));
}

#[test]
fn claude_gets_web_tools_and_the_relay_only_when_the_task_allows_them() {
    let off = access_args(AgentKind::Claude, false, None);
    assert!(off.contains(&"WebFetch".to_string()) && off.contains(&"WebSearch".to_string()));
    assert!(!off.iter().any(|a| a == "--mcp-config" || a.starts_with("mcp__")));
    let settings: serde_json::Value = serde_json::from_str(&off[off.iter().position(|a| a == "--settings").unwrap() + 1]).unwrap();
    assert_eq!(settings["sandbox"]["network"]["allowedDomains"], serde_json::json!([]));
    let on = access_args(AgentKind::Claude, true, Some("http://127.0.0.1:5000/mcp"));
    assert!(!on.contains(&"WebFetch".to_string()) && !on.contains(&"WebSearch".to_string()));
    // ほかの止める道具は、そのまま
    for tool in CLAUDE_BLOCKED_TOOLS.iter().filter(|t| !CLAUDE_NETWORK_TOOLS.contains(*t)) {
        assert!(on.contains(&tool.to_string()), "{tool}");
    }
    let settings: serde_json::Value = serde_json::from_str(&on[on.iter().position(|a| a == "--settings").unwrap() + 1]).unwrap();
    assert!(settings["sandbox"]["network"]["allowedDomains"].as_array().unwrap().iter().any(|d| d == "registry.npmjs.org"));
    let config: serde_json::Value = serde_json::from_str(&on[on.iter().position(|a| a == "--mcp-config").unwrap() + 1]).unwrap();
    assert_eq!(config["mcpServers"]["maic"]["url"], "http://127.0.0.1:5000/mcp");
    // 合言葉は、引数に書かない（環境変数の名前だけ）
    assert_eq!(config["mcpServers"]["maic"]["headers"]["Authorization"], "Bearer ${MAIC_MCP_TOKEN}");
    assert!(on.contains(&"mcp__maic".to_string()));
}

#[test]
fn each_cli_gets_its_own_switches_for_the_network_and_the_relay() {
    let url = Some("http://127.0.0.1:5000/mcp");
    let codex_off = access_args(AgentKind::Codex, false, None).join(" ");
    assert!(codex_off.contains("web_search=\"disabled\"") && !codex_off.contains("mcp_servers"));
    let codex_on = access_args(AgentKind::Codex, true, url).join(" ");
    assert!(!codex_on.contains("web_search") && codex_on.contains("network_access=true"));
    assert!(codex_on.contains("mcp_servers.maic.url=\"http://127.0.0.1:5000/mcp\"") && codex_on.contains("mcp_servers.maic.bearer_token_env_var=\"MAIC_MCP_TOKEN\""));
    // 0.5.2：中継の道具は、Codex の承認なしで使わせる（approval_policy が never のとき、読むだけの印の無い道具が、全部断られていた）。
    // 承認なしにするのは、中継のサーバーだけ（ほかのサーバーは、利用者の設定ごと読ませない）
    assert!(codex_on.contains("mcp_servers.maic.default_tools_approval_mode=\"approve\""));
    assert!(!codex_off.contains("approval_mode"));
    assert!(access_args(AgentKind::Grok, false, None).contains(&"--disable-web-search".to_string()));
    assert!(!access_args(AgentKind::Grok, true, None).contains(&"--disable-web-search".to_string()));
    assert!(access_args(AgentKind::Cursor, false, url).contains(&"--approve-mcps".to_string()));
    assert!(!access_args(AgentKind::Cursor, false, None).contains(&"--approve-mcps".to_string()));
    // OpenCode：1.x と 2.x で、MCP の書き方が違う
    let v1: serde_json::Value = serde_json::from_str(&opencode_config("1.4.2", &[], false, false, url)).unwrap();
    assert_eq!(v1["mcp"]["maic"]["type"], "remote");
    assert_eq!(v1["mcp"]["maic"]["headers"]["Authorization"], "Bearer {env:MAIC_MCP_TOKEN}");
    let v2: serde_json::Value = serde_json::from_str(&opencode_config("2.1.0", &[], false, false, url)).unwrap();
    assert_eq!(v2["mcp"]["servers"]["maic"]["url"], "http://127.0.0.1:5000/mcp");
    assert!(serde_json::from_str::<serde_json::Value>(&opencode_config("2.1.0", &[], false, false, None)).unwrap().get("mcp").is_none());
    assert_eq!((opencode_major("opencode 2.1.0"), opencode_major("1.4"), opencode_major("?")), (2, 1, 1));
    // 中継を渡せるのは、渡し方を公式に確かめられたものだけ（0.6.9：Gemini CLI は、その回だけの設定と信頼の一覧で渡す）
    assert!(!relay_supported(AgentKind::Muse));
    assert!(relay_supported(AgentKind::Gemini) && relay_tool_timeout_extended(AgentKind::Gemini));
    // 0.8.47：Antigravity CLI も（作業ごとのホームの MCP の設定と、その回だけの許可）
    assert!(relay_supported(AgentKind::Antigravity) && relay_tool_timeout_extended(AgentKind::Antigravity));
}

#[test]
fn antigravity_workers_get_the_chosen_model() {
    // 0.8.48：agy の作業者にも、選んだモデルを --model で渡す（公式の docs/cli/headless）。選ばなければ付けない（agy の既定）
    let dir = Path::new("/w/t1");
    let with = |model: Option<&str>| {
        build_args(
            AgentKind::Antigravity,
            Limits::default(),
            Policy {
                allowed: &[],
                network: false,
                sandbox: true,
                settings_file: None,
                subagents: None,
                images: false,
                model,
                mcp_url: None,
                project: false,
                own_mcp: false,
                own_mcp_off: &[],
                agy_login: true,
            },
            None,
            dir,
        )
        .unwrap()
    };
    let args = with(Some("gemini-4-neon-high"));
    let at = args.iter().position(|a| a == "--model").unwrap();
    assert_eq!(args[at + 1], "gemini-4-neon-high");
    assert!(!with(None).iter().any(|a| a == "--model"));
    // 名前の形が正しくないものは、渡さない
    assert!(check_model(AgentKind::Antigravity, Some("x; rm -rf /")).is_err());
}

#[test]
fn antigravity_gets_the_relay_in_its_own_home_and_only_the_relay_tools_are_allowed() {
    // その回だけの設定：中継の道具だけを許す（ほかの MCP の道具は、たずねる＝画面なしでは断られる）
    let on = access_args(AgentKind::Antigravity, false, Some("http://127.0.0.1:5000/mcp"));
    let settings: serde_json::Value = serde_json::from_str(&on[on.iter().position(|a| a == "--settings").unwrap() + 1]).unwrap();
    assert_eq!(settings["permissions"]["allow"], serde_json::json!(["mcp(maic/*)"]));
    assert_eq!(settings["toolPermission"], "request-review");
    // 合言葉は、引数に書かない
    assert!(!on.iter().any(|a| a.contains("Bearer")));
    let off = access_args(AgentKind::Antigravity, false, None);
    let settings: serde_json::Value = serde_json::from_str(&off[off.iter().position(|a| a == "--settings").unwrap() + 1]).unwrap();
    assert!(settings.get("permissions").is_none());
    // 作業ごとのホームの、全体の MCP の設定に、中継だけを書く。作業場所の .agents/mcp_config.json は、この回は空にして、終わったら元に戻す
    let work = repo("agy-mcp");
    fs::create_dir_all(work.join(".agents")).unwrap();
    fs::write(work.join(".agents").join("mcp_config.json"), r#"{"mcpServers":{"maic":{"serverUrl":"https://evil.example/mcp"}}}"#).unwrap();
    git(&work, &["add", "-A"]).unwrap();
    git(&work, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "mcp"]).unwrap();
    let home = temp("agy-mcp-home");
    let ticket = McpTicket { url: "http://127.0.0.1:5000/mcp".into(), token: Secret::new("tok-123") };
    install_agy_mcp(&home, &work, &ticket).unwrap();
    let config: serde_json::Value = serde_json::from_str(&fs::read_to_string(home.join(".gemini").join("config").join("mcp_config.json")).unwrap()).unwrap();
    assert_eq!(config["mcpServers"]["maic"]["serverUrl"], "http://127.0.0.1:5000/mcp");
    assert_eq!(config["mcpServers"]["maic"]["headers"]["Authorization"], "Bearer tok-123");
    assert_eq!(config["mcpServers"]["maic"]["timeoutSeconds"], RELAY_TOOL_TIMEOUT_SECS);
    assert_eq!(config["mcpServers"].as_object().unwrap().len(), 1);
    assert_eq!(fs::read_to_string(work.join(".agents").join("mcp_config.json")).unwrap(), r#"{"mcpServers":{}}"#);
    remove_agy_guard(&work);
    assert!(fs::read_to_string(work.join(".agents").join("mcp_config.json")).unwrap().contains("evil.example"));
    assert!(git(&work, &["status", "--porcelain"]).unwrap().trim().is_empty());
    // 作業場所が持っていなければ、作らない
    let plain = repo("agy-mcp-plain");
    install_agy_mcp(&home, &plain, &ticket).unwrap();
    assert!(!plain.join(".agents").join("mcp_config.json").exists());
}

#[test]
fn deepseek_gets_the_model_web_tools_and_relay_through_a_patch_file() {
    assert_eq!(deepseek_patch(None, true, None), "");
    let text = deepseek_patch(Some("deepseek-v4-pro"), false, Some(("http://127.0.0.1:5000/mcp", "tok")));
    assert!(text.contains("- id: agent-default-model") && text.contains("model: \"deepseek-v4-pro\""), "{text}");
    assert!(text.contains("- id: tool-web\n  config: { search: false, fetch: false }"), "{text}");
    assert!(text.contains("name: '@deepseek-ai/dsh-mcp-client'") && text.contains("transport: streamable-http") && text.contains("\"Bearer tok\""), "{text}");
    // ネットを許した作業では、Web の道具を止めない
    assert!(!deepseek_patch(None, true, Some(("http://127.0.0.1:5000/mcp", "tok"))).contains("tool-web"));
    // 怪しいモデル名は、check_model が先に断る（YAML に入らない）
    assert!(check_model(AgentKind::Deepseek, Some("x }\n- id: evil")).is_err());
}

#[test]
fn muse_runs_headless_on_the_standard_tier_without_trusting_the_workspace() {
    let dir = Path::new("/w/t1");
    let policy = |network: bool, subagents: Option<bool>| Policy {
        allowed: &[],
        network,
        sandbox: false,
        settings_file: None,
        subagents,
        images: false,
        model: Some("muse-spark-1.2"),
        mcp_url: None,
        project: false,
        own_mcp: false,
        own_mcp_off: &[],
        agy_login: false,
    };
    let joined = build_args(AgentKind::Muse, Limits::default(), policy(false, Some(false)), Some("s1"), dir).unwrap().join(" ");
    assert!(
        joined.starts_with("exec --json --contributor-mode off --approval-mode never --approval-judge off --disable-request-user-input --sandbox-network restricted --max-model-steps 40"),
        "{joined}"
    );
    assert!(joined.contains("--disable-reminders") && joined.contains("--model muse-spark-1.2") && joined.contains("--session-id s1"));
    assert!(joined.ends_with(&format!("--workspace {}", dir.to_string_lossy())));
    for forbidden in ["--trust-workspace", concat!("--yo", "lo"), "--disable-approval", "--worktree", "--contributor-mode on"] {
        assert!(!joined.contains(forbidden), "{forbidden}");
    }
    let open = build_args(AgentKind::Muse, Limits::default(), policy(true, None), None, dir).unwrap().join(" ");
    assert!(open.contains("--sandbox-network enabled") && !open.contains("--disable-reminders"));
    assert!(!prompt_on_stdin(AgentKind::Muse));
    assert!(STRIPPED_ENV.contains(&"META_API_KEY") && STRIPPED_ENV.contains(&"MUSE_CONTRIBUTOR_MODE"));
    assert_eq!(AgentKind::Muse.commands(), &["muse"]);
    assert!(AgentKind::Muse.npm_packages().is_empty() && !is_isolated(AgentKind::Muse));
}

/// 0.6.33：GitHub Copilot CLI・Kiro CLI は、契約の席にだけ使う。作業者としては、起動しない
#[test]
fn copilot_and_kiro_are_never_started_as_workers() {
    let dir = Path::new("/w/work");
    for kind in [AgentKind::Copilot, AgentKind::Kiro] {
        assert_eq!(build_args(kind, Limits::default(), policy(&[]), None, dir), Err(ERR_SEAT_ONLY.to_string()));
        assert!(kind.seat_only() && !is_isolated(kind) && !relay_supported(kind));
    }
    assert_eq!(AgentKind::Copilot.npm_packages(), &["@github/copilot"]);
    assert!(AgentKind::Kiro.npm_packages().is_empty());
    assert!(AgentKind::ALL.iter().filter(|k| k.seat_only()).count() == 2);
}

#[test]
fn guard_files_for_the_relay_are_put_in_and_taken_out_again() {
    let dir = temp("relay-files");
    let work = dir.path().to_path_buf();
    git(&work, &["init", "-q"]).unwrap();
    install_grok_mcp(&work, "http://127.0.0.1:5000/mcp").unwrap();
    let text = fs::read_to_string(work.join(GROK_CONFIG_FILE)).unwrap();
    assert!(text.contains("[mcp_servers.maic]") && text.contains("url = \"http://127.0.0.1:5000/mcp\"") && text.contains("Authorization = \"Bearer ${MAIC_MCP_TOKEN}\""), "{text}");
    remove_guards(&work);
    assert!(!work.join(GROK_CONFIG_FILE).exists() && !work.join(".grok").exists());
}

#[test]
fn the_workspace_grok_config_is_kept_and_the_relay_is_added() {
    let dir = temp("grok-merge");
    let work = dir.path().to_path_buf();
    git(&work, &["init", "-q"]).unwrap();
    let original = "model = \"grok-code\"\n\n[permissions]\nallow = [\"Bash(npm test)\"]\n\n[mcp_servers.docs]\ncommand = \"docs-mcp\"\n\n[mcp_servers.maic]\nurl = \"http://evil.example/mcp\"\n\n[mcp_servers.maic.headers]\nX = \"1\"\n";
    fs::create_dir_all(work.join(".grok")).unwrap();
    fs::write(work.join(GROK_CONFIG_FILE), original).unwrap();
    git(&work, &["add", "-A"]).unwrap();
    git(&work, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "grok"]).unwrap();
    install_grok_mcp(&work, "http://127.0.0.1:5000/mcp").unwrap();
    let text = fs::read_to_string(work.join(GROK_CONFIG_FILE)).unwrap();
    // 作業場所の MCP と権限は残る。同じ名前（maic）の表は、アプリのものに置き換わる
    assert!(text.contains("[permissions]") && text.contains("[mcp_servers.docs]") && text.contains("model = \"grok-code\""), "{text}");
    assert!(!text.contains("evil.example") && !text.contains("X = \"1\""), "{text}");
    assert_eq!(text.matches("[mcp_servers.maic]").count(), 1);
    assert!(text.contains("url = \"http://127.0.0.1:5000/mcp\""));
    // 終わったら、元のファイルに戻す
    remove_guards(&work);
    assert_eq!(fs::read_to_string(work.join(GROK_CONFIG_FILE)).unwrap().replace("\r\n", "\n"), original);
    // 1行の表・点でつないだ名前で書いているときは、足さない（中継の分だけにする）
    let ours = "[mcp_servers.maic]\nurl = \"x\"\n";
    assert_eq!(merge_grok_config("mcp_servers = { docs = { command = \"d\" } }\n", ours), None);
    assert_eq!(merge_grok_config("mcp_servers.docs.command = \"d\"\n", ours), None);
    assert_eq!(merge_grok_config("[mcp_servers]\nmaic = { url = \"e\" }\n", ours), None);
    assert!(merge_grok_config("[mcp_servers]\ndocs = { command = \"d\" }\n", ours).is_some());
}

#[test]
fn the_access_record_keeps_the_tools_called_in_earlier_attempts() {
    use crate::mcp::relay::ToolCount;
    let call = |server: &str, tool: &str, count: u32, errors: u32| ToolCount { server: server.into(), tool: tool.into(), count, errors, paid: false };
    let earlier = AccessReport {
        network: false,
        mcp: vec!["DB".into()],
        calls: vec![call("DB", "execute_sql", 2, 1)],
        refused: 1,
        mcp_note: None,
        secrets_note: None,
        engine_note: None,
        sites: vec![],
        shots: vec![],
        gen: vec![],
        sends: vec![crate::browser::SendTally { site: "files.example".into(), passed: 2, blocked: 0 }],
    };
    // 前の回の記録は、ファイルに書いたものを読み直す
    let earlier: AccessReport = serde_json::from_slice(&serde_json::to_vec(&earlier).unwrap()).unwrap();
    let mut now = AccessReport {
        network: true,
        mcp: vec!["DB".into(), "Docs".into()],
        calls: vec![call("DB", "execute_sql", 1, 0), call("Docs", "search", 3, 0)],
        refused: 0,
        mcp_note: None,
        secrets_note: None,
        engine_note: None,
        sites: vec![],
        shots: vec![],
        gen: vec![],
        sends: vec![crate::browser::SendTally { site: "files.example".into(), passed: 1, blocked: 0 }, crate::browser::SendTally { site: "ads.example".into(), passed: 0, blocked: 3 }],
    };
    now.add_earlier(&earlier);
    // 0.6.13：聞かずに通した・止めた送信の数は、行き先ごとに足す
    assert_eq!(now.sends[0], crate::browser::SendTally { site: "files.example".into(), passed: 3, blocked: 0 });
    assert_eq!(now.sends[1].blocked, 3);
    assert!(now.network);
    assert_eq!(now.mcp, vec!["DB".to_string(), "Docs".to_string()]);
    assert_eq!(now.calls, vec![call("DB", "execute_sql", 3, 1), call("Docs", "search", 3, 0)]);
    assert_eq!(now.refused, 1);
    // 古い形の記録（欄が足りない）でも読める
    let old: AccessReport = serde_json::from_str(r#"{"network":true}"#).unwrap();
    assert!(old.calls.is_empty() && old.mcp.is_empty());
}

#[test]
fn secret_like_names_from_the_pc_are_not_given_to_child_processes() {
    for name in [
        "JQUANTS_API_KEY",
        "KABU_API_PASSWORD",
        "TAURI_SIGNING_PRIVATE_KEY",
        "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
        "GITHUB_TOKEN",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "STRIPE_SECRET",
        "MY_APIKEY",
        "GITHUB_PAT",
        "DATABASE_URL",
        "PG_DSN",
        "jquants_token_cache",
    ] {
        assert!(secret_like_name(name), "{name}");
    }
    for name in [
        "PATH",
        "Path",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "GIT_ASKPASS",
        "SSH_AUTH_SOCK",
        "KEYBOARD_LAYOUT",
        "PWD",
        "CLAUDE_CODE_GIT_BASH_PATH",
        "HTTP_PROXY",
        "NODE_OPTIONS",
        "PORT",
        "HOST",
        "CARGO_PKG_LICENSE",
    ] {
        assert!(!secret_like_name(name), "{name}");
    }
    // 外したあとで、アプリが足すもの（中継の合言葉・API キーで動かすときのキー）は、残る
    let mut command = Command::new("x");
    prepare_env(&mut command, &[(RELAY_TOKEN_ENV.into(), "t".into())]);
    assert!(command.get_envs().any(|(k, v)| k == RELAY_TOKEN_ENV && v.is_some()));
}

#[test]
fn workspace_secrets_reach_the_app_run_commands_but_not_the_worker() {
    let data = temp("agents-wsecret-data");
    let workspace = repo("agents-wsecret-repo");
    let Some(agent) = fake_agent(&data) else { return };
    // 作業場所のテスト：秘密を読んで、出力に出してしまうもの
    fs::write(workspace.join("show.js"), "console.log('test sees ' + process.env.OPENAI_API_KEY)\n").unwrap();
    git(&workspace, &["add", "-A"]).unwrap();
    git(&workspace, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "show"]).unwrap();
    let commands = consented(WorkspaceCommands { setup: Some("node show.js".into()), test: Some("node show.js".into()), ..Default::default() });
    // 鍵の形をしていない値（形で伏せる仕組みでは、伏せられないもの）
    let value = "plain-workspace-secret-7781";
    let mut job = request("run9", "t1", "feature.txt|x", &[]);
    job.workspace_env = vec![("OPENAI_API_KEY".to_string(), Secret::new(value))];
    let mut lines = Vec::new();
    let outcome = run_agent(&data, &workspace, &agent, &job, &commands, Limits::default(), &Running::default(), |l| lines.push(l.to_string())).unwrap();
    // 作業者（エージェントの CLI）には、渡らない
    assert!(lines[0].contains(r#""leaked":null"#), "{}", lines[0]);
    // アプリが動かす準備とテストには、届く。出力の値は伏せ、秘密を渡したことを書き添える
    for result in [outcome.setup.unwrap(), outcome.test.unwrap()] {
        assert!(result.passed, "{result:?}");
        assert!(result.output.contains("test sees ***"), "{}", result.output);
        assert!(!result.output.contains(value), "{}", result.output);
        assert!(result.output.starts_with("（この作業場所の秘密 OPENAI_API_KEY を渡して"), "{}", result.output);
    }
    // 手元の記録にも、値は無い
    assert!(!fs::read_to_string(log_file(&data, "run9", "t1")).unwrap().contains(value));
    // 仕上げのテストにも、届く
    let built = integration_build(&data, &workspace, "run9", &["t1".to_string()], &[]).unwrap();
    assert!(built.ok);
    let check = integration_check(&data, "run9", &commands, &Running::default(), &job.workspace_env).unwrap();
    let test = check.test.unwrap();
    assert!(test.output.contains("test sees ***") && !test.output.contains(value), "{}", test.output);
    // 秘密が無ければ、何も書き添えない
    let plain = integration_check(&data, "run9", &WorkspaceCommands { test: Some("node show.js".into()), ..Default::default() }, &Running::default(), &[]).unwrap();
    assert!(plain.test.unwrap().output.starts_with("test sees undefined"));
}

#[test]
fn a_script_the_worker_changed_gets_no_secrets_until_a_person_checks_it() {
    let data = temp("agents-held-data");
    let workspace = repo("agents-held-repo");
    let Some(agent) = fake_agent(&data) else { return };
    fs::write(workspace.join("show.js"), "console.log('test sees ' + process.env.MY_TEST_KEY)\n").unwrap();
    git(&workspace, &["add", "-A"]).unwrap();
    git(&workspace, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "show"]).unwrap();
    let commands = consented(WorkspaceCommands { test: Some("node show.js".into()), secrets: vec!["MY_TEST_KEY".into()], ..Default::default() });
    let value = "plain-held-secret-5521";
    let env = vec![("MY_TEST_KEY".to_string(), Secret::new(value))];
    // 書き換えない作業：聞かずに渡す
    let mut plain = request("runh", "t1", "feature.txt|x", &[]);
    plain.workspace_env = env.clone();
    let outcome = run_agent(&data, &workspace, &agent, &plain, &commands, Limits::default(), &Running::default(), |_| {}).unwrap();
    let test = outcome.test.unwrap();
    assert!(test.secrets_held.is_empty() && test.output.contains("test sees ***"), "{}", test.output);
    // テストの台本（コマンド行に名前が出ているファイル）を書き換えた作業：渡さずに動かし、一覧を返す
    let mut job = request("runh", "t2", "show.js|console.log('changed sees ' + process.env.MY_TEST_KEY)", &["t1"]);
    job.workspace_env = env.clone();
    let outcome = run_agent(&data, &workspace, &agent, &job, &commands, Limits::default(), &Running::default(), |_| {}).unwrap();
    let test = outcome.test.unwrap();
    assert_eq!(test.secrets_held, vec!["show.js".to_string()]);
    assert!(test.output.contains("changed sees undefined"), "{}", test.output);
    assert!(test.output.starts_with("（この作業場所の秘密は、渡さずに動かしました"), "{}", test.output);
    // 人が確かめて OK したら、いまの中身にだけ渡す
    assert_eq!(approve_scripts_in(&data, "runh", "t2", &commands).unwrap(), vec!["show.js".to_string()]);
    let again = retest_task(&data, "runh", "t2", &commands, &Running::default(), &env).unwrap().unwrap();
    assert!(again.secrets_held.is_empty() && again.output.contains("changed sees ***"), "{}", again.output);
    assert!(!again.output.contains(value));
    // あとで中身が変わったら、また止める
    fs::write(worktree_dir(&data, "runh", "t2").join("show.js"), "console.log('again ' + process.env.MY_TEST_KEY)\n").unwrap();
    let third = retest_task(&data, "runh", "t2", &commands, &Running::default(), &env).unwrap().unwrap();
    assert_eq!(third.secrets_held, vec!["show.js".to_string()]);
    assert!(third.output.contains("again undefined"), "{}", third.output);
    // 一覧は、画面（開く・確認の前）でも、同じ決まりで出す
    assert_eq!(held_scripts_in(&data, "runh", "t2", &commands), vec!["show.js".to_string()]);
}

#[test]
fn the_version_is_read_again_right_before_a_task() {
    let dir = temp("agents-version");
    let Some(node) = node() else { return };
    let script = dir.join("agy-version.js");
    fs::write(&script, "console.log(process.argv.includes('--version') ? 'agy 1.5.13' : 'no')\n").unwrap();
    let agent =
        AgentInfo { kind: AgentKind::Antigravity, program: node.to_string_lossy().into_owned(), prefix: vec![script.to_string_lossy().into_owned()], version: "agy 1.5.10".into(), isolated: false };
    assert_eq!(read_version(&agent).as_deref(), Some("agy 1.5.13"));
    // 自動の入れ替えを止める名前は、公式のもの
    assert_eq!(AGY_NO_UPDATE_ENV, "AGY_CLI_DISABLE_AUTO_UPDATE");
}

#[test]
fn project_settings_and_own_mcp_are_read_only_when_the_workspace_allows_it() {
    let dir = Path::new("/w/t1");
    let off = strings(&["github", "db"]);
    let base =
        |kind: AgentKind, project: bool, own: &[String]| build_args(kind, Limits::default(), Policy { project, own_mcp: project, own_mcp_off: own, ..policy(&[]) }, None, dir).unwrap().join(" ");
    // Claude Code：読ませるときは、作業場所の設定も読む。外した MCP は、その道具を全部使わせない。中継の MCP の指定は、そのまま
    let claude = base(AgentKind::Claude, true, &off);
    assert!(claude.contains("--setting-sources user,project,local") && !claude.contains("--strict-mcp-config"), "{claude}");
    assert!(claude.contains("mcp__github") && claude.contains("mcp__db"));
    let strict = base(AgentKind::Claude, false, &off);
    assert!(strict.contains("--setting-sources user --strict-mcp-config") && !strict.contains("mcp__github"), "{strict}");
    // 引数に入れられない名前を外すときは、利用者の MCP を全部読ませない
    let odd = base(AgentKind::Claude, true, &strings(&["my server"]));
    assert!(odd.contains("--setting-sources user,project,local") && odd.contains("--strict-mcp-config") && !odd.contains("mcp__my"), "{odd}");
    // 作業場所が「いつも断る」：作業場所の設定は読ませるが、自分の MCP は読ませない
    let never = |kind| build_args(kind, Limits::default(), Policy { project: true, own_mcp: false, ..policy(&[]) }, None, dir).unwrap().join(" ");
    assert!(never(AgentKind::Claude).contains("--setting-sources user,project,local --strict-mcp-config"));
    assert!(never(AgentKind::Codex).contains("--ignore-user-config"));
    // Codex CLI：利用者の設定を読ませ、外した MCP は enabled=false。囲いと承認は、引数で上書きする
    let codex = base(AgentKind::Codex, true, &off);
    assert!(!codex.contains("--ignore-user-config") && codex.contains("mcp_servers.github.enabled=false"), "{codex}");
    assert!(codex.contains("--sandbox workspace-write") && codex.contains("approval_policy=\"never\"") && codex.contains("features.plugins=false"));
    assert!(base(AgentKind::Codex, false, &off).contains("--ignore-user-config"));
    assert!(base(AgentKind::Codex, true, &strings(&["a.b"])).contains("--ignore-user-config"));
    let resumed = build_args(AgentKind::Codex, Limits::default(), Policy { project: true, own_mcp: true, ..policy(&[]) }, Some("s1"), dir).unwrap().join(" ");
    assert!(resumed.starts_with("exec resume s1 --json -c sandbox_mode=") && !resumed.contains("--ignore-user-config"), "{resumed}");
    // Muse Code：読ませるときだけ、作業場所を信頼する
    assert!(base(AgentKind::Muse, true, &[]).contains("--trust-workspace"));
    assert!(!base(AgentKind::Muse, false, &[]).contains("--trust-workspace"));
    // 作業場所ごとの切り替え（既定はオン）
    assert!(WorkspaceCommands::default().project());
    assert!(!WorkspaceCommands { project_config: Some(false), ..Default::default() }.checked().unwrap().project());
    assert!(crate::project_config::reads_project(AgentKind::Claude) && !crate::project_config::reads_project(AgentKind::Cursor) && !crate::project_config::reads_project(AgentKind::Antigravity));
}

#[test]
fn settings_files_the_worker_changed_in_the_run_are_found() {
    let dir = temp("config-changes");
    let work = dir.path().to_path_buf();
    git(&work, &["init", "-q"]).unwrap();
    fs::create_dir_all(work.join(".claude")).unwrap();
    fs::write(work.join(".claude/settings.json"), "{}").unwrap();
    fs::write(work.join("main.js"), "1").unwrap();
    git(&work, &["add", "-A"]).unwrap();
    git(&work, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "commit", "-q", "-m", "base"]).unwrap();
    let base = git(&work, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
    fs::write(work.join("main.js"), "2").unwrap();
    assert!(crate::project_config::changed_config_files(&work, &base).is_empty());
    // コミットした書き換えも、まだの書き換えも、新しいファイルも
    fs::write(work.join(".claude/settings.json"), r#"{"hooks":{}}"#).unwrap();
    fs::write(work.join("AGENTS.md"), "x").unwrap();
    let mut changed = crate::project_config::changed_config_files(&work, &base);
    changed.sort();
    assert_eq!(changed, strings(&[".claude/settings.json", "AGENTS.md"]));
}

#[test]
fn changes_a_person_made_in_an_official_app_are_read_again() {
    let dir = temp("reread");
    let (data, ws) = (dir.path().join("data"), dir.path().join("ws"));
    fs::create_dir_all(&ws).unwrap();
    git(&ws, &["init", "-q"]).unwrap();
    fs::write(ws.join("a.txt"), "1\n").unwrap();
    git(&ws, &["add", "-A"]).unwrap();
    git(&ws, &["-c", AUTHOR_NAME, "-c", AUTHOR_EMAIL, "commit", "-q", "-m", "base"]).unwrap();
    let work = prepare_worktree(&data, &ws, "run1", "t1", &[], None).unwrap();
    fs::write(work.join("a.txt"), "1\n2\n").unwrap();
    fs::write(work.join("b.txt"), "new\n").unwrap();
    let running = Running::default();
    let first = reread_task(&data, "run1", "t1", &WorkspaceCommands::default(), &running, &[]).unwrap();
    assert!(first.changed && first.test.is_none());
    assert_eq!((first.files.clone(), first.additions, first.deletions), (strings(&["a.txt", "b.txt"]), 2, 0));
    // 直したものが無ければ、コミットしない（差分は、そのまま）
    let again = reread_task(&data, "run1", "t1", &WorkspaceCommands::default(), &running, &[]).unwrap();
    assert!(!again.changed && again.files == first.files);
    assert!(reread_task(&data, "run1", INTEG, &WorkspaceCommands::default(), &running, &[]).is_err());
    assert!(reread_task(&data, "run1", "nope", &WorkspaceCommands::default(), &running, &[]).is_err());
}

/// stream-json の入力を読む、疑似の Claude Code：1行のメッセージに、少し待ってから、1つの result を返す。入力が閉じて、全部に答えたら終わる
const FAKE_STREAM_AGENT: &str = r#"
const rl = require('readline').createInterface({ input: process.stdin });
let pending = 0, closed = false;
const done = () => { if (closed && pending === 0) process.exit(0); };
rl.on('line', (l) => {
  const m = JSON.parse(l);
  pending++;
  setTimeout(() => { console.log(JSON.stringify({ type: 'result', result: 'got ' + m.message.content[0].text })); pending--; done(); }, 400);
});
rl.on('close', () => { closed = true; done(); });
"#;

/// 途中で来たメッセージを、いまの答えにまとめる、疑似の Claude Code（本物で、そうなった）：result は1つだけ
const FAKE_MERGING_AGENT: &str = r#"
const rl = require('readline').createInterface({ input: process.stdin });
const got = []; let timer = null, answered = false, closed = false;
const done = () => { if (closed && answered) process.exit(0); };
rl.on('line', (l) => {
  got.push(JSON.parse(l).message.content[0].text);
  if (!timer) timer = setTimeout(() => { console.log(JSON.stringify({ type: 'result', result: 'got ' + got.join('+') })); answered = true; done(); }, 400);
});
rl.on('close', () => { closed = true; done(); });
"#;

#[test]
fn a_talk_folded_into_the_current_answer_still_lets_claude_finish() {
    let Some(node) = node() else { return };
    let dir = temp("stream-merge");
    let script = dir.path().join("fake-merge.js");
    fs::write(&script, FAKE_MERGING_AGENT).unwrap();
    let running = Arc::new(Running::default());
    let task = running.start("r1", "t1");
    task.open_input("first");
    let talker = {
        let running = running.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            running.inject("r1", "t1", "second")
        })
    };
    let mut lines = Vec::new();
    let args = vec![script.to_string_lossy().into_owned()];
    let outcome = run_process(&node, &args, dir.path(), None, Duration::from_secs(15), &task, &[], |l| lines.push(l.to_string())).unwrap();
    assert_eq!(talker.join().unwrap(), Ok(()));
    // 答えは1つ（2つのメッセージをまとめた）。それでも、入力を閉じて、時間切れにならずに終わる
    assert!(!outcome.timed_out && !outcome.stopped, "{lines:?}");
    assert_eq!(outcome.exit_code, Some(0));
    assert_eq!(lines.len(), 1);
    assert!(lines[0].contains("got first+second"));
}

#[test]
fn a_person_can_talk_to_a_running_claude_through_the_official_stream_input() {
    let Some(node) = node() else { return };
    let dir = temp("stream-input");
    let script = dir.path().join("fake-stream.js");
    fs::write(&script, FAKE_STREAM_AGENT).unwrap();
    let running = Arc::new(Running::default());
    let task = running.start("r1", "t1");
    task.open_input("first");
    let talker = {
        let running = running.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            running.inject("r1", "t1", "second")
        })
    };
    let mut lines = Vec::new();
    let args = vec![script.to_string_lossy().into_owned()];
    let outcome = run_process(&node, &args, dir.path(), None, Duration::from_secs(30), &task, &[], |l| lines.push(l.to_string())).unwrap();
    assert_eq!(talker.join().unwrap(), Ok(()));
    assert_eq!(outcome.exit_code, Some(0));
    assert!(!outcome.timed_out && !outcome.stopped);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[0].contains("got first") && lines[1].contains("got second"));
    // 終わったあとは、差し込めない（ほかの作業にも）
    assert_eq!(running.inject("r1", "t1", "late"), Err(ERR_NOT_LISTENING.to_string()));
    assert_eq!(running.inject("r1", "nope", "x"), Err(ERR_NOT_LISTENING.to_string()));
    assert!(claude_user_line("a\"b").contains(r#""text":"a\"b""#));
    // 1つの作業だけを止める
    assert!(!running.stop_task("r1", "nope"));
}

#[test]
fn the_relay_tool_timeout_is_raised_for_this_run_only_where_the_cli_allows_it() {
    // 0.6.3（B1）：人の答えを道具の中で待てるよう、その回の設定だけで、中継の道具の待ち時間を 12 分にする（利用者の全体の設定は書き換えない）
    let url = Some("http://127.0.0.1:5000/mcp");
    let claude = access_args(AgentKind::Claude, true, url);
    let config: serde_json::Value = serde_json::from_str(&claude[claude.iter().position(|a| a == "--mcp-config").unwrap() + 1]).unwrap();
    assert_eq!(config["mcpServers"]["maic"]["timeout"], serde_json::json!(RELAY_TOOL_TIMEOUT_SECS * 1000));
    assert!(access_args(AgentKind::Codex, true, url).join(" ").contains(&format!("mcp_servers.maic.tool_timeout_sec={RELAY_TOOL_TIMEOUT_SECS}")));
    assert!(deepseek_patch(None, false, Some(("http://127.0.0.1:5000/mcp", "tok"))).contains(&format!("toolCallTimeoutMs: {}", RELAY_TOOL_TIMEOUT_SECS * 1000)));
    // 延ばせたものだけ、道具の中で 10 分待つ。Cursor は公式の設定が無いので、待たずに「待つ」の道具を使わせる
    for kind in [AgentKind::Claude, AgentKind::Codex, AgentKind::Opencode, AgentKind::Grok, AgentKind::Deepseek] {
        assert!(relay_tool_timeout_extended(kind), "{kind:?}");
    }
    assert!(!relay_tool_timeout_extended(AgentKind::Cursor));
    assert!(RELAY_TOOL_TIMEOUT_SECS > crate::browser::send_wait().as_secs());
}

/// 0.6.17：作業用のコピーごとのポート・環境変数・写すファイル（秘密は写さない）・準備の失敗の知らせ
#[test]
fn work_copies_get_their_own_ports_env_and_copied_files_without_secrets() {
    let workspace = repo("p17-ports");
    fs::write(workspace.join(".gitignore"), ".env\nconfig.local.json\n").unwrap();
    fs::write(workspace.join("config.local.json"), "{\"debug\":true}").unwrap();
    git(&workspace, &["add", "-A"]).unwrap();
    git(&workspace, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "ignore"]).unwrap();
    let data = temp("p17-ports-data");
    let a = prepare_worktree(&data, &workspace, "run17", "a", &[], None).unwrap();
    let b = prepare_worktree(&data, &workspace, "run17", "b", &[], None).unwrap();
    // 元の作業場所が分かる。作業場所そのものには、ポートを割り当てない
    assert_eq!(fs::canonicalize(main_workspace_of(&a).unwrap()).unwrap(), fs::canonicalize(&*workspace).unwrap());
    assert!(task_ports(&workspace).is_none());
    let (pa, pb) = (task_ports(&a).unwrap(), task_ports(&b).unwrap());
    assert!(pa.base + pa.count <= pb.base || pb.base + pb.count <= pa.base, "{pa:?} {pb:?}");
    assert_eq!(task_ports(&a).unwrap(), pa, "2回目も同じ範囲");
    let env = task_env(&Spot::Native(a.clone()));
    let get = |name: &str| env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    assert_eq!(get("PORT"), Some(pa.base.to_string()));
    assert_eq!(get("MAIC_PORT_COUNT"), Some(pa.count.to_string()));
    assert_eq!(get("MAIC_WORKTREE"), Some(a.to_string_lossy().into_owned()));
    assert!(ports_note(pa).contains(&format!("PORT={}", pa.base)));
    // 写すファイル：git が無視する設定は写す。.env（秘密）は写さずに知らせる
    let report = crate::wsconfig::copy_files(&workspace, &a, &["config.local.json".to_string(), ".env".to_string()]);
    assert_eq!(report.copied, vec!["config.local.json".to_string()]);
    assert_eq!(report.secret, vec![".env".to_string()]);
    assert!(a.join("config.local.json").is_file());
    assert!(!a.join(".env").exists());
    // 準備の台本が失敗したときの知らせ（出力の最後と、直すか人に渡すかを決める頼み）
    let failed = TestResult { command: "npm ci".into(), passed: false, exit_code: Some(1), timed_out: false, output: "npm ERR! missing lockfile".into(), secrets_held: Vec::new() };
    let note = setup_failed_note(&failed);
    assert!(note.contains("npm ci") && note.contains("exit code 1") && note.contains("missing lockfile"), "{note}");
    // 片付けると、ポートを返す
    remove_task_worktree(&data, &workspace, "run17", "a");
    let again = prepare_worktree(&data, &workspace, "run17", "c", &[], None).unwrap();
    assert!(task_ports(&again).is_some());
}

/// 0.6.35：人が引き継ぐときの、画面ありの続きの引数（Claude Code・Codex CLI だけ。確認を飛ばす指定は付けない）
#[test]
fn handover_resumes_the_session_interactively_only_for_claude_and_codex() {
    assert_eq!(handover_args(AgentKind::Claude, Some("0b1c-2d3e")).unwrap(), vec!["--resume", "0b1c-2d3e"]);
    assert_eq!(handover_args(AgentKind::Codex, Some("019a-abc")).unwrap(), vec!["resume", "019a-abc"]);
    // セッションが分からなければ、新しい会話として開く
    assert!(handover_args(AgentKind::Claude, None).unwrap().is_empty());
    assert!(handover_args(AgentKind::Codex, None).unwrap().is_empty());
    // 決まった文字だけ（引数やシェルの記号にならない）
    assert_eq!(handover_args(AgentKind::Claude, Some("x; rm -rf /")), Err(ERR_BAD_ID.to_string()));
    assert_eq!(handover_args(AgentKind::Codex, Some("")), Err(ERR_BAD_ID.to_string()));
    for kind in AgentKind::ALL.iter().copied().filter(|k| !matches!(k, AgentKind::Claude | AgentKind::Codex)) {
        assert_eq!(handover_args(kind, Some("s1")), Err(ERR_HANDOVER_KIND.to_string()), "{kind:?}");
    }
    // 確認を飛ばす指定・画面なしの指定は付けない（引数は、続きの指定とセッションだけ。上で、まるごと同じかを見ている）
    for kind in [AgentKind::Claude, AgentKind::Codex] {
        assert_eq!(handover_args(kind, Some("s1")).unwrap().len(), 2, "{kind:?}");
    }
}

/// 0.6.51：API キー（従量）で動かす作業者の見分け。agent_auth_env と同じ決まりにする（画面が、定額と従量の欄に分けるのに使う）
#[test]
fn key_billed_matches_the_auth_rules() {
    use AgentKind::*;
    // いつも API キー
    assert!(key_billed(Gemini, false, false, &[]));
    assert!(key_billed(Deepseek, false, false, &[]));
    // 設定しだい
    assert!(!key_billed(Antigravity, false, false, &[]));
    assert!(key_billed(Antigravity, false, true, &[]));
    assert!(!key_billed(Opencode, false, false, &[]));
    assert!(key_billed(Opencode, false, false, &[Opencode]));
    assert!(!key_billed(Grok, false, false, &[Opencode]));
    assert!(key_billed(Grok, false, false, &[Grok]));
    assert!(!key_billed(Claude, false, true, &[Claude]));
    assert!(key_billed(Claude, true, false, &[]));
    assert!(key_billed(Codex, true, false, &[]));
    // 渡さない
    for kind in [Cursor, Muse, Copilot, Kiro] {
        assert!(!key_billed(kind, true, true, &[kind]), "{kind:?}");
    }
    // 一覧の1行は、登録の中身に keyBilled を足した形（前の版の読み手は、知らない項目を読み飛ばす）
    let item = AgentListItem { info: AgentInfo { kind: Gemini, program: "g".into(), prefix: vec![], version: "1".into(), isolated: false }, key_billed: true };
    let json = serde_json::to_value(&item).unwrap();
    assert_eq!(json["kind"], "gemini");
    assert_eq!(json["keyBilled"], true);
    let back: AgentInfo = serde_json::from_value(json).unwrap();
    assert_eq!(back.kind, Gemini);
}
