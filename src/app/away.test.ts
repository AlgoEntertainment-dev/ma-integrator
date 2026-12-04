import { describe, expect, it } from 'vitest'
import { createMockProvider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { awayItems, awaySeeable } from './away'
import { createCore } from './core'
import type { Conversation, RunRecord } from './types'

// 0.6.65：留守のあいだに（自動で動いた回のまとめ）

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  const end = Date.now() + 4000
  while (Date.now() < end) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const run = (id: string, patch: Partial<RunRecord>): RunRecord => ({ id, mode: 'manager', status: 'completed', startedAt: 1, plannedCalls: { min: 1, max: 1 }, ...patch }) as RunRecord

describe('0.6.65：留守のあいだに（計算）', () => {
  it('自動で動いた回だけを、新しい順に。あなたを待っているもの・残り・費用を数える。見たことにしたものは出さない', () => {
    const conv = {
      id: 'c',
      title: '請求書',
      entries: [
        { id: 'e1', runId: 'r1', seatId: null, content: '\n請求書をまとめて\n# 出来事', kind: 'message', status: 'done', createdAt: 1 },
        { id: 'e2', runId: 'r1', seatId: 's', content: '見ました', kind: 'message', status: 'done', createdAt: 2, costUsd: 0.25 },
        { id: 'e3', runId: 'r2', seatId: null, content: 'CI を見て', kind: 'message', status: 'done', createdAt: 3 },
      ],
      runs: [
        run('r0', {}),
        run('r1', { scheduled: true, trigger: 'event', startedAt: 10, board: [{ taskId: 't1', status: 'done', attempts: 1, rejects: 0 }, { taskId: 't2', status: 'aborted', attempts: 1, rejects: 0 }] }),
        run('r2', { scheduled: true, startedAt: 20, status: 'awaiting_approval' }),
        run('r3', { scheduled: true, startedAt: 30, status: 'running' }),
        run('r4', { scheduled: true, startedAt: 5, awaySeen: true }),
      ],
    } as unknown as Conversation
    const items = awayItems([conv])
    expect(items.map((i) => i.runId)).toEqual(['r3', 'r2', 'r1'])
    expect(items[2]).toMatchObject({ trigger: 'event', request: '請求書をまとめて', unfinished: 1, costUsd: 0.25, needsYou: true, convTitle: '請求書' })
    expect(items[1]).toMatchObject({ trigger: 'time', status: 'awaiting_approval', needsYou: true })
    expect(items[0]).toMatchObject({ status: 'running', needsYou: false })
    // 動いている回は、見たことにしない
    expect(awaySeeable(items).map((i) => i.runId)).toEqual(['r2', 'r1'])
  })
})

describe('0.6.65：留守のあいだに（エンジン）', () => {
  it('予約の回は「決まった時間」、出来事の回は「出来事」として並び、見たことにすると消える（動いている回はそのまま）', async () => {
    const mock = createMockProvider({ delayMs: 1, respond: () => ({ text: '見ました', costUsd: 0.001 }) })
    const core = createCore(
      {
        provider: (id) => (id === 'mock' ? mock : undefined),
        storage: memoryStorage(),
        keyReadiness: async () => ({ locked: false, ready: {} }),
        onKeysChanged: () => undefined,
        catalog: bundledOnlyCatalog(),
      },
      () => undefined,
    )
    await core.init()
    const conv = (): Conversation => core.getState().conversations[0]
    const convId = conv().id
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    core.handle({ type: 'schedule_set', convId, schedule: { enabled: true, text: 'CI を見て', times: ['09:00'], days: [0, 1, 2, 3, 4, 5, 6] } })
    core.handle({ type: 'schedule_run', convId })
    await until(() => conv().runs[0]?.status === 'completed', 'scheduled run')
    // ふつうに送った回は、まとめに入らない
    core.handle({ type: 'send', convId, text: '自分で送った' })
    await until(() => conv().runs[1]?.status === 'completed', 'normal run')
    const items = awayItems(core.getState().conversations)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ trigger: 'time', request: 'CI を見て', status: 'completed', needsYou: false })
    core.handle({ type: 'away_seen', runs: [{ convId, runId: items[0].runId }, { convId: 'x', runId: 'y' }] })
    expect(awayItems(core.getState().conversations)).toHaveLength(0)
    expect(conv().runs[0].awaySeen).toBe(true)
    expect(conv().runs[1].awaySeen).toBeUndefined()
  })
})
