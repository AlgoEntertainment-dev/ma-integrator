// リリース版の Windows で、コンソールの窓を出さない
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // agy の見張り（agy が、道具を使う前に、このアプリを `--agent-guard <決まりのファイル>` で起動する）。
    // 標準入力の呼び出しを判定して、結果を標準出力に書いて、すぐ終わる。画面・ネットワーク・外から操作する口は、開かない
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if args.len() == 3 && args[1] == "--agent-guard" {
        std::process::exit(maic_core::agent_guard::run_cli(std::path::Path::new(&args[2])));
    }
    // 0.6.6（D1）：配る版では、WebView2 の動きを外から変える環境変数（デバッグの口を開ける起動の引数・別のランタイム・別のデータの場所）を、
    // 窓を作る前に消す。開発用の版では、試しのためにそのまま使う（WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS でデバッグの口を開ける）
    #[cfg(not(debug_assertions))]
    for name in multi_ai_chat_lib::WEBVIEW_ENV_OVERRIDES {
        std::env::remove_var(name);
    }
    multi_ai_chat_lib::run()
}
