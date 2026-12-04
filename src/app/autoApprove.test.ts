import { describe, expect, it } from 'vitest'
import { createMockProvider, UNLIMITED, type Plan, type PlanTask } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { smallPlan } from './autoApprove'
import { createCore } from './core'
import type { Conversation } from './types'

// 0.6.65：小さな計画は、承認を待たずに始める

const task = (id: string, extra: Partial<PlanTask> = {}): PlanTask => ({ id, seatId: 's2', instruction: '書く', doneCriteria: 'ある\n短い\n日本語', dependsOn: [], ...extra })
const plan = (...tasks: PlanTask[]): Plan => ({ tasks })

describe('0.6.65：小さな計画（決まり）', () => {
  it('作業 3 個まで・ファイルと文書だけ・止めて見るが無い・予算あり のときだけ小さい', () => {
    const conv = { budgetUsd: 1 }
    expect(smallPlan(conv, plan(task('t1'), task('t2', { needs: ['files', 'docs'] }), task('t3')))).toBe(true)
    expect(smallPlan(conv, plan(task('t1'), task('t2'), task('t3'), task('t4')))).toBe(false)
    expect(smallPlan(conv, plan())).toBe(false)
    expect(smallPlan(conv, plan(task('t1', { checkpoint: true })))).toBe(false)
    for (const need of ['network', 'web', 'mcp:DB', 'image', 'music', '3d', 'video']) expect(smallPlan(conv, plan(task('t1', { needs: ['files', need] })))).toBe(false)
    expect(smallPlan(conv, plan(task('t1', { sites: ['https://example.com'] })))).toBe(false)
    expect(smallPlan({ budgetUsd: UNLIMITED }, plan(task('t1')))).toBe(false)
    expect(smallPlan({ budgetUsd: 0 }, plan(task('t1')))).toBe(true)
  })
})

describe('0.6.65：小さな計画（エンジン）', () => {
  const planOf = (n: number): string =>
    JSON.stringify({
      tasks: Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, seat: 'AI 2', instruction: '見る', doneCriteria: ['ある', '短い', '日本語'], dependsOn: [] })),
      overallCriteria: ['ある', '短い', '日本語'],
    })

  async function rig(tasks: () => number) {
    const mock = createMockProvider({
      delayMs: 1,
      respond: (req) => {
        const system = String(req.messages[0].content)
        if (system.includes('{"tasks":[')) return planOf(tasks())
        if (system.includes('作業ノート')) return '{"decisions":"","progress":"- 見た","artifacts":""}'
        if (system.includes('"criteria"')) return '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
        if (system.includes('最終報告')) return '最終報告です'
        return '見ました'
      },
    })
    const core = createCore(
      { provider: (id) => (id === 'mock' ? mock : undefined), storage: memoryStorage(), keyReadiness: async () => ({ locked: false, ready: {} }), onKeysChanged: () => undefined, catalog: bundledOnlyCatalog() },
      () => undefined,
    )
    await core.init()
    const conv = (): Conversation => core.getState().conversations[0]
    const convId = conv().id
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    core.handle({ type: 'seat_add', convId })
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[1].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    core.handle({ type: 'mode_set', convId, change: { roles: 'manager' } })
    core.handle({ type: 'budget_set', convId, budgetUsd: 5 })
    const until = async (check: () => boolean): Promise<void> => {
      for (let i = 0; i < 2000 && !check(); i++) await new Promise((res) => setTimeout(res, 5))
      expect(check()).toBe(true)
    }
    return { core, conv, convId, until, last: () => conv().runs.at(-1) }
  }

  it('設定がオフなら、小さくても待つ。オンなら、小さな計画は待たずに最後まで進み、人の承認の数に入れない', async () => {
    const r = await rig(() => 1)
    r.core.handle({ type: 'send', convId: r.convId, text: '見て' })
    await r.until(() => r.last()?.status === 'awaiting_approval')
    r.core.handle({ type: 'run_cancel', convId: r.convId })
    await r.until(() => r.last()?.status === 'stopped')

    r.core.handle({ type: 'settings_update', patch: { autoApproveSmall: true } })
    expect(r.core.getState().settings.autoApproveSmall).toBe(true)
    r.core.handle({ type: 'send', convId: r.convId, text: 'もう一度見て' })
    await r.until(() => r.last()?.status === 'completed')
    expect(r.last()).toMatchObject({ autoApproved: true })
    expect(r.last()?.autoApprove).toBeUndefined()
    expect(r.last()?.effort?.approvals ?? 0).toBe(0)
  })

  it('作業が多い計画・予算が無制限の会話は、オンでも待つ', async () => {
    let n = 4
    const r = await rig(() => n)
    r.core.handle({ type: 'settings_update', patch: { autoApproveSmall: true } })
    r.core.handle({ type: 'send', convId: r.convId, text: '大きく' })
    await r.until(() => r.last()?.status === 'awaiting_approval')
    expect(r.last()?.autoApproved).toBeUndefined()
    r.core.handle({ type: 'run_cancel', convId: r.convId })
    await r.until(() => r.last()?.status === 'stopped')

    n = 1
    r.core.handle({ type: 'budget_set', convId: r.convId, budgetUsd: UNLIMITED })
    r.core.handle({ type: 'send', convId: r.convId, text: '無制限で' })
    await r.until(() => r.conv().runs.length === 2 && r.last()?.status === 'awaiting_approval')
    expect(r.last()?.autoApproved).toBeUndefined()
  })
})
