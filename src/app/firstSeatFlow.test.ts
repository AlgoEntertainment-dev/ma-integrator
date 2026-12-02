import { beforeEach, describe, expect, it } from 'vitest'
import type { CliStatus } from '../engine'
import { bundledOnlyCatalog, inProcessLink, memoryStorage, noKeyApi } from '../platform/memory'
import { connect, getAppState, pickFirstSeat, resetClientForTest, updateSeat } from './client'
import { createCore } from './core'

// 0.6.1（ISSUES 246）：初めて使うとき、ログインしてある契約の CLI を、最初の席にする（画面とコアをつないで、確かめる）。
// 本物の CLI は動かさない（疑似の窓口）

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error('timed out')
}

interface FakeCli {
  installed: string[]
  loggedIn: string[]
  registered: string[]
  calls: string[]
}

async function start(cli: FakeCli, settings?: Record<string, unknown>) {
  const link = inProcessLink()
  const core = createCore(
    {
      provider: () => undefined,
      storage: memoryStorage({ settings }),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
    },
    link.emit,
  )
  link.attach(core)
  await core.init()
  const agents = {
    readOnly: false,
    async cliStatus(): Promise<CliStatus[]> {
      cli.calls.push('status')
      return cli.registered.map((kind) => ({ kind, loggedIn: cli.loggedIn.includes(kind), method: cli.loggedIn.includes(kind) ? 'subscription' : null }) as CliStatus)
    },
    async discover() {
      cli.calls.push('discover')
      return { registered: cli.registered.map((kind) => ({ kind, program: `/bin/${kind}` })), candidates: cli.installed.map((kind) => ({ kind, program: `/bin/${kind}` })) }
    },
    async register(kind: string) {
      cli.calls.push(`register ${kind}`)
      cli.registered.push(kind)
      return []
    },
    async unregister(kind: string) {
      cli.calls.push(`unregister ${kind}`)
      cli.registered = cli.registered.filter((k) => k !== kind)
      return []
    },
  }
  connect({ transport: link.transport, keyApi: noKeyApi, agents: agents as never })
  await until(() => getAppState().loaded)
  return { core }
}

const seat0 = () => getAppState().conversations[0].seats[0]

beforeEach(() => resetClientForTest())

describe('最初の席を、ログインしてある CLI にする（ISSUES 246）', () => {
  it('登録してある CLI がログインしていれば、それを最初の席にする', async () => {
    const cli: FakeCli = { installed: [], loggedIn: ['codex'], registered: ['codex'], calls: [] }
    await start(cli)
    await pickFirstSeat()
    await until(() => seat0().providerId === 'cli')
    expect(seat0().modelId).toBe('codex')
    expect(cli.calls).not.toContain('discover')
  })

  it('まだ登録していなければ、探して1つずつ確かめる。ログインしていなかったものは、登録を外す', async () => {
    const cli: FakeCli = { installed: ['claude', 'codex'], loggedIn: ['codex'], registered: [], calls: [] }
    await start(cli)
    await pickFirstSeat()
    await until(() => seat0().providerId === 'cli')
    expect(seat0().modelId).toBe('codex')
    expect(cli.calls).toContain('unregister claude')
    expect(cli.registered).toEqual(['codex'])
  })

  it('ログインしてある CLI が無ければ、今のまま（席は変えない・登録も残さない）', async () => {
    const cli: FakeCli = { installed: ['claude'], loggedIn: [], registered: [], calls: [] }
    await start(cli)
    const before = seat0()
    await pickFirstSeat()
    expect(seat0()).toEqual(before)
    expect(cli.registered).toEqual([])
  })

  it('前に席を選んだことがある人（2回目から）は、変えない', async () => {
    const cli: FakeCli = { installed: [], loggedIn: ['claude'], registered: ['claude'], calls: [] }
    await start(cli, { lastSeat: { providerId: 'openrouter', modelId: 'x/y' } })
    const before = seat0()
    await pickFirstSeat()
    expect(seat0()).toEqual(before)
    expect(cli.calls).toEqual([])
  })

  it('確かめているあいだに、人が席を選んだら、変えない', async () => {
    const cli: FakeCli = { installed: [], loggedIn: ['claude'], registered: ['claude'], calls: [] }
    await start(cli)
    const conv = getAppState().conversations[0]
    const picking = pickFirstSeat()
    updateSeat(conv.id, conv.seats[0].id, { providerId: 'mock', modelId: 'mock/model' })
    await picking
    await tick(20)
    expect(seat0().providerId).toBe('mock')
  })
})
