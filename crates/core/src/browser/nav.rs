//! 0.6.2（E1）：AI のタブが開くサイトを、計画で決めた一覧に限る。一覧に無いサイトは、止めて、人に聞く。
//!
//! - 計画の作業ごとに、開くサイト（ドメイン）を書かせる（sites）。承認の画面に、その一覧を出す
//! - 一覧に無いサイトを開こうとしたら（open・リンク・転送のどれでも）、窓を動かさずに、送信と同じ帯で人に聞く
//!   （「許す（この1回）」「この作業の間は許す」「止める」）
//! - AI の道具の呼び出しは、少しだけ待つ（NAV_HOLD）。答えが無ければ「人に聞いている」と返し、AI が同じ URL で開き直したときに答えを使う
//! - 答えが無いまま 10 分が過ぎたら、止める。AI には「人の答えが無かったので、開きませんでした」と返す
//! - この PC の中（127.0.0.1・localhost）と、一覧を持たない許可（動かして確かめる・0.6.1 までの計画）は、これまでどおり

use std::time::{Duration, Instant};

use serde_json::json;

use super::send::{now_ms, send_wait, NavAnswer, NAVIGATE};
use super::{short_url, site_of, BrowserGrant, BrowserHub, BrowserReach, CallOutcome};

/// 0.6.3（B）：開いてよかった訳（AI に伝える）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NavPass {
    /// 計画の一覧にある（聞いていない）
    Planned,
    /// 人に聞いて、「この1回」と許された
    Once,
    /// 人に聞いて、「この作業の間は許す」と許された
    Task,
}

/// 計画に書く、サイトの名前を、決まった形に直す（小文字・住所の名前だけ・「*.」と「www.」を落とす）。形が正しくなければ None
pub fn normalize_site(raw: &str) -> Option<String> {
    let mut s = raw.trim().to_ascii_lowercase();
    if let Some((_, rest)) = s.split_once("://") {
        s = rest.to_string();
    }
    let host = s.split(['/', '?', '#']).next().unwrap_or_default();
    let host = host.rsplit('@').next().unwrap_or_default();
    let host = host.split(':').next().unwrap_or_default();
    let host = host.trim_start_matches("*.").trim_start_matches("www.").trim_end_matches('.');
    let ok = !host.is_empty() && host.len() <= 253 && host.contains('.') && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.') && !host.starts_with('.') && !host.contains("..");
    ok.then(|| host.to_string())
}

/// そのサイト（住所の名前）が、一覧に入っているか（一覧の名前そのものか、その下の名前）
pub fn site_listed(sites: &[String], site: &str) -> bool {
    let site = site.trim_end_matches('.').to_ascii_lowercase();
    sites.iter().filter_map(|s| normalize_site(s)).any(|s| site == s || site.ends_with(&format!(".{s}")))
}

fn key(run_id: &str, task_id: &str, site: &str) -> (String, String, String) {
    (run_id.to_string(), task_id.to_string(), site.to_string())
}

impl BrowserHub {
    /// その作業が、その URL を、聞かずに開いてよいか（計画の一覧・「この作業の間は許す」・この1回の許し）
    pub(super) fn nav_planned(&self, run_id: &str, task_id: &str, grant: &BrowserGrant, url: &str, once: Option<&str>) -> bool {
        if grant.origin.is_some() || grant.reach != BrowserReach::External || crate::mcp::relay::url_is_local(url.trim()) {
            return true;
        }
        let Some(sites) = &grant.sites else { return true };
        let Some(site) = site_of(url.trim()) else { return false };
        site_listed(sites, &site) || once == Some(site.as_str()) || self.sends.lock().unwrap().nav_allowed.contains(&key(run_id, task_id, &site))
    }

    /// 計画に無いサイトを開くことを、人に聞く（もう聞いていれば、それを使う）。返すのは、問いの印（多すぎるときは None）
    pub(super) fn ask_nav(&self, tab: &str, run_id: &str, task_id: &str, url: &str) -> Option<String> {
        let site = site_of(url.trim())?;
        if let Some(p) = self.sends.lock().unwrap().pending.iter().find(|p| p.tab == tab && p.kind == NAVIGATE && p.site == site) {
            return Some(p.id.clone());
        }
        self.ask_send(tab, run_id, task_id, &site, "GET", url.trim(), NAVIGATE, "")
    }

    /// 時間が過ぎた「開く」の問いを、止める（答えは Timeout。AI が次に開こうとしたときに知らせる）
    pub(super) fn expire_navs(&self) {
        let limit = send_wait().as_millis() as u64;
        let now = now_ms();
        let gone: Vec<super::PendingSend> = {
            let mut sends = self.sends.lock().unwrap();
            let (gone, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut sends.pending).into_iter().partition(|p| p.kind == NAVIGATE && now.saturating_sub(p.at) >= limit);
            sends.pending = rest;
            for p in &gone {
                sends.nav_answers.insert(key(&p.run_id, &p.task_id, &p.site), NavAnswer::Timeout);
                sends.answered.insert(p.id.clone(), "timeout");
            }
            gone
        };
        if gone.is_empty() {
            return;
        }
        for p in &gone {
            self.record(&p.task_id, &p.site, &p.method, &p.kind, "timeout");
        }
        self.send_cv.notify_all();
        self.changed(false);
    }

    /// そのタブで、人に聞いている「開く」の問い
    pub(super) fn pending_nav_for(&self, tab: &str) -> Option<super::PendingSend> {
        self.sends.lock().unwrap().pending.iter().find(|p| p.tab == tab && p.kind == NAVIGATE).cloned()
    }

    /// AI が URL を開く前の関所。Ok は、開いてよかった訳（Once のあいだは、窓を動かすあいだ、そのサイトを通す）。
    /// Err は、AI に返す答え（止めた・答えが無かった・まだ聞いている）
    pub(super) fn nav_gate(&self, tab: &str, run_id: &str, task_id: &str, grant: &BrowserGrant, url: &str) -> Result<NavPass, CallOutcome> {
        let site = site_of(url.trim()).unwrap_or_default();
        let k = key(run_id, task_id, &site);
        // 前に聞いて「この作業の間は許す」をもらっていても、人に聞いたことは伝える
        if self.sends.lock().unwrap().nav_allowed.contains(&k) && !grant.sites.as_ref().is_none_or(|sites| site_listed(sites, &site)) {
            return Ok(NavPass::Task);
        }
        if self.nav_planned(run_id, task_id, grant, url, None) {
            return Ok(NavPass::Planned);
        }
        let decided = |hub: &BrowserHub| -> Option<Result<NavPass, CallOutcome>> {
            let mut sends = hub.sends.lock().unwrap();
            if sends.nav_allowed.contains(&k) {
                return Some(Ok(NavPass::Task));
            }
            sends.nav_answers.remove(&k).map(|a| match a {
                NavAnswer::Once => Ok(NavPass::Once),
                NavAnswer::Denied => Err(CallOutcome {
                    detail: json!({ "url": short_url(url), "site": site }),
                    ..CallOutcome::refused(
                        "site_denied",
                        format!("The person did not allow opening {site} (it is not in the plan's list of sites for this task). Do not try this site again. Continue with work that does not need it, or finish and report why."),
                    )
                }),
                NavAnswer::Timeout => Err(CallOutcome {
                    detail: json!({ "url": short_url(url), "site": site }),
                    ..CallOutcome::refused(
                        "site_timeout",
                        format!("The person did not answer in time, so the app did not open {site} (it is not in the plan's list of sites for this task). Do not try this site again. Continue with work that does not need it, or finish and report why."),
                    )
                }),
            })
        };
        if let Some(done) = decided(self) {
            return done;
        }
        if self.ask_nav(tab, run_id, task_id, url).is_none() {
            return Err(CallOutcome { detail: json!({ "url": short_url(url) }), ..CallOutcome::refused("site_denied", "Refused: too many questions are waiting for the person. Try again later.") });
        }
        // 0.6.3（B）：許された時間（CLI の道具の待ち時間を延ばせたら、10 分）まで、人の答えを待つ
        let started = Instant::now();
        let hold = (*self.nav_hold.lock().unwrap()).min(grant.hold).min(send_wait());
        loop {
            self.expire_navs();
            if let Some(done) = decided(self) {
                return done;
            }
            let left = hold.saturating_sub(started.elapsed());
            if left.is_zero() {
                break;
            }
            let sends = self.sends.lock().unwrap();
            let _ = self.send_cv.wait_timeout(sends, left.min(Duration::from_millis(500))).unwrap();
        }
        Err(CallOutcome {
            is_error: true,
            detail: json!({ "url": short_url(url), "held": site }),
            content: vec![json!({ "type": "text", "text": format!(
                "Not opened yet: {site} is not in the plan's list of sites for this task, so the app is asking the person whether you may open it. Do not keep calling open or re-reading pages to wait: call the wait tool with for: \"answer\" (it returns when the person answers), or first do the other steps that do not need this site; then call open again with the same URL once (it opens if the person allowed it). If nobody answers within {} seconds in all, the app stops it; then finish without this site and report why.",
                send_wait().as_secs()
            ) })],
            ..CallOutcome::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::{ai_tab, BrowserDriver};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    /// 偽物の窓（場所だけ覚える。読み込みは、すぐ終わる）
    #[derive(Default)]
    struct Fake {
        urls: Mutex<HashMap<String, String>>,
    }

    impl BrowserDriver for Fake {
        fn ensure_tab(&self, tab: &str, _title: &str) -> Result<(), String> {
            self.urls.lock().unwrap().entry(tab.to_string()).or_default();
            Ok(())
        }
        fn navigate(&self, tab: &str, url: &str) -> Result<(), String> {
            self.urls.lock().unwrap().insert(tab.to_string(), url.to_string());
            Ok(())
        }
        fn eval(&self, tab: &str, script: &str) -> Result<String, String> {
            let url = self.urls.lock().unwrap().get(tab).cloned().unwrap_or_default();
            let v = if script.starts_with("/*maic:state*/") {
                json!({ "url": url, "title": "t", "ready": "complete" })
            } else if script.starts_with("/*maic:touch*/") {
                json!({ "touched": false, "url": url })
            } else {
                json!({ "url": url })
            };
            Ok(v.to_string())
        }
        fn screenshot(&self, _tab: &str) -> Result<Vec<u8>, String> {
            Ok(Vec::new())
        }
        fn close_tab(&self, _tab: &str) {}
    }

    fn setup() -> (Arc<BrowserHub>, Arc<Fake>, BrowserGrant) {
        let hub = BrowserHub::new(None);
        let fake = Arc::new(Fake::default());
        hub.set_driver(fake.clone());
        hub.set_enabled(true);
        *hub.nav_hold.lock().unwrap() = Duration::from_millis(40);
        let grant = BrowserGrant {
            reach: BrowserReach::External,
            shots: PathBuf::from("."),
            label: "t1-browser".into(),
            origin: None,
            sites: Some(vec!["shop.example".into()]),
            files: None,
            hold: std::time::Duration::from_secs(600),
        };
        (hub, fake, grant)
    }

    fn text(out: &CallOutcome) -> String {
        out.content.iter().filter_map(|c| c.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
    }

    fn open(hub: &BrowserHub, grant: &BrowserGrant, url: &str) -> CallOutcome {
        hub.call("r1", "t1", grant, "open", &json!({ "url": url }))
    }

    #[test]
    fn site_names_are_normalized_and_subdomains_count() {
        assert_eq!(normalize_site("https://WWW.Shop.Example:443/path?q=1").as_deref(), Some("shop.example"));
        assert_eq!(normalize_site("*.docs.example").as_deref(), Some("docs.example"));
        assert_eq!(normalize_site("localhost"), None);
        assert_eq!(normalize_site("bad host.example"), None);
        assert_eq!(normalize_site(""), None);
        let list = vec!["shop.example".to_string()];
        assert!(site_listed(&list, "shop.example") && site_listed(&list, "cdn.shop.example"));
        assert!(!site_listed(&list, "evilshop.example") && !site_listed(&list, "shop.example.evil"));
    }

    #[test]
    fn listed_sites_and_this_pc_open_without_asking() {
        let (hub, _, grant) = setup();
        assert!(!open(&hub, &grant, "https://shop.example/a").is_error);
        assert!(!open(&hub, &grant, "https://www.shop.example/b").is_error);
        assert!(!open(&hub, &grant, "http://127.0.0.1:5174/").is_error);
        assert!(hub.pending_sends().is_empty());
        // 一覧を持たない許可（0.6.1 までの計画）は、これまでどおり
        let old = BrowserGrant { sites: None, ..grant.clone() };
        assert!(!hub.call("r1", "t9", &old, "open", &json!({ "url": "https://other.example/" })).is_error);
    }

    #[test]
    fn an_unlisted_site_is_held_until_the_person_answers() {
        let (hub, fake, grant) = setup();
        let tab = ai_tab("r1", "t1");
        assert!(!open(&hub, &grant, "https://shop.example/").is_error);
        // 一覧に無い：開かずに、人に聞く（AI には、ほかの作業をするよう返す）
        let out = open(&hub, &grant, "https://other.example/page");
        assert!(out.is_error && text(&out).contains("asking the person"), "{}", text(&out));
        assert_eq!(fake.urls.lock().unwrap().get(&tab).map(String::as_str), Some("https://shop.example/"));
        let asked = hub.pending_sends();
        assert_eq!(asked.len(), 1);
        assert_eq!((asked[0].kind.as_str(), asked[0].site.as_str(), asked[0].method.as_str()), (NAVIGATE, "other.example", "GET"));
        // もう一度開こうとしても、同じ問いを使う（増やさない）
        let _ = open(&hub, &grant, "https://other.example/page");
        assert_eq!(hub.pending_sends().len(), 1);
        // 許す（この1回）：次に開くと開ける。その次は、また聞く
        assert!(hub.decide_send(&asked[0].id, true, false));
        let out = open(&hub, &grant, "https://other.example/page");
        assert!(!out.is_error, "{}", text(&out));
        assert_eq!(fake.urls.lock().unwrap().get(&tab).map(String::as_str), Some("https://other.example/page"));
        assert!(open(&hub, &grant, "https://other.example/next").is_error);
        // この作業の間は許す：そのあとは、聞かずに開ける
        let id = hub.pending_sends()[0].id.clone();
        assert!(hub.decide_send(&id, true, true));
        assert!(!open(&hub, &grant, "https://other.example/next").is_error);
        assert!(!open(&hub, &grant, "https://other.example/more").is_error);
        // ほかの作業には、効かない
        assert!(hub.call("r1", "t2", &grant, "open", &json!({ "url": "https://other.example/" })).is_error);
        // 「この作業の間は許す」は、送信には効かない（送信は、別に聞く）
        assert!(hub.send_needs_ask(&tab, "POST", "https://other.example/form", "form").is_some());
    }

    #[test]
    fn a_denied_or_unanswered_site_is_not_opened_and_the_ai_is_told_why() {
        let (hub, fake, grant) = setup();
        let tab = ai_tab("r1", "t1");
        assert!(!open(&hub, &grant, "https://shop.example/").is_error);
        let _ = open(&hub, &grant, "https://evil.example/");
        let id = hub.pending_sends()[0].id.clone();
        assert!(hub.decide_send(&id, false, false));
        let out = open(&hub, &grant, "https://evil.example/");
        assert_eq!(out.refused, Some("site_denied"));
        assert!(text(&out).contains("did not allow"));
        // 答えが無いまま、時間が過ぎた（10分）：止めて、AI に「人の答えが無かったので、開かなかった」と返す
        let _ = open(&hub, &grant, "https://slow.example/");
        hub.sends.lock().unwrap().pending.iter_mut().for_each(|p| p.at = 0);
        assert!(hub.pending_sends().is_empty());
        let out = open(&hub, &grant, "https://slow.example/");
        assert_eq!(out.refused, Some("site_timeout"));
        assert!(text(&out).contains("did not answer in time"), "{}", text(&out));
        assert_eq!(hub.recent_sends().last().map(|r| (r.kind.clone(), r.answer.clone())), Some((NAVIGATE.to_string(), "timeout".to_string())));
        assert_eq!(fake.urls.lock().unwrap().get(&tab).map(String::as_str), Some("https://shop.example/"));
    }

    #[test]
    fn links_and_redirects_to_unlisted_sites_are_stopped_before_loading() {
        let (hub, _, grant) = setup();
        let tab = ai_tab("r1", "t1");
        assert!(!open(&hub, &grant, "https://shop.example/").is_error);
        // 窓は、読み込む前に聞く：一覧のサイトは通す。無いサイトは止めて、人に聞く
        assert!(hub.navigation_allowed(&tab, "https://shop.example/next"));
        assert!(!hub.navigation_allowed(&tab, "https://tracker.example/"));
        assert_eq!(hub.pending_nav_for(&tab).map(|p| p.site), Some("tracker.example".to_string()));
        // 人のタブは、止めない
        assert!(hub.navigation_allowed("human-1", "https://tracker.example/"));
        // 許されたら（この1回）、AI が開き直すと開ける
        let id = hub.pending_sends()[0].id.clone();
        assert!(hub.decide_send(&id, true, false));
        assert!(!open(&hub, &grant, "https://tracker.example/").is_error);
        // 実行が終わったら、問いも許しも消える
        assert!(!hub.navigation_allowed(&tab, "https://late.example/"));
        hub.close_run("r1");
        assert!(hub.pending_sends().is_empty());
    }
}
