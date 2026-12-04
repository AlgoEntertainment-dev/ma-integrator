//! 0.6.65：届いたメール（RFC 5322・MIME）から、送り主・件名・本文の文を取り出し、ワンタイムのコードを探す。
//! 文字コードは、UTF-8 として読む（ISO-2022-JP などでも、数字は ASCII なので、コードは読める）

use base64::Engine as _;

/// メールの要点
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Parsed {
    pub from: String,
    pub subject: String,
    /// 本文の文（text/plain と、タグを除いた text/html）
    pub text: String,
}

fn split_head(raw: &[u8]) -> (&[u8], &[u8]) {
    for (sep, len) in [(&b"\r\n\r\n"[..], 4), (&b"\n\n"[..], 2)] {
        if let Some(i) = raw.windows(len).position(|w| w == sep) {
            return (&raw[..i], &raw[i + len..]);
        }
    }
    (raw, &[])
}

/// 見出し（折り返しをつないだもの。名前は小文字）
fn headers(head: &[u8]) -> Vec<(String, String)> {
    let text = String::from_utf8_lossy(head);
    let mut out: Vec<(String, String)> = Vec::new();
    for line in text.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.starts_with([' ', '\t']) {
            if let Some(last) = out.last_mut() {
                last.1.push(' ');
                last.1.push_str(line.trim());
            }
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            out.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
        }
    }
    out
}

fn header<'a>(list: &'a [(String, String)], name: &str) -> &'a str {
    list.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str()).unwrap_or_default()
}

/// Content-Type などの、名前つきの値（boundary・charset）
fn param(value: &str, name: &str) -> Option<String> {
    for part in value.split(';').skip(1) {
        let (k, v) = part.split_once('=')?;
        if k.trim().eq_ignore_ascii_case(name) {
            return Some(v.trim().trim_matches('"').to_string());
        }
    }
    None
}

fn decode_qp(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        if body[i] == b'=' {
            let rest = &body[i + 1..];
            if rest.starts_with(b"\r\n") {
                i += 3;
                continue;
            }
            if rest.starts_with(b"\n") {
                i += 2;
                continue;
            }
            if rest.len() >= 2 {
                if let Ok(byte) = u8::from_str_radix(&String::from_utf8_lossy(&rest[..2]), 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(body[i]);
        i += 1;
    }
    out
}

fn decode_b64(body: &[u8]) -> Vec<u8> {
    let clean: Vec<u8> = body.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect();
    base64::engine::general_purpose::STANDARD.decode(&clean).or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(clean.strip_suffix(b"=").unwrap_or(&clean))).unwrap_or_default()
}

/// 件名などの、=?UTF-8?B?…?= の形を読む
pub fn decode_words(value: &str) -> String {
    let mut out = String::new();
    let mut rest = value;
    let mut last_was_word = false;
    while let Some(start) = rest.find("=?") {
        let before = &rest[..start];
        let after = &rest[start + 2..];
        let parts: Vec<&str> = after.splitn(4, '?').collect();
        if parts.len() < 4 || !parts[3].starts_with('=') {
            out.push_str(&rest[..start + 2]);
            rest = after;
            last_was_word = false;
            continue;
        }
        // 2つの形のあいだの空白は、捨てる（RFC 2047）
        if !(last_was_word && before.trim().is_empty()) {
            out.push_str(before);
        }
        let data = parts[2];
        let bytes = match parts[1].to_ascii_uppercase().as_str() {
            "B" => decode_b64(data.as_bytes()),
            "Q" => decode_qp(data.replace('_', " ").as_bytes()),
            _ => data.as_bytes().to_vec(),
        };
        out.push_str(&String::from_utf8_lossy(&bytes));
        rest = &parts[3][1..];
        last_was_word = true;
    }
    out.push_str(rest);
    out
}

/// HTML から、文だけを取り出す（style・script は捨てる）
fn html_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 2);
    let lower = html.to_ascii_lowercase();
    let mut i = 0;
    while i < html.len() {
        if lower[i..].starts_with("<style") || lower[i..].starts_with("<script") {
            let close = if lower[i..].starts_with("<style") { "</style" } else { "</script" };
            match lower[i..].find(close) {
                Some(end) => i += end + close.len(),
                None => break,
            }
            continue;
        }
        let c = html[i..].chars().next().unwrap_or(' ');
        if c == '<' {
            match html[i..].find('>') {
                Some(end) => {
                    out.push(' ');
                    i += end + 1;
                }
                None => break,
            }
            continue;
        }
        out.push(c);
        i += c.len_utf8();
    }
    let out = out.replace("&nbsp;", " ").replace("&#160;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'");
    let mut decoded = String::with_capacity(out.len());
    let mut rest = out.as_str();
    while let Some(start) = rest.find("&#") {
        decoded.push_str(&rest[..start]);
        let tail = &rest[start + 2..];
        let end = tail.find(';').filter(|e| *e <= 7);
        let ch = end.and_then(|e| {
            let n = &tail[..e];
            let code = if let Some(hex) = n.strip_prefix(['x', 'X']) { u32::from_str_radix(hex, 16).ok() } else { n.parse::<u32>().ok() };
            code.and_then(char::from_u32)
        });
        match (end, ch) {
            (Some(e), Some(c)) => {
                decoded.push(c);
                rest = &tail[e + 1..];
            }
            _ => {
                decoded.push_str("&#");
                rest = tail;
            }
        }
    }
    decoded.push_str(rest);
    decoded.replace("&amp;", "&")
}

fn walk(raw: &[u8], depth: usize, texts: &mut Vec<String>) {
    let (head, body) = split_head(raw);
    let list = headers(head);
    let content_type = header(&list, "content-type").to_ascii_lowercase();
    if content_type.starts_with("multipart/") && depth < 6 {
        let Some(boundary) = param(header(&list, "content-type"), "boundary") else { return };
        let marker = format!("--{boundary}");
        let body = String::from_utf8_lossy(body).into_owned();
        for part in body.split(marker.as_str()).skip(1) {
            if part.starts_with("--") {
                break;
            }
            let part = part.strip_prefix("\r\n").or_else(|| part.strip_prefix('\n')).unwrap_or(part);
            walk(part.as_bytes(), depth + 1, texts);
        }
        return;
    }
    if !(content_type.is_empty() || content_type.starts_with("text/")) {
        return;
    }
    let encoding = header(&list, "content-transfer-encoding").to_ascii_lowercase();
    let bytes = match encoding.as_str() {
        "base64" => decode_b64(body),
        "quoted-printable" => decode_qp(body),
        _ => body.to_vec(),
    };
    let text = String::from_utf8_lossy(&bytes).into_owned();
    texts.push(if content_type.starts_with("text/html") { html_text(&text) } else { text });
}

/// メールを読む（大きすぎる本文は、頭だけ）
pub fn parse(raw: &[u8]) -> Parsed {
    let raw = &raw[..raw.len().min(1_000_000)];
    let (head, _) = split_head(raw);
    let list = headers(head);
    let mut texts = Vec::new();
    walk(raw, 0, &mut texts);
    Parsed { from: decode_words(header(&list, "from")), subject: decode_words(header(&list, "subject")), text: texts.join("\n") }
}

/// コードの近くにある言葉
const KEYWORDS: [&str; 16] =
    ["code", "コード", "認証", "確認番号", "ワンタイム", "otp", "verification", "verify", "passcode", "one-time", "pin", "暗証", "セキュリティ", "ログイン", "sign-in", "security"];

fn near_keyword(lower: &str, start: usize, end: usize) -> bool {
    let mut from = start.saturating_sub(160);
    while !lower.is_char_boundary(from) {
        from -= 1;
    }
    let mut to = (end + 60).min(lower.len());
    while !lower.is_char_boundary(to) {
        to += 1;
    }
    KEYWORDS.iter().any(|k| lower[from..to].contains(k))
}

/// 文の中から、ワンタイムのコードを探す。数字 4〜8 桁（「123 456」「123-456」も）か、コードの言葉のそばの英数字 6〜8 文字。
/// 日付・時刻・金額・電話番号らしいものは、選ばない
pub fn find_code(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    // to_lowercase で長さが変わる文字があると、場所がずれるので、そのときは、元の文で言葉を探す
    let lower = if lower.len() == text.len() { lower } else { text.to_string() };
    let bytes = text.as_bytes();
    let mut best: Option<(i32, String)> = None;
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_alphanumeric() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
            i += 1;
        }
        let mut end = i;
        let mut token = text[start..end].to_string();
        // 「123 456」「123-456」：3桁・3桁を、1つのコードとみなす
        if token.len() == 3
            && token.chars().all(|c| c.is_ascii_digit())
            && end + 4 <= bytes.len()
            && matches!(bytes[end], b' ' | b'-')
            && bytes[end + 1..end + 4].iter().all(u8::is_ascii_digit)
            && bytes.get(end + 4).is_none_or(|b| !b.is_ascii_alphanumeric())
        {
            token.push_str(&text[end + 1..end + 4]);
            end += 4;
            i = end;
        }
        let digits = token.chars().all(|c| c.is_ascii_digit());
        let letters = token.chars().filter(char::is_ascii_alphabetic).count();
        let len = token.len();
        let near = near_keyword(&lower, start, end);
        let prev = if start > 0 { bytes[start - 1] } else { b' ' };
        let next = bytes.get(end).copied().unwrap_or(b' ');
        let mut score = if digits && (4..=8).contains(&len) {
            match len {
                6 => 4,
                7 | 8 => 2,
                _ => 1,
            }
        } else if !digits && (6..=8).contains(&len) && letters > 0 && letters < len && token == token.to_ascii_uppercase() && near {
            1
        } else {
            continue;
        };
        if near {
            score += 10;
        }
        // 日付・時刻・番号の一部（/ : . , の隣）・金額（¥ $ 円）・年（19xx・20xx の4桁）
        if matches!(prev, b'/' | b':' | b'.' | b',' | b'$' | b'+') || matches!(next, b'/' | b':' | b',') || (next == b'.' && bytes.get(end + 1).is_some_and(u8::is_ascii_digit)) {
            score -= 12;
        }
        if text[..start].ends_with('¥') || text[..start].ends_with('￥') || text[end..].starts_with('円') || text[end..].starts_with('年') {
            score -= 12;
        }
        if digits && len == 4 && (token.starts_with("19") || token.starts_with("20")) {
            score -= 3;
        }
        if score <= 0 {
            continue;
        }
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, token));
        }
    }
    // コードの言葉のそばに無い数字は、6桁のとき（それらしいとき）だけ
    best.filter(|(score, code)| *score >= 10 || (code.len() == 6 && *score >= 4)).map(|(_, code)| code)
}

/// 送り主の欄が、決めた送り主（住所か、その一部・ドメイン）か
pub fn from_matches(from: &str, sender: &str) -> bool {
    let sender = sender.trim().to_ascii_lowercase();
    if sender.is_empty() {
        return false;
    }
    // 名前の部分ではなく、住所（< > の中か、全体）で見る
    let lower = from.to_ascii_lowercase();
    let address = lower.rsplit_once('<').and_then(|(_, a)| a.split_once('>')).map(|(a, _)| a.trim().to_string()).unwrap_or_else(|| lower.trim().to_string());
    if sender.contains('@') {
        return address == sender;
    }
    // ドメインだけ：その住所のドメインが、そのドメインか、その下
    let domain = address.rsplit_once('@').map(|(_, d)| d).unwrap_or_default();
    domain == sender || domain.ends_with(&format!(".{sender}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_found_near_their_words_and_dates_and_prices_are_skipped() {
        assert_eq!(find_code("Your verification code is 482913. It expires in 10 minutes.").as_deref(), Some("482913"));
        assert_eq!(find_code("2026/12/04 10:15\n認証コード：7351\nこのコードは 10 分で切れます").as_deref(), Some("7351"));
        assert_eq!(find_code("ログインの確認コードは 123 456 です").as_deref(), Some("123456"));
        assert_eq!(find_code("Use code 123-456 to sign in").as_deref(), Some("123456"));
        assert_eq!(find_code("Your one-time passcode: K7Q2ZP").as_deref(), Some("K7Q2ZP"));
        assert_eq!(find_code("ご注文 ¥1,980 ありがとうございました 2026年12月4日"), None);
        assert_eq!(find_code("お問い合わせ番号 2026"), None);
        // 言葉が無くても、6桁の数字が1つなら、それらしい
        assert_eq!(find_code("482913").as_deref(), Some("482913"));
    }

    #[test]
    fn multipart_base64_and_quoted_printable_mails_are_read() {
        let html = base64::engine::general_purpose::STANDARD.encode("<html><style>p{color:red}</style><body><p>Your code: <b>905172</b></p></body></html>");
        let raw = format!(
            "From: =?UTF-8?B?{}?= <noreply@zoho.com>\r\nSubject: =?UTF-8?Q?=E8=AA=8D=E8=A8=BC?= code\r\nContent-Type: multipart/alternative; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=E3=82=B3=E3=83=BC=E3=83=89=EF=BC=9A905172=\r\n\r\n--b1\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n\r\n{html}\r\n--b1--\r\n",
            base64::engine::general_purpose::STANDARD.encode("ゾーホー")
        );
        let parsed = parse(raw.as_bytes());
        assert_eq!(parsed.from, "ゾーホー <noreply@zoho.com>");
        assert_eq!(parsed.subject, "認証 code");
        assert!(parsed.text.contains("コード：905172"));
        assert!(parsed.text.contains("Your code:  905172"));
        assert!(!parsed.text.contains("color"));
        assert_eq!(find_code(&format!("{}\n{}", parsed.subject, parsed.text)).as_deref(), Some("905172"));
    }

    #[test]
    fn the_sender_is_checked_by_its_address() {
        assert!(from_matches("Zoho <noreply@zoho.com>", "noreply@zoho.com"));
        assert!(from_matches("noreply@accounts.zoho.com", "zoho.com"));
        assert!(!from_matches("\"noreply@zoho.com\" <evil@example.com>", "noreply@zoho.com"));
        assert!(!from_matches("x <a@evilzoho.com>", "zoho.com"));
        assert!(!from_matches("x <a@zoho.com>", ""));
    }
}
