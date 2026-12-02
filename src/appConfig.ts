import config from '../app.config.json'

// アプリの名前と識別子。決めるのは、リポジトリの直下の app.config.json の1か所だけ
// （Rust 側は crates/core/build.rs が、Tauri の設定などは「npm run app:name」が、同じファイルから読む）。
export const APP = {
  /** 画面に出す名前 */
  displayName: config.displayName,
  /** スマホ版（遠隔操作）の、画面に出す名前 */
  mobileDisplayName: config.mobileDisplayName,
  /** 小文字の短い名前 */
  slug: config.slug,
} as const
