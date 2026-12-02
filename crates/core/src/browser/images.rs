//! 0.6.4（B6）：ページに出ているだけの画像を保存する（save_image）。
//!
//! - ref で指した画像（img・背景の画像・canvas・svg）を、作業用のコピーの assets/downloads/ に保存する
//! - 落とすときと同じ決まり：200MB まで・名前と中身が合うか（画像でなければ保存しない）・開くサイトの決まり（計画に無いサイトの画像は、人に聞く）・記録に残す
//! - 画像の中身は、ページがもう読み込んだものを、WebView2 の公式の CDP（Page.getResourceContent）で取り出す（新しく取りに行かない）。
//!   取り出せなければ、ページの中で、画像を canvas に描いて PNG にする（同じサイトの画像だけ。別のサイトの画像は、ブラウザが読ませない）
//! - canvas は、ページの中で PNG にする（外へは送らない）

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};

use super::files::{executable_head, human_size, safe_file_name, type_matches, unique_path, DownloadRecord, DOWNLOAD_DIR, MAX_FILE_BYTES};
use super::send::now_ms;
use super::{check_url, short_url, site_of, valid_ref, BrowserDriver, BrowserGrant, BrowserHub, CallOutcome, Owner};

/// ref の要素から、画像を探す（img・canvas・svg・背景の画像。ref が画像を囲む要素なら、中の img・canvas）
const IMAGE_FN: &str = r#"(ref) => {
  const el = document.querySelector('[data-maic-ref="' + ref + '"]');
  if (!el) return { found: false };
  const bgUrl = (node) => { const m = /url\(\s*(['"]?)(.*?)\1\s*\)/.exec(getComputedStyle(node).backgroundImage || ''); return m ? m[2] : ''; };
  const abs = (u) => { try { return new URL(u, document.baseURI).href; } catch (e) { return ''; } };
  let target = el;
  const tag = (n) => n.tagName.toLowerCase();
  if (!['img', 'canvas', 'svg'].includes(tag(target)) && !bgUrl(target)) { const inner = target.querySelector('img,canvas'); if (inner) target = inner; }
  if (tag(target) === 'canvas') {
    try { return { found: true, kind: 'canvas', data: target.toDataURL('image/png'), page: location.href }; }
    catch (e) { return { found: true, kind: 'canvas', tainted: true, page: location.href }; }
  }
  if (tag(target) === 'img') return { found: true, kind: 'img', url: abs(target.currentSrc || target.src || ''), page: location.href };
  if (tag(target) === 'svg') return { found: true, kind: 'svg', text: new XMLSerializer().serializeToString(target), page: location.href };
  let node = target;
  for (let i = 0; node && i < 4; i++, node = node.parentElement) { const u = bgUrl(node); if (u) return { found: true, kind: 'background', url: abs(u), page: location.href }; }
  return { found: true, kind: 'none', page: location.href };
}"#;

/// 取り出せなかった img を、ページの中で canvas に描いて PNG にする（別のサイトの画像は、ブラウザが読ませない）
const DRAW_FN: &str = r#"(ref) => {
  const el = document.querySelector('[data-maic-ref="' + ref + '"]');
  const img = el && (el.tagName === 'IMG' ? el : el.querySelector('img'));
  if (!img || !img.complete || !img.naturalWidth) return { ok: false };
  try {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    return { ok: true, data: c.toDataURL('image/png') };
  } catch (e) { return { ok: false, tainted: true }; }
}"#;

/// 中身の頭から、画像の種類（拡張子）を決める。画像でなければ None
pub fn image_ext(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("png");
    }
    if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if head.starts_with(b"GIF8") {
        return Some("gif");
    }
    if head.len() > 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return Some("webp");
    }
    if head.len() > 12 && (&head[4..12] == b"ftypavif" || &head[4..12] == b"ftypavis") {
        return Some("avif");
    }
    if head.starts_with(b"BM") && head.len() > 14 {
        return Some("bmp");
    }
    if head.starts_with(&[0, 0, 1, 0]) {
        return Some("ico");
    }
    let text = String::from_utf8_lossy(&head[..head.len().min(1024)]).to_string();
    let text = text.trim_start_matches('\u{feff}').trim_start();
    if (text.starts_with("<svg") || text.starts_with("<?xml")) && text.contains("<svg") {
        return Some("svg");
    }
    None
}

/// URL の最後の部分（問い合わせを除く）。無ければ None
fn url_file_name(url: Option<&str>) -> Option<String> {
    url.filter(|u| u.starts_with("http://") || u.starts_with("https://"))
        .and_then(|u| u.split(['?', '#']).next())
        .and_then(|p| p.rsplit('/').next())
        .map(percent_decode_lossy)
        .filter(|s| !s.trim().is_empty())
}

/// 保存する名前：URL の最後の部分（無ければ fallback）。拡張子は、中身の種類に合わせる
pub fn image_name(url: Option<&str>, fallback: &str, ext: &str) -> String {
    let last = url_file_name(url);
    let safe = safe_file_name(last.as_deref().unwrap_or(fallback));
    let current = Path::new(&safe).extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
    let same = current == ext || (ext == "jpg" && current == "jpeg") || (ext == "svg" && current == "svgz");
    if same {
        return safe;
    }
    let stem = Path::new(&safe).file_stem().and_then(|s| s.to_str()).filter(|s| !s.is_empty()).unwrap_or(fallback).to_string();
    format!("{stem}.{ext}")
}

fn percent_decode_lossy(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(v) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// data: の URL を、中身にする（base64 と、そのままの文字の両方）
pub fn decode_data_url(url: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let rest = url.trim().strip_prefix("data:")?;
    let (meta, payload) = rest.split_once(',')?;
    if payload.len() as u64 > MAX_FILE_BYTES / 3 * 4 + 4 {
        return None;
    }
    if meta.to_ascii_lowercase().ends_with(";base64") {
        let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        base64::engine::general_purpose::STANDARD.decode(cleaned).ok()
    } else {
        Some(percent_decode_lossy(payload).into_bytes())
    }
}

impl BrowserHub {
    /// ページが読み込んだ画像の中身を、CDP で取り出す（新しく取りに行かない）。Err は、大きさの上限を超えた
    fn loaded_resource(driver: &Arc<dyn BrowserDriver>, tab: &str, url: &str) -> Result<Option<Vec<u8>>, ()> {
        use base64::Engine as _;
        let _ = driver.devtools(tab, "Page.enable", "{}");
        let Some(frame) = driver
            .devtools(tab, "Page.getFrameTree", "{}")
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|t| t.pointer("/frameTree/frame/id").and_then(Value::as_str).map(str::to_string))
        else {
            return Ok(None);
        };
        let Some(out) = driver.devtools(tab, "Page.getResourceContent", &json!({ "frameId": frame, "url": url }).to_string()).ok().and_then(|o| serde_json::from_str::<Value>(&o).ok()) else {
            return Ok(None);
        };
        let Some(content) = out.get("content").and_then(Value::as_str) else { return Ok(None) };
        if content.len() as u64 > MAX_FILE_BYTES / 3 * 4 + 4 {
            return Err(());
        }
        Ok(if out.get("base64Encoded").and_then(Value::as_bool) == Some(true) { base64::engine::general_purpose::STANDARD.decode(content).ok() } else { Some(content.as_bytes().to_vec()) })
    }

    /// 道具：ページに出ている画像を、作業用のコピーに保存する
    pub(super) fn save_image(&self, driver: &Arc<dyn BrowserDriver>, tab: &str, owner: &Owner, grant: &BrowserGrant, args: &Value) -> CallOutcome {
        let reference = args.get("ref").and_then(Value::as_str).unwrap_or_default();
        if !valid_ref(reference) {
            return CallOutcome::error("Give the ref of an image from read (the Images list).");
        }
        let Owner::Ai { run_id, task_id } = owner else { return CallOutcome::error("Not an AI tab.") };
        let log = grant.files.as_ref().and_then(|f| f.log.clone());
        let page_site = |v: &Value| v.get("page").and_then(Value::as_str).map(short_url).unwrap_or_default();
        let record = |hub: &BrowserHub, name: &str, size: u64, from: &str, status: &str, path: Option<String>| {
            hub.keep_download(
                DownloadRecord { run_id: run_id.clone(), task_id: task_id.clone(), name: name.to_string(), size, from: from.to_string(), status: status.into(), path, at: now_ms() },
                log.as_deref(),
            );
        };
        let Some(files) = grant.files.clone() else {
            record(self, reference, 0, "", "no_files", None);
            return CallOutcome::refused("no_files", "This task has no working copy to save files in, so images cannot be saved.");
        };
        let script = format!("/*maic:image*/({IMAGE_FN})({})", serde_json::to_string(reference).unwrap_or_default());
        let found = match Self::eval_json(driver, tab, &script) {
            Ok(v) if v.get("found").and_then(Value::as_bool) == Some(true) => v,
            Ok(_) => return CallOutcome::error("No element with that ref. Use read again to get fresh refs."),
            Err(e) => return CallOutcome::error(format!("Could not find the element: {e}")),
        };
        let kind = found.get("kind").and_then(Value::as_str).unwrap_or("none").to_string();
        let url = found.get("url").and_then(Value::as_str).unwrap_or_default().to_string();
        let detail = |status: &str, extra: Value| {
            let mut d = json!({ "ref": reference, "kind": kind, "status": status, "from": if url.is_empty() { page_site(&found) } else { short_url(&url) } });
            if let (Some(map), Some(more)) = (d.as_object_mut(), extra.as_object()) {
                map.extend(more.clone());
            }
            d
        };
        // 中身を集める（どこから来たか・中身・名前の元）
        let mut asked: Option<String> = None;
        let (bytes, from, name_url, fallback) = match kind.as_str() {
            "canvas" => {
                if found.get("tainted").and_then(Value::as_bool) == Some(true) {
                    record(self, &format!("canvas-{reference}.png"), 0, &page_site(&found), "unreadable_image", None);
                    return CallOutcome {
                        detail: detail("unreadable_image", json!({})),
                        ..CallOutcome::error(
                            "This canvas draws images from other sites, so the page does not allow reading it. It was not saved. Take a screenshot instead if you only need to see it.",
                        )
                    };
                }
                let data = found.get("data").and_then(Value::as_str).and_then(decode_data_url);
                (data, page_site(&found), None, format!("canvas-{reference}"))
            }
            "svg" => (found.get("text").and_then(Value::as_str).map(|t| t.as_bytes().to_vec()), page_site(&found), None, format!("svg-{reference}")),
            "img" | "background" if url.starts_with("data:") => (decode_data_url(&url), page_site(&found), None, format!("image-{reference}")),
            "img" | "background" if url.starts_with("http://") || url.starts_with("https://") => {
                // 取りに行く先：開くサイトの決まり（この PC の中だけの作業は、外の画像を使えない。計画に無いサイトなら、人に聞く）
                if check_url(&url, grant).is_err() {
                    record(self, &image_name(Some(&url), "image", "png"), 0, &short_url(&url), "outside_site", None);
                    return CallOutcome {
                        detail: detail("outside_site", json!({})),
                        ..CallOutcome::refused("outside_site", "Refused: this image comes from a site this task may not use, so it was not saved.")
                    };
                }
                let site = site_of(&url).unwrap_or_default();
                let pass = match self.nav_gate(tab, run_id, task_id, grant, &url) {
                    Ok(pass) => pass,
                    Err(out) => {
                        if out.detail.get("held").is_some() {
                            return CallOutcome {
                                is_error: true,
                                detail: detail("held", json!({ "held": site })),
                                content: vec![json!({ "type": "text", "text": format!(
                                    "Not saved yet: this image comes from {site}, which is not in the plan's list of sites for this task, so the app is asking the person. Call the wait tool with for: \"answer\", then call save_image again with the same ref once (it saves if the person allowed it)."
                                ) })],
                                ..CallOutcome::default()
                            };
                        }
                        let status = if out.refused == Some("site_timeout") { "timeout" } else { "denied" };
                        record(self, &image_name(Some(&url), "image", "png"), 0, &short_url(&url), status, None);
                        return CallOutcome {
                            detail: detail(status, json!({})),
                            ..CallOutcome::refused(
                                if status == "timeout" { "site_timeout" } else { "site_denied" },
                                format!("The image from {site} was not saved: the person did not allow that site for this task. Continue without it."),
                            )
                        };
                    }
                };
                // 人に聞いて許されたときは、そう伝える（開くときと同じ）
                asked = match pass {
                    super::nav::NavPass::Once => Some(format!(" The app asked the person about {site} (it is not in the plan's list of sites), and the person allowed it this once.")),
                    super::nav::NavPass::Task => Some(format!(" The app asked the person about {site} (it is not in the plan's list of sites), and the person allowed it for this task.")),
                    super::nav::NavPass::Planned => None,
                };
                let Ok(mut data) = Self::loaded_resource(driver, tab, &url) else {
                    record(self, &image_name(Some(&url), "image", "png"), 0, &short_url(&url), "too_large", None);
                    return CallOutcome {
                        detail: detail("too_large", json!({})),
                        ..CallOutcome::refused("too_large", format!("The image is larger than {}, so it was not saved.", human_size(MAX_FILE_BYTES)))
                    };
                };
                if data.is_none() && kind == "img" {
                    let draw = format!("/*maic:draw*/({DRAW_FN})({})", serde_json::to_string(reference).unwrap_or_default());
                    data = Self::eval_json(driver, tab, &draw).ok().and_then(|v| v.get("data").and_then(Value::as_str).and_then(decode_data_url));
                }
                (data, short_url(&url), Some(url.clone()), "image".to_string())
            }
            "img" if url.starts_with("blob:") => {
                let draw = format!("/*maic:draw*/({DRAW_FN})({})", serde_json::to_string(reference).unwrap_or_default());
                let data = Self::eval_json(driver, tab, &draw).ok().and_then(|v| v.get("data").and_then(Value::as_str).and_then(decode_data_url));
                (data, page_site(&found), None, format!("image-{reference}"))
            }
            "none" => return CallOutcome::error("That element is not an image (no img, canvas, svg or background image). Use the Images list from read."),
            _ => return CallOutcome::error("This image cannot be saved (its address is not a web address)."),
        };
        let Some(bytes) = bytes.filter(|b| !b.is_empty()) else {
            record(self, &fallback, 0, &from, "unreadable_image", None);
            return CallOutcome {
                detail: detail("unreadable_image", json!({})),
                ..CallOutcome::error("Could not read this image from the page (it may not be loaded yet, or another site does not allow reading it). It was not saved.")
            };
        };
        let size = bytes.len() as u64;
        // 種類が分かる前の記録の名前（URL の最後の部分か、決まった名前）
        let fallback = url_file_name(name_url.as_deref()).map(|n| safe_file_name(&n)).unwrap_or(fallback);
        if size > MAX_FILE_BYTES {
            record(self, &fallback, size, &from, "too_large", None);
            return CallOutcome {
                detail: detail("too_large", json!({})),
                ..CallOutcome::refused("too_large", format!("The image is larger than {}, so it was not saved.", human_size(MAX_FILE_BYTES)))
            };
        }
        if executable_head(&bytes) {
            record(self, &fallback, size, &from, "executable", None);
            return CallOutcome { detail: detail("executable", json!({})), ..CallOutcome::refused("executable", "This is a program, not an image. It was not saved.") };
        }
        let Some(ext) = image_ext(&bytes) else {
            record(self, &fallback, size, &from, "not_image", None);
            return CallOutcome {
                detail: detail("not_image", json!({})),
                ..CallOutcome::refused("not_image", "This is not an image file (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO or SVG), so it was not saved.")
            };
        };
        let name = image_name(name_url.as_deref(), &fallback, ext);
        // 0.6.5（ISSUES 267）：スクリプトのある SVG は、保存しない
        if ext == "svg" && super::files::active_page(&name, &bytes) {
            record(self, &name, size, &from, "active_page", None);
            return CallOutcome {
                detail: detail("active_page", json!({})),
                ..CallOutcome::refused("active_page", "This SVG has scripts in it, which could run on the PC when it is opened. It was not saved.")
            };
        }
        if super::files::blocked_name(&name) || !type_matches(&name, &bytes) {
            record(self, &name, size, &from, "wrong_type", None);
            return CallOutcome { detail: detail("wrong_type", json!({})), ..CallOutcome::refused("wrong_type", "The image's contents do not match its type. It was not saved.") };
        }
        let dir = DOWNLOAD_DIR.split('/').fold(files.workdir.clone(), |dir, part| dir.join(part));
        let saved = std::fs::create_dir_all(&dir).ok().map(|_| unique_path(&dir, &name)).and_then(|(path, saved)| std::fs::write(&path, &bytes).ok().map(|_| saved));
        let Some(saved) = saved else {
            record(self, &name, size, &from, "failed", None);
            return CallOutcome::error("Could not write the image into your working copy.");
        };
        let rel = format!("{DOWNLOAD_DIR}/{saved}");
        record(self, &saved, size, &from, "saved", Some(rel.clone()));
        CallOutcome {
            detail: detail("saved", json!({ "path": rel, "size": size })),
            ..CallOutcome::text(format!(
                "Saved the image ({}, {}, from {from}) in your working copy at {rel}. You can use that file directly.{}",
                ext.to_ascii_uppercase(),
                human_size(size),
                asked.unwrap_or_default()
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_types_come_from_the_contents() {
        assert_eq!(image_ext(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A]), Some("png"));
        assert_eq!(image_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(image_ext(b"GIF89a.."), Some("gif"));
        assert_eq!(image_ext(b"RIFF\x10\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(image_ext(b"\0\0\0\x1cftypavif\0\0"), Some("avif"));
        assert_eq!(image_ext(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), Some("svg"));
        assert_eq!(image_ext(b"<html><body>no</body></html>"), None);
        assert_eq!(image_ext(b"MZ\x90\0"), None);
    }

    #[test]
    fn names_follow_the_address_and_the_contents() {
        assert_eq!(image_name(Some("https://cdn.example/a/b/hero%20shot.webp?x=1"), "image", "webp"), "hero shot.webp");
        // 名前の拡張子が中身と違えば、中身に合わせる
        assert_eq!(image_name(Some("https://cdn.example/photo.php?id=3"), "image", "jpg"), "photo.jpg");
        assert_eq!(image_name(Some("https://cdn.example/x.jpeg"), "image", "jpg"), "x.jpeg");
        assert_eq!(image_name(Some("https://cdn.example/"), "image", "png"), "image.png");
        assert_eq!(image_name(None, "canvas-e3", "png"), "canvas-e3.png");
        // 動かせるファイルの名前でも、拡張子は画像にする
        assert_eq!(image_name(Some("https://evil.example/run.exe"), "image", "png"), "run.png");
    }

    #[test]
    fn data_addresses_are_decoded() {
        assert_eq!(decode_data_url("data:image/png;base64,iVBORw0KGgo=").unwrap()[..4], [0x89, b'P', b'N', b'G']);
        assert_eq!(decode_data_url("data:image/svg+xml,%3Csvg%2F%3E").unwrap(), b"<svg/>");
        assert!(decode_data_url("https://x.example/a.png").is_none());
    }
}
