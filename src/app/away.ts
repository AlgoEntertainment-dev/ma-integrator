import type { Conversation, RunRecord } from './types'

// 0.6.65：留守のあいだに（自動で動いた回のまとめ）。決まった時間・出来事で動いた回のうち、まだ見たことにしていないものを、
// 新しい順に並べる。あなたを待っているもの（承認・判断・失敗・取り込み）を、先に数える。
// 見たことにする（awaySeen）は、会話の記録に残す（どの画面でも、同じまとめになる）。動いている回は、見たことにしない

export interface AwayItem {
  convId: string
  convTitle: string
  runId: string
  at: number
  /** time＝決まった時間／event＝出来事 */
  trigger: 'time' | 'event'
  /** 送った依頼の1行目 */
  request: string
  status: RunRecord['status']
  /** 終わっていない作業の数（計画のある回だけ） */
  unfinished: number
  /** ドルでかかった額（契約の枠の分は 0） */
  costUsd: number
  /** あなたを待っている */
  needsYou: boolean
}

/** 人を待っている・人が見るべき状態 */
const WAITING = new Set<RunRecord['status']>(['awaiting_approval', 'awaiting_decision', 'failed', 'interrupted', 'budget_exceeded'])

export function awayItems(conversations: Conversation[]): AwayItem[] {
  const out: AwayItem[] = []
  for (const conv of conversations) {
    for (const run of conv.runs) {
      if (!run.scheduled || run.awaySeen) continue
      const entries = conv.entries.filter((e) => e.runId === run.id)
      const request = (entries.find((e) => e.seatId === null)?.content ?? '').split('\n').find((l) => l.trim())?.trim().slice(0, 120) ?? ''
      const unfinished = (run.board ?? []).filter((s) => s.status !== 'done').length
      const costUsd = entries.reduce((sum, e) => sum + (typeof e.costUsd === 'number' && Number.isFinite(e.costUsd) ? e.costUsd : 0), 0)
      const unmerged = run.status === 'completed' && !!run.board?.some((s) => !!s.agent?.branch) && (!run.integration || run.integration.status === 'pending')
      out.push({
        convId: conv.id,
        convTitle: conv.title,
        runId: run.id,
        at: run.startedAt,
        trigger: run.trigger === 'event' ? 'event' : 'time',
        request,
        status: run.status,
        unfinished: run.status === 'running' ? 0 : unfinished,
        costUsd,
        needsYou: WAITING.has(run.status) || unmerged || (run.status === 'completed' && unfinished > 0),
      })
    }
  }
  return out.sort((a, b) => b.at - a.at)
}

/** 見たことにしてよい回（動いていないもの） */
export const awaySeeable = (items: AwayItem[]): AwayItem[] => items.filter((i) => i.status !== 'running')
