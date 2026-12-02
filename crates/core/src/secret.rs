//! APIキーを包む型。うっかりログやエラーに出さないための最小限の道具。

use std::fmt;

/// APIキー。`{:?}` でも `{}` でも中身は出ない。中身が要るところでだけ `expose()` を呼ぶ。
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Secret(value.into())
    }

    /// キーそのもの。認証ヘッダーを作るところと、保存するところでだけ使う。
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// 画面に出してよい末尾4文字。短いキーは、ほとんどを見せてしまうので出さない。
    pub fn last4(&self) -> String {
        let chars: Vec<char> = self.0.chars().collect();
        if chars.len() < 12 {
            return String::new();
        }
        chars[chars.len() - 4..].iter().collect()
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(***)")
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

/// 文章の中にキーがそのまま入っていたら、伏せ字にする。
/// 提供元のエラー文や通信エラーの文面を、画面に返す前に必ず通す。
pub fn redact(text: &str, secrets: &[&Secret]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        let value = secret.expose();
        if !value.is_empty() {
            out = out.replace(value, "***");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "sk-or-v1-0123456789abcdefWXYZ";

    #[test]
    fn debug_and_display_never_show_the_key() {
        let s = Secret::new(KEY);
        assert_eq!(format!("{s:?}"), "Secret(***)");
        assert_eq!(format!("{s}"), "***");
        // 構造体や Option に入っていても出ない
        let wrapped = format!("{:?}", (Some(&s), vec![s.clone()]));
        assert!(!wrapped.contains(KEY), "{wrapped}");
    }

    #[test]
    fn last4_shows_only_the_tail_of_long_keys() {
        assert_eq!(Secret::new(KEY).last4(), "WXYZ");
        assert_eq!(Secret::new("short-key").last4(), "");
        assert_eq!(Secret::new("").last4(), "");
        // 全角文字が混じっていても、文字の途中で切らない
        assert_eq!(Secret::new("キーキーキーキーキーあいうえ").last4(), "あいうえ");
    }

    #[test]
    fn redact_replaces_every_occurrence() {
        let s = Secret::new(KEY);
        let text = format!("Incorrect API key provided: {KEY}. You sent {KEY}");
        let out = redact(&text, &[&s]);
        assert!(!out.contains(KEY));
        assert_eq!(out, "Incorrect API key provided: ***. You sent ***");
        assert_eq!(redact("no secret here", &[&s]), "no secret here");
        assert_eq!(redact("anything", &[&Secret::new("")]), "anything");
    }
}
