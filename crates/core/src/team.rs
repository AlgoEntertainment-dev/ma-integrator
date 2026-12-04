//! チームで動かすエンジンの、メンバー・権限・予算・記録。
//!
//! - チームのデータは、そのエンジンのデータ用のフォルダ（`team/`）に置く。運営のサーバーには、送らない
//! - 権限は、4つ：見るだけ ＜ 実行できる ＜ 取り込みを承認できる ＜ 管理。コマンドと頼みごとの種類ごとに、要る権限を、ここ1か所で決める
//!   （一覧に無い種類は、通さない）
//! - 記録（だれが、何をしたか）は、足すことしかできない。1行ごとに、前の行のハッシュを含めてあるので、
//!   あとから書き換えたり、途中を消したりすると、確かめたときに分かる
//! - 記録に入れるのは、操作の種類と、会話・実行・メンバーの ID だけ。会話の中身・差分・キーは、入れない

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use maic_link::noise::{random_secret, write_private};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const ERR_ROLE: &str = "role";
pub const ERR_NO_MEMBER: &str = "team_no_member";
pub const ERR_LAST_ADMIN: &str = "team_last_admin";
pub const ERR_BAD_NAME: &str = "team_bad_name";
pub const ERR_BAD_AMOUNT: &str = "team_bad_amount";
pub const ERR_TOO_MANY: &str = "team_too_many";
pub const ERR_AUDIT_BROKEN: &str = "audit_broken";

/// メンバーの数の上限（外したメンバーも、記録のために残すので、合わせて数える）
pub const MAX_MEMBERS: usize = 500;
/// 予算として受け付ける、いちばん大きな額（米ドル）
const MAX_AMOUNT: f64 = 1_000_000.0;

/// 権限。下にあるものほど、できることが多い（上の権限でできることは、全部できる）
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// 見るだけ
    Viewer,
    /// 実行できる
    Runner,
    /// 取り込みを承認できる
    Approver,
    /// 管理（メンバー・予算・設定）
    Admin,
}

impl Role {
    pub fn parse(text: &str) -> Option<Role> {
        serde_json::from_value(json!(text)).ok()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub id: String,
    pub name: String,
    pub role: Role,
    /// このメンバーが、1か月に使ってよい額（米ドル）。無ければ、チームの予算だけが効く
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_usd: Option<f64>,
    pub added_at: u64,
    /// 外した時刻。外したメンバーは、記録のために残すが、つなげない
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_at: Option<u64>,
}

impl Member {
    pub fn active(&self) -> bool {
        self.removed_at.is_none()
    }

    /// エンジンに渡す「だれからか」
    pub fn actor(&self) -> Value {
        json!({ "id": self.id, "name": self.name })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TeamFile {
    #[serde(default)]
    members: Vec<Member>,
    /// チームの全体で、1か月に使ってよい額（米ドル）。無ければ、上限なし
    #[serde(default, skip_serializing_if = "Option::is_none")]
    budget_usd: Option<f64>,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// 名前を、表示してよい形にする（制御文字を除き、長さを切る）
fn tidy(name: &str) -> Result<String, String> {
    let name: String = name.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(60).collect();
    if name.is_empty() {
        Err(ERR_BAD_NAME.into())
    } else {
        Ok(name)
    }
}

/// 額として、受け付けられるか（0 以上の、ふつうの数）
fn amount(value: Option<f64>) -> Result<Option<f64>, String> {
    match value {
        None => Ok(None),
        Some(v) if v.is_finite() && (0.0..=MAX_AMOUNT).contains(&v) => Ok(Some(v)),
        Some(_) => Err(ERR_BAD_AMOUNT.into()),
    }
}

fn new_id() -> Result<String, String> {
    let secret = random_secret()?;
    let tail: String = secret.chars().filter(|c| c.is_ascii_alphanumeric()).take(12).collect::<String>().to_ascii_lowercase();
    Ok(format!("m{tail}"))
}

/// メンバーの変更（無い項目は、変えない）
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub role: Option<Role>,
    /// Some(None) は「上限を外す」
    #[serde(default, deserialize_with = "double_option")]
    pub limit_usd: Option<Option<f64>>,
}

fn double_option<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<Option<f64>>, D::Error> {
    Option::<f64>::deserialize(de).map(Some)
}

/// チーム（メンバーと予算）。ファイルに保存する
pub struct Team {
    path: PathBuf,
    file: Mutex<TeamFile>,
    pub audit: Audit,
}

impl Team {
    /// `dir` は、エンジンのデータ用のフォルダの中の `team`
    pub fn load(dir: &Path) -> Result<Team, String> {
        let path = dir.join("members.json");
        let file = match fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| format!("storage: {e}"))?,
            Err(_) => TeamFile::default(),
        };
        Ok(Team { path, file: Mutex::new(file), audit: Audit::open(dir.join("audit.log"))? })
    }

    fn save(&self, file: &TeamFile) -> Result<(), String> {
        let text = serde_json::to_string_pretty(file).map_err(|e| format!("storage: {e}"))?;
        write_private(&self.path, &text)
    }

    pub fn members(&self) -> Vec<Member> {
        self.file.lock().unwrap().members.clone()
    }

    pub fn budget(&self) -> Option<f64> {
        self.file.lock().unwrap().budget_usd
    }

    /// つなげるメンバー（外していない）
    pub fn active(&self, id: &str) -> Option<Member> {
        self.file.lock().unwrap().members.iter().find(|m| m.id == id && m.active()).cloned()
    }

    pub fn first_admin(&self) -> Option<Member> {
        self.file.lock().unwrap().members.iter().find(|m| m.active() && m.role == Role::Admin).cloned()
    }

    pub fn add(&self, name: &str, role: Role, limit_usd: Option<f64>) -> Result<Member, String> {
        let name = tidy(name)?;
        let limit_usd = amount(limit_usd)?;
        let mut file = self.file.lock().unwrap();
        if file.members.len() >= MAX_MEMBERS {
            return Err(ERR_TOO_MANY.into());
        }
        let member = Member { id: new_id()?, name, role, limit_usd, added_at: now(), removed_at: None };
        file.members.push(member.clone());
        self.save(&file)?;
        Ok(member)
    }

    /// 名前・権限・上限を変える。管理できる人が、1人もいなくなる変更は、受け付けない
    pub fn update(&self, id: &str, patch: MemberPatch) -> Result<Member, String> {
        let mut file = self.file.lock().unwrap();
        let admins = file.members.iter().filter(|m| m.active() && m.role == Role::Admin).count();
        let member = file.members.iter_mut().find(|m| m.id == id && m.active()).ok_or(ERR_NO_MEMBER)?;
        if let Some(role) = patch.role {
            if member.role == Role::Admin && role != Role::Admin && admins <= 1 {
                return Err(ERR_LAST_ADMIN.into());
            }
            member.role = role;
        }
        if let Some(name) = patch.name {
            member.name = tidy(&name)?;
        }
        if let Some(limit) = patch.limit_usd {
            member.limit_usd = amount(limit)?;
        }
        let member = member.clone();
        self.save(&file)?;
        Ok(member)
    }

    /// メンバーを外す。記録のために、名前は残す（つなげなくなる）。端末の取り消しは、呼び出す側が行う
    pub fn remove(&self, id: &str) -> Result<Member, String> {
        let mut file = self.file.lock().unwrap();
        let admins = file.members.iter().filter(|m| m.active() && m.role == Role::Admin).count();
        let member = file.members.iter_mut().find(|m| m.id == id && m.active()).ok_or(ERR_NO_MEMBER)?;
        if member.role == Role::Admin && admins <= 1 {
            return Err(ERR_LAST_ADMIN.into());
        }
        member.removed_at = Some(now());
        let member = member.clone();
        self.save(&file)?;
        Ok(member)
    }

    pub fn set_budget(&self, budget_usd: Option<f64>) -> Result<(), String> {
        let budget_usd = amount(budget_usd)?;
        let mut file = self.file.lock().unwrap();
        file.budget_usd = budget_usd;
        self.save(&file)
    }

    /// エンジンと画面に渡す、チームの全体（秘密は、入っていない）
    pub fn snapshot(&self) -> Value {
        let file = self.file.lock().unwrap();
        json!({
            "budgetUsd": file.budget_usd,
            "members": file.members.iter().map(|m| json!({ "id": m.id, "name": m.name, "role": m.role, "limitUsd": m.limit_usd, "active": m.active() })).collect::<Vec<_>>(),
        })
    }
}

// ---- 権限の表 ----

/// 画面からのコマンドに要る権限。None は「画面からは、送れない」（一覧に無い種類も、通さない）
pub fn command_role(kind: &str) -> Option<Role> {
    Some(match kind {
        // 見る
        "hello" | "agent_view" | "image_view" => Role::Viewer,
        // 会話を作る・席とモードを変える・実行する・計画を承認する・止める
        "conversation_new" | "conversation_rename" | "conversation_shelf" | "seat_add" | "seat_update" | "seat_move" | "seat_remove" | "mode_set" | "mode_choose" | "tool_decide" | "budget_set" | "send" | "workspace_sync" | "stop" | "plan_edit"
        | "plan_approve" | "plan_regenerate" | "run_cancel" | "task_decide" | "task_recover" | "checkpoint_decide" | "task_later" | "note_edit" | "note_repo" | "run_resume" | "models_reload" | "template_apply" | "subscription_start" | "seat_switch"
        | "seat_switch_undo" | "retry_via_openrouter" | "summarize" | "entry_redo" | "agent_keep" | "compare_start" | "bench_start" | "refresh" | "news_dismiss" | "favorite_toggle"
        // その会話で、記憶を使うか（記憶は、PC のアプリにだけある。チームで動かすエンジンには、無い）
        | "memory_use" | "memory_drop"
        // 動かして確かめるを、その会話でするか（0.5.6。急ぐときに切る）
        | "play_check_use"
        // 会話の中の、文書と表
        | "doc_new" | "doc_save" | "doc_restore"
        // 開いたもの（作ったものを動かしたもの）を止める・直してほしいことを添えて差し戻す（動かすのは、デスクトップ版だけ）。
        // 0.6.16：開くのは、チャットで「開いて」と頼んだときだけ（play_start・play_open は、やめた。送られても断る）
        | "play_stop" | "play_send_back"
        // 作業場所そのもの（取り込んだあと）で開いたものを止める（0.6.15。言葉で開いたものを、画面の箱から操作する）
        | "ws_play"
        // 差分の行のコメントと、コメントを付けた差し戻し（0.6.0）。人が公式のアプリで直したものの読み直し（0.6.0）
        | "diff_comment" | "diff_send_back" | "task_reread" | "pr_refresh" | "pr_fix" | "seat_message" | "manager_message" | "amend_decide"
        // 0.6.36：作業中の入力欄（終わったら送る・取り消す・いま伝える）。送るのと同じ重さ
        | "queue_add" | "queue_remove" | "steer"
        // 自動の取り込みの結果の知らせを閉じる（0.6.13）
        | "auto_notice_close"
        // 0.6.65：「留守のあいだに」のまとめを、見たことにする（知らせを閉じるのと同じ重さ）
        | "away_seen"
        // その会話だけの、時間と道具の回数の上限（無制限も）・止めずに知らせたことを閉じる（0.6.14）
        | "limits_set" | "watch_close"
        // 0.6.24：GitHub の Issue を読んで、頼んだ画面の入力欄に入れる（外のサービスを呼ぶので、送れる人だけ）
        | "issue_list" | "issue_read"
        // 0.6.42：予定を今すぐ1回動かす（決めてある依頼を送るだけ。送るのと同じ重さ）
        // 0.6.65：出来事を、いま確かめる（決めてあるものを確かめて、あれば送るだけ）
        | "schedule_run" | "watch_check" => Role::Runner,
        // 成果を、ブランチに取り込む・捨てる。共有している会話を消す
        // この作業場所の秘密を、書き換わった台本に渡してよいと決める（0.5.4）も、取り込みと同じ重さ
        // 「前の実行を取り込みますか？」の答え（0.6.0）も、取り込むことがあるので、同じ重さ
        // 自動で取り込んだものの取り消しと、その会話で「合格したら、自動で取り込む」かの切り替え（0.6.13）も、取り込みと同じ重さ
        // 0.6.24：決まった時間に動かす（人が見ていないときに送り、予算を使うので、承認できる人だけ）
        // 0.6.42：CI が失敗したら自動で直してもらう（人が見ていないときに頼み、予算を使うので、同じ重さ）
        "agent_integrate" | "pr_push" | "agent_discard" | "conversation_remove" | "doc_remove" | "play_secrets_ok" | "ws_play_secrets_ok" | "send_choice" | "agent_undo_integrate" | "auto_integrate_use" | "schedule_set" | "pr_autofix" => {
            Role::Approver
        }
        // みんなに効く設定
        "settings_update" | "memory_add" | "memory_edit" | "memory_remove" | "memory_clear" | "memory_reload" => Role::Admin,
        _ => return None,
    })
}

/// 画面からの頼みごとに要る権限。None は「ここでは決めない」（一覧に無い種類は、呼び出す側が断る）
pub fn request_role(op: &str) -> Option<Role> {
    Some(match op {
        "workspace_get" | "workspace_files" | "workspace_list" | "commands_get" | "key_status" | "agent_list" | "team_get" | "devices" | "device_revoke" | "pairing_open" | "pairing_close" => {
            Role::Viewer
        }
        "workspace_attach" | "attach_put" | "attach_discard" | "workspace_choose" => Role::Runner,
        "audit_list" | "audit_verify" => Role::Approver,
        "team_member_add" | "team_member_update" | "team_member_remove" | "team_invite" | "team_budget_set" => Role::Admin,
        _ => return None,
    })
}

/// 記録に残すコマンド（細かい編集は、残さない）
pub fn audited_command(kind: &str) -> bool {
    matches!(
        kind,
        "conversation_new"
            | "conversation_remove"
            | "send"
            | "compare_start"
            | "summarize"
            | "entry_redo"
            | "stop"
            | "plan_approve"
            | "run_cancel"
            | "run_resume"
            | "task_decide"
            | "task_recover"
            | "checkpoint_decide"
            | "task_later"
            | "play_send_back"
            | "play_secrets_ok"
            | "ws_play_secrets_ok"
            | "agent_integrate"
            | "agent_undo_integrate"
            | "auto_integrate_use"
            | "pr_push"
            | "agent_keep"
            | "agent_discard"
            | "budget_set"
            | "limits_set"
            | "schedule_set"
            | "schedule_run"
            | "watch_check"
            | "pr_autofix"
            | "settings_update"
    )
}

/// コマンドから、記録に入れてよいものだけを取り出す（ID と、種類を表す短い値だけ。文章・計画・設定の値は、入れない）
pub fn command_detail(command: &Value) -> Value {
    let mut detail = serde_json::Map::new();
    for key in ["convId", "id", "runId", "taskId", "seatId", "entryId", "decision", "choice", "action", "budgetUsd"] {
        match &command[key] {
            Value::String(s) if s.len() <= 80 => {
                detail.insert(key.into(), json!(s));
            }
            Value::Number(n) => {
                detail.insert(key.into(), json!(n));
            }
            _ => {}
        }
    }
    // 設定の変更は、どの項目を変えたか（名前）だけ
    if let Some(patch) = command["patch"].as_object() {
        detail.insert("fields".into(), json!(patch.keys().take(20).collect::<Vec<_>>()));
    }
    Value::Object(detail)
}

// ---- 記録（足すだけ。書き換えると分かる） ----

/// 最初の行の「前の行のハッシュ」
const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";
/// 1回に読める行の数の上限
pub const AUDIT_PAGE: usize = 200;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 1行のハッシュ：前の行のハッシュと、この行の中身（ハッシュを除く）から作る
fn hash_of(prev: &str, body: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(prev.as_bytes());
    hasher.update(b"\n");
    hasher.update(serde_json::to_string(body).unwrap_or_default().as_bytes());
    hex(&hasher.finalize())
}

pub struct Audit {
    path: PathBuf,
    /// 次の番号と、最後の行のハッシュ
    tail: Mutex<(u64, String)>,
}

impl Audit {
    /// 記録のファイルを開く。途中が書き換わっていても、開く（確かめるのは verify。足すのは、最後の行の続きに）
    pub fn open(path: PathBuf) -> Result<Audit, String> {
        let mut tail = (1, GENESIS.to_string());
        if let Ok(text) = fs::read_to_string(&path) {
            if let Some(last) = text.lines().rev().find(|l| !l.trim().is_empty()) {
                let record: Value = serde_json::from_str(last).map_err(|_| ERR_AUDIT_BROKEN.to_string())?;
                tail = (record["seq"].as_u64().ok_or(ERR_AUDIT_BROKEN)? + 1, record["hash"].as_str().ok_or(ERR_AUDIT_BROKEN)?.to_string());
            }
        }
        Ok(Audit { path, tail: Mutex::new(tail) })
    }

    /// 1行、足す。`who` は、メンバー（無ければ、サーバーの管理者がコマンドで行ったこと）
    pub fn append(&self, who: Option<&Member>, device: Option<&str>, action: &str, detail: Value) -> Result<(), String> {
        let mut tail = self.tail.lock().unwrap();
        let body = json!({
            "seq": tail.0,
            "at": now(),
            "who": who.map(|m| json!({ "id": m.id, "name": m.name, "role": m.role })),
            "device": device,
            "action": action,
            "detail": detail,
            "prev": tail.1,
        });
        let hash = hash_of(&tail.1, &body);
        let mut record = body;
        record["hash"] = json!(hash);
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("storage: {e}"))?;
        }
        let mut options = fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&self.path).map_err(|e| format!("storage: {e}"))?;
        file.write_all(format!("{}\n", serde_json::to_string(&record).map_err(|e| format!("storage: {e}"))?).as_bytes()).map_err(|e| format!("storage: {e}"))?;
        *tail = (tail.0 + 1, hash);
        Ok(())
    }

    fn records(&self) -> Result<Vec<Value>, String> {
        let text = match fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(_) => return Ok(Vec::new()),
        };
        text.lines().filter(|l| !l.trim().is_empty()).map(|l| serde_json::from_str(l).map_err(|_| ERR_AUDIT_BROKEN.to_string())).collect()
    }

    /// 新しいものから、`limit` 行。`before` があれば、その番号より前のもの
    pub fn list(&self, before: Option<u64>, limit: usize) -> Result<Vec<Value>, String> {
        let mut records = self.records()?;
        if let Some(before) = before {
            records.retain(|r| r["seq"].as_u64().is_some_and(|seq| seq < before));
        }
        records.reverse();
        records.truncate(limit.clamp(1, AUDIT_PAGE));
        Ok(records)
    }

    /// 最初から最後まで、つながりを確かめる。合っていれば、行の数と、最後の行のハッシュを返す。
    /// 書き換え・途中の削除・順番の入れ替えがあれば、ERR_AUDIT_BROKEN と、おかしい行の番号
    pub fn verify(&self) -> Result<(u64, String), String> {
        let mut prev = GENESIS.to_string();
        let mut count = 0;
        for record in self.records()? {
            count += 1;
            let mut body = record.clone();
            let hash = body.as_object_mut().and_then(|o| o.remove("hash")).and_then(|h| h.as_str().map(str::to_string));
            let ok = record["seq"].as_u64() == Some(count) && record["prev"].as_str() == Some(prev.as_str()) && hash.as_deref() == Some(hash_of(&prev, &body).as_str());
            if !ok {
                return Err(format!("{ERR_AUDIT_BROKEN}: {count}"));
            }
            prev = hash.unwrap_or_default();
        }
        Ok((count, prev))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> crate::testdir::TestDir {
        crate::testdir::TestDir::new("multi-ai-chat-test-team", name)
    }

    #[test]
    fn roles_are_ordered_and_every_command_needs_one() {
        assert!(Role::Viewer < Role::Runner && Role::Runner < Role::Approver && Role::Approver < Role::Admin);
        assert_eq!(Role::parse("approver"), Some(Role::Approver));
        assert_eq!(Role::parse("owner"), None);
        // 見るだけの人は、見ることしかできない
        assert_eq!(command_role("hello"), Some(Role::Viewer));
        assert_eq!(command_role("send"), Some(Role::Runner));
        assert_eq!(command_role("plan_approve"), Some(Role::Runner));
        // 取り込みと、捨てることは、承認できる人から
        assert_eq!(command_role("agent_integrate"), Some(Role::Approver));
        assert_eq!(command_role("agent_discard"), Some(Role::Approver));
        assert_eq!(command_role("settings_update"), Some(Role::Admin));
        // エンジンの中だけで使うコマンドと、知らないコマンドは、画面からは送れない
        assert_eq!(command_role("team_sync"), None);
        assert_eq!(command_role("anything_else"), None);
        // 0.6.15：言葉で開く。作業場所の開いたものを止めるのは、送れる人だけ。秘密を渡すのは、承認できる人だけ。中継の答えは、外からは送れない
        assert_eq!(command_role("ws_play"), Some(Role::Runner));
        assert_eq!(command_role("ws_play_secrets_ok"), Some(Role::Approver));
        assert_eq!(command_role("open_tool"), None);
        assert_eq!(command_role("control_tool"), None);
        assert_eq!(request_role("team_member_add"), Some(Role::Admin));
        assert_eq!(request_role("audit_list"), Some(Role::Approver));
        assert_eq!(request_role("attach_put"), Some(Role::Runner));
        assert_eq!(request_role("key_set"), None);
    }

    #[test]
    fn every_command_of_the_protocol_has_a_role() {
        // 画面とエンジンの取り決め（src/app/protocol.ts）にあるコマンドは、全部、権限の表にあること
        let protocol = include_str!("../../../src/app/protocol.ts");
        let body = protocol.split("export type CoreCommandBody").nth(1).unwrap().split("export type CoreEventBody").next().unwrap();
        let mut seen = 0;
        for part in body.split("type: '").skip(1) {
            let kind = part.split('\'').next().unwrap();
            seen += 1;
            // 0.6.15：open_tool は、中継の道具の呼び出しを、アプリの中（Rust）から画面のコアへ渡すだけ。外からは送れない
            // 0.6.17：巻き戻し（会話・作業ごと）は、PC の画面からだけ（スマホ・サーバーの人からは送れない）
            // 0.6.35：作業者の会話を、PC のターミナルで引き継ぐ・AI に戻す・開き直すも、PC の画面からだけ
            // 0.6.40：control_tool は、ほかの AI から操作する MCP（この PC の中だけ）の呼び出しを、Rust からコアへ渡すだけ。外からは送れない
            // 0.6.65：出来事で動かす（watch_set）は、PC の画面からだけ（この PC の受け箱のメールを、会話に流すため。ほかの人からは決められない）
            let internal = matches!(
                kind,
                "team_sync" | "open_tool" | "control_tool" | "rewind" | "rewind_undo" | "task_rewind" | "task_rewind_undo" | "seat_handover" | "seat_handback" | "seat_handover_reopen" | "watch_set"
            );
            assert_eq!(command_role(kind).is_none(), internal, "{kind}");
        }
        assert!(seen > 30);
    }

    #[test]
    fn members_are_added_changed_and_removed_but_the_last_admin_stays() {
        let dir = temp("members");
        let team = Team::load(&dir).unwrap();
        let admin = team.add("  さくら\u{7} ", Role::Admin, None).unwrap();
        assert_eq!(admin.name, "さくら");
        let runner = team.add("さくら", Role::Runner, Some(20.0)).unwrap();
        assert_ne!(admin.id, runner.id);
        assert!(team.add("", Role::Viewer, None).is_err());
        assert_eq!(team.add("x", Role::Viewer, Some(-1.0)).unwrap_err(), ERR_BAD_AMOUNT);
        assert_eq!(team.add("x", Role::Viewer, Some(f64::NAN)).unwrap_err(), ERR_BAD_AMOUNT);

        // 管理できる人が、1人もいなくなる変更は、できない
        assert_eq!(team.remove(&admin.id).unwrap_err(), ERR_LAST_ADMIN);
        assert_eq!(team.update(&admin.id, MemberPatch { role: Some(Role::Runner), ..Default::default() }).unwrap_err(), ERR_LAST_ADMIN);

        // 権限と上限を変える。上限は、外せる
        let patch: MemberPatch = serde_json::from_value(json!({ "role": "approver", "limitUsd": null })).unwrap();
        let changed = team.update(&runner.id, patch).unwrap();
        assert_eq!((changed.role, changed.limit_usd), (Role::Approver, None));
        let patch: MemberPatch = serde_json::from_value(json!({ "name": "さくら2" })).unwrap();
        assert_eq!(team.update(&runner.id, patch).unwrap().role, Role::Approver);
        assert!(serde_json::from_value::<MemberPatch>(json!({ "id": "x" })).is_err());

        // 外したメンバーは、つなげないが、名前は残る。保存したものを、読み直せる
        team.remove(&runner.id).unwrap();
        assert!(team.active(&runner.id).is_none());
        assert_eq!(team.remove(&runner.id).unwrap_err(), ERR_NO_MEMBER);
        team.set_budget(Some(100.0)).unwrap();
        let again = Team::load(&dir).unwrap();
        assert_eq!(again.members().len(), 2);
        assert_eq!(again.budget(), Some(100.0));
        assert_eq!(again.first_admin().unwrap().id, admin.id);
        let snapshot = again.snapshot();
        assert_eq!(snapshot["members"][1]["active"], json!(false));
        assert_eq!(snapshot["members"][1]["name"], json!("さくら2"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_audit_log_only_grows_and_tampering_is_found() {
        let dir = temp("audit");
        let team = Team::load(&dir).unwrap();
        let member = team.add("さくら", Role::Admin, None).unwrap();
        team.audit.append(None, None, "server_start", json!({})).unwrap();
        team.audit.append(Some(&member), Some("dev1"), "send", json!({ "convId": "c1" })).unwrap();
        team.audit.append(Some(&member), Some("dev1"), "agent_integrate", json!({ "convId": "c1", "runId": "r1" })).unwrap();
        let (count, head) = team.audit.verify().unwrap();
        assert_eq!(count, 3);

        // 新しいものから並ぶ。続きは、番号で取る
        let list = team.audit.list(None, 2).unwrap();
        assert_eq!(list.iter().map(|r| r["seq"].as_u64().unwrap()).collect::<Vec<_>>(), vec![3, 2]);
        assert_eq!(team.audit.list(Some(2), 10).unwrap().len(), 1);
        assert_eq!(list[0]["who"]["name"], json!("さくら"));

        // 開き直しても、続きに足せる
        let again = Team::load(&dir).unwrap();
        again.audit.append(None, None, "server_start", json!({})).unwrap();
        let (count, head2) = again.audit.verify().unwrap();
        assert_eq!(count, 4);
        assert_ne!(head, head2);

        // 途中の行を書き換えると、分かる
        let path = dir.join("audit.log");
        let original = fs::read_to_string(&path).unwrap();
        fs::write(&path, original.replace("agent_integrate", "agent_keep")).unwrap();
        assert_eq!(again.audit.verify().unwrap_err(), format!("{ERR_AUDIT_BROKEN}: 3"));
        // 途中の行を消しても、分かる
        let without: Vec<&str> = original.lines().enumerate().filter(|(i, _)| *i != 1).map(|(_, l)| l).collect();
        fs::write(&path, without.join("\n") + "\n").unwrap();
        assert_eq!(again.audit.verify().unwrap_err(), format!("{ERR_AUDIT_BROKEN}: 2"));
        // 元に戻せば、合う
        fs::write(&path, &original).unwrap();
        assert_eq!(again.audit.verify().unwrap().0, 4);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_audit_detail_never_carries_text_plans_or_setting_values() {
        let command = json!({ "type": "send", "convId": "c1", "text": "秘密の相談", "attachments": [{ "id": "a" }], "origin": "screen1" });
        assert_eq!(command_detail(&command), json!({ "convId": "c1" }));
        let command = json!({ "type": "settings_update", "patch": { "defaultBudgetUsd": 5, "note": "x" } });
        let detail = command_detail(&command);
        assert_eq!(detail["fields"].as_array().unwrap().len(), 2);
        assert!(!detail.to_string().contains('5'));
        let command = json!({ "type": "plan_edit", "convId": "c1", "plan": { "tasks": [] } });
        assert_eq!(command_detail(&command), json!({ "convId": "c1" }));
        assert!(audited_command("agent_integrate") && audited_command("send") && !audited_command("seat_update") && !audited_command("hello"));
    }
}
