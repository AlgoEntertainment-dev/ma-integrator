import { describe, expect, it } from 'vitest'
import { createMockProvider, prompts, type MockProvider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import { queueReady, steerWay } from './queue'
import { repairConversation } from './repair'
import type { Conversation } from './types'

// 0.6.36：作業中の入力欄（終わったら送る・いま伝える）

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label: string | (() => string) = 'condition'): Promise<void> {
  const end = Date.now() + 4000
  while (Date.now() < end) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${typeof label === 'string' ? label : label()}`)
}

interface ChatRig {
  core: Core
  mock: MockProvider
  convId: string
  conv(): Conversation
}

async function chatRig(delayMs: number): Promise<ChatRig> {
  const mock = createMockProvider({ delayMs, respond: () => ({ text: '返事です', costUsd: 0.001 }) })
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
  return { core, mock, convId, conv }
}

const userTexts = (c: Conversation): string[] => c.entries.filter((e) => e.seatId === null).map((e) => e.content)

describe('作業中の入力欄（0.6.36）', () => {
  it('終わったら送る：いまの返事が終わってから、書いた順に1つずつ送る', async () => {
    const r = await chatRig(150)
    r.core.handle({ type: 'send', convId: r.convId, text: '最初' })
    await until(() => r.conv().runs[0]?.status === 'running', 'running')
    expect(steerWay(r.conv())).toBe('restart')
    r.core.handle({ type: 'queue_add', convId: r.convId, text: '二つ目' })
    r.core.handle({ type: 'queue_add', convId: r.convId, text: '三つ目' })
    expect(r.conv().queued?.map((q) => q.text)).toEqual(['二つ目', '三つ目'])
    await until(() => r.conv().runs.length === 3 && r.conv().runs.every((x) => x.status === 'completed'), () => JSON.stringify(r.conv().runs.map((x) => x.status)))
    expect(userTexts(r.conv())).toEqual(['最初', '二つ目', '三つ目'])
    expect(r.conv().queued).toBeUndefined()
    // 最初の返事は、止めていない
    expect(r.conv().runs[0].status).toBe('completed')
  })

  it('取り消す：あとで送る一覧から外す（送らない）', async () => {
    const r = await chatRig(150)
    r.core.handle({ type: 'send', convId: r.convId, text: '最初' })
    await until(() => r.conv().runs[0]?.status === 'running', 'running')
    r.core.handle({ type: 'queue_add', convId: r.convId, text: 'やっぱりやめる' })
    r.core.handle({ type: 'queue_remove', convId: r.convId, id: r.conv().queued![0].id })
    expect(r.conv().queued).toBeUndefined()
    await until(() => r.conv().runs[0].status === 'completed', 'done')
    await tick(400)
    expect(userTexts(r.conv())).toEqual(['最初'])
  })

  it('いま伝える（ふつうの会話）：いまの返事を止めて、止まったらすぐ送る', async () => {
    const r = await chatRig(400)
    r.core.handle({ type: 'send', convId: r.convId, text: '長い話をして' })
    await until(() => r.conv().runs[0]?.status === 'running', 'running')
    r.core.handle({ type: 'queue_add', convId: r.convId, text: 'あとで' })
    r.core.handle({ type: 'steer', convId: r.convId, text: '短くして' })
    // 「いま伝える」は、先に書いた「終わったら送る」より先に送る
    await until(() => r.conv().runs.length >= 2, 'second run')
    expect(r.conv().runs[0].status).toBe('stopped')
    expect(userTexts(r.conv()).slice(0, 2)).toEqual(['長い話をして', '短くして'])
    await until(() => r.conv().runs.length === 3 && r.conv().runs[2].status === 'completed', 'third run')
    expect(userTexts(r.conv())).toEqual(['長い話をして', '短くして', 'あとで'])
    // 0.6.65：止めて送った回だけ、前の依頼の残りも続けるよう頼む（「終わったら送る」の回には付けない）
    expect(r.conv().runs.map((x) => x.steered === true)).toEqual([false, true, false])
    const systems = r.mock.requests.map((q) => q.messages.filter((m) => m.role === 'system').map((m) => m.content).join(' '))
    expect(systems.filter((s) => s.includes(prompts.STEER_NOTE))).toHaveLength(1)
  })

  it('動いていなければ、すぐ送る', async () => {
    const r = await chatRig(1)
    r.core.handle({ type: 'queue_add', convId: r.convId, text: 'すぐ' })
    await until(() => r.conv().runs[0]?.status === 'completed', 'done')
    expect(userTexts(r.conv())).toEqual(['すぐ'])
    expect(steerWay(r.conv())).toBe('none')
  })

  it('読み込んだときは「いま」の印を外し、形の違うものは捨てる', () => {
    const c = repairConversation(
      {
        id: 'c1',
        queued: [{ id: 'q1', text: 'のこす', at: 5, now: true }, { id: 'q2', text: '  ' }, { text: 'id が無い' }, 'x'],
      },
      1,
    )!
    expect(c.queued).toEqual([{ id: 'q1', text: 'のこす', at: 5 }])
    expect(repairConversation({ id: 'c2', queued: [] }, 1)!.queued).toBeUndefined()
    // 動いている実行が無ければ、送ってよい
    expect(queueReady(c)).toBe(true)
  })
})
