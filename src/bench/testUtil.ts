import type { AgentJob, FakeAgentScript, MockReply } from '../engine'
import { devAgents, type DevAgents, type DevAgentsOptions } from '../platform/devAgents'
import type { Checkout, Workbench } from './batch'
import type { BenchConfig } from './config'
import { createFakeEngine, type FakeBackend, type FakeCall, type FakeEngine } from './fakeEngine'
import type { RunSpec } from './matrix'
import type { CommandOutcome, GradeOutcome, RunResult } from './result'

// テスト用：ファイルにも git にも触れない、まとめて回す仕組みの相手（メモリの中だけ）。
// エージェントは、疑似（メモリの中で、差分を作るだけ）。本物の git を使う確かめは、scripts/bench のテストにある。

/** メモリの中の疑似エージェントを、疑似のエンジンの奥として使う */
export function memoryBackend(options: DevAgentsOptions & { kinds?: string[] } = {}): FakeBackend & { dev: DevAgents } {
  const kinds = options.kinds ?? ['claude', 'codex']
  const candidates = [
    { kind: 'claude' as const, program: 'fake-claude', version: '疑似 2.1.0', isolated: true },
    { kind: 'codex' as const, program: 'fake-codex', version: '疑似 0.150.0', isolated: true },
    { kind: 'gemini' as const, program: 'fake-gemini', version: '疑似 0.40.0', isolated: true },
  ].filter((c) => kinds.includes(c.kind))
  const dev = devAgents({ delayMs: 1, candidates, registered: candidates.map((c) => c.kind), ...options })
  return {
    dev,
    agents: dev.platform,
    agentList: () => candidates.map(({ kind, version, isolated }) => ({ kind, version, isolated })),
    workspaces: () => [{ name: 'bench', git: true }],
    choose(convId, name) {
      if (name !== 'bench') return null
      dev.setWorkspace(convId, { path: '/bench/checkout', git: true })
      return { path: '/bench/checkout', git: true }
    },
    workspace: dev.workspace,
  }
}

export interface MemoryBenchOptions {
  config: BenchConfig
  /** 疑似エージェントの台本など */
  agents?: DevAgentsOptions & { kinds?: string[] }
  /** モックの接続先の返事の差し替え */
  reply?(call: FakeCall, spec: RunSpec): string | MockReply | undefined
  /** 採点の結果を決める（省くと、書き手が Claude Code なら合格） */
  grade?(spec: RunSpec, branches: string[]): Partial<GradeOutcome>
  /** 始める前の、公開のテストの結果（省くと、合格） */
  baseline?: CommandOutcome | null
  /** 保存してある結果（途中からやり直すときの、前の結果） */
  saved?: RunResult[]
  /** エンジンを起動する前に、失敗させる（準備の失敗の確かめ） */
  failOpen?(spec: RunSpec): string | undefined
}

export interface MemoryBench extends Workbench {
  results: Map<string, RunResult>
  /** やり直しで置き換えられた、前の結果 */
  replaced: RunResult[]
  patches: Map<string, string>
  reviews: Map<string, string>
  reports: Record<string, string>
  logs: string[]
  /** 起動したエンジン（実行ごと） */
  engines: { spec: RunSpec; engine: FakeEngine; backend: FakeBackend & { dev: DevAgents } }[]
  /** 用意した作業フォルダと、採点と、片付けの記録（実行の名前） */
  prepared: string[]
  graded: { key: string; branches: string[] }[]
  cleaned: string[]
}

const passed = (command: string): CommandOutcome => ({ command, passed: true, exitCode: 0, timedOut: false, output: 'ok' })

/** 疑似エージェントの、既定の台本：ファイルを1つ書き、決まったトークン数を知らせる（テストで、費用を確かめられるように） */
export const AGENT_TOKENS = { model: 'agent-model', input: 1000, cachedInput: 4000, cacheWrite: 0, output: 200 }
const defaultScript = (job: AgentJob): FakeAgentScript => ({
  text: `${job.taskId} の作業を終えました。`,
  files: { [`src/${job.taskId}.ts`]: `export const ${job.taskId} = 1\n` },
  testPassed: true,
  tokens: [AGENT_TOKENS],
})

export function memoryBench(options: MemoryBenchOptions): MemoryBench {
  const { config } = options
  const bench: MemoryBench = {
    results: new Map((options.saved ?? []).map((r) => [r.key, r])),
    replaced: [],
    patches: new Map(),
    reviews: new Map(),
    reports: {},
    logs: [],
    engines: [],
    prepared: [],
    graded: [],
    cleaned: [],
    instruction: async (task) => task.instruction ?? `（${task.instructionFile} の中身）`,
    async prepare(spec): Promise<Checkout> {
      bench.prepared.push(spec.key)
      return { workspace: 'bench', path: `/bench/checkouts/${spec.key}` }
    },
    async open(spec) {
      const failure = options.failOpen?.(spec)
      if (failure) throw new Error(failure)
      const backend = memoryBackend({ respond: defaultScript, ...options.agents, kinds: options.agents?.kinds ?? [spec.arm.writer] })
      const engine = await createFakeEngine({
        backend,
        models: [spec.arm.manager, spec.arm.reviewer].filter((m) => !!m),
        prices: config.prices,
        ...(options.reply ? { reply: (call) => options.reply!(call, spec) } : {}),
      })
      bench.engines.push({ spec, engine, backend })
      return engine
    },
    baseline: async (task) => (task.publicTest ? (options.baseline === undefined ? passed(task.publicTest) : options.baseline) : null),
    async grade(spec, _checkout, branches) {
      bench.graded.push({ key: spec.key, branches })
      const patch = `diff --git a/src/${spec.task.id}.ts b/src/${spec.task.id}.ts\n--- a/src/${spec.task.id}.ts\n+++ b/src/${spec.task.id}.ts\n@@ -1 +1,2 @@\n export const a = 1\n+export const by = '${spec.arm.id}'\n`
      return {
        branches,
        merged: true,
        patch,
        files: [`src/${spec.task.id}.ts`],
        additions: 1,
        deletions: 0,
        publicAfter: spec.task.publicTest ? passed(spec.task.publicTest) : null,
        grading: spec.task.grading ? { ...passed(spec.task.grading.command), passed: spec.arm.writer === 'claude' } : null,
        ...options.grade?.(spec, branches),
      }
    },
    async save(result, patch, review) {
      // 前の結果があれば、置き換えられたものとして取っておく
      const previous = bench.results.get(result.key)
      if (previous) bench.replaced.push(previous)
      // 本物と同じく、JSON にして取っておく
      bench.results.set(result.key, JSON.parse(JSON.stringify(result)) as RunResult)
      bench.patches.set(result.key, patch)
      bench.reviews.set(result.key, review)
    },
    load: async () => [...bench.results.values()],
    superseded: async () => [...bench.replaced],
    patch: async (key) => bench.patches.get(key),
    async report(files) {
      bench.reports = { ...files }
    },
    async cleanup(spec) {
      bench.cleaned.push(spec.key)
    },
    log: (line) => void bench.logs.push(line),
    now: () => Date.now(),
  }
  return bench
}
