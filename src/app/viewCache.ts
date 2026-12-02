// 0.6.7（B・ISSUES 296）：画面だけが持つ、頼んで届いた大きい中身（差分・全部の出力・元の大きさの画像）の控え。
// 新しいほうから、数と文字の合計の上限までだけ持つ（長く使っても、たまり続けないように）。届いたばかりのものは、上限を超えても持つ

/** key に value を入れて（同じ key は、いちばん新しい扱いにする）、古いほうから、上限を超えたぶんを外す */
export function keepRecent(views: Record<string, string>, key: string, value: string, maxEntries: number, maxChars: number): Record<string, string> {
  const entries = Object.entries(views).filter(([k]) => k !== key)
  entries.push([key, value])
  let total = entries.reduce((n, [, v]) => n + v.length, 0)
  while (entries.length > 1 && (entries.length > maxEntries || total > maxChars)) {
    total -= entries.shift()![1].length
  }
  return Object.fromEntries(entries)
}

/** 元の大きさの画像：4枚まで、合わせて 6400 万文字（base64 で約 48MB）まで */
export const IMAGE_VIEWS = { entries: 4, chars: 64_000_000 }
/** 差分・全部の出力：6つまで、合わせて 1600 万文字まで */
export const AGENT_VIEWS = { entries: 6, chars: 16_000_000 }
