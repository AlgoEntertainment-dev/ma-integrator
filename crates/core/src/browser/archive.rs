//! 0.6.4（B3）：落としたまとめたファイル（zip・rar・7z・tar・tar.gz）の中を、名前の一覧だけ見る。展開はしない。
//!
//! - zip（docx・jar などの zip の形も）：最後にある「中の一覧」（central directory）を読む。zip64 も読む
//! - rar（RAR4・RAR5）：ファイルごとの見出しを、先頭から順に読む（見出しが暗号になっているものは、読めない）
//! - 7z：中の一覧はふつう圧縮されていて、展開しないと読めない。読めないものは、保存しない（安全な側）
//! - tar・tar.gz・tgz（0.6.5）：見出しを先頭から順に読む。tar.gz は、ほどきながら見出しだけを読む（2GB まで。ファイルには書き出さない）。リンクの行き先も見る
//!
//! 中に動かせるファイルがある・中の名前が外を指す（../ や、絶対の場所）・読めない、なら、保存しない

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use super::files::blocked_name;

/// 見る名前の数の上限（これより多いものは、読めないとみなす）
const MAX_ENTRIES: usize = 100_000;
/// 中の一覧の大きさの上限（これより大きいものは、読めないとみなす）
const MAX_DIRECTORY_BYTES: u64 = 64 * 1024 * 1024;

/// まとめたファイルの中を見た結果（保存しない理由）。まとめたファイルでなければ、または問題が無ければ None
pub fn archive_problem(path: &Path) -> Option<&'static str> {
    let mut file = File::open(path).ok()?;
    let mut block = [0u8; TAR_BLOCK];
    let read = read_full(&mut file, &mut block).ok()?;
    let head = &block[..read];
    let names = if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") {
        zip_names(&mut file)
    } else if head.starts_with(b"Rar!\x1a\x07\x01\x00") {
        rar5_names(&mut file)
    } else if head.starts_with(b"Rar!\x1a\x07\x00") {
        rar4_names(&mut file)
    } else if head.starts_with(&[b'7', b'z', 0xBC, 0xAF, 0x27, 0x1C]) {
        None
    } else if is_tar_header(head) {
        // 0.6.5（ISSUES 276）：tar は、見出しを先頭から順に読む（展開しない）
        file.seek(SeekFrom::Start(0)).ok()?;
        tar_names(&mut file, u64::MAX)
    } else if head.starts_with(&[0x1F, 0x8B]) {
        // tar.gz・tgz：ほどきながら、tar の見出しだけを読む（ファイルには書き出さない）。中が tar でない gz は、今までどおり見ない
        file.seek(SeekFrom::Start(0)).ok()?;
        let mut gz = flate2::read::MultiGzDecoder::new(std::io::BufReader::new(file));
        let mut first = [0u8; TAR_BLOCK];
        let got = read_full(&mut gz, &mut first).ok();
        if !got.is_some_and(|n| is_tar_header(&first[..n])) {
            return None;
        }
        let mut stream = std::io::Cursor::new(first.to_vec()).chain(gz);
        tar_names(&mut stream, MAX_UNPACKED_TAR_BYTES)
    } else {
        return None;
    };
    let Some(names) = names else { return Some("archive_unreadable") };
    names_problem(&names)
}

/// 中の名前の一覧の問題（動かせるファイル・外を指す名前）
pub fn names_problem(names: &[String]) -> Option<&'static str> {
    for name in names {
        let clean = name.replace('\\', "/");
        let outside = clean.starts_with('/') || clean.split('/').any(|p| p == "..") || clean.get(1..2) == Some(":") || clean.contains('\0');
        if outside {
            return Some("archive_outside");
        }
    }
    for name in names {
        let clean = name.replace('\\', "/");
        let last = clean.rsplit('/').next().unwrap_or_default();
        if !last.is_empty() && blocked_name(last) {
            return Some("archive_executable");
        }
    }
    None
}

fn u16_at(b: &[u8], i: usize) -> Option<u64> {
    Some(u16::from_le_bytes(b.get(i..i + 2)?.try_into().ok()?) as u64)
}
fn u32_at(b: &[u8], i: usize) -> Option<u64> {
    Some(u32::from_le_bytes(b.get(i..i + 4)?.try_into().ok()?) as u64)
}
fn u64_at(b: &[u8], i: usize) -> Option<u64> {
    Some(u64::from_le_bytes(b.get(i..i + 8)?.try_into().ok()?))
}

fn read_at(file: &mut File, at: u64, len: u64) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(at)).ok()?;
    let mut buf = vec![0u8; usize::try_from(len).ok()?];
    file.read_exact(&mut buf).ok()?;
    Some(buf)
}

/// zip の中の一覧（central directory）から、名前を読む
fn zip_names(file: &mut File) -> Option<Vec<String>> {
    let size = file.seek(SeekFrom::End(0)).ok()?;
    // 終わりの印（EOCD）は、最後の 22 バイト＋説明（最大 65535 バイト）の中にある
    let tail_len = size.min(22 + 65_535 + 20);
    let tail = read_at(file, size - tail_len, tail_len)?;
    let eocd = (0..=tail.len().checked_sub(22)?).rev().find(|&i| tail[i..].starts_with(b"PK\x05\x06"))?;
    let mut count = u16_at(&tail, eocd + 10)?;
    let mut dir_size = u32_at(&tail, eocd + 12)?;
    let mut dir_at = u32_at(&tail, eocd + 16)?;
    if count == 0xFFFF || dir_size == 0xFFFF_FFFF || dir_at == 0xFFFF_FFFF {
        // zip64：終わりの印の手前に、zip64 の終わりの印の場所がある
        let locator = eocd.checked_sub(20)?;
        if !tail[locator..].starts_with(b"PK\x06\x07") {
            return None;
        }
        let record_at = u64_at(&tail, locator + 8)?;
        let record = read_at(file, record_at, 56)?;
        if !record.starts_with(b"PK\x06\x06") {
            return None;
        }
        count = u64_at(&record, 32)?;
        dir_size = u64_at(&record, 40)?;
        dir_at = u64_at(&record, 48)?;
    }
    if count as usize > MAX_ENTRIES || dir_size > MAX_DIRECTORY_BYTES || dir_at.checked_add(dir_size)? > size {
        return None;
    }
    let dir = read_at(file, dir_at, dir_size)?;
    let mut names = Vec::new();
    let mut i = 0usize;
    for _ in 0..count {
        if !dir.get(i..)?.starts_with(b"PK\x01\x02") {
            return None;
        }
        let name_len = u16_at(&dir, i + 28)? as usize;
        let extra_len = u16_at(&dir, i + 30)? as usize;
        let comment_len = u16_at(&dir, i + 32)? as usize;
        let name = dir.get(i + 46..i + 46 + name_len)?;
        names.push(String::from_utf8_lossy(name).into_owned());
        i += 46 + name_len + extra_len + comment_len;
    }
    Some(names)
}

/// tar の見出しの大きさ
const TAR_BLOCK: usize = 512;
/// tar.gz をほどいて読む量の上限（これより大きいものは、読めないとみなす。小さく詰めた大きな tar で、時間を使い切らないため）
const MAX_UNPACKED_TAR_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// 足りるまで読む（終わりに着いたら、そこまでの数）
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match r.read(&mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(got)
}

/// tar の見出しか（ustar の印と、見出しの合計の数が合う）
fn is_tar_header(h: &[u8]) -> bool {
    h.len() == TAR_BLOCK && &h[257..262] == b"ustar" && tar_checksum_ok(h)
}

fn tar_checksum_ok(h: &[u8]) -> bool {
    let Some(want) = tar_number(&h[148..156]) else { return false };
    let sum: u64 = h.iter().enumerate().map(|(i, b)| if (148..156).contains(&i) { 32 } else { *b as u64 }).sum();
    sum == want
}

/// tar の数（8 進の文字。大きいものは、先頭のビットが立った 256 進）
fn tar_number(field: &[u8]) -> Option<u64> {
    if field.first().is_some_and(|b| b & 0x80 != 0) {
        let mut value = (field[0] & 0x7F) as u64;
        for b in &field[1..] {
            value = value.checked_mul(256)?.checked_add(*b as u64)?;
        }
        return Some(value);
    }
    let text: String = field.iter().take_while(|b| **b != 0).map(|b| *b as char).collect();
    let text = text.trim();
    if text.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(text, 8).ok()
}

fn tar_text(field: &[u8]) -> String {
    let end = field.iter().position(|b| *b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

/// 中身を読み飛ばす
fn tar_skip(r: &mut impl Read, len: u64) -> Option<()> {
    let copied = std::io::copy(&mut r.take(len), &mut std::io::sink()).ok()?;
    (copied == len).then_some(())
}

/// 中身を読む（長い名前・PAX の見出し。大きすぎるものは、読めないとみなす）
fn tar_read(r: &mut impl Read, size: u64, padded: u64) -> Option<Vec<u8>> {
    if size > 1024 * 1024 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    r.read_exact(&mut data).ok()?;
    tar_skip(r, padded - size)?;
    Some(data)
}

/// PAX の見出し（「長さ 名前=値」の行）から、ひとつの値を読む
fn pax_value(data: &[u8], key: &str) -> Option<String> {
    let text = String::from_utf8_lossy(data);
    text.split('\n').filter_map(|line| line.split_once(' ').map(|(_, rest)| rest)).find_map(|kv| kv.strip_prefix(key).and_then(|v| v.strip_prefix('=')).map(str::to_string))
}

/// tar の見出しから、名前を読む（リンクの行き先も、名前として見る。外を指すリンクは、外を指す名前と同じに扱う）
fn tar_names(r: &mut impl Read, limit: u64) -> Option<Vec<String>> {
    let mut names = Vec::new();
    let mut total = 0u64;
    let (mut long_name, mut long_link, mut pax_path, mut pax_link) = (None, None, None, None);
    let mut zeros = 0;
    loop {
        let mut h = [0u8; TAR_BLOCK];
        let got = read_full(r, &mut h).ok()?;
        if got == 0 {
            // 終わりの印（空の見出し 2 つ）が無くても、見出しの切れ目で終わっていれば、読めたとみなす
            return (!names.is_empty() || zeros > 0).then_some(names);
        }
        if got < TAR_BLOCK {
            return None;
        }
        total = total.checked_add(TAR_BLOCK as u64)?;
        if h.iter().all(|b| *b == 0) {
            zeros += 1;
            if zeros >= 2 {
                return Some(names);
            }
            continue;
        }
        zeros = 0;
        if !tar_checksum_ok(&h) {
            return None;
        }
        let size = tar_number(&h[124..136])?;
        let padded = size.checked_add(TAR_BLOCK as u64 - 1)? / TAR_BLOCK as u64 * TAR_BLOCK as u64;
        total = total.checked_add(padded)?;
        if total > limit || names.len() > MAX_ENTRIES {
            return None;
        }
        match h[156] {
            b'L' => long_name = Some(tar_text(&tar_read(r, size, padded)?)),
            b'K' => long_link = Some(tar_text(&tar_read(r, size, padded)?)),
            b'x' => {
                let data = tar_read(r, size, padded)?;
                pax_path = pax_value(&data, "path");
                pax_link = pax_value(&data, "linkpath");
            }
            b'g' => tar_skip(r, padded)?,
            kind => {
                let mut name = tar_text(&h[0..100]);
                let prefix = if &h[257..262] == b"ustar" { tar_text(&h[345..500]) } else { String::new() };
                if !prefix.is_empty() {
                    name = format!("{prefix}/{name}");
                }
                names.push(pax_path.take().or(long_name.take()).unwrap_or(name));
                let link = pax_link.take().or(long_link.take()).unwrap_or_else(|| tar_text(&h[157..257]));
                if (kind == b'1' || kind == b'2') && !link.is_empty() {
                    names.push(link);
                }
                tar_skip(r, padded)?;
            }
        }
    }
}

/// RAR5 の、長さの変わる数（7 ビットずつ）
fn vint(b: &[u8], i: &mut usize) -> Option<u64> {
    let mut value = 0u64;
    for shift in (0..64).step_by(7) {
        let byte = *b.get(*i)?;
        *i += 1;
        value |= ((byte & 0x7F) as u64) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

/// RAR5 の、ファイルごとの見出しから、名前を読む
fn rar5_names(file: &mut File) -> Option<Vec<String>> {
    let size = file.seek(SeekFrom::End(0)).ok()?;
    let mut pos = 8u64;
    let mut names = Vec::new();
    while pos < size && names.len() <= MAX_ENTRIES {
        // CRC32（4）・見出しの大きさ（最大 3 バイトの vint）
        let lead = read_at(file, pos, (size - pos).min(16))?;
        let mut i = 4usize;
        let header_size = vint(&lead, &mut i)?;
        if header_size == 0 || header_size > 2 * 1024 * 1024 {
            return None;
        }
        let body_at = pos + i as u64;
        let header = read_at(file, body_at, header_size)?;
        let mut j = 0usize;
        let kind = vint(&header, &mut j)?;
        let flags = vint(&header, &mut j)?;
        if flags & 0x01 != 0 {
            vint(&header, &mut j)?;
        }
        let data_size = if flags & 0x02 != 0 { vint(&header, &mut j)? } else { 0 };
        match kind {
            // 見出しが暗号になっている：中の名前は読めない
            4 => return None,
            2 => {
                let file_flags = vint(&header, &mut j)?;
                vint(&header, &mut j)?; // 展開したときの大きさ
                vint(&header, &mut j)?; // 属性
                if file_flags & 0x02 != 0 {
                    j += 4;
                }
                if file_flags & 0x04 != 0 {
                    j += 4;
                }
                vint(&header, &mut j)?; // 圧縮のしかた
                vint(&header, &mut j)?; // 作った OS
                let name_len = vint(&header, &mut j)? as usize;
                names.push(String::from_utf8_lossy(header.get(j..j + name_len)?).into_owned());
            }
            5 => return Some(names),
            _ => {}
        }
        pos = body_at.checked_add(header_size)?.checked_add(data_size)?;
    }
    Some(names)
}

/// RAR4 の、ファイルごとの見出しから、名前を読む
fn rar4_names(file: &mut File) -> Option<Vec<String>> {
    let size = file.seek(SeekFrom::End(0)).ok()?;
    let mut pos = 7u64;
    let mut names = Vec::new();
    while pos + 7 <= size && names.len() <= MAX_ENTRIES {
        let lead = read_at(file, pos, 7)?;
        let kind = lead[2];
        let flags = u16_at(&lead, 3)?;
        let header_size = u16_at(&lead, 5)?;
        if header_size < 7 {
            return None;
        }
        let header = read_at(file, pos, header_size)?;
        let mut add = if flags & 0x8000 != 0 { u32_at(&header, 7)? } else { 0 };
        match kind {
            // 見出しが暗号になっている：中の名前は読めない
            0x73 if flags & 0x0080 != 0 => return None,
            0x74 => {
                if flags & 0x0100 != 0 {
                    add += u32_at(&header, 32)? << 32;
                }
                let name_len = u16_at(&header, 26)? as usize;
                let name_at = if flags & 0x0100 != 0 { 40 } else { 32 };
                let raw = header.get(name_at..name_at + name_len)?;
                // 名前が Unicode のときは、0 の後ろに別の形で入っている。前の部分だけを見る
                let raw = raw.split(|&b| b == 0).next().unwrap_or_default();
                names.push(String::from_utf8_lossy(raw).into_owned());
            }
            0x7B => return Some(names),
            _ => {}
        }
        pos = pos.checked_add(header_size)?.checked_add(add)?;
    }
    Some(names)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 決まった形の zip を作る（中身は入れない。名前の一覧だけ）
    fn zip(names: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut dir = Vec::new();
        for name in names {
            let at = out.len() as u32;
            out.extend_from_slice(b"PK\x03\x04");
            out.extend_from_slice(&[20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&[0, 0]);
            out.extend_from_slice(name.as_bytes());
            dir.extend_from_slice(b"PK\x01\x02");
            dir.extend_from_slice(&[20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            dir.extend_from_slice(&(name.len() as u16).to_le_bytes());
            // 足しの長さ・説明の長さ・ディスク・内の属性（各2）・外の属性（4）
            dir.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            dir.extend_from_slice(&at.to_le_bytes());
            dir.extend_from_slice(name.as_bytes());
        }
        let dir_at = out.len() as u32;
        out.extend_from_slice(&dir);
        out.extend_from_slice(b"PK\x05\x06\0\0\0\0");
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(dir.len() as u32).to_le_bytes());
        out.extend_from_slice(&dir_at.to_le_bytes());
        out.extend_from_slice(&[0, 0]);
        out
    }

    fn rar5(names: &[&str]) -> Vec<u8> {
        let mut out = b"Rar!\x1a\x07\x01\x00".to_vec();
        // 本体の見出し（種類 1）
        out.extend_from_slice(&[0, 0, 0, 0, 3, 1, 0, 0]);
        for name in names {
            let mut body = vec![2u8, 0x02, 3]; // 種類 2・データあり・データ 3 バイト
            body.extend_from_slice(&[0, 3, 0x20, 0, 0]); // 旗・大きさ・属性・圧縮・OS
            body.push(name.len() as u8);
            body.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&[0, 0, 0, 0, body.len() as u8]);
            out.extend_from_slice(&body);
            out.extend_from_slice(b"abc");
        }
        out.extend_from_slice(&[0, 0, 0, 0, 3, 5, 0, 0]);
        out
    }

    fn rar4(names: &[&str]) -> Vec<u8> {
        let mut out = b"Rar!\x1a\x07\x00".to_vec();
        out.extend_from_slice(&[0, 0, 0x73, 0, 0, 13, 0, 0, 0, 0, 0, 0, 0]);
        for name in names {
            let size = 32 + name.len() as u16;
            let mut h = vec![0u8, 0, 0x74];
            h.extend_from_slice(&0x8000u16.to_le_bytes());
            h.extend_from_slice(&size.to_le_bytes());
            h.extend_from_slice(&3u32.to_le_bytes()); // 詰めた大きさ
            h.extend_from_slice(&[0; 4 + 1 + 4 + 4 + 1 + 1]);
            h.extend_from_slice(&(name.len() as u16).to_le_bytes());
            h.extend_from_slice(&[0; 4]);
            h.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&h);
            out.extend_from_slice(b"abc");
        }
        out.extend_from_slice(&[0, 0, 0x7B, 0, 0, 7, 0]);
        out
    }

    fn check(bytes: &[u8]) -> Option<&'static str> {
        static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!("maic-archive-{}-{n}", std::process::id()));
        std::fs::write(&path, bytes).unwrap();
        let out = archive_problem(&path);
        let _ = std::fs::remove_file(&path);
        out
    }

    #[test]
    fn zip_names_are_listed_without_unpacking() {
        assert_eq!(check(&zip(&["model.glb", "textures/a.png"])), None);
        assert_eq!(check(&zip(&["model.glb", "tools/setup.exe"])), Some("archive_executable"));
        assert_eq!(check(&zip(&["readme.txt", "run.LNK"])), Some("archive_executable"));
        assert_eq!(check(&zip(&["../../evil.txt"])), Some("archive_outside"));
        assert_eq!(check(&zip(&["C:\\Windows\\a.txt"])), Some("archive_outside"));
        assert_eq!(check(&zip(&["/etc/passwd"])), Some("archive_outside"));
        // 壊れた zip は、読めないので保存しない
        let mut broken = zip(&["a.png"]);
        broken.truncate(broken.len() - 10);
        assert_eq!(check(&broken), Some("archive_unreadable"));
    }

    #[test]
    fn rar_names_are_listed_and_7z_is_not_kept() {
        assert_eq!(check(&rar5(&["model.glb", "a.png"])), None);
        assert_eq!(check(&rar5(&["model.glb", "bin/tool.exe"])), Some("archive_executable"));
        assert_eq!(check(&rar4(&["model.glb"])), None);
        assert_eq!(check(&rar4(&["x/../../a.scr"])), Some("archive_outside"));
        assert_eq!(check(&rar4(&["help.chm"])), Some("archive_executable"));
        assert_eq!(check(&[b'7', b'z', 0xBC, 0xAF, 0x27, 0x1C, 0, 4, 1, 2, 3]), Some("archive_unreadable"));
        // まとめたファイルでなければ、見ない
        assert_eq!(check(b"glTF\x02\0\0\0"), None);
    }

    /// tar の見出し1つ（ustar）
    fn tar_header(name: &str, kind: u8, size: usize, link: &str) -> Vec<u8> {
        let mut h = vec![0u8; TAR_BLOCK];
        h[..name.len()].copy_from_slice(name.as_bytes());
        h[100..107].copy_from_slice(b"0000644");
        h[124..135].copy_from_slice(format!("{size:011o}").as_bytes());
        h[156] = kind;
        h[157..157 + link.len()].copy_from_slice(link.as_bytes());
        h[257..263].copy_from_slice(b"ustar\0");
        h[263..265].copy_from_slice(b"00");
        let sum: u32 = h.iter().enumerate().map(|(i, b)| if (148..156).contains(&i) { 32 } else { *b as u32 }).sum();
        h[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
        h[155] = b' ';
        h
    }

    /// tar（中身は名前の数だけの「abc」。long は、GNU の長い名前の見出しを使う名前）
    fn tar(entries: &[(&str, u8, &str)], long: Option<&str>) -> Vec<u8> {
        let mut out = Vec::new();
        if let Some(name) = long {
            out.extend(tar_header("././@LongLink", b'L', name.len() + 1, ""));
            let mut data = name.as_bytes().to_vec();
            data.push(0);
            data.resize(TAR_BLOCK, 0);
            out.extend(data);
            out.extend(tar_header("short", b'0', 3, ""));
            let mut body = b"abc".to_vec();
            body.resize(TAR_BLOCK, 0);
            out.extend(body);
        }
        for (name, kind, link) in entries {
            let size = if *kind == b'0' { 3 } else { 0 };
            out.extend(tar_header(name, *kind, size, link));
            if size > 0 {
                let mut body = b"abc".to_vec();
                body.resize(TAR_BLOCK, 0);
                out.extend(body);
            }
        }
        out.extend(vec![0u8; TAR_BLOCK * 2]);
        out
    }

    fn gz(bytes: &[u8]) -> Vec<u8> {
        use std::io::Write;
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        e.write_all(bytes).unwrap();
        e.finish().unwrap()
    }

    #[test]
    fn tar_and_tgz_names_are_listed_without_unpacking() {
        let ok = tar(&[("model.glb", b'0', ""), ("textures/", b'5', ""), ("textures/a.png", b'0', "")], None);
        assert_eq!(check(&ok), None);
        assert_eq!(check(&gz(&ok)), None);
        let exe = tar(&[("model.glb", b'0', ""), ("bin/setup.exe", b'0', "")], None);
        assert_eq!(check(&exe), Some("archive_executable"));
        assert_eq!(check(&gz(&exe)), Some("archive_executable"), "tgz も、中の名前で決める");
        assert_eq!(check(&gz(&tar(&[("../../evil.txt", b'0', "")], None))), Some("archive_outside"));
        // 外を指すリンク（シンボリックリンク・ハードリンク）は、外を指す名前と同じに扱う
        assert_eq!(check(&tar(&[("link", b'2', "/etc/passwd")], None)), Some("archive_outside"));
        assert_eq!(check(&gz(&tar(&[("link", b'1', "../../outside")], None))), Some("archive_outside"));
        // GNU の長い名前の見出しは、その長い名前で見る
        let long = format!("{}/run.bat", "deep/".repeat(30));
        assert_eq!(check(&tar(&[], Some(&long))), Some("archive_executable"));
        // 壊れた tar（見出しの合計が合わない）は、読めないので保存しない
        let mut broken = ok.clone();
        broken[TAR_BLOCK * 2] = b'Z';
        assert_eq!(check(&broken), Some("archive_unreadable"));
        assert_eq!(check(&gz(&broken)), Some("archive_unreadable"));
        // 見出しの途中で切れた tar も、読めないので保存しない
        let mut cut = exe.clone();
        cut.truncate(TAR_BLOCK * 2 + 100);
        assert_eq!(check(&cut), Some("archive_unreadable"));
        assert_eq!(check(&gz(&cut)), Some("archive_unreadable"));
        // 中が tar でない gz・bz2・xz は、今までどおり見ない
        assert_eq!(check(&gz(b"just some text, not a tar")), None);
        assert_eq!(check(b"BZh91AY&SY"), None);
        assert_eq!(check(&[0xFD, b'7', b'z', b'X', b'Z', 0]), None);
    }
}
