// 文書と表（会話の中で作る、Markdown の文書と、表）。状態は持たない。計算だけ。
//
// - 会話と一緒に、PC に保存する（会話の記録の中に入る）
// - AI も、人も、直せる。直すたびに、前の版を、履歴に残す（戻せる）
// - 表の中身は、CSV の文字で持つ（「=」で始まるセルは、計算式）。計算は、sheet.ts

export type DocKind = 'doc' | 'sheet'

/** 前の版 */
export interface DocVersion {
  rev: number
  title: string
  content: string
  /** だれが作った版か（席の名前。人なら、その人の名前） */
  by: string
  at: number
}

export interface Doc {
  /** 会話の中での番号（d1、d2…）。AI が、この番号で読み書きする */
  id: string
  kind: DocKind
  title: string
  content: string
  /** いまの版の番号（1から） */
  rev: number
  by: string
  updatedAt: number
  /** 前の版（古い順）。いまの版は、入っていない */
  history: DocVersion[]
  /** マネージャー型の成果物なら、どの実行の、どの作業のものか */
  source?: { runId: string; taskId: string }
}

export const DOC_LIMITS = {
  /** 1つの会話に置ける数 */
  maxDocs: 50,
  /** 1つの文書・表の大きさ（文字数） */
  maxChars: 100_000,
  maxTitle: 80,
  /** 残す版の数と、履歴の合計の大きさ（文字数）。超えたら、古いものから捨てる */
  maxHistory: 20,
  maxHistoryChars: 400_000,
} as const

export type DocError = 'too_many' | 'too_large' | 'not_found' | 'no_change' | 'find_missing' | 'find_ambiguous' | 'bad_input'

export const cleanTitle = (title: string): string => title.replace(/\s+/g, ' ').trim().slice(0, DOC_LIMITS.maxTitle)

/** 次の番号（d1、d2…。消した番号は、使い回さない程度に、いちばん大きい番号の次） */
export function nextDocId(docs: Doc[]): string {
  const max = docs.reduce((n, d) => Math.max(n, Number(/^d(\d+)$/.exec(d.id)?.[1] ?? 0)), 0)
  return `d${max + 1}`
}

export interface NewDoc {
  kind: DocKind
  title: string
  content: string
  by: string
  now: number
  source?: Doc['source']
}

export function createDoc(docs: Doc[], input: NewDoc): { ok: true; docs: Doc[]; doc: Doc } | { ok: false; error: DocError } {
  if (docs.length >= DOC_LIMITS.maxDocs) return { ok: false, error: 'too_many' }
  if (input.content.length > DOC_LIMITS.maxChars) return { ok: false, error: 'too_large' }
  const doc: Doc = {
    id: nextDocId(docs),
    kind: input.kind,
    title: cleanTitle(input.title),
    content: input.content,
    rev: 1,
    by: input.by,
    updatedAt: input.now,
    history: [],
    ...(input.source ? { source: input.source } : {}),
  }
  return { ok: true, docs: [...docs, doc], doc }
}

/** 履歴を、上限の中に収める（古いものから捨てる） */
function trimHistory(history: DocVersion[]): DocVersion[] {
  let kept = history.slice(-DOC_LIMITS.maxHistory)
  let total = kept.reduce((n, v) => n + v.content.length, 0)
  while (kept.length > 1 && total > DOC_LIMITS.maxHistoryChars) {
    total -= kept[0].content.length
    kept = kept.slice(1)
  }
  return kept
}

/** 中身か、題名を変える。変わっていなければ、版は増やさない。前の版は、履歴に残す */
export function updateDoc(doc: Doc, change: { content?: string; title?: string; by: string; now: number }): { ok: true; doc: Doc } | { ok: false; error: DocError } {
  const content = change.content ?? doc.content
  const title = change.title !== undefined && cleanTitle(change.title) ? cleanTitle(change.title) : doc.title
  if (content.length > DOC_LIMITS.maxChars) return { ok: false, error: 'too_large' }
  if (content === doc.content && title === doc.title) return { ok: false, error: 'no_change' }
  const previous: DocVersion = { rev: doc.rev, title: doc.title, content: doc.content, by: doc.by, at: doc.updatedAt }
  return { ok: true, doc: { ...doc, title, content, rev: doc.rev + 1, by: change.by, updatedAt: change.now, history: trimHistory([...doc.history, previous]) } }
}

/** 前の版に戻す（戻したことも、新しい版として残る。あいだの版は、消えない） */
export function restoreDoc(doc: Doc, rev: number, by: string, now: number): { ok: true; doc: Doc } | { ok: false; error: DocError } {
  const version = doc.history.find((v) => v.rev === rev)
  if (!version) return { ok: false, error: 'not_found' }
  return updateDoc(doc, { content: version.content, title: version.title, by, now })
}

/** 一部だけを書き換える（find が、ちょうど1か所にあるときだけ） */
export function replaceOnce(content: string, find: string, replace: string): { ok: true; content: string } | { ok: false; error: DocError } {
  if (!find) return { ok: false, error: 'bad_input' }
  const at = content.indexOf(find)
  if (at < 0) return { ok: false, error: 'find_missing' }
  if (content.indexOf(find, at + find.length) >= 0) return { ok: false, error: 'find_ambiguous' }
  return { ok: true, content: content.slice(0, at) + replace + content.slice(at + find.length) }
}

/** 版の一覧（新しい順。いまの版が、先頭） */
export function versionsOf(doc: Doc): DocVersion[] {
  return [{ rev: doc.rev, title: doc.title, content: doc.content, by: doc.by, at: doc.updatedAt }, ...[...doc.history].reverse()]
}

/** 版の違いの1行：same＝同じ ／ add＝新しいほうにだけある ／ del＝古いほうにだけある */
export interface DiffRow {
  kind: 'same' | 'add' | 'del'
  text: string
}

/** これより大きい文書どうしは、行ごとの比べをせず、全部を「消した・足した」として出す（計算が重くなるため） */
const MAX_DIFF_CELLS = 4_000_000

/** 2つの版を、行ごとに比べる（古いほう → 新しいほう）。同じ行は、そのまま。違う行は、消した・足した、として出す */
export function lineDiff(before: string, after: string): DiffRow[] {
  const a = before.split('\n')
  const b = after.split('\n')
  // 頭と、おしりの、同じ行は、先に外す（たいていの直しは、まん中の少しだけ）
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  const rows: DiffRow[] = a.slice(0, head).map((text) => ({ kind: 'same', text }))
  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    rows.push(...midA.map((text): DiffRow => ({ kind: 'del', text })), ...midB.map((text): DiffRow => ({ kind: 'add', text })))
  } else {
    // いちばん長い、共通の行の並び（LCS）を、表で求める
    const n = midA.length
    const m = midB.length
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        rows.push({ kind: 'same', text: midA[i] })
        i++
        j++
      } else if (table[i + 1][j] >= table[i][j + 1]) rows.push({ kind: 'del', text: midA[i++] })
      else rows.push({ kind: 'add', text: midB[j++] })
    }
    while (i < n) rows.push({ kind: 'del', text: midA[i++] })
    while (j < m) rows.push({ kind: 'add', text: midB[j++] })
  }
  rows.push(...a.slice(a.length - tail).map((text): DiffRow => ({ kind: 'same', text })))
  return rows
}

/** ファイルの名前に使えない文字を除く */
export function docFileName(title: string, ext: string): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'document'
  return `${base}.${ext}`
}
