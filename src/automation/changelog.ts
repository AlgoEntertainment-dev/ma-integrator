// 各社の公式の変更履歴・非推奨のお知らせのページを見比べる。
// ページの中身を、行の並びにそろえて控えておき、次に取ったときに「前回から増えた行」を取り出す。

/** HTML や Markdown のページを、比べやすい行の並びにする（タグ・スクリプト・余分な空白を落とす） */
export function normalizePage(raw: string): string {
  const text = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // 段落や見出しの区切りは、行の区切りにする
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|pre|blockquote)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
}

/** 前回の控えに無かった行（順番はそのまま、重複は1回だけ）。maxChars を超えるぶんは切る */
export function addedLines(previous: string, next: string, maxChars = 12000): string {
  const seen = new Set(previous.split('\n'))
  const out: string[] = []
  let size = 0
  for (const line of next.split('\n')) {
    if (seen.has(line)) continue
    seen.add(line)
    if (size + line.length > maxChars) break
    out.push(line)
    size += line.length + 1
  }
  return out.join('\n')
}

/**
 * 中身のあるページか（取れたつもりで、空のページや、機械からの閲覧を断るページだった、を見分ける）。
 * 短すぎるもの、閲覧の確認を求めるページは、中身なしとして扱う
 */
export function looksLikeContent(normalized: string): boolean {
  if (normalized.length < 400) return false
  return !/just a moment|enable javascript and cookies|verify you are human|access denied|attention required/i.test(normalized.slice(0, 600))
}

/** モデルIDに触れている行と、その前後の行を抜き出す（新着の系列を判定するときの材料） */
export function mentions(normalized: string, modelId: string, maxChars = 3000): string {
  const tail = modelId.toLowerCase().split('/').pop() ?? ''
  // 「claude-opus-5.5」も「Claude Opus 5.5」も拾えるように、区切りをそろえて比べる
  const key = tail.replace(/[-_.\s]+/g, ' ').trim()
  if (key.length < 4) return ''
  const lines = normalized.split('\n')
  const hits = new Set<number>()
  lines.forEach((line, i) => {
    if (line.toLowerCase().replace(/[-_.\s]+/g, ' ').includes(key)) for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < lines.length) hits.add(j)
  })
  return [...hits]
    .sort((a, b) => a - b)
    .map((i) => lines[i])
    .join('\n')
    .slice(0, maxChars)
}
