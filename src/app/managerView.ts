import { mcpPaid, mcpReach, mcpWrites, type McpReach, type McpServerView } from './mcp'
import { isBrowserNeed, isEngineNeed, meetsNeed, OWN_MCP } from '../engine/team'
import { agentImageVia, isAgentSeat, SEAT_BROWSER_CALLS, SEAT_ROUND_TOKENS, taskAccess, criteriaOf, hasAbility, managerSetup, MEDIA_NEEDS, parseReview, plannedImages, plannedMedia, type MediaNeed, rejectionText, type CriterionVerdict, type Entry, type ModeConfig, type Plan, type PlanTask, type Review, type Seat, type SeatCard, type TaskState } from '../engine'
import type { RunRecord } from './types'

// マネージャー型の画面のための計算（状態は持たない）：いまの段階、だれが何をしているか、時系列の流れ、計画の図の並べ方、まとめ。

/** 実行の段階。画面の上の「指揮の流れ」で、どこまで進んだかを見せる */
export type Phase = 'plan' | 'approve' | 'work' | 'report' | 'done'
export const PHASES: Phase[] = ['plan', 'approve', 'work', 'report', 'done']

/** いまの段階。止まった・失敗した実行は、止まったところの段階のまま（halted が true） */
export function phaseOf(run: RunRecord, entries: Entry[]): { phase: Phase; halted: boolean } {
  const halted = run.status === 'stopped' || run.status === 'failed' || run.status === 'budget_exceeded'
  if (run.status === 'completed') return { phase: 'done', halted: false }
  if (!run.plan) return { phase: 'plan', halted }
  if (run.status === 'awaiting_approval') return { phase: 'approve', halted: false }
  if (!run.board) return { phase: 'approve', halted }
  if (entries.some((e) => e.kind === 'report')) return { phase: 'report', halted }
  const open = run.board.some((s) => s.status !== 'done' && s.status !== 'aborted')
  return { phase: open || halted ? 'work' : 'report', halted }
}

/** 席の、マネージャー型での役回り：指揮（マネージャー）・作業・レビュー（別の会社のレビュー） */
export type SeatPart = 'lead' | 'work' | 'review'

export function partOf(config: ModeConfig, seats: Seat[], seatId: string | null): SeatPart | undefined {
  const setup = managerSetup(config, seats)
  if (!setup || !seatId) return undefined
  if (setup.manager.id === seatId) return 'lead'
  if (setup.reviewer?.id === seatId) return 'review'
  return setup.workers.some((w) => w.id === seatId) ? 'work' : undefined
}

/** いま、だれが、何をしているか（生成中の発言から） */
export interface Doing {
  seatName: string
  part: SeatPart | undefined
  /** plan＝計画 ／ task＝作業 ／ review＝確認 ／ xreview＝差分のレビュー ／ report＝最終報告 */
  what: 'plan' | 'task' | 'review' | 'xreview' | 'report'
  taskId?: string
  /** エージェントが、いまやっていること（分かるとき） */
  activity?: string
}

const isCrossReview = (e: Entry): boolean => e.kind === 'review' && (e.stepId ?? '').startsWith('xreview-')

export function nowDoing(run: RunRecord, entries: Entry[], config: ModeConfig, seats: Seat[]): Doing[] {
  if (run.status !== 'running') return []
  const out: Doing[] = entries
    .filter((e) => e.status === 'streaming' && e.seatId !== null)
    .map((e) => ({
      seatName: e.speakerName,
      part: partOf(config, seats, e.seatId),
      what: e.kind === 'plan' ? 'plan' : e.kind === 'report' ? 'report' : e.kind === 'review' ? (isCrossReview(e) ? 'xreview' : 'review') : 'task',
      ...(e.taskId ? { taskId: e.taskId } : {}),
      ...(e.taskId ? { activity: run.board?.find((s) => s.taskId === e.taskId)?.activity } : {}),
    }))
  return out
}

/** 時系列の流れの1行 */
export interface TimelineItem {
  id: string
  at: number
  seatName: string
  part: SeatPart | undefined
  what: Doing['what']
  taskId?: string
  attempt?: number
  /** running＝いま動いている ／ ok＝終わった ／ pass・reject＝確認の結果 ／ unreadable＝確認結果を読めなかった ／ error・aborted */
  state: 'running' | 'ok' | 'pass' | 'reject' | 'unreadable' | 'error' | 'aborted'
}

/** マネージャーの確認の発言を、判定として読む（その作業の完成の条件の数と、厳しさで） */
export function verdictOf(entry: Entry, task: PlanTask | undefined, config: ModeConfig): Review | null {
  return parseReview(entry.content, task ? criteriaOf(task.doneCriteria).length : 0, config.strictness ?? 'normal')
}

export function timelineOf(entries: Entry[], plan: Plan | undefined, config: ModeConfig, seats: Seat[]): TimelineItem[] {
  return entries
    .filter((e) => e.seatId !== null)
    .map((e): TimelineItem => {
      const what: Doing['what'] = e.kind === 'plan' ? 'plan' : e.kind === 'report' ? 'report' : e.kind === 'review' ? (isCrossReview(e) ? 'xreview' : 'review') : 'task'
      let state: TimelineItem['state'] = e.status === 'streaming' ? 'running' : e.status === 'error' ? 'error' : e.status === 'aborted' ? 'aborted' : 'ok'
      if (state === 'ok' && what === 'review') {
        const verdict = verdictOf(
          e,
          plan?.tasks.find((t) => t.id === e.taskId),
          config,
        )
        state = verdict ? (verdict.pass ? 'pass' : 'reject') : 'unreadable'
      }
      return { id: e.id, at: e.createdAt, seatName: e.speakerName, part: partOf(config, seats, e.seatId), what, ...(e.taskId ? { taskId: e.taskId } : {}), ...(e.attempt ? { attempt: e.attempt } : {}), state }
    })
}

/** その作業の、差し戻しの記録（古い順）：何回目の確認で、どんな理由で戻したか */
export function rejectionsOf(task: PlanTask, entries: Entry[], config: ModeConfig): { entryId: string; attempt: number; seatName: string; text: string }[] {
  const criteria = criteriaOf(task.doneCriteria)
  const out: { entryId: string; attempt: number; seatName: string; text: string }[] = []
  for (const e of entries) {
    if (e.kind !== 'review' || e.taskId !== task.id || e.status !== 'done' || isCrossReview(e)) continue
    const verdict = verdictOf(e, task, config)
    if (verdict && !verdict.pass) out.push({ entryId: e.id, attempt: e.attempt ?? 1, seatName: e.speakerName, text: rejectionText(criteria, verdict) || verdict.reason })
  }
  return out
}

/** 条件ごとの表示：条件の文と、判定（まだなら、無い） */
export function criteriaRows(task: PlanTask, state: TaskState | undefined): { text: string; verdict?: CriterionVerdict }[] {
  return criteriaOf(task.doneCriteria).map((text, i) => ({ text, ...(state?.verdicts?.[i] ? { verdict: state.verdicts[i] } : {}) }))
}

// ---- 計画の図 ----

export interface GraphNode {
  id: string
  /** 左からの列（先に終わっている必要がある作業の、いちばん深いものの、次の列） */
  col: number
  /** 列の中での、上からの位置 */
  row: number
}

export interface PlanGraph {
  nodes: GraphNode[]
  edges: { from: string; to: string }[]
  cols: number
  rows: number
}

/** 計画を、左から右への図に並べる（先に終わる作業が、左）。循環があれば、そこは 0 列目として扱う */
export function planGraph(plan: Plan): PlanGraph {
  const byId = new Map(plan.tasks.map((t) => [t.id, t]))
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const known = depth.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return 0
    visiting.add(id)
    const task = byId.get(id)
    const d = task ? task.dependsOn.filter((dep) => byId.has(dep)).reduce((n, dep) => Math.max(n, depthOf(dep) + 1), 0) : 0
    visiting.delete(id)
    depth.set(id, d)
    return d
  }
  const perCol = new Map<number, number>()
  const nodes = plan.tasks.map((t) => {
    const col = depthOf(t.id)
    const row = perCol.get(col) ?? 0
    perCol.set(col, row + 1)
    return { id: t.id, col, row }
  })
  const edges = plan.tasks.flatMap((t) => t.dependsOn.filter((dep) => byId.has(dep)).map((dep) => ({ from: dep, to: t.id })))
  return { nodes, edges, cols: Math.max(0, ...nodes.map((n) => n.col)) + 1, rows: Math.max(0, ...perCol.values()) }
}

// ---- まとめ（最終報告の頭に出す） ----

export interface RunSummary {
  tasks: number
  /** 合格して終わった作業 */
  passed: number
  /** 差し戻しの上限に達して、不合格のまま採用した作業 */
  forced: number
  /** 確認結果を読めず、人の判断で採用した作業 */
  acceptedUnverified: number
  aborted: number
  rejects: number
  /** 完成の条件：満たした数と、全部の数（確認した作業のぶん） */
  criteriaMet: number
  criteriaTotal: number
}

export function runSummary(plan: Plan, board: TaskState[]): RunSummary {
  const summary: RunSummary = { tasks: plan.tasks.length, passed: 0, forced: 0, acceptedUnverified: 0, aborted: 0, rejects: 0, criteriaMet: 0, criteriaTotal: 0 }
  for (const task of plan.tasks) {
    const state = board.find((s) => s.taskId === task.id)
    if (!state) continue
    summary.rejects += state.rejects
    if (state.status === 'aborted') summary.aborted++
    else if (state.status === 'done' && state.forced) summary.forced++
    else if (state.status === 'done' && state.acceptedUnverified) summary.acceptedUnverified++
    else if (state.status === 'done') summary.passed++
    if (state.verdicts) {
      summary.criteriaTotal += state.verdicts.length
      summary.criteriaMet += state.verdicts.filter((v) => v.met).length
    }
  }
  return summary
}

// ---- 要る機能と、画像の費用の見込み（計画の承認の画面） ----

/** 1つの作業の、要る機能ごとの突き合わせ：担当の作業者が持っているか。持っていなければ、持っている作業者（いなければ、空） */
export interface NeedRow {
  need: string
  ok: boolean
  /** その機能を持っている、ほかの作業者の名前 */
  others: string[]
  /** 人が、この作業では使わないと外した（ネット・MCP） */
  revoked?: boolean
}

export function needRows(task: PlanTask, cards: SeatCard[] | undefined): NeedRow[] {
  if (!cards) return []
  const mine = cards.find((c) => c.seatId === task.seatId)
  return (task.needs ?? []).map((need) => {
    const revoked = task.revoked?.includes(need) === true
    return {
      need,
      ok: !revoked && meetsNeed(mine, need, task),
      others: revoked ? [] : cards.filter((c) => c.seatId !== task.seatId && meetsNeed(c, need, task)).map((c) => c.name),
      ...(revoked ? { revoked: true } : {}),
    }
  })
}

/** 計画の承認の画面の、ネット・MCP の行（エージェントの作業者で、名刺にあるものだけ） */
export interface AccessRow {
  need: string
  /** own＝自分の MCP（利用者が CLI に登録したもの。0.6.0） */
  kind: 'network' | 'mcp' | 'own' | 'browser' | 'engine'
  /** 許している（人が外していない） */
  granted: boolean
  /** MCP：書き込みのできる道具がある */
  write?: boolean
  /** MCP：local・external・browser */
  reach?: McpReach
  /** MCP：回数で料金がかかる */
  paid?: boolean
  /** ブラウザで、外のサイトも開ける（ネットも許したとき） */
  outside?: boolean
  /** ネットの向こうのサービスだが、ネットを許していないので、使えない */
  blocked?: boolean
}

export function accessRows(task: PlanTask, cards: SeatCard[] | undefined, servers: McpServerView[] | undefined): AccessRow[] {
  const card = cards?.find((c) => c.seatId === task.seatId)
  if (card?.kind !== 'agent') return []
  const needs = (task.needs ?? []).filter((n) => (n === 'network' || n.startsWith('mcp:') || isBrowserNeed(n) || isEngineNeed(n)) && hasAbility(card, n))
  const granted = (n: string): boolean => !(task.revoked ?? []).includes(n)
  const network = needs.includes('network') && granted('network')
  const own: AccessRow[] = (card.ownMcp ?? []).map((name) => ({ need: OWN_MCP + name, kind: 'own' as const, granted: granted(OWN_MCP + name) }))
  return [...needs.map((need): AccessRow => {
    if (need === 'network') return { need, kind: 'network' as const, granted: granted(need) }
    if (isBrowserNeed(need)) return { need, kind: 'browser' as const, granted: granted(need), ...(need === 'browser:web' ? { outside: true } : {}) }
    if (isEngineNeed(need)) return { need, kind: 'engine' as const, granted: granted(need) }
    const server = servers?.find((s) => s.name.toLowerCase() === need.slice(4).toLowerCase())
    const reach = server ? mcpReach(server) : undefined
    return {
      need,
      kind: 'mcp' as const,
      granted: granted(need),
      ...(server ? { write: mcpWrites(server), paid: mcpPaid(server) } : {}),
      ...(reach ? { reach } : {}),
      ...(reach === 'browser' && network ? { outside: true } : {}),
      ...(reach === 'external' && !network ? { blocked: true } : {}),
    }
  }), ...own]
}

/** 外す・戻す（revoked を足し引きする） */
export function toggleRevoked(task: PlanTask, need: string, granted: boolean): string[] | undefined {
  const rest = (task.revoked ?? []).filter((n) => n !== need)
  const next = granted ? rest : [...rest, need]
  return next.length > 0 ? next : undefined
}

/** 1つの作業で作る画像の見込み。billing：key＝アプリのキー（料金がかかる。計画の承認が、このお金の承認）／subscription＝契約の枠／approval＝1枚ごとに人が承認 */
export interface ImageEstimate {
  taskId: string
  count: number
  billing: 'key' | 'subscription' | 'approval'
  /** 見込みの額（米ドル。分かるときだけ） */
  usd?: number
  /** 0.6.13（C）：使う画像のモデル（アプリのキーで作るとき。分かるときだけ） */
  model?: string
}

/** 1つの作業で作る、曲・3D・動画の見込み（チャットの道具で作る。1回ごとに人が承認する） */
export interface MediaEstimate {
  taskId: string
  need: MediaNeed
  count: number
  /** 見込みの額（米ドル。分かるときだけ） */
  usd?: number
  /** 0.6.9（A）：key＝作業者がアプリのキーで作る（計画の承認が、この額の承認）／approval＝チャットの道具（1回ごとに人が承認） */
  billing: 'key' | 'approval'
}

export function mediaEstimates(plan: Plan): MediaEstimate[] {
  const out: MediaEstimate[] = []
  for (const task of plan.tasks) {
    const card = plan.cards?.find((c) => c.seatId === task.seatId)
    for (const need of MEDIA_NEEDS) {
      const count = plannedMedia(task, need)
      const gen = card?.gen?.[need]
      if (count === 0 || !gen || !hasAbility(card, need)) continue
      out.push({ taskId: task.id, need, count, billing: card?.kind === 'agent' ? 'key' : 'approval', ...(gen.priceUsd !== undefined ? { usd: count * gen.priceUsd } : {}) })
    }
  }
  return out
}

/** 0.6.9（C）：API キーのチャットの作業者が、内蔵ブラウザで読む画面の写しの見込み（写しの枚数だけ、入力のトークンの料金がかかる） */
export interface BrowserEstimate {
  taskId: string
  /** 道具を呼ぶ回数の上限（1回の呼び出しで） */
  maxCalls: number
  /** 入力のトークンの多めの見込み（0.6.13：道具の行き来1回 約 8,000 トークン × 回数。前は、写しの枚数だけで見ていて、少なすぎた） */
  tokens: number
  /** 0.6.13（B3）：その席のモデルの入力の単価で数えた、多めの額（米ドル。単価が分かるときだけ。キャッシュは数えない） */
  usd?: number
}

/**
 * 0.6.13（D・ISSUES 324）：確認（レビュー）のつもりで置いたらしいエージェントの席（名前か役割に「確認・レビュー」など）で、計画で作業を任されたもの。
 * エージェントは確認の席になれないので、承認の画面で知らせる
 */
export function agentsMeantAsReviewers(seats: Seat[], tasks: PlanTask[]): string[] {
  return seats.filter((s) => isAgentSeat(s) && /確認|レビュー|検査|チェック|review|check/i.test(`${s.name} ${s.role ?? ''}`) && tasks.some((t) => t.seatId === s.id)).map((s) => s.name)
}

/** 0.6.13（B）：API キーのチャットの席に任せた、外のサイトの内蔵ブラウザの作業で、代わりに任せられる契約のエージェントの名前（いなければ、空） */
export function browserAgentsFor(task: PlanTask, plan: Plan): string[] {
  const card = plan.cards?.find((c) => c.seatId === task.seatId)
  if (card?.kind !== 'chat' || !taskAccess(task, card).browser) return []
  return (plan.cards ?? []).filter((c) => c.kind === 'agent' && c.abilities.includes('browser:web')).map((c) => c.name)
}

export function browserEstimates(plan: Plan): BrowserEstimate[] {
  const out: BrowserEstimate[] = []
  for (const task of plan.tasks) {
    const card = plan.cards?.find((c) => c.seatId === task.seatId)
    if (card?.kind !== 'chat' || !taskAccess(task, card).browser) continue
    const tokens = SEAT_BROWSER_CALLS * SEAT_ROUND_TOKENS
    out.push({ taskId: task.id, maxCalls: SEAT_BROWSER_CALLS, tokens, ...(card.inputPriceUsd !== undefined ? { usd: tokens * card.inputPriceUsd } : {}) })
  }
  return out
}

export function imageEstimates(plan: Plan): ImageEstimate[] {
  const out: ImageEstimate[] = []
  for (const task of plan.tasks) {
    const count = plannedImages(task)
    const card = plan.cards?.find((c) => c.seatId === task.seatId)
    if (count === 0 || !card?.image || !hasAbility(card, 'image')) continue
    // 0.6.9（A）：エージェントは、自前の機能か、アプリのキー（中継の道具）か。計画の imageTool で決める
    const via = card.kind === 'agent' ? agentImageVia(task, card) : undefined
    // 0.6.13（C）：計画で、この作業の画像のモデルを決めてあれば、その名前と単価（アプリのキーで作るときだけ）
    const chosen = plan.imageChoices?.find((c) => c.key === task.imageModel)
    const appModel = via === 'app' || card.kind === 'chat'
    const image =
      via === 'app' && card.appGen?.image
        ? { billing: 'key' as const, priceUsd: chosen?.spec ? chosen.priceUsd : card.appGen.image.priceUsd, model: chosen?.spec ? chosen.label : card.appGen.image.model }
        : { ...card.image, ...(card.kind === 'chat' && chosen ? { priceUsd: chosen.priceUsd, model: chosen.label } : {}) }
    const usd = image.billing === 'subscription' || image.priceUsd === undefined ? undefined : count * image.priceUsd
    out.push({ taskId: task.id, count, billing: image.billing, ...(usd !== undefined ? { usd } : {}), ...(appModel && image.model ? { model: image.model } : {}) })
  }
  return out
}
