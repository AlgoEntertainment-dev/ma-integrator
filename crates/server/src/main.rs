//! サーバー版の入口。使い方は `docs/setup/server.md`。
//!
//!   <名前> run --config <設定ファイル> [--pair]   起動する（--pair で、端末の組み合わせの受け付けを開く）
//!   <名前> check --config <設定ファイル>          設定ファイルを確かめるだけ
//!   <名前> devices --config <設定ファイル>        組み合わせた端末の一覧
//!   <名前> revoke --config <設定ファイル> <端末のID>  端末を取り消す（動いているサーバーには、起動し直すと効く）
//!   <名前> members --config <設定ファイル>        チームのメンバーの一覧（チームで動かすとき）
//!   <名前> audit --config <設定ファイル> [数]      チームの記録を、新しいものから出して、書き換えられていないかを確かめる
//!   <名前> drive --config <設定ファイル> [--offline]  画面なしで動かす（入口も中継も開かない。標準入力と標準出力の、1行ずつの JSON でやり取りする。
//!                                                 比較検証を、まとめて回す仕組みが使う。docs/benchmark.md。--offline は、外への通信をしない確かめ用）
//!   <名前> version

use std::path::PathBuf;
use std::process::ExitCode;

use maic_core::app;
use maic_core::team::Team;
use maic_link::devices::Devices;
use maic_server::config::Config;
use maic_server::run;

fn usage() -> ExitCode {
    eprintln!("使い方：");
    eprintln!("  {} run --config <設定ファイル> [--pair]", app::SERVER_NAME);
    eprintln!("  {} check --config <設定ファイル>", app::SERVER_NAME);
    eprintln!("  {} devices --config <設定ファイル>", app::SERVER_NAME);
    eprintln!("  {} revoke --config <設定ファイル> <端末のID>", app::SERVER_NAME);
    eprintln!("  {} members --config <設定ファイル>", app::SERVER_NAME);
    eprintln!("  {} audit --config <設定ファイル> [数]", app::SERVER_NAME);
    eprintln!("  {} drive --config <設定ファイル> [--offline]", app::SERVER_NAME);
    eprintln!("  {} version", app::SERVER_NAME);
    ExitCode::from(2)
}

fn config_from(args: &[String]) -> Result<Config, String> {
    let at = args.iter().position(|a| a == "--config").ok_or("--config <設定ファイル> を付けてください")?;
    let path = args.get(at + 1).ok_or("--config の後ろに、設定ファイルの場所を書いてください")?;
    Config::load(&PathBuf::from(path))
}

fn team_of(config: &Config) -> Result<Team, String> {
    if !config.team {
        return Err("この設定は、チームで動かす設定（team = true）では、ありません".into());
    }
    Team::load(&config.data_dir.join("team"))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(command) = args.first().map(String::as_str) else {
        return usage();
    };
    let result = match command {
        "version" => {
            println!("{} {}", app::SERVER_NAME, app::VERSION);
            Ok(())
        }
        "check" => config_from(&args).map(|config| {
            println!("設定ファイルに、問題は見つかりませんでした。");
            if config.listen.as_ref().is_some_and(|l| l.public) {
                println!("注意：このマシンの外からの接続を、受け付ける設定です（listen.public = true）。");
            }
        }),
        "devices" => config_from(&args).map(|config| {
            let devices = Devices::load(config.data_dir.join("devices.json")).list();
            if devices.is_empty() {
                println!("組み合わせた端末は、ありません。");
            }
            for device in devices {
                println!("{}  {}（{}）", device.id, device.name, device.platform);
            }
        }),
        "revoke" => config_from(&args).and_then(|config| {
            let id = args.iter().rev().find(|a| a.len() == 32 && a.chars().all(|c| c.is_ascii_hexdigit())).ok_or("取り消す端末の ID を書いてください（devices で調べられます）")?;
            if Devices::load(config.data_dir.join("devices.json")).remove(id) {
                println!("端末を取り消しました。サーバーが動いているときは、起動し直すと効きます。");
                Ok(())
            } else {
                Err("その ID の端末は、ありません".to_string())
            }
        }),
        "members" => config_from(&args).and_then(|config| {
            let team = team_of(&config)?;
            for member in team.members() {
                let state = if member.active() { "" } else { "（外した）" };
                let limit = member.limit_usd.map(|v| format!("  上限 {v} ドル/月")).unwrap_or_default();
                println!("{}  {}  {:?}{limit}{state}", member.id, member.name, member.role);
            }
            match team.budget() {
                Some(budget) => println!("チームの予算：{budget} ドル/月"),
                None => println!("チームの予算：上限なし"),
            }
            Ok(())
        }),
        "audit" => config_from(&args).and_then(|config| {
            let team = team_of(&config)?;
            let count = args.iter().rev().find_map(|a| a.parse::<usize>().ok()).unwrap_or(50);
            let mut records = team.audit.list(None, count)?;
            records.reverse();
            for record in records {
                let who = record["who"]["name"].as_str().unwrap_or("（サーバーの管理者）");
                println!("{}  {}  {}  {}  {}", record["seq"], record["at"], who, record["action"].as_str().unwrap_or(""), record["detail"]);
            }
            match team.audit.verify() {
                Ok((count, head)) => {
                    println!("記録は {count} 行。書き換えられた跡は、ありません。最後の行のしるし：{head}");
                    Ok(())
                }
                Err(e) => Err(format!("記録に、書き換えられた跡があります：{e}")),
            }
        }),
        "run" => config_from(&args).and_then(|config| serve(config, args.iter().any(|a| a == "--pair"))),
        "drive" => config_from(&args).and_then(|config| drive(config, args.iter().any(|a| a == "--offline"))),
        _ => return usage(),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

/// 画面なしで動かす：入口も、中継も、開かない。やり取りは、標準入力と標準出力だけ（人に向けた知らせは、標準エラー出力）。
/// `offline` は、つなぎ方を確かめるためのもの（外への通信を、しない。API のモデルは、呼べない）
fn drive(config: Config, offline: bool) -> Result<(), String> {
    let config = maic_server::drive::headless(config)?;
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|e| format!("runtime: {e}"))?;
    runtime.block_on(async move {
        let running = run::start(config, offline).await?;
        eprintln!("{}（サーバー版 {}）を、画面なしで起動しました。入口も、中継も、開いていません。", app::DISPLAY_NAME, app::VERSION);
        let served = maic_server::drive::serve(&running, std::io::BufReader::new(std::io::stdin()), std::io::stdout()).await;
        eprintln!("止めました（動いていたエージェントも、止めました）。");
        served
    })
}

fn serve(config: Config, pair: bool) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|e| format!("runtime: {e}"))?;
    runtime.block_on(async move {
        let running = run::start(config, false).await?;
        println!("{}（サーバー版 {}）を起動しました。", app::DISPLAY_NAME, app::VERSION);
        match running.address {
            Some(address) => println!("直接つなぐ入口：{address}"),
            None => println!("直接つなぐ入口は、開いていません。"),
        }
        if running.notices.is_some() {
            println!("中継のサーバーに、つなぎに行きます。");
        }
        // 端末が1つも無ければ、最初の組み合わせの受け付けを開く
        if pair || running.hub.devices.list().is_empty() {
            run::print_pairing(&running);
        }
        let _ = tokio::signal::ctrl_c().await;
        println!("止めています（動いているエージェントも、止めます）…");
        running.service.shutdown();
        Ok(())
    })
}
