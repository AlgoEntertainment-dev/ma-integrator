//! 0.6.0（B）：内蔵ブラウザの窓（WebView2）を動かす部品。決まり（どの道具を断るか・タブの持ち主）は maic_core::browser にある。
//!
//! - タブは、アプリの別の窓（名前は ai-… と human-…）。データの置き場所は、アプリ専用のフォルダ（browser-profile）。
//!   PC の Chrome・Edge のデータは、読まない
//! - 動かすのは、アプリの中から（スクリプトの実行と、画面の写し）だけ。デバッグの番号は、開けない
//! - この窓から、アプリのコマンドは呼べない（lib.rs の invoke の入口で断る）

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::time::Duration;

use maic_core::browser::{BrowserDriver, BrowserHub};
use serde::Serialize;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::{require_main, AppState};

/// 内蔵ブラウザの窓の名前の頭（AI のタブ・人のタブ）
pub const AI_PREFIX: &str = "ai-";
pub const HUMAN_PREFIX: &str = "human-";
/// スクリプトの答えを待つ時間の上限
const EVAL_WAIT: Duration = Duration::from_secs(10);
/// 画面の写しを待つ時間の上限
const SHOT_WAIT: Duration = Duration::from_secs(15);

/// 内蔵ブラウザの窓か（アプリのコマンドを呼ばせない窓）
pub fn is_browser_label(label: &str) -> bool {
    label.starts_with(AI_PREFIX) || label.starts_with(HUMAN_PREFIX)
}

/// 0.6.4（B1）：タブごとの、CDP の知らせ（イベント）の受け口。（タブ・知らせの名前）→ 最後に来た中身（取り出したら消す）
type DevtoolsEvents = Arc<Mutex<HashMap<(String, String), Option<String>>>>;

pub struct TauriBrowser {
    app: AppHandle,
    profile: PathBuf,
    hub: Weak<BrowserHub>,
    events: DevtoolsEvents,
}

impl TauriBrowser {
    pub fn new(app: &AppHandle, profile: PathBuf, hub: &Arc<BrowserHub>) -> TauriBrowser {
        TauriBrowser { app: app.clone(), profile, hub: Arc::downgrade(hub), events: Arc::default() }
    }

    fn forget_events(&self, tab: &str) {
        self.events.lock().unwrap().retain(|(t, _), _| t != tab);
    }

    fn window(&self, tab: &str) -> Result<WebviewWindow, String> {
        if !is_browser_label(tab) {
            return Err("browser_bad_tab".into());
        }
        self.app.get_webview_window(tab).ok_or_else(|| "browser_tab_closed".to_string())
    }
}

fn web_url(url: &tauri::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

/// 0.6.11：人のタブの子の窓（ログインの窓など）の名前。`<タブ>-popup-<数>`（human- で始まるので、アプリのコマンドは呼べない）
pub(crate) fn popup_label(tab: &str, n: u64) -> String {
    format!("{tab}-popup-{n}")
}

/// 0.6.11：人のタブが開こうとした新しい窓（Google などでログインする小さい窓）を、子の窓として作る。
/// 同じタブで開くと、ログインの窓が元のページ（window.opener）に答えを返せず、白いまま止まるため。
/// ブラウザの部品の環境（データの置き場所）は、元のタブと同じ（window_features）。開けるのは、ふつうのウェブのページだけ。
/// AI のタブは、今までどおり同じタブで開く（AI が使う窓は、管理しているタブだけ）
fn human_popup(app: &AppHandle, tab: &str, features: tauri::webview::NewWindowFeatures) -> Option<WebviewWindow> {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let label = popup_label(tab, SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let blank: tauri::Url = "about:blank".parse().ok()?;
    let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(blank))
        .window_features(features)
        .title(crate::app::DISPLAY_NAME)
        .min_inner_size(320.0, 240.0)
        .focused(true)
        .on_navigation(|url| web_url(url) || url.as_str() == "about:blank")
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&format!("{title} — {}", crate::app::DISPLAY_NAME));
        })
        .build();
    match result {
        Ok(window) => {
            // ページが window.close() を呼んだら、その窓を閉じる（ログインが終わった窓は、自分で閉じる）
            let target = window.clone();
            let _ = window.with_webview(move |webview| {
                if let Err(e) = close_on_request(webview, target) {
                    eprintln!("内蔵ブラウザ：小さい窓の閉じ方を付けられません（{e}）");
                }
            });
            Some(window)
        }
        Err(e) => {
            eprintln!("内蔵ブラウザ：小さい窓を開けません（{e}）");
            None
        }
    }
}

impl BrowserDriver for TauriBrowser {
    fn ensure_tab(&self, tab: &str, title: &str) -> Result<(), String> {
        if !is_browser_label(tab) {
            return Err("browser_bad_tab".into());
        }
        if self.app.get_webview_window(tab).is_some() {
            return Ok(());
        }
        // 新しい窓には、前の窓の知らせの受け口は付いていない
        self.forget_events(tab);
        let blank: tauri::Url = "about:blank".parse().map_err(|_| "browser_bad_url".to_string())?;
        let app = self.app.clone();
        let label = tab.to_string();
        let hub = self.hub.clone();
        let human = tab.starts_with(HUMAN_PREFIX);
        let (nav_hub, nav_label) = (self.hub.clone(), tab.to_string());
        let mut builder = WebviewWindowBuilder::new(&self.app, tab, WebviewUrl::External(blank));
        // 0.6.3（C）：AI のタブだけ、ページ（と中の枠）から Service Worker を見えなくする（登録の消し方を変えた。人のタブの登録は消さない）
        if !human {
            builder = builder.initialization_script_for_all_frames(maic_core::browser::AI_INIT_JS);
        }
        // 0.6.22：画面の使える広さに収め、真ん中に置く（下が切れないように）
        crate::fit_on_screen(builder)
            .title(format!("{title} — {}", crate::app::DISPLAY_NAME))
            .inner_size(1200.0, 860.0)
            .min_inner_size(360.0, 300.0)
            // AI のタブは、人の手元の作業を邪魔しないよう、前に出さない（見える場所には置く）
            .focused(human)
            // アプリ専用の置き場所（PC のほかのブラウザとも、アプリの画面とも、分ける）
            .data_directory(self.profile.clone())
            .initialization_script(maic_core::browser::INIT_JS)
            // 開けるのは、ふつうのウェブのページだけ（file: などは開かない）。AI のタブは、その作業に許した場所だけ（読み込む前に止める）
            .on_navigation(move |url| (web_url(url) || url.as_str() == "about:blank") && nav_hub.upgrade().is_none_or(|hub| hub.navigation_allowed(&nav_label, url.as_str())))
            // 新しい窓を開こうとしたら、同じタブで開く（管理していない窓を作らない）。
            // 0.6.11：人のタブだけ、小さい窓（ログインの窓など）を、そのタブの子の窓として開く（下の human_popup）
            .on_new_window(move |url, features| {
                if human && web_url(&url) {
                    if let Some(window) = human_popup(&app, &label, features) {
                        return NewWindowResponse::Create { window };
                    }
                }
                if web_url(&url) {
                    if let Some(window) = app.get_webview_window(&label) {
                        let _ = window.navigate(url);
                    }
                }
                NewWindowResponse::Deny
            })
            .on_page_load(move |window, payload| {
                if payload.event() == PageLoadEvent::Finished && web_url(payload.url()) {
                    if let Some(hub) = hub.upgrade() {
                        hub.navigated(window.label(), payload.url().as_str());
                    }
                }
            })
            .build()
            .map_err(|e| format!("browser_window: {e}"))?;
        // 0.6.1（A）：AI のタブは、外のサイトへの「状態を変える通信」を、ブラウザの部品の段階で止めて、人に聞く。
        // 付けられなければ、そのタブは使わせない（閉じる）
        if !human {
            if let Some(window) = self.app.get_webview_window(tab) {
                if let Err(e) = guard_sends(&window, self.app.clone(), self.hub.clone()) {
                    let _ = window.destroy();
                    return Err(format!("browser_guard: {e}"));
                }
                // 0.6.2（E2）・0.6.3（C）：AI のタブでは、Service Worker を使わせない。
                // 0.6.2 は、内蔵ブラウザ全部の登録を消していた（人のタブの登録も消えた）。0.6.3 からは、消さずに、このタブの中だけで止める：
                // このタブの通信は Service Worker を通さない（公式の DevTools の Network.setBypassServiceWorker）・ページから見えなくする（AI_INIT_JS）・
                // 新しく登録させない（held の Service-Worker: script を断る）。どれかが付けられなければ、そのタブは使わせない
                if let Err(e) = self.devtools(tab, "Network.setBypassServiceWorker", r#"{"bypass":true}"#) {
                    let _ = window.destroy();
                    return Err(format!("browser_guard: service_worker: {e}"));
                }
            }
        }
        Ok(())
    }

    fn navigate(&self, tab: &str, url: &str) -> Result<(), String> {
        let parsed: tauri::Url = url.parse().map_err(|_| "browser_bad_url".to_string())?;
        if !web_url(&parsed) && url != "about:blank" {
            return Err("browser_bad_url".into());
        }
        self.window(tab)?.navigate(parsed).map_err(|e| format!("browser_navigate: {e}"))
    }

    fn eval(&self, tab: &str, script: &str) -> Result<String, String> {
        let window = self.window(tab)?;
        let (tx, rx) = mpsc::channel::<String>();
        let tx = std::sync::Mutex::new(tx);
        window
            .eval_with_callback(script, move |answer| {
                let _ = tx.lock().unwrap().send(answer);
            })
            .map_err(|e| format!("browser_eval: {e}"))?;
        rx.recv_timeout(EVAL_WAIT).map_err(|_| "browser_timeout".to_string())
    }

    fn screenshot(&self, tab: &str) -> Result<Vec<u8>, String> {
        let window = self.window(tab)?;
        let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
        window
            .with_webview(move |webview| {
                let result = capture(webview, tx.clone());
                if let Err(e) = result {
                    let _ = tx.send(Err(e));
                }
            })
            .map_err(|e| format!("browser_shot: {e}"))?;
        rx.recv_timeout(SHOT_WAIT).map_err(|_| "browser_timeout".to_string())?
    }

    fn close_tab(&self, tab: &str) {
        self.forget_events(tab);
        if let Ok(window) = self.window(tab) {
            let _ = window.destroy();
        }
        // 0.6.11：そのタブの子の窓（ログインの窓など）も閉じる
        let prefix = format!("{tab}-popup-");
        for (label, window) in self.app.webview_windows() {
            if label.starts_with(&prefix) {
                let _ = window.destroy();
            }
        }
    }

    fn show_tab(&self, tab: &str) {
        if let Ok(window) = self.window(tab) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }

    /// 0.6.3（A）：WebView2 の公式の CallDevToolsProtocolMethod（アプリの中から呼ぶだけ。デバッグの番号は開けない）
    fn devtools(&self, tab: &str, method: &str, params: &str) -> Result<String, String> {
        let window = self.window(tab)?;
        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        let (method, params) = (method.to_string(), params.to_string());
        window
            .with_webview(move |webview| {
                if let Err(e) = devtools_call(webview, &method, &params, tx.clone()) {
                    let _ = tx.send(Err(e));
                }
            })
            .map_err(|e| format!("browser_devtools: {e}"))?;
        rx.recv_timeout(EVAL_WAIT).map_err(|_| "browser_timeout".to_string())?
    }

    /// 0.6.4（B1）：WebView2 の公式の GetDevToolsProtocolEventReceiver で、CDP の知らせを受ける（アプリの中だけ。外の口は開けない）。
    /// 初めて聞いたときに受け口を付ける（そのときは None）。そのあとは、最後に来た中身を取り出す
    fn devtools_event(&self, tab: &str, event: &str) -> Option<String> {
        let key = (tab.to_string(), event.to_string());
        if let Some(slot) = self.events.lock().unwrap().get_mut(&key) {
            return slot.take();
        }
        let window = self.window(tab).ok()?;
        let (tx, rx) = mpsc::channel::<Result<(), String>>();
        let (events, name, label) = (self.events.clone(), event.to_string(), tab.to_string());
        window
            .with_webview(move |webview| {
                let _ = tx.send(devtools_listen(webview, &label, &name, events));
            })
            .ok()?;
        match rx.recv_timeout(EVAL_WAIT) {
            Ok(Ok(())) => {
                self.events.lock().unwrap().entry(key).or_insert(None);
            }
            Ok(Err(e)) => eprintln!("内蔵ブラウザ：知らせを受けられません（{e}）"),
            Err(_) => {}
        }
        None
    }
}

#[cfg(windows)]
fn devtools_listen(webview: tauri::webview::PlatformWebview, tab: &str, event: &str, events: DevtoolsEvents) -> Result<(), String> {
    use webview2_com::{take_pwstr, DevToolsProtocolEventReceivedEventHandler};
    use windows::core::{HSTRING, PWSTR};
    let key = (tab.to_string(), event.to_string());
    unsafe {
        let core = webview.controller().CoreWebView2().map_err(|e| format!("browser_devtools: {e}"))?;
        let receiver = core.GetDevToolsProtocolEventReceiver(&HSTRING::from(event)).map_err(|e| format!("browser_devtools: {e}"))?;
        let mut token = 0i64;
        receiver
            .add_DevToolsProtocolEventReceived(
                &DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut p = PWSTR::null();
                        args.ParameterObjectAsJson(&mut p)?;
                        let json = take_pwstr(p);
                        events.lock().unwrap().insert(key.clone(), Some(json));
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| format!("browser_devtools: {e}"))
    }
}

/// 0.6.11：WebView2 の公式の WindowCloseRequested（ページの window.close()）で、窓を閉じる。
/// 知らせの中で窓を消さないよう、別のスレッドから閉じる（アプリの窓の仕組みを通る）
#[cfg(windows)]
fn close_on_request(webview: tauri::webview::PlatformWebview, window: WebviewWindow) -> Result<(), String> {
    use webview2_com::WindowCloseRequestedEventHandler;
    unsafe {
        let core = webview.controller().CoreWebView2().map_err(|e| format!("browser_close: {e}"))?;
        let mut token = 0i64;
        core.add_WindowCloseRequested(
            &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                let window = window.clone();
                std::thread::spawn(move || {
                    let _ = window.destroy();
                });
                Ok(())
            })),
            &mut token,
        )
        .map_err(|e| format!("browser_close: {e}"))
    }
}

#[cfg(not(windows))]
fn close_on_request(_webview: tauri::webview::PlatformWebview, _window: WebviewWindow) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
fn devtools_listen(_webview: tauri::webview::PlatformWebview, _tab: &str, _event: &str, _events: DevtoolsEvents) -> Result<(), String> {
    Err("unsupported".into())
}

#[cfg(windows)]
fn devtools_call(webview: tauri::webview::PlatformWebview, method: &str, params: &str, tx: mpsc::Sender<Result<String, String>>) -> Result<(), String> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;
    unsafe {
        let core = webview.controller().CoreWebView2().map_err(|e| format!("browser_devtools: {e}"))?;
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |result, json| {
            let _ = tx.send(result.map(|_| json).map_err(|e| format!("browser_devtools: {e}")));
            Ok(())
        }));
        core.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &handler).map_err(|e| format!("browser_devtools: {e}"))
    }
}

#[cfg(not(windows))]
fn devtools_call(_webview: tauri::webview::PlatformWebview, _method: &str, _params: &str, _tx: mpsc::Sender<Result<String, String>>) -> Result<(), String> {
    Err("unsupported".into())
}

/// WebView2 の CapturePreview で、いま見えている画面を PNG にする（窓の中の画面だけ。PC の画面は写さない）
#[cfg(windows)]
fn capture(webview: tauri::webview::PlatformWebview, tx: mpsc::Sender<Result<Vec<u8>, String>>) -> Result<(), String> {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

    unsafe {
        let core = webview.controller().CoreWebView2().map_err(|e| format!("browser_shot: {e}"))?;
        let stream = CreateStreamOnHGlobal(Default::default(), true).map_err(|e| format!("browser_shot: {e}"))?;
        let kept = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            let answer = result.map_err(|e| format!("browser_shot: {e}")).and_then(|_| {
                let mut stat = STATSTG::default();
                kept.Stat(&mut stat, STATFLAG_NONAME).map_err(|e| format!("browser_shot: {e}"))?;
                let size = usize::try_from(stat.cbSize).unwrap_or(0).min(32 * 1024 * 1024);
                kept.Seek(0, STREAM_SEEK_SET, None).map_err(|e| format!("browser_shot: {e}"))?;
                let mut bytes = vec![0u8; size];
                let mut read = 0u32;
                kept.Read(bytes.as_mut_ptr().cast(), size as u32, Some(&mut read)).ok().map_err(|e| format!("browser_shot: {e}"))?;
                bytes.truncate(read as usize);
                Ok(bytes)
            });
            let _ = tx.send(answer);
            Ok(())
        }));
        core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler).map_err(|e| format!("browser_shot: {e}"))
    }
}

/// 0.6.1（A）：AI のタブの、外のサイトへの「状態を変える通信」（POST・PUT・PATCH・DELETE・フォームの送信・アップロード・WebSocket）を、
/// WebView2 の公式の機能（WebResourceRequested と、その遅らせる仕組み〈deferral〉）で捕まえて、人が「許す」を押すまで止めておく。
/// どれを止めるかは maic_core::browser（send_needs_ask）が決める。待つのは、窓の部品の外の糸（窓は固まらない）
#[cfg(windows)]
fn guard_sends(window: &WebviewWindow, app: AppHandle, hub: Weak<BrowserHub>) -> Result<(), String> {
    let label = window.label().to_string();
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    window
        .with_webview(move |webview| {
            let _ = tx.send(unsafe { held::install(webview, app, hub, label) }.map_err(|e| e.to_string()));
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(EVAL_WAIT).map_err(|_| "timeout".to_string())?
}

#[cfg(not(windows))]
fn guard_sends(_window: &WebviewWindow, _app: AppHandle, _hub: Weak<BrowserHub>) -> Result<(), String> {
    Err("unsupported".into())
}

#[cfg(windows)]
mod held {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::Weak;

    use std::path::Path;
    use std::sync::Arc;

    use maic_core::browser::{send_summary, send_wait, BrowserHub, DownloadStart, SendAnswer, SendGate};
    use tauri::AppHandle;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Deferral, ICoreWebView2DownloadOperation, ICoreWebView2DownloadStartingEventArgs, ICoreWebView2_4, COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON, COREWEBVIEW2_DOWNLOAD_STATE,
        COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED, COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED, COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PERMISSION_STATE_DENY,
    };
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment, ICoreWebView2WebResourceRequest, ICoreWebView2WebResourceRequestedEventArgs, ICoreWebView2_2, ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT,
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FETCH, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_PING,
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_WEBSOCKET, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_XML_HTTP_REQUEST, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    };
    use webview2_com::{take_pwstr, WebResourceRequestedEventHandler};
    use webview2_com::{BytesReceivedChangedEventHandler, DownloadStartingEventHandler, NavigationStartingEventHandler, PermissionRequestedEventHandler, StateChangedEventHandler};
    use windows::core::HSTRING;
    use windows::core::{Interface, PWSTR};
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};

    /// 人の答えを待っている通信（窓の糸の中だけで持つ。COM のものは、ほかの糸に渡さない）
    struct Held {
        args: ICoreWebView2WebResourceRequestedEventArgs,
        deferral: ICoreWebView2Deferral,
        env: ICoreWebView2Environment,
    }

    /// 0.6.3（A）：人の答えを待っている、落とす操作（窓の糸の中だけで持つ）
    struct HeldDownload {
        label: String,
        args: ICoreWebView2DownloadStartingEventArgs,
        deferral: ICoreWebView2Deferral,
        op: ICoreWebView2DownloadOperation,
        uri: String,
        suggested: String,
        total: Option<u64>,
    }

    thread_local! {
        static HELD: RefCell<HashMap<String, Held>> = RefCell::new(HashMap::new());
        static HELD_DOWNLOADS: RefCell<HashMap<String, HeldDownload>> = RefCell::new(HashMap::new());
    }

    pub unsafe fn install(webview: tauri::webview::PlatformWebview, app: AppHandle, hub: Weak<BrowserHub>, label: String) -> windows::core::Result<()> {
        let core = webview.controller().CoreWebView2()?;
        // 全部の通信元（ページ・Service Worker・共有ワーカー）を対象にする。
        // 0.6.2（E2）：古い WebView2 で、ワーカーの通信を捕まえられないときは、AI のタブを使わせない（ページの通信だけでは、Service Worker からの送信が抜ける）
        let c22 = core.cast::<ICoreWebView2_22>()?;
        c22.AddWebResourceRequestedFilterWithRequestSourceKinds(windows::core::w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL)?;
        let env = core.cast::<ICoreWebView2_2>()?.Environment()?;
        // 0.6.3（A）：落とすファイルは、作業用のコピーに置く（公式の DownloadStarting。動かせるファイル・大きすぎるものは保存しない。
        // 計画に無いサイトからは、人に聞く）。付けられなければ、そのタブは使わせない
        let (dl_app, dl_hub, dl_label) = (app.clone(), hub.clone(), label.clone());
        let mut dl_token = 0i64;
        core.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
            &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    if let Err(e) = on_download(&dl_app, &dl_hub, &dl_label, &args) {
                        eprintln!("内蔵ブラウザ：落とすファイルを確かめられませんでした（{e}）。止めます");
                        let _ = args.SetCancel(true);
                    }
                }
                Ok(())
            })),
            &mut dl_token,
        )?;
        // 0.6.3（A）：ページから続けて落とすときの「複数のファイルを自動で落とす」の許可は、AI のタブでは許す（落とすファイルは、
        // どれも上の DownloadStarting で、アプリが確かめて、決めた場所に置く）。カメラ・マイク・位置などのほかの許可は、AI のタブでは断る
        let mut perm_token = 0i64;
        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                    args.PermissionKind(&mut kind)?;
                    args.SetState(if kind == COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY })?;
                }
                Ok(())
            })),
            &mut perm_token,
        )?;
        // 0.6.5（ISSUES 268）：AI のタブの中の枠（iframe）は、計画で許したサイトだけ開く（公式の FrameNavigationStarting で、読み込む前に止める）
        if label.starts_with("ai-") {
            let (frame_hub, frame_label) = (hub.clone(), label.clone());
            let mut frame_token = 0i64;
            core.add_FrameNavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let uri = text(|p| args.Uri(p)).unwrap_or_default();
                        let allowed = frame_hub.upgrade().is_none_or(|hub| hub.frame_allowed(&frame_label, &uri));
                        if !allowed {
                            args.SetCancel(true)?;
                        }
                    }
                    Ok(())
                })),
                &mut frame_token,
            )?;
        }
        let mut token = 0i64;
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    // 失敗しても、通信は止めたままにしない（止める側に倒す：答えを待たずに断る）
                    if let Err(e) = on_request(&app, &hub, &label, &env, &args) {
                        eprintln!("内蔵ブラウザ：送信を確かめられませんでした（{e}）。止めます");
                        let _ = block(&env, &args);
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        Ok(())
    }

    unsafe fn text(get: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> windows::core::Result<String> {
        let mut p = PWSTR::null();
        get(&mut p)?;
        Ok(take_pwstr(p))
    }

    unsafe fn on_request(app: &AppHandle, hub: &Weak<BrowserHub>, label: &str, env: &ICoreWebView2Environment, args: &ICoreWebView2WebResourceRequestedEventArgs) -> windows::core::Result<()> {
        let Some(hub) = hub.upgrade() else { return Ok(()) };
        let request = args.Request()?;
        let uri = text(|p| request.Uri(p))?;
        let method = text(|p| request.Method(p))?;
        let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
        args.ResourceContext(&mut context)?;
        let websocket = context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_WEBSOCKET;
        // 0.6.2（E2）：AI のタブでは、Service Worker のスクリプトを読ませない（登録させない）
        if label.starts_with("ai-") {
            let worker = request.Headers().and_then(|h| text(|p| h.GetHeader(windows::core::w!("Service-Worker"), p))).unwrap_or_default();
            if worker.trim().eq_ignore_ascii_case("script") {
                return block(env, args);
            }
        }
        // 0.6.3：移動の関所で止めたページの読み込みが、止める前に出てきたら、ここで断る（相手に届かせない）
        if label.starts_with("ai-") && context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT && hub.navigation_was_refused(label, &uri) {
            return block(env, args);
        }
        // 人のタブ・読むだけの通信は、ここで終わり（中身を読まない）
        if !label.starts_with("ai-") || (!websocket && maic_core::browser::read_only_method(&method)) {
            return Ok(());
        }
        let content_type = request.Headers().and_then(|h| text(|p| h.GetHeader(windows::core::w!("Content-Type"), p))).unwrap_or_default();
        let body = read_body(&request);
        // 送り方は、聞く前に決める（サイトごと許してあって聞かないときも、記録に残す）
        let kind = if websocket {
            "websocket"
        } else if content_type.to_ascii_lowercase().contains("multipart/form-data") && String::from_utf8_lossy(&body).contains("filename=") {
            "upload"
        } else if context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT {
            "form"
        } else if context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FETCH || context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_XML_HTTP_REQUEST {
            "fetch"
        } else if context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_PING {
            "beacon"
        } else {
            "other"
        };
        // 0.6.13：計画のサイトのページからの送信は聞かずに通す・広告と計測は黙って止める・お金や共有やログインと計画に無いサイトは聞く
        let summary = send_summary(&content_type, &body);
        let (run_id, task_id, site, reason) = match hub.send_gate(label, &method, &uri, kind, &summary) {
            SendGate::Free | SendGate::Pass => return Ok(()),
            SendGate::Block => return block(env, args),
            SendGate::Ask { run_id, task_id, site, reason } => (run_id, task_id, site, reason),
        };
        let deferral = args.GetDeferral()?;
        let Some(id) = hub.ask_send_why(label, &run_id, &task_id, &site, &method, &uri, kind, &summary, reason) else {
            // 待ちが多すぎる：聞かずに止める
            let _ = block(env, args);
            return deferral.Complete();
        };
        HELD.with(|h| h.borrow_mut().insert(id.clone(), Held { args: args.clone(), deferral, env: env.clone() }));
        let app = app.clone();
        std::thread::spawn(move || {
            let answer = hub.wait_send(&id, send_wait());
            let _ = app.run_on_main_thread(move || finish(&id, answer));
        });
        Ok(())
    }

    unsafe fn on_download(app: &AppHandle, hub: &Weak<BrowserHub>, label: &str, args: &ICoreWebView2DownloadStartingEventArgs) -> windows::core::Result<()> {
        let Some(hub) = hub.upgrade() else { return args.SetCancel(true) };
        let op = args.DownloadOperation()?;
        let uri = text(|p| op.Uri(p))?;
        let mut total = 0i64;
        let _ = op.TotalBytesToReceive(&mut total);
        let suggested = text(|p| args.ResultFilePath(p))?;
        let total = (total > 0).then_some(total as u64);
        // アプリが置き場所を決める（ブラウザの「ダウンロード」の画面は出さない）
        args.SetHandled(true)?;
        match hub.download_starting(label, &uri, &suggested, total, false) {
            DownloadStart::Save { id, path } => save_download(&hub, args, &op, &id, &path),
            DownloadStart::Refuse(_) => args.SetCancel(true),
            DownloadStart::Ask { ask } => {
                let deferral = args.GetDeferral()?;
                HELD_DOWNLOADS.with(|h| {
                    h.borrow_mut().insert(ask.clone(), HeldDownload { label: label.to_string(), args: args.clone(), deferral, op: op.clone(), uri: uri.clone(), suggested: suggested.clone(), total })
                });
                let app = app.clone();
                std::thread::spawn(move || {
                    let answer = hub.wait_send(&ask, send_wait());
                    let _ = app.run_on_main_thread(move || finish_download(&hub, &ask, answer));
                });
                Ok(())
            }
        }
    }

    /// 落とすことへの、人の答えが出た
    fn finish_download(hub: &Arc<BrowserHub>, ask: &str, answer: SendAnswer) {
        let Some(h) = HELD_DOWNLOADS.with(|held| held.borrow_mut().remove(ask)) else { return };
        unsafe {
            if answer.allowed() {
                match hub.download_starting(&h.label, &h.uri, &h.suggested, h.total, true) {
                    DownloadStart::Save { id, path } => {
                        if save_download(hub, &h.args, &h.op, &id, &path).is_err() {
                            let _ = h.args.SetCancel(true);
                        }
                    }
                    _ => {
                        let _ = h.args.SetCancel(true);
                    }
                }
            } else {
                hub.download_refused_after_ask(&h.label, &h.uri, &h.suggested, answer);
                let _ = h.args.SetCancel(true);
            }
            let _ = h.deferral.Complete();
        }
    }

    /// 置き場所を決めて、大きさの上限と、終わったことを見張る
    unsafe fn save_download(hub: &Arc<BrowserHub>, args: &ICoreWebView2DownloadStartingEventArgs, op: &ICoreWebView2DownloadOperation, id: &str, path: &Path) -> windows::core::Result<()> {
        args.SetResultFilePath(&HSTRING::from(path.as_os_str()))?;
        let (progress_hub, progress_id) = (Arc::downgrade(hub), id.to_string());
        let mut token = 0i64;
        op.add_BytesReceivedChanged(
            &BytesReceivedChangedEventHandler::create(Box::new(move |op, _| {
                if let (Some(op), Some(hub)) = (op, progress_hub.upgrade()) {
                    let mut received = 0i64;
                    op.BytesReceived(&mut received)?;
                    if !hub.download_progress_ok(&progress_id, received.max(0) as u64) {
                        op.Cancel()?;
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        let (state_hub, state_id) = (Arc::downgrade(hub), id.to_string());
        let mut token = 0i64;
        op.add_StateChanged(
            &StateChangedEventHandler::create(Box::new(move |op, _| {
                let (Some(op), Some(hub)) = (op, state_hub.upgrade()) else { return Ok(()) };
                let mut state = COREWEBVIEW2_DOWNLOAD_STATE::default();
                op.State(&mut state)?;
                if state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
                    hub.download_finished(&state_id, true, "");
                } else if state == COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED {
                    let mut reason = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON::default();
                    let _ = op.InterruptReason(&mut reason);
                    eprintln!("内蔵ブラウザ：落とすファイルが、途中で止まりました（理由の番号 {}）", reason.0);
                    hub.download_finished(&state_id, false, &format!("interrupted {}", reason.0));
                }
                Ok(())
            })),
            &mut token,
        )?;
        Ok(())
    }

    /// 人の答えが出た：止めるなら、アプリの文の答え（403）に差し替える。どちらでも、遅らせていた通信を進める
    fn finish(id: &str, answer: SendAnswer) {
        let Some(held) = HELD.with(|h| h.borrow_mut().remove(id)) else { return };
        unsafe {
            if !answer.allowed() {
                let _ = block_with(&held.env, &held.args, answer == SendAnswer::Timeout);
            }
            let _ = held.deferral.Complete();
        }
    }

    /// 通信を、アプリの文の答え（403）に差し替える（相手には届かない）
    unsafe fn block(env: &ICoreWebView2Environment, args: &ICoreWebView2WebResourceRequestedEventArgs) -> windows::core::Result<()> {
        block_with(env, args, false)
    }

    /// 0.6.2（E3）：答えが無かったときは、そう分かる文にする（AI がページを読んだときにも分かるよう、英語も添える）
    unsafe fn block_with(env: &ICoreWebView2Environment, args: &ICoreWebView2WebResourceRequestedEventArgs, timeout: bool) -> windows::core::Result<()> {
        let (ja, en) = if timeout {
            ("人の答えが無かったので、送信は止めました（相手には届いていません）。", "The person did not answer in time, so the app stopped this send. It was NOT sent.")
        } else {
            ("人が許していないので、送信は止めました（相手には届いていません）。", "The person did not allow this send, so the app stopped it. It was NOT sent.")
        };
        let page = format!("<!doctype html><meta charset=\"utf-8\"><title>止めました</title><div style=\"font-family:sans-serif;padding:24px\"><p>{name}：AI が操作しているタブからの送信を、止めました。{ja}</p><p lang=\"en\">{en}</p></div>", name = crate::app::DISPLAY_NAME);
        let stream = CreateStreamOnHGlobal(Default::default(), true)?;
        stream.Write(page.as_ptr().cast(), page.len() as u32, None).ok()?;
        stream.Seek(0, STREAM_SEEK_SET, None)?;
        let response = env.CreateWebResourceResponse(&stream, 403, windows::core::w!("Forbidden"), windows::core::w!("Content-Type: text/html; charset=utf-8"))?;
        args.SetResponse(&response)
    }

    /// 送る中身の頭の部分（16KB まで）。元の流れの読む位置は動かさない（写しで読む）
    unsafe fn read_body(request: &ICoreWebView2WebResourceRequest) -> Vec<u8> {
        let Ok(stream) = request.Content() else { return Vec::new() };
        let copy: IStream = match stream.Clone() {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
        let _ = copy.Seek(0, STREAM_SEEK_SET, None);
        let mut buf = vec![0u8; 16 * 1024];
        let mut read = 0u32;
        if copy.Read(buf.as_mut_ptr().cast(), buf.len() as u32, Some(&mut read)).is_err() {
            return Vec::new();
        }
        buf.truncate(read as usize);
        buf
    }
}

#[cfg(not(windows))]
fn capture(_webview: tauri::webview::PlatformWebview, _tx: mpsc::Sender<Result<Vec<u8>, String>>) -> Result<(), String> {
    Err("browser_shot_unsupported".into())
}

// ---- 人が使うコマンド（画面の窓からだけ） ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserView {
    enabled: bool,
    /// この版で、窓を動かせるか
    available: bool,
    tabs: Vec<maic_core::browser::TabView>,
    /// 人がこの内蔵ブラウザで開いたことのあるサイト（ログインしているかもしれない）
    human_sites: Vec<String>,
    /// 0.6.1（A）：AI のタブからの送信で、人に聞いているもの・最近の答え
    pending_sends: Vec<maic_core::browser::PendingSend>,
    recent_sends: Vec<maic_core::browser::SendRecord>,
    /// 0.6.3（B）：人の答えを待つ時間（秒。帯に、そのまま出す）
    send_wait_secs: u64,
    /// 0.6.3（A）：最近、AI のタブで落としたファイル
    downloads: Vec<maic_core::browser::DownloadRecord>,
}

fn view(state: &AppState) -> BrowserView {
    let hub = &state.browser;
    BrowserView {
        enabled: hub.enabled(),
        available: cfg!(windows),
        tabs: hub.tabs(),
        human_sites: hub.human_sites(),
        pending_sends: hub.pending_sends(),
        recent_sends: hub.recent_sends(),
        send_wait_secs: hub.send_wait_secs(),
        downloads: hub.recent_downloads(),
    }
}

#[tauri::command]
pub async fn browser_status(window: WebviewWindow, state: State<'_, AppState>) -> Result<BrowserView, String> {
    require_main(&window)?;
    Ok(view(&state))
}

/// 内蔵ブラウザを使えるようにする・やめる（既定は、使わない）。やめると、開いているタブを全部閉じる
#[tauri::command]
pub async fn browser_set_enabled(window: WebviewWindow, state: State<'_, AppState>, enabled: bool) -> Result<BrowserView, String> {
    require_main(&window)?;
    let config = {
        let mut config = state.config.lock().unwrap();
        config.builtin_browser = enabled;
        config.clone()
    };
    state.host.storage.save_config(&config)?;
    state.browser.set_enabled(enabled);
    if !enabled {
        let hub = state.browser.clone();
        let tabs: Vec<String> = hub.tabs().into_iter().map(|t| t.tab).collect();
        tauri::async_runtime::spawn_blocking(move || tabs.iter().for_each(|t| hub.close_tab(t))).await.map_err(|_| "browser_failed".to_string())?;
    }
    Ok(view(&state))
}

/// 人のタブを開く（ログインなどは、人がその窓でする）
#[tauri::command]
pub async fn browser_open(window: WebviewWindow, state: State<'_, AppState>, url: String) -> Result<BrowserView, String> {
    require_main(&window)?;
    let hub = state.browser.clone();
    tauri::async_runtime::spawn_blocking(move || hub.open_human(&url)).await.map_err(|_| "browser_failed".to_string())??;
    Ok(view(&state))
}

/// タブに、することを頼む：show（前に出す）・stop（AI を止める）・resume（AI に戻す）・close（閉じる）
#[tauri::command]
pub async fn browser_tab(window: WebviewWindow, state: State<'_, AppState>, tab: String, action: String) -> Result<BrowserView, String> {
    require_main(&window)?;
    if !is_browser_label(&tab) {
        return Err("bad_arguments".into());
    }
    let hub = state.browser.clone();
    tauri::async_runtime::spawn_blocking(move || match action.as_str() {
        "show" => {
            hub.show_tab(&tab);
            Ok(())
        }
        "stop" => hub.stop_tab(&tab).then_some(()).ok_or_else(|| "browser_not_ai_tab".to_string()),
        "resume" => hub.resume_tab(&tab).then_some(()).ok_or_else(|| "browser_not_paused".to_string()),
        "close" => {
            hub.close_tab(&tab);
            Ok(())
        }
        _ => Err("bad_arguments".to_string()),
    })
    .await
    .map_err(|_| "browser_failed".to_string())??;
    Ok(view(&state))
}

/// 0.6.24：画面を並べる。アプリの窓を、いまの画面の左半分に、そのタブの窓を右半分に置く（使える広さの中。タスクバーは隠さない）。画面の窓からだけ
#[tauri::command]
pub async fn browser_tile(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, tab: String) -> Result<(), String> {
    require_main(&window)?;
    if !is_browser_label(&tab) || !state.browser.tabs().iter().any(|t| t.tab == tab) {
        return Err("browser_tab_closed".into());
    }
    let browser = app.get_webview_window(&tab).ok_or_else(|| "browser_tab_closed".to_string())?;
    let monitor = window.current_monitor().map_err(|e| format!("browser_tile: {e}"))?.ok_or_else(|| "browser_tile: no monitor".to_string())?;
    let area = *monitor.work_area();
    let left = area.size.width / 2;
    let right = area.size.width - left;
    for (w, x, width) in [(&window, area.position.x, left), (&browser, area.position.x + left as i32, right)] {
        let _ = w.unminimize();
        let _ = w.unmaximize();
        let _ = w.show();
        // 置く大きさは、枠（題の帯など）を含めた外側で合わせる
        let (outer, inner) = (w.outer_size().map_err(|e| format!("browser_tile: {e}"))?, w.inner_size().map_err(|e| format!("browser_tile: {e}"))?);
        let (dw, dh) = (outer.width.saturating_sub(inner.width), outer.height.saturating_sub(inner.height));
        w.set_position(tauri::PhysicalPosition::new(x, area.position.y)).map_err(|e| format!("browser_tile: {e}"))?;
        w.set_size(tauri::PhysicalSize::new(width.saturating_sub(dw).max(200), area.size.height.saturating_sub(dh).max(200))).map_err(|e| format!("browser_tile: {e}"))?;
    }
    Ok(())
}

/// 0.6.24：デザインモード。人のタブで、ページの部品を選ぶ。action は start・poll・stop。画面の窓からだけ
#[tauri::command]
pub async fn browser_pick(window: WebviewWindow, state: State<'_, AppState>, tab: String, action: String) -> Result<maic_core::browser::PickView, String> {
    require_main(&window)?;
    if !tab.starts_with(HUMAN_PREFIX) || tab.len() > 40 {
        return Err("browser_not_human_tab".into());
    }
    let hub = state.browser.clone();
    tauri::async_runtime::spawn_blocking(move || hub.pick(&tab, &action)).await.map_err(|_| "browser_failed".to_string())?
}

/// 0.6.1（A）：AI のタブからの送信に答える。allow（許す）・site（この作業の間、このサイトへの送信は許す）。画面の窓からだけ
#[tauri::command]
pub async fn browser_send(window: WebviewWindow, state: State<'_, AppState>, id: String, allow: bool, site: bool) -> Result<BrowserView, String> {
    require_main(&window)?;
    if id.is_empty() || id.len() > 40 || !state.browser.decide_send(&id, allow, site) {
        return Err("browser_send_gone".into());
    }
    Ok(view(&state))
}

/// 0.6.12（ISSUES 323）：そのタブの、ページが自分で出す裏の送信を、まとめて止める。quiet なら、その作業の間、これからの裏の送信も聞かずに止める
#[tauri::command]
pub async fn browser_send_background(window: WebviewWindow, state: State<'_, AppState>, tab: String, quiet: bool) -> Result<BrowserView, String> {
    require_main(&window)?;
    if tab.is_empty() || tab.len() > 120 {
        return Err("browser_send_gone".into());
    }
    state.browser.deny_background(&tab, quiet);
    Ok(view(&state))
}

/// 「ログインしているかもしれないサイト」の控えを消す。clear_data なら、内蔵ブラウザのデータ（クッキーなど）も消す
#[tauri::command]
pub async fn browser_forget(window: WebviewWindow, app: AppHandle, state: State<'_, AppState>, clear_data: bool) -> Result<BrowserView, String> {
    require_main(&window)?;
    state.browser.forget_human_sites();
    if clear_data {
        // 開いているタブがあれば、その窓から消す（同じ置き場所を使うので、全部のタブに効く）
        let open = state.browser.tabs().into_iter().find_map(|t| app.get_webview_window(&t.tab));
        match open {
            Some(w) => w.clear_all_browsing_data().map_err(|e| format!("browser_clear: {e}"))?,
            // 開いているタブが無ければ、置き場所のフォルダごと消す（アプリ専用のフォルダだけ）
            None => {
                let profile = app.path().app_data_dir().map_err(|e| format!("browser_clear: {e}"))?.join("browser-profile");
                if profile.exists() {
                    std::fs::remove_dir_all(&profile).map_err(|_| "browser_clear_busy".to_string())?;
                }
            }
        }
    }
    Ok(view(&state))
}

// ---- 0.6.65：保管したログインと、コードのメールの受け箱（設定の画面から） ----
// パスワード・アプリ パスワードは、受け取って OS の安全な保存場所に入れるだけ。画面には返さない

fn vault_of(state: &AppState) -> Result<Arc<maic_core::vault::Vault>, String> {
    state.browser.vault().ok_or_else(|| "vault_unavailable".to_string())
}

#[tauri::command]
pub async fn vault_get(window: WebviewWindow, state: State<'_, AppState>) -> Result<maic_core::vault::VaultView, String> {
    require_main(&window)?;
    Ok(vault_of(&state)?.view())
}

#[tauri::command]
pub async fn vault_add_login(window: WebviewWindow, state: State<'_, AppState>, login: maic_core::vault::NewLogin) -> Result<maic_core::vault::VaultView, String> {
    require_main(&window)?;
    let vault = vault_of(&state)?;
    tauri::async_runtime::spawn_blocking(move || vault.add_login(login)).await.map_err(|_| "vault_failed".to_string())?
}

#[tauri::command]
pub async fn vault_remove_login(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<maic_core::vault::VaultView, String> {
    require_main(&window)?;
    let vault = vault_of(&state)?;
    tauri::async_runtime::spawn_blocking(move || vault.remove_login(&id)).await.map_err(|_| "vault_failed".to_string())?
}

#[tauri::command]
pub async fn vault_add_mailbox(window: WebviewWindow, state: State<'_, AppState>, mailbox: maic_core::vault::NewMailbox) -> Result<maic_core::vault::VaultView, String> {
    require_main(&window)?;
    let vault = vault_of(&state)?;
    tauri::async_runtime::spawn_blocking(move || vault.add_mailbox(mailbox)).await.map_err(|_| "vault_failed".to_string())?
}

#[tauri::command]
pub async fn vault_remove_mailbox(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<maic_core::vault::VaultView, String> {
    require_main(&window)?;
    let vault = vault_of(&state)?;
    tauri::async_runtime::spawn_blocking(move || vault.remove_mailbox(&id)).await.map_err(|_| "vault_failed".to_string())?
}

/// 0.6.65：出来事で動かす。保管した受け箱から、決めた送り主のメールを読む（読むだけ。既読にしない。since はエポックからの秒）
#[tauri::command]
pub async fn vault_watch_mail(
    window: WebviewWindow,
    state: State<'_, AppState>,
    mailbox_id: String,
    sender: String,
    since: u64,
    skip: Vec<u64>,
    limit: Option<u32>,
) -> Result<Vec<maic_core::vault::imap::MailItem>, String> {
    // 確かめるのは、エンジンの窓（コアが動くところ）だけ。画面の窓・ほかのページからは読めない
    crate::require_host(&window)?;
    let vault = vault_of(&state)?;
    let skip: Vec<u64> = skip.into_iter().take(500).collect();
    // 0.8.46：数を決めなければ、前と同じ 8 通
    let limit = limit.map_or(8, |n| n as usize);
    tauri::async_runtime::spawn_blocking(move || vault.list_mail(&mailbox_id, &sender, since, &skip, limit)).await.map_err(|_| "vault_failed".to_string())?
}

/// 受け箱に入れるかを試す（読むだけ。受信箱のメールの数）
#[tauri::command]
pub async fn vault_test_mailbox(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<u32, String> {
    require_main(&window)?;
    let vault = vault_of(&state)?;
    tauri::async_runtime::spawn_blocking(move || vault.test_mailbox(&id)).await.map_err(|_| "vault_failed".to_string())?
}
