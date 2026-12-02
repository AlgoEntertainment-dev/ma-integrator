// 比較検証を、最初から最後まで通して確かめる：本物の git（使い捨てのリポジトリ）＋疑似のエンジン＋疑似エージェント。
// 本物の API も、本物のエージェントも、呼ばない。何もダウンロードしない。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runBench } from '../../src/bench/batch.ts'
import { parseBenchConfig } from '../../src/bench/config.ts'
import { matrix } from '../../src/bench/matrix.ts'
import { createDemo, DEMO_BROKEN, DEMO_SOLUTIONS, demoTaskOf } from './demo.mjs'
import { fakeEngineOpener } from './engines.mjs'
import { git } from './proc.mjs'
import { createWorkbench } from './workbench.mjs'

const dir = join(tmpdir(), `maic-bench-e2e-${process.pid}`)
const out = (...parts) => join(dir, 'results', ...parts)
const work = (...parts) => join(dir, 'work', ...parts)
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** 3つの組み合わせ：エージェントだけ／書いて、レビューする／マネージャー型 */
const ARMS = [
  { id: 'A', label: 'Claude Code だけ', plan: 'fixed', solo: true, writer: 'claude' },
  { id: 'D', label: 'Codex が書いて、Claude（API）がレビュー', plan: 'fixed', solo: false, writer: 'codex', reviewer: { provider: 'anthropic', model: 'demo-claude-api' } },
  { id: 'C', label: 'マネージャー型', plan: 'manager', solo: false, writer: 'claude', manager: { provider: 'anthropic', model: 'demo-claude-cheap' }, reviewer: { provider: 'google', model: 'demo-gemini-api' } },
]

let config
let source
/** 疑似エージェントが動いたときに、作業フォルダに、採点用のテストがあったか（あってはいけない） */
const hiddenSeen = []
/** 起動したエンジン（送ったコマンドと、エージェントへの頼みごとを、あとで確かめる） */
const engines = []

/** 疑似エージェントの台本：Claude Code の役は、正しく直す。Codex CLI の役は、add-clamp を直せず、fix-sum では、もとからある関数を消す */
function respond(job, { dir: worktree }) {
  hiddenSeen.push(existsSync(join(worktree, 'test', 'hidden-clamp.js')) || existsSync(join(worktree, 'test', 'hidden-sum.js')))
  const task = demoTaskOf(job.prompt)
  const tokens = [{ model: job.agent === 'claude' ? 'demo-claude-code-model' : 'demo-agent-model', input: 1500, cachedInput: 9000, cacheWrite: 600, output: 400 }]
  if (job.agent === 'claude') return { files: { 'src/math.js': DEMO_SOLUTIONS[task] }, tokens }
  if (task === 'fix-sum') return { files: { 'src/math.js': DEMO_BROKEN }, tokens }
  return { files: { 'NOTES.md': 'clamp は、まだ書けていません。\n' }, tokens }
}

/** モックの接続先の返事：D の add-clamp の1回目だけ、確認の結果を、読めない文面にする（人の判断が要る場面） */
const reply = (call, spec) => (call.kind === 'verdict' && spec.key === 'add-clamp__D__1' ? 'たぶん、よいと思います。' : undefined)

const bench = (options = {}) =>
  createWorkbench({ config, configDir: dir, openEngine: fakeEngineOpener(config, { respond, reply, onEngine: (engine) => engines.push(engine) }), log: () => undefined, ...options })

beforeAll(async () => {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  config = parseBenchConfig(await createDemo(dir, { arms: ARMS, repeats: 2, decisions: 'accept' }))
  source = join(dir, 'repo')
}, 60_000)

afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

describe('比較検証を、通して動かす（本物の git・疑似のエンジン）', () => {
  it('2課題×3組み合わせ×2回：途中でやめて、続きから動かす。隠しておいたテストで採点し、結果を CSV と JSON に書く', async () => {
    const specs = matrix(config)
    expect(specs).toHaveLength(12)

    // ---- 途中でやめる：5回終わったところで ----
    const wb = bench()
    const first = await runBench(config, wb, { shouldStop: () => existsSync(out('runs')) && readdirSync(out('runs')).length >= 5 })
    expect(first).toMatchObject({ stoppedBy: 'interrupted', skipped: 0, notStarted: 7 })
    expect(first.ran.map((r) => r.key)).toEqual(specs.slice(0, 5).map((s) => s.key))
    expect(readdirSync(out('runs')).sort()).toEqual(specs.slice(0, 5).map((s) => `${s.key}.json`).sort())
    // やめた時点でも、まとめは、できている
    expect(readFileSync(out('results.csv'), 'utf8').trimEnd().split('\r\n')).toHaveLength(6)

    // ---- 続きから ----
    const second = await runBench(config, bench())
    expect(second).toMatchObject({ skipped: 5, notStarted: 0 })
    expect(second.stoppedBy).toBeUndefined()
    expect(second.ran.map((r) => r.key)).toEqual(specs.slice(5).map((s) => s.key))
    // 済んだ実行は、二度は動かしていない（エンジンは、12回だけ起動した）
    expect(engines.map((e) => e.spec.key)).toEqual(specs.map((s) => s.key))
    // もう一度動かしても、何も動かさない
    expect((await runBench(config, bench())).ran).toEqual([])

    const result = (key) => readJson(out('runs', `${key}.json`))
    const all = specs.map((s) => result(s.key))
    expect(all.every((r) => r.version === 1 && r.status === 'completed' && !r.harnessError && r.merged)).toBe(true)

    // ---- 採点：作業が終わったあとに、別の新しいコピーに、隠しておいたテストを写して動かす ----
    // Claude Code の役（A・C）：合格。もとからあるテストも、壊していない
    for (const key of ['add-clamp__A__1', 'add-clamp__A__2', 'fix-sum__A__1', 'add-clamp__C__1', 'fix-sum__C__2']) {
      expect(result(key), key).toMatchObject({ passed: true, brokeExisting: false, publicTests: { command: 'node test/public.js', baselinePassed: true, afterPassed: true }, grading: { passed: true, exitCode: 0 } })
    }
    // Codex CLI の役（D）：add-clamp は、直せていない（不合格。もとからあるテストは、壊していない）
    expect(result('add-clamp__D__2')).toMatchObject({ passed: false, brokeExisting: false, grading: { passed: false, exitCode: 1 } })
    expect(result('add-clamp__D__2').grading.output).toContain('clamp が無い')
    // fix-sum は、採点には通るが、もとからある関数を消したので、もとからあるテストを壊した
    for (const key of ['fix-sum__D__1', 'fix-sum__D__2']) {
      expect(result(key), key).toMatchObject({ passed: true, brokeExisting: true, publicTests: { baselinePassed: true, afterPassed: false } })
    }
    // 始める前の、公開のテストの結果は、課題ごとに1回だけ動かして、取っておく
    expect(readJson(out('baseline', 'add-clamp.json')).outcome).toMatchObject({ command: 'node test/public.js', passed: true })

    // ---- 採点用のテストは、エージェントの作業フォルダには、置かない ----
    expect(hiddenSeen.length).toBeGreaterThanOrEqual(12)
    expect(hiddenSeen.some(Boolean)).toBe(false)
    for (const spec of specs) {
      expect(existsSync(work('checkouts', spec.key, 'test', 'hidden-clamp.js')) || existsSync(work('checkouts', spec.key, 'test', 'hidden-sum.js')), spec.key).toBe(false)
    }
    // 採点のためのコピーにだけ、ある
    expect(existsSync(work('grading', 'add-clamp__A__1', 'test', 'hidden-clamp.js'))).toBe(true)
    expect(existsSync(work('grading', 'fix-sum__D__1', 'test', 'hidden-sum.js'))).toBe(true)

    // ---- 人の判断が要る場面：介入として数えて、設定のとおり（採用）に進む ----
    expect(result('add-clamp__D__1')).toMatchObject({ interventions: 1, review: { acceptedUnverified: true }, passed: false })
    expect(result('add-clamp__D__1').review.rounds[0].verdict).toBeNull()
    expect(result('add-clamp__D__2')).toMatchObject({ interventions: 0, review: { acceptedUnverified: false, findings: 1 } })
    expect(result('add-clamp__D__2').review.rounds[0]).toMatchObject({ reviewer: 'レビュー担当', verdict: { pass: true } })
    // マネージャー型は、計画を、自動で承認する
    expect(result('add-clamp__C__1')).toMatchObject({ autoApprovals: 1, interventions: 0, calls: 5 })
    expect(result('add-clamp__A__1')).toMatchObject({ autoApprovals: 0, calls: 1, review: { rounds: [] } })

    // ---- 費用（トークン数×単価）・時間・差分の大きさ・モデルと道具の版 ----
    const a = result('add-clamp__A__1')
    // (1500×3 + 9000×0.3 + 600×3.75 + 400×15) ÷ 100万
    expect(a.costUsd).toBeCloseTo(0.01545)
    expect(a.tokens).toEqual([{ source: 'agent', provider: 'anthropic', model: 'demo-claude-code-model', modelSource: 'reported', inputTokens: 1500, cachedInputTokens: 9000, cacheWriteTokens: 600, outputTokens: 400, scope: 'tree' }])
    expect(a.diff).toEqual({ files: 1, additions: 2, deletions: 0 })
    expect(a.durationMs).toBeGreaterThan(0)
    expect(a.models.writer).toEqual({ agent: 'claude', reported: ['demo-claude-code-model'] })
    expect(a.tools.agents).toEqual([{ kind: 'claude', version: expect.stringContaining('疑似'), isolated: true }])
    expect(a.baseCommit).toBe(config.tasks[0].baseCommit)
    const d = result('fix-sum__D__1')
    expect(d.models).toEqual({ writer: { agent: 'codex', reported: [], declared: 'demo-agent-model' }, seats: [{ part: 'reviewer', provider: 'anthropic', model: 'demo-claude-api' }] })
    expect(d.costUsd).toBeGreaterThan(0.007)
    // 公開のテストが落ちているので、マネージャーの確認で差し戻される（疑似のエージェントは、直せず、メモを足すだけ）
    expect(d.review).toMatchObject({ rejects: 2, forced: true })
    expect(d.diff).toEqual({ files: 2, additions: 2, deletions: 3 })

    // ---- 安全：使い捨ての作業フォルダの中だけ。どこにも push しない。取り込まない ----
    for (const { spec, engine, fake } of engines) {
      expect(engine.sent.some((c) => c.type === 'agent_integrate' || c.type === 'agent_discard'), spec.key).toBe(false)
      expect(fake.record.integrations, spec.key).toEqual([])
      const checkout = work('checkouts', spec.key)
      // リモートは、外してある。いまのコミットも、作業中のフォルダも、始めたときのまま。成果は、その実行のブランチにだけある
      expect((await git(checkout, ['remote'])).trim(), spec.key).toBe('')
      expect((await git(checkout, ['rev-parse', 'HEAD'])).trim(), spec.key).toBe(spec.task.baseCommit)
      expect((await git(checkout, ['status', '--porcelain'])).trim(), spec.key).toBe('')
      const branches = (await git(checkout, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/maic'])).split('\n').filter(Boolean)
      expect(branches, spec.key).toHaveLength(1)
      expect(branches[0]).toMatch(/^maic\/[0-9a-f-]{36}\/t1$/)
      // どの組み合わせも、同じコミットから始めている
      expect((await git(checkout, ['merge-base', branches[0], spec.task.baseCommit])).trim(), spec.key).toBe(spec.task.baseCommit)
      // 作業用のコピーは、片付けてある
      expect((await git(checkout, ['worktree', 'list'])).trim().split('\n'), spec.key).toHaveLength(1)
      // どの組み合わせにも、同じ指示の文章
      expect(fake.record.jobs[0].prompt, spec.key).toContain(spec.task.instruction)
      expect(fake.record.jobs[0], spec.key).toMatchObject({ timeLimitSec: 20 * 60, maxTurns: 40, base: spec.task.baseCommit })
    }
    // 課題のもとのリポジトリには、何も足していない
    expect((await git(source, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).trim()).toBe('main')
    expect((await git(source, ['rev-parse', 'HEAD'])).trim()).toBe(config.tasks[0].baseCommit)
    expect((await git(source, ['status', '--porcelain'])).trim()).toBe('')

    // ---- まとめのファイル ----
    const csv = readFileSync(out('results.csv'), 'utf8').slice(1).trimEnd().split('\r\n')
    expect(csv).toHaveLength(13)
    expect(csv[0].startsWith('key,task,arm,arm_label,repeat,status,passed,broke_existing,cost_usd')).toBe(true)
    expect(csv.filter((line) => line.startsWith('fix-sum__D__')).every((line) => line.includes(',completed,true,true,'))).toBe(true)
    expect(readJson(out('results.json')).runs.map((r) => r.key)).toEqual(['add-clamp', 'fix-sum'].flatMap((task) => ['A', 'D', 'C'].flatMap((arm) => [1, 2].map((n) => `${task}__${arm}__${n}`))))
    const summary = readFileSync(out('summary.md'), 'utf8')
    expect(summary).toContain('| A：Claude Code だけ | 4 | 4/4 | 100% | 0 |')
    expect(summary).toContain('| D：Codex が書いて、Claude（API）がレビュー | 4 | 2/4 | 50% | 2 |')
    expect(summary).toContain('| add-clamp | 2/2 | 0/2 | 2/2 |')

    // ---- レビューの指摘を、差分と並べたもの ----
    const review = readFileSync(out('reviews', 'fix-sum__D__1.md'), 'utf8')
    expect(review).toContain('### 指摘 1')
    expect(review).toContain('この指摘のファイル（src/math.js）の差分：')
    expect(review).toContain('-exports.add = (a, b) => a + b')
    expect(review).toContain('既存のテストを壊したか：壊した')
    expect(readFileSync(out('patches', 'add-clamp__A__1.diff'), 'utf8')).toContain('+exports.clamp = (value, min, max)')

    // ---- SWE-Bench Pro の公式の評価に渡すファイル：組み合わせと回ごとに1つ。形は [{ instance_id, patch, prefix }] ----
    const predictionFiles = readdirSync(out()).filter((name) => name.startsWith('swebench_pro_predictions.')).sort()
    expect(predictionFiles).toEqual(['A', 'C', 'D'].flatMap((arm) => [1, 2].map((n) => `swebench_pro_predictions.${arm}.r${n}.json`)))
    const predictions = readJson(out('swebench_pro_predictions.A.r1.json'))
    expect(predictions).toEqual([{ instance_id: 'instance_demo__fix-sum', patch: readFileSync(out('patches', 'fix-sum__A__1.diff'), 'utf8'), prefix: 'A-r1' }])
    // 差分は、始めたコミットに、git apply で当てられる形（公式の評価は、git apply で当てる）
    const applyDir = work('apply-check')
    await git(dir, ['clone', '--quiet', source, applyDir])
    await git(applyDir, ['apply', '--check', out('patches', 'fix-sum__A__1.diff')])
    await git(applyDir, ['apply', '--check', out('patches', 'fix-sum__D__1.diff')])
  }, 300_000)

  it('--clean：1回終わるたびに、その実行の作業フォルダを片付ける（結果は、残る）', async () => {
    const outcome = await runBench(config, bench({ keepWork: false }), { redo: true, onlyTasks: ['add-clamp'], onlyArms: ['A'] })
    expect(outcome.ran.map((r) => [r.key, r.passed])).toEqual([
      ['add-clamp__A__1', true],
      ['add-clamp__A__2', true],
    ])
    for (const key of ['add-clamp__A__1', 'add-clamp__A__2']) {
      expect([existsSync(work('checkouts', key)), existsSync(work('engine', key)), existsSync(work('grading', key))], key).toEqual([false, false, false])
      expect(existsSync(out('runs', `${key}.json`)) && existsSync(out('patches', `${key}.diff`)) && existsSync(out('reviews', `${key}.md`)), key).toBe(true)
    }
    // ほかの実行の作業フォルダは、そのまま
    expect(existsSync(work('checkouts', 'fix-sum__A__1'))).toBe(true)
    expect(readdirSync(out('runs'))).toHaveLength(12)
    // やり直しで置き換えた、前の結果は、消さずに取ってある（使った額の合計に、数え続ける）
    expect(readdirSync(out('superseded')).map((name) => name.replace(/\.\d+\.json$/, '')).sort()).toEqual(['add-clamp__A__1', 'add-clamp__A__2'])
    expect(outcome.spentUsd).toBeGreaterThan(outcome.results.reduce((sum, r) => sum + r.costUsd, 0))
  }, 120_000)

  it('課題のリポジトリや、始めるコミットが無ければ、動かせなかったこととして残す（次に、やり直せる）', async () => {
    const broken = { ...config, outDir: 'results-broken', workDir: 'work-broken', tasks: [{ ...config.tasks[0], baseCommit: 'f'.repeat(40) }] }
    const wb = createWorkbench({ config: broken, configDir: dir, openEngine: fakeEngineOpener(broken, { respond }), log: () => undefined })
    const outcome = await runBench(broken, wb, { onlyArms: ['A'], trial: true })
    expect(outcome.ran).toHaveLength(1)
    expect(outcome.ran[0]).toMatchObject({ harnessError: true, status: 'not_started', passed: null, error: { kind: 'harness_error' } })
    expect(outcome.ran[0].error.detail).toContain('baseCommit')
  }, 60_000)
})
