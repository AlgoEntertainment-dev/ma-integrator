import { t } from '../i18n'

// 0.6.3：内蔵ブラウザの帯と設定に出す、短い言葉（試験しやすいよう、部品から分けた）

/** 0.6.3（B）：待つ時間を、そのまま言葉にする（60 秒で割り切れれば分、そうでなければ秒） */
export function waitText(secs: number): string {
  return secs >= 60 && secs % 60 === 0 ? t.browser.minutes(secs / 60) : t.browser.seconds(secs)
}

/** 0.6.3（A）：ファイルの大きさ（B・KB・MB） */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
