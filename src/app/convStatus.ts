import { isRunActive, isRunAwaiting } from '../engine'
import type { Conversation } from './types'

// 0.6.37：左の会話の一覧の印。ほかの会話がいま動いているか・答えを待っているか・終わったかを、一覧から分かるようにする。
// 0.6.42：全部の会話から、あなたを待っているもの（答え・CI の失敗・止まったもの）を、一覧の上に集める。
// 画面の材料だけ（状態は変えない）

/**
 * working＝動いている／asking＝あなたの答えを待っている（計画の承認・判断・道具の承認・取り込むかの問い・作業の書き直しの承認・PR の CI の失敗）／
 * done＝終わった（まだ見ていない）／failed＝失敗・予算で止まった（まだ見ていない）
 */
export type ConvStatus = 'working' | 'asking' | 'done' | 'failed'

/** 0.6.42：あなたを待っている訳 */
export type WaitReason = 'plan' | 'decision' | 'interrupted' | 'amend' | 'tool' | 'integrate' | 'ci' | 'push'

/** 人の答えを待っている訳（CI の失敗は、下の ciFailed） */
function answerReason(conv: Conversation): WaitReason | null {
  const run = conv.runs.find((r) => isRunAwaiting(r.status) || !!r.amendAsk)
  if (run?.status === 'awaiting_approval') return 'plan'
  if (run?.status === 'awaiting_decision') return 'decision'
  if (run?.status === 'interrupted') return 'interrupted'
  if (run?.amendAsk) return 'amend'
  if ((conv.approvals ?? []).length > 0) return 'tool'
  if (conv.askIntegrate) return 'integrate'
  return null
}

/** 0.6.42：開いている PR の CI が失敗していて、まだ誰も直していない（直してもらっている・確かめている最中は、待っていない） */
export function ciFailed(conv: Conversation): boolean {
  const run = [...conv.runs].reverse().find((r) => r.pr)
  const pr = run?.pr
  return !!pr && pr.ci === 'failure' && pr.state !== 'closed' && pr.state !== 'merged' && !pr.fixing && !pr.busy
}

/** 0.6.42：直してもらった PR を、まだ送り直していない（送り直すのは人） */
function fixedNotPushed(conv: Conversation): boolean {
  const pr = [...conv.runs].reverse().find((r) => r.pr)?.pr
  return !!pr && !!pr.fixing && pr.state !== 'closed' && pr.state !== 'merged' && !pr.busy
}

/** 0.6.42：あなたを待っている訳。動いているあいだの CI の失敗・直した PR は、待っていない（いま直している途中のことがある） */
export function waitReason(conv: Conversation): WaitReason | null {
  const answer = answerReason(conv)
  if (answer) return answer
  if (conv.runs.some((r) => isRunActive(r.status))) return null
  if (ciFailed(conv)) return 'ci'
  return fixedNotPushed(conv) ? 'push' : null
}

/**
 * 会話の様子。印が要らなければ null。
 * seenAt は、その会話を最後に見た時刻（この画面を開いてから）。それより後に終わった実行だけを「終わった」とする
 */
export function convStatus(conv: Conversation, seenAt: number): ConvStatus | null {
  if (answerReason(conv)) return 'asking'
  if (conv.runs.some((r) => isRunActive(r.status))) return 'working'
  if (ciFailed(conv) || fixedNotPushed(conv)) return 'asking'
  const last = conv.runs.at(-1)
  if (!last || last.endedAt === undefined || last.endedAt <= seenAt) return null
  if (last.status === 'completed') return 'done'
  if (last.status === 'failed' || last.status === 'budget_exceeded') return 'failed'
  // 人が止めたものには、印を付けない
  return null
}

/** 0.6.42：一覧の上に集める1件（答えを待っている＝訳つき／止まった＝まだ見ていない失敗・予算） */
export interface InboxItem {
  conv: Conversation
  kind: 'asking' | 'failed'
  reason?: WaitReason
}

/**
 * 0.6.42：全部の会話から、あなたを待っているものを集める。答えを待っているものを先に、それぞれ新しい順。
 * seenAt(conv) は、その会話を最後に見た時刻（開いている会話は Infinity）
 */
export function inboxItems(conversations: Conversation[], seenAt: (conv: Conversation) => number): InboxItem[] {
  const asking: InboxItem[] = []
  const failed: InboxItem[] = []
  for (const conv of conversations) {
    const reason = waitReason(conv)
    if (reason) asking.push({ conv, kind: 'asking', reason })
    else if (convStatus(conv, seenAt(conv)) === 'failed') failed.push({ conv, kind: 'failed' })
  }
  const newest = (a: InboxItem, b: InboxItem): number => (b.conv.updatedAt ?? 0) - (a.conv.updatedAt ?? 0)
  return [...asking.sort(newest), ...failed.sort(newest)]
}
