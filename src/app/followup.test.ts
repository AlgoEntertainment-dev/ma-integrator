import { describe, expect, it } from 'vitest'
import { createMockProvider, type Entry, type MockProvider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import type { CorePlatform } from './platform'
import { canRedo, searchConversations, summarizeSeat } from './selectors'
import type { Conversation } from './types'

// 毎日の使い勝手：並列のあとの「まとめる」、返事1つのやり直し、会話の検索。接続先はモック。

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function rig(seatCount: number, respond?: MockProvider extends never ? never : (req: { model: string; messages: { role: string; content: string }[] }, call: number) => string): Promise<{ core: Core; mock: MockProvider; conv: () => Conversation; send: (text: string) => Promise<void> }> {
  const mock = createMockProvider({ respond: respond ?? ((req, call) => `${req.model} の答え${call + 1}`) })
  const platform: CorePlatform = {
    provider: (id) => (id === 'mock' ? mock : undefined),
    storage: memoryStorage(),
    keyReadiness: async () => ({ locked: false, ready: {} }),
    onKeysChanged: () => undefined,
    catalog: bundledOnlyCatalog(),
  }
  const core = createCore(platform, () => undefined)
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  for (let i = 1; i < seatCount; i++) core.handle({ type: 'seat_add', convId: conv().id })
  conv().seats.forEach((seat, i) => core.handle({ type: 'seat_update', convId: conv().id, seatId: seat.id, patch: { providerId: 'mock', modelId: `mock/m${i + 1}`, name: `席${i + 1}` } }))
  const send = async (text: string): Promise<void> => {
    const before = conv().runs.length
    core.handle({ type: 'send', convId: conv().id, text })
    await until(() => conv().runs.length > before && conv().runs.at(-1)!.status !== 'running', 'run')
  }
  return { core, mock, conv, send }
}
const replies = (conv: Conversation): Entry[] => conv.entries.filter((e) => e.seatId !== null)

describe('並列で答えさせたあとの「まとめる」', () => {
  it('2つ以上の席の回答が出そろったら頼める。まとめ役の席が決めてあればその席、無ければ最初の席が書く', async () => {
    const r = await rig(3)
    expect(summarizeSeat(r.conv())).toBeUndefined()
    await r.send('どれがよい？')
    expect(summarizeSeat(r.conv())?.name).toBe('席1')
    r.core.handle({ type: 'mode_set', convId: r.conv().id, change: { summarizerSeatId: r.conv().seats[2].id } })
    // まとめ役を決めたあとは、次の送信から自動でまとめが付く。いまのやり取りには、ボタンで頼める
    expect(summarizeSeat(r.conv())?.name).toBe('席3')

    r.core.handle({ type: 'summarize', convId: r.conv().id })
    await until(() => r.conv().runs.length === 2 && r.conv().runs[1].status === 'completed', 'summary')
    expect(r.conv().runs[1]).toMatchObject({ mode: 'parallel', origin: 'summarize' })
    const summary = r.conv().entries.at(-1)!
    expect(summary).toMatchObject({ kind: 'summary', speakerName: '席3', stepId: 'compare', status: 'done' })
    // まとめ役には、全員の回答と、4つの見出しで整理する指示が渡る
    const request = r.mock.requests.at(-1)!
    expect(request.messages[0].content).toContain('一致している点')
    expect(request.messages[0].content).toContain('食い違っている点')
    expect(request.messages[0].content).toContain('どの回答も触れていない点')
    expect(request.messages[0].content).toContain('結論')
    const seen = request.messages.map((m) => m.content).join('\n')
    expect(seen).toContain('mock/m1 の答え')
    expect(seen).toContain('mock/m2 の答え')
    // 同じやり取りを、2回はまとめない
    expect(summarizeSeat(r.conv())).toBeUndefined()
    r.core.handle({ type: 'summarize', convId: r.conv().id })
    expect(r.conv().runs).toHaveLength(2)
  })

  it('1対1や、回答が1つしか無いときは、頼めない', async () => {
    const single = await rig(1)
    await single.send('こんにちは')
    expect(summarizeSeat(single.conv())).toBeUndefined()
    single.core.handle({ type: 'summarize', convId: single.conv().id })
    expect(single.conv().runs).toHaveLength(1)
  })
})

describe('返事1つだけのやり直し', () => {
  it('1対1：前の返事は残るが、あとの会話の履歴には入らない', async () => {
    const r = await rig(1)
    await r.send('最初の質問')
    const first = replies(r.conv())[0]
    expect(canRedo(r.conv(), first)).toBe(true)
    r.core.handle({ type: 'entry_redo', convId: r.conv().id, entryId: first.id })
    await until(() => r.conv().runs.length === 2 && r.conv().runs[1].status === 'completed', 'redo')
    expect(r.conv().runs[1]).toMatchObject({ mode: 'single', origin: 'redo' })
    const [old, fresh] = replies(r.conv())
    expect(old).toMatchObject({ id: first.id, superseded: true, content: 'mock/m1 の答え1' })
    expect(fresh).toMatchObject({ content: 'mock/m1 の答え2', status: 'done' })
    // やり直しのときに渡したのは、元の質問だけ（前の返事は渡さない）
    expect(r.mock.requests[1].messages.map((m) => m.role)).toEqual(['system', 'user'])
    // 次の質問の履歴には、やり直したあとの返事だけが入る
    await r.send('次の質問')
    const history = r.mock.requests[2].messages.map((m) => m.content).join('\n')
    expect(history).toContain('mock/m1 の答え2')
    expect(history).not.toContain('mock/m1 の答え1')
    // 前のやり取りの返事は、もうやり直せない（後ろの発言に影響するため）
    expect(canRedo(r.conv(), fresh)).toBe(false)
    expect(canRedo(r.conv(), old)).toBe(false)
  })

  it('並列：どの席の回答も、その席だけでやり直せる（ほかの席の回答は見せない）', async () => {
    const r = await rig(2)
    await r.send('比べて')
    const [a, b] = replies(r.conv())
    expect(canRedo(r.conv(), a)).toBe(true)
    expect(canRedo(r.conv(), b)).toBe(true)
    r.core.handle({ type: 'entry_redo', convId: r.conv().id, entryId: a.id })
    await until(() => r.conv().runs.length === 2 && r.conv().runs[1].status === 'completed', 'redo')
    const request = r.mock.requests.at(-1)!
    expect(request.model).toBe('mock/m1')
    expect(request.messages.map((m) => m.content).join('\n')).not.toContain('mock/m2 の答え')
    // やり直したあとも、もう一方の席の回答と合わせて「まとめる」を頼める
    expect(summarizeSeat(r.conv())).toBeDefined()
    // まとめたあとは、回答のやり直しはできない（まとめに影響するため）。最後の返事（まとめ）は、やり直せる
    r.core.handle({ type: 'summarize', convId: r.conv().id })
    await until(() => r.conv().runs.length === 3 && r.conv().runs[2].status === 'completed', 'summary')
    expect(canRedo(r.conv(), b)).toBe(false)
    expect(canRedo(r.conv(), r.conv().entries.at(-1)!)).toBe(true)
  })

  it('流れ作業や議論では、最後の返事だけをやり直せる', async () => {
    const r = await rig(2)
    r.core.handle({ type: 'mode_set', convId: r.conv().id, change: { roles: 'pipeline' } })
    await r.send('書いて、直して')
    const [first, last] = replies(r.conv())
    expect(canRedo(r.conv(), first)).toBe(false)
    expect(canRedo(r.conv(), last)).toBe(true)
    r.core.handle({ type: 'entry_redo', convId: r.conv().id, entryId: first.id })
    expect(r.conv().runs).toHaveLength(1)
    r.core.handle({ type: 'entry_redo', convId: r.conv().id, entryId: last.id })
    await until(() => r.conv().runs.length === 2 && r.conv().runs[1].status === 'completed', 'redo')
    // 元と同じ段（2段目）の指示で、1段目の出力を見て書き直す
    const request = r.mock.requests.at(-1)!
    expect(request.model).toBe('mock/m2')
    expect(request.messages.map((m) => m.content).join('\n')).toContain('mock/m1 の答え1')
  })

  it('ユーザーの発言、実行中、やり直す前の返事は、対象にならない', async () => {
    const r = await rig(1)
    await r.send('質問')
    const user = r.conv().entries[0]
    expect(canRedo(r.conv(), user)).toBe(false)
    r.core.handle({ type: 'entry_redo', convId: r.conv().id, entryId: user.id })
    expect(r.conv().runs).toHaveLength(1)
  })
})

describe('会話の検索', () => {
  const conv = (id: string, title: string, contents: string[]): Conversation => ({
    id,
    title,
    createdAt: 0,
    updatedAt: 0,
    seats: [],
    mode: { parallel: false, debate: false, roles: 'off', rounds: 2, summarizerSeatId: null, managerSeatId: null, maxRejects: 2 },
    budgetUsd: 1,
    entries: contents.map((content, i) => ({ id: `${id}-${i}`, runId: 'r', seatId: i % 2 ? 's' : null, speakerName: 'x', kind: 'message', status: 'done', content, createdAt: i })),
    runs: [],
  })
  const all = [
    conv('a', '旅行の計画', ['京都に2泊する予定です。おすすめの宿は？', '駅の近くがおすすめです。']),
    conv('b', 'Rust の質問', ['所有権について教えて', 'Ownership とは、値の持ち主を1つに決める仕組みです。']),
    conv('c', '買い物メモ', ['牛乳と卵']),
  ]

  it('題名でも中身でも探せる。大文字と小文字は区別しない', () => {
    expect(searchConversations(all, '旅行').map((h) => h.conversation.id)).toEqual(['a'])
    expect(searchConversations(all, 'ownership').map((h) => h.conversation.id)).toEqual(['b'])
    expect(searchConversations(all, 'RUST').map((h) => h.conversation.id)).toEqual(['b'])
    expect(searchConversations(all, 'どこにも無い言葉')).toEqual([])
  })

  it('空白で区切った言葉は、すべて含む会話だけ（題名と中身にまたがってよい）', () => {
    expect(searchConversations(all, '旅行 京都').map((h) => h.conversation.id)).toEqual(['a'])
    expect(searchConversations(all, '旅行 所有権')).toEqual([])
  })

  it('中身で見つかったときは、その前後の文章を添える。題名だけで見つかったときは、添えない', () => {
    expect(searchConversations(all, '旅行')[0].snippet).toBeUndefined()
    const hit = searchConversations(all, '所有権')[0]
    expect(hit.snippet).toBe('所有権について教えて')
    // 長い発言の途中で見つかったときは、前後を省いて「…」を付ける
    const long = [conv('d', '長い話', ['あ'.repeat(100) + 'ここに目印があります' + 'い'.repeat(100)])]
    expect(searchConversations(long, '目印')[0].snippet).toMatch(/^….*目印.*…$/)
  })

  it('探していないときは、全部を、もとの並びのまま返す', () => {
    expect(searchConversations(all, '  ').map((h) => h.conversation.id)).toEqual(['a', 'b', 'c'])
  })
})
