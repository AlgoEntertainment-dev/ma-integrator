import { describe, expect, it } from 'vitest'
import { CONTROL_TOOLS, controlStatus, runControl, type ControlPorts } from './control'
import { claudeCodeCommand } from '../ui/Control'
import type { Conversation, RunRecord } from './types'
import type { Entry } from '../engine'

// 0.6.40：ほかの AI から、このアプリを操作する MCP の道具

const run = (id: string, status: RunRecord['status'], extra: Partial<RunRecord> = {}): RunRecord => ({ id, mode: 'single', status, startedAt: 0, plannedCalls: { min: 1, max: 1 }, ...extra }) as RunRecord
const entry = (id: string, runId: string, seatId: string | null, content: string, extra: Partial<Entry> = {}): Entry =>
  ({ id, runId, seatId, speakerName: seatId ? 'AI 1' : 'you', kind: 'message', status: 'done', content, createdAt: 1_700_000_000_000, ...extra }) as Entry
const conv = (id: string, runs: RunRecord[], entries: Entry[] = [], extra: Partial<Conversation> = {}): Conversation =>
  ({ id, title: `t-${id}`, createdAt: 0, updatedAt: 0, runs, entries, seats: [], ...extra }) as unknown as Conversation

/** コアの代わり。送ったもの・止めたものを控える */
function fakePorts(list: Conversation[], options: { blocker?: string | null; busy?: string[] } = {}) {
  const log: string[] = []
  let clock = 0
  const ports: ControlPorts = {
    conversations: () => list,
    busy: (id) => options.busy?.includes(id) ?? false,
    newId: () => 'new1',
    create: (id, title) => {
      list.unshift(conv(id, [], [], { title: title ?? 'untitled' }))
      log.push(`create:${id}:${title ?? ''}`)
    },
    blocker: () => options.blocker ?? null,
    send: (id, text) => log.push(`send:${id}:${text}`),
    queue: (id, text) => {
      const c = list.find((x) => x.id === id)!
      c.queued = [...(c.queued ?? []), { id: 'q', text, at: 0 }]
      log.push(`queue:${id}:${text}`)
    },
    stop: (id) => log.push(`stop:${id}`),
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
  }
  return { ports, log }
}

const parse = (content: string): Record<string, unknown> => JSON.parse(content) as Record<string, unknown>

describe('操作の MCP（0.6.40）', () => {
  it('道具は6つだけ。承認・設定・消すは無い', async () => {
    expect([...CONTROL_TOOLS]).toEqual(['list_conversations', 'read_conversation', 'new_conversation', 'send_message', 'stop', 'wait_for_reply'])
    const { ports, log } = fakePorts([conv('a', [])])
    for (const tool of ['plan_approve', 'tool_decide', 'conversation_remove', 'key_set']) {
      expect(await runControl(tool, { conversation_id: 'a' }, ports)).toEqual({ content: 'Unknown tool.', isError: true })
    }
    expect(log).toEqual([])
  })

  it('会話の様子', () => {
    expect(controlStatus(conv('a', []))).toBe('idle')
    expect(controlStatus(conv('a', [run('r', 'running')]))).toBe('working')
    expect(controlStatus(conv('a', [run('r', 'completed')]), true)).toBe('working')
    expect(controlStatus(conv('a', [run('r', 'awaiting_approval')]))).toBe('waiting_for_human')
    expect(controlStatus(conv('a', [run('r', 'completed')], [], { approvals: [{} as never] }))).toBe('waiting_for_human')
    expect(controlStatus(conv('a', [run('r', 'completed')]))).toBe('done')
    expect(controlStatus(conv('a', [run('r', 'budget_exceeded')]))).toBe('failed')
    expect(controlStatus(conv('a', [run('r', 'stopped')]))).toBe('stopped')
  })

  it('一覧は新しい順。読むときは、長い文を切り、畳んだ発言は出さない', async () => {
    const long = 'x'.repeat(5000)
    const a = conv('a', [run('r1', 'completed')], [entry('e1', 'r1', null, 'hi'), entry('e2', 'r1', 's1', long), entry('e3', 'r1', 's1', 'old', { rewound: 'w' })], { updatedAt: 5 })
    const b = conv('b', [], [], { updatedAt: 9 })
    const { ports } = fakePorts([a, b])
    const list = parse((await runControl('list_conversations', {}, ports)).content)
    expect((list.conversations as { id: string; status: string }[]).map((c) => [c.id, c.status])).toEqual([
      ['b', 'idle'],
      ['a', 'done'],
    ])
    const read = parse((await runControl('read_conversation', { conversation_id: 'a', last: 5 }, ports)).content)
    const messages = read.messages as { id: string; from: string; text: string }[]
    expect(messages.map((m) => [m.id, m.from])).toEqual([
      ['e1', 'user'],
      ['e2', 'ai'],
    ])
    expect(messages[1].text.length).toBeLessThan(4100)
    expect(messages[1].text).toContain('5000 characters in total')
    expect(await runControl('read_conversation', { conversation_id: 'zzz' }, ports)).toMatchObject({ isError: true })
  })

  it('送る：空いていれば送る。動いていれば「終わったら送る」へ。人の答えを待っていれば送らない', async () => {
    const idle = conv('a', [run('r', 'completed')])
    const working = conv('b', [run('r', 'running')])
    const asking = conv('c', [run('r', 'awaiting_approval')])
    const { ports, log } = fakePorts([idle, working, asking])
    expect(parse((await runControl('send_message', { conversation_id: 'a', text: ' hello ' }, ports)).content).result).toBe('sent')
    expect(parse((await runControl('send_message', { conversation_id: 'b', text: 'later' }, ports)).content).result).toBe('queued')
    const refused = await runControl('send_message', { conversation_id: 'c', text: 'x' }, ports)
    expect(refused.isError).toBe(true)
    expect(refused.content).toContain('approve the plan')
    expect((await runControl('send_message', { conversation_id: 'a', text: '  ' }, ports)).isError).toBe(true)
    expect((await runControl('send_message', { conversation_id: 'a', text: 'y'.repeat(20001) }, ports)).isError).toBe(true)
    expect((await runControl('send_message', { conversation_id: 'b', text: 'y'.repeat(4001) }, ports)).isError).toBe(true)
    expect(log).toEqual(['send:a:hello', 'queue:b:later'])
  })

  it('送れない理由があれば、その理由を返す', async () => {
    const { ports, log } = fakePorts([conv('a', [])], { blocker: 'no API key' })
    const out = await runControl('send_message', { conversation_id: 'a', text: 'hi' }, ports)
    expect(out).toEqual({ content: 'Not sent: no API key', isError: true })
    expect(log).toEqual([])
  })

  it('新しい会話：題名と、最初の発言', async () => {
    const { ports, log } = fakePorts([])
    const out = parse((await runControl('new_conversation', { title: 'Plan', message: 'start' }, ports)).content)
    expect(out).toMatchObject({ conversation_id: 'new1', result: 'sent' })
    expect(log).toEqual(['create:new1:Plan', 'send:new1:start'])
  })

  it('止める・返事を待つ（終わるまで／時間切れ）', async () => {
    const r = run('r2', 'running')
    const c = conv('a', [run('r1', 'completed'), r], [entry('e1', 'r1', null, 'old'), entry('e2', 'r2', null, 'q'), entry('e3', 'r2', 's1', 'answer')])
    const { ports, log } = fakePorts([c])
    expect(parse((await runControl('stop', { conversation_id: 'a' }, ports)).content).result).toBe('stop_requested')
    expect(log).toEqual(['stop:a'])
    // 時間切れ：まだ動いている
    const late = parse((await runControl('wait_for_reply', { conversation_id: 'a', timeout_seconds: 2 }, ports)).content)
    expect(late).toMatchObject({ status: 'working', timed_out: true })
    // 終わった：最後の実行の発言だけを返す
    r.status = 'completed'
    const done = parse((await runControl('wait_for_reply', { conversation_id: 'a' }, ports)).content)
    expect(done.status).toBe('done')
    expect(done.timed_out).toBeUndefined()
    expect((done.messages as { id: string }[]).map((m) => m.id)).toEqual(['e2', 'e3'])
  })

  it('Claude Code に足すコマンド（公式の書き方）', () => {
    expect(claudeCodeCommand('http://127.0.0.1:47820/mcp', 'abc')).toBe('claude mcp add --transport http --scope user ma-integration http://127.0.0.1:47820/mcp --header "Authorization: Bearer abc"')
  })
})
