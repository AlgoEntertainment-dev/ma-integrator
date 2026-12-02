import { describe, expect, it } from 'vitest'
import { codexQuota, createAgentParser, type Entry } from '../engine'
import type { Conversation } from './types'
import { costCsv, costRows, liveQuotas, QUOTA_STALE_MS, quotaViews, toolCostRows } from './usage'

const ai = (id: string, extra: Partial<Entry>): Entry =>
  ({ id, runId: 'r', seatId: 's1', speakerName: 'A', kind: 'message', status: 'done', content: '', createdAt: Date.UTC(2026, 10, 20, 3), ...extra }) as Entry

const conv = (id: string, title: string, entries: Entry[]): Conversation => ({ id, title, entries, runs: [], seats: [] }) as unknown as Conversation

describe('0.6.17：費用の内訳', () => {
  const c1 = conv('c1', '一つ目', [
    ai('a', { providerId: 'anthropic', modelId: 'claude-opus-5-5', costUsd: 0.5, usage: { promptTokens: 100, completionTokens: 10 }, tools: [{ name: 'image_gen', status: 'done', costUsd: 0.2 } as never] }),
    ai('b', { providerId: 'openai', modelId: 'gpt-x', costUsd: 0.25, costEstimated: true, searchCount: 2, searchCostUsd: 0.02 }),
    { ...ai('u', {}), seatId: null } as Entry,
  ])
  const c2 = conv('c2', '二つ目', [
    ai('c', { providerId: 'cli', modelId: 'claude', costUsd: 0, subscription: true, speakerName: 'B', createdAt: Date.UTC(2026, 9, 2, 3) }),
    ai('d', { providerId: 'anthropic', modelId: 'claude-opus-5-5', costUsd: undefined, rewound: 'rw1' }),
  ])

  it('会話・会社・月ごとにまとめる（人の発言は数えない。畳んだ発言も、料金はかかったので数える）', () => {
    const byConv = costRows([c1, c2], 'conversation')
    expect(byConv.map((r) => [r.label, r.calls, r.costUsd])).toEqual([
      ['一つ目', 2, 0.75],
      ['二つ目', 2, 0],
    ])
    expect(byConv[1].unpricedCalls).toBe(1)
    expect(byConv[1].subscriptionCalls).toBe(1)
    const byProvider = costRows([c1, c2], 'provider', undefined, (k) => (k === 'anthropic' ? 'Anthropic' : undefined))
    expect(byProvider.map((r) => r.label)).toEqual(['Anthropic', 'openai', 'Claude Code'])
    expect(costRows([c1, c2], 'month').map((r) => r.key)).toEqual(['2026-11', '2026-10'])
    // 期間で絞る
    expect(costRows([c1, c2], 'conversation', Date.UTC(2026, 10, 1)).map((r) => r.label)).toEqual(['一つ目', '二つ目'])
    expect(costRows([c1, c2], 'conversation', Date.UTC(2026, 10, 1))[1].calls).toBe(1)
  })

  it('道具ごとの内訳は、合計に二重に足さない（別の表）', () => {
    expect(toolCostRows([c1, c2])).toEqual([
      { key: 'image_gen', calls: 1, costUsd: 0.2 },
      { key: 'web_search', calls: 2, costUsd: 0.02 },
    ])
  })

  it('CSV は、BOM 付き・カンマや引用符を囲む', () => {
    const csv = costCsv(costRows([conv('x', 'a,"b"', [ai('a', { costUsd: 1 })])], 'conversation'), ['会話', '回数', '入力', '出力', '費用', '見積もり', '不明', '契約'])
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv).toContain('"a,""b""",1,0,0,1.000000,0,0,0')
  })
})

describe('0.6.17：契約の枠', () => {
  it('Claude Code の rate_limit_event を、いちばん新しいものだけ控える（allowed でも、戻る時刻が分かる）', () => {
    const p = createAgentParser('claude')
    p.push(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.8, resetsAt: 1800000000 } }))
    p.push(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', resetsAt: 1800100000 } }))
    expect(p.summary().quota).toEqual({ type: 'seven_day', status: 'allowed', resetsAt: 1800100000 })
  })

  it('Codex CLI は、出力に rate_limits があったときだけ読む（無ければ分からない）', () => {
    expect(codexQuota({ type: 'turn.completed', usage: {} })).toBeUndefined()
    const q = codexQuota({ type: 'token_count', rate_limits: { primary: { used_percent: 42, window_minutes: 300, resets_in_seconds: 600 }, secondary: { used_percent: 10, window_minutes: 10080 } } }, 1_000_000)
    expect(q).toEqual({ type: 'window_300', status: 'allowed', utilization: 0.42, resetsAt: 1600 })
    const p = createAgentParser('codex')
    p.push(JSON.stringify({ type: 'thread.started', thread_id: 't' }))
    expect(p.summary().quota).toBeUndefined()
  })

  it('CLI ごとに、いちばん新しい知らせ。上限に当たったエラーも読む。無いものは「分からない」で並べる', () => {
    const c = conv('c', 't', [
      ai('a', { quota: { kind: 'claude', type: 'five_hour', status: 'allowed', resetsAt: 100 }, createdAt: 1 }),
      ai('b', { status: 'error', error: 'agent_usage_limit[claude] five_hour 200: limit', createdAt: 2 }),
    ])
    expect(quotaViews([c])).toEqual([{ kind: 'claude', type: 'five_hour', status: 'rejected', resetsAt: 200, seenAt: 2 }, { kind: 'codex' }])
  })
})

describe('0.6.36：いつも見える「契約の残り」', () => {
  const now = 1_000_000_000_000
  it('分かったものだけ。枠が戻った（戻る時刻を過ぎた）ものと、戻る時刻が分からず古いものは出さない', () => {
    const c = conv('c', 'x', [
      ai('a', { quota: { kind: 'claude', type: 'five_hour', status: 'allowed', utilization: 0.72, resetsAt: now / 1000 + 3600 }, createdAt: now - 1000 }),
      ai('b', { quota: { kind: 'codex', type: 'window_300', status: 'allowed', utilization: 0.5, resetsAt: now / 1000 - 10 }, createdAt: now - 1000 }),
      ai('c', { quota: { kind: 'copilot', type: 'unknown', status: 'allowed_warning' }, createdAt: now - QUOTA_STALE_MS - 1 }),
    ])
    expect(liveQuotas([c], now).map((q) => [q.kind, q.utilization])).toEqual([['claude', 0.72]])
    // 戻る時刻が分からなくても、新しい知らせなら出す
    const d = conv('d', 'y', [ai('d', { quota: { kind: 'codex', type: 'unknown', status: 'allowed_warning' }, createdAt: now - 60_000 })])
    expect(liveQuotas([d], now).map((q) => q.kind)).toEqual(['codex'])
    // 知らせが1つも無ければ、何も出さない（「分からない」の行も出さない）
    expect(liveQuotas([conv('e', 'z', [])], now)).toEqual([])
  })
})
