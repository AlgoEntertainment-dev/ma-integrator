import { describe, expect, it } from 'vitest'
import { createMockProvider, type ChatRequest, type MockReply, type Seat, type ToolCall } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import type { CoreCommand } from './protocol'
import { closeInterrupted } from './selectors'
import { DEFAULT_TOOL_GROUPS, needsApproval, seatToolGroups, toolKey, uniqueTools, type AppTool, type ToolSource } from './tools'
import type { Conversation } from './types'

// AI が使う「道具」の、コアの側：どの席に見せるか、承認を待つ、「これからは、たずねない」。
// 本物の道具は使わず、その場で作った道具を渡す。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const tool = (name: string, patch: Partial<AppTool> = {}, group = 'docs'): AppTool => ({
  spec: { name, title: `道具 ${name}`, group, description: name, inputSchema: { type: 'object', properties: {} } },
  approval: 'ask',
  run: async (input) => ({ content: `${name} を動かした：${JSON.stringify(input)}` }),
  ...patch,
})
const call = (id: string, name: string, input: Record<string, unknown> = { x: 1 }): ToolCall => ({ id, name, input })

async function rig(tools: AppTool[], replies: (MockReply | string)[]) {
  let n = 0
  const mock = createMockProvider({ respond: (_req: ChatRequest) => replies[Math.min(n++, replies.length - 1)], delayMs: 1 })
  const ran: string[] = []
  const source: ToolSource = {
    tools: (_conv, _seat, groups) =>
      tools
        .filter((t) => groups.includes(t.spec.group))
        .map((t) => ({ ...t, run: async (input, ctx) => (ran.push(t.spec.name), t.run(input, ctx)) })),
    note: () => 'いまある文書：なし',
  }
  const storage = memoryStorage({})
  const core = createCore(
    { provider: (id) => (id === 'mock' ? mock : undefined), storage, keyReadiness: async () => ({ locked: false, ready: {} }), onKeysChanged: () => undefined, catalog: bundledOnlyCatalog(), toolSources: [source] },
    () => undefined,
  )
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  const send = (command: CoreCommand): void => core.handle(command)
  send({ type: 'seat_update', convId: conv().id, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
  const lastRun = () => conv().runs[conv().runs.length - 1]
  const reply = () => conv().entries[conv().entries.length - 1]
  return { core, mock, ran, storage, conv, send, convId: conv().id, lastRun, reply }
}

describe('道具の承認', () => {
  it('承認が要る道具は、中身を見せて、人が許すまで、動かさない', async () => {
    const r = await rig([tool('send_mail', { price: () => 0.04 })], [{ text: '送ります。', toolCalls: [call('c1', 'send_mail', { to: 'a@example.com' })] }, '送りました。'])
    r.send({ type: 'send', convId: r.convId, text: '送って' })
    await until(() => (r.conv().approvals?.length ?? 0) === 1, 'approval')
    // 道具は、まだ動いていない。承認待ちには、席・道具・引数・値段が入っている
    expect(r.ran).toEqual([])
    expect(r.conv().approvals![0]).toMatchObject({ seatName: r.conv().seats[0].name, tool: 'send_mail', title: '道具 send_mail', group: 'docs', priceUsd: 0.04 })
    expect(r.conv().approvals![0].input).toContain('a@example.com')
    expect(r.reply().tools?.[0]).toMatchObject({ name: 'send_mail', status: 'awaiting' })
    expect(r.lastRun().status).toBe('running')
    // AI への指示に、道具と一緒に渡す文（文書の一覧など）が入っている
    expect(r.mock.requests[0].messages[0].content).toContain('いまある文書：なし')

    r.send({ type: 'tool_decide', convId: r.convId, approvalId: r.conv().approvals![0].id, allow: true })
    await until(() => r.lastRun().status === 'completed', 'run to complete')
    expect(r.ran).toEqual(['send_mail'])
    expect(r.conv().approvals).toBeUndefined()
    expect(r.reply()).toMatchObject({ status: 'done', content: '送ります。\n\n送りました。' })
    expect(r.reply().tools?.[0]).toMatchObject({ status: 'done' })
  })

  it('断ったら、動かさずに、「人が断った」と AI に返して、続きを書かせる', async () => {
    const r = await rig([tool('send_mail')], [{ text: '', toolCalls: [call('c1', 'send_mail')] }, '送らずに、答えます。'])
    r.send({ type: 'send', convId: r.convId, text: '送って' })
    await until(() => (r.conv().approvals?.length ?? 0) === 1, 'approval')
    r.send({ type: 'tool_decide', convId: r.convId, approvalId: r.conv().approvals![0].id, allow: false })
    await until(() => r.lastRun().status === 'completed', 'run to complete')
    expect(r.ran).toEqual([])
    expect(r.reply().tools?.[0]).toMatchObject({ status: 'denied' })
    const back = r.mock.requests[1].messages.at(-1)!
    expect(back.toolResults![0]).toMatchObject({ isError: true })
    expect(back.toolResults![0].content).toContain('断りました')
    expect(r.reply().content).toBe('送らずに、答えます。')
  })

  it('承認が要らない道具（会話の中だけで、元に戻せるもの）は、たずねずに動かす', async () => {
    const r = await rig([tool('doc_create', { approval: 'none' })], [{ text: '', toolCalls: [call('c1', 'doc_create')] }, '作りました。'])
    r.send({ type: 'send', convId: r.convId, text: '作って' })
    await until(() => r.lastRun().status === 'completed', 'run to complete')
    expect(r.ran).toEqual(['doc_create'])
    expect(r.conv().approvals).toBeUndefined()
  })

  it('「これからは、たずねない」は、そう選べる道具（読むだけ）にだけ効く。設定に残り、次からは、たずねない', async () => {
    const replies = [{ text: '', toolCalls: [call('c1', 'read_file'), call('c2', 'write_file')] }, '1回目', { text: '', toolCalls: [call('c3', 'read_file')] }, '2回目']
    const r = await rig([tool('read_file', { canAlways: true }), tool('write_file')], replies)
    r.send({ type: 'send', convId: r.convId, text: '読んで、書いて' })
    await until(() => r.conv().approvals?.[0]?.tool === 'read_file', 'first approval')
    expect(r.conv().approvals![0].canAlways).toBe(true)
    r.send({ type: 'tool_decide', convId: r.convId, approvalId: r.conv().approvals![0].id, allow: true, always: true })
    await until(() => r.conv().approvals?.[0]?.tool === 'write_file', 'second approval')
    // 書き込む道具には、「これからは、たずねない」を頼んでも、効かない
    expect(r.conv().approvals![0].canAlways).toBeUndefined()
    r.send({ type: 'tool_decide', convId: r.convId, approvalId: r.conv().approvals![0].id, allow: true, always: true })
    await until(() => r.lastRun().status === 'completed', 'first run')
    expect(r.core.getState().settings.toolAlways).toEqual([toolKey('docs', 'read_file')])
    expect(r.storage.settings?.toolAlways).toEqual([toolKey('docs', 'read_file')])

    // 2回目：読むだけの道具は、たずねずに動く
    r.send({ type: 'send', convId: r.convId, text: 'もう一度、読んで' })
    await until(() => r.lastRun().status === 'completed' && r.conv().runs.length === 2, 'second run')
    expect(r.ran).toEqual(['read_file', 'write_file', 'read_file'])
  })

  it('承認を待っているあいだに停止を押したら、道具は動かさず、承認待ちも消える', async () => {
    const r = await rig([tool('send_mail')], [{ text: '', toolCalls: [call('c1', 'send_mail')] }, 'x'])
    r.send({ type: 'send', convId: r.convId, text: '送って' })
    await until(() => (r.conv().approvals?.length ?? 0) === 1, 'approval')
    r.send({ type: 'stop', convId: r.convId })
    await until(() => r.lastRun().status === 'stopped', 'run to stop')
    expect(r.ran).toEqual([])
    expect(r.conv().approvals).toBeUndefined()
    expect(r.reply().status).toBe('aborted')
  })

  it('知らない承認の番号や、もう終わった承認への答えは、無視する', async () => {
    const r = await rig([tool('send_mail')], ['答え'])
    const before = r.conv()
    r.send({ type: 'tool_decide', convId: r.convId, approvalId: 'ない', allow: true })
    expect(r.conv()).toBe(before)
  })
})

describe('道具の決まり', () => {
  const seat = (patch: Partial<Seat> = {}): Seat => ({ id: 's', name: '席1', providerId: 'mock', modelId: 'm', ...patch })

  it('席で使える道具の組：席に書いてあれば、それ。無ければ、設定の既定。エージェントの席には、見せない', () => {
    expect(seatToolGroups(seat(), {})).toEqual(DEFAULT_TOOL_GROUPS)
    expect(seatToolGroups(seat(), { defaultTools: ['docs'] })).toEqual(['docs'])
    expect(seatToolGroups(seat({ tools: [] }), { defaultTools: ['docs'] })).toEqual([])
    expect(seatToolGroups(seat({ tools: ['image', 'mcp:files'] }), {})).toEqual(['image', 'mcp:files'])
    expect(seatToolGroups(seat({ providerId: 'agent', modelId: 'codex', tools: ['docs'] }), {})).toEqual([])
  })

  it('たずねずに動かしてよいのは、承認の要らない道具と、「これからは、たずねない」を選べて、人が選んだ道具だけ', () => {
    const key = toolKey('docs', 'read_file')
    expect(needsApproval(tool('doc_create', { approval: 'none' }), {})).toBe(false)
    expect(needsApproval(tool('read_file', { canAlways: true }), {})).toBe(true)
    expect(needsApproval(tool('read_file', { canAlways: true }), { toolAlways: [key] })).toBe(false)
    // 選べない道具（書き込む道具）は、設定に名前があっても、たずねる
    expect(needsApproval(tool('read_file'), { toolAlways: [key] })).toBe(true)
  })

  it('同じ名前の道具は、先に来たものだけを使う', () => {
    expect(uniqueTools([tool('a'), tool('b'), tool('a', {}, 'mcp:x')]).map((t) => `${t.spec.group}/${t.spec.name}`)).toEqual(['docs/a', 'docs/b'])
  })

  it('アプリを起動し直したら、承認待ちは消える（待っていた実行は、もう無い）', () => {
    const base: Conversation = { id: 'c', title: 't', createdAt: 0, updatedAt: 0, seats: [], mode: {} as Conversation['mode'], budgetUsd: 1, entries: [], runs: [] }
    const approval = { id: 'a', runId: 'r', entryId: 'e', seatName: '席1', tool: 'x', title: 'x', group: 'docs', input: '{}', createdAt: 0 }
    expect(closeInterrupted({ ...base, approvals: [approval] }).approvals).toBeUndefined()
    const streaming = closeInterrupted({
      ...base,
      approvals: [approval],
      runs: [{ id: 'r', mode: 'single', status: 'running', startedAt: 0, plannedCalls: { min: 1, max: 1 } }] as Conversation['runs'],
      entries: [{ id: 'e', runId: 'r', seatId: 's', speakerName: '席1', kind: 'message', status: 'streaming', content: '', createdAt: 0, tools: [{ id: 'c1', name: 'x', title: 'x', group: 'docs', input: '{}', status: 'awaiting' }] }],
    })
    expect(streaming.approvals).toBeUndefined()
    expect(streaming.entries[0]).toMatchObject({ status: 'aborted', tools: [{ status: 'error' }] })
  })
})
