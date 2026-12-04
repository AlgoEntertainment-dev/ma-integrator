import { describe, expect, it } from 'vitest'
import { createMockProvider, sumTotals, type ChatRequest, type MockProvider } from '../engine'
import { devAgents, type DevAgents, type DevAgentsOptions } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { comparisonArms, comparisonMarkdown } from './compare'
import { createCore, type Core } from './core'
import type { CoreEvent } from './protocol'
import { integrableTasks, interruptedConversations, sendBlocker } from './selectors'
import type { Conversation } from './types'

// コアから見た、エージェントの流れ：計画 → 承認 → 作業 → 確認 → 取り込む・残す・捨てる。同意が無ければ始めない。
// アプリを途中で止めて、起動し直したときの流れ（見つける・知らせる・続きから・残す・捨てる）。
// 本物のエージェントは呼ばない（疑似エージェント）。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const sys = (req: ChatRequest): string => req.messages[0].content
const PLAN = (tasks: { id: string; dependsOn?: string[] }[]): string =>
  JSON.stringify({ tasks: tasks.map((t) => ({ id: t.id, seat: '実装係', instruction: `${t.id} を実装する`, doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: t.dependsOn ?? [] })) })

/** マネージャー（計画・確認・最終報告）と、レビュー係の返事を決めるモック。どの呼び出しにも、料金を付ける */
const manager = (plan: string): MockProvider =>
  createMockProvider({
    delayMs: 1,
    respond: (req) => ({
      text: sys(req).includes('タスクに分け') ? plan : sys(req).includes('"findings"') ? '{"findings":[],"summary":"問題ありません"}' : sys(req).includes('"criteria"') ? '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"},{"index":4,"met":true,"evidence":"ok"},{"index":5,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}' : '最終報告です',
      costUsd: 0.001,
    }),
  })

interface Rig {
  core: Core
  events: CoreEvent[]
  storage: ReturnType<typeof memoryStorage>
  mock: MockProvider
  dev: DevAgents
  conv(): Conversation
  run(): Conversation['runs'][number]
}

async function rig(options: { plan?: string; stored?: Conversation[]; agents?: DevAgentsOptions } = {}): Promise<Rig> {
  const mock = manager(options.plan ?? PLAN([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]))
  // 0.6.13：人が押す取り込みの流れを試すので、自動の取り込みは切る
  const storage = memoryStorage({ conversations: options.stored, settings: { autoIntegrate: false } })
  const dev = devAgents({ delayMs: 1, registered: ['codex'], ...options.agents })
  const events: CoreEvent[] = []
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage,
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: dev.platform,
      workspace: dev.workspace,
    },
    (e) => events.push(e),
  )
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  await until(() => core.getState().models.agent?.status === 'ready', 'agent list')
  return { core, events, storage, mock, dev, conv, run: () => conv().runs[conv().runs.length - 1] }
}

/** マネージャー（モック）＋実装係（エージェント）＋レビュー係（モック）の会話にして、作業場所を選ぶ */
async function setUp(r: Rig, agent = 'codex', workspace: { path: string; git: boolean } | null = { path: '/repo', git: true }): Promise<string> {
  const convId = r.conv().id
  r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { name: 'マネージャー', providerId: 'mock', modelId: 'mock/model' } })
  r.core.handle({ type: 'seat_add', convId })
  r.core.handle({ type: 'seat_add', convId })
  const [m, worker, reviewer] = r.conv().seats
  r.core.handle({ type: 'seat_update', convId, seatId: worker.id, patch: { name: '実装係', providerId: 'agent', modelId: agent } })
  r.core.handle({ type: 'seat_update', convId, seatId: reviewer.id, patch: { name: 'レビュー係', providerId: 'mock', modelId: 'mock/model' } })
  r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true, managerSeatId: m.id, reviewerSeatId: reviewer.id } })
  r.dev.setWorkspace(convId, workspace)
  r.core.handle({ type: 'workspace_sync', convId })
  await until(() => (workspace ? !!r.conv().workspace : true), 'workspace')
  await tick(5)
  return convId
}

async function startRun(r: Rig, convId: string): Promise<void> {
  r.core.handle({ type: 'send', convId, text: '検索の機能を足して' })
  await until(() => r.run()?.status === 'awaiting_approval', 'plan')
  r.core.handle({ type: 'plan_approve', convId })
}

const blocker = (r: Rig): string | null => sendBlocker(r.conv(), r.core.getState().keys, r.core.getState().models)

describe('エージェントの席を使える条件', () => {
  it('登録してあるエージェントが、エージェントの席の「モデル」になる。新しい席の初期値にはならない', async () => {
    const r = await rig()
    // 0.6.51：払い方も付く（この試しでは、CLI のログインの種類が分からないので unknown）
    expect(r.core.getState().models.agent?.list).toEqual([{ id: 'codex', name: 'Codex CLI（疑似 0.144.0）', agentIsolated: true, billing: 'unknown' }])
    // 登録が変わると、一覧も変わる
    await r.dev.admin.register('claude', 'C:\\dev\\fake\\claude.exe')
    // Claude Code は、既定と、選べるモデル（sonnet・opus・haiku。0.6.5。0.8.48 から fable も）の5つが載る
    await until(() => r.core.getState().models.agent?.list.length === 6, 'registered')
    expect(r.core.getState().models.agent?.list.map((m) => m.id)).toEqual(expect.arrayContaining(['claude', 'claude:sonnet', 'claude:opus', 'claude:haiku', 'claude:fable']))
    // 見つけた候補に無い場所は、登録できない
    await expect(r.dev.admin.register('claude', 'C:\\evil\\claude.exe')).rejects.toThrow('agent_not_registered')
    await setUp(r)
    expect(r.core.getState().settings.lastSeat?.providerId).not.toBe('agent')
  })

  it('チャットの席をエージェントにすると、テンプレートのままの役割は外す。自分で書いた役割は残す', async () => {
    const r = await rig()
    const convId = r.conv().id
    const stock = r.core.getState().catalog.templates.flatMap((tpl) => tpl.seats.filter((s) => !s.agent).map((s) => s.role))[0]
    expect(stock).toBeTruthy()
    r.core.handle({ type: 'seat_add', convId })
    const [a, b] = r.conv().seats
    r.core.handle({ type: 'seat_update', convId, seatId: a.id, patch: { role: stock } })
    r.core.handle({ type: 'seat_update', convId, seatId: b.id, patch: { role: '画面の部品だけを直す担当です。' } })
    r.core.handle({ type: 'seat_update', convId, seatId: a.id, patch: { providerId: 'agent', modelId: 'codex' } })
    r.core.handle({ type: 'seat_update', convId, seatId: b.id, patch: { providerId: 'agent', modelId: 'codex' } })
    await tick(2)
    expect(r.conv().seats[0].role).toBeUndefined()
    expect(r.conv().seats[1].role).toBe('画面の部品だけを直す担当です。')
  })

  it('作業場所が無い・git のリポジトリでない・登録していないエージェントでは、始めない', async () => {
    const none = await rig()
    const convId = await setUp(none, 'codex', null)
    expect(blocker(none)).toContain('作業場所（フォルダ）を選んでください')
    none.core.handle({ type: 'send', convId, text: 'やって' })
    await tick(10)
    expect(none.conv().runs).toHaveLength(0)

    const plain = await rig()
    await setUp(plain, 'codex', { path: '/notes', git: false })
    expect(blocker(plain)).toContain('git のリポジトリではない')

    const unregistered = await rig()
    await setUp(unregistered, 'gemini')
    expect(blocker(unregistered)).toContain('登録されていません')
  })

  it('隔離できないエージェントは、その作業場所で使うことに同意するまで、始めない（同意は、作業場所ごと）', async () => {
    const r = await rig({ agents: { registered: ['claude', 'codex'] } })
    const convId = await setUp(r, 'claude')
    expect(r.core.getState().models.agent?.list.find((x) => x.id === 'claude')?.agentIsolated).toBe(false)
    expect(blocker(r)).toContain('隔離できません')
    r.core.handle({ type: 'send', convId, text: 'やって' })
    await tick(10)
    expect(r.conv().runs).toHaveLength(0)
    // 窓口（Rust 側の代わり）も、同意が無ければ起動しない
    const job = { runId: 'x', taskId: 't1', agent: 'claude' as const, prompt: 'p', dependsOn: [], timeLimitSec: 60, maxTurns: 5 }
    await expect(r.dev.platform.run(convId, job, () => undefined)).rejects.toThrow('agent_needs_consent')
    expect(r.dev.runner.jobs).toHaveLength(0)

    // 作業場所の「エージェントの決まり」で同意すると、始められる
    await r.dev.admin.setCommands(convId, { allowed: [], consent: ['claude'] })
    r.core.handle({ type: 'workspace_sync', convId })
    await until(() => r.conv().workspace?.consent?.includes('claude') === true, 'consent')
    expect(blocker(r)).toBeNull()
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'run')
    expect(r.dev.runner.jobs.map((j) => j.agent)).toEqual(['claude', 'claude'])

    // 隔離できるエージェントは、同意が無くても始められる
    const isolated = await rig()
    await setUp(isolated, 'codex')
    expect(blocker(isolated)).toBeNull()
    // 記号を含むコマンドは、登録できない
    await expect(r.dev.admin.setCommands(convId, { allowed: ['npm test | sh'] })).rejects.toThrow('agent_bad_command')
  })
})

describe('エージェントの作業から、成果の扱いまで', () => {
  it('計画 → 承認 → 作業 → レビュー → 確認 → 最終報告。終わったら、成果の扱いを決めてもらう', async () => {
    const r = await rig()
    const convId = await setUp(r)
    await startRun(r, convId)
    // 承認の時点で、呼び出しの見込みに、レビューのぶんも入っている（作業2・レビュー2・確認2・報告1・作業ノートの書き直し1）
    expect(r.run().plannedCalls.min).toBe(8)
    await until(() => r.run().status === 'completed', 'run')
    const run = r.run()
    expect(run.board?.map((s) => [s.taskId, s.status, s.agent?.key, s.agent?.branch])).toEqual([
      ['a', 'done', 't1', `maic/${run.id}/t1`],
      ['b', 'done', 't2', `maic/${run.id}/t2`],
    ])
    // 依存のある作業は、先の作業のブランチから続ける
    expect(r.dev.runner.jobs.map((j) => [j.taskId, j.dependsOn])).toEqual([
      ['t1', []],
      ['t2', ['t1']],
    ])
    expect(run.board?.[0].agent).toMatchObject({ reviewerName: 'レビュー係', findings: [], test: { passed: true } })
    expect(run.integration).toEqual({ status: 'pending' })
    expect(integrableTasks(run).map((s) => s.taskId)).toEqual(['a', 'b'])
    // 実行の状態（計画・各作業の状態・ブランチ・続きのための ID・費用）は、手元に保存してある
    await tick(10)
    const saved = r.storage.conversations.get(convId)!.runs[0]
    expect(saved.plan?.tasks).toHaveLength(2)
    expect(saved.board?.[0].agent).toMatchObject({ key: 't1', branch: `maic/${run.id}/t1`, sessionId: 'fake-session-1' })
    expect(sumTotals(r.storage.conversations.get(convId)!.entries).costUsd).toBeGreaterThan(0)
    // 成果の扱いを決める前でも、次の依頼は送れる
    expect(blocker(r)).toBeNull()
  })

  it('差分の全体とログは、頼むと届く（状態には入れない）', async () => {
    const r = await rig()
    const convId = await setUp(r)
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'run')
    const runId = r.run().id
    r.core.handle({ type: 'agent_view', convId, runId, taskId: 'a', what: 'diff' })
    r.core.handle({ type: 'agent_view', convId, runId, taskId: 'a', what: 'log' })
    await until(() => r.events.filter((e) => e.type === 'agent_view').length === 2, 'views')
    const views = r.events.filter((e) => e.type === 'agent_view')
    expect(views[0]).toMatchObject({ runId, taskId: 'a', what: 'diff' })
    expect(views[0].type === 'agent_view' && views[0].text).toContain('diff --git a/src/t1.ts b/src/t1.ts')
    expect(views[1].type === 'agent_view' && views[1].text).toContain('thread.started')
    expect(JSON.stringify(r.conv())).not.toContain('diff --git')
    // 知らないタスクには、何も返さない
    r.core.handle({ type: 'agent_view', convId, runId, taskId: 'zzz', what: 'diff' })
    await tick(10)
    expect(r.events.filter((e) => e.type === 'agent_view')).toHaveLength(2)
  })

  it('「取り込む」：確認まで終わった作業を、先の作業から順に取り込む', async () => {
    const r = await rig()
    const convId = await setUp(r)
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'run')
    const runId = r.run().id
    r.core.handle({ type: 'agent_integrate', convId, runId })
    await until(() => r.run().integration?.status === 'merged', 'merged')
    expect(r.dev.integrations).toEqual([{ runId, taskIds: ['t1', 't2'] }])
    // 取り込んだあと、作業用のコピーを片付ける（ブランチを消す指定は、しない）
    expect(r.dev.cleanups).toEqual([{ target: runId, deleteBranches: false }])
    // もう決まったものは、変えられない
    r.core.handle({ type: 'agent_discard', convId, runId })
    await tick(10)
    expect(r.run().integration?.status).toBe('merged')
    expect(r.dev.cleanups).toHaveLength(1)
  })

  it('取り込んでいない前の実行があるときに次を頼むと、先に「取り込みますか？」と聞く（ISSUES 239）', async () => {
    const r = await rig()
    const convId = await setUp(r)
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'run')
    const first = r.run().id
    // 取り込まずに、次を頼む：まだ実行を始めず、聞く
    r.core.handle({ type: 'send', convId, text: 'ボタンを足して' })
    await tick(10)
    expect(r.conv().runs).toHaveLength(1)
    expect(r.conv().askIntegrate).toEqual({ runId: first, text: 'ボタンを足して' })
    // やめる：何も始めない
    r.core.handle({ type: 'send_choice', convId, choice: 'cancel' })
    await tick(10)
    expect(r.conv().askIntegrate).toBeUndefined()
    expect(r.conv().runs).toHaveLength(1)
    // 取り込まずに続ける：計画の席に「ファイルは取り込む前の状態」と伝える
    r.core.handle({ type: 'send', convId, text: 'ボタンを足して' })
    await until(() => !!r.conv().askIntegrate, 'ask')
    r.core.handle({ type: 'send_choice', convId, choice: 'continue' })
    await until(() => r.run().status === 'awaiting_approval', 'plan 2')
    expect(r.run().unintegratedPrev).toBe(first)
    const plan2 = r.mock.requests.filter((q) => sys(q).includes('タスクに分け')).at(-1)!
    expect(sys(plan2)).toContain('前の実行の結果は、まだ取り込まれていません')
    r.core.handle({ type: 'run_cancel', convId })
    await until(() => r.run().status === 'stopped', 'cancel')
    // 取り込んでから送る：取り込んだあとに、ふつうに送る
    r.core.handle({ type: 'send', convId, text: '色を変えて' })
    await until(() => !!r.conv().askIntegrate, 'ask 2')
    r.core.handle({ type: 'send_choice', convId, choice: 'integrate' })
    await until(() => r.conv().runs.find((x) => x.id === first)?.integration?.status === 'merged', 'merged')
    await until(() => r.run().status === 'awaiting_approval' && r.conv().runs.length === 3, 'plan 3')
    expect(r.run().unintegratedPrev).toBeUndefined()
    expect(sys(r.mock.requests.filter((q) => sys(q).includes('タスクに分け')).at(-1)!)).not.toContain('まだ取り込まれていません')
  })

  it('作業中の変更が残っている・ぶつかったときは、取り込まずに、理由とファイルを見せる', async () => {
    let answer: { ok: boolean; reason?: string; files: string[]; task?: string } = { ok: false, reason: 'dirty', files: ['README.md'] }
    const r = await rig({ agents: { integrate: () => answer } })
    const convId = await setUp(r)
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'run')
    const runId = r.run().id
    r.core.handle({ type: 'agent_integrate', convId, runId })
    await until(() => !!r.run().integration?.problem, 'dirty')
    expect(r.run().integration).toEqual({ status: 'pending', problem: { reason: 'dirty', files: ['README.md'], taskId: undefined } })
    answer = { ok: false, reason: 'conflict', files: ['src/a.ts'], task: 't2' }
    r.core.handle({ type: 'agent_integrate', convId, runId })
    await until(() => r.run().integration?.problem?.reason === 'conflict', 'conflict')
    // どの作業が、どのファイルでぶつかったか
    expect(r.run().integration?.problem).toEqual({ reason: 'conflict', files: ['src/a.ts'], taskId: 'b' })
    expect(r.dev.cleanups).toEqual([])
    // そのあとで「ブランチのまま残す」
    r.core.handle({ type: 'agent_keep', convId, runId })
    await until(() => r.run().integration?.status === 'kept', 'kept')
    expect(r.run().integration).toEqual({ status: 'kept', problem: undefined, branches: [`maic/${runId}/t1`, `maic/${runId}/t2`] })
    expect(r.dev.cleanups).toEqual([{ target: runId, deleteBranches: false }])
    // 0.6.5（ISSUES 270）：残したあとでも、取り込める
    answer = { ok: true, files: [] }
    r.core.handle({ type: 'agent_integrate', convId, runId })
    await until(() => r.run().integration?.status === 'merged', 'merged after kept')
  })

  it('「捨てる」：作業用のコピーとブランチを消す。会話を消すときは、決めていない成果のブランチを残す', async () => {
    const r = await rig()
    const convId = await setUp(r)
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'run')
    const first = r.run().id
    r.core.handle({ type: 'agent_discard', convId, runId: first })
    await until(() => r.run().integration?.status === 'discarded', 'discarded')
    expect(r.dev.cleanups).toEqual([{ target: first, deleteBranches: true }])
    // 次の実行は、扱いを決めないまま、会話ごと消す
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'second run')
    const second = r.run().id
    r.core.handle({ type: 'conversation_remove', id: convId })
    await until(() => r.dev.cleanups.length === 2, 'cleanup on remove')
    expect(r.dev.cleanups[1]).toEqual({ target: second, deleteBranches: false })
  })

  it('途中で停止した実行でも、できている成果の扱いを決められる', async () => {
    const r = await rig({ agents: { delayMs: 10_000 } })
    const convId = await setUp(r)
    await startRun(r, convId)
    await until(() => r.run().board?.[0].status === 'working' && !!r.run().board?.[0].agent, 'working')
    r.core.handle({ type: 'stop', convId })
    await until(() => r.run().status === 'stopped', 'stopped')
    expect(r.dev.runner.stopped).toContain(r.run().id)
    expect(r.run().integration).toEqual({ status: 'pending' })
    // 確認まで終わった作業が無いので、取り込めるものは無い（残す・捨てるは選べる）
    expect(integrableTasks(r.run())).toEqual([])
    r.core.handle({ type: 'agent_integrate', convId, runId: r.run().id })
    await tick(10)
    expect(r.run().integration?.status).toBe('pending')
    expect(r.dev.integrations).toEqual([])
  })
})

describe('効果を測る', () => {
  it('同じ依頼を、A（エージェント1つだけ）→ B（マネージャー＋エージェント＋レビュー）の順に実行して、結果を並べる', async () => {
    const r = await rig({ plan: PLAN([{ id: 'a' }]) })
    const convId = await setUp(r)
    r.core.handle({ type: 'compare_start', convId, text: '検索の機能を足して' })
    // A：エージェントに、依頼をそのまま渡す。計画も、確認も、レビューも、最終報告も無い
    await until(() => r.conv().runs[0]?.status === 'completed', 'run A')
    const a = r.conv().runs[0]
    expect(a).toMatchObject({ mode: 'manager', compare: { arm: 'A' }, integration: { status: 'pending' } })
    expect(a.board).toHaveLength(1)
    expect(a.board?.[0]).toMatchObject({ status: 'done', attempts: 1, rejects: 0 })
    expect(a.board?.[0].agent?.findings).toBeUndefined()
    expect(r.dev.runner.jobs[0].prompt).toContain('# 指示書\n検索の機能を足して')
    expect(r.conv().entries.filter((e) => e.runId === a.id && e.seatId !== null).map((e) => e.kind)).toEqual(['task'])
    // B：A が終わってから始まる。ふつうのマネージャー型と同じで、計画の承認を待つ
    await until(() => r.conv().runs[1]?.status === 'awaiting_approval', 'plan B')
    const comparison = r.conv().comparisons![0]
    // 始めたときの、作業場所のコミットを控えてある
    expect(comparison).toEqual({ id: a.compare!.id, request: '検索の機能を足して', a: a.id, b: r.conv().runs[1].id, base: 'a'.repeat(40) })
    expect(r.conv().runs[1].compare).toEqual({ id: comparison.id, arm: 'B' })
    r.core.handle({ type: 'plan_approve', convId })
    await until(() => r.conv().runs[1].status === 'completed', 'run B')

    // A の作業も B の作業も、同じコミットから始める（あいだに作業場所が進んでも、同じところから比べる）
    expect(r.dev.runner.jobs.map((j) => j.base)).toEqual(['a'.repeat(40), 'a'.repeat(40)])
    // 時間は、始めから終わりまで。計画の承認を待っていた時間は、引いてある
    const runB = r.conv().runs[1]
    expect(runB.endedAt).toBeGreaterThanOrEqual(runB.startedAt)
    expect(runB.waitedMs).toBeGreaterThanOrEqual(0)
    expect(runB.waitingSince).toBeUndefined()
    const [armA, armB] = comparisonArms(r.conv(), comparison)
    expect(armB.metrics.durationMs).toBe(runB.endedAt! - runB.startedAt - runB.waitedMs!)
    expect(armA.metrics.durationMs).toBe(a.endedAt! - a.startedAt)
    expect(armA.metrics).toMatchObject({ status: 'completed', calls: 1, unpricedCalls: 1, costUsd: 0, tests: { passed: 1, failed: 0, none: 0 }, rejects: 0, files: 1, additions: 2, deletions: 0 })
    expect(armA.metrics.findings).toBeUndefined()
    // B：計画・作業・レビュー・確認・最終報告
    expect(armB.metrics).toMatchObject({ status: 'completed', calls: 5, unpricedCalls: 1, tests: { passed: 1, failed: 0, none: 0 }, rejects: 0, files: 1, additions: 2, findings: 0 })
    expect(armB.metrics.costUsd).toBeCloseTo(0.004)
    // 成果は、A と B で別のブランチにある
    expect(a.board?.[0].agent?.branch).toBe(`maic/${a.id}/t1`)
    expect(r.conv().runs[1].board?.[0].agent?.branch).toBe(`maic/${r.conv().runs[1].id}/t1`)

    const markdown = comparisonMarkdown(r.conv(), comparison)
    expect(markdown).toContain('# 効果を測る：結果')
    // 人の手間：A は人の判断なし。B は計画の承認が1回
    expect(markdown).toMatch(/人の判断（承認・止めて見る・確認不能・再開） \| 0回（待った時間 [\d.]+秒） \| 1回/)
    expect(markdown).toContain('|  | A：エージェント1つだけ | B：マネージャー＋エージェント＋レビュー |')
    expect(markdown).toContain('| 費用 | $0.0000（ほかに、費用が不明の呼び出しが 1回） | $0.0040（ほかに、費用が不明の呼び出しが 1回） |')
    expect(markdown).toContain('| テストの結果 | 合格 1・不合格 0 | 合格 1・不合格 0 |')
    expect(markdown).toContain('| 差し戻した回数 | 0 | 0 |')
    expect(markdown).toContain('| 差分の大きさ | 1件のファイル、+2 −0 | 1件のファイル、+2 −0 |')
    expect(markdown).toContain('| レビューの指摘の数 | レビューなし | 0 |')
  })

  it('A を止めたら、B は始めない。エージェントの席が無い会話では、始めない', async () => {
    const r = await rig({ agents: { delayMs: 10_000 } })
    const convId = await setUp(r)
    r.core.handle({ type: 'compare_start', convId, text: 'やって' })
    await until(() => r.conv().runs[0]?.board?.[0].status === 'working', 'working')
    r.core.handle({ type: 'stop', convId })
    await until(() => r.conv().runs[0].status === 'stopped', 'stopped')
    await tick(20)
    expect(r.conv().runs).toHaveLength(1)
    expect(r.conv().comparisons?.[0].b).toBeUndefined()
    // 1つしか無くても、表は出せる
    expect(comparisonArms(r.conv(), r.conv().comparisons![0]).map((x) => x.arm)).toEqual(['A'])

    const plain = await rig()
    const id = plain.conv().id
    plain.core.handle({ type: 'seat_update', convId: id, seatId: plain.conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    plain.core.handle({ type: 'compare_start', convId: id, text: 'やって' })
    await tick(20)
    expect(plain.conv().runs).toHaveLength(0)
  })
})

describe('比較検証（ベンチマーク）の、1回ぶんの実行', () => {
  /** 席を、エージェント1つだけにして、作業場所を選ぶ */
  async function soloSeat(r: Rig): Promise<string> {
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { name: '作業者', providerId: 'agent', modelId: 'codex' } })
    r.dev.setWorkspace(convId, { path: '/repo', git: true })
    r.core.handle({ type: 'workspace_sync', convId })
    await until(() => !!r.conv().workspace, 'workspace')
    return convId
  }

  it('fixed・solo：席は、エージェント1つだけでよい。依頼をそのまま渡し、確認もレビューも無い。成果は、取り込まない', async () => {
    const r = await rig()
    const convId = await soloSeat(r)
    r.core.handle({ type: 'bench_start', convId, text: '検索の機能を足して', plan: 'fixed', solo: true })
    await until(() => r.run()?.status === 'completed', 'solo run')
    const run = r.run()
    expect(run).toMatchObject({ mode: 'manager', bench: { plan: 'fixed', solo: true, base: 'a'.repeat(40) }, integration: { status: 'pending' } })
    expect(run.board?.[0]).toMatchObject({ status: 'done', attempts: 1, rejects: 0, agent: { branch: `maic/${run.id}/t1` } })
    expect(r.dev.runner.jobs[0]).toMatchObject({ agent: 'codex', base: 'a'.repeat(40) })
    expect(r.dev.runner.jobs[0].prompt).toContain('# 指示書\n検索の機能を足して')
    expect(r.conv().entries.filter((e) => e.runId === run.id && e.seatId !== null).map((e) => e.kind)).toEqual(['task'])
    expect(r.mock.requests).toHaveLength(0)
    expect(r.dev.integrations).toEqual([])
    // 終わった実行のあとは、次の実行を始められる（同じ会話で、続けて頼める）
    r.core.handle({ type: 'bench_start', convId, text: 'もう一度', plan: 'fixed', solo: true })
    await until(() => r.conv().runs.length === 2 && r.run().status === 'completed', 'second run')
  })

  it('fixed・solo でない：マネージャー席が、差分のレビュー（指摘）と確認をする。計画の承認も、最終報告も無い', async () => {
    const r = await rig()
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { name: 'レビュー担当', providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[1].id, patch: { name: '作業者', providerId: 'agent', modelId: 'codex' } })
    r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager', managerSeatId: r.conv().seats[0].id } })
    r.dev.setWorkspace(convId, { path: '/repo', git: true })
    r.core.handle({ type: 'workspace_sync', convId })
    await until(() => !!r.conv().workspace, 'workspace')
    r.core.handle({ type: 'bench_start', convId, text: '検索の機能を足して', plan: 'fixed', solo: false })
    await until(() => r.run()?.status === 'completed', 'reviewed run')
    const run = r.run()
    expect(run.bench).toEqual({ plan: 'fixed', solo: false, base: 'a'.repeat(40) })
    expect(run.board?.[0]).toMatchObject({ status: 'done', agent: { reviewerName: 'レビュー担当', findings: [], reviewSummary: '問題ありません' } })
    expect(r.conv().entries.filter((e) => e.runId === run.id && e.seatId !== null).map((e) => [e.kind, e.speakerName])).toEqual([
      ['task', '作業者'],
      ['review', 'レビュー担当'],
      ['review', 'レビュー担当'],
    ])
  })

  it('manager：ふつうのマネージャー型と同じ（計画の承認を待つ）。作業は、始めたときのコミットから始める', async () => {
    const r = await rig({ plan: PLAN([{ id: 'a' }]) })
    const convId = await setUp(r)
    r.core.handle({ type: 'bench_start', convId, text: '検索の機能を足して', plan: 'manager', solo: false })
    await until(() => r.run()?.status === 'awaiting_approval', 'plan')
    expect(r.run().bench).toEqual({ plan: 'manager', solo: false, base: 'a'.repeat(40) })
    r.core.handle({ type: 'plan_approve', convId })
    await until(() => r.run().status === 'completed', 'manager run')
    expect(r.dev.runner.jobs.map((j) => j.base)).toEqual(['a'.repeat(40)])
    expect(r.conv().entries.filter((e) => e.runId === r.run().id && e.seatId !== null).map((e) => e.kind)).toEqual(['plan', 'task', 'review', 'review', 'report'])
  })

  it('始められない形は、何もしない：エージェントの席が無い・solo なのに manager・作業場所が無い・実行中', async () => {
    const plain = await rig()
    const id = plain.conv().id
    plain.core.handle({ type: 'seat_update', convId: id, seatId: plain.conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    plain.core.handle({ type: 'bench_start', convId: id, text: 'やって', plan: 'fixed', solo: true })
    await tick(20)
    expect(plain.conv().runs).toHaveLength(0)

    const r = await rig({ agents: { delayMs: 10_000 } })
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { name: '作業者', providerId: 'agent', modelId: 'codex' } })
    // 作業場所を選んでいない
    r.core.handle({ type: 'bench_start', convId, text: 'やって', plan: 'fixed', solo: true })
    await tick(20)
    expect(r.conv().runs).toHaveLength(0)
    await soloSeat(r)
    r.core.handle({ type: 'bench_start', convId, text: 'やって', plan: 'manager', solo: true })
    r.core.handle({ type: 'bench_start', convId, text: 'やって', plan: 'other' as 'fixed', solo: false })
    // 席がエージェントだけの会話では、確認をする実行は、始められない（マネージャー席が要る）
    r.core.handle({ type: 'bench_start', convId, text: 'やって', plan: 'fixed', solo: false })
    await tick(20)
    expect(r.conv().runs).toHaveLength(0)
    r.core.handle({ type: 'bench_start', convId, text: 'やって', plan: 'fixed', solo: true })
    await until(() => r.run()?.board?.[0].status === 'working', 'working')
    r.core.handle({ type: 'bench_start', convId, text: 'もう一度', plan: 'fixed', solo: true })
    await tick(20)
    expect(r.conv().runs).toHaveLength(1)
    r.core.handle({ type: 'stop', convId })
    await until(() => r.run().status === 'stopped', 'stopped')
  })
})

describe('中断からの復帰：アプリを途中で止めて、起動し直す', () => {
  /** 実行の途中で、アプリが落ちたことにする：保存してあった会話だけを持って、新しいコアを起動する */
  async function crashAndRestart(plan: string): Promise<{ before: Rig; after: Rig; convId: string; runId: string }> {
    const before = await rig({ plan, agents: { delayMs: 60_000 } })
    const convId = await setUp(before)
    await startRun(before, convId)
    // 作業が始まり、続きのための ID が保存されるまで待つ
    await until(() => before.storage.conversations.get(convId)?.runs[0]?.board?.[0].agent?.sessionId === 'fake-session-1', 'session saved')
    const stored = [...before.storage.conversations.values()].map((c) => JSON.parse(JSON.stringify(c)) as Conversation)
    expect(stored[0].runs[0].status).toBe('running')
    const after = await rig({ plan, stored })
    after.dev.setWorkspace(convId, { path: '/repo', git: true })
    return { before, after, convId, runId: stored[0].runs[0].id }
  }
  const tidy = (before: Rig, convId: string): void => before.core.handle({ type: 'stop', convId })

  it('起動し直すと、中断した実行を見つけて知らせ、残ったプロセスを止める。扱いを選ぶまで、次の依頼は送れない', async () => {
    const { before, after, convId, runId } = await crashAndRestart(PLAN([{ id: 'a' }, { id: 'b' }]))
    const run = after.run()
    expect(run.status).toBe('interrupted')
    // 止まっていたエージェントの作業は「中断」。まだ始まっていなかった作業は「待ち」のまま
    expect(run.board?.map((s) => s.status)).toEqual(['interrupted', 'interrupted'])
    expect(run.board?.[0]).toMatchObject({ agent: { key: 't1', sessionId: 'fake-session-1' } })
    expect(run.board?.[0].activity).toBeUndefined()
    expect(interruptedConversations(after.core.getState().conversations).map((c) => c.id)).toEqual([convId])
    expect(after.dev.runner.stopped).toEqual([runId])
    expect(blocker(after)).toContain('途中で止まった実行があります')
    // 生成中だった発言は、中止として残る
    expect(after.conv().entries.some((e) => e.status === 'streaming')).toBe(false)
    // 扱いを全部選ぶまで、再開できない
    after.core.handle({ type: 'run_resume', convId })
    await tick(10)
    expect(after.run().status).toBe('interrupted')
    expect(after.dev.runner.jobs).toHaveLength(0)
    tidy(before, convId)
  })

  it('「続きから」：同じエージェントに、続きとして頼み、確認・最終報告まで進む。費用は、中断の前のぶんから数え続ける', async () => {
    const { before, after, convId, runId } = await crashAndRestart(PLAN([{ id: 'a' }]))
    const spentBefore = sumTotals(after.conv().entries.filter((e) => e.runId === runId)).costUsd
    expect(spentBefore).toBeGreaterThan(0)
    after.core.handle({ type: 'task_recover', convId, taskId: 'a', choice: 'continue' })
    await tick(5)
    expect(after.run().board?.[0]).toMatchObject({ status: 'interrupted', recovery: 'continue' })
    after.core.handle({ type: 'run_resume', convId })
    await until(() => after.run().status === 'completed', 'resumed run')
    expect(after.run().id).toBe(runId)
    expect(after.dev.runner.jobs).toHaveLength(1)
    expect(after.dev.runner.jobs[0]).toMatchObject({ runId, taskId: 't1', resume: 'fake-session-1' })
    expect(after.dev.runner.jobs[0].prompt).toContain('# 続きから')
    expect(after.run().board?.[0]).toMatchObject({ status: 'done', attempts: 2 })
    expect(after.conv().entries.some((e) => e.kind === 'report' && e.status === 'done')).toBe(true)
    expect(after.run().integration).toEqual({ status: 'pending' })
    expect(sumTotals(after.conv().entries.filter((e) => e.runId === runId)).costUsd).toBeGreaterThan(spentBefore)
    tidy(before, convId)
  })

  it('「ブランチのまま残す」「捨てる」：その作業の作業用のコピーを片付け、残りを進める', async () => {
    const { before, after, convId, runId } = await crashAndRestart(PLAN([{ id: 'a' }, { id: 'b' }, { id: 'c', dependsOn: ['a'] }]))
    expect(after.run().board?.map((s) => s.status)).toEqual(['interrupted', 'interrupted', 'waiting'])
    after.core.handle({ type: 'task_recover', convId, taskId: 'a', choice: 'keep' })
    after.core.handle({ type: 'task_recover', convId, taskId: 'b', choice: 'discard' })
    await until(() => after.dev.cleanups.length === 2, 'cleanups')
    expect(after.dev.cleanups).toEqual([
      { target: `${runId}/t1`, deleteBranches: false },
      { target: `${runId}/t2`, deleteBranches: true },
    ])
    expect(after.run().board?.map((s) => [s.status, s.recovery])).toEqual([
      ['aborted', 'keep'],
      ['aborted', 'discard'],
      ['waiting', undefined],
    ])
    // 中断していない作業には、効かない。知らない選択は、受け付けない
    after.core.handle({ type: 'task_recover', convId, taskId: 'c', choice: 'discard' })
    after.core.handle({ type: 'task_recover', convId, taskId: 'a', choice: 'continue' })
    await tick(10)
    expect(after.dev.cleanups).toHaveLength(2)
    after.core.handle({ type: 'run_resume', convId })
    await until(() => after.run().status !== 'running' && after.run().status !== 'interrupted', 'resumed run')
    // 先行の作業を残した（中止した）ので、それに依存する作業は実行できない
    expect(after.run().board?.[2]).toMatchObject({ status: 'aborted', abortReason: 'dependency' })
    expect(after.dev.runner.jobs).toHaveLength(0)
    // 全部を、利用者が選んだとおりに終えたので、失敗ではなく「停止」（ISSUES 141）
    expect(after.run().status).toBe('stopped')
    expect(after.run().integration).toEqual({ status: 'pending' })
    tidy(before, convId)
  })

  it('中断した実行は、取り消すこともできる（残った作業用のコピーとブランチの扱いは、そのあとで決める）', async () => {
    const { before, after, convId, runId } = await crashAndRestart(PLAN([{ id: 'a' }]))
    after.core.handle({ type: 'run_cancel', convId })
    await tick(5)
    expect(after.run()).toMatchObject({ id: runId, status: 'stopped', integration: { status: 'pending' } })
    after.core.handle({ type: 'agent_discard', convId, runId })
    await until(() => after.run().integration?.status === 'discarded', 'discarded')
    expect(after.dev.cleanups).toEqual([{ target: runId, deleteBranches: true }])
    tidy(before, convId)
  })

  it('取り込みの途中で止まったものは、取り込む前に戻す。エージェントを使っていない実行は、これまでどおり「停止」にする', async () => {
    const r = await rig()
    const convId = await setUp(r)
    await startRun(r, convId)
    await until(() => r.run().status === 'completed', 'run')
    const stored = [...r.storage.conversations.values()].map((c) => JSON.parse(JSON.stringify(c)) as Conversation)
    stored[0].runs[0].integration = { status: 'merging' }
    stored[0].runs.push({ id: 'plain', mode: 'single', status: 'running', startedAt: 1, plannedCalls: { min: 1, max: 1 } })
    const again = await rig({ stored })
    expect(again.conv().runs.map((x) => [x.status, x.integration?.status])).toEqual([
      ['completed', 'pending'],
      ['stopped', undefined],
    ])
    expect(interruptedConversations(again.core.getState().conversations)).toEqual([])
  })
})

// 0.6.51：定額（CLI）と従量（API）を、勝手に取りちがえない
describe('定額と従量（0.6.51）', () => {
  it('＋で足す席は、同じ会話の席に合わせる（ほかの会話で最後に選んだ API のモデルを入れない）', async () => {
    const r = await rig()
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { providerId: 'cli', modelId: 'claude' } })
    r.core.handle({ type: 'settings_update', patch: { lastSeat: { providerId: 'mock', modelId: 'm/v1' } } })
    r.core.handle({ type: 'seat_add', convId })
    const added = r.conv().seats[r.conv().seats.length - 1]
    expect(added).toMatchObject({ providerId: 'cli', modelId: 'claude' })
  })

  it('テンプレートの作業者の席に、API キーで動く作業者は自動で入れない', async () => {
    // Antigravity CLI を「API キーで動かす」にすると、その作業者は従量になる
    const r = await rig({ agents: { registered: ['antigravity'] } })
    await r.dev.admin.setAgyApiKey?.(true)
    await until(() => r.core.getState().models.agent?.list.some((m) => m.id === 'antigravity' && m.billing === 'key') === true, 'key billed')
    r.core.handle({ type: 'template_apply', convId: r.conv().id, templateId: 'dev-agent-review' })
    const agentSeats = r.conv().seats.filter((s) => s.providerId === 'agent')
    expect(agentSeats.length).toBeGreaterThan(0)
    expect(agentSeats.every((s) => s.modelId === '')).toBe(true)
  })
})
