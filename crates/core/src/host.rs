//! エンジン（会話の進行。TypeScript）が、Rust に頼むことの窓口。
//!
//! デスクトップ版（Tauri のコマンド）も、サーバー版（組み込みの JS エンジンとの橋）も、ここにある同じ関数を呼ぶ。
//! 安全にかかわる決まり（中継の宛先の許可リスト、キーを付ける場所、エージェントの起動、作業場所の扱い）を、二重に書かないため。
//!
//! エンジンから渡せるのは、ここにある操作だけ。キーそのものを返す操作は、無い。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::agents::{self, AgentInfo, AgentRequest, Running, WorkspaceCommands};
use crate::keys::KeyVault;
use crate::play;
use crate::relay::{self, forward, validate, RelayEvent, RelayRequest};
use crate::storage::{self, Storage};
use crate::workspace::{self, WorkspaceInfo};

pub const ERR_UNKNOWN_OP: &str = "not_allowed";
/// 0.5.5「動かして確かめる」を始められなかった理由（画面とエンジンは、名前で見分けて、やさしい文にする）
pub const ERR_CHECK_UNAVAILABLE: &str = "check_unavailable";
pub const ERR_CHECK_NO_BROWSER: &str = "check_no_browser";
pub const ERR_CHECK_BROWSER: &str = "check_browser_failed";
pub const ERR_CHECK_GONE: &str = "check_gone";
pub const ERR_CHECK_SEAT: &str = "check_seat";
/// 0.5.6：ブラウザの道具の設定が、確かめ用の写しを立てられない形
pub const ERR_CHECK_NO_COPY: &str = "check_no_copy";

/// 動かして確かめている、その実行で動かしたもの（確認する席に渡すもの）
#[derive(Debug, Clone)]
pub struct PlayCheck {
    pub run_id: String,
    pub task_id: String,
    /// 開いてよい場所（http://127.0.0.1:<番号>）
    pub origin: String,
    /// 使うブラウザの道具（MCP のサーバーの写しの番号）。0.6.5：内蔵ブラウザで確かめるときは、空（写しを立てない）
    pub server: String,
}

/// 0.6.5：内蔵ブラウザで確かめるときの、ブラウザの道具の名前（確認する席への指示に出す）
pub const BUILTIN_CHECK_BROWSER: &str = "アプリの内蔵ブラウザ";

/// エンジンに返す、始めた「動かして確かめる」
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckView {
    /// 開いたものの id（止めるときに使う）
    pub id: String,
    pub url: String,
    /// 使うブラウザの道具の名前（画面に出す）
    pub browser: String,
}

/// URL の、住所と番号まで（http://127.0.0.1:5173/index.html → http://127.0.0.1:5173）
pub fn origin_of(url: &str) -> String {
    let (scheme, rest) = url.split_once("://").unwrap_or(("http", url));
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    format!("{}://{}", scheme.to_ascii_lowercase(), authority.to_ascii_lowercase())
}

/// 動かして確かめるのに使うブラウザの道具（オンにしてあるもの。Chrome DevTools を先に、無ければ Playwright）
pub fn pick_browser(servers: &[crate::mcp::ServerView]) -> Option<crate::mcp::ServerView> {
    use crate::mcp::relay::{reach_of, Reach};
    let browsers: Vec<&crate::mcp::ServerView> = servers.iter().filter(|s| s.enabled && reach_of(s) == Reach::Browser).collect();
    browsers.iter().find(|s| s.target.to_ascii_lowercase().contains("chrome-devtools-mcp")).or_else(|| browsers.first()).map(|s| (*s).clone())
}

/// 画面の写しの印（「呼び出しの ID/頭-N.png」。頭は 0.5.5 では shot、0.5.6 からは「t1-review2」など）か
pub fn valid_shot_ref(shot: &str) -> bool {
    let Some((request, name)) = shot.split_once('/') else { return false };
    let Some((label, rest)) = name.rsplit_once('-') else { return false };
    let Some((number, ext)) = rest.split_once('.') else { return false };
    agents::valid_token(request) && valid_shot_label(label) && !number.is_empty() && number.len() <= 3 && number.chars().all(|c| c.is_ascii_digit()) && matches!(ext, "png" | "jpg" | "webp")
}

/// 写しの名前の頭（英数字と - _ の40字まで。点は入れない）
pub fn valid_shot_label(label: &str) -> bool {
    !label.is_empty() && label.len() <= 40 && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// API キーの席が、動かして確かめるときの1回の呼び出し（呼び出しの ID → 中継の合言葉。合言葉は、エンジンに渡さない）
struct CheckSession {
    token: String,
    run_id: String,
}

/// API キーの席の、動かして確かめた呼び出しの、終わりのまとめ
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckSessionEnd {
    /// 保存した画面の写し（「呼び出しの ID/名前」）
    pub shots: Vec<String>,
    pub calls: u32,
    pub refused: u32,
}
pub const ERR_BAD_ARGS: &str = "bad_arguments";

/// エージェントの出力の最後に流す合図（画面側の読み取りと同じ値）
pub const AGENT_END: &str = "\u{1e}maic-end";

/// エンジンが動くのに要る、Rust 側の持ち物
/// 0.6.9（A）：中継の生成の道具の窓口（中継は、ふつうのスレッドで動くので、非同期の仕組みの上で待つ）
struct HostGen {
    host: std::sync::Weak<Host>,
    runtime: tokio::runtime::Handle,
}

impl crate::mcp::relay_gen::GenBackend for HostGen {
    fn produce(&self, request: &crate::gen::GenRequest, read_image: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Sync)) -> Result<crate::gen::Produced, String> {
        let host = self.host.upgrade().ok_or("gen_unavailable")?;
        let service = crate::gen::service(&request.service).ok_or(crate::gen::ERR_SERVICE)?;
        if host.is_offline() {
            return Err("network: offline".into());
        }
        let key = host.gen_key(service)?;
        let token = CancellationToken::new();
        host.cancels.lock().unwrap().insert(request.request_id.clone(), token.clone());
        let result = self.runtime.block_on(async {
            tokio::select! {
                r = crate::gen::produce(&host.client, &key, request, &token, read_image) => r,
                _ = token.cancelled() => Err("aborted".to_string()),
            }
        });
        host.cancels.lock().unwrap().remove(&request.request_id);
        result
    }

    fn cancel_run(&self, run_id: &str) {
        let Some(host) = self.host.upgrade() else { return };
        let prefix = format!("relay-{run_id}-");
        let mut cancels = host.cancels.lock().unwrap();
        let ids: Vec<String> = cancels.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
        for id in ids {
            if let Some(token) = cancels.remove(&id) {
                token.cancel();
            }
        }
    }
}

pub struct Host {
    pub client: reqwest::Client,
    pub vault: KeyVault,
    pub storage: Storage,
    /// 実行中の通信（要求ID → 中断の合図）
    cancels: Mutex<HashMap<String, CancellationToken>>,
    /// 会話ごとの作業場所（会話ID → フォルダ）
    pub workspaces: Mutex<HashMap<String, PathBuf>>,
    /// 登録したエージェント（起動できるのは、これだけ）
    pub agents: Mutex<Vec<AgentInfo>>,
    /// 実行中のエージェント（止めるための手がかり）
    pub running: Arc<Running>,
    /// 作業場所（フォルダの場所）→ そこでの決まり（使ってよいコマンド・ネットワーク・同意）
    pub workspace_commands: Mutex<HashMap<String, WorkspaceCommands>>,
    /// 外への通信をしない（自動テスト用。本物のサービスを呼ばないため）
    offline: std::sync::atomic::AtomicBool,
    /// Claude Code・Codex CLI も、API キー（環境変数）で動かす（サーバー版の設定で決める。比較検証で、費用を正しく出すため）
    pub agent_api_keys: std::sync::atomic::AtomicBool,
    /// エージェントの中の下請け（サブエージェント）を、使わせるか。None は、そのツールの既定のまま
    /// （サーバー版の設定で決める。比較検証で、どの組み合わせも同じ条件にするため）
    pub agent_subagents: Mutex<Option<bool>>,
    /// Google のエージェント（Antigravity CLI・Gemini CLI）に、このアプリに登録した Google のキーを使わせる
    /// （デスクトップ版の設定で、利用者が選ぶ。既定は、使わせない）
    pub agent_google_app_key: std::sync::atomic::AtomicBool,
    /// 0.6.30：Antigravity CLI の作業者を、API キーで動かす（デスクトップ版の設定で、利用者が選ぶ。既定は、利用者の契約のログインで動かす）。
    /// 2026-12-01 の Antigravity の規約は、改造しない agy を、ほかのしくみから画面なしで呼ぶことを許す（0.6.29 は、ログインがオプトインだった）
    pub agent_agy_api_key: std::sync::atomic::AtomicBool,
    /// このアプリに登録したキーを渡すエージェント（OpenCode・DeepSeek Harness・Grok Build。デスクトップ版の設定で、利用者が選ぶ。既定は、どれにも渡さない）
    pub agent_app_keys: Mutex<Vec<agents::AgentKind>>,
    /// 開くために動かしているもの（デスクトップ版だけが使う）
    pub plays: Arc<play::Plays>,
    /// エージェントの作業者に、MCP を渡す中継（127.0.0.1 だけ・作業ごとの合言葉。デスクトップ版だけが置く）
    pub mcp_relay: std::sync::OnceLock<Arc<crate::mcp::relay::Relay>>,
    /// この作業場所の秘密の値の置き場所（OS の安全な保存領域。テストでは、メモリ）
    workspace_store: Box<dyn crate::keys::SecretStore>,
    /// 0.5.5：動かして確かめているもの（開いたものの id → 実行・作業・開いてよい場所・ブラウザの道具）
    pub checks: Mutex<HashMap<String, PlayCheck>>,
    /// 0.5.6：API キーの席が、動かして確かめている呼び出し
    check_sessions: Mutex<HashMap<String, CheckSession>>,
    /// 0.6.17：作業場所の中のターミナル（人のためのもの。PC の画面からだけ）
    pub terminals: Arc<crate::terminal::Terminals>,
}

fn arg<T: serde::de::DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null)).map_err(|_| format!("{ERR_BAD_ARGS}: {name}"))
}

/// 0.6.17：巻き戻しで、作業者が動いている作業があった
pub const ERR_REWIND_BUSY: &str = "rewind_busy";

/// 0.6.17：巻き戻した作業（to＝戻した控え、undo＝戻す前に控えた今の状態）
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindItem {
    pub run_id: String,
    pub task_id: String,
    pub to: u32,
    pub undo: u32,
    /// 戻したあとの、その作業のブランチの差分の大きさ（作業のカードの「〇件のファイル」を直すため。読めなければ無し）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stat: Option<RewindStat>,
}

/// 0.6.17：戻したあとの、作業のブランチの差分の大きさ（ブランチも、その時点に戻るため）
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindStat {
    pub files: Vec<String>,
    pub additions: u64,
    pub deletions: u64,
}

fn rewind_stat(root: &Path, run_id: &str, task_id: &str) -> Option<RewindStat> {
    agents::diff_worktree(root, run_id, task_id).ok().map(|d| RewindStat { files: d.files, additions: d.additions, deletions: d.deletions })
}

impl Host {
    /// 保存してあるもの（作業場所・登録したエージェント・決まり）を読み込んで、窓口を作る
    pub fn new(data_root: PathBuf, vault: KeyVault) -> Host {
        Host {
            client: relay::build_client(),
            vault,
            workspaces: Mutex::new(workspace::load_workspaces(&data_root)),
            agents: Mutex::new(agents::load_registered(&data_root)),
            running: Arc::new(Running::new(&data_root)),
            workspace_commands: Mutex::new(agents::load_commands(&data_root)),
            cancels: Mutex::new(HashMap::new()),
            offline: std::sync::atomic::AtomicBool::new(false),
            agent_api_keys: std::sync::atomic::AtomicBool::new(false),
            agent_subagents: Mutex::new(None),
            agent_google_app_key: std::sync::atomic::AtomicBool::new(false),
            agent_agy_api_key: std::sync::atomic::AtomicBool::new(false),
            agent_app_keys: Mutex::new(Vec::new()),
            plays: Arc::new(play::Plays::default()),
            mcp_relay: std::sync::OnceLock::new(),
            workspace_store: Box::new(crate::keys::OsStore::default()),
            checks: Mutex::new(HashMap::new()),
            check_sessions: Mutex::new(HashMap::new()),
            terminals: Arc::new(crate::terminal::Terminals::default()),
            storage: Storage::new(data_root),
        }
        .with_env_policy()
    }

    /// 子プロセスに渡す PC の環境変数の決まり（人が決めたもの）を読み込んで、使い始める
    fn with_env_policy(self) -> Host {
        crate::envpolicy::install(crate::envpolicy::load(self.data_root()));
        self
    }

    /// この作業場所の秘密の値の置き場所を、差し替える（テスト用）
    pub fn with_workspace_store(mut self, store: Box<dyn crate::keys::SecretStore>) -> Host {
        self.workspace_store = store;
        self
    }

    pub fn data_root(&self) -> &Path {
        self.storage.root()
    }

    /// 外への通信を、しないようにする（自動テスト用）
    pub fn set_offline(&self, offline: bool) {
        self.offline.store(offline, std::sync::atomic::Ordering::SeqCst);
    }

    fn is_offline(&self) -> bool {
        self.offline.load(std::sync::atomic::Ordering::SeqCst)
    }

    // ---- 中継 ----

    /// エンジンが組み立てた要求を、キーを付けて、決まった宛先に転送する。応答は、そのまま `on_event` に流す
    pub async fn relay_fetch(&self, request: RelayRequest, request_id: String, on_event: impl FnMut(RelayEvent)) -> Result<u16, String> {
        let validated = validate(&request)?;
        if self.is_offline() {
            return Err("network: offline".into());
        }
        let key = if validated.needs_key { Some(self.vault.get(&request.provider)?) } else { None };
        let token = CancellationToken::new();
        self.cancels.lock().unwrap().insert(request_id.clone(), token.clone());
        let result = tokio::select! {
            r = forward(&self.client, validated, key.as_ref(), on_event) => r,
            // 停止したら、ここで通信ごと捨てる（接続が切れる）
            _ = token.cancelled() => Err("aborted".to_string()),
        };
        self.cancels.lock().unwrap().remove(&request_id);
        result
    }

    pub fn relay_cancel(&self, request_id: &str) {
        if let Some(token) = self.cancels.lock().unwrap().remove(request_id) {
            token.cancel();
        }
    }

    /// 生成の道具のキー（0.6.10（D）：開発用の版の試しの偽の Tripo なら、決まった偽のキー。利用者のキーは読まない）
    fn gen_key(&self, service: &crate::gen::Service) -> Result<crate::secret::Secret, String> {
        if service.id == "tripo" && crate::gen::trial_tripo_url().is_some() {
            return Ok(crate::secret::Secret::new(crate::gen::TRIAL_TRIPO_KEY));
        }
        self.vault.get(service.key_provider)
    }

    /// 生成の道具（音楽・3D・画像・動画）で作り、その会話の添付の置き場所に保存する。止めるのは `relay_cancel` と同じ口
    pub async fn gen_run(&self, request: crate::gen::GenRequest) -> Result<crate::gen::GenOutcome, String> {
        let service = crate::gen::service(&request.service).ok_or(crate::gen::ERR_SERVICE)?;
        if self.is_offline() {
            return Err("network: offline".into());
        }
        let key = self.gen_key(service)?;
        let token = CancellationToken::new();
        self.cancels.lock().unwrap().insert(request.request_id.clone(), token.clone());
        let result = tokio::select! {
            r = crate::gen::generate(&self.client, self.data_root(), &key, &request, &token) => r,
            _ = token.cancelled() => Err("aborted".to_string()),
        };
        self.cancels.lock().unwrap().remove(&request.request_id);
        result
    }

    /// 0.6.9（A）：中継の生成の道具の窓口を作る（作業者に、アプリのキーで作らせる。キーは、ここで付ける）
    pub fn gen_backend(self: &Arc<Self>, runtime: tokio::runtime::Handle) -> Arc<dyn crate::mcp::relay_gen::GenBackend> {
        Arc::new(HostGen { host: Arc::downgrade(self), runtime })
    }

    /// キーが使える状態か（接続先ごとに、登録してあるか）。キーそのものは、入らない
    pub fn key_readiness(&self) -> Value {
        let ready: HashMap<String, bool> = self.vault.status().into_iter().map(|(id, status)| (id, status.configured)).collect();
        json!({ "locked": self.vault.is_locked(), "ready": ready })
    }

    // ---- 保存 ----

    /// 会話を消す。その会話の添付と、作業場所の控えも消す
    pub fn delete_conversation(&self, id: &str) -> Result<(), String> {
        // 0.6.17：その会話で開いたターミナルを止める
        self.terminals.stop_conv(id);
        workspace::delete_attachments(self.storage.root(), id);
        // 0.6.7（C）：その会話の実行の記録（作業の記録・画面の写し）と、とっておいた大きいファイルも消す（0.6.6 までは残っていた）
        let runs = crate::datasize::runs_of_conversation(self.storage.root(), id);
        crate::datasize::delete_run_data(self.storage.root(), &runs);
        let workspaces = {
            let mut map = self.workspaces.lock().unwrap();
            map.remove(id).map(|_| map.clone())
        };
        if let Some(map) = workspaces {
            let _ = workspace::save_workspaces(self.storage.root(), &map);
        }
        self.storage.delete_conversation(id)
    }

    // ---- 作業場所 ----

    pub fn workspace_of(&self, conv_id: &str) -> Option<PathBuf> {
        self.workspaces.lock().unwrap().get(conv_id).map(|p| workspace::plain_path(p))
    }

    /// その会話の作業場所を決める（決められる相手を絞るのは、呼び出す側の役目）
    pub fn set_workspace(&self, conv_id: &str, path: Option<PathBuf>) -> Result<(), String> {
        if !storage::valid_id(conv_id) {
            return Err("invalid_id".into());
        }
        let map = {
            let mut map = self.workspaces.lock().unwrap();
            match path {
                Some(path) => map.insert(conv_id.to_string(), path),
                None => map.remove(conv_id),
            };
            map.clone()
        };
        workspace::save_workspaces(self.storage.root(), &map)
    }

    /// 0.6.0：その会話の作業場所で、作業者が読む自分の MCP の名前（作業場所の設定を読ませないときは、空）。名前だけで、中身は返さない
    pub fn own_mcp(&self, conv_id: &str) -> Result<crate::project_config::OwnMcp, String> {
        let path = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let on = self.commands_of(&path).project();
        Ok(crate::project_config::own_mcp(&path, on))
    }

    pub fn commands_of(&self, workspace: &Path) -> WorkspaceCommands {
        self.workspace_commands.lock().unwrap().get(workspace.to_string_lossy().as_ref()).cloned().unwrap_or_default()
    }

    /// 0.6.17：実際に使う決まり（自分だけの上書きと、人が OK した共有の設定 .multiaichat/workspace.json を合わせたもの）。
    /// 共有の設定は、いつも元の作業場所から読む（作業者が作業用のコピーで書き換えても、効かない）
    pub fn effective_commands(&self, workspace: &Path) -> WorkspaceCommands {
        crate::wsconfig::effective(workspace, &self.commands_of(workspace))
    }

    /// 0.6.17：その会話の作業場所の、共有の設定の様子
    pub fn workspace_shared(&self, conv_id: &str) -> Result<crate::wsconfig::SharedView, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        Ok(crate::wsconfig::shared_view(&workspace, &self.commands_of(&workspace)))
    }

    /// 0.6.17：人が、共有の設定の中身を確かめて OK した（画面で見た中身の SHA-256 が、いまのものと同じときだけ）
    pub fn workspace_shared_approve(&self, conv_id: &str, hash: &str) -> Result<crate::wsconfig::SharedView, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let view = crate::wsconfig::shared_view(&workspace, &self.commands_of(&workspace));
        if view.hash.as_deref() != Some(hash) {
            return Err("workspace_shared_changed".into());
        }
        let commands = WorkspaceCommands { shared_ok: Some(hash.to_string()), ..self.commands_of(&workspace) };
        self.save_commands_raw(&workspace, commands)?;
        self.workspace_shared(conv_id)
    }

    /// 0.6.17：人が、設定の画面で、共有の設定を書いた（作業場所の .multiaichat/workspace.json に書いて、その中身を OK にする）
    pub fn workspace_shared_save(&self, conv_id: &str, config: crate::wsconfig::SharedConfig) -> Result<crate::wsconfig::SharedView, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let hash = crate::wsconfig::write_shared(&workspace, config)?;
        let commands = WorkspaceCommands { shared_ok: Some(hash), ..self.commands_of(&workspace) };
        self.save_commands_raw(&workspace, commands)?;
        self.workspace_shared(conv_id)
    }

    /// 0.6.17：巻き戻し。その会話の実行の、残っている作業用のコピーのファイルを、その時刻の状態に戻す。
    /// 先に今の状態を控え、その控えを返す（「戻すのをやめる」で使う）。作業者が動いている作業があれば、何もせずに断る
    pub fn agent_rewind(&self, conv_id: &str, run_ids: &[String], at: u64) -> Result<Vec<RewindItem>, String> {
        self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let root = self.storage.root();
        let mut targets: Vec<(String, String, u32)> = Vec::new();
        for run_id in run_ids.iter().filter(|r| agents::valid_token(r)) {
            for task_id in agents::run_task_ids(root, run_id) {
                if let Some(cp) = crate::checkpoint::at_time(root, run_id, &task_id, at) {
                    if self.running.busy(run_id, &task_id) {
                        return Err(ERR_REWIND_BUSY.into());
                    }
                    targets.push((run_id.clone(), task_id, cp.seq));
                }
            }
        }
        let mut out = Vec::new();
        for (run_id, task_id, seq) in targets {
            // 開いているもの（作業用のコピーで動かしているサーバー）は、先に止める（ファイルを書き換えるので）
            self.plays.stop_run(&run_id, Some(&task_id));
            let undo = crate::checkpoint::restore(root, &run_id, &task_id, seq)?;
            let stat = rewind_stat(root, &run_id, &task_id);
            out.push(RewindItem { run_id, task_id, to: seq, undo: undo.seq, stat });
        }
        Ok(out)
    }

    /// 0.6.17：作業ごとの巻き戻し（作業のカードから）。その作業の作業用のコピーだけを、その控えの状態に戻す
    pub fn agent_rewind_task(&self, conv_id: &str, run_id: &str, task_id: &str, seq: u32) -> Result<RewindItem, String> {
        self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        if self.running.busy(run_id, task_id) {
            return Err(ERR_REWIND_BUSY.into());
        }
        self.plays.stop_run(run_id, Some(task_id));
        let undo = crate::checkpoint::restore(self.storage.root(), run_id, task_id, seq)?;
        let stat = rewind_stat(self.storage.root(), run_id, task_id);
        Ok(RewindItem { run_id: run_id.to_string(), task_id: task_id.to_string(), to: seq, undo: undo.seq, stat })
    }

    /// 0.6.17：戻すのをやめる（巻き戻す前に控えた状態に、ファイルを戻す）。戻した作業を、差分の大きさを添えて返す
    pub fn agent_rewind_undo(&self, conv_id: &str, items: &[RewindItem]) -> Result<Vec<RewindItem>, String> {
        self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let root = self.storage.root();
        if items.iter().any(|i| self.running.busy(&i.run_id, &i.task_id)) {
            return Err(ERR_REWIND_BUSY.into());
        }
        let mut out = Vec::new();
        for item in items {
            self.plays.stop_run(&item.run_id, Some(&item.task_id));
            match crate::checkpoint::restore(root, &item.run_id, &item.task_id, item.undo) {
                // 片付けたあとの作業は、戻すものが無い
                Err(e) if e == crate::checkpoint::ERR_NO_WORKTREE => {}
                other => {
                    other?;
                    out.push(RewindItem { stat: rewind_stat(root, &item.run_id, &item.task_id), ..item.clone() });
                }
            }
        }
        Ok(out)
    }

    /// 0.6.17：その実行（task があれば、その作業）の作業用のコピーで開いたターミナルを止める
    pub fn terminals_stop_run(&self, run_id: &str, task_id: Option<&str>) {
        self.terminals.stop_run(run_id, task_id);
    }

    /// ターミナルの設定（terminal.json）。読めなければ空
    fn terminal_settings(&self) -> Value {
        let path = self.storage.root().join("terminal.json");
        std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null)
    }

    fn save_terminal_settings(&self, shell: &str, load_profile: bool) -> Result<(), String> {
        let text = serde_json::to_string_pretty(&json!({ "shell": shell, "loadProfile": load_profile })).map_err(|e| e.to_string())?;
        std::fs::write(self.storage.root().join("terminal.json"), text).map_err(|e| e.to_string())
    }

    /// 0.6.17：ターミナルのシェル（設定）。無ければ、その OS の既定
    pub fn terminal_shell(&self) -> String {
        let saved = self.terminal_settings().get("shell").and_then(Value::as_str).map(str::to_string);
        saved.filter(|s| crate::terminal::shells().contains(&s.as_str())).unwrap_or_else(|| crate::terminal::default_shell().to_string())
    }

    pub fn set_terminal_shell(&self, shell: &str) -> Result<(), String> {
        if !crate::terminal::shells().contains(&shell) {
            return Err(crate::terminal::ERR_SHELL.into());
        }
        self.save_terminal_settings(shell, self.terminal_load_profile())
    }

    /// 0.6.19：シェルの自分用の設定（プロファイル・.bashrc など）を読むか。既定は、ふつうのターミナルと同じに読む
    pub fn terminal_load_profile(&self) -> bool {
        self.terminal_settings().get("loadProfile").and_then(Value::as_bool).unwrap_or(true)
    }

    pub fn set_terminal_load_profile(&self, load: bool) -> Result<(), String> {
        self.save_terminal_settings(&self.terminal_shell(), load)
    }

    /// 0.6.17：ターミナルを開く。場所は、その会話の作業場所か、その会話の実行の作業用のコピーだけ。
    /// 作業用のコピーなら、その作業のポートの環境変数（PORT・MAIC_PORT_BASE など）も渡す。この作業場所の秘密は渡さない
    pub fn terminal_open(&self, conv_id: &str, run: Option<(&str, &str)>) -> Result<crate::terminal::TermView, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let dir = self.chat_open_dir(conv_id, run)?;
        let ports = run.and_then(|_| agents::task_ports(&dir));
        let env = crate::ports::env(&workspace, &dir, ports);
        let title = match run {
            Some((_, task_id)) => task_id.to_string(),
            None => workspace.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "workspace".into()),
        };
        let shell = self.terminal_shell();
        let load_profile = self.terminal_load_profile();
        self.terminals.open(crate::terminal::OpenSpec { conv_id, dir: &dir, run_id: run.map(|r| r.0), task_id: run.map(|r| r.1), title, shell: &shell, load_profile, env, ports })
    }

    /// 0.6.35：人が、作業者（Claude Code・Codex CLI）の会話を、アプリの中のターミナルで、対話のまま引き継ぐ。
    /// その作業用のコピーでターミナルを開き、登録してある CLI の「画面ありの続き」（claude --resume・codex resume）を打ち込む。
    /// - 作業者が止まってから（動いているあいだは断る）。WSL の中のコピーは断る。
    /// - ターミナルは、ふつうのターミナルと同じ決まり（このアプリのキー・各社のキー・秘密らしい名前の環境変数は渡さない）。
    ///   そのため、CLI は、利用者のログイン（契約）で動く。ふだんの CLI の設定は、書き換えない。
    /// - Tauri のコマンドからだけ（スマホ・サーバーからは使えない）
    pub fn terminal_handover(&self, conv_id: &str, run_id: &str, task_id: &str, kind: agents::AgentKind, session: Option<&str>) -> Result<crate::terminal::TermView, String> {
        if !agents::valid_token(run_id) || !agents::valid_token(task_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let args = agents::handover_args(kind, session)?;
        if self.running.busy(run_id, task_id) {
            return Err(agents::ERR_HANDOVER_BUSY.into());
        }
        if agents::wsl_mark(self.storage.root(), run_id, task_id).is_some() {
            return Err(agents::ERR_HANDOVER_WSL.into());
        }
        let agent = self.agents.lock().unwrap().iter().find(|a| a.kind == kind).cloned().ok_or(agents::ERR_NOT_REGISTERED)?;
        let mut words: Vec<String> = vec![agent.program.clone()];
        words.extend(agent.prefix.iter().cloned());
        words.extend(args);
        let shell = self.terminal_shell();
        let line = crate::terminal::command_line(&shell, &words)?;
        let view = self.terminal_open(conv_id, Some((run_id, task_id)))?;
        self.terminals.write(&view.id, &format!("{line}\r"))?;
        Ok(view)
    }

    /// 0.6.17：作業用のコピーを消す前に、片づけの台本を動かす（決まっていて、その作業用のコピーがあるときだけ）
    fn run_cleanups(&self, workspace: &Path, run_id: &str, task_ids: &[String]) {
        let commands = self.effective_commands(workspace);
        if commands.cleanup.is_none() {
            return;
        }
        let (secrets, _) = self.workspace_secrets(workspace, &commands);
        for task_id in task_ids {
            let _ = agents::run_cleanup_script(self.storage.root(), run_id, task_id, &commands, &self.running, &secrets);
        }
    }

    /// その作業場所での決まりを決める（形を確かめてから保存する）
    pub fn set_commands(&self, workspace: &Path, commands: WorkspaceCommands) -> Result<WorkspaceCommands, String> {
        // 秘密の名前は、ここでは変えない（値と一緒に、workspace_secret_set・workspace_secret_delete で変える）
        let commands = WorkspaceCommands { secrets: self.commands_of(workspace).secrets, ..commands }.checked()?;
        let map = {
            let mut map = self.workspace_commands.lock().unwrap();
            map.insert(workspace.to_string_lossy().into_owned(), commands.clone());
            map.clone()
        };
        agents::save_commands(self.storage.root(), &map)?;
        Ok(commands)
    }

    /// 作業場所の情報に、その作業場所での決まり（同意・WSL の指定）を添える
    pub fn workspace_view(&self, path: &Path) -> WorkspaceInfo {
        let commands = self.commands_of(path);
        let consent = commands.consent.iter().filter_map(|kind| serde_json::to_value(kind).ok()?.as_str().map(str::to_string)).collect();
        // WSL の中で動かす指定は、Windows でだけ意味がある
        let net_policy = Some(commands.net());
        let project_config = Some(commands.project());
        let wsl = if cfg!(windows) { commands.wsl } else { None };
        WorkspaceInfo { consent, wsl, play: commands.play, net_policy, secrets: commands.secrets, project_config, ..workspace::workspace_info(path) }
    }

    // ---- 作業場所の秘密 ----

    /// その作業場所の秘密を、登録する（同じ名前があれば、値を置き換える）。値は OS の保存領域へ。名前だけを、作業場所の決まりに書く。
    /// キーの金庫が閉じている間（起動時の本人確認の前）は、登録できない
    pub fn workspace_secret_set(&self, conv_id: &str, name: &str, value: crate::secret::Secret) -> Result<WorkspaceCommands, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let name = name.trim();
        if !crate::wsecrets::valid_name(name) {
            return Err(crate::wsecrets::ERR_BAD_NAME.into());
        }
        if !crate::wsecrets::valid_value(value.expose()) {
            return Err(crate::wsecrets::ERR_BAD_VALUE.into());
        }
        if self.vault.is_locked() {
            return Err(crate::keys::ERR_LOCKED.into());
        }
        let mut commands = self.commands_of(&workspace);
        if !commands.secrets.iter().any(|n| n == name) {
            if commands.secrets.len() >= crate::wsecrets::MAX_SECRETS {
                return Err(crate::wsecrets::ERR_TOO_MANY.into());
            }
            commands.secrets.push(name.to_string());
        }
        self.workspace_store.set(&crate::wsecrets::entry_name(&workspace, name), value.expose())?;
        self.save_commands_raw(&workspace, commands)
    }

    /// その作業場所の秘密を、消す（保存領域の値と、名前の両方）
    pub fn workspace_secret_delete(&self, conv_id: &str, name: &str) -> Result<WorkspaceCommands, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let mut commands = self.commands_of(&workspace);
        if !commands.secrets.iter().any(|n| n == name) {
            return Ok(commands);
        }
        self.workspace_store.delete(&crate::wsecrets::entry_name(&workspace, name))?;
        commands.secrets.retain(|n| n != name);
        self.save_commands_raw(&workspace, commands)
    }

    fn save_commands_raw(&self, workspace: &Path, commands: WorkspaceCommands) -> Result<WorkspaceCommands, String> {
        let commands = commands.checked()?;
        let map = {
            let mut map = self.workspace_commands.lock().unwrap();
            map.insert(workspace.to_string_lossy().into_owned(), commands.clone());
            map.clone()
        };
        agents::save_commands(self.storage.root(), &map)?;
        Ok(commands)
    }

    /// その作業場所の秘密（名前と値）を読む。キーの金庫が閉じている間は、読まない（理由を返す）。読めなかった名前も、理由に書く
    pub fn workspace_secrets(&self, workspace: &Path, commands: &WorkspaceCommands) -> (Vec<(String, crate::secret::Secret)>, Option<String>) {
        if commands.secrets.is_empty() {
            return (Vec::new(), None);
        }
        if self.vault.is_locked() {
            return (Vec::new(), Some(format!("この作業場所の秘密（{}）は、本人確認の前なので、渡していません", commands.secrets.join("・"))));
        }
        let (found, missing) = crate::wsecrets::read_all(self.workspace_store.as_ref(), workspace, &commands.secrets);
        let note = (!missing.is_empty()).then(|| format!("この作業場所の秘密（{}）は、保存領域から読めなかったので、渡していません", missing.join("・")));
        (found, note)
    }

    pub fn workspace_get(&self, conv_id: &str) -> Option<WorkspaceInfo> {
        self.workspace_of(conv_id).map(|p| self.workspace_view(&p))
    }

    // ---- コーディングエージェント ----

    /// 登録してあるエージェント。隔離できるかは、読むたびに、いまの環境で調べ直す
    pub fn agent_list(&self) -> Vec<agents::AgentListItem> {
        let api = self.agent_api_keys.load(std::sync::atomic::Ordering::SeqCst);
        let agy = self.agent_agy_api_key.load(std::sync::atomic::Ordering::SeqCst);
        let keys = self.agent_app_keys.lock().unwrap().clone();
        agents::with_isolation(self.agents.lock().unwrap().clone()).into_iter().map(|info| agents::AgentListItem { key_billed: agents::key_billed(info.kind, api, agy, &keys), info }).collect()
    }

    /// 1つの作業を、登録したエージェントにさせる（終わるまで戻らない。別のスレッドで呼ぶこと）。
    /// 渡せるのは「どの作業を、どのエージェントで、どんな指示で」だけ。コマンド行は、ここで決まった形に組み立てる
    pub fn agent_run(&self, conv_id: &str, request: &AgentRequest, mut on_line: impl FnMut(&str)) -> Result<agents::AgentOutcome, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let agent = self.agents.lock().unwrap().iter().find(|a| a.kind == request.agent).cloned().ok_or(agents::ERR_NOT_REGISTERED)?;
        // agy は、自分で新しい版に入れ替わる。作業の直前に版を読み直して、画面の表示と、見張りの記録を合わせる（0.5.4）
        let agent = if agent.kind == agents::AgentKind::Antigravity { self.refresh_agent_version(agent) } else { agent };
        let commands = self.effective_commands(&workspace);
        // どの認証で動かすか・下請け（サブエージェント）を使わせるかは、ここ（Rust 側の設定）で決める。エンジンから届いた値は、使わない
        // Google のエージェントに、このアプリに登録した Google のキーを使わせる設定なら、ここで読んで渡す（キーは、Rust の外に出ない）
        // 0.6.30：Antigravity CLI は、ふだんは契約のログインで動かす（キーは読まない・渡さない）。API キーで動かす設定のときだけ、キーを使う
        let agy_login = agent.kind == agents::AgentKind::Antigravity && !self.agent_agy_api_key.load(std::sync::atomic::Ordering::SeqCst);
        let app_google_key = if agent.kind.is_google() && !agy_login && self.agent_google_app_key.load(std::sync::atomic::Ordering::SeqCst) {
            Some(self.vault.get("google").map_err(|_| format!("{}: app_google_key", agents::ERR_KEY_REQUIRED))?)
        } else {
            None
        };
        // OpenCode・DeepSeek Harness・Grok Build に、このアプリのキーを渡す設定なら、そのモデルの会社のキーだけを読んで渡す
        let app_key = match (self.agent_app_keys.lock().unwrap().contains(&agent.kind), agents::app_key_target(agent.kind, request.model.as_deref())) {
            (true, Some((provider, env))) => Some((env.to_string(), self.vault.get(provider).map_err(|_| format!("{}: app_key_{provider}", agents::ERR_KEY_REQUIRED))?)),
            _ => None,
        };
        let file_sources = self.place_sources(conv_id, &request.run_id, &request.files)?;
        // 差し戻しの写し：名前はファイルの名前だけ。元は、その会話の画像の添付（縮小した写し）だけ
        let shot_sources = request
            .shots
            .iter()
            .map(|f| {
                if !agents::valid_shot_file(&f.path) {
                    return Err(agents::ERR_BAD_PATH.to_string());
                }
                Ok((f.path.clone(), workspace::image_attachment_path(self.storage.root(), conv_id, &f.attachment)?))
            })
            .collect::<Result<Vec<_>, String>>()?;
        // 中継の MCP：承認した計画で、この作業に許したサーバーだけを見せる、その作業だけの合言葉を開ける
        let (mcp_ticket, mcp_note) = self.open_mcp_ticket(conv_id, &agent, request, &commands);
        // この作業場所の秘密：準備とテストのコマンドにだけ渡す。作業者には、名前と「持っていない」ことだけを伝える
        let (workspace_env, secrets_unread) = self.workspace_secrets(&workspace, &commands);
        let prompt = if commands.secrets.is_empty() { request.prompt.clone() } else { format!("{}\n\n{}", request.prompt, crate::wsecrets::worker_note(&commands.secrets)) };
        let request = &AgentRequest {
            file_sources,
            shot_sources,
            api_key_auth: self.agent_api_keys.load(std::sync::atomic::Ordering::SeqCst),
            subagents: *self.agent_subagents.lock().unwrap(),
            app_google_key,
            agy_login,
            app_key,
            mcp_ticket: mcp_ticket.clone(),
            workspace_env,
            prompt,
            ..request.clone()
        };
        // 作業者の出力に、秘密の名前が出たか（作業者のテストが、秘密が無くて落ちたのかもしれない）
        let mut mentioned: Vec<String> = Vec::new();
        let outcome = agents::run_agent(self.storage.root(), &workspace, &agent, request, &commands, request.limits(), &self.running, |line| {
            for name in crate::wsecrets::names_in(line, &commands.secrets) {
                if !mentioned.contains(&name) {
                    mentioned.push(name);
                }
            }
            on_line(line)
        });
        // 作業が終わったら、合言葉を、すぐ使えなくする（次の実行には持ち越さない）。使った記録を、結果に添える
        let usage = match (&mcp_ticket, self.mcp_relay.get()) {
            (Some(ticket), Some(relay)) => Some(relay.close(ticket.token.expose())),
            _ => None,
        };
        let outcome = outcome.map(|mut outcome| {
            let mut access = outcome.access.take().unwrap_or_default();
            if let Some(usage) = usage {
                access.mcp = usage.servers;
                access.calls = usage.calls;
                access.refused = usage.refused;
                access.sites = usage.sites;
                access.shots = usage.shots;
                access.gen = usage.gen;
                access.sends = usage.sends;
            }
            if access.mcp_note.is_none() {
                access.mcp_note = mcp_note;
            }
            access.secrets_note = match (mentioned.is_empty(), &secrets_unread) {
                (false, Some(unread)) => Some(format!("{}\n{unread}", crate::wsecrets::mentioned_note(&mentioned))),
                (false, None) => Some(crate::wsecrets::mentioned_note(&mentioned)),
                (true, unread) => unread.clone(),
            };
            // 何を許して、何を使ったかを、作業の記録として残す
            let file = self.storage.root().join("agent-logs").join(&request.run_id).join(format!("{}.access.json", request.task_id));
            // やり直し・続き（承認のあと、など）でも、前の回に呼んだ道具を消さない
            if let Some(earlier) = std::fs::read(&file).ok().and_then(|text| serde_json::from_slice::<agents::AccessReport>(&text).ok()) {
                access.add_earlier(&earlier);
            }
            if let Ok(text) = serde_json::to_vec_pretty(&access) {
                let _ = std::fs::write(file, text);
            }
            outcome.access = Some(access);
            outcome
        });
        // 出力の終わりの合図（結果は、出力の行より先に、エンジンへ届くことがあるため）
        on_line(AGENT_END);
        outcome
    }

    /// エージェントの版を読み直す。変わっていたら、登録を書き換える（読めなければ、前のまま）
    pub fn refresh_agent_version(&self, agent: AgentInfo) -> AgentInfo {
        let Some(version) = agents::read_version(&agent) else { return agent };
        if version == agent.version {
            return agent;
        }
        let mut list = self.agents.lock().unwrap();
        for a in list.iter_mut().filter(|a| a.kind == agent.kind && a.program == agent.program) {
            a.version = version.clone();
        }
        let _ = agents::save_registered(self.storage.root(), &list);
        AgentInfo { version, ..agent }
    }

    /// 中継の MCP の合言葉を開ける。開けられないときは、理由（名刺の注意と同じ考え）を返す
    fn open_mcp_ticket(&self, conv_id: &str, agent: &AgentInfo, request: &AgentRequest, commands: &WorkspaceCommands) -> (Option<agents::McpTicket>, Option<String>) {
        if !agents::task_mcp(commands, request) {
            return (None, None);
        }
        let Some(relay) = self.mcp_relay.get() else {
            return (None, Some("この版では、作業者に MCP を渡せません".into()));
        };
        if agents::elevated() {
            return (None, Some("管理者の権限で動いているので、MCP を使いません".into()));
        }
        if !agents::relay_supported(agent.kind) {
            return (None, Some("このエージェントには、MCP を渡せません（その回だけ渡す方法が、公式に確かめられないため）".into()));
        }
        // 0.6.4（C）：エンジン（Blender・Godot）の MCP は、人がその作業でエンジンを許したときだけ見せる
        let servers: Vec<String> = relay
            .servers()
            .into_iter()
            .filter(|s| request.access.mcp.contains(&s.name))
            .filter(|s| crate::engine::server_engine(&s.target).is_none_or(|kind| request.access.engines.iter().any(|e| e == kind)))
            .map(|s| s.id)
            .collect();
        let native = agents::wsl_mark(self.storage.root(), &request.run_id, &request.task_id).is_none();
        // 0.6.0（B）：内蔵ブラウザ（計画の承認で許した作業だけ。設定で使えるようにしてあるときだけ）
        let browser = match request.access.browser {
            Some(reach) if relay.browser_ready() => Some(crate::browser::BrowserGrant {
                reach,
                shots: self.storage.root().join("agent-logs").join(&request.run_id).join("shots").join(&request.task_id),
                label: format!("{}-browser", request.task_id),
                origin: None,
                // 0.6.2（E1）：計画に書いた、開くサイト（外も使える作業だけ。形の正しいものだけ）
                sites: request.access.sites.as_ref().map(|list| list.iter().filter_map(|s| crate::browser::normalize_site(s)).take(20).collect()),
                // 0.6.3（A）：上げる・落とすのは、その作業の作業用のコピー（WSL の中のコピーは、この PC から扱わない）
                files: agents::wsl_mark(self.storage.root(), &request.run_id, &request.task_id).is_none().then(|| crate::browser::BrowserFiles {
                    workdir: agents::worktree_dir(self.storage.root(), &request.run_id, &request.task_id),
                    log: Some(self.storage.root().join("agent-logs").join(&request.run_id).join(format!("{}.downloads.jsonl", request.task_id))),
                }),
                // 0.6.3（B）：道具の待ち時間を、その回だけ延ばせる CLI は、人の答えを 10 分まで道具の中で待つ
                hold: if agents::relay_tool_timeout_extended(agent.kind) { crate::browser::send_wait() } else { crate::browser::SHORT_HOLD },
            }),
            _ => None,
        };
        // 0.6.9（A）：アプリの生成の道具（承認した数と額まで。キーは Rust の中だけ。できたものは、作業用のコピーの assets/）。
        // WSL の中のコピーには、まだ置けないので渡さない
        let gen = request
            .access
            .gen
            .as_ref()
            .filter(|_| native && relay.gen_ready())
            .map(|g| crate::mcp::relay_gen::GenGrant {
                tools: g
                    .tools
                    .iter()
                    .filter(|t| t.max_count > 0 && t.unit_usd.is_finite() && t.unit_usd >= 0.0 && crate::gen::service(&t.service).is_some() && crate::gen::valid_model(&t.model))
                    .take(4)
                    .cloned()
                    .collect(),
                cap_usd: if g.cap_usd.is_finite() { g.cap_usd.max(0.0) } else { 0.0 },
                root: agents::worktree_dir(self.storage.root(), &request.run_id, &request.task_id),
            })
            .filter(|g| !g.tools.is_empty());
        // 0.6.15：言葉で開く・止める（その会話の作業場所と成果だけ。開くのは、画面の側の今の仕組み）
        let open = (request.access.open && relay.open_ready() && agents::valid_token(conv_id)).then(|| crate::mcp::relay_open::OpenGrant { conv_id: conv_id.to_string() });
        if servers.is_empty() && browser.is_none() && gen.is_none() && open.is_none() {
            return (
                None,
                Some(if request.access.gen.is_some() && request.access.mcp.is_empty() && request.access.browser.is_none() {
                    "生成の道具を、この作業者に渡せませんでした（WSL の中のコピー・プランの機能・キーを確かめてください）".into()
                } else if request.access.browser.is_some() {
                    "内蔵ブラウザが、使えるようになっていません（設定で、使えるようにしてください）".into()
                } else {
                    "許した MCP のサーバーが、見つかりません（外したか、名前が変わった）".into()
                }),
            );
        }
        let grant = crate::mcp::relay::Grant {
            run_id: request.run_id.clone(),
            task_id: request.task_id.clone(),
            servers,
            network: agents::task_network(commands, request),
            log: Some(self.storage.root().join("agent-logs").join(&request.run_id).join(format!("{}.mcp.jsonl", request.task_id))),
            check: None,
            browser,
            engine_root: (native && !request.access.engines.is_empty()).then(|| agents::worktree_dir(self.storage.root(), &request.run_id, &request.task_id)),
            gen,
            open,
        };
        match relay.open(grant) {
            Ok(ticket) => (Some(agents::McpTicket { url: ticket.url, token: crate::secret::Secret::new(ticket.token) }), None),
            Err(e) => (None, Some(format!("MCP の中継を開けませんでした（{e}）"))),
        }
    }

    // ---- 契約の CLI の席（マネージャー・別の会社のレビュー） ----

    /// 契約の CLI で、1回の呼び出しをする（読むだけで起動する。終わるまで戻らない。別のスレッドで呼ぶこと）
    pub fn cli_chat(&self, request: &agents::cli_seat::CliChatRequest) -> Result<agents::cli_seat::CliChatOutcome, String> {
        let agent = self.agents.lock().unwrap().iter().find(|a| a.kind == request.kind).cloned().ok_or(agents::ERR_NOT_REGISTERED)?;
        // 動かして確かめる：その確認の呼び出しだけに、ブラウザの道具（開けるのは、その実行で動かしたものだけ）を渡す
        let check = match (&request.play_check, &request.open_conv) {
            (Some(id), _) => Some(self.open_check_ticket(id, request)?),
            // 0.6.15：ふだんのチャットの返事に、言葉で開く道具（その会話の作業場所と成果だけ）。渡せなければ、道具なしで答える
            (None, Some(conv_id)) => self.open_chat_ticket(conv_id, request),
            (None, None) => None,
        };
        let outcome = agents::cli_seat::run_cli_chat(self.storage.root(), &agent, request, &self.running, check.as_ref());
        // 終わったら、合言葉を、すぐ使えなくする。保存した画面の写しの名前を、結果に添える
        let usage = match (&check, self.mcp_relay.get()) {
            (Some(ticket), Some(relay)) => Some(relay.close(ticket.token.expose())),
            _ => None,
        };
        outcome.map(|mut outcome| {
            if let Some(usage) = usage.filter(|_| request.play_check.is_some()) {
                outcome.shots = usage.shots.iter().map(|name| format!("{}/{name}", request.request_id)).collect();
                outcome.check_calls = Some((usage.calls.iter().map(|c| c.count).sum(), usage.refused));
            }
            outcome
        })
    }

    /// 0.6.15：契約の CLI のチャットの席に、言葉で開く道具だけを渡す合言葉（Claude Code と Codex だけ・作業場所のある会話だけ）
    fn open_chat_ticket(&self, conv_id: &str, request: &agents::cli_seat::CliChatRequest) -> Option<agents::McpTicket> {
        if !matches!(request.kind, agents::AgentKind::Claude | agents::AgentKind::Codex) || request.schema.is_some() || !agents::valid_token(conv_id) || !agents::valid_token(&request.request_id) {
            return None;
        }
        self.workspace_of(conv_id)?;
        let relay = self.mcp_relay.get().filter(|r| r.open_ready())?;
        if agents::elevated() {
            return None;
        }
        let grant = crate::mcp::relay::Grant {
            run_id: format!("seat-{}", request.request_id).chars().take(64).collect(),
            task_id: "open".into(),
            servers: Vec::new(),
            network: false,
            log: None,
            check: None,
            browser: None,
            engine_root: None,
            gen: None,
            open: Some(crate::mcp::relay_open::OpenGrant { conv_id: conv_id.to_string() }),
        };
        let ticket = relay.open(grant).ok()?;
        Some(agents::McpTicket { url: ticket.url, token: crate::secret::Secret::new(ticket.token) })
    }

    /// 動かして確かめる確認の呼び出しに、中継の合言葉を開ける（ブラウザの道具だけ・開けるのは、その実行で動かしたものだけ）
    fn open_check_ticket(&self, id: &str, request: &agents::cli_seat::CliChatRequest) -> Result<agents::McpTicket, String> {
        let found = self.checks.lock().unwrap().get(id).cloned().ok_or(ERR_CHECK_GONE)?;
        if request.integration_run.as_deref() != Some(found.run_id.as_str()) || request.review_task.as_deref() != Some(found.task_id.as_str()) {
            return Err(ERR_CHECK_GONE.into());
        }
        if !matches!(request.kind, agents::AgentKind::Claude | agents::AgentKind::Codex) || !agents::valid_token(&request.request_id) {
            return Err(ERR_CHECK_SEAT.into());
        }
        let relay = self.mcp_relay.get().ok_or(ERR_CHECK_UNAVAILABLE)?;
        let ticket = relay.open(self.check_grant(&found, &request.request_id, request.check_label.as_deref())?).map_err(|e| format!("{ERR_CHECK_UNAVAILABLE}: {e}"))?;
        Ok(agents::McpTicket { url: ticket.url, token: crate::secret::Secret::new(ticket.token) })
    }

    /// 動かして確かめる呼び出しの許可（ブラウザの道具の写しだけ・開けるのは、その実行で動かしたものだけ・写しは、その呼び出しのフォルダに）
    fn check_grant(&self, found: &PlayCheck, request_id: &str, label: Option<&str>) -> Result<crate::mcp::relay::Grant, String> {
        if !agents::valid_token(request_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let label = match label {
            Some(l) if valid_shot_label(l) => l.to_string(),
            Some(_) => return Err(agents::ERR_BAD_ID.into()),
            None => "shot".to_string(),
        };
        let logs = self.storage.root().join("agent-logs").join(&found.run_id);
        let builtin = self.mcp_relay.get().is_some_and(|r| r.browser_ready());
        Ok(crate::mcp::relay::Grant {
            run_id: found.run_id.clone(),
            task_id: found.task_id.clone(),
            servers: if builtin || found.server.is_empty() { Vec::new() } else { vec![found.server.clone()] },
            network: false,
            log: Some(logs.join(format!("{}.check.jsonl", found.task_id))),
            check: Some(crate::mcp::relay::CheckGrant { origin: found.origin.clone(), shots: logs.join("shots").join(request_id), label: label.clone() }),
            // 0.6.0（B）：内蔵ブラウザを使えるなら、確かめにも使う（開けるのは、その実行で動かしたものだけ）。使えなければ、Playwright の写し
            browser: builtin.then(|| crate::browser::BrowserGrant {
                reach: crate::browser::BrowserReach::Local,
                shots: logs.join("shots").join(request_id),
                label,
                origin: Some(found.origin.clone()),
                sites: None,
                files: None,
                hold: crate::browser::SHORT_HOLD,
            }),
            engine_root: None,
            gen: None,
            open: None,
        })
    }

    /// 0.5.6：API キーの席が、動かして確かめる呼び出しを始める。返すのは、見せる道具の定義（名前・説明・引数の形）。
    /// 中継の合言葉は、ここに控えて、エンジンには渡さない
    pub fn check_open(&self, check_id: &str, request_id: &str, label: &str) -> Result<Vec<Value>, String> {
        let found = self.checks.lock().unwrap().get(check_id).cloned().ok_or(ERR_CHECK_GONE)?;
        let relay = self.mcp_relay.get().ok_or(ERR_CHECK_UNAVAILABLE)?;
        if self.check_sessions.lock().unwrap().contains_key(request_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let ticket = relay.open(self.check_grant(&found, request_id, Some(label))?).map_err(|e| format!("{ERR_CHECK_UNAVAILABLE}: {e}"))?;
        let listed = relay.handle(&ticket.token, &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
        let tools = listed.and_then(|v| v.pointer("/result/tools").and_then(Value::as_array).cloned()).unwrap_or_default();
        let tools: Vec<Value> = tools.into_iter().map(|t| json!({ "name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"], "title": t["title"] })).collect();
        self.check_sessions.lock().unwrap().insert(request_id.to_string(), CheckSession { token: ticket.token, run_id: found.run_id });
        Ok(tools)
    }

    /// 0.6.9（C）：API キーのチャットの席が、ふだんの作業で、アプリの内蔵ブラウザを使う呼び出しを始める。
    /// 決まりはエージェントと同じ（開くサイトは計画で決めたもの・送信や上げるは人に聞く・人が触ったら止まる）。人の答えは、アプリの中で待つ。
    /// 返すのは、見せる道具の定義。合言葉は、ここに控えて、エンジンには渡さない（呼ぶのは check_call、終えるのは check_close）
    pub fn seat_browser_open(&self, run_id: &str, task_id: &str, request_id: &str, external: bool, sites: Vec<String>) -> Result<Vec<Value>, String> {
        if !agents::valid_token(run_id) || !agents::valid_token(task_id) || !agents::valid_token(request_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let relay = self.mcp_relay.get().ok_or(ERR_CHECK_UNAVAILABLE)?;
        if !relay.browser_ready() {
            return Err(format!("{ERR_CHECK_UNAVAILABLE}: builtin browser is off"));
        }
        if self.check_sessions.lock().unwrap().contains_key(request_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let logs = self.storage.root().join("agent-logs").join(run_id);
        // 0.6.10（A）：上げる・落とすのは、その作業だけの置き場（前の作業の成果物は、始める前に、エンジンが写しておく）
        let seat_dir = agents::seat_dir(self.storage.root(), run_id, task_id);
        std::fs::create_dir_all(seat_dir.join("assets")).map_err(|e| format!("storage: {e}"))?;
        let grant = crate::mcp::relay::Grant {
            run_id: run_id.to_string(),
            task_id: format!("{task_id}-seat"),
            servers: Vec::new(),
            network: external,
            log: Some(logs.join(format!("{task_id}.seat-browser.jsonl"))),
            check: None,
            browser: Some(crate::browser::BrowserGrant {
                reach: if external { crate::browser::BrowserReach::External } else { crate::browser::BrowserReach::Local },
                shots: logs.join("shots").join(request_id),
                label: format!("{}-browser", task_id.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).take(24).collect::<String>()),
                origin: None,
                sites: external.then(|| sites.iter().filter_map(|s| crate::browser::normalize_site(s)).take(20).collect()),
                files: Some(crate::browser::BrowserFiles { workdir: seat_dir, log: Some(logs.join(format!("{task_id}.downloads.jsonl"))) }),
                hold: crate::browser::send_wait(),
            }),
            engine_root: None,
            gen: None,
            open: None,
        };
        let ticket = relay.open(grant).map_err(|e| format!("{ERR_CHECK_UNAVAILABLE}: {e}"))?;
        let listed = relay.handle(&ticket.token, &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
        let tools = listed.and_then(|v| v.pointer("/result/tools").and_then(Value::as_array).cloned()).unwrap_or_default();
        let tools: Vec<Value> = tools.into_iter().map(|t| json!({ "name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"], "title": t["title"] })).collect();
        self.check_sessions.lock().unwrap().insert(request_id.to_string(), CheckSession { token: ticket.token, run_id: run_id.to_string() });
        Ok(tools)
    }

    /// API キーの席の道具の呼び出しを、中継に渡す（決まりは、契約の CLI の席と同じ：開ける場所・ファイルの引数・写しの保存）。
    /// 返すのは、MCP の道具の結果（content に、文と画像）
    pub fn check_call(&self, request_id: &str, name: &str, arguments: Value) -> Result<Value, String> {
        let token = self.check_sessions.lock().unwrap().get(request_id).map(|s| s.token.clone()).ok_or(ERR_CHECK_GONE)?;
        let relay = self.mcp_relay.get().ok_or(ERR_CHECK_UNAVAILABLE)?;
        let answer = relay.handle(&token, &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": arguments } })).unwrap_or(Value::Null);
        if let Some(result) = answer.get("result") {
            return Ok(result.clone());
        }
        let text = answer.pointer("/error/message").and_then(Value::as_str).unwrap_or("the tool failed").to_string();
        Ok(json!({ "content": [{ "type": "text", "text": text }], "isError": true }))
    }

    /// API キーの席の、動かして確かめる呼び出しを終える（合言葉を消して、写しの名前と回数を返す）
    pub fn check_close(&self, request_id: &str) -> CheckSessionEnd {
        let Some(session) = self.check_sessions.lock().unwrap().remove(request_id) else { return CheckSessionEnd::default() };
        let Some(relay) = self.mcp_relay.get() else { return CheckSessionEnd::default() };
        let usage = relay.close(&session.token);
        CheckSessionEnd { shots: usage.shots.iter().map(|n| format!("{request_id}/{n}")).collect(), calls: usage.calls.iter().map(|c| c.count).sum(), refused: usage.refused }
    }

    /// 0.5.5「動かして確かめる」を始める：その作業用のコピーを、作ったものを開くのと同じ仕組みで、127.0.0.1 で動かし、
    /// その確かめだけのブラウザの道具の写し（0.5.6。記録を残さない新しいブラウザ）を立てて、確認する席に渡せるようにする。
    /// 利用者が足したブラウザの道具は、つなぎ直さない（ほかの会話の作業者が、同じときに使っていることがある）。
    /// 計画の承認が、作ったものを開くときの同意の代わり（承認の画面に「確認で、できたものをブラウザで開いて確かめます」と出す）
    pub fn check_start(&self, conv_id: &str, run_id: &str, task_id: &str) -> Result<CheckView, String> {
        let relay = self.mcp_relay.get().ok_or(ERR_CHECK_UNAVAILABLE)?;
        if agents::elevated() {
            return Err(agents::ERR_ADMIN.into());
        }
        // 0.6.5（通しの試しで見つけた）：内蔵ブラウザが使えるときは、それで確かめる（利用者が足したブラウザの道具は、要らない・写しも立てない）。
        // 前は、内蔵ブラウザで確かめるのに、Chrome DevTools か Playwright が MCP に無いと「ブラウザの道具が無い」で動かさずに確かめていた
        let builtin = relay.browser_ready();
        let server = if builtin { None } else { Some(pick_browser(&relay.servers()).ok_or(ERR_CHECK_NO_BROWSER)?) };
        let view = self.play_start_as(conv_id, run_id, task_id, true)?;
        let Some(url) = view.url.clone() else {
            self.plays.stop(&view.id);
            return Err(play::ERR_EXITED.into());
        };
        let copy = match &server {
            None => String::new(),
            Some(server) => match relay.start_copy(&server.id) {
                Ok(copy) => copy,
                Err(e) => {
                    self.plays.stop(&view.id);
                    // 写しを立てられない設定（秘密の環境変数・いま動いているブラウザにつなぐ）は、利用者のサーバーを借りずに、動かさずに確かめる
                    if e == crate::mcp::ERR_NO_COPY {
                        return Err(ERR_CHECK_NO_COPY.into());
                    }
                    return Err(format!("{ERR_CHECK_BROWSER}: {}", agents::redact_secrets(&e)));
                }
            },
        };
        self.checks.lock().unwrap().insert(view.id.clone(), PlayCheck { run_id: run_id.to_string(), task_id: task_id.to_string(), origin: origin_of(&url), server: copy });
        Ok(CheckView { id: view.id, url, browser: server.map(|s| s.name).unwrap_or_else(|| BUILTIN_CHECK_BROWSER.to_string()) })
    }

    /// 動かして確かめるのを終える：動かしたものを止め、確かめ用のブラウザの道具の写しを止める（使ったブラウザも閉じる）
    pub fn check_stop(&self, id: &str) {
        let check = self.checks.lock().unwrap().remove(id);
        self.plays.stop(id);
        if let (Some(check), Some(relay)) = (check, self.mcp_relay.get()) {
            if !check.server.is_empty() {
                relay.drop_copy(&check.server);
            }
        }
    }

    /// その実行の「動かして確かめる」を、全部終える（実行を止めたとき）
    pub fn check_stop_run(&self, run_id: &str) {
        let ids: Vec<String> = self.checks.lock().unwrap().iter().filter(|(_, c)| c.run_id == run_id).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.check_stop(&id);
        }
        // API キーの席の呼び出しの控えも、消す（合言葉は、中継の close_run で、もう使えない）
        self.check_sessions.lock().unwrap().retain(|_, s| s.run_id != run_id);
    }

    /// 動かして確かめたときの画面の写しを読む（返すのは、種類と base64）。その実行の写しの置き場所の中だけ
    pub fn check_shot(&self, run_id: &str, shot: &str) -> Result<(String, String), String> {
        use base64::Engine as _;
        if !agents::valid_token(run_id) || !valid_shot_ref(shot) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let file = self.storage.root().join("agent-logs").join(run_id).join("shots").join(shot);
        let bytes = std::fs::read(&file).map_err(|_| "shot_not_found".to_string())?;
        let mime = match file.extension().and_then(|e| e.to_str()) {
            Some("jpg") => "image/jpeg",
            Some("webp") => "image/webp",
            _ => "image/png",
        };
        Ok((mime.to_string(), base64::engine::general_purpose::STANDARD.encode(bytes)))
    }

    pub fn cli_stop(&self, request_id: &str) {
        agents::cli_seat::stop_cli_chat(&self.running, request_id);
    }

    /// 登録してある CLI の、ログインの状態（席にできるものと、Grok Build）。
    /// 0.6.23：Google の CLI は、確かめる公式のコマンドが無いので、「分からない」として、登録してあることだけを返す
    /// 0.6.56：only を渡すと、その CLI だけを確かめる（ログインの手引きが、待つあいだに何度も確かめるため。全部だと数十秒かかる）
    pub fn cli_status(&self, only: Option<agents::AgentKind>) -> Vec<agents::cli_seat::CliStatus> {
        // 0.6.33：席にできる CLI は、全部返す（確かめるコマンドが無い Muse Code も。前は返さず、オンにしても席の候補に出なかった）
        let agents = self.agents.lock().unwrap().clone();
        // 0.8.48：CLI ごとに数秒〜25秒かかる（モデルの一覧も取る）ので、並べて確かめる
        let list: Vec<&agents::AgentInfo> = agents.iter().filter(|a| agents::cli_seat::is_seat_kind(a.kind) && only.is_none_or(|k| k == a.kind)).collect();
        std::thread::scope(|scope| {
            let handles: Vec<_> = list.iter().map(|a| scope.spawn(move || agents::cli_seat::cli_status(a))).collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        })
    }

    /// その CLI のログインのコマンドを、新しいターミナルで動かす（ログインは、利用者が、そのターミナルで進める）
    /// 0.6.58：ログインを前もって確かめられない CLI（GitHub Copilot CLI）が、本当に動くかを、1回だけ聞いて確かめる。
    /// 利用者が手引きの「動くか試す」を押したときだけ（契約の枠を1回使う）。ふつうの席の呼び出しと同じ囲い・同じ断る決まりで動かす
    pub fn cli_try(&self, kind: agents::AgentKind) -> Result<agents::cli_seat::CliTry, String> {
        if !agents::cli_seat::can_try(kind) {
            return Err(agents::cli_seat::ERR_NOT_SEAT.into());
        }
        let agent = self.agents.lock().unwrap().iter().find(|a| a.kind == kind).cloned().ok_or(agents::ERR_NOT_REGISTERED)?;
        let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let request = agents::cli_seat::CliChatRequest {
            request_id: format!("try-{millis}"),
            kind,
            model: None,
            prompt: agents::cli_seat::TRY_PROMPT.into(),
            schema: None,
            images: Vec::new(),
            web_search: false,
            integration_run: None,
            review_task: None,
            time_limit_sec: Some(120),
            play_check: None,
            check_label: None,
            open_conv: None,
            google_login: false,
            opt_in: false,
        };
        let outcome = agents::cli_seat::run_cli_chat(self.storage.root(), &agent, &request, &self.running, None)?;
        Ok(agents::cli_seat::read_try(&outcome))
    }

    pub fn cli_login(&self, kind: agents::AgentKind) -> Result<(), String> {
        let agent = self.agents.lock().unwrap().iter().find(|a| a.kind == kind).cloned().ok_or(agents::ERR_NOT_REGISTERED)?;
        agents::cli_seat::open_login_terminal(&agent)
    }

    /// 置くファイルの元を、その会話の画像の添付から見つける（ほかの会話・ほかの場所のファイルは、写せない）
    /// 0.6.10（A）：元が、同じ実行の API キーの席の置き場・エージェントの作業用のコピーにあるものも写せる（その実行の中だけ）
    fn place_sources(&self, conv_id: &str, run_id: &str, files: &[agents::PlaceFile]) -> Result<Vec<(String, std::path::PathBuf)>, String> {
        files
            .iter()
            .map(|f| {
                if !agents::valid_place_path(&f.path) {
                    return Err(agents::ERR_BAD_PATH.to_string());
                }
                if let Some(source) = agents::run_file_source(self.storage.root(), run_id, f) {
                    return Ok((f.path.clone(), source?));
                }
                Ok((f.path.clone(), workspace::image_attachment_path(self.storage.root(), conv_id, &f.attachment)?))
            })
            .collect()
    }

    /// 0.6.10（A）：API キーのチャットの席の置き場に、ファイルを置いて（prepared なら、前の作業の成果物として）、置き場の成果物の一覧を返す
    pub fn seat_files(&self, conv_id: &str, run_id: &str, task_id: &str, files: &[agents::PlaceFile], prepared: bool) -> Result<Vec<agents::SeatFile>, String> {
        let sources = self.place_sources(conv_id, run_id, files)?;
        agents::seat_files(self.storage.root(), run_id, task_id, &sources, prepared)
    }

    /// 仕上げ：全部の作業を、合わせるための作業用のコピーで合わせる（ユーザーのブランチには、触らない）
    pub fn agent_integration_build(&self, conv_id: &str, run_id: &str, task_ids: &[String], files: &[agents::PlaceFile]) -> Result<agents::IntegrationBuild, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let sources = self.place_sources(conv_id, run_id, files)?;
        agents::integration_build(self.storage.root(), &workspace, run_id, task_ids, &sources)
    }

    /// 仕上げ：合わせた結果で、テストを動かす
    pub fn agent_integration_check(&self, conv_id: &str, run_id: &str) -> Result<agents::IntegrationCheck, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let commands = self.effective_commands(&workspace);
        let (secrets, _) = self.workspace_secrets(&workspace, &commands);
        agents::integration_check(self.storage.root(), run_id, &commands, &self.running, &secrets)
    }

    /// 仕上げ：ぶつかりを直す作業の、作業用のコピーを用意する
    pub fn agent_integration_prepare_fix(&self, conv_id: &str, run_id: &str, fix_id: &str, task_id: &str) -> Result<Vec<String>, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        agents::integration_prepare_fix(self.storage.root(), &workspace, run_id, fix_id, task_id)
    }

    /// 仕上げ：直す作業の結果を、合わせた結果に入れる（ぶつかりの印が残っていれば、入れずに、その場所を返す）
    pub fn agent_integration_merge_fix(&self, conv_id: &str, run_id: &str, fix_id: &str) -> Result<Vec<String>, String> {
        self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        agents::integration_merge_fix(self.storage.root(), run_id, fix_id)
    }

    /// 仕上げ：合わせた結果に、作業ノートを置く（「リポジトリにも置く」をオンにしたときだけ、取り込む前に）
    pub fn agent_integration_note(&self, conv_id: &str, run_id: &str, text: &str) -> Result<(), String> {
        self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        agents::integration_write_note(self.storage.root(), run_id, text)
    }

    pub fn agent_integrate(&self, conv_id: &str, run_id: &str, task_ids: &[String]) -> Result<agents::IntegrateOutcome, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        agents::integrate_with(self.storage.root(), &workspace, run_id, task_ids, &|task_id| {
            self.terminals_stop_run(run_id, Some(task_id));
            self.run_cleanups(&workspace, run_id, &[task_id.to_string()])
        })
    }

    /// 0.6.13：自動で取り込んだもの（before から after まで）を、取り消す
    pub fn agent_revert_integration(&self, conv_id: &str, run_id: &str, before: &str, after: &str) -> Result<agents::RevertOutcome, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        agents::revert_integration(self.storage.root(), &workspace, run_id, before, after)
    }

    /// 0.6.4（A）：git に入れなかった大きいファイルを、作業場所の .gitignore に足す（人がボタンを押したときだけ）。足した行を返す
    pub fn agent_ignore_large(&self, conv_id: &str, paths: &[String]) -> Result<Vec<String>, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        crate::large::add_to_gitignore(&workspace, paths)
    }

    /// 0.6.0（D）：実行の成果を、1つの PR 用のブランチにする（ユーザーのブランチには触らない）
    pub fn agent_pr_prepare(&self, conv_id: &str, run_id: &str, task_ids: &[String]) -> Result<crate::pr::PrPrepared, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        crate::pr::prepare(self.storage.root(), &workspace, run_id, task_ids)
    }

    /// 0.6.24：作業場所の origin の、持ち主と名前（GitHub の Issue の一覧を読むため。読むだけ）
    pub fn agent_repo(&self, conv_id: &str) -> Result<Option<crate::pr::RepoRef>, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        Ok(crate::pr::origin_repo(&workspace))
    }

    /// 0.6.0（D）：PR 用のブランチを origin に送る（人が押したときだけ。認証は、ユーザーの git の設定）
    pub fn agent_pr_push(&self, conv_id: &str, run_id: &str) -> Result<(), String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        crate::pr::push(&workspace, run_id)
    }

    /// 「開く」：その作業の作業用のコピーを、この PC の中だけで動かす。作業場所ごとの同意が要る
    pub fn play_start(&self, conv_id: &str, run_id: &str, task_id: &str) -> Result<play::PlayView, String> {
        self.play_start_as(conv_id, run_id, task_id, false)
    }

    /// approved：計画の承認で、動かして確かめることを許した（作業場所ごとの同意の代わり。0.5.5）
    fn play_start_as(&self, conv_id: &str, run_id: &str, task_id: &str, approved: bool) -> Result<play::PlayView, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let commands = self.commands_of(&workspace);
        if !commands.play && !approved {
            return Err(play::ERR_NEEDS_CONSENT.into());
        }
        if !agents::valid_token(run_id) || !agents::valid_token(task_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let dir = agents::worktree_dir(self.storage.root(), run_id, task_id);
        if !dir.join(".git").exists() {
            return Err(if agents::wsl_mark(self.storage.root(), run_id, task_id).is_some() { play::ERR_WSL } else { "worktree_not_found" }.into());
        }
        // この作業場所の秘密は、開くときの台本にも渡す（出力に値が出たら、伏せる）。
        // この実行で作業者が書き換えた台本を、人がまだ確かめていなければ、渡さずに動かす（0.5.4）
        let (secrets, _) = self.workspace_secrets(&workspace, &commands);
        let held = agents::held_scripts_in(self.storage.root(), run_id, task_id, &commands);
        self.plays.start(&self.running, run_id, task_id, &dir, &secrets, &held)
    }

    /// 0.6.15：言葉で「開く」：その会話の作業場所（取り込んだあとのもの）を、この PC の中だけで動かす。
    /// 決まりは、作業用のコピーを開くときと同じ（作業場所ごとの同意・秘密は出力で伏せる・書き換わった台本を人が確かめるまで秘密を渡さない）。
    /// base_run は、台本を比べる実行（その会話で取り込んだ、いちばん新しい実行）。無ければ比べない（人が置いたファイルだけ）
    pub fn play_start_workspace(&self, conv_id: &str, base_run: Option<&str>) -> Result<play::PlayView, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let commands = self.commands_of(&workspace);
        if !commands.play {
            return Err(play::ERR_NEEDS_CONSENT.into());
        }
        if !agents::valid_token(conv_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let (secrets, _) = self.workspace_secrets(&workspace, &commands);
        let held = self.workspace_held(&workspace, base_run, &commands);
        self.plays.start(&self.running, play::WORKSPACE_RUN, conv_id, &workspace, &secrets, &held)
    }

    /// 取り込んだあとの作業場所で、その実行の始まりから書き換わった台本のうち、人がまだ OK していないもの
    fn workspace_held(&self, workspace: &Path, base_run: Option<&str>, commands: &WorkspaceCommands) -> Vec<String> {
        let Some(run) = base_run.filter(|r| agents::valid_token(r)) else { return Vec::new() };
        match agents::root_base(self.storage.root(), run) {
            Some(base) => crate::wsecrets::held_scripts(self.storage.root(), run, workspace, &base, commands),
            None => Vec::new(),
        }
    }

    /// 0.6.15：作業場所の、書き換わった台本を、人が確かめた（いまの中身だけ）
    pub fn workspace_secrets_approve(&self, conv_id: &str, base_run: &str) -> Result<Vec<String>, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let commands = self.commands_of(&workspace);
        if !agents::valid_token(base_run) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let base = agents::root_base(self.storage.root(), base_run).ok_or("worktree_not_found")?;
        crate::wsecrets::approve_scripts(self.storage.root(), base_run, &workspace, &base, &commands)
    }

    /// 0.6.15：言葉で開く場所。その会話の作業場所か、その会話の実行の作業用のコピーだけ（ほかの場所は開かない）。
    /// run_id と task_id が無ければ作業場所。実行は、その会話のものか（作業の記録に、その会話の印がある）を確かめる
    pub fn chat_open_dir(&self, conv_id: &str, run: Option<(&str, &str)>) -> Result<PathBuf, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        match run {
            None if workspace.is_dir() => Ok(workspace),
            None => Err(workspace::ERR_NO_WORKSPACE.into()),
            Some((run_id, task_id)) => self.play_folder(run_id, task_id),
        }
    }

    /// 0.6.16：その場所（作業場所か、実行の作業用のコピー）の中身の見立て（Web のものか・動かせないプロジェクトか・既定のアプリで開けるファイル）
    pub fn chat_open_probe(&self, conv_id: &str, run: Option<(&str, &str)>) -> Result<crate::open_file::Probe, String> {
        let dir = self.chat_open_dir(conv_id, run)?;
        Ok(crate::open_file::probe(&dir))
    }

    /// 0.6.16：その場所の中の、1つのファイル（相対パス）の正規の場所。開いてよい種類だけ・中にあるものだけ（リンクで外に出るものは断る）
    pub fn chat_open_file(&self, conv_id: &str, run: Option<(&str, &str)>, rel: &str) -> Result<PathBuf, String> {
        let dir = self.chat_open_dir(conv_id, run)?;
        let file = crate::open_file::resolve(&dir, rel)?;
        if !crate::open_file::has_app(&file) {
            return Err(crate::open_file::ERR_NO_APP.into());
        }
        Ok(file)
    }

    /// 人が、その作業用のコピーの、書き換わった台本を確かめて、秘密を渡すことを OK した（その実行の中で、いまの中身だけ）
    pub fn agent_secrets_approve(&self, conv_id: &str, run_id: &str, task_id: &str) -> Result<Vec<String>, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let commands = self.commands_of(&workspace);
        agents::approve_scripts_in(self.storage.root(), run_id, task_id, &commands)
    }

    /// その作業用のコピーで、テストをもう一度動かす（人が台本を確かめたあと、秘密を渡して）
    pub fn agent_retest(&self, conv_id: &str, run_id: &str, task_id: &str) -> Result<Option<agents::TestResult>, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let commands = self.commands_of(&workspace);
        let (secrets, _) = self.workspace_secrets(&workspace, &commands);
        agents::retest_task(self.storage.root(), run_id, task_id, &commands, &self.running, &secrets)
    }

    /// 0.6.0（A）：1つの作業だけを止める（「今すぐ割り込む」）
    pub fn agent_stop_task(&self, run_id: &str, task_id: &str) -> bool {
        self.running.stop_task(run_id, task_id)
    }

    /// 0.6.0（A）：動いている作業に、人の話しかけを、公式の差し込みで渡す（Claude Code だけ）
    pub fn agent_inject(&self, run_id: &str, task_id: &str, text: &str) -> Result<(), String> {
        if !agents::valid_token(run_id) || !agents::valid_token(task_id) || text.trim().is_empty() || text.len() > 16_000 {
            return Err(agents::ERR_BAD_ID.into());
        }
        self.running.inject(run_id, task_id, text)
    }

    /// 0.6.0（E）：人が公式のアプリで直した変更を、読み直す（コミット・差分・テスト）
    pub fn agent_reread(&self, conv_id: &str, run_id: &str, task_id: &str) -> Result<agents::RereadOutcome, String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        let commands = self.commands_of(&workspace);
        let (secrets, _) = self.workspace_secrets(&workspace, &commands);
        agents::reread_task(self.storage.root(), run_id, task_id, &commands, &self.running, &secrets)
    }

    /// 0.6.0（E）：作業用のコピーを、公式のアプリで開く（PC の画面からだけ）
    pub fn open_worktree_in(&self, run_id: &str, task_id: &str, app: crate::open_in::OpenApp) -> Result<(), String> {
        let dir = self.play_folder(run_id, task_id)?;
        crate::open_in::open_in(app, &dir)
    }

    /// 作業用のコピーの場所（「フォルダを開く」に使う。まだあるものだけ）
    pub fn play_folder(&self, run_id: &str, task_id: &str) -> Result<PathBuf, String> {
        if !agents::valid_token(run_id) || !agents::valid_token(task_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        let dir = agents::worktree_dir(self.storage.root(), run_id, task_id);
        if dir.is_dir() {
            Ok(dir)
        } else {
            Err("worktree_not_found".into())
        }
    }

    /// その実行のエージェントを止めて、中継の MCP の合言葉も、全部使えなくする
    pub fn agent_stop(&self, run_id: &str) {
        self.running.stop_run(run_id);
        if let Some(relay) = self.mcp_relay.get() {
            relay.close_run(run_id);
        }
        // 動かして確かめていたものも、止める
        self.check_stop_run(run_id);
    }

    pub fn agent_cleanup(&self, conv_id: &str, run_id: &str, delete_branches: bool) -> Result<(), String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        self.agent_stop(run_id);
        // 開くために動かしているものも止める（動いたままだと、作業用のコピーを消せない）
        self.plays.stop_run(run_id, None);
        self.terminals_stop_run(run_id, None);
        self.run_cleanups(&workspace, run_id, &agents::run_task_ids(self.storage.root(), run_id));
        agents::cleanup_run(self.storage.root(), &workspace, run_id, delete_branches)
    }

    pub fn agent_cleanup_task(&self, conv_id: &str, run_id: &str, task_id: &str, delete_branch: bool) -> Result<(), String> {
        let workspace = self.workspace_of(conv_id).ok_or(workspace::ERR_NO_WORKSPACE)?;
        self.plays.stop_run(run_id, Some(task_id));
        self.terminals_stop_run(run_id, Some(task_id));
        self.run_cleanups(&workspace, run_id, &[task_id.to_string()]);
        agents::cleanup_task(self.storage.root(), &workspace, run_id, task_id, delete_branch)
    }

    // ---- 名前での振り分け（サーバー版の、JS エンジンとの橋が使う） ----

    /// エンジンからの頼みを、名前で振り分ける。知らない名前は、断る。
    /// `stream` には、途中で流すもの（中継の応答の断片、エージェントの出力の行）を渡す
    pub async fn call(self: &Arc<Self>, op: &str, args: Value, stream: impl Fn(Value) + Send + Sync + 'static) -> Result<Value, String> {
        let to_json = |v: Result<(), String>| v.map(|_| Value::Null);
        match op {
            "relay_fetch" => {
                let request: RelayRequest = arg(&args, "request")?;
                let request_id: String = arg(&args, "requestId")?;
                let status = self.relay_fetch(request, request_id, |event| stream(serde_json::to_value(event).unwrap_or(Value::Null))).await?;
                Ok(json!(status))
            }
            "relay_cancel" => {
                self.relay_cancel(&arg::<String>(&args, "requestId")?);
                Ok(Value::Null)
            }
            "key_readiness" => Ok(self.key_readiness()),
            "storage_load" => serde_json::to_value(self.storage.load()).map_err(|e| format!("storage: {e}")),
            "storage_save_conversation" => to_json(self.storage.save_conversation(args.get("conversation").unwrap_or(&Value::Null))),
            "storage_delete_conversation" => to_json(self.delete_conversation(&arg::<String>(&args, "id")?)),
            "storage_save_settings" => to_json(self.storage.save_settings(args.get("settings").unwrap_or(&Value::Null))),
            "storage_load_blob" => self.storage.load_blob(&arg::<String>(&args, "name")?),
            "storage_save_blob" => to_json(self.storage.save_blob(&arg::<String>(&args, "name")?, args.get("value").unwrap_or(&Value::Null))),
            "attach_load" => workspace::load_attachment(self.storage.root(), &arg::<String>(&args, "convId")?, &arg::<String>(&args, "id")?).map(Value::String),
            "workspace_get" => Ok(serde_json::to_value(self.workspace_get(&arg::<String>(&args, "convId")?)).unwrap_or(Value::Null)),
            // 作業場所のファイルの名前の一覧（マネージャーの計画に添える。中身は読まない）
            "workspace_files" => {
                let path = self.workspace_of(&arg::<String>(&args, "convId")?).ok_or(workspace::ERR_NO_WORKSPACE)?;
                let files = tokio::task::spawn_blocking(move || workspace::list_files(&path)).await.map_err(|_| "list_failed".to_string())??;
                Ok(json!(files))
            }
            // 計画を立てる席に渡す、ファイルの中身の要点（0.5.6。エンジンだけ。つないできた画面からは、頼めない）
            "workspace_excerpts" => {
                let path = self.workspace_of(&arg::<String>(&args, "convId")?).ok_or(workspace::ERR_NO_WORKSPACE)?;
                let excerpts = tokio::task::spawn_blocking(move || workspace::plan_excerpts(&path)).await.map_err(|_| "list_failed".to_string())??;
                serde_json::to_value(excerpts).map_err(|_| "list_failed".to_string())
            }
            // 0.6.0：作業者が読む、自分の MCP の名前（承認の画面に出す。名前だけ）
            "own_mcp" => {
                let host = self.clone();
                let conv_id: String = arg(&args, "convId")?;
                let names = tokio::task::spawn_blocking(move || host.own_mcp(&conv_id)).await.map_err(|_| "list_failed".to_string())??;
                serde_json::to_value(names).map_err(|_| "list_failed".to_string())
            }
            "agent_list" => Ok(serde_json::to_value(self.agent_list()).unwrap_or(Value::Null)),
            "agent_run" => {
                let conv_id: String = arg(&args, "convId")?;
                let request: AgentRequest = arg(&args, "request")?;
                let host = self.clone();
                let outcome =
                    tokio::task::spawn_blocking(move || host.agent_run(&conv_id, &request, |line| stream(Value::String(line.to_string())))).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_stop" => {
                self.agent_stop(&arg::<String>(&args, "runId")?);
                Ok(Value::Null)
            }
            "agent_integrate" => {
                let (conv_id, run_id, task_ids): (String, String, Vec<String>) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "taskIds")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_integrate(&conv_id, &run_id, &task_ids)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_revert_integration" => {
                let (conv_id, run_id, before, after): (String, String, String, String) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "before")?, arg(&args, "after")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_revert_integration(&conv_id, &run_id, &before, &after)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_integration_build" => {
                let (conv_id, run_id, task_ids, files): (String, String, Vec<String>, Vec<agents::PlaceFile>) =
                    (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "taskIds")?, arg(&args, "files")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_integration_build(&conv_id, &run_id, &task_ids, &files)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_integration_check" => {
                let (conv_id, run_id): (String, String) = (arg(&args, "convId")?, arg(&args, "runId")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_integration_check(&conv_id, &run_id)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_secrets_approve" => {
                let (conv_id, run_id, task_id): (String, String, String) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "taskId")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_secrets_approve(&conv_id, &run_id, &task_id)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_stop_task" => Ok(json!(self.agent_stop_task(&arg::<String>(&args, "runId")?, &arg::<String>(&args, "taskId")?))),
            "agent_inject" => {
                self.agent_inject(&arg::<String>(&args, "runId")?, &arg::<String>(&args, "taskId")?, &arg::<String>(&args, "text")?)?;
                Ok(Value::Null)
            }
            "agent_reread" => {
                let (conv_id, run_id, task_id): (String, String, String) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "taskId")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_reread(&conv_id, &run_id, &task_id)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_retest" => {
                let (conv_id, run_id, task_id): (String, String, String) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "taskId")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_retest(&conv_id, &run_id, &task_id)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_integration_prepare_fix" => {
                let (conv_id, run_id, fix_id, task_id): (String, String, String, String) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "fixId")?, arg(&args, "taskId")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_integration_prepare_fix(&conv_id, &run_id, &fix_id, &task_id)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_integration_merge_fix" => {
                let (conv_id, run_id, fix_id): (String, String, String) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "fixId")?);
                let host = self.clone();
                let outcome = tokio::task::spawn_blocking(move || host.agent_integration_merge_fix(&conv_id, &run_id, &fix_id)).await.map_err(|_| "agent_failed".to_string())??;
                serde_json::to_value(outcome).map_err(|_| "agent_failed".to_string())
            }
            "agent_integration_note" => {
                let (conv_id, run_id, text): (String, String, String) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "text")?);
                let host = self.clone();
                tokio::task::spawn_blocking(move || host.agent_integration_note(&conv_id, &run_id, &text)).await.map_err(|_| "agent_failed".to_string())??;
                Ok(serde_json::Value::Null)
            }
            "agent_read_image" => {
                let (run_id, task_id, path): (String, String, String) = (arg(&args, "runId")?, arg(&args, "taskId")?, arg(&args, "path")?);
                serde_json::to_value(agents::read_task_image(self.storage.root(), &run_id, &task_id, &path)?).map_err(|_| "agent_failed".to_string())
            }
            "agent_cleanup" => {
                let (conv_id, run_id, delete): (String, String, bool) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "deleteBranches")?);
                let host = self.clone();
                to_json(tokio::task::spawn_blocking(move || host.agent_cleanup(&conv_id, &run_id, delete)).await.map_err(|_| "agent_failed".to_string())?)
            }
            "agent_cleanup_task" => {
                let (conv_id, run_id, task_id, delete): (String, String, String, bool) = (arg(&args, "convId")?, arg(&args, "runId")?, arg(&args, "taskId")?, arg(&args, "deleteBranch")?);
                let host = self.clone();
                to_json(tokio::task::spawn_blocking(move || host.agent_cleanup_task(&conv_id, &run_id, &task_id, delete)).await.map_err(|_| "agent_failed".to_string())?)
            }
            "agent_view" => agents::read_view(self.storage.root(), &arg::<String>(&args, "runId")?, &arg::<String>(&args, "taskId")?, &arg::<String>(&args, "what")?).map(Value::String),
            _ => Err(ERR_UNKNOWN_OP.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::{EnvStore, MemoryStore};

    fn temp(name: &str) -> crate::testdir::TestDir {
        crate::testdir::TestDir::new("multi-ai-chat-test-host", name)
    }

    fn host(name: &str) -> (Arc<Host>, crate::testdir::TestDir) {
        let vault = KeyVault::new(Box::new(MemoryStore::default()));
        vault.unlock();
        let dir = temp(name);
        (Arc::new(Host::new(dir.to_path_buf(), vault)), dir)
    }

    fn server(id: &str, target: &str, enabled: bool) -> crate::mcp::ServerView {
        crate::mcp::ServerView {
            id: id.into(),
            name: id.into(),
            enabled,
            sql_read_only: false,
            kind: "stdio",
            target: target.into(),
            env_names: vec![],
            auth: None,
            status: crate::mcp::Status::Ready,
            error: None,
            version: None,
            tools: vec![],
            rejected: vec![],
        }
    }

    #[test]
    fn the_terminal_reads_the_persons_own_settings_by_default_and_can_be_turned_off() {
        let (host, dir) = host("terminal-profile");
        // 何も無いとき（0.6.18 までの人も）：読む
        assert!(host.terminal_load_profile());
        // 0.6.18 の形（shell だけ）：シェルはそのまま、読む
        std::fs::write(dir.join("terminal.json"), r#"{ "shell": "cmd" }"#).unwrap();
        assert!(host.terminal_load_profile());
        let shell = crate::terminal::shells()[crate::terminal::shells().len() - 1];
        host.set_terminal_shell(shell).unwrap();
        host.set_terminal_load_profile(false).unwrap();
        assert!(!host.terminal_load_profile());
        assert_eq!(host.terminal_shell(), shell);
        // シェルを替えても、「読まない」は残る
        host.set_terminal_shell(crate::terminal::default_shell()).unwrap();
        assert!(!host.terminal_load_profile());
        host.set_terminal_load_profile(true).unwrap();
        assert!(host.terminal_load_profile());
        assert_eq!(host.terminal_shell(), crate::terminal::default_shell());
    }

    #[test]
    fn a_play_check_uses_a_turned_on_browser_tool_and_only_well_formed_screenshot_names() {
        // Chrome DevTools を先に。オフのものと、ブラウザでないものは使わない
        let pw = server("pw", "npx -y @playwright/mcp@latest", true);
        let cd = server("cd", "npx -y chrome-devtools-mcp@latest", true);
        let off = server("off", "npx -y chrome-devtools-mcp@latest", false);
        let fs = server("fs", "npx -y @modelcontextprotocol/server-filesystem C:/x", true);
        assert_eq!(pick_browser(&[pw.clone(), cd, fs.clone()]).unwrap().id, "cd");
        assert_eq!(pick_browser(&[off.clone(), pw]).unwrap().id, "pw");
        assert!(pick_browser(&[off, fs]).is_none());
        // 住所と番号まで（小文字に）
        assert_eq!(origin_of("http://127.0.0.1:5173/index.html?x=1"), "http://127.0.0.1:5173");
        assert_eq!(origin_of("HTTP://LocalHost:8080#a"), "http://localhost:8080");
        // 写しの印は「呼び出しの ID/頭-N.拡張子」だけ（0.5.5 の shot-N と、0.5.6 の「t1-review2-N」）
        assert!(valid_shot_ref("req-1/shot-1.png"));
        assert!(valid_shot_ref("abc/shot-20.jpg"));
        assert!(valid_shot_ref("req-1/t1-review2-3.webp"));
        assert!(valid_shot_ref("req-1/t1_xreview1-1.png"));
        for bad in ["../x/shot-1.png", "req/shot-1.exe", "req/shot-.png", "req/shot-1234.png", "req/..-1.png", "req/a.b-1.png", "shot-1.png", "req/shot-1.png/x", "req/shot-1", "req/-1.png"] {
            assert!(!valid_shot_ref(bad), "{bad}");
        }
        assert!(valid_shot_label("t1-review2") && !valid_shot_label("") && !valid_shot_label("a/b") && !valid_shot_label(&"x".repeat(41)));
    }

    #[tokio::test]
    async fn the_engine_can_only_ask_for_the_listed_operations() {
        let (host, _dir) = host("ops");
        for op in ["key_get", "key_set", "shell", "workspace_set", "agent_register", "", "storage_root"] {
            assert_eq!(host.call(op, json!({}), |_| {}).await.unwrap_err(), ERR_UNKNOWN_OP, "{op}");
        }
        // 引数の形が違えば、断る
        assert!(host.call("relay_cancel", json!({}), |_| {}).await.unwrap_err().starts_with(ERR_BAD_ARGS));
        assert!(host.call("agent_view", json!({ "runId": "../x", "taskId": "t", "what": "diff" }), |_| {}).await.is_err());
    }

    #[tokio::test]
    async fn conversations_settings_and_blobs_go_through_the_same_storage() {
        let (host, _dir) = host("storage");
        host.call("storage_save_conversation", json!({ "conversation": { "id": "c1", "title": "題名" } }), |_| {}).await.unwrap();
        host.call("storage_save_settings", json!({ "settings": { "theme": "x" } }), |_| {}).await.unwrap();
        host.call("storage_save_blob", json!({ "name": "seen", "value": { "a": 1 } }), |_| {}).await.unwrap();
        let loaded = host.call("storage_load", json!({}), |_| {}).await.unwrap();
        assert_eq!(loaded["conversations"][0]["title"], "題名");
        assert_eq!(loaded["settings"]["theme"], "x");
        assert_eq!(host.call("storage_load_blob", json!({ "name": "seen" }), |_| {}).await.unwrap(), json!({ "a": 1 }));
        host.call("storage_delete_conversation", json!({ "id": "c1" }), |_| {}).await.unwrap();
        assert_eq!(host.call("storage_load", json!({}), |_| {}).await.unwrap()["conversations"], json!([]));
    }

    #[tokio::test]
    async fn key_readiness_never_contains_a_key_and_the_relay_refuses_other_destinations() {
        let vault = KeyVault::new(Box::new(EnvStore::from_pairs(&[("openai", "sk-test-key-000000000000000000001234")])));
        vault.unlock();
        let dir = temp("keys");
        let host = Arc::new(Host::new(dir.to_path_buf(), vault));
        let readiness = host.call("key_readiness", json!({}), |_| {}).await.unwrap();
        assert_eq!(readiness["ready"]["openai"], true);
        assert_eq!(readiness["ready"]["anthropic"], false);
        assert!(!readiness.to_string().contains("sk-test"));
        // 決まった宛先でなければ、キーを付ける前に断る
        let request = json!({ "request": { "provider": "openai", "method": "POST", "url": "https://evil.example/v1/responses", "headers": {}, "body": "{}" }, "requestId": "r1" });
        assert_eq!(host.call("relay_fetch", request, |_| {}).await.unwrap_err(), relay::ERR_ENDPOINT);
        // 認証のヘッダーを、エンジンの側から指定することも、できない
        let request =
            json!({ "request": { "provider": "openai", "method": "GET", "url": "https://api.openai.com/v1/models", "headers": { "Authorization": "Bearer x" }, "body": null }, "requestId": "r2" });
        assert!(host.call("relay_fetch", request, |_| {}).await.unwrap_err().starts_with(relay::ERR_HEADER));
    }

    #[test]
    fn workspace_secrets_keep_values_out_of_the_rules_and_need_the_vault_open() {
        use crate::secret::Secret;
        // キーの金庫は、閉じたまま始める（起動時の本人確認の前）
        let vault = KeyVault::new(Box::new(MemoryStore::default()));
        let dir = temp("wsecrets");
        let host = Host::new(dir.to_path_buf(), vault).with_workspace_store(Box::new(MemoryStore::default()));
        let place = dir.join("ws");
        std::fs::create_dir_all(&place).unwrap();
        host.set_workspace("c1", Some(place)).unwrap();
        let ws = host.workspace_of("c1").unwrap();
        let value = "value-of-the-secret-31";
        assert_eq!(host.workspace_secret_set("c1", "API_TOKEN", Secret::new(value)).unwrap_err(), crate::keys::ERR_LOCKED);
        host.vault.unlock();
        assert_eq!(host.workspace_secret_set("c1", "API_TOKEN", Secret::new(value)).unwrap().secrets, vec!["API_TOKEN".to_string()]);
        // 同じ名前は、値を置き換える（名前は増えない）
        assert_eq!(host.workspace_secret_set("c1", "API_TOKEN", Secret::new(value)).unwrap().secrets.len(), 1);
        // 決まりのファイルには、名前だけ
        let saved = std::fs::read_to_string(dir.join("workspace-commands.json")).unwrap();
        assert!(saved.contains("API_TOKEN") && !saved.contains(value), "{saved}");
        // 画面に返す作業場所の情報にも、名前だけ
        assert_eq!(host.workspace_get("c1").unwrap().secrets, vec!["API_TOKEN".to_string()]);
        // 画面から決まりを保存しても、秘密の名前は変わらない
        host.set_commands(&ws, WorkspaceCommands { secrets: vec!["OTHER".into()], test: Some("npm test".into()), ..Default::default() }).unwrap();
        assert_eq!(host.commands_of(&ws).secrets, vec!["API_TOKEN".to_string()]);
        let (found, note) = host.workspace_secrets(&ws, &host.commands_of(&ws));
        assert_eq!((found.len(), found[0].0.as_str(), found[0].1.expose(), note), (1, "API_TOKEN", value, None));
        // 形の悪い名前・空の値は、断る
        assert_eq!(host.workspace_secret_set("c1", "PATH", Secret::new("x")).unwrap_err(), crate::wsecrets::ERR_BAD_NAME);
        assert_eq!(host.workspace_secret_set("c1", "OK_NAME", Secret::new("  ")).unwrap_err(), crate::wsecrets::ERR_BAD_VALUE);
        // 消すと、値も名前も無くなる
        assert!(host.workspace_secret_delete("c1", "API_TOKEN").unwrap().secrets.is_empty());
        assert!(host.workspace_secrets(&ws, &host.commands_of(&ws)).0.is_empty());
        // 名前だけ残って、値が読めないときは、渡さずに理由を返す
        let broken = WorkspaceCommands { secrets: vec!["GONE".into()], ..Default::default() };
        let (found, note) = host.workspace_secrets(&ws, &broken);
        assert!(found.is_empty() && note.unwrap().contains("GONE"));
    }

    #[tokio::test]
    async fn an_agent_cannot_run_without_a_workspace_or_registration() {
        let (host, _dir) = host("agents");
        let request = json!({ "convId": "c1", "request": { "runId": "r1", "taskId": "t1", "agent": "claude", "prompt": "x" } });
        assert_eq!(host.call("agent_run", request.clone(), |_| {}).await.unwrap_err(), workspace::ERR_NO_WORKSPACE);
        host.set_workspace("c1", Some(host.data_root().to_path_buf())).unwrap();
        assert_eq!(host.call("agent_run", request.clone(), |_| {}).await.unwrap_err(), agents::ERR_NOT_REGISTERED);

        assert_eq!(host.set_workspace("../x", None).unwrap_err(), "invalid_id");
    }
}
