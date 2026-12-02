import { describe, expect, it } from 'vitest'
import { parseBenchConfig } from './config'
import { CSV_COLUMNS, resultsCsv, reviewMarkdown, sortResults, splitDiff, summarize, summaryMarkdown, swebenchProFiles } from './report'
import type { RunResult } from './result'

const COMMIT = 'c'.repeat(40)

const config = parseBenchConfig({
  version: 1,
  repeats: 2,
  cost: { perRunUsd: 1, totalUsd: 10 },
  arms: [
    { id: 'A', label: 'Claude Code だけ', plan: 'fixed', solo: true, writer: 'claude' },
    { id: 'B', label: '書いて、"レビュー"する', plan: 'fixed', solo: false, writer: 'claude', reviewer: { provider: 'openai', model: 'gpt-x' } },
  ],
  tasks: [
    { id: 't1', repo: 'repo', baseCommit: COMMIT, instruction: '直して', grading: { testsDir: 'g', command: 'npm test' } },
    { id: 'swe', repo: 'repo', baseCommit: COMMIT, instruction: '直して', swebenchPro: { instanceId: 'instance_org__repo-123' } },
  ],
})

const PATCH = ['diff --git a/src/a.ts b/src/a.ts', 'index 111..222 100644', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1,2 @@', ' export const a = 1', '+export const b = 2', 'diff --git a/docs/b.md b/docs/b.md', 'new file mode 100644', '--- /dev/null', '+++ b/docs/b.md', '@@ -0,0 +1 @@', '+```md', ''].join('\n')

const sample = (taskId: string, armId: string, repeat: number, over: Partial<RunResult> = {}): RunResult => ({
  version: 1,
  key: `${taskId}__${armId}__${repeat}`,
  taskId,
  armId,
  armLabel: config.arms.find((a) => a.id === armId)?.label ?? armId,
  repeat,
  startedAt: '2026-11-17T00:00:00.000Z',
  finishedAt: '2026-11-17T00:05:00.000Z',
  status: 'completed',
  harnessError: false,
  passed: true,
  brokeExisting: false,
  grading: { command: 'npm test', passed: true, exitCode: 0, timedOut: false, output: 'ok' },
  publicTests: { command: 'npm test', baselinePassed: true, afterPassed: true },
  merged: true,
  review: { rounds: [], findings: 0, rejects: 0, forced: false, acceptedUnverified: false },
  costUsd: 0.5,
  overRunCap: false,
  costIncomplete: false,
  unpricedModels: [],
  costByModel: [],
  reportedCostUsd: 0.45,
  costNotes: [],
  tokens: [
    { source: 'agent', provider: 'anthropic', model: 'claude-big', modelSource: 'reported', inputTokens: 1000, cachedInputTokens: 5000, cacheWriteTokens: 300, outputTokens: 200, scope: 'tree' },
    { source: 'api', provider: 'openai', model: 'gpt-x', modelSource: 'seat', inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40, scope: 'main' },
  ],
  durationMs: 120_000,
  interventions: 0,
  autoApprovals: 0,
  diff: { files: 2, additions: 2, deletions: 0 },
  calls: 3,
  models: { writer: { agent: 'claude', reported: ['claude-big'] }, seats: armId === 'B' ? [{ part: 'reviewer', provider: 'openai', model: 'gpt-x' }] : [] },
  tools: { engine: { name: 'エンジン', version: '0.2.0' }, agents: [{ kind: 'claude', version: '2.1.300 (Claude Code)', isolated: false }] },
  subagents: { setting: 'off', applied: 'off' },
  limits: config.limits,
  baseCommit: COMMIT,
  instructionChars: 3,
  files: { patch: `patches/${taskId}__${armId}__${repeat}.diff`, review: `reviews/${taskId}__${armId}__${repeat}.md` },
  ...over,
})

describe('結果を、CSV にする', () => {
  it('1行目は項目の名前。1回の実行が1行。カンマ・引用符・改行を含む値は、引用符で包む。先頭に BOM', () => {
    const csv = resultsCsv([sample('t1', 'A', 1), sample('t1', 'B', 1, { passed: false, brokeExisting: true, costUsd: null, error: { kind: 'failed', detail: 'agent_failed: 行1\n行2, "x"' }, status: 'failed' })])
    expect(csv.startsWith('﻿')).toBe(true)
    const lines = csv.slice(1).trimEnd().split('\r\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe(CSV_COLUMNS.join(','))
    expect(lines[0].split(',').slice(0, 9)).toEqual(['key', 'task', 'arm', 'arm_label', 'repeat', 'status', 'passed', 'broke_existing', 'cost_usd'])
    const first = lines[1].split(',')
    expect(first.slice(0, 12)).toEqual(['t1__A__1', 't1', 'A', 'Claude Code だけ', '1', 'completed', 'true', 'false', '0.500000', '0.450000', 'false', '120.0'])
    // トークン数は、全部のモデルの合計
    const at = (name: (typeof CSV_COLUMNS)[number]): string => first[CSV_COLUMNS.indexOf(name)]
    expect([at('input_tokens'), at('cached_input_tokens'), at('cache_write_tokens'), at('output_tokens')]).toEqual(['1900', '5000', '300', '240'])
    expect([at('writer'), at('writer_models'), at('engine_version'), at('subagents')]).toEqual(['claude', 'claude-big', '0.2.0', 'off'])
    // 費用が分からない実行は、空欄。引用符は、2つ重ねる。改行は、空白にしてある
    expect(lines[2]).toContain(',"書いて、""レビュー""する",')
    expect(lines[2]).toContain(',failed,false,true,,0.450000,')
    expect(lines[2]).toContain('"failed: agent_failed: 行1 行2, ""x"""')
    expect(lines[2]).toContain('reviewer=openai:gpt-x')
  })
})

describe('まとめ', () => {
  const results = [
    sample('t1', 'A', 1, { costUsd: 0.2, durationMs: 60_000 }),
    sample('t1', 'A', 2, { costUsd: 0.6, durationMs: 180_000, passed: false, brokeExisting: true }),
    sample('swe', 'A', 1, { costUsd: 0.4, durationMs: 120_000, passed: null, brokeExisting: null }),
    sample('t1', 'B', 1, { costUsd: null, interventions: 1, review: { rounds: [], findings: 3, rejects: 2, forced: false, acceptedUnverified: false } }),
    sample('t1', 'B', 2, { harnessError: true, passed: null, costUsd: null, reportedCostUsd: null, error: { kind: 'agent_key_required', detail: 'ANTHROPIC_API_KEY' } }),
  ]

  it('組み合わせごとに、合格率・費用（平均と中央値）・時間（平均と中央値）を出す。動かせなかった実行は、数えない', () => {
    const [a, b] = summarize(config, results)
    expect(a).toMatchObject({ armId: 'A', runs: 3, notRun: 0, graded: 2, passed: 1, passRate: 0.5, brokeExisting: 1, meanDurationMs: 120_000, medianDurationMs: 120_000 })
    expect(a.meanCostUsd).toBeCloseTo(0.4)
    expect(a.medianCostUsd).toBeCloseTo(0.4)
    // 費用が分からない実行は、費用の平均に入れない
    expect(b).toMatchObject({ armId: 'B', runs: 1, notRun: 1, graded: 1, passed: 1, passRate: 1, meanCostUsd: null, interventions: 1, rejects: 2, findings: 3 })
  })

  it('Markdown：組み合わせごとの表・課題ごとの表・見込み・読むときの注意', () => {
    const md = summaryMarkdown(config, sortResults(results, config), '2026-11-17T01:00:00.000Z')
    expect(md).toContain('# 比較検証の結果')
    expect(md).toContain('| A：Claude Code だけ | 3 | 1/2 | 50% | 1 | $0.4000 | $0.4000 | 2.0分 | 2.0分 | 0 | 0 | 0 |')
    expect(md).toContain('| B：書いて、"レビュー"する | 1（ほかに、動かせなかった 1） | 1/1 | 100% | 0 | 不明 | 不明 |')
    expect(md).toContain('| t1 | 1/2 | 1/1 |')
    // この PC で採点しない課題
    expect(md).toContain('| swe | 採点なし（1回） | — |')
    expect(md).toContain('全体の上限')
    expect(md).toContain('トークン数×単価')
  })

  it('結果は、課題 → 組み合わせ → 回の順に並べる', () => {
    expect(sortResults([...results].reverse(), config).map((r) => r.key)).toEqual(['t1__A__1', 't1__A__2', 't1__B__1', 't1__B__2', 'swe__A__1'])
  })
})

describe('レビューの指摘と、差分を並べる', () => {
  it('差分を、ファイルごとに分ける', () => {
    expect(splitDiff(PATCH).map((p) => [p.file, p.text.split('\n')[0]])).toEqual([
      ['src/a.ts', 'diff --git a/src/a.ts b/src/a.ts'],
      ['docs/b.md', 'diff --git a/docs/b.md b/docs/b.md'],
    ])
    expect(splitDiff('')).toEqual([])
  })

  it('指摘ごとに、そのファイルの差分を、すぐ下に置く。当たり・外れは、人が書き込む', () => {
    const result = sample('t1', 'B', 1, {
      review: {
        rounds: [
          { taskId: 'a1', attempt: 1, reviewer: 'レビュー担当', findings: ['src/a.ts：b の型が、書いてありません', '全体に、テストが足りません'], summary: '小さな問題が、あります', verdict: { pass: false, reason: '型を書くこと' } },
          { taskId: 'a1', attempt: 2, reviewer: 'レビュー担当', findings: [], verdict: null },
        ],
        findings: 2,
        rejects: 1,
        forced: false,
        acceptedUnverified: false,
      },
      costNotes: ['単価が分からないモデルがあります'],
    })
    const md = reviewMarkdown(result, PATCH)
    expect(md).toContain('# t1__B__1：レビューの指摘と、差分')
    expect(md).toContain('## 作業 a1・1 回目のレビュー（レビュー担当）')
    expect(md).toContain('確認の結果：不合格（差し戻し）　理由：型を書くこと')
    expect(md).toContain('> src/a.ts：b の型が、書いてありません')
    expect(md).toContain('- 判定（人が書く）：［　］当たり　［　］外れ　［　］どちらとも言えない')
    // 1つめの指摘の下には、src/a.ts の差分だけ
    const first = md.slice(md.indexOf('### 指摘 1'), md.indexOf('### 指摘 2'))
    expect(first).toContain('この指摘のファイル（src/a.ts）の差分：')
    expect(first).toContain('+export const b = 2')
    expect(first).not.toContain('docs/b.md')
    // どのファイルの話か分からない指摘は、そう書く
    expect(md.slice(md.indexOf('### 指摘 2'), md.indexOf('## 作業 a1・2 回目'))).toContain('どのファイルの話かを、読み取れませんでした')
    expect(md).toContain('確認の結果：読み取れませんでした')
    expect(md).toContain('指摘は、ありません。')
    // 差分の中に ``` があっても、囲いが壊れない（囲いを、長くする）
    expect(md).toContain('````diff')
    expect(md).toContain('## 費用についての注意')
    // レビューをしていない実行
    expect(reviewMarkdown(sample('t1', 'A', 1), '')).toContain('この実行では、レビューをしていません')
    expect(reviewMarkdown(sample('t1', 'A', 1), '')).toContain('差分は、ありません。')
  })
})

describe('SWE-Bench Pro の公式の評価に渡すファイル', () => {
  it('形は、JSON の配列で、1件が instance_id・patch・prefix。組み合わせと回ごとに、1つのファイル', () => {
    const results = [
      sample('swe', 'A', 1, { swebenchPro: { instanceId: 'instance_org__repo-123' }, passed: null }),
      sample('swe', 'A', 2, { swebenchPro: { instanceId: 'instance_org__repo-123' }, passed: null }),
      sample('swe', 'B', 1, { swebenchPro: { instanceId: 'instance_org__repo-123' }, passed: null }),
      // 動かせなかった実行と、SWE-Bench Pro でない課題は、入れない
      sample('swe', 'B', 2, { swebenchPro: { instanceId: 'instance_org__repo-123' }, harnessError: true }),
      sample('t1', 'A', 1),
    ]
    const files = swebenchProFiles(results, (key) => (key === 'swe__B__1' ? '' : `${PATCH}# ${key}\n`))
    expect(Object.keys(files)).toEqual(['swebench_pro_predictions.A.r1.json', 'swebench_pro_predictions.A.r2.json', 'swebench_pro_predictions.B.r1.json'])
    expect(files['swebench_pro_predictions.A.r1.json']).toEqual([{ instance_id: 'instance_org__repo-123', patch: `${PATCH}# swe__A__1\n`, prefix: 'A-r1' }])
    expect(Object.keys(files['swebench_pro_predictions.A.r2.json'][0])).toEqual(['instance_id', 'patch', 'prefix'])
    // 何も変えなかった実行（差分が空）も、入れる（公式の評価で、不合格になる）
    expect(files['swebench_pro_predictions.B.r1.json'][0].patch).toBe('')
    // そのまま JSON にでき、読み直せる（公式のスクリプトは、json.load で読む）
    expect(JSON.parse(JSON.stringify(files['swebench_pro_predictions.A.r1.json']))[0].patch).toContain('diff --git a/src/a.ts b/src/a.ts')
  })
})
