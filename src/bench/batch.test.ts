import { describe, expect, it } from 'vitest'
import { runBench } from './batch'
import { parseBenchConfig, type BenchConfig } from './config'
import { matrix } from './matrix'
import type { RunResult } from './result'
import { isSetupError, seatsFor } from './session'
import { AGENT_TOKENS, memoryBench } from './testUtil'

// まとめて回す仕組みを、メモリの中だけで確かめる（疑似のエンジン＋疑似エージェント。本物の API も、本物のエージェントも、呼ばない）。
// 本物の git を使った通しの確かめ（隠しておいたテストでの採点など）は、scripts/bench/e2e.test.mjs にある。

const COMMIT = 'd'.repeat(40)
const INSTRUCTION = 'clamp(value, min, max) を足してください。'

const config = (over: Record<string, unknown> = {}): BenchConfig =>
  parseBenchConfig({
    version: 1,
    repeats: 2,
    cost: { perRunUsd: 1, totalUsd: 10 },
    limits: { timeLimitMin: 7, maxTurns: 13, maxRejects: 1 },
    prices: { 'agent-model': { input: 2, cachedInput: 0.2, output: 10 }, 'api-model': { input: 1, output: 4 }, 'cheap-model': { input: 0.5, output: 2 }, 'gemini-model': { input: 1, output: 4 } },
    agentModels: { codex: 'agent-model' },
    arms: [
      { id: 'A', label: 'Claude Code だけ', plan: 'fixed', solo: true, writer: 'claude' },
      { id: 'B', label: 'Claude Code が書いて、OpenAI の API がレビュー', plan: 'fixed', solo: false, writer: 'claude', reviewer: { provider: 'openai', model: 'api-model' } },
      { id: 'C', label: 'マネージャー型', plan: 'manager', solo: false, writer: 'claude', manager: { provider: 'anthropic', model: 'cheap-model' }, reviewer: { provider: 'google', model: 'gemini-model' } },
      { id: 'E', label: 'Codex だけ', plan: 'fixed', solo: true, writer: 'codex' },
    ],
    tasks: ['t1', 't2'].map((id) => ({ id, repo: 'repo', baseCommit: COMMIT, instruction: INSTRUCTION, publicTest: 'npm test', grading: { testsDir: `grading/${id}`, command: 'npm run hidden' } })),
    ...over,
  })

/** 疑似エージェントの1回ぶんの費用：(1000×2 + 4000×0.2 + 200×10) ÷ 100万 */
const AGENT_USD = (AGENT_TOKENS.input * 2 + AGENT_TOKENS.cachedInput * 0.2 + AGENT_TOKENS.output * 10) / 1_000_000

const by = (results: RunResult[], armId: string): RunResult[] => results.filter((r) => r.armId === armId)

describe('まとめて回す：課題×組み合わせ×回数を、順に1つずつ', () => {
  it('2課題×4組み合わせ×2回を、順に動かし、1回ごとに結果を保存する。どの組み合わせも、同じ指示・同じコミット・同じ上限で始める', async () => {
    const cfg = config()
    const bench = memoryBench({ config: cfg })
    const outcome = await runBench(cfg, bench)
    expect(outcome.ran.map((r) => r.key)).toEqual(matrix(cfg).map((s) => s.key))
    expect(outcome).toMatchObject({ skipped: 0, notStarted: 0 })
    expect(outcome.stoppedBy).toBeUndefined()
    expect(outcome.ran.every((r) => r.status === 'completed' && !r.harnessError && r.merged)).toBe(true)
    expect([...bench.results.keys()]).toEqual(matrix(cfg).map((s) => s.key))
    // 1回の実行ごとに、新しい作業フォルダと、新しいエンジン。終わったら、片付ける
    expect(bench.prepared).toEqual(matrix(cfg).map((s) => s.key))
    expect(bench.cleaned).toEqual(bench.prepared)
    expect(bench.engines).toHaveLength(16)

    for (const { spec, engine, backend } of bench.engines) {
      const jobs = backend.dev.runner.jobs
      // 同じ指示の文章・同じコミット・同じ上限（時間と回数）。書き手は、その組み合わせのエージェント
      expect(jobs[0].prompt).toContain(INSTRUCTION)
      expect(jobs[0]).toMatchObject({ agent: spec.arm.writer, base: 'a'.repeat(40), timeLimitSec: 7 * 60, maxTurns: 13 })
      // 1回の費用の上限は、会話の予算として渡る
      expect(engine.sent.filter((c) => c.type === 'budget_set').map((c) => (c.type === 'budget_set' ? c.budgetUsd : 0))).toEqual([1])
      expect(engine.sent.filter((c) => c.type === 'settings_update')).toHaveLength(1)
      // 成果は、取り込まない・捨てない。ブランチに残して、作業用のコピーだけ片付ける
      expect(engine.sent.some((c) => c.type === 'agent_integrate' || c.type === 'agent_discard')).toBe(false)
      expect(engine.sent.filter((c) => c.type === 'agent_keep')).toHaveLength(1)
      expect(backend.dev.integrations).toEqual([])
      expect(backend.dev.cleanups.map((c) => c.deleteBranches)).toEqual([false])
      // 席は、その組み合わせのものだけ
      expect(engine.sent.filter((c) => c.type === 'seat_update')).toHaveLength(seatsFor(spec.arm).length)
    }

    // A：エージェントだけ。レビューも、計画の承認も無い
    const [a] = by(outcome.ran, 'A')
    expect(a).toMatchObject({ calls: 1, autoApprovals: 0, interventions: 0, passed: true, brokeExisting: false, review: { rounds: [], findings: 0 }, subagents: { setting: 'off', applied: 'off' } })
    expect(a.costUsd).toBeCloseTo(AGENT_USD)
    expect(a.tokens).toEqual([{ source: 'agent', provider: 'anthropic', model: 'agent-model', modelSource: 'reported', inputTokens: 1000, cachedInputTokens: 4000, cacheWriteTokens: 0, outputTokens: 200, scope: 'tree' }])
    expect(a.models).toEqual({ writer: { agent: 'claude', reported: ['agent-model'] }, seats: [] })
    expect(a.tools).toEqual({ engine: { name: expect.stringContaining('疑似'), version: 'fake' }, agents: [{ kind: 'claude', version: '疑似 2.1.0', isolated: true }] })
    expect(a.limits).toEqual({ timeLimitMin: 7, maxTurns: 13, maxRejects: 1 })
    expect(a.instructionChars).toBe(INSTRUCTION.length)
    // ツールが知らせた費用は、別に取ってある
    expect(a.reportedCostUsd).toBeCloseTo(0.01)

    // B：書いて、レビュー（指摘）と確認（合否）。計画の承認は無い
    const [b] = by(outcome.ran, 'B')
    expect(b).toMatchObject({ calls: 3, autoApprovals: 0, review: { findings: 1, rejects: 0 }, models: { seats: [{ part: 'reviewer', provider: 'openai', model: 'api-model' }] } })
    expect(b.review.rounds).toEqual([{ taskId: 'a1', attempt: 1, reviewer: 'レビュー担当', findings: [expect.stringContaining('src/t1.ts：')], summary: expect.any(String), verdict: expect.objectContaining({ pass: true, reason: expect.any(String) }) }])
    expect(b.costUsd).toBeGreaterThan(AGENT_USD)
    expect(b.tokens.map((l) => [l.source, l.provider, l.model])).toEqual([
      ['agent', 'anthropic', 'agent-model'],
      ['api', 'openai', 'api-model'],
    ])

    // C：マネージャー型。計画を、自動で承認する（この使い捨ての会話だけ）。計画・作業・レビュー・確認・最終報告
    const [c] = by(outcome.ran, 'C')
    expect(c).toMatchObject({ calls: 5, autoApprovals: 1, interventions: 0, review: { findings: 1 } })
    expect(c.models.seats).toEqual([
      { part: 'manager', provider: 'anthropic', model: 'cheap-model' },
      { part: 'cross', provider: 'google', model: 'gemini-model' },
    ])
    expect(c.review.rounds[0]).toMatchObject({ reviewer: 'レビュー係', verdict: { pass: true } })

    // E：Codex だけ。モデルの名前は、設定に書いたもの。この見本の採点では、不合格
    const [e] = by(outcome.ran, 'E')
    expect(e).toMatchObject({ passed: false, models: { writer: { agent: 'codex', reported: [], declared: 'agent-model' } } })
    expect(e.tokens[0]).toMatchObject({ provider: 'openai', modelSource: 'declared', inputTokens: 1000, cachedInputTokens: 4000, scope: 'main' })
    expect(e.costUsd).toBeCloseTo(AGENT_USD)

    // 採点は、その実行の、作業のブランチを対象にする
    expect(bench.graded).toHaveLength(16)
    expect(bench.graded[0].branches).toHaveLength(1)
    expect(bench.graded[0].branches[0]).toMatch(/^maic\/[0-9a-f-]{36}\/t1$/)

    // まとめのファイル
    expect(Object.keys(bench.reports).sort()).toEqual(['results.csv', 'results.json', 'summary.md'])
    expect(bench.reports['results.csv'].trimEnd().split('\r\n')).toHaveLength(17)
    expect((JSON.parse(bench.reports['results.json']) as { runs: RunResult[] }).runs).toHaveLength(16)
    expect(bench.reports['summary.md']).toContain('| A：Claude Code だけ | 4 | 4/4 | 100% |')
    expect(bench.reports['summary.md']).toContain('| E：Codex だけ | 4 | 0/4 | 0% |')
    expect(bench.reviews.get('t1__B__1')).toContain('### 指摘 1')
    expect(outcome.spentUsd).toBeCloseTo(outcome.ran.reduce((sum, r) => sum + (r.costUsd ?? 0), 0))
    // 結果にも、まとめにも、キーらしきものは無い
    expect(JSON.stringify([...bench.results.values()]) + Object.values(bench.reports).join('')).not.toMatch(/sk-[A-Za-z0-9]|api[_-]?key/i)
  })

  it('途中でやめても、済んだ結果は残る。次に動かすと、続きから（済んだ実行は、飛ばす）', async () => {
    const cfg = config()
    const bench = memoryBench({ config: cfg })
    // 3回終わったところで、やめる
    const first = await runBench(cfg, bench, { shouldStop: () => bench.results.size >= 3 })
    expect(first).toMatchObject({ stoppedBy: 'interrupted', skipped: 0, notStarted: 13 })
    expect(first.ran.map((r) => r.key)).toEqual(['t1__A__1', 't1__B__1', 't1__C__1'])
    expect(Object.keys(bench.reports)).toContain('results.csv')

    // 実行の途中でやめたとき：その実行の結果は、保存しない（次に、その実行から、やり直す）
    let stop = false
    const second = await runBench(cfg, bench, { shouldStop: () => stop, onDriver: (driver) => void (driver && bench.results.size === 4 && (stop = true)) })
    expect(second).toMatchObject({ stoppedBy: 'interrupted', skipped: 3 })
    expect(second.ran.map((r) => r.key)).toEqual(['t1__E__1'])
    expect(bench.results.has('t1__A__2')).toBe(false)

    // Ctrl+C のように、動いているエンジンを止めたとき：すぐに戻る（エージェントの作業が終わるのを、待たない）。結果は、保存しない
    const slow = memoryBench({ config: cfg, agents: { delayMs: 60_000 } })
    let halted = false
    const began = Date.now()
    const cut = await runBench(cfg, slow, {
      shouldStop: () => halted,
      onDriver: (driver) => {
        if (driver)
          setTimeout(() => {
            halted = true
            void driver.close()
          }, 50)
      },
    })
    expect(cut).toMatchObject({ stoppedBy: 'interrupted', notStarted: 16 })
    expect(cut.ran).toEqual([])
    expect(slow.results.size).toBe(0)
    expect(Date.now() - began).toBeLessThan(10_000)
    expect(slow.engines[0].backend.dev.runner.stopped).toHaveLength(1)

    const third = await runBench(cfg, bench)
    expect(third).toMatchObject({ skipped: 4, notStarted: 0 })
    expect(third.stoppedBy).toBeUndefined()
    expect(third.ran).toHaveLength(12)
    expect(third.ran[0].key).toBe('t1__A__2')
    expect([...bench.results.keys()].sort()).toEqual(matrix(cfg).map((s) => s.key).sort())
    // 済んだ実行は、二度は動かしていない（途中でやめた1回だけが、やり直し）
    expect(bench.prepared.filter((key) => key === 't1__A__1')).toHaveLength(1)
    expect(bench.prepared.filter((key) => key === 't1__A__2')).toHaveLength(2)
    expect(bench.prepared).toHaveLength(17)

    // もう一度動かしても、何も動かさない。やり直しの指定で、選んだものだけを、やり直す
    expect((await runBench(cfg, bench)).ran).toEqual([])
    const redo = await runBench(cfg, bench, { redo: true, onlyArms: ['A'], onlyTasks: ['t1'] })
    expect(redo.ran.map((r) => r.key)).toEqual(['t1__A__1', 't1__A__2'])
    expect(bench.results.size).toBe(16)
  })

  it('動かせなかった実行（準備の問題）は、済んだことにしない。直したあと、そこだけ動く', async () => {
    const cfg = config({ repeats: 1 })
    // Codex CLI が、登録されていない・エンジンを起動できない
    const broken = memoryBench({ config: cfg, agents: { kinds: ['claude'] }, failOpen: (spec) => (spec.arm.id === 'C' ? 'サーバー版の実行ファイルを、起動できませんでした' : undefined) })
    const first = await runBench(cfg, broken, { onlyTasks: ['t1'] })
    expect(first.ran.map((r) => [r.armId, r.harnessError, r.status, r.error?.kind])).toEqual([
      ['A', false, 'completed', undefined],
      ['B', false, 'completed', undefined],
      ['C', true, 'not_started', 'harness_error'],
      ['E', true, 'not_started', 'agent_not_registered'],
    ])
    expect(first.ran[3].error?.detail).toContain('Codex CLI')
    // 動かせなかった実行は、採点しない。費用も、かかっていない
    expect(first.ran[2]).toMatchObject({ passed: null, costUsd: 0 })
    expect(broken.graded.map((g) => g.key)).toEqual(['t1__A__1', 't1__B__1'])
    expect(broken.reports['summary.md']).toContain('（ほかに、動かせなかった 1）')

    const fixed = memoryBench({ config: cfg, saved: [...broken.results.values()] })
    const second = await runBench(cfg, fixed, { onlyTasks: ['t1'] })
    expect(second.skipped).toBe(2)
    expect(second.ran.map((r) => [r.armId, r.harnessError, r.status])).toEqual([
      ['C', false, 'completed'],
      ['E', false, 'completed'],
    ])
    // 隔離できないエージェントに、同意が無いときは、始めない。理由（同意が要ること）を、結果に残す
    const unsafe = memoryBench({ config: cfg, agents: { candidates: [{ kind: 'claude', program: 'fake-claude', version: '疑似 2.1.0', isolated: false }] } })
    const [refused] = (await runBench(cfg, unsafe, { onlyTasks: ['t1'], onlyArms: ['A'], timing: { startMs: 300 } })).ran
    expect(refused).toMatchObject({ harnessError: true, status: 'not_started', error: { kind: 'not_started' } })
    expect(refused.error?.detail).toContain('同意')
    expect(refused.error?.detail).not.toContain('マネージャー席')
    expect(unsafe.engines[0].backend.dev.runner.jobs).toEqual([])
    // キーが無い・同意が無い・キーが通らない、などは、準備の問題
    expect(['agent_key_required: ANTHROPIC_API_KEY', 'agent_needs_consent', 'agent_admin_refused', 'workspace_not_set', 'HTTP 401: invalid x-api-key', 'HTTP 404: model not found', 'plan_required'].every(isSetupError)).toBe(true)
    // 時間切れ・エージェントの失敗・混雑は、その実行の結果
    expect(['agent_timeout', 'agent_failed: exit 1', 'HTTP 529: overloaded', 'HTTP 500: server error', undefined].some(isSetupError)).toBe(false)
  })
})

describe('費用の上限', () => {
  it('全体の上限：始める前に、ここまでの合計＋次の1回の見込みが超えるなら、そこでやめる', async () => {
    const cfg = config({ cost: { perRunUsd: 0.01, totalUsd: 0.012 }, repeats: 1 })
    const bench = memoryBench({ config: cfg })
    const outcome = await runBench(cfg, bench, { onlyArms: ['A', 'E'] })
    // 1回目：見込みは、1回の上限（0.01）。2回目：見込みは、1回目の実績（0.0048）。3回目は、超えるので、始めない
    expect(outcome.ran.map((r) => r.key)).toEqual(['t1__A__1', 't1__E__1'])
    expect(outcome).toMatchObject({ stoppedBy: 'total_cap', notStarted: 2 })
    expect(outcome.spentUsd).toBeCloseTo(AGENT_USD * 2)
    expect(outcome.spentUsd).toBeLessThanOrEqual(cfg.cost.totalUsd)
    expect(bench.logs.some((line) => line.includes('全体の上限') && line.includes('ここでやめます'))).toBe(true)
    // 同じ上限のままでは、もう始めない
    const again = await runBench(cfg, bench, { onlyArms: ['A', 'E'] })
    expect(again).toMatchObject({ stoppedBy: 'total_cap', skipped: 2 })
    expect(again.ran).toEqual([])
    expect(bench.prepared).toHaveLength(2)

    // やり直しても、前の回に使ったお金は、戻らない：使った額には、置き換えた結果のぶんも、数え続ける
    const roomy = config({ cost: { perRunUsd: 0.01, totalUsd: 0.016 }, repeats: 1 })
    const redone = memoryBench({ config: roomy })
    expect((await runBench(roomy, redone, { onlyArms: ['A'], onlyTasks: ['t1'] })).spentUsd).toBeCloseTo(AGENT_USD)
    const second = await runBench(roomy, redone, { onlyArms: ['A'], onlyTasks: ['t1'], redo: true })
    expect(second.ran).toHaveLength(1)
    expect(second.spentUsd).toBeCloseTo(AGENT_USD * 2)
    expect(redone.replaced).toHaveLength(1)
    expect(redone.results.size).toBe(1)
    expect(redone.reports['summary.md']).toContain(`ここまでの費用：$${(AGENT_USD * 2).toFixed(4)}`)
    // 3回目（0.0096 + 0.0048）は、上限 0.016 に収まる。4回目は、超えるので、始めない
    expect((await runBench(roomy, redone, { onlyArms: ['A'], onlyTasks: ['t1'], redo: true })).ran).toHaveLength(1)
    const fourth = await runBench(roomy, redone, { onlyArms: ['A'], onlyTasks: ['t1'], redo: true })
    expect(fourth).toMatchObject({ stoppedBy: 'total_cap' })
    expect(fourth.ran).toEqual([])
    expect(redone.replaced).toHaveLength(2)
  })

  it('1回の上限：トークン数から出した費用が超えたら、その場で止める（残りのレビューは、しない）。結果にも、超えたことを残す', async () => {
    const cfg = config({ repeats: 1 })
    // 1回の作業で、入力が 100万トークン（2ドル）。1回の上限は 1ドル
    const bench = memoryBench({ config: cfg, agents: { respond: (job) => ({ files: { [`src/${job.taskId}.ts`]: 'x\n' }, tokens: [{ model: 'agent-model', input: 1_000_000, output: 0 }] }) } })
    const outcome = await runBench(cfg, bench, { onlyTasks: ['t1'], onlyArms: ['A', 'B'] })
    const [a, b] = outcome.ran
    // エージェントだけの実行は、作業が終わったところで超える（止めるのが、終わりと前後する）。どちらでも、超えたことは、結果に残る
    expect(a).toMatchObject({ overRunCap: true, harnessError: false })
    expect(['completed', 'stopped']).toContain(a.status)
    expect(a.costUsd).toBeCloseTo(2)
    expect(a.costNotes.some((n) => n.includes('1回の上限'))).toBe(true)
    // レビューのある実行は、超えたところで止める
    expect(b).toMatchObject({ status: 'stopped', overRunCap: true, error: { kind: 'cost_cap' }, harnessError: false })
    expect(bench.engines[1].engine.sent.some((c) => c.type === 'stop')).toBe(true)
    // 途中までの成果は、採点する
    expect(bench.graded.map((g) => g.key)).toEqual(['t1__A__1', 't1__B__1'])
    expect(b.passed).toBe(true)
  })
})

describe('人の判断が要る場面と、差し戻し', () => {
  const unreadable = { reply: (call: { kind: string }) => (call.kind === 'verdict' ? 'たぶん、大丈夫だと思います。' : undefined) }

  it('確認の結果を読めなかったとき：設定が stop なら、その実行をやめる。介入として数える', async () => {
    const cfg = config({ repeats: 1 })
    const bench = memoryBench({ config: cfg, ...unreadable })
    const outcome = await runBench(cfg, bench, { onlyTasks: ['t1'], onlyArms: ['B'] })
    const [b] = outcome.ran
    expect(b).toMatchObject({ status: 'stopped', interventions: 1, harnessError: false, error: { kind: 'needs_decision' }, review: { acceptedUnverified: false } })
    expect(b.review.rounds[0].verdict).toBeNull()
    expect(bench.engines[0].engine.sent.some((c) => c.type === 'run_cancel')).toBe(true)
    expect(bench.engines[0].engine.sent.some((c) => c.type === 'task_decide')).toBe(false)
    // 作業そのものは終わっているので、採点はする
    expect(b.passed).toBe(true)
  })

  it('設定が accept なら、採用して進む。これも、介入として数える', async () => {
    const cfg = config({ repeats: 1, decisions: 'accept' })
    const bench = memoryBench({ config: cfg, ...unreadable })
    const [b] = (await runBench(cfg, bench, { onlyTasks: ['t1'], onlyArms: ['B'] })).ran
    expect(b).toMatchObject({ status: 'completed', interventions: 1, review: { acceptedUnverified: true, rejects: 0 } })
    expect(b.error).toBeUndefined()
    expect(bench.engines[0].engine.sent.filter((c) => c.type === 'task_decide')).toHaveLength(1)
  })

  it('差し戻し：レビューする席が不合格にしたら、同じエージェントに、続きとして頼む。レビューは、回ごとに残る', async () => {
    const cfg = config({ repeats: 1 })
    let verdicts = 0
    const bench = memoryBench({ config: cfg, reply: (call) => (call.kind === 'verdict' ? JSON.stringify(++verdicts === 1 ? { pass: false, reason: '入力の検査が、足りません' } : { criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: '差分で確かめた' })), issues: [], summary: 'よくなりました' }) : undefined) })
    const [b] = (await runBench(cfg, bench, { onlyTasks: ['t1'], onlyArms: ['B'] })).ran
    expect(b).toMatchObject({ status: 'completed', calls: 6, review: { rejects: 1, findings: 2, forced: false } })
    expect(b.review.rounds.map((r) => [r.attempt, r.verdict?.pass, r.verdict?.reason])).toEqual([
      [1, false, '入力の検査が、足りません'],
      [2, true, 'よくなりました'],
    ])
    const jobs = bench.engines[0].backend.dev.runner.jobs
    expect(jobs.map((j) => !!j.resume)).toEqual([false, true])
    expect(jobs[1].prompt).toContain('入力の検査が、足りません')
    // 費用は、2回ぶんの作業と、4回のレビュー・確認
    expect(b.tokens[0]).toMatchObject({ inputTokens: 2000, cachedInputTokens: 8000, outputTokens: 400 })
    expect(bench.reviews.get('t1__B__1')).toContain('確認の結果：不合格（差し戻し）　理由：入力の検査が、足りません')
  })
})

describe('試験運転', () => {
  it('最初の課題を、どの組み合わせも1回ずつ動かし、全部を動かしたときの費用と時間を見込む。本番は、その続きから', async () => {
    const cfg = config()
    const bench = memoryBench({ config: cfg })
    const trial = await runBench(cfg, bench, { trial: true })
    expect(trial.ran.map((r) => r.key)).toEqual(['t1__A__1', 't1__B__1', 't1__C__1', 't1__E__1'])
    expect(trial.projection.runs).toBe(16)
    expect(trial.projection.arms.map((a) => [a.armId, a.samples, a.runs])).toEqual([
      ['A', 1, 4],
      ['B', 1, 4],
      ['C', 1, 4],
      ['E', 1, 4],
    ])
    expect(trial.projection.arms[0].totalUsd).toBeCloseTo(AGENT_USD * 4)
    expect(trial.projection.totalUsd).toBeCloseTo(trial.ran.reduce((sum, r) => sum + (r.costUsd ?? 0), 0) * 4)
    expect(trial.projection.withinTotalCap).toBe(true)
    expect(trial.projection.totalMs).toBeGreaterThan(0)
    // 本番は、試験運転のぶんを飛ばして、残りを動かす
    const full = await runBench(cfg, bench)
    expect(full).toMatchObject({ skipped: 4, notStarted: 0 })
    expect(full.ran).toHaveLength(12)
  })
})
