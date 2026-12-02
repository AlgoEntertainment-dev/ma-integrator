import { sumTotals, type RunStatus } from '../engine'
import { t } from '../i18n'
import type { Comparison, Conversation, RunRecord } from './types'

// 「効果を測る」：同じ依頼を、A（エージェント1つだけ）と、B（マネージャー＋エージェント＋別の会社のレビュー）で実行して、結果を並べる。
// ここにあるのは、実行の記録から、並べる数字を出す計算と、Markdown への書き出しだけ（状態は持たない）。

export interface CompareMetrics {
  status: RunStatus
  /** 分かっている費用の合計（米ドル）と、費用が分からなかった呼び出しの数 */
  costUsd: number
  unpricedCalls: number
  calls: number
  /**
   * 始めから終わりまでの時間（ミリ秒）。ユーザーの操作（計画の承認など）を待っていた時間は、引く。
   * 終わった時刻の記録が無い実行（前の版で動かしたもの、途中で落ちたもの）は、呼び出しにかかった時間の合計
   */
  durationMs: number
  /** テストの結果：合格・不合格の作業の数と、テストを動かさなかった作業の数 */
  tests: { passed: number; failed: number; none: number }
  /** 差し戻した回数の合計 */
  rejects: number
  /** 差分の大きさ：変わったファイルの数、足した行、消した行 */
  files: number
  additions: number
  deletions: number
  /** 別の会社のレビューの指摘の数。レビューをしていなければ undefined */
  findings?: number
  /** 人の手間：判断で先へ進めた回数と、待っていた時間・人の差し戻し・人が直したぶつかり・人が頼んだやり直し */
  human: { approvals: number; waitedMs: number; rejects: number; conflicts: number; retries: number }
}

export interface CompareArm {
  arm: 'A' | 'B'
  run: RunRecord
  metrics: CompareMetrics
}

export function metricsOf(conv: Conversation, run: RunRecord): CompareMetrics {
  const entries = conv.entries.filter((e) => e.runId === run.id && e.seatId !== null)
  const totals = sumTotals(entries)
  // エージェントが担当した作業のうち、1回でも最後まで動いたもの
  const worked = (run.board ?? []).filter((s) => s.agent?.branch)
  const reviewed = worked.filter((s) => s.agent?.findings)
  return {
    status: run.status,
    costUsd: totals.costUsd,
    unpricedCalls: totals.unpricedCalls,
    calls: totals.calls,
    durationMs: run.endedAt !== undefined ? Math.max(0, run.endedAt - run.startedAt - (run.waitedMs ?? 0)) : entries.reduce((sum, e) => sum + (e.latencyMs ?? 0), 0),
    tests: {
      passed: worked.filter((s) => s.agent?.test?.passed === true).length,
      failed: worked.filter((s) => s.agent?.test && !s.agent.test.passed).length,
      none: worked.filter((s) => !s.agent?.test).length,
    },
    rejects: (run.board ?? []).reduce((sum, s) => sum + s.rejects, 0),
    files: new Set(worked.flatMap((s) => s.agent?.files ?? [])).size,
    additions: worked.reduce((sum, s) => sum + (s.agent?.additions ?? 0), 0),
    deletions: worked.reduce((sum, s) => sum + (s.agent?.deletions ?? 0), 0),
    ...(reviewed.length > 0 ? { findings: reviewed.reduce((sum, s) => sum + (s.agent?.findings?.length ?? 0), 0) } : {}),
    human: {
      approvals: run.effort?.approvals ?? 0,
      // いま待っているぶんも、入れる
      waitedMs: (run.waitedMs ?? 0) + (run.waitingSince !== undefined ? Math.max(0, Date.now() - run.waitingSince) : 0),
      rejects: (run.board ?? []).reduce((sum, s) => sum + (s.humanRejects ?? 0), 0),
      conflicts: run.effort?.conflicts ?? 0,
      retries: run.effort?.retries ?? 0,
    },
  }
}

/** その「効果を測る」の、A と B（まだ始まっていないほうは、入らない） */
export function comparisonArms(conv: Conversation, comparison: Comparison): CompareArm[] {
  const arms: CompareArm[] = []
  for (const [arm, runId] of [
    ['A', comparison.a],
    ['B', comparison.b],
  ] as const) {
    const run = conv.runs.find((r) => r.id === runId)
    if (run) arms.push({ arm, run, metrics: metricsOf(conv, run) })
  }
  return arms
}

const cost = (m: CompareMetrics): string => `$${m.costUsd.toFixed(4)}${m.unpricedCalls > 0 ? t.compare.unpriced(m.unpricedCalls) : ''}`
const seconds = (ms: number): string => t.common.seconds((ms / 1000).toFixed(1))
const tests = (m: CompareMetrics): string =>
  m.tests.passed + m.tests.failed === 0 ? t.compare.testsNone : t.compare.tests(m.tests.passed, m.tests.failed) + (m.tests.none > 0 ? t.compare.testsSkipped(m.tests.none) : '')

/** 並べて見せる行（見出しと、A・B それぞれの値）。画面の表と、Markdown の表の両方が使う */
export function comparisonRows(arms: CompareArm[]): { label: string; values: string[] }[] {
  const row = (label: string, value: (m: CompareMetrics) => string): { label: string; values: string[] } => ({ label, values: arms.map((a) => value(a.metrics)) })
  return [
    row(t.compare.rows.status, (m) => t.run.status[m.status]),
    row(t.compare.rows.cost, cost),
    row(t.compare.rows.calls, (m) => `${m.calls}`),
    row(t.compare.rows.time, (m) => seconds(m.durationMs)),
    row(t.compare.rows.tests, tests),
    row(t.compare.rows.rejects, (m) => `${m.rejects}`),
    row(t.compare.rows.diff, (m) => t.agents.stat(m.files, m.additions, m.deletions)),
    row(t.compare.rows.findings, (m) => (m.findings === undefined ? t.compare.noReview : `${m.findings}`)),
    // 人の手間
    row(t.compare.rows.approvals, (m) => t.compare.approvals(m.human.approvals, seconds(m.human.waitedMs))),
    row(t.compare.rows.humanRejects, (m) => `${m.human.rejects}`),
    row(t.compare.rows.conflicts, (m) => `${m.human.conflicts}`),
    row(t.compare.rows.retries, (m) => `${m.human.retries}`),
  ]
}

/** 見出し：B が新しい「並列」なら、そう書く */
export const armLabel = (arm: CompareArm | { arm: 'A' | 'B'; run: RunRecord }): string => (arm.arm === 'B' && arm.run.direct ? t.compare.armTasks : t.compare.arm[arm.arm])

/** 比べた結果を、Markdown の表にする */
export function comparisonMarkdown(conv: Conversation, comparison: Comparison): string {
  const arms = comparisonArms(conv, comparison)
  const head = ['', ...arms.map(armLabel)]
  const lines = [
    `# ${t.compare.title}`,
    '',
    `${t.compare.request}：${comparison.request.replace(/\s+/g, ' ')}`,
    '',
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...comparisonRows(arms).map((r) => `| ${[r.label, ...r.values].join(' | ')} |`),
    '',
    t.compare.note,
  ]
  return `${lines.join('\n')}\n`
}
