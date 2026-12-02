import { metricsOf } from '../app/compare'
import { AGENT_LABEL, AGENT_PROVIDER_ID, agentBranch, criteriaOf, parseCrossReview, parseReview, topoOrder, type RunStatus } from '../engine'
import type { Conversation, RunRecord } from '../app/types'
import { subagentsApplied, type BenchConfig } from './config'
import { costOf, priceLookup, tokensOf, type RunCost, type TokenLine } from './cost'
import type { RunSpec } from './matrix'
import { seatsFor, type AgentVersion, type SessionCapture } from './session'

// 1回ぶんの実行の結果（1つの JSON ファイルになる）と、その組み立て。
// API キーや、環境変数の値は、入れない（入れる項目が、そもそも無い）。

/** コマンドを動かした結果（公開のテスト・採点） */
export interface CommandOutcome {
  command: string
  passed: boolean
  exitCode: number | null
  timedOut: boolean
  /** 出力の最後の部分 */
  output: string
}

/** 採点の結果（Node の側が、別の新しいコピーで行う） */
export interface GradeOutcome {
  /** 採点の対象にした、作業のブランチ */
  branches: string[]
  /** 作業のブランチを、1つに合わせられたか（作業が2つ以上あって、ぶつかったら false） */
  merged: boolean
  mergeError?: string
  /** 始めたコミットからの差分（公式の評価に渡すのも、これ） */
  patch: string
  files: string[]
  additions: number
  deletions: number
  /** 公開のテスト：隠しておいたテストを写す前に、動かした結果（無ければ null） */
  publicAfter: CommandOutcome | null
  /** 採点：隠しておいたテストを写してから、動かした結果（この PC で採点しない課題は null） */
  grading: CommandOutcome | null
}

/** レビューの1回ぶん（作業ごと・回ごと） */
export interface ReviewRound {
  taskId: string
  attempt: number
  /** 差分を見直した席の名前と、その指摘 */
  reviewer?: string
  findings: string[]
  summary?: string
  /** 確認（合否）と、その理由。読み取れなかったときは null */
  verdict?: { pass: boolean; reason: string } | null
}

export interface RunResult {
  version: 1
  key: string
  taskId: string
  armId: string
  armLabel: string
  repeat: number
  startedAt: string
  finishedAt: string
  /** エンジンの実行の終わり方。始まらなかったときは not_started */
  status: RunStatus | 'not_started'
  error?: { kind: string; detail?: string }
  /** 動かせなかった（準備の問題）。済んだ実行には数えず、直したあとに、もう一度動かす */
  harnessError: boolean
  /** 採点に合格したか。この PC で採点していなければ null */
  passed: boolean | null
  /** もとからあるテスト（公開のテスト）を、壊したか。分からなければ null（公開のテストが無い・始める前から通っていない） */
  brokeExisting: boolean | null
  grading: CommandOutcome | null
  publicTests: { command?: string; baselinePassed: boolean | null; afterPassed: boolean | null }
  /** 作業のブランチを、1つに合わせられたか */
  merged: boolean
  mergeError?: string
  review: { rounds: ReviewRound[]; findings: number; rejects: number; forced: boolean; acceptedUnverified: boolean }
  /** 費用（米ドル）：トークン数×単価。単価が分からないモデルがあれば null */
  costUsd: number | null
  /** 費用が、1回の上限を超えた */
  overRunCap: boolean
  /** トークン数を知らせなかった呼び出しがあり、費用が、分かったぶんだけになっている */
  costIncomplete: boolean
  unpricedModels: string[]
  costByModel: RunCost['byModel']
  /** ツールと接続先が知らせた費用の合計（別に取っておく。知らせが無ければ null） */
  reportedCostUsd: number | null
  costNotes: string[]
  tokens: TokenLine[]
  /** かかった時間（ミリ秒）。計画の承認などを待っていた時間は、引いてある */
  durationMs: number
  /** 人の判断が要った回数と、計画を自動で承認した回数 */
  interventions: number
  autoApprovals: number
  diff: { files: number; additions: number; deletions: number }
  /** AI を呼んだ回数（エージェントの作業と、API のモデルの呼び出し） */
  calls: number
  /** 使ったモデル：書き手のエージェントが知らせたモデルと、席のモデル */
  models: { writer: { agent: string; reported: string[]; declared?: string }; seats: { part: string; provider: string; model: string }[] }
  /** 道具の版 */
  tools: { engine: { name: string; version: string }; agents: AgentVersion[] }
  /** 下請け（サブエージェント）の設定と、その組み合わせでの効き方（not_available＝そのツールでは、止め方が分からない） */
  subagents: { setting: 'on' | 'off'; applied: 'on' | 'off' | 'not_available' }
  limits: BenchConfig['limits']
  baseCommit: string
  /** 指示の文章の長さ（文字数）。どの組み合わせも、同じ文章を使っていることの、控え */
  instructionChars: number
  swebenchPro?: { instanceId: string }
  /** いっしょに書いたファイル（結果の置き場所からの場所） */
  files: { patch: string; review: string }
}

/** 採点の対象にする、作業のブランチ（計画の順。先行する作業が、先に来る）。作業を始めたものは、途中で終わっていても、対象にする */
export function workBranches(run: RunRecord | undefined): string[] {
  if (!run?.plan || !run.board) return []
  const board = run.board
  return (topoOrder(run.plan) ?? run.plan.tasks)
    .map((task) => board.find((s) => s.taskId === task.id))
    .filter((s) => !!s?.agent && s.status !== 'waiting')
    .map((s) => agentBranch(run.id, s!.agent!.key))
}

/** レビューの記録を、発言から読み直す（差し戻しの前の回のぶんも、残すため） */
export function reviewRounds(conv: Conversation, run: RunRecord): ReviewRound[] {
  const rounds: ReviewRound[] = []
  const at = (taskId: string, attempt: number): ReviewRound => {
    let round = rounds.find((r) => r.taskId === taskId && r.attempt === attempt)
    if (!round) {
      round = { taskId, attempt, findings: [] }
      rounds.push(round)
    }
    return round
  }
  /** その作業の、完成の条件の数（確認の発言を、条件ごとの判定として読むのに使う） */
  const criteriaCountOf = (taskId: string | undefined): number => criteriaOf(run.plan?.tasks.find((t) => t.id === taskId)?.doneCriteria ?? '').length
  for (const e of conv.entries) {
    if (e.runId !== run.id || e.kind !== 'review' || e.status !== 'done' || !e.taskId) continue
    const round = at(e.taskId, e.attempt ?? 1)
    if (e.stepId?.startsWith('xreview-')) {
      const parsed = parseCrossReview(e.content)
      round.reviewer = e.speakerName
      // 読み取れなかったときは、エンジンと同じく、文面をそのまま1つの指摘として扱う
      round.findings = parsed ? parsed.findings : e.content.trim() ? [e.content.trim()] : []
      if (parsed?.summary) round.summary = parsed.summary
    } else {
      // 出し直しのあとの確認が、あとから来る。最後のものを残す
      round.verdict = parseReview(e.content, criteriaCountOf(e.taskId))
    }
  }
  return rounds
}

export interface ResultInput {
  spec: RunSpec
  config: BenchConfig
  capture: SessionCapture
  grade: GradeOutcome | null
  /** 始める前（始めたコミット）の、公開のテストの結果。動かしていなければ null */
  baseline: CommandOutcome | null
  instruction: string
  startedAt: number
  finishedAt: number
}

export function buildResult(input: ResultInput): RunResult {
  const { spec, config, capture, grade, baseline } = input
  const { conversation: conv, run } = capture
  const agentVersions = Object.fromEntries(capture.agents.map((a) => [a.kind, a.version]))
  const tokens = conv && run ? tokensOf(conv, run, { agentModels: config.agentModels, agentVersions }) : { lines: [], reportedUsd: null, incomplete: false, notes: [] }
  const cost = costOf(tokens.lines, priceLookup(config.prices, capture.models))
  const metrics = conv && run ? metricsOf(conv, run) : undefined
  const rounds = conv && run ? reviewRounds(conv, run) : []
  const board = run?.board ?? []
  const notes = [...tokens.notes]
  if (cost.byModel.some((m) => m.source === 'list')) notes.push('設定ファイルに単価が無いモデルは、エンジンが持っているモデル一覧（OpenRouter の公開の一覧）の単価で計算しました。キャッシュから読んだ入力も、入力と同じ単価で数えています（高めに出ます）。')
  if (cost.unpriced.length > 0) notes.push(`単価が分からないモデルがあります（${cost.unpriced.join('、')}）。設定ファイルの prices に、足してください。`)
  // モデルの名前を知らせないエージェント（Codex CLI など）は、設定に、使っているモデルを書いてもらう
  if (tokens.lines.some((l) => l.source === 'agent' && l.model === null)) notes.push(`${AGENT_LABEL[spec.arm.writer]} は、使ったモデルの名前を知らせません。設定ファイルの agentModels に、そのエージェントが使っているモデルの ID を書いてください（単価を引くのに使います）。`)
  // 1回の上限は、実行のあとにも確かめる（最後の呼び出しで超えたときは、止めるのが間に合わない）
  if (cost.pricedUsd > config.cost.perRunUsd) notes.push(`この実行の費用（$${cost.pricedUsd.toFixed(4)}）は、1回の上限（$${config.cost.perRunUsd}）を超えました${capture.capStopped ? '（超えたところで、止めました）' : ''}。`)
  const declared = config.agentModels[spec.arm.writer]
  // 公開のテスト：始める前に通っていて、作業のあとに通らなくなったら「壊した」
  const baselinePassed = baseline ? baseline.passed : null
  const afterPassed = grade?.publicAfter ? grade.publicAfter.passed : null
  const brokeExisting = baselinePassed === true && afterPassed !== null ? !afterPassed : null
  return {
    version: 1,
    key: spec.key,
    taskId: spec.task.id,
    armId: spec.arm.id,
    armLabel: spec.arm.label,
    repeat: spec.repeat,
    startedAt: new Date(input.startedAt).toISOString(),
    finishedAt: new Date(input.finishedAt).toISOString(),
    status: run?.status ?? 'not_started',
    ...(capture.error ? { error: capture.error } : {}),
    harnessError: capture.harnessError,
    passed: grade?.grading ? grade.merged && grade.grading.passed : null,
    brokeExisting,
    grading: grade?.grading ?? null,
    publicTests: { ...(spec.task.publicTest ? { command: spec.task.publicTest } : {}), baselinePassed, afterPassed },
    merged: grade?.merged ?? true,
    ...(grade?.mergeError ? { mergeError: grade.mergeError } : {}),
    review: {
      rounds,
      findings: rounds.reduce((sum, r) => sum + r.findings.length, 0),
      rejects: board.reduce((sum, s) => sum + s.rejects, 0),
      forced: board.some((s) => s.forced === true),
      acceptedUnverified: board.some((s) => s.acceptedUnverified === true),
    },
    costUsd: cost.usd,
    overRunCap: cost.pricedUsd > config.cost.perRunUsd,
    costIncomplete: tokens.incomplete,
    unpricedModels: cost.unpriced,
    costByModel: cost.byModel,
    reportedCostUsd: tokens.reportedUsd,
    costNotes: notes,
    tokens: tokens.lines,
    durationMs: metrics?.durationMs ?? 0,
    interventions: capture.interventions,
    autoApprovals: capture.autoApprovals,
    // 差分の大きさは、採点のときに、始めたコミットから取ったもの（採点していなければ、エンジンが知らせたもの）
    diff: grade ? { files: grade.files.length, additions: grade.additions, deletions: grade.deletions } : { files: metrics?.files ?? 0, additions: metrics?.additions ?? 0, deletions: metrics?.deletions ?? 0 },
    calls: metrics?.calls ?? 0,
    models: {
      writer: {
        agent: spec.arm.writer,
        reported: [...new Set(tokens.lines.filter((l) => l.source === 'agent' && l.modelSource === 'reported' && l.model).map((l) => l.model!))],
        ...(declared ? { declared } : {}),
      },
      seats: seatsFor(spec.arm)
        .filter((s) => s.providerId !== AGENT_PROVIDER_ID)
        .map((s) => ({ part: s.part, provider: s.providerId, model: s.modelId })),
    },
    tools: { engine: capture.engine, agents: capture.agents },
    subagents: { setting: config.subagents, applied: subagentsApplied(config.subagents, spec.arm.writer) },
    limits: config.limits,
    baseCommit: spec.task.baseCommit,
    instructionChars: input.instruction.length,
    ...(spec.task.swebenchPro ? { swebenchPro: spec.task.swebenchPro } : {}),
    files: { patch: `patches/${spec.key}.diff`, review: `reviews/${spec.key}.md` },
  }
}
