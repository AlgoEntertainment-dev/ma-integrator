//! サーバー版の設定ファイル（TOML）。書き方は `docs/setup/server.md` と、`crates/server/server.example.toml`。
//!
//! 決まり：
//! - API キーは、設定ファイルには書かない。環境変数か、秘密情報のフォルダから読む
//! - 入口（直接つなぐ宛先）は、既定では、このマシンの中からだけ（127.0.0.1）。外から受け付けるのは、`public = true` を、はっきり書いたときだけ
//! - 作業場所と、そこでの決まり（使ってよいコマンド・ネットワーク・同意）、使うエージェントは、ここで決める。つないでくる画面からは、変えられない

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use maic_core::agents::{AgentKind, WorkspaceCommands};
use serde::Deserialize;

pub const ERR_CONFIG: &str = "config_invalid";

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// 画面に出す、このサーバーの名前
    #[serde(default = "default_name")]
    pub name: String,
    /// データ（会話・設定・作業用のコピー・端末の一覧・鍵）の置き場所
    pub data_dir: PathBuf,
    #[serde(default)]
    pub listen: Option<Listen>,
    #[serde(default)]
    pub relay: Option<Relay>,
    #[serde(default)]
    pub keys: Keys,
    #[serde(default)]
    pub agents: Agents,
    #[serde(default, rename = "workspace")]
    pub workspaces: Vec<Workspace>,
    /// チームで使う（メンバーと権限を使う）。既定は、1人で使う
    #[serde(default)]
    pub team: bool,
    /// 前の版のライセンスの番号。0.6.53 から使わない（ライセンスの仕組みを外した）。前の設定ファイルを読めるように、受け取るだけ
    #[serde(default)]
    #[allow(dead_code)]
    pub license_key: Option<String>,
}

fn default_name() -> String {
    maic_core::app::DISPLAY_NAME.to_string()
}

/// 直接つなぐ入口（社内ネットワーク・VPN）
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Listen {
    /// 待ち受けるアドレス。既定は、このマシンの中からだけ
    #[serde(default = "default_address")]
    pub address: SocketAddr,
    /// このマシンの外からも、受け付ける。127.0.0.1 以外で待ち受けるときは、これを true にすること
    #[serde(default)]
    pub public: bool,
    /// 端末に知らせる宛先（組み合わせのコードに入れる。例：ws://10.0.0.5:8787）
    #[serde(default)]
    pub advertise: Vec<String>,
}

fn default_address() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], 8787))
}

/// 運営の中継を通す
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Relay {
    pub url: String,
}

/// API キーの読み方
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Keys {
    /// "env"＝環境変数（MAIC_KEY_OPENAI など）／"dir"＝秘密情報のフォルダ（接続先の名前のファイル）
    #[serde(default = "default_key_source")]
    pub source: String,
    #[serde(default)]
    pub dir: Option<PathBuf>,
}

fn default_key_source() -> String {
    "env".into()
}

impl Default for Keys {
    fn default() -> Self {
        Keys { source: default_key_source(), dir: None }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Agents {
    /// 使うエージェント。このサーバーで見つかったものだけが、登録される
    #[serde(default, rename = "use")]
    pub kinds: Vec<AgentKind>,
    /// Claude Code・Codex CLI も、API キー（このサーバーの環境変数 ANTHROPIC_API_KEY・CODEX_API_KEY）で動かす。
    /// 既定は false（そのツールで、自分でログインした契約で動く）。比較検証のように、費用を正しく出したいときに使う。
    /// Google のツール（Antigravity CLI・Gemini CLI）は、この設定に関係なく、いつも API キーでだけ動かす
    #[serde(default)]
    pub api_keys: bool,
    /// エージェントの中の下請け（サブエージェント）を、使わせるか。書かなければ、そのツールの既定のまま。
    /// false にすると、止め方が分かっているツール（Claude Code・Codex CLI）で、下請けを止める。
    /// 比較検証で、どの組み合わせも同じ条件にするために使う
    #[serde(default)]
    pub subagents: Option<bool>,
}

/// 作業場所（git のリポジトリ）と、そこでの決まり
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Workspace {
    /// 画面に出す名前（つないでくる画面は、この名前で選ぶ。場所は、選べない）
    pub name: String,
    pub path: PathBuf,
    #[serde(default)]
    pub setup: Option<String>,
    #[serde(default)]
    pub test: Option<String>,
    #[serde(default)]
    pub allowed: Vec<String>,
    #[serde(default)]
    pub network: bool,
    /// 隔離できないエージェントを、この作業場所で動かすことへの同意（管理者が、ここに書く）
    #[serde(default)]
    pub consent: Vec<AgentKind>,
    /// 0.6.0：作業場所の設定と、サーバーの PC の利用者の MCP を、作業者に読ませる（既定は切る）
    #[serde(default)]
    pub project_config: bool,
}

impl Workspace {
    pub fn commands(&self) -> Result<WorkspaceCommands, String> {
        WorkspaceCommands {
            setup: self.setup.clone(),
            test: self.test.clone(),
            allowed: self.allowed.clone(),
            network: self.network,
            net_policy: None,
            consent: self.consent.clone(),
            wsl: None,
            play: false,
            // 作業場所の秘密は、デスクトップ版だけ（値を、OS の安全な保存領域に置くため）
            secrets: Vec::new(),
            // 0.6.0：サーバーでは、作業場所の設定と、サーバーの PC の利用者の MCP は、管理者が書いたときだけ読ませる（既定は切る）
            project_config: Some(self.project_config),
            // 0.6.17：写すファイル・片づけの台本・共有の設定（.multiaichat）は、デスクトップ版だけ（共有の設定は、画面で人が確かめるため）
            copy: Vec::new(),
            cleanup: None,
            shared_ok: None,
        }
        .checked()
    }
}

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 60 && !name.chars().any(|c| c.is_control())
}

impl Config {
    pub fn parse(text: &str) -> Result<Config, String> {
        let config: Config = toml::from_str(text).map_err(|e| format!("{ERR_CONFIG}: {}", e.message()))?;
        config.check()?;
        Ok(config)
    }

    pub fn load(path: &Path) -> Result<Config, String> {
        let text = std::fs::read_to_string(path).map_err(|_| format!("{ERR_CONFIG}: 設定ファイルを読めません（{}）", path.display()))?;
        Config::parse(&text)
    }

    fn check(&self) -> Result<(), String> {
        let fail = |what: &str| Err(format!("{ERR_CONFIG}: {what}"));
        if !valid_name(&self.name) {
            return fail("name が空か、長すぎます");
        }
        if let Some(listen) = &self.listen {
            // 外から受け付けるのは、はっきり選んだときだけ
            if !listen.address.ip().is_loopback() && !listen.public {
                return fail("listen.address が、このマシンの外から届くアドレスです。外から受け付けるなら、listen.public = true を書いてください");
            }
            if listen.advertise.iter().any(|a| !(a.starts_with("ws://") || a.starts_with("wss://"))) {
                return fail("listen.advertise は、ws:// か wss:// で始まる宛先にしてください");
            }
        }
        if let Some(relay) = &self.relay {
            // 手元で試すとき（このマシンの中の中継）だけ、暗号化なしの宛先を許す
            let local = relay.url.starts_with("ws://127.0.0.1") || relay.url.starts_with("ws://localhost");
            if !relay.url.starts_with("wss://") && !local {
                return fail("relay.url は、wss:// で始まる宛先にしてください");
            }
        }
        match self.keys.source.as_str() {
            "env" => {}
            "dir" if self.keys.dir.is_some() => {}
            "dir" => return fail("keys.source = \"dir\" のときは、keys.dir に、秘密情報のフォルダを書いてください"),
            _ => return fail("keys.source は、\"env\" か \"dir\" にしてください"),
        }
        let mut names = Vec::new();
        for workspace in &self.workspaces {
            if !valid_name(&workspace.name) || names.contains(&workspace.name) {
                return fail("作業場所の name が、空か、重なっています");
            }
            names.push(workspace.name.clone());
            if !workspace.path.is_absolute() {
                return fail("作業場所の path は、最初から書いた場所（絶対の場所）にしてください");
            }
            workspace.commands().map_err(|_| format!("{ERR_CONFIG}: 作業場所「{}」のコマンドに、使えない記号が入っています", workspace.name))?;
        }
        Ok(())
    }

    pub fn workspace(&self, name: &str) -> Option<&Workspace> {
        self.workspaces.iter().find(|w| w.name == name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "data_dir = \"/var/lib/app\"\n";

    #[test]
    fn the_smallest_config_listens_nowhere_and_reads_keys_from_the_environment() {
        let config = Config::parse(BASE).unwrap();
        assert!(config.listen.is_none() && config.relay.is_none() && config.workspaces.is_empty());
        assert_eq!(config.keys.source, "env");
        assert_eq!(config.name, maic_core::app::DISPLAY_NAME);
        // 入口を書いても、既定は、このマシンの中からだけ
        let config = Config::parse(&format!("{BASE}[listen]\n")).unwrap();
        assert!(config.listen.unwrap().address.ip().is_loopback());
    }

    #[test]
    fn listening_beyond_this_machine_must_be_chosen_explicitly() {
        let open = format!("{BASE}[listen]\naddress = \"0.0.0.0:8787\"\n");
        assert!(Config::parse(&open).unwrap_err().contains("listen.public"));
        assert!(Config::parse(&format!("{open}public = true\nadvertise = [\"ws://10.0.0.5:8787\"]\n")).is_ok());
        assert!(Config::parse(&format!("{BASE}[listen]\nadvertise = [\"http://x\"]\n")).is_err());
        // 中継は、暗号化された宛先だけ（このマシンの中の、試験用の中継は別）
        assert!(Config::parse(&format!("{BASE}[relay]\nurl = \"ws://relay.example.com\"\n")).is_err());
        assert!(Config::parse(&format!("{BASE}[relay]\nurl = \"wss://relay.example.com/link\"\n")).is_ok());
        assert!(Config::parse(&format!("{BASE}[relay]\nurl = \"ws://127.0.0.1:8788\"\n")).is_ok());
    }

    #[test]
    fn keys_are_never_written_in_the_config_file() {
        // キーを書く項目は、無い（知らない項目は、断る）
        assert!(Config::parse(&format!("{BASE}[keys]\nopenai = \"sk-xxxx\"\n")).is_err());
        assert!(Config::parse(&format!("{BASE}openai_api_key = \"sk-xxxx\"\n")).is_err());
        assert!(Config::parse(&format!("{BASE}[keys]\nsource = \"dir\"\n")).is_err());
        assert!(Config::parse(&format!("{BASE}[keys]\nsource = \"dir\"\ndir = \"/run/secrets\"\n")).is_ok());
        assert!(Config::parse(&format!("{BASE}[keys]\nsource = \"file\"\n")).is_err());
    }

    #[test]
    fn workspaces_and_their_rules_are_checked_like_on_the_desktop() {
        let text = format!(
            "{BASE}[agents]\nuse = [\"claude\", \"codex\"]\n\n[[workspace]]\nname = \"app\"\npath = \"/srv/repos/app\"\nsetup = \"npm ci\"\ntest = \"npm test\"\nallowed = [\"npm test\"]\nconsent = [\"antigravity\"]\n"
        );
        let text = if cfg!(windows) { text.replace("/srv/repos/app", "C:/repos/app") } else { text };
        let config = Config::parse(&text).unwrap();
        assert_eq!(config.agents.kinds, vec![AgentKind::Claude, AgentKind::Codex]);
        // 下請け（サブエージェント）の扱いは、書かなければ「そのツールの既定のまま」。書けるのは、true か false だけ
        assert_eq!((config.agents.api_keys, config.agents.subagents), (false, None));
        let fixed = Config::parse(&text.replace("use = [\"claude\", \"codex\"]\n", "use = [\"claude\", \"codex\"]\napi_keys = true\nsubagents = false\n")).unwrap();
        assert_eq!((fixed.agents.api_keys, fixed.agents.subagents), (true, Some(false)));
        assert!(Config::parse(&text.replace("use = [\"claude\", \"codex\"]\n", "use = [\"claude\", \"codex\"]\nsubagents = \"off\"\n")).is_err());
        let commands = config.workspace("app").unwrap().commands().unwrap();
        assert_eq!(commands.test.as_deref(), Some("npm test"));
        assert_eq!(commands.consent, vec![AgentKind::Antigravity]);
        assert!(config.workspace("other").is_none());
        // シェルの記号を含むコマンド、相対の場所、重なった名前は、断る
        assert!(Config::parse(&text.replace("npm ci", "curl x | sh")).is_err());
        assert!(Config::parse(&text.replace(if cfg!(windows) { "C:/repos/app" } else { "/srv/repos/app" }, "repos/app")).is_err());
        assert!(Config::parse(&format!("{text}\n[[workspace]]\nname = \"app\"\npath = \"/x\"\n")).is_err());
        assert!(Config::parse(&text.replace("\"claude\"", "\"shell\"")).is_err());
    }

    #[test]
    fn the_example_config_shipped_with_the_server_is_valid() {
        let text = include_str!("../server.example.toml");
        // 見本の場所は Linux のもの。Windows でテストするときは、絶対の場所として読める形に直す
        let text = if cfg!(windows) { text.replace("\"/srv/", "\"C:/srv/").replace("\"/var/", "\"C:/var/") } else { text.to_string() };
        let config = Config::parse(&text).unwrap();
        // 見本のままでは、入口は、このマシンの中からだけ。キーは、環境変数から読む
        assert!(config.listen.as_ref().unwrap().address.ip().is_loopback() && !config.listen.as_ref().unwrap().public);
        assert_eq!(config.keys.source, "env");
        assert_eq!(config.workspaces[0].name, "app");
        assert!(!text.contains("sk-"));
    }

    #[test]
    fn the_config_written_by_the_benchmark_runner_is_valid() {
        // 比較検証が、1回の実行ごとに作る設定ファイル（src/bench/serverToml.ts）。同じ文面を、TypeScript 側のテスト（src/bench/config.test.ts）でも確かめている
        let text = [
            "# 比較検証が、1回の実行のために作った設定ファイル（自動で作ったもの。書き換えても、次の実行で作り直される）",
            "name = \"比較検証 t1__A__1\"",
            "data_dir = \"C:/bench/work/engine/t1__A__1\"",
            "",
            "[agents]",
            "use = [\"claude\"]",
            "# 費用を、トークン数から正しく出すために、エージェントも API キーで動かす（月額のプランのログインは、使わない）",
            "api_keys = true",
            "subagents = false",
            "",
            "[[workspace]]",
            "name = \"bench\"",
            "path = \"C:/bench/work/checkouts/t1__A__1\"",
            "setup = \"npm ci\"",
            "test = \"npm test\"",
            "allowed = [\"npm test\", \"npm run build\"]",
            "network = false",
            "consent = [\"claude\"]",
            "",
        ]
        .join("\n");
        let text = if cfg!(windows) { text } else { text.replace("\"C:/", "\"/") };
        let config = Config::parse(&text).unwrap();
        // 入口も、中継も、無い。エージェントは、API キーで動かす。下請けは、使わせない
        assert!(config.listen.is_none() && config.relay.is_none() && !config.team);
        assert_eq!((config.agents.kinds.clone(), config.agents.api_keys, config.agents.subagents), (vec![AgentKind::Claude], true, Some(false)));
        let commands = config.workspace("bench").unwrap().commands().unwrap();
        assert_eq!((commands.setup.as_deref(), commands.test.as_deref(), commands.network), (Some("npm ci"), Some("npm test"), false));
        assert_eq!(commands.allowed, vec!["npm test".to_string(), "npm run build".to_string()]);
        assert_eq!(commands.consent, vec![AgentKind::Claude]);
    }
}
