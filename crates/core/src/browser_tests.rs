//! 0.6.0（B）内蔵ブラウザの決まり（偽物の窓で確かめる）

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::browser::*;

/// 偽物の窓：タブごとの場所と、ページの部品（ref → 様子）。人が触ったかを、外から決められる
#[derive(Default)]
struct FakeDriver {
    /// 0.6.5：動かしたスクリプトの頭（maic:… の印）
    evals: Mutex<Vec<String>>,
    urls: Mutex<HashMap<String, String>>,
    elements: Mutex<HashMap<String, Value>>,
    touched: Mutex<bool>,
    clicked: Mutex<Vec<String>>,
    typed: Mutex<Vec<(String, String)>>,
    closed: Mutex<Vec<String>>,
    /// 押したら、この場所へ動く（リンク・転送のまね）
    jump: Mutex<Option<String>>,
    /// 0.6.3：呼んだ CDP の命令（名前・中身）と、「待つ」で探すものがあるか
    devtools: Mutex<Vec<(String, String)>>,
    found: Mutex<bool>,
    /// 0.6.4（B1）：押したあとに、ページが HTML のドラッグを始めたことにする（Input.dragIntercepted の中身）
    drag_data: Mutex<Option<String>>,
    /// 0.6.4（B6）：ref → ページの画像の様子（save_image が読むもの）と、URL → ページが読み込んだ中身（Page.getResourceContent の答え）
    images: Mutex<HashMap<String, Value>>,
    resources: Mutex<HashMap<String, Value>>,
    /// 0.6.13（A）：read の答えを差し替える（長いページのまね）
    read_page: Mutex<Option<Value>>,
}

impl BrowserDriver for FakeDriver {
    fn ensure_tab(&self, tab: &str, _title: &str) -> Result<(), String> {
        self.urls.lock().unwrap().entry(tab.to_string()).or_default();
        Ok(())
    }
    fn navigate(&self, tab: &str, url: &str) -> Result<(), String> {
        self.urls.lock().unwrap().insert(tab.to_string(), url.to_string());
        Ok(())
    }
    fn eval(&self, tab: &str, script: &str) -> Result<String, String> {
        self.evals.lock().unwrap().push(script.chars().take(40).collect());
        let url = self.urls.lock().unwrap().get(tab).cloned().unwrap_or_default();
        let arg = |n: usize| -> String {
            let inner = script.rsplit_once(")(").map(|(_, a)| a.trim_end_matches(')')).unwrap_or_default();
            let parts: Vec<Value> = serde_json::from_str(&format!("[{inner}]")).unwrap_or_default();
            parts.get(n).and_then(Value::as_str).unwrap_or_default().to_string()
        };
        let v = if script.starts_with("/*maic:state*/") {
            json!({ "url": url, "title": "テスト", "ready": "complete" })
        } else if script.starts_with("/*maic:touch*/") {
            json!({ "touched": *self.touched.lock().unwrap(), "url": url })
        } else if script.starts_with("/*maic:clear*/") {
            *self.touched.lock().unwrap() = false;
            json!({ "url": url })
        } else if let Some(page) = self.read_page.lock().unwrap().clone().filter(|_| script.starts_with("/*maic:read*/")) {
            page
        } else if script.starts_with("/*maic:read*/") {
            json!({ "url": url, "title": "テスト", "text": "ようこそ token=sk-abcdefghijklmnopqrstuvwxyz0123", "elements": [{ "ref": "e1", "kind": "button", "name": "検索", "value": "" }] })
        } else if script.starts_with("/*maic:describe*/") {
            self.elements.lock().unwrap().get(&arg(0)).cloned().unwrap_or(json!({ "found": false }))
        } else if script.starts_with("/*maic:click*/") {
            self.clicked.lock().unwrap().push(arg(0));
            if let Some(to) = self.jump.lock().unwrap().take() {
                self.urls.lock().unwrap().insert(tab.to_string(), to);
            }
            json!({ "ok": true })
        } else if script.starts_with("/*maic:type*/") {
            self.typed.lock().unwrap().push((arg(0), arg(1)));
            json!({ "ok": true })
        } else if script.starts_with("/*maic:console*/") {
            json!(["error: boom"])
        } else if script.starts_with("/*maic:filetarget*/") {
            json!({ "found": true, "mode": "input", "ref": "e1", "multiple": false })
        } else if script.starts_with("/*maic:viewport*/") {
            json!({ "w": 1280, "h": 800, "title": "生成の画面", "url": url })
        } else if script.starts_with("/*maic:rect*/") && arg(0) == "e9" {
            json!({ "found": true, "left": 300, "top": 200, "width": 100, "height": 40 })
        } else if script.starts_with("/*maic:rect*/") {
            json!({ "found": true, "left": 10, "top": 20, "width": 100, "height": 50 })
        } else if script.starts_with("/*maic:waitfor*/") {
            json!({ "found": *self.found.lock().unwrap() })
        } else if script.starts_with("/*maic:image*/") {
            self.images.lock().unwrap().get(&arg(0)).cloned().unwrap_or(json!({ "found": false }))
        } else if script.starts_with("/*maic:draw*/") {
            json!({ "ok": false, "tainted": true })
        } else {
            json!(null)
        };
        Ok(v.to_string())
    }
    fn devtools(&self, _tab: &str, method: &str, params: &str) -> Result<String, String> {
        self.devtools.lock().unwrap().push((method.to_string(), params.to_string()));
        if method == "Page.getFrameTree" {
            return Ok(json!({ "frameTree": { "frame": { "id": "F1" } } }).to_string());
        }
        if method == "Page.getResourceContent" {
            let url = serde_json::from_str::<Value>(params).ok().and_then(|v| v["url"].as_str().map(str::to_string)).unwrap_or_default();
            return self.resources.lock().unwrap().get(&url).map(Value::to_string).ok_or_else(|| "No resource with given URL found".to_string());
        }
        Ok(if method == "Runtime.evaluate" { json!({ "result": { "objectId": "o1" } }) } else { json!({}) }.to_string())
    }
    fn devtools_event(&self, _tab: &str, _event: &str) -> Option<String> {
        let pressed = self.devtools.lock().unwrap().iter().any(|(m, p)| m == "Input.dispatchMouseEvent" && p.contains("mousePressed"));
        if pressed {
            self.drag_data.lock().unwrap().take()
        } else {
            None
        }
    }
    fn screenshot(&self, _tab: &str) -> Result<Vec<u8>, String> {
        // 0.6.6：いつ写したかを、CDP の命令の並びに印で残す（押したまま写すの確かめ）
        self.devtools.lock().unwrap().push(("screenshot".into(), String::new()));
        Ok(vec![0x89, b'P', b'N', b'G'])
    }
    fn close_tab(&self, tab: &str) {
        self.closed.lock().unwrap().push(tab.to_string());
    }
}

fn hub() -> (Arc<BrowserHub>, Arc<FakeDriver>) {
    let hub = BrowserHub::new(None);
    let driver = Arc::new(FakeDriver::default());
    hub.set_driver(driver.clone());
    hub.set_enabled(true);
    (hub, driver)
}

fn grant(reach: BrowserReach) -> BrowserGrant {
    BrowserGrant { reach, shots: PathBuf::from("."), label: "t1-browser".into(), origin: None, sites: None, files: None, hold: std::time::Duration::from_secs(600) }
}

fn text(out: &CallOutcome) -> String {
    out.content.iter().filter_map(|c| c.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
}

#[test]
fn only_pages_on_this_pc_unless_the_task_allows_outside_sites() {
    let (hub, _) = hub();
    let local = grant(BrowserReach::Local);
    let out = hub.call("r1", "t1", &local, "open", &json!({ "url": "https://example.com/" }));
    assert_eq!(out.refused, Some("outside_site"));
    let out = hub.call("r1", "t1", &local, "open", &json!({ "url": "http://127.0.0.1:5174/" }));
    assert!(!out.is_error, "{}", text(&out));
    assert_eq!(out.host.as_deref(), Some("127.0.0.1:5174"));
    assert_eq!(hub.call("r1", "t1", &local, "open", &json!({ "url": "file:///C:/secret.txt" })).refused, Some("bad_url"));
    let out = hub.call("r1", "t2", &grant(BrowserReach::External), "open", &json!({ "url": "https://example.com/a?x=1" }));
    assert!(!out.is_error);
    // 動かして確かめる：その実行で動かしたものだけ
    let check = BrowserGrant { origin: Some("http://127.0.0.1:5173".into()), ..grant(BrowserReach::Local) };
    assert_eq!(hub.call("r1", "t3", &check, "open", &json!({ "url": "http://127.0.0.1:9999/" })).refused, Some("outside_site"));
    assert!(!hub.call("r1", "t3", &check, "open", &json!({ "url": "http://127.0.0.1:5173/game" })).is_error);
    // 使えるようにしていなければ、何もさせない
    hub.set_enabled(false);
    assert_eq!(hub.call("r1", "t1", &local, "read", &json!({})).refused, Some("browser_off"));
}

#[test]
fn the_same_site_is_not_used_by_two_tasks_at_once_and_each_task_has_its_own_tab() {
    let (hub, _) = hub();
    let g = grant(BrowserReach::External);
    assert!(!hub.call("r1", "a", &g, "open", &json!({ "url": "https://shop.example/" })).is_error);
    assert_eq!(hub.call("r1", "b", &g, "open", &json!({ "url": "https://shop.example/item" })).refused, Some("busy_site"));
    assert!(!hub.call("r1", "b", &g, "open", &json!({ "url": "https://docs.example/" })).is_error);
    let tabs = hub.tabs();
    assert_eq!(tabs.iter().map(|t| t.tab.as_str()).collect::<Vec<_>>(), vec!["ai-r1-a", "ai-r1-b"]);
    // 作業が終わってタブを閉じたら、ほかの作業が使える
    hub.close_task("r1", "a");
    assert!(!hub.call("r1", "b", &g, "open", &json!({ "url": "https://shop.example/" })).is_error);
}

#[test]
fn ai_never_pays_sends_deletes_logs_in_or_types_passwords() {
    let (hub, driver) = hub();
    let g = grant(BrowserReach::Local);
    hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:8080/" }));
    let el = |text: &str, extra: Value| {
        let mut v = json!({ "found": true, "tag": "button", "type": "", "text": text });
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        v
    };
    {
        let mut els = driver.elements.lock().unwrap();
        els.insert("e1".into(), el("検索", json!({ "submits": true })));
        els.insert("e2".into(), el("送信する", json!({ "submits": true })));
        els.insert("e3".into(), el("購入手続きへ", json!({})));
        els.insert("e4".into(), el("このメモを削除", json!({})));
        els.insert("e5".into(), el("ログイン", json!({ "submits": true, "formHasPassword": true })));
        els.insert("e6".into(), json!({ "found": true, "tag": "input", "type": "password", "isPassword": true, "name": "pw" }));
        els.insert("e7".into(), json!({ "found": true, "tag": "input", "type": "text", "autocomplete": "cc-number" }));
        els.insert("e8".into(), json!({ "found": true, "tag": "input", "type": "text", "name": "q" }));
    }
    assert!(!hub.call("r1", "t1", &g, "click", &json!({ "ref": "e1" })).is_error);
    assert_eq!(hub.call("r1", "t1", &g, "click", &json!({ "ref": "e2" })).refused, Some("send"));
    assert_eq!(hub.call("r1", "t1", &g, "click", &json!({ "ref": "e3" })).refused, Some("payment"));
    assert_eq!(hub.call("r1", "t1", &g, "click", &json!({ "ref": "e4" })).refused, Some("delete"));
    assert_eq!(hub.call("r1", "t1", &g, "click", &json!({ "ref": "e5" })).refused, Some("login"));
    assert_eq!(hub.call("r1", "t1", &g, "type", &json!({ "ref": "e6", "text": "hunter2" })).refused, Some("password"));
    assert_eq!(hub.call("r1", "t1", &g, "type", &json!({ "ref": "e7", "text": "4242" })).refused, Some("payment"));
    assert!(!hub.call("r1", "t1", &g, "type", &json!({ "ref": "e8", "text": "ねこ" })).is_error);
    assert!(hub.call("r1", "t1", &g, "click", &json!({ "ref": "x\"]" })).is_error);
    assert_eq!(*driver.clicked.lock().unwrap(), vec!["e1".to_string()]);
    assert_eq!(*driver.typed.lock().unwrap(), vec![("e8".to_string(), "ねこ".to_string())]);
}

#[test]
fn when_the_person_touches_the_ai_tab_the_ai_stops_and_waits_until_handed_back() {
    let (hub, driver) = hub();
    let g = grant(BrowserReach::Local);
    hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:8080/" }));
    *driver.touched.lock().unwrap() = true;
    let out = hub.call("r1", "t1", &g, "read", &json!({}));
    assert_eq!(out.refused, Some("paused"));
    assert!(hub.tabs()[0].paused);
    // 待っているあいだは、何もさせない
    *driver.touched.lock().unwrap() = false;
    assert_eq!(hub.call("r1", "t1", &g, "read", &json!({})).refused, Some("paused"));
    // 人が、別の場所へ動かしたのも、触ったことにする
    assert!(hub.resume_tab("ai-r1-t1"));
    assert!(!hub.call("r1", "t1", &g, "read", &json!({})).is_error);
    driver.urls.lock().unwrap().insert("ai-r1-t1".into(), "http://127.0.0.1:8080/other".into());
    assert_eq!(hub.call("r1", "t1", &g, "read", &json!({})).refused, Some("paused"));
    // 0.6.13：AI が押したあと、ページが遅れて動いた（触られていない）のは、人が動かしたことにしない
    hub.resume_tab("ai-r1-t1");
    driver.elements.lock().unwrap().insert("e9".into(), json!({ "found": true, "tag": "a", "text": "詳しく" }));
    assert!(!hub.call("r1", "t1", &g, "click", &json!({ "ref": "e9" })).is_error);
    driver.urls.lock().unwrap().insert("ai-r1-t1".into(), "http://127.0.0.1:8080/detail".into());
    assert!(!hub.call("r1", "t1", &g, "read", &json!({})).is_error);
    assert!(!hub.tabs()[0].paused);
    // 押したあとでも、人が触ったなら、止まる
    *driver.touched.lock().unwrap() = true;
    assert_eq!(hub.call("r1", "t1", &g, "read", &json!({})).refused, Some("paused"));
    // 止めたら、その作業では、もう使わせない
    hub.resume_tab("ai-r1-t1");
    assert!(hub.stop_tab("ai-r1-t1"));
    assert_eq!(hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:8080/" })).refused, Some("stopped"));
    // 人のタブは、止める・戻すの対象ではない
    assert!(!hub.stop_tab("human-1"));
}

#[test]
fn reading_hides_secrets_and_sites_the_person_used_are_marked() {
    let dir = crate::testdir::TestDir::new("maic-browser", "sites");
    let hub = BrowserHub::new(Some(dir.path().to_path_buf()));
    let driver = Arc::new(FakeDriver::default());
    hub.set_driver(driver.clone());
    hub.set_enabled(true);
    let tab = hub.open_human("http://localhost:3000/login").unwrap();
    assert_eq!(hub.tabs()[0].owner, Owner::Human);
    hub.navigated(&tab, "http://localhost:3000/home");
    assert_eq!(hub.human_sites(), vec!["localhost".to_string()]);
    // 開き直しても、覚えている
    let again = BrowserHub::new(Some(dir.path().to_path_buf()));
    assert_eq!(again.human_sites(), vec!["localhost".to_string()]);
    let g = grant(BrowserReach::Local);
    let out = hub.call("r1", "t1", &g, "open", &json!({ "url": "http://localhost:3000/home" }));
    assert!(out.logged_in);
    assert!(text(&out).contains("may be logged in"));
    let read = text(&hub.call("r1", "t1", &g, "read", &json!({})));
    assert!(read.contains("[e1] button 検索"));
    assert!(!read.contains("sk-abcdefghijklmnopqrstuvwxyz0123"));
    assert!(text(&hub.call("r1", "t1", &g, "console", &json!({}))).contains("error: boom"));
    assert_eq!(hub.call("r1", "t1", &g, "screenshot", &json!({})).content[0]["type"], "image");
    hub.forget_human_sites();
    assert!(hub.human_sites().is_empty());
    hub.close_run("r1");
    assert!(driver.closed.lock().unwrap().contains(&"ai-r1-t1".to_string()));
}

#[test]
fn hosts_and_short_urls() {
    assert_eq!(host_of("https://User:pw@Example.COM:8443/a?b").as_deref(), Some("example.com"));
    assert_eq!(host_of("http://[::1]:3000/").as_deref(), Some("[::1]"));
    assert_eq!(host_of("ftp://x"), None);
    assert_eq!(site_of("http://127.0.0.1:5173/a").as_deref(), Some("127.0.0.1:5173"));
    assert_eq!(site_of("https://Shop.example:8443/").as_deref(), Some("shop.example"));
    assert_eq!(short_url("https://a.example/p?token=abc#x"), "https://a.example/p");
    assert_eq!(ai_tab("run/1", "t 1"), "ai-run1-t1");
}

#[test]
fn a_click_that_leaves_the_allowed_pages_is_turned_back() {
    let (hub, driver) = hub();
    let local = grant(BrowserReach::Local);
    driver.elements.lock().unwrap().insert("e1".into(), json!({ "found": true, "tag": "a", "text": "くわしく", "href": "https://example.com/" }));
    assert!(!hub.call("r1", "t1", &local, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    *driver.jump.lock().unwrap() = Some("https://example.com/".into());
    let out = hub.call("r1", "t1", &local, "click", &json!({ "ref": "e1" }));
    assert_eq!(out.refused, Some("outside_site"), "{}", text(&out));
    assert_eq!(driver.urls.lock().unwrap().get(&ai_tab("r1", "t1")).map(String::as_str), Some("about:blank"));
    // 窓は、読み込む前に聞く：AI のタブは、許した場所だけ。人のタブは、止めない
    assert!(!hub.navigation_allowed(&ai_tab("r1", "t1"), "https://example.com/"));
    assert!(hub.navigation_allowed(&ai_tab("r1", "t1"), "http://127.0.0.1:5174/next"));
    assert!(hub.navigation_allowed("human-9", "https://example.com/"));
    // 白紙に戻したのは AI の側なので、人が触ったことにはしない。続けて、許した場所は開ける
    assert!(!hub.call("r1", "t1", &local, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
}

// ---- 0.6.3：上げる・落とす・引く・待つ・人の答えを待つ ----

fn work_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("maic-063-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    dir
}

fn file_grant(dir: &std::path::Path, hold: std::time::Duration) -> BrowserGrant {
    BrowserGrant { sites: Some(vec!["shop.example".into()]), files: Some(BrowserFiles { workdir: dir.to_path_buf(), log: Some(dir.join("downloads.jsonl")) }), hold, ..grant(BrowserReach::External) }
}

#[test]
fn upload_takes_only_files_in_the_working_copy_and_the_bar_shows_them_once() {
    let (hub, driver) = hub();
    let dir = work_dir("upload");
    std::fs::write(dir.join("assets").join("robot.png"), [0x89, b'P', b'N', b'G', 0, 0]).unwrap();
    std::fs::write(dir.join("assets").join("run.ps1"), "echo hi").unwrap();
    let g = file_grant(&dir, SHORT_HOLD);
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "https://shop.example/" })).is_error);
    // 作業用のコピーの外・上に出る・秘密・動かせるファイルは断る
    let up = |file: &str| hub.call("r1", "t1", &g, "upload", &json!({ "ref": "e1", "files": [file] }));
    assert_eq!(up("C:\\Windows\\win.ini").refused, Some("outside_files"));
    assert_eq!(up("../outside.txt").refused, Some("outside_files"));
    assert_eq!(up("assets/none.png").refused, Some("missing_file"));
    assert_eq!(up("assets/run.ps1").refused, Some("executable"));
    assert!(driver.devtools.lock().unwrap().is_empty(), "断ったときは、ページに何も入れない");
    // 作業用のコピーの中なら、ファイルの欄に入れる（公式の DOM.setFileInputFiles）
    let out = up("assets/robot.png");
    assert!(!out.is_error, "{}", text(&out));
    let calls = driver.devtools.lock().unwrap().clone();
    let set = calls.iter().find(|(m, _)| m == "DOM.setFileInputFiles").expect("setFileInputFiles");
    assert!(set.1.contains("robot.png") && set.1.contains("\"objectId\":\"o1\""), "{}", set.1);
    // 上げる送信の帯には、名前と大きさが出る。出したら控えを消す（あとの送信には出さない）
    let tab = ai_tab("r1", "t1");
    let ask = hub.ask_send(&tab, "r1", "t1", "shop.example", "POST", "https://shop.example/upload", "upload", "").unwrap();
    let p = hub.pending_sends().into_iter().find(|p| p.id == ask).unwrap();
    assert_eq!(p.files.iter().map(|f| (f.name.as_str(), f.size)).collect::<Vec<_>>(), vec![("robot.png", 6)]);
    assert!(p.summary.contains("robot.png（6 B）"), "{}", p.summary);
    let next = hub.ask_send(&tab, "r1", "t1", "shop.example", "POST", "https://shop.example/generate", "fetch", "id=1").unwrap();
    assert!(hub.pending_sends().into_iter().find(|p| p.id == next).unwrap().files.is_empty());
    // ファイルを置けない作業（WSL など）では、上げられない
    let none = BrowserGrant { files: None, ..g.clone() };
    assert_eq!(hub.call("r1", "t1", &none, "upload", &json!({ "ref": "e1", "files": ["assets/robot.png"] })).refused, Some("no_files"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn downloads_go_to_the_working_copy_and_executables_are_never_kept() {
    let (hub, _) = hub();
    let dir = work_dir("download");
    let g = file_grant(&dir, SHORT_HOLD);
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "https://shop.example/" })).is_error);
    let tab = ai_tab("r1", "t1");
    // 計画のサイトからは、作業用のコピーの assets/downloads に置く（区切りは、その OS の形）
    let DownloadStart::Save { id, path } = hub.download_starting(&tab, "https://shop.example/files/model.glb", "C:\\Users\\x\\Downloads\\model.glb", Some(12), false) else { panic!("save") };
    assert_eq!(path, dir.join("assets").join("downloads").join("model.glb"));
    std::fs::write(&path, b"glTF\x02\0\0\0\x0c\0\0\0").unwrap();
    hub.download_finished(&id, true, "");
    // 名前が動かせるファイルなら、落とさない。大きすぎるものも
    assert_eq!(hub.download_starting(&tab, "https://shop.example/files/tool.exe", "tool.exe", Some(10), false), DownloadStart::Refuse("executable"));
    assert_eq!(hub.download_starting(&tab, "https://shop.example/files/big.zip", "big.zip", Some(300 * 1024 * 1024), false), DownloadStart::Refuse("too_large"));
    // 名前は .glb でも、中身が exe なら、保存したあとで消す
    let DownloadStart::Save { id, path } = hub.download_starting(&tab, "https://shop.example/files/fake.glb", "fake.glb", None, false) else { panic!("save") };
    std::fs::write(&path, b"MZ\x90\0this is not a model").unwrap();
    hub.download_finished(&id, true, "");
    assert!(!path.exists());
    // 0.6.13：計画のサイトのページから落とすものは、置き場所（CDN・保存先）が別のドメインでも、聞かずに落とす
    assert!(matches!(hub.download_starting(&tab, "https://cdn.files.example/model.glb", "model.glb", None, false), DownloadStart::Save { .. }));
    let list = hub.downloads_for("r1", "t1");
    let statuses: Vec<(&str, &str)> = list.iter().map(|d| (d.name.as_str(), d.status.as_str())).collect();
    assert_eq!(statuses, vec![("model.glb", "saved"), ("tool.exe", "executable"), ("big.zip", "too_large"), ("fake.glb", "executable")]);
    assert_eq!(list[0].path.as_deref(), Some("assets/downloads/model.glb"));
    // 作業の記録にも、名前・大きさ・どこからを残す
    let log = std::fs::read_to_string(dir.join("downloads.jsonl")).unwrap();
    assert_eq!(log.lines().count(), 4);
    assert!(log.contains("\"from\":\"https://shop.example/files/model.glb\"") && log.contains("\"size\":12"), "{log}");
    // AI には、downloads の道具で一覧を返す
    let out = hub.call("r1", "t1", &g, "downloads", &json!({}));
    assert!(text(&out).contains("model.glb") && text(&out).contains("not saved"), "{}", text(&out));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn press_sends_key_down_and_up_and_refuses_other_keys() {
    let (hub, driver) = hub();
    let g = grant(BrowserReach::Local);
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    let out = hub.call("r1", "t1", &g, "press", &json!({ "key": "ArrowLeft", "hold_ms": 0, "times": 2 }));
    assert!(!out.is_error, "{}", text(&out));
    let keys: Vec<Value> = driver.devtools.lock().unwrap().iter().filter(|(m, _)| m == "Input.dispatchKeyEvent").map(|(_, p)| serde_json::from_str(p).unwrap()).collect();
    let kinds: Vec<&str> = keys.iter().map(|k| k["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, vec!["rawKeyDown", "keyUp", "rawKeyDown", "keyUp"]);
    assert_eq!((keys[0]["key"].as_str(), keys[0]["windowsVirtualKeyCode"].as_u64()), (Some("ArrowLeft"), Some(37)));
    // 押すあいだは、人が触ったとみなさない印を付けて、あとで外す
    let evals = driver.evals.lock().unwrap().clone();
    let (on, off) = (evals.iter().position(|e| e.contains("maic:driving")), evals.iter().rposition(|e| e.contains("maic:driven")));
    assert!(matches!((on, off), (Some(a), Some(b)) if a < b), "{evals:?}");
    // 文字のキーは、打つ文字も付ける
    driver.devtools.lock().unwrap().clear();
    assert!(!hub.call("r1", "t1", &g, "press", &json!({ "key": "r", "hold_ms": 0 })).is_error);
    let down: Value = serde_json::from_str(&driver.devtools.lock().unwrap().iter().find(|(m, _)| m == "Input.dispatchKeyEvent").unwrap().1).unwrap();
    assert_eq!((down["type"].as_str(), down["text"].as_str(), down["code"].as_str()), (Some("keyDown"), Some("r"), Some("KeyR")));
    // 組み合わせを書いた名前・知らない名前・長い文字は、押さない
    for bad in ["Control+s", "ctrl", "F5", "ab", "", "\u{3042}", "Meta"] {
        assert!(hub.call("r1", "t1", &g, "press", &json!({ "key": bad })).is_error, "{bad}");
    }
    assert!(key_spec("Space").is_some() && key_spec("7").is_some() && key_spec("Delete").is_none());
}

#[test]
fn press_holds_modifiers_with_the_key_and_refuses_shortcuts() {
    let (hub, driver) = hub();
    let g = grant(BrowserReach::Local);
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    let keys = |driver: &FakeDriver| -> Vec<Value> { driver.devtools.lock().unwrap().iter().filter(|(m, _)| m == "Input.dispatchKeyEvent").map(|(_, p)| serde_json::from_str(p).unwrap()).collect() };
    // Shift を押したまま、右の矢印（走る）：Shift を押す → 矢印（印は Shift）→ 矢印を離す → Shift を離す
    driver.devtools.lock().unwrap().clear();
    let out = hub.call("r1", "t1", &g, "press", &json!({ "key": "ArrowRight", "modifiers": ["Shift"], "hold_ms": 0 }));
    assert!(!out.is_error, "{}", text(&out));
    let k = keys(&driver);
    let seq: Vec<(String, String, u64)> = k.iter().map(|e| (e["type"].as_str().unwrap().to_string(), e["key"].as_str().unwrap().to_string(), e["modifiers"].as_u64().unwrap())).collect();
    assert_eq!(seq, vec![("rawKeyDown".into(), "Shift".into(), 8), ("rawKeyDown".into(), "ArrowRight".into(), 8), ("keyUp".into(), "ArrowRight".into(), 8), ("keyUp".into(), "Shift".into(), 0)]);
    // Shift と英字は、大文字を打つ
    driver.devtools.lock().unwrap().clear();
    assert!(!hub.call("r1", "t1", &g, "press", &json!({ "key": "a", "modifiers": ["Shift"], "hold_ms": 0 })).is_error);
    let down = keys(&driver).into_iter().find(|e| e["key"] == "a").unwrap();
    assert_eq!(down["text"].as_str(), Some("A"));
    // 修飾キーだけ（Ctrl で撃つ）
    driver.devtools.lock().unwrap().clear();
    assert!(!hub.call("r1", "t1", &g, "press", &json!({ "key": "Control", "hold_ms": 0 })).is_error);
    let k = keys(&driver);
    assert_eq!((k.len(), k[0]["key"].as_str(), k[0]["modifiers"].as_u64()), (2, Some("Control"), Some(2)));
    // 長く押すと、本物のキーボードと同じく、くり返しの keyDown も送る
    driver.devtools.lock().unwrap().clear();
    assert!(!hub.call("r1", "t1", &g, "press", &json!({ "key": "ArrowLeft", "hold_ms": 700 })).is_error);
    let k = keys(&driver);
    let repeats = k.iter().filter(|e| e["autoRepeat"] == json!(true)).count();
    assert!((3..=4).contains(&repeats), "{repeats}");
    assert_eq!(k.last().unwrap()["type"].as_str(), Some("keyUp"));
    // Ctrl・Alt は、矢印・Space・修飾キーとだけ（ショートカットは押さない）。Meta は無い
    for (key, mods) in [("w", json!(["Control"])), ("Enter", json!(["Control"])), ("Tab", json!(["Alt"])), ("4", json!(["Alt"])), ("ArrowUp", json!(["Meta"]))] {
        assert!(hub.call("r1", "t1", &g, "press", &json!({ "key": key, "modifiers": mods })).is_error, "{key} {mods}");
    }
    for (key, mods) in [("ArrowUp", json!(["Control"])), ("Space", json!(["Alt", "Shift"])), ("Enter", json!(["Shift"]))] {
        assert!(press_combo(key, &serde_json::from_value::<Vec<String>>(mods.clone()).unwrap()).is_ok(), "{key} {mods}");
    }
    // 0.6.6・0.6.7：押したまま写す：毎回、離す前に写して、画像を返す
    driver.devtools.lock().unwrap().clear();
    let out = hub.call("r1", "t1", &g, "press", &json!({ "key": "ArrowRight", "modifiers": ["Shift"], "hold_ms": 0, "times": 2, "screenshot": true }));
    assert!(!out.is_error, "{}", text(&out));
    assert_eq!(out.content.iter().filter(|c| c["type"] == "image").count(), 2, "{:?}", out.content);
    let order: Vec<String> = driver
        .devtools
        .lock()
        .unwrap()
        .iter()
        .filter(|(m, _)| m == "screenshot" || m == "Input.dispatchKeyEvent")
        .map(|(m, p)| if m == "screenshot" { "shot".to_string() } else { serde_json::from_str::<Value>(p).unwrap()["type"].as_str().unwrap().to_string() })
        .collect();
    assert_eq!(order, ["rawKeyDown", "rawKeyDown", "shot", "keyUp", "keyUp", "rawKeyDown", "rawKeyDown", "shot", "keyUp", "keyUp"]);
    // 押す時間の合計は 15 秒まで（回数を減らす）
    assert_eq!(MAX_PRESS_TOTAL_MS / (5_000 + 60), 2);
}

#[test]
fn drag_presses_moves_through_the_points_and_releases() {
    let (hub, driver) = hub();
    let g = grant(BrowserReach::Local);
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    let out = hub.call("r1", "t1", &g, "drag", &json!({ "points": [[10, 10], [50, 40], [90, 80]], "steps": 2 }));
    assert!(!out.is_error, "{}", text(&out));
    let moves: Vec<String> =
        driver.devtools.lock().unwrap().iter().filter(|(m, _)| m == "Input.dispatchMouseEvent").map(|(_, p)| serde_json::from_str::<Value>(p).unwrap()["type"].as_str().unwrap().to_string()).collect();
    assert_eq!(moves, vec!["mouseMoved", "mousePressed", "mouseMoved", "mouseMoved", "mouseMoved", "mouseMoved", "mouseReleased"]);
    // ref があれば、点は、その部品の中の割合（0〜1）
    driver.devtools.lock().unwrap().clear();
    assert!(!hub.call("r1", "t1", &g, "drag", &json!({ "ref": "e2", "points": [[0, 0], [1, 1]], "steps": 1 })).is_error);
    let last = driver.devtools.lock().unwrap().iter().rev().find(|(m, _)| m == "Input.dispatchMouseEvent").cloned().unwrap();
    let v: Value = serde_json::from_str(&last.1).unwrap();
    assert_eq!((v["x"].as_f64(), v["y"].as_f64()), (Some(110.0), Some(70.0)));
    // 見えている場所の外・点が足りないものは断る
    assert!(hub.call("r1", "t1", &g, "drag", &json!({ "points": [[10, 10], [5000, 10]] })).is_error);
    assert!(hub.call("r1", "t1", &g, "drag", &json!({ "points": [[10, 10]] })).is_error);
}

#[test]
fn an_html_drag_that_the_page_starts_is_sent_as_drag_events_with_its_data() {
    let (hub, driver) = hub();
    let g = grant(BrowserReach::Local);
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    *driver.drag_data.lock().unwrap() = Some(json!({ "data": { "items": [{ "mimeType": "text/plain", "data": "card-1" }], "dragOperationsMask": 1 } }).to_string());
    let out = hub.call("r1", "t1", &g, "drag", &json!({ "points": [[10, 10], [90, 80]], "steps": 4 }));
    assert!(!out.is_error && text(&out).contains("HTML drag-and-drop"), "{}", text(&out));
    let calls: Vec<String> = driver
        .devtools
        .lock()
        .unwrap()
        .iter()
        .map(|(m, p)| {
            let v: Value = serde_json::from_str(p).unwrap();
            match m.as_str() {
                "Input.setInterceptDrags" => format!("intercept:{}", v["enabled"]),
                _ => v["type"].as_str().unwrap_or_default().to_string(),
            }
        })
        .collect();
    assert_eq!(calls, vec!["intercept:true", "mouseMoved", "mousePressed", "mouseMoved", "dragEnter", "dragOver", "dragOver", "dragOver", "dragOver", "drop", "mouseReleased", "intercept:false"]);
    // 落とすときは、ページが始めたドラッグの中身（dataTransfer）をそのまま渡す
    let drop = driver.devtools.lock().unwrap().iter().find(|(_, p)| p.contains("\"drop\"")).cloned().unwrap();
    assert!(drop.1.contains("card-1"), "{}", drop.1);
    // ドラッグが始まらないページ（絵を描く場所）では、マウスの操作だけ
    driver.devtools.lock().unwrap().clear();
    let out = hub.call("r1", "t1", &g, "drag", &json!({ "points": [[10, 10], [90, 80]], "steps": 2 }));
    assert!(!text(&out).contains("HTML"));
    assert!(!driver.devtools.lock().unwrap().iter().any(|(m, _)| m == "Input.dispatchDragEvent"));
}

#[test]
fn wait_finds_text_or_stops_at_the_limit() {
    let (hub, driver) = hub();
    let g = BrowserGrant { hold: std::time::Duration::from_secs(2), ..grant(BrowserReach::Local) };
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    *driver.found.lock().unwrap() = true;
    let out = hub.call("r1", "t1", &g, "wait", &json!({ "text": "できあがり" }));
    assert!(text(&out).starts_with("Found the text \"できあがり\""), "{}", text(&out));
    *driver.found.lock().unwrap() = false;
    let started = std::time::Instant::now();
    let out = hub.call("r1", "t1", &g, "wait", &json!({ "text": "決して出ない", "seconds": 30 }));
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert!(text(&out).contains("did not appear") && text(&out).contains("limit for one wait is 2 s"), "{}", text(&out));
}

#[test]
fn a_click_that_is_held_waits_for_the_person_and_says_what_they_chose() {
    let (hub, driver) = hub();
    driver.elements.lock().unwrap().insert("e1".into(), json!({ "found": true, "tag": "button", "type": "", "text": "アップロード" }));
    let tab = ai_tab("r1", "t1");
    let held_click = |hold: std::time::Duration, allow: bool, site: bool| {
        let g = BrowserGrant { sites: Some(vec!["shop.example".into()]), hold, ..grant(BrowserReach::External) };
        assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "https://shop.example/" })).is_error);
        let (h, t) = (hub.clone(), tab.clone());
        let answer = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            let id = h.ask_send(&t, "r1", "t1", "shop.example", "POST", "https://shop.example/upload", "fetch", "").unwrap();
            std::thread::sleep(std::time::Duration::from_millis(300));
            if hold >= std::time::Duration::from_secs(60) {
                assert!(h.decide_send(&id, allow, site));
            }
            id
        });
        let out = hub.call("r1", "t1", &g, "click", &json!({ "ref": "e1" }));
        let id = answer.join().unwrap();
        if !hub.pending_sends().is_empty() {
            hub.decide_send(&id, false, false);
            let _ = hub.call("r1", "t1", &g, "read", &json!({}));
        }
        text(&out)
    };
    // 道具の待ち時間を延ばせた CLI：人が答えるまで、その道具の中で待つ。答えを伝える
    let once = held_click(std::time::Duration::from_secs(600), true, false);
    assert!(once.contains("the person allowed it (this once)"), "{once}");
    let task = held_click(std::time::Duration::from_secs(600), true, true);
    assert!(task.contains("for the rest of this task"), "{task}");
    let denied = held_click(std::time::Duration::from_secs(600), false, false);
    assert!(denied.contains("the person stopped it. It was NOT sent"), "{denied}");
    // 延ばせない CLI：待たずに、「待つ」の道具で待つよう伝える
    let short = held_click(SHORT_HOLD, true, false);
    assert!(short.contains("call the wait tool with for: \"answer\""), "{short}");
}

#[test]
fn a_page_load_that_the_navigation_check_stopped_is_also_refused_on_the_wire() {
    let (hub, _) = hub();
    let g = BrowserGrant { sites: Some(vec!["shop.example".into()]), ..grant(BrowserReach::External) };
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "https://shop.example/" })).is_error);
    let tab = ai_tab("r1", "t1");
    let file = "https://files.example/model.glb";
    // 計画に無いサイトへのリンク：移動を止めて人に聞き、同じ URL の読み込みは、通信の段階でも断る（ほかのタブ・ほかの URL は関係ない）
    assert!(!hub.navigation_allowed(&tab, file));
    assert!(hub.navigation_was_refused(&tab, file));
    assert!(!hub.navigation_was_refused(&tab, "https://files.example/other.glb"));
    assert!(!hub.navigation_was_refused("human-1", file));
    // 人が「この作業の間は許す」と答えたあとは、開き直せる（控えは消える）
    let ask = hub.pending_sends().into_iter().find(|p| p.tab == tab).unwrap();
    assert!(hub.decide_send(&ask.id, true, true));
    assert!(hub.navigation_allowed(&tab, file));
    assert!(!hub.navigation_was_refused(&tab, file));
    // 0.6.5（ISSUES 268）：中の枠（iframe）は、計画のサイトだけ開く（人には聞かない）。外へ行かないもの（about:・data:）は開く
    let asked = hub.pending_sends().len();
    assert!(hub.frame_allowed(&tab, "https://shop.example/embed"));
    assert!(hub.frame_allowed(&tab, "https://cdn.shop.example/embed"));
    assert!(!hub.frame_allowed(&tab, "https://ads.other.example/frame"));
    assert!(hub.frame_allowed(&tab, "about:srcdoc") && hub.frame_allowed(&tab, "data:text/html,hi"));
    assert!(hub.frame_allowed("human-1", "https://ads.other.example/frame"), "人のタブは止めない");
    assert_eq!(hub.pending_sends().len(), asked, "枠では人に聞かない");
    // 0.6.5（ISSUES 269）：止めた控えは、時間では消えない。タブを閉じると消える
    let other = "https://other.example/x";
    assert!(!hub.navigation_allowed(&tab, other));
    assert!(hub.navigation_was_refused(&tab, other));
    hub.closed(&tab);
    assert!(!hub.navigation_was_refused(&tab, other));
}

/// 0.6.4（B6）：ページに出ているだけの画像を保存する（img・背景の画像・canvas・別のドメインの画像）
#[test]
fn save_image_keeps_page_images_in_the_working_copy_under_the_download_rules() {
    use base64::Engine as _;
    let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let png = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];
    let jpg = [0xFFu8, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F'];
    let (hub, driver) = hub();
    let dir = work_dir("save-image");
    let g = file_grant(&dir, std::time::Duration::from_millis(300));
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "https://shop.example/gallery" })).is_error);
    {
        let mut images = driver.images.lock().unwrap();
        images.insert("e1".into(), json!({ "found": true, "kind": "img", "url": "https://shop.example/img/robot.png?v=2", "page": "https://shop.example/gallery" }));
        images.insert("e2".into(), json!({ "found": true, "kind": "background", "url": "https://shop.example/bg/hero.php?id=1", "page": "https://shop.example/gallery" }));
        images.insert("e3".into(), json!({ "found": true, "kind": "canvas", "data": format!("data:image/png;base64,{}", b64(&png)), "page": "https://shop.example/gallery" }));
        images.insert("e4".into(), json!({ "found": true, "kind": "img", "url": "https://cdn.other.example/p/photo.jpg", "page": "https://shop.example/gallery" }));
        images.insert("e5".into(), json!({ "found": true, "kind": "img", "url": "https://shop.example/fake.png", "page": "https://shop.example/gallery" }));
        images.insert("e6".into(), json!({ "found": true, "kind": "canvas", "tainted": true, "page": "https://shop.example/gallery" }));
        images.insert("e7".into(), json!({ "found": true, "kind": "none", "page": "https://shop.example/gallery" }));
        let mut res = driver.resources.lock().unwrap();
        res.insert("https://shop.example/img/robot.png?v=2".into(), json!({ "content": b64(&png), "base64Encoded": true }));
        res.insert("https://shop.example/bg/hero.php?id=1".into(), json!({ "content": b64(&jpg), "base64Encoded": true }));
        res.insert("https://cdn.other.example/p/photo.jpg".into(), json!({ "content": b64(&jpg), "base64Encoded": true }));
        res.insert("https://shop.example/fake.png".into(), json!({ "content": "<html>not an image</html>", "base64Encoded": false }));
    }
    let save = |r: &str| hub.call("r1", "t1", &g, "save_image", &json!({ "ref": r }));
    let downloads = dir.join("assets").join("downloads");
    // img：ページが読み込んだ中身を取り出して、保存する（新しく取りに行かない。問い合わせの部分は名前に入れない）
    let out = save("e1");
    assert!(!out.is_error, "{}", text(&out));
    assert!(text(&out).contains("assets/downloads/robot.png"), "{}", text(&out));
    assert_eq!(std::fs::read(downloads.join("robot.png")).unwrap(), png);
    assert!(driver.devtools.lock().unwrap().iter().any(|(m, p)| m == "Page.getResourceContent" && p.contains("\"frameId\":\"F1\"")));
    // 背景の画像：名前の拡張子（.php）は、中身（JPEG）に合わせる
    assert!(!save("e2").is_error);
    assert_eq!(std::fs::read(downloads.join("hero.jpg")).unwrap(), jpg);
    // canvas：ページの中で PNG にしたもの（外へは送らない）
    assert!(!save("e3").is_error);
    assert_eq!(std::fs::read(downloads.join("canvas-e3.png")).unwrap(), png);
    let fetched = driver.devtools.lock().unwrap().iter().filter(|(m, _)| m == "Page.getResourceContent").count();
    assert_eq!(fetched, 2, "canvas は、ページの外に取りに行かない");
    // 別のドメインの画像（計画に無いサイト）：保存する前に、人に聞く
    let out = save("e4");
    assert!(out.is_error && text(&out).contains("asking the person") && text(&out).contains("cdn.other.example"), "{}", text(&out));
    assert!(!downloads.join("photo.jpg").exists());
    let asked = hub.pending_sends();
    assert_eq!((asked.len(), asked[0].site.as_str()), (1, "cdn.other.example"));
    assert!(hub.decide_send(&asked[0].id, true, false));
    let out = save("e4");
    assert!(!out.is_error, "{}", text(&out));
    assert!(text(&out).contains("the person allowed it this once"), "人に聞いて許されたことを、AI に伝える：{}", text(&out));
    assert_eq!(std::fs::read(downloads.join("photo.jpg")).unwrap(), jpg);
    // 画像でないもの・読めない canvas・画像でない要素は、保存しない
    assert_eq!(save("e5").refused, Some("not_image"));
    assert!(!downloads.join("fake.png").exists());
    assert!(save("e6").is_error);
    assert!(save("e7").is_error);
    assert!(save("bad ref!").is_error);
    // この PC の中だけの作業は、外の画像を使えない。ファイルを置けない作業では、保存しない
    let local = BrowserGrant { reach: BrowserReach::Local, sites: None, ..g.clone() };
    assert!(!hub.call("r2", "t1", &local, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    assert_eq!(hub.call("r2", "t1", &local, "save_image", &json!({ "ref": "e1" })).refused, Some("outside_site"));
    let none = BrowserGrant { files: None, ..g.clone() };
    assert_eq!(hub.call("r1", "t1", &none, "save_image", &json!({ "ref": "e1" })).refused, Some("no_files"));
    // 記録：名前・大きさ・どこから・結果
    let list: Vec<(String, String)> = hub.downloads_for("r1", "t1").iter().map(|d| (d.name.clone(), d.status.clone())).collect();
    assert_eq!(
        list,
        vec![
            ("robot.png".to_string(), "saved".to_string()),
            ("hero.jpg".into(), "saved".into()),
            ("canvas-e3.png".into(), "saved".into()),
            ("photo.jpg".into(), "saved".into()),
            ("fake.png".into(), "not_image".into()),
            ("canvas-e6.png".into(), "unreadable_image".into()),
            ("e1".into(), "no_files".into()),
        ]
    );
    let log = std::fs::read_to_string(dir.join("downloads.jsonl")).unwrap();
    assert!(log.contains("\"from\":\"https://cdn.other.example/p/photo.jpg\"") && log.contains("\"path\":\"assets/downloads/photo.jpg\""), "{log}");
    // 道具の一覧と、読むときの画像の一覧
    assert!(hub.tool_defs().iter().any(|d| d["name"] == "app_browser__save_image"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// 0.6.4（B1）：落とす先の ref（to）。並べ替え・カンバンのように、部品を別の部品の上へ動かす
#[test]
fn drag_can_drop_an_item_onto_another_element_by_ref() {
    let (hub, driver) = hub();
    let g = grant(BrowserReach::Local);
    assert!(!hub.call("r1", "t1", &g, "open", &json!({ "url": "http://127.0.0.1:5174/" })).is_error);
    let out = hub.call("r1", "t1", &g, "drag", &json!({ "ref": "e2", "to": "e9", "steps": 3 }));
    assert!(!out.is_error, "{}", text(&out));
    let moves: Vec<(String, f64, f64)> = driver
        .devtools
        .lock()
        .unwrap()
        .iter()
        .filter(|(m, _)| m == "Input.dispatchMouseEvent")
        .map(|(_, p)| {
            let v: Value = serde_json::from_str(p).unwrap();
            (v["type"].as_str().unwrap().to_string(), v["x"].as_f64().unwrap(), v["y"].as_f64().unwrap())
        })
        .collect();
    // 始めは e2 の真ん中（60, 45）、終わりは e9 の真ん中（350, 220）
    assert_eq!((moves[1].0.as_str(), moves[1].1, moves[1].2), ("mousePressed", 60.0, 45.0));
    let last = moves.last().unwrap();
    assert_eq!((last.0.as_str(), last.1, last.2), ("mouseReleased", 350.0, 220.0));
    // 点を書けば、最後の点は to の中の割合
    driver.devtools.lock().unwrap().clear();
    assert!(!hub.call("r1", "t1", &g, "drag", &json!({ "ref": "e2", "to": "e9", "points": [[0, 0], [0.5, 0.5], [1, 1]] })).is_error);
    let last = driver.devtools.lock().unwrap().iter().rev().find(|(m, _)| m == "Input.dispatchMouseEvent").cloned().unwrap();
    let v: Value = serde_json::from_str(&last.1).unwrap();
    assert_eq!((v["x"].as_f64(), v["y"].as_f64()), (Some(400.0), Some(240.0)));
    // to だけ（ref が無い）は断る
    assert!(hub.call("r1", "t1", &g, "drag", &json!({ "to": "e9" })).is_error);
    // 道具の説明に、to がある
    let def = hub.tool_defs().into_iter().find(|d| d["name"] == "app_browser__drag").unwrap();
    assert!(def["inputSchema"]["properties"]["to"].is_object());
}

/// 0.6.13（A・ISSUES 329）：read は、ふだん文を短く・画像は数だけ。頼めば全部。写しには、どのページの写しかを添える
#[test]
fn read_is_short_by_default_and_screenshots_name_their_page() {
    let (hub, driver) = hub();
    let long: String = "あ".repeat(9_000);
    let images: Vec<Value> = (0..12).map(|i| json!({ "ref": format!("i{i}"), "kind": "img", "size": "64x64", "name": format!("作品 {i}"), "src": format!("https://cdn.example/w/{i}.png") })).collect();
    *driver.read_page.lock().unwrap() = Some(
        json!({ "url": "http://localhost:3000/gen", "title": "生成", "text": long, "elements": [{ "ref": "e1", "kind": "input[file]", "name": "正面", "value": "", "view": true }, { "ref": "e2", "kind": "a", "name": "前の作品", "value": "", "view": false }], "images": images }),
    );
    let g = grant(BrowserReach::Local);
    hub.call("r1", "t1", &g, "open", &json!({ "url": "http://localhost:3000/gen" }));
    let short_read = text(&hub.call("r1", "t1", &g, "read", &json!({})));
    assert!(short_read.contains("[e1] input[file] 正面"));
    assert!(short_read.contains("12 image(s) on the page"));
    // 見えている範囲の外の部品は、数だけ
    assert!(!short_read.contains("[e2]"));
    assert!(short_read.contains("1 more element(s) outside the visible area"));
    assert!(text(&hub.call("r1", "t1", &g, "read", &json!({ "all": true }))).contains("[e2] a 前の作品"));
    assert!(!short_read.contains("cdn.example"));
    assert!(short_read.contains("full_text: true"));
    assert!(short_read.chars().filter(|c| *c == 'あ').count() == 4_000);
    let full = text(&hub.call("r1", "t1", &g, "read", &json!({ "full_text": true, "images": true })));
    assert!(full.chars().filter(|c| *c == 'あ').count() == 9_000);
    assert!(full.contains("[i3] img 64x64 作品 3 from https://cdn.example/w/3.png"));
    let shot = hub.call("r1", "t1", &g, "screenshot", &json!({}));
    assert_eq!(shot.content[0]["type"], "image");
    assert!(text(&shot).contains("Screenshot of: 生成の画面 (http://localhost:3000/gen)"));
    // 道具の説明：まず read、写しは read で足りないときだけ
    let defs = hub.tool_defs();
    let desc = |n: &str| defs.iter().find(|d| d["name"] == format!("app_browser__{n}")).unwrap()["description"].as_str().unwrap().to_string();
    assert!(desc("read").contains("much cheaper than a screenshot"));
    assert!(desc("screenshot").contains("only when read is not enough"));
}
