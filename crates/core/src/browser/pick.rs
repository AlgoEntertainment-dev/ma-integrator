//! 0.6.24：デザインモード。人のタブで、ページの部品をクリックすると、その部品の HTML・見た目・場所の名前を、会話の欄に入れる。
//!
//! - 使えるのは、人のタブだけ（AI のタブでは使わない）。始める・様子を聞く・やめるは、アプリの画面からだけ（ブラウザの窓からは呼べない）
//! - ページの中に、選ぶためのスクリプトを入れる（枠を出す・クリックを止める・Esc でやめる）。人の本物のクリックだけを受ける
//! - 選んだものは、ページの中の変数に置く。アプリが、ときどき取りに行く（ページから、アプリに送る口は作らない）
//! - ページは、その変数を書きかえられる。なので、入れるのは、人が送る前に見て直せる、会話の欄だけ。長さも切る

use serde::Serialize;
use serde_json::Value;

use super::{BrowserHub, Owner};

/// 選び始める：枠を出して、人のクリックを待つ
pub const PICK_JS: &str = r#"/*maic:pick*/(() => {
  if (window.__maicPickStop) window.__maicPickStop();
  window.__maicPicked = null;
  const root = document.body || document.documentElement;
  if (!root) return false;
  const box = document.createElement('div');
  box.setAttribute('data-maic-pick', '1');
  box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,.12);border-radius:2px;display:none;box-sizing:border-box';
  const tip = document.createElement('div');
  tip.setAttribute('data-maic-pick', '1');
  tip.textContent = '部品をクリックすると、アプリの会話の欄に入ります（Esc でやめる）';
  tip.style.cssText = 'position:fixed;z-index:2147483647;top:8px;left:50%;transform:translateX(-50%);background:#1e293b;color:#fff;font:13px/1.4 sans-serif;padding:6px 10px;border-radius:6px;pointer-events:none';
  root.append(box, tip);
  let current = null;
  const mine = (el) => !!(el && el.closest && el.closest('[data-maic-pick]'));
  const safe = /^[A-Za-z_-][A-Za-z0-9_-]*$/;
  const cssPath = (el) => {
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && parts.length < 6) {
      if (n.id && safe.test(n.id)) { parts.unshift('#' + n.id); break; }
      let s = n.tagName.toLowerCase();
      const cls = Array.from(n.classList || []).filter((c) => safe.test(c)).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      const p = n.parentElement;
      if (p) {
        const same = Array.from(p.children).filter((c) => c.tagName === n.tagName);
        if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(n) + 1) + ')';
      }
      parts.unshift(s);
      n = p;
    }
    return parts.join(' > ');
  };
  const keys = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight', 'line-height', 'text-align', 'border', 'border-radius', 'box-shadow', 'gap', 'flex-direction', 'justify-content', 'align-items', 'opacity'];
  const skip = ['', 'none', 'normal', 'auto', '0px', 'rgba(0, 0, 0, 0)', 'static', '0px none rgb(0, 0, 0)'];
  const styleOf = (el) => {
    const cs = getComputedStyle(el);
    return keys.map((k) => [k, cs.getPropertyValue(k).trim()]).filter((kv) => !skip.includes(kv[1])).map((kv) => kv[0] + ': ' + kv[1]).join('; ');
  };
  const on = [];
  const stop = () => {
    for (const [t, f] of on) window.removeEventListener(t, f, true);
    box.remove();
    tip.remove();
    window.__maicPickStop = null;
  };
  const block = (e) => { if (!e.isTrusted) return; e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
  const move = (e) => {
    if (!e.isTrusted) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || mine(el)) return;
    current = el;
    const r = el.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
  };
  const click = (e) => {
    if (!e.isTrusted) return;
    block(e);
    const el = document.elementFromPoint(e.clientX, e.clientY) || current;
    if (!el || mine(el)) return;
    const r = el.getBoundingClientRect();
    window.__maicPicked = JSON.stringify({
      url: location.href,
      title: document.title,
      selector: cssPath(el),
      tag: el.tagName.toLowerCase(),
      html: (el.outerHTML || '').slice(0, 8000),
      text: (el.innerText || '').slice(0, 600),
      style: styleOf(el),
      size: Math.round(r.width) + 'x' + Math.round(r.height),
    });
    stop();
  };
  const key = (e) => {
    if (!e.isTrusted || e.key !== 'Escape') return;
    block(e);
    window.__maicPicked = JSON.stringify({ cancelled: true });
    stop();
  };
  on.push(['mousemove', move], ['click', click], ['mousedown', block], ['mouseup', block], ['pointerdown', block], ['pointerup', block], ['auxclick', block], ['keydown', key]);
  for (const [t, f] of on) window.addEventListener(t, f, true);
  window.__maicPickStop = stop;
  return true;
})()"#;

/// 様子を聞く：選んだもの（あれば取り出して消す）と、まだ選んでいる途中か
pub const PICK_TAKE_JS: &str = r#"/*maic:pick-take*/(() => {
  const picked = window.__maicPicked || null;
  window.__maicPicked = null;
  return { picked: typeof picked === 'string' ? picked : null, active: typeof window.__maicPickStop === 'function' };
})()"#;

/// やめる：枠を消して、クリックを止めるのをやめる
pub const PICK_STOP_JS: &str = r#"/*maic:pick-stop*/(() => {
  if (typeof window.__maicPickStop === 'function') window.__maicPickStop();
  window.__maicPicked = null;
  return true;
})()"#;

/// 会話の欄に入れる長さの上限（字数）
const MAX_HTML: usize = 6000;
const MAX_TEXT: usize = 500;
const MAX_STYLE: usize = 1500;
const MAX_SHORT: usize = 300;
const MAX_URL: usize = 1000;

/// 選んだ部品（画面に返す。どれも、ページが書いた文字なので、長さを切ってある）
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedElement {
    pub url: String,
    pub title: String,
    pub selector: String,
    pub tag: String,
    pub html: String,
    pub text: String,
    pub style: String,
    pub size: String,
}

/// 選ぶ様子：waiting（選んでいる途中）・picked（選んだ）・cancelled（やめた）・lost（ページが変わって、選ぶのが消えた）
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickView {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element: Option<PickedElement>,
}

impl PickView {
    fn of(status: &'static str) -> PickView {
        PickView { status, element: None }
    }
}

/// 字数で切る（文字の途中では切らない）。制御文字は、改行とタブのほかは落とす
fn cut(v: Option<&Value>, max: usize) -> String {
    let s = v.and_then(Value::as_str).unwrap_or_default();
    s.chars().filter(|c| !c.is_control() || *c == '\n' || *c == '\t').take(max).collect()
}

/// 様子を聞いた答え（PICK_TAKE_JS の JSON）を読む
pub fn read_pick(raw: &str) -> PickView {
    let Ok(answer) = serde_json::from_str::<Value>(raw) else { return PickView::of("lost") };
    let active = answer.get("active").and_then(Value::as_bool).unwrap_or(false);
    let Some(picked) = answer.get("picked").and_then(Value::as_str).filter(|s| s.len() <= 64 * 1024).and_then(|s| serde_json::from_str::<Value>(s).ok()) else {
        return PickView::of(if active { "waiting" } else { "lost" });
    };
    if picked.get("cancelled").and_then(Value::as_bool) == Some(true) {
        return PickView::of("cancelled");
    }
    let url = cut(picked.get("url"), MAX_URL);
    let element = PickedElement {
        // http・https のページだけ（ほかは出さない）
        url: if url.starts_with("http://") || url.starts_with("https://") { url } else { String::new() },
        title: cut(picked.get("title"), MAX_SHORT),
        selector: cut(picked.get("selector"), MAX_SHORT),
        tag: cut(picked.get("tag"), 40),
        html: cut(picked.get("html"), MAX_HTML),
        text: cut(picked.get("text"), MAX_TEXT),
        style: cut(picked.get("style"), MAX_STYLE),
        size: cut(picked.get("size"), 40),
    };
    if element.html.is_empty() && element.selector.is_empty() {
        return PickView::of("lost");
    }
    PickView { status: "picked", element: Some(element) }
}

impl BrowserHub {
    /// 0.6.24：デザインモード。action は start（選び始める・タブを前に出す）・poll（様子を聞く）・stop（やめる）。人のタブだけ
    pub fn pick(&self, tab: &str, action: &str) -> Result<PickView, String> {
        if !self.enabled() {
            return Err("browser_off".into());
        }
        let human = matches!(self.tabs.lock().unwrap().get(tab).map(|t| &t.owner), Some(Owner::Human));
        if !human {
            return Err("browser_not_human_tab".into());
        }
        let driver = self.driver().ok_or("browser_unavailable")?;
        match action {
            "start" => {
                let ok = driver.eval(tab, PICK_JS)?;
                if ok.trim() != "true" {
                    return Err("browser_pick_failed".into());
                }
                driver.show_tab(tab);
                Ok(PickView::of("waiting"))
            }
            "poll" => Ok(read_pick(&driver.eval(tab, PICK_TAKE_JS)?)),
            "stop" => {
                let _ = driver.eval(tab, PICK_STOP_JS);
                Ok(PickView::of("cancelled"))
            }
            _ => Err("bad_arguments".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::BrowserDriver;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    /// 偽物の窓（動かしたスクリプトを覚える。様子を聞かれたら、決めた答えを返す）
    #[derive(Default)]
    struct Fake {
        scripts: Mutex<Vec<String>>,
        answer: Mutex<String>,
        shown: Mutex<Vec<String>>,
    }

    impl BrowserDriver for Fake {
        fn ensure_tab(&self, _tab: &str, _title: &str) -> Result<(), String> {
            Ok(())
        }
        fn navigate(&self, _tab: &str, _url: &str) -> Result<(), String> {
            Ok(())
        }
        fn eval(&self, _tab: &str, script: &str) -> Result<String, String> {
            self.scripts.lock().unwrap().push(script.chars().take(30).collect());
            if script.starts_with("/*maic:pick*/") {
                return Ok("true".into());
            }
            if script.starts_with("/*maic:pick-take*/") {
                return Ok(self.answer.lock().unwrap().clone());
            }
            Ok("true".into())
        }
        fn screenshot(&self, _tab: &str) -> Result<Vec<u8>, String> {
            Ok(Vec::new())
        }
        fn close_tab(&self, _tab: &str) {}
        fn show_tab(&self, tab: &str) {
            self.shown.lock().unwrap().push(tab.to_string());
        }
    }

    fn setup() -> (Arc<BrowserHub>, Arc<Fake>, String) {
        let hub = BrowserHub::new(None);
        let fake = Arc::new(Fake::default());
        hub.set_driver(fake.clone());
        hub.set_enabled(true);
        let tab = hub.open_human("https://shop.example/").unwrap();
        (hub, fake, tab)
    }

    fn picked(v: Value) -> String {
        json!({ "picked": v.to_string(), "active": false }).to_string()
    }

    #[test]
    fn picking_works_only_in_a_human_tab_and_shows_the_tab() {
        let (hub, fake, tab) = setup();
        assert_eq!(hub.pick(&tab, "start").unwrap().status, "waiting");
        assert_eq!(*fake.shown.lock().unwrap(), vec![tab.clone()]);
        assert!(fake.scripts.lock().unwrap().iter().any(|s| s.starts_with("/*maic:pick*/")));
        // AI のタブ・知らないタブでは、使えない
        assert_eq!(hub.pick("ai-r1-t1", "start").unwrap_err(), "browser_not_human_tab");
        assert_eq!(hub.pick("human-99", "poll").unwrap_err(), "browser_not_human_tab");
        assert_eq!(hub.pick(&tab, "eval").unwrap_err(), "bad_arguments");
        // 使えるようにしていないときは、使えない
        hub.set_enabled(false);
        assert_eq!(hub.pick(&tab, "start").unwrap_err(), "browser_off");
    }

    #[test]
    fn the_picked_element_comes_back_once_with_its_html_style_and_selector() {
        let (hub, fake, tab) = setup();
        hub.pick(&tab, "start").unwrap();
        *fake.answer.lock().unwrap() = json!({ "picked": null, "active": true }).to_string();
        assert_eq!(hub.pick(&tab, "poll").unwrap(), PickView::of("waiting"));
        *fake.answer.lock().unwrap() = picked(json!({
            "url": "https://shop.example/cart",
            "title": "カート",
            "selector": "#buy > button.primary",
            "tag": "button",
            "html": "<button class=\"primary\">買う</button>",
            "text": "買う",
            "style": "color: rgb(255, 255, 255); background-color: rgb(37, 99, 235)",
            "size": "120x40",
        }));
        let view = hub.pick(&tab, "poll").unwrap();
        assert_eq!(view.status, "picked");
        let el = view.element.unwrap();
        assert_eq!(el.selector, "#buy > button.primary");
        assert_eq!(el.html, "<button class=\"primary\">買う</button>");
        assert_eq!(el.url, "https://shop.example/cart");
        assert!(el.style.contains("background-color"));
    }

    #[test]
    fn cancelled_lost_and_odd_answers_are_read_safely() {
        assert_eq!(read_pick(&picked(json!({ "cancelled": true }))).status, "cancelled");
        // ページが変わって、選ぶのが消えた
        assert_eq!(read_pick(&json!({ "picked": null, "active": false }).to_string()).status, "lost");
        assert_eq!(read_pick("not json").status, "lost");
        assert_eq!(read_pick(&json!({ "picked": "{oops", "active": true }).to_string()).status, "waiting");
        // 長すぎるものは切る。http・https でない場所は出さない。制御文字は落とす
        let long = "a".repeat(20_000);
        let view = read_pick(&picked(json!({ "url": "javascript:alert(1)", "selector": "div", "html": long, "text": "x\u{0007}y\nz" })));
        let el = view.element.unwrap();
        assert_eq!(el.html.chars().count(), MAX_HTML);
        assert_eq!(el.url, "");
        assert_eq!(el.text, "xy\nz");
        // HTML も場所も無いものは、選べていない
        assert_eq!(read_pick(&picked(json!({ "url": "https://a.example/" }))).status, "lost");
    }

    #[test]
    fn the_scripts_take_only_real_clicks_and_never_call_the_app() {
        for s in [PICK_JS, PICK_TAKE_JS, PICK_STOP_JS] {
            assert!(!s.contains("__TAURI"), "アプリの口を使わない");
            assert!(!s.contains("fetch("), "外へ送らない");
            assert!(!s.contains("postMessage"), "ほかの窓へ送らない");
        }
        assert!(PICK_JS.contains("e.isTrusted"));
        assert!(PICK_JS.contains("'Escape'"));
    }
}
