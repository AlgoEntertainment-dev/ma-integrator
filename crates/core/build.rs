//! アプリの名前と識別子を、1か所の設定（リポジトリの直下の app.config.json）から読んで、コードに渡す。
fn main() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../app.config.json");
    println!("cargo:rerun-if-changed={path}");
    let text = std::fs::read_to_string(path).expect("app.config.json を読めませんでした");
    let json: serde_json::Value = serde_json::from_str(&text).expect("app.config.json の形が正しくありません");
    for (key, name) in [
        ("displayName", "MAIC_DISPLAY_NAME"),
        ("productName", "MAIC_PRODUCT_NAME"),
        ("slug", "MAIC_SLUG"),
        ("identifier", "MAIC_IDENTIFIER"),
        ("serverName", "MAIC_SERVER_NAME"),
        ("gitAuthorName", "MAIC_GIT_AUTHOR_NAME"),
        ("gitAuthorEmail", "MAIC_GIT_AUTHOR_EMAIL"),
    ] {
        let value = json.get(key).and_then(|v| v.as_str()).unwrap_or_else(|| panic!("app.config.json に {key} がありません"));
        println!("cargo:rustc-env={name}={value}");
    }
    // 運営の中継の宛先。決まっていなければ、空のまま（中継を通す機能は、使えない）
    let relay = json.get("relayUrl").and_then(|v| v.as_str()).unwrap_or_default();
    println!("cargo:rustc-env=MAIC_RELAY_URL={relay}");
}
