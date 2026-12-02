//! サーバー版を、起動する。
//!
//! 起動の順番：設定を読む → データの置き場所を用意 → キーを読む（サーバーの秘密情報の置き場所から）→ エージェントを登録 →
//! 前回の残りのプロセスを片付ける → エンジンを起動 → つなぎ方（直接の入口・中継）を始める

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use maic_core::agents;
use maic_core::host::Host;
use maic_core::keys::{DirStore, EnvStore, KeyVault, SecretStore};
use maic_core::workspace;
use maic_link::devices::{qr_text, Devices};
use maic_link::noise::{fingerprint, load_or_create_keypair, load_or_create_secret};
use maic_link::session::Hub;
use maic_link::transport::{self, Limiter, Notice, RelayEngine};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use crate::backend::{ServerBackend, Shared};
use crate::config::Config;
use crate::engine::ENGINE_SOURCE;
use crate::service::Service;

/// 動いているサーバー版
pub struct Running {
    pub service: Arc<Service>,
    pub hub: Arc<Hub>,
    pub backend: Arc<ServerBackend>,
    /// 直接つなぐ入口の、実際のアドレス（開いていれば）
    pub address: Option<SocketAddr>,
    /// 中継に、スマホへの通知を頼む口（中継を使うときだけ）
    pub notices: Option<mpsc::Sender<Notice>>,
}

/// データの置き場所を作る。Unix では、持ち主だけが入れる権限にする
fn prepare_data_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("storage: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| format!("storage: {e}"))?;
    }
    Ok(())
}

fn key_store(config: &Config) -> Box<dyn SecretStore> {
    match (config.keys.source.as_str(), &config.keys.dir) {
        ("dir", Some(dir)) => Box::new(DirStore::new(dir.clone())),
        _ => Box::new(EnvStore::from_env()),
    }
}

/// 設定に書いてあるエージェントを、このサーバーから探して、登録する。見つからなかったものは、名前を返す
fn register_agents(host: &Host, config: &Config) -> Vec<String> {
    if config.agents.kinds.is_empty() {
        *host.agents.lock().unwrap() = Vec::new();
        return Vec::new();
    }
    let found = agents::discover();
    let mut registered = Vec::new();
    let mut missing = Vec::new();
    for kind in &config.agents.kinds {
        match found.iter().find(|a| a.kind == *kind) {
            Some(agent) => registered.push(agent.clone()),
            None => missing.push(format!("{kind:?}")),
        }
    }
    *host.agents.lock().unwrap() = registered;
    missing
}

/// サーバー版を起動する（tokio の実行環境の中で呼ぶ）。`offline` は、自動テスト用（外への通信をしない）
pub async fn start(config: Config, offline: bool) -> Result<Running, String> {
    prepare_data_dir(&config.data_dir)?;
    let vault = KeyVault::new(key_store(&config));
    vault.unlock();
    let host = Host::new(config.data_dir.clone(), vault);
    host.set_offline(offline);
    // エージェントを、API キーで動かすか（決めるのは、この設定ファイルだけ。つないでくる画面からは、変えられない）
    host.agent_api_keys.store(config.agents.api_keys, std::sync::atomic::Ordering::SeqCst);
    // エージェントの中の下請け（サブエージェント）を、使わせるか（これも、この設定ファイルだけで決める）
    *host.agent_subagents.lock().unwrap() = config.agents.subagents;
    // 作業場所での決まりは、設定ファイルに書いてあるものだけ（つないでくる画面からは、変えられない）
    {
        let mut commands = host.workspace_commands.lock().unwrap();
        commands.clear();
        for item in &config.workspaces {
            commands.insert(workspace::plain_path(&item.path).to_string_lossy().into_owned(), item.commands()?);
        }
    }
    for name in register_agents(&host, &config) {
        eprintln!("注意：エージェント {name} が、このサーバーに見つかりませんでした（設定の agents.use にあります）。");
    }
    // 前回、サーバーが落ちたときに残ったエージェントのプロセスがあれば、ここで止める
    let swept = agents::sweep_leftovers(&config.data_dir);
    if swept > 0 {
        eprintln!("前回の実行で残っていたエージェントのプロセスを、{swept} 件、止めました。");
    }
    let keys = load_or_create_keypair(&config.data_dir.join("engine.key"))?;
    let service = Service::start(Arc::new(host), ENGINE_SOURCE)?;
    tokio::time::timeout(Duration::from_secs(60), service.wait_ready()).await.map_err(|_| "engine_start_failed: timeout".to_string())?;

    let backend = ServerBackend::new(service.clone(), config.clone())?;
    let hub = Hub::new(keys, Devices::load(config.data_dir.join("devices.json")), Arc::new(Shared(backend.clone())));
    backend.set_hub(&hub);
    // チームで動かすとき：記録のつながりを確かめ、メンバーと予算を、エンジンに伝える
    if let Some(team) = &backend.team {
        if let Err(e) = team.audit.verify() {
            eprintln!("注意：チームの記録（team/audit.log）に、書き換えられた跡があります：{e}");
        }
        let _ = team.audit.append(None, None, "server_start", serde_json::json!({ "version": maic_core::app::VERSION }));
        backend.sync_team();
    }

    let mut address = None;
    if let Some(listen) = &config.listen {
        let listener = TcpListener::bind(listen.address).await.map_err(|e| format!("listen_failed: {e}"))?;
        address = listener.local_addr().ok();
        tokio::spawn(transport::listen(listener, hub.clone(), Arc::new(Limiter::default())));
    }
    let mut notices = None;
    if let Some(relay) = &config.relay {
        let (relay_url, relay_secret, engine_id) = (relay.url.clone(), load_or_create_secret(&config.data_dir.join("relay.secret"))?, fingerprint(&hub.keys.public));
        let (tx, mut rx) = mpsc::channel(32);
        notices = Some(tx.clone());
        // 作業の終わり・承認待ち・予算超過を、組み合わせたスマホに知らせる（種類だけ。会話の中身は、入れない）
        let (mut events, watching) = (service.subscribe(), hub.clone());
        tokio::spawn(async move {
            let mut watcher = maic_core::notices::NoticeWatcher::default();
            loop {
                let event = match events.recv().await {
                    Ok(event) => event,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                };
                // 文章の断片は、見ない（数が多い）
                if event.starts_with(r#"{"type":"entry_delta""#) {
                    continue;
                }
                let Ok(event) = serde_json::from_str::<serde_json::Value>(&event) else { continue };
                if let Some(kind) = watcher.observe(&event) {
                    let devices: Vec<String> = watching.devices.list().into_iter().filter(|d| d.platform == "ios" || d.platform == "android").map(|d| d.id).collect();
                    if !devices.is_empty() {
                        let _ = tx.try_send(Notice { devices, kind });
                    }
                }
            }
        });
        let hub = hub.clone();
        tokio::spawn(async move {
            // 切れたら、間を空けて、つなぎ直す（間は、失敗が続くほど長く。上限は1分）
            let mut wait = Duration::from_secs(1);
            loop {
                let started = std::time::Instant::now();
                let engine = RelayEngine { url: relay_url.clone(), engine_id: engine_id.clone(), secret: relay_secret.clone() };
                match transport::relay_serve(&engine, hub.clone(), &mut rx).await {
                    Ok(()) => {}
                    Err(e) => eprintln!("中継につなげませんでした：{e}"),
                }
                wait = if started.elapsed() > Duration::from_secs(60) { Duration::from_secs(1) } else { (wait * 2).min(Duration::from_secs(60)) };
                tokio::time::sleep(wait).await;
            }
        });
    }
    Ok(Running { service, hub, backend, address, notices })
}

/// 組み合わせの受け付けを開いて、コードと QR コードを、端末（ターミナル）に出す
pub fn print_pairing(running: &Running) {
    if running.backend.team.is_some() {
        println!("\nチームで動かす設定です。ここで組み合わせる端末は、最初の管理者のものになります。ほかのメンバーは、管理者の画面の「チーム」から、招待します。");
    }
    match running.backend.open_owner_pairing() {
        Ok(code) => {
            println!("\n端末を組み合わせる受け付けを、開きました（10分間・1回きり）。");
            println!("スマホのアプリで、下の QR コードを読み取るか、PC のアプリに、下のコードを貼り付けてください。\n");
            if let Ok(qr) = qr_text(&code) {
                println!("{qr}");
            }
            println!("{code}\n");
        }
        Err(e) => eprintln!("組み合わせの受け付けを、開けませんでした：{e}（設定の listen.advertise か relay.url に、端末からつなぐ宛先を書いてください）"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use maic_link::devices::PairingCode;
    use maic_link::noise::Keypair;
    use maic_link::session::{connect, ClientSession, PairRequest};
    use serde_json::{json, Value};

    fn temp(name: &str) -> maic_core::testdir::TestDir {
        maic_core::testdir::TestDir::new("multi-ai-chat-test-server", name)
    }

    fn toml_path(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    async fn next(session: &mut ClientSession) -> Value {
        tokio::time::timeout(Duration::from_secs(20), session.incoming.recv()).await.expect("時間内に届くこと").expect("通り道が開いていること")
    }

    /// 頼みごとの返事が来るまで読む（あいだに届くイベントは、読み飛ばす）
    async fn ask(session: &mut ClientSession, id: u64, op: &str, args: Value) -> Value {
        session.outgoing.send(json!({ "t": "req", "id": id, "op": op, "args": args })).await.unwrap();
        loop {
            let message = next(session).await;
            if message["t"] == "res" && message["id"] == id {
                return message;
            }
        }
    }

    /// あるイベントが届くまで読む
    async fn event(session: &mut ClientSession, check: impl Fn(&Value) -> bool) -> Value {
        loop {
            let message = next(session).await;
            if message["t"] == "evt" {
                if let Some(found) = message["events"].as_array().and_then(|events| events.iter().find(|e| check(e))) {
                    return found.clone();
                }
            }
        }
    }

    /// 状態の全体を取り直しながら、条件に合うまで待つ（返事より先にイベントが届いたり、エンジンの中の処理が、少し遅れて終わったりするため）
    async fn state_where(session: &mut ClientSession, check: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..200 {
            session.outgoing.send(json!({ "t": "cmd", "command": { "type": "hello" } })).await.unwrap();
            let snapshot = event(session, |e| e["type"] == "snapshot").await;
            if check(&snapshot["state"]) {
                return snapshot["state"].clone();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("状態が、条件に合わなかった");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_paired_screen_drives_the_server_engine_over_an_encrypted_link() {
        let data = temp("link-data");
        let repo = temp("link-repo");
        workspace::git(&repo, &["init", "-q", "-b", "main"]).unwrap();
        std::fs::write(repo.join("README.md"), "# repo\n").unwrap();
        let config = Config::parse(&format!(
            "name = \"テストのサーバー\"\ndata_dir = \"{}\"\n\n[listen]\naddress = \"127.0.0.1:0\"\nadvertise = [\"ws://127.0.0.1:1\"]\n\n[[workspace]]\nname = \"app\"\npath = \"{}\"\ntest = \"npm test\"\n",
            toml_path(&data),
            toml_path(&repo)
        ))
        .unwrap();
        let running = start(config, true).await.unwrap();
        let address = format!("ws://{}", running.address.unwrap());

        // 組み合わせ：サーバーが出したコードを、端末が読み取る
        let code = PairingCode::decode(&running.backend.open_pairing(None).unwrap()).unwrap();
        assert_eq!(code.n, "テストのサーバー");
        let screen = Keypair::generate().unwrap();
        let pipe = transport::dial(&address).await.unwrap();
        let mut session = connect(pipe, &screen, &code.engine_key().unwrap(), Some(PairRequest { token: code.t, name: "わたしの PC".into(), platform: "windows".into() })).await.unwrap();

        // つないだら、サーバーの情報と、できることが返る
        session.outgoing.send(json!({ "t": "hello" })).await.unwrap();
        let welcome = next(&mut session).await;
        assert_eq!(welcome["engine"]["kind"], "server");
        assert_eq!(welcome["engine"]["name"], "テストのサーバー");
        assert_eq!(welcome["caps"]["keys"], "server");

        // エンジンを動かす：状態の全体を取り、会話を作る
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "hello" } })).await.unwrap();
        let snapshot = event(&mut session, |e| e["type"] == "snapshot").await;
        assert_eq!(snapshot["state"]["protocol"], 3);
        session.outgoing.send(json!({ "t": "cmd", "command": { "type": "conversation_new", "id": "c1" } })).await.unwrap();
        event(&mut session, |e| e["type"] == "conversation" && e["conversation"]["id"] == "c1").await;

        // 作業場所は、設定にあるものから、名前で選ぶ。場所を、画面から指定することは、できない
        let list = ask(&mut session, 1, "workspace_list", json!({})).await;
        assert_eq!(list["value"], json!([{ "name": "app", "git": true }]));
        let refused = ask(&mut session, 2, "workspace_choose", json!({ "convId": "c1", "name": "/etc" })).await;
        assert_eq!((refused["ok"].as_bool(), refused["error"].as_str()), (Some(false), Some("not_allowed")));
        let chosen = ask(&mut session, 3, "workspace_choose", json!({ "convId": "c1", "name": "app" })).await;
        assert_eq!(chosen["value"]["name"], "app");
        assert_eq!(chosen["value"]["workspace"]["git"], true);
        // エンジンにも伝わる（会話に、作業場所が入る）。返事より先にイベントが届くこともあるので、状態の全体を取り直して、確かめる
        state_where(&mut session, |state| state["conversations"].as_array().unwrap().iter().any(|c| c["id"] == "c1" && c["workspace"]["git"] == true)).await;
        // その作業場所での決まりは、設定ファイルのもの（画面からは、変えられない）
        let rules = ask(&mut session, 4, "commands_get", json!({ "convId": "c1" })).await;
        assert_eq!(rules["value"]["test"], "npm test");
        assert_eq!(ask(&mut session, 5, "workspace_commands_set", json!({ "convId": "c1", "commands": { "allowed": ["rm -rf /"] } })).await["error"], "not_allowed");

        // 添付は、画面から送る。秘密が入りがちなファイルは、受け取らない
        let put = ask(&mut session, 6, "attach_put", json!({ "convId": "c1", "name": "メモ.txt", "data": STANDARD_TEXT })).await;
        assert_eq!(put["value"]["attached"][0]["name"], "メモ.txt");
        let secret = ask(&mut session, 7, "attach_put", json!({ "convId": "c1", "name": ".env", "data": STANDARD_TEXT })).await;
        assert_eq!(secret["value"]["skipped"][0]["reason"], workspace::ERR_SECRET);

        // キーは、登録してあるかどうかだけが見える。読む・登録する頼みごとは、無い
        let keys = ask(&mut session, 8, "key_status", json!({})).await;
        assert_eq!(keys["value"]["available"], false);
        for op in ["key_get", "key_set", "relay_fetch", "storage_load", "agent_run", "agent_register"] {
            assert_eq!(ask(&mut session, 9, op, json!({})).await["error"], "not_allowed", "{op}");
        }

        // 端末の一覧と、取り消し
        let devices = ask(&mut session, 10, "devices", json!({})).await;
        assert_eq!(devices["value"]["devices"][0]["name"], "わたしの PC");
        let id = devices["value"]["devices"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(devices["value"]["connected"], json!([id]));
        assert!(running.hub.revoke(&id));
        tokio::time::timeout(Duration::from_secs(10), async { while session.incoming.recv().await.is_some() {} }).await.unwrap();
        // データの置き場所には、エンジンの鍵と、端末の一覧がある。端末の秘密鍵は、無い
        assert!(data.join("engine.key").is_file() && data.join("devices.json").is_file());
        running.service.shutdown();
    }

    /// 端末を1つ、組み合わせて、つなぐ
    async fn join(running: &Running, code: &str, name: &str) -> ClientSession {
        let code = PairingCode::decode(code).unwrap();
        let pipe = transport::dial(&format!("ws://{}", running.address.unwrap())).await.unwrap();
        let session = connect(pipe, &Keypair::generate().unwrap(), &code.engine_key().unwrap(), Some(PairRequest { token: code.t, name: name.into(), platform: "windows".into() })).await.unwrap();
        session.outgoing.send(json!({ "t": "hello" })).await.unwrap();
        session
    }

    /// 通らなかったコマンドの知らせが届くまで読む
    async fn refused(session: &mut ClientSession) -> Value {
        loop {
            let message = next(session).await;
            if message["t"] == "refused" {
                return message;
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn in_a_team_each_device_belongs_to_a_member_and_roles_decide_what_passes() {
        let data = temp("team-data");
        let config =
            Config::parse(&format!("name = \"チームのサーバー\"\ndata_dir = \"{}\"\nteam = true\n\n[listen]\naddress = \"127.0.0.1:0\"\nadvertise = [\"ws://127.0.0.1:1\"]\n", toml_path(&data)))
                .unwrap();
        let running = start(config, true).await.unwrap();
        let team = running.backend.team.as_ref().unwrap();

        // だれの端末かが決まっていない組み合わせは、開けない。サーバーの管理者の組み合わせは、最初の管理者を作る
        assert_eq!(running.backend.open_pairing(None).unwrap_err(), "team_no_member");
        let mut admin = join(&running, &running.backend.open_owner_pairing().unwrap(), "管理者の PC").await;
        let welcome = next(&mut admin).await;
        assert_eq!((welcome["caps"]["team"].as_bool(), welcome["member"]["role"].as_str()), (Some(true), Some("admin")));
        let admin_id = welcome["member"]["id"].as_str().unwrap().to_string();

        // 管理者が、メンバーを足して、招待する
        let added = ask(&mut admin, 1, "team_member_add", json!({ "name": "さくら", "role": "viewer", "limitUsd": 10 })).await;
        let sakura = added["value"]["added"].as_str().unwrap().to_string();
        let invite = ask(&mut admin, 2, "team_invite", json!({ "id": sakura })).await;
        let mut viewer = join(&running, invite["value"]["code"].as_str().unwrap(), "さくらの PC").await;
        assert_eq!(next(&mut viewer).await["member"]["role"], "viewer");

        // 見るだけの人：見ることは、できる。実行・取り込み・設定・メンバーの管理は、できない
        viewer.outgoing.send(json!({ "t": "cmd", "command": { "type": "hello" } })).await.unwrap();
        let snapshot = event(&mut viewer, |e| e["type"] == "snapshot").await;
        assert_eq!(snapshot["state"]["team"]["members"].as_array().unwrap().len(), 2);
        for kind in ["conversation_new", "send", "agent_integrate", "settings_update"] {
            viewer.outgoing.send(json!({ "t": "cmd", "command": { "type": kind, "id": "c1", "convId": "c1", "text": "こんにちは" } })).await.unwrap();
            assert_eq!(refused(&mut viewer).await, json!({ "t": "refused", "reason": "role", "command": kind }), "{kind}");
        }
        assert_eq!(ask(&mut viewer, 1, "team_member_add", json!({ "name": "x", "role": "admin" })).await["error"], "role");
        assert_eq!(ask(&mut viewer, 2, "attach_put", json!({ "convId": "c1", "name": "a.txt", "data": STANDARD_TEXT })).await["error"], "role");
        assert_eq!(ask(&mut viewer, 3, "audit_list", json!({})).await["error"], "role");
        // 自分の端末だけが見える。ほかの人の端末は、取り消せない
        let mine = ask(&mut viewer, 4, "devices", json!({})).await;
        assert_eq!(mine["value"]["devices"].as_array().unwrap().len(), 1);
        let all = ask(&mut admin, 3, "devices", json!({})).await;
        let admin_device = all["value"]["devices"].as_array().unwrap().iter().find(|d| d["member"] == admin_id.as_str()).unwrap()["id"].as_str().unwrap().to_string();
        assert_eq!(ask(&mut viewer, 5, "device_revoke", json!({ "id": admin_device })).await["error"], "role");
        // エンジンの中だけで使うコマンドは、管理者からでも、通らない
        admin.outgoing.send(json!({ "t": "cmd", "command": { "type": "team_sync", "team": { "members": [] } } })).await.unwrap();
        assert_eq!(refused(&mut admin).await["reason"], "bad_command");

        // 権限を上げると、すぐに効く（つなぎ直さなくてよい）。だれが作ったかが、会話に残る
        ask(&mut admin, 4, "team_member_update", json!({ "id": sakura, "patch": { "role": "runner" } })).await;
        viewer.outgoing.send(json!({ "t": "cmd", "command": { "type": "conversation_new", "id": "c1" } })).await.unwrap();
        event(&mut viewer, |e| e["type"] == "conversation" && e["conversation"]["id"] == "c1").await;
        // 取り込みは、まだできない
        viewer.outgoing.send(json!({ "t": "cmd", "command": { "type": "agent_integrate", "convId": "c1", "runId": "r1" } })).await.unwrap();
        assert_eq!(refused(&mut viewer).await["reason"], "role");

        // 予算は、管理者が決める。エンジンにも伝わる
        let budget = ask(&mut admin, 5, "team_budget_set", json!({ "budgetUsd": 50 })).await;
        assert_eq!(budget["value"]["team"]["budgetUsd"], json!(50.0));
        state_where(&mut admin, |state| state["team"]["budgetUsd"].as_f64() == Some(50.0)).await;
        assert_eq!(ask(&mut admin, 6, "team_budget_set", json!({ "budgetUsd": -1 })).await["error"], "team_bad_amount");

        // 最後の管理者は、外せない
        assert_eq!(ask(&mut admin, 7, "team_member_remove", json!({ "id": admin_id })).await["error"], "team_last_admin");

        // 記録：だれが、何をしたか。文章は、入っていない。書き換えられていないことを、確かめられる
        let audit = ask(&mut admin, 8, "audit_list", json!({ "limit": 100 })).await;
        let records = audit["value"]["records"].as_array().unwrap();
        let actions: Vec<&str> = records.iter().rev().map(|r| r["action"].as_str().unwrap()).collect();
        for expected in ["server_start", "member_add", "owner_pairing", "device_paired", "member_invite", "refused", "member_update", "conversation_new", "team_budget_set"] {
            assert!(actions.contains(&expected), "{expected} が、記録に無い：{actions:?}");
        }
        assert!(!audit.to_string().contains("こんにちは"));
        let made = records.iter().find(|r| r["action"] == "conversation_new").unwrap();
        assert_eq!((made["who"]["name"].as_str(), made["detail"]["id"].as_str()), (Some("さくら"), Some("c1")));
        assert_eq!(ask(&mut admin, 9, "audit_verify", json!({})).await["value"]["ok"], true);
        for op in ["audit_delete", "audit_edit", "audit_clear"] {
            assert_eq!(ask(&mut admin, 10, op, json!({})).await["error"], "not_allowed", "{op}");
        }

        // メンバーを外すと、その人の端末は取り消されて、切れる。もう、つなげない
        let removed = ask(&mut admin, 11, "team_member_remove", json!({ "id": sakura })).await;
        assert_eq!(removed["value"]["team"]["members"][1]["active"], false);
        tokio::time::timeout(Duration::from_secs(10), async { while viewer.incoming.recv().await.is_some() {} }).await.unwrap();
        assert_eq!(running.hub.devices.list().len(), 1);
        assert_eq!(ask(&mut admin, 12, "team_invite", json!({ "id": sakura })).await["error"], "team_no_member");
        assert!(team.audit.verify().is_ok());
        assert!(data.join("team").join("members.json").is_file() && data.join("team").join("audit.log").is_file());
        running.service.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_device_paired_before_the_team_was_turned_on_is_turned_away() {
        let data = temp("team-late");
        let base = format!("data_dir = \"{}\"\n\n[listen]\naddress = \"127.0.0.1:0\"\nadvertise = [\"ws://127.0.0.1:1\"]\n", toml_path(&data));
        // 1人で使っていたときに、組み合わせた端末
        let running = start(Config::parse(&base).unwrap(), true).await.unwrap();
        let code = PairingCode::decode(&running.backend.open_pairing(None).unwrap()).unwrap();
        let keys = Keypair::generate().unwrap();
        let pipe = transport::dial(&format!("ws://{}", running.address.unwrap())).await.unwrap();
        let engine = code.engine_key().unwrap();
        let session = connect(pipe, &keys, &engine, Some(PairRequest { token: code.t, name: "前の端末".into(), platform: "windows".into() })).await.unwrap();
        drop(session);
        running.service.shutdown();

        // チームで動かす設定に変えて、起動し直す：持ち主の決まっていない端末は、入れない
        let running = start(Config::parse(&format!("team = true\n{base}")).unwrap(), true).await.unwrap();
        let pipe = transport::dial(&format!("ws://{}", running.address.unwrap())).await.unwrap();
        let mut session = connect(pipe, &keys, &engine, None).await.unwrap();
        let _ = session.outgoing.send(json!({ "t": "hello" })).await; // 先に切られていたら、送れない（それでよい）
        let denied = next(&mut session).await;
        assert_eq!((denied["t"].as_str(), denied["reason"].as_str()), (Some("denied"), Some("team_no_member")));
        running.service.shutdown();
    }

    /// 「メモです」を base64 にしたもの
    const STANDARD_TEXT: &str = "44Oh44Oi44Gn44GZ";

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn without_an_address_for_devices_pairing_cannot_be_opened() {
        let no_address = temp("no-address");
        let config = Config::parse(&format!("data_dir = \"{}\"\n", toml_path(&no_address))).unwrap();
        let running = start(config, true).await.unwrap();
        assert!(running.address.is_none() && running.notices.is_none());
        assert_eq!(running.backend.open_pairing(None).unwrap_err(), "pairing_no_address");
        running.service.shutdown();
    }
}
