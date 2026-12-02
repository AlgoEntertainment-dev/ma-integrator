import { describe, expect, it } from 'vitest'
import { parseBenchConfig, type BenchConfig } from './config'
import { admit, chargedUsd, estimateRunUsd, isFinished, matrix, median, pending, project, runKey, spentUsd } from './matrix'
import type { RunResult } from './result'

const COMMIT = 'b'.repeat(40)

const config = (over: Record<string, unknown> = {}): BenchConfig =>
  parseBenchConfig({
    version: 1,
    repeats: 2,
    cost: { perRunUsd: 1, totalUsd: 5 },
    arms: [
      { id: 'A', label: 'エージェントだけ', plan: 'fixed', solo: true, writer: 'claude' },
      { id: 'B', label: '書いて、レビュー', plan: 'fixed', solo: false, writer: 'claude', reviewer: { provider: 'openai', model: 'm' } },
      { id: 'E', label: 'Codex だけ', plan: 'fixed', solo: true, writer: 'codex' },
    ],
    tasks: ['t1', 't2'].map((id) => ({ id, repo: 'repo', baseCommit: COMMIT, instruction: '直して', grading: { testsDir: 'g', command: 'npm test' } })),
    ...over,
  })

/** 結果の見本（数えるのに要る項目だけ） */
const result = (taskId: string, armId: string, repeat: number, over: Partial<RunResult> = {}): RunResult =>
  ({ version: 1, key: runKey(taskId, armId, repeat), taskId, armId, repeat, harnessError: false, costUsd: 0.5, reportedCostUsd: null, durationMs: 60_000, ...over }) as RunResult

describe('実行の一覧', () => {
  it('課題ごとに、1回目を全部の組み合わせで、次に2回目を…の順に並べる（組み合わせを、交互に動かす）', () => {
    expect(matrix(config()).map((s) => s.key)).toEqual([
      't1__A__1',
      't1__B__1',
      't1__E__1',
      't1__A__2',
      't1__B__2',
      't1__E__2',
      't2__A__1',
      't2__B__1',
      't2__E__1',
      't2__A__2',
      't2__B__2',
      't2__E__2',
    ])
    // 既定は、3回ずつ
    expect(matrix(config({ repeats: undefined }))).toHaveLength(2 * 3 * 3)
  })

  it('試験運転：最初の課題だけを、どの組み合わせも1回ずつ。課題の数は、増やせる', () => {
    expect(matrix(config(), { trial: true }).map((s) => s.key)).toEqual(['t1__A__1', 't1__B__1', 't1__E__1'])
    expect(matrix(config(), { trial: true, trialTasks: 2 }).map((s) => s.key)).toEqual(['t1__A__1', 't1__B__1', 't1__E__1', 't2__A__1', 't2__B__1', 't2__E__1'])
    expect(matrix(config(), { onlyArms: ['E'], onlyTasks: ['t2'] }).map((s) => s.key)).toEqual(['t2__E__1', 't2__E__2'])
  })

  it('途中からやり直す：済んだ実行は、飛ばす。「動かせなかった」実行は、済んだことにしない', () => {
    const specs = matrix(config())
    const results = [result('t1', 'A', 1), result('t1', 'B', 1, { harnessError: true }), result('t1', 'E', 1, { status: 'failed', passed: false })]
    expect(isFinished(undefined)).toBe(false)
    expect(pending(specs, results).map((s) => s.key).slice(0, 3)).toEqual(['t1__B__1', 't1__A__2', 't1__B__2'])
    expect(pending(specs, results)).toHaveLength(10)
    // やり直しの指定があれば、全部
    expect(pending(specs, results, true)).toHaveLength(12)
  })
})

describe('費用の上限', () => {
  it('使った額：トークン数×単価。分からなければ、ツールが知らせた額。それも無ければ、1回の上限（多めに数える）', () => {
    expect(chargedUsd(result('t1', 'A', 1, { costUsd: 0.25 }), 1)).toBe(0.25)
    expect(chargedUsd(result('t1', 'A', 1, { costUsd: null, reportedCostUsd: 0.4 }), 1)).toBe(0.4)
    expect(chargedUsd(result('t1', 'A', 1, { costUsd: null }), 1)).toBe(1)
    // 動かせなかった実行は、費用がかかっていない
    expect(chargedUsd(result('t1', 'A', 1, { costUsd: null, harnessError: true }), 1)).toBe(0)
    expect(spentUsd([result('t1', 'A', 1), result('t1', 'B', 1, { costUsd: null })], 1)).toBe(1.5)
  })

  it('次の1回の見込み：同じ組み合わせの平均 → 全部の平均 → 1回の上限。どれも、1回の上限は超えない', () => {
    expect(estimateRunUsd('A', [], 1)).toBe(1)
    const results = [result('t1', 'A', 1, { costUsd: 0.2 }), result('t1', 'A', 2, { costUsd: 0.4 }), result('t1', 'B', 1, { costUsd: 0.9 })]
    expect(estimateRunUsd('A', results, 1)).toBeCloseTo(0.3)
    expect(estimateRunUsd('E', results, 1)).toBeCloseTo(0.5)
    expect(estimateRunUsd('B', [result('t1', 'B', 1, { costUsd: 3 })], 1)).toBe(1)
    expect(estimateRunUsd('A', [result('t1', 'A', 1, { harnessError: true, costUsd: null })], 1)).toBe(1)
  })

  it('始める前に、ここまでの合計＋次の1回の見込みが、全体の上限を超えるなら、始めない', () => {
    const cfg = config()
    const [spec] = matrix(cfg)
    expect(admit(spec, [], cfg.cost)).toEqual({ ok: true, spentUsd: 0, estimateUsd: 1 })
    // 5ドルの上限に、4.5ドル使ったあと：次の見込み 0.5ドルは、ちょうど収まる
    const nine = Array.from({ length: 9 }, (_, i) => result('t1', 'A', i + 1, { costUsd: 0.5 }))
    expect(admit(spec, nine, cfg.cost).ok).toBe(true)
    const over = admit(spec, [...nine, result('t2', 'A', 1, { costUsd: 0.5 })], cfg.cost)
    expect(over).toMatchObject({ ok: false, reason: 'total_cap', spentUsd: 5 })
    // 最初の1回でも、1回の上限が、全体の残りより大きければ、始めない
    expect(admit(spec, [result('t1', 'B', 1, { costUsd: null })], { perRunUsd: 3, totalUsd: 5 }).ok).toBe(false)
  })
})

describe('試験運転からの見込み', () => {
  it('組み合わせごとの、1回の費用と時間の平均から、全部（課題×回数）の費用と時間を出す', () => {
    const cfg = config()
    const p = project(cfg, [result('t1', 'A', 1, { costUsd: 0.2, durationMs: 30_000 }), result('t1', 'B', 1, { costUsd: 0.6, durationMs: 90_000 }), result('t1', 'E', 1, { costUsd: 0.1, durationMs: 60_000 })])
    expect(p.arms.map((a) => [a.armId, a.samples, a.perRunUsd, a.runs, a.totalUsd, a.totalMs])).toEqual([
      ['A', 1, 0.2, 4, 0.8, 120_000],
      ['B', 1, 0.6, 4, 2.4, 360_000],
      ['E', 1, 0.1, 4, 0.4, 240_000],
    ])
    expect(p.runs).toBe(12)
    expect(p.totalUsd).toBeCloseTo(3.6)
    expect(p.totalMs).toBe(720_000)
    expect(p.withinTotalCap).toBe(true)
    expect(project(config({ cost: { perRunUsd: 1, totalUsd: 3 } }), [result('t1', 'A', 1, { costUsd: 0.5 }), result('t1', 'B', 1, { costUsd: 0.5 }), result('t1', 'E', 1, { costUsd: 0.5 })]).withinTotalCap).toBe(false)
    // まだ動かしていない組み合わせがあれば、合計は出さない
    const partial = project(cfg, [result('t1', 'A', 1)])
    expect([partial.totalUsd, partial.withinTotalCap, partial.arms[1].perRunUsd]).toEqual([null, null, null])
  })

  it('中央値', () => {
    expect([median([]), median([3]), median([3, 1, 2]), median([4, 1, 3, 2])]).toEqual([0, 3, 2, 2.5])
  })
})
