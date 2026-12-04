import { isRunActive, isRunOpen } from '../engine'
import { talkableRun } from './seatTabs'
import type { Conversation } from './types'

// 0.6.36：作業中の入力欄。動いているあいだに書いた依頼を「終わったら送る」か「いま伝える」。
// 画面の材料だけ（状態は変えない）。コアも画面も、同じ関数で決める

/** あとで送る依頼を、1つの会話で持てる数 */
export const QUEUE_MAX = 20

/** 実行が終わってから、あとで送る依頼を送るまでの間（途中の話しかけを先に渡すため） */
export const QUEUE_DELAY_MS = 200

/**
 * 「いま伝える」をしたら、どうなるか。
 * manager＝マネージャーに渡す（マネージャーが、作業者に伝えるか・新しい作業として足すか・まだ始まっていない作業を直すか・答えるだけかを決める。
 * 0.6.65：マネージャーが別の話を考えているあいだも渡せる。順に渡す）／
 * restart＝いまの返事を止めて、すぐこの文を送る（会話の続きとして）／
 * none＝いまは伝えられない（「終わったら送る」だけ）
 */
export type SteerWay = 'manager' | 'restart' | 'none'

export function steerWay(conv: Conversation): SteerWay {
  // マネージャー型：マネージャーに話しかけられる実行（動いている・判断待ち）なら、マネージャーに渡す（0.6.65：別の話を考えているあいだに届いたものは、順に渡す）
  if (talkableRun(conv)) return 'manager'
  const running = conv.runs.find((r) => isRunActive(r.status))
  // マネージャー型のほかの実行（新しい「並列」など）は、作業者を止めると成果がそこで切れるので、止めない
  if (!running || running.mode === 'manager') return 'none'
  return 'restart'
}

/** あとで送る依頼を、いま送ってよいか（動いている実行・人の答えを待つものが無い） */
export function queueReady(conv: Conversation): boolean {
  return (conv.queued?.length ?? 0) > 0 && !conv.runs.some((r) => isRunOpen(r.status)) && !conv.askIntegrate && (conv.approvals ?? []).length === 0
}
