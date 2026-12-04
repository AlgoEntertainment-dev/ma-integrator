//! 0.6.65：保管したログインで入る（login）と、メールで届いたワンタイムのコードを入れる（fill_code）。
//!
//! - 持ち主が設定で保管したサイトのページ（https。この PC の中は試しのため http も）で、AI のタブにいるときだけ
//! - ユーザー名・パスワード・コードは、アプリが欄に入れて、アプリが送る。AI には返さない（道具の答え・記録に出さない）。
//!   入れた欄には印（data-maic-secret）を付け、read では値を出さず、道具の終わりに値を消す（「パスワードを見せる」を押されても、写しに出ない）
//! - アプリが送った直後（ほかの AI の操作が入るまで、VAULT_WINDOW のうち）の、そのサイトへのログインの送信は、人に聞かずに通す。
//!   お金・共有・削除の送信は、今までどおり聞く。AI がそのあと何かを押したら、ふだんの決まりに戻る（アカウントの設定の変更は聞く）

use super::*;
use crate::vault::{site_matches, LoginEntry, Vault};

/// アプリが送ってから、そのサイトへのログインの送信を通す時間
pub(super) const VAULT_WINDOW: Duration = Duration::from_secs(60);
/// AI の操作の名前（送信の関所で、アプリが送ったものと見分ける）
pub(super) const LOGIN_LABEL: &str = "ログイン（保管した情報）";
pub(super) const CODE_LABEL: &str = "ワンタイムのコード（メール）";
/// コードのメールを待つ時間の上限と、読み直す間隔
const CODE_WAIT: Duration = Duration::from_secs(90);
const CODE_POLL: Duration = Duration::from_secs(5);
/// 2段階のログイン（名前 → 次へ → パスワード）で、パスワードの欄が出るのを待つ時間
const STEP_WAIT: Duration = Duration::from_secs(10);

/// 道具の名前（保管したログインがあるときだけ見せる）
pub const VAULT_TOOLS: [&str; 2] = ["login", "fill_code"];

/// そのタブで、最後に保管した情報を使ったとき
#[derive(Debug, Clone)]
pub(super) struct VaultMark {
    pub at: Instant,
    pub site: String,
    pub entry: String,
    /// エポックからの秒（この時刻より後に届いたメールだけ、コードに使う）
    pub epoch: u64,
    /// もう入れたコード
    pub used: Vec<String>,
}

fn epoch_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// 保管した情報の道具の、作業者への説明
pub(super) fn vault_tool_defs(vault: &Vault) -> Vec<(&'static str, &'static str, Value)> {
    if vault.is_empty() {
        return Vec::new();
    }
    let mut defs = vec![(
        "login",
        "Log in on the current page with a login the person saved in the app. The app fills the username and password itself and submits the form (also a two-step form: username, next, password); you never see them. It works only on the saved site; open its login page first. account picks one by its name when the person saved several for the site. If the page then asks for a code sent by mail, call fill_code.",
        json!({ "type": "object", "properties": { "account": { "type": "string" } } }),
    )];
    if vault.has_mail_codes() {
        defs.push((
            "fill_code",
            "Fill in a one-time code that the site sent by mail. The app reads the person's mailbox (read only), takes the newest code from the sender saved for this site, fills it into the code field (or boxes) on the page and submits; you never see the code. If the page lets you choose how to get the code, choose email first. Waits up to about a minute for the mail.",
            json!({ "type": "object", "properties": { "account": { "type": "string" } } }),
        ));
    }
    defs
}

impl BrowserHub {
    /// 保管した情報（デスクトップ版で、OS の安全な保存場所とつないだもの）
    pub fn set_vault(&self, vault: Arc<Vault>) {
        *self.vault.lock().unwrap() = Some(vault);
    }

    pub fn vault(&self) -> Option<Arc<Vault>> {
        self.vault.lock().unwrap().clone()
    }

    /// 送信の関所：そのタブで、アプリが保管した情報を入れて送った直後（そのあと AI が何もしていない）で、行き先がそのサイトか
    pub(super) fn vault_pass(&self, tab: &str, dest_host: &str) -> bool {
        let fresh = match self.sends.lock().unwrap().acts.get(tab) {
            Some((at, label)) => at.elapsed() <= VAULT_WINDOW && (label == LOGIN_LABEL || label == CODE_LABEL),
            None => false,
        };
        fresh && self.vault_marks.lock().unwrap().get(tab).is_some_and(|m| m.at.elapsed() <= VAULT_WINDOW && site_matches(dest_host, &m.site))
    }

    fn mark_vault(&self, tab: &str, entry: &LoginEntry, label: &str) {
        self.mark_action(tab, label);
        let mut marks = self.vault_marks.lock().unwrap();
        let keep_used = marks.get(tab).filter(|m| m.entry == entry.id).map(|m| m.used.clone()).unwrap_or_default();
        let epoch = match marks.get(tab).filter(|m| m.entry == entry.id && label == CODE_LABEL) {
            // コードを入れるときは、ログインの時刻を変えない（そのあとに届いたメールを探すため）
            Some(m) => m.epoch,
            None => epoch_now(),
        };
        marks.insert(tab.to_string(), VaultMark { at: Instant::now(), site: entry.site.clone(), entry: entry.id.clone(), epoch, used: keep_used });
    }

    pub(super) fn forget_vault_mark(&self, tab: &str) {
        self.vault_marks.lock().unwrap().remove(tab);
    }

    /// いまのページの URL・住所の名前と、使えるログイン。使えなければ、AI に返す答え
    fn vault_page(&self, driver: &Arc<dyn BrowserDriver>, tab: &str, args: &Value, need_mail: bool) -> Result<(Arc<Vault>, LoginEntry), CallOutcome> {
        let Some(vault) = self.vault().filter(|v| !v.is_empty()) else {
            return Err(CallOutcome::refused("no_saved_login", "The person has not saved any login in the app. Ask the person to log in in the built-in browser."));
        };
        let url = Self::eval_json(driver, tab, STATE_JS).ok().and_then(|v| v.get("url").and_then(Value::as_str).map(str::to_string)).unwrap_or_default();
        let host = host_of(&url).unwrap_or_default();
        if !(url.starts_with("https://") || (url.starts_with("http://") && crate::mcp::relay::url_is_local(&url))) || host.is_empty() {
            return Err(CallOutcome::refused("no_saved_login", "Saved logins are only used on https pages. Open the site's login page first."));
        }
        let mut entries = vault.logins_for(&host);
        if need_mail {
            entries.retain(|e| e.mailbox.is_some() && !e.sender.is_empty());
        }
        if entries.is_empty() {
            let text = if need_mail {
                "The person has not set a mailbox for codes of this site in the app. Ask the person to enter the code."
            } else {
                "The person has not saved a login for this site in the app. Ask the person to log in in the built-in browser."
            };
            return Err(CallOutcome { detail: json!({ "site": host }), ..CallOutcome::refused("no_saved_login", text) });
        }
        let account = args.get("account").and_then(Value::as_str).map(str::trim);
        // 名前が無ければ、このタブで最後に使ったログイン
        let last = self.vault_marks.lock().unwrap().get(tab).map(|m| m.entry.clone());
        let chosen: Vec<LoginEntry> = match account {
            Some(name) => entries.iter().filter(|e| e.label.eq_ignore_ascii_case(name)).cloned().collect(),
            None if entries.len() > 1 => entries.iter().filter(|e| Some(&e.id) == last.as_ref()).cloned().collect(),
            None => entries.clone(),
        };
        match chosen.len() {
            1 => Ok((vault, chosen.into_iter().next().unwrap_or_else(|| entries[0].clone()))),
            _ => {
                let names: Vec<String> = entries.iter().map(|e| if e.label.is_empty() { "\"\" (no name)".to_string() } else { format!("\"{}\"", e.label) }).collect();
                Err(CallOutcome::error(format!("The person saved several logins for this site: {}. Call again with account set to one of these names.", names.join(", "))))
            }
        }
    }

    /// 欄に入れる（ページがそのサイトのものか、ページの中でも確かめる）
    fn fill(driver: &Arc<dyn BrowserDriver>, tab: &str, reference: &str, value: &str, site: &str, secret: bool) -> bool {
        let script = format!(
            "/*maic:fill*/({FILL_FN})({}, {}, {}, {secret})",
            serde_json::to_string(reference).unwrap_or_default(),
            serde_json::to_string(value).unwrap_or_default(),
            serde_json::to_string(site).unwrap_or_default()
        );
        Self::eval_json(driver, tab, &script).ok().and_then(|v| v.get("ok").and_then(Value::as_bool)) == Some(true)
    }

    /// その欄のフォームを送る（送るボタンを押す・フォームを送る・Enter）
    fn submit(driver: &Arc<dyn BrowserDriver>, tab: &str, reference: &str) -> bool {
        let script = format!("/*maic:submit*/({SUBMIT_FN})({})", serde_json::to_string(reference).unwrap_or_default());
        match Self::eval_json(driver, tab, &script) {
            Ok(v) if v.get("ok").and_then(Value::as_bool) == Some(true) => true,
            Ok(v) if v.get("enter").and_then(Value::as_bool) == Some(true) => !Self::press(driver, tab, &json!({ "key": "Enter" })).is_error,
            _ => false,
        }
    }

    fn clear_secrets(driver: &Arc<dyn BrowserDriver>, tab: &str) {
        let _ = driver.eval(tab, CLEAR_SECRETS_JS);
    }

    /// 送ったあと：人に聞いている送信があれば、その知らせ。無ければ、読み込みを待つ。最後に、入れた秘密の値を消す
    fn after_vault_submit(&self, driver: &Arc<dyn BrowserDriver>, tab: &str, grant: &BrowserGrant) -> String {
        let text = match self.after_action(driver, tab, grant) {
            Some((_, text)) => text,
            None => {
                let (url, title) = Self::wait_loaded(driver, tab, Some(Duration::from_millis(1500)));
                format!("Now at {}\nTitle: {}", short_url(&url), crate::agents::redact_secrets(&short(&title, 120)))
            }
        };
        Self::clear_secrets(driver, tab);
        text
    }

    pub(super) fn login(&self, driver: &Arc<dyn BrowserDriver>, tab: &str, grant: &BrowserGrant, args: &Value) -> CallOutcome {
        let (vault, entry) = match self.vault_page(driver, tab, args, false) {
            Ok(found) => found,
            Err(outcome) => return outcome,
        };
        let detail = json!({ "site": entry.site, "account": entry.label });
        let Ok(password) = vault.password(&entry.id) else {
            return CallOutcome { detail, ..CallOutcome::error("The saved password could not be read from this PC's secure storage. Ask the person to log in.") };
        };
        let found = Self::eval_json(driver, tab, LOGIN_FIND_JS).unwrap_or_default();
        let user = found.get("user").and_then(Value::as_str).map(str::to_string);
        let pass = found.get("pass").and_then(Value::as_str).map(str::to_string);
        if user.is_none() && pass.is_none() {
            return CallOutcome { detail, ..CallOutcome::error("No login form on this page. Open the site's login page (or click its log in link) first, then call login.") };
        }
        self.mark_vault(tab, &entry, LOGIN_LABEL);
        if let Some(user) = &user {
            if !entry.username.is_empty() && !Self::fill(driver, tab, user, &entry.username, &entry.site, false) {
                return CallOutcome { detail, ..CallOutcome::error("Could not fill the username field. Ask the person to log in.") };
            }
        }
        let pass = match pass {
            Some(pass) => pass,
            None => {
                // 2段階：名前を送って、パスワードの欄が出るのを待つ
                let Some(user) = &user else { return CallOutcome { detail, ..CallOutcome::error("No login form on this page.") } };
                if !Self::submit(driver, tab, user) {
                    return CallOutcome { detail, ..CallOutcome::error("Filled the username but could not go to the next step. read the page and click its next button, then call login again.") };
                }
                let started = Instant::now();
                let mut next = None;
                while started.elapsed() < STEP_WAIT {
                    std::thread::sleep(Duration::from_millis(500));
                    if let Some(p) = Self::eval_json(driver, tab, LOGIN_FIND_JS).ok().and_then(|v| v.get("pass").and_then(Value::as_str).map(str::to_string)) {
                        next = Some(p);
                        break;
                    }
                }
                match next {
                    Some(p) => {
                        self.mark_vault(tab, &entry, LOGIN_LABEL);
                        p
                    }
                    None => {
                        let text = self.after_vault_submit(driver, tab, grant);
                        return CallOutcome {
                            detail,
                            ..CallOutcome::text(format!("Filled the username and went to the next step, but no password field appeared. read the page to see what it asks (if it asks for a code sent by mail, call fill_code). {text}"))
                        };
                    }
                }
            }
        };
        if !Self::fill(driver, tab, &pass, &password, &entry.site, true) {
            Self::clear_secrets(driver, tab);
            return CallOutcome { detail, ..CallOutcome::error("Could not fill the password field. Ask the person to log in.") };
        }
        if !Self::submit(driver, tab, &pass) {
            Self::clear_secrets(driver, tab);
            return CallOutcome { detail, ..CallOutcome::error("Filled the login form but could not submit it. Ask the person to log in.") };
        }
        let text = self.after_vault_submit(driver, tab, grant);
        let code = if entry.mailbox.is_some() { " If it asks for a code sent by mail, call fill_code." } else { "" };
        CallOutcome {
            detail,
            ..CallOutcome::text(format!(
                "The app filled the saved login for {} and submitted it (you never see the username's password). {text}\nread the page to check that you are logged in.{code} If it shows an error, do not retry more than once; report it.",
                entry.site
            ))
        }
    }

    pub(super) fn fill_code(&self, driver: &Arc<dyn BrowserDriver>, tab: &str, grant: &BrowserGrant, args: &Value) -> CallOutcome {
        let (vault, entry) = match self.vault_page(driver, tab, args, true) {
            Ok(found) => found,
            Err(outcome) => return outcome,
        };
        let detail = json!({ "site": entry.site, "account": entry.label });
        let found = Self::eval_json(driver, tab, OTP_FIND_JS).unwrap_or_default();
        let refs: Vec<String> = found.get("refs").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
        if refs.is_empty() {
            return CallOutcome { detail, ..CallOutcome::error("No one-time code field on this page. read the page: if it asks how to get the code, choose email and send it, then call fill_code.") };
        }
        // このタブでログインした時刻より後（少し前から）に届いたメールだけ。ログインしていなければ、10 分前から
        let (since, used) = match self.vault_marks.lock().unwrap().get(tab).filter(|m| m.entry == entry.id && m.at.elapsed() <= Duration::from_secs(30 * 60)) {
            Some(m) => (m.epoch.saturating_sub(120), m.used.clone()),
            None => (epoch_now().saturating_sub(600), Vec::new()),
        };
        let wait = grant.hold.min(CODE_WAIT);
        let started = Instant::now();
        let code = loop {
            match vault.find_code(&entry, since, &used) {
                Ok(Some(code)) => break code,
                Ok(None) if started.elapsed() + CODE_POLL < wait => std::thread::sleep(CODE_POLL),
                Ok(None) => {
                    return CallOutcome {
                        detail,
                        ..CallOutcome::text(format!(
                            "No new code mail from {} yet. If the page has a button to send the code, click it first; then call fill_code again (the app only uses new mail). Or ask the person.",
                            entry.sender
                        ))
                    }
                }
                Err(e) => return CallOutcome { detail, ..CallOutcome::error(mail_error_text(&e)) },
            }
        };
        let chars: Vec<String> = code.chars().map(String::from).collect();
        if refs.len() > 1 && refs.len() != chars.len() {
            return CallOutcome { detail, ..CallOutcome::error("The code in the mail does not fit the boxes on this page. Ask the person to enter the code.") };
        }
        self.mark_vault(tab, &entry, CODE_LABEL);
        if let Some(m) = self.vault_marks.lock().unwrap().get_mut(tab) {
            m.used.push(code.clone());
        }
        let _ = driver.eval(tab, MARK_JS);
        let filled = if refs.len() == 1 { Self::fill(driver, tab, &refs[0], &code, &entry.site, true) } else { refs.iter().zip(&chars).all(|(r, c)| Self::fill(driver, tab, r, c, &entry.site, true)) };
        if !filled {
            Self::clear_secrets(driver, tab);
            return CallOutcome { detail, ..CallOutcome::error("Could not fill the code field. Ask the person to enter the code.") };
        }
        // 最後の欄で、ページが自分で送ることが多い。少し待って、ページが変わらなければ、送る
        std::thread::sleep(Duration::from_millis(800));
        let moved = Self::eval_json(driver, tab, STATE_JS).ok().is_some_and(|v| v.get("old").and_then(Value::as_bool) != Some(true));
        if !moved && self.pending_send_for(tab).is_none() && !Self::submit(driver, tab, refs.last().map(String::as_str).unwrap_or_default()) {
            Self::clear_secrets(driver, tab);
            return CallOutcome { detail, ..CallOutcome::error("Filled the code but could not submit it. Ask the person.") };
        }
        let text = self.after_vault_submit(driver, tab, grant);
        CallOutcome {
            detail,
            ..CallOutcome::text(format!(
                "The app filled the one-time code from the mail sent by {} and submitted it (you never see the code). {text}\nread the page to check the result.",
                entry.sender
            ))
        }
    }
}

fn mail_error_text(code: &str) -> String {
    let why = match code {
        "mail_login_failed" => "the mailbox did not accept the saved app password",
        "mail_connect_failed" => "the mail server could not be reached",
        "mail_tls_failed" => "a secure connection to the mail server could not be made",
        "vault_no_password" => "the mailbox password could not be read from this PC's secure storage",
        _ => "the mailbox could not be read",
    };
    format!("Could not read the code mail: {why}. Ask the person to enter the code (and to check the mailbox in the app settings).")
}

const LOGIN_FIND_JS: &str = r#"/*maic:loginfind*/(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled && !el.readOnly; };
  const mark = (el) => { let r = el.getAttribute('data-maic-ref'); if (!r) { window.__maicSeq = (window.__maicSeq || 0) + 1; r = 'e' + window.__maicSeq; el.setAttribute('data-maic-ref', r); } return r; };
  const inputs = Array.from(document.querySelectorAll('input')).filter(visible);
  const kind = (el) => (el.getAttribute('type') || 'text').toLowerCase();
  const passes = inputs.filter((el) => kind(el) === 'password');
  const auto = (el) => (el.getAttribute('autocomplete') || '').toLowerCase();
  const pass = passes.find((el) => auto(el).includes('current-password')) || passes.find((el) => !auto(el).includes('new-password')) || null;
  const scope = pass ? (pass.form || document) : null;
  const before = (el) => !pass || !!(el.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING);
  const texty = (el) => ['text', 'email', 'tel'].includes(kind(el));
  const score = (el) => {
    if (!texty(el)) return 0;
    if (auto(el).includes('username') || auto(el).includes('email')) return 3;
    if (kind(el) === 'email') return 2;
    const words = ((el.getAttribute('name') || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
    return /user|email|mail|login|account|signin|ユーザー|メール|アカウント|ログイン/.test(words) ? 1 : 0;
  };
  let user = null, best = 0;
  for (const el of inputs) {
    if (pass && ((el.form || document) !== scope || !before(el))) continue;
    const s = score(el);
    if (s > best) { best = s; user = el; }
  }
  if (!user && pass) {
    const near = inputs.filter((el) => texty(el) && (el.form || document) === scope && before(el));
    if (near.length === 1) user = near[0];
  }
  return { user: user ? mark(user) : null, pass: pass ? mark(pass) : null };
})()"#;

const FILL_FN: &str = r#"(ref, value, site, secret) => {
  const h = location.hostname.toLowerCase().replace(/\.$/, '');
  if (!(h === site || h.endsWith('.' + site))) return { ok: false };
  const el = document.querySelector('[data-maic-ref="' + ref + '"]');
  if (!el || el.tagName !== 'INPUT') return { ok: false };
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, value);
  if (secret) el.setAttribute('data-maic-secret', '1');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: el.value.length === value.length };
}"#;

const SUBMIT_FN: &str = r#"(ref) => {
  const el = document.querySelector('[data-maic-ref="' + ref + '"]');
  if (!el) return { ok: false };
  const visible = (b) => { const r = b.getBoundingClientRect(); const s = getComputedStyle(b); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !b.disabled; };
  const name = (b) => ((b.innerText || b.value || '') + ' ' + (b.getAttribute('aria-label') || '')).trim();
  const go = /log ?in|sign ?in|next|continue|submit|verify|confirm|ログイン|サインイン|次へ|続行|続ける|確認|認証/i;
  const never = /forgot|忘れ|create|sign ?up|register|登録|google|apple|microsoft|facebook|line|購入|支払|決済|削除|退会|解約|buy|pay|purchase|delete|remove|cancel|キャンセル/i;
  const buttons = (root) => Array.from(root.querySelectorAll('button,input[type=submit],input[type=image],[role=button]')).filter(visible).filter((b) => !never.test(name(b)));
  const form = el.form || el.closest('form');
  let target = null;
  if (form) target = buttons(form).find((b) => (b.getAttribute('type') || '').toLowerCase() === 'submit' || (b.tagName === 'BUTTON' && !b.getAttribute('type'))) || buttons(form).find((b) => go.test(name(b)));
  if (!target) target = buttons(document).find((b) => go.test(name(b)));
  window.__maicOld = 1;
  if (target) { target.click(); return { ok: true }; }
  if (form && form.requestSubmit) { form.requestSubmit(); return { ok: true }; }
  el.focus();
  return { ok: false, enter: true };
}"#;

const OTP_FIND_JS: &str = r#"/*maic:otpfind*/(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled && !el.readOnly; };
  const mark = (el) => { let r = el.getAttribute('data-maic-ref'); if (!r) { window.__maicSeq = (window.__maicSeq || 0) + 1; r = 'e' + window.__maicSeq; el.setAttribute('data-maic-ref', r); } return r; };
  const inputs = Array.from(document.querySelectorAll('input')).filter(visible).filter((el) => ['text', 'tel', 'number', 'password'].includes((el.getAttribute('type') || 'text').toLowerCase()));
  const singles = inputs.filter((el) => el.maxLength === 1);
  if (singles.length >= 4 && singles.length <= 8) return { refs: singles.map(mark) };
  const words = (el) => ((el.getAttribute('name') || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.labels ? Array.from(el.labels).map((l) => l.innerText).join(' ') : '')).toLowerCase();
  const one = inputs.find((el) => (el.getAttribute('autocomplete') || '').toLowerCase().includes('one-time-code')) || inputs.find((el) => /otp|one.?time|verif|code|passcode|pin|token|mfa|2fa|totp|認証|確認|コード|ワンタイム/.test(words(el)));
  return { refs: one ? [mark(one)] : [] };
})()"#;

const CLEAR_SECRETS_JS: &str = r#"/*maic:clearsecret*/(() => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  let n = 0;
  for (const el of document.querySelectorAll('input[data-maic-secret]')) { setter.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); n++; }
  return { n };
})()"#;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::MemoryStore;
    use crate::vault::{NewLogin, NewMailbox};

    /// 偽の窓：ログインの画面のまね。入れた値と、送った回数を控える
    #[derive(Default)]
    struct LoginPage {
        url: Mutex<String>,
        /// 2段階（最初はパスワードの欄が無い）
        two_step: bool,
        stepped: Mutex<bool>,
        filled: Mutex<Vec<(String, String, bool)>>,
        submitted: Mutex<u32>,
        cleared: Mutex<u32>,
        otp_boxes: usize,
    }

    impl BrowserDriver for LoginPage {
        fn ensure_tab(&self, _tab: &str, _title: &str) -> Result<(), String> {
            Ok(())
        }
        fn navigate(&self, _tab: &str, url: &str) -> Result<(), String> {
            *self.url.lock().unwrap() = url.to_string();
            Ok(())
        }
        fn eval(&self, _tab: &str, script: &str) -> Result<String, String> {
            let url = self.url.lock().unwrap().clone();
            let args = || -> Vec<Value> {
                let inner = script.rsplit_once(")(").map(|(_, a)| a.trim_end_matches(')')).unwrap_or_default();
                serde_json::from_str(&format!("[{inner}]")).unwrap_or_default()
            };
            let v = if script.starts_with("/*maic:state*/") {
                json!({ "url": url, "title": "ログイン", "ready": "complete", "old": false })
            } else if script.starts_with("/*maic:touch*/") || script.starts_with("/*maic:clear*/") {
                json!({ "touched": false, "url": url })
            } else if script.starts_with("/*maic:loginfind*/") {
                if self.two_step && !*self.stepped.lock().unwrap() {
                    json!({ "user": "e1", "pass": null })
                } else {
                    json!({ "user": if self.two_step { Value::Null } else { json!("e1") }, "pass": "e2" })
                }
            } else if script.starts_with("/*maic:fill*/") {
                let a = args();
                let site = a[2].as_str().unwrap_or_default().to_string();
                let host = host_of(&url).unwrap_or_default();
                let ok = host == site || host.ends_with(&format!(".{site}"));
                if ok {
                    self.filled.lock().unwrap().push((a[0].as_str().unwrap_or_default().into(), a[1].as_str().unwrap_or_default().into(), a[3].as_bool().unwrap_or(false)));
                }
                json!({ "ok": ok })
            } else if script.starts_with("/*maic:submit*/") {
                *self.submitted.lock().unwrap() += 1;
                *self.stepped.lock().unwrap() = true;
                json!({ "ok": true })
            } else if script.starts_with("/*maic:otpfind*/") {
                json!({ "refs": (0..self.otp_boxes).map(|i| format!("o{i}")).collect::<Vec<_>>() })
            } else if script.starts_with("/*maic:clearsecret*/") {
                *self.cleared.lock().unwrap() += 1;
                json!({ "n": 1 })
            } else {
                json!({ "ok": true })
            };
            Ok(v.to_string())
        }
        fn screenshot(&self, _tab: &str) -> Result<Vec<u8>, String> {
            Ok(Vec::new())
        }
        fn close_tab(&self, _tab: &str) {}
    }

    fn grant() -> BrowserGrant {
        BrowserGrant { reach: BrowserReach::External, shots: std::env::temp_dir(), label: "t".into(), origin: None, sites: None, files: None, hold: Duration::from_secs(5) }
    }

    fn setup(page: LoginPage, url: &str) -> (Arc<BrowserHub>, Arc<LoginPage>, Arc<Vault>) {
        let hub = BrowserHub::new(None);
        hub.set_enabled(true);
        let page = Arc::new(page);
        *page.url.lock().unwrap() = url.to_string();
        hub.set_driver(page.clone());
        let vault = Vault::new(None, Arc::new(MemoryStore::default()));
        hub.set_vault(vault.clone());
        (hub, page, vault)
    }

    fn text(o: &CallOutcome) -> String {
        o.content.iter().filter_map(|c| c["text"].as_str()).collect::<Vec<_>>().join("\n")
    }

    fn open(hub: &BrowserHub, url: &str) {
        let o = hub.call("r1", "t1", &grant(), "open", &json!({ "url": url }));
        assert!(!o.is_error, "{}", text(&o));
    }

    #[test]
    fn the_tools_are_shown_only_when_a_login_is_saved() {
        let (hub, _, vault) = setup(LoginPage::default(), "about:blank");
        let names = |hub: &BrowserHub| hub.tool_defs().iter().map(|d| d["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(!names(&hub).iter().any(|n| n.ends_with("__login")));
        vault.add_login(NewLogin { site: "zoho.com".into(), username: "me@example.com".into(), password: "secret-pass-1".into(), ..Default::default() }).unwrap();
        assert!(names(&hub).iter().any(|n| n == "app_browser__login"));
        assert!(!names(&hub).iter().any(|n| n == "app_browser__fill_code"));
    }

    #[test]
    fn the_app_fills_and_submits_but_the_ai_never_sees_the_password() {
        let (hub, page, vault) = setup(LoginPage::default(), "about:blank");
        vault.add_login(NewLogin { site: "zoho.com".into(), username: "me@example.com".into(), password: "secret-pass-1".into(), ..Default::default() }).unwrap();
        open(&hub, "https://accounts.zoho.com/signin");
        let o = hub.call("r1", "t1", &grant(), "login", &json!({}));
        assert!(!o.is_error, "{}", text(&o));
        let all = format!("{} {}", text(&o), o.detail);
        assert!(!all.contains("secret-pass-1"));
        assert_eq!(*page.filled.lock().unwrap(), vec![("e1".to_string(), "me@example.com".to_string(), false), ("e2".to_string(), "secret-pass-1".to_string(), true)]);
        assert_eq!(*page.submitted.lock().unwrap(), 1);
        assert!(*page.cleared.lock().unwrap() >= 1);
        // 送った直後の、そのサイトへのログインの送信は通す。別のサイトは聞く。お金は聞く
        let tab = ai_tab("r1", "t1");
        assert!(matches!(hub.send_gate(&tab, "POST", "https://accounts.zoho.com/signin/v2/password", "form", "password=＊＊＊"), SendGate::Pass));
        assert!(matches!(hub.send_gate(&tab, "POST", "https://login.other.example/signin", "fetch", ""), SendGate::Ask { .. }));
        assert!(matches!(hub.send_gate(&tab, "POST", "https://accounts.zoho.com/checkout/pay", "fetch", ""), SendGate::Ask { reason: "money", .. }));
        // AI がそのあと押したら、ふだんの決まりに戻る（アカウントの設定は聞く）
        hub.mark_action(&tab, "押す「メールを変える」");
        assert!(matches!(hub.send_gate(&tab, "POST", "https://accounts.zoho.com/account/settings", "fetch", ""), SendGate::Ask { reason: "account", .. }));
    }

    #[test]
    fn two_step_logins_and_other_sites_and_several_accounts() {
        let (hub, page, vault) = setup(LoginPage { two_step: true, ..Default::default() }, "about:blank");
        vault.add_login(NewLogin { site: "zoho.com".into(), username: "a@example.com".into(), password: "pw-a".into(), label: "仕事".into(), ..Default::default() }).unwrap();
        vault.add_login(NewLogin { site: "zoho.com".into(), username: "b@example.com".into(), password: "pw-b".into(), label: "個人".into(), ..Default::default() }).unwrap();
        // 保管していないサイトでは使えない
        open(&hub, "https://www.zoho.com.evil.example/signin");
        let o = hub.call("r1", "t1", &grant(), "login", &json!({}));
        assert_eq!(o.refused, Some("no_saved_login"));
        assert!(page.filled.lock().unwrap().is_empty());
        open(&hub, "https://accounts.zoho.com/signin");
        let o = hub.call("r1", "t1", &grant(), "login", &json!({}));
        assert!(o.is_error && text(&o).contains("\"仕事\"") && text(&o).contains("\"個人\""), "{}", text(&o));
        let o = hub.call("r1", "t1", &grant(), "login", &json!({ "account": "個人" }));
        assert!(!o.is_error, "{}", text(&o));
        assert_eq!(*page.filled.lock().unwrap(), vec![("e1".to_string(), "b@example.com".to_string(), false), ("e2".to_string(), "pw-b".to_string(), true)]);
        assert_eq!(*page.submitted.lock().unwrap(), 2);
        // http の外のサイトでは使わない
        let (hub2, _, vault2) = setup(LoginPage::default(), "about:blank");
        vault2.add_login(NewLogin { site: "zoho.com".into(), password: "pw".into(), ..Default::default() }).unwrap();
        open(&hub2, "http://accounts.zoho.com/signin");
        assert_eq!(hub2.call("r1", "t1", &grant(), "login", &json!({})).refused, Some("no_saved_login"));
    }

    #[test]
    fn the_code_from_the_saved_sender_is_filled_into_the_boxes() {
        let t = epoch_now();
        let (hub, page, vault) = setup(LoginPage { otp_boxes: 6, ..Default::default() }, "about:blank");
        let date = crate::vault::imap::fake::date;
        let server = crate::vault::imap::fake::start("app-pass", vec![(date(t), "From: Zoho <noreply@zoho.com>\r\nSubject: code\r\n\r\nYour verification code is 482913.\r\n".to_string())]);
        let mb = vault.add_mailbox(NewMailbox { host: "127.0.0.1".into(), port: server.port, user: "me".into(), password: "app-pass".into(), ..Default::default() }).unwrap().mailboxes[0].id.clone();
        vault
            .add_login(NewLogin { site: "zoho.com".into(), username: "me@example.com".into(), password: "pw".into(), mailbox: Some(mb), sender: "noreply@zoho.com".into(), ..Default::default() })
            .unwrap();
        assert!(hub.tool_defs().iter().any(|d| d["name"] == "app_browser__fill_code"));
        open(&hub, "https://accounts.zoho.com/signin/otp");
        let o = hub.call("r1", "t1", &grant(), "fill_code", &json!({}));
        assert!(!o.is_error, "{}", text(&o));
        assert!(!format!("{} {}", text(&o), o.detail).contains("482913"));
        let filled = page.filled.lock().unwrap().clone();
        assert_eq!(filled.iter().map(|f| f.1.as_str()).collect::<String>(), "482913");
        assert!(filled.iter().all(|f| f.2));
        // 同じコードは、2度は使わない
        let o = hub.call("r1", "t1", &grant(), "fill_code", &json!({}));
        assert!(text(&o).contains("No new code mail"), "{}", text(&o));
    }
}
