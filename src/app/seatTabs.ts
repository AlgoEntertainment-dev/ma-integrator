import { agentKindOf, isAgentSeat, managerSetup, resolveMode, type Entry, type Seat, type TaskState } from '../engine'
import { canSendBack } from './play'
import type { Conversation, RunRecord } from './types'

// 0.6.0（A）：役割ごとのタブ（全体と、作業者の席ごと）。画面の材料だけを作る（状態は変えない）

export type SeatStatus = 'working' | 'reviewing' | 'fixing' | 'waiting' | 'done' | 'idle'

export interface SeatTab {
  seatId: string
  name: string
  /** 受け持ちの作業（いちばん新しい、その席の作業がある実行の） */
  jobs: { id: string; instruction: string }[]
  status: SeatStatus
}

/** 話しかけの届け方（席の種類で決まる）。inject＝その場で（Claude Code の公式の差し込み）／boundary＝区切りで（止めて割り込むこともできる）／chat＝区切りで */
export type SeatDelivery = 'inject' | 'boundary' | 'chat'

/** いま、この席に頼んだら、どうなるか */
export type SeatNextMove = 'live' | 'fix' | 'run' | 'held'

/** その席の作業がある、実行（古い順） */
export const seatRuns = (conv: Conversation, seatId: string): RunRecord[] => conv.runs.filter((r) => r.mode === 'manager' && !!r.plan?.tasks.some((x) => x.seatId === seatId && !x.fix))

const tasksOf = (run: RunRecord, seatId: string): TaskState[] => {
  const mine = new Set((run.plan?.tasks ?? []).filter((x) => x.seatId === seatId && !x.fix).map((x) => x.id))
  return (run.board ?? []).filter((s) => mine.has(s.taskId))
}

function statusOf(run: RunRecord | undefined, seatId: string): SeatStatus {
  if (!run) return 'idle'
  const states = tasksOf(run, seatId)
  if (states.some((s) => s.status === 'working')) return 'working'
  if (states.some((s) => s.status === 'rejected')) return 'fixing'
  if (states.some((s) => s.status === 'reviewing')) return 'reviewing'
  if (states.some((s) => s.status === 'waiting') && run.status !== 'completed') return 'waiting'
  if (states.some((s) => s.status === 'done')) return 'done'
  return 'idle'
}

/** タブの一覧。マネージャー型で、作業者の席があるときだけ（無ければ null。タブを出さない） */
export function seatTabs(conv: Conversation): SeatTab[] | null {
  if (resolveMode(conv.mode, conv.seats.length) !== 'manager') return null
  const workers = managerSetup(conv.mode, conv.seats)?.workers ?? []
  if (workers.length === 0 || conv.runs.length === 0) return null
  return workers.map((seat) => {
    const run = seatRuns(conv, seat.id).at(-1)
    return {
      seatId: seat.id,
      name: seat.name,
      jobs: (run?.plan?.tasks ?? []).filter((x) => x.seatId === seat.id && !x.fix).map((x) => ({ id: x.id, instruction: x.instruction })),
      status: statusOf(run, seat.id),
    }
  })
}

/** 0.6.1（C・見た目の案2）：席の帯の印の様子。asking は、計画の承認や判断を、人に聞いているところ */
export type SeatBarStatus = SeatStatus | 'asking'

/**
 * 席の帯の札に出す様子。役割ごとのタブを出す会話（マネージャー型で、実行を1回でも始めた）だけ。ほかの会話は空（印を出さない）。
 * 作業者は、タブと同じ様子。マネージャーは、いちばん新しいマネージャー型の実行の様子
 */
export function seatBarStatus(conv: Conversation): Map<string, SeatBarStatus> {
  const out = new Map<string, SeatBarStatus>()
  const tabs = seatTabs(conv)
  if (!tabs) return out
  for (const tab of tabs) out.set(tab.seatId, tab.status)
  const manager = managerSetup(conv.mode, conv.seats)?.manager
  const run = conv.runs.filter((r) => r.mode === 'manager' && !r.compare && !r.bench).at(-1)
  if (manager && run && !out.has(manager.id)) {
    const s = run.status
    out.set(manager.id, s === 'running' ? 'working' : s === 'awaiting_approval' || s === 'awaiting_decision' ? 'asking' : s === 'completed' ? 'done' : 'idle')
  }
  return out
}

/** その席のタブに出す記録：その席の発言と、その席への話しかけ（全体の記録にも、同じものが出る） */
export const seatEntries = (conv: Conversation, seatId: string): Entry[] => conv.entries.filter((e) => e.seatId === seatId || e.to === seatId)

/** 前に見たときより新しい、その席の記録の数 */
export const unreadCount = (conv: Conversation, seatId: string, since: number): number =>
  seatEntries(conv, seatId).filter((e) => e.createdAt > since && e.seatId === seatId && e.status !== 'streaming').length

/** 席の種類ごとの届け方 */
export function seatDelivery(seat: Pick<Seat, 'providerId' | 'modelId'>): SeatDelivery {
  if (!isAgentSeat(seat)) return 'chat'
  return agentKindOf(seat) === 'claude' ? 'inject' : 'boundary'
}

/** いま、この席に頼んだら、どうなるか（コアの messageSeat と同じ順で決める） */
export function seatNextMove(conv: Conversation, seatId: string): SeatNextMove {
  const running = conv.runs.find((r) => r.status === 'running' && r.plan && r.board)
  if (running) return tasksOf(running, seatId).some((s) => s.status === 'working' || s.status === 'rejected' || s.status === 'waiting') ? 'live' : 'held'
  if (conv.runs.some((r) => r.status === 'running' || r.status === 'awaiting_approval' || r.status === 'awaiting_decision' || r.status === 'interrupted')) return 'held'
  const last = [...conv.runs].reverse().find((r) => r.mode === 'manager' && r.plan && r.board && !r.compare && !r.bench)
  if (last && tasksOf(last, seatId).some((s) => !!s.agent && canSendBack(last, s))) return 'fix'
  return 'run'
}

/** 「今すぐ割り込む」が使えるか（その席の、エージェントの作業が、いま動いている） */
export function canInterrupt(conv: Conversation, seatId: string): boolean {
  const seat = conv.seats.find((s) => s.id === seatId)
  const running = conv.runs.find((r) => r.status === 'running' && r.board)
  return !!seat && isAgentSeat(seat) && !!running && tasksOf(running, seatId).some((s) => s.status === 'working' && !!s.agent?.key)
}

/** 0.6.35：人がターミナルで引き継げるか（Claude Code・Codex CLI の席の、動いている作業で、まだ引き継いでいないもの） */
export function canHandover(conv: Conversation, seatId: string): boolean {
  const seat = conv.seats.find((s) => s.id === seatId)
  const kind = seat && isAgentSeat(seat) ? agentKindOf(seat) : undefined
  const running = conv.runs.find((r) => r.status === 'running' && r.board)
  if ((kind !== 'claude' && kind !== 'codex') || !running) return false
  const tasks = tasksOf(running, seatId)
  return !tasks.some((s) => !!s.handover) && tasks.some((s) => s.status === 'working' && !!s.agent?.key)
}

/** 0.6.35：その席で、人がターミナルで引き継いでいる作業 */
export function handedOverTask(conv: Conversation, seatId: string): TaskState | undefined {
  const running = conv.runs.find((r) => r.status === 'running' && r.board)
  return running ? tasksOf(running, seatId).find((s) => !!s.handover) : undefined
}

/** 全体のタブから、マネージャーに話しかけられる実行（動いているか、判断待ちの、マネージャー型の実行） */
export const talkableRun = (conv: Conversation): RunRecord | undefined =>
  conv.runs.find((r) => (r.status === 'running' || r.status === 'awaiting_decision') && !!r.plan && !!r.board && !r.direct && !r.compare && !r.bench)
