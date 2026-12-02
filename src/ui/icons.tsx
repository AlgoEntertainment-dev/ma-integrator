// 0.6.50：会話の上の帯のボタンに付ける、小さな印（線だけの簡単な図形。色は文字の色に合わせる）
import type { ReactElement } from 'react'

type IconName = 'usage' | 'terminal' | 'split' | 'clock' | 'doc' | 'more'

const PATHS: Record<IconName, ReactElement> = {
  // 棒が3本（使った量）
  usage: (
    <>
      <path d="M3 13V8" />
      <path d="M8 13V3" />
      <path d="M13 13V6" />
    </>
  ),
  // 枠と「>」と下線（ターミナル）
  terminal: (
    <>
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="M4.5 6l2 2-2 2" />
      <path d="M8.5 10.5h3" />
    </>
  ),
  // 枠を縦に2つに分ける（横に並べる）
  split: (
    <>
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="M9 2.5v11" />
    </>
  ),
  // 時計（決まった時間）
  clock: (
    <>
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 4.5V8l2.5 1.5" />
    </>
  ),
  // 紙と行（文書と表）
  doc: (
    <>
      <path d="M4 1.5h5.5L12.5 4.5v10h-8.5z" />
      <path d="M6.5 8h4" />
      <path d="M6.5 11h4" />
    </>
  ),
  // 点が3つ（ほかの操作）
  more: (
    <>
      <circle cx="3.5" cy="8" r="0.6" />
      <circle cx="8" cy="8" r="0.6" />
      <circle cx="12.5" cy="8" r="0.6" />
    </>
  ),
}

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon-svg" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  )
}
