//! 手元で動く MCP のサーバー（stdio）とのやりとり。
//!
//! サーバーは、子プロセスとして起こす。決まりは、エージェントと同じ：
//! - シェルを通さない（プログラムと引数を、そのまま渡す）
//! - アプリの秘密（登録した API キー、ライセンスの番号など）は、渡さない
//! - このアプリが管理者の権限で動いているときは、起こさない
//! - 止めるときは、子の子まで、まとめて止める
//!
//! やりとりは、1行に1つの JSON（改行で区切る）。標準入力に要求を書き、標準出力から応答を読む。標準エラーは、記録用（最後のほうだけ、控える）。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::oneshot;

use super::rpc::{self, Era};
use crate::proctree::{self, ProcessTree};

pub const ERR_ADMIN: &str = "mcp_admin_refused";
pub const ERR_NOT_FOUND: &str = "mcp_command_not_found";
pub const ERR_BATCH_FILE: &str = "mcp_batch_file_refused";
pub const ERR_CLOSED: &str = "mcp_server_closed";
pub const ERR_TIMEOUT: &str = "mcp_timeout";
pub const ERR_VERSION: &str = "mcp_version_unsupported";

/// 最初の問い合わせ（server/discover）を待つ時間。npx などは、初回に、取りこみで時間がかかる
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
/// 古い形の挨拶（initialize）を待つ時間
const INIT_TIMEOUT: Duration = Duration::from_secs(90);
/// 1行として受け取る長さの上限（バイト）
const MAX_LINE: usize = 10 * 1024 * 1024;
/// 標準エラーのうち、控えておく長さ（文字）
const STDERR_TAIL: usize = 2000;

/// 起こし方
#[derive(Debug, Clone)]
pub struct StdioSpec {
    /// プログラムの名前（PATH から探す）か、場所（絶対パス）
    pub command: String,
    pub args: Vec<String>,
    /// サーバーに渡す環境変数（鍵やトークンを含む。OS の保存領域から読んだもの）
    pub env: Vec<(String, String)>,
    pub cwd: Option<PathBuf>,
}

/// 応答を待った結果
pub enum Failure {
    /// サーバーが、エラーを返した（JSON-RPC の error）
    Error(Value),
    Timeout,
    Closed,
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

pub struct StdioClient {
    writer: Mutex<ChildStdin>,
    pending: Pending,
    next_id: AtomicU64,
    era: Mutex<Option<Era>>,
    child: Mutex<Child>,
    tree: Option<ProcessTree>,
    alive: Arc<AtomicBool>,
    stderr: Arc<Mutex<String>>,
}

/// プログラムの場所と、その前に付ける引数を決める。名前なら PATH から探し、場所なら、そのまま使う。
/// Windows の .cmd / .bat は、シェル（cmd.exe）を通さないと起こせないので、npm・npx（本体の JavaScript を、node で直接動かす）以外は、断る
fn resolve(command: &str) -> Result<(PathBuf, Vec<String>), String> {
    let path = Path::new(command);
    let found = if path.is_absolute() {
        if !path.is_file() {
            return Err(ERR_NOT_FOUND.into());
        }
        (path.to_path_buf(), Vec::new())
    } else {
        crate::agents::resolve_program(command).ok_or(ERR_NOT_FOUND)?
    };
    if found.0.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat")) {
        return Err(ERR_BATCH_FILE.into());
    }
    Ok(found)
}

impl StdioClient {
    /// サーバーを起こす（まだ、やりとりは始めない。`connect` で始める）
    pub fn spawn(spec: &StdioSpec) -> Result<StdioClient, String> {
        if crate::agents::elevated() {
            return Err(ERR_ADMIN.into());
        }
        let (program, mut args) = resolve(spec.command.trim())?;
        args.extend(spec.args.iter().cloned());
        let mut command = Command::new(&program);
        command.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(cwd) = &spec.cwd {
            command.current_dir(cwd);
        }
        // アプリの秘密と、各ツールのログインを切り替える環境変数を外してから、このサーバー用の環境変数だけを足す
        crate::agents::prepare_env(&mut command, &spec.env);
        proctree::prepare(&mut command);
        let mut child = command.spawn().map_err(|e| format!("mcp_spawn_failed: {e}"))?;
        let tree = ProcessTree::attach(&child).ok();
        let stdin = child.stdin.take().ok_or("mcp_spawn_failed: stdin")?;
        let stdout = child.stdout.take().ok_or("mcp_spawn_failed: stdout")?;
        let stderr = child.stderr.take().ok_or("mcp_spawn_failed: stderr")?;

        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let tail = Arc::new(Mutex::new(String::new()));

        // 標準出力：1行ずつ読んで、番号の合う待ち手に渡す。知らせ（番号の無いもの）は、読み捨てる
        {
            let (pending, alive) = (pending.clone(), alive.clone());
            std::thread::Builder::new()
                .name("mcp-stdout".into())
                .spawn(move || {
                    let mut reader = BufReader::new(stdout);
                    let mut line = Vec::new();
                    loop {
                        line.clear();
                        match (&mut reader).take(MAX_LINE as u64 + 1).read_until(b'\n', &mut line) {
                            Ok(0) | Err(_) => break,
                            Ok(n) if n > MAX_LINE => break,
                            Ok(_) => {}
                        }
                        let Ok(message) = serde_json::from_slice::<Value>(&line) else { continue };
                        let Some(id) = message.get("id").and_then(Value::as_u64) else { continue };
                        if message.get("result").is_none() && message.get("error").is_none() {
                            continue;
                        }
                        if let Some(waiter) = pending.lock().unwrap().remove(&id) {
                            let _ = waiter.send(message);
                        }
                    }
                    alive.store(false, Ordering::SeqCst);
                    // 待っている人たちに、終わったことを知らせる（送り手を捨てる）
                    pending.lock().unwrap().clear();
                })
                .map_err(|e| format!("mcp_spawn_failed: {e}"))?;
        }
        // 標準エラー：最後のほうだけ、控える（つながらないときの手がかり）
        {
            let tail = tail.clone();
            std::thread::Builder::new()
                .name("mcp-stderr".into())
                .spawn(move || {
                    let mut reader = BufReader::new(stderr);
                    let mut buffer = [0u8; 4096];
                    while let Ok(n) = reader.read(&mut buffer) {
                        if n == 0 {
                            break;
                        }
                        let mut tail = tail.lock().unwrap();
                        tail.push_str(&String::from_utf8_lossy(&buffer[..n]));
                        let count = tail.chars().count();
                        if count > STDERR_TAIL {
                            *tail = tail.chars().skip(count - STDERR_TAIL).collect();
                        }
                    }
                })
                .map_err(|e| format!("mcp_spawn_failed: {e}"))?;
        }

        Ok(StdioClient { writer: Mutex::new(stdin), pending, next_id: AtomicU64::new(1), era: Mutex::new(None), child: Mutex::new(child), tree, alive, stderr: tail })
    }

    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// 標準エラーの、最後のほう（鍵らしいものは、呼ぶ側で伏せる）
    pub fn stderr_tail(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }

    fn write(&self, message: &Value) -> Result<(), Failure> {
        let mut line = message.to_string();
        line.push('\n');
        let mut writer = self.writer.lock().unwrap();
        writer.write_all(line.as_bytes()).and_then(|_| writer.flush()).map_err(|_| Failure::Closed)
    }

    /// 要求を1つ送って、応答を待つ。返すのは、応答の全体（result か error が入っている）
    async fn exchange(&self, id: u64, message: Value, timeout: Duration) -> Result<Value, Failure> {
        if !self.alive() {
            return Err(Failure::Closed);
        }
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, sender);
        if let Err(failure) = self.write(&message) {
            self.pending.lock().unwrap().remove(&id);
            return Err(failure);
        }
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(message)) => Ok(message),
            Ok(Err(_)) => Err(Failure::Closed),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                // 待つのをやめたことを、サーバーに知らせる
                let _ = self.write(&rpc::cancelled_notification(id));
                Err(Failure::Timeout)
            }
        }
    }

    fn id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::SeqCst)
    }

    /// やりとりを始める：新しい形（server/discover）を先に試し、だめなら、古い形（initialize）に下がる。
    /// - 対応している版の一覧が返ってきた → 新しい形
    /// - 新しい形のエラー（その版には対応していない、など）が返ってきた → 新しい形のサーバーだが、版が合わない（古い形には、下がらない）
    /// - それ以外のエラー、または、返事が無い → 古い形
    pub async fn connect(&self) -> Result<Era, String> {
        let modern = Era::Modern(rpc::MODERN_VERSION.into());
        let id = self.id();
        match self.exchange(id, rpc::request(id, "server/discover", Value::Null, &modern), PROBE_TIMEOUT).await {
            Ok(message) => {
                if let Some(result) = message.get("result") {
                    if let Some(versions) = result.get("supportedVersions").and_then(Value::as_array) {
                        if versions.iter().any(|v| v.as_str() == Some(rpc::MODERN_VERSION)) {
                            *self.era.lock().unwrap() = Some(modern.clone());
                            return Ok(modern);
                        }
                        return Err(format!("{ERR_VERSION}: {}", versions.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")));
                    }
                } else if let Some(error) = message.get("error").filter(|e| rpc::is_modern_error(e)) {
                    return Err(format!("{ERR_VERSION}: {}", rpc::supported_versions(error).join(", ")));
                }
                // それ以外（知らない要求、というエラーなど）は、古い形のサーバー
            }
            Err(Failure::Closed) => return Err(self.closed()),
            Err(Failure::Timeout) | Err(Failure::Error(_)) => {}
        }
        let id = self.id();
        let reply = match self.exchange(id, rpc::initialize_request(id), INIT_TIMEOUT).await {
            Ok(message) => message,
            Err(Failure::Closed) => return Err(self.closed()),
            Err(_) => return Err(ERR_TIMEOUT.into()),
        };
        if let Some(error) = reply.get("error") {
            return Err(rpc::error_text(error));
        }
        let version = reply.get("result").and_then(|r| r.get("protocolVersion")).and_then(Value::as_str).unwrap_or(rpc::LEGACY_VERSION).to_string();
        self.write(&rpc::initialized_notification()).map_err(|_| self.closed())?;
        let era = Era::Legacy(version);
        *self.era.lock().unwrap() = Some(era.clone());
        Ok(era)
    }

    /// サーバーが終わっていたときの文（標準エラーの最後のほうを、添える）
    pub fn closed(&self) -> String {
        let tail = self.stderr_tail();
        let tail = tail.trim();
        if tail.is_empty() {
            ERR_CLOSED.into()
        } else {
            format!("{ERR_CLOSED}: {}", tail.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>())
        }
    }

    /// 要求を送って、結果（result）を受け取る。`connect` のあとで使う
    pub async fn rpc(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, Failure> {
        let Some(era) = self.era.lock().unwrap().clone() else { return Err(Failure::Closed) };
        let id = self.id();
        let message = self.exchange(id, rpc::request(id, method, params, &era), timeout).await?;
        match message.get("error") {
            Some(error) => Err(Failure::Error(error.clone())),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        }
    }

    /// サーバーを止める：標準入力を閉じる代わりに、子の子まで、まとめて終わらせる
    pub fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
        if let Some(tree) = &self.tree {
            tree.kill();
        }
        let mut child = self.child.lock().unwrap();
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for StdioClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}
