//! 生成の道具（音楽・3D・画像・動画）の、外のサービスへの呼び出し。
//!
//! - 宛先は、ここに決め打ちした場所だけ（画面からも、カタログからも、足したり変えたりできない）
//! - キーは、OS の安全な保存場所（キーの保管庫）から、ここで付ける。画面には、渡さない
//! - 結果のファイルを取りに行く先（各社の配信の場所）にも、決め打ちのドメインだけを許す。そこには、キーを付けない
//! - 作ったものは、その会話の添付の置き場所に、種類を中身で確かめてから保存する
//!
//! 仕様は、2026-11-18 に各社の公式の文書で確かめた（DECISIONS.md「B：生成の道具」）。
//! 本物で確かめたのは、キーのある Google（Lyria）だけ。ほかは、文書とテストだけ（ISSUES に「未確認（キーなし）」）

use std::time::Duration;

use base64::Engine;
use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::secret::Secret;

pub const ERR_SERVICE: &str = "gen_unknown_service";
pub const ERR_MODEL: &str = "gen_bad_model";
pub const ERR_HOST: &str = "gen_download_host";
pub const ERR_TIMEOUT: &str = "gen_timeout";
pub const ERR_EMPTY: &str = "gen_empty";
pub const ERR_REFUSED: &str = "gen_refused";

/// 1回の生成にかけてよい時間（各社の処理を待つ時間を含む）
const MAX_WAIT: Duration = Duration::from_secs(15 * 60);
/// 処理の終わりを確かめる間隔
const POLL_EVERY: Duration = Duration::from_millis(2500);
/// 受け取る大きさの上限
const MAX_BYTES: usize = crate::workspace::MAX_MEDIA_BYTES;

/// 画面（エンジンの窓）から届く、1回の生成の頼み
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenRequest {
    pub request_id: String,
    pub conv_id: String,
    /// google-lyria・elevenlabs-music・recraft・bfl・xai-image・xai-video・tripo・meshy
    pub service: String,
    pub model: String,
    pub prompt: String,
    /// 音楽・動画の長さ（秒）
    #[serde(default)]
    pub seconds: Option<u32>,
    /// 画像の形（square・landscape・portrait）
    #[serde(default)]
    pub shape: Option<String>,
    /// 保存するときの名前（拡張子は、中身で決め直す）
    pub name: String,
    /// Tripo の選び方（画像から作る・面の数・テクスチャ・後処理）。無ければ、文から作るだけ
    #[serde(default)]
    pub tripo: Option<crate::tripo::TripoOptions>,
    /// 0.6.9（A）：OpenAI・Google の画像（openai-image・google-image）の選び方。作業者に中継で渡すときだけ使う
    #[serde(default)]
    pub image: Option<ImageOptions>,
}

/// 0.6.9（A）：画像の選び方（大きさ・品質は、その会社の書き方のまま。元にする画像は、読む側が決めた番号か場所）
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageOptions {
    /// 大きさ（OpenAI は 1024x1024 など、Google は 1:1 など）
    #[serde(default)]
    pub size: Option<String>,
    /// 品質（OpenAI は low など、Google は 1K など）
    #[serde(default)]
    pub quality: Option<String>,
    /// 元にする画像（同じキャラの別の向き、など。4枚まで）
    #[serde(default)]
    pub references: Vec<String>,
    /// 100万トークンあたりの単価（米ドル）。応答に使ったトークン数があれば、これで料金を数える
    #[serde(default)]
    pub rates: Option<ImageRates>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageRates {
    pub text_in: f64,
    pub image_in: f64,
    pub image_out: f64,
    /// 0.6.10（E2）：文字の出力（考えたぶんも）の単価。無ければ（0）、画像の出力の単価で数える（多めの側）
    #[serde(default)]
    pub text_out: f64,
}

/// 0.6.10（E2・ISSUES 310）：Google の画像の料金。画像の出力は画像の単価、文字の出力と考えたぶんは文字の出力の単価、読んだぶんは入力の単価で、
/// 分けて数える（公式の値段の表：画像のモデルの文字の出力は「text and thinking」。2026-11-22 に確かめた）。
/// 出力の種類ごとの数（output_tokens_by_modality）が無ければ、出力は全部、画像の単価で数える
pub fn google_image_cost(usage: &Value, r: ImageRates) -> Option<f64> {
    let num = |v: Option<&Value>| v.and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).unwrap_or(0.0);
    let total = num(usage.get("total_output_tokens"));
    let thought = num(usage.get("total_thought_tokens"));
    if total + thought <= 0.0 {
        return None;
    }
    let by = usage.get("output_tokens_by_modality").and_then(Value::as_array);
    let of = |kind: &str| by.map(|list| list.iter().filter(|m| m.get("modality").and_then(Value::as_str).is_some_and(|x| x.eq_ignore_ascii_case(kind))).map(|m| num(m.get("tokens"))).sum::<f64>());
    let (image, text) = match (of("image"), of("text")) {
        (Some(image), Some(text)) if image + text > 0.0 => (image, text),
        _ => (total, 0.0),
    };
    let text_out = if r.text_out > 0.0 { r.text_out } else { r.image_out };
    Some((num(usage.get("total_input_tokens")) * r.text_in + image * r.image_out + (text + thought) * text_out) / 1_000_000.0)
}

/// 元にする画像の上限（枚）
pub const MAX_REFERENCES: usize = 4;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenOutcome {
    pub attachment: crate::workspace::AttachmentMeta,
    /// 各社が知らせた料金（米ドル）。知らせなければ、無い（画面が、カタログの目安で数える）
    pub cost_usd: Option<f64>,
    /// 一緒に返ってきた文（Lyria の歌詞・曲の組み立てなど）
    pub text: Option<String>,
}

/// サービスごとの、キーの持ち主（キーの保管庫の名前）と、宛先のドメイン
pub struct Service {
    pub id: &'static str,
    pub key_provider: &'static str,
    pub host: &'static str,
    /// 結果のファイルを取りに行ってよいドメイン（そのものか、その下）。キーは付けない
    pub download_hosts: &'static [&'static str],
}

pub const SERVICES: &[Service] = &[
    Service { id: "google-lyria", key_provider: "google", host: "generativelanguage.googleapis.com", download_hosts: &[] },
    Service { id: "elevenlabs-music", key_provider: "elevenlabs", host: "api.elevenlabs.io", download_hosts: &[] },
    Service { id: "recraft", key_provider: "recraft", host: "external.api.recraft.ai", download_hosts: &["img.recraft.ai"] },
    Service { id: "bfl", key_provider: "bfl", host: "api.bfl.ai", download_hosts: &["bfl.ai"] },
    Service { id: "xai-image", key_provider: "xai", host: "api.x.ai", download_hosts: &["x.ai"] },
    Service { id: "xai-video", key_provider: "xai", host: "api.x.ai", download_hosts: &["x.ai"] },
    Service { id: "tripo", key_provider: "tripo", host: "openapi.tripo3d.ai", download_hosts: &["tripo3d.ai", "tripo3d.com"] },
    Service { id: "meshy", key_provider: "meshy", host: "api.meshy.ai", download_hosts: &["meshy.ai"] },
    // 0.6.9（A）：作業者に中継で渡す画像（チャットの席は、今までどおり画面の側で作る）
    Service { id: "openai-image", key_provider: "openai", host: "api.openai.com", download_hosts: &[] },
    Service { id: "google-image", key_provider: "google", host: "generativelanguage.googleapis.com", download_hosts: &[] },
];

pub fn service(id: &str) -> Option<&'static Service> {
    SERVICES.iter().find(|s| s.id == id)
}

/// モデルの名前の形（決まった文字だけ。宛先の場所に入るので、/ や .. は許さない）
pub fn valid_model(model: &str) -> bool {
    !model.is_empty() && model.len() <= 80 && model.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) && !model.contains("..")
}

/// 結果を取りに行ってよい場所か：https・ポートなし・ユーザー名なし・決め打ちのドメイン（そのものか、その下）
pub fn allowed_download(url: &str, hosts: &[&str]) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    let Some(domain) = parsed.domain() else {
        return false;
    };
    parsed.scheme() == "https" && parsed.port().is_none() && parsed.username().is_empty() && parsed.password().is_none() && hosts.iter().any(|h| domain == *h || domain.ends_with(&format!(".{h}")))
}

/// キーの付け方（サービスごと）
fn auth(service: &Service, key: &Secret) -> (&'static str, String) {
    match service.id {
        "google-lyria" | "google-image" => ("x-goog-api-key", key.expose().to_string()),
        "elevenlabs-music" => ("xi-api-key", key.expose().to_string()),
        "bfl" => ("x-key", key.expose().to_string()),
        _ => ("authorization", format!("Bearer {}", key.expose())),
    }
}

/// 頼みの形（宛先の場所と、本文）。テストで、形を確かめられるように、分けてある
pub fn build(request: &GenRequest) -> Result<(String, Value), String> {
    if !valid_model(&request.model) {
        return Err(ERR_MODEL.into());
    }
    let prompt = request.prompt.chars().take(4000).collect::<String>();
    let seconds = request.seconds.unwrap_or(30).clamp(3, 300);
    let shape = request.shape.as_deref().unwrap_or("square");
    let (w, h, ratio) = match shape {
        "landscape" => (1536, 1024, "16:9"),
        "portrait" => (1024, 1536, "9:16"),
        _ => (1024, 1024, "1:1"),
    };
    Ok(match request.service.as_str() {
        "google-lyria" => ("/v1beta/interactions".into(), json!({ "model": request.model, "input": prompt, "store": false })),
        "elevenlabs-music" => ("/v1/music?output_format=mp3_44100_128".into(), json!({ "prompt": prompt, "music_length_ms": seconds * 1000, "model_id": request.model })),
        "recraft" => ("/v1/images/generations".into(), json!({ "prompt": prompt, "model": request.model, "size": format!("{w}x{h}"), "n": 1, "response_format": "b64_json" })),
        "bfl" => {
            let body = if request.model.starts_with("flux-3") { json!({ "prompt": prompt, "aspect_ratio": ratio }) } else { json!({ "prompt": prompt, "width": w, "height": h }) };
            (format!("/v1/{}", request.model), body)
        }
        "xai-image" => ("/v1/images/generations".into(), json!({ "model": request.model, "prompt": prompt, "n": 1, "response_format": "b64_json" })),
        "xai-video" => ("/v1/videos/generations".into(), json!({ "model": request.model, "prompt": prompt, "duration": seconds.min(15) })),
        "tripo" => {
            let options = request.tripo.clone().unwrap_or_default();
            options.check_for(&request.model)?;
            crate::tripo::generation(&request.model, &prompt, &options, &options.source())
        }
        "meshy" => ("/openapi/v2/text-to-3d".into(), json!({ "mode": "preview", "prompt": prompt.chars().take(800).collect::<String>(), "ai_model": request.model })),
        "openai-image" | "google-image" => image_request(request, &[]),
        _ => return Err(ERR_SERVICE.into()),
    })
}

/// 0.6.9（A）：OpenAI・Google の画像の頼みの形（画面の側の buildImageRequest と同じ形。refs は（mime, base64））。
/// OpenAI：元の画像があれば /v1/images/edits。Google：Interactions API に、画像を頼む（保存はさせない）
pub fn image_request(request: &GenRequest, refs: &[(String, String)]) -> (String, Value) {
    let prompt = request.prompt.chars().take(4000).collect::<String>();
    let options = request.image.clone().unwrap_or_default();
    let size = options.size.filter(|s| valid_choice(s));
    let quality = options.quality.filter(|s| valid_choice(s));
    if request.service == "openai-image" {
        let mut body = json!({ "model": request.model, "prompt": prompt, "n": 1 });
        if let Some(size) = size {
            body["size"] = json!(size);
        }
        if let Some(quality) = quality {
            body["quality"] = json!(quality);
        }
        if refs.is_empty() {
            body["output_format"] = json!("png");
            return ("/v1/images/generations".into(), body);
        }
        body["images"] = Value::Array(refs.iter().map(|(mime, data)| json!({ "image_url": format!("data:{mime};base64,{data}") })).collect());
        return ("/v1/images/edits".into(), body);
    }
    let input = if refs.is_empty() {
        json!(prompt)
    } else {
        let mut parts = vec![json!({ "type": "text", "text": prompt })];
        parts.extend(refs.iter().map(|(mime, data)| json!({ "type": "image", "mime_type": mime, "data": data })));
        Value::Array(parts)
    };
    let mut format = json!({ "type": "image" });
    if let Some(size) = size {
        format["aspect_ratio"] = json!(size);
    }
    if let Some(quality) = quality {
        format["image_size"] = json!(quality);
    }
    ("/v1beta/interactions".into(), json!({ "model": request.model, "input": input, "response_format": format, "store": false }))
}

/// 大きさ・品質の値の形（英数字と : だけ）
fn valid_choice(value: &str) -> bool {
    !value.is_empty() && value.len() <= 20 && value.chars().all(|c| c.is_ascii_alphanumeric() || c == ':')
}

/// 0.6.9（A）：Google の画像の返事から、最後の画像と料金を取り出す（考えている途中の絵が混ざることがあるので、最後の画像）
pub fn read_google_image(body: &Value, rates: Option<ImageRates>) -> Result<(Vec<u8>, String, Option<f64>), String> {
    let mut blocks: Vec<&Value> = Vec::new();
    for step in body.get("steps").and_then(Value::as_array).into_iter().flatten() {
        blocks.extend(step.get("content").and_then(Value::as_array).into_iter().flatten());
    }
    blocks.extend(body.get("outputs").and_then(Value::as_array).into_iter().flatten());
    let image = blocks.iter().rev().find(|c| c.get("type").and_then(Value::as_str) == Some("image") && c.get("data").and_then(Value::as_str).is_some_and(|d| !d.is_empty()));
    let Some(image) = image else {
        let said: String = blocks.iter().filter_map(|c| c.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(" ").chars().take(300).collect();
        let errors = body.get("errors").map(Value::to_string).unwrap_or_default();
        let status = body.get("status").and_then(Value::as_str).unwrap_or_default();
        let lower = format!("{errors} {status}").to_lowercase();
        let refused = ["safety", "blocked", "prohibited", "policy"].iter().any(|w| lower.contains(w)) || (!said.is_empty() && errors.is_empty());
        return Err(format!("{}: {} {}", if refused { ERR_REFUSED } else { ERR_EMPTY }, status, said.trim()));
    };
    let bytes = base64::engine::general_purpose::STANDARD.decode(image.get("data").and_then(Value::as_str).unwrap_or_default().trim()).map_err(|_| ERR_EMPTY.to_string())?;
    let mime = image.get("mime_type").and_then(Value::as_str).filter(|m| m.starts_with("image/")).unwrap_or("image/png").to_string();
    let cost = rates.and_then(|r| google_image_cost(body.get("usage")?, r));
    Ok((bytes, mime, cost))
}

/// 0.6.9（A）：OpenAI の画像の返事の料金（使ったトークン数と単価から）
pub fn openai_image_cost(body: &Value, rates: Option<ImageRates>) -> Option<f64> {
    let r = rates?;
    let usage = body.get("usage")?;
    let num = |v: Option<&Value>| v.and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).unwrap_or(0.0);
    let image_in = num(usage.pointer("/input_tokens_details/image_tokens"));
    let text_in = if usage.get("input_tokens_details").is_some() { num(usage.pointer("/input_tokens_details/text_tokens")) } else { (num(usage.get("input_tokens")) - image_in).max(0.0) };
    let out = num(usage.get("output_tokens"));
    (out > 0.0).then(|| (text_in * r.text_in + image_in * r.image_in + out * r.image_out) / 1_000_000.0)
}

/// 返事の中の、断られた・失敗したことを表す文（内容の決まりで断られたときは、それと分かる印を付ける）
fn failure(status: u16, body: &str) -> String {
    let text: String = body.chars().take(400).collect();
    let lower = text.to_lowercase();
    if lower.contains("safety") || lower.contains("moderation") || lower.contains("content policy") || lower.contains("blocked") || lower.contains("prohibited") {
        return format!("{ERR_REFUSED}: HTTP {status}: {text}");
    }
    format!("gen_failed: HTTP {status}: {text}")
}

/// 送る。返事が 2xx でなければ、失敗にする（本文は、キーを伏せて、短くして返す）
async fn send(client: &reqwest::Client, method: Method, url: &str, key: Option<(&'static str, String)>, body: Option<&Value>) -> Result<(u16, Vec<u8>, String), String> {
    send_payload(client, method, url, key, body.map(|b| ("application/json".to_string(), b.to_string().into_bytes()))).await
}

/// 送る（本文の種類を、決めて送る。ファイルを上げる multipart など）
async fn send_payload(client: &reqwest::Client, method: Method, url: &str, key: Option<(&'static str, String)>, payload: Option<(String, Vec<u8>)>) -> Result<(u16, Vec<u8>, String), String> {
    let mut builder = client.request(method, url).timeout(Duration::from_secs(300));
    if let Some((name, value)) = &key {
        builder = builder.header(*name, value);
    }
    if url.contains("generativelanguage.googleapis.com") {
        builder = builder.header("Api-Revision", "2026-05-20");
    }
    if let Some((content_type, body)) = payload {
        builder = builder.header("content-type", content_type).body(body);
    }
    let response = builder.send().await.map_err(|e| format!("network: {}", e.without_url()))?;
    let status = response.status().as_u16();
    let content_type = response.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    if response.content_length().is_some_and(|n| n as usize > MAX_BYTES) {
        return Err(crate::workspace::ERR_TOO_LARGE.into());
    }
    let bytes = response.bytes().await.map_err(|e| format!("network: {}", e.without_url()))?;
    if bytes.len() > MAX_BYTES {
        return Err(crate::workspace::ERR_TOO_LARGE.into());
    }
    let bytes = bytes.to_vec();
    if !(200..300).contains(&status) {
        let mut text = String::from_utf8_lossy(&bytes).into_owned();
        if let Some((_, value)) = &key {
            let secret = value.trim_start_matches("Bearer ");
            if !secret.is_empty() {
                text = text.replace(secret, "****");
            }
        }
        return Err(failure(status, &text));
    }
    Ok((status, bytes, content_type))
}

fn json_of(bytes: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(bytes).map_err(|_| "gen_failed: response is not JSON".to_string())
}

fn str_at<'a>(value: &'a Value, path: &[&str]) -> Option<&'a str> {
    let mut v = value;
    for p in path {
        v = v.get(p)?;
    }
    v.as_str().filter(|s| !s.is_empty())
}

/// Lyria の返事から、音（base64）と、歌詞などの文を取り出す
pub fn read_lyria(body: &Value) -> Result<(Vec<u8>, Option<String>), String> {
    let mut audio = None;
    let mut texts = Vec::new();
    for step in body.get("steps").and_then(Value::as_array).into_iter().flatten() {
        for content in step.get("content").and_then(Value::as_array).into_iter().flatten() {
            match content.get("type").and_then(Value::as_str) {
                Some("audio") => {
                    if let Some(data) = content.get("data").and_then(Value::as_str) {
                        audio = Some(base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|_| ERR_EMPTY.to_string())?);
                    }
                }
                Some("text") => {
                    if let Some(text) = content.get("text").and_then(Value::as_str) {
                        texts.push(text.to_string());
                    }
                }
                _ => {}
            }
        }
    }
    let text = if texts.is_empty() { None } else { Some(texts.join("\n").chars().take(4000).collect()) };
    match audio {
        Some(bytes) if !bytes.is_empty() => Ok((bytes, text)),
        _ => Err(format!("{ERR_EMPTY}: {}", text.unwrap_or_default().chars().take(300).collect::<String>())),
    }
}

/// 画像の返事（data[0].b64_json か、data[0].url）
fn read_image_data(body: &Value) -> (Option<Vec<u8>>, Option<String>) {
    let first = body.get("data").and_then(Value::as_array).and_then(|a| a.first());
    let b64 = first.and_then(|f| f.get("b64_json")).and_then(Value::as_str).and_then(|d| base64::engine::general_purpose::STANDARD.decode(d.trim()).ok());
    let url = first.and_then(|f| f.get("url")).and_then(Value::as_str).map(str::to_string);
    (b64, url)
}

/// 0.6.10（D）：開発用の版だけ、試しのために MAIC_TRIAL_TRIPO_URL（`http://127.0.0.1:番号` の形だけ）があれば、
/// Tripo の宛先を、この PC の中の偽のサーバーにする（Tripo のキーが無いので）。キーは、決まった偽の文字（利用者のキーは読まない）。
/// 配る版では、この関数は何も返さず、環境変数の名前も入らない
#[cfg(debug_assertions)]
pub fn trial_tripo_url() -> Option<String> {
    let url = std::env::var("MAIC_TRIAL_TRIPO_URL").ok()?;
    let port = url.trim().trim_end_matches('/').strip_prefix("http://127.0.0.1:")?.to_string();
    (!port.is_empty() && port.len() <= 5 && port.chars().all(|c| c.is_ascii_digit())).then(|| format!("http://127.0.0.1:{port}"))
}

#[cfg(not(debug_assertions))]
pub fn trial_tripo_url() -> Option<String> {
    None
}

/// 試しの偽の Tripo に渡す、決まった偽のキー
pub const TRIAL_TRIPO_KEY: &str = "trial-fake-tripo-key";

/// 宛先の根元と、取りに行ってよい場所（試しの偽の Tripo なら、そのサーバーの中だけ）
fn service_base(svc: &Service) -> (String, Option<String>) {
    match (svc.id, trial_tripo_url()) {
        ("tripo", Some(url)) => (url.clone(), Some(format!("{url}/"))),
        _ => (format!("https://{}", svc.host), None),
    }
}

/// 生成して、その会話の添付の置き場所に保存する
pub async fn generate(client: &reqwest::Client, data_root: &std::path::Path, key: &Secret, request: &GenRequest, cancel: &tokio_util::sync::CancellationToken) -> Result<GenOutcome, String> {
    let svc = service(&request.service).ok_or(ERR_SERVICE)?;
    let (base, trial) = service_base(svc);
    generate_at(client, data_root, key, request, cancel, &base, &|url| trial.as_ref().map_or_else(|| allowed_download(url, svc.download_hosts), |t| url.starts_with(t.as_str())), POLL_EVERY).await
}

/// 0.6.9（A）：作ったもの（保存の前）
#[derive(Debug, Clone)]
pub struct Produced {
    pub bytes: Vec<u8>,
    /// 届いたときの種類（中身で決め直す）
    pub claimed: String,
    pub cost_usd: Option<f64>,
    pub text: Option<String>,
}

/// 0.6.9（A）：作業者のために作る（元にする画像は、read_image で読む。作業用のコピーの中の場所など）。保存は、呼ぶ側
pub async fn produce(
    client: &reqwest::Client,
    key: &Secret,
    request: &GenRequest,
    cancel: &tokio_util::sync::CancellationToken,
    read_image: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Sync),
) -> Result<Produced, String> {
    let svc = service(&request.service).ok_or(ERR_SERVICE)?;
    let (base, trial) = service_base(svc);
    produce_at(client, key, request, cancel, &base, &|url| trial.as_ref().map_or_else(|| allowed_download(url, svc.download_hosts), |t| url.starts_with(t.as_str())), POLL_EVERY, read_image).await
}

/// 宛先の根元・取りに行ってよい場所・確かめる間隔を、決めて動かす（テストでは、手元の偽のサーバーにする）
async fn generate_at(
    client: &reqwest::Client,
    data_root: &std::path::Path,
    key: &Secret,
    request: &GenRequest,
    cancel: &tokio_util::sync::CancellationToken,
    base: &str,
    download_ok: &(dyn Fn(&str) -> bool + Sync),
    poll_every: Duration,
) -> Result<GenOutcome, String> {
    let read = |id: &str| -> Result<Vec<u8>, String> {
        let file = crate::workspace::image_attachment_path(data_root, &request.conv_id, id)?;
        std::fs::read(&file).map_err(|e| format!("storage: {e}"))
    };
    let made = produce_at(client, key, request, cancel, base, download_ok, poll_every, &read).await?;
    let attachment = crate::workspace::store_media(data_root, &request.conv_id, &request.name, &made.bytes, &made.claimed)?;
    Ok(GenOutcome { attachment, cost_usd: made.cost_usd, text: made.text })
}

/// 0.6.52：失敗したときに、もう料金がかかっているかもしれないこと（会社が仕事を受け付けたあとの失敗・時間切れ・取りに行けない、など）
#[derive(Clone, Copy, Debug, PartialEq)]
enum Charged {
    /// 会社が知らせた、ここまでの額（Tripo のクレジットなど）
    Usd(f64),
    /// 受け付けられた（額は分からない。呼ぶ側が、見込みの額で数える）
    Accepted,
}

/// 0.6.52：失敗の文の終わりに付ける印。`[gen_charged=0.25]`（ドル）か `[gen_charged=estimate]`（見込みの額で数える）
pub const CHARGED_TAG: &str = "[gen_charged=";

/// 0.6.52：失敗の文から、かかった額の印を読む。Some(Some(額))＝その額、Some(None)＝見込みの額、None＝かかっていない
pub fn charged_of(error: &str) -> Option<Option<f64>> {
    let rest = &error[error.rfind(CHARGED_TAG)? + CHARGED_TAG.len()..];
    let value = rest.split(']').next()?;
    if value == "estimate" {
        return Some(None);
    }
    value.parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0).map(Some)
}

#[allow(clippy::too_many_arguments)]
async fn produce_at(
    client: &reqwest::Client,
    key: &Secret,
    request: &GenRequest,
    cancel: &tokio_util::sync::CancellationToken,
    base: &str,
    download_ok: &(dyn Fn(&str) -> bool + Sync),
    poll_every: Duration,
    read_image: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Sync),
) -> Result<Produced, String> {
    let charged = std::sync::Mutex::new(None::<Charged>);
    let result = produce_steps(client, key, request, cancel, base, download_ok, poll_every, read_image, &charged).await;
    // 会社が返した文の中に、同じ形の印があっても、読まれないようにする（印は、ここで付ける1つだけ）
    result.map_err(|e| e.replace(CHARGED_TAG, "[gen-charged=")).map_err(|e| match *charged.lock().unwrap() {
        None => e,
        Some(Charged::Usd(usd)) => format!("{e} {CHARGED_TAG}{usd}]"),
        Some(Charged::Accepted) => format!("{e} {CHARGED_TAG}estimate]"),
    })
}

#[allow(clippy::too_many_arguments)]
async fn produce_steps(
    client: &reqwest::Client,
    key: &Secret,
    request: &GenRequest,
    cancel: &tokio_util::sync::CancellationToken,
    base: &str,
    download_ok: &(dyn Fn(&str) -> bool + Sync),
    poll_every: Duration,
    read_image: &(dyn Fn(&str) -> Result<Vec<u8>, String> + Sync),
    charged: &std::sync::Mutex<Option<Charged>>,
) -> Result<Produced, String> {
    let mark = |c: Charged| *charged.lock().unwrap() = Some(c);
    let svc = service(&request.service).ok_or(ERR_SERVICE)?;
    let (path, body) = build(request)?;
    let started = std::time::Instant::now();
    let keyed = || Some(auth(svc, key));
    let wait = || async {
        tokio::select! {
            _ = tokio::time::sleep(poll_every) => Ok(()),
            _ = cancel.cancelled() => Err("aborted".to_string()),
        }
    };
    let late = || started.elapsed() > MAX_WAIT;
    let download = |url: String| async move {
        if !download_ok(&url) {
            return Err(ERR_HOST.to_string());
        }
        send(client, Method::GET, &url, None, None).await.map(|(_, bytes, ct)| (bytes, ct))
    };

    let (bytes, claimed, cost, text): (Vec<u8>, String, Option<f64>, Option<String>) = match svc.id {
        "google-lyria" => {
            let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
            let (audio, text) = read_lyria(&json_of(&raw)?)?;
            (audio, "audio/mpeg".into(), None, text)
        }
        "elevenlabs-music" => {
            let (_, raw, ct) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
            (raw, ct, None, None)
        }
        "recraft" | "xai-image" => {
            let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
            let json = json_of(&raw)?;
            match read_image_data(&json) {
                (Some(b), _) => (b, String::new(), None, None),
                (None, Some(url)) => {
                    // 作り終えている（取りに行けなくても、料金はかかっている）
                    mark(Charged::Accepted);
                    let (b, ct) = download(url).await?;
                    (b, ct, None, None)
                }
                _ => return Err(ERR_EMPTY.into()),
            }
        }
        "bfl" => {
            let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
            let json = json_of(&raw)?;
            // 料金は、クレジット（1＝0.01 ドル）で知らせる版がある
            let cost = json.get("cost").and_then(Value::as_f64).map(|c| c / 100.0);
            let polling = str_at(&json, &["polling_url"]).ok_or(ERR_EMPTY)?.to_string();
            // 受け付けられた（ここから先の失敗・時間切れでも、料金がかかることがある）
            mark(cost.map_or(Charged::Accepted, Charged::Usd));
            if !allowed_download(&polling, &["bfl.ai"]) {
                return Err(ERR_HOST.into());
            }
            loop {
                if late() {
                    return Err(ERR_TOKEN_TIMEOUT.into());
                }
                wait().await?;
                let (_, raw, _) = send(client, Method::GET, &polling, keyed(), None).await?;
                let state = json_of(&raw)?;
                match str_at(&state, &["status"]).unwrap_or_default() {
                    "Ready" => {
                        let url = str_at(&state, &["result", "sample"]).ok_or(ERR_EMPTY)?.to_string();
                        let (b, ct) = download(url).await?;
                        break (b, ct, cost, None);
                    }
                    "Error" | "Failed" => return Err(format!("gen_failed: {}", state.to_string().chars().take(300).collect::<String>())),
                    "Request Moderated" | "Content Moderated" => return Err(format!("{ERR_REFUSED}: {}", state.to_string().chars().take(300).collect::<String>())),
                    _ => {}
                }
            }
        }
        "xai-video" => {
            let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
            let json = json_of(&raw)?;
            let id = str_at(&json, &["request_id"]).ok_or(ERR_EMPTY)?.to_string();
            if !valid_model(&id) {
                return Err(ERR_EMPTY.into());
            }
            mark(Charged::Accepted);
            loop {
                if late() {
                    return Err(ERR_TOKEN_TIMEOUT.into());
                }
                wait().await?;
                let (_, raw, _) = send(client, Method::GET, &format!("{base}/v1/videos/{id}"), keyed(), None).await?;
                let state = json_of(&raw)?;
                match str_at(&state, &["status"]).unwrap_or_default() {
                    "done" => {
                        let url = str_at(&state, &["video", "url"]).ok_or(ERR_EMPTY)?.to_string();
                        let (b, ct) = download(url).await?;
                        break (b, ct, None, None);
                    }
                    "failed" | "expired" => return Err(format!("gen_failed: {}", state.to_string().chars().take(300).collect::<String>())),
                    _ => {}
                }
            }
        }
        "tripo" => {
            use crate::tripo::{self, Inputs, Step};
            let options = request.tripo.clone().unwrap_or_default();
            // タスクを始める：返事の data.task_id
            let start = |path: String, body: Value| async move {
                let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
                let id = str_at(&json_of(&raw)?, &["data", "task_id"]).ok_or(ERR_EMPTY)?.to_string();
                if !valid_model(&id) {
                    return Err(ERR_EMPTY.to_string());
                }
                Ok::<String, String>(id)
            };
            // 終わるまで待つ（queued・running は待つ。知らない状態も、終わりと決めつけずに、時間の上限まで待つ）
            let finish = |id: String| async move {
                loop {
                    if late() {
                        return Err(ERR_TOKEN_TIMEOUT.to_string());
                    }
                    wait().await?;
                    let (_, raw, _) = send(client, Method::GET, &format!("{base}/v3/tasks/{id}"), keyed(), None).await?;
                    let state = json_of(&raw)?;
                    let data = state.get("data").cloned().unwrap_or(state);
                    match str_at(&data, &["status"]).unwrap_or_default() {
                        "success" => return Ok(data),
                        "banned" => return Err(format!("{ERR_REFUSED}: {}", data.to_string().chars().take(300).collect::<String>())),
                        "failed" | "cancelled" | "expired" => return Err(format!("gen_failed: {}", data.to_string().chars().take(300).collect::<String>())),
                        _ => {}
                    }
                }
            };
            // その会話の添付の画像（作業者のときは、作業用のコピーの中の画像）を、Tripo に上げる：返事の data.file_token
            let upload = |attachment: String| async move {
                let bytes = read_image(&attachment)?;
                let (ext, mime) = tripo::image_kind(&bytes).ok_or(tripo::ERR_BAD_IMAGE)?;
                if bytes.len() > tripo::MAX_UPLOAD {
                    return Err(crate::workspace::ERR_TOO_LARGE.to_string());
                }
                let boundary = format!("maic{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
                let payload = tripo::multipart(&bytes, ext, mime, &boundary);
                let (_, raw, _) = send_payload(client, Method::POST, &format!("{base}/v3/files"), keyed(), Some(payload)).await?;
                str_at(&json_of(&raw)?, &["data", "file_token"]).map(str::to_string).ok_or_else(|| ERR_EMPTY.to_string())
            };
            let inputs = match options.source() {
                Inputs::Text => Inputs::Text,
                Inputs::Image(id) => Inputs::Image(upload(id).await?),
                Inputs::Views(list) => {
                    let mut tokens = Vec::new();
                    for (view, id) in list {
                        tokens.push((view, upload(id).await?));
                    }
                    Inputs::Views(tokens)
                }
            };
            let prompt: String = request.prompt.chars().take(4000).collect();
            let (path, body) = tripo::generation(&request.model, &prompt, &options, &inputs);
            // 料金は、タスクごとの credits_consumed（1 クレジット＝0.01 ドル）を足す
            let mut credits: Option<f64> = None;
            let mut count = |data: &Value| {
                if let Some(c) = data.get("credits_consumed").and_then(Value::as_f64) {
                    credits = Some(credits.unwrap_or(0.0) + c);
                }
                // 0.6.52：ここまでに使ったクレジット（このあとの失敗でも、かかっている）
                mark(credits.map_or(Charged::Accepted, |c| Charged::Usd(c / 100.0)));
            };
            let mut current_id = start(path, body).await?;
            mark(Charged::Accepted);
            let mut current = finish(current_id.clone()).await?;
            count(&current);
            let mut rig_type: Option<String> = None;
            for step in options.steps() {
                let (path, body) = tripo::step_request(step, &current_id, &options, rig_type.as_deref());
                let id = start(path, body).await?;
                let data = finish(id.clone()).await?;
                count(&data);
                if step == Step::RigCheck {
                    let (riggable, kind) = tripo::rig_check(&data);
                    if !riggable {
                        return Err(format!("{}: {}", tripo::ERR_NOT_RIGGABLE, kind.unwrap_or_default()));
                    }
                    rig_type = kind;
                    continue;
                }
                current_id = id;
                current = data;
            }
            let url = tripo::model_url(&current).ok_or(ERR_EMPTY)?.to_string();
            let (b, ct) = download(url).await?;
            (b, ct, credits.map(|c| c / 100.0), None)
        }
        "meshy" => {
            // 形だけ（preview）を作ってから、色を付ける（refine）
            let poll = |id: String| async move {
                loop {
                    if late() {
                        return Err(ERR_TOKEN_TIMEOUT.to_string());
                    }
                    wait().await?;
                    let (_, raw, _) = send(client, Method::GET, &format!("{base}/openapi/v2/text-to-3d/{id}"), keyed(), None).await?;
                    let state = json_of(&raw)?;
                    match str_at(&state, &["status"]).unwrap_or_default() {
                        "SUCCEEDED" => return Ok(state),
                        "FAILED" | "CANCELED" => return Err(format!("gen_failed: {}", state.get("task_error").map(Value::to_string).unwrap_or_default().chars().take(300).collect::<String>())),
                        _ => {}
                    }
                }
            };
            let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
            let preview = str_at(&json_of(&raw)?, &["result"]).ok_or(ERR_EMPTY)?.to_string();
            if !valid_model(&preview) {
                return Err(ERR_EMPTY.into());
            }
            mark(Charged::Accepted);
            poll(preview.clone()).await?;
            let refine = json!({ "mode": "refine", "preview_task_id": preview });
            let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&refine)).await?;
            let refined = str_at(&json_of(&raw)?, &["result"]).ok_or(ERR_EMPTY)?.to_string();
            if !valid_model(&refined) {
                return Err(ERR_EMPTY.into());
            }
            let done = poll(refined).await?;
            let url = str_at(&done, &["model_urls", "glb"]).ok_or(ERR_EMPTY)?.to_string();
            let (b, ct) = download(url).await?;
            (b, ct, None, None)
        }
        "openai-image" | "google-image" => {
            // 元にする画像（4枚まで。PNG・JPEG・WebP だけ）
            let options = request.image.clone().unwrap_or_default();
            let mut refs = Vec::new();
            for id in options.references.iter().take(MAX_REFERENCES) {
                let bytes = read_image(id)?;
                let (_, mime) = crate::tripo::image_kind(&bytes).ok_or(crate::tripo::ERR_BAD_IMAGE)?;
                if bytes.len() > crate::tripo::MAX_UPLOAD {
                    return Err(crate::workspace::ERR_TOO_LARGE.into());
                }
                refs.push((mime.to_string(), base64::engine::general_purpose::STANDARD.encode(&bytes)));
            }
            let (path, body) = image_request(request, &refs);
            let (_, raw, _) = send(client, Method::POST, &format!("{base}{path}"), keyed(), Some(&body)).await?;
            let json = json_of(&raw)?;
            if svc.id == "openai-image" {
                let cost = openai_image_cost(&json, options.rates);
                match read_image_data(&json) {
                    (Some(b), _) => (b, String::new(), cost, None),
                    _ => return Err(ERR_EMPTY.into()),
                }
            } else {
                let (b, mime, cost) = read_google_image(&json, options.rates)?;
                (b, mime, cost, None)
            }
        }
        _ => return Err(ERR_SERVICE.into()),
    };
    if bytes.is_empty() {
        return Err(ERR_EMPTY.into());
    }
    Ok(Produced { bytes, claimed, cost_usd: cost, text })
}

const ERR_TOKEN_TIMEOUT: &str = ERR_TIMEOUT;

#[cfg(test)]
mod tests {
    use super::*;

    fn req(service: &str, model: &str) -> GenRequest {
        GenRequest {
            request_id: "r1".into(),
            conv_id: "c1".into(),
            service: service.into(),
            model: model.into(),
            prompt: "明るい曲".into(),
            seconds: Some(20),
            shape: None,
            name: "bgm.mp3".into(),
            tripo: None,
            image: None,
        }
    }

    #[test]
    fn requests_have_the_documented_shapes() {
        let (path, body) = build(&req("google-lyria", "lyria-3-clip-preview")).unwrap();
        assert_eq!(path, "/v1beta/interactions");
        assert_eq!(body["store"], false);
        let (path, body) = build(&req("elevenlabs-music", "music_v1")).unwrap();
        assert!(path.starts_with("/v1/music"));
        assert_eq!(body["music_length_ms"], 20000);
        let (path, body) = build(&req("bfl", "flux-2-pro")).unwrap();
        assert_eq!(path, "/v1/flux-2-pro");
        assert_eq!(body["width"], 1024);
        let (_, body) = build(&req("bfl", "flux-3-image")).unwrap();
        assert_eq!(body["aspect_ratio"], "1:1");
        let (_, body) = build(&req("xai-video", "grok-imagine-video-1.5")).unwrap();
        assert_eq!(body["duration"], 15);
        let (path, body) = build(&req("meshy", "meshy-6")).unwrap();
        assert_eq!(path, "/openapi/v2/text-to-3d");
        assert_eq!(body["mode"], "preview");
        assert_eq!(build(&req("tripo", "v3.1-20260211")).unwrap().0, "/v3/generation/text-to-model");
    }

    #[test]
    fn worker_image_requests_follow_the_documented_shapes() {
        let mut r = req("google-image", "gemini-nano-banana-2.1");
        r.image = Some(ImageOptions { size: Some("16:9".into()), quality: Some("1K".into()), references: vec![], rates: None });
        let (path, body) = image_request(&r, &[]);
        assert_eq!(path, "/v1beta/interactions");
        assert_eq!(body["input"], "明るい曲");
        assert_eq!(body["response_format"], json!({ "type": "image", "aspect_ratio": "16:9", "image_size": "1K" }));
        assert_eq!(body["store"], false);
        let (_, body) = image_request(&r, &[("image/png".into(), "AAA".into())]);
        assert_eq!(body["input"][1], json!({ "type": "image", "mime_type": "image/png", "data": "AAA" }));
        let mut o = req("openai-image", "gpt-image-2");
        o.image = Some(ImageOptions { size: Some("1024x1024".into()), quality: Some("low".into()), references: vec![], rates: None });
        assert_eq!(image_request(&o, &[]).0, "/v1/images/generations");
        let (path, body) = image_request(&o, &[("image/png".into(), "AAA".into())]);
        assert_eq!(path, "/v1/images/edits");
        assert_eq!(body["images"][0]["image_url"], "data:image/png;base64,AAA");
        // 形の違う値は、送らない
        o.image = Some(ImageOptions { size: Some("../x".into()), ..ImageOptions::default() });
        assert!(image_request(&o, &[]).1.get("size").is_none());
    }

    #[test]
    fn google_images_take_the_last_picture_and_count_the_cost() {
        let png = base64::engine::general_purpose::STANDARD.encode([0x89u8, b'P', b'N', b'G']);
        let body = json!({ "steps": [{ "content": [{ "type": "image", "data": "AAAA" }, { "type": "text", "text": "done" }, { "type": "image", "data": png, "mime_type": "image/png" }] }], "usage": { "total_input_tokens": 1000, "total_output_tokens": 1000 } });
        let rates = ImageRates { text_in: 0.5, image_in: 0.5, image_out: 30.0, text_out: 0.0 };
        let (bytes, mime, cost) = read_google_image(&body, Some(rates)).unwrap();
        assert_eq!((bytes.len(), mime.as_str()), (4, "image/png"));
        assert!((cost.unwrap() - 0.0305).abs() < 1e-9);
        // 0.6.10（E2）：考えたぶんと文字の出力は、文字の出力の単価（Nano Banana 2.1 の公式の値段：入力 1.5・文字の出力 7.5・画像の出力 30）
        let nb = ImageRates { text_in: 1.5, image_in: 1.5, image_out: 30.0, text_out: 7.5 };
        let usage = json!({ "total_input_tokens": 400, "total_output_tokens": 1150, "total_thought_tokens": 1300, "output_tokens_by_modality": [{ "modality": "image", "tokens": 1120 }, { "modality": "text", "tokens": 30 }] });
        let split = google_image_cost(&usage, nb).unwrap();
        assert!((split - (400.0 * 1.5 + 1120.0 * 30.0 + 1330.0 * 7.5) / 1e6).abs() < 1e-12, "{split}");
        // 種類ごとの数が無ければ、出力は画像の単価（考えたぶんは、文字の単価）
        let plain = google_image_cost(&json!({ "total_input_tokens": 400, "total_output_tokens": 1120, "total_thought_tokens": 1300 }), nb).unwrap();
        assert!((plain - (400.0 * 1.5 + 1120.0 * 30.0 + 1300.0 * 7.5) / 1e6).abs() < 1e-12);
        // 文字の単価が分からない（カタログに無い）なら、前と同じ、画像の単価で数える
        let old = google_image_cost(&json!({ "total_input_tokens": 400, "total_output_tokens": 1120, "total_thought_tokens": 1300 }), ImageRates { text_out: 0.0, ..nb }).unwrap();
        assert!((old - (400.0 * 1.5 + 2420.0 * 30.0) / 1e6).abs() < 1e-12);
        assert_eq!(google_image_cost(&json!({}), nb), None);
        let refused = read_google_image(&json!({ "steps": [{ "content": [{ "type": "text", "text": "I can't draw that." }] }] }), None).unwrap_err();
        assert!(refused.starts_with(ERR_REFUSED));
        let openai = json!({ "usage": { "input_tokens": 100, "output_tokens": 1000, "input_tokens_details": { "text_tokens": 100, "image_tokens": 0 } } });
        assert!((openai_image_cost(&openai, Some(rates)).unwrap() - 0.03005).abs() < 1e-9);
    }

    #[test]
    fn unknown_services_and_odd_model_names_are_refused() {
        assert_eq!(build(&req("nowhere", "x")).unwrap_err(), ERR_SERVICE);
        assert_eq!(build(&req("bfl", "../v1/credits")).unwrap_err(), ERR_MODEL);
        assert_eq!(build(&req("bfl", "a/b")).unwrap_err(), ERR_MODEL);
    }

    #[test]
    fn results_are_fetched_only_from_the_services_own_hosts() {
        assert!(allowed_download("https://delivery-eu1.bfl.ai/x/sample.jpg?sig=1", &["bfl.ai"]));
        assert!(allowed_download("https://assets.meshy.ai/a/model.glb", &["meshy.ai"]));
        assert!(!allowed_download("http://assets.meshy.ai/a.glb", &["meshy.ai"]));
        assert!(!allowed_download("https://assets.meshy.ai:8443/a.glb", &["meshy.ai"]));
        assert!(!allowed_download("https://evil-meshy.ai/a.glb", &["meshy.ai"]));
        assert!(!allowed_download("https://meshy.ai.evil.com/a.glb", &["meshy.ai"]));
        assert!(!allowed_download("https://127.0.0.1/a.glb", &["meshy.ai"]));
    }

    #[test]
    fn lyria_audio_and_lyrics_are_read_from_the_steps() {
        let audio = base64::engine::general_purpose::STANDARD.encode(b"ID3fake");
        let body = json!({ "steps": [{ "type": "model_output", "content": [{ "type": "text", "text": "[Verse]" }, { "type": "audio", "data": audio }] }] });
        let (bytes, text) = read_lyria(&body).unwrap();
        assert_eq!(bytes, b"ID3fake");
        assert_eq!(text.as_deref(), Some("[Verse]"));
        assert!(read_lyria(&json!({ "steps": [] })).unwrap_err().starts_with(ERR_EMPTY));
    }

    #[test]
    fn refusals_are_marked_and_keys_are_blanked() {
        assert!(failure(400, "blocked by safety filters").starts_with(ERR_REFUSED));
        assert!(failure(500, "oops").starts_with("gen_failed"));
    }

    #[test]
    fn saved_files_are_typed_by_their_contents() {
        use crate::workspace::media_mime;
        assert_eq!(media_mime(b"ID3\x04rest", "").unwrap(), "audio/mpeg");
        assert_eq!(media_mime(b"glTF\x02\0\0\0rest", "").unwrap(), "model/gltf-binary");
        assert_eq!(media_mime(b"\0\0\0\x18ftypmp42rest", "video/mp4").unwrap(), "video/mp4");
        assert_eq!(media_mime(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>", "").unwrap(), "image/svg+xml");
        assert!(media_mime(b"MZ\x90\0 not media", "audio/mpeg").is_err());
        assert!(media_mime(b"<html><script>", "image/svg+xml").is_err());
        let dir = crate::testdir::TestDir::new("gen", "store");
        let meta = crate::workspace::store_media(dir.path(), "c1", "bgm.mp3", b"ID3\x04rest", "audio/mpeg").unwrap();
        assert_eq!((meta.kind.as_str(), meta.mime.as_str()), ("media", "audio/mpeg"));
        assert!(crate::workspace::image_attachment_path(dir.path(), "c1", &meta.id).is_ok());
    }

    /// 届いた頼み：(方法, 場所, キーが付いていたか, 本文)
    type Seen = Vec<(String, String, bool, Vec<u8>)>;

    /// 手元の偽の Tripo：決まった順の（場所, 返事）を返し、届いた頼みを控える。返事は、根元の URL から作る
    async fn fake_tripo(make: impl FnOnce(&str) -> Vec<(&'static str, Vec<u8>)> + Send + 'static) -> (String, tokio::task::JoinHandle<Seen>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let replies = make(&base);
        let handle = tokio::spawn(async move {
            let mut seen = Vec::new();
            for (expect, body) in replies {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 8192];
                let head_end = loop {
                    let n = socket.read(&mut chunk).await.unwrap();
                    assert!(n > 0, "closed before the headers");
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let lower = head.to_ascii_lowercase();
                let length = lower.lines().find_map(|l| l.strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())).unwrap_or(0);
                while buf.len() < head_end + length {
                    let n = socket.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let mut words = head.split_whitespace();
                let method = words.next().unwrap_or_default().to_string();
                let path = words.next().unwrap_or_default().to_string();
                let keyed = lower.contains("authorization: bearer test-key");
                seen.push((method, path.clone(), keyed, buf[head_end..].to_vec()));
                let ok = path == expect;
                let status = if ok { "200 OK" } else { "404 Not Found" };
                let body = if ok { body } else { format!("unexpected {path}, wanted {expect}").into_bytes() };
                let reply = format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                socket.write_all(reply.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
                if !ok {
                    break;
                }
            }
            seen
        });
        (base, handle)
    }

    fn task(status: &str, credits: f64, output: Value) -> Vec<u8> {
        json!({ "code": 0, "data": { "status": status, "credits_consumed": credits, "output": output } }).to_string().into_bytes()
    }

    fn started(id: &str) -> Vec<u8> {
        json!({ "code": 0, "data": { "task_id": id } }).to_string().into_bytes()
    }

    #[tokio::test]
    async fn tripo_uploads_an_image_then_chains_rig_check_and_rig_and_counts_credits() {
        let dir = crate::testdir::TestDir::new("gen", "tripo-chain");
        let png = b"\x89PNG\r\n\x1a\nfake-picture".to_vec();
        let image = crate::workspace::store_media(dir.path(), "c1", "ref.png", &png, "image/png").unwrap();
        let glb = b"glTF\x02\0\0\0fake-model".to_vec();
        let served = glb.clone();
        let (base, server) = fake_tripo(move |base| {
            vec![
                ("/v3/files", json!({ "code": 0, "data": { "file_token": "file_abc" } }).to_string().into_bytes()),
                ("/v3/generation/image-to-model", started("t1")),
                ("/v3/tasks/t1", task("running", 0.0, json!({}))),
                ("/v3/tasks/t1", task("success", 50.0, json!({ "model_url": format!("{base}/m1.glb") }))),
                ("/v3/animations/rig-check", started("t2")),
                ("/v3/tasks/t2", task("success", 0.0, json!({ "riggable": true, "rig_type": "biped" }))),
                ("/v3/animations/rig", started("t3")),
                ("/v3/tasks/t3", task("success", 25.0, json!({ "model_url": format!("{base}/m3.glb") }))),
                ("/m3.glb", served),
            ]
        })
        .await;
        let mut request = req("tripo", "P1-20260311");
        request.name = "obj1.glb".into();
        request.tripo = Some(serde_json::from_value(json!({ "image": image.id, "faceLimit": 3000, "texture": "standard", "rig": true })).unwrap());
        let client = reqwest::Client::new();
        let cancel = tokio_util::sync::CancellationToken::new();
        let prefix = format!("{base}/");
        let outcome = generate_at(&client, dir.path(), &Secret::new("test-key"), &request, &cancel, &base, &|url| url.starts_with(&prefix), Duration::from_millis(5)).await.unwrap();
        let seen = server.await.unwrap();
        assert_eq!(outcome.attachment.mime, "model/gltf-binary");
        assert_eq!(outcome.cost_usd, Some(0.75));
        // 画像は multipart で上げ、作るときは file_token を input に入れる
        let upload = String::from_utf8_lossy(&seen[0].3).to_string();
        assert!(upload.contains("name=\"file\"; filename=\"image.png\"") && upload.contains("fake-picture"), "{upload}");
        let made: Value = serde_json::from_slice(&seen[1].3).unwrap();
        assert_eq!(made, json!({ "input": "file_abc", "model": "P1-20260311", "face_limit": 3000, "texture": true, "texture_quality": "standard" }));
        let rig: Value = serde_json::from_slice(&seen[6].3).unwrap();
        assert_eq!(rig, json!({ "input": "t1", "model": "v3.0-20260909", "rig_type": "biped", "out_format": "glb" }));
        // キーは Tripo にだけ付け、結果を取りに行くところには付けない
        assert!(seen[..8].iter().all(|s| s.2));
        assert!(!seen[8].2);
        assert_eq!(std::fs::read(crate::workspace::image_attachment_path(dir.path(), "c1", &outcome.attachment.id).unwrap()).unwrap(), glb);
    }

    /// 0.6.9（B・E）：作業者の「Gemini で絵 → Tripo で 3D」。作業用のコピーの向きごとの絵（JPEG）を上げて、向きごとから作る。
    /// Tripo のキーが無いので、偽の Tripo で確かめる（本物の Gemini で作った正面と後ろの絵と同じ形の JPEG）
    #[tokio::test]
    async fn worker_views_from_the_working_copy_go_to_tripo_multiview() {
        let front = b"\xFF\xD8\xFF\xE0front-view".to_vec();
        let back = b"\xFF\xD8\xFF\xE0back-view".to_vec();
        let glb = b"glTF\x02\0\0\0chest".to_vec();
        let served = glb.clone();
        let (base, server) = fake_tripo(move |base| {
            vec![
                ("/v3/files", json!({ "code": 0, "data": { "file_token": "tok_front" } }).to_string().into_bytes()),
                ("/v3/files", json!({ "code": 0, "data": { "file_token": "tok_back" } }).to_string().into_bytes()),
                ("/v3/generation/multiview-to-model", started("t1")),
                ("/v3/tasks/t1", task("success", 30.0, json!({ "model_url": format!("{base}/chest.glb") }))),
                ("/chest.glb", served),
            ]
        })
        .await;
        let mut request = req("tripo", "v3.1-20260211");
        request.name = "chest".into();
        request.tripo = Some(serde_json::from_value(json!({ "views": { "front": "assets/chest-front.jpg", "back": "assets/chest-back.jpg" }, "texture": "none" })).unwrap());
        let (f, k) = (front.clone(), back.clone());
        let read = move |path: &str| -> Result<Vec<u8>, String> {
            match path {
                "assets/chest-front.jpg" => Ok(f.clone()),
                "assets/chest-back.jpg" => Ok(k.clone()),
                _ => Err("not_found".into()),
            }
        };
        let client = reqwest::Client::new();
        let cancel = tokio_util::sync::CancellationToken::new();
        let prefix = format!("{base}/");
        let made = produce_at(&client, &Secret::new("test-key"), &request, &cancel, &base, &|url| url.starts_with(&prefix), Duration::from_millis(5), &read).await.unwrap();
        let seen = server.await.unwrap();
        assert_eq!(made.bytes, glb);
        assert_eq!(made.cost_usd, Some(0.3));
        let upload = String::from_utf8_lossy(&seen[0].3).to_string();
        assert!(upload.contains("front-view") && upload.contains("image/jpeg"), "{upload}");
        let body: Value = serde_json::from_slice(&seen[2].3).unwrap();
        assert_eq!(body["model"], "v3.1-20260211");
        assert_eq!(body["inputs"][0]["front"], "tok_front");
        assert_eq!(body["inputs"][1]["back"], "tok_back");
        assert!(seen[..4].iter().all(|s| s.2));
        assert!(!seen[4].2);
    }

    #[test]
    fn charged_mark_reads_the_amount_or_the_estimate() {
        assert_eq!(charged_of("gen_failed: x [gen_charged=0.25]"), Some(Some(0.25)));
        assert_eq!(charged_of("gen_timeout [gen_charged=estimate]"), Some(None));
        assert_eq!(charged_of("gen_failed: x"), None);
        assert_eq!(charged_of("gen_failed [gen_charged=-1]"), None);
        assert_eq!(charged_of("gen_failed [gen_charged=abc]"), None);
        // 会社の文の中の印は、付け直す前に無効にする
        assert_eq!(charged_of(&"gen_failed: {\"m\":\"[gen_charged=9]\"}".replace(CHARGED_TAG, "[gen-charged=")), None);
    }

    #[tokio::test]
    async fn tripo_stops_when_the_model_cannot_be_rigged() {
        let dir = crate::testdir::TestDir::new("gen", "tripo-norig");
        let (base, server) = fake_tripo(|base| {
            vec![
                ("/v3/generation/text-to-model", started("t1")),
                ("/v3/tasks/t1", task("success", 40.0, json!({ "model_url": format!("{base}/m1.glb") }))),
                ("/v3/mesh/segment", started("t2")),
                ("/v3/tasks/t2", task("success", 40.0, json!({ "model_url": format!("{base}/m2.glb") }))),
                ("/v3/animations/rig-check", started("t3")),
                ("/v3/tasks/t3", task("success", 0.0, json!({ "riggable": false }))),
            ]
        })
        .await;
        let mut request = req("tripo", "P1-20260311");
        request.tripo = Some(serde_json::from_value(json!({ "segment": true, "rig": true, "animations": ["preset:idle"] })).unwrap());
        let client = reqwest::Client::new();
        let cancel = tokio_util::sync::CancellationToken::new();
        let err = generate_at(&client, dir.path(), &Secret::new("test-key"), &request, &cancel, &base, &|_| true, Duration::from_millis(5)).await.unwrap_err();
        assert!(err.starts_with(crate::tripo::ERR_NOT_RIGGABLE), "{err}");
        // 0.6.52：ここまでに使った 80 クレジット（0.8 ドル）は、失敗でもかかっている。印で知らせる
        assert_eq!(charged_of(&err), Some(Some(0.8)), "{err}");
        let seen = server.await.unwrap();
        // 部品に分けたあとのモデル（t2）を、確かめに回す
        assert_eq!(serde_json::from_slice::<Value>(&seen[4].3).unwrap(), json!({ "input": "t2" }));
        // 送る前に断る：おかしな選び方は、どこにも送らない
        request.tripo = Some(serde_json::from_value(json!({ "views": { "back": "x" } })).unwrap());
        assert!(build(&request).unwrap_err().starts_with(crate::tripo::ERR_BAD_OPTION));
    }

    #[tokio::test]
    async fn tripo_p2_quad_keeps_fbx_through_the_rig_and_stores_it_as_fbx() {
        let dir = crate::testdir::TestDir::new("gen", "tripo-p2-quad");
        let fbx = b"Kaydara FBX Binary  \0\x1a\0fake-quad-model".to_vec();
        let served = fbx.clone();
        let (base, server) = fake_tripo(move |base| {
            vec![
                ("/v3/generation/text-to-model", started("t1")),
                ("/v3/tasks/t1", task("success", 115.0, json!({ "model_url": format!("{base}/m1.fbx") }))),
                ("/v3/animations/rig-check", started("t2")),
                ("/v3/tasks/t2", task("success", 0.0, json!({ "riggable": true, "rig_type": "biped" }))),
                ("/v3/animations/rig", started("t3")),
                ("/v3/tasks/t3", task("success", 25.0, json!({ "model_url": format!("{base}/m3.fbx") }))),
                ("/m3.fbx", served),
            ]
        })
        .await;
        let mut request = req("tripo", "P2-20260801");
        request.name = "obj1.fbx".into();
        request.tripo = Some(serde_json::from_value(json!({ "quad": true, "faceLimit": 30000, "rig": true })).unwrap());
        let client = reqwest::Client::new();
        let cancel = tokio_util::sync::CancellationToken::new();
        let prefix = format!("{base}/");
        let outcome = generate_at(&client, dir.path(), &Secret::new("test-key"), &request, &cancel, &base, &|url| url.starts_with(&prefix), Duration::from_millis(5)).await.unwrap();
        let seen = server.await.unwrap();
        assert_eq!(outcome.attachment.mime, "model/x-fbx");
        assert_eq!(outcome.cost_usd, Some(1.4));
        let made: Value = serde_json::from_slice(&seen[0].3).unwrap();
        assert_eq!(made, json!({ "prompt": request.prompt, "model": "P2-20260801", "quad": true, "face_limit": 25000 }));
        let rig: Value = serde_json::from_slice(&seen[4].3).unwrap();
        assert_eq!(rig["out_format"], "fbx");
        assert_eq!(std::fs::read(crate::workspace::image_attachment_path(dir.path(), "c1", &outcome.attachment.id).unwrap()).unwrap(), fbx);
        // 四角い面は、P2 だけ。P1 には送らない
        let mut p1 = req("tripo", "P1-20260311");
        p1.tripo = Some(serde_json::from_value(json!({ "quad": true })).unwrap());
        assert!(build(&p1).unwrap_err().starts_with(crate::tripo::ERR_BAD_OPTION));
    }

    #[test]
    fn every_service_has_a_key_provider_known_to_the_relay() {
        for s in SERVICES {
            assert!(crate::relay::is_known_provider(s.key_provider), "{}", s.id);
        }
    }
}
