//! 0.6.10（E1）：JPEG の画像を、PNG に直す。
//!
//! Gemini の画像は、PNG ではなく JPEG で届くことがある（ISSUES 316）。計画の「置く場所」が .png なら、
//! 作業者に名前を変えさせずに、アプリが PNG に直して置く。画素の数に上限を付ける（大きすぎる絵で、メモリを使い切らないため）。

use std::io::Cursor;

/// 直せる絵の大きさの上限（画素の数。8192 × 8192 まで）
const MAX_PIXELS: u64 = 8192 * 8192;

/// 中身の頭が JPEG か
pub fn is_jpeg(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0xFF, 0xD8, 0xFF])
}

/// 中身の頭が PNG か
pub fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
}

/// JPEG を PNG に直す（色は、そのまま。灰色は灰色、CMYK は RGB にする）
pub fn jpeg_to_png(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if !is_jpeg(bytes) {
        return Err("not_jpeg".into());
    }
    let mut decoder = jpeg_decoder::Decoder::new(Cursor::new(bytes));
    decoder.read_info().map_err(|e| format!("bad_image: {e}"))?;
    let info = decoder.info().ok_or("bad_image: no header")?;
    let (width, height) = (u32::from(info.width), u32::from(info.height));
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err("too_large".into());
    }
    let pixels = decoder.decode().map_err(|e| format!("bad_image: {e}"))?;
    let (color, data) = match info.pixel_format {
        jpeg_decoder::PixelFormat::L8 => (png::ColorType::Grayscale, pixels),
        jpeg_decoder::PixelFormat::L16 => (png::ColorType::Grayscale, pixels.chunks_exact(2).map(|p| p[0]).collect()),
        jpeg_decoder::PixelFormat::RGB24 => (png::ColorType::Rgb, pixels),
        jpeg_decoder::PixelFormat::CMYK32 => (
            png::ColorType::Rgb,
            pixels
                .chunks_exact(4)
                .flat_map(|p| {
                    let k = u16::from(p[3]);
                    [p[0], p[1], p[2]].map(|c| ((u16::from(c) * k) / 255) as u8)
                })
                .collect(),
        ),
    };
    let channels = if color == png::ColorType::Rgb { 3 } else { 1 };
    if data.len() as u64 != u64::from(width) * u64::from(height) * channels {
        return Err("bad_image: size".into());
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(color);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| format!("bad_image: {e}"))?;
        writer.write_image_data(&data).map_err(|e| format!("bad_image: {e}"))?;
    }
    Ok(out)
}

/// 置く名前が .png で、中身が JPEG なら、PNG に直した中身を返す（ほかは、そのまま）
pub fn fit_png_name(name: &str, bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if name.to_ascii_lowercase().ends_with(".png") && is_jpeg(&bytes) {
        jpeg_to_png(&bytes)
    } else {
        Ok(bytes)
    }
}

/// 8 × 8 の、赤い1色の小さな JPEG（テスト用。JPEG を作る箱は無いので、作ったものを文字で書いておく）
#[cfg(test)]
pub(crate) fn tiny_jpeg() -> Vec<u8> {
    let hex = "FFD8FFE000104A46494600010100000100010000FFDB0043000302020302020303030304030304050805050404050A070706080C0A0C0C0B0A0B0B0D0E12100D0E110E0B0B1016101113141515150C0F171816141812141514FFDB00430103040405040509050509140D0B0D1414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414FFC00011080008000803012200021101031101FFC4001F0000010501010101010100000000000000000102030405060708090A0BFFC400B5100002010303020403050504040000017D01020300041105122131410613516107227114328191A1082342B1C11552D1F02433627282090A161718191A25262728292A3435363738393A434445464748494A535455565758595A636465666768696A737475767778797A838485868788898A92939495969798999AA2A3A4A5A6A7A8A9AAB2B3B4B5B6B7B8B9BAC2C3C4C5C6C7C8C9CAD2D3D4D5D6D7D8D9DAE1E2E3E4E5E6E7E8E9EAF1F2F3F4F5F6F7F8F9FAFFC4001F0100030101010101010101010000000000000102030405060708090A0BFFC400B51100020102040403040705040400010277000102031104052131061241510761711322328108144291A1B1C109233352F0156272D10A162434E125F11718191A262728292A35363738393A434445464748494A535455565758595A636465666768696A737475767778797A82838485868788898A92939495969798999AA2A3A4A5A6A7A8A9AAB2B3B4B5B6B7B8B9BAC2C3C4C5C6C7C8C9CAD2D3D4D5D6D7D8D9DAE2E3E4E5E6E7E8E9EAF2F3F4F5F6F7F8F9FAFFDA000C03010002110311003F00F14A28A2BF373FB54FFFD9";
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_a_jpeg_to_png() {
        let png = jpeg_to_png(&tiny_jpeg()).unwrap();
        assert!(is_png(&png));
        let decoder = png::Decoder::new(Cursor::new(png));
        let reader = decoder.read_info().unwrap();
        assert_eq!((reader.info().width, reader.info().height), (8, 8));
    }

    #[test]
    fn only_png_names_are_converted() {
        let jpeg = tiny_jpeg();
        assert!(is_png(&fit_png_name("assets/a.png", jpeg.clone()).unwrap()));
        assert!(is_png(&fit_png_name("assets/A.PNG", jpeg.clone()).unwrap()));
        assert_eq!(fit_png_name("assets/a.jpg", jpeg.clone()).unwrap(), jpeg);
        assert_eq!(fit_png_name("assets/a.png", b"not an image".to_vec()).unwrap(), b"not an image".to_vec());
        assert!(jpeg_to_png(b"\x89PNG\r\n\x1a\n").is_err());
    }
}
