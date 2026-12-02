import { describe, expect, it } from 'vitest'
import { createMockProvider, type MockProvider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import type { CorePlatform } from './platform'
import { applyEvent, type CoreEvent, type CoreState } from './protocol'
import { carryAfterRemoval, monthOf, normalizeTeam, roleAtLeast, teamCap, teamSpend } from './team'
import type { Actor, Conversation, TeamInfo } from './types'

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const SAKURA: Actor = { id: 'm1', name: 'さくら' }
const TARO: Actor = { id: 'm2', name: 'たろう' }
const team = (patch: Partial<TeamInfo> = {}): TeamInfo => ({
  budgetUsd: null,
  members: [
    { id: 'm1', name: 'さくら', role: 'runner', limitUsd: null, active: true },
    { id: 'm2', name: 'たろう', role: 'admin', limitUsd: null, active: true },
  ],
  ...patch,
})

interface Rig {
  core: Core
  events: CoreEvent[]
  mock: MockProvider
  storage: ReturnType<typeof memoryStorage>
  conv(id?: string): Conversation
  /** 送って、その実行が終わるまで待つ。終わったときの状態を返す */
  send(convId: string, by?: Actor): Promise<Conversation['runs'][number]>
}

/** 1回の呼び出しが 0.001 ドルかかるモックで、コアだけを動かす */
async function rig(): Promise<Rig> {
  const mock = createMockProvider({ respond: () => ({ text: '答え', costUsd: 0.001 }), delayMs: 1 })
  const storage = memoryStorage({})
  const events: CoreEvent[] = []
  const platform: CorePlatform = {
    provider: (id) => (id === 'mock' ? mock : undefined),
    storage,
    keyReadiness: async () => ({ locked: false, ready: {} }),
    onKeysChanged: () => undefined,
    catalog: bundledOnlyCatalog(),
  }
  const core = createCore(platform, (e) => events.push(e))
  await core.init()
  const conv = (id?: string): Conversation => core.getState().conversations.find((c) => !id || c.id === id)!
  const first = conv()
  core.handle({ type: 'seat_update', convId: first.id, seatId: first.seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
  return {
    core,
    events,
    mock,
    storage,
    conv,
    async send(convId, by) {
      const before = conv(convId).runs.length
      core.handle({ type: 'send', convId, text: 'お願い' }, by)
      await until(() => conv(convId).runs.length > before && !['running', 'planning'].includes(conv(convId).runs[before].status), 'run to end')
      return conv(convId).runs[before]
    },
  }
}

describe('チームの予算の計算', () => {
  const now = Date.UTC(2026, 10, 17)
  const conv = (runs: { id: string; by?: Actor; at?: number; cost: number }[]): Conversation =>
    ({
      id: 'c1',
      runs: runs.map((r) => ({ id: r.id, startedAt: r.at ?? now, ...(r.by ? { by: r.by } : {}) })),
      entries: runs.map((r) => ({ id: `e-${r.id}`, runId: r.id, seatId: 's1', costUsd: r.cost, status: 'done' })),
    }) as unknown as Conversation

  it('今月のぶんだけを、始めた人ごとに数える。消した会話のぶんの繰り越しも、足す', () => {
    const c = conv([
      { id: 'r1', by: SAKURA, cost: 1 },
      { id: 'r2', by: TARO, cost: 2 },
      { id: 'r3', by: SAKURA, cost: 4, at: Date.UTC(2026, 9, 31) },
      { id: 'r4', cost: 8 },
    ])
    expect(monthOf(now)).toBe('2026-11')
    const spend = teamSpend([c], { month: '2026-11', spent: { m1: 0.5 } }, now)
    expect(spend.byMember).toEqual({ m1: 1.5, m2: 2, '': 8 })
    expect(spend.total).toBe(11.5)
    // 先月の繰り越しは、数えない
    expect(teamSpend([c], { month: '2026-10', spent: { m1: 100 } }, now).byMember.m1).toBe(1)
  })

  it('会話を消すときは、今月のぶんを、繰り越しに足す', () => {
    const c = conv([{ id: 'r1', by: SAKURA, cost: 1 }])
    expect(carryAfterRemoval(undefined, c, now)).toEqual({ month: '2026-11', spent: { m1: 1 } })
    expect(carryAfterRemoval({ month: '2026-11', spent: { m1: 2, m2: 1 } }, c, now)).toEqual({ month: '2026-11', spent: { m1: 3, m2: 1 } })
    // 月が変わっていたら、前の月の繰り越しは、捨てる
    expect(carryAfterRemoval({ month: '2026-10', spent: { m1: 9 } }, c, now)).toEqual({ month: '2026-11', spent: { m1: 1 } })
    expect(carryAfterRemoval({ month: '2026-10', spent: { m1: 9 } }, conv([]), now)).toBeUndefined()
  })

  it('上限は、チームの残りと、その人の残りの、小さいほう', () => {
    const spend = { month: '2026-11', total: 30, byMember: { m1: 8 } }
    expect(teamCap(null, spend, SAKURA, 0)).toBeUndefined()
    expect(teamCap(team(), spend, SAKURA, 0)).toBeUndefined()
    expect(teamCap(team({ budgetUsd: 50 }), spend, SAKURA, 0)).toEqual({ usd: 20, scope: 'team', left: 20 })
    const limited = team({ budgetUsd: 50, members: [{ id: 'm1', name: 'さくら', role: 'runner', limitUsd: 10, active: true }] })
    expect(teamCap(limited, spend, SAKURA, 0)).toEqual({ usd: 2, scope: 'member', left: 2 })
    // この実行が、ここまでに使ったぶんは、上限に含める（残りは、これから使えるぶん）
    expect(teamCap(limited, spend, SAKURA, 1.5)).toEqual({ usd: 3.5, scope: 'member', left: 2 })
    // 使い切っていたら、残りは 0 以下
    expect(teamCap(team({ budgetUsd: 30 }), spend, TARO, 0)?.left).toBe(0)
    expect(teamCap(team({ budgetUsd: 20 }), spend, TARO, 0)?.left).toBe(-10)
    // だれが始めたか分からない実行には、チームの予算だけが効く
    expect(teamCap(limited, spend, undefined, 0)?.scope).toBe('team')
  })

  it('権限の順番と、届いたチームの情報の整え方', () => {
    expect(roleAtLeast('approver', 'runner')).toBe(true)
    expect(roleAtLeast('viewer', 'runner')).toBe(false)
    expect(roleAtLeast(undefined, 'viewer')).toBe(false)
    expect(normalizeTeam(null)).toBeNull()
    expect(normalizeTeam({ budgetUsd: -1, members: [{ id: 'm1', name: 'x', role: 'owner' }, { id: 'm2', name: 'たろう', role: 'admin', limitUsd: 'たくさん' }, 'x'] })).toEqual({
      budgetUsd: null,
      members: [{ id: 'm2', name: 'たろう', role: 'admin', limitUsd: null, active: true }],
    })
  })
})

describe('コア：チームで動かすエンジン', () => {
  it('チームの情報は、状態に入り、イベントで届く。画面は、イベントだけで同じ状態になる', async () => {
    const r = await rig()
    r.core.handle({ type: 'hello' })
    const start = r.events.length - 1
    r.core.handle({ type: 'team_sync', team: team({ budgetUsd: 50 }) })
    expect(r.core.getState().team?.budgetUsd).toBe(50)
    let mirror: CoreState | undefined
    for (const e of r.events.slice(start)) mirror = e.type === 'snapshot' ? e.state : applyEvent(mirror!, e)
    expect(mirror?.team).toEqual(r.core.getState().team)
    // 1人で使うとき（チームの情報が無い）は、今までどおり
    r.core.handle({ type: 'team_sync', team: null })
    expect(r.core.getState().team).toBeNull()
  })

  it('だれが始めたかが、実行と発言に残る。1人で使うときは、残らない', async () => {
    const r = await rig()
    const convId = r.conv().id
    const solo = await r.send(convId)
    expect(solo.by).toBeUndefined()
    r.core.handle({ type: 'team_sync', team: team() })
    const run = await r.send(convId, SAKURA)
    expect(run.status).toBe('completed')
    expect(run.by).toEqual(SAKURA)
    const said = r.conv(convId).entries.find((e) => e.runId === run.id && e.seatId === null)
    expect(said?.speakerName).toBe('さくら')
    // おかしな形の「だれから」は、捨てる
    const odd = await r.send(convId, { id: 5, name: null } as unknown as Actor)
    expect(odd.by).toBeUndefined()
  })

  it('メンバーごとの上限に達すると、その人の実行は始まらない。ほかの人は、動かせる', async () => {
    const r = await rig()
    const convId = r.conv().id
    r.core.handle({ type: 'team_sync', team: team({ members: [{ id: 'm1', name: 'さくら', role: 'runner', limitUsd: 0.0015, active: true }, { id: 'm2', name: 'たろう', role: 'admin', active: true }] }) })
    expect((await r.send(convId, SAKURA)).status).toBe('completed')
    // 残りがあるうちは、始められる（モックは、料金の見積もりができないので、始めてから超える）
    expect((await r.send(convId, SAKURA)).status).toBe('completed')
    const calls = r.mock.requests.length
    const blocked = await r.send(convId, SAKURA)
    expect(blocked.status).toBe('budget_exceeded')
    expect(blocked.budgetScope).toBe('member')
    expect(r.mock.requests.length).toBe(calls)
    // ほかの人は、動かせる
    expect((await r.send(convId, TARO)).status).toBe('completed')
    // 上限を上げると、また動かせる
    r.core.handle({ type: 'team_sync', team: team({ members: [{ id: 'm1', name: 'さくら', role: 'runner', limitUsd: 1, active: true }] }) })
    expect((await r.send(convId, SAKURA)).status).toBe('completed')
  })

  it('チームの予算に達すると、だれの実行も始まらない。会話ごとの予算は、そのまま効く', async () => {
    const r = await rig()
    const convId = r.conv().id
    r.core.handle({ type: 'team_sync', team: team({ budgetUsd: 0.001 }) })
    expect((await r.send(convId, SAKURA)).status).toBe('completed')
    for (const who of [SAKURA, TARO]) {
      const blocked = await r.send(convId, who)
      expect(blocked.status).toBe('budget_exceeded')
      expect(blocked.budgetScope).toBe('team')
    }
    // チームの予算に余裕があっても、会話ごとの予算（安全の機能）は、どのプランでも効く
    r.core.handle({ type: 'team_sync', team: team({ budgetUsd: 100 }) })
    r.core.handle({ type: 'budget_set', convId, budgetUsd: 0 })
    expect((await r.send(convId, SAKURA)).budgetScope).toBeUndefined()
  })

  it('会話を消しても、今月使ったぶんは、予算の計算に残る。設定の変更では、消せない', async () => {
    const r = await rig()
    const first = r.conv().id
    r.core.handle({ type: 'team_sync', team: team({ budgetUsd: 0.001 }) })
    await r.send(first, SAKURA)
    r.core.handle({ type: 'conversation_remove', id: first })
    expect(r.core.getState().settings.teamCarry?.spent).toEqual({ m1: 0.001 })
    await until(() => r.storage.settings !== undefined, 'settings to be saved')
    r.core.handle({ type: 'settings_update', patch: { teamCarry: undefined, maxOutputTokens: 2048 } })
    r.core.handle({ type: 'settings_update', patch: { teamCarry: { month: '2026-01', spent: {} } } })
    expect(r.core.getState().settings.teamCarry?.spent).toEqual({ m1: 0.001 })
    expect(r.core.getState().settings.maxOutputTokens).toBe(2048)
    // 消したあとにできた会話でも、予算は使い切ったまま
    const next = r.conv().id
    expect(next).not.toBe(first)
    r.core.handle({ type: 'seat_update', convId: next, seatId: r.conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    expect((await r.send(next, TARO)).status).toBe('budget_exceeded')
  })
})
