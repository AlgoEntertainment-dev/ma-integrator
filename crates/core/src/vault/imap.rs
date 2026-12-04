//! 0.6.65：読むだけの、小さな IMAP の読み手（RFC 9051・3501 の一部）。
//!
//! - TLS（993 番）で、OS の証明書ではなく、決まった根の証明書（webpki-roots）で確かめる。この PC の中（localhost・127.0.0.1）だけは、
//!   暗号なしでもつなぐ（手元の中継〈Proton Mail Bridge など〉と、テストの偽のサーバーのため）
//! - LOGIN → EXAMINE INBOX（読むだけで開く）→ UID SEARCH SINCE … FROM … → UID FETCH … BODY.PEEK[]（既読にしない）→ LOGOUT
//! - 送る・消す・印を付ける命令は、使わない

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

const CONNECT_WAIT: Duration = Duration::from_secs(10);
const IO_WAIT: Duration = Duration::from_secs(20);
/// 1つの答えの大きさの上限（メールの頭だけを読む）
const MAX_RESPONSE: usize = 2_000_000;
const MAX_MESSAGE: usize = 300_000;
/// 見るメールの数の上限（新しい順）
const MAX_MESSAGES: usize = 8;

trait Stream: Read + Write {}
impl<T: Read + Write> Stream for T {}

struct Session {
    io: BufReader<Box<dyn Stream>>,
    tag: u32,
}

/// 答え（印の無い行〈literal はつないだもの〉と、最後の印つきの行）
struct Response {
    untagged: Vec<Vec<u8>>,
    status: String,
}

fn quote(s: &str) -> Result<String, String> {
    if s.contains(['\r', '\n', '\0']) || !s.is_ascii() {
        return Err("mail_bad_text".into());
    }
    Ok(format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"")))
}

fn connect(host: &str, port: u16) -> Result<Box<dyn Stream>, String> {
    let addrs: Vec<_> = (host, port).to_socket_addrs().map_err(|_| "mail_connect_failed".to_string())?.collect();
    let tcp = addrs.iter().find_map(|a| TcpStream::connect_timeout(a, CONNECT_WAIT).ok()).ok_or("mail_connect_failed")?;
    tcp.set_read_timeout(Some(IO_WAIT)).ok();
    tcp.set_write_timeout(Some(IO_WAIT)).ok();
    if super::local_host(host) {
        return Ok(Box::new(tcp));
    }
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|_| "mail_tls_failed".to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = rustls::pki_types::ServerName::try_from(host.to_string()).map_err(|_| "mail_connect_failed".to_string())?;
    let conn = rustls::ClientConnection::new(Arc::new(config), name).map_err(|_| "mail_tls_failed".to_string())?;
    Ok(Box::new(rustls::StreamOwned::new(conn, tcp)))
}

impl Session {
    fn open(host: &str, port: u16, user: &str, password: &str) -> Result<Session, String> {
        let stream = connect(host, port)?;
        let mut session = Session { io: BufReader::new(stream), tag: 0 };
        let greeting = session.read_line().map_err(|e| if e == "mail_io" { "mail_tls_failed".to_string() } else { e })?;
        if !(greeting.starts_with(b"* OK") || greeting.starts_with(b"* PREAUTH")) {
            return Err("mail_connect_failed".into());
        }
        let login = format!("LOGIN {} {}", quote(user)?, quote(password)?);
        let r = session.command(&login)?;
        if !r.status.starts_with("OK") {
            return Err("mail_login_failed".into());
        }
        let r = session.command("EXAMINE INBOX")?;
        if !r.status.starts_with("OK") {
            return Err("mail_inbox_failed".into());
        }
        Ok(session)
    }

    /// 1行（literal〈{n}〉があれば、その中身もつないだ、論理の1行）
    fn read_line(&mut self) -> Result<Vec<u8>, String> {
        let mut line = Vec::new();
        loop {
            let mut part = Vec::new();
            let n = self.io.by_ref().take((MAX_RESPONSE - line.len().min(MAX_RESPONSE)) as u64 + 1).read_until(b'\n', &mut part).map_err(|_| "mail_io".to_string())?;
            if n == 0 {
                return Err("mail_io".into());
            }
            line.extend_from_slice(&part);
            if line.len() > MAX_RESPONSE {
                return Err("mail_too_large".into());
            }
            // 行の終わりが {n} なら、n バイトの中身が続く
            let trimmed = part.strip_suffix(b"\r\n").or_else(|| part.strip_suffix(b"\n")).unwrap_or(&part);
            let literal = trimmed.strip_suffix(b"}").and_then(|t| t.iter().rposition(|b| *b == b'{').map(|i| &t[i + 1..])).and_then(|n| std::str::from_utf8(n).ok()?.parse::<usize>().ok());
            match literal {
                Some(size) => {
                    if line.len() + size > MAX_RESPONSE {
                        return Err("mail_too_large".into());
                    }
                    let mut buf = vec![0u8; size];
                    self.io.read_exact(&mut buf).map_err(|_| "mail_io".to_string())?;
                    line.extend_from_slice(&buf);
                }
                None => return Ok(line),
            }
        }
    }

    fn command(&mut self, cmd: &str) -> Result<Response, String> {
        self.tag += 1;
        let tag = format!("a{}", self.tag);
        let stream = self.io.get_mut();
        stream.write_all(format!("{tag} {cmd}\r\n").as_bytes()).and_then(|_| stream.flush()).map_err(|_| "mail_io".to_string())?;
        let mut untagged = Vec::new();
        let mut total = 0usize;
        loop {
            let line = self.read_line()?;
            total += line.len();
            if total > MAX_RESPONSE {
                return Err("mail_too_large".into());
            }
            if let Some(rest) = line.strip_prefix(format!("{tag} ").as_bytes()) {
                return Ok(Response { untagged, status: String::from_utf8_lossy(rest).trim().to_ascii_uppercase() });
            }
            untagged.push(line);
        }
    }

    fn logout(mut self) {
        let _ = self.command("LOGOUT");
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// SEARCH SINCE の日付（4-Dec-2026 の形。日付の境目と時差のため、1日前から）
fn since_date(epoch: u64) -> String {
    let (y, m, d) = civil_from_days(epoch as i64 / 86_400 - 1);
    format!("{d}-{}-{y}", MONTHS[(m - 1) as usize])
}

/// INTERNALDATE（"04-Dec-2026 10:00:00 +0900"）を、エポックからの秒に
fn parse_internal_date(s: &str) -> Option<u64> {
    let mut parts = s.split_whitespace();
    let date = parts.next()?;
    let time = parts.next()?;
    let zone = parts.next()?;
    let mut dp = date.split('-');
    let d: i64 = dp.next()?.trim().parse().ok()?;
    let mon = dp.next()?;
    let y: i64 = dp.next()?.parse().ok()?;
    let m = MONTHS.iter().position(|x| x.eq_ignore_ascii_case(mon))? as i64 + 1;
    let mut tp = time.split(':');
    let (hh, mm, ss): (i64, i64, i64) = (tp.next()?.parse().ok()?, tp.next()?.parse().ok()?, tp.next()?.parse().ok()?);
    let sign = if zone.starts_with('-') { -1 } else { 1 };
    let z = zone.trim_start_matches(['+', '-']);
    if z.len() != 4 {
        return None;
    }
    let offset = sign * (z[..2].parse::<i64>().ok()? * 3600 + z[2..].parse::<i64>().ok()? * 60);
    let secs = days_from_civil(y, m, d) * 86_400 + hh * 3600 + mm * 60 + ss - offset;
    u64::try_from(secs).ok()
}

/// 答えの行から、"INTERNALDATE "…"" の中身
fn internal_date(line: &[u8]) -> Option<u64> {
    let text = String::from_utf8_lossy(&line[..line.len().min(400)]);
    let at = text.find("INTERNALDATE \"")? + "INTERNALDATE \"".len();
    let end = text[at..].find('"')? + at;
    parse_internal_date(&text[at..end])
}

/// FETCH の答えの行から、メールの中身（BODY[] の literal）
fn message_body(line: &[u8]) -> Option<&[u8]> {
    let head_len = line.len().min(600);
    let head = &line[..head_len];
    let at = head.windows(6).position(|w| w == b"BODY[]")?;
    let open = head[at..].iter().position(|b| *b == b'{')? + at;
    let close = head[open..].iter().position(|b| *b == b'}')? + open;
    let size: usize = std::str::from_utf8(&head[open + 1..close]).ok()?.parse().ok()?;
    let start = close + 1 + if line.get(close + 1..close + 3) == Some(b"\r\n") { 2 } else { 1 };
    line.get(start..start + size)
}

/// 受け箱に入れるかを試す（受信箱のメールの数を返す）
pub fn check(host: &str, port: u16, user: &str, password: &str) -> Result<u32, String> {
    let mut session = Session::open(host, port, user, password)?;
    // EXAMINE の答えの「* n EXISTS」は、open の中で読み捨てたので、STATUS で数え直す
    let r = session.command("STATUS INBOX (MESSAGES)")?;
    let count = r
        .untagged
        .iter()
        .find_map(|l| {
            let text = String::from_utf8_lossy(l);
            let at = text.find("MESSAGES ")? + "MESSAGES ".len();
            text[at..].split(|c: char| !c.is_ascii_digit()).next()?.parse::<u32>().ok()
        })
        .unwrap_or(0);
    session.logout();
    Ok(count)
}

/// since（エポックからの秒）より後に、sender から届いたメールの中の、新しいコード（skip のものは除く）
pub fn find_code(host: &str, port: u16, user: &str, password: &str, sender: &str, since: u64, skip: &[String]) -> Result<Option<String>, String> {
    let mut session = Session::open(host, port, user, password)?;
    let r = session.command(&format!("UID SEARCH SINCE {} FROM {}", since_date(since), quote(sender)?))?;
    if !r.status.starts_with("OK") {
        session.logout();
        return Err("mail_search_failed".into());
    }
    let mut uids: Vec<u64> = r
        .untagged
        .iter()
        .filter_map(|l| String::from_utf8_lossy(l).strip_prefix("* SEARCH").map(|s| s.split_whitespace().filter_map(|n| n.parse::<u64>().ok()).collect::<Vec<_>>()))
        .flatten()
        .collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.truncate(MAX_MESSAGES);
    let mut found = None;
    for uid in uids {
        let r = session.command(&format!("UID FETCH {uid} (INTERNALDATE BODY.PEEK[]<0.{MAX_MESSAGE}>)"))?;
        let Some(line) = r.untagged.iter().find(|l| l.windows(6).any(|w| w == b"BODY[]")) else { continue };
        // 古いメール（コードを頼む前に届いたもの）は、使わない
        if internal_date(line).is_none_or(|at| at < since) {
            continue;
        }
        let Some(raw) = message_body(line) else { continue };
        let mail = super::mail::parse(raw);
        if !super::mail::from_matches(&mail.from, sender) {
            continue;
        }
        if let Some(code) = super::mail::find_code(&format!("{}\n{}", mail.subject, mail.text)) {
            if !skip.contains(&code) {
                found = Some(code);
                break;
            }
        }
    }
    session.logout();
    Ok(found)
}

/// 0.6.65：出来事で動かす。届いたメールの1通（読むだけで見たもの）
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct MailItem {
    pub uid: u64,
    /// 届いた時刻（エポックからの秒）
    pub at: u64,
    pub from: String,
    pub subject: String,
    /// 本文の頭（MAIL_TEXT_MAX 字まで）
    pub text: String,
}

/// 出来事で渡す本文の上限（字数）
const MAIL_TEXT_MAX: usize = 3000;
/// 0.8.46：一度に読むメールの数の上限
pub const MAX_LIST: usize = 30;

/// 0.6.65：since（エポックからの秒）より後に、sender から届いたメール（新しいものから limit 通。skip の UID は除く）。
/// 0.8.46：sender が空なら、送り主を問わない（決まった時間に、届いたメールを全部見るとき）。limit は 1〜MAX_LIST
/// 読むだけ（EXAMINE・BODY.PEEK）。既読にしない
#[allow(clippy::too_many_arguments)]
pub fn list_mail(host: &str, port: u16, user: &str, password: &str, sender: &str, since: u64, skip: &[u64], limit: usize) -> Result<Vec<MailItem>, String> {
    let mut session = Session::open(host, port, user, password)?;
    let search = if sender.trim().is_empty() { format!("UID SEARCH SINCE {}", since_date(since)) } else { format!("UID SEARCH SINCE {} FROM {}", since_date(since), quote(sender)?) };
    let r = session.command(&search)?;
    if !r.status.starts_with("OK") {
        session.logout();
        return Err("mail_search_failed".into());
    }
    let mut uids: Vec<u64> = r
        .untagged
        .iter()
        .filter_map(|l| String::from_utf8_lossy(l).strip_prefix("* SEARCH").map(|s| s.split_whitespace().filter_map(|n| n.parse::<u64>().ok()).collect::<Vec<_>>()))
        .flatten()
        .filter(|uid| !skip.contains(uid))
        .collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.truncate(limit.clamp(1, MAX_LIST));
    let mut found = Vec::new();
    for uid in uids {
        let r = session.command(&format!("UID FETCH {uid} (INTERNALDATE BODY.PEEK[]<0.{MAX_MESSAGE}>)"))?;
        let Some(line) = r.untagged.iter().find(|l| l.windows(6).any(|w| w == b"BODY[]")) else { continue };
        let Some(at) = internal_date(line).filter(|at| *at >= since) else { continue };
        let Some(raw) = message_body(line) else { continue };
        let mail = super::mail::parse(raw);
        if !sender.trim().is_empty() && !super::mail::from_matches(&mail.from, sender) {
            continue;
        }
        found.push(MailItem { uid, at, from: mail.from, subject: mail.subject, text: mail.text.chars().take(MAIL_TEXT_MAX).collect() });
    }
    session.logout();
    // 古い順（届いた順に渡す）
    found.sort_by_key(|m| (m.at, m.uid));
    Ok(found)
}

#[cfg(test)]
pub(crate) mod fake {
    //! テストの偽の IMAP のサーバー（127.0.0.1・暗号なし）。受けた命令を控える
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    pub struct FakeImap {
        pub port: u16,
        pub commands: Arc<Mutex<Vec<String>>>,
    }

    /// INTERNALDATE の形（UTC）
    pub fn date(epoch: u64) -> String {
        let (y, m, d) = super::civil_from_days(epoch as i64 / 86_400);
        let s = epoch % 86_400;
        format!("{d:02}-{}-{y} {:02}:{:02}:{:02} +0000", super::MONTHS[(m - 1) as usize], s / 3600, s / 60 % 60, s % 60)
    }

    /// mails：（INTERNALDATE, 中身）。password が違えば、LOGIN を断る
    pub fn start(password: &'static str, mails: Vec<(String, String)>) -> FakeImap {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let commands = Arc::new(Mutex::new(Vec::new()));
        let log = commands.clone();
        let mails = Arc::new(mails);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                let (log, mails) = (log.clone(), mails.clone());
                std::thread::spawn(move || {
                    let mut out = stream.try_clone().unwrap();
                    let mut input = BufReader::new(stream);
                    let _ = out.write_all(b"* OK fake ready\r\n");
                    let mut line = String::new();
                    while input.read_line(&mut line).unwrap_or(0) > 0 {
                        let text = line.trim_end().to_string();
                        line.clear();
                        let (tag, cmd) = text.split_once(' ').unwrap_or((&text, ""));
                        log.lock().unwrap().push(if cmd.starts_with("LOGIN") { "LOGIN".into() } else { cmd.to_string() });
                        let reply = if cmd.starts_with("LOGIN") {
                            if cmd.contains(&format!("\"{password}\"")) {
                                format!("{tag} OK logged in\r\n")
                            } else {
                                format!("{tag} NO bad password\r\n")
                            }
                        } else if cmd.starts_with("EXAMINE") {
                            format!("* {} EXISTS\r\n{tag} OK [READ-ONLY] done\r\n", mails.len())
                        } else if cmd.starts_with("STATUS") {
                            format!("* STATUS INBOX (MESSAGES {})\r\n{tag} OK done\r\n", mails.len())
                        } else if cmd.starts_with("UID SEARCH") {
                            let uids: Vec<String> = (1..=mails.len()).map(|n| n.to_string()).collect();
                            format!("* SEARCH {}\r\n{tag} OK done\r\n", uids.join(" "))
                        } else if let Some(rest) = cmd.strip_prefix("UID FETCH ") {
                            let uid: usize = rest.split(' ').next().unwrap().parse().unwrap();
                            let (date, body) = &mails[uid - 1];
                            format!("* {uid} FETCH (UID {uid} INTERNALDATE \"{date}\" BODY[]<0> {{{}}}\r\n{body})\r\n{tag} OK done\r\n", body.len())
                        } else if cmd.starts_with("LOGOUT") {
                            let _ = out.write_all(format!("* BYE\r\n{tag} OK bye\r\n").as_bytes());
                            break;
                        } else {
                            format!("{tag} OK done\r\n")
                        };
                        let _ = out.write_all(reply.as_bytes());
                    }
                });
            }
        });
        FakeImap { port, commands }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
    }

    use fake::date;

    /// 外のサーバーに、ログインせずにつなぎ、TLS のあいさつだけを受ける（手で動かす：cargo test -- --ignored）
    #[test]
    #[ignore]
    fn a_real_server_greets_over_tls() {
        let stream = connect("imap.gmail.com", 993).unwrap();
        let mut session = Session { io: BufReader::new(stream), tag: 0 };
        assert!(session.read_line().unwrap().starts_with(b"* OK"));
    }

    #[test]
    fn dates_are_read_and_written() {
        assert_eq!(parse_internal_date("04-Dec-2026 10:00:00 +0900"), Some(days_from_civil(2026, 12, 4) as u64 * 86_400 + 3600));
        assert_eq!(parse_internal_date(" 4-Dec-2026 01:00:00 +0000"), Some(days_from_civil(2026, 12, 4) as u64 * 86_400 + 3600));
        assert_eq!(since_date(days_from_civil(2026, 3, 1) as u64 * 86_400 + 100), "28-Feb-2026");
        let t = now();
        assert_eq!(parse_internal_date(&date(t)), Some(t));
    }

    #[test]
    fn the_newest_fresh_code_from_the_sender_is_taken_without_marking_anything() {
        let t = now();
        let mail = |from: &str, code: &str| format!("From: {from}\r\nSubject: Sign-in code\r\n\r\nYour verification code is {code}.\r\n");
        let server = fake::start(
            "app-pass",
            vec![
                (date(t - 3600), mail("Zoho <noreply@zoho.com>", "111111")),
                (date(t - 30), mail("Zoho <noreply@zoho.com>", "222222")),
                (date(t - 20), mail("Evil <noreply@zoho.com.evil.example>", "999999")),
                (date(t - 10), mail("Zoho <noreply@zoho.com>", "333333")),
            ],
        );
        let code = find_code("127.0.0.1", server.port, "me@example.com", "app-pass", "noreply@zoho.com", t - 60, &[]).unwrap();
        assert_eq!(code.as_deref(), Some("333333"));
        // 使ったコードは飛ばす。古いメールは使わない
        assert_eq!(find_code("127.0.0.1", server.port, "me", "app-pass", "noreply@zoho.com", t - 60, &["333333".into()]).unwrap().as_deref(), Some("222222"));
        assert_eq!(find_code("127.0.0.1", server.port, "me", "app-pass", "noreply@zoho.com", t - 60, &["333333".into(), "222222".into()]).unwrap(), None);
        let commands = server.commands.lock().unwrap().clone();
        assert!(commands.iter().any(|c| c == "EXAMINE INBOX"));
        assert!(commands.iter().any(|c| c.starts_with("UID SEARCH SINCE ") && c.ends_with("FROM \"noreply@zoho.com\"")));
        // 読むだけ：既読にする・消す・選ぶ（SELECT）・送る命令は、使わない
        for c in &commands {
            assert!(!c.contains("STORE") && !c.contains("EXPUNGE") && !c.starts_with("SELECT") && !c.contains("APPEND"), "{c}");
            assert!(!c.starts_with("UID FETCH") || c.contains("BODY.PEEK[]"), "{c}");
        }
        assert!(check("127.0.0.1", server.port, "me", "app-pass").unwrap() == 4);
        assert_eq!(check("127.0.0.1", server.port, "me", "wrong").unwrap_err(), "mail_login_failed");
    }

    #[test]
    fn new_mail_from_the_sender_is_listed_oldest_first_without_marking_anything() {
        let t = now();
        let mail = |from: &str, subject: &str| format!("From: {from}\r\nSubject: {subject}\r\n\r\nInvoice body for {subject}.\r\n");
        let server = fake::start(
            "app-pass",
            vec![
                (date(t - 7200), mail("Billing <bill@example.com>", "old")),
                (date(t - 30), mail("Billing <bill@example.com>", "first")),
                (date(t - 20), mail("Other <x@other.example>", "other")),
                (date(t - 10), mail("Billing <bill@example.com>", "second")),
            ],
        );
        let list = list_mail("127.0.0.1", server.port, "me", "app-pass", "example.com", t - 60, &[], 8).unwrap();
        assert_eq!(list.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["first", "second"]);
        assert_eq!(list[0].uid, 2);
        assert!(list[0].text.contains("Invoice body for first"));
        // 見たものは飛ばす
        let list = list_mail("127.0.0.1", server.port, "me", "app-pass", "example.com", t - 60, &[2], 8).unwrap();
        assert_eq!(list.iter().map(|m| m.uid).collect::<Vec<_>>(), [4]);
        // 0.8.46：送り主を決めなければ、全部（古いものは since で外れる）。数の上限は、新しいほうから
        let list = list_mail("127.0.0.1", server.port, "me", "app-pass", "", t - 60, &[], 8).unwrap();
        assert_eq!(list.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["first", "other", "second"]);
        let list = list_mail("127.0.0.1", server.port, "me", "app-pass", "", t - 60, &[], 2).unwrap();
        assert_eq!(list.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["other", "second"]);
        for c in server.commands.lock().unwrap().iter() {
            assert!(!c.contains("STORE") && !c.contains("EXPUNGE") && !c.starts_with("SELECT") && !c.contains("APPEND"), "{c}");
            assert!(!c.starts_with("UID FETCH") || c.contains("BODY.PEEK[]"), "{c}");
        }
    }
}
