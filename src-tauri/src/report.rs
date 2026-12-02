//! 0.6.8（B）：不具合の報告に使う、OS の名前と版だけを返す（利用者の名前・場所・PC の名前は入れない）。
//! 外には何も送らない。画面の「報告用の情報を写す」が、クリップボードに写すだけ。

#[allow(unused_imports)]
use std::process::Command;

/// OS の名前と版（例：「Windows 11 (10.0.26200.7171) x86_64」）。分からなければ、OS の種類だけ
pub fn os_version() -> String {
    let arch = std::env::consts::ARCH;
    match detail() {
        Some(v) => format!("{v} {arch}"),
        None => format!("{} {arch}", std::env::consts::OS),
    }
}

#[cfg(windows)]
fn detail() -> Option<String> {
    use std::os::windows::process::CommandExt;
    // 窓を出さずに「ver」を動かす（「Microsoft Windows [Version 10.0.26200.7171]」）
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = Command::new("cmd").args(["/d", "/c", "ver"]).creation_flags(CREATE_NO_WINDOW).output().ok()?;
    parse_windows_ver(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(target_os = "macos")]
fn detail() -> Option<String> {
    let out = Command::new("sw_vers").arg("-productVersion").output().ok()?;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.')).then(|| format!("macOS {v}"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn detail() -> Option<String> {
    let text = std::fs::read_to_string("/etc/os-release").ok()?;
    let line = text.lines().find(|l| l.starts_with("PRETTY_NAME="))?;
    let v: String = line["PRETTY_NAME=".len()..].trim_matches('"').chars().take(60).collect();
    (!v.is_empty()).then_some(v)
}

/// 「ver」の出力から、版の数（10.0.26200.7171）だけを取り出す。ビルド番号が 22000 以上なら Windows 11
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_ver(text: &str) -> Option<String> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let version: String = text[start..].chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let build: u32 = version.split('.').nth(2)?.parse().ok()?;
    let name = if build >= 22000 { "Windows 11" } else { "Windows 10" };
    Some(format!("{name} ({version})"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_version_from_ver() {
        assert_eq!(parse_windows_ver("\r\nMicrosoft Windows [Version 10.0.26200.7171]\r\n").as_deref(), Some("Windows 11 (10.0.26200.7171)"));
        assert_eq!(parse_windows_ver("Microsoft Windows [バージョン 10.0.19045.5011]").as_deref(), Some("Windows 10 (10.0.19045.5011)"));
        assert_eq!(parse_windows_ver("no version here"), None);
    }
}
