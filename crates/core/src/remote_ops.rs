//! つないできた画面（別の PC・スマホ）からの頼みごとのうち、デスクトップ版とサーバー版で、同じもの。
//!
//! ここにあるのは、見ること（作業場所、決まり、キーの状態、登録したエージェント）と、添付のやり取りだけ。
//! キーを読む・登録する、エージェントを登録する、作業場所の決まりを変える、任意の場所を作業場所にする、といった頼みごとは、無い。

use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};

use crate::host::Host;
use crate::{storage, workspace};

/// 画面から送ってくる添付の、文字にしたときの長さの上限（中身で約 20MB）
const MAX_UPLOAD_TEXT: usize = 28 * 1024 * 1024;

fn text(args: &Value, name: &str) -> Result<String, String> {
    args[name].as_str().map(str::to_string).ok_or_else(|| format!("bad_arguments: {name}"))
}

/// 会話の ID（ファイル名に使える文字だけ）
pub fn conv_id(args: &Value) -> Result<String, String> {
    let id = text(args, "convId")?;
    if storage::valid_id(&id) {
        Ok(id)
    } else {
        Err("invalid_id".into())
    }
}

/// 名前を、表示してよい形にする（制御文字を除き、長さを切る）
fn tidy(name: &str, max: usize) -> String {
    name.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(max).collect()
}

/// 頼みごとを受ける。ここで扱わない種類なら、None（呼び出す側が、自分のぶんを見るか、断る）
pub async fn handle(host: &Arc<Host>, op: &str, args: &Value) -> Option<Result<Value, String>> {
    Some(match op {
        "workspace_get" => conv_id(args).map(|conv| json!({ "workspace": host.workspace_get(&conv) })),
        "workspace_files" => files(host, args).await,
        "workspace_attach" => attach_from_workspace(host, args).await,
        "commands_get" => conv_id(args).map(|conv| serde_json::to_value(host.workspace_of(&conv).map(|p| host.commands_of(&p)).unwrap_or_default()).unwrap_or(Value::Null)),
        "attach_put" => attach_put(host, args).await,
        "attach_discard" => conv_id(args).and_then(|conv| workspace::discard_attachment(host.data_root(), &conv, &text(args, "id")?)).map(|_| Value::Null),
        // キーは、登録してあるかどうかと、末尾4文字だけ。つないできた画面からは、登録も削除もできない
        "key_status" => Ok(json!({ "available": false, "locked": host.vault.is_locked(), "authSupported": false, "requireAuth": false, "providers": host.vault.status() })),
        "agent_list" => Ok(serde_json::to_value(host.agent_list()).unwrap_or(Value::Null)),
        _ => return None,
    })
}

async fn files(host: &Arc<Host>, args: &Value) -> Result<Value, String> {
    let path = host.workspace_of(&conv_id(args)?).ok_or(workspace::ERR_NO_WORKSPACE)?;
    let files = tokio::task::spawn_blocking(move || workspace::list_files(&path)).await.map_err(|_| "list_failed".to_string())??;
    Ok(json!(files))
}

async fn attach_from_workspace(host: &Arc<Host>, args: &Value) -> Result<Value, String> {
    let conv = conv_id(args)?;
    let path = host.workspace_of(&conv).ok_or(workspace::ERR_NO_WORKSPACE)?;
    let paths: Vec<String> = serde_json::from_value(args["paths"].clone()).map_err(|_| "bad_arguments: paths".to_string())?;
    let root = host.data_root().to_path_buf();
    let result = tokio::task::spawn_blocking(move || workspace::attach_from_workspace(&root, &conv, &path, &paths[..paths.len().min(10)])).await.map_err(|_| "attach_failed".to_string())??;
    serde_json::to_value(result).map_err(|_| "attach_failed".to_string())
}

/// 画面で選んだファイルを、添付として受け取る。大きさ・種類・秘密が入りがちな名前は、ふだんの添付と同じ決まりで確かめる
async fn attach_put(host: &Arc<Host>, args: &Value) -> Result<Value, String> {
    let conv = conv_id(args)?;
    let name = tidy(&text(args, "name")?, 200);
    let data = text(args, "data")?;
    if data.len() > MAX_UPLOAD_TEXT {
        return Ok(json!({ "attached": [], "skipped": [{ "name": name, "reason": workspace::ERR_TOO_LARGE }] }));
    }
    let root = host.data_root().to_path_buf();
    tokio::task::spawn_blocking(move || {
        let stored = STANDARD.decode(data.as_bytes()).map_err(|_| workspace::ERR_UNSUPPORTED.to_string()).and_then(|bytes| workspace::store_attachment(&root, &conv, &name, &bytes));
        match stored {
            Ok(meta) => json!({ "attached": [meta], "skipped": [] }),
            Err(reason) => json!({ "attached": [], "skipped": [{ "name": name, "reason": reason }] }),
        }
    })
    .await
    .map_err(|_| "attach_failed".to_string())
}
