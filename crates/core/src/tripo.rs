//! Tripo（3D）の、作り方の広げ（v3 の API）。頼みの形だけを、ここで作る（送るのは gen.rs）。
//!
//! - 作り方：文から（text-to-model）・画像1枚から（image-to-model）・向きごとの画像から（multiview-to-model）
//! - 後処理（つなげて動かす）：部品に分ける（mesh/segment）→ 面を減らす（mesh/decimate）→ 骨を入れられるか確かめる（rig-check）→ 骨を入れる（rig）→ 動きを付ける（retarget）
//! - P2（P2-20260801）：四角い面（quad。FBX で届く）・面の数 48〜50,000（四角い面は 48〜25,000）。Smart UV（mesh/uv）は、作ったものに直接かける
//!   （公式の文書は、入力に、文・画像・向きごとの画像から作ったタスクだけを挙げているので、ほかの後処理とは一緒にしない）
//! - 画像は、その会話の添付から、Rust が読んで、`POST /v3/files` に上げる（画面からは、添付の番号だけが来る）
//!
//! 仕様は、2026-11-19 に公式の文書（https://developers.tripo3d.ai/en/docs ）で確かめた（DECISIONS.md「0.5.1：Tripo」）。
//! 本物のキーでは、確かめていない（ISSUES の 178）。

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{json, Value};

/// 選び方の値が、おかしい
pub const ERR_BAD_OPTION: &str = "gen_bad_option";
/// 骨を入れられない形だった（rig-check が riggable=false）
pub const ERR_NOT_RIGGABLE: &str = "gen_not_riggable";
/// 上げる画像の種類が違う（PNG・JPEG・WebP だけ）
pub const ERR_BAD_IMAGE: &str = "gen_bad_image";

/// 向きの名前（multiview-to-model の、向きのキーの形）
pub const VIEWS: [&str; 4] = ["front", "left", "back", "right"];
/// 上げる画像の大きさの上限（公式：20MB）
pub const MAX_UPLOAD: usize = 20 * 1024 * 1024;
/// 動きは、1回に 5つまで（公式：animations は 5つまで）
pub const MAX_ANIMATIONS: usize = 5;
/// 骨の種類（公式の rig_type）
pub const RIG_TYPES: [&str; 8] = ["biped", "quadruped", "hexapod", "octopod", "avian", "serpentine", "aquatic", "others"];

/// 画面から届く、Tripo の選び方（どれも省略できる。省略すれば、文から作るだけ）
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TripoOptions {
    /// 面の数の上限（P1：50〜20,000。P2：48〜50,000、四角い面は 48〜25,000。H 系には送らない）
    #[serde(default)]
    pub face_limit: Option<u32>,
    /// 四角い面で作る（P2 だけ。FBX で届く。後処理は、骨と動きだけ。ほかの後処理は、三角の glb を返すため）
    #[serde(default)]
    pub quad: bool,
    /// UV を開き直す（Smart UV。作ったものに直接かける。ほかの後処理とは、一緒にしない）
    #[serde(default)]
    pub smart_uv: bool,
    /// none（形だけ）・standard・detailed
    #[serde(default)]
    pub texture: Option<String>,
    /// 画像1枚から作る：その会話の添付の番号
    #[serde(default)]
    pub image: Option<String>,
    /// 向きごとの画像から作る：向き（front・left・back・right）→ 添付の番号。front は必ず。2枚以上
    #[serde(default)]
    pub views: BTreeMap<String, String>,
    /// 部品に分ける
    #[serde(default)]
    pub segment: bool,
    /// 面を減らす（リトポ）
    #[serde(default)]
    pub retopology: bool,
    /// 面を減らすときの上限（500〜20,000。省略すれば、Tripo が決める）
    #[serde(default)]
    pub retopology_faces: Option<u32>,
    /// 骨を入れる（先に、入れられるかを確かめる）
    #[serde(default)]
    pub rig: bool,
    /// 付ける動き（preset:idle など。骨を入れるときだけ）
    #[serde(default)]
    pub animations: Vec<String>,
}

/// 作り方（上げたあとの、file_token で）
#[derive(Debug, Clone, PartialEq)]
pub enum Inputs {
    Text,
    Image(String),
    /// (向き, file_token)
    Views(Vec<(String, String)>),
}

/// 後処理の1段
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Segment,
    Retopology,
    RigCheck,
    Rig,
    Retarget,
    SmartUv,
}

/// 添付の番号の形（宛先には入らないが、念のため、決まった文字だけ）
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) && !id.contains("..")
}

/// 元にする画像：会話の添付の番号か、0.6.9（B）作業者の作業用のコピーの中の場所（相対・`..` なし）。
/// 中にあるかどうかは、読む側（会話の添付の置き場所・中継の relay_gen::inside）が、もう一度確かめる
fn valid_source(v: &str) -> bool {
    valid_id(v)
        || (!v.is_empty()
            && v.len() <= 300
            && !v.starts_with('/')
            && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))
            && v.split('/').all(|part| !part.is_empty() && part != "." && part != ".."))
}

/// 動きの名前の形（公式の preset:… だけ）
pub fn valid_animation(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("preset:") else { return false };
    !rest.is_empty() && rest.len() <= 60 && rest.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | ':'))
}

/// 面の数の範囲（モデルごと。公式の文書にあるものだけ）。無ければ、face_limit は送らない
pub fn face_range(model: &str) -> Option<(u32, u32)> {
    if model.starts_with("P1-") {
        Some((50, 20_000))
    } else if model.starts_with("P2-") {
        Some((48, 50_000))
    } else {
        None
    }
}

/// 四角い面で作れるモデルか（公式：P2 だけ。P1 に quad を送ると 400）
pub fn supports_quad(model: &str) -> bool {
    model.starts_with("P2-")
}

/// 四角い面のときの、面の数の範囲（公式：48〜25,000）
pub const QUAD_FACES: (u32, u32) = (48, 25_000);

impl TripoOptions {
    /// 値を確かめる（おかしければ、送る前に断る）
    pub fn check(&self) -> Result<(), String> {
        let bad = |what: &str| Err(format!("{ERR_BAD_OPTION}: {what}"));
        if let Some(texture) = &self.texture {
            if !matches!(texture.as_str(), "none" | "standard" | "detailed") {
                return bad("texture");
            }
        }
        if self.image.is_some() && !self.views.is_empty() {
            return bad("image and views");
        }
        if let Some(image) = &self.image {
            if !valid_source(image) {
                return bad("image");
            }
        }
        if !self.views.is_empty() {
            if self.views.keys().any(|k| !VIEWS.contains(&k.as_str())) || self.views.values().any(|v| !valid_source(v)) {
                return bad("views");
            }
            if !self.views.contains_key("front") || self.views.len() < 2 {
                return bad("views need front and at least 2 images");
            }
        }
        if let Some(faces) = self.retopology_faces {
            if !(500..=20_000).contains(&faces) {
                return bad("retopologyFaces");
            }
        }
        if self.quad && (self.segment || self.retopology || self.smart_uv) {
            return bad("quad works only with rig and animations");
        }
        if self.smart_uv && (self.segment || self.retopology || self.rig) {
            return bad("smartUv cannot be combined with other steps");
        }
        if !self.animations.is_empty() {
            if !self.rig {
                return bad("animations need rig");
            }
            if self.animations.len() > MAX_ANIMATIONS || self.animations.iter().any(|a| !valid_animation(a)) {
                return bad("animations");
            }
        }
        Ok(())
    }

    /// モデルと合わせて確かめる（四角い面は P2 だけ）
    pub fn check_for(&self, model: &str) -> Result<(), String> {
        self.check()?;
        if self.quad && !supports_quad(model) {
            return Err(format!("{ERR_BAD_OPTION}: quad needs P2"));
        }
        Ok(())
    }

    /// 作り方（添付の番号のまま）
    pub fn source(&self) -> Inputs {
        if let Some(image) = &self.image {
            return Inputs::Image(image.clone());
        }
        if !self.views.is_empty() {
            // 公式の並び（front・left・back・right）で送る
            return Inputs::Views(VIEWS.iter().filter_map(|v| self.views.get(*v).map(|id| (v.to_string(), id.clone()))).collect());
        }
        Inputs::Text
    }

    /// 後処理の段（この順につなぐ）
    pub fn steps(&self) -> Vec<Step> {
        let mut out = Vec::new();
        if self.segment {
            out.push(Step::Segment);
        }
        if self.retopology {
            out.push(Step::Retopology);
        }
        if self.rig {
            out.push(Step::RigCheck);
            out.push(Step::Rig);
            if !self.animations.is_empty() {
                out.push(Step::Retarget);
            }
        }
        if self.smart_uv {
            out.push(Step::SmartUv);
        }
        out
    }
}

/// 生成の頼み（宛先の場所と、本文）
pub fn generation(model: &str, prompt: &str, options: &TripoOptions, inputs: &Inputs) -> (String, Value) {
    let (path, mut body) = match inputs {
        Inputs::Text => ("/v3/generation/text-to-model", json!({ "prompt": prompt.chars().take(1024).collect::<String>(), "model": model })),
        Inputs::Image(token) => ("/v3/generation/image-to-model", json!({ "input": token, "model": model })),
        Inputs::Views(list) => {
            let inputs: Vec<Value> = list.iter().map(|(view, token)| json!({ view.as_str(): token })).collect();
            ("/v3/generation/multiview-to-model", json!({ "inputs": inputs, "model": model }))
        }
    };
    let quad = options.quad && supports_quad(model);
    if quad {
        body["quad"] = json!(true);
    }
    let range = if quad { Some(QUAD_FACES) } else { face_range(model) };
    if let (Some((low, high)), Some(faces)) = (range, options.face_limit) {
        body["face_limit"] = json!(faces.clamp(low, high));
    }
    match options.texture.as_deref() {
        Some("none") => {
            body["texture"] = json!(false);
            body["pbr"] = json!(false);
        }
        Some(quality @ ("standard" | "detailed")) => {
            body["texture"] = json!(true);
            body["texture_quality"] = json!(quality);
        }
        _ => {}
    }
    (path.to_string(), body)
}

/// 後処理の1段の頼み。input は、前の段のタスクの番号
pub fn step_request(step: Step, input: &str, options: &TripoOptions, rig_type: Option<&str>) -> (String, Value) {
    match step {
        Step::Segment => ("/v3/mesh/segment".into(), json!({ "input": input })),
        Step::Retopology => {
            let mut body = json!({ "input": input, "model": "v2.0", "quad": false, "bake": true });
            if let Some(faces) = options.retopology_faces {
                body["face_limit"] = json!(faces.clamp(500, 20_000));
            }
            ("/v3/mesh/decimate".into(), body)
        }
        Step::RigCheck => ("/v3/animations/rig-check".into(), json!({ "input": input })),
        Step::Rig => {
            let rig_type = rig_type.filter(|r| RIG_TYPES.contains(r)).unwrap_or("biped");
            // 人型の動き（preset:idle など）は、v3.0 の骨が要る（公式の retarget の文書）
            let model = if rig_type == "biped" { "v3.0-20260909" } else { "v2.5-20260210" };
            // 四角い面のモデルは、FBX のまま返してもらう（glb にすると、三角に割られる）
            ("/v3/animations/rig".into(), json!({ "input": input, "model": model, "rig_type": rig_type, "out_format": out_format(options) }))
        }
        Step::Retarget => ("/v3/animations/retarget".into(), json!({ "input": input, "animations": options.animations, "out_format": out_format(options) })),
        Step::SmartUv => ("/v3/mesh/uv".into(), json!({ "input": input })),
    }
}

/// 骨と動きの、返してもらう形
fn out_format(options: &TripoOptions) -> &'static str {
    if options.quad {
        "fbx"
    } else {
        "glb"
    }
}

/// 上げてよい画像の種類（中身の先頭で確かめる）：(拡張子, 種類)
pub fn image_kind(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("png", "image/png"))
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(("jpg", "image/jpeg"))
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("webp", "image/webp"))
    } else {
        None
    }
}

/// `POST /v3/files` の本文（multipart/form-data、項目の名前は file）：(content-type, 本文)
pub fn multipart(bytes: &[u8], ext: &str, mime: &str, boundary: &str) -> (String, Vec<u8>) {
    let mut body = Vec::with_capacity(bytes.len() + 256);
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"image.{ext}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

/// 終わったタスクの、モデルの場所
pub fn model_url(data: &Value) -> Option<&str> {
    let output = data.get("output")?;
    ["model_url", "pbr_model", "model"].iter().find_map(|k| output.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()))
}

/// rig-check の結果：(骨を入れられるか, 骨の種類)
pub fn rig_check(data: &Value) -> (bool, Option<String>) {
    let output = data.get("output");
    let riggable = output.and_then(|o| o.get("riggable")).and_then(Value::as_bool).unwrap_or(false);
    let rig_type = output.and_then(|o| o.get("rig_type")).and_then(Value::as_str).filter(|r| RIG_TYPES.contains(r)).map(str::to_string);
    (riggable, rig_type)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(value: Value) -> TripoOptions {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn p1_text_to_model_uses_the_official_face_range_and_texture_options() {
        let o = opts(json!({ "faceLimit": 10, "texture": "detailed" }));
        o.check().unwrap();
        let (path, body) = generation("P1-20260311", "木の椅子", &o, &Inputs::Text);
        assert_eq!(path, "/v3/generation/text-to-model");
        assert_eq!(body, json!({ "prompt": "木の椅子", "model": "P1-20260311", "face_limit": 50, "texture": true, "texture_quality": "detailed" }));
        let (_, body) = generation("P1-20260311", "x", &opts(json!({ "faceLimit": 99999, "texture": "none" })), &Inputs::Text);
        assert_eq!((body["face_limit"].clone(), body["texture"].clone(), body["pbr"].clone()), (json!(20000), json!(false), json!(false)));
        // H 系には、面の数を送らない（範囲が公式に書かれていないため）
        let (_, body) = generation("v3.1-20260211", "x", &opts(json!({ "faceLimit": 5000 })), &Inputs::Text);
        assert!(body.get("face_limit").is_none());
    }

    #[test]
    fn images_and_views_become_image_and_multiview_requests() {
        let o = opts(json!({ "image": "f1" }));
        assert_eq!(o.source(), Inputs::Image("f1".into()));
        let (path, body) = generation("P1-20260311", "x", &o, &Inputs::Image("file_abc".into()));
        assert_eq!((path.as_str(), body), ("/v3/generation/image-to-model", json!({ "input": "file_abc", "model": "P1-20260311" })));
        let o = opts(json!({ "views": { "back": "f2", "front": "f1" } }));
        o.check().unwrap();
        assert_eq!(o.source(), Inputs::Views(vec![("front".into(), "f1".into()), ("back".into(), "f2".into())]));
        let (path, body) = generation("v3.1-20260211", "x", &o, &Inputs::Views(vec![("front".into(), "t1".into()), ("back".into(), "t2".into())]));
        assert_eq!(path, "/v3/generation/multiview-to-model");
        assert_eq!(body["inputs"], json!([{ "front": "t1" }, { "back": "t2" }]));
        // 0.6.9（B）：作業者は、作業用のコピーの中の場所で渡す
        opts(json!({ "views": { "front": "assets/chest-front.jpg", "back": "assets/chest-back.jpg" } })).check().unwrap();
        opts(json!({ "image": "assets/robot.png" })).check().unwrap();
    }

    #[test]
    fn odd_options_are_refused_before_sending() {
        for bad in [
            json!({ "texture": "8k" }),
            json!({ "image": "f1", "views": { "front": "f1", "back": "f2" } }),
            json!({ "views": { "back": "f2", "left": "f3" } }),
            json!({ "views": { "front": "f1" } }),
            json!({ "views": { "top": "f1", "front": "f2" } }),
            json!({ "image": "../x" }),
            json!({ "image": "assets/../../x.png" }),
            json!({ "image": "/etc/x.png" }),
            json!({ "image": "C:/x.png" }),
            json!({ "views": { "front": "assets/a.png", "back": "assets\\b.png" } }),
            json!({ "animations": ["preset:idle"] }),
            json!({ "rig": true, "animations": ["idle"] }),
            json!({ "rig": true, "animations": ["preset:a", "preset:b", "preset:c", "preset:d", "preset:e", "preset:f"] }),
            json!({ "retopology": true, "retopologyFaces": 100 }),
        ] {
            assert!(opts(bad.clone()).check().unwrap_err().starts_with(ERR_BAD_OPTION), "{bad}");
        }
    }

    #[test]
    fn post_processing_is_chained_in_order() {
        let o = opts(json!({ "segment": true, "retopology": true, "retopologyFaces": 3000, "rig": true, "animations": ["preset:idle", "preset:walk"] }));
        o.check().unwrap();
        assert_eq!(o.steps(), vec![Step::Segment, Step::Retopology, Step::RigCheck, Step::Rig, Step::Retarget]);
        assert_eq!(step_request(Step::Segment, "t1", &o, None), ("/v3/mesh/segment".into(), json!({ "input": "t1" })));
        assert_eq!(step_request(Step::Retopology, "t2", &o, None).1, json!({ "input": "t2", "model": "v2.0", "quad": false, "bake": true, "face_limit": 3000 }));
        assert_eq!(step_request(Step::RigCheck, "t3", &o, None).0, "/v3/animations/rig-check");
        assert_eq!(step_request(Step::Rig, "t3", &o, Some("biped")).1, json!({ "input": "t3", "model": "v3.0-20260909", "rig_type": "biped", "out_format": "glb" }));
        assert_eq!(step_request(Step::Rig, "t3", &o, Some("quadruped")).1["model"], "v2.5-20260210");
        assert_eq!(step_request(Step::Rig, "t3", &o, Some("dragon")).1["rig_type"], "biped");
        assert_eq!(step_request(Step::Retarget, "t4", &o, None).1, json!({ "input": "t4", "animations": ["preset:idle", "preset:walk"], "out_format": "glb" }));
        assert_eq!(opts(json!({ "rig": true })).steps(), vec![Step::RigCheck, Step::Rig]);
        assert!(opts(json!({})).steps().is_empty());
    }

    #[test]
    fn p2_quad_comes_as_fbx_and_smart_uv_runs_alone() {
        // 四角い面：P2 だけ。面の数は 48〜25,000 に収める。骨と動きは FBX のまま返してもらう
        let o = opts(json!({ "quad": true, "faceLimit": 40000, "rig": true, "animations": ["preset:idle"] }));
        o.check_for("P2-20260801").unwrap();
        let (_, body) = generation("P2-20260801", "箱", &o, &Inputs::Text);
        assert_eq!((body["quad"].clone(), body["face_limit"].clone()), (json!(true), json!(25000)));
        assert_eq!(step_request(Step::Rig, "t1", &o, Some("biped")).1["out_format"], "fbx");
        assert_eq!(step_request(Step::Retarget, "t2", &o, None).1["out_format"], "fbx");
        // 四角い面でないときの P2 は、48〜50,000
        let (_, body) = generation("P2-20260801", "箱", &opts(json!({ "faceLimit": 40000 })), &Inputs::Text);
        assert_eq!((body.get("quad"), body["face_limit"].clone()), (None, json!(40000)));
        // P1・H 系には、四角い面を送らない（P1 は 400 を返す）
        assert!(opts(json!({ "quad": true })).check_for("P1-20260311").unwrap_err().starts_with(ERR_BAD_OPTION));
        assert!(opts(json!({ "quad": true })).check_for("v3.1-20260211").is_err());
        // 四角い面のあとに、三角の glb を返す後処理はしない。Smart UV は、作ったものに直接かける
        for bad in [
            json!({ "quad": true, "segment": true }),
            json!({ "quad": true, "retopology": true }),
            json!({ "quad": true, "smartUv": true }),
            json!({ "smartUv": true, "rig": true }),
            json!({ "smartUv": true, "segment": true }),
            json!({ "smartUv": true, "retopology": true }),
        ] {
            assert!(opts(bad.clone()).check().unwrap_err().starts_with(ERR_BAD_OPTION), "{bad}");
        }
        let o = opts(json!({ "smartUv": true }));
        o.check_for("P1-20260311").unwrap();
        assert_eq!(o.steps(), vec![Step::SmartUv]);
        assert_eq!(step_request(Step::SmartUv, "t9", &o, None), ("/v3/mesh/uv".into(), json!({ "input": "t9" })));
    }

    #[test]
    fn uploads_are_typed_by_their_contents_and_sent_as_multipart() {
        assert_eq!(image_kind(b"\x89PNG\r\n\x1a\nrest"), Some(("png", "image/png")));
        assert_eq!(image_kind(&[0xFF, 0xD8, 0xFF, 0xE0]), Some(("jpg", "image/jpeg")));
        assert_eq!(image_kind(b"RIFF\0\0\0\0WEBPVP8 "), Some(("webp", "image/webp")));
        assert_eq!(image_kind(b"<svg/>"), None);
        let (ct, body) = multipart(b"DATA", "png", "image/png", "b0");
        assert_eq!(ct, "multipart/form-data; boundary=b0");
        assert_eq!(String::from_utf8(body).unwrap(), "--b0\r\nContent-Disposition: form-data; name=\"file\"; filename=\"image.png\"\r\nContent-Type: image/png\r\n\r\nDATA\r\n--b0--\r\n");
        assert_eq!(rig_check(&json!({ "output": { "riggable": true, "rig_type": "avian" } })), (true, Some("avian".into())));
        assert_eq!(rig_check(&json!({ "output": {} })), (false, None));
        assert_eq!(model_url(&json!({ "output": { "model_url": "https://x.tripo3d.ai/m.glb" } })), Some("https://x.tripo3d.ai/m.glb"));
    }
}
