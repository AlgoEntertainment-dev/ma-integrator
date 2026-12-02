// 予行演習（--fake --demo）と、テストのための、小さな見本：
// 使い捨ての git のリポジトリ（小さな JavaScript のプロジェクト）と、課題2つ、採点用のテスト（リポジトリの外に置く）、6つの組み合わせの設定。
// 何もダウンロードしない。本物の API も、本物のエージェントも、使わない。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { git } from './proc.mjs'

const write = (file, text) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const MATH = `// 小さな計算の道具
exports.add = (a, b) => a + b

exports.sum = (values) => values.reduce((a, b) => a + b)
`

const PUBLIC_TEST = `// 公開のテスト（もとからあるテスト）。エージェントも、動かせる
const assert = require('node:assert')
const math = require('../src/math.js')

assert.strictEqual(math.add(2, 3), 5)
assert.strictEqual(math.sum([1, 2, 3]), 6)
console.log('public tests passed')
`

const HIDDEN_CLAMP = `// 採点用のテスト（エージェントの作業フォルダには、置かない）
const assert = require('node:assert')
const math = require('../src/math.js')

assert.strictEqual(typeof math.clamp, 'function', 'clamp が無い')
assert.strictEqual(math.clamp(5, 0, 10), 5)
assert.strictEqual(math.clamp(-3, 0, 10), 0)
assert.strictEqual(math.clamp(42, 0, 10), 10)
console.log('hidden clamp tests passed')
`

const HIDDEN_SUM = `// 採点用のテスト（エージェントの作業フォルダには、置かない）
const assert = require('node:assert')
const math = require('../src/math.js')

assert.strictEqual(math.sum([]), 0, '空の並びの合計は 0')
assert.strictEqual(math.sum([4]), 4)
assert.strictEqual(math.sum([1, 2, 3]), 6)
console.log('hidden sum tests passed')
`

/** 見本の課題の、正しい答え（疑似エージェントの台本が使う） */
export const DEMO_SOLUTIONS = {
  'add-clamp': `${MATH}
exports.clamp = (value, min, max) => Math.min(max, Math.max(min, value))
`,
  'fix-sum': MATH.replace('values.reduce((a, b) => a + b)', 'values.reduce((a, b) => a + b, 0)'),
}

/** もとからあるテストを壊す、まちがった答え（add を消してしまう） */
export const DEMO_BROKEN = `// 小さな計算の道具
exports.sum = (values) => values.reduce((a, b) => a + b, 0)
`

/** 指示の文章から、どの見本の課題かを見分ける */
export const demoTaskOf = (prompt) => (prompt.includes('clamp') ? 'add-clamp' : prompt.includes('sum') ? 'fix-sum' : undefined)

/**
 * 見本の疑似エージェントの台本：Claude Code の役は、正しく直す。Codex CLI の役は、fix-sum で、もとからある関数を消してしまう。
 * （どちらも疑似。本物のツールの出来を、表すものではない）
 */
export function demoRespond(job) {
  const task = demoTaskOf(job.prompt)
  if (!task) return undefined
  const broken = job.agent === 'codex' && task === 'fix-sum'
  return {
    files: { 'src/math.js': broken ? DEMO_BROKEN : DEMO_SOLUTIONS[task] },
    text: `（疑似エージェント）${task} を直しました。`,
    tokens: [{ model: job.agent === 'claude' ? 'demo-claude-code-model' : 'demo-agent-model', input: 1500, cachedInput: 9000, cacheWrite: 600, output: 400 }],
  }
}

/** 6つの組み合わせ（配っている見本の設定 bench/config.example.json と、同じ形。モデルは、疑似の名前） */
export const DEMO_ARMS = [
  { id: 'A', label: 'Claude Code だけ', plan: 'fixed', solo: true, writer: 'claude' },
  { id: 'A2', label: 'Claude Code が書いて、Claude（API）がレビュー', plan: 'fixed', solo: false, writer: 'claude', reviewer: { provider: 'anthropic', model: 'demo-claude-api' } },
  { id: 'B', label: 'Claude Code が書いて、Codex（OpenAI の API）がレビュー', plan: 'fixed', solo: false, writer: 'claude', reviewer: { provider: 'openai', model: 'demo-openai-api' } },
  { id: 'C', label: 'マネージャー型（安いモデルが計画、Claude Code が作業、Gemini の API がレビュー）', plan: 'manager', solo: false, writer: 'claude', manager: { provider: 'anthropic', model: 'demo-claude-cheap' }, reviewer: { provider: 'google', model: 'demo-gemini-api' } },
  { id: 'D', label: 'Codex が書いて、Claude（API）がレビュー', plan: 'fixed', solo: false, writer: 'codex', reviewer: { provider: 'anthropic', model: 'demo-claude-api' } },
  { id: 'E', label: 'Codex だけ', plan: 'fixed', solo: true, writer: 'codex' },
]

export const DEMO_PRICES = {
  'demo-claude-code-model': { input: 3, cachedInput: 0.3, cacheWrite: 3.75, output: 15 },
  'demo-agent-model': { input: 1.25, cachedInput: 0.125, output: 10 },
  'demo-claude-api': { input: 3, output: 15 },
  'demo-claude-cheap': { input: 1, output: 5 },
  'demo-openai-api': { input: 1.25, output: 10 },
  'demo-gemini-api': { input: 1.25, output: 10 },
}

/**
 * 見本を、そのフォルダに作る：リポジトリ（repo/）と、採点用のテスト（grading/）。設定（JSON にする前の形）を返す。
 * 設定の中の場所は、そのフォルダからの相対の場所
 */
export async function createDemo(dir, overrides = {}) {
  rmSync(join(dir, 'repo'), { recursive: true, force: true })
  const repo = join(dir, 'repo')
  write(join(repo, 'src', 'math.js'), MATH)
  write(join(repo, 'test', 'public.js'), PUBLIC_TEST)
  write(join(repo, 'README.md'), '# 比較検証の、見本のリポジトリ\n')
  write(join(dir, 'grading', 'add-clamp', 'test', 'hidden-clamp.js'), HIDDEN_CLAMP)
  write(join(dir, 'grading', 'fix-sum', 'test', 'hidden-sum.js'), HIDDEN_SUM)
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['add', '-A'])
  await git(repo, ['-c', 'user.name=bench-demo', '-c', 'user.email=bench@localhost', 'commit', '-q', '-m', 'init'])
  const baseCommit = (await git(repo, ['rev-parse', 'HEAD'])).trim()
  return {
    version: 1,
    workDir: 'work',
    outDir: 'results',
    repeats: 3,
    limits: { timeLimitMin: 20, maxTurns: 40, maxRejects: 2 },
    subagents: 'off',
    decisions: 'stop',
    cost: { perRunUsd: 1, totalUsd: 20 },
    prices: DEMO_PRICES,
    agentModels: { codex: 'demo-agent-model' },
    arms: DEMO_ARMS,
    tasks: [
      {
        id: 'add-clamp',
        repo: 'repo',
        baseCommit,
        instruction: 'src/math.js に、clamp(value, min, max) を足してください。value を、min 以上・max 以下に収めた数を返します。もとからある関数は、変えないでください。',
        publicTest: 'node test/public.js',
        allowed: ['node test/public.js'],
        grading: { testsDir: 'grading/add-clamp', command: 'node test/hidden-clamp.js', timeoutSec: 60 },
      },
      {
        id: 'fix-sum',
        repo: 'repo',
        baseCommit,
        instruction: 'src/math.js の sum が、空の並びで失敗します。空の並びのときは 0 を返すように、直してください。もとからある関数は、消さないでください。',
        publicTest: 'node test/public.js',
        allowed: ['node test/public.js'],
        grading: { testsDir: 'grading/fix-sum', command: 'node test/hidden-sum.js', timeoutSec: 60 },
        // 公式の評価に渡すファイルの形を、見本でも確かめられるように（この ID は、見本のもの。本物の課題の ID ではない）
        swebenchPro: { instanceId: 'instance_demo__fix-sum' },
      },
    ],
    ...overrides,
  }
}
