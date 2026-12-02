import type { Entry } from './types'

export interface Totals {
  calls: number
  promptTokens: number
  completionTokens: number
  costUsd: number
  /** 料金が分からなかった呼び出しの数 */
  unpricedCalls: number
  /** 料金が推定（トークン数×単価）だった呼び出しの数 */
  estimatedCalls: number
  latencyMs: number
}

/** 発言の集まりから合計を出す（実行ごと・会話ごとの合計に使う）。 */
export function sumTotals(entries: Entry[]): Totals {
  const t: Totals = { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, unpricedCalls: 0, estimatedCalls: 0, latencyMs: 0 }
  for (const e of entries) {
    if (e.seatId === null) continue
    t.calls++
    t.promptTokens += e.usage?.promptTokens ?? 0
    t.completionTokens += e.usage?.completionTokens ?? 0
    t.latencyMs += e.latencyMs ?? 0
    if (e.costUsd === undefined) {
      if (e.status === 'done') t.unpricedCalls++
    } else {
      t.costUsd += e.costUsd
      if (e.costEstimated) t.estimatedCalls++
    }
  }
  return t
}
