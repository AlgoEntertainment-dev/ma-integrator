//! 「開く」：エージェントが作ったもの（作業用のコピー）を、この PC の中だけで動かして、見られるようにする。
//!
//! - package.json に dev・start・preview の、どれかの台本があれば、それを動かす（npm run …）。
//!   vite なら、127.0.0.1 と、空いている番号を指定する。ほかは、PORT・HOST の環境変数で頼み、出力に出た URL を見る
//! - 無ければ、index.html のあるフォルダを、読むだけで配る（このアプリの中の小さな配り役。127.0.0.1 だけで待つ）
//! - Godot・Unity は、まだ動かせない（フォルダを開く案内だけ）
//!
//! 安全のための決まり：
//! - 子プロセスには、このアプリのキーとライセンスの番号を渡さない（エージェントと同じく、環境から外す）
//! - 待ち受けが 127.0.0.1（か ::1）だけかを、この PC の LAN の住所から、つないでみて確かめる。つながったら（ほかの機械から見える）、止めて断る
//! - 止める合図・窓を閉じる・アプリを終える・しばらく何もしない、のどれでも、子の子まで止める

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::agents::{self, Running};
use crate::proctree::{self, ProcessTree};

/// 0.6.15：作業場所そのもの（取り込んだあと）で開くときの、実行の名前（作業の名前には、会話の ID を使う）
pub const WORKSPACE_RUN: &str = "ws";
pub const ERR_NEEDS_CONSENT: &str = "play_needs_consent";
pub const ERR_NOTHING: &str = "play_nothing";
pub const ERR_UNSUPPORTED: &str = "play_unsupported";
pub const ERR_EXPOSED: &str = "play_exposed";
pub const ERR_EXITED: &str = "play_exited";
pub const ERR_TIMEOUT: &str = "play_timeout";
pub const ERR_NO_NPM: &str = "play_no_npm";
pub const ERR_WSL: &str = "play_wsl";

/// 台本の候補（この順に探す）
pub const SCRIPTS: [&str; 3] = ["dev", "start", "preview"];
/// index.html を探すフォルダ（この順）
const STATIC_DIRS: [&str; 6] = [".", "dist", "build", "public", "docs", "web"];
/// 立ち上がるのを待つ時間
const START_TIMEOUT: Duration = Duration::from_secs(120);
/// 手元に残す出力の行数
const LOG_LINES: usize = 400;
const LINE_CHARS: usize = 2000;
/// 何もしないで、この時間がたったら、止める
pub const IDLE_LIMIT: Duration = Duration::from_secs(30 * 60);
/// 読むだけで配るファイルの大きさの上限
const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;

/// 何で動かすか
#[derive(Debug, Clone, PartialEq)]
pub enum Plan {
    /// package.json の台本（名前と、vite か）
    Script { name: String, vite: bool },
    /// index.html のあるフォルダを、読むだけで配る
    Static { root: PathBuf },
    /// このアプリでは、まだ動かせない（godot・unity）
    Unsupported(&'static str),
    /// 動かせるものが無い
    Nothing,
}

/// 作業用のコピーを見て、何で動かすかを決める
pub fn detect(dir: &Path) -> Plan {
    if dir.join("project.godot").is_file() {
        // 0.6.4（C）：Godot の Web 書き出し（index.html と .pck がそろったフォルダ）があれば、それを読むだけで配る
        return godot_web_export(dir).map(|root| Plan::Static { root }).unwrap_or(Plan::Unsupported("godot"));
    }
    if dir.join("ProjectSettings").join("ProjectVersion.txt").is_file() || (dir.join("Assets").is_dir() && dir.join("ProjectSettings").is_dir()) {
        return Plan::Unsupported("unity");
    }
    if let Some(scripts) = fs::read(dir.join("package.json")).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()).and_then(|v| v.get("scripts").cloned()) {
        for name in SCRIPTS {
            if let Some(text) = scripts.get(name).and_then(|s| s.as_str()).filter(|s| !s.trim().is_empty()) {
                return Plan::Script { name: name.to_string(), vite: text.split_whitespace().any(|w| w == "vite" || w.ends_with("/vite") || w.ends_with("\\vite")) };
            }
        }
    }
    for sub in STATIC_DIRS {
        let root = if sub == "." { dir.to_path_buf() } else { dir.join(sub) };
        if root.join("index.html").is_file() {
            return Plan::Static { root };
        }
    }
    // 0.6.5（ISSUES 274）：いちばん上に何も無ければ、下のフォルダの Godot のプロジェクトも探す（エディターを開くときと同じ、深さ 2 まで）
    if let Some(project) = crate::engine::godot_project_dir(dir) {
        return godot_web_export(&project).map(|root| Plan::Static { root }).unwrap_or(Plan::Unsupported("godot"));
    }
    Plan::Nothing
}

/// 0.6.4（C）：Godot の Web 書き出しを置くフォルダ（作業者への指示では build/web）
const GODOT_WEB_DIRS: [&str; 5] = ["build/web", "export/web", "exports/web", "web", "build"];

/// Godot のプロジェクトの、Web 書き出し（index.html と、.pck のあるフォルダ）
pub fn godot_web_export(project: &Path) -> Option<PathBuf> {
    GODOT_WEB_DIRS.iter().map(|sub| sub.split('/').fold(project.to_path_buf(), |p, part| p.join(part))).find(|root| root.join("index.html").is_file() && has_pck(root))
}

fn has_pck(root: &Path) -> bool {
    fs::read_dir(root).map(|entries| entries.flatten().any(|e| e.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("pck")))).unwrap_or(false)
}

/// 画面に見せる、開いたもの1つの様子
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayView {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    /// script（台本を動かす）／static（読むだけで配る）
    pub kind: String,
    /// 動かしたもの（npm run dev など。読むだけで配るときは、配るフォルダの、作業用のコピーの中の場所）
    pub command: String,
    pub url: Option<String>,
    pub running: bool,
    pub exit_code: Option<i32>,
    /// 出力の最後の部分（秘密らしき文字列は伏せてある）
    pub log: Vec<String>,
    /// 止まった理由（idle＝しばらく何もしなかった・exposed＝ほかの機械から見えた）
    pub reason: Option<String>,
    /// この作業場所の秘密を渡さなかった理由の、書き換わった台本（人がまだ確かめていないもの）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub secrets_held: Vec<String>,
}

struct Play {
    id: String,
    run_id: String,
    task_id: String,
    kind: &'static str,
    command: String,
    url: Mutex<Option<String>>,
    log: Mutex<VecDeque<String>>,
    stop: Arc<AtomicBool>,
    finished: AtomicBool,
    exit_code: Mutex<Option<i32>>,
    tree: Mutex<Option<ProcessTree>>,
    last_active: Mutex<Instant>,
    reason: Mutex<Option<String>>,
    /// 渡した、この作業場所の秘密（出力に値が出たら、伏せる）
    hidden: Mutex<Vec<(String, crate::secret::Secret)>>,
    /// 秘密を渡さなかった理由の、書き換わった台本
    held: Mutex<Vec<String>>,
}

impl Play {
    fn push_log(&self, line: &str) {
        let clean = crate::wsecrets::redact(&strip_ansi(line), &self.hidden.lock().unwrap());
        let text: String = agents::redact_secrets(&clean).chars().take(LINE_CHARS).collect();
        let mut log = self.log.lock().unwrap();
        log.push_back(text);
        while log.len() > LOG_LINES {
            log.pop_front();
        }
    }

    fn view(&self) -> PlayView {
        let log = self.log.lock().unwrap();
        PlayView {
            id: self.id.clone(),
            run_id: self.run_id.clone(),
            task_id: self.task_id.clone(),
            kind: self.kind.to_string(),
            command: self.command.clone(),
            url: self.url.lock().unwrap().clone(),
            running: !self.finished.load(Ordering::SeqCst),
            exit_code: *self.exit_code.lock().unwrap(),
            log: log.iter().skip(log.len().saturating_sub(80)).cloned().collect(),
            reason: self.reason.lock().unwrap().clone(),
            secrets_held: self.held.lock().unwrap().clone(),
        }
    }

    fn halt(&self, reason: Option<&str>) {
        if let Some(reason) = reason {
            let mut slot = self.reason.lock().unwrap();
            if slot.is_none() {
                *slot = Some(reason.to_string());
            }
        }
        self.stop.store(true, Ordering::SeqCst);
        if let Some(tree) = self.tree.lock().unwrap().as_ref() {
            tree.kill();
        }
    }

    /// 止まるのを、少しだけ待つ（作業用のコピーを片付ける前に、ファイルを手放させるため）
    fn wait_finished(&self, limit: Duration) {
        let started = Instant::now();
        while !self.finished.load(Ordering::SeqCst) && started.elapsed() < limit {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// 動いている、開いたもの（id → 様子）
#[derive(Default)]
pub struct Plays {
    plays: Mutex<HashMap<String, Arc<Play>>>,
}

fn new_id() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    format!("p{:x}", nanos ^ (std::process::id() as u128) << 64)
}

impl Plays {
    /// 作業用のコピー dir を動かす。立ち上がって、127.0.0.1 で見られるようになるまで待つ。同じ作業がもう動いていれば、それを返す
    /// held：この実行で作業者が書き換えた台本のうち、人がまだ確かめていないもの。あれば、秘密を渡さずに動かす
    pub fn start(&self, running: &Running, run_id: &str, task_id: &str, dir: &Path, secrets: &[(String, crate::secret::Secret)], held: &[String]) -> Result<PlayView, String> {
        if !agents::valid_token(run_id) || !agents::valid_token(task_id) {
            return Err(agents::ERR_BAD_ID.into());
        }
        if let Some(play) = self.plays.lock().unwrap().values().find(|p| p.run_id == run_id && p.task_id == task_id && !p.finished.load(Ordering::SeqCst)) {
            *play.last_active.lock().unwrap() = Instant::now();
            return Ok(play.view());
        }
        let plan = detect(dir);
        let play = match &plan {
            Plan::Unsupported(engine) => return Err(format!("{ERR_UNSUPPORTED}: {engine}")),
            Plan::Nothing => return Err(ERR_NOTHING.into()),
            Plan::Script { name, .. } => Arc::new(new_play(run_id, task_id, "script", format!("npm run {name}"))),
            Plan::Static { root } => {
                let shown = root.strip_prefix(dir).ok().map(|p| p.to_string_lossy().replace('\\', "/")).filter(|p| !p.is_empty()).unwrap_or_else(|| ".".into());
                Arc::new(new_play(run_id, task_id, "static", shown))
            }
        };
        self.plays.lock().unwrap().insert(play.id.clone(), play.clone());
        let started = match plan {
            Plan::Script { name, vite } => {
                if held.is_empty() || secrets.is_empty() {
                    *play.hidden.lock().unwrap() = secrets.to_vec();
                } else {
                    *play.held.lock().unwrap() = held.to_vec();
                    play.push_log(&crate::wsecrets::held_note(held));
                }
                start_script(&play, running, dir, &name, vite)
            }
            Plan::Static { root } => start_static(&play, &root),
            _ => unreachable!(),
        };
        let port = match started {
            Ok(port) => port,
            Err(e) => {
                play.halt(None);
                play.wait_finished(Duration::from_secs(3));
                return Err(e);
            }
        };
        // ほかの機械から見えたら、止めて断る
        if reachable_from_lan(port) {
            play.halt(Some("exposed"));
            play.wait_finished(Duration::from_secs(3));
            return Err(ERR_EXPOSED.into());
        }
        *play.last_active.lock().unwrap() = Instant::now();
        Ok(play.view())
    }

    pub fn status(&self, id: &str) -> Option<PlayView> {
        self.plays.lock().unwrap().get(id).map(|p| p.view())
    }

    /// 止める（止まるまで、少し待つ）
    pub fn stop(&self, id: &str) {
        self.stop_because(id, None);
    }

    /// 0.6.17：理由を付けて止める（closed＝開いた窓を閉じた）。画面は、その理由でチャットに1行を出す
    pub fn stop_because(&self, id: &str, reason: Option<&str>) {
        let play = self.plays.lock().unwrap().get(id).cloned();
        if let Some(play) = play {
            play.halt(reason);
            play.wait_finished(Duration::from_secs(3));
        }
    }

    /// その実行で動かしたものを、全部止める（task_id を渡すと、その作業のものだけ）
    pub fn stop_run(&self, run_id: &str, task_id: Option<&str>) {
        let ids: Vec<String> = self.plays.lock().unwrap().values().filter(|p| p.run_id == run_id && task_id.is_none_or(|t| p.task_id == t)).map(|p| p.id.clone()).collect();
        for id in ids {
            self.stop(&id);
        }
    }

    pub fn stop_all(&self) {
        let plays: Vec<Arc<Play>> = self.plays.lock().unwrap().values().cloned().collect();
        for play in &plays {
            play.halt(None);
        }
        for play in &plays {
            play.wait_finished(Duration::from_secs(2));
        }
    }

    /// 使っている合図（窓が前に出ている・見ている）
    pub fn touch(&self, id: &str) {
        if let Some(play) = self.plays.lock().unwrap().get(id) {
            *play.last_active.lock().unwrap() = Instant::now();
        }
    }

    /// しばらく何もしていないものを止める。止めたものの id を返す
    pub fn stop_idle(&self, limit: Duration) -> Vec<String> {
        let idle: Vec<Arc<Play>> = self.plays.lock().unwrap().values().filter(|p| !p.finished.load(Ordering::SeqCst) && p.last_active.lock().unwrap().elapsed() >= limit).cloned().collect();
        for play in &idle {
            play.halt(Some("idle"));
        }
        idle.iter().map(|p| p.id.clone()).collect()
    }

    /// 動いているものの id
    pub fn running_ids(&self) -> Vec<String> {
        self.plays.lock().unwrap().values().filter(|p| !p.finished.load(Ordering::SeqCst)).map(|p| p.id.clone()).collect()
    }
}

fn new_play(run_id: &str, task_id: &str, kind: &'static str, command: String) -> Play {
    Play {
        id: new_id(),
        run_id: run_id.to_string(),
        task_id: task_id.to_string(),
        kind,
        command,
        url: Mutex::new(None),
        log: Mutex::new(VecDeque::new()),
        stop: Arc::new(AtomicBool::new(false)),
        finished: AtomicBool::new(false),
        exit_code: Mutex::new(None),
        tree: Mutex::new(None),
        last_active: Mutex::new(Instant::now()),
        reason: Mutex::new(None),
        hidden: Mutex::new(Vec::new()),
        held: Mutex::new(Vec::new()),
    }
}

// ---- 台本を動かす ----

/// 空いている番号を、1つ借りる（すぐに返す。台本の側が、その番号で待つ）
fn free_port() -> Result<u16, String> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).and_then(|l| l.local_addr()).map(|a| a.port()).map_err(|e| format!("play_port: {e}"))
}

fn start_script(play: &Arc<Play>, running: &Running, dir: &Path, name: &str, vite: bool) -> Result<u16, String> {
    let (program, mut args) = agents::resolve_program("npm").ok_or(ERR_NO_NPM)?;
    // 0.6.17：作業用のコピーなら、その作業のポートの範囲から選ぶ（並べて動かしている作業と、ぶつからないように）。ふさがっていれば、空いている番号
    let range = agents::task_ports(dir);
    let port = match range.and_then(crate::ports::first_free) {
        Some(port) => port,
        None => free_port()?,
    };
    args.extend(["run".to_string(), name.to_string()]);
    if vite {
        args.extend(["--", "--host", "127.0.0.1", "--port", &port.to_string(), "--strictPort"].map(str::to_string));
    }
    let mut command = Command::new(&program);
    command.args(&args).current_dir(dir).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // このアプリのキー・ライセンスの番号・各ツールのログインを切り替える環境変数は、渡さない
    // この作業場所の秘密は、渡す（アプリが動かすものなので。作業者には渡していない）。アプリが決める PORT などは、そのあとで決める
    agents::prepare_env(&mut command, &crate::wsecrets::env_pairs(&play.hidden.lock().unwrap()));
    if range.is_some() {
        for (name, value) in agents::task_env(&agents::Spot::Native(dir.to_path_buf())).into_iter().filter(|(n, _)| n != "PORT" && n != "MAIC_PORT") {
            command.env(name, value);
        }
        command.env("MAIC_PORT", port.to_string());
    }
    command.env("PORT", port.to_string()).env("HOST", "127.0.0.1").env("HOSTNAME", "127.0.0.1").env("BROWSER", "none").env("NO_COLOR", "1").env("FORCE_COLOR", "0");
    proctree::prepare(&mut command);
    let mut child: Child = command.spawn().map_err(|e| format!("play_spawn_failed: {e}"))?;
    match ProcessTree::attach(&child) {
        Ok(tree) => *play.tree.lock().unwrap() = Some(tree),
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("play_spawn_failed: {e}"));
        }
    }
    let leftover_key = format!("play/{}", play.id);
    running.note_leftover(&leftover_key, child.id(), &program);
    // 出力を読む（URL に出た番号も、拾う）
    let seen_ports: Arc<Mutex<Vec<u16>>> = Arc::new(Mutex::new(Vec::new()));
    for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)].into_iter().flatten() {
        let (play, seen) = (play.clone(), seen_ports.clone());
        std::thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                if let Some(port) = local_url_port(&strip_ansi(&line)) {
                    let mut seen = seen.lock().unwrap();
                    if !seen.contains(&port) {
                        seen.push(port);
                    }
                }
                play.push_log(&line);
            }
        });
    }
    // 終わるのを見張る（止める合図が来たら、子の子まで止める）
    {
        let play = play.clone();
        let records = running.leftover_handle();
        std::thread::spawn(move || {
            let status = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break status.code(),
                    Ok(None) if play.stop.load(Ordering::SeqCst) => {
                        if let Some(tree) = play.tree.lock().unwrap().as_ref() {
                            tree.kill();
                        }
                        let _ = child.kill();
                        break child.wait().ok().and_then(|s| s.code());
                    }
                    Ok(None) => std::thread::sleep(Duration::from_millis(150)),
                    Err(_) => break None,
                }
            };
            // 子の子が残っていれば、ここで終わらせる
            if let Some(tree) = play.tree.lock().unwrap().take() {
                drop(tree);
            }
            *play.exit_code.lock().unwrap() = status;
            play.finished.store(true, Ordering::SeqCst);
            records.remove(&leftover_key);
        });
    }
    // 立ち上がるまで待つ：頼んだ番号か、出力に出た番号に、つながったら
    let started = Instant::now();
    loop {
        if play.finished.load(Ordering::SeqCst) {
            return Err(ERR_EXITED.into());
        }
        if play.stop.load(Ordering::SeqCst) {
            return Err(ERR_EXITED.into());
        }
        let mut candidates = vec![port];
        candidates.extend(seen_ports.lock().unwrap().iter().copied());
        for candidate in candidates {
            if let Some(host) = local_host_answering(candidate) {
                *play.url.lock().unwrap() = Some(format!("http://{host}:{candidate}/"));
                return Ok(candidate);
            }
        }
        if started.elapsed() > START_TIMEOUT {
            return Err(ERR_TIMEOUT.into());
        }
        std::thread::sleep(Duration::from_millis(400));
    }
}

/// この PC の中（127.0.0.1 か ::1）で、その番号に、つながるか。つながった住所の書き方を返す
fn local_host_answering(port: u16) -> Option<&'static str> {
    let timeout = Duration::from_millis(300);
    if TcpStream::connect_timeout(&SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port), timeout).is_ok() {
        return Some("127.0.0.1");
    }
    if TcpStream::connect_timeout(&SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port), timeout).is_ok() {
        return Some("[::1]");
    }
    None
}

/// この PC の LAN の住所。0.6.5（ISSUES 189）：外へ出る道（既定の経路）だけでなく、家や会社の LAN（10.・172.16〜31.・192.168.）と、
/// IPv6 への道で使う住所も見る（VPN などで、道ごとに住所が違うとき）。UDP の connect は、道を決めるだけで、何も送らない
fn lan_addresses() -> Vec<IpAddr> {
    let probe = |bind: SocketAddr, to: SocketAddr| -> Option<IpAddr> {
        let socket = UdpSocket::bind(bind).ok()?;
        socket.connect(to).ok()?;
        let ip = socket.local_addr().ok()?.ip();
        (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
    };
    let any4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0);
    let any6 = SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0);
    let targets = [
        (any4, SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1)), 9)),
        (any4, SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 255, 255, 254)), 9)),
        (any4, SocketAddr::new(IpAddr::V4(Ipv4Addr::new(172, 31, 255, 254)), 9)),
        (any4, SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 255, 254)), 9)),
        (any6, SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)), 9)),
    ];
    let mut out: Vec<IpAddr> = Vec::new();
    for (bind, to) in targets {
        if let Some(ip) = probe(bind, to) {
            if !out.contains(&ip) && !matches!(ip, IpAddr::V6(v6) if (v6.segments()[0] & 0xffc0) == 0xfe80) {
                out.push(ip);
            }
        }
    }
    out
}

/// その番号が、LAN の住所からも、つながるか（ほかの機械から見えるか）。どれか1つの住所でつながれば、見えるとみなす
pub fn reachable_from_lan(port: u16) -> bool {
    lan_addresses().into_iter().any(|ip| TcpStream::connect_timeout(&SocketAddr::new(ip, port), Duration::from_millis(500)).is_ok())
}

/// 出力の1行から、手元の URL（localhost・127.0.0.1・[::1]・0.0.0.0）の番号を拾う
pub fn local_url_port(line: &str) -> Option<u16> {
    for (i, _) in line.match_indices("http://") {
        let rest = &line[i + "http://".len()..];
        for host in ["localhost:", "127.0.0.1:", "[::1]:", "0.0.0.0:"] {
            if let Some(after) = rest.strip_prefix(host) {
                let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(port) = digits.parse::<u16>() {
                    if port > 0 {
                        return Some(port);
                    }
                }
            }
        }
    }
    None
}

/// 色の指定（ESC [ … 文字）を外す
pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

// ---- 読むだけで配る ----

fn start_static(play: &Arc<Play>, root: &Path) -> Result<u16, String> {
    let root = root.canonicalize().map_err(|e| format!("play_static: {e}"))?;
    // 0.6.4（C）：Godot の Web 書き出し（.pck がある）には、スレッドを使う書き出しでも動くように、外のものを読まない印（COOP・COEP）を付ける
    let isolate = has_pck(&root);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|e| format!("play_port: {e}"))?;
    let port = listener.local_addr().map_err(|e| format!("play_port: {e}"))?.port();
    listener.set_nonblocking(true).map_err(|e| format!("play_port: {e}"))?;
    *play.url.lock().unwrap() = Some(format!("http://127.0.0.1:{port}/"));
    play.push_log(&format!("127.0.0.1:{port} で、読むだけで配っています"));
    let play = play.clone();
    std::thread::spawn(move || {
        while !play.stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    *play.last_active.lock().unwrap() = Instant::now();
                    let root = root.clone();
                    std::thread::spawn(move || {
                        let _ = serve_one(stream, &root, port, isolate);
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(40)),
                Err(_) => std::thread::sleep(Duration::from_millis(200)),
            }
        }
        play.finished.store(true, Ordering::SeqCst);
    });
    Ok(port)
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("txt" | "md") => "text/plain; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("glb") => "model/gltf-binary",
        Some("gltf") => "model/gltf+json",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        _ => "application/octet-stream",
    }
}

/// 要求の道（/a/b.js?x=1）を、配るフォルダの中のファイルにする。外に出る道・おかしな道は、断る
pub fn resolve_static(root: &Path, target: &str) -> Option<PathBuf> {
    let path = target.split(['?', '#']).next()?;
    if !path.starts_with('/') {
        return None;
    }
    let decoded = percent_decode(path)?;
    let mut out = root.to_path_buf();
    for part in decoded.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(['\\', ':', '\0']) || part.starts_with('.') {
            return None;
        }
        out.push(part);
    }
    if out.is_dir() {
        out.push("index.html");
    }
    let real = out.canonicalize().ok()?;
    (real.starts_with(root) && real.is_file()).then_some(real)
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn respond(stream: &mut TcpStream, status: &str, kind: &str, body: &[u8], head_only: bool) -> std::io::Result<()> {
    respond_with(stream, status, kind, body, head_only, "")
}

/// Godot の Web 書き出しに付ける印（同じ場所のものだけを読む。SharedArrayBuffer を使えるようにする）
const ISOLATION_HEADERS: &str = "Cross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Embedder-Policy: require-corp\r\n";

fn respond_with(stream: &mut TcpStream, status: &str, kind: &str, body: &[u8], head_only: bool, extra: &str) -> std::io::Result<()> {
    let head = format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n{extra}Connection: close\r\n\r\n", body.len());
    stream.write_all(head.as_bytes())?;
    if !head_only {
        stream.write_all(body)?;
    }
    stream.flush()
}

fn serve_one(mut stream: TcpStream, root: &Path, port: u16, isolate: bool) -> std::io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut buf)?;
        if n == 0 {
            return Ok(());
        }
        head.extend_from_slice(&buf[..n]);
        if head.len() > 16 * 1024 {
            return respond(&mut stream, "431 Request Header Fields Too Large", "text/plain", b"", false);
        }
    }
    let text = String::from_utf8_lossy(&head);
    let mut lines = text.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, target) = (first.next().unwrap_or_default(), first.next().unwrap_or_default());
    // 住所の名前のすり替え（DNS rebinding）を防ぐ：Host は、この PC の中の書き方だけ
    let host = lines.find_map(|l| l.split_once(':').filter(|(k, _)| k.trim().eq_ignore_ascii_case("host")).map(|(_, v)| v.trim().to_string())).unwrap_or_default();
    if ![format!("127.0.0.1:{port}"), format!("localhost:{port}")].contains(&host.to_ascii_lowercase()) {
        return respond(&mut stream, "421 Misdirected Request", "text/plain", b"", false);
    }
    let head_only = method == "HEAD";
    if method != "GET" && !head_only {
        return respond(&mut stream, "405 Method Not Allowed", "text/plain", b"", false);
    }
    let Some(file) = resolve_static(root, target) else {
        // ブラウザが自分で取りに来る /favicon.ico が無いだけで、コンソールに 404 のエラーが出て、
        // 動かして確かめるときに「エラーがある」と見えてしまう（0.5.5 の本物の試しで見つけた）。無いときは、中身なしで答える
        if target.split(['?', '#']).next() == Some("/favicon.ico") {
            return respond(&mut stream, "204 No Content", "image/x-icon", b"", true);
        }
        return respond(&mut stream, "404 Not Found", "text/plain; charset=utf-8", "見つかりません".as_bytes(), head_only);
    };
    if fs::metadata(&file).map(|m| m.len()).unwrap_or(u64::MAX) > MAX_FILE_BYTES {
        return respond(&mut stream, "413 Payload Too Large", "text/plain", b"", false);
    }
    let body = fs::read(&file)?;
    respond_with(&mut stream, "200 OK", content_type(&file), &body, head_only, if isolate { ISOLATION_HEADERS } else { "" })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testdir::TestDir;

    #[test]
    fn detects_what_to_run() {
        let dir = TestDir::new("play", "detect");
        assert_eq!(detect(dir.path()), Plan::Nothing);
        fs::write(dir.path().join("index.html"), "<p>hi</p>").unwrap();
        assert!(matches!(detect(dir.path()), Plan::Static { ref root } if root == dir.path()));
        fs::write(dir.path().join("package.json"), r#"{"scripts":{"build":"tsc","preview":"vite preview","dev":"vite"}}"#).unwrap();
        assert_eq!(detect(dir.path()), Plan::Script { name: "dev".into(), vite: true });
        fs::write(dir.path().join("package.json"), r#"{"scripts":{"start":"node server.js"}}"#).unwrap();
        assert_eq!(detect(dir.path()), Plan::Script { name: "start".into(), vite: false });
        // 台本が無い package.json なら、index.html を配る
        fs::write(dir.path().join("package.json"), r#"{"name":"x"}"#).unwrap();
        assert!(matches!(detect(dir.path()), Plan::Static { .. }));
        fs::write(dir.path().join("project.godot"), "").unwrap();
        assert_eq!(detect(dir.path()), Plan::Unsupported("godot"));
        // 0.6.4（C）：Godot の Web 書き出し（index.html と .pck）があれば、それを配る。.pck が無いものは、書き出しとみなさない
        fs::create_dir_all(dir.path().join("build").join("web")).unwrap();
        fs::write(dir.path().join("build").join("web").join("index.html"), "<canvas></canvas>").unwrap();
        assert_eq!(detect(dir.path()), Plan::Unsupported("godot"));
        fs::write(dir.path().join("build").join("web").join("index.pck"), b"GDPC").unwrap();
        assert!(matches!(detect(dir.path()), Plan::Static { ref root } if *root == dir.path().join("build").join("web")));
        // 0.6.5：下のフォルダ（深さ 2 まで）の Godot のプロジェクトも、その Web 書き出しを配る。いちばん上に開けるものがあれば、そちらが先
        let nested = TestDir::new("play", "godot-nested");
        let game = nested.path().join("games").join("square");
        fs::create_dir_all(game.join("build").join("web")).unwrap();
        fs::write(game.join("project.godot"), "config_version=5\n").unwrap();
        assert_eq!(detect(nested.path()), Plan::Unsupported("godot"));
        fs::write(game.join("build").join("web").join("index.html"), "<canvas></canvas>").unwrap();
        fs::write(game.join("build").join("web").join("index.pck"), b"GDPC").unwrap();
        assert!(matches!(detect(nested.path()), Plan::Static { ref root } if *root == game.join("build").join("web")));
        fs::write(nested.path().join("index.html"), "<p>top</p>").unwrap();
        assert!(matches!(detect(nested.path()), Plan::Static { ref root } if root == nested.path()));
        let deep = TestDir::new("play", "godot-deep");
        fs::create_dir_all(deep.path().join("a").join("b").join("c")).unwrap();
        fs::write(deep.path().join("a").join("b").join("c").join("project.godot"), "").unwrap();
        assert_eq!(detect(deep.path()), Plan::Nothing, "深さ 3 より下は探さない");
        let unity = TestDir::new("play", "unity");
        fs::create_dir_all(unity.path().join("ProjectSettings")).unwrap();
        fs::write(unity.path().join("ProjectSettings").join("ProjectVersion.txt"), "m_EditorVersion: 6000.0").unwrap();
        assert_eq!(detect(unity.path()), Plan::Unsupported("unity"));
        // index.html が dist の下にあれば、そこを配る
        let dist = TestDir::new("play", "dist");
        fs::create_dir_all(dist.path().join("dist")).unwrap();
        fs::write(dist.path().join("dist").join("index.html"), "x").unwrap();
        assert!(matches!(detect(dist.path()), Plan::Static { ref root } if root.ends_with("dist")));
    }

    #[test]
    fn picks_local_ports_from_output() {
        assert_eq!(local_url_port("  ➜  Local:   http://localhost:5173/"), Some(5173));
        assert_eq!(local_url_port(&strip_ansi("Local: http://127.0.0.1:\u{1b}[1m4321\u{1b}[22m/")), Some(4321));
        assert_eq!(local_url_port("listening on http://[::1]:8080"), Some(8080));
        assert_eq!(local_url_port("Network: http://192.168.1.5:5173/"), None);
        assert_eq!(local_url_port("see https://localhost:443"), None);
    }

    #[test]
    fn static_paths_stay_inside_the_folder() {
        let dir = TestDir::new("play", "paths");
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join("index.html"), "x").unwrap();
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::write(root.join("assets").join("a b.js"), "x").unwrap();
        fs::write(root.join(".env"), "SECRET=1").unwrap();
        assert_eq!(resolve_static(&root, "/").unwrap(), root.join("index.html"));
        assert_eq!(resolve_static(&root, "/assets/a%20b.js?v=1").unwrap(), root.join("assets").join("a b.js"));
        for bad in ["/../x", "/assets/../../x", "/%2e%2e/x", "/.env", "/..%5cx", "/C:/Windows/win.ini", "relative", "/missing.js", "/%zz"] {
            assert!(resolve_static(&root, bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn static_server_answers_only_on_this_pc() {
        let dir = TestDir::new("play", "serve");
        fs::write(dir.path().join("index.html"), "<h1>ok</h1>").unwrap();
        let plays = Plays::default();
        let running = Running::default();
        let view = plays.start(&running, "r1", "t1", dir.path(), &[], &[]).unwrap();
        assert_eq!(view.kind, "static");
        let url = view.url.clone().unwrap();
        let port: u16 = url.trim_start_matches("http://127.0.0.1:").trim_end_matches('/').parse().unwrap();
        let get = |host: &str| -> String {
            let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            s.write_all(format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes()).unwrap();
            let mut out = String::new();
            let _ = s.read_to_string(&mut out);
            out
        };
        assert!(get(&format!("127.0.0.1:{port}")).contains("<h1>ok</h1>"));
        // 無い /favicon.ico は、404 ではなく、中身なしで答える（コンソールのエラーにしない）。ほかの無いものは 404
        let fetch = |path: &str| -> String {
            let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            s.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes()).unwrap();
            let mut out = String::new();
            let _ = s.read_to_string(&mut out);
            out
        };
        assert!(fetch("/favicon.ico").starts_with("HTTP/1.1 204"));
        assert!(fetch("/nothing.png").starts_with("HTTP/1.1 404"));
        // ほかの名前（すり替え）では、配らない
        assert!(get(&format!("evil.example:{port}")).starts_with("HTTP/1.1 421"));
        // LAN の住所からは、つながらない
        assert!(!reachable_from_lan(port));
        // 同じ作業をもう一度頼むと、同じものを返す
        assert_eq!(plays.start(&running, "r1", "t1", dir.path(), &[], &[]).unwrap().id, view.id);
        plays.stop_run("r1", None);
        assert!(!plays.status(&view.id).unwrap().running);
        assert!(TcpStream::connect_timeout(&SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port), Duration::from_millis(300)).is_err());
    }

    /// 0.6.4（C）：Godot の Web 書き出しを、読むだけで配る。外のものを読まない印（COOP・COEP）を付ける。ふつうのサイトには付けない
    #[test]
    fn a_godot_web_export_is_served_cross_origin_isolated() {
        let dir = TestDir::new("play", "godot");
        fs::write(dir.path().join("project.godot"), "config_version=5\n").unwrap();
        let web = dir.path().join("build").join("web");
        fs::create_dir_all(&web).unwrap();
        fs::write(web.join("index.html"), "<canvas id=\"canvas\"></canvas>").unwrap();
        fs::write(web.join("index.pck"), b"GDPC").unwrap();
        fs::write(web.join("index.wasm"), b"\0asm").unwrap();
        let plays = Plays::default();
        let running = Running::default();
        let view = plays.start(&running, "r1", "t1", dir.path(), &[], &[]).unwrap();
        assert_eq!(view.kind, "static");
        let port: u16 = view.url.clone().unwrap().trim_start_matches("http://127.0.0.1:").trim_end_matches('/').parse().unwrap();
        let fetch = |path: &str| -> String {
            let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            s.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes()).unwrap();
            let mut out = Vec::new();
            let _ = s.read_to_end(&mut out);
            String::from_utf8_lossy(&out).into_owned()
        };
        let page = fetch("/");
        assert!(page.contains("Cross-Origin-Opener-Policy: same-origin\r\n") && page.contains("Cross-Origin-Embedder-Policy: require-corp\r\n"), "{page}");
        assert!(page.contains("<canvas"));
        assert!(fetch("/index.wasm").contains("Content-Type: application/wasm"));
        plays.stop_run("r1", None);
        // ふつうのサイト（.pck が無い）には、付けない
        let plain = TestDir::new("play", "plain");
        fs::write(plain.path().join("index.html"), "<p>x</p>").unwrap();
        let view = plays.start(&running, "r2", "t1", plain.path(), &[], &[]).unwrap();
        let port: u16 = view.url.clone().unwrap().trim_start_matches("http://127.0.0.1:").trim_end_matches('/').parse().unwrap();
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        s.write_all(format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes()).unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        assert!(!out.contains("Cross-Origin-Embedder-Policy"));
        plays.stop_run("r2", None);
    }

    #[test]
    fn idle_plays_are_stopped() {
        let dir = TestDir::new("play", "idle");
        fs::write(dir.path().join("index.html"), "x").unwrap();
        let plays = Plays::default();
        let view = plays.start(&Running::default(), "r2", "t1", dir.path(), &[], &[]).unwrap();
        assert!(plays.stop_idle(Duration::from_secs(3600)).is_empty());
        assert_eq!(plays.stop_idle(Duration::ZERO), vec![view.id.clone()]);
        plays.stop(&view.id);
        let after = plays.status(&view.id).unwrap();
        assert!(!after.running);
        assert_eq!(after.reason.as_deref(), Some("idle"));
    }

    /// package.json の台本を動かす（npm が無い環境では、確かめない）。全部の住所で待つものは、止めて断る
    #[test]
    fn scripts_run_on_this_pc_only() {
        if agents::resolve_program("npm").is_none() {
            return;
        }
        let dir = TestDir::new("play", "script");
        fs::write(dir.path().join("package.json"), r#"{"scripts":{"start":"node server.js"}}"#).unwrap();
        let server =
            |host: &str| format!("require('http').createServer((q,s)=>s.end('ok')).listen(Number(process.env.PORT),'{host}',()=>console.log('ready at http://localhost:'+process.env.PORT+'/'));");
        fs::write(dir.path().join("server.js"), server("127.0.0.1")).unwrap();
        let plays = Plays::default();
        let running = Running::default();
        let view = plays.start(&running, "r4", "t1", dir.path(), &[], &[]).unwrap();
        assert_eq!((view.kind.as_str(), view.command.as_str()), ("script", "npm run start"));
        assert!(view.url.as_deref().unwrap().starts_with("http://127.0.0.1:"));
        plays.stop(&view.id);
        assert!(!plays.status(&view.id).unwrap().running);
        // 全部の住所（0.0.0.0）で待つと、ほかの機械から見えるので、断る（LAN の住所が無い環境では、確かめられない）
        if !lan_addresses().is_empty() {
            fs::write(dir.path().join("server.js"), server("0.0.0.0")).unwrap();
            assert_eq!(plays.start(&running, "r4", "t2", dir.path(), &[], &[]).unwrap_err(), ERR_EXPOSED);
            assert!(plays.running_ids().is_empty());
        }
        // すぐに終わる台本は、出力を残して、終わったと返す
        fs::write(dir.path().join("server.js"), "console.error('boom'); process.exit(3)").unwrap();
        assert_eq!(plays.start(&running, "r4", "t3", dir.path(), &[], &[]).unwrap_err(), ERR_EXITED);
    }

    /// この作業場所の秘密は、台本に届く。出力に値が出たら、伏せる（npm が無い環境では、確かめない）
    #[test]
    fn workspace_secrets_reach_the_script_and_are_hidden_in_its_log() {
        if agents::resolve_program("npm").is_none() {
            return;
        }
        let dir = TestDir::new("play", "secret");
        fs::write(dir.path().join("package.json"), r#"{"scripts":{"start":"node server.js"}}"#).unwrap();
        fs::write(
            dir.path().join("server.js"),
            "require('http').createServer((q,s)=>s.end('ok')).listen(Number(process.env.PORT),'127.0.0.1',()=>{console.log('got '+process.env.MAIC_TEST_PLAY_SECRET_X+' / '+process.env.PLAY_SECRET_X);console.log('ready at http://localhost:'+process.env.PORT+'/')});",
        )
        .unwrap();
        let plays = Plays::default();
        let running = Running::default();
        let value = "play-secret-value-5150";
        let view = plays.start(&running, "r5", "t1", dir.path(), &[("PLAY_SECRET_X".to_string(), crate::secret::Secret::new(value))], &[]).unwrap();
        let log = plays.status(&view.id).unwrap().log.join("\n");
        plays.stop(&view.id);
        assert!(log.contains("got undefined / ***"), "{log}");
        assert!(!log.contains(value), "{log}");
    }

    #[test]
    fn nothing_and_unsupported_are_refused() {
        let dir = TestDir::new("play", "none");
        let plays = Plays::default();
        assert_eq!(plays.start(&Running::default(), "r3", "t1", dir.path(), &[], &[]).unwrap_err(), ERR_NOTHING);
        fs::write(dir.path().join("project.godot"), "").unwrap();
        assert_eq!(plays.start(&Running::default(), "r3", "t1", dir.path(), &[], &[]).unwrap_err(), format!("{ERR_UNSUPPORTED}: godot"));
        assert!(plays.start(&Running::default(), "../x", "t1", dir.path(), &[], &[]).is_err());
    }
}
