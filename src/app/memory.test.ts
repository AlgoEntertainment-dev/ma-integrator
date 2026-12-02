import { describe, expect, it } from 'vitest'
import { createMockProvider, type MockReply } from '../engine'
import { GLOBAL_SCOPE, parseMemory, workspaceScope } from '../memory/memory'
import { bundledOnlyCatalog, memoryNotes, memoryStorage } from '../platform/memory'
import { applyEvent, type CoreEvent, type CoreState } from './protocol'
import { createCore } from './core'
import { MEMORY_TOOL } from './memory'
import type { Conversation } from './types'

// 記憶の、コアの側。メモの置き場所は、その場の代用品（メモリの中）。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function setup(options: { notes?: Record<string, string>; replies?: (MockReply | string)[]; workspace?: string; memory?: boolean } = {}) {
  const notes = memoryNotes(options.notes)
  const replies = options.replies ?? ['はい。']
  let n = 0
  const mock = createMockProvider({ respond: () => replies[Math.min(n++, replies.length - 1)], delayMs: 1 })
  const events: CoreEvent[] = []
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage({}),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      ...(options.memory === false ? {} : { memory: notes }),
      ...(options.workspace ? { workspace: async () => ({ path: options.workspace!, git: false }) } : {}),
    },
    (event) => events.push(event),
  )
  const c = (): Conversation => core.getState().conversations[0]
  const start = async (): Promise<string> => {
    await core.init()
    await until(() => options.memory === false || core.getState().memory !== undefined, 'memory to load')
    const convId = c().id
    core.handle({ type: 'seat_update', convId, seatId: c().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    if (options.workspace) {
      core.handle({ type: 'workspace_sync', convId })
      await until(() => !!c().workspace, 'workspace')
    }
    return convId
  }
  const system = (i: number): string => mock.requests[i].messages.find((m) => m.role === 'system')?.content ?? ''
  return { core, notes, mock, events, c, start, system }
}

describe('記憶を、会話に添える', () => {
  it('最初の送信のときに、全体と、その作業場所の記憶を選んで、AI への指示に足す。そのあとは、変えない', async () => {
    const ws = 'C:/work/app'
    const s = setup({
      workspace: ws,
      notes: {
        [GLOBAL_SCOPE]: '# 全体の記憶\n\n- 返事は、です・ます調で <!-- id:g1 -->\n',
        [workspaceScope(ws)]: `# ${ws}\n\n- テストは vitest で書く <!-- id:w1 -->\n`,
        [workspaceScope('D:/other')]: '# D:/other\n\n- ほかの作業場所のこと <!-- id:o1 -->\n',
      },
    })
    const convId = await s.start()
    // 状態には、全部の範囲が入る（一覧の画面に出すため）
    expect(s.core.getState().memory!.map((m) => [m.key, m.label, m.items.length])).toEqual([
      [GLOBAL_SCOPE, '', 1],
      [workspaceScope(ws), ws, 1],
      [workspaceScope('D:/other'), 'D:/other', 1],
    ])
    s.core.handle({ type: 'send', convId, text: 'こんにちは' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    // 添えたのは、全体と、この作業場所のものだけ。画面で見られるように、会話に残る
    expect(s.c().memory).toEqual([
      { id: 'g1', text: '返事は、です・ます調で', scope: GLOBAL_SCOPE },
      { id: 'w1', text: 'テストは vitest で書く', scope: workspaceScope(ws) },
    ])
    expect(s.system(0)).toContain('# 覚えていること')
    expect(s.system(0)).toContain('- 返事は、です・ます調で')
    expect(s.system(0)).toContain('- テストは vitest で書く')
    expect(s.system(0)).not.toContain('ほかの作業場所のこと')

    // あとから記憶が増えても、この会話に添えるものは、変えない（指示の頭が、変わらないように）
    s.core.handle({ type: 'memory_add', scope: GLOBAL_SCOPE, text: '結論から書く' })
    await until(() => s.core.getState().memory![0].items.length === 2, 'memory add')
    s.core.handle({ type: 'send', convId, text: 'もう1つ' })
    await until(() => s.c().runs[1]?.status === 'completed', 'run 2')
    expect(s.system(1)).not.toContain('結論から書く')
    expect(s.c().memory).toHaveLength(2)

    // 1つ外す（記憶そのものは、消えない）
    s.core.handle({ type: 'memory_drop', convId, id: 'w1' })
    expect(s.c().memory!.map((m) => m.id)).toEqual(['g1'])
    expect(s.core.getState().memory![1].items).toHaveLength(1)
  })

  it('記憶を使わない会話：添えない。覚える道具も、見せない。オンに戻すと、次の送信で選び直す', async () => {
    const s = setup({ notes: { [GLOBAL_SCOPE]: '- 返事は短く\n' } })
    const convId = await s.start()
    s.core.handle({ type: 'memory_use', convId, on: false })
    expect(s.c().memoryOff).toBe(true)
    s.core.handle({ type: 'send', convId, text: 'こんにちは' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    expect(s.system(0)).not.toContain('覚えていること')
    expect(s.c().memory).toBeUndefined()
    expect((s.mock.requests[0].tools ?? []).map((t) => t.name)).not.toContain(MEMORY_TOOL)

    s.core.handle({ type: 'memory_use', convId, on: true })
    expect(s.c().memoryOff).toBeUndefined()
    s.core.handle({ type: 'send', convId, text: 'もう1回' })
    await until(() => s.c().runs[1]?.status === 'completed', 'run 2')
    expect(s.system(1)).toContain('- 返事は短く')
    expect(s.mock.requests[1].tools!.map((t) => t.name)).toContain(MEMORY_TOOL)
  })

  it('記憶の置き場所が無い環境（サーバー版）では、状態にも、道具にも、出ない', async () => {
    const s = setup({ memory: false })
    const convId = await s.start()
    expect(s.core.getState().memory).toBeUndefined()
    s.core.handle({ type: 'memory_add', scope: GLOBAL_SCOPE, text: '覚えて' })
    s.core.handle({ type: 'send', convId, text: 'こんにちは' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    expect((s.mock.requests[0].tools ?? []).map((t) => t.name)).not.toContain(MEMORY_TOOL)
    expect(s.core.getState().memory).toBeUndefined()
  })
})

describe('覚える（AI の道具 → 人の承認）', () => {
  it('AI が覚えようとしたら、覚える文を見せて、人が許したときだけ、メモに書く', async () => {
    const s = setup({
      replies: [{ text: '覚えておきます。', toolCalls: [{ id: 'c1', name: MEMORY_TOOL, input: { text: 'コードの例は TypeScript で書く' } }] }, '覚えました。'],
    })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'コードの例は TypeScript で書くと、覚えて' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval')
    // 承認の画面には、覚える文と、覚える場所が出る。「これからは、たずねない」は、選べない
    expect(s.c().approvals![0]).toMatchObject({ tool: MEMORY_TOOL, group: 'memory' })
    expect(s.c().approvals![0].input).toContain('コードの例は TypeScript で書く')
    expect(s.c().approvals![0].input).toContain('全体')
    expect(s.c().approvals![0].canAlways).toBeUndefined()
    // まだ、書いていない
    expect(s.notes.notes.get(GLOBAL_SCOPE)).toBeUndefined()

    s.core.handle({ type: 'tool_decide', convId, approvalId: s.c().approvals![0].id, allow: true })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    const saved = parseMemory(s.notes.notes.get(GLOBAL_SCOPE)!)
    expect(saved.items.map((i) => i.text)).toEqual(['コードの例は TypeScript で書く'])
    expect(saved.items[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(s.core.getState().memory![0].items).toHaveLength(1)
    expect(s.mock.requests[1].messages.at(-1)!.toolResults![0].content).toContain('覚えました')
  })

  it('断ったら、書かない', async () => {
    const s = setup({ replies: [{ text: '', toolCalls: [{ id: 'c1', name: MEMORY_TOOL, input: { text: '犬が好き' } }] }, '分かりました。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'こんにちは' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval')
    s.core.handle({ type: 'tool_decide', convId, approvalId: s.c().approvals![0].id, allow: false })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.notes.notes.size).toBe(0)
  })

  it('API キーらしいものは、人にたずねる前に、断る（覚えない）', async () => {
    const s = setup({ replies: [{ text: '', toolCalls: [{ id: 'c1', name: MEMORY_TOOL, input: { text: 'OpenAI のキーは sk-abcdefghijklmnopqrstuvwxyz' } }] }, '覚えられませんでした。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'このキーを覚えて' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    expect(s.c().approvals).toBeUndefined()
    expect(s.notes.notes.size).toBe(0)
    const back = s.mock.requests[1].messages.at(-1)!.toolResults![0]
    expect(back.isError).toBe(true)
    expect(back.content).toContain('覚えられません')
  })

  it('作業場所のある会話では、その作業場所だけの記憶にもできる', async () => {
    const ws = 'C:/work/app'
    const s = setup({ workspace: ws, replies: [{ text: '', toolCalls: [{ id: 'c1', name: MEMORY_TOOL, input: { text: 'ビルドは npm run build', scope: 'workspace' } }] }, 'はい。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'ビルドのやり方を覚えて' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval')
    expect(s.c().approvals![0].input).toContain(ws)
    s.core.handle({ type: 'tool_decide', convId, approvalId: s.c().approvals![0].id, allow: true })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    const note = s.notes.notes.get(workspaceScope(ws))!
    expect(note.startsWith(`# ${ws}`)).toBe(true)
    expect(parseMemory(note).items[0].text).toBe('ビルドは npm run build')
    expect(s.notes.notes.has(GLOBAL_SCOPE)).toBe(false)
  })

  it('設定で、AI からの候補をオフにすると、道具の説明が「頼まれたときだけ」になる', async () => {
    const s = setup()
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '1' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    const on = s.mock.requests[0].tools!.find((t) => t.name === MEMORY_TOOL)!.description
    expect(on).toContain('候補として出してもかまいません')
    s.core.handle({ type: 'settings_update', patch: { memorySuggest: false } })
    s.core.handle({ type: 'send', convId, text: '2' })
    await until(() => s.c().runs[1]?.status === 'completed', 'run 2')
    const off = s.mock.requests[1].tools!.find((t) => t.name === MEMORY_TOOL)!.description
    expect(off).toContain('自分からは、使いません')
    expect(off).not.toContain('候補として出してもかまいません')
  })
})

describe('記憶の一覧の操作（見る・足す・直す・消す・全部消す）', () => {
  it('足す・直す・消す。鍵らしいものは、手で足しても、覚えない。人が直したメモは、上書きしない', async () => {
    const s = setup()
    await s.start()
    const items = (): string[] => s.core.getState().memory!.find((m) => m.key === GLOBAL_SCOPE)!.items.map((i) => i.text)
    s.core.handle({ type: 'memory_add', scope: GLOBAL_SCOPE, text: '返事は短く' })
    s.core.handle({ type: 'memory_add', scope: GLOBAL_SCOPE, text: 'パスワードは hunter2222' })
    s.core.handle({ type: 'memory_add', scope: GLOBAL_SCOPE, text: '返事は短く' })
    s.core.handle({ type: 'memory_add', scope: GLOBAL_SCOPE, text: '敬語で' })
    await until(() => items().length === 2, 'adds')
    expect(items()).toEqual(['返事は短く', '敬語で'])

    // 人が、メモのファイルを手で直した（1行足した）。アプリは、読み直してから書くので、消えない
    s.notes.notes.set(GLOBAL_SCOPE, s.notes.notes.get(GLOBAL_SCOPE)! + '- 手で足した行\n')
    const id = s.core.getState().memory![0].items[0].id
    s.core.handle({ type: 'memory_edit', scope: GLOBAL_SCOPE, id, text: '返事は、とても短く' })
    await until(() => items().length === 3, 'edit')
    expect(items()).toEqual(['返事は、とても短く', '敬語で', '手で足した行'])
    // 鍵らしい文には、直せない
    s.core.handle({ type: 'memory_edit', scope: GLOBAL_SCOPE, id, text: 'api key = abcd1234' })
    s.core.handle({ type: 'memory_remove', scope: GLOBAL_SCOPE, id: s.core.getState().memory![0].items[1].id })
    await until(() => items().length === 2, 'remove')
    expect(items()).toEqual(['返事は、とても短く', '手で足した行'])

    // 読み直す（手で直したあと）
    s.notes.notes.set(GLOBAL_SCOPE, '- 全部、書き直した\n')
    s.core.handle({ type: 'memory_reload' })
    await until(() => items()[0] === '全部、書き直した', 'reload')
  })

  it('全部消す：範囲を選んでも、全部でも。作業場所のメモは、ファイルごと消える', async () => {
    const ws = workspaceScope('C:/work/app')
    const s = setup({ notes: { [GLOBAL_SCOPE]: '- あ\n- い\n', [ws]: '# C:/work/app\n- う\n' } })
    await s.start()
    s.core.handle({ type: 'memory_clear', scope: ws })
    await until(() => s.core.getState().memory!.length === 1, 'clear scope')
    expect(s.notes.notes.has(ws)).toBe(false)
    expect(s.core.getState().memory![0].items).toHaveLength(2)
    s.core.handle({ type: 'memory_clear' })
    await until(() => s.core.getState().memory![0].items.length === 0, 'clear all')
    expect(parseMemory(s.notes.notes.get(GLOBAL_SCOPE)!).items).toEqual([])
  })

  it('知らない範囲には、足せない（作業場所の記憶を初めて作れるのは、その会話の作業場所だけ）', async () => {
    const s = setup({ workspace: 'C:/work/app' })
    const convId = await s.start()
    s.core.handle({ type: 'memory_add', scope: 'ws-deadbeef', text: 'あ' })
    s.core.handle({ type: 'memory_add', scope: 'ws-deadbeef', text: 'い', convId })
    s.core.handle({ type: 'memory_add', scope: workspaceScope('C:/work/app'), text: 'う', convId })
    await until(() => s.core.getState().memory!.length === 2, 'add to workspace')
    expect([...s.notes.notes.keys()]).toEqual([workspaceScope('C:/work/app')])
  })

  it('画面の写し（イベント）にも、記憶が届く', async () => {
    const s = setup()
    await s.start()
    s.core.handle({ type: 'memory_add', scope: GLOBAL_SCOPE, text: '返事は短く' })
    await until(() => s.core.getState().memory![0].items.length === 1, 'add')
    let screen = { conversations: [], memory: undefined } as unknown as CoreState
    for (const event of s.events) screen = applyEvent(screen, event)
    expect(screen.memory![0].items[0].text).toBe('返事は短く')
  })
})
