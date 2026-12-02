import { describe, expect, it } from 'vitest'
import { parseCatalog } from '../catalog'
import type { AgentRunResult, CliSeatHost } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import type { CorePlatform } from './platform'

// 「契約だけで始める」：API キーが無くても、ログインしてある CLI と、登録してあるエージェントで、席を組める

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error('timeout')
}

type Status = Awaited<ReturnType<CliSeatHost['status']>>
const SIGNED_IN: Status = [
  { kind: 'claude', loggedIn: true, method: 'subscription' },
  { kind: 'codex', loggedIn: true, method: 'subscription' },
]

async function rig(agents: string[], statuses: Status = SIGNED_IN) {
  const cliSeats: CliSeatHost = {
    chat: () => Promise.resolve({ lines: [JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'はい' })], exitCode: 0, timedOut: false, stopped: false, stderr: '' }),
    stop: () => Promise.resolve(),
    status: () => Promise.resolve(statuses),
  }
  const platform: CorePlatform = {
    provider: () => undefined,
    storage: memoryStorage(),
    keyReadiness: async () => ({ locked: false, ready: {} }),
    onKeysChanged: () => undefined,
    catalog: bundledOnlyCatalog(parseCatalog({ format: 2, revision: 1, updatedAt: '2026-11-18', templates: [] })),
    cliSeats,
    agents: {
      registered: () => Promise.resolve(agents.map((kind) => ({ kind: kind as 'claude', version: '1', isolated: true }))),
      onChanged: () => undefined,
      run: () => Promise.reject(new Error('no')) as Promise<AgentRunResult>,
      stop: () => undefined,
      integrate: () => Promise.reject(new Error('no')),
      cleanup: () => Promise.resolve(),
      cleanupTask: () => Promise.resolve(),
      view: () => Promise.resolve(''),
    },
  }
  const core = createCore(platform, () => undefined)
  await core.init()
  await until(() => core.getState().models.cli?.status === 'ready' && core.getState().models.agent?.status === 'ready')
  return { core, conv: () => core.getState().conversations[0] }
}

describe('0.6.23：Google の CLI の席（0.6.30 から、Antigravity CLI は設定なし・Gemini CLI は既定はオフ）', () => {
  const withGoogle: Status = [...SIGNED_IN, { kind: 'antigravity', loggedIn: null, method: null }, { kind: 'gemini', loggedIn: null, method: null }]
  const cliIds = (r: Awaited<ReturnType<typeof rig>>): string[] => (r.core.getState().models.cli?.list ?? []).map((m) => m.id)

  it('0.6.30：Antigravity CLI は、設定なしで席の候補に出る。Gemini CLI は、設定でオンにしたときだけ出て、オフに戻すと消える', async () => {
    const r = await rig(['antigravity', 'gemini'], withGoogle)
    expect(r.core.getState().settings.googleCliSeats).toBeUndefined()
    await until(() => cliIds(r).includes('antigravity'))
    expect(cliIds(r)).not.toContain('gemini')
    r.core.handle({ type: 'settings_update', patch: { geminiCliSeats: true } })
    await until(() => cliIds(r).includes('gemini'))
    r.core.handle({ type: 'settings_update', patch: { geminiCliSeats: false } })
    await until(() => r.core.getState().models.cli?.status === 'ready' && !cliIds(r).includes('gemini'))
    expect(cliIds(r)).toContain('antigravity')
  })

  it('ログインが分からない Antigravity CLI と、オンにした Gemini CLI は、自動では選ばない（契約だけで始める・新しい席の初期値）', async () => {
    const r = await rig([], [{ kind: 'antigravity', loggedIn: null, method: null }, { kind: 'gemini', loggedIn: null, method: null }])
    r.core.handle({ type: 'settings_update', patch: { geminiCliSeats: true } })
    await until(() => cliIds(r).includes('antigravity') && cliIds(r).includes('gemini'))
    const before = r.conv().seats.map((s) => [s.providerId, s.modelId])
    r.core.handle({ type: 'subscription_start', convId: r.conv().id, template: 'single' })
    expect(r.conv().seats.map((s) => [s.providerId, s.modelId])).toEqual(before)
    // 人が座らせても、Gemini CLI は、新しい席の初期値（最後に選んだ席）にはしない
    const seat = r.conv().seats[0]
    r.core.handle({ type: 'seat_update', convId: r.conv().id, seatId: seat.id, patch: { providerId: 'cli', modelId: 'gemini' } })
    expect(r.conv().seats[0].modelId).toBe('gemini')
    expect(r.core.getState().settings.lastSeat?.modelId).not.toBe('gemini')
  })

  it('0.6.27：Gemini CLI は、1つずつの設定が先（前の2つまとめての設定も、そのまま効く）。0.6.30：Antigravity CLI の設定は、もう効かない', async () => {
    const r = await rig(['antigravity', 'gemini'], withGoogle)
    await until(() => cliIds(r).includes('antigravity'))
    // 前の版で「Google の CLI」をまとめてオンにしてあった人：Gemini CLI も、オンのまま
    r.core.handle({ type: 'settings_update', patch: { googleCliSeats: true } })
    await until(() => cliIds(r).includes('gemini'))
    // 「席から外す」（1つずつの false）は、まとめての設定より先
    r.core.handle({ type: 'settings_update', patch: { geminiCliSeats: false } })
    await until(() => r.core.getState().models.cli?.status === 'ready' && !cliIds(r).includes('gemini'))
    // 0.6.29 までの Antigravity CLI の「席から外す」が残っていても、席の候補に出る
    r.core.handle({ type: 'settings_update', patch: { antigravityCliSeats: false } })
    await until(() => r.core.getState().models.cli?.status === 'ready')
    expect(cliIds(r)).toContain('antigravity')
  })
})

describe('契約だけで始める', () => {
  it('1人で相談：契約で動く CLI の席が1つ（Claude Code があれば、それ）', async () => {
    const r = await rig([])
    r.core.handle({ type: 'subscription_start', convId: r.conv().id, template: 'single' })
    expect(r.conv().seats.map((s) => [s.providerId, s.modelId])).toEqual([['cli', 'claude']])
    expect(r.conv().mode.roles).toBe('off')
  })

  it('マネージャーと作業者：マネージャーは CLI、作業者は登録してあるエージェント。レビューは自動で選ぶ', async () => {
    const r = await rig(['claude', 'codex', 'antigravity'])
    r.core.handle({ type: 'subscription_start', convId: r.conv().id, template: 'team' })
    const conv = r.conv()
    expect(conv.seats.map((s) => [s.providerId, s.modelId])).toEqual([
      ['cli', 'claude'],
      ['agent', 'claude'],
      ['agent', 'codex'],
    ])
    expect(conv.mode).toMatchObject({ roles: 'manager', managerSeatId: conv.seats[0].id, autoReview: true })
  })

  it('エージェントが無ければ、作業者も CLI の席（別の会社のもの）', async () => {
    const r = await rig([])
    r.core.handle({ type: 'subscription_start', convId: r.conv().id, template: 'team' })
    expect(r.conv().seats.map((s) => [s.providerId, s.modelId])).toEqual([
      ['cli', 'claude'],
      ['cli', 'codex'],
    ])
  })

  it('0.6.36：モデルを選んだことが無ければ、新しい会話は、ログインしてある CLI ですぐ話せる。1人で始めたら、次も同じ CLI', async () => {
    const r = await rig([])
    await until(() => (r.core.getState().models.cli?.list ?? []).some((m) => m.id === 'claude'))
    expect(r.core.getState().settings.lastSeat).toBeUndefined()
    r.core.handle({ type: 'conversation_new', id: 'n1' })
    const fresh = r.core.getState().conversations.find((c) => c.id === 'n1')!
    expect(fresh.seats.map((s) => [s.providerId, s.modelId])).toEqual([['cli', 'claude']])
    r.core.handle({ type: 'subscription_start', convId: r.conv().id, template: 'single' })
    expect(r.core.getState().settings.lastSeat).toEqual({ providerId: 'cli', modelId: 'claude' })
  })
})
