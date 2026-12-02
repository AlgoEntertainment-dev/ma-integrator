//! つないできた画面（PC・スマホ）のために、サーバー版のエンジンが用意するもの。
//!
//! - コマンドは、エンジンに渡す。渡すのは、取り決めにある種類だけ（表は `maic_core::team`）
//! - 頼みごと（作業場所を選ぶ、添付を送る、端末の一覧、など）は、ここで受ける。受けるのは、下に並べた種類だけ
//! - キーを読む・登録する頼みごとは、無い（サーバーのキーは、サーバーの秘密情報の置き場所にあり、つないでくる相手には渡さない）
//! - 作業場所は、設定ファイルに書いてあるものの中から、名前で選ぶだけ（つないでくる画面は、場所を指定できない）
//! - チームで動かすとき（設定の `team = true`）は、端末ごとに、持ち主のメンバーが決まっている。
//!   コマンドと頼みごとは、そのメンバーの権限を、ここで確かめてから通す。だれが何をしたかは、記録に残す

use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use maic_core::license::{Feature, Licensing};
use maic_core::remote_ops::{self, conv_id};
use maic_core::team::{self, Member, MemberPatch, Role, Team};
use maic_core::workspace;
use maic_link::devices::{qr_svg, Device, PAIRING_TTL};
use maic_link::session::{Backend, BoxFuture, Hub};
use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::config::Config;
use crate::service::Service;

pub const ERR_NOT_ALLOWED: &str = "not_allowed";

pub struct ServerBackend {
    pub service: Arc<Service>,
    pub config: Config,
    /// 受け付け（端末の一覧と、組み合わせ）。あとから入れる
    hub: OnceLock<Weak<Hub>>,
    /// チームで動かすときだけ
    pub team: Option<Team>,
    /// ライセンス（プランと、チームの人数）
    pub license: Arc<Licensing>,
}

pub const ERR_SEATS: &str = "team_seats";

fn text(args: &Value, name: &str) -> Result<String, String> {
    args[name].as_str().map(str::to_string).ok_or_else(|| format!("bad_arguments: {name}"))
}

/// 額（数か、null＝上限なし）
fn amount(args: &Value, name: &str) -> Result<Option<f64>, String> {
    match &args[name] {
        Value::Null => Ok(None),
        Value::Number(n) => n.as_f64().map(Some).ok_or_else(|| format!("bad_arguments: {name}")),
        _ => Err(format!("bad_arguments: {name}")),
    }
}

impl ServerBackend {
    pub fn new(service: Arc<Service>, config: Config, license: Arc<Licensing>) -> Result<Arc<ServerBackend>, String> {
        let team = if config.team { Some(Team::load(&config.data_dir.join("team"))?) } else { None };
        Ok(Arc::new(ServerBackend { service, config, hub: OnceLock::new(), team, license }))
    }

    /// いまのライセンスで、このサーバーを使ってよいか（出し分けをしない設定なら、いつでもよい）
    fn licensed(&self) -> Result<(), String> {
        self.license.require(Feature::Server)?;
        if self.team.is_some() {
            self.license.require(Feature::Team)?;
        }
        Ok(())
    }

    /// メンバーを、もう1人足せるか（チームのライセンスの人数まで）
    fn seat_free(&self, team: &Team) -> Result<(), String> {
        if !self.license.enforced() {
            return Ok(());
        }
        let used = team.members().iter().filter(|m| m.active()).count();
        if used >= self.license.entitlement().seats as usize {
            return Err(ERR_SEATS.into());
        }
        Ok(())
    }

    pub fn set_hub(&self, hub: &Arc<Hub>) {
        let _ = self.hub.set(Arc::downgrade(hub));
    }

    fn hub(&self) -> Result<Arc<Hub>, String> {
        self.hub.get().and_then(Weak::upgrade).ok_or_else(|| ERR_NOT_ALLOWED.to_string())
    }

    /// 組み合わせの受け付けを開いて、端末に渡すコードを作る
    pub fn open_pairing(&self, member: Option<String>) -> Result<String, String> {
        let direct = self.config.listen.as_ref().map(|l| l.advertise.clone()).unwrap_or_default();
        let relay = self.config.relay.as_ref().map(|r| r.url.clone());
        if direct.is_empty() && relay.is_none() {
            return Err("pairing_no_address".into());
        }
        // チームで動かすときは、だれの端末になるかが、決まっていること
        if self.team.is_some() && member.is_none() {
            return Err(team::ERR_NO_MEMBER.into());
        }
        self.hub()?.open_pairing(&self.config.name, direct, relay, PAIRING_TTL, member)
    }

    /// サーバーの管理者（このマシンでコマンドを打てる人）のための、組み合わせ。
    /// チームで動かすときは、最初の管理者の端末になる（管理者が1人もいなければ、作る）
    pub fn open_owner_pairing(&self) -> Result<String, String> {
        let Some(team) = &self.team else {
            return self.open_pairing(None);
        };
        let admin = match team.first_admin() {
            Some(admin) => admin,
            None => {
                let admin = team.add("管理者", Role::Admin, None)?;
                self.record(None, None, "member_add", json!({ "member": admin.id, "role": admin.role }));
                self.sync_team();
                admin
            }
        };
        self.record(None, None, "owner_pairing", json!({ "member": admin.id }));
        self.open_pairing(Some(admin.id))
    }

    /// その端末の持ち主。チームで動かしていなければ None。チームなのに、持ち主がいない・外されているなら、断る
    fn member_of(&self, device: &Device) -> Result<Option<Member>, String> {
        let Some(team) = &self.team else { return Ok(None) };
        device.member.as_deref().and_then(|id| team.active(id)).map(Some).ok_or_else(|| team::ERR_NO_MEMBER.to_string())
    }

    /// 記録に、1行足す（チームで動かすときだけ）。書けなかったときは、サーバーの記録に出す（操作は、止めない）
    fn record(&self, who: Option<&Member>, device: Option<&str>, action: &str, detail: Value) {
        if let Some(team) = &self.team {
            if let Err(e) = team.audit.append(who, device, action, detail) {
                eprintln!("記録を、書けませんでした：{e}");
            }
        }
    }

    /// チームの全体（メンバー・予算）を、エンジンに伝える。エンジンは、予算の上限を、これで確かめる
    pub fn sync_team(&self) {
        if let Some(team) = &self.team {
            self.service.command(json!({ "type": "team_sync", "team": team.snapshot() }), None);
        }
    }

    /// その会話の作業場所の、設定ファイルでの名前
    fn workspace_name(&self, conv: &str) -> Option<String> {
        let path = self.service.host.workspace_of(conv)?;
        self.config.workspaces.iter().find(|w| workspace::plain_path(&w.path) == path).map(|w| w.name.clone())
    }

    async fn handle(self: Arc<Self>, device: Device, op: String, args: Value) -> Result<Value, String> {
        // チームで動かすときは、権限を確かめる（表に無い頼みごとは、断る）
        let member = self.member_of(&device)?;
        if let Some(member) = &member {
            let required = team::request_role(&op).ok_or(ERR_NOT_ALLOWED)?;
            if member.role < required {
                self.record(Some(member), Some(&device.id), "refused", json!({ "op": op }));
                return Err(team::ERR_ROLE.into());
            }
        }
        let admin = member.as_ref().is_none_or(|m| m.role == Role::Admin);
        let host = self.service.host.clone();
        // デスクトップ版と同じ頼みごと（見ること、添付のやり取り）は、共通の部品が受ける
        if let Some(result) = remote_ops::handle(&host, &op, &args).await {
            // 作業場所には、設定ファイルでの名前を添える
            return match (op.as_str(), result) {
                ("workspace_get", Ok(mut value)) => {
                    value["name"] = json!(self.workspace_name(&conv_id(&args)?));
                    Ok(value)
                }
                (_, result) => result,
            };
        }
        match op.as_str() {
            // ---- 作業場所（設定ファイルにあるものから、名前で選ぶ） ----
            "workspace_list" => Ok(json!(self.config.workspaces.iter().map(|w| json!({ "name": w.name, "git": workspace::is_git_repo(&w.path) })).collect::<Vec<_>>())),
            "workspace_choose" => {
                let conv = conv_id(&args)?;
                let path = match args["name"].as_str() {
                    Some(name) => Some(workspace::plain_path(&self.config.workspace(name).ok_or(ERR_NOT_ALLOWED)?.path)),
                    None => None,
                };
                host.set_workspace(&conv, path)?;
                self.record(member.as_ref(), Some(&device.id), "workspace_choose", json!({ "convId": conv, "name": args["name"].as_str() }));
                // エンジンに、読み直してもらう
                self.service.command(json!({ "type": "workspace_sync", "convId": conv }), None);
                Ok(json!({ "workspace": host.workspace_get(&conv), "name": self.workspace_name(&conv) }))
            }
            // ---- 端末 ----
            "devices" => {
                let hub = self.hub()?;
                // 管理できる人には、全部。ほかの人には、自分の端末だけ
                let devices: Vec<Device> = hub.devices.list().into_iter().filter(|d| admin || d.member == device.member).collect();
                let connected: Vec<String> = hub.connected().into_iter().filter(|id| devices.iter().any(|d| d.id == *id)).collect();
                Ok(json!({ "devices": devices, "connected": connected }))
            }
            "device_revoke" => {
                let hub = self.hub()?;
                let id = text(&args, "id")?;
                // 管理できる人でなければ、取り消せるのは、自分の端末だけ
                if !admin && hub.devices.find(&id).is_none_or(|d| d.member != device.member) {
                    return Err(team::ERR_ROLE.into());
                }
                let revoked = hub.revoke(&id);
                self.record(member.as_ref(), Some(&device.id), "device_revoke", json!({ "device": id }));
                Ok(json!(revoked))
            }
            // 自分の端末を足す（チームでは、足した端末も、同じメンバーのものになる）
            "pairing_open" => {
                let code = self.open_pairing(member.as_ref().map(|m| m.id.clone()))?;
                self.record(member.as_ref(), Some(&device.id), "pairing_open", json!({}));
                Ok(json!({ "code": code, "svg": qr_svg(&code)?, "minutes": PAIRING_TTL.as_secs() / 60 }))
            }
            "pairing_close" => {
                self.hub()?.pairing.close();
                Ok(Value::Null)
            }
            // ---- チーム（チームで動かすときだけ。権限は、上で確かめてある） ----
            _ => match (&self.team, member) {
                (Some(team), Some(me)) => self.team_request(team, &me, &device, &op, &args),
                _ => Err(ERR_NOT_ALLOWED.into()),
            },
        }
    }

    fn team_request(&self, team: &Team, me: &Member, device: &Device, op: &str, args: &Value) -> Result<Value, String> {
        let done = |team: &Team| json!({ "team": team.snapshot(), "me": { "id": me.id, "name": me.name, "role": team.active(&me.id).map(|m| m.role).unwrap_or(me.role) } });
        match op {
            "team_get" => Ok(done(team)),
            "team_member_add" => {
                let role = args["role"].as_str().and_then(Role::parse).ok_or("bad_arguments: role")?;
                self.seat_free(team)?;
                let added = team.add(&text(args, "name")?, role, amount(args, "limitUsd")?)?;
                self.record(Some(me), Some(&device.id), "member_add", json!({ "member": added.id, "role": added.role, "limitUsd": added.limit_usd }));
                self.sync_team();
                Ok(json!({ "team": team.snapshot(), "added": added.id }))
            }
            "team_member_update" => {
                let patch: MemberPatch = serde_json::from_value(args["patch"].clone()).map_err(|_| "bad_arguments: patch".to_string())?;
                let detail = json!({ "member": args["id"], "role": patch.role, "limitUsd": patch.limit_usd, "renamed": patch.name.is_some() });
                team.update(&text(args, "id")?, patch)?;
                self.record(Some(me), Some(&device.id), "member_update", detail);
                self.sync_team();
                Ok(done(team))
            }
            // メンバーを外す：そのメンバーの端末を、全部取り消す（つながっていれば、切る）
            "team_member_remove" => {
                let removed = team.remove(&text(args, "id")?)?;
                let hub = self.hub()?;
                let devices: Vec<String> = hub.devices.list().into_iter().filter(|d| d.member.as_deref() == Some(removed.id.as_str())).map(|d| d.id).collect();
                for id in &devices {
                    hub.revoke(id);
                }
                self.record(Some(me), Some(&device.id), "member_remove", json!({ "member": removed.id, "devices": devices.len() }));
                self.sync_team();
                Ok(done(team))
            }
            // 招待：そのメンバーの端末を組み合わせる受け付けを開く（10分間・1回きり）。コードは、管理できる人が、本人に渡す
            "team_invite" => {
                let invited = team.active(&text(args, "id")?).ok_or(team::ERR_NO_MEMBER)?;
                let code = self.open_pairing(Some(invited.id.clone()))?;
                self.record(Some(me), Some(&device.id), "member_invite", json!({ "member": invited.id }));
                Ok(json!({ "code": code, "svg": qr_svg(&code)?, "minutes": PAIRING_TTL.as_secs() / 60 }))
            }
            "team_budget_set" => {
                let budget = amount(args, "budgetUsd")?;
                team.set_budget(budget)?;
                self.record(Some(me), Some(&device.id), "team_budget_set", json!({ "budgetUsd": budget }));
                self.sync_team();
                Ok(done(team))
            }
            // 記録は、読むことと、確かめることだけ。書き換える・消す頼みごとは、無い
            "audit_list" => Ok(json!({ "records": team.audit.list(args["before"].as_u64(), args["limit"].as_u64().unwrap_or(50) as usize)? })),
            "audit_verify" => match team.audit.verify() {
                Ok((count, head)) => Ok(json!({ "ok": true, "count": count, "head": head })),
                Err(e) => Ok(json!({ "ok": false, "error": e })),
            },
            _ => Err(ERR_NOT_ALLOWED.into()),
        }
    }
}

/// 受け付け（Hub）に渡す形（中身は、同じもの）
pub struct Shared(pub Arc<ServerBackend>);

impl Backend for Shared {
    fn welcome(&self, device: &Device) -> Value {
        let member = self.0.member_of(device).ok().flatten();
        let entitlement = self.0.license.entitlement();
        json!({
            "engine": { "name": self.0.config.name, "version": maic_core::app::VERSION, "kind": "server", "protocol": 3 },
            // この画面から、できること（画面は、これを見て、出すものを決める）
            "caps": { "keys": "server", "agents": "server", "workspaces": "list", "attach": "upload", "devices": true, "team": self.0.team.is_some() },
            // このサーバーのプラン（画面に出すため。番号は、渡さない）
            "plan": { "plan": entitlement.plan, "trial": entitlement.trial, "seats": entitlement.seats, "paidUntil": entitlement.paid_until, "enforced": self.0.license.enforced() },
            // チームで動かすとき：この端末の持ち主と、その権限
            "member": member.map(|m| json!({ "id": m.id, "name": m.name, "role": m.role })),
        })
    }

    fn command(&self, device: &Device, command: Value) -> Result<(), String> {
        // コマンドは、取り決めにある種類だけ（エンジンの中だけで使うものや、知らない種類は、通さない）
        let Some(kind) = command["type"].as_str().filter(|_| command.is_object()) else {
            return Err("bad_command".into());
        };
        let required = team::command_role(kind).ok_or("bad_command")?;
        let Some(member) = self.0.member_of(device)? else {
            self.0.service.command(command, None);
            return Ok(());
        };
        if member.role < required {
            self.0.record(Some(&member), Some(&device.id), "refused", json!({ "command": kind }));
            return Err(team::ERR_ROLE.into());
        }
        if team::audited_command(kind) {
            self.0.record(Some(&member), Some(&device.id), kind, team::command_detail(&command));
        }
        self.0.service.command(command, Some(member.actor()));
        Ok(())
    }

    fn request(&self, device: &Device, op: String, args: Value) -> BoxFuture<Result<Value, String>> {
        let (backend, device) = (self.0.clone(), device.clone());
        Box::pin(async move { tokio::time::timeout(Duration::from_secs(120), backend.handle(device, op, args)).await.map_err(|_| "timeout".to_string())? })
    }

    fn events(&self) -> broadcast::Receiver<Arc<str>> {
        self.0.service.subscribe()
    }

    fn admit(&self, device: &Device) -> Result<(), String> {
        // ライセンスの期限が切れたあとは、つなげない（データは、消さない。契約し直せば、また、つなげる）
        self.0.licensed()?;
        self.0.member_of(device).map(|_| ())
    }

    fn paired(&self, device: &Device) {
        let member = self.0.member_of(device).ok().flatten();
        self.0.record(member.as_ref(), Some(&device.id), "device_paired", json!({ "name": device.name, "platform": device.platform }));
    }
}
