//! 0.6.9（A）：アプリの生成の道具（画像・3D・音楽・動画）を、中継の MCP の道具として、作業者（エージェント）にも渡す。
//!
//! - キーは、今までどおり Rust の中だけ（作業者には、道具の名前と結果の場所だけを返す）
//! - 渡すのは、計画の needs に image・3d・music・video があって、人が計画を承認した作業だけ。
//!   承認の画面に出した見込みの数と額が、その作業の上限（数を使い切った・額を超える呼び出しは、断る）
//! - できたファイルは、作業用のコピーの assets/ に置く（大きいファイルの決まりは、コミットのときに、今までどおり効く）
//! - 元にする画像（同じキャラの別の向き・3D の元の絵）は、作業用のコピーの中のファイルだけ（外の場所・リンクの先は読まない）

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::gen::{GenRequest, ImageOptions, ImageRates};

/// 生成の道具の名前の頭（MCP のサーバーの番号と重ならない形）
pub const TOOL_PREFIX: &str = "app_gen__";
/// 記録に使う、サーバーの名前
pub const SERVER_NAME: &str = "app-gen";
/// できたファイルを置くフォルダ（作業用のコピーの中）
pub const ASSETS_DIR: &str = "assets";

/// 作る種類と、道具の名前
pub const KINDS: [(&str, &str); 4] = [("image", "image_generate"), ("3d", "model3d_generate"), ("music", "music_generate"), ("video", "video_generate")];

/// Tripo の、作り方ごとのクレジット（見込みの額を、作り方で数えるため。画面の側のカタログから）
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TripoCost {
    pub credit_usd: f64,
    pub text: [f64; 2],
    pub image: [f64; 2],
    pub multiview: [f64; 2],
    pub detailed: f64,
}

/// 1つの種類の道具（画面の側が、承認した計画から作る）
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GenTool {
    /// image・3d・music・video
    pub kind: String,
    /// Rust 側の宛先の名前（openai-image・google-image・recraft・bfl・xai-image・tripo・meshy・google-lyria・elevenlabs-music・xai-video）
    pub service: String,
    pub model: String,
    /// 画面に出す、モデルの名前
    #[serde(default)]
    pub label: String,
    /// この作業で作ってよい数（承認した見込み）
    pub max_count: u32,
    /// 1回の見込みの額（米ドル）
    pub unit_usd: f64,
    /// 画像：大きさ（形ごとの、その会社の書き方）・品質・単価
    #[serde(default)]
    pub sizes: BTreeMap<String, String>,
    #[serde(default)]
    pub quality: Option<String>,
    #[serde(default)]
    pub rates: Option<ImageRates>,
    /// 元の画像を渡して作れるか（画像）
    #[serde(default)]
    pub edit: bool,
    /// 音楽・動画の長さ（秒）の既定と範囲
    #[serde(default)]
    pub seconds: Option<[u32; 3]>,
    /// Tripo のクレジット（あれば、画像から作る・向きごとの画像から作るを使える）
    #[serde(default)]
    pub tripo: Option<TripoCost>,
}

/// その作業の、生成の許可（承認した計画から。root は、Rust が作業用のコピーにする）
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GenGrant {
    pub tools: Vec<GenTool>,
    /// この作業で使ってよい額の上限（米ドル。承認した見込みと、予算の残りの、小さいほう）
    pub cap_usd: f64,
    /// 作業用のコピー（画面からは来ない。Rust が決める）
    #[serde(skip)]
    pub root: PathBuf,
}

/// 作業が終わったときの、生成の記録（種類ごと）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GenUse {
    pub kind: String,
    pub model: String,
    pub count: u32,
    pub errors: u32,
    pub refused: u32,
    /// かかった額（各社が知らせた額。知らせなければ、見込みの額）
    pub cost_usd: f64,
    /// 見込みの額で数えたか（各社が額を知らせなかった）
    pub estimated: bool,
    /// 置いたファイル（作業用のコピーからの場所）
    pub files: Vec<String>,
}

/// 生成の窓口（アプリでは Host。テストでは、偽物）
pub trait GenBackend: Send + Sync {
    /// 作る（終わるまで戻らない）。元にする画像は read_image で読む
    fn produce(&self, request: &GenRequest, read_image: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Sync)) -> Result<crate::gen::Produced, String>;
    /// その実行で作っている途中のものを止める（実行を止めたとき）。既定は、何もしない
    fn cancel_run(&self, _run_id: &str) {}
}

/// 道具の定義（作業者に見せる）
pub fn tool_defs(grant: &GenGrant) -> Vec<Value> {
    let mut out = Vec::new();
    for tool in &grant.tools {
        let Some((_, name)) = KINDS.iter().find(|(k, _)| *k == tool.kind) else { continue };
        let limit = format!("You may create at most {} in this task (approved by the person, about ${:.2} each).", tool.max_count, tool.unit_usd);
        let saved = format!("The file is saved under {ASSETS_DIR}/ in your working copy; the result tells you the path.");
        let (description, schema) = match tool.kind.as_str() {
            "image" => (
                format!(
                    "Create an image with {} (the app's API key; it costs money). {limit} {saved} To keep the same character or object across several images (for example front / side / back views for 3D), create the first image, then pass it in `references` for the next ones and describe the view.",
                    tool.label
                ),
                json!({
                    "type": "object",
                    "properties": {
                        "prompt": { "type": "string", "description": "What to draw. Be specific about style, view and background." },
                        "name": { "type": "string", "description": "File name without extension (letters, digits, - and _). Optional. Saved as PNG; end it with .jpg to keep JPEG." },
                        "shape": { "type": "string", "enum": ["square", "landscape", "portrait"] },
                        "references": { "type": "array", "items": { "type": "string" }, "maxItems": 4, "description": "Paths of images in the working copy to use as references (PNG, JPEG or WebP)." },
                    },
                    "required": ["prompt"],
                }),
            ),
            "3d" => {
                let mut props = json!({
                    "prompt": { "type": "string", "description": "What to build (used when no images are given, and as a hint)." },
                    "name": { "type": "string", "description": "File name without extension. Optional." },
                });
                if tool.tripo.is_some() {
                    props["image"] = json!({ "type": "string", "description": "Path of one image in the working copy to build from." });
                    props["views"] = json!({
                        "type": "object",
                        "description": "Images of the SAME object from several sides (paths in the working copy). front is required; give at least 2. Best result: front, left, back, right drawn in the same style on a plain background.",
                        "properties": { "front": { "type": "string" }, "left": { "type": "string" }, "back": { "type": "string" }, "right": { "type": "string" } },
                    });
                    props["texture"] = json!({ "type": "string", "enum": ["none", "standard", "detailed"], "description": "none = shape only (cheapest)." });
                }
                (format!("Create a 3D model with {} (the app's API key; it costs money). {limit} {saved}", tool.label), json!({ "type": "object", "properties": props, "required": ["prompt"] }))
            }
            _ => {
                let mut props = json!({
                    "prompt": { "type": "string", "description": "What to create." },
                    "name": { "type": "string", "description": "File name without extension. Optional." },
                });
                if let Some([_, min, max]) = tool.seconds {
                    props["seconds"] = json!({ "type": "integer", "minimum": min, "maximum": max });
                }
                let what = if tool.kind == "music" { "a piece of music" } else { "a video" };
                (format!("Create {what} with {} (the app's API key; it costs money). {limit} {saved}", tool.label), json!({ "type": "object", "properties": props, "required": ["prompt"] }))
            }
        };
        out.push(json!({
            "name": format!("{TOOL_PREFIX}{name}"),
            "title": format!("{}: {name}", crate::app::DISPLAY_NAME),
            "description": description,
            "inputSchema": schema,
            "annotations": { "readOnlyHint": false },
        }));
    }
    out
}

/// 道具の名前から、種類を引く
pub fn kind_of(name: &str) -> Option<&'static str> {
    let rest = name.strip_prefix(TOOL_PREFIX)?;
    KINDS.iter().find(|(_, n)| *n == rest).map(|(k, _)| *k)
}

/// 作業用のコピーの中の場所か（相対の場所だけ。.. ・絶対の場所・リンクの先は断る）。返すのは、本当の場所
pub fn inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim().replace('\\', "/");
    let rel = rel.trim_start_matches("./");
    let path = Path::new(rel);
    if rel.is_empty() || path.is_absolute() || path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("outside_path: {rel}"));
    }
    let full = root.join(path);
    let meta = std::fs::symlink_metadata(&full).map_err(|_| format!("not_found: {rel}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!("not_a_file: {rel}"));
    }
    let (Ok(real), Ok(base)) = (full.canonicalize(), root.canonicalize()) else { return Err(format!("not_found: {rel}")) };
    if !real.starts_with(&base) {
        return Err(format!("outside_path: {rel}"));
    }
    Ok(real)
}

/// 置く名前（英数字と - _ だけ。40字まで。無ければ、種類と番号）
fn file_stem(raw: Option<&str>, kind: &str, n: u32) -> String {
    // 0.6.10（E1）：名前に拡張子が付いていれば、外す（種類は、中身と wants_png で決める）
    let raw = raw.unwrap_or_default().trim();
    let lower = raw.to_ascii_lowercase();
    let raw = [".png", ".jpg", ".jpeg", ".webp"].iter().find(|e| lower.ends_with(*e)).map(|e| &raw[..raw.len() - e.len()]).unwrap_or(raw);
    let cleaned: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).take(40).collect();
    let cleaned = cleaned.trim_matches('-').to_string();
    if cleaned.is_empty() {
        format!("{}-{n}", if kind == "3d" { "model" } else { kind })
    } else {
        cleaned
    }
}

fn ext_of(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "audio/mpeg" => "mp3",
        "audio/wav" => "wav",
        "audio/ogg" => "ogg",
        "audio/mp4" => "m4a",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "model/gltf-binary" => "glb",
        "model/x-fbx" => "fbx",
        _ => "bin",
    }
}

/// 0.6.10（E1）：画像を PNG で置くか（名前に .jpg・.jpeg・.webp を付けたときだけ、届いた形のまま。計画の置く場所は、ふつう .png のため）
pub fn wants_png(kind: &str, args: &Value) -> bool {
    let name = args.get("name").and_then(Value::as_str).unwrap_or_default().trim().to_ascii_lowercase();
    kind == "image" && ![".jpg", ".jpeg", ".webp"].iter().any(|e| name.ends_with(e))
}

/// できたものを、作業用のコピーの assets/ に置く（同じ名前があれば、-2・-3 … を付ける）。返すのは、作業用のコピーからの場所。
/// png なら、JPEG で届いた画像を PNG に直して置く（直せなければ、JPEG のまま .jpg で置く）
pub fn save(root: &Path, stem: &str, bytes: &[u8], claimed: &str, png: bool) -> Result<(String, String), String> {
    let mut mime = crate::workspace::media_mime(bytes, claimed)?;
    let converted = if png && mime == "image/jpeg" { crate::imgconv::jpeg_to_png(bytes).ok() } else { None };
    if converted.is_some() {
        mime = "image/png";
    }
    let bytes = converted.as_deref().unwrap_or(bytes);
    let dir = root.join(ASSETS_DIR);
    if std::fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err("outside_path: assets".into());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("storage: {e}"))?;
    let ext = ext_of(mime);
    for n in 1..1000 {
        let name = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem}-{n}.{ext}") };
        let path = dir.join(&name);
        if path.exists() {
            continue;
        }
        std::fs::write(&path, bytes).map_err(|e| format!("storage: {e}"))?;
        return Ok((format!("{ASSETS_DIR}/{name}"), mime.to_string()));
    }
    Err("storage: too many files with the same name".into())
}

/// 道具の引数から、頼みと、見込みの額を作る（作業用のコピーの中の画像は、場所のまま。読むのは、作るとき）
pub fn request_for(tool: &GenTool, args: &Value, n: u32, request_id: &str) -> Result<(GenRequest, f64, String), String> {
    let prompt = args.get("prompt").and_then(Value::as_str).unwrap_or_default().trim().to_string();
    if prompt.is_empty() {
        return Err("bad_arguments: prompt is required".into());
    }
    let stem = file_stem(args.get("name").and_then(Value::as_str), &tool.kind, n);
    let mut request = GenRequest {
        request_id: request_id.to_string(),
        conv_id: String::new(),
        service: tool.service.clone(),
        model: tool.model.clone(),
        prompt,
        seconds: None,
        shape: None,
        name: stem.clone(),
        tripo: None,
        image: None,
    };
    let mut estimate = tool.unit_usd;
    match tool.kind.as_str() {
        "image" => {
            let shape = args.get("shape").and_then(Value::as_str).filter(|s| matches!(*s, "square" | "landscape" | "portrait")).unwrap_or("square");
            let references: Vec<String> = args.get("references").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            if references.len() > crate::gen::MAX_REFERENCES {
                return Err(format!("bad_arguments: at most {} references", crate::gen::MAX_REFERENCES));
            }
            if !references.is_empty() && !tool.edit {
                return Err("bad_arguments: this image model cannot use reference images".into());
            }
            request.shape = Some(shape.to_string());
            if matches!(tool.service.as_str(), "openai-image" | "google-image") {
                request.image = Some(ImageOptions { size: tool.sizes.get(shape).cloned(), quality: tool.quality.clone(), references, rates: tool.rates });
            } else if !references.is_empty() {
                return Err("bad_arguments: this image model cannot use reference images".into());
            }
        }
        "3d" => {
            let mut options = crate::tripo::TripoOptions::default();
            let image = args.get("image").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            let views: BTreeMap<String, String> = args
                .get("views")
                .and_then(Value::as_object)
                .map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.to_ascii_lowercase(), s.trim().to_string()))).filter(|(_, v)| !v.is_empty()).collect())
                .unwrap_or_default();
            let texture = args.get("texture").and_then(Value::as_str).unwrap_or("standard");
            if (image.is_some() || !views.is_empty()) && tool.tripo.is_none() {
                return Err("bad_arguments: this 3D model is built from text only".into());
            }
            if let Some(cost) = tool.tripo {
                if !matches!(texture, "none" | "standard" | "detailed") {
                    return Err("bad_arguments: texture must be none, standard or detailed".into());
                }
                if !views.is_empty() {
                    if views.keys().any(|k| !crate::tripo::VIEWS.contains(&k.as_str())) || !views.contains_key("front") || views.len() < 2 {
                        return Err("bad_arguments: views needs front and at least one more of left, back, right".into());
                    }
                    options.views = views;
                } else if let Some(image) = image {
                    options.image = Some(image);
                }
                options.texture = Some(texture.to_string());
                let textured = usize::from(texture != "none");
                let base = if !options.views.is_empty() {
                    cost.multiview[textured]
                } else if options.image.is_some() {
                    cost.image[textured]
                } else {
                    cost.text[textured]
                };
                let credits = base + if texture == "detailed" { cost.detailed } else { 0.0 };
                if cost.credit_usd > 0.0 && credits > 0.0 {
                    estimate = credits * cost.credit_usd;
                }
                request.tripo = Some(options);
            }
        }
        _ => {
            if let Some([default, min, max]) = tool.seconds {
                let asked = args.get("seconds").and_then(Value::as_u64).map(|s| s as u32).unwrap_or(default).clamp(min, max);
                request.seconds = Some(asked);
                if default > 0 && tool.unit_usd > 0.0 {
                    // 見込みは、長さに比べて数える（既定の長さで、1回の額）
                    estimate = tool.unit_usd * f64::from(asked) / f64::from(default);
                }
            }
        }
    }
    Ok((request, estimate, stem))
}

/// 元にする画像の場所（作業用のコピーの中だけ）を、読む
pub fn reader(root: PathBuf) -> impl Fn(&str) -> Result<Vec<u8>, String> + Sync {
    move |rel: &str| {
        let path = inside(&root, rel)?;
        let len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(u64::MAX);
        if len > crate::tripo::MAX_UPLOAD as u64 {
            return Err(crate::workspace::ERR_TOO_LARGE.into());
        }
        std::fs::read(&path).map_err(|e| format!("storage: {e}"))
    }
}
