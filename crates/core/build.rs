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
    // 運営のサーバーの宛先（中継・ライセンス）と、ライセンスの札を確かめる公開鍵。決まっていなければ、空のまま（その機能は、使えない）
    for (key, name) in [("relayUrl", "MAIC_RELAY_URL"), ("licenseUrl", "MAIC_LICENSE_URL")] {
        let value = json.get(key).and_then(|v| v.as_str()).unwrap_or_default();
        println!("cargo:rustc-env={name}={value}");
    }
    let keys = json.get("licenseKeys").map(|v| v.to_string()).unwrap_or_else(|| "[]".into());
    println!("cargo:rustc-env=MAIC_LICENSE_KEYS={keys}");
    let enforced = json.get("licenseEnforced").and_then(|v| v.as_bool()).unwrap_or(false);
    println!("cargo:rustc-env=MAIC_LICENSE_ENFORCED={enforced}");
    // 新しい機能（MCP・記憶・文書と表・画像）の、要るプラン。書いていなければ、無料
    for (key, name) in [("mcp", "MAIC_PLAN_MCP"), ("memory", "MAIC_PLAN_MEMORY"), ("docs", "MAIC_PLAN_DOCS"), ("images", "MAIC_PLAN_IMAGES")] {
        let value = json.get("featurePlans").and_then(|p| p.get(key)).and_then(|v| v.as_str()).unwrap_or("free");
        assert!(matches!(value, "free" | "dev" | "team"), "app.config.json の featurePlans.{key} は、free・dev・team のどれかにしてください");
        println!("cargo:rustc-env={name}={value}");
    }
}
