import { AGENT_LIMITS, CLI_LIMITS, isRunOpen, isUnlimited, limitValue, TOOL_LIMITS, UNLIMITED } from '../engine'
import type { Conversation, RunRecord, RunWatch, Settings } from './types'

// 0.6.14：上限の「無制限」。差し戻し・予算・作業の時間・道具の回数を、数で決めるか「無制限」かを選べる。
// 設定と会話には UNLIMITED（-1）で残し、エンジンには Infinity で渡す（上限に当たらない）。
// 無制限のときも止めないが、同じ条件で不合格が続いたとき・費用が大きく増えたときは、知らせ（画面とスマホ）を出す。止めるかは人が決める。

/** 会話ごとにも変えられる、時間と回数の上限（会話に書いていないものは、設定の値） */
export const LIMIT_KEYS = ['agentTimeLimitMin', 'agentMaxTurns', 'cliMaxCalls', 'cliMaxMinutes', 'seatToolCalls', 'browserToolCalls'] as const
export type LimitKey = (typeof LIMIT_KEYS)[number]
export type ConvLimits = Partial<Record<LimitKey, number>>

export interface LimitRange {
  min: number
  max: number
  default: number
}

export const LIMIT_RANGES: Record<LimitKey, LimitRange> = {
  agentTimeLimitMin: AGENT_LIMITS.timeMin,
  agentMaxTurns: AGENT_LIMITS.turns,
  cliMaxCalls: CLI_LIMITS.calls,
  cliMaxMinutes: CLI_LIMITS.minutes,
  seatToolCalls: TOOL_LIMITS.seatCalls,
  browserToolCalls: TOOL_LIMITS.browserCalls,
}

/** 保存してあった上限を読む：無制限（-1）か、範囲に収めた数。読めなければ undefined */
export function limitOrUnlimited(v: unknown, range: Pick<LimitRange, 'min' | 'max'>): number | undefined {
  if (v === UNLIMITED) return UNLIMITED
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(range.max, Math.max(range.min, Math.round(v))) : undefined
}

/** 会話の上限を読む（知らない項目・読めない値は捨てる）。何も無ければ undefined */
export function normalizeConvLimits(raw: unknown): ConvLimits | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: ConvLimits = {}
  for (const key of LIMIT_KEYS) {
    const v = limitOrUnlimited((raw as Record<string, unknown>)[key], LIMIT_RANGES[key])
    if (v !== undefined) out[key] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** その会話の上限（会話に書いていなければ、設定の値）。無制限は UNLIMITED のまま */
export const limitOf = (conv: Pick<Conversation, 'limits'> | undefined, settings: Pick<Settings, LimitKey>, key: LimitKey): number => conv?.limits?.[key] ?? settings[key]

/** 数えるための上限（無制限は Infinity） */
export const effectiveLimit = (conv: Pick<Conversation, 'limits'> | undefined, settings: Pick<Settings, LimitKey>, key: LimitKey): number => limitValue(limitOf(conv, settings, key))

/** その会話の予算（無制限は Infinity） */
export const budgetOf = (conv: Pick<Conversation, 'budgetUsd'>): number => (isUnlimited(conv.budgetUsd) ? Infinity : conv.budgetUsd)

/** 承認の画面に出す、無制限になっている項目 */
export type UnlimitedItem = 'rejects' | 'budget' | LimitKey

export function unlimitedItems(conv: Pick<Conversation, 'limits' | 'budgetUsd' | 'mode'>, settings: Pick<Settings, LimitKey>): UnlimitedItem[] {
  const out: UnlimitedItem[] = []
  if (isUnlimited(conv.mode.maxRejects)) out.push('rejects')
  if (isUnlimited(conv.budgetUsd)) out.push('budget')
  for (const key of LIMIT_KEYS) if (isUnlimited(limitOf(conv, settings, key))) out.push(key)
  return out
}

// ---- 知らせ（止めない。人に知らせるだけ） ----

/** 同じ条件で、この回数ごとに続けて不合格になったら知らせる（3 回・6 回・9 回…） */
export const REPEAT_FAIL_STEP = 3
/** 予算が無制限の実行で、使った額がこの額を超えるたびに知らせる（米ドル） */
export const COST_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]

const watchKey = (w: Pick<RunWatch, 'kind' | 'taskId' | 'count' | 'usd'>): string => (w.kind === 'cost' ? `cost:${w.usd}` : `repeat:${w.taskId}:${w.count}`)

/** 実行の様子から、まだ出していない知らせを作る。budgetUnlimited のときだけ、費用の知らせを出す */
export function newWatches(run: Pick<RunRecord, 'board' | 'watch'>, costUsd: number, budgetUnlimited: boolean, now: number): RunWatch[] {
  const seen = new Set((run.watch ?? []).map(watchKey))
  const out: RunWatch[] = []
  for (const s of run.board ?? []) {
    const count = s.failStreak ?? 0
    if (count < REPEAT_FAIL_STEP || count % REPEAT_FAIL_STEP !== 0) continue
    const w: RunWatch = { kind: 'repeat_fail', taskId: s.taskId, count, at: now }
    if (!seen.has(watchKey(w))) out.push(w)
  }
  if (budgetUnlimited && Number.isFinite(costUsd)) {
    const step = [...COST_STEPS].reverse().find((usd) => costUsd >= usd)
    if (step !== undefined && !(run.watch ?? []).some((w) => w.kind === 'cost' && (w.usd ?? 0) >= step)) out.push({ kind: 'cost', usd: step, at: now })
  }
  return out
}

/** 画面の上に出す知らせ：動いている実行の、まだ閉じていないもの（実行ごとに、いちばん新しいもの。新しい実行から 3 つ） */
export function watchNotices(conversations: Conversation[]): { conv: Conversation; run: RunRecord; watch: RunWatch }[] {
  const out: { conv: Conversation; run: RunRecord; watch: RunWatch }[] = []
  for (const conv of conversations) {
    for (const run of conv.runs) {
      if (!isRunOpen(run.status)) continue
      const open = (run.watch ?? []).filter((w) => !w.noticed)
      if (open.length > 0) out.push({ conv, run, watch: open[open.length - 1] })
    }
  }
  return out.sort((a, b) => b.watch.at - a.watch.at).slice(0, 3)
}
