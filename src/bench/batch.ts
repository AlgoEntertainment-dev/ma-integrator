import type { Conversation, RunRecord } from '../app/types'
import type { BenchConfig, BenchTask } from './config'
import { costOf, priceLookup, tokensOf } from './cost'
import { admit, isFinished, matrix, project, spentUsd, type MatrixOptions, type Projection, type RunSpec } from './matrix'
import { resultsCsv, reviewMarkdown, sortResults, summaryMarkdown, swebenchProFiles } from './report'
import { buildResult, workBranches, type CommandOutcome, type GradeOutcome, type RunResult } from './result'
import { runSession, type EngineDriver, type SessionCapture, type SessionTiming } from './session'

// 比較検証を、まとめて回す：実行の一覧を、順に1つずつ動かし、終わるたびに結果を保存する。
// ファイル・git・子プロセスに触れる部分は、Workbench（Node の側）に任せる。ここは、順番と、止める判断だけ。

/** 使い捨ての作業フォルダ（その実行のためだけに作った、リポジトリのコピー） */
export interface Checkout {
  /** エンジンの設定での、作業場所の名前 */
  workspace: string
  path: string
}

/** ファイル・git・エンジンの起動を受け持つ側（Node）。テストでは、にせものを渡す */
export interface Workbench {
  /** 指示の文章を読む（instruction か、instructionFile） */
  instruction(task: BenchTask): Promise<string>
  /** 使い捨ての作業フォルダを用意する：課題のリポジトリを、始めるコミットで、新しく写す（リモートは、外す） */
  prepare(spec: RunSpec): Promise<Checkout>
  /** その作業フォルダだけを作業場所にした、エンジンを起動する */
  open(spec: RunSpec, checkout: Checkout): Promise<EngineDriver>
  /** 始める前（始めたコミット）の、公開のテストの結果。公開のテストが無ければ null（課題ごとに1回だけ動かして、覚えておく） */
  baseline(task: BenchTask): Promise<CommandOutcome | null>
  /** 採点：別の新しいコピーに、作業のブランチを合わせ、差分を取り、公開のテスト → 隠しておいたテストを写して採点、の順に動かす */
  grade(spec: RunSpec, checkout: Checkout, branches: string[]): Promise<GradeOutcome>
  /**
   * 1回ぶんの結果を、保存する（結果の JSON・差分・レビューの指摘と差分を並べたもの）。途中で止まっても、壊れたファイルが残らない書き方で。
   * 同じ実行の、前の結果があれば、消さずに、置き換えられたものとして取っておく（superseded で読める）
   */
  save(result: RunResult, patch: string, review: string): Promise<void>
  /** 保存してある結果を、全部読む */
  load(): Promise<RunResult[]>
  /** やり直しで置き換えられた、前の結果（費用の合計にだけ、数える。やり直しても、使ったお金は、戻らないため） */
  superseded(): Promise<RunResult[]>
  /** 保存してある差分を読む（無ければ undefined） */
  patch(key: string): Promise<string | undefined>
  /** まとめのファイルを書く（名前 → 中身） */
  report(files: Record<string, string>): Promise<void>
  /** その実行の作業フォルダを片付ける（残す設定なら、何もしない） */
  cleanup(spec: RunSpec, checkout: Checkout | undefined): Promise<void>
  /** 進み具合を、人に知らせる */
  log(line: string): void
  now(): number
}

export interface BatchOptions extends MatrixOptions {
  /** 済んだ実行も、やり直す */
  redo?: boolean
  /** true を返したら、次の実行を始めずに、やめる（Ctrl+C など） */
  shouldStop?(): boolean
  /** いま動かしているエンジンを、止められるように渡す（Ctrl+C で、すぐ止めるため） */
  onDriver?(driver: EngineDriver | undefined): void
  timing?: Partial<SessionTiming>
}

export interface BatchOutcome {
  /** 今回動かした実行（結果） */
  ran: RunResult[]
  /** 済んでいたので、飛ばした数 */
  skipped: number
  /** 始めなかった実行の数と、その理由 */
  notStarted: number
  stoppedBy?: 'total_cap' | 'interrupted'
  /** 結果の置き場所にある、全部の結果 */
  results: RunResult[]
  spentUsd: number
  projection: Projection
}

/** まとめのファイル（results.csv・results.json・summary.md・SWE-Bench Pro に渡すファイル）を、保存してある結果から作り直す */
export async function writeReports(config: BenchConfig, wb: Workbench, results: RunResult[], superseded?: RunResult[]): Promise<void> {
  const sorted = sortResults(results, config)
  const past = superseded ?? (await wb.superseded())
  const patches = new Map<string, string>()
  for (const r of sorted) {
    if (!r.swebenchPro || r.harnessError) continue
    const patch = await wb.patch(r.key)
    if (patch !== undefined) patches.set(r.key, patch)
  }
  const files: Record<string, string> = {
    'results.csv': resultsCsv(sorted),
    'results.json': `${JSON.stringify({ version: 1, generatedAt: new Date(wb.now()).toISOString(), runs: sorted }, null, 2)}\n`,
    'summary.md': summaryMarkdown(config, sorted, new Date(wb.now()).toISOString(), spentUsd([...sorted, ...past], config.cost.perRunUsd)),
  }
  for (const [name, predictions] of Object.entries(swebenchProFiles(sorted, (key) => patches.get(key)))) files[name] = `${JSON.stringify(predictions, null, 2)}\n`
  await wb.report(files)
}

/** 1回ぶん：作業フォルダの用意 → エンジンで実行 → 採点 → 結果を組み立てる（保存は、呼んだ側） */
async function runOne(config: BenchConfig, wb: Workbench, spec: RunSpec, options: BatchOptions): Promise<{ result: RunResult; patch: string } | 'interrupted'> {
  const startedAt = wb.now()
  let checkout: Checkout | undefined
  let driver: EngineDriver | undefined
  let capture: SessionCapture | undefined
  let grade: GradeOutcome | null = null
  let baseline: CommandOutcome | null = null
  let instruction = ''
  let harness: { kind: string; detail: string } | undefined
  try {
    instruction = await wb.instruction(spec.task)
    baseline = await wb.baseline(spec.task)
    checkout = await wb.prepare(spec)
    driver = await wb.open(spec, checkout)
    options.onDriver?.(driver)
    capture = await runSession(driver, {
      spec,
      config,
      instruction,
      workspace: checkout.workspace,
      now: wb.now,
      ...(options.timing ? { timing: options.timing } : {}),
      // ここまでの費用（トークン数×単価）。単価が分からないモデルがあれば、分かったぶんだけ
      costSoFar: (conv: Conversation, run: RunRecord, context) => {
        const tokens = tokensOf(conv, run, { agentModels: config.agentModels, agentVersions: Object.fromEntries(context.agents.map((a) => [a.kind, a.version])) })
        return costOf(tokens.lines, priceLookup(config.prices, context.models)).pricedUsd
      },
    })
  } catch (err) {
    harness = { kind: 'harness_error', detail: err instanceof Error ? err.message : String(err) }
  } finally {
    options.onDriver?.(undefined)
    // エンジンを止める（動いているエージェントも、止まる）。採点は、エンジンを止めてから
    await driver?.close().catch(() => undefined)
  }
  // 途中でやめたとき（Ctrl+C）は、結果を保存しない（次に動かすとき、この実行から、やり直す）
  if (options.shouldStop?.()) {
    await wb.cleanup(spec, checkout).catch(() => undefined)
    return 'interrupted'
  }
  if (!capture) capture = { agents: [], engine: { name: '', version: '' }, models: {}, interventions: 0, autoApprovals: 0, capStopped: false, timedOut: false, harnessError: true, error: harness }
  // 採点：実行が、最後まで行かなかったときも、作業のブランチがあれば、採点する（時間切れなどの、途中までの成果）
  if (checkout && capture.run && !capture.harnessError) {
    try {
      grade = await wb.grade(spec, checkout, workBranches(capture.run))
    } catch (err) {
      capture = { ...capture, harnessError: true, error: { kind: 'grading_failed', detail: err instanceof Error ? err.message : String(err) } }
    }
  }
  const result = buildResult({ spec, config, capture, grade, baseline, instruction, startedAt, finishedAt: wb.now() })
  await wb.cleanup(spec, checkout).catch(() => undefined)
  return { result, patch: grade?.patch ?? '' }
}

const outcomeText = (r: RunResult): string => {
  if (r.harnessError) return `動かせませんでした（${r.error?.kind ?? '理由は不明'}${r.error?.detail ? `：${r.error.detail.replace(/\s+/g, ' ').slice(0, 200)}` : ''}）`
  const grade = r.passed === null ? '採点なし' : r.passed ? '合格' : '不合格'
  const cost = r.costUsd === null ? '費用は不明' : `$${r.costUsd.toFixed(4)}`
  return `${grade}・${r.status}・${cost}・${(r.durationMs / 1000).toFixed(1)}秒${r.brokeExisting ? '・既存のテストを壊した' : ''}${r.interventions > 0 ? `・介入 ${r.interventions}` : ''}`
}

/**
 * 実行の一覧を、順に動かす。
 * - 済んだ実行は、飛ばす（途中で止まっても、続きから動かせる）
 * - 始める前に、ここまでの合計＋次の1回の見込みが、全体の上限を超えるなら、そこでやめる
 * - 1回終わるたびに、結果を保存して、まとめを作り直す
 */
export async function runBench(config: BenchConfig, wb: Workbench, options: BatchOptions = {}): Promise<BatchOutcome> {
  const specs = matrix(config, options)
  let results = await wb.load()
  // やり直しで置き換えられた結果のぶんも、使った額に数える
  const past = await wb.superseded()
  const done = options.redo ? [] : specs.filter((s) => isFinished(results.find((r) => r.key === s.key)))
  const todo = specs.filter((s) => !done.includes(s))
  const ran: RunResult[] = []
  let stoppedBy: BatchOutcome['stoppedBy']
  wb.log(`実行は、全部で ${specs.length} 回。済んでいるのは ${done.length} 回、これから動かすのは ${todo.length} 回です。`)
  for (const [i, spec] of todo.entries()) {
    if (options.shouldStop?.()) {
      stoppedBy = 'interrupted'
      break
    }
    // やり直すときも、前の結果のぶんは、使った額に入れたまま考える（使ったお金は、戻らない）
    const previous = results.find((r) => r.key === spec.key)
    const others = results.filter((r) => r.key !== spec.key)
    const admission = admit(spec, [...results, ...past], config.cost)
    if (!admission.ok) {
      stoppedBy = 'total_cap'
      wb.log(`全体の上限（$${config.cost.totalUsd}）を超えそうなので、ここでやめます（ここまで $${admission.spentUsd.toFixed(4)}、次の1回の見込み $${admission.estimateUsd.toFixed(4)}）。`)
      break
    }
    wb.log(`[${i + 1}/${todo.length}] ${spec.key}（${spec.arm.label}）を始めます。`)
    const outcome = await runOne(config, wb, spec, options)
    if (outcome === 'interrupted') {
      stoppedBy = 'interrupted'
      break
    }
    const { result, patch } = outcome
    await wb.save(result, patch, reviewMarkdown(result, patch))
    if (previous) past.push(previous)
    results = [...others, result]
    ran.push(result)
    await writeReports(config, wb, results, past)
    wb.log(`[${i + 1}/${todo.length}] ${spec.key}：${outcomeText(result)}`)
  }
  if (ran.length === 0) await writeReports(config, wb, results, past)
  const projection = project(config, results)
  return { ran, skipped: done.length, notStarted: todo.length - ran.length, ...(stoppedBy ? { stoppedBy } : {}), results, spentUsd: spentUsd([...results, ...past], config.cost.perRunUsd), projection }
}
