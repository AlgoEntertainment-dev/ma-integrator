import type { BenchArm, BenchConfig, BenchTask } from './config'
import type { RunResult } from './result'

// どの課題を、どの組み合わせで、何回動かすか（実行の一覧）。それと、費用の上限の判定、試験運転からの見込み。
// 状態は持たない。数えるだけ。

/** 1回ぶんの実行 */
export interface RunSpec {
  /** 結果のファイルの名前に使う（課題__組み合わせ__回） */
  key: string
  task: BenchTask
  arm: BenchArm
  /** 何回目か（1 から） */
  repeat: number
}

export const runKey = (taskId: string, armId: string, repeat: number): string => `${taskId}__${armId}__${repeat}`

export interface MatrixOptions {
  /** 試験運転：最初の課題（trialTasks 個）だけを、どの組み合わせも1回ずつ */
  trial?: boolean
  trialTasks?: number
  /** この名前の課題・組み合わせだけ */
  onlyTasks?: string[]
  onlyArms?: string[]
}

/**
 * 実行の一覧を、動かす順に並べる：課題ごとに、1回目を全部の組み合わせで、次に2回目を…という順。
 * 組み合わせを交互に動かすので、時間帯による違い（混み具合など）が、1つの組み合わせに片寄らない
 */
export function matrix(config: BenchConfig, options: MatrixOptions = {}): RunSpec[] {
  const wantTask = (t: BenchTask): boolean => !options.onlyTasks?.length || options.onlyTasks.includes(t.id)
  const arms = config.arms.filter((a) => !options.onlyArms?.length || options.onlyArms.includes(a.id))
  let tasks = config.tasks.filter(wantTask)
  if (options.trial) tasks = tasks.slice(0, Math.max(1, Math.round(options.trialTasks ?? 1)))
  const repeats = options.trial ? 1 : config.repeats
  const specs: RunSpec[] = []
  for (const task of tasks) {
    for (let repeat = 1; repeat <= repeats; repeat++) {
      for (const arm of arms) specs.push({ key: runKey(task.id, arm.id, repeat), task, arm, repeat })
    }
  }
  return specs
}

/**
 * 済んだ実行か（途中からやり直すときに、飛ばす）。
 * 「動かせなかった」結果（キーが無い・エージェントが見つからない、など。harnessError）は、済んだことにしない（直したあと、もう一度動かす）
 */
export const isFinished = (result: RunResult | undefined): boolean => !!result && !result.harnessError

/** これから動かす実行（済んだものを除く。redo なら、全部） */
export function pending(specs: RunSpec[], results: RunResult[], redo = false): RunSpec[] {
  if (redo) return specs
  const done = new Set(results.filter(isFinished).map((r) => r.key))
  return specs.filter((s) => !done.has(s.key))
}

// ---- 費用 ----

/** 結果の費用（トークン数×単価）。単価が分からなかった実行は、ツールが知らせた額。それも無ければ、1回の上限（多めに数える） */
export function chargedUsd(result: RunResult, perRunUsd: number): number {
  if (typeof result.costUsd === 'number') return result.costUsd
  if (typeof result.reportedCostUsd === 'number') return result.reportedCostUsd
  // 動かせなかった実行は、費用がかかっていない
  return result.harnessError ? 0 : perRunUsd
}

/** ここまでに使った額（結果の置き場所にある、全部の実行の合計） */
export const spentUsd = (results: RunResult[], perRunUsd: number): number => results.reduce((sum, r) => sum + chargedUsd(r, perRunUsd), 0)

const mean = (values: number[]): number => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length)

export function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export { mean }

/**
 * 次の1回の、費用の見込み：同じ組み合わせの、済んだ実行の平均。無ければ、済んだ実行ぜんぶの平均。それも無ければ、1回の上限。
 * どの場合も、1回の上限は超えない（1回の上限で、止まるため）
 */
export function estimateRunUsd(armId: string, results: RunResult[], perRunUsd: number): number {
  const ran = results.filter((r) => !r.harnessError)
  const same = ran.filter((r) => r.armId === armId)
  const basis = same.length > 0 ? same : ran
  if (basis.length === 0) return perRunUsd
  return Math.min(perRunUsd, mean(basis.map((r) => chargedUsd(r, perRunUsd))))
}

export type Admission = { ok: true; spentUsd: number; estimateUsd: number } | { ok: false; spentUsd: number; estimateUsd: number; reason: 'total_cap' }

/** 次の1回を、始めてよいか：ここまでの合計＋次の1回の見込みが、全体の上限を超えるなら、始めない */
export function admit(spec: RunSpec, results: RunResult[], cost: BenchConfig['cost']): Admission {
  const spent = spentUsd(results, cost.perRunUsd)
  const estimate = estimateRunUsd(spec.arm.id, results, cost.perRunUsd)
  // 浮動小数の誤差で、ちょうど収まる実行を止めないための余裕
  return spent + estimate > cost.totalUsd + 1e-9 ? { ok: false, spentUsd: spent, estimateUsd: estimate, reason: 'total_cap' } : { ok: true, spentUsd: spent, estimateUsd: estimate }
}

// ---- 試験運転からの見込み ----

export interface ArmProjection {
  armId: string
  label: string
  /** 見込みのもとにした実行の数 */
  samples: number
  /** 1回あたりの費用と時間（平均）。済んだ実行が無ければ null */
  perRunUsd: number | null
  perRunMs: number | null
  /** 全部（課題×回数）を動かしたときの見込み */
  runs: number
  totalUsd: number | null
  totalMs: number | null
}

export interface Projection {
  arms: ArmProjection[]
  /** 全部の実行の数と、見込みの合計（見込みの出せない組み合わせがあれば null） */
  runs: number
  totalUsd: number | null
  totalMs: number | null
  /** 全体の上限に、収まる見込みか（見込みが出せなければ null） */
  withinTotalCap: boolean | null
}

/** 済んだ実行（試験運転など）から、全部を動かしたときの費用と時間を見込む */
export function project(config: BenchConfig, results: RunResult[]): Projection {
  const ran = results.filter((r) => !r.harnessError)
  const arms = config.arms.map((arm): ArmProjection => {
    const samples = ran.filter((r) => r.armId === arm.id)
    const runs = config.tasks.length * config.repeats
    const perRunUsd = samples.length > 0 ? mean(samples.map((r) => chargedUsd(r, config.cost.perRunUsd))) : null
    const perRunMs = samples.length > 0 ? mean(samples.map((r) => r.durationMs)) : null
    return { armId: arm.id, label: arm.label, samples: samples.length, perRunUsd, perRunMs, runs, totalUsd: perRunUsd === null ? null : perRunUsd * runs, totalMs: perRunMs === null ? null : perRunMs * runs }
  })
  const known = arms.every((a) => a.totalUsd !== null)
  const totalUsd = known ? arms.reduce((sum, a) => sum + (a.totalUsd ?? 0), 0) : null
  const totalMs = known ? arms.reduce((sum, a) => sum + (a.totalMs ?? 0), 0) : null
  return { arms, runs: arms.reduce((sum, a) => sum + a.runs, 0), totalUsd, totalMs, withinTotalCap: totalUsd === null ? null : totalUsd <= config.cost.totalUsd }
}
