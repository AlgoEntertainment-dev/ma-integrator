import { isUnlimited, type Plan } from '../engine'
import type { Conversation } from './types'

// 0.6.65：小さな計画は、承認を待たずに始める（設定。既定はオフ）。
// 人の承認の代わりになるので、決まりは狭く、安全な側に倒す。1つでも外れたら、いつもどおり人を待つ。
// - 作業は SMALL_PLAN_MAX_TASKS 個まで
// - 「止めて見る」作業が無い
// - 要る機能が、ファイルと文書だけ（ネット・MCP・Web・画像・曲・3D・動画を使わない。外のサイトを開かない）
// - この会話の予算が、無制限ではない（費用は、予算で必ず止まる）

export const SMALL_PLAN_MAX_TASKS = 3
const SAFE_NEEDS = new Set(['files', 'docs'])

export function smallPlan(conv: Pick<Conversation, 'budgetUsd'>, plan: Plan): boolean {
  if (isUnlimited(conv.budgetUsd)) return false
  if (plan.tasks.length === 0 || plan.tasks.length > SMALL_PLAN_MAX_TASKS) return false
  return plan.tasks.every((task) => !task.checkpoint && (task.sites ?? []).length === 0 && (task.needs ?? []).every((need) => SAFE_NEEDS.has(need)))
}
