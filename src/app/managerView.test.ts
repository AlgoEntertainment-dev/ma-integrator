import { describe, expect, it } from 'vitest'
import { DEFAULT_MODE, seatCard, type Entry, type ModeConfig, type Plan, type Seat, type TaskState } from '../engine'
import { criteriaRows, imageEstimates, needRows, nowDoing, partOf, phaseOf, planGraph, rejectionsOf, runSummary, timelineOf } from './managerView'
import type { RunRecord } from './types'

// マネージャー型の画面のための計算：段階、いま動いている席、時系列、計画の図、まとめ。

const seats: Seat[] = [
  { id: 'm', name: '指揮の席', providerId: 'mock', modelId: 'x' },
  { id: 'a', name: '調査係', providerId: 'mock', modelId: 'x' },
  { id: 'b', name: '執筆係', providerId: 'mock', modelId: 'x' },
  { id: 'r', name: 'レビュー係', providerId: 'mock', modelId: 'x' },
]
const mode: ModeConfig = { ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm', reviewerSeatId: 'r' }
const task = (id: string, seatId: string, dependsOn: string[] = []): Plan['tasks'][number] => ({ id, seatId, instruction: `${id} をする`, doneCriteria: '- 条件A\n- 条件B\n- 条件C', dependsOn })
const plan: Plan = { tasks: [task('t1', 'a'), task('t2', 'b'), task('t3', 'b', ['t1', 't2']), task('t4', 'a', ['t3'])] }
const state = (taskId: string, status: TaskState['status'], over: Partial<TaskState> = {}): TaskState => ({ taskId, status, attempts: 1, rejects: 0, ...over })
const run = (over: Partial<RunRecord> = {}): RunRecord => ({ id: 'r1', mode: 'manager', status: 'running', startedAt: 0, plannedCalls: { min: 1, max: 1 }, ...over })
let n = 0
const entry = (over: Partial<Entry>): Entry => ({ id: `e${++n}`, runId: 'r1', seatId: 'm', speakerName: '指揮の席', kind: 'message', status: 'done', content: '', createdAt: n, ...over })
const PASS = JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: 'ある' })), issues: [], summary: 'よい' })
const FAIL = JSON.stringify({ criteria: [{ index: 1, met: true, evidence: 'ある' }, { index: 2, met: false, evidence: '条件Bが無い' }, { index: 3, met: true, evidence: 'ある' }], issues: [{ severity: 'minor', note: '少し長い' }], summary: '直して' })

describe('いまの段階', () => {
  it('計画 → 承認 → 作業と確認 → 最終報告 → 完了', () => {
    expect(phaseOf(run(), [])).toEqual({ phase: 'plan', halted: false })
    expect(phaseOf(run({ status: 'awaiting_approval', plan }), [])).toEqual({ phase: 'approve', halted: false })
    const working = run({ plan, board: [state('t1', 'working'), state('t2', 'waiting')] })
    expect(phaseOf(working, [])).toEqual({ phase: 'work', halted: false })
    const allDone = run({ plan, board: [state('t1', 'done'), state('t2', 'aborted')] })
    expect(phaseOf(allDone, [])).toEqual({ phase: 'report', halted: false })
    expect(phaseOf(working, [entry({ kind: 'report', status: 'streaming' })])).toEqual({ phase: 'report', halted: false })
    expect(phaseOf(run({ status: 'completed', plan, board: [] }), [])).toEqual({ phase: 'done', halted: false })
  })

  it('止まった・失敗した実行は、止まったところの段階のまま', () => {
    expect(phaseOf(run({ status: 'failed' }), [])).toEqual({ phase: 'plan', halted: true })
    expect(phaseOf(run({ status: 'stopped', plan, board: [state('t1', 'aborted')] }), [])).toEqual({ phase: 'work', halted: true })
    expect(phaseOf(run({ status: 'budget_exceeded', plan, board: [state('t1', 'done')] }), [])).toEqual({ phase: 'work', halted: true })
  })
})

describe('だれが、何をしているか', () => {
  it('席の役回り：指揮・作業・レビュー', () => {
    expect(['m', 'a', 'b', 'r', 'zz', null].map((id) => partOf(mode, seats, id))).toEqual(['lead', 'work', 'work', 'review', undefined, undefined])
  })

  it('生成中の発言から、いま動いている席を出す（エージェントが、いまやっていることも）', () => {
    const entries = [
      entry({ kind: 'plan', status: 'done' }),
      entry({ seatId: 'a', speakerName: '調査係', kind: 'task', taskId: 't1', status: 'streaming' }),
      entry({ kind: 'review', taskId: 't2', stepId: 'review-t2-1', status: 'streaming' }),
      entry({ seatId: 'r', speakerName: 'レビュー係', kind: 'review', taskId: 't2', stepId: 'xreview-t2-1', status: 'streaming' }),
    ]
    const doing = nowDoing(run({ plan, board: [state('t1', 'working', { activity: 'src/a.ts を書いている' })] }), entries, mode, seats)
    expect(doing).toEqual([
      { seatName: '調査係', part: 'work', what: 'task', taskId: 't1', activity: 'src/a.ts を書いている' },
      { seatName: '指揮の席', part: 'lead', what: 'review', taskId: 't2', activity: undefined },
      { seatName: 'レビュー係', part: 'review', what: 'xreview', taskId: 't2', activity: undefined },
    ])
    // 動いていない実行では、出さない
    expect(nowDoing(run({ status: 'awaiting_approval' }), entries, mode, seats)).toEqual([])
  })

  it('時系列の記録：確認は、合格・差し戻し・読み取れず、を出す', () => {
    const entries = [
      entry({ kind: 'plan' }),
      entry({ seatId: 'a', speakerName: '調査係', kind: 'task', taskId: 't1', attempt: 1 }),
      entry({ kind: 'review', taskId: 't1', stepId: 'review-t1-1', attempt: 1, content: FAIL }),
      entry({ seatId: 'a', speakerName: '調査係', kind: 'task', taskId: 't1', attempt: 2 }),
      entry({ kind: 'review', taskId: 't1', stepId: 'review-t1-2', attempt: 2, content: PASS }),
      entry({ kind: 'review', taskId: 't2', stepId: 'review-t2-1', content: 'たぶん大丈夫' }),
      entry({ seatId: 'b', speakerName: '執筆係', kind: 'task', taskId: 't2', status: 'error' }),
      entry({ kind: 'report', status: 'streaming' }),
    ]
    const timeline = timelineOf(entries, plan, mode, seats)
    expect(timeline.map((i) => [i.what, i.taskId, i.state])).toEqual([
      ['plan', undefined, 'ok'],
      ['task', 't1', 'ok'],
      ['review', 't1', 'reject'],
      ['task', 't1', 'ok'],
      ['review', 't1', 'pass'],
      ['review', 't2', 'unreadable'],
      ['task', 't2', 'error'],
      ['report', undefined, 'running'],
    ])
    expect(timeline[3].attempt).toBe(2)
    // 厳しさで、判定が変わる（小さな問題だけの確認は、厳しめなら差し戻し）
    const minorOnly = entry({ kind: 'review', taskId: 't1', content: JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: 'ある' })), issues: [{ severity: 'minor', note: 'x' }], summary: '' }) })
    expect(timelineOf([minorOnly], plan, mode, seats)[0].state).toBe('pass')
    expect(timelineOf([minorOnly], plan, { ...mode, strictness: 'strict' }, seats)[0].state).toBe('reject')
  })

  it('差し戻しの記録（吹き出しに出す）：満たしていない条件と、問題。レビュー係の発言は、入れない', () => {
    const entries = [
      entry({ kind: 'review', taskId: 't1', stepId: 'review-t1-1', attempt: 1, content: FAIL }),
      entry({ seatId: 'r', speakerName: 'レビュー係', kind: 'review', taskId: 't1', stepId: 'xreview-t1-1', content: FAIL }),
      entry({ kind: 'review', taskId: 't1', stepId: 'review-t1-2', attempt: 2, content: PASS }),
      entry({ kind: 'review', taskId: 't2', stepId: 'review-t2-1', content: FAIL }),
    ]
    const rejections = rejectionsOf(plan.tasks[0], entries, mode)
    expect(rejections).toHaveLength(1)
    expect(rejections[0]).toMatchObject({ attempt: 1, seatName: '指揮の席' })
    expect(rejections[0].text).toContain('- 条件2「条件B」：条件Bが無い')
    expect(rejections[0].text).toContain('- （軽い）少し長い')
  })

  it('条件ごとの表示：確認の前は、判定なし。確認のあとは、✓・✗ と根拠', () => {
    expect(criteriaRows(plan.tasks[0], state('t1', 'working'))).toEqual([{ text: '条件A' }, { text: '条件B' }, { text: '条件C' }])
    const rows = criteriaRows(plan.tasks[0], state('t1', 'rejected', { verdicts: [{ met: true, evidence: 'ある' }, { met: false, evidence: '無い' }] }))
    expect(rows).toEqual([{ text: '条件A', verdict: { met: true, evidence: 'ある' } }, { text: '条件B', verdict: { met: false, evidence: '無い' } }, { text: '条件C' }])
  })
})

describe('計画の図', () => {
  it('先に終わる作業が左。同じ列の作業は、上から順に', () => {
    const graph = planGraph(plan)
    expect(graph.nodes).toEqual([
      { id: 't1', col: 0, row: 0 },
      { id: 't2', col: 0, row: 1 },
      { id: 't3', col: 1, row: 0 },
      { id: 't4', col: 2, row: 0 },
    ])
    expect(graph.edges).toEqual([
      { from: 't1', to: 't3' },
      { from: 't2', to: 't3' },
      { from: 't3', to: 't4' },
    ])
    expect([graph.cols, graph.rows]).toEqual([3, 2])
  })

  it('1つだけの計画・無い作業への線・回っている計画でも、止まらない', () => {
    expect(planGraph({ tasks: [task('t1', 'a')] })).toEqual({ nodes: [{ id: 't1', col: 0, row: 0 }], edges: [], cols: 1, rows: 1 })
    expect(planGraph({ tasks: [task('t1', 'a', ['zz'])] }).edges).toEqual([])
    const cyclic = planGraph({ tasks: [task('t1', 'a', ['t2']), task('t2', 'a', ['t1'])] })
    expect(cyclic.nodes).toHaveLength(2)
    expect(planGraph({ tasks: [] })).toEqual({ nodes: [], edges: [], cols: 1, rows: 0 })
  })
})

describe('まとめ（最終報告の頭に出す数）', () => {
  it('合格・不合格のまま採用・確認できずに採用・中止・差し戻しの回数・満たした条件の数', () => {
    const board = [
      state('t1', 'done', { rejects: 1, verdicts: [{ met: true, evidence: 'a' }, { met: true, evidence: 'b' }, { met: true, evidence: 'c' }] }),
      state('t2', 'done', { forced: true, rejects: 2, verdicts: [{ met: true, evidence: 'a' }, { met: false, evidence: '' }, { met: true, evidence: 'c' }] }),
      state('t3', 'done', { acceptedUnverified: true }),
      state('t4', 'aborted'),
    ]
    expect(runSummary(plan, board)).toEqual({ tasks: 4, passed: 1, forced: 1, acceptedUnverified: 1, aborted: 1, rejects: 3, criteriaMet: 5, criteriaTotal: 6 })
  })
})

describe('計画の承認：要る機能と、画像の見込み', () => {
  const cards = [
    seatCard({ id: 'a', name: '調査係', providerId: 'mock', modelId: 'x' }, { web: true }),
    seatCard({ id: 'b', name: '画像係', providerId: 'mock', modelId: 'x' }, { imageModel: 'gpt-image-1', imagePriceUsd: 0.04 }),
    seatCard({ id: 'c', name: '実装係', providerId: 'agent', modelId: 'codex' }),
    // アプリのキーで画像を作るエージェント（いまは無い。agy は名刺に画像を載せない）の形を、手で作る
    { ...seatCard({ id: 'd', name: '素材係', providerId: 'agent', modelId: 'antigravity' }), abilities: ['files', 'image'], image: { via: 'agent' as const, billing: 'key' as const, priceUsd: 0.16 } },
  ]
  const withNeeds = (id: string, seatId: string, needs: string[], images?: number): Plan['tasks'][number] => ({ ...task(id, seatId), needs, ...(images !== undefined ? { images } : {}) })

  it('作業ごとに、要る機能を ✓✗ で出す。✗ には、その機能を持っている、ほかの作業者を添える', () => {
    expect(needRows(withNeeds('t1', 'a', ['web', 'image']), cards)).toEqual([
      { need: 'web', ok: true, others: [] },
      { need: 'image', ok: false, others: ['画像係', '実装係', '素材係'] },
    ])
    expect(needRows(withNeeds('t1', 'a', ['mcp:slack']), cards)).toEqual([{ need: 'mcp:slack', ok: false, others: [] }])
    // 名刺の無い（前の版で作った）計画では、出さない
    expect(needRows(withNeeds('t1', 'a', ['web']), undefined)).toEqual([])
  })

  it('画像の見込み：アプリのキーは額、契約の枠は額なし、チャットの道具は1枚ごとの承認。画像の要らない作業と、作れない担当は数えない', () => {
    const p: Plan = {
      tasks: [withNeeds('t1', 'b', ['image'], 2), withNeeds('t2', 'c', ['image', 'files']), withNeeds('t3', 'd', ['image'], 3), withNeeds('t4', 'a', ['image']), withNeeds('t5', 'd', [], 5)],
      cards,
    }
    const est = imageEstimates(p)
    expect(est).toEqual([
      { taskId: 't1', count: 2, billing: 'approval', usd: 0.08, model: 'gpt-image-1' },
      { taskId: 't2', count: 1, billing: 'subscription' },
      { taskId: 't3', count: 3, billing: 'key', usd: expect.closeTo(0.48, 5) },
    ])
  })
})
