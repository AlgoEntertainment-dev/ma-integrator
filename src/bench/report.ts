import type { BenchConfig } from './config'
import { chargedUsd, mean, median, project, type Projection } from './matrix'
import type { RunResult } from './result'

// 結果を、人が読める形と、ほかの道具に渡せる形にする：CSV・JSON・まとめ（Markdown）・レビューの指摘と差分を並べたもの・
// SWE-Bench Pro の公式の評価に渡すファイル。ここは、文字列を作るだけ（ファイルに書くのは、Node の側）。

/** 結果を、課題 → 組み合わせ → 回の順に並べる（ファイルを読んだ順に、よらないように） */
export function sortResults(results: RunResult[], config: BenchConfig): RunResult[] {
  const taskAt = (id: string): number => {
    const at = config.tasks.findIndex((t) => t.id === id)
    return at < 0 ? config.tasks.length : at
  }
  const armAt = (id: string): number => {
    const at = config.arms.findIndex((a) => a.id === id)
    return at < 0 ? config.arms.length : at
  }
  return [...results].sort((a, b) => taskAt(a.taskId) - taskAt(b.taskId) || a.taskId.localeCompare(b.taskId) || armAt(a.armId) - armAt(b.armId) || a.armId.localeCompare(b.armId) || a.repeat - b.repeat)
}

// ---- CSV ----

export const CSV_COLUMNS = [
  'key',
  'task',
  'arm',
  'arm_label',
  'repeat',
  'status',
  'passed',
  'broke_existing',
  'cost_usd',
  'reported_cost_usd',
  'cost_incomplete',
  'duration_sec',
  'interventions',
  'auto_approvals',
  'rejects',
  'findings',
  'calls',
  'diff_files',
  'diff_additions',
  'diff_deletions',
  'input_tokens',
  'cached_input_tokens',
  'cache_write_tokens',
  'output_tokens',
  'writer',
  'writer_models',
  'seat_models',
  'tool_versions',
  'engine_version',
  'subagents',
  'error',
  'started_at',
] as const

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

const sumTokens = (r: RunResult, pick: (l: RunResult['tokens'][number]) => number): number => r.tokens.reduce((sum, l) => sum + pick(l), 0)

export function csvRow(r: RunResult): Record<(typeof CSV_COLUMNS)[number], unknown> {
  return {
    key: r.key,
    task: r.taskId,
    arm: r.armId,
    arm_label: r.armLabel,
    repeat: r.repeat,
    status: r.status,
    passed: r.passed,
    broke_existing: r.brokeExisting,
    cost_usd: r.costUsd === null ? null : r.costUsd.toFixed(6),
    reported_cost_usd: r.reportedCostUsd === null ? null : r.reportedCostUsd.toFixed(6),
    cost_incomplete: r.costIncomplete,
    duration_sec: (r.durationMs / 1000).toFixed(1),
    interventions: r.interventions,
    auto_approvals: r.autoApprovals,
    rejects: r.review.rejects,
    findings: r.review.findings,
    calls: r.calls,
    diff_files: r.diff.files,
    diff_additions: r.diff.additions,
    diff_deletions: r.diff.deletions,
    input_tokens: sumTokens(r, (l) => l.inputTokens),
    cached_input_tokens: sumTokens(r, (l) => l.cachedInputTokens),
    cache_write_tokens: sumTokens(r, (l) => l.cacheWriteTokens),
    output_tokens: sumTokens(r, (l) => l.outputTokens),
    writer: r.models.writer.agent,
    writer_models: (r.models.writer.reported.length > 0 ? r.models.writer.reported : r.models.writer.declared ? [`${r.models.writer.declared}（設定に書いたもの）`] : []).join(' '),
    seat_models: r.models.seats.map((s) => `${s.part}=${s.provider}:${s.model}`).join(' '),
    tool_versions: r.tools.agents.map((a) => `${a.kind}=${a.version}`).join(' / '),
    engine_version: r.tools.engine.version,
    subagents: r.subagents.applied,
    error: r.error ? `${r.error.kind}${r.error.detail ? `: ${r.error.detail.replace(/\s+/g, ' ').slice(0, 200)}` : ''}` : '',
    started_at: r.startedAt,
  }
}

/** 結果の一覧を、CSV にする（表計算のアプリで、日本語が化けないように、先頭に BOM を付ける） */
export function resultsCsv(results: RunResult[]): string {
  const lines = [CSV_COLUMNS.join(','), ...results.map((r) => CSV_COLUMNS.map((c) => csvCell(csvRow(r)[c])).join(','))]
  return `﻿${lines.join('\r\n')}\r\n`
}

// ---- まとめ ----

export interface ArmSummary {
  armId: string
  label: string
  /** 済んだ実行の数（動かせなかったものは、含めない）と、動かせなかった数 */
  runs: number
  notRun: number
  /** 採点した数と、合格した数 */
  graded: number
  passed: number
  passRate: number | null
  /** もとからあるテストを壊した数（分かったものだけ） */
  brokeExisting: number
  meanCostUsd: number | null
  medianCostUsd: number | null
  meanDurationMs: number | null
  medianDurationMs: number | null
  interventions: number
  rejects: number
  findings: number
}

export function summarize(config: BenchConfig, results: RunResult[]): ArmSummary[] {
  const ids = [...config.arms.map((a) => a.id), ...new Set(results.map((r) => r.armId).filter((id) => !config.arms.some((a) => a.id === id)))]
  return ids.map((armId) => {
    const all = results.filter((r) => r.armId === armId)
    const ran = all.filter((r) => !r.harnessError)
    const graded = ran.filter((r) => r.passed !== null)
    const costs = ran.filter((r) => r.costUsd !== null).map((r) => r.costUsd as number)
    const times = ran.map((r) => r.durationMs)
    return {
      armId,
      label: config.arms.find((a) => a.id === armId)?.label ?? all[0]?.armLabel ?? armId,
      runs: ran.length,
      notRun: all.length - ran.length,
      graded: graded.length,
      passed: graded.filter((r) => r.passed).length,
      passRate: graded.length > 0 ? graded.filter((r) => r.passed).length / graded.length : null,
      brokeExisting: ran.filter((r) => r.brokeExisting === true).length,
      meanCostUsd: costs.length > 0 ? mean(costs) : null,
      medianCostUsd: costs.length > 0 ? median(costs) : null,
      meanDurationMs: times.length > 0 ? mean(times) : null,
      medianDurationMs: times.length > 0 ? median(times) : null,
      interventions: ran.reduce((sum, r) => sum + r.interventions, 0),
      rejects: ran.reduce((sum, r) => sum + r.review.rejects, 0),
      findings: ran.reduce((sum, r) => sum + r.review.findings, 0),
    }
  })
}

const usd = (v: number | null): string => (v === null ? '不明' : `$${v.toFixed(4)}`)
const minutes = (ms: number | null): string => (ms === null ? '—' : ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}分` : `${(ms / 1000).toFixed(1)}秒`)
const percent = (v: number | null): string => (v === null ? '—' : `${(v * 100).toFixed(0)}%`)
const table = (head: string[], rows: string[][]): string[] => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.join(' | ')} |`)]
const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()

/** 見込み（全部を動かしたときの費用と時間）を、表にする。試験運転のあとに、端末にも出す */
export function projectionLines(projection: Projection, config: BenchConfig): string[] {
  const lines = table(
    ['組み合わせ', 'もとにした実行', '1回の費用', '1回の時間', `全部（${config.tasks.length}課題×${config.repeats}回）の費用`, '全部の時間'],
    projection.arms.map((a) => [cell(`${a.armId}：${a.label}`), `${a.samples}`, usd(a.perRunUsd), minutes(a.perRunMs), usd(a.totalUsd), minutes(a.totalMs)]),
  )
  lines.push('')
  if (projection.totalUsd === null) lines.push(`全部で ${projection.runs} 回。まだ動かしていない組み合わせがあるので、合計の見込みは出せません。`)
  else {
    lines.push(`全部で ${projection.runs} 回。見込みの合計：${usd(projection.totalUsd)}・${minutes(projection.totalMs)}（1つずつ順に動かしたとき）。`)
    lines.push(projection.withinTotalCap ? `全体の上限（$${config.cost.totalUsd}）に、収まる見込みです。` : `**全体の上限（$${config.cost.totalUsd}）を、超える見込みです。** 上限に達したところで、止まります。`)
  }
  return lines
}

/** まとめ（組み合わせごとの合格率・費用・時間）を、Markdown にする */
export function summaryMarkdown(config: BenchConfig, results: RunResult[], generatedAt: string, spentUsd?: number): string {
  const arms = summarize(config, results)
  // 使った額には、やり直しで置き換えた、前の結果のぶんも入る（渡されたとき）
  const spent = spentUsd ?? results.reduce((sum, r) => sum + chargedUsd(r, config.cost.perRunUsd), 0)
  const lines = [
    '# 比較検証の結果',
    '',
    `作った時刻：${generatedAt}　／　済んだ実行：${results.filter((r) => !r.harnessError).length} 回　／　ここまでの費用：${usd(spent)}（やり直した実行の、前の回のぶんも含む。全体の上限 $${config.cost.totalUsd}・1回の上限 $${config.cost.perRunUsd}）`,
    '',
    '## 組み合わせごと',
    '',
    ...table(
      ['組み合わせ', '実行', '合格', '合格率', '既存のテストを壊した', '費用（平均）', '費用（中央値）', '時間（平均）', '時間（中央値）', '介入', '差し戻し', '指摘'],
      arms.map((a) => [
        cell(`${a.armId}：${a.label}`),
        `${a.runs}${a.notRun > 0 ? `（ほかに、動かせなかった ${a.notRun}）` : ''}`,
        `${a.passed}/${a.graded}`,
        percent(a.passRate),
        `${a.brokeExisting}`,
        usd(a.meanCostUsd),
        usd(a.medianCostUsd),
        minutes(a.meanDurationMs),
        minutes(a.medianDurationMs),
        `${a.interventions}`,
        `${a.rejects}`,
        `${a.findings}`,
      ]),
    ),
    '',
    '## 課題ごと（合格した回数／採点した回数）',
    '',
    ...table(
      ['課題', ...config.arms.map((a) => a.id)],
      config.tasks.map((task) => [
        task.id,
        ...config.arms.map((arm) => {
          const graded = results.filter((r) => r.taskId === task.id && r.armId === arm.id && !r.harnessError && r.passed !== null)
          const ran = results.filter((r) => r.taskId === task.id && r.armId === arm.id && !r.harnessError)
          return graded.length > 0 ? `${graded.filter((r) => r.passed).length}/${graded.length}` : ran.length > 0 ? `採点なし（${ran.length}回）` : '—'
        }),
      ]),
    ),
    '',
    '## 全部を動かしたときの見込み',
    '',
    ...projectionLines(project(config, results), config),
    '',
    '## 読むときの注意',
    '',
    '- 費用は、トークン数×単価で計算したものです（ツールが自分で知らせた額は、results.csv の reported_cost_usd に、別に入っています）。単価が分からないモデルがある実行は「不明」です。',
    '- 時間は、始めから終わりまで。計画の承認などを待っていた時間は、引いてあります。採点の時間は、入っていません。',
    '- 「合格」は、作業が終わったあとに、別の新しいコピーに、隠しておいたテストを写して動かした結果です。この PC で採点しない課題（SWE-Bench Pro）は、公式の評価に渡してください。',
    '- 「動かせなかった」実行（キーが無い・エージェントが見つからない、など）は、数に入れていません。直してから、同じコマンドで、もう一度動かすと、そこだけ動きます。',
    `- 下請け（サブエージェント）の設定：${config.subagents === 'off' ? '使わせない' : '使わせる'}。止め方が分からないツールでは、そのツールの既定のまま動きます（results.csv の subagents が not_available）。`,
    '- レビューの指摘が当たっていたかは、reviews/ のファイルで、差分と見比べて、人が判断してください。',
    '',
  ]
  return lines.join('\n')
}

// ---- レビューの指摘と、差分を並べたもの ----

/** 差分を、ファイルごとに分ける */
export function splitDiff(patch: string): { file: string; text: string }[] {
  const parts: { file: string; text: string }[] = []
  let current: { file: string; lines: string[] } | undefined
  const flush = (): void => {
    if (current) parts.push({ file: current.file, text: current.lines.join('\n') })
  }
  for (const line of patch.split('\n')) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (head) {
      flush()
      current = { file: head[2], lines: [line] }
    } else if (current) current.lines.push(line)
  }
  flush()
  return parts
}

const fence = (text: string, lang = ''): string => {
  // 中身に ``` があっても壊れないように、囲いを長くする
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  const marks = '`'.repeat(longest + 1)
  return `${marks}${lang}\n${text.replace(/\n$/, '')}\n${marks}`
}

/** 差分が長いときに、並べて見せるぶんを切る（全体は、patches/ にある） */
const MAX_HUNK_CHARS = 6000
const clip = (text: string): string => (text.length > MAX_HUNK_CHARS ? `${text.slice(0, MAX_HUNK_CHARS)}\n…（長いので、ここまで。全体は、差分のファイルにあります）` : text)

/**
 * レビューの指摘を、差分と並べる。指摘が、どのファイルの話かが分かるときは、そのファイルの差分を、すぐ下に置く。
 * 「当たり・外れ」は、人が書き込む（空欄にしてある）
 */
export function reviewMarkdown(result: RunResult, patch: string): string {
  const files = splitDiff(patch)
  const lines = [
    `# ${result.key}：レビューの指摘と、差分`,
    '',
    `- 課題：${result.taskId}　／　組み合わせ：${result.armId}（${result.armLabel}）　／　${result.repeat} 回目`,
    `- 終わり方：${result.status}${result.error ? `（${result.error.kind}）` : ''}　／　採点：${result.passed === null ? 'この PC では、採点していません' : result.passed ? '合格' : '不合格'}　／　既存のテストを壊したか：${result.brokeExisting === null ? '分からない' : result.brokeExisting ? '壊した' : '壊していない'}`,
    `- 差分：${result.diff.files} 件のファイル、+${result.diff.additions} −${result.diff.deletions}　／　差し戻し：${result.review.rejects} 回`,
    '',
  ]
  if (result.review.rounds.length === 0) lines.push('この実行では、レビューをしていません（エージェントだけの組み合わせ、または、レビューの前に終わりました）。', '')
  for (const round of result.review.rounds) {
    lines.push(`## 作業 ${round.taskId}・${round.attempt} 回目のレビュー${round.reviewer ? `（${round.reviewer}）` : ''}`, '')
    if (round.verdict !== undefined) lines.push(`確認の結果：${round.verdict === null ? '読み取れませんでした' : `${round.verdict.pass ? '合格' : '不合格（差し戻し）'}　理由：${round.verdict.reason.replace(/\s+/g, ' ')}`}`, '')
    if (round.summary) lines.push(`全体の感想：${round.summary.replace(/\s+/g, ' ')}`, '')
    if (round.findings.length === 0) lines.push('指摘は、ありません。', '')
    round.findings.forEach((finding, i) => {
      lines.push(`### 指摘 ${i + 1}`, '', `> ${finding.replace(/\n/g, '\n> ')}`, '', '- 判定（人が書く）：［　］当たり　［　］外れ　［　］どちらとも言えない', '- メモ：', '')
      // 指摘の先頭が「ファイルの場所：」なら、そのファイルの差分を並べる
      const named = files.find((f) => finding.startsWith(`${f.file}：`) || finding.startsWith(`${f.file}:`)) ?? files.find((f) => finding.includes(f.file))
      if (named) lines.push(`この指摘のファイル（${named.file}）の差分：`, '', fence(clip(named.text), 'diff'), '')
      else if (files.length > 0) lines.push('（どのファイルの話かを、読み取れませんでした。下の「差分の全体」と、見比べてください）', '')
    })
  }
  lines.push('## 差分の全体', '')
  if (!patch.trim()) lines.push('差分は、ありません。', '')
  else lines.push(`ファイル：${result.files.patch}`, '', fence(patch.length > 60_000 ? `${patch.slice(0, 60_000)}\n…（長いので、ここまで。全体は、差分のファイルにあります）` : patch, 'diff'), '')
  if (result.costNotes.length > 0) lines.push('## 費用についての注意', '', ...result.costNotes.map((n) => `- ${n}`), '')
  return lines.join('\n')
}

// ---- SWE-Bench Pro の公式の評価に渡すファイル ----

/** 公式の評価（swe_bench_pro_eval.py の --patch_path）が読む、1件ぶんの形 */
export interface SwebenchProPrediction {
  instance_id: string
  patch: string
  prefix: string
}

/**
 * SWE-Bench Pro の公式の評価に渡すファイルを作る。
 * 公式の形は、JSON の配列で、1件が { instance_id, patch, prefix }（scaleapi/SWE-bench_Pro-os の README と swe_bench_pro_eval.py）。
 * 公式の結果（eval_results.json）は、課題の ID ごとに1つなので、同じ課題を何回も入れると、上書きされる。
 * だから、組み合わせと回ごとに、1つのファイルに分ける（ファイルの名前 → 中身）
 */
export function swebenchProFiles(results: RunResult[], patches: (key: string) => string | undefined): Record<string, SwebenchProPrediction[]> {
  const files: Record<string, SwebenchProPrediction[]> = {}
  for (const r of results) {
    if (!r.swebenchPro || r.harnessError) continue
    const patch = patches(r.key)
    if (patch === undefined) continue
    const prefix = `${r.armId}-r${r.repeat}`
    ;(files[`swebench_pro_predictions.${r.armId}.r${r.repeat}.json`] ??= []).push({ instance_id: r.swebenchPro.instanceId, patch, prefix })
  }
  return files
}
