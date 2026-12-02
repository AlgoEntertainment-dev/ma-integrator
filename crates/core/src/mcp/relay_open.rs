//! 0.6.15：言葉で開く・止める・フォルダを開く・VS Code で開く を、中継の MCP の道具として、
//! 契約の CLI のチャットの席とエージェントに渡す（API キーのチャットの席には、アプリの道具として同じものを渡す）。
//! 0.6.16：「開く」は、Web のもの（アプリの別の窓）だけでなく、1つのファイル（画像・3D・PDF など。この PC の既定のアプリ）も開く。
//!
//! - 中継は、道具の名前と引数を受け取るだけ。開く・止めるのは、画面の側（コア）が行う
//!   （127.0.0.1 だけ・アプリの別の窓・初めての作業場所では同意を聞く・秘密の扱い・書き換わった台本の確かめ）
//! - 開けるのは、その会話の作業場所と、その会話の実行の成果だけ（会話は、許可に書いたものだけ。ほかの会話・場所は開かない）
//! - ファイルは、その中の相対パスだけ（場所の形は、ここでも、Rust の開く側でも確かめる）

use serde_json::{json, Value};

/// 道具の名前の頭（MCP のサーバーの番号と重ならない形）
pub const TOOL_PREFIX: &str = "app_open__";
/// 記録に使う、サーバーの名前
pub const SERVER_NAME: &str = "app-open";
/// 道具（open＝開く・stop＝止める・folder＝フォルダを開く・vscode＝VS Code で開く。
/// 0.6.17：terminal＝ターミナルを開く・rewind＝巻き戻す・unrewind＝戻すのをやめる）
pub const ACTIONS: [&str; 7] = ["open", "stop", "folder", "vscode", "terminal", "rewind", "unrewind"];
/// 選ぶものの書き方の長さの上限
const MAX_TARGET: usize = 120;

/// 開く・止めるを、画面の側（コア）に頼む窓口（デスクトップ版だけ。テストでは、偽物）
pub trait OpenBackend: Send + Sync {
    /// 返すのは、AI に返す文と、エラーか
    fn call(&self, conv_id: &str, action: &str, target: Option<&str>, file: Option<&str>) -> (String, bool);
}

/// その呼び出しに出す許可（どの会話の作業場所と成果か）
#[derive(Debug, Clone, PartialEq)]
pub struct OpenGrant {
    pub conv_id: String,
}

/// 道具の名前から、open・stop・folder・vscode
pub fn action_of(name: &str) -> Option<&'static str> {
    let rest = name.strip_prefix(TOOL_PREFIX)?;
    ACTIONS.iter().find(|a| **a == rest).copied()
}

/// 選ぶもの（「workspace」か、候補の一覧に出た名前）。英数字と - _ : だけ。無ければ None
pub fn target_of(arguments: &Value) -> Result<Option<String>, String> {
    match arguments.get("target") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.trim().is_empty() => Ok(None),
        Some(Value::String(s)) => {
            let s = s.trim();
            if s.len() <= MAX_TARGET && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')) {
                Ok(Some(s.to_string()))
            } else {
                Err("Refused: `target` must be \"workspace\" or a name from the list of choices.".into())
            }
        }
        Some(_) => Err("Refused: `target` must be a string.".into()),
    }
}

/// 開くファイル（場所の中の相対パス。「?」は、候補の一覧を返す）。形だけを確かめる（中にあるか・種類は、開く側で確かめる）
pub fn file_of(arguments: &Value) -> Result<Option<String>, String> {
    match arguments.get("file") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.trim().is_empty() => Ok(None),
        Some(Value::String(s)) if s.trim() == "?" => Ok(Some("?".into())),
        Some(Value::String(s)) => match crate::open_file::check_rel(s) {
            Ok(_) => Ok(Some(s.trim().to_string())),
            Err(_) => Err("Refused: `file` must be a relative path inside the folder (no `..`, no drive or absolute path), or \"?\" for the list.".into()),
        },
        Some(_) => Err("Refused: `file` must be a string.".into()),
    }
}

/// 見せる道具の定義
pub fn tool_defs() -> Vec<Value> {
    let target = json!({
        "type": "string",
        "description": "Optional. \"workspace\" for the conversation's workspace, or a name from the list of choices that a previous call returned. Leave it out to let the app choose; if it cannot, it returns the choices so you can ask the person."
    });
    let file = json!({
        "type": "string",
        "description": "Optional. To open one file (an image, a 3D model such as .glb, a PDF, a video, Markdown...), its path relative to the folder, for example \"assets/chest.glb\". Use \"?\" to get the list of files that can be opened. Leave it out to let the app decide."
    });
    let common = "Only the workspace of this conversation and the results of its runs can be opened. Use this only when the person asks (for example \"open it\", \"show me what you made\", \"open the image\").";
    let only_target = json!({ "type": "object", "properties": { "target": target }, "additionalProperties": false });
    vec![
        json!({
            "name": format!("{TOOL_PREFIX}open"),
            "title": concat!(env!("MAIC_DISPLAY_NAME"), ": open"),
            "description": format!("Open what was made. A web page or web app is started on this PC only (127.0.0.1) and shown in a separate app window (if it is already running, it is shown again; the first time for a workspace, the person must allow it on the screen and the result says so). One file (image, 3D model, PDF, video, Markdown...) is opened in the default app of this PC. If the app cannot decide, it returns the choices (including opening the folder) so you can ask the person. {common}"),
            "inputSchema": { "type": "object", "properties": { "target": target, "file": file }, "additionalProperties": false },
        }),
        json!({
            "name": format!("{TOOL_PREFIX}stop"),
            "title": concat!(env!("MAIC_DISPLAY_NAME"), ": stop"),
            "description": format!("Stop the web page or app that \"open\" started (and close its window). Use it when the person says \"stop\" or \"close it\". {common}"),
            "inputSchema": only_target,
        }),
        json!({
            "name": format!("{TOOL_PREFIX}folder"),
            "title": concat!(env!("MAIC_DISPLAY_NAME"), ": open the folder"),
            "description": format!("Open the folder in the file explorer of this PC. {common}"),
            "inputSchema": only_target,
        }),
        json!({
            "name": format!("{TOOL_PREFIX}vscode"),
            "title": concat!(env!("MAIC_DISPLAY_NAME"), ": open in VS Code"),
            "description": format!("Open the folder in VS Code (the official app installed on this PC), the same as the \"Open in\" button. {common}"),
            "inputSchema": only_target,
        }),
        json!({
            "name": format!("{TOOL_PREFIX}terminal"),
            "title": concat!(env!("MAIC_DISPLAY_NAME"), ": open a terminal"),
            "description": format!("Open a terminal tab for the person inside this app, in the workspace or in a work copy (a work copy gets its own ports). The terminal is for the person: you never see its output unless the person pastes it into the conversation. {common}"),
            "inputSchema": only_target,
        }),
        json!({
            "name": format!("{TOOL_PREFIX}rewind"),
            "title": concat!(env!("MAIC_DISPLAY_NAME"), ": rewind"),
            "description": "Rewind the conversation when the person asks (\"go back to where we were\", \"undo that\"). The person's earlier request and everything after it are folded as \"rewound\" (not deleted), and the files of the work copies go back to that point. target: how many of the person's earlier requests to go back, as a number like \"1\" (default) or \"2\". Use this only when the person asks.",
            "inputSchema": { "type": "object", "properties": { "target": { "type": "string", "description": "Optional. How many earlier requests to go back (default \"1\")." } }, "additionalProperties": false },
        }),
        json!({
            "name": format!("{TOOL_PREFIX}unrewind"),
            "title": concat!(env!("MAIC_DISPLAY_NAME"), ": stop rewinding"),
            "description": "Undo the latest rewind (\"stop rewinding\", \"put it back\"): unfold the folded messages and put the files back. Use this only when the person asks.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_names_and_targets() {
        assert_eq!(action_of("app_open__open"), Some("open"));
        assert_eq!(action_of("app_open__play"), None);
        assert_eq!(action_of("app_open__vscode"), Some("vscode"));
        assert_eq!(action_of("app_open__rm"), None);
        assert_eq!(action_of("play"), None);
        assert_eq!(tool_defs().len(), 7);
        assert_eq!(action_of("app_open__rewind"), Some("rewind"));
        assert_eq!(action_of("app_open__terminal"), Some("terminal"));
        assert_eq!(target_of(&json!({})).unwrap(), None);
        assert_eq!(target_of(&json!({ "target": " " })).unwrap(), None);
        assert_eq!(target_of(&json!({ "target": "workspace" })).unwrap().as_deref(), Some("workspace"));
        assert_eq!(target_of(&json!({ "target": "run-1:t1" })).unwrap().as_deref(), Some("run-1:t1"));
        // 場所やコマンドのような書き方は、断る
        assert!(target_of(&json!({ "target": "C:\\Users" })).is_err());
        assert!(target_of(&json!({ "target": "../x" })).is_err());
        assert!(target_of(&json!({ "target": 3 })).is_err());
        // 0.6.16：ファイルは、中の相対パスだけ
        assert_eq!(file_of(&json!({})).unwrap(), None);
        assert_eq!(file_of(&json!({ "file": "?" })).unwrap().as_deref(), Some("?"));
        assert_eq!(file_of(&json!({ "file": "assets/chest.glb" })).unwrap().as_deref(), Some("assets/chest.glb"));
        for bad in [json!("../x.png"), json!("C:/x.png"), json!("/x.png"), json!(3)] {
            assert!(file_of(&json!({ "file": bad })).is_err(), "{bad}");
        }
    }
}
