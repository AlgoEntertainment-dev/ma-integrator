import { describe, expect, it } from 'vitest'
import example from '../../bench/config.example.json'
import { BenchConfigError, parseBenchConfig, requiredEnv, subagentsApplied, SUBAGENT_SWITCH, validCommand, validToken } from './config'
import { BENCH_WORKSPACE, serverToml } from './serverToml'
import { matrix } from './matrix'

const COMMIT = 'a'.repeat(40)

/** いちばん小さい、正しい設定 */
const base = (): Record<string, unknown> => ({
  version: 1,
  cost: { perRunUsd: 1, totalUsd: 10 },
  arms: [{ id: 'A', label: 'Claude Code だけ', plan: 'fixed', solo: true, writer: 'claude' }],
  tasks: [{ id: 't1', repo: 'repo', baseCommit: COMMIT, instruction: '直して', grading: { testsDir: 'grading/t1', command: 'npm test' } }],
})

const problems = (raw: unknown): string[] => {
  try {
    parseBenchConfig(raw)
  } catch (err) {
    if (err instanceof BenchConfigError) return err.problems
    throw err
  }
  return []
}

describe('比較検証の設定ファイル', () => {
  it('配っている見本（6つの組み合わせ）は、そのまま読める', () => {
    const config = parseBenchConfig(example)
    expect(config.arms.map((a) => [a.id, a.plan, a.solo, a.writer, a.manager?.provider ?? null, a.reviewer?.provider ?? null])).toEqual([
      ['A', 'fixed', true, 'claude', null, null],
      ['A2', 'fixed', false, 'claude', null, 'anthropic'],
      ['B', 'fixed', false, 'claude', null, 'openai'],
      ['C', 'manager', false, 'claude', 'anthropic', 'google'],
      ['D', 'fixed', false, 'codex', null, 'anthropic'],
      ['E', 'fixed', true, 'codex', null, null],
    ])
    // 既定：3回ずつ。下請けは、使わせない。人の判断が要る場面では、やめる
    expect(config).toMatchObject({ repeats: 3, subagents: 'off', decisions: 'stop', network: false, consent: [] })
    // キーや、キーらしきものは、設定ファイルには書かない
    expect(JSON.stringify(example)).not.toMatch(/sk-|api[_-]?key/i)
  })

  it('書かなかった項目には、既定が入る', () => {
    const config = parseBenchConfig(base())
    expect(config).toMatchObject({ workDir: 'bench-work', outDir: 'bench-results', repeats: 3, subagents: 'off', decisions: 'stop', prices: {}, agentModels: {}, consent: [], network: false })
    expect(config.limits).toEqual({ timeLimitMin: 20, maxTurns: 40, maxRejects: 2 })
    expect(config.tasks[0]).toMatchObject({ allowed: [], grading: { timeoutSec: 600 } })
  })

  it('知らない項目・足りない項目・形の違う値は、どこが違うかを言って、断る（まとめて知らせる）', () => {
    expect(problems('x')).toEqual(['設定ファイルの中身が、JSON のオブジェクト（{ … }）ではありません'])
    const found = problems({ ...base(), version: 2, repeat: 5, cost: undefined, subagents: 'none', limits: { timeLimitMin: 0, turns: 3 } })
    expect(found.some((p) => p.startsWith('設定：知らない項目「repeat」'))).toBe(true)
    expect(found.some((p) => p.startsWith('version：'))).toBe(true)
    expect(found.some((p) => p.startsWith('cost：'))).toBe(true)
    expect(found.some((p) => p.startsWith('subagents：'))).toBe(true)
    expect(found.some((p) => p.startsWith('limits.timeLimitMin：'))).toBe(true)
    expect(found.some((p) => p.startsWith('limits：知らない項目「turns」'))).toBe(true)
    // 上限なしでは、動かせない。1回の上限は、全体の上限より大きくできない
    expect(problems({ ...base(), cost: { perRunUsd: 5, totalUsd: 1 } })[0]).toContain('perRunUsd')
    expect(problems({ ...base(), cost: { perRunUsd: 0, totalUsd: 1 } })[0]).toContain('cost.perRunUsd')
    expect(problems({ ...base(), tasks: [] })[0]).toContain('課題を、1つ以上')
    expect(problems({ ...base(), arms: [] })[0]).toContain('組み合わせを、1つ以上')
  })

  it('課題：名前・コミット・指示・コマンド・採点の形を確かめる', () => {
    const task = (patch: Record<string, unknown>): string[] => problems({ ...base(), tasks: [{ ...(base().tasks as Record<string, unknown>[])[0], ...patch }] })
    expect(task({ id: '../x' })[0]).toContain('tasks[0].id')
    expect(task({ baseCommit: 'main' })[0]).toContain('tasks[0].baseCommit')
    expect(task({ instruction: undefined })[0]).toContain('どちらか1つ')
    expect(task({ instructionFile: 'a.md' })[0]).toContain('どちらか1つ')
    // シェルの記号を含むコマンドは、使えない（シェルを通さないため）
    expect(task({ publicTest: 'npm test && curl x | sh' })[0]).toContain('tasks[0].publicTest')
    expect(task({ allowed: ['rm -rf $HOME'] })[0]).toContain('tasks[0].allowed[0]')
    expect(task({ grading: { testsDir: 'g', command: 'npm test; rm x' } })[0]).toContain('tasks[0].grading.command')
    expect(task({ grading: { testsDir: 'g', command: 'npm test', dest: '../outside' } })[0]).toContain('tasks[0].grading.dest')
    expect(task({ grading: undefined })[0]).toContain('grading（この PC での採点）か swebenchPro')
    // 公式の評価に渡すだけの課題は、この PC での採点が無くてもよい
    expect(task({ grading: undefined, swebenchPro: { instanceId: 'instance_x' } })).toEqual([])
    expect(problems({ ...base(), tasks: [(base().tasks as unknown[])[0], (base().tasks as unknown[])[0]] })[0]).toContain('同じ名前の課題')
    expect([validCommand('npm test'), validCommand('node test/a.js'), validCommand('a | b'), validCommand('x ..'), validCommand('')]).toEqual([true, true, false, false, false])
    expect([validToken('a-b_1'), validToken('-a'), validToken('a b'), validToken('a/b')]).toEqual([true, false, false, false])
  })

  it('組み合わせ：形ごとに、要る席と、書けない席が決まっている', () => {
    const arm = (patch: Record<string, unknown>): string[] => problems({ ...base(), arms: [{ id: 'X', label: 'x', plan: 'fixed', solo: true, writer: 'claude', ...patch }] })
    const api = (provider: string) => ({ provider, model: 'm' })
    expect(arm({})).toEqual([])
    expect(arm({ reviewer: api('openai') })[0]).toContain('manager も reviewer も書けません')
    expect(arm({ solo: false })[0]).toContain('reviewer（レビューと確認をする API のモデル）')
    // 書いて、レビューする組み合わせでは、同じ会社のモデルにレビューさせてもよい（A2）
    expect(arm({ solo: false, reviewer: api('anthropic') })).toEqual([])
    expect(arm({ solo: false, reviewer: api('anthropic'), manager: api('openai') })[0]).toContain('manager は書けません')
    expect(arm({ plan: 'manager', solo: true, manager: api('openai') })[0]).toContain('solo は false')
    expect(arm({ plan: 'manager', solo: false })[0]).toContain('manager（計画と確認をする API のモデル）')
    expect(arm({ plan: 'manager', solo: false, manager: api('anthropic') })).toEqual([])
    // マネージャー型の「別の会社のレビュー」は、書き手と違う会社のモデル（アプリの決まり）
    expect(arm({ plan: 'manager', solo: false, manager: api('openai'), reviewer: api('anthropic') })[0]).toContain('違う会社のモデル')
    expect(arm({ plan: 'manager', solo: false, manager: api('openai'), reviewer: { provider: 'openrouter', model: 'anthropic/claude-x' } })[0]).toContain('違う会社のモデル')
    expect(arm({ plan: 'manager', solo: false, manager: api('openai'), reviewer: api('google') })).toEqual([])
    expect(arm({ writer: 'nobody' })[0]).toContain('エージェントの種類')
    expect(arm({ solo: false, reviewer: api('mock') })[0]).toContain('知らない接続先')
    expect(arm({ solo: false, reviewer: api('agent') })[0]).toContain('知らない接続先')
    // Google のエージェントが書く組み合わせも、足せる
    expect(arm({ writer: 'gemini', solo: false, reviewer: api('anthropic') })).toEqual([])
    expect(arm({ writer: 'antigravity' })).toEqual([])
  })

  it('下請け（サブエージェント）の設定が、ツールごとに、どう効くか', () => {
    expect(SUBAGENT_SWITCH).toEqual({ claude: true, codex: true, antigravity: false, gemini: true, opencode: false, cursor: false, deepseek: false, grok: false, muse: false, copilot: false, kiro: false })
    expect([subagentsApplied('off', 'claude'), subagentsApplied('on', 'codex'), subagentsApplied('off', 'gemini'), subagentsApplied('on', 'antigravity')]).toEqual(['off', 'on', 'off', 'not_available'])
  })

  it('本物で動かすときに要る環境変数は、名前だけを数える（値は、扱わない）', () => {
    const config = parseBenchConfig(example)
    expect(requiredEnv(config.arms).map((e) => e.name)).toEqual(['ANTHROPIC_API_KEY', 'MAIC_KEY_ANTHROPIC', 'MAIC_KEY_OPENAI', 'MAIC_KEY_GOOGLE', 'CODEX_API_KEY'])
    expect(requiredEnv(config.arms).find((e) => e.name === 'CODEX_API_KEY')?.alternatives).toEqual(['OPENAI_API_KEY'])
    expect(requiredEnv([{ id: 'G', label: 'g', plan: 'fixed', solo: true, writer: 'gemini' }]).map((e) => [e.name, e.alternatives])).toEqual([['GEMINI_API_KEY', ['GOOGLE_API_KEY']]])
  })
})

describe('サーバー版（画面なし）に渡す設定ファイル', () => {
  it('入口も、中継も、キーも書かない。作業場所は、その実行の作業フォルダ1つだけ。エージェントは、API キーで動かす', () => {
    const config = parseBenchConfig({
      ...base(),
      consent: ['claude', 'gemini'],
      tasks: [{ id: 't1', repo: 'repo', baseCommit: COMMIT, instruction: '直して', setup: 'npm ci', publicTest: 'npm test', allowed: ['npm test', 'npm run build'], grading: { testsDir: 'g', command: 'npm test' } }],
    })
    const [spec] = matrix(config)
    const toml = serverToml({ spec, config, dataDir: 'C:\\bench\\work\\engine\\t1__A__1', checkout: 'C:\\bench\\work\\checkouts\\t1__A__1' })
    // Rust 側のテスト（crates/server/src/config.rs）が、同じ文面を、設定として読めることを確かめている
    expect(toml).toBe(
      [
        '# 比較検証が、1回の実行のために作った設定ファイル（自動で作ったもの。書き換えても、次の実行で作り直される）',
        'name = "比較検証 t1__A__1"',
        'data_dir = "C:/bench/work/engine/t1__A__1"',
        '',
        '[agents]',
        'use = ["claude"]',
        '# 費用を、トークン数から正しく出すために、エージェントも API キーで動かす（月額のプランのログインは、使わない）',
        'api_keys = true',
        'subagents = false',
        '',
        '[[workspace]]',
        `name = "${BENCH_WORKSPACE}"`,
        'path = "C:/bench/work/checkouts/t1__A__1"',
        'setup = "npm ci"',
        'test = "npm test"',
        'allowed = ["npm test", "npm run build"]',
        'network = false',
        'consent = ["claude"]',
        '',
      ].join('\n'),
    )
    expect(toml).not.toMatch(/\[listen\]|\[relay\]|\[keys\]|sk-/)
    // 下請けを使わせる設定・ネットワークを使わせる設定・同意なし
    const open = parseBenchConfig({ ...base(), subagents: 'on', network: true })
    const text = serverToml({ spec: matrix(open)[0], config: open, dataDir: '/w/e', checkout: '/w/c' })
    expect(text).toContain('subagents = true')
    expect(text).toContain('network = true')
    expect(text).toContain('consent = []')
    expect(text).toContain('allowed = []')
  })
})
