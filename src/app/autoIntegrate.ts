import { isRunOpen } from '../engine'
import { changedAgentConfig, runLargeFiles } from './selectors'
import type { AutoStop, AutoStopCode, Conversation, RunRecord, Settings } from './types'

// 0.6.13：マネージャー型・並列の実行が、最後まで合格したら、人が押さなくても、アプリが自動で取り込む。
// 合格かどうかは、ここだけで決める（画面には依存しない）。1つでも満たしていなければ、取り込まずに、理由を全部返す（人に任せる）。
// 送る（push）・PR にするは、自動ではしない。

/** その会話で、合格したら自動で取り込むか（会話の設定が無ければ、全体の設定。全体の既定は、オン） */
export const autoIntegrateOn = (conv: Pick<Conversation, 'autoIntegrate'>, settings: Pick<Settings, 'autoIntegrate'>): boolean =>
  conv.autoIntegrate ?? settings.autoIntegrate !== false

/**
 * 自動で取り込む対象の実行か：マネージャー型・並列（どちらも mode は manager）で、エージェントの作業があったもの。
 * 「効果を測る」と比較検証の実行は、対象にしない（取り込まない決まり）
 */
export const autoIntegrable = (run: RunRecord): boolean =>
  run.mode === 'manager' && !run.compare && !run.bench && (!!run.board?.some((s) => s.agent) || run.finishing?.merged === true)

export type AutoCheck = { ok: true } | { ok: false; reasons: AutoStop[] }

/** 理由の並び（画面と知らせに出す順） */
const ORDER: AutoStopCode[] = [
  'not_completed',
  'not_passed',
  'not_checked',
  'human_check',
  'test',
  'cross_review',
  'play_check',
  'finishing',
  'held_messages',
  'config_files',
  'large_files',
  'dirty',
  'conflict',
  'error',
]

/**
 * 合格したか。合格とは：
 * - 実行が、最後まで終わった（completed）
 * - 全部の作業が完了で、差し戻しの上限で採用したもの・確認できないまま採用したもの・満たしていない条件が無い
 * - 並列では、どの作業も、マネージャーの確認をした（「マネージャーに任せる」）
 * - 人が確かめる条件が無い（アプリには、確かめられない）
 * - テストが通っている（動かしたものだけ）・別の会社のレビューができた（する設定のものだけ）・動かして確かめるができて、通った（あるものだけ）
 * - 仕上げ（全部を合わせた結果の確認）があれば、それも通っている
 * - 作業者に、まだ渡していない話しかけが無い
 * - 作業者が、設定のファイル（.claude・AGENTS.md・.mcp.json など）を変えていない
 * - 大きいファイルの決まりで、git に入れなかったファイルが無い
 * 作業場所の、人の未コミットの変更と、ぶつかりは、取り込むときに Rust の側が見つける（そのときは、取り込まずに、理由を足す）
 */
export function autoIntegrateCheck(run: RunRecord): AutoCheck {
  const found = new Map<AutoStopCode, { tasks: Set<string>; files: Set<string> }>()
  const add = (code: AutoStopCode, task?: string, files: string[] = []): void => {
    const entry = found.get(code) ?? { tasks: new Set<string>(), files: new Set<string>() }
    if (task) entry.tasks.add(task)
    for (const f of files) entry.files.add(f)
    found.set(code, entry)
  }
  if (run.status !== 'completed') add('not_completed')
  const board = run.board ?? []
  for (const s of board) {
    const verdicts = s.verdicts ?? []
    if (s.status !== 'done' || s.forced || s.acceptedUnverified || verdicts.some((v) => !v.met && !v.human)) add('not_passed', s.taskId)
    if (run.direct && s.status === 'done' && !verdicts.some((v) => !v.human)) add('not_checked', s.taskId)
    if (verdicts.some((v) => v.human)) add('human_check', s.taskId)
    if (s.agent?.test && !s.agent.test.passed) add('test', s.taskId)
    if (s.agent?.reviewSkipped) add('cross_review', s.taskId)
    const play = s.playCheck
    if (play && (play.status !== 'checked' || (play.results ?? []).some((v) => !v.met))) add('play_check', s.taskId)
    if (s.unheard?.length) add('held_messages', s.taskId)
  }
  const finishing = run.finishing
  if (finishing) {
    const verdicts = finishing.verdicts ?? []
    if (finishing.status !== 'done' || finishing.problem || verdicts.some((v) => !v.met && !v.human) || (finishing.test && !finishing.test.passed)) add('finishing')
    if (verdicts.some((v) => v.human)) add('human_check')
  }
  const config = changedAgentConfig(board)
  if (config.length > 0) add('config_files', undefined, config)
  const large = runLargeFiles(run).map((f) => f.path)
  if (large.length > 0) add('large_files', undefined, large)
  if (found.size === 0) return { ok: true }
  const reasons = ORDER.filter((code) => found.has(code)).map((code): AutoStop => {
    const { tasks, files } = found.get(code)!
    return { code, ...(tasks.size > 0 ? { tasks: [...tasks] } : {}), ...(files.size > 0 ? { files: [...files].slice(0, 30) } : {}) }
  })
  return { ok: false, reasons }
}

/** 取り込もうとして、Rust の側が止めたとき（作業中の変更が残っている・ぶつかった・そのほかの失敗）の理由 */
export const integrateStop = (reason: string | null | undefined, files: string[], taskId?: string): AutoStop => {
  const code: AutoStopCode = reason === 'conflict' ? 'conflict' : reason === 'dirty' ? 'dirty' : 'error'
  return { code, ...(taskId ? { tasks: [taskId] } : {}), ...(files.length > 0 ? { files: files.slice(0, 30) } : {}) }
}

/**
 * 知らせに出す、自動の結果（新しいものから、3つまで）：自動で取り込んだもの（取り込んだまま）と、自動では取り込まなかったもの（まだ人が決めていない）。
 * 人が閉じたもの・動いている実行は、出さない
 */
export function autoNotices(conversations: Conversation[]): { conv: Conversation; run: RunRecord }[] {
  const out: { conv: Conversation; run: RunRecord; at: number }[] = []
  for (const conv of conversations) {
    for (const run of conv.runs) {
      const integration = run.integration
      if (!integration || integration.noticed || isRunOpen(run.status)) continue
      const merged = integration.status === 'merged' && !!integration.auto
      const stopped = integration.status === 'pending' && (integration.autoStop?.length ?? 0) > 0
      if (merged || stopped) out.push({ conv, run, at: integration.auto?.at ?? run.endedAt ?? run.startedAt })
    }
  }
  return out
    .sort((a, b) => b.at - a.at)
    .slice(0, 3)
    .map(({ conv, run }) => ({ conv, run }))
}
