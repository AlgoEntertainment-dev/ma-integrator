import { describe, expect, it } from 'vitest'
import { BUNDLED_CATALOG } from '../catalog'
import { createMockProvider, toMarkdown, type MockProvider, type Provider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import type { CatalogSource, CorePlatform } from './platform'
import { applyEvent, receptionOf, type CoreCommand, type CoreEvent, type CoreState } from './protocol'
import { DEFAULT_SETTINGS, type Conversation, type KeyReadiness } from './types'

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))

// 待つのは、時計で 10 秒まで（回数で数えると、全部のテストを一度に動かして PC が混んだとき、足りないことがあった。0.5.4）
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  const end = Date.now() + 10_000
  while (Date.now() < end) {
    if (check()) return
    await tick(5)
  }
  if (check()) return
  throw new Error(`timed out waiting for ${label}`)
}

interface Rig {
  core: Core
  events: CoreEvent[]
  storage: ReturnType<typeof memoryStorage>
  mock: MockProvider
  /** いま開いている会話（先頭の会話） */
  conv(): Conversation
  /** キーの状態を変えて、変わったことを知らせる */
  setKeys(keys: KeyReadiness): void
}

/** 画面なしで、コアだけを動かす。通信はモック、保存はメモリ */
async function rig(
  options: {
    mock?: MockProvider
    providers?: Record<string, Provider>
    keys?: KeyReadiness
    stored?: Conversation[]
    settings?: unknown
    catalog?: CatalogSource
  } = {},
): Promise<Rig> {
  const mock = options.mock ?? createMockProvider({ respond: () => ({ text: '答え', costUsd: 0.001 }), delayMs: 1 })
  const storage = memoryStorage({ conversations: options.stored, settings: options.settings })
  const events: CoreEvent[] = []
  let keys = options.keys ?? { locked: false, ready: {} }
  let keysListener: (() => void) | undefined
  const platform: CorePlatform = {
    provider: (id) => (id === 'mock' ? mock : options.providers?.[id]),
    storage,
    keyReadiness: async () => keys,
    onKeysChanged: (l) => {
      keysListener = l
    },
    catalog: options.catalog ?? bundledOnlyCatalog(),
  }
  const core = createCore(platform, (e) => events.push(e))
  await core.init()
  return {
    core,
    events,
    storage,
    mock,
    conv: () => core.getState().conversations[0],
    setKeys: (next) => {
      keys = next
      keysListener?.()
    },
  }
}

/** 最初の席をモックにして、送信できる状態にする */
function useMock(r: Rig): string {
  const conv = r.conv()
  r.core.handle({ type: 'seat_update', convId: conv.id, seatId: conv.seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
  return conv.id
}

const lastRun = (r: Rig) => r.conv().runs[r.conv().runs.length - 1]

describe('コア：コマンドを受けて、イベントを返す', () => {
  it('起動すると、会話が1つあり、状態の全体（snapshot）を出す', async () => {
    const r = await rig()
    expect(r.core.getState().conversations).toHaveLength(1)
    const snapshot = r.events.find((e) => e.type === 'snapshot')
    expect(snapshot).toBeDefined()
    expect(snapshot?.type === 'snapshot' && snapshot.state.conversations).toHaveLength(1)
  })

  it('イベントには通し番号が付き、1ずつ増える', async () => {
    const r = await rig()
    const convId = useMock(r)
    r.core.handle({ type: 'send', convId, text: 'こんにちは' })
    await until(() => lastRun(r)?.status === 'completed', 'run to complete')
    const seqs = r.events.map((e) => e.seq)
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0] + i))
    expect(r.core.getState().seq).toBe(seqs[seqs.length - 1])
  })

  it('画面は、イベントだけを順に反映すれば、コアと同じ状態になる', async () => {
    const r = await rig()
    const convId = useMock(r)
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'mode_set', convId, change: { debate: true, rounds: 2 } })
    const second = r.conv().seats[1].id
    r.core.handle({ type: 'seat_update', convId, seatId: second, patch: { providerId: 'mock', modelId: 'mock/model', name: '二人目' } })
    r.core.handle({ type: 'send', convId, text: '議題' })
    await until(() => lastRun(r)?.status === 'completed', 'debate to complete')
    r.core.handle({ type: 'conversation_rename', id: convId, title: '名前を変えた' })
    r.core.handle({ type: 'settings_update', patch: { maxOutputTokens: 8192 } })

    // 画面の側：JSON にして受け取り、イベントを順に反映する（プロセスをまたぐのと同じ条件）
    let mirror: CoreState | undefined
    for (const raw of r.events) {
      const event = JSON.parse(JSON.stringify(raw)) as CoreEvent
      if (event.type === 'snapshot') mirror = event.state
      else if (mirror) mirror = applyEvent(mirror, event)
    }
    expect(mirror).toEqual(JSON.parse(JSON.stringify(r.core.getState())))
    expect(mirror?.conversations[0].entries.filter((e) => e.seatId !== null)).toHaveLength(4)
  })

  it('断片（entry_delta）をつなぐと、最後の発言の内容になる', async () => {
    const mock = createMockProvider({ respond: () => 'とても長い返事です。'.repeat(5), delayMs: 1, chunkSize: 4 })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'send', convId, text: 'q' })
    await until(() => lastRun(r)?.status === 'completed', 'run to complete')
    const reply = r.conv().entries[1]
    const deltas = r.events.filter((e) => e.type === 'entry_delta' && e.entryId === reply.id)
    expect(deltas.length).toBeGreaterThan(3)
    expect(deltas.map((e) => (e.type === 'entry_delta' ? e.text : '')).join('')).toBe(reply.content)
  })

  it('会話を作る・改名する・削除する。最後の1つを消すと、新しい会話ができる', async () => {
    const r = await rig()
    const first = r.conv().id
    r.core.handle({ type: 'conversation_new', id: 'conv-2' })
    expect(r.core.getState().conversations.map((c) => c.id)).toEqual(['conv-2', first])
    r.core.handle({ type: 'conversation_rename', id: 'conv-2', title: '  新しい名前  ' })
    expect(r.conv().title).toBe('新しい名前')
    r.core.handle({ type: 'conversation_remove', id: 'conv-2' })
    r.core.handle({ type: 'conversation_remove', id: first })
    expect(r.core.getState().conversations).toHaveLength(1)
    expect(r.conv().id).not.toBe(first)
    expect(r.events.filter((e) => e.type === 'conversation_removed')).toHaveLength(2)
  })
})

describe('コア：実行は画面に縛られない', () => {
  it('画面が1つもつながっていなくても、実行は最後まで進み、保存される', async () => {
    const r = await rig()
    const convId = useMock(r)
    // イベントを受け取る画面は無い（events は誰も読まない）。コマンドを1つ送るだけ
    r.core.handle({ type: 'send', convId, text: '留守のあいだに進めて' })
    await until(() => lastRun(r)?.status === 'completed', 'run to complete')
    await until(() => r.storage.conversations.get(convId)?.runs[0]?.status === 'completed', 'save')
    const saved = r.storage.conversations.get(convId)!
    expect(saved.entries.map((e) => e.status)).toEqual(['done', 'done'])
    expect(saved.entries[1].content).toBe('答え')
  })

  it('実行の途中で開き直した画面は、hello で途中経過を受け取り、続きも追える', async () => {
    const mock = createMockProvider({ respond: () => 'あいうえおかきくけこ'.repeat(6), delayMs: 3, chunkSize: 5 })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'send', convId, text: '長い話をして' })
    await until(() => (r.conv().entries[1]?.content.length ?? 0) >= 10, 'some streamed text')

    // ここで画面を開き直したとする：それまでのイベントは受け取っていない
    const from = r.events.length
    r.core.handle({ type: 'hello' })
    const snapshot = r.events[from]
    expect(snapshot.type).toBe('snapshot')
    if (snapshot.type !== 'snapshot') throw new Error('unreachable')
    const partial = snapshot.state.conversations[0].entries[1]
    expect(partial.status).toBe('streaming')
    expect(partial.content.length).toBeGreaterThanOrEqual(10)
    expect(snapshot.state.conversations[0].runs[0].status).toBe('running')

    // 続きのイベントを反映していけば、完了まで追える
    await until(() => lastRun(r)?.status === 'completed', 'run to complete')
    let mirror = snapshot.state
    for (const e of r.events.slice(from + 1)) mirror = applyEvent(mirror, e)
    expect(mirror.conversations[0].entries[1]).toMatchObject({ status: 'done', content: 'あいうえおかきくけこ'.repeat(6) })
    expect(mirror.conversations[0].runs[0].status).toBe('completed')
  })

  it('stop コマンドで、実行中の通信を中断する', async () => {
    const mock = createMockProvider({ respond: () => '長い返事'.repeat(100), delayMs: 5 })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'send', convId, text: 'q' })
    await until(() => r.conv().entries[1]?.status === 'streaming', 'stream to start')
    r.core.handle({ type: 'stop', convId })
    await until(() => lastRun(r)?.status === 'stopped', 'run to stop')
    expect(r.conv().entries[1].status).toBe('aborted')
  })

  it('実行中と承認待ちの間は、席とモードを変えるコマンドを受け付けない', async () => {
    const mock = createMockProvider({ respond: () => '長い返事'.repeat(50), delayMs: 5 })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'send', convId, text: 'q' })
    await until(() => r.conv().entries[1]?.status === 'streaming', 'stream to start')
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'mode_set', convId, change: { debate: true } })
    r.core.handle({ type: 'send', convId, text: '割り込み' })
    expect(r.conv().seats).toHaveLength(1)
    expect(r.conv().mode.debate).toBe(false)
    expect(r.conv().runs).toHaveLength(1)
    r.core.handle({ type: 'stop', convId })
    await until(() => lastRun(r)?.status === 'stopped', 'run to stop')
  })

  it('前回の起動で途切れた実行は、起動時に「停止」にそろえる', async () => {
    const first = await rig()
    const convId = useMock(first)
    first.core.handle({ type: 'send', convId, text: 'q' })
    await until(() => lastRun(first)?.status === 'completed', 'run')
    const stored = JSON.parse(JSON.stringify(first.conv())) as Conversation
    stored.runs[0].status = 'running'
    stored.entries[1].status = 'streaming'
    const second = await rig({ stored: [stored] })
    expect(second.conv().runs[0].status).toBe('stopped')
    expect(second.conv().entries[1].status).toBe('aborted')
  })
})

describe('コア：止めて見るところと、作業ノート（0.4.0）', () => {
  const plan = JSON.stringify({
    tasks: [
      { id: 't1', seat: 'AI 2', instruction: '絵を描く', doneCriteria: ['ある', '青い', '丸い'], dependsOn: [], checkpoint: true },
      { id: 't2', seat: 'AI 2', instruction: '組み込む', doneCriteria: ['ある', '動く', '速い'], dependsOn: ['t1'] },
    ],
    overallCriteria: ['絵がある', '動く', '速い'],
  })
  const respond = (req: { messages: { content: unknown }[] }): string => {
    const system = String(req.messages[0].content)
    if (system.includes('{"tasks":[')) return plan
    if (system.includes('作業ノート')) return '{"decisions":"- 絵は青","progress":"- できた","artifacts":"- t1：絵"}'
    if (system.includes('"criteria"')) return '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
    if (system.includes('最終報告')) return '最終報告です'
    return '成果物'
  }

  it('止めて見る作業が終わると判断待ちになる。差し戻すと、人の意見でやり直し、続けると最後まで進む。ノートは、人の行が残る', async () => {
    const mock = createMockProvider({ delayMs: 1, respond })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[1].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager' } })
    r.core.handle({ type: 'note_edit', convId, section: 'decisions', text: '- 文字は大きく' })
    expect(r.conv().note?.human?.decisions).toEqual(['- 文字は大きく'])
    r.core.handle({ type: 'send', convId, text: '絵のゲームを作って' })
    await until(() => lastRun(r)?.status === 'awaiting_approval', 'plan')
    // 計画の指示に、作業ノートの全体が入る
    expect(String(mock.requests[0].messages[0].content)).toContain('文字は大きく')
    expect(lastRun(r).plan?.overallCriteria).toEqual(['絵がある', '動く', '速い'])
    r.core.handle({ type: 'plan_approve', convId })
    await until(() => lastRun(r)?.status === 'awaiting_decision', 'checkpoint')
    expect(lastRun(r).board?.map((s) => [s.taskId, s.status, s.checkpoint])).toEqual([
      ['t1', 'done', 'waiting'],
      ['t2', 'waiting', undefined],
    ])
    r.core.handle({ type: 'checkpoint_decide', convId, taskId: 't1', action: 'redo', notes: 'もっと青く' })
    await until(() => lastRun(r)?.board?.[0].checkpoint === 'waiting' && lastRun(r)?.board?.[0].humanRejects === 1, 'redo')
    expect(mock.requests.some((q) => q.messages.some((m) => String(m.content).includes('もっと青く')))).toBe(true)
    r.core.handle({ type: 'checkpoint_decide', convId, taskId: 't1', action: 'continue' })
    await until(() => lastRun(r)?.status === 'completed', 'completed')
    expect(lastRun(r).finishing).toMatchObject({ status: 'done' })
    expect(r.conv().note?.decisions).toBe('- 文字は大きく\n- 絵は青')
    // 作業者には、実行を始めたときの「決めたこと」が渡る
    const worker = mock.requests.find((q) => String(q.messages[1]?.content ?? '').startsWith('# 指示書\n組み込む'))!
    expect(String(worker.messages[1].content)).toContain('文字は大きく')
  })

  it('ほかの作業が動いている間に、止めて見るところで「続ける」と判断しても、人の判断の回数に数える', async () => {
    const slowPlan = JSON.stringify({
      tasks: [
        { id: 't1', seat: 'AI 2', instruction: '絵を描く', doneCriteria: ['ある', '青い', '丸い'], dependsOn: [], checkpoint: true },
        { id: 't2', seat: 'AI 2', instruction: 'ゆっくり書く', doneCriteria: ['ある', '長い', '丁寧'], dependsOn: [] },
      ],
      overallCriteria: ['絵がある', '動く', '速い'],
    })
    const mock = createMockProvider({
      delayMs: 1,
      respond: (req) => {
        if (String(req.messages[0].content).includes('{"tasks":[')) return slowPlan
        if (String(req.messages[1]?.content ?? '').startsWith('# 指示書\nゆっくり書く')) return 'ゆっくり'.repeat(1500)
        return respond(req)
      },
    })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[1].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true } })
    r.core.handle({ type: 'send', convId, text: '絵のゲームを作って' })
    await until(() => lastRun(r)?.status === 'awaiting_approval', 'plan')
    r.core.handle({ type: 'plan_approve', convId })
    await until(() => lastRun(r)?.board?.[0].checkpoint === 'waiting', 'checkpoint')
    expect(lastRun(r).status).toBe('running')
    const before = lastRun(r).effort?.approvals ?? 0
    r.core.handle({ type: 'checkpoint_decide', convId, taskId: 't1', action: 'continue' })
    await until(() => lastRun(r)?.status === 'completed', 'completed')
    expect(lastRun(r).effort?.approvals).toBe(before + 1)
  })
})

describe('コア：新しい「並列」（0.4.0）', () => {
  it('マネージャーに計画を作らせず、依頼を1つの作業にして承認待ち。人が分けて開始すると、確認なしで終わる。あとから「マネージャーに任せる」ができる', async () => {
    const mock = createMockProvider({
      delayMs: 1,
      respond: (req) => {
        const system = String(req.messages[0].content)
        if (system.includes('"criteria"')) return '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
        return '成果物'
      },
    })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'mode_choose', convId, choice: 'tasks' })
    expect(r.conv().mode).toMatchObject({ roles: 'manager', direct: true })
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[1].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'send', convId, text: '記事と表を作って' })
    await until(() => lastRun(r)?.status === 'awaiting_approval', 'plan')
    expect(mock.requests).toHaveLength(0)
    const run = lastRun(r)
    expect(run.direct).toBe(true)
    expect(run.plan?.tasks).toMatchObject([{ id: 't1', instruction: '記事と表を作って' }])
    expect(run.plan?.cards?.map((c) => c.seatId)).toEqual(r.conv().seats.map((s) => s.id))
    // 人が、2つに分けて、席を選ぶ
    const [s1, s2] = r.conv().seats.map((s) => s.id)
    r.core.handle({
      type: 'plan_edit',
      convId,
      plan: {
        tasks: [
          { ...run.plan!.tasks[0], instruction: '記事を書く', seatId: s1 },
          { id: 't2', seatId: s2, instruction: '表を作る', doneCriteria: '- 表がある\n- 3行ある', dependsOn: [] },
        ],
      },
    })
    expect(lastRun(r).plannedCalls).toEqual({ min: 2, max: 2 })
    r.core.handle({ type: 'plan_approve', convId })
    await until(() => lastRun(r)?.status === 'completed', 'execution')
    expect(lastRun(r).board?.map((s) => s.status)).toEqual(['done', 'done'])
    // 確認も最終報告も無い（作業の2回だけ）
    expect(mock.requests).toHaveLength(2)
    expect(r.conv().entries.some((e) => e.kind === 'report')).toBe(false)
    // あとから、マネージャーに任せる（チャットの席が確かめる）
    r.core.handle({ type: 'task_later', convId, runId: lastRun(r).id, taskId: 't2', kind: 'manager' })
    await until(() => mock.requests.length === 3 && lastRun(r)?.status === 'completed', 'manager check')
    expect(String(mock.requests[2].messages[0].content)).toContain('"criteria"')
    expect(lastRun(r).board?.[1]).toMatchObject({ status: 'done', verdicts: [{ met: true }, { met: true }] })
  })
})

describe('コア：マネージャー型もコマンドとイベントで進む', () => {
  const planJson = (seat: string): string =>
    JSON.stringify({ tasks: [{ id: 't1', seat, instruction: '調べる', doneCriteria: ['3つある', '出典がある', '日本語で書いてある'], dependsOn: [] }] })

  it('計画 → 承認待ち → plan_approve → 作業・確認・最終報告', async () => {
    const mock = createMockProvider({
      delayMs: 1,
      respond: (req) => {
        const system = req.messages[0].content
        if (system.includes('{"tasks":[')) return planJson('AI 2')
        if (system.includes('"criteria"')) return '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"},{"index":4,"met":true,"evidence":"ok"},{"index":5,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
        if (system.includes('最終報告')) return '最終報告です'
        return '成果物'
      },
    })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[1].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager' } })
    r.core.handle({ type: 'send', convId, text: '記事を作って' })
    await until(() => lastRun(r)?.status === 'awaiting_approval', 'plan')
    expect(lastRun(r).plan?.tasks).toHaveLength(1)
    // 承認するまで、作業は始まらない
    expect(mock.requests).toHaveLength(1)

    r.core.handle({ type: 'plan_approve', convId })
    await until(() => lastRun(r)?.status === 'completed', 'execution')
    expect(lastRun(r).board?.[0].status).toBe('done')
    expect(r.conv().entries[r.conv().entries.length - 1]).toMatchObject({ kind: 'report', content: '最終報告です' })
  })

  it('2つの画面から同時に編集したとき：別の項目は両方残り、計画は、古い版をもとにした編集を受け付けない', async () => {
    // 計画は、あとで付け直す席の名前で作らせる
    const mock = createMockProvider({ delayMs: 1, respond: () => planJson('スマホが付けた名前') })
    const r = await rig({ mock })
    const convId = useMock(r)
    const seatId = r.conv().seats[0].id
    // 席の、別の項目を、PC とスマホが、それぞれ変える：両方とも残る。どの画面の変更かが、イベントに付く
    r.core.handle({ type: 'seat_update', convId, seatId, patch: { name: 'PC が付けた名前' }, origin: 'pc' })
    r.core.handle({ type: 'seat_update', convId, seatId, patch: { role: 'スマホが書いた役割' }, origin: 'phone' })
    expect(r.conv().seats[0]).toMatchObject({ name: 'PC が付けた名前', role: 'スマホが書いた役割' })
    const changes = r.events.filter((e) => e.type === 'conversation').slice(-2)
    expect(changes.map((e) => (e.type === 'conversation' ? e.by : undefined))).toEqual(['pc', 'phone'])
    // 同じ項目は、後から届いたほうが残る
    r.core.handle({ type: 'seat_update', convId, seatId, patch: { name: 'スマホが付けた名前' }, origin: 'phone' })
    expect(r.conv().seats[0].name).toBe('スマホが付けた名前')

    r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager' } })
    r.core.handle({ type: 'send', convId, text: '依頼', origin: 'pc' })
    await until(() => lastRun(r)?.status === 'awaiting_approval', 'plan')
    // 実行の進み（コマンドを受けて、その場で起きた変化ではないもの）には、どの画面かは、付かない
    const last = r.events.filter((e) => e.type === 'conversation').at(-1)
    expect(last?.type === 'conversation' && last.by).toBeUndefined()
    const base = lastRun(r).planRev ?? 0
    expect(base).toBe(1)
    const plan = lastRun(r).plan!
    // PC が、計画を直す → 版が進む
    r.core.handle({ type: 'plan_edit', convId, plan: { tasks: [{ ...plan.tasks[0], instruction: 'PC が直した指示' }] }, base, origin: 'pc' })
    expect(lastRun(r).plan?.tasks[0].instruction).toBe('PC が直した指示')
    expect(lastRun(r).planRev).toBe(base + 1)
    // スマホが、古い版をもとに直して送る → 受け付けない（PC の編集は、消えない）。受け付けなかったことを、知らせる
    r.core.handle({ type: 'plan_edit', convId, plan: { tasks: [{ ...plan.tasks[0], instruction: 'スマホが直した指示' }] }, base, origin: 'phone' })
    expect(lastRun(r).plan?.tasks[0].instruction).toBe('PC が直した指示')
    expect(r.events.at(-1)).toMatchObject({ type: 'conflict', convId, what: 'plan', by: 'phone' })
    // 最新の版をもとにすれば、受け付ける。版を付けない編集（前の版の画面）も、これまでどおり受け付ける
    r.core.handle({ type: 'plan_edit', convId, plan: { tasks: [{ ...plan.tasks[0], instruction: 'スマホが、最新をもとに直した' }] }, base: base + 1, origin: 'phone' })
    expect(lastRun(r).plan?.tasks[0].instruction).toBe('スマホが、最新をもとに直した')
    r.core.handle({ type: 'plan_edit', convId, plan })
    expect(lastRun(r).plan).toEqual(plan)
    r.core.handle({ type: 'run_cancel', convId })
  })

  it('run_cancel で、承認待ちの実行を取り消す', async () => {
    const mock = createMockProvider({ delayMs: 1, respond: () => planJson('AI 1') })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager' } })
    r.core.handle({ type: 'send', convId, text: '依頼' })
    await until(() => lastRun(r)?.status === 'awaiting_approval', 'plan')
    r.core.handle({ type: 'run_cancel', convId })
    expect(lastRun(r).status).toBe('stopped')
    expect(mock.requests).toHaveLength(1)
  })
})

describe('コア：保存', () => {
  it('変更のたびに、前の書き込みが終わってから最新の内容を書く（途中の内容で上書きしない）', async () => {
    const r = await rig()
    const convId = r.conv().id
    const seatId = r.conv().seats[0].id
    for (const name of ['あ', 'あい', 'あいう', 'あいうえ']) {
      r.core.handle({ type: 'seat_update', convId, seatId, patch: { name } })
    }
    await until(() => r.storage.conversations.get(convId)?.seats[0].name === 'あいうえ', 'final save')
    // 4回の変更を、まとめて少ない回数で書いている
    expect(r.storage.saves).toBeLessThanOrEqual(4)
  })

  it('保存してあった会話と設定を読み込む。設定の知らない項目（昔の版のキーなど）は捨てる', async () => {
    const first = await rig()
    const stored = JSON.parse(JSON.stringify(first.conv())) as Conversation
    stored.title = '前回の会話'
    const r = await rig({
      stored: [stored],
      settings: { defaultBudgetUsd: 2, maxOutputTokens: 1000, apiKeys: { openrouter: 'sk-or-old-plaintext' } },
    })
    expect(r.conv().title).toBe('前回の会話')
    expect(r.core.getState().settings).toEqual({ ...DEFAULT_SETTINGS, defaultBudgetUsd: 2, maxOutputTokens: 1000 })
    expect(JSON.stringify(r.core.getState())).not.toContain('sk-or-old-plaintext')
  })
})

describe('コア：キー', () => {
  const idleProvider = (id: string): Provider => ({
    ...createMockProvider({ id, models: [{ id: `${id}-model`, name: 'M' }] }),
    id,
  })

  it('キーが要る接続先は、キーが使えない間は送信できない', async () => {
    const r = await rig({ providers: { openrouter: idleProvider('openrouter') } })
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { providerId: 'openrouter', modelId: 'x/a' } })
    r.core.handle({ type: 'send', convId, text: 'q' })
    expect(r.conv().runs).toHaveLength(0)
    r.setKeys({ locked: false, ready: { openrouter: true } })
    await until(() => r.core.getState().keys.ready.openrouter === true, 'keys')
    r.core.handle({ type: 'send', convId, text: 'q' })
    expect(r.conv().runs).toHaveLength(1)
  })

  it('本人確認がまだ（locked）の間は送信できない', async () => {
    const r = await rig({ providers: { openrouter: idleProvider('openrouter') }, keys: { locked: true, ready: {} } })
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { providerId: 'openrouter', modelId: 'x/a' } })
    r.core.handle({ type: 'send', convId, text: 'q' })
    expect(r.conv().runs).toHaveLength(0)
  })

  it('キーが使えるようになった接続先は、モデル一覧を取り直す', async () => {
    const r = await rig({ providers: { openai: idleProvider('openai') } })
    await until(() => r.core.getState().models.openai?.status === 'idle', 'idle')
    r.setKeys({ locked: false, ready: { openai: true } })
    await until(() => r.core.getState().models.openai?.status === 'ready', 'models')
    expect(r.core.getState().models.openai.list.map((m) => m.id)).toEqual(['openai-model'])
  })
})

describe('キーは、状態・イベント・保存・書き出しのどこにも入らない', () => {
  const SECRET = 'sk-or-v1-THIS-IS-A-SECRET-KEY-0123456789'

  it('コアの取り決め（コマンド）に、キーを運ぶものが無い', () => {
    // CoreCommand のどの種類にも、キーを入れる項目が無いことを、実際の値で確かめる
    const commands: CoreCommand[] = [
      { type: 'hello' },
      { type: 'settings_update', patch: { maxOutputTokens: 100 } },
      { type: 'models_reload', providerId: 'openrouter' },
    ]
    for (const c of commands) expect(JSON.stringify(c)).not.toMatch(/key|secret|token":/i)
  })

  it('設定の更新にキーらしい項目を紛れ込ませても、捨てられて、保存も配信もされない', async () => {
    const r = await rig()
    r.core.handle({
      type: 'settings_update',
      patch: { maxOutputTokens: 2048, apiKeys: { openrouter: SECRET }, openrouterKey: SECRET } as never,
    })
    await tick(5)
    expect(JSON.stringify(r.core.getState())).not.toContain(SECRET)
    expect(JSON.stringify(r.events)).not.toContain(SECRET)
    expect(JSON.stringify(r.storage.settings)).not.toContain(SECRET)
    expect(r.core.getState().settings.maxOutputTokens).toBe(2048)
  })

  it('キーの状態として配るのは「使えるかどうか」だけ（末尾4文字も配らない）', async () => {
    const r = await rig({ keys: { locked: false, ready: { openrouter: true } } })
    const snapshot = r.events.find((e) => e.type === 'snapshot')
    expect(snapshot?.type === 'snapshot' && snapshot.state.keys).toEqual({ locked: false, ready: { openrouter: true } })
  })

  it('通信が失敗したときのエラー表示と、Markdown の書き出しにも、キーは入らない', async () => {
    // 接続先はキーを知らない（キーは Rust 側の中継が付ける）ので、エラーの文面にも出ようがない
    const mock = createMockProvider({ respond: () => ({ text: '', error: 'HTTP 401: invalid credentials' }) })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'send', convId, text: 'q' })
    await until(() => lastRun(r)?.status === 'failed', 'run to fail')
    const everything = JSON.stringify([r.core.getState(), r.events, [...r.storage.conversations.values()]])
    expect(everything).not.toContain(SECRET)
    expect(mock.requests.every((req) => !JSON.stringify(req.messages).includes(SECRET))).toBe(true)
    expect(toMarkdown(r.conv().title, r.conv().entries)).not.toContain(SECRET)
  })
})

describe('コア：OpenRouter 経由で試す', () => {
  const until = async (check: () => boolean, label: string): Promise<void> => {
    for (let i = 0; i < 400; i++) {
      if (check()) return
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error(`timed out waiting for ${label}`)
  }

  async function failingDirect(): Promise<{ r: Rig; convId: string; direct: MockProvider; via: MockProvider }> {
    // 直接の接続先は、要求の形が合わずに断られる。OpenRouter には、同じモデルがある
    const direct = createMockProvider({
      id: 'anthropic',
      models: [{ id: 'claude-top-9', name: 'Claude Top 9' }],
      respond: () => ({ text: '', error: 'HTTP 400 [invalid_request_error]: max_tokens: Extra inputs are not permitted' }),
    })
    const via = createMockProvider({
      id: 'openrouter',
      models: [{ id: 'anthropic/claude-top-9', name: 'Claude Top 9', promptPrice: 1e-6, completionPrice: 5e-6 }],
      respond: () => ({ text: 'OpenRouter 経由の答え', costUsd: 0.001 }),
    })
    const r = await rig({ providers: { anthropic: direct, openrouter: via }, keys: { locked: false, ready: { anthropic: true, openrouter: true } } })
    await until(() => r.core.getState().models.openrouter?.status === 'ready' && r.core.getState().models.anthropic?.status === 'ready', 'models')
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { providerId: 'anthropic', modelId: 'claude-top-9' } })
    r.core.handle({ type: 'send', convId, text: '質問です' })
    await until(() => r.conv().entries.some((e) => e.status === 'error') && r.conv().runs[0].status !== 'running', 'failure')
    return { r, convId, direct, via }
  }

  it('自動では切り替えない。ボタンで頼むと、席を OpenRouter の同じモデルに替えて、同じ依頼を送り直す', async () => {
    const { r, convId, via } = await failingDirect()
    const failed = r.conv().entries.find((e) => e.status === 'error')!
    expect(failed).toMatchObject({ providerId: 'anthropic', modelId: 'claude-top-9' })
    // 失敗しただけでは、席は変わらず、OpenRouter も呼ばれない
    expect(r.conv().seats[0]).toMatchObject({ providerId: 'anthropic', modelId: 'claude-top-9' })
    expect(via.requests).toHaveLength(0)

    r.core.handle({ type: 'retry_via_openrouter', convId, entryId: failed.id })
    expect(r.conv().seats[0]).toMatchObject({
      providerId: 'openrouter',
      modelId: 'anthropic/claude-top-9',
      switchedFrom: { providerId: 'anthropic', modelId: 'claude-top-9', auto: false },
    })
    await until(() => r.conv().runs[1]?.status === 'completed', 'retry')
    expect(via.requests).toHaveLength(1)
    const last = r.conv().entries.at(-1)!
    expect(last).toMatchObject({ status: 'done', content: 'OpenRouter 経由の答え', providerId: 'openrouter', modelId: 'anthropic/claude-top-9' })
    // 送り直したのは、同じ依頼
    expect(r.conv().entries.filter((e) => e.seatId === null).map((e) => e.content)).toEqual(['質問です', '質問です'])

    // 「元に戻す」で、接続先ごと元に戻る
    r.core.handle({ type: 'seat_switch_undo', convId, seatId: r.conv().seats[0].id })
    expect(r.conv().seats[0]).toMatchObject({ providerId: 'anthropic', modelId: 'claude-top-9' })
    expect(r.conv().seats[0].switchedFrom).toBeUndefined()
  })

  it('失敗したあとで席を選び直していたら、何もしない', async () => {
    const { r, convId, via } = await failingDirect()
    const failed = r.conv().entries.find((e) => e.status === 'error')!
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'retry_via_openrouter', convId, entryId: failed.id })
    expect(r.conv().seats[0]).toMatchObject({ providerId: 'mock', modelId: 'mock/model' })
    expect(r.conv().runs).toHaveLength(1)
    expect(via.requests).toHaveLength(0)
  })
})

const EMPTY_STATE: CoreState = {
  protocol: 2,
  seq: 0,
  conversations: [],
  settings: { ...DEFAULT_SETTINGS, refreshHours: 6 },
  models: {},
  keys: { locked: false, ready: {} },
  catalog: BUNDLED_CATALOG,
  news: { items: [], dismissedAt: 0 },
}

describe('取り決め：イベントの受け取り方', () => {
  const e = (seq: number): CoreEvent => ({ type: 'conversation_removed', id: 'x', seq })

  it('全体を受け取るまでのイベントは無視する', () => {
    expect(receptionOf(null, e(5))).toBe('ignore')
  })

  it('続きの番号なら反映し、古い番号は無視し、抜けがあれば全体を取り直す', () => {
    expect(receptionOf(5, e(6))).toBe('apply')
    expect(receptionOf(5, e(5))).toBe('ignore')
    expect(receptionOf(5, e(4))).toBe('ignore')
    expect(receptionOf(5, e(8))).toBe('resync')
  })

  it('snapshot は、いつでもそのまま受け取る', () => {
    const snapshot: CoreEvent = { type: 'snapshot', seq: 2, state: { ...EMPTY_STATE, seq: 2 } }
    expect(receptionOf(null, snapshot)).toBe('apply')
    expect(receptionOf(99, snapshot)).toBe('apply')
  })
})

describe('コア：Google の検索の候補と出典は、PC の履歴に残さない', () => {
  it('その場では見せ、保存した版には入れない', async () => {
    const mock = createMockProvider({
      respond: () => ({ text: '晴れです', costUsd: 0.001, sources: [{ url: 'https://w.example.com', title: '天気' }], searchSuggestions: '<div>候補</div>', searchNotKept: true }),
      delayMs: 1,
    })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'send', convId, text: '天気は' })
    await until(() => lastRun(r)?.status === 'completed', 'run to complete')
    expect(r.conv().entries[1]).toMatchObject({ sources: [{ url: 'https://w.example.com' }], searchSuggestions: '<div>候補</div>' })
    await until(() => r.storage.conversations.get(convId)?.runs[0]?.status === 'completed', 'save')
    const saved = r.storage.conversations.get(convId)!.entries[1]
    expect(saved.content).toBe('晴れです')
    expect(saved.searchNotKept).toBe(true)
    expect(saved.sources).toBeUndefined()
    expect(saved.searchSuggestions).toBeUndefined()
  })

  it('前に保存してあった候補と出典は、起動したときに外し、書き直す', async () => {
    const stored = {
      id: 'old',
      title: '前の会話',
      createdAt: 1,
      updatedAt: 5,
      seats: [],
      mode: { kind: 'single' },
      budgetUsd: 1,
      runs: [],
      entries: [
        { id: 'u', runId: 'r', seatId: null, speakerName: 'あなた', kind: 'message', status: 'done', content: 'q', createdAt: 1 },
        { id: 'a', runId: 'r', seatId: 's', speakerName: 'G', kind: 'message', status: 'done', content: '答え', createdAt: 2, providerId: 'google', sources: [{ url: 'https://x.example.com' }], searchSuggestions: '<b>x</b>' },
      ],
    } as unknown as Conversation
    const r = await rig({ stored: [stored] })
    const shown = r.core.getState().conversations.find((c) => c.id === 'old')!
    expect(shown.entries[1]).toMatchObject({ content: '答え', searchNotKept: true })
    expect(shown.entries[1].sources).toBeUndefined()
    await until(() => r.storage.conversations.get('old')?.entries[1]?.searchNotKept === true, 'rewrite')
    expect(r.storage.conversations.get('old')!.entries[1].searchSuggestions).toBeUndefined()
  })
})

describe('0.6.8（ISSUES 297）：形が壊れた会話のファイル', () => {
  it('読めるところだけ出し、ほかの会話も読む。読み込みでは、ファイルを書き換えない', async () => {
    const good = {
      id: 'good',
      title: 'ふつう',
      createdAt: 1,
      updatedAt: 9,
      seats: [],
      mode: { parallel: false, debate: false, roles: 'off', rounds: 2, summarizerSeatId: null, managerSeatId: null, maxRejects: 2 },
      budgetUsd: 1,
      entries: [],
      runs: [],
    } as unknown as Conversation
    const broken = { id: 'broken', title: 7, updatedAt: 5, entries: [{ id: 'e', usage: {}, content: 'のこる' }, { content: 'id なし' }], runs: [{ id: 'r', status: 'running' }] } as unknown as Conversation
    const noId = { title: 'id の無い会話' } as unknown as Conversation
    const r = await rig({ stored: [good, broken, noId] })
    const list = r.core.getState().conversations
    expect(list.map((c) => c.id)).toEqual(['good', 'broken'])
    const b = list[1]
    expect(b.title).toBe('新しい会話')
    expect(b.entries).toHaveLength(1)
    expect(b.entries[0]).toMatchObject({ content: 'のこる', usage: { promptTokens: 0, completionTokens: 0 } })
    // 動いていた実行は、ふつうの会話と同じく、止まったことにする
    expect(b.runs[0].status).toBe('stopped')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(r.storage.saves).toBe(0)
  })
})

describe('0.6.14：上限の「無制限」（コア）', () => {
  it('会話ごとの上限：-1 は無制限、範囲の外は収める、知らない項目は捨てる、null で設定のとおりに戻す', async () => {
    const r = await rig()
    const convId = r.conv().id
    r.core.handle({ type: 'limits_set', convId, patch: { agentMaxTurns: -1, seatToolCalls: 9999, foo: 3 } as never })
    expect(r.conv().limits).toEqual({ agentMaxTurns: -1, seatToolCalls: 200 })
    r.core.handle({ type: 'limits_set', convId, patch: { agentMaxTurns: null } })
    expect(r.conv().limits).toEqual({ seatToolCalls: 200 })
    r.core.handle({ type: 'limits_set', convId, patch: { seatToolCalls: null } })
    expect(r.conv().limits).toBeUndefined()
  })

  it('予算は -1（無制限）を受け付ける。ほかの負の数は受け付けない', async () => {
    const r = await rig()
    const convId = r.conv().id
    r.core.handle({ type: 'budget_set', convId, budgetUsd: -1 })
    expect(r.conv().budgetUsd).toBe(-1)
    r.core.handle({ type: 'budget_set', convId, budgetUsd: -5 })
    expect(r.conv().budgetUsd).toBe(-1)
  })

  it('予算が無制限なら、費用が大きくても止めずに終え、費用の知らせを残す（数の予算なら、知らせない）', async () => {
    const mock = createMockProvider({ respond: () => ({ text: '答え', costUsd: 1.5 }), delayMs: 1 })
    const r = await rig({ mock })
    const convId = useMock(r)
    r.core.handle({ type: 'budget_set', convId, budgetUsd: -1 })
    r.core.handle({ type: 'send', convId, text: 'こんにちは' })
    await until(() => lastRun(r)?.status === 'completed', 'run')
    expect(lastRun(r).watch?.map((w) => [w.kind, w.usd])).toEqual([['cost', 1]])
    // 閉じると、もう出さない
    r.core.handle({ type: 'watch_close', convId, runId: lastRun(r).id })
    expect(lastRun(r).watch?.every((w) => w.noticed)).toBe(true)

    r.core.handle({ type: 'budget_set', convId, budgetUsd: 10 })
    r.core.handle({ type: 'send', convId, text: 'もう一回' })
    await until(() => r.conv().runs.length === 2 && lastRun(r)?.status === 'completed', 'run 2')
    expect(lastRun(r).watch).toBeUndefined()
  })
})
