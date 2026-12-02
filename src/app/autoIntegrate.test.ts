import { describe, expect, it } from 'vitest'
import { createMockProvider, type ChatRequest, type MockProvider, type TaskState } from '../engine'
import { devAgents, type DevAgents, type DevAgentsOptions } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { autoIntegrable, autoIntegrateCheck, autoIntegrateOn, autoNotices, integrateStop } from './autoIntegrate'
import { createCore, type Core } from './core'
import type { Conversation, RunRecord } from './types'

// 0.6.13：マネージャー型・並列の実行が、最後まで合格したら、自動で取り込む。
// 合格の判定（条件ごと）と、コアの流れ（合格 → 自動で取り込む → 取り消す。満たさないときは止まって、理由を出す）。
// 本物の git での取り込み・取り消しは、Rust のテスト（agents_tests.rs）で確かめる。

const task = (id: string, patch: Partial<TaskState> = {}): TaskState => ({
  taskId: id,
  status: 'done',
  attempts: 1,
  rejects: 0,
  verdicts: [{ met: true, evidence: 'ok' }],
  agent: {
    kind: 'codex',
    key: id,
    branch: `maic/r1/${id}`,
    files: [`src/${id}.ts`],
    additions: 1,
    deletions: 0,
    test: { command: 'npm test', passed: true, timedOut: false, output: '' },
    reviewerName: 'レビュー係',
    findings: [],
  },
  ...patch,
})

const passing = (patch: Partial<RunRecord> = {}): RunRecord => ({
  id: 'r1',
  mode: 'manager',
  status: 'completed',
  startedAt: 1,
  endedAt: 2,
  plannedCalls: { min: 0, max: 0 },
  board: [task('a'), task('b')],
  integration: { status: 'pending' },
  ...patch,
})

const codes = (run: RunRecord): string[] => {
  const check = autoIntegrateCheck(run)
  return check.ok ? [] : check.reasons.map((r) => r.code)
}

describe('合格の判定（autoIntegrateCheck）', () => {
  it('全部の条件を満たしていれば、合格', () => {
    expect(autoIntegrateCheck(passing())).toEqual({ ok: true })
  })

  it('実行が最後まで終わっていなければ、止める', () => {
    expect(codes(passing({ status: 'stopped' }))).toEqual(['not_completed'])
    expect(codes(passing({ status: 'failed' }))).toEqual(['not_completed'])
    expect(codes(passing({ status: 'budget_exceeded' }))).toEqual(['not_completed'])
  })

  it('合格していない作業（中止・差し戻しの上限で採用・確認できないまま採用・満たしていない条件）があれば、止める。どの作業かも返す', () => {
    expect(autoIntegrateCheck(passing({ board: [task('a'), task('b', { status: 'aborted' })] }))).toEqual({ ok: false, reasons: [{ code: 'not_passed', tasks: ['b'] }] })
    expect(codes(passing({ board: [task('a', { forced: true })] }))).toEqual(['not_passed'])
    expect(codes(passing({ board: [task('a', { acceptedUnverified: true })] }))).toEqual(['not_passed'])
    expect(codes(passing({ board: [task('a', { verdicts: [{ met: true, evidence: '' }, { met: false, evidence: '' }] })] }))).toEqual(['not_passed'])
  })

  it('人が確かめる条件があれば、止める（作業のものも、仕上げのものも）', () => {
    expect(codes(passing({ board: [task('a', { verdicts: [{ met: true, evidence: '' }, { met: false, evidence: '', human: true }] })] }))).toEqual(['human_check'])
    expect(codes(passing({ finishing: { status: 'done', fixes: [], conflicts: 0, rounds: 0, merged: true, verdicts: [{ criterion: 'x', met: true, evidence: '', human: true }] } }))).toEqual(['human_check'])
  })

  it('テストが通っていなければ、止める', () => {
    const a = task('a')
    expect(autoIntegrateCheck(passing({ board: [{ ...a, agent: { ...a.agent!, test: { command: 'npm test', passed: false, timedOut: false, output: '' } } }] }))).toEqual({ ok: false, reasons: [{ code: 'test', tasks: ['a'] }] })
  })

  it('別の会社のレビューが、できなかったら、止める', () => {
    const a = task('a')
    expect(codes(passing({ board: [{ ...a, agent: { ...a.agent!, reviewSkipped: true } }] }))).toEqual(['cross_review'])
  })

  it('動かして確かめるが、できなかった・通らなかったら、止める。通ったものは、よい', () => {
    expect(codes(passing({ board: [task('a', { playCheck: { status: 'skipped', reason: 'play_unsupported' } })] }))).toEqual(['play_check'])
    expect(codes(passing({ board: [task('a', { playCheck: { status: 'checked', results: [{ met: true, evidence: '' }, { met: false, evidence: '' }] } })] }))).toEqual(['play_check'])
    expect(codes(passing({ board: [task('a', { playCheck: { status: 'checked', results: [{ met: true, evidence: '' }] } })] }))).toEqual([])
  })

  it('仕上げ（全部を合わせた結果の確認）が通っていなければ、止める', () => {
    const base = { fixes: [], conflicts: 0, rounds: 0, merged: true }
    expect(codes(passing({ finishing: { ...base, status: 'failed', problem: 'conflict' } }))).toEqual(['finishing'])
    expect(codes(passing({ finishing: { ...base, status: 'done', verdicts: [{ criterion: 'x', met: false, evidence: '' }] } }))).toEqual(['finishing'])
    expect(codes(passing({ finishing: { ...base, status: 'done', test: { command: 'npm test', passed: false, timedOut: false, output: '' } } }))).toEqual(['finishing'])
    expect(codes(passing({ finishing: { ...base, status: 'done', verdicts: [{ criterion: 'x', met: true, evidence: '' }] } }))).toEqual([])
  })

  it('並列では、マネージャーの確認をしていない作業があれば、止める（「マネージャーに任せる」をしたものは、よい）', () => {
    expect(autoIntegrateCheck(passing({ direct: true, board: [task('a', { verdicts: undefined }), task('b')] }))).toEqual({ ok: false, reasons: [{ code: 'not_checked', tasks: ['a'] }] })
    expect(codes(passing({ direct: true }))).toEqual([])
  })

  it('作業者が設定のファイルを変えた・大きいファイルを git に入れなかったら、止める。ファイルも返す', () => {
    const a = task('a')
    expect(autoIntegrateCheck(passing({ board: [{ ...a, agent: { ...a.agent!, files: ['src/a.ts', '.claude/settings.json', 'AGENTS.md'] } }] }))).toEqual({
      ok: false,
      reasons: [{ code: 'config_files', files: ['.claude/settings.json', 'AGENTS.md'] }],
    })
    expect(autoIntegrateCheck(passing({ board: [{ ...a, agent: { ...a.agent!, large: [{ path: 'assets/big.bin', size: 200_000_000 }] } }] }))).toEqual({
      ok: false,
      reasons: [{ code: 'large_files', files: ['assets/big.bin'] }],
    })
  })

  it('作業者にまだ渡していない話しかけがあれば、止める', () => {
    expect(codes(passing({ board: [task('a', { unheard: ['ここも直して'] })] }))).toEqual(['held_messages'])
  })

  it('満たしていない条件は、全部、決まった順で返す', () => {
    const a = task('a')
    const run = passing({ status: 'stopped', board: [{ ...a, forced: true, agent: { ...a.agent!, reviewSkipped: true, files: ['.mcp.json'] } }] })
    expect(codes(run)).toEqual(['not_completed', 'not_passed', 'cross_review', 'config_files'])
  })

  it('取り込むときに Rust の側が止めた理由（作業中の変更・ぶつかり・そのほか）', () => {
    expect(integrateStop('dirty', ['README.md'])).toEqual({ code: 'dirty', files: ['README.md'] })
    expect(integrateStop('conflict', ['src/a.ts'], 'b')).toEqual({ code: 'conflict', tasks: ['b'], files: ['src/a.ts'] })
    expect(integrateStop('boom', [])).toEqual({ code: 'error' })
  })
})

describe('自動で取り込む対象と、設定', () => {
  it('マネージャー型・並列で、エージェントの作業があるものだけ。「効果を測る」・比較検証は、対象にしない', () => {
    expect(autoIntegrable(passing())).toBe(true)
    expect(autoIntegrable(passing({ direct: true }))).toBe(true)
    expect(autoIntegrable(passing({ mode: 'parallel' }))).toBe(false)
    expect(autoIntegrable(passing({ board: [task('a', { agent: undefined })] }))).toBe(false)
    expect(autoIntegrable(passing({ compare: { id: 'c', arm: 'B' } }))).toBe(false)
    expect(autoIntegrable(passing({ bench: { plan: 'fixed', solo: true } }))).toBe(false)
  })

  it('既定はオン。会話の設定が、全体の設定より勝つ', () => {
    expect(autoIntegrateOn({}, {})).toBe(true)
    expect(autoIntegrateOn({}, { autoIntegrate: false })).toBe(false)
    expect(autoIntegrateOn({ autoIntegrate: true }, { autoIntegrate: false })).toBe(true)
    expect(autoIntegrateOn({ autoIntegrate: false }, {})).toBe(false)
  })

  it('知らせ：自動で取り込んだもの・止めたもの（新しいものから）。閉じたもの・動いている実行・人が決めたものは出さない', () => {
    const conv = (id: string, runs: RunRecord[]): Conversation => ({ id, title: id, runs }) as unknown as Conversation
    const merged = passing({ id: 'm', integration: { status: 'merged', auto: { before: 'b', after: 'c', at: 50 } } })
    const stopped = passing({ id: 's', endedAt: 40, integration: { status: 'pending', autoStop: [{ code: 'test' }] } })
    const closed = passing({ id: 'x', integration: { status: 'merged', auto: { before: 'b', after: 'c', at: 60 }, noticed: true } })
    const manual = passing({ id: 'h', integration: { status: 'merged' } })
    const kept = passing({ id: 'k', integration: { status: 'kept', autoStop: [{ code: 'test' }] } })
    const running = passing({ id: 'r', status: 'running', integration: { status: 'pending', autoStop: [{ code: 'test' }] } })
    expect(autoNotices([conv('c1', [stopped, closed, manual]), conv('c2', [merged, kept, running])]).map((n) => `${n.conv.id}/${n.run.id}`)).toEqual(['c2/m', 'c1/s'])
  })
})

// ---- コアの流れ（疑似エージェント） ----

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const sys = (req: ChatRequest): string => req.messages[0].content
const PLAN = JSON.stringify({
  tasks: ['a', 'b'].map((id, i) => ({ id, seat: '実装係', instruction: `${id} を実装する`, doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: i === 0 ? [] : ['a'] })),
})

/** マネージャー（計画・確認・最終報告）と、レビュー係の返事（全部、合格） */
const manager = (): MockProvider =>
  createMockProvider({
    delayMs: 1,
    respond: (req) => ({
      text: sys(req).includes('タスクに分け') ? PLAN : sys(req).includes('"findings"') ? '{"findings":[],"summary":"問題ありません"}' : sys(req).includes('"criteria"') ? '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}' : '最終報告です',
      costUsd: 0.001,
    }),
  })

interface Rig {
  core: Core
  dev: DevAgents
  conv(): Conversation
  run(): RunRecord
}

async function rig(options: { settings?: Record<string, unknown>; agents?: DevAgentsOptions; stored?: Conversation[] } = {}): Promise<Rig> {
  const mock = manager()
  const dev = devAgents({ delayMs: 1, registered: ['codex'], ...options.agents })
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage({ conversations: options.stored, settings: options.settings }),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: dev.platform,
      workspace: dev.workspace,
    },
    () => undefined,
  )
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  await until(() => core.getState().models.agent?.status === 'ready', 'agent list')
  return { core, dev, conv, run: () => conv().runs[conv().runs.length - 1] }
}

/** マネージャー（モック）＋実装係（エージェント）＋レビュー係（モック）の会話にして、作業場所を選び、計画を承認する */
async function runOnce(r: Rig, beforeApprove?: (convId: string) => void): Promise<string> {
  const convId = r.conv().id
  r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { name: 'マネージャー', providerId: 'mock', modelId: 'mock/model' } })
  r.core.handle({ type: 'seat_add', convId })
  r.core.handle({ type: 'seat_add', convId })
  const [m, worker, reviewer] = r.conv().seats
  r.core.handle({ type: 'seat_update', convId, seatId: worker.id, patch: { name: '実装係', providerId: 'agent', modelId: 'codex' } })
  r.core.handle({ type: 'seat_update', convId, seatId: reviewer.id, patch: { name: 'レビュー係', providerId: 'mock', modelId: 'mock/model' } })
  r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true, managerSeatId: m.id, reviewerSeatId: reviewer.id } })
  r.dev.setWorkspace(convId, { path: '/repo', git: true })
  r.core.handle({ type: 'workspace_sync', convId })
  await until(() => !!r.conv().workspace, 'workspace')
  await tick(5)
  r.core.handle({ type: 'send', convId, text: '検索の機能を足して' })
  await until(() => r.run()?.status === 'awaiting_approval', 'plan')
  beforeApprove?.(convId)
  r.core.handle({ type: 'plan_approve', convId })
  await until(() => r.run().status === 'completed', 'run')
  return convId
}

describe('コアの流れ：合格したら、自動で取り込む', () => {
  it('合格 → 人が押さなくても取り込む（送る・PR にするは、しない）→ 知らせに出る → 「取り消す」で、取り込みの分だけを戻す', async () => {
    const r = await rig()
    const convId = await runOnce(r)
    await until(() => r.run().integration?.status === 'merged', 'auto merged')
    const runId = r.run().id
    expect(r.dev.integrations).toEqual([{ runId, taskIds: ['t1', 't2'] }])
    expect(r.run().integration).toMatchObject({ status: 'merged', auto: { before: 'b'.repeat(40), after: 'c'.repeat(40) } })
    expect(r.run().integration?.autoStop).toBeUndefined()
    expect(r.run().pr).toBeUndefined()
    // 二重には取り込まない
    await tick(20)
    expect(r.dev.integrations).toHaveLength(1)
    expect(autoNotices(r.core.getState().conversations).map((n) => n.run.id)).toEqual([runId])
    // 知らせを閉じても、カードには残る
    r.core.handle({ type: 'auto_notice_close', convId, runId })
    expect(autoNotices(r.core.getState().conversations)).toEqual([])
    expect(r.run().integration?.auto).toBeTruthy()
    // 取り消す：取り込みの範囲（前と後のコミット）を渡す
    r.core.handle({ type: 'agent_undo_integrate', convId, runId })
    await until(() => r.run().integration?.status === 'reverted', 'reverted')
    expect(r.dev.reverts).toEqual([{ runId, before: 'b'.repeat(40), after: 'c'.repeat(40) }])
    expect(r.run().integration?.reverted?.commit).toBe('d'.repeat(40))
    // 取り消したものは、もう一度は取り消さない
    r.core.handle({ type: 'agent_undo_integrate', convId, runId })
    await tick(20)
    expect(r.dev.reverts).toHaveLength(1)
  })

  it('取り消せなかったとき（あとの変更とぶつかる）は、何も変えずに、取り込んだ形のまま理由を出す', async () => {
    const r = await rig({ agents: { revert: () => ({ ok: false, reason: 'conflict', files: ['src/t1.ts'] }) } })
    const convId = await runOnce(r)
    await until(() => r.run().integration?.status === 'merged', 'auto merged')
    r.core.handle({ type: 'agent_undo_integrate', convId, runId: r.run().id })
    await until(() => !!r.run().integration?.undoProblem, 'undo problem')
    expect(r.run().integration).toMatchObject({ status: 'merged', undoProblem: { reason: 'conflict', files: ['src/t1.ts'] } })
  })

  it('条件を満たさない（作業者が設定のファイルを変えた）ときは、取り込まずに止めて、理由を、カードと知らせに出す', async () => {
    const r = await rig({
      agents: { respond: (job) => ({ text: `${job.taskId} を終えました。`, files: { [`src/${job.taskId}.ts`]: 'x', '.claude/settings.json': '{}' }, costUsd: 0.01, testPassed: true }) },
    })
    await runOnce(r)
    await until(() => !!r.run().integration?.autoStop, 'auto stop')
    expect(r.dev.integrations).toEqual([])
    expect(r.run().integration).toMatchObject({ status: 'pending', autoStop: [{ code: 'config_files', files: ['.claude/settings.json'] }] })
    expect(autoNotices(r.core.getState().conversations).map((n) => n.run.id)).toEqual([r.run().id])
    // 人が押せば、いつもどおり取り込める（取り消しの範囲は、控えない）
    r.core.handle({ type: 'agent_integrate', convId: r.conv().id, runId: r.run().id })
    await until(() => r.run().integration?.status === 'merged', 'merged')
    expect(r.run().integration?.auto).toBeUndefined()
  })

  it('作業場所に人の未コミットの変更があると、取り込まずに止めて、理由とファイルを出す', async () => {
    const r = await rig({ agents: { integrate: () => ({ ok: false, reason: 'dirty', files: ['README.md'] }) } })
    await runOnce(r)
    await until(() => !!r.run().integration?.autoStop, 'auto stop')
    expect(r.dev.integrations).toHaveLength(1)
    expect(r.run().integration).toMatchObject({ status: 'pending', problem: { reason: 'dirty', files: ['README.md'] }, autoStop: [{ code: 'dirty', files: ['README.md'] }] })
  })

  it('ぶつかったときも、取り込まずに止める', async () => {
    const r = await rig({ agents: { integrate: () => ({ ok: false, reason: 'conflict', files: ['src/t2.ts'], task: 't2' }) } })
    await runOnce(r)
    await until(() => !!r.run().integration?.autoStop, 'auto stop')
    expect(r.run().integration).toMatchObject({ status: 'pending', autoStop: [{ code: 'conflict', tasks: ['b'], files: ['src/t2.ts'] }] })
  })

  it('設定で切ると、自動では取り込まない（理由も出さない）。会話ごとに切り替えられる', async () => {
    const off = await rig({ settings: { autoIntegrate: false } })
    await runOnce(off)
    await tick(30)
    expect(off.dev.integrations).toEqual([])
    expect(off.run().integration).toEqual({ status: 'pending' })

    // 全体は切ってあっても、この会話でオンにすれば、取り込む
    const convOn = await rig({ settings: { autoIntegrate: false } })
    convOn.core.handle({ type: 'auto_integrate_use', convId: convOn.conv().id, on: true })
    expect(convOn.conv().autoIntegrate).toBe(true)
    await runOnce(convOn)
    await until(() => convOn.run().integration?.status === 'merged', 'conversation on')

    // 全体はオンでも、この会話で切れば、取り込まない。設定と同じに戻すと、会話の値は消える
    const convOff = await rig()
    convOff.core.handle({ type: 'auto_integrate_use', convId: convOff.conv().id, on: false })
    expect(convOff.conv().autoIntegrate).toBe(false)
    await runOnce(convOff)
    await tick(30)
    expect(convOff.dev.integrations).toEqual([])
    convOff.core.handle({ type: 'auto_integrate_use', convId: convOff.conv().id, on: true })
    expect(convOff.conv().autoIntegrate).toBeUndefined()
  })

  it('会話の設定は、実行の途中（計画の承認待ち）でも変えられる。終わったときの値で決める', async () => {
    const r = await rig()
    await runOnce(r, (convId) => r.core.handle({ type: 'auto_integrate_use', convId, on: false }))
    await tick(30)
    expect(r.conv().autoIntegrate).toBe(false)
    expect(r.dev.integrations).toEqual([])
    expect(r.run().integration).toEqual({ status: 'pending' })
  })

  it('人が止めた実行は、自動では取り込まない。止めた理由の知らせも出さない（人が自分で決める）', async () => {
    const r = await rig({ agents: { delayMs: 300 } })
    const convId = r.conv().id
    r.core.handle({ type: 'seat_update', convId, seatId: r.conv().seats[0].id, patch: { name: 'マネージャー', providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'seat_add', convId })
    r.core.handle({ type: 'seat_add', convId })
    const [m, worker, reviewer] = r.conv().seats
    r.core.handle({ type: 'seat_update', convId, seatId: worker.id, patch: { name: '実装係', providerId: 'agent', modelId: 'codex' } })
    r.core.handle({ type: 'seat_update', convId, seatId: reviewer.id, patch: { name: 'レビュー係', providerId: 'mock', modelId: 'mock/model' } })
    r.core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true, managerSeatId: m.id, reviewerSeatId: reviewer.id } })
    r.dev.setWorkspace(convId, { path: '/repo', git: true })
    r.core.handle({ type: 'workspace_sync', convId })
    await until(() => !!r.conv().workspace, 'workspace')
    await tick(5)
    r.core.handle({ type: 'send', convId, text: '検索の機能を足して' })
    await until(() => r.run()?.status === 'awaiting_approval', 'plan')
    r.core.handle({ type: 'plan_approve', convId })
    await until(() => !!r.run().board?.some((s) => s.status === 'working'), 'agent working')
    r.core.handle({ type: 'stop', convId })
    await until(() => r.run().status === 'stopped', 'stopped')
    await tick(400)
    expect(r.dev.integrations).toEqual([])
    expect(r.run().integration?.autoStop).toBeUndefined()
    expect(autoNotices(r.core.getState().conversations)).toEqual([])
  })

  it('読み込んだ古い実行は、自動では取り込まない（実行が終わったときだけ）', async () => {
    const first = await rig({ settings: { autoIntegrate: false } })
    await runOnce(first)
    expect(first.run().integration).toEqual({ status: 'pending' })
    const again = await rig({ stored: [first.conv()] })
    await tick(30)
    expect(again.run().integration).toEqual({ status: 'pending' })
    expect(again.dev.integrations).toEqual([])
  })
})
