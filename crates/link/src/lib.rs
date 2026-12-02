//! つなぎ方：画面（PC・スマホ）とエンジンのあいだの、認証と暗号化つきの通り道。
//!
//! - `noise`：暗号化（握手と、暗号化された枠）
//! - `devices`：端末の組み合わせ（合い言葉、組み合わせた端末の一覧、取り消し）
//! - `client`：画面の側から、エンジンにつなぐ（つなぎ先の控え、つなぎ直し）
//! - `session`：エンジンの側の受け付け（Hub）と、端末の側のつなぎ方
//! - `transport`：通り道の、実際のつなぎ方（直接の WebSocket と、中継のサーバー経由）
//!
//! 中継のサーバーを通るときも、中身は、端末とエンジンのあいだで暗号化されている（中継は、読めない）。

pub mod client;
pub mod devices;
pub mod noise;
pub mod session;
pub mod transport;

#[cfg(test)]
mod testrelay;

/// テストの一時フォルダを、テストが終わったら消す（テストを動かすたびに、一時フォルダにたまらないように）
#[cfg(test)]
pub(crate) struct RemoveOnDrop(pub std::path::PathBuf);

#[cfg(test)]
impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
