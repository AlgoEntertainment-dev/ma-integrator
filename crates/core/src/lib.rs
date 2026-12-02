//! 安全にかかわる共通の部品。デスクトップ版（Tauri）とサーバー版の両方が、同じものを使う。
//!
//! - `relay`：各社APIへの薄い中継（キーを付けて、決まった宛先にだけ転送する）
//! - `keys` / `secret`：APIキーの置き場所と、ログに出さないための包み
//! - `agents` / `proctree` / `os`：登録したコーディングエージェントを、作業用のコピーで動かす・止める・隔離する
//! - `workspace`：添付と、会話ごとの作業場所
//! - `wsl`：Windows で、Claude Code を WSL2 の中（Linux の囲いの中）で動かす
//! - `mcp`：外のサービスとつなぐ（MCP のクライアント。手元のサーバーと、ネットの向こうのサーバー）
//! - `license`：ライセンスの札を、手元で確かめて、プランごとに使える機能を決める
//! - `storage`：会話と設定の保存
//! - `team`：チームで動かすエンジンの、メンバー・権限・予算・記録（足すだけ）
//! - `host`：エンジン（TypeScript）が Rust に頼むことの窓口（デスクトップ版もサーバー版も、同じ関数を呼ぶ）
//! - `providers`：接続先の定義

pub mod agent_guard;
pub mod agents;
/// 0.6.0（B）：AI も使える内蔵ブラウザ（決まりと、タブの持ち主の管理）
pub mod browser;
#[cfg(test)]
mod browser_tests;
pub mod checkpoint;
pub mod control;
pub mod custom_providers;
/// 0.6.7（C）：データの大きさの内訳と、古い実行の記録を消す
pub mod datasize;
/// 0.6.4（C）：エンジン（Blender・Godot）のエディターを、作業用のコピーで開く・閉じる
pub mod engine;
pub mod envpolicy;
pub mod gen;
pub mod host;
pub mod imgconv;
pub mod keys;
pub mod large;
#[cfg(test)]
mod large_tests;
pub mod license;
pub mod mcp;
pub mod migrate;
pub mod notices;
pub mod open_file;
pub mod open_in;
pub mod os;
pub mod play;
pub mod ports;
/// 0.6.0（D）：実行の成果を、1つの PR にする（送るのは、人が押したときだけ）
pub mod pr;
#[cfg(test)]
mod pr_tests;
pub mod proctree;
pub mod project_config;
pub mod providers;
pub mod relay;
pub mod remote_ops;
pub mod secret;
pub mod ssh;
pub mod storage;
pub mod team;
pub mod terminal;
#[doc(hidden)]
pub mod testdir;
pub mod tripo;
pub mod workspace;
pub mod wsconfig;
pub mod wsecrets;
pub mod wsl;

/// アプリの名前と識別子（app.config.json から）
pub mod app {
    /// 画面に出す名前
    pub const DISPLAY_NAME: &str = env!("MAIC_DISPLAY_NAME");
    /// ファイル名などに使う、英数字の名前
    pub const PRODUCT_NAME: &str = env!("MAIC_PRODUCT_NAME");
    /// 小文字の短い名前（通信の名乗り、一時フォルダの名前）
    pub const SLUG: &str = env!("MAIC_SLUG");
    /// アプリの識別子（キーの保存先の名前にも使う）
    pub const IDENTIFIER: &str = env!("MAIC_IDENTIFIER");
    /// サーバー版の実行ファイルの名前
    pub const SERVER_NAME: &str = env!("MAIC_SERVER_NAME");
    pub const GIT_AUTHOR_NAME: &str = env!("MAIC_GIT_AUTHOR_NAME");
    pub const GIT_AUTHOR_EMAIL: &str = env!("MAIC_GIT_AUTHOR_EMAIL");
    pub const VERSION: &str = env!("CARGO_PKG_VERSION");
    /// 運営の中継の宛先（決まっていなければ、空。そのあいだ、中継を通す機能は使えない）
    pub const RELAY_URL: &str = env!("MAIC_RELAY_URL");
    /// 運営のライセンスのサーバーの宛先（決まっていなければ、空）
    pub const LICENSE_URL: &str = env!("MAIC_LICENSE_URL");
    /// ライセンスの札を確かめる公開鍵の一覧（JSON。[{"kid":"...","key":"..."}]）
    pub const LICENSE_KEYS: &str = env!("MAIC_LICENSE_KEYS");
    /// ライセンスで、機能を出し分けるか（false のあいだは、全部の機能が使える）
    pub const LICENSE_ENFORCED: &str = env!("MAIC_LICENSE_ENFORCED");

    /// 中継の宛先。開発用のビルドでは、環境変数 MAIC_RELAY_URL で、手元の中継に向けられる
    pub fn relay_url() -> Option<String> {
        let from_env = if cfg!(debug_assertions) { std::env::var("MAIC_RELAY_URL").ok() } else { None };
        from_env.or_else(|| Some(RELAY_URL.to_string())).filter(|url| !url.trim().is_empty())
    }
}
