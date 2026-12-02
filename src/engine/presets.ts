import {
  COMPARE_CUE,
  COMPARE_INSTRUCTION,
  debateInstruction,
  independentRoundInstruction,
  pipelineInstruction,
  SUMMARY_CUE,
  SUMMARY_INSTRUCTION,
} from './prompts'
import { isAgentSeat } from './agents'
import type { ModeConfig, ResolvedMode, Seat, Step, View } from './types'

export const LIMITS = {
  minRounds: 1,
  maxRounds: 5,
  defaultRounds: 2,
  minRejects: 0,
  // 0.6.14：数で決めるときも、99 回まで入れられる（「無制限」は UNLIMITED）
  maxRejects: 99,
  defaultRejects: 2,
  defaultBudgetUsd: 0.5,
  /** すべての呼び出しに付ける出力上限（max_tokens）の既定値 */
  defaultMaxTokens: 4096,
  minMaxTokens: 16,
  /** 出力上限が「自動」のとき、予算に合わせて上限を下げてよい、いちばん小さい値。これに届かなければ、呼び出しを始めない */
  minAutoTokens: 1024,
  /** 通信の一時的な失敗のあと、やり直すまでに空ける間（ミリ秒）。この数だけ、やり直す（自動のやり直しは、1回まで） */
  retryDelaysMs: [1500],
  /** 1回の発言の中で、道具を呼べる回数の上限 */
  maxToolCalls: 10,
} as const

/**
 * 0.6.14：上限の「無制限」。設定と会話には、この値で残す（JSON に Infinity は書けない）。
 * エンジンの中では、limitValue で Infinity にして数える（上限に当たらない）
 */
export const UNLIMITED = -1
export const isUnlimited = (v: unknown): boolean => v === UNLIMITED
/** 残してある上限を、数えるための値にする（無制限は Infinity） */
export const limitValue = (v: number): number => (v === UNLIMITED ? Infinity : v)

/** 0.6.14：道具の回数の上限（1回の発言・1つの作業の中）。チャットの席の道具と、内蔵ブラウザの道具（チャットの席の作業・動かして確かめる） */
export const TOOL_LIMITS = {
  seatCalls: { min: 1, max: 200, default: 10 },
  browserCalls: { min: 1, max: 500, default: 30 },
} as const

export const DEFAULT_MODE: ModeConfig = {
  parallel: false,
  debate: false,
  roles: 'off',
  rounds: LIMITS.defaultRounds,
  summarizerSeatId: null,
  managerSeatId: null,
  maxRejects: LIMITS.defaultRejects,
}

const clampInt = (v: number, min: number, max: number, fallback: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback

export const clampRounds = (v: number): number =>
  clampInt(v, LIMITS.minRounds, LIMITS.maxRounds, LIMITS.defaultRounds)

export const clampRejects = (v: number): number =>
  v === UNLIMITED ? UNLIMITED : clampInt(v, LIMITS.minRejects, LIMITS.maxRejects, LIMITS.defaultRejects)

/** 0.6.14：見込みを出すときの、差し戻しの回数。無制限のときは、既定の回数で見込む（承認の画面に、そう書く） */
export const estimateRejects = (v: number): number => (v === UNLIMITED ? LIMITS.defaultRejects : clampRejects(v))

/** チェックの組み合わせから、実際に動くモードを1つに決める。 */
export function resolveMode(config: ModeConfig, seatCount: number): ResolvedMode {
  if (config.roles === 'manager') return 'manager'
  if (config.roles === 'pipeline') return 'pipeline'
  if (config.debate) return config.parallel ? 'parallel_debate' : 'debate'
  // チェックなしでも、席が2つ以上なら並列として扱う
  return seatCount >= 2 ? 'parallel' : 'single'
}

/** 設定の変更を反映し、同時に選べない組み合わせを解消する。 */
export function applyModeChange(config: ModeConfig, change: Partial<ModeConfig>): ModeConfig {
  const next = { ...config, ...change }
  // 議論と役割分担は同時に選べない。あとから選んだほうを残す
  if (change.debate) next.roles = 'off'
  else if (change.roles && change.roles !== 'off') next.debate = false
  // 流れ作業は必ず順番なので、並列のチェックを無効にする
  if (next.roles === 'pipeline') next.parallel = false
  next.rounds = clampRounds(next.rounds)
  next.maxRejects = clampRejects(next.maxRejects)
  // 確認の厳しさ：知らない値と、既定（ふつう）は、書かない
  if (next.strictness !== 'lenient' && next.strictness !== 'strict') delete next.strictness
  // 新しい「並列」は、マネージャー型の仕組みで動かす（マネージャー型でないなら、外す）
  if (next.direct !== true || next.roles !== 'manager') delete next.direct
  return next
}

/** まとめ役が使えるモードか（並列と議論） */
export const summarizerAllowed = (mode: ResolvedMode): boolean =>
  mode === 'parallel' || mode === 'debate' || mode === 'parallel_debate'

/** そのモードで、席に記録のどこまでを見せるか */
export const viewForMode = (mode: ResolvedMode): View => (mode === 'parallel' ? 'own' : 'all')

export type RunBlocker =
  | 'no_seats'
  | 'seat_without_model'
  | 'seat_name_invalid'
  | 'debate_needs_two_seats'
  /** エージェントの席は、マネージャー型の作業者にだけなれる */
  | 'agent_needs_manager'
  | 'agent_cannot_manage'

/** 実行できない理由。なければ null。 */
export function validateRun(config: ModeConfig, seats: Seat[]): RunBlocker | null {
  if (seats.length === 0) return 'no_seats'
  if (seats.some((s) => !s.modelId || !s.providerId)) return 'seat_without_model'
  // 表示名は話者ラベルと、マネージャーの計画での担当の指定に使うので、空や重複を許さない
  const names = seats.map((s) => s.name.trim())
  if (names.some((n) => !n) || new Set(names).size !== names.length) return 'seat_name_invalid'
  const mode = resolveMode(config, seats.length)
  if ((mode === 'debate' || mode === 'parallel_debate') && seats.length < 2) return 'debate_needs_two_seats'
  const agents = seats.filter(isAgentSeat)
  if (agents.length > 0) {
    if (mode !== 'manager') return 'agent_needs_manager'
    // マネージャー席（決めていなければ、最初の席）は、エージェントにはできない
    const manager = seats.find((s) => s.id === config.managerSeatId) ?? seats[0]
    // 新しい「並列」では、マネージャーは計画を作らない（全部の席が作業者）
    if (isAgentSeat(manager) && !config.direct) return 'agent_cannot_manage'
    // 「別の会社のレビュー」の席が、作業者と同じ会社のモデルでも、止めない（その作業だけ、ほかの会社のモデルを自動で選ぶ。manager.ts の pickReviewer）
  }
  return null
}

/** 議論のステップ。firstRoundIndependent なら1ラウンド目だけ全席が同時に独立して答える。 */
function debateSteps(config: ModeConfig, seats: Seat[], firstRoundIndependent: boolean): Step[] {
  const total = clampRounds(config.rounds)
  const steps: Step[] = []
  for (let round = 1; round <= total; round++) {
    const independent = firstRoundIndependent && round === 1
    steps.push({
      id: `round-${round}`,
      seatIds: ids(seats),
      order: independent ? 'concurrent' : 'sequential',
      // 議論では全員が全発言を見る。同時のラウンドでは、同じ時点の記録を見るので互いの回答は入らない
      context: { type: 'transcript', view: 'all' },
      instruction: independent ? independentRoundInstruction(total) : debateInstruction(round, total),
      kind: 'message',
      round,
    })
  }
  return steps
}

const ids = (seats: Seat[]): string[] => seats.map((s) => s.id)

function summaryStep(config: ModeConfig, seats: Seat[], mode: ResolvedMode): Step[] {
  const seat = seats.find((s) => s.id === config.summarizerSeatId)
  if (!seat || !summarizerAllowed(mode)) return []
  return [
    {
      id: 'summary',
      seatIds: [seat.id],
      order: 'sequential',
      context: { type: 'transcript', view: 'all' },
      instruction: SUMMARY_INSTRUCTION,
      cue: SUMMARY_CUE,
      kind: 'summary',
    },
  ]
}

/** 「まとめる」のステップの名前 */
export const COMPARE_STEP_ID = 'compare'

/** 並列で答えさせたあとの「まとめる」：まとめ役の席が、全員の回答を見比べて整理する */
export function compareStep(seatId: string): Step {
  return {
    id: COMPARE_STEP_ID,
    seatIds: [seatId],
    order: 'sequential',
    context: { type: 'transcript', view: 'all' },
    instruction: COMPARE_INSTRUCTION,
    cue: COMPARE_CUE,
    kind: 'summary',
  }
}

/**
 * 返事1つだけをやり直すためのステップ：元の発言を出したステップと同じ指示で、その席だけが答える。
 * いまのモードの設定から同じステップを作れないとき（あとでモードや席を変えた）は undefined
 */
export function redoStep(config: ModeConfig, seats: Seat[], stepId: string | undefined, seatId: string): Step | undefined {
  if (!seats.some((s) => s.id === seatId)) return undefined
  const original = stepId === COMPARE_STEP_ID ? compareStep(seatId) : buildSteps(config, seats).find((s) => s.id === stepId && s.seatIds.includes(seatId))
  return original ? { ...original, seatIds: [seatId], order: 'sequential' } : undefined
}

/** モードのプリセット：設定と席からステップの並びを作る。 */
export function buildSteps(config: ModeConfig, seats: Seat[]): Step[] {
  if (seats.length === 0) return []
  const mode = resolveMode(config, seats.length)
  switch (mode) {
    case 'manager':
      // マネージャー型のステップは計画の内容で決まるので、manager.ts が実行しながら作る
      return []
    case 'pipeline':
      // 席を並べた順に1席ずつ。各席は元の依頼と、それまでの席の出力を見る
      return seats.map((seat, i) => ({
        id: `stage-${i + 1}`,
        seatIds: [seat.id],
        order: 'sequential',
        context: { type: 'transcript', view: 'all' },
        instruction: pipelineInstruction(i + 1, seats.length),
        kind: 'message',
      }))
    case 'debate':
    case 'parallel_debate':
      return [...debateSteps(config, seats, mode === 'parallel_debate'), ...summaryStep(config, seats, mode)]
    case 'parallel':
      return [
        {
          id: 'parallel',
          seatIds: ids(seats),
          order: 'concurrent',
          // 並列では、次のターンでも各席は自分の過去の回答だけを見る
          context: { type: 'transcript', view: 'own' },
          kind: 'message',
        },
        ...summaryStep(config, seats, mode),
      ]
    default:
      return [
        {
          id: 'answer',
          seatIds: [seats[0].id],
          order: 'sequential',
          context: { type: 'transcript', view: 'all' },
          kind: 'message',
        },
      ]
  }
}

export interface CallEstimate {
  min: number
  max: number
}

/** 実行前に表示する、AI呼び出しの予定回数。 */
export function countCalls(config: ModeConfig, seats: Seat[]): CallEstimate {
  // マネージャー型は、まず計画（読めなければ出し直しで2回）。作業の回数は計画のあとに分かる
  if (seats.length > 0 && resolveMode(config, seats.length) === 'manager') return { min: 1, max: 2 }
  const n = buildSteps(config, seats).reduce((sum, s) => sum + s.seatIds.length, 0)
  return { min: n, max: n }
}
