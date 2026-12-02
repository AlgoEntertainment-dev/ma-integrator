// 記憶（会話をまたいで、覚えておくこと）。状態は持たない。計算だけ。
//
// - 覚えたことは、PC の中の Markdown のメモに置く（1行が、1つの記憶）。人が、開いて読める・直せる。運営のサーバーには、送らない
// - 範囲は2つ：全体（global）と、作業場所ごと（ws-…）
// - 書くのは、人が承認したときだけ（道具 memory_save → 承認の画面、または、記憶の一覧の画面）
// - API キーやパスワードらしいものは、覚えない
// - 会話に添えるのは、関係するものだけ（言葉の重なりで選ぶ。AI は呼ばないので、費用は、かからない）

export interface MemoryItem {
  id: string
  text: string
  /** 覚えた日（YYYY-MM-DD）。分からなければ、空 */
  date: string
}

/** 記憶の範囲。key は、ファイルの名前（global、ws-…）。label は、画面に出す名前（作業場所の場所） */
export interface MemoryScope {
  key: string
  label: string
  items: MemoryItem[]
}

export const GLOBAL_SCOPE = 'global'
export const MAX_ITEM_CHARS = 500
export const MAX_ITEMS = 500
/** 会話に添える記憶の、数と、合計の文字数の上限 */
export const MAX_USED_ITEMS = 15
export const MAX_USED_CHARS = 1500

/** 短い印（番号に使う。秘密ではない） */
function hash(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** 作業場所の記憶の、ファイルの名前（場所から決まる。同じ場所なら、同じ名前） */
export const workspaceScope = (path: string): string => `ws-${hash(path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())}`

const HEADER_NOTE = '<!-- このファイルは、アプリが読み書きします。手で直しても、かまいません。「- 」で始まる1行が、1つの記憶です。 -->'

/** 1行に収める（改行は、空白に）。長すぎるものは、切る */
export const tidy = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_CHARS)

/** Markdown のメモを、記憶の並びに読む。label は、見出しに書いてある名前（作業場所の場所） */
export function parseMemory(markdown: string): { label: string; items: MemoryItem[] } {
  const items: MemoryItem[] = []
  let label = ''
  const seen = new Set<string>()
  for (const raw of markdown.split('\n')) {
    const line = raw.trim()
    const title = /^#\s+(.*)$/.exec(line)
    if (title && !label) {
      label = title[1].trim()
      continue
    }
    if (!line.startsWith('- ')) continue
    let body = line.slice(2).trim()
    let id = ''
    const marked = /\s*<!--\s*id:([a-z0-9]+)\s*-->\s*$/.exec(body)
    if (marked) {
      id = marked[1]
      body = body.slice(0, marked.index).trim()
    }
    let date = ''
    const dated = /^\[(\d{4}-\d{2}-\d{2})\]\s*/.exec(body)
    if (dated) {
      date = dated[1]
      body = body.slice(dated[0].length)
    }
    const text = tidy(body)
    if (!text) continue
    // 手で足した行には、番号が無い。文から作る（同じ文なら、同じ番号）。重なった番号は、作り直す
    if (!id || seen.has(id)) id = hash(text + items.length)
    seen.add(id)
    items.push({ id, text, date })
    if (items.length >= MAX_ITEMS) break
  }
  return { label, items }
}

/** 記憶の並びを、Markdown のメモにする */
export function formatMemory(label: string, items: MemoryItem[]): string {
  const lines = [`# ${label}`, '', HEADER_NOTE, '']
  for (const item of items) lines.push(`- ${item.date ? `[${item.date}] ` : ''}${tidy(item.text)} <!-- id:${item.id} -->`)
  return lines.join('\n') + '\n'
}

/**
 * API キー・トークン・パスワードらしいものが、入っているか。入っているものは、覚えない。
 * - よくある鍵の形（sk-…、AKIA…、ghp_…、AIza…、xox…、秘密鍵の頭）
 * - 「パスワード：…」「api key = …」のような書き方
 * - 意味の無い、長い英数字の並び（40字以上）
 */
export function looksSecret(text: string): boolean {
  if (/\bsk-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAIza[0-9A-Za-z_-]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return true
  if (/(password|passwd|パスワード|暗証番号|合言葉|api[\s_-]?key|secret|token|トークン|シークレット|秘密鍵|認証コード)\s*(は|[:：=])\s*[「"']?[^\s「」"']{4,}/i.test(text)) return true
  return /[A-Za-z0-9+/_=-]{40,}/.test(text)
}

export type AddOutcome = { ok: true; items: MemoryItem[]; item: MemoryItem } | { ok: false; reason: 'empty' | 'secret' | 'duplicate' | 'full' }

/** 記憶を1つ足す。空・鍵らしいもの・同じ文・いっぱいのときは、足さない */
export function addMemory(items: MemoryItem[], text: string, today: string): AddOutcome {
  const clean = tidy(text)
  if (!clean) return { ok: false, reason: 'empty' }
  if (looksSecret(clean)) return { ok: false, reason: 'secret' }
  if (items.some((i) => i.text === clean)) return { ok: false, reason: 'duplicate' }
  if (items.length >= MAX_ITEMS) return { ok: false, reason: 'full' }
  const item: MemoryItem = { id: hash(clean + today + items.length), text: clean, date: today }
  return { ok: true, items: [...items, item], item }
}

/** 言葉の重なりを数えるための、文字の組（2文字ずつ）。日本語は、単語に分けなくても、これで、だいたい合う */
function grams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[\s、。，．,.!?！？「」『』（）()[\]・:：;；"']/g, '')
  const out = new Set<string>()
  for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2))
  return out
}

/** 記憶と、依頼の、重なりの度合い（0〜1） */
export function relevance(memory: string, query: string): number {
  const a = grams(memory)
  const b = grams(query)
  if (a.size === 0 || b.size === 0) return 0
  let hit = 0
  for (const g of a) if (b.has(g)) hit++
  return hit / a.size
}

/** 会話に添える記憶。scope は、どの範囲のものか（画面で、出どころを見せるため） */
export interface UsedMemory {
  id: string
  text: string
  scope: string
}

/**
 * 会話に添える記憶を選ぶ。
 * - 少ないあいだ（数も、合計の文字数も、上限の中）は、全部
 * - 多くなったら、依頼の文と言葉が重なるものを先に、同じなら新しいものを先にして、上限まで
 */
export function selectMemories(scopes: { key: string; items: MemoryItem[] }[], query: string): UsedMemory[] {
  const all = scopes.flatMap((scope) => scope.items.map((item, order) => ({ item, scope: scope.key, order })))
  const total = all.reduce((n, x) => n + x.item.text.length, 0)
  const pick = all.length <= MAX_USED_ITEMS && total <= MAX_USED_CHARS
    ? all
    : all
        .map((x) => ({ ...x, score: relevance(x.item.text, query) }))
        // 重なりの大きいものを先に。同じなら、新しいもの（日付の大きいもの、あとから足したもの）を先に
        .sort((a, b) => b.score - a.score || b.item.date.localeCompare(a.item.date) || b.order - a.order)
  const out: UsedMemory[] = []
  let chars = 0
  for (const x of pick) {
    if (out.length >= MAX_USED_ITEMS || chars + x.item.text.length > MAX_USED_CHARS) continue
    out.push({ id: x.item.id, text: x.item.text, scope: x.scope })
    chars += x.item.text.length
  }
  return out
}

/** AI への指示に添える文 */
export function memoryNote(used: UsedMemory[]): string | undefined {
  if (used.length === 0) return undefined
  return [
    '# 覚えていること',
    'ユーザーが、前の会話で「覚えておいて」と決めたことです。答えるときに、必要なら使ってください。関係の無いものは、無理に使わないでください。',
    ...used.map((m) => `- ${m.text}`),
  ].join('\n')
}

/** 今日の日付（YYYY-MM-DD。その PC の時刻で） */
export function today(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
