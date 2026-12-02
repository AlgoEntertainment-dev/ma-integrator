import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner } from './agents'
import { executePlan, managerSetup, type TaskState } from './manager'
import { createMockProvider } from './mock'
import type { Plan } from './plan'
import { applyModeChange, DEFAULT_MODE, validateRun } from './presets'
import { RunContext } from './runner'
import { canTransitionRun } from './runState'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatRequest, ModeConfig, ReviewerChoice, Seat } from './types'

// 0.4.0 の新しい「並列」：人が作業を分けて、作業ごとに席を選ぶ。マネージャーの確認・レビュー・最終報告は、しない。
// 終わった作業は、あとから「別の会社にレビューしてもらう」「マネージャーに任せる」ができる

const agentSeat = (id: string, name: string, kind: string): Seat => ({ id, name, providerId: 'agent', modelId: kind })
const a = agentSeat('a', '実装係', 'claude')
const b = agentSeat('b', '実装係2', 'codex')
const w = seat('w', '絵係')
const cfg = (over: Partial<ModeConfig> = {}): ModeConfig => ({ ...DEFAULT_MODE, roles: 'manager', parallel: true, direct: true, ...over })
const task = (id: string, seatId: string, dependsOn: string[] = []) => ({ id, seatId, instruction: `${id} を作る`, doneCriteria: '- 動く\n- テストが通る\n- 説明がある', dependsOn })
const choices: ReviewerChoice[] = [{ providerId: 'mock', modelId: 'gpt-x', vendor: 'openai' }]

const sys = (req: ChatRequest): string => req.messages[0].content
const PASS = JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: '差分で確かめた' })), issues: [], summary: 'ok' })
const FAIL = JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met: index !== 2, evidence: index === 2 ? 'テストが無い' : 'ok' })), issues: [], summary: 'ng' })

const run = async (plan: Plan, options: { seats?: Seat[]; board?: TaskState[]; followUp?: { taskId: string; kind: 'cross' | 'manager'; diff?: string }; reviews?: string[] } = {}) => {
  const fake = createFakeAgentRunner({ delayMs: 0 })
  const reviews = [...(options.reviews ?? [])]
  const api = createMockProvider({
    delayMs: 1,
    respond: (req) => {
      const s = sys(req)
      if (s.includes('レビュー担当')) return '{"findings":["テストが足りない"],"summary":"おおむね良い"}'
      if (s.includes('"criteria"')) return reviews.shift() ?? PASS
      return 'できました'
    },
  })
  const ctx = new RunContext({
    runId: 'r1',
    seats: options.seats ?? [a, b, w],
    transcript: [userEntry('作って')],
    resolveProvider: () => api,
    budgetUsd: 10,
    newId: idGen(),
    agents: fake,
    reviewers: choices,
  })
  const result = await executePlan(ctx, { plan, config: cfg(), request: '作って', direct: true, board: options.board, ...(options.followUp ? { followUp: options.followUp } : {}) })
  return { ...result, fake, api }
}

describe('新しい「並列」', () => {
  it('全部の席が作業者。マネージャーの席がエージェントでも、実行を止めない。マネージャー型でなくなれば、外れる', () => {
    expect(managerSetup(cfg(), [a, b])?.workers.map((s) => s.id)).toEqual(['a', 'b'])
    expect(managerSetup(cfg(), [a, w])?.manager.id).toBe('w')
    expect(validateRun(cfg(), [a, b])).toBeNull()
    expect(validateRun(cfg({ direct: false }), [a, b])).toBe('agent_cannot_manage')
    expect(applyModeChange(cfg(), { roles: 'pipeline' }).direct).toBeUndefined()
    expect(applyModeChange(cfg(), { debate: true }).direct).toBeUndefined()
    expect(applyModeChange(cfg(), { maxRejects: 1 }).direct).toBe(true)
  })

  it('作業は、確認もレビューも最終報告もなしに、そのまま完了になる（エージェントも、チャットも）。同時に進む', async () => {
    const r = await run({ tasks: [task('t1', 'a'), task('t2', 'b'), task('t3', 'w')] })
    expect(r.outcome).toBe('completed')
    expect(r.board.map((s) => s.status)).toEqual(['done', 'done', 'done'])
    // 呼んだのは、チャットの作業者の1回だけ（確認・レビュー・報告は無い）
    expect(r.api.requests).toHaveLength(1)
    expect(r.fake.jobs.map((j) => j.taskId).sort()).toEqual(['t1', 't2'])
    // 指示書に、マネージャーの下で働くことを書かない
    expect(r.fake.jobs[0].prompt).not.toContain('マネージャー')
    expect(r.finishing).toBeUndefined()
  })

  it('別の会社にレビューしてもらう：その作業だけを、作業者と違う会社のモデルが見直す。作業はしなおさず、完了のまま', async () => {
    const first = await run({ tasks: [task('t1', 'a'), task('t2', 'b')] })
    const board = first.board.map((s) => (s.taskId === 't1' ? { ...s, status: 'reviewing' as const } : s))
    expect(canTransitionRun('completed', 'running')).toBe(true)
    const r = await run({ tasks: [task('t1', 'a'), task('t2', 'b')] }, { board, followUp: { taskId: 't1', kind: 'cross', diff: 'diff --git a/x b/x\n+1\n' } })
    expect(r.outcome).toBe('completed')
    expect(r.fake.jobs).toHaveLength(0)
    const t1 = r.board.find((s) => s.taskId === 't1')!
    expect(t1.status).toBe('done')
    expect(t1.agent).toMatchObject({ reviewerName: 'gpt-x', findings: ['テストが足りない'] })
    expect(r.api.requests).toHaveLength(1)
    expect(String(r.api.requests[0].messages[1].content)).toContain('+1')
  })

  it('マネージャーに任せる：確認して、不合格なら、同じエージェントに差し戻す。合格したら、完了', async () => {
    const first = await run({ tasks: [task('t1', 'a')] }, { seats: [a, b] })
    const board = first.board.map((s) => ({ ...s, status: 'reviewing' as const }))
    const r = await run({ tasks: [task('t1', 'a')] }, { seats: [a, b], board, followUp: { taskId: 't1', kind: 'manager', diff: 'diff --git a/x b/x\n+1\n' }, reviews: [FAIL, PASS] })
    expect(r.outcome).toBe('completed')
    const t1 = r.board[0]
    expect(t1).toMatchObject({ status: 'done', rejects: 1 })
    // 差し戻しで、エージェントが1回作業した。確認役は、チャットの席が無いので、ほかの会社のモデル
    expect(r.fake.jobs).toHaveLength(1)
    const checks = r.api.requests.filter((q) => sys(q).includes('"criteria"'))
    expect(checks).toHaveLength(2)
    expect(checks[0].model).toBe('gpt-x')
    // 最終報告は、書かない
    expect(r.api.requests.some((q) => sys(q).includes('最終報告'))).toBe(false)
  })

  it('マネージャーにできるモデルが無ければ、作業を捨てずに、完了に戻して知らせる', async () => {
    const first = await run({ tasks: [task('t1', 'a')] }, { seats: [a] })
    const board = first.board.map((s) => ({ ...s, status: 'reviewing' as const }))
    const fake = createFakeAgentRunner({ delayMs: 0 })
    const api = createMockProvider({ delayMs: 1, respond: () => PASS })
    const ctx = new RunContext({ runId: 'r1', seats: [a], transcript: [userEntry('作って')], resolveProvider: () => api, budgetUsd: 10, newId: idGen(), agents: fake, reviewers: [] })
    const r = await executePlan(ctx, { plan: { tasks: [task('t1', 'a')] }, config: cfg(), request: '作って', direct: true, board, followUp: { taskId: 't1', kind: 'manager' } })
    expect(r.board[0]).toMatchObject({ status: 'done', error: 'no_manager' })
    expect(api.requests).toHaveLength(0)
  })
})
