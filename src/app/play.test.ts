import { describe, expect, it } from 'vitest'
import { createMockProvider, INTEGRATION_KEY, type ChatRequest, type MockProvider, type TaskState } from '../engine'
import { devAgents, type DevAgents } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import { fromView, openableByChat, playChangeNote, playKeys, playUnmet, settlePlays, showPlayBox, wholePlayable, type PlayPlatform, type PlayView } from './play'
import { normalizeSettings, type Conversation, type RunRecord } from './types'

// 作ったもの（Web のもの）を開く：0.6.16 から、終わっても自動では開かない。開くのは、チャットで「開いて」と頼んだときだけ。
// 同意を待つ・差し戻す（直っても、自動では開き直さない）・止める。本物のエージェントも、本物の配り役も呼ばない（疑似のもの）。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 800; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const sys = (req: ChatRequest): string => req.messages[0].content
const PLAN = (ids: string[]): string =>
  JSON.stringify({ tasks: ids.map((id) => ({ id, seat: '実装係', instruction: `${id} を作る`, doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: [] })) })

const manager = (plan: string, verdict: () => boolean): MockProvider =>
  createMockProvider({
    delayMs: 1,
    respond: (req) => {
      const met = verdict()
      return {
        text: sys(req).includes('タスクに分け')
          ? plan
          : sys(req).includes('"findings"')
            ? '{"findings":[],"summary":"問題ありません"}'
            : sys(req).includes('"criteria"')
              ? JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met, evidence: met ? 'ok' : 'まだ' })), issues: [], summary: met ? 'ok' : 'ng' })
              : '最終報告です',
        costUsd: 0.001,
      }
    },
  })

/** 疑似の、作ったものを開く窓口（Rust 側の代わり）。チャットの「開いて」の答えも受ける */
function fakePlay(): { platform: PlayPlatform; calls: string[]; views: Map<string, PlayView>; answers: { reqId: string; content: string; isError: boolean }[] } {
  const calls: string[] = []
  const answers: { reqId: string; content: string; isError: boolean }[] = []
  const views = new Map<string, PlayView>()
  let n = 0
  return {
    calls,
    views,
    answers,
    platform: {
      async start(_convId, runId, taskKey, open) {
        calls.push(`start ${taskKey} ${open}`)
        const view: PlayView = { id: `p${++n}`, runId, taskId: taskKey, kind: 'static', command: '.', url: `http://127.0.0.1:${5000 + n}/`, running: true, log: ['ready'] }
        views.set(view.id, view)
        return view
      },
      async open(id, how) {
        calls.push(`open ${id} ${how}`)
      },
      async stop(id) {
        calls.push(`stop ${id}`)
        const view = views.get(id)
        if (view) views.set(id, { ...view, running: false })
      },
      async status(id) {
        return views.get(id) ?? null
      },
      workspace: {
        async start() {
          throw new Error('not used')
        },
        async approve() {
          return []
        },
        async openIn() {
          return ''
        },
        async answer(reqId, content, isError) {
          answers.push({ reqId, content, isError })
        },
        async probe() {
          return { web: true, files: [] }
        },
      },
    },
  }
}

interface Rig {
  core: Core
  dev: DevAgents
  play: ReturnType<typeof fakePlay>
  conv(): Conversation
  run(): RunRecord
  pass: { value: boolean }
}

async function rig(ids: string[], options: { pass?: boolean; consent?: boolean; settings?: Record<string, unknown> } = {}): Promise<Rig> {
  const pass = { value: options.pass ?? true }
  const mock = manager(PLAN(ids), () => pass.value)
  const dev = devAgents({ delayMs: 1, registered: ['codex'] })
  const play = fakePlay()
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      // 0.6.13：人が押す取り込みの流れを試すので、自動の取り込みは切る
      storage: memoryStorage({ settings: { autoIntegrate: false, ...options.settings } }),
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
  dev.setWorkspace(convId, { path: '/repo', git: true })
  if (options.consent !== false) await dev.admin.setCommands(convId, { allowed: [], play: true })
  core.handle({ type: 'workspace_sync', convId })
  await until(() => !!conv().workspace, 'workspace')
  return { core, dev, play, conv, run: () => conv().runs[conv().runs.length - 1], pass }
}

/** チャットで「開いて」と頼んだ（中継の道具の呼び出しと同じ道） */
let asks = 0
async function askOpen(r: Rig, target?: string): Promise<string> {
  const reqId = `ask-${++asks}`
  r.core.handle({ type: 'open_tool', reqId, convId: r.conv().id, action: 'open', ...(target ? { target } : {}) })
  await until(() => r.play.answers.some((a) => a.reqId === reqId), 'answer')
  return r.play.answers.find((a) => a.reqId === reqId)!.content
}

async function finish(r: Rig): Promise<void> {
  const convId = r.conv().id
  r.core.handle({ type: 'send', convId, text: 'ゲームを作って' })
  await until(() => r.run()?.status === 'awaiting_approval', 'plan')
  r.core.handle({ type: 'plan_approve', convId })
  await until(() => r.run().status === 'completed' || r.run().status === 'awaiting_decision', 'run')
}

describe('開く：決まり', () => {
  const state = (taskId: string, extra: Partial<TaskState> = {}): TaskState => ({ taskId, status: 'done', attempts: 1, rejects: 0, agent: { key: `k-${taskId}`, branch: 'b', files: [] } as unknown as TaskState['agent'], ...extra })
  const run = (extra: Partial<RunRecord>): RunRecord => ({ id: 'r', mode: 'manager', status: 'completed', startedAt: 0, plannedCalls: { min: 1, max: 1 }, integration: { status: 'pending' }, ...extra })

  it('満たしていない条件があるか（仕上げで満たさなかった・合格にしないまま採用した・並列で終わっていない）', () => {
    expect(playUnmet(run({ board: [state('a'), state('b')], finishing: { status: 'done', merged: true, fixes: [], conflicts: 0, rounds: 0 } }))).toBe(false)
    expect(playUnmet(run({ board: [state('a')], finishing: { status: 'failed', merged: true, fixes: [], conflicts: 0, rounds: 0 } }))).toBe(true)
    expect(playUnmet(run({ board: [state('a', { forced: true })] }))).toBe(true)
    expect(playUnmet(run({ direct: true, board: [state('a'), state('b', { status: 'aborted' })] }))).toBe(true)
  })

  it('開けるのは、取り込む前の、終わった作業（合格の前でも、実行の途中でも）', () => {
    const working = run({ status: 'running', board: [state('a'), state('b', { status: 'working' })] })
    expect(playKeys(working)).toEqual(['k-a'])
    expect(wholePlayable(working)).toBe(false)
    expect(playKeys(run({ board: [state('a')], integration: { status: 'discarded' } }))).toEqual([])
  })

  it('0.6.2：捨てた実行・取り込んだ実行には、「許しますか」のカードを残さない（開けるものがあるときだけ出す）', () => {
    const consent = { 'k-a': { status: 'consent' as const } }
    expect(showPlayBox(run({ board: [state('a')], play: consent }), 'k-a')).toBe(true)
    expect(showPlayBox(run({ board: [state('a')], play: consent, integration: { status: 'discarded' } }), 'k-a')).toBe(false)
    expect(showPlayBox(run({ board: [state('a')], play: consent, integration: { status: 'merged' } }), 'k-a')).toBe(false)
    expect(showPlayBox(run({ board: [state('a')], play: consent, status: 'interrupted' }), 'k-a')).toBe(false)
    // 0.6.17：動いているだけのものには、箱を出さない（止めるのは、チャットで頼む・窓を閉じる）。秘密の確かめを待っているときだけ出す
    expect(showPlayBox(run({ board: [state('a')], play: { 'k-a': { status: 'running', id: 'p1' } } }), 'k-a')).toBe(false)
    expect(showPlayBox(run({ board: [state('a')], play: { 'k-a': { status: 'running', id: 'p1', secretsHeld: ['package.json'] } }, integration: { status: 'discarded' } }), 'k-a')).toBe(true)
  })

  it('0.6.17：チャットで頼まずに止まったとき（窓を閉じた・しばらく使わなかった）と、同意のあとに開いたときは、頼んだ発言に1行を足す', () => {
    const running = { status: 'running' as const, id: 'p1', url: 'http://127.0.0.1:5000/', noteEntry: 'e1' }
    expect(playChangeNote(running, { ...running, status: 'stopped', error: 'closed' }, '成果', 'opened')).toEqual({ action: 'stop', state: 'stopped', where: '成果', reason: 'closed' })
    expect(playChangeNote(running, { ...running, status: 'stopped', error: 'idle' }, '成果', 'opened')).toMatchObject({ reason: 'idle' })
    expect(playChangeNote(running, { ...running, status: 'stopped' }, '成果', 'opened')).toMatchObject({ reason: 'exited' })
    expect(playChangeNote(running, { ...running, status: 'failed', error: 'play_exposed' }, '成果', 'opened')).toMatchObject({ state: 'failed', reason: 'play_exposed' })
    // 同意を待っていて、許したあとに開いた
    expect(playChangeNote({ status: 'starting' }, running, '成果', 'consent')).toEqual({ action: 'open', state: 'opened', where: '成果', url: 'http://127.0.0.1:5000/' })
    // チャットで頼んで開いた（返事に1行が付く）・立ち上げで失敗した（返事に理由が付く）ときは、足さない
    expect(playChangeNote({ status: 'starting' }, running, '成果', undefined)).toBeUndefined()
    expect(playChangeNote({ status: 'starting' }, { status: 'failed', error: 'play_timeout' }, '成果', 'opened')).toBeUndefined()
    expect(playChangeNote({ status: 'starting' }, { status: 'failed', error: 'play_timeout' }, '成果', 'consent')).toMatchObject({ state: 'failed', reason: 'play_timeout' })
    // 窓を閉じた・しばらく使わなかったは、失敗ではない
    expect(fromView({ id: 'p1', running: false, command: '.', log: [], reason: 'closed' } as unknown as PlayView, running)).toMatchObject({ status: 'stopped', error: 'closed', noteEntry: 'e1' })
  })

  it('0.6.16：開いていないものには、箱を出さない（差し戻せるときだけ、差し戻しの欄のために出す）。カードの1行は、開けるときだけ', () => {
    const plan = { tasks: [] } as unknown as RunRecord['plan']
    expect(showPlayBox(run({ board: [state('a')] }), 'k-a')).toBe(false)
    expect(showPlayBox(run({ board: [state('a')], plan }), 'k-a')).toBe(true)
    expect(showPlayBox(run({ board: [state('a')], plan, integration: { status: 'merged' } }), 'k-a')).toBe(false)
    expect(openableByChat(run({ board: [state('a')] }))).toBe(true)
    expect(openableByChat(run({ board: [state('a')], integration: { status: 'merged' } }))).toBe(true)
    expect(openableByChat(run({ board: [state('a')], integration: { status: 'discarded' } }))).toBe(false)
    expect(openableByChat(run({ board: [] }))).toBe(false)
  })

  it('起動し直したら、前に動いていたものは「止まった」にする（0.6.15 までの自動で開いた印も、そのまま読める）', () => {
    const before = run({ play: { 'k-a': { status: 'running', id: 'p1', auto: true }, 'k-b': { status: 'failed', error: 'play_nothing' } } })
    expect(settlePlays(before).play).toEqual({ 'k-a': { status: 'stopped', id: 'p1', auto: true }, 'k-b': { status: 'failed', error: 'play_nothing' } })
  })

  it('起動し直したら、前回の同意の待ち（前の版の自動で開くものを含む）は捨てる。頼まれていないのに「許しますか」を出さない', () => {
    const before = run({ play: { integ: { status: 'consent', auto: true }, 'k-b': { status: 'stopped', id: 'p2' } } })
    expect(settlePlays(before).play).toEqual({ 'k-b': { status: 'stopped', id: 'p2' } })
    const only = run({ play: { integ: { status: 'consent' } } })
    expect(settlePlays(only).play).toEqual({})
  })

  it('0.6.15 までの設定（終わったら自動で開く：playAutoOpen）は、読むときに捨てる。開く場所は、そのまま読める', () => {
    const s = normalizeSettings({ playAutoOpen: true, playOpen: 'browser' }) as unknown as Record<string, unknown>
    expect('playAutoOpen' in s).toBe(false)
    expect(s.playOpen).toBe('browser')
  })
})

describe('開く：コアの流れ', () => {
  it('終わっても、自動では開かない。チャットで「開いて」と頼むと開く。もう一度頼むと、開き直すだけ。止めると、止まる', async () => {
    const r = await rig(['a'])
    await finish(r)
    await tick(30)
    expect(r.play.calls).toEqual([])
    expect(r.run().play).toBeUndefined()
    expect(await askOpen(r)).toContain('開きました')
    expect(r.play.calls).toEqual(['start t1 window'])
    expect(r.run().play?.t1).toMatchObject({ status: 'running', url: 'http://127.0.0.1:5001/', log: ['ready'] })
    expect(r.run().play?.t1?.auto).toBeUndefined()
    await askOpen(r)
    expect(r.play.calls).toEqual(['start t1 window', 'open p1 window'])
    r.core.handle({ type: 'play_stop', convId: r.conv().id, runId: r.run().id, key: 't1' })
    await until(() => r.run().play?.t1?.status === 'stopped', 'stop')
    expect(r.play.calls).toContain('stop p1')
  })

  it('画面からの play_start・play_open は、もう受けない（開くのは、チャットで頼んだときだけ）', async () => {
    const r = await rig(['a'])
    await finish(r)
    const legacy = (type: string): void => r.core.handle({ type, convId: r.conv().id, runId: r.run().id, key: 't1' } as unknown as Parameters<Core['handle']>[0])
    legacy('play_start')
    legacy('play_open')
    await tick(30)
    expect(r.play.calls).toEqual([])
  })

  it('条件を満たしていなくても、頼めば開ける', async () => {
    const r = await rig(['a'], { pass: false })
    await finish(r)
    await tick(30)
    expect(r.play.calls).toEqual([])
    expect(playUnmet(r.run())).toBe(true)
    await askOpen(r)
    await until(() => r.run().play?.t1?.status === 'running', 'start')
  })

  it('Web のものを開く場所は、設定で選べる', async () => {
    const r = await rig(['a'], { settings: { playOpen: 'browser' } })
    await finish(r)
    await askOpen(r)
    expect(r.play.calls[0]).toBe('start t1 browser')
  })

  it('作業場所に同意していなければ、先に同意を待つ。同意したら、そのまま動かす', async () => {
    const r = await rig(['a'], { consent: false })
    await finish(r)
    await tick(30)
    expect(r.run().play).toBeUndefined()
    expect(await askOpen(r)).toContain('許す')
    expect(r.run().play?.t1?.status).toBe('consent')
    expect(r.play.calls).toEqual([])
    const convId = r.conv().id
    await r.dev.admin.setCommands(convId, { allowed: [], play: true })
    r.core.handle({ type: 'workspace_sync', convId })
    await until(() => r.run().play?.t1?.status === 'running', 'after consent')
    expect(r.play.calls).toEqual(['start t1 window'])
  })

  it('直してほしいことを書いて差し戻すと、止めて、作業者がやり直す。直っても、自動では開き直さない', async () => {
    const r = await rig(['a'])
    await finish(r)
    await askOpen(r)
    const jobs = r.dev.runner.jobs.length
    r.core.handle({ type: 'play_send_back', convId: r.conv().id, runId: r.run().id, taskId: 'a', notes: 'ジャンプが低すぎる' })
    await until(() => r.play.calls.includes('stop p1'), 'stopped before redo')
    await until(() => r.dev.runner.jobs.length > jobs, 'redo')
    expect(r.dev.runner.jobs.at(-1)?.prompt).toContain('ジャンプが低すぎる')
    await until(() => r.run().status === 'completed', 'redone')
    await tick(30)
    const task = r.run().board?.find((s) => s.taskId === 'a')
    expect(task).toMatchObject({ status: 'done', humanRejects: 1 })
    expect(r.play.calls).toEqual(['start t1 window', 'stop p1'])
    expect(r.run().play?.t1?.status).toBe('stopped')
  })

  it('並列：全部を合わせて開いたものは、作業ごとに取り込んだあと、合わせたコピー（integ）をブランチごと片付ける', async () => {
    const r = await rig(['a'])
    const convId = r.conv().id
    r.core.handle({ type: 'mode_choose', convId, choice: 'tasks' })
    const worker = r.conv().seats.find((s) => s.providerId === 'agent')!
    r.core.handle({ type: 'send', convId, text: '2つ作って' })
    await until(() => r.run()?.status === 'awaiting_approval', 'plan')
    const task = r.run().plan!.tasks[0]
    r.core.handle({
      type: 'plan_edit',
      convId,
      plan: { tasks: [{ ...task, id: 'a', seatId: worker.id }, { ...task, id: 'b', seatId: worker.id, instruction: 'もう1つ' }] },
    })
    r.core.handle({ type: 'plan_approve', convId })
    await until(() => r.run().status === 'completed', 'done')
    await tick(30)
    expect(r.run().play).toBeUndefined()
    // 全部を合わせたものを開く（疑似の窓口には、合わせる仕組みが無いので、ここでは開けない。開こうとしたことだけを見る）
    expect(await askOpen(r)).toContain('全部を合わせたもの')
    expect(r.run().play?.[INTEGRATION_KEY]).toBeDefined()
    const runId = r.run().id
    r.core.handle({ type: 'agent_integrate', convId, runId })
    await until(() => r.run().integration?.status === 'merged', 'merged')
    expect(r.dev.cleanups).toContainEqual({ target: `${runId}/${INTEGRATION_KEY}`, deleteBranches: true })
  })

  it('取り込むときと、捨てるときは、先に止める', async () => {
    const r = await rig(['a'])
    await finish(r)
    await askOpen(r)
    r.core.handle({ type: 'agent_discard', convId: r.conv().id, runId: r.run().id })
    await until(() => r.run().integration?.status === 'discarded', 'discard')
    expect(r.play.calls).toContain('stop p1')
    // 片付けたあとは、開けない
    expect(playKeys(r.run())).toEqual([])
  })
})
