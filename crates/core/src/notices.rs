//! スマホへの通知を、いつ出すかを決める。エンジンが出すイベントを見て、実行の状態が変わったときに、知らせの種類を返す。
//!
//! 知らせるのは、種類だけ：作業の終わり（done）・承認待ち（approval）・予算超過（budget）・
//! 止めずに確かめてほしいこと（watch。0.6.14：上限を無制限にした実行で、同じ条件の不合格が続いた・費用が大きく増えた）。
//! 0.6.16：作ったものを開く準備ができた（play）は、もう知らせない（実行が終わっても自動では開かず、開くのは人がチャットで頼んだときだけのため）。
//! **会話の中身（題名・発言・計画・差分）は、通知に入れない。** 文面は、中継のサーバーが、種類から決まった文を作る。

use std::collections::HashMap;

use serde_json::Value;

/// 実行の状態の変化を、見張る
#[derive(Default)]
pub struct NoticeWatcher {
    /// 実行の ID → 前に見た状態
    seen: HashMap<String, String>,
    /// 実行の ID → もう見た「確かめてほしいこと」（watch）の数（0.6.14）
    watches: HashMap<String, usize>,
}

/// その実行の「確かめてほしいこと」の数（中身は見ない。数だけ）
fn watch_count(run: &Value) -> usize {
    run["watch"].as_array().map_or(0, Vec::len)
}

/// その状態になったら、どの種類の知らせを出すか
fn kind_of(status: &str) -> Option<&'static str> {
    match status {
        // looking：実行は動いているが、「終わったら止めて見る」作業が、人を待っている
        "awaiting_approval" | "awaiting_decision" | "looking" => Some("approval"),
        "completed" | "failed" => Some("done"),
        "budget_exceeded" => Some("budget"),
        // 自分で止めたとき（stopped）と、中断（interrupted）は、知らせない
        _ => None,
    }
}

/// 実行の状態。動いている実行で、止めて見る作業が人を待っていれば looking（作業の中身は見ない。印だけ）
fn state_of(run: &Value) -> Option<&str> {
    let status = run["status"].as_str()?;
    let looking = status == "running" && run["board"].as_array().is_some_and(|b| b.iter().any(|s| s["checkpoint"] == "waiting"));
    Some(if looking { "looking" } else { status })
}

impl NoticeWatcher {
    /// イベントを1つ見る。知らせを出すなら、その種類を返す。
    /// 知らせるのは、動いていた実行の状態が変わったときだけ（起動したときに、前から終わっていた実行は、知らせない）
    pub fn observe(&mut self, event: &Value) -> Option<&'static str> {
        match event["type"].as_str() {
            Some("snapshot") => {
                // 全体を受け取った：いまの状態を、覚えるだけ
                for conversation in event["state"]["conversations"].as_array().into_iter().flatten() {
                    self.remember(conversation);
                }
                None
            }
            Some("conversation") => self.changed(&event["conversation"]),
            Some("conversation_removed") => None,
            _ => None,
        }
    }

    fn remember(&mut self, conversation: &Value) {
        for run in conversation["runs"].as_array().into_iter().flatten() {
            if let (Some(id), Some(status)) = (run["id"].as_str(), state_of(run)) {
                self.seen.insert(id.to_string(), status.to_string());
                self.watches.insert(id.to_string(), watch_count(run));
            }
        }
    }

    fn changed(&mut self, conversation: &Value) -> Option<&'static str> {
        let mut notice = None;
        for run in conversation["runs"].as_array().into_iter().flatten() {
            let (Some(id), Some(status)) = (run["id"].as_str(), state_of(run)) else { continue };
            let before = self.seen.insert(id.to_string(), status.to_string());
            // 初めて見た実行は、動いているか、待ちに入ったものだけを対象にする
            let was_active = match before.as_deref() {
                Some(previous) => previous != status && matches!(previous, "running" | "awaiting_approval" | "awaiting_decision" | "looking"),
                None => matches!(status, "awaiting_approval" | "awaiting_decision" | "looking"),
            };
            if was_active {
                notice = kind_of(status).or(notice);
            }
            // 確かめてほしいことが増えた（動いている実行だけ。前から見ていた数より多いとき）
            let count = watch_count(run);
            let before_count = self.watches.insert(id.to_string(), count).unwrap_or(0);
            if count > before_count && status == "running" {
                notice = notice.or(Some("watch"));
            }
        }
        // 覚えておく数が増えすぎないように、古いものを捨てる
        if self.seen.len() > 5000 || self.watches.len() > 5000 {
            self.seen.clear();
            self.watches.clear();
            self.remember(conversation);
        }
        notice
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn conversation(runs: Value) -> Value {
        json!({ "type": "conversation", "conversation": { "id": "c1", "title": "ひみつの題名", "runs": runs } })
    }

    #[test]
    fn a_notice_is_only_a_kind_and_only_when_a_live_run_changes_state() {
        let mut watcher = NoticeWatcher::default();
        // 起動したとき：前から終わっていた実行は、知らせない
        assert_eq!(watcher.observe(&json!({ "type": "snapshot", "state": { "conversations": [{ "id": "c0", "runs": [{ "id": "old", "status": "completed" }] }] } })), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "old", "status": "completed" }]))), None);
        // 動き始めた → 承認待ち → 動いている → 終わった
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r1", "status": "running" }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r1", "status": "awaiting_approval" }]))), Some("approval"));
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r1", "status": "awaiting_approval" }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r1", "status": "running" }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r1", "status": "completed" }]))), Some("done"));
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r1", "status": "completed" }]))), None);
        // 予算超過・失敗・確認できなかった作業の判断待ち
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r2", "status": "running" }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r2", "status": "budget_exceeded" }]))), Some("budget"));
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r3", "status": "awaiting_decision" }]))), Some("approval"));
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r3", "status": "failed" }]))), Some("done"));
        // 自分で止めたときは、知らせない。文章の断片などの、ほかのイベントでも、知らせない
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r4", "status": "running" }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r4", "status": "stopped" }]))), None);
        assert_eq!(watcher.observe(&json!({ "type": "entry_delta", "text": "あ" })), None);
        // 動いている実行で、止めて見る作業が人を待ったら、知らせる（続けたら、知らせない）
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r5", "status": "running", "board": [{ "taskId": "t1", "checkpoint": null }] }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r5", "status": "running", "board": [{ "taskId": "t1", "checkpoint": "waiting" }] }]))), Some("approval"));
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r5", "status": "running", "board": [{ "taskId": "t1", "checkpoint": "waiting" }] }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r5", "status": "running", "board": [{ "taskId": "t1", "checkpoint": "passed" }] }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "r5", "status": "completed" }]))), Some("done"));
        // 0.6.16：作ったものが動き始めても、知らせない（開くのは、人がチャットで頼んだときだけ）
        let play = |status: &str| conversation(json!([{ "id": "r5", "status": "completed", "play": { "integ": { "id": "p1", "status": status, "url": "http://127.0.0.1:1/" } } }]));
        // 0.6.14：動いている実行で、確かめてほしいことが増えたら、知らせる（同じ数なら、知らせない）
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "w1", "status": "running", "watch": [] }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "w1", "status": "running", "watch": [{ "kind": "cost" }] }]))), Some("watch"));
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "w1", "status": "running", "watch": [{ "kind": "cost", "noticed": true }] }]))), None);
        assert_eq!(watcher.observe(&conversation(json!([{ "id": "w1", "status": "running", "watch": [{ "kind": "cost" }, { "kind": "repeat_fail" }] }]))), Some("watch"));
        assert_eq!(watcher.observe(&play("starting")), None);
        assert_eq!(watcher.observe(&play("running")), None);
        assert_eq!(watcher.observe(&play("running")), None);
        assert_eq!(watcher.observe(&play("stopped")), None);
        // 起動したときに、もう動いていたものは、知らせない
        let mut fresh = NoticeWatcher::default();
        fresh.observe(
            &json!({ "type": "snapshot", "state": { "conversations": [{ "id": "c1", "runs": [{ "id": "r5", "status": "completed", "play": { "integ": { "id": "p1", "status": "running" } } }] }] } }),
        );
        assert_eq!(fresh.observe(&play("running")), None);
    }
}
