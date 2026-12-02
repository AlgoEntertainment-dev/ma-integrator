/**
 * 0.6.0（C）：差分の行に付けるコメントと、コメントを付けて差し戻すこと。
 *
 * - 人が、差分の行にコメントを付ける（下書き）
 * - 「コメントを付けて差し戻す」で、ファイル・行・前後の行・コメントを、作業者に渡す
 * - コメントは、その作業の完成の条件に足す（「…が直っていること」）。差し戻したあとの確認で、条件ごとに判定されるので、
 *   コメントごとに「直った／まだ」が分かる
 */
import { criteriaOf, formatCriteria, type Plan } from './plan'
import type { TaskState } from './manager'

export interface DiffComment {
  id: string
  /** ファイルの場所（差分の新しい側の名前） */
  file: string
  /** 行の番号（side の側の番号） */
  line: number
  /** new＝足した行・変わらない行（新しい側の番号）／old＝消した行（古い側の番号） */
  side: 'new' | 'old'
  /** その行と、前後の行（差分のまま。作業者に、場所が分かるように渡す） */
  context: string
  /** その行の中身（直したあと行がずれても、同じ中身の行に付け直すため） */
  lineText?: string
  text: string
  /** 差し戻した回（人の差し戻しの回数）。無ければ、まだ送っていない下書き */
  sent?: number
  /** 差し戻したときに、完成の条件に足した文（判定を探すのに使う） */
  criterion?: string
}

/** 1つの作業に付けられるコメントの数と、長さの上限 */
export const MAX_COMMENTS = 30
export const MAX_COMMENT_CHARS = 1000
const MAX_CONTEXT_CHARS = 1500

/** 画面から来たコメントの形を確かめて、整える（おかしければ undefined） */
export function cleanComment(input: unknown, id: string): DiffComment | undefined {
  if (!input || typeof input !== 'object') return undefined
  const c = input as Record<string, unknown>
  const text = typeof c.text === 'string' ? c.text.trim().slice(0, MAX_COMMENT_CHARS) : ''
  const file = typeof c.file === 'string' ? c.file.trim().slice(0, 300) : ''
  const line = typeof c.line === 'number' && Number.isInteger(c.line) && c.line > 0 && c.line < 10_000_000 ? c.line : 0
  if (!text || !file || !line) return undefined
  return {
    id,
    file,
    line,
    side: c.side === 'old' ? 'old' : 'new',
    context: typeof c.context === 'string' ? c.context.slice(0, MAX_CONTEXT_CHARS) : '',
    ...(typeof c.lineText === 'string' ? { lineText: c.lineText.slice(0, 500) } : {}),
    text,
  }
}

/**
 * コメントを、いまの差分のどの行に出すか。直したあと行がずれていたら、同じ中身（lineText）の、いちばん近い行に付け直す。
 * 行が無くなっていたら undefined（画面は、ファイルの頭にまとめて出す）
 */
export function placeComment(c: Pick<DiffComment, 'line' | 'side' | 'lineText'>, lines: { no: number; side: 'new' | 'old'; text: string }[]): number | undefined {
  const same = lines.filter((l) => l.side === c.side)
  const at = same.find((l) => l.no === c.line)
  if (c.lineText === undefined) return at?.no
  if (at && at.text === c.lineText) return at.no
  const matches = same.filter((l) => l.text === c.lineText)
  if (matches.length === 0) return undefined
  return matches.reduce((best, l) => (Math.abs(l.no - c.line) < Math.abs(best.no - c.line) ? l : best)).no
}

/** 完成の条件に足す文（1行） */
export function commentCriterion(c: DiffComment, n: number): string {
  const text = c.text.replace(/\s+/g, ' ').trim().slice(0, 300)
  return `差分へのコメント${n}（${c.file} の ${c.line}行目${c.side === 'old' ? '・消した行' : ''}）：「${text}」が直っていること`.replace(/\s+/g, ' ').trim()
}

/** 作業者に渡す、コメントの説明 */
export function commentsNote(comments: DiffComment[], numbers: number[]): string {
  const items = comments.map((c, i) =>
    [
      `${numbers[i]}. ${c.file} の ${c.line}行目（${c.side === 'old' ? '消した行' : '新しい側'}）`,
      c.context.trim() ? `その行のまわり（差分のまま）：\n\`\`\`\n${c.context.trim()}\n\`\`\`` : '',
      `コメント：${c.text}`,
    ]
      .filter(Boolean)
      .join('\n'),
  )
  return `# 差分へのコメント（人が、差分の行に付けた、直してほしいこと）\n${items.join('\n\n')}\n\nコメントごとに直して、終わったら、どのコメントを、どう直したかを、番号で報告してください。`
}

/**
 * コメントを付けて差し戻す：下書きのコメントを「送った」にして、完成の条件に足した計画と、送るコメントを返す。
 * 下書きが無ければ、undefined
 */
export function sendComments(plan: Plan, state: TaskState): { plan: Plan; comments: DiffComment[]; sent: DiffComment[]; note: string } | undefined {
  const drafts = (state.comments ?? []).filter((c) => c.sent === undefined)
  const task = plan.tasks.find((t) => t.id === state.taskId)
  if (drafts.length === 0 || !task) return undefined
  const round = (state.humanRejects ?? 0) + 1
  const already = (state.comments ?? []).filter((c) => c.sent !== undefined).length
  const numbers = drafts.map((_, i) => already + i + 1)
  const sent = drafts.map((c, i) => ({ ...c, sent: round, criterion: commentCriterion(c, numbers[i]) }))
  const comments = (state.comments ?? []).map((c) => sent.find((s) => s.id === c.id) ?? c)
  const criteria = [...criteriaOf(task.doneCriteria), ...sent.map((c) => c.criterion!)]
  const next: Plan = { ...plan, tasks: plan.tasks.map((t) => (t.id === task.id ? { ...t, doneCriteria: formatCriteria(criteria) } : t)) }
  return { plan: next, comments, sent, note: commentsNote(drafts, numbers) }
}

/** コメントのいまの様子：draft＝下書き／fixing＝直している・確かめている／fixed＝直った／still＝まだ */
export type CommentStatus = 'draft' | 'fixing' | 'fixed' | 'still'

export function commentStatus(c: DiffComment, doneCriteria: string | undefined, state: Pick<TaskState, 'status' | 'verdicts'>): CommentStatus {
  if (c.sent === undefined) return 'draft'
  if (state.status !== 'done' && state.status !== 'unverified' && state.status !== 'aborted') return 'fixing'
  const index = c.criterion ? criteriaOf(doneCriteria ?? '').indexOf(c.criterion) : -1
  const verdict = index >= 0 ? state.verdicts?.[index] : undefined
  return verdict?.met ? 'fixed' : 'still'
}
