import type { RunStatus } from './types'

// 実行の状態遷移を1か所に明示する。ここにない遷移は起こさない。
const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  running: ['awaiting_approval', 'awaiting_decision', 'completed', 'stopped', 'budget_exceeded', 'failed'],
  awaiting_approval: ['running', 'stopped'],
  awaiting_decision: ['running', 'stopped'],
  // 中断は、保存してあった実行を読み込んだときにだけ付く（実行中からここへは、遷移しない）
  interrupted: ['running', 'stopped'],
  // 新しい「並列」で、終わった作業を、あとから「別の会社にレビューしてもらう」「マネージャーに任せる」ときだけ、もう一度動かす
  completed: ['running'],
  stopped: [],
  budget_exceeded: [],
  failed: [],
}

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to)
}

export function transitionRun(from: RunStatus, to: RunStatus): RunStatus {
  if (!canTransitionRun(from, to)) throw new Error(`illegal run transition: ${from} -> ${to}`)
  return to
}

// ---- エージェントの成果の扱い（取り込む・ブランチのまま残す・捨てる） ----

/**
 * pending=まだ決めていない / merging=取り込んでいる最中 / merged=取り込んだ / kept=ブランチのまま残した / discarded=捨てた
 * 0.6.13：reverting=取り込みを取り消している最中 / reverted=自動で取り込んだものを、取り消した
 */
export type IntegrationStatus = 'pending' | 'merging' | 'merged' | 'kept' | 'discarded' | 'pr' | 'reverting' | 'reverted'

// 成果の扱いの状態遷移を1か所に明示する。ここにない遷移は起こさない。
const INTEGRATION_TRANSITIONS: Record<IntegrationStatus, readonly IntegrationStatus[]> = {
  pending: ['merging', 'kept', 'discarded', 'pr'],
  // 0.6.0（D）：PR にした。作業用のコピーは残す（CI・レビューで直すため）。あとで、取り込む・残す・捨てるも選べる
  pr: ['merging', 'kept', 'discarded'],
  // 取り込めなかった（作業中の変更が残っている・ぶつかった）ときは、決める前に戻る
  merging: ['merged', 'pending'],
  // 0.6.13：自動で取り込んだものは、取り消せる（取り込みの分だけを戻すコミットを足す）
  merged: ['reverting'],
  // 取り消せなかった（作業中の変更が残っている・あとの変更とぶつかった）ときは、取り込んだ形に戻る
  reverting: ['reverted', 'merged'],
  reverted: [],
  // 0.6.5（ISSUES 270）：残したあとでも、取り込める（大きいファイルは、アプリが置いておいたものを、そのとき写す）・捨てられる
  kept: ['merging', 'discarded'],
  discarded: [],
}

export function canTransitionIntegration(from: IntegrationStatus, to: IntegrationStatus): boolean {
  return INTEGRATION_TRANSITIONS[from].includes(to)
}

/** AI を呼んでいる最中か */
export const isRunActive = (s: RunStatus): boolean => s === 'running'

/** ユーザーの操作を待っている（計画の承認待ち・確認不能のタスクの判断待ち・中断した作業の扱いの判断待ち）か */
export const isRunAwaiting = (s: RunStatus): boolean => s === 'awaiting_approval' || s === 'awaiting_decision' || s === 'interrupted'

/** まだ終わっていない（実行中か、ユーザーの操作待ち）か */
export const isRunOpen = (s: RunStatus): boolean => isRunActive(s) || isRunAwaiting(s)
