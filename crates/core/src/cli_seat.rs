//! 契約の CLI の席：マネージャー（計画・確認・仕上げの判定・最終報告・ノートの書き直し）と、別の会社のレビューを、
//! 利用者が自分でログインした CLI（Claude Code・Codex CLI・OpenCode・Cursor CLI）で動かす。
//!
//! - 利用者の CLI を、そのまま（手を加えずに）、画面を出さない動かし方で起動する。ログインの情報は、読まない・保存しない・中継しない
//! - いつも「読むだけ」で起動する（ファイルの書き換え・コマンドの実行をさせない）。作業フォルダは、その回だけの空のフォルダ。
//!   仕上げの判定だけは、合わせるための作業用のコピー（integ）を、読むだけで見せる
//! - アプリに登録した API キーは、渡さない（prepare_env が、各社のキーの環境変数を外す）。契約の枠で動く
//! - Antigravity CLI は、0.6.30 から、設定なしで席にできる（2026-12-01 の Antigravity の規約が、改造しない agy を、ほかのしくみから画面なしで呼ぶことを許した。
//!   LOGIN_AT_CALL_SEAT_KINDS）。Gemini CLI は、利用者が設定でオンにしたときだけ、席にできる（0.6.23。GOOGLE_SEAT_KINDS）。
//! - Grok Build・Muse Code は、0.6.26〜0.6.33 は設定でオンにしたときだけ、0.6.34 から設定なしで席にできる（LOGIN_AT_CALL_SEAT_KINDS）。
//!   DeepSeek Harness は使わない（契約が無い）
//! - 0.6.33：GitHub Copilot CLI は、設定なしで席にできる（LOGIN_AT_CALL_SEAT_KINDS）。Kiro CLI（AWS）は、設定でオンにしたときだけ（OPT_IN_SEAT_KINDS）。
//!   どちらも、席にだけ使い、作業者にはしない

use super::*;
use base64::Engine as _;

/// 席にできる CLI
pub const CLI_SEAT_KINDS: [AgentKind; 4] = [AgentKind::Claude, AgentKind::Codex, AgentKind::Opencode, AgentKind::Cursor];

/// 0.6.23：利用者の Google のログイン（契約）のまま、席にできる Google の CLI のうち、設定でオンにしたときだけ席にできるもの。
/// Gemini CLI の規約は、Gemini CLI の OAuth で、ほかのソフトからサービスに直にアクセスすることを認めていない（アカウントを止めることがある）。
/// そのため、既定ではオフ。利用者が設定で、規約の注意を読んでオンにしたときだけ、画面が席の候補に出し、呼び出しに google_login を付ける。
/// 付いていない呼び出しは、ここで断る。0.6.30：Antigravity CLI は、ここから外した（下の LOGIN_AT_CALL_SEAT_KINDS）
pub const GOOGLE_SEAT_KINDS: [AgentKind; 1] = [AgentKind::Gemini];

/// 0.6.30：設定なしで席にできるが、ログインを確かめる公式のコマンドが無い CLI（Antigravity CLI）。
/// 登録してあれば、ログインの状態は「分からない」として返し、ログインしていなければ、呼んだときに分かる。
/// 2026-12-01 の Antigravity の規約（第6項）とよくある質問が、改造しない agy を、ほかのしくみから画面なし（agy -p）で呼ぶことを許した
/// 0.6.33：GitHub Copilot CLI も、ここに入れる（ログインを確かめる公式のコマンドが無い。/user は画面の中だけ）。
/// GitHub の文書が、スクリプト・CI・自動化から画面なし（copilot -p・標準入力）で動かすことを案内している（持ち主の判断で、警告は出さない。DECISIONS「0.6.33」）
/// 0.6.34：Grok Build・Muse Code も、ここに移した（持ち主の「はっきり禁止されてないならClaudeと同じやん、入れてよ」から。
/// どちらの規約も、ほかのアプリから改造しない CLI を動かすことを、禁じていない。DECISIONS「0.6.34」）。
/// Grok Build は、確かめるコマンド（grok models）で「ログインしていない」と分かったときだけ外す
pub const LOGIN_AT_CALL_SEAT_KINDS: [AgentKind; 4] = [AgentKind::Antigravity, AgentKind::Copilot, AgentKind::Grok, AgentKind::Muse];

/// 利用者が設定でオンにしたときだけ、画面が席の候補に出し、呼び出しに opt_in を付ける。付いていない呼び出しは、ここで断る。
/// 0.6.26 から 0.6.33 までは Grok Build・Muse Code もここにあった（0.6.34 で LOGIN_AT_CALL_SEAT_KINDS へ）。
/// 0.6.33：Kiro CLI（AWS）を入れる。Kiro の料金のよくある質問が「Kiro の画面の外へ頼みを回す、ほかの自動化のしくみでの利用は認めない」と書いていて、
/// このアプリの使い方が、それに当たるかが、はっきりしないため（警告を読んでオンにしたときだけ）
pub const OPT_IN_SEAT_KINDS: [AgentKind; 1] = [AgentKind::Kiro];

/// 0.6.26：指示を、その回だけのフォルダのファイル（公式の --prompt-file）で渡す CLI（Grok Build・Muse Code）
const PROMPT_FILE_SEAT_KINDS: [AgentKind; 2] = [AgentKind::Grok, AgentKind::Muse];

/// 席にできる種類か（Google の CLI と、設定でオンにする CLI を含む）
pub fn is_seat_kind(kind: AgentKind) -> bool {
    CLI_SEAT_KINDS.contains(&kind) || LOGIN_AT_CALL_SEAT_KINDS.contains(&kind) || GOOGLE_SEAT_KINDS.contains(&kind) || OPT_IN_SEAT_KINDS.contains(&kind)
}

pub const ERR_NOT_SEAT: &str = "cli_not_seat";
/// Google の CLI の席を、利用者がオンにしていない（呼び出しに google_login が無い）
pub const ERR_GOOGLE_OFF: &str = "cli_google_off";
/// 0.6.26：Grok Build・Muse Code の席を、利用者がオンにしていない（呼び出しに opt_in が無い）
pub const ERR_OPT_IN_OFF: &str = "cli_opt_in_off";
pub const ERR_BAD_IMAGE: &str = "cli_bad_image";

/// 1回の呼び出しの時間の上限（秒）の既定と、上限
pub const DEFAULT_SEAT_SECS: u64 = 10 * 60;
pub const MAX_SEAT_SECS: u64 = 30 * 60;
/// 道具を使う回数の上限（読むだけ。Claude Code にだけ渡せる）
pub const SEAT_TURNS: u32 = 30;
/// 返す出力の長さの上限（文字）
const MAX_SEAT_OUTPUT: usize = 2_000_000;
/// 0.6.5（通しの試し）：これより長い道具の結果の行（画面の写しの画像が入る）は、返す出力に入れない。
/// 動かして確かめると、写し1枚で約 0.4MB の行になり、9枚で上限を超えて、あとに来る答えの行が捨てられ、返事が空になった
const MAX_TOOL_RESULT_LINE: usize = 64 * 1024;

/// 返す出力に入れる行か（長い道具の結果の行は、入れない。答え・使った量の行は、短いので入る）
fn keep_seat_line(line: &str) -> bool {
    line.len() <= MAX_TOOL_RESULT_LINE || !(line.contains("\"mcp_tool_call\"") || line.contains("\"tool_result\"") || line.contains("\"function_call_output\""))
}
/// 画像の大きさの上限（1枚、デコードしたあと）
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliImage {
    pub mime: String,
    /// base64
    pub data: String,
}

/// 画面とエンジンから頼める、1回の呼び出し
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliChatRequest {
    /// 呼び出しの ID（止めるときと、その回だけのフォルダの名前に使う）
    pub request_id: String,
    pub kind: AgentKind,
    #[serde(default)]
    pub model: Option<String>,
    /// 指示の文章（会話をまとめたもの）
    pub prompt: String,
    /// 返事の JSON スキーマ（Claude Code・Codex CLI は、ツールの機能で守らせる）
    #[serde(default)]
    pub schema: Option<serde_json::Value>,
    #[serde(default)]
    pub images: Vec<CliImage>,
    /// その CLI 自身の Web 検索を使わせる
    #[serde(default)]
    pub web_search: bool,
    /// 仕上げの判定：この実行の、合わせるための作業用のコピーを、読むだけで見せる
    #[serde(default)]
    pub integration_run: Option<String>,
    /// 作業の確認（0.5.2）：integration_run の実行の、この作業のエージェントの作業用のコピーを、読むだけで見せる
    #[serde(default)]
    pub review_task: Option<String>,
    #[serde(default)]
    pub time_limit_sec: Option<u64>,
    /// 0.5.5「動かして確かめる」：この呼び出しに、その実行の開いたもの（URL）を見るブラウザの道具を渡す（check_start で開けた id）。
    /// 作業の確認（integration_run と review_task）のときだけ。Claude Code と Codex だけ
    #[serde(default)]
    pub play_check: Option<String>,
    /// 0.5.6：画面の写しの名前の頭（「t1-review2」など。実行の中で、作業と確認ごとに重ならない）
    #[serde(default)]
    pub check_label: Option<String>,
    /// 0.6.15：ふだんのチャットの返事に、言葉で開く道具（開く・止める・フォルダ・VS Code）を渡す会話（その会話の作業場所と成果だけ）
    #[serde(default)]
    pub open_conv: Option<String>,
    /// 0.6.23：Google の CLI の席を、利用者が設定でオンにしている（Google の CLI の呼び出しは、これが無いと断る）
    #[serde(default)]
    pub google_login: bool,
    /// 0.6.26：Grok Build・Muse Code の席を、利用者が設定でオンにしている（これが無いと断る）
    #[serde(default)]
    pub opt_in: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliChatOutcome {
    /// CLI の出力（1行ずつ。秘密らしき文字列は伏せてある）
    pub lines: Vec<String>,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub stopped: bool,
    pub stderr: String,
    /// 動かして確かめたときの、画面の写し（「呼び出しの ID/shot-N.png」。check_shot で読む）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shots: Vec<String>,
    /// 動かして確かめたときに、ブラウザの道具を呼んだ回数と、断った回数
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check_calls: Option<(u32, u32)>,
}

/// 動かして確かめるときの、道具を使う回数の上限（画面の写しと操作で、ふつうの確認より多く使う）
pub const CHECK_TURNS: u32 = 60;

/// 動かして確かめる呼び出しの引数に、中継の MCP（ブラウザの道具だけ）を足す。
/// Claude Code：MCP を断る指定を外し、中継のサーバーだけを渡して、その道具だけを許す。Codex：中継のサーバーを、その回だけ足す
pub fn with_check(kind: AgentKind, mut args: Vec<String>, url: &str) -> Result<Vec<String>, String> {
    let s = |t: &str| t.to_string();
    match kind {
        AgentKind::Claude => {
            let at = args.windows(2).position(|w| w[0] == "--disallowedTools" && w[1] == "mcp__*").ok_or(ERR_NOT_SEAT)?;
            args.drain(at..at + 2);
            if let Some(at) = args.iter().position(|a| a == "--max-turns") {
                if let Some(value) = args.get_mut(at + 1) {
                    *value = CHECK_TURNS.to_string();
                }
            }
            let config = serde_json::json!({ "mcpServers": { RELAY_SERVER: { "type": "http", "url": url, "headers": { "Authorization": format!("Bearer ${{{RELAY_TOKEN_ENV}}}") } } } });
            args.extend([s("--mcp-config"), config.to_string(), s("--allowedTools"), format!("mcp__{RELAY_SERVER}")]);
            Ok(args)
        }
        AgentKind::Codex => {
            let extra = vec![
                s("-c"),
                format!("mcp_servers.{RELAY_SERVER}.url=\"{url}\""),
                s("-c"),
                format!("mcp_servers.{RELAY_SERVER}.bearer_token_env_var=\"{RELAY_TOKEN_ENV}\""),
                // 見せているのは、見る・操作するブラウザの道具だけ（開けるのは、その実行で動かしたものだけ）。たずねずに使わせる
                s("-c"),
                format!("mcp_servers.{RELAY_SERVER}.default_tools_approval_mode=\"approve\""),
            ];
            // 最後の「-」（指示は標準入力から）の前に入れる
            let at = args.len().saturating_sub(1);
            args.splice(at..at, extra);
            Ok(args)
        }
        _ => Err(ERR_NOT_SEAT.into()),
    }
}

fn image_ext(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        _ => None,
    }
}

/// OpenCode に、その回だけ渡す「読むだけ」の決まり（書き換え・コマンド・作業フォルダの外・下請けを断る）
pub fn opencode_read_only_config(version: &str, web_search: bool) -> String {
    let web = if web_search { "allow" } else { "deny" };
    let major: u32 = version.trim_start_matches(|c: char| !c.is_ascii_digit()).split('.').next().and_then(|v| v.parse().ok()).unwrap_or(1);
    let mut config = serde_json::json!({ "share": "disabled", "autoupdate": false });
    if major >= 2 {
        let rule = |action: &str, effect: &str| serde_json::json!({ "action": action, "resource": "*", "effect": effect });
        config["permissions"] = serde_json::json!([
            rule("read", "allow"),
            rule("edit", "deny"),
            rule("shell", "deny"),
            rule("external_directory", "deny"),
            rule("webfetch", "deny"),
            rule("websearch", web),
            rule("subagent", "deny")
        ]);
    } else {
        config["permission"] = serde_json::json!({ "edit": "deny", "bash": { "*": "deny" }, "webfetch": "deny", "websearch": web, "external_directory": "deny", "task": "deny", "doom_loop": "deny" });
    }
    config.to_string()
}

/// 0.6.23：Antigravity CLI の席に、その回だけ渡す設定（--settings。読むだけ）。
/// - 型は「ふつう」（agentMode を空にする）。書いていないと、個人のアカウントの `agy -p` は、確かめずに何でもする「auto」で動くため
/// - 確認が要る操作は、画面なしでは断られる（request-review）。作業フォルダの外は、読ませない
/// - 断る決まり（公式の文書：どの型でも効き、許す決まりより強い）：ファイルを書く・コマンド・MCP・ブラウザの操作・ページを読む
/// - API キーで動かす設定（modelProvider）は、付けない（利用者のログインで動かす）
/// - 0.6.28：契約の上限に達しても、買い足しの AI クレジットは使わない（useG1Credits。公式の docs/cli/credits）。席は、契約の枠の中だけで動く
pub fn agy_seat_settings() -> String {
    serde_json::json!({
        "useG1Credits": false,
        "agentMode": "",
        "toolPermission": "request-review",
        "allowNonWorkspaceAccess": false,
        "permissions": { "deny": ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "read_url(*)"] }
    })
    .to_string()
}

/// 0.6.23：Gemini CLI の席に、その回だけ渡す「システムの設定」（利用者の設定より強い。利用者の設定ファイルには、触れない）。
/// - 認証を、Google のログイン（oauth-personal）に決める（キーでは動かさない。各社のキーの環境変数は、prepare_env が外す）
/// - 書く・コマンドの道具を外す（画面なしのふつうの型でも断られる、と公式の文書にあるが、念のため）。
///   Web 検索を許さないときは、Web の道具も外す
pub fn gemini_seat_settings(web_search: bool) -> String {
    let mut exclude = vec!["run_shell_command", "write_file", "replace"];
    if !web_search {
        exclude.extend(["google_web_search", "web_fetch"]);
    }
    serde_json::json!({
        "security": { "auth": { "selectedType": "oauth-personal", "enforcedType": "oauth-personal" } },
        "tools": { "exclude": exclude }
    })
    .to_string()
}

/// 席の CLI に渡す引数（読むだけ）。指示の文章は、ここには入れない（標準入力か、ファイルで渡す）。
/// images は、その回だけのフォルダに置いた画像の場所。extra_dir は、作業フォルダの外で読ませる場所（その回だけのフォルダ）
#[allow(clippy::too_many_arguments)]
pub fn seat_args(
    kind: AgentKind,
    model: Option<&str>,
    schema: Option<&str>,
    schema_file: Option<&Path>,
    images: &[PathBuf],
    web_search: bool,
    dir: &Path,
    extra_dir: Option<&Path>,
) -> Result<Vec<String>, String> {
    if !is_seat_kind(kind) {
        return Err(ERR_NOT_SEAT.into());
    }
    check_model(kind, model)?;
    let s = |t: &str| t.to_string();
    let mut args: Vec<String> = Vec::new();
    match kind {
        AgentKind::Claude => {
            // 読む道具だけを持たせ、確認が要る操作は、たずねずに断る（dontAsk）。MCP の道具は、使わせない
            let tools = if web_search { "Read,Grep,Glob,WebSearch" } else { "Read,Grep,Glob" };
            args.extend(["-p", "--output-format", "stream-json", "--verbose", "--tools", tools, "--disallowedTools", "mcp__*", "--permission-mode", "dontAsk"].map(s));
            args.extend([s("--max-turns"), SEAT_TURNS.to_string(), s("--no-session-persistence"), s("--setting-sources"), s("user"), s("--strict-mcp-config")]);
            // 秘密が入りがちな場所は、読ませない
            args.extend([s("--settings"), claude_settings(false, None, false)]);
            if let Some(dir) = extra_dir {
                args.extend([s("--add-dir"), dir.to_string_lossy().into_owned()]);
            }
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
            if let Some(schema) = schema {
                args.extend([s("--json-schema"), s(schema)]);
            }
        }
        AgentKind::Codex => {
            // 読むだけの囲い。会話の記録を残さない（--ephemeral）。利用者の設定は読ませず、アカウントにつながる機能を止める
            args.extend(["exec", "--json", "--ignore-user-config", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-c", "approval_policy=\"never\""].map(s));
            for feature in CODEX_OFF_FEATURES {
                args.extend([s("-c"), format!("features.{feature}=false")]);
            }
            args.extend([s("-c"), s("features.image_generation=false")]);
            if web_search {
                args.extend([s("-c"), s("web_search=\"live\"")]);
            }
            if let Some(model) = model {
                args.extend([s("-m"), s(model)]);
            }
            if let Some(file) = schema_file {
                args.extend([s("--output-schema"), file.to_string_lossy().into_owned()]);
            }
            for image in images {
                args.extend([s("-i"), image.to_string_lossy().into_owned()]);
            }
            args.extend([s("-C"), dir.to_string_lossy().into_owned(), s("-")]);
        }
        AgentKind::Opencode => {
            args.extend(["run", "--format", "json"].map(s));
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
        }
        AgentKind::Cursor => {
            // 質問に答えるだけのモード（ask：書き換えもコマンドもしない）
            args.extend(["-p", "--output-format", "stream-json", "--mode", "ask", "--trust"].map(s));
            args.extend([s("--workspace"), dir.to_string_lossy().into_owned()]);
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
            args.push(CURSOR_POINTER.to_string());
        }
        AgentKind::Antigravity => {
            // 0.6.23：読むだけの設定（agy_seat_settings）と、OS の囲い。指示は、作業フォルダに置いたファイル（MAIC_TASK.md）で、
            // 引数は、それを読むようにという短い英語だけ（run_cli_chat。引数で渡すと、長い会話が OS のコマンド行の上限を超えるため）
            args.extend(["--output-format", "stream-json", "--settings"].map(s));
            args.push(agy_seat_settings());
            args.push(s("--sandbox"));
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
        }
        AgentKind::Gemini => {
            // 0.6.23：画面なしのふつうの型（書く・コマンドの道具は、確かめられないので断られる）。plan の型は使わない
            // （公式の文書：画面なしの plan は、計画を終えると、何でもする型に切り替わる）。指示は、標準入力で渡す
            args.extend(["--output-format", "stream-json", "--approval-mode", "default"].map(s));
            // 添付の画像は、その回だけのフォルダにある。そこも読めるようにする
            if let Some(dir) = extra_dir {
                args.extend([s("--include-directories"), dir.to_string_lossy().into_owned()]);
            }
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
        }
        AgentKind::Grok => {
            // 0.6.26：読むだけ。使える道具を、読む・探すだけにし（--tools）、下請け・道具さがし・Web を外し（--disallowed-tools）、
            // コマンド・書き換えを断る決まり（--deny）。型は「ふつう」（--permission-mode default。利用者の設定の always-approve を引き継がない）。
            // 公式（docs.grok.com の CLI reference・headless scripting、xai-org/grok-build の user-guide 14・22）：--tools・--disallowed-tools・--max-turns は
            // 画面なしで効き、断る決まりが先に効く。--permission-mode・--prompt-file は user-guide に書いてある。
            // Read・Grep・Glob・Bash・Edit・Write は、許可の決まりの種類の名前（Glob は Grep の、Write は Edit の別名）。
            // 0.6.38 に確かめた：--tools にこの名前で効くか（道具の本当の名前は read_file・grep など）は、公式に書いていない。
            // 効かなくても、道具が無い側（断る側）に倒れる。本物の CLI では、まだ確かめていない（ISSUES 383）
            args.extend(["--permission-mode", "default", "--tools", "Read,Grep,Glob", "--disallowed-tools", "search_tool,use_tool,Agent,web_search,web_fetch", "--deny", "Bash,Edit,Write"].map(s));
            args.extend([s("--output-format"), s("streaming-json"), s("--max-turns"), SEAT_TURNS.to_string(), s("--cwd"), dir.to_string_lossy().into_owned()]);
            if let Some(model) = model {
                args.extend([s("-m"), s(model)]);
            }
        }
        AgentKind::Muse => {
            // 0.6.26：読むだけ。たずねる操作は断る（--approval-mode never）・自動の審査役は止める（--approval-judge off）・
            // 会話の記録を残さない（--no-session-log）・枠は、いつも標準（--contributor-mode off）・ネットは閉じる（--sandbox-network restricted）・
            // 作業場所の設定は読ませない（--trust-workspace を付けない）。ここまでは公式（dev.meta.ai/docs/muse-code の configuration・permissions・extending）。
            // コマンド・書き換え・Web の道具を外す --disable-shell・--disable-write・--disable-web-tools と、聞き返さない --disable-request-user-input は、
            // 0.6.38 に確かめたとき、公式の文書に見つからなかった。外へ出さない・書き換えない側なので残す（知らない指定なら CLI が断り、何もしない側に倒れる）。
            // Web は、公式の MUSE_ENABLE_WEB_TOOLS=0 でも止める（opt_in_seat_env）。本物の CLI では、まだ確かめていない（ISSUES 383）
            // 指示は、その回だけのフォルダのファイル（--prompt-file。run_cli_chat が足す）
            args.extend(
                [
                    "exec",
                    "--json",
                    "--no-session-log",
                    "--contributor-mode",
                    "off",
                    "--approval-mode",
                    "never",
                    "--approval-judge",
                    "off",
                    "--disable-request-user-input",
                    "--disable-shell",
                    "--disable-write",
                    "--disable-web-tools",
                    "--sandbox-network",
                    "restricted",
                ]
                .map(s),
            );
            args.extend([s("--max-model-steps"), SEAT_TURNS.to_string(), s("--workspace"), dir.to_string_lossy().into_owned()]);
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
        }
        AgentKind::Copilot => {
            // 0.6.33：画面なし（公式の「プログラムから動かす」：指示は標準入力。-p を付けると標準入力は読まれない）。
            // -s：答えだけを出す。コマンド・書き換え・URL・記憶の道具は断る（--deny-tool。断る決まりは、許す決まりより強い）。
            // Web の道具は外す（--excluded-tools）。利用者に聞き返さない・作業場所の AGENTS.md などを読ませない・同梱の MCP（GitHub など）をつながない。
            // 確認が要る頼みは、画面なしでは断られる（公式の文書）。確認を全部飛ばす指定（--allow-all・--yolo）は、付けない
            args.extend(["-s", "--no-ask-user", "--no-custom-instructions", "--disable-builtin-mcps", "--deny-tool=shell,write,url,memory", "--excluded-tools=web_fetch,web_search"].map(s));
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
        }
        AgentKind::Kiro => {
            // 0.6.33：画面なし（kiro-cli chat --no-interactive。指示は標準入力。公式の headless の文書）。
            // どの道具も信頼しない（--trust-tools を付けない）：信頼した道具は、作業フォルダの外も読めるため（ホームの秘密など）。
            // 信頼していない道具は、画面なしでは断られる。答えは、会話の文だけから出す。行は折り返させない
            args.extend(["chat", "--no-interactive", "--wrap", "never"].map(s));
            if let Some(model) = model {
                args.extend([s("--model"), s(model)]);
            }
        }
        _ => return Err(ERR_NOT_SEAT.into()),
    }
    Ok(args)
}

/// 0.6.26：Grok Build・Muse Code の席に、その回だけ渡す環境変数（自動の更新と、Web の道具を止める。ログインには触れない）
pub fn opt_in_seat_env(kind: AgentKind) -> Vec<(String, String)> {
    let pairs: &[(&str, &str)] = match kind {
        // GROK_DISABLE_AUTOUPDATER・GROK_WEB_FETCH は公式（user-guide 26）。GROK_STORAGE_MODE=local は、0.6.38 に確かめたとき公式の文書に無かった。
        // 会話を外へ置かない側なので残す（知らない環境変数なら、効かないだけ）
        // MUSE_ENABLE_WEB_TOOLS=0 は公式（configuration）。MUSE_NO_AUTO_UPDATE は公式の文書に無かった（自動の更新の設定そのものが書いていない。効かないだけ）
        AgentKind::Grok => &[("GROK_DISABLE_AUTOUPDATER", "1"), ("GROK_WEB_FETCH", "0"), ("GROK_STORAGE_MODE", "local")],
        AgentKind::Muse => &[("MUSE_NO_AUTO_UPDATE", "1"), ("MUSE_ENABLE_WEB_TOOLS", "0")],
        // 0.6.33：GitHub Copilot CLI の自動の更新を止める（公式の環境変数）。GH_TOKEN・GITHUB_TOKEN は、利用者が「渡す」にしていても外す
        // （値が空のものは、外す。prepare_env）。トークンが、保存したログインより先に使われないように
        AgentKind::Copilot => &[("COPILOT_AUTO_UPDATE", "false"), ("GH_TOKEN", ""), ("GITHUB_TOKEN", "")],
        _ => &[],
    };
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

/// 作業フォルダの無い呼び出しで動かす、いつも同じ空のフォルダ。何か残っていたら、消してから作り直す
fn seat_work_dir(data_root: &Path) -> std::io::Result<PathBuf> {
    let work = data_root.join("cli-seat-work");
    if fs::read_dir(&work).map(|mut d| d.next().is_some()).unwrap_or(false) {
        let _ = fs::remove_dir_all(&work);
    }
    fs::create_dir_all(&work)?;
    Ok(work)
}

/// 席の CLI を動かすフォルダ（読むだけ）。仕上げの判定なら、合わせるための作業用のコピー。
/// 作業の確認（0.5.2）なら、その作業のエージェントの作業用のコピー（もう片付いていれば、空のフォルダ。差分で確かめる）。
/// それ以外は、いつも同じ空のフォルダ
fn seat_dir(data_root: &Path, request: &CliChatRequest) -> Result<PathBuf, String> {
    let storage = |e: std::io::Error| format!("storage: {e}");
    match (&request.integration_run, &request.review_task) {
        (Some(run), Some(task)) => {
            if !valid_token(run) || !valid_token(task) {
                return Err(ERR_BAD_ID.into());
            }
            let dir = worktree_dir(data_root, run, task);
            if dir.is_dir() {
                Ok(dir)
            } else {
                seat_work_dir(data_root).map_err(storage)
            }
        }
        (Some(run), None) => {
            if !valid_token(run) {
                return Err(ERR_BAD_ID.into());
            }
            let dir = worktree_dir(data_root, run, INTEG);
            if !dir.is_dir() {
                return Err("integration_missing".into());
            }
            Ok(dir)
        }
        // いつも同じ、空のフォルダで動かす。Claude Code は、動いたフォルダごとに、ホームの .claude/projects に
        // 記憶のフォルダを作るので、呼ぶたびに違うフォルダだと、その数が増えていく（ISSUES 193）。
        // 席は読むだけなので、ふつうは空のまま。何か残っていたら（ほかの会話のものを見せないよう）消してから使う
        (None, _) => seat_work_dir(data_root).map_err(storage),
    }
}

/// 1回の呼び出しをする（終わるまで戻らない。別のスレッドで呼ぶこと）
pub fn run_cli_chat(data_root: &Path, agent: &AgentInfo, request: &CliChatRequest, running: &Running, check: Option<&McpTicket>) -> Result<CliChatOutcome, String> {
    if !valid_token(&request.request_id) {
        return Err(ERR_BAD_ID.into());
    }
    if !is_seat_kind(agent.kind) || agent.kind != request.kind {
        return Err(ERR_NOT_SEAT.into());
    }
    // 0.6.23：Google の CLI は、利用者が設定でオンにしたときだけ（画面が google_login を付ける）
    if GOOGLE_SEAT_KINDS.contains(&agent.kind) && !request.google_login {
        return Err(ERR_GOOGLE_OFF.into());
    }
    // 設定でオンにする CLI（0.6.34 から Kiro CLI だけ）は、利用者がオンにしたときだけ（画面が opt_in を付ける）
    if OPT_IN_SEAT_KINDS.contains(&agent.kind) && !request.opt_in {
        return Err(ERR_OPT_IN_OFF.into());
    }
    if elevated() {
        return Err(ERR_ADMIN.into());
    }
    check_model(request.kind, request.model.as_deref())?;
    let storage = |e: std::io::Error| format!("storage: {e}");
    // その回だけのフォルダ（画像・スキーマ・指示。作業フォルダのないときは、ここで動かす）
    let scratch = data_root.join("cli-seats").join(&request.request_id);
    let _ = fs::remove_dir_all(&scratch);
    fs::create_dir_all(&scratch).map_err(storage)?;
    let result = (|| -> Result<CliChatOutcome, String> {
        let mut images = Vec::new();
        for (i, image) in request.images.iter().enumerate().take(16) {
            let ext = image_ext(&image.mime).ok_or(ERR_BAD_IMAGE)?;
            let bytes = base64::engine::general_purpose::STANDARD.decode(image.data.trim()).map_err(|_| ERR_BAD_IMAGE.to_string())?;
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err(ERR_BAD_IMAGE.into());
            }
            let file = scratch.join(format!("image-{}.{ext}", i + 1));
            fs::write(&file, bytes).map_err(storage)?;
            images.push(file);
        }
        let dir = seat_dir(data_root, request)?;
        let schema_text = request.schema.as_ref().map(|s| s.to_string());
        let schema_file = match (&schema_text, request.kind) {
            (Some(text), AgentKind::Codex) => {
                let file = scratch.join("schema.json");
                fs::write(&file, text).map_err(storage)?;
                Some(file)
            }
            _ => None,
        };
        // 画像の場所を、指示に書き添える（Codex CLI は -i で渡す。ほかは、読む道具で読ませる）
        let mut prompt = request.prompt.clone();
        if !images.is_empty() && request.kind != AgentKind::Codex {
            let list: Vec<String> = images.iter().map(|p| format!("- {}", p.to_string_lossy())).collect();
            prompt.push_str(&format!("\n\n# 添付の画像\n次の画像ファイルを、読む道具で開いて見てください。\n{}\n", list.join("\n")));
        }
        // JSON の形を、ツールの機能で守らせられない CLI には、指示で頼む
        if let (Some(text), AgentKind::Opencode | AgentKind::Cursor | AgentKind::Antigravity | AgentKind::Gemini | AgentKind::Grok | AgentKind::Muse | AgentKind::Copilot | AgentKind::Kiro) =
            (&schema_text, request.kind)
        {
            prompt.push_str(&format!("\n\n# 返事の形\n次の JSON スキーマに合う JSON を1つだけ、前後に何も付けずに返してください。\n{text}\n"));
        }
        let mut args = agent.prefix.clone();
        args.extend(seat_args(request.kind, request.model.as_deref(), schema_text.as_deref(), schema_file.as_deref(), &images, request.web_search, &dir, Some(&scratch))?);
        if request.kind == AgentKind::Codex {
            // 囲いの種類・モデル・考える深さだけを、利用者の設定から引き継ぐ（最後の「-」の前に入れる）
            let carry = os::codex_user_config().map(|c| os::codex_user_args(&c)).unwrap_or_default();
            let at = args.len().saturating_sub(1);
            args.splice(at..at, carry);
        }
        let mut env: Vec<(String, String)> = Vec::new();
        // 動かして確かめる：中継の MCP（ブラウザの道具だけ）を渡す。合言葉は、環境変数で渡す（引数には書かない）
        if let Some(ticket) = check {
            args = with_check(request.kind, args, &ticket.url)?;
            env.push((RELAY_TOKEN_ENV.into(), ticket.token.expose().to_string()));
            // 0.6.15：Claude Code は、既定では MCP に裏でつなぎ、つながる前に答え始める（短い返事では、道具が見えない）。
            // 中継を渡すときは、つながるまで待たせる
            if request.kind == AgentKind::Claude {
                env.push((CLAUDE_MCP_WAIT.0.into(), CLAUDE_MCP_WAIT.1.into()));
            }
        }
        if request.kind == AgentKind::Opencode {
            env.push(("OPENCODE_CONFIG_CONTENT".into(), opencode_read_only_config(&agent.version, request.web_search)));
            env.push(("OPENCODE_DISABLE_PROJECT_CONFIG".into(), "1".into()));
            env.push(("OPENCODE_DISABLE_AUTOUPDATE".into(), "1".into()));
        }
        if request.kind == AgentKind::Gemini {
            // 0.6.23：認証を Google のログインに決め、書く・コマンドの道具を外す「システムの設定」（その回だけのフォルダに置く）
            let file = scratch.join("gemini-seat-settings.json");
            fs::write(&file, gemini_seat_settings(request.web_search)).map_err(storage)?;
            env.push(("GEMINI_CLI_SYSTEM_SETTINGS_PATH".into(), file.to_string_lossy().into_owned()));
        }
        // 0.6.26：Grok Build・Muse Code は、ほかに何も足さず、自動の更新と Web の道具を止める。
        // 指示は、その回だけのフォルダ（作業フォルダの外）のファイルで渡す（公式の --prompt-file。長い会話がコマンド行の上限を超えないように）
        env.extend(opt_in_seat_env(request.kind));
        // 0.6.33：Kiro CLI・GitHub Copilot CLI は、標準入力で渡す
        if PROMPT_FILE_SEAT_KINDS.contains(&request.kind) {
            let file = scratch.join("prompt.md");
            fs::write(&file, &prompt).map_err(storage)?;
            args.extend(["--prompt-file".to_string(), file.to_string_lossy().into_owned()]);
        }
        let task_file = matches!(request.kind, AgentKind::Cursor | AgentKind::Antigravity);
        let stdin_text = if PROMPT_FILE_SEAT_KINDS.contains(&request.kind) {
            None
        } else if task_file {
            write_task_file(&dir, &prompt)?;
            if request.kind == AgentKind::Antigravity {
                args.extend(["-p".to_string(), CURSOR_POINTER.to_string()]);
            }
            None
        } else {
            Some(prompt.as_str())
        };
        let key = format!("seat-{}", request.request_id);
        let task = running.start("cli", &key);
        let limit = Duration::from_secs(request.time_limit_sec.unwrap_or(DEFAULT_SEAT_SECS).clamp(10, MAX_SEAT_SECS));
        let mut lines = Vec::new();
        let mut size = 0usize;
        let unsafe_mode = std::cell::Cell::new(false);
        let process = run_process(Path::new(&agent.program), &args, &dir, stdin_text, limit, &task, &env, |line| {
            // 0.6.23：利用者の設定で「確認を全部飛ばす」になっていたら、その場で止める（作業者と同じ）
            if is_unsafe_mode_line(request.kind, line) {
                unsafe_mode.set(true);
                task.kill();
            }
            if !keep_seat_line(line) {
                return;
            }
            size += line.len();
            if size <= MAX_SEAT_OUTPUT {
                lines.push(line.to_string());
            }
        });
        running.finish("cli", &key);
        if task_file {
            restore_or_remove(&dir, TASK_FILE);
        }
        if unsafe_mode.get() {
            return Err(ERR_UNSAFE_MODE.into());
        }
        let process = process?;
        let stderr = old_cli_hint(request.kind, process.exit_code, process.stderr);
        Ok(CliChatOutcome { lines, exit_code: process.exit_code, timed_out: process.timed_out, stopped: process.stopped, stderr, ..CliChatOutcome::default() })
    })();
    let _ = fs::remove_dir_all(&scratch);
    result
}

#[cfg(test)]
#[test]
fn long_tool_result_lines_are_left_out_so_the_answer_is_kept() {
    let image = "A".repeat(400_000);
    let codex = format!(r#"{{"type":"item.completed","item":{{"type":"mcp_tool_call","result":{{"content":[{{"type":"image","data":"{image}"}}]}}}}}}"#);
    let claude = format!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","content":[{{"type":"image","source":{{"data":"{image}"}}}}]}}]}}}}"#);
    assert!(!keep_seat_line(&codex) && !keep_seat_line(&claude));
    // 短い道具の結果・答え・長い答えの行は、入れる
    assert!(keep_seat_line(r#"{"type":"item.completed","item":{"type":"mcp_tool_call","result":"ok"}}"#));
    assert!(keep_seat_line(&format!(r#"{{"type":"item.completed","item":{{"type":"agent_message","text":"{}"}}}}"#, "x".repeat(200_000))));
}

/// 0.6.5（ISSUES 174）：Claude Code の版が古く、返事の形の指定（--json-schema）を知らずに失敗したら、新しくする案内を足す
fn old_cli_hint(kind: AgentKind, exit_code: Option<i32>, stderr: String) -> String {
    let lower = stderr.to_ascii_lowercase();
    if kind == AgentKind::Claude && exit_code != Some(0) && lower.contains("json-schema") && (lower.contains("unknown option") || lower.contains("unknown argument") || lower.contains("unrecognized"))
    {
        return format!("{stderr}\n（Claude Code の版が古く、返事の形の指定 --json-schema を知りません。Claude Code を新しくしてください。例：npm i -g @anthropic-ai/claude-code）");
    }
    stderr
}

/// その呼び出しを止める
pub fn stop_cli_chat(running: &Running, request_id: &str) {
    if let Some(task) = running.tasks.lock().unwrap().get(&format!("cli/seat-{request_id}")) {
        task.stop.store(true, Ordering::SeqCst);
        task.kill();
    }
}

// ---- ログインの状態 ----

/// ログインの状態。CLI 自身の確かめるコマンドの結果から、ログインしているか・どの種類か、だけを読む
/// （出力には、メールアドレスなどが入ることがあるので、そのまま返さない・残さない）
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub kind: Option<AgentKind>,
    /// ログインしているか（分からなければ None）
    pub logged_in: Option<bool>,
    /// subscription＝契約のログイン ／ key＝API キー ／ None＝分からない
    pub method: Option<String>,
    /// 0.6.56：ログインのほかに要るもの（payment＝支払い方法の登録。Muse Code）。画面の手引きが、次の一歩として出す
    #[serde(skip_serializing_if = "Option::is_none")]
    pub need: Option<String>,
    /// 0.8.48：そのアカウントで、いま使えるモデル（CLI 自身の公式の一覧のコマンドから。取れなければ空）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<CliModel>,
}

/// 0.8.48：CLI で使えるモデル（名前＝--model に渡すもの・表示名）。一覧のコマンドの出力のほかのもの（アカウントなど）は、返さない
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CliModel {
    pub id: String,
    pub name: String,
}

/// 0.8.48：一度に返すモデルの数の上限
const MODELS_MAX: usize = 60;

/// 0.8.48：その CLI で使えるモデルの一覧を出す、公式のコマンド（ログインの確かめとは別に呼ぶもの。AI は呼ばない）。
/// - Codex CLI：codex debug models（codex --help の debug の「Render the raw model catalog as JSON」。0.170.0 で確かめた）
/// - Antigravity CLI：ログインの確かめの agy models（「List available models」）の出力から拾うので、ここには無い
/// - Claude Code・GitHub Copilot CLI ほか：一覧のコマンドが公式に無い（Claude Code は、別名が CLI の側でいつも新しいモデルを指す）
pub fn models_args(kind: AgentKind) -> Option<&'static [&'static str]> {
    match kind {
        AgentKind::Codex => Some(&["debug", "models"]),
        _ => None,
    }
}

fn add_model(out: &mut Vec<CliModel>, id: &str, name: &str) {
    let id = id.trim();
    if out.len() >= MODELS_MAX || !crate::agents::valid_model(id) || out.iter().any(|m| m.id == id) {
        return;
    }
    let name: String = name.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(100).collect();
    out.push(CliModel { id: id.to_string(), name: if name.is_empty() { id.to_string() } else { name } });
}

/// 0.8.48：一覧のコマンドの出力から、モデルの名前と表示名を読む（名前は、--model に渡せる形のものだけ）
pub fn read_models(kind: AgentKind, output: &str) -> Vec<CliModel> {
    let mut out = Vec::new();
    match kind {
        // {"models":[{"slug","display_name","visibility":"list"|"hide","priority",…}]}。CLI が一覧に見せる（list）ものだけを、priority の順に
        AgentKind::Codex => {
            let Some(start) = output.find('{') else {
                return out;
            };
            let Some(Ok(json)) = serde_json::Deserializer::from_str(&output[start..]).into_iter::<serde_json::Value>().next() else {
                return out;
            };
            let mut list: Vec<&serde_json::Value> =
                json.get("models").and_then(|m| m.as_array()).map(|a| a.iter().filter(|m| m.get("visibility").and_then(|v| v.as_str()) == Some("list")).collect()).unwrap_or_default();
            list.sort_by_key(|m| m.get("priority").and_then(|p| p.as_i64()).unwrap_or(i64::MAX));
            for m in list {
                if let Some(id) = m.get("slug").and_then(|v| v.as_str()) {
                    add_model(&mut out, id, m.get("display_name").and_then(|v| v.as_str()).unwrap_or(id));
                }
            }
        }
        // 「名前<TAB>表示名」の行（2026-12-04 に、この PC の agy で確かめた）。ほかの行（Fetching available models... など）は読まない
        AgentKind::Antigravity => {
            for line in output.lines() {
                let cols: Vec<&str> = line.split('\t').collect();
                if cols.len() >= 2 && !cols[1].trim().is_empty() {
                    add_model(&mut out, cols[0], cols[1]);
                }
            }
        }
        _ => {}
    }
    out
}

/// 0.6.58：ログインを前もって確かめられない CLI（GitHub Copilot CLI）が、本当に動くかを、1回だけ聞いて確かめた結果。
/// CLI の出力そのものは返さない（メールアドレスなどが入ることがある）。reason：policy＝アカウントの設定・契約で CLI が使えない ／
/// login＝ログインしていない ／ timeout＝時間切れ ／ failed＝そのほか
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliTry {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 0.6.58：試すときの指示（答えは「2」だけ。道具は使わない）
pub const TRY_PROMPT: &str = "1+1は？数字だけで答えてください。道具は使わないでください。";

/// 0.6.58：試せる CLI（確かめる公式のコマンドが無いもの。いまは GitHub Copilot CLI だけ）
pub fn can_try(kind: AgentKind) -> bool {
    kind == AgentKind::Copilot
}

/// 0.6.58：試した結果を読む。答えに「2」があれば動いた。2026-12-03 に、この PC の Copilot CLI 1.0.118 で、
/// 「Error: Access denied by policy settings」（Copilot の設定・契約で CLI が使えない）が出た
pub fn read_try(outcome: &CliChatOutcome) -> CliTry {
    let text = format!("{}\n{}", outcome.lines.join("\n"), outcome.stderr).to_ascii_lowercase();
    let answered = outcome.lines.iter().any(|l| l.contains('2'));
    if outcome.exit_code == Some(0) && !outcome.timed_out && answered {
        return CliTry { ok: true, reason: None };
    }
    let reason = if text.contains("policy") || text.contains("subscription does not include") {
        "policy"
    } else if ["not logged in", "not authenticated", "please log in", "login required", "copilot login"].iter().any(|w| text.contains(w)) {
        "login"
    } else if outcome.timed_out {
        "timeout"
    } else {
        "failed"
    };
    CliTry { ok: false, reason: Some(reason.into()) }
}

/// ログインの状態を確かめるコマンド（各 CLI の公式のもの）
pub fn status_args(kind: AgentKind) -> Option<&'static [&'static str]> {
    match kind {
        AgentKind::Claude => Some(&["auth", "status"]),
        AgentKind::Codex => Some(&["login", "status"]),
        AgentKind::Opencode => Some(&["auth", "list"]),
        AgentKind::Cursor => Some(&["status"]),
        // 0.6.26：Grok Build には、ログインを確かめる公式のコマンドが無い（0.6.38 にも確かめた。grok logout はある）。
        // 公式の grok models は「使えるモデルの一覧を出す」。その出力の「You are logged in」「not authenticated」で見分ける。
        // 出力の言葉は公式に書いていないので、どちらとも読めなければ「分からない」にする（read_status）
        AgentKind::Grok => Some(&["models"]),
        // 0.6.33：Kiro CLI は、公式の whoami（ログインしていれば「Logged in with …」）。GitHub Copilot CLI には無い
        AgentKind::Kiro => Some(&["whoami", "--format", "json"]),
        // 0.6.55：Muse Code 1.4.25 の公式の usage（「Show your subscription allowance」。料金はかからない）。
        // ログインしていなければ「not logged in: run `muse login` first」と出る。ログインのファイル（auth.json）は、
        // ログアウトしたあとも残るので、ファイルのあるなしでは見分けない
        AgentKind::Muse => Some(&["usage"]),
        // 0.6.57：Antigravity CLI の公式の models（agy --help の「List available models」。サーバーから一覧を取る。料金はかからない）。
        // ログインしてあれば、モデルの一覧（「名前<TAB>表示名」の行）が出る（2026-12-03 に、この PC の agy で確かめた）。
        // ログインしていないときの出力は、まだ見ていないので、「ログインしていない」の言葉が無ければ「分からない」にする
        AgentKind::Antigravity => Some(&["models"]),
        _ => None,
    }
}

/// 0.6.41：入っていない CLI の、公式の入れ方（1行）。各社の公式の文書（2026-12-02 に確かめた）に書いてあるものだけ。
/// 公式の入れ方が無い・確かめられないもの（Windows の Cursor CLI・OpenCode、DeepSeek Harness）は、入れない（公式のページへの案内だけ）。
/// - Claude Code：code.claude.com/docs/en/setup
/// - Codex CLI：github.com/openai/codex（OpenAI の README）・learn.chatgpt.com/docs/codex/cli
/// - Antigravity CLI：antigravity.google/docs/getting-started?tab=cli
/// - Gemini CLI：geminicli.com/docs/get-started/installation（npm だけ）
/// - GitHub Copilot CLI：docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli
/// - Grok Build：docs.grok.com/build/overview
/// - Muse Code：dev.meta.ai/docs/muse-code
/// - Kiro CLI：kiro.dev/docs/getting-started/installation（Windows は 11 だけ）
pub fn install_line(kind: AgentKind) -> Option<&'static str> {
    #[cfg(windows)]
    let line = match kind {
        AgentKind::Claude => "irm https://claude.ai/install.ps1 | iex",
        AgentKind::Codex => "powershell -ExecutionPolicy ByPass -c \"irm https://chatgpt.com/codex/install.ps1 | iex\"",
        AgentKind::Antigravity => "irm https://antigravity.google/cli/install.ps1 | iex",
        AgentKind::Gemini => "npm install -g @google/gemini-cli",
        AgentKind::Copilot => "winget install GitHub.Copilot",
        AgentKind::Grok => "irm https://x.ai/cli/install.ps1 | iex",
        AgentKind::Muse => "irm https://dev.meta.ai/install.ps1 | iex",
        AgentKind::Kiro => "irm 'https://cli.kiro.dev/install.ps1' | iex",
        AgentKind::Opencode | AgentKind::Cursor | AgentKind::Deepseek => return None,
    };
    #[cfg(not(windows))]
    let line = match kind {
        AgentKind::Claude => "curl -fsSL https://claude.ai/install.sh | bash",
        AgentKind::Codex => "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
        AgentKind::Antigravity => "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        AgentKind::Gemini => "npm install -g @google/gemini-cli",
        AgentKind::Copilot => "curl -fsSL https://gh.io/copilot-install | bash",
        AgentKind::Grok => "curl -fsSL https://x.ai/cli/install.sh | bash",
        AgentKind::Muse => "curl -fsSL https://dev.meta.ai/install.sh | bash",
        AgentKind::Kiro => "curl -fsSL https://cli.kiro.dev/install | bash",
        AgentKind::Opencode => "curl -fsSL https://opencode.ai/v2/install | bash",
        AgentKind::Cursor | AgentKind::Deepseek => return None,
    };
    Some(line)
}

/// 画面に渡す、入れ方の1行（押す前に見せる）
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InstallLine {
    pub kind: AgentKind,
    pub command: String,
}

pub fn install_lines() -> Vec<InstallLine> {
    AgentKind::ALL.iter().filter_map(|&kind| install_line(kind).map(|line| InstallLine { kind, command: line.to_string() })).collect()
}

/// 0.6.41：入っていない CLI を、新しいターミナルで、公式の入れ方で入れる（人がボタンを押したときだけ。入れるのは、利用者のターミナル）。
/// 動かすのは、上の決まった表の1行だけ（画面からは、種類しか受け取らない）。管理者の権限で動いているときは、入れない
pub fn open_install_terminal(kind: AgentKind) -> Result<(), String> {
    if elevated() {
        return Err(ERR_ADMIN.into());
    }
    let line = install_line(kind).ok_or("cli_no_install")?;
    open_shell(line)
}

/// ログインするコマンド（ターミナルで、利用者が自分で進める）
pub fn login_args(kind: AgentKind) -> Option<&'static [&'static str]> {
    match kind {
        AgentKind::Claude => Some(&["auth", "login"]),
        AgentKind::Codex => Some(&["login"]),
        AgentKind::Opencode => Some(&["auth", "login"]),
        AgentKind::Cursor => Some(&["login"]),
        AgentKind::Grok => Some(&["login"]),
        // 0.6.54：Muse Code 1.4.25 には、公式の muse login がある（muse --help の「login  Log in to a provider」。
        // ログインしていないときの CLI のエラーも「run `muse login`」と言う）。0.6.38〜0.6.53 は muse をそのまま開いていた
        AgentKind::Muse => Some(&["login"]),
        // 0.6.56：Antigravity CLI には、ログインだけのコマンドが無い。公式の案内どおり、agy を起動して、画面の案内でログインする
        // （持ち主の「ログインまで使うで手引するようなシステムにしといてや」。前は、ターミナルで自分で agy と打っていた）
        AgentKind::Antigravity => Some(&[]),
        // 0.6.33：どちらも、公式のログインのコマンド（ブラウザで、利用者が進める）
        AgentKind::Copilot | AgentKind::Kiro => Some(&["login"]),
        _ => None,
    }
}

/// 確かめるコマンドの出力から、ログインの状態を読む（終わりの番号と、標準出力・標準エラー出力をつないだもの）
pub fn read_status(kind: AgentKind, exit_code: Option<i32>, output: &str) -> CliStatus {
    let lower = output.to_ascii_lowercase();
    let not_in = ["not logged in", "not authenticated", "no credentials", "logged out", "login required", "please log in", "not signed in"].iter().any(|w| lower.contains(w));
    let mut status = CliStatus { kind: Some(kind), ..Default::default() };
    match kind {
        AgentKind::Claude => {
            // JSON：loggedIn と authMethod（claude.ai＝契約。console・api_key など＝キー）
            let json: Option<serde_json::Value> = output.lines().find_map(|l| serde_json::from_str(l.trim()).ok()).or_else(|| serde_json::from_str(output.trim()).ok());
            match json {
                Some(v) => {
                    status.logged_in = v.get("loggedIn").and_then(|x| x.as_bool()).or(Some(exit_code == Some(0)));
                    status.method = v.get("authMethod").and_then(|x| x.as_str()).map(|m| if m.contains("claude.ai") || m == "oauth" { "subscription" } else { "key" }.to_string());
                }
                None => status.logged_in = exit_code.map(|c| c == 0 && !not_in),
            }
        }
        AgentKind::Codex => {
            status.logged_in = exit_code.map(|c| c == 0 && !not_in);
            if status.logged_in == Some(true) {
                status.method = Some(
                    if lower.contains("chatgpt") {
                        "subscription"
                    } else if lower.contains("api key") {
                        "key"
                    } else {
                        "unknown"
                    }
                    .to_string(),
                );
            }
        }
        AgentKind::Opencode => {
            // 登録したログイン・キーの一覧。1つも無ければ、ログインしていない
            let empty = lower.contains("0 credentials") || lower.trim().is_empty();
            status.logged_in = exit_code.map(|c| c == 0 && !empty && !not_in);
            if status.logged_in == Some(true) {
                status.method = Some(
                    if lower.contains("oauth") || lower.contains("chatgpt") {
                        "subscription"
                    } else if lower.contains("api") {
                        "key"
                    } else {
                        "unknown"
                    }
                    .to_string(),
                );
            }
        }
        // 0.6.26：Grok Build の確かめるコマンドは、版によって無いことがある（公式のコマンドの一覧に無い）。
        // 「ログインしていない」と書いてあるときだけ false、ログインしていると読めたときだけ true、ほかは分からない
        AgentKind::Antigravity => {
            if not_in {
                status.logged_in = Some(false);
            } else if exit_code == Some(0) && output.lines().any(|l| l.split('\t').filter(|w| !w.trim().is_empty()).count() >= 2) {
                status.logged_in = Some(true);
            }
        }
        AgentKind::Grok => {
            if not_in {
                status.logged_in = Some(false);
            } else if exit_code == Some(0) && (lower.contains("logged in") || lower.contains("signed in") || lower.contains("authenticated")) {
                status.logged_in = Some(true);
                status.method = Some(if lower.contains("api key") || lower.contains("api_key") { "key" } else { "subscription" }.to_string());
            }
        }
        // 0.6.33：Kiro CLI の whoami。JSON の項目の名前は、公式の文書に無い。「ログインしていない」と書いてあるか、
        // 「ログインしていない」と書いてあれば false、成功して中身があれば true（このアプリは、API キーを渡さないので、ブラウザのログイン＝契約）。
        // ほかの失敗（ネットなど）は、分からない
        AgentKind::Kiro => {
            if not_in {
                status.logged_in = Some(false);
            } else if exit_code == Some(0) && !lower.trim().is_empty() {
                status.logged_in = Some(true);
                status.method = Some("subscription".to_string());
            }
        }
        // 0.6.55：Muse Code の usage。「ログインしていない」か「支払い方法が要る」（支払い方法の無い Meta のアカウントは、
        // ログインの直後に CLI が外す）なら false。成功すればログインしている。払い方は、ここでは決めない（cliBilling で「定額か不明」）
        AgentKind::Muse => {
            if not_in || lower.contains("payment method") {
                status.logged_in = Some(false);
                if lower.contains("payment method") {
                    status.need = Some("payment".into());
                }
            } else if exit_code == Some(0) {
                status.logged_in = Some(true);
            }
        }
        AgentKind::Cursor => {
            status.logged_in = exit_code.map(|c| c == 0 && !not_in && (lower.contains("logged in") || lower.contains("signed in") || lower.contains("authenticated")));
            if status.logged_in == Some(true) {
                status.method = Some(if lower.contains("api key") || lower.contains("api_key") { "key" } else { "subscription" }.to_string());
            }
        }
        _ => {}
    }
    status
}

/// ログインの状態を確かめる（15秒まで待つ）
pub fn cli_status(agent: &AgentInfo) -> CliStatus {
    let Some(args) = status_args(agent.kind) else {
        return CliStatus { kind: Some(agent.kind), ..Default::default() };
    };
    let mut full = agent.prefix.clone();
    full.extend(args.iter().map(|a| a.to_string()));
    // 0.6.26：Grok Build は、確かめに時間がかかることがあるので、長めに待つ（公式に秒数の記載は無い）。自動の更新も止める
    let secs = if agent.kind == AgentKind::Grok { 25 } else { 15 };
    let mut status = match run_capture(Path::new(&agent.program), &full, Duration::from_secs(secs), &opt_in_seat_env(agent.kind)) {
        Some((code, output)) => {
            let mut status = read_status(agent.kind, code, &output);
            // 0.8.48：Antigravity CLI の確かめ（agy models）は、そのままモデルの一覧
            if status.logged_in == Some(true) {
                status.models = read_models(agent.kind, &output);
            }
            status
        }
        None => CliStatus { kind: Some(agent.kind), ..Default::default() },
    };
    // 0.8.48：ログインしてあれば、そのアカウントで使えるモデルを、CLI の公式の一覧のコマンドで取る（20 秒まで。取れなければ空）
    if status.logged_in == Some(true) {
        if let Some(args) = models_args(agent.kind) {
            let mut full = agent.prefix.clone();
            full.extend(args.iter().map(|a| a.to_string()));
            if let Some((Some(0), output)) = run_capture(Path::new(&agent.program), &full, Duration::from_secs(20), &opt_in_seat_env(agent.kind)) {
                status.models = read_models(agent.kind, &output);
            }
        }
    }
    status
}

/// プログラムを起動して、終わりの番号と、標準出力・標準エラー出力（つないだもの）を返す
fn run_capture(program: &Path, args: &[String], timeout: Duration, env: &[(String, String)]) -> Option<(Option<i32>, String)> {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    prepare_env(&mut command, env);
    proctree::prepare(&mut command);
    let mut child = command.spawn().ok()?;
    let tree = ProcessTree::attach(&child).ok();
    let (mut out, mut err) = (child.stdout.take()?, child.stderr.take()?);
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = out.read_to_string(&mut text);
        text
    });
    let err_reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = err.read_to_string(&mut text);
        text
    });
    let started = Instant::now();
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                if let Some(tree) = &tree {
                    tree.kill();
                }
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let text = format!("{}\n{}", reader.join().ok()?, err_reader.join().ok()?);
    Some((code, text))
}

/// ログインのためのターミナルを開き、その CLI のログインのコマンドを動かす（ログインは、利用者がターミナルで進める）
pub fn open_login_terminal(agent: &AgentInfo) -> Result<(), String> {
    let args = login_args(agent.kind).ok_or("cli_no_login")?;
    let mut words: Vec<String> = vec![agent.program.clone()];
    words.extend(agent.prefix.iter().cloned());
    words.extend(args.iter().map(|a| a.to_string()));
    open_terminal(&words)
}

/// 新しいターミナルの窓を開き、そのコマンドを動かす（各社のキーの環境変数は、外してから）
fn open_terminal(words: &[String]) -> Result<(), String> {
    #[cfg(windows)]
    let script = {
        let quote = |w: &str| format!("'{}'", w.replace('\'', "''"));
        format!("& {}", words.iter().map(|w| quote(w)).collect::<Vec<_>>().join(" "))
    };
    #[cfg(not(windows))]
    let script = {
        let quote = |w: &str| format!("'{}'", w.replace('\'', "'\\''"));
        words.iter().map(|w| quote(w)).collect::<Vec<_>>().join(" ")
    };
    open_shell(&script)
}

/// 新しいターミナルの窓を開き、その1行（Windows は PowerShell、ほかは sh）を動かす
pub(crate) fn open_shell(script: &str) -> Result<(), String> {
    let spawn = |mut command: Command| -> Result<(), String> {
        prepare_env(&mut command, &[]);
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        command.spawn().map(|_| ()).map_err(|e| format!("cli_terminal_failed: {e}"))
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        let mut command = Command::new("powershell.exe");
        command.args(["-NoProfile", "-NoExit", "-Command", script]).creation_flags(CREATE_NEW_CONSOLE);
        spawn(command)
    }
    #[cfg(not(windows))]
    {
        let line = script;
        if cfg!(target_os = "macos") {
            let apple = line.replace('\\', "\\\\").replace('"', "\\\"");
            let mut command = Command::new("osascript");
            command.args(["-e", &format!("tell application \"Terminal\" to do script \"{apple}\""), "-e", "tell application \"Terminal\" to activate"]);
            spawn(command)
        } else {
            let shell = format!("{line}; exec sh");
            let mut last = Err("cli_terminal_failed: no terminal".to_string());
            for term in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
                let mut command = Command::new(term);
                if term == "gnome-terminal" {
                    command.args(["--", "sh", "-c", &shell]);
                } else {
                    command.args(["-e", "sh", "-c", &shell]);
                }
                last = spawn(command);
                if last.is_ok() {
                    break;
                }
            }
            last
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_lines_are_only_the_official_ones() {
        // 0.6.41：入れ方は、各社の公式の宛先だけ（画面からは、種類しか渡せない）
        let hosts = [
            "claude.ai/",
            "chatgpt.com/codex/",
            "antigravity.google/cli/",
            "@google/gemini-cli",
            "GitHub.Copilot",
            "gh.io/copilot-install",
            "x.ai/cli/",
            "dev.meta.ai/",
            "cli.kiro.dev/",
            "opencode.ai/v2/",
        ];
        for line in install_lines() {
            assert!(hosts.iter().any(|h| line.command.contains(h)), "{:?}", line);
            assert!(!line.command.contains('\n'));
        }
        let kinds: Vec<AgentKind> = install_lines().into_iter().map(|l| l.kind).collect();
        for kind in [AgentKind::Claude, AgentKind::Codex, AgentKind::Antigravity, AgentKind::Gemini, AgentKind::Copilot, AgentKind::Grok, AgentKind::Muse, AgentKind::Kiro] {
            assert!(kinds.contains(&kind), "{kind:?}");
        }
        // 公式の入れ方を確かめられないものは、入れない（公式のページへの案内だけ）
        assert_eq!(install_line(AgentKind::Cursor), None);
        assert_eq!(install_line(AgentKind::Deepseek), None);
        #[cfg(windows)]
        {
            assert_eq!(install_line(AgentKind::Opencode), None);
            assert_eq!(install_line(AgentKind::Copilot), Some("winget install GitHub.Copilot"));
            assert_eq!(install_line(AgentKind::Antigravity), Some("irm https://antigravity.google/cli/install.ps1 | iex"));
        }
    }

    #[test]
    fn asking_the_version_does_not_start_a_self_update() {
        assert_eq!(super::super::version_env(AgentKind::Antigravity), vec![("AGY_CLI_DISABLE_AUTO_UPDATE".to_string(), "true".to_string())]);
        assert_eq!(super::super::version_env(AgentKind::Muse), vec![("MUSE_NO_AUTO_UPDATE".to_string(), "1".to_string())]);
        assert_eq!(super::super::version_env(AgentKind::Grok), vec![("GROK_DISABLE_AUTOUPDATER".to_string(), "1".to_string())]);
        assert!(super::super::version_env(AgentKind::Claude).is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn saved_path_dirs_are_absolute() {
        for dir in crate::os::search_dirs() {
            assert!(!dir.as_os_str().is_empty());
        }
    }

    #[test]
    fn seats_start_read_only_with_their_own_login() {
        let dir = Path::new("/w/scratch/work");
        let claude = seat_args(AgentKind::Claude, Some("sonnet"), Some("{\"type\":\"object\"}"), None, &[], false, dir, Some(Path::new("/w/scratch"))).unwrap().join(" ");
        assert!(claude.contains("--tools Read,Grep,Glob --disallowedTools mcp__* --permission-mode dontAsk"), "{claude}");
        assert!(claude.contains("--json-schema {\"type\":\"object\"}") && claude.contains("--no-session-persistence") && claude.contains("--model sonnet"));
        assert!(!claude.contains("bare") && !claude.contains("acceptEdits") && !claude.contains("Bash"));
        let web = seat_args(AgentKind::Claude, None, None, None, &[], true, dir, None).unwrap().join(" ");
        assert!(web.contains("--tools Read,Grep,Glob,WebSearch"));
        let codex = seat_args(AgentKind::Codex, None, None, Some(Path::new("/w/s.json")), &[PathBuf::from("/w/i.png")], true, dir, None).unwrap();
        let joined = codex.join(" ");
        assert!(joined.contains("--sandbox read-only") && joined.contains("--ephemeral") && joined.contains("--output-schema /w/s.json") && joined.contains("-i /w/i.png"));
        assert!(joined.contains("web_search=\"live\"") && joined.contains("features.image_generation=false"));
        assert_eq!(codex.last().map(String::as_str), Some("-"));
        assert!(!joined.contains("workspace-write"));
        let cursor = seat_args(AgentKind::Cursor, Some("auto"), None, None, &[], false, dir, None).unwrap().join(" ");
        assert!(cursor.contains("--mode ask") && !cursor.contains("--force"));
        assert_eq!(seat_args(AgentKind::Opencode, Some("openai/gpt-5.5"), None, None, &[], false, dir, None).unwrap().join(" "), "run --format json --model openai/gpt-5.5");
        for kind in [AgentKind::Claude, AgentKind::Codex, AgentKind::Opencode, AgentKind::Cursor] {
            let all = seat_args(kind, None, None, None, &[], false, dir, None).unwrap().join(" ");
            for forbidden in ["dangerously", "bypass", "yolo", "danger-full-access", "workspace-write", "acceptEdits", "--force"] {
                assert!(!all.contains(forbidden), "{kind:?}: {all}");
            }
        }
    }

    #[test]
    fn seats_without_a_workspace_always_run_in_the_same_empty_folder() {
        let root = crate::testdir::TestDir::new("multi-ai-chat-test-seat", "work");
        let first = seat_work_dir(root.path()).unwrap();
        assert_eq!(seat_work_dir(root.path()).unwrap(), first);
        // 何か残っていたら、消してから使う（ほかの会話のものを見せない）
        fs::write(first.join("left.txt"), "x").unwrap();
        let again = seat_work_dir(root.path()).unwrap();
        assert_eq!(again, first);
        assert_eq!(fs::read_dir(&again).unwrap().count(), 0);
    }

    /// 0.5.2：作業の確認では、その作業のエージェントの作業用のコピーで動かす（本物で試したら、空のフォルダを探して「ファイルが無い」と差し戻していた）
    #[test]
    fn a_review_seat_reads_the_task_worktree_and_falls_back_to_the_empty_folder() {
        let root = crate::testdir::TestDir::new("multi-ai-chat-test-seat", "review");
        let request = |run: Option<&str>, task: Option<&str>| CliChatRequest {
            request_id: "req-1".into(),
            kind: AgentKind::Claude,
            model: None,
            prompt: String::new(),
            schema: None,
            images: vec![],
            web_search: false,
            integration_run: run.map(str::to_string),
            review_task: task.map(str::to_string),
            time_limit_sec: None,
            play_check: None,
            open_conv: None,
            check_label: None,
            google_login: false,
            opt_in: false,
        };
        let task_dir = worktree_dir(root.path(), "run-1", "t1");
        fs::create_dir_all(&task_dir).unwrap();
        assert_eq!(seat_dir(root.path(), &request(Some("run-1"), Some("t1"))).unwrap(), task_dir);
        // もう片付いた作業は、空のフォルダで（失敗にしない）
        assert_eq!(seat_dir(root.path(), &request(Some("run-1"), Some("t2"))).unwrap(), root.path().join("cli-seat-work"));
        // 仕上げの判定は、今までどおり（無ければ、失敗）
        assert_eq!(seat_dir(root.path(), &request(Some("run-1"), None)), Err("integration_missing".to_string()));
        assert_eq!(seat_dir(root.path(), &request(None, Some("t1"))).unwrap(), root.path().join("cli-seat-work"));
        // 変な印は断る（ほかの場所を読ませない）
        assert_eq!(seat_dir(root.path(), &request(Some("run-1"), Some("../x"))), Err(ERR_BAD_ID.to_string()));
    }

    /// 0.5.5：動かして確かめる確認の席には、中継の MCP（ブラウザの道具だけ）を足す。合言葉は、引数に入れない
    #[test]
    fn a_play_check_seat_gets_only_the_relay_mcp() {
        let dir = Path::new("/w/scratch/work");
        let url = "http://127.0.0.1:5000/mcp";
        let claude = with_check(AgentKind::Claude, seat_args(AgentKind::Claude, None, None, None, &[], false, dir, None).unwrap(), url).unwrap().join(" ");
        assert!(!claude.contains("mcp__*") && claude.contains("--strict-mcp-config") && claude.contains("--tools Read,Grep,Glob"), "{claude}");
        assert!(claude.contains("--allowedTools mcp__maic") && claude.contains("\"url\":\"http://127.0.0.1:5000/mcp\"") && claude.contains("Bearer ${MAIC_MCP_TOKEN}"), "{claude}");
        assert!(claude.contains(&format!("--max-turns {CHECK_TURNS}")) && claude.contains("--permission-mode dontAsk"));
        let codex = with_check(AgentKind::Codex, seat_args(AgentKind::Codex, None, None, None, &[], false, dir, None).unwrap(), url).unwrap();
        assert_eq!(codex.last().map(String::as_str), Some("-"));
        let joined = codex.join(" ");
        assert!(
            joined.contains("--sandbox read-only") && joined.contains("mcp_servers.maic.url=\"http://127.0.0.1:5000/mcp\"") && joined.contains("bearer_token_env_var=\"MAIC_MCP_TOKEN\""),
            "{joined}"
        );
        assert_eq!(with_check(AgentKind::Cursor, vec![], url), Err(ERR_NOT_SEAT.to_string()));
    }

    #[test]
    fn deepseek_cannot_be_a_seat_and_claude_cannot_run_inside_opencode() {
        assert!(!is_seat_kind(AgentKind::Deepseek));
        assert_eq!(seat_args(AgentKind::Deepseek, None, None, None, &[], false, Path::new("/w"), None), Err(ERR_NOT_SEAT.to_string()));
        assert_eq!(seat_args(AgentKind::Opencode, Some("anthropic/claude-opus-5"), None, None, &[], false, Path::new("/w"), None), Err(ERR_MODEL_FORBIDDEN.to_string()));
    }

    /// 0.6.23：Google の CLI の席は、利用者の Google のログインのまま、読むだけで動かす
    #[test]
    fn google_seats_run_read_only_with_the_users_google_login() {
        let dir = Path::new("/w/scratch/work");
        assert!(GOOGLE_SEAT_KINDS.iter().all(|k| is_seat_kind(*k) && !CLI_SEAT_KINDS.contains(k)));
        // 0.6.30：Antigravity CLI は、設定なしで席にできる（Google の、オンにする CLI ではない）
        assert!(LOGIN_AT_CALL_SEAT_KINDS.iter().all(|k| is_seat_kind(*k) && !CLI_SEAT_KINDS.contains(k) && !GOOGLE_SEAT_KINDS.contains(k)));
        assert_eq!(GOOGLE_SEAT_KINDS, [AgentKind::Gemini]);
        // Antigravity CLI：ふつうの型・確認の要る操作は断る・断る決まり・囲い。API キーで動かす設定（modelProvider）は付けない
        let agy = seat_args(AgentKind::Antigravity, None, None, None, &[], false, dir, Some(Path::new("/w/scratch"))).unwrap();
        let at = agy.iter().position(|a| a == "--settings").unwrap();
        let settings: serde_json::Value = serde_json::from_str(&agy[at + 1]).unwrap();
        assert_eq!(settings["agentMode"], "");
        assert_eq!(settings["toolPermission"], "request-review");
        assert_eq!(settings["allowNonWorkspaceAccess"], false);
        // 0.6.28：契約の上限を超えても、買い足しの AI クレジットは使わない
        assert_eq!(settings["useG1Credits"], false);
        let deny: Vec<&str> = settings["permissions"]["deny"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
        for rule in ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "read_url(*)"] {
            assert!(deny.contains(&rule), "{rule}: {deny:?}");
        }
        assert!(settings.get("modelProvider").is_none() && settings.get("permissions").unwrap().get("allow").is_none());
        let joined = agy.join(" ");
        assert!(joined.contains("--output-format stream-json") && joined.contains("--sandbox"), "{joined}");
        // Gemini CLI：画面なしのふつうの型（plan は使わない）。添付の画像のフォルダも読める
        let gemini = seat_args(AgentKind::Gemini, None, None, None, &[], false, dir, Some(Path::new("/w/scratch"))).unwrap().join(" ");
        assert!(gemini.contains("--output-format stream-json --approval-mode default") && gemini.contains("--include-directories /w/scratch"), "{gemini}");
        for all in [joined, gemini] {
            for forbidden in ["dangerously", "skip-permissions", "yolo", "auto_edit", "accept-edits", "--mode", "plan", "always-proceed"] {
                assert!(!all.contains(forbidden), "{forbidden}: {all}");
            }
        }
        // Gemini CLI の「システムの設定」：認証は Google のログインに決め、書く・コマンドの道具を外す
        let off: serde_json::Value = serde_json::from_str(&gemini_seat_settings(false)).unwrap();
        assert_eq!(off["security"]["auth"]["enforcedType"], "oauth-personal");
        let exclude: Vec<&str> = off["tools"]["exclude"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
        assert_eq!(exclude, ["run_shell_command", "write_file", "replace", "google_web_search", "web_fetch"]);
        let on: serde_json::Value = serde_json::from_str(&gemini_seat_settings(true)).unwrap();
        assert_eq!(on["tools"]["exclude"].as_array().unwrap().len(), 3);
    }

    /// 0.6.26：Grok Build・Muse Code の席は、利用者のログインのまま、読むだけで動かす
    #[test]
    fn grok_and_muse_seats_run_read_only() {
        let dir = Path::new("/w/scratch/work");
        assert!(OPT_IN_SEAT_KINDS.iter().all(|k| is_seat_kind(*k) && !CLI_SEAT_KINDS.contains(k) && !GOOGLE_SEAT_KINDS.contains(k)));
        // 0.6.34：設定なしで席にできる（呼び出しに opt_in は要らない）
        assert!([AgentKind::Grok, AgentKind::Muse].iter().all(|k| LOGIN_AT_CALL_SEAT_KINDS.contains(k) && !OPT_IN_SEAT_KINDS.contains(k)));
        assert_eq!(login_args(AgentKind::Muse), Some(&["login"][..]));
        // 0.6.55：Muse Code は、公式の usage で見分ける（料金はかからない）。出力は、1.4.25 で実際に出たもの
        assert_eq!(status_args(AgentKind::Muse), Some(&["usage"][..]));
        assert_eq!(read_status(AgentKind::Muse, Some(1), "muse usage: not logged in: run `muse login` first").logged_in, Some(false));
        let no_payment = "Muse Code requires a payment method — subscribe at https://accountscenter.meta.com/muse_code/, then log in again.";
        assert_eq!(read_status(AgentKind::Muse, Some(1), no_payment).logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Muse, Some(1), no_payment).need.as_deref(), Some("payment"));
        assert_eq!(read_status(AgentKind::Muse, Some(1), "muse usage: not logged in: run `muse login` first").need, None);
        assert_eq!(read_status(AgentKind::Muse, Some(0), "allowance").logged_in, Some(true));
        assert_eq!(read_status(AgentKind::Muse, Some(0), "allowance").method, None);
        assert_eq!(read_status(AgentKind::Muse, None, "").logged_in, None);
        let grok = seat_args(AgentKind::Grok, None, None, None, &[], true, dir, Some(Path::new("/w/scratch"))).unwrap().join(" ");
        assert!(grok.starts_with("--permission-mode default --tools Read,Grep,Glob --disallowed-tools search_tool,use_tool,Agent,web_search,web_fetch --deny Bash,Edit,Write"), "{grok}");
        assert!(grok.contains("--output-format streaming-json") && grok.contains("--cwd /w/scratch/work") && grok.contains("--max-turns 30"), "{grok}");
        let muse = seat_args(AgentKind::Muse, Some("muse-spark-1.3"), None, None, &[], true, dir, None).unwrap().join(" ");
        for flag in [
            "exec --json",
            "--disable-shell",
            "--disable-write",
            "--disable-web-tools",
            "--approval-mode never",
            "--approval-judge off",
            "--contributor-mode off",
            "--no-session-log",
            "--sandbox-network restricted",
            "--workspace /w/scratch/work",
            "--model muse-spark-1.3",
        ] {
            assert!(muse.contains(flag), "{flag}: {muse}");
        }
        // 確認を飛ばす・何でも許す・作業場所の設定を読む指定は、付けない（Web 検索を頼まれても、使わない）
        for all in [&grok, &muse] {
            for forbidden in ["always-approve", "yolo", "bypass", "dontAsk", "acceptEdits", "auto", "--disable-approval", "--disable-sandbox", "--trust-workspace", "unrestricted", "--worktree"] {
                assert!(!all.contains(forbidden), "{forbidden}: {all}");
            }
        }
        // 自動の更新と Web の道具を止める環境変数（ログインには触れない）
        let grok_env = opt_in_seat_env(AgentKind::Grok);
        for pair in [("GROK_DISABLE_AUTOUPDATER", "1"), ("GROK_WEB_FETCH", "0"), ("GROK_STORAGE_MODE", "local")] {
            assert!(grok_env.contains(&(pair.0.to_string(), pair.1.to_string())), "{pair:?}");
        }
        assert!(grok_env.iter().all(|(k, _)| !k.contains("KEY") && !k.contains("TOKEN")));
        assert!(opt_in_seat_env(AgentKind::Muse).contains(&("MUSE_NO_AUTO_UPDATE".to_string(), "1".to_string())));
        assert!(opt_in_seat_env(AgentKind::Claude).is_empty());
        // ログインの確かめ（grok models）：「ログインしていない」と書いてあれば false、ログインしていれば true、ほかは分からない
        assert_eq!(status_args(AgentKind::Grok), Some(&["models"][..]));
        assert_eq!(
            read_status(
                AgentKind::Grok,
                Some(0),
                "You are logged in.
Available models:
* grok-build (default)"
            )
            .logged_in,
            Some(true)
        );
        assert_eq!(read_status(AgentKind::Grok, Some(0), "Error: not authenticated. Run grok login").logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Grok, Some(2), "error: unrecognized subcommand").logged_in, None);
    }

    /// 0.6.33：GitHub Copilot CLI は設定なしで、Kiro CLI は設定でオンにしたときだけ、読むだけの席にする。作業者にはしない
    #[test]
    fn copilot_and_kiro_seats_run_read_only() {
        let dir = Path::new("/w/scratch/work");
        assert!(LOGIN_AT_CALL_SEAT_KINDS.contains(&AgentKind::Copilot) && !OPT_IN_SEAT_KINDS.contains(&AgentKind::Copilot));
        assert!(OPT_IN_SEAT_KINDS.contains(&AgentKind::Kiro) && !LOGIN_AT_CALL_SEAT_KINDS.contains(&AgentKind::Kiro));
        assert!(is_seat_kind(AgentKind::Copilot) && is_seat_kind(AgentKind::Kiro));
        assert!(AgentKind::Copilot.seat_only() && AgentKind::Kiro.seat_only() && !AgentKind::Claude.seat_only());
        let copilot = seat_args(AgentKind::Copilot, Some("gpt-5.5"), None, None, &[], true, dir, Some(Path::new("/w/scratch"))).unwrap().join(" ");
        assert_eq!(copilot, "-s --no-ask-user --no-custom-instructions --disable-builtin-mcps --deny-tool=shell,write,url,memory --excluded-tools=web_fetch,web_search --model gpt-5.5");
        let kiro = seat_args(AgentKind::Kiro, None, None, None, &[], true, dir, None).unwrap().join(" ");
        assert_eq!(kiro, "chat --no-interactive --wrap never");
        // 何でも許す・道具を信頼する・指示を引数で渡す指定は、付けない（指示は標準入力）
        for all in [&copilot, &kiro] {
            for forbidden in ["--allow-all", "--yolo", "--allow-tool", "--trust", "-p", "--prompt", "--resume", "--add-dir"] {
                assert!(!all.split(' ').any(|a| a.starts_with(forbidden)), "{forbidden}: {all}");
            }
        }
        // Copilot：自動の更新を止め、トークンの環境変数は外す（値が空＝外す）
        let env = opt_in_seat_env(AgentKind::Copilot);
        for pair in [("COPILOT_AUTO_UPDATE", "false"), ("GH_TOKEN", ""), ("GITHUB_TOKEN", "")] {
            assert!(env.contains(&(pair.0.to_string(), pair.1.to_string())), "{pair:?}");
        }
        assert!(opt_in_seat_env(AgentKind::Kiro).is_empty());
        let (removed, set) = crate::agents::env_changes(&env);
        assert!(removed.contains(&"GH_TOKEN".to_string()) && removed.contains(&"GITHUB_TOKEN".to_string()));
        assert!(!set.iter().any(|(n, _)| n == "GH_TOKEN" || n == "GITHUB_TOKEN"));
        assert!(set.iter().any(|(n, v)| n == "COPILOT_AUTO_UPDATE" && v == "false"));
        for name in ["COPILOT_GITHUB_TOKEN", "COPILOT_HOME", "COPILOT_ALLOW_ALL", "KIRO_API_KEY", "KIRO_HOME"] {
            assert!(STRIPPED_ENV.contains(&name), "{name}");
        }
        // ログイン：Copilot は確かめるコマンドが無い（呼んだときに分かる）。Kiro は whoami
        assert_eq!(status_args(AgentKind::Copilot), None);
        // 0.6.58：Copilot CLI は、1回だけ聞いて確かめる（出力は、この PC の Copilot CLI 1.0.118 で実際に出たもの）
        assert!(can_try(AgentKind::Copilot) && !can_try(AgentKind::Claude));
        let out = |code: Option<i32>, lines: &[&str], stderr: &str, timed_out: bool| CliChatOutcome {
            lines: lines.iter().map(|l| l.to_string()).collect(),
            exit_code: code,
            timed_out,
            stderr: stderr.into(),
            ..Default::default()
        };
        assert_eq!(read_try(&out(Some(0), &["2"], "", false)), CliTry { ok: true, reason: None });
        let policy = "Error: Access denied by policy settings (Request ID: X)\nYour Copilot CLI policy setting may be preventing access.";
        assert_eq!(read_try(&out(Some(1), &[], policy, false)).reason.as_deref(), Some("policy"));
        assert_eq!(read_try(&out(Some(1), &["Error: not logged in. Run copilot login"], "", false)).reason.as_deref(), Some("login"));
        assert_eq!(read_try(&out(None, &[], "", true)).reason.as_deref(), Some("timeout"));
        assert_eq!(read_try(&out(Some(0), &["分かりません"], "", false)).reason.as_deref(), Some("failed"));
        // 0.6.57：Antigravity CLI は、公式の models で見分ける（出力は、この PC の agy で実際に出たもの）
        assert_eq!(status_args(AgentKind::Antigravity), Some(&["models"][..]));
        let agy = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n";
        assert_eq!(read_status(AgentKind::Antigravity, Some(0), agy).logged_in, Some(true));
        assert_eq!(read_status(AgentKind::Antigravity, Some(1), "Error: not logged in").logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Antigravity, Some(1), "something else").logged_in, None);
        assert_eq!(read_status(AgentKind::Antigravity, Some(0), "Fetching available models...\n").logged_in, None);
        assert_eq!(login_args(AgentKind::Copilot), Some(&["login"][..]));
        assert_eq!(status_args(AgentKind::Kiro), Some(&["whoami", "--format", "json"][..]));
        assert_eq!(login_args(AgentKind::Kiro), Some(&["login"][..]));
        let yes = read_status(AgentKind::Kiro, Some(0), r#"{"accountType":"BuilderId"}"#);
        assert_eq!((yes.logged_in, yes.method.as_deref()), (Some(true), Some("subscription")));
        assert_eq!(read_status(AgentKind::Kiro, Some(1), "Not logged in. Login with kiro-cli login").logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Kiro, Some(1), "error: network unreachable").logged_in, None);
        assert_eq!(AgentKind::Copilot.commands(), &["copilot"]);
        assert_eq!(AgentKind::Kiro.commands(), &["kiro-cli"]);
    }

    /// 設定でオンにする CLI（0.6.34 から Kiro CLI だけ）の呼び出しは、利用者がオンにした印（opt_in）が無いと、動かさずに断る
    #[test]
    fn opt_in_seats_are_refused_unless_the_user_turned_them_on() {
        let root = crate::testdir::TestDir::new("multi-ai-chat-test-seat", "optin");
        for kind in OPT_IN_SEAT_KINDS {
            let agent = AgentInfo { kind, program: "/nonexistent/grok".into(), prefix: vec![], version: "1.0.0".into(), isolated: false };
            let request: CliChatRequest = serde_json::from_value(serde_json::json!({ "requestId": "req-o", "kind": kind, "prompt": "hi", "googleLogin": true })).unwrap();
            assert_eq!(run_cli_chat(root.path(), &agent, &request, &Running::default(), None).unwrap_err(), ERR_OPT_IN_OFF);
        }
    }

    /// 0.6.23：Google の CLI の呼び出しは、利用者がオンにした印（google_login）が無いと、動かさずに断る
    #[test]
    fn google_seats_are_refused_unless_the_user_turned_them_on() {
        let root = crate::testdir::TestDir::new("multi-ai-chat-test-seat", "google");
        for kind in GOOGLE_SEAT_KINDS {
            // 起動できないプログラムの場所でも、断るのは、起動より前
            let agent = AgentInfo { kind, program: "/nonexistent/agy".into(), prefix: vec![], version: "1.0.0".into(), isolated: false };
            let request = CliChatRequest {
                request_id: "req-g".into(),
                kind,
                model: None,
                prompt: "hi".into(),
                schema: None,
                images: vec![],
                web_search: false,
                integration_run: None,
                review_task: None,
                time_limit_sec: None,
                play_check: None,
                open_conv: None,
                check_label: None,
                google_login: false,
                opt_in: true,
            };
            assert_eq!(run_cli_chat(root.path(), &agent, &request, &Running::default(), None).unwrap_err(), ERR_GOOGLE_OFF);
        }
        // 0.6.30：Antigravity CLI は、オンにした印が無くても、その理由では断らない（起動できない場所なので、ほかの理由で失敗する）
        let agent = AgentInfo { kind: AgentKind::Antigravity, program: "/nonexistent/agy".into(), prefix: vec![], version: "1.0.0".into(), isolated: false };
        let request: CliChatRequest = serde_json::from_value(serde_json::json!({ "requestId": "req-a", "kind": "antigravity", "prompt": "hi" })).unwrap();
        let err = run_cli_chat(root.path(), &agent, &request, &Running::default(), None).unwrap_err();
        assert_ne!(err, ERR_GOOGLE_OFF);
        assert_ne!(err, ERR_NOT_SEAT);
    }

    #[test]
    fn opencode_seats_cannot_edit_or_run_commands() {
        let v1: serde_json::Value = serde_json::from_str(&opencode_read_only_config("1.4.0", false)).unwrap();
        assert_eq!(v1["permission"]["edit"], "deny");
        assert_eq!(v1["permission"]["bash"]["*"], "deny");
        assert_eq!(v1["permission"]["websearch"], "deny");
        let v2: serde_json::Value = serde_json::from_str(&opencode_read_only_config("2.0.1", true)).unwrap();
        let rules = v2["permissions"].as_array().unwrap();
        assert!(rules.iter().any(|r| r["action"] == "edit" && r["effect"] == "deny"));
        assert!(rules.iter().any(|r| r["action"] == "shell" && r["effect"] == "deny"));
        assert!(rules.iter().any(|r| r["action"] == "websearch" && r["effect"] == "allow"));
    }

    #[test]
    fn an_old_claude_code_that_does_not_know_json_schema_gets_an_update_hint() {
        let hint = old_cli_hint(AgentKind::Claude, Some(1), "error: unknown option '--json-schema'".into());
        assert!(hint.contains("新しくしてください"), "{hint}");
        assert_eq!(old_cli_hint(AgentKind::Claude, Some(1), "rate limited".into()), "rate limited");
        assert_eq!(old_cli_hint(AgentKind::Codex, Some(1), "unknown option --json-schema".into()), "unknown option --json-schema");
    }

    #[test]
    fn models_are_read_from_the_official_list_commands() {
        // Codex：codex debug models の JSON。見せる（list）ものだけを priority の順に。後ろに標準エラー出力が付いても読む
        let codex = r#"{"models":[
            {"slug":"gpt-6.1-terra","display_name":"GPT-6.1 Terra","visibility":"list","priority":3},
            {"slug":"gpt-reserve","display_name":"GPT-Reserve","visibility":"hide","priority":4},
            {"slug":"gpt-6.2-sol","display_name":"GPT-6.2-Sol","visibility":"list","priority":1},
            {"slug":"bad name; rm","display_name":"x","visibility":"list","priority":2}
        ]}
warning: something"#;
        let got = read_models(AgentKind::Codex, codex);
        assert_eq!(got, vec![CliModel { id: "gpt-6.2-sol".into(), name: "GPT-6.2-Sol".into() }, CliModel { id: "gpt-6.1-terra".into(), name: "GPT-6.1 Terra".into() }]);
        assert!(read_models(AgentKind::Codex, "error: not logged in").is_empty());
        assert_eq!(models_args(AgentKind::Codex), Some(&["debug", "models"][..]));
        assert_eq!(models_args(AgentKind::Claude), None);
        // Antigravity：agy models の「名前<TAB>表示名」の行。前置きの行・同じ名前は読まない
        let agy = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\ngemini-4-neon-high\tdup\n\tno name\n";
        let got = read_models(AgentKind::Antigravity, agy);
        assert_eq!(got.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["gemini-4-neon-high", "claude-opus-5-5-high"]);
        assert_eq!(got[1].name, "Claude Opus 5.5 (High)");
        // ほかの CLI は読まない。数の上限
        assert!(read_models(AgentKind::Grok, "grok-build-0.1\tGrok").is_empty());
        let many: String = (0..100).map(|i| format!("m-{i}\tM {i}\n")).collect();
        assert_eq!(read_models(AgentKind::Antigravity, &many).len(), MODELS_MAX);
    }

    #[test]
    fn login_status_is_read_without_keeping_the_output() {
        let claude = read_status(AgentKind::Claude, Some(0), r#"{"loggedIn":true,"authMethod":"claude.ai","email":"someone@example.com"}"#);
        assert_eq!(claude, CliStatus { kind: Some(AgentKind::Claude), logged_in: Some(true), method: Some("subscription".into()), need: None, models: Vec::new() });
        assert_eq!(read_status(AgentKind::Claude, Some(1), r#"{"loggedIn":false}"#).logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Claude, Some(0), r#"{"loggedIn":true,"authMethod":"api_key"}"#).method.as_deref(), Some("key"));
        assert_eq!(read_status(AgentKind::Codex, Some(0), "\nLogged in using ChatGPT").method.as_deref(), Some("subscription"));
        assert_eq!(read_status(AgentKind::Codex, Some(0), "Logged in using an API key - sk-***").method.as_deref(), Some("key"));
        assert_eq!(read_status(AgentKind::Codex, Some(1), "Not logged in").logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Cursor, Some(0), "✓ Logged in as a@b.c").logged_in, Some(true));
        assert_eq!(read_status(AgentKind::Cursor, Some(0), "Not logged in").logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Opencode, Some(0), "0 credentials").logged_in, Some(false));
        assert_eq!(read_status(AgentKind::Opencode, Some(0), "OpenAI oauth").method.as_deref(), Some("subscription"));
        // 返すものに、出力そのもの（メールアドレスなど）は入らない
        let text = serde_json::to_string(&claude).unwrap();
        assert!(!text.contains("example.com"));
        assert_eq!(login_args(AgentKind::Claude), Some(&["auth", "login"][..]));
        assert_eq!(login_args(AgentKind::Antigravity), Some(&[][..]));
        assert_eq!(login_args(AgentKind::Gemini), None);
    }
}
