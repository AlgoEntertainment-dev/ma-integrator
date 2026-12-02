/**
 * 会話の欄を、一番下に合わせ続けるための、小さな計算。
 * 画面（DOM）に触らない形にして、試しやすくしてある。
 */

/** 下の端から、この距離（px）より近ければ、「一番下を見ている」とみなす */
export const NEAR_BOTTOM = 80

export interface ScrollBox {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

/** 下の端までの残り（px） */
export function gapToBottom(box: ScrollBox): number {
  return Math.max(0, box.scrollHeight - box.scrollTop - box.clientHeight)
}

export function isNearBottom(box: ScrollBox): boolean {
  return gapToBottom(box) < NEAR_BOTTOM
}

/** この枠が、dy の向きに、まだ動けるか（1px までの端数は、動けないとみなす） */
export function canScroll(box: ScrollBox, dy: number): boolean {
  if (box.scrollHeight - box.clientHeight <= 1) return false
  if (dy > 0) return gapToBottom(box) > 1
  if (dy < 0) return box.scrollTop > 1
  return false
}

/** ホイールの量を px に直す（行単位・ページ単位で来ることもある） */
export function wheelPixels(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (deltaMode === 1) return deltaY * 40
  if (deltaMode === 2) return deltaY * pageHeight
  return deltaY
}
