import { describe, expect, it, vi } from 'vitest'
import { createMockProvider, INTEGRATION_KEY, readPlanOpen, type ChatRequest, type MockReply } from '../engine'
import { PLAN_OPEN_SCHEMA } from '../engine/prompts'
import { devAgents } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import { activePlays, choicesText, fileArg, fileChoicesText, openActionOf, openChoices, openToolName, OPEN_TOOLS_NOTE, pickChoice, playOutcome, type OpenProbe } from './openByChat'
import type { PlayPlatform, PlayView } from './play'
import type { Conversation, RunRecord } from './types'

// 0.6.15：言葉で開く・止める・フォルダ・VS Code。0.6.16：開くのは Web のもの（アプリの別の窓）と、1つのファイル（既定のアプリ）。
// 本物のアプリの窓・エクスプローラー・VS Code・既定のアプリは開かない（疑似の窓口）。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 800; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const agentTask = (taskId: string, key = taskId) => ({ taskId, seatId: 's2', status: 'done' as const, rejects: 0, agent: { key } })
const run = (patch: Record<string, unknown>): RunRecord => ({ id: 'r1', mode: 'manager', status: 'completed', startedAt: 0, ...patch }) as unknown as RunRecord
const ws = { path: 'C:/maic-trial/chest', git: true }

describe('言葉で開く：決まり', () => {
  it('道具の名前（API キーの席は app_open_、中継は app_open__）から、することを読む', () => {
    expect(openActionOf(openToolName('open'))).toBe('open')
    expect(openActionOf('app_open__open')).toBe('open')
    expect(openActionOf('app_open__vscode')).toBe('vscode')
    // 0.6.15 の名前（play）は、もう使わない
    expect(openActionOf('app_open_play')).toBeUndefined()
    expect(openActionOf('app_open_delete')).toBeUndefined()
    expect(openActionOf('play')).toBeUndefined()
  })

  it('成果が無ければ作業場所。全部を合わせたものがあれば、それ。1つだけなら、それ', () => {
    expect(pickChoice({ runs: [], workspace: ws })).toEqual({ ok: true, choice: { id: 'workspace' } })
    expect(pickChoice({ runs: [], workspace: undefined })).toMatchObject({ ok: false, reason: 'none' })
    const one = run({ board: [agentTask('a', 't1')], direct: true })
    expect(pickChoice({ runs: [one], workspace: ws })).toMatchObject({ ok: true, choice: { id: 'r1:t1', runId: 'r1', key: 't1', taskId: 'a' } })
    const whole = run({ board: [agentTask('a', 't1'), agentTask('b', 't2')], finishing: { status: 'done', merged: true } })
    expect(pickChoice({ runs: [whole], workspace: ws })).toMatchObject({ ok: true, choice: { key: INTEGRATION_KEY } })
  })

  it('2つ以上あって決められなければ、候補を返して、人に聞かせる。名前を言えば、それを開く', () => {
    const two = run({ board: [agentTask('a', 't1'), agentTask('b', 't2')] })
    const conv = { runs: [two], workspace: ws }
    const asked = pickChoice(conv)
    expect(asked).toMatchObject({ ok: false, reason: 'ask' })
    expect(openChoices(conv).map((c) => c.id)).toEqual(['r1:t1', 'r1:t2', 'workspace'])
    expect(pickChoice(conv, 'b')).toMatchObject({ ok: true, choice: { key: 't2' } })
    expect(pickChoice(conv, 'r1:t1')).toMatchObject({ ok: true, choice: { key: 't1' } })
    expect(pickChoice(conv, 'workspace')).toMatchObject({ ok: true, choice: { id: 'workspace' } })
    expect(pickChoice(conv, 'zzz')).toMatchObject({ ok: false, reason: 'unknown' })
    // AI に返す候補の一覧（名前と説明）
    const list = choicesText(conv, openChoices(conv))
    expect(list.split('\n')).toHaveLength(3)
    expect(list).toContain('- r1:t1：')
    expect(list).toContain('- workspace：作業場所')
  })

  it('取り込んだあとの実行の成果は、候補にしない（作業場所を開く）', () => {
    const merged = run({ board: [agentTask('a', 't1')], integration: { status: 'merged' } })
    expect(pickChoice({ runs: [merged], workspace: ws })).toEqual({ ok: true, choice: { id: 'workspace' } })
  })

  it('止めるときは、動いているものだけ', () => {
    const r = run({ play: { t1: { status: 'running', id: 'p1' }, t2: { status: 'stopped' } } })
    expect(activePlays({ runs: [r], wsPlay: { status: 'starting' } }).map((c) => c.id)).toEqual(['r1:t1', 'workspace'])
  })

  it('AI に返す文と、チャットの1行（開いた・同意を待つ・秘密を渡さなかった・開けなかった）', () => {
    expect(playOutcome('作業場所', { status: 'running', url: 'http://127.0.0.1:5001/' })).toMatchObject({
      content: expect.stringContaining('http://127.0.0.1:5001/'),
      note: { action: 'open', state: 'opened', url: 'http://127.0.0.1:5001/' },
    })
    expect(playOutcome('作業場所', { status: 'consent' }).note).toMatchObject({ state: 'consent' })
    expect(playOutcome('作業場所', { status: 'running', secretsHeld: ['package.json'] }).content).toContain('package.json')
    expect(playOutcome('作業場所', { status: 'failed', error: 'play_no_entry' })).toMatchObject({ isError: true, note: { state: 'failed', reason: 'play_no_entry' } })
  })

  it('マネージャー型：開くだけの頼みは、tasks が空で open.action があるときだけ', () => {
    expect(readPlanOpen(JSON.stringify({ tasks: [], overallCriteria: [], open: { action: 'open', target: '', file: '', reply: '開きます。' } }))).toEqual({ action: 'open', reply: '開きます。' })
    // 0.6.15 の言い方（play）も、開くとして読む
    expect(readPlanOpen(JSON.stringify({ tasks: [], overallCriteria: [], open: { action: 'play', target: '', reply: '' } }))).toEqual({ action: 'open', reply: '' })
    // 0.6.16：開くファイル（中の相対パスだけ。変な場所は使わない）
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'open', target: '', file: 'assets/chest.glb', reply: '' } }))).toEqual({ action: 'open', file: 'assets/chest.glb', reply: '' })
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'open', target: '', file: '../../secret.png', reply: '' } }))).toEqual({ action: 'open', reply: '' })
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'folder', target: '', file: 'a.png', reply: '' } }))).toEqual({ action: 'folder', reply: '' })
    expect(readPlanOpen(JSON.stringify({ tasks: [], overallCriteria: [], open: { action: 'stop', target: 'workspace', reply: '' } }))).toEqual({ action: 'stop', target: 'workspace', reply: '' })
    expect(readPlanOpen(JSON.stringify({ tasks: [{ id: 'a' }], overallCriteria: [], open: { action: 'play', target: '', reply: '' } }))).toBeUndefined()
    expect(readPlanOpen(JSON.stringify({ tasks: [], overallCriteria: [], open: { action: '', target: '', reply: '' } }))).toBeUndefined()
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'rm', target: '', reply: '' } }))).toBeUndefined()
    // 名前に変な文字があれば、名前は使わない
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'folder', target: '../..', reply: '' } }))).toEqual({ action: 'folder', reply: '' })
    expect((PLAN_OPEN_SCHEMA.schema as { required: string[] }).required).toContain('open')
    // 0.6.17：ターミナル・戻す・戻すのをやめる も、マネージャーが計画の代わりに頼める（前は、ターミナルがフォルダになった）
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'terminal', target: '', file: '', reply: '' } }))).toEqual({ action: 'terminal', reply: '' })
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'rewind', target: '1', file: '', reply: '' } }))).toEqual({ action: 'rewind', target: '1', reply: '' })
    expect(readPlanOpen(JSON.stringify({ tasks: [], open: { action: 'unrewind', target: '', file: '', reply: '' } }))).toEqual({ action: 'unrewind', reply: '' })
    const actions = (PLAN_OPEN_SCHEMA.schema as { properties: { open: { properties: { action: { enum: string[] } } } } }).properties.open.properties.action.enum
    expect(actions).toEqual(expect.arrayContaining(['terminal', 'rewind', 'unrewind']))
  })

  it('0.6.16：開くファイルは、中の相対パスだけ（「?」は一覧）', () => {
    expect(fileArg(undefined)).toBeUndefined()
    expect(fileArg('  ')).toBeUndefined()
    expect(fileArg('?')).toBe('?')
    expect(fileArg('assets/chest.glb')).toBe('assets/chest.glb')
    expect(fileArg('docs\\a.pdf')).toBe('docs\\a.pdf')
    for (const bad of ['../a.png', 'a/../../b.png', '/etc/a.png', '\\a.png', 'C:\\a.png', 'C:a.png', 'a.png:zone', '~/a.png', './a.png', 'a.png.', 'a?.png', 'x'.repeat(301), 3, {}]) {
      expect(fileArg(bad), String(bad)).toBe(false)
    }
  })

  it('0.6.16：決められないときの候補には、ファイルと「フォルダで開く」を出す', () => {
    const probe: OpenProbe = { web: false, files: [{ path: 'out/a.png', kind: 'image' }, { path: 'doc.pdf', kind: 'pdf' }], more: false }
    const text = fileChoicesText('作業場所', probe, 'どれを開くか決められません。')
    expect(text).toContain('- file: "out/a.png"（画像')
    expect(text).toContain('- file: "doc.pdf"（PDF')
    expect(text).toContain('フォルダで開く')
    expect(fileChoicesText('作業場所', { web: false, engine: 'godot', files: [] }, '')).toContain('godot のプロジェクトは、このアプリでは動かせません')
  })
})

/** 疑似の、作ったものを開く窓口（作業場所の口つき）。probe は、その場所の中身の見立て（既定は Web のもの） */
function fakePlay() {
  const calls: string[] = []
  const box: { probe?: OpenProbe; terminals: number; stuck: boolean } = { probe: { web: true, files: [] }, terminals: 0, stuck: false }
  const answers: { reqId: string; content: string; isError: boolean }[] = []
  const views = new Map<string, PlayView>()
  let n = 0
  const platform: PlayPlatform = {
    async start(_convId, runId, taskKey, open) {
      calls.push(`start ${taskKey} ${open}`)
      const view: PlayView = { id: `p${++n}`, runId, taskId: taskKey, kind: 'static', command: '.', url: `http://127.0.0.1:${5000 + n}/`, running: true, log: [] }
      views.set(view.id, view)
      return view
    },
    async open(id, how) {
      calls.push(`open ${id} ${how}`)
    },
    async stop(id) {
      calls.push(`stop ${id}`)
      const view = views.get(id)
      // 0.6.18：stuck のときは、止めても止まらない（本当の様子で確かめるため）
      if (view && !box.stuck) views.set(id, { ...view, running: false })
    },
    async status(id) {
      return views.get(id) ?? null
    },
    workspace: {
      async start(convId, baseRun, open) {
        calls.push(`ws-start ${baseRun ?? '-'} ${open}`)
        const view: PlayView = { id: `w${++n}`, runId: 'ws', taskId: convId, kind: 'static', command: '.', url: `http://127.0.0.1:${6000 + n}/`, running: true, log: ['ready'] }
        views.set(view.id, view)
        return view
      },
      async approve(_convId, baseRun) {
        calls.push(`ws-approve ${baseRun}`)
        return []
      },
      async openIn(_convId, runId, taskKey, how) {
        calls.push(`open-in ${how} ${runId ?? '-'} ${taskKey ?? '-'}`)
        return runId ? `C:/maic/worktrees/${runId}/${taskKey}` : ws.path
      },
      async answer(reqId, content, isError) {
        answers.push({ reqId, content, isError })
      },
      async probe(_convId, runId, taskKey) {
        calls.push(`probe ${runId ?? '-'} ${taskKey ?? '-'}`)
        if (!box.probe) throw new Error('worktree_not_found')
        return box.probe
      },
      async terminals() {
        return box.terminals
      },
      async openFile(_convId, runId, _taskKey, path) {
        if (path.endsWith('.exe')) throw new Error('open_kind')
        if (path.endsWith('.nofmt')) throw new Error('open_no_app')
        calls.push(`open-file ${runId ?? '-'} ${path}`)
        return `${ws.path}/${path}`
      },
    },
  }
  return { platform, calls, answers, box, views }
}

async function setup(replies: (MockReply | string)[], options: { consent?: boolean; workspace?: boolean; play?: boolean } = {}) {
  let i = 0
  const mock = createMockProvider({ delayMs: 1, respond: () => replies[Math.min(i++, replies.length - 1)] })
  const dev = devAgents({ delayMs: 1, registered: ['codex'] })
  const play = fakePlay()
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage({ settings: { autoIntegrate: false } }),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: dev.platform,
      workspace: dev.workspace,
      ...(options.play === false ? {} : { play: play.platform }),
    },
    () => undefined,
  )
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  const convId = conv().id
  core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
  if (options.workspace !== false) {
    dev.setWorkspace(convId, { path: ws.path, git: true })
    if (options.consent !== false) await dev.admin.setCommands(convId, { allowed: [], play: true })
    core.handle({ type: 'workspace_sync', convId })
    await until(() => !!conv().workspace, 'workspace')
  }
  const lastRun = (): RunRecord | undefined => conv().runs.at(-1)
  const send = async (text: string): Promise<void> => {
    const before = conv().runs.length
    core.handle({ type: 'send', convId, text })
    await until(() => conv().runs.length > before && lastRun()?.status === 'completed', `run for ${text}`)
  }
  const toolResult = (index: number): { content: string; isError?: boolean } => mock.requests[index].messages.at(-1)!.toolResults![0]
  return { core, mock, dev, play, conv, convId, send, toolResult, lastRun }
}

const call = (name: string, input: Record<string, unknown> = {}): MockReply => ({ text: '', toolCalls: [{ id: `c-${name}`, name, input }] })
const toolNames = (req: ChatRequest): string[] => (req.tools ?? []).map((t) => t.name)

describe('言葉で開く：API キーの席', () => {
  it('「ゲーム開いて」で作業場所を動かして開き、発言の下に1行。「止めて」で止まる', async () => {
    const s = await setup([call(openToolName('open')), 'ゲームを開きました。', call(openToolName('stop')), '止めました。'])
    await s.send('ゲーム開いて')
    expect(toolNames(s.mock.requests[0])).toEqual(expect.arrayContaining(['app_open_open', 'app_open_stop', 'app_open_folder', 'app_open_vscode']))
    expect(s.mock.requests[0].messages[0].content).toContain(OPEN_TOOLS_NOTE)
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window'])
    expect(s.conv().wsPlay).toMatchObject({ status: 'running', url: 'http://127.0.0.1:6001/' })
    expect(s.toolResult(1).content).toContain('開きました')
    expect(s.toolResult(1).content).toContain('http://127.0.0.1:6001/')
    const reply = s.conv().entries.at(-1)!
    expect(reply.openNotes).toEqual([{ action: 'open', state: 'opened', where: expect.stringContaining(ws.path), url: 'http://127.0.0.1:6001/' }])
    // 承認は、たずねない
    expect(s.conv().approvals).toBeUndefined()

    await s.send('止めて')
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window', 'stop w1'])
    expect(s.conv().wsPlay?.status).toBe('stopped')
    expect(s.conv().entries.at(-1)!.openNotes).toEqual([{ action: 'stop', state: 'stopped', where: expect.stringContaining('作業場所') }])
  })

  it('0.6.17：開いた窓を閉じると止まり、頼んだ発言の下に「窓を閉じたので、止めました」の1行が足される（箱もボタンも無い）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval'] })
    try {
      const s = await setup([call(openToolName('open')), '開きました。'])
      await s.send('開いて')
      const reply = s.conv().entries.at(-1)!
      expect(s.conv().wsPlay).toMatchObject({ status: 'running', noteEntry: reply.id })
      // Rust 側：窓を閉じたので止めた
      const id = s.conv().wsPlay!.id!
      s.play.views.set(id, { ...s.play.views.get(id)!, running: false, reason: 'closed' })
      vi.advanceTimersByTime(2100)
      await until(() => s.conv().wsPlay?.status === 'stopped', 'stopped')
      const notes = s.conv().entries.find((e) => e.id === reply.id)!.openNotes
      expect(notes?.at(-1)).toEqual({ action: 'stop', state: 'stopped', where: expect.stringContaining('作業場所'), reason: 'closed' })
      expect(notes).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('もう動いていれば、開き直すだけ', async () => {
    const s = await setup([call(openToolName('open')), 'はい', call(openToolName('open')), 'はい'])
    await s.send('ゲーム開いて')
    await s.send('もう一回見せて')
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window', 'probe - -', 'open w1 window'])
  })

  it('「フォルダ開いて」「VS Code で開いて」：開いた場所を、1行に出す', async () => {
    const s = await setup([call(openToolName('folder')), 'はい', call(openToolName('vscode')), 'はい'])
    await s.send('フォルダ開いて')
    await s.send('VS Code で開いて')
    expect(s.play.calls).toEqual(['open-in folder - -', 'open-in vscode - -'])
    const notes = s.conv().entries.filter((e) => e.openNotes).map((e) => e.openNotes![0])
    expect(notes).toEqual([
      { action: 'folder', state: 'opened', where: ws.path },
      { action: 'vscode', state: 'opened', where: ws.path },
    ])
    expect(s.toolResult(1).content).toContain(`フォルダを開きました：${ws.path}`)
  })

  it('初めての作業場所では、同意を待つ（カード）。許すと、そのまま開く', async () => {
    const s = await setup([call(openToolName('open')), 'カードで許してください。'], { consent: false })
    await s.send('開いて')
    expect(s.play.calls).toEqual(['probe - -'])
    expect(s.conv().wsPlay?.status).toBe('consent')
    expect(s.toolResult(1).content).toContain('許す')
    expect(s.conv().entries.at(-1)!.openNotes?.[0]).toMatchObject({ action: 'open', state: 'consent' })
    await s.dev.admin.setCommands(s.convId, { allowed: [], play: true })
    s.core.handle({ type: 'workspace_sync', convId: s.convId })
    await until(() => s.conv().wsPlay?.status === 'running', 'after consent')
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window'])
  })

  it('同じ作業場所を、別の会話で許してあれば、聞き直さない（会話の写しが古くても、読み直す）', async () => {
    const s = await setup([call(openToolName('open')), 'はい'], { consent: false })
    expect(s.conv().workspace?.play).toBeUndefined()
    // 別の会話で「許す」を押した（この会話には、まだ伝わっていない）
    await s.dev.admin.setCommands(s.convId, { allowed: [], play: true })
    await s.send('ゲーム開いて')
    await until(() => s.conv().wsPlay?.status === 'running', 'started')
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window'])
    expect(s.conv().workspace?.play).toBe(true)
  })

  it('開けなかったら、理由を出す', async () => {
    const s = await setup([call(openToolName('folder')), 'ごめんなさい'])
    s.play.platform.workspace!.openIn = async () => {
      throw new Error('open_failed: no explorer')
    }
    await s.send('フォルダ開いて')
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.conv().entries.at(-1)!.openNotes?.[0]).toMatchObject({ action: 'folder', state: 'failed', reason: expect.stringContaining('open_failed') })
  })

  it('作業場所の無い会話・開く窓口の無い画面では、道具を見せない', async () => {
    const a = await setup(['はい'], { workspace: false })
    await a.send('ゲーム開いて')
    expect(toolNames(a.mock.requests[0])).not.toContain('app_open_open')
    expect(a.mock.requests[0].messages[0].content).not.toContain(OPEN_TOOLS_NOTE)
    const b = await setup(['はい'], { play: false })
    await b.send('ゲーム開いて')
    expect(toolNames(b.mock.requests[0])).not.toContain('app_open_open')
  })

  it('組の設定で道具を切った席にも、開く道具は見せる', async () => {
    const s = await setup(['はい'])
    s.core.handle({ type: 'seat_update', convId: s.convId, seatId: s.conv().seats[0].id, patch: { tools: [] } })
    await s.send('ゲーム開いて')
    expect(toolNames(s.mock.requests[0])).toEqual(['app_open_open', 'app_open_stop', 'app_open_folder', 'app_open_vscode', 'app_open_terminal', 'app_open_rewind', 'app_open_unrewind'])
  })
})

describe('0.6.18：「止めました」を本当の様子で確かめる（ISSUES 348）', () => {
  it('道具を呼ばずに「止めました」：まだ動いているので1行を出し、AI に返す。AI が止める道具を呼べば止まる', async () => {
    const s = await setup([call(openToolName('open')), '開きました。', '止めました。', call(openToolName('stop')), '今度こそ止めました。'])
    await s.send('開いて')
    expect(s.conv().wsPlay?.status).toBe('running')
    await s.send('止めて')
    const reply = s.conv().entries.at(-1)!
    expect(reply.openNotes).toEqual([
      { action: 'stop', state: 'mismatch', where: expect.stringContaining('作業場所') },
      { action: 'stop', state: 'stopped', where: expect.stringContaining('作業場所') },
    ])
    expect(reply.claimNudges).toBe(1)
    // AI に返した言葉（同じ返事の中で、1回だけ）
    const cue = s.mock.requests[3].messages.at(-1)!
    expect(cue.role).toBe('user')
    expect(cue.content).toContain('（アプリの確かめ）')
    expect(cue.content).toContain('まだ動いています')
    expect(s.conv().wsPlay?.status).toBe('stopped')
    expect(s.play.calls).toContain('stop w1')
    expect(reply.content).toContain('今度こそ止めました。')
  })

  it('AI が返しても道具を呼ばなければ、1行は1つだけ。次のやり取りで、AI にも履歴で伝わる', async () => {
    const s = await setup([call(openToolName('open')), '開きました。', '止めました。', 'すみません。', 'はい'])
    await s.send('開いて')
    await s.send('止めて')
    const reply = s.conv().entries.at(-1)!
    expect(reply.openNotes).toEqual([{ action: 'stop', state: 'mismatch', where: expect.stringContaining('作業場所') }])
    expect(s.conv().wsPlay?.status).toBe('running')
    await s.send('ほんとうに止まった？')
    const history = s.mock.requests.at(-1)!.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n')
    expect(history).toContain('アプリの確かめ')
    expect(history).toContain('まだ動いています')
  })

  it('止める道具を呼んでも、本当は止まらなかった：止まったとは答えず、動いている、のままにする', async () => {
    const s = await setup([call(openToolName('open')), '開きました。', call(openToolName('stop')), '止められませんでした。'])
    await s.send('開いて')
    s.play.box.stuck = true
    await s.send('止めて')
    expect(s.toolResult(3)).toMatchObject({ isError: true, content: expect.stringContaining('まだ動いています') })
    expect(s.conv().entries.at(-1)!.openNotes).toEqual([{ action: 'stop', state: 'mismatch', where: expect.stringContaining('作業場所') }])
    expect(s.conv().wsPlay?.status).toBe('running')
    // もう一度止めようとした
    expect(s.play.calls.filter((c) => c === 'stop w1').length).toBeGreaterThan(1)
  })

  it('道具を呼ばずに「開きました」「戻しました」「ターミナルを開きました」：本当の様子のとおりに1行', async () => {
    const s = await setup(['ゲームを開きました。', 'はい', '2つ前まで戻しました。', 'はい', 'ターミナルを開きました。', 'はい'])
    await s.send('開いて')
    expect(s.conv().entries.at(-1)!.openNotes).toEqual([{ action: 'open', state: 'mismatch' }])
    await s.send('戻して')
    expect(s.conv().entries.at(-1)!.openNotes).toEqual([{ action: 'rewind', state: 'mismatch' }])
    await s.send('ターミナル開いて')
    expect(s.conv().entries.at(-1)!.openNotes).toEqual([{ action: 'terminal', state: 'mismatch' }])
    // 本当に開いているターミナルがあれば、食い違いにしない
    s.play.box.terminals = 1
    const t = await setup(['ターミナルを開きました。'])
    t.play.box.terminals = 1
    await t.send('ターミナル開いて')
    expect(t.conv().entries.at(-1)!.openNotes).toBeUndefined()
  })

  it('同意を待っているのに「開きました」：まだ開いていない、と1行', async () => {
    const s = await setup([call(openToolName('open')), 'カードで許してください。', '開きました。', 'はい'], { consent: false })
    await s.send('開いて')
    expect(s.conv().wsPlay?.status).toBe('consent')
    await s.send('開いた？')
    expect(s.conv().entries.at(-1)!.openNotes).toEqual([{ action: 'open', state: 'mismatch', reason: 'consent' }])
  })

  it('道具を呼んで本当に開いて「開きました」：食い違いにしない（頼み直さない）', async () => {
    const s = await setup([call(openToolName('open')), '開きました。'])
    await s.send('開いて')
    const reply = s.conv().entries.at(-1)!
    expect(reply.openNotes).toEqual([expect.objectContaining({ action: 'open', state: 'opened' })])
    expect(reply.claimNudges).toBeUndefined()
    expect(s.mock.requests).toHaveLength(2)
  })
})

describe('言葉で開く：中継（契約の CLI の席・エージェント）', () => {
  it('中継の呼び出しに答える。会話でいま書いている発言に、1行を足す', async () => {
    const s = await setup(['はい'])
    s.core.handle({ type: 'open_tool', reqId: 'open-1', convId: s.convId, action: 'folder' })
    await until(() => s.play.answers.length === 1, 'answer')
    expect(s.play.answers[0]).toEqual({ reqId: 'open-1', content: `フォルダを開きました：${ws.path}`, isError: false })
    s.core.handle({ type: 'open_tool', reqId: 'open-2', convId: s.convId, action: 'rm -rf' })
    await until(() => s.play.answers.length === 2, 'refuse')
    expect(s.play.answers[1]).toMatchObject({ reqId: 'open-2', isError: true })
    s.core.handle({ type: 'open_tool', reqId: 'open-3', convId: 'nope', action: 'open' })
    await until(() => s.play.answers.length === 3, 'no conv')
    expect(s.play.answers[2]).toMatchObject({ reqId: 'open-3', isError: true })
  })
})

/** マネージャー型の会話（マネージャーは疑似の API の席、作業者は疑似の Codex） */
async function managerSetup(planText: () => string) {
  const mock = createMockProvider({
    delayMs: 1,
    respond: (req) => {
      const sys = req.messages[0].content
      return sys.includes('タスクに分け')
        ? planText()
        : sys.includes('"findings"')
          ? '{"findings":[],"summary":"ok"}'
          : sys.includes('"criteria"')
            ? JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: 'ok' })), issues: [], summary: 'ok' })
            : '最終報告です'
    },
  })
  const dev = devAgents({ delayMs: 1, registered: ['codex'] })
  const play = fakePlay()
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage({ settings: { autoIntegrate: false } }),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: dev.platform,
      workspace: dev.workspace,
      play: play.platform,
    },
    () => undefined,
  )
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  await until(() => core.getState().models.agent?.status === 'ready', 'agent list')
  const convId = conv().id
  core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { name: 'マネージャー', providerId: 'mock', modelId: 'mock/model' } })
  core.handle({ type: 'seat_add', convId })
  const [m, worker] = conv().seats
  core.handle({ type: 'seat_update', convId, seatId: worker.id, patch: { name: '実装係', providerId: 'agent', modelId: 'codex' } })
  core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true, managerSeatId: m.id } })
  dev.setWorkspace(convId, { path: ws.path, git: true })
  await dev.admin.setCommands(convId, { allowed: [], play: true })
  core.handle({ type: 'workspace_sync', convId })
  await until(() => !!conv().workspace, 'workspace')
  return { core, mock, dev, play, conv, convId, lastRun: (): RunRecord => conv().runs[conv().runs.length - 1] }
}

describe('言葉で開く：マネージャー型', () => {
  it('開くだけの頼みは、計画の代わりに開く。返事は短い1文で、その下に1行', async () => {
    const s = await managerSetup(() => JSON.stringify({ tasks: [], overallCriteria: [], open: { action: 'open', target: '', file: '', reply: 'ゲームを開きます。' } }))
    s.core.handle({ type: 'send', convId: s.convId, text: 'ゲーム開いて' })
    await until(() => s.lastRun()?.status === 'completed', 'run')
    expect(s.mock.requests[0].messages[0].content).toContain('開く・止めるだけの頼み')
    expect(s.lastRun().plan).toBeUndefined()
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window'])
    const reply = s.conv().entries.at(-1)!
    expect(reply).toMatchObject({ kind: 'report', content: 'ゲームを開きます。' })
    expect(reply.openNotes?.[0]).toMatchObject({ action: 'open', state: 'opened', url: expect.stringContaining('127.0.0.1') })
    // 作業はしていない
    expect(s.dev.runner.jobs).toHaveLength(0)
  })

  it('ふつうの依頼は、いつもどおり計画にする。エージェントには、中継で開く道具を許す', async () => {
    const plan = { tasks: [{ id: 'a', seat: '実装係', instruction: 'a を作る', doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: [] }], open: { action: '', target: '', reply: '' } }
    const s = await managerSetup(() => JSON.stringify(plan))
    s.core.handle({ type: 'send', convId: s.convId, text: 'ゲームを作って' })
    await until(() => s.lastRun()?.status === 'awaiting_approval', 'plan')
    s.core.handle({ type: 'plan_approve', convId: s.convId })
    await until(() => s.dev.runner.jobs.length > 0, 'job')
    expect(s.dev.runner.jobs[0].access?.open).toBe(true)
    expect(s.dev.runner.jobs[0].prompt).toContain(OPEN_TOOLS_NOTE)
    expect(s.play.calls).toEqual([])
  })
})

describe('言葉で開く：ゲーム以外（0.6.16）', () => {
  it('1つのファイルを頼まれたら、この PC の既定のアプリで開く（Web の窓は動かさない）', async () => {
    const s = await setup([call(openToolName('open'), { file: 'assets/chest.glb' }), '開きました。'])
    await s.send('宝箱の glb を開いて')
    expect(s.play.calls).toEqual(['open-file - assets/chest.glb'])
    expect(s.conv().wsPlay).toBeUndefined()
    expect(s.toolResult(1).content).toContain('既定のアプリで開きました')
    expect(s.conv().entries.at(-1)!.openNotes).toEqual([{ action: 'open', state: 'opened', where: `${ws.path}/assets/chest.glb`, file: true }])
  })

  it('Web のものが無く、開けるファイルが1つだけなら、それを開く', async () => {
    const s = await setup([call(openToolName('open')), 'はい'])
    s.play.box.probe = { web: false, files: [{ path: 'report.pdf', kind: 'pdf' }] }
    await s.send('開いて')
    expect(s.play.calls).toEqual(['probe - -', 'open-file - report.pdf'])
  })

  it('決められなければ、候補（ファイルとフォルダ）を返して、人に聞かせる。何も開かない', async () => {
    const s = await setup([call(openToolName('open')), 'どれにしますか', call(openToolName('open'), { file: '?' }), 'はい'])
    s.play.box.probe = { web: false, files: [{ path: 'a.png', kind: 'image' }, { path: 'b.pdf', kind: 'pdf' }] }
    await s.send('開いて')
    expect(s.play.calls).toEqual(['probe - -'])
    expect(s.toolResult(1).content).toContain('- file: "a.png"')
    expect(s.toolResult(1).content).toContain('フォルダで開く')
    expect(s.conv().entries.at(-1)!.openNotes?.[0]).toMatchObject({ action: 'open', state: 'ask' })
    // 「?」は、一覧を返すだけ
    await s.send('何がある？')
    expect(s.play.calls).toEqual(['probe - -', 'probe - -'])
    expect(s.toolResult(3).content).toContain('- file: "b.pdf"')
  })

  it('動かせないプロジェクト（Godot など）は、勝手にファイルを開かず、候補を返す', async () => {
    const s = await setup([call(openToolName('open')), 'はい'])
    s.play.box.probe = { web: false, engine: 'godot', files: [{ path: 'icon.svg', kind: 'image' }] }
    await s.send('開いて')
    expect(s.play.calls).toEqual(['probe - -'])
    expect(s.toolResult(1).content).toContain('godot のプロジェクトは')
  })

  it('.html は、既定のアプリではなく、アプリの別の窓（Web のものとして）', async () => {
    const s = await setup([call(openToolName('open'), { file: 'index.html' }), 'はい'])
    await s.send('index.html を開いて')
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window'])
  })

  it('開けない種類・変な場所は、開かずに理由を返す', async () => {
    const s = await setup([call(openToolName('open'), { file: 'tool.exe' }), 'ごめんなさい', call(openToolName('open'), { file: '../../Windows/a.png' }), 'ごめんなさい'])
    await s.send('tool.exe を開いて')
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.toolResult(1).content).toContain('既定のアプリでは開きません')
    expect(s.conv().entries.at(-1)!.openNotes?.[0]).toMatchObject({ action: 'open', state: 'failed', reason: 'open_kind' })
    await s.send('外の画像を開いて')
    expect(s.toolResult(3)).toMatchObject({ isError: true })
    expect(s.play.calls).toEqual([])
  })

  it('開くアプリが無い種類は、開いたことにせず、そう返す（Windows は何も出さないため）', async () => {
    const s = await setup([call(openToolName('open'), { file: 'model.nofmt' }), 'ごめんなさい'])
    await s.send('その模型を開いて')
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.toolResult(1).content).toContain('開くアプリがありません')
    expect(s.conv().entries.at(-1)!.openNotes?.[0]).toMatchObject({ action: 'open', state: 'failed', reason: 'open_no_app' })
  })

  it('見立てられない（前の版の窓口）ときは、今までどおり Web のものとして開く', async () => {
    const s = await setup([call(openToolName('open')), 'はい'])
    s.play.box.probe = undefined
    await s.send('開いて')
    expect(s.play.calls).toEqual(['probe - -', 'ws-start - window'])
  })

  it('中継の呼び出しでも、ファイルを開ける。変な場所は断る', async () => {
    const s = await setup(['はい'])
    s.core.handle({ type: 'open_tool', reqId: 'f-1', convId: s.convId, action: 'open', file: 'out/shot.png' })
    await until(() => s.play.answers.length === 1, 'answer')
    expect(s.play.answers[0]).toMatchObject({ reqId: 'f-1', isError: false, content: expect.stringContaining('out/shot.png') })
    s.core.handle({ type: 'open_tool', reqId: 'f-2', convId: s.convId, action: 'open', file: 'C:/Windows/a.png' })
    await until(() => s.play.answers.length === 2, 'refuse')
    expect(s.play.answers[1]).toMatchObject({ reqId: 'f-2', isError: true })
    expect(s.play.calls).toEqual(['open-file - out/shot.png'])
  })

  it('マネージャー型でも、開くファイルを計画の open に書ける', async () => {
    const s = await managerSetup(() => JSON.stringify({ tasks: [], overallCriteria: [], open: { action: 'open', target: '', file: 'docs/guide.pdf', reply: 'PDF を開きます。' } }))
    s.core.handle({ type: 'send', convId: s.convId, text: 'PDF を開いて' })
    await until(() => s.lastRun()?.status === 'completed', 'run')
    expect(s.play.calls).toEqual(['open-file - docs/guide.pdf'])
    expect(s.conv().entries.at(-1)!.openNotes?.[0]).toMatchObject({ action: 'open', state: 'opened', file: true })
  })
})
