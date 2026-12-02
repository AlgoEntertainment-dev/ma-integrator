//! サーバー版には、エンジン（TypeScript をまとめた1つのファイル）を埋め込む。
//! そのファイルが無ければ、作り方を知らせて止まる。
fn main() {
    let engine = concat!(env!("CARGO_MANIFEST_DIR"), "/../../dist-engine/engine.js");
    println!("cargo:rerun-if-changed={engine}");
    if !std::path::Path::new(engine).is_file() {
        panic!("エンジンのファイル（dist-engine/engine.js）がありません。先に「npm run build:engine」を動かしてください。");
    }
}
