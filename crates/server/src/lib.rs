//! サーバー版：画面なしで動くエンジン。自分のサーバーやクラウド（Linux・Docker）で動かす。
//!
//! - `engine`：エンジン（TypeScript をまとめたもの）を、組み込みの JS エンジンの中で動かす
//! - `service`：エンジンと、Rust の窓口（`maic_core::host`）を、つなぐ
//! - `config`：設定ファイル
//! - `backend`：つないできた画面（PC・スマホ）からのコマンドと頼みごとを、受ける
//! - `run`：起動する
//! - `drive`：画面なしで、標準入力と標準出力だけで動かす（比較検証を、まとめて回す仕組みが使う）
//!
//! 安全にかかわる部分（中継の許可リスト、キーの扱い、エージェントの起動と隔離、作業場所、子プロセスの止め方）は、
//! デスクトップ版と同じ `maic-core` のものを、そのまま使う。つなぎ方（認証と暗号化）は、`maic-link`。

pub mod backend;
pub mod config;
pub mod drive;
pub mod engine;
pub mod run;
pub mod service;
