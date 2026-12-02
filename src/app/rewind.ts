// 0.6.17：巻き戻し（チェックポイント）。
// 会話の発言ごとに「ここまで戻す」：その発言のあとを「戻したもの」として畳み（消さない）、
// 残っている作業用のコピーのファイルを、その時点に戻す（Rust が、やり取りの1回ごとに控えたものから選ぶ）。
// 「戻すのをやめる」で、畳んだ発言を戻し、ファイルも、戻す前に控えた状態に戻す。
// ここには、通信をしない決まり（どこまで畳むか・どの実行のファイルを戻すか・戻すのをやめられるか）だけを置く。動かすのはコア。

import type { RewindItem } from './platform'
import type { Conversation, Rewind } from './types'
import type { Entry } from '../engine'

/** 畳むもの：その発言のあとの、まだ畳んでいない発言（until があれば、その発言の手前まで） */
export function rewindRange(conv: Pick<Conversation, 'entries' | 'runs'>, entryId: string, until?: string): { after: Entry[]; at: number; runIds: string[]; integrated: string[] } | null {
  const idx = conv.entries.findIndex((e) => e.id === entryId)
  if (idx < 0 || conv.entries[idx].rewound) return null
  const end = until ? conv.entries.findIndex((e) => e.id === until) : conv.entries.length
  const after = conv.entries.slice(idx + 1, end < 0 ? conv.entries.length : end).filter((e) => !e.rewound)
  if (after.length === 0) return null
  // その時点：次の発言が始まる前（ファイルは、その時刻までの、いちばん新しい控えに戻す）
  const at = Math.max(0, after[0].createdAt - 1)
  const runs = new Set(after.map((e) => e.runId).filter(Boolean))
  for (const r of conv.runs) if (r.startedAt >= at) runs.add(r.id)
  const withWork = conv.runs.filter((r) => runs.has(r.id) && (r.board ?? []).some((s) => s.agent))
  return {
    after,
    at,
    runIds: withWork.map((r) => r.id),
    // 取り込んだ実行のファイルは、ここでは戻さない（取り込みの「取り消す」を使う）
    integrated: withWork.filter((r) => r.integration?.status === 'merged').map((r) => r.id),
  }
}

/** その発言で「ここまで戻す」を出すか：畳んでいない、終わった発言で、あとに畳めるものがある */
export function canRewindAt(conv: Pick<Conversation, 'entries' | 'runs'>, entry: Entry): boolean {
  return entry.status === 'done' && !entry.rewound && !!rewindRange(conv, entry.id)
}

/** いちばん新しい、まだやめていない巻き戻し */
export function latestRewind(conv: Pick<Conversation, 'rewinds'>): Rewind | undefined {
  return [...(conv.rewinds ?? [])].reverse().find((r) => !r.undone)
}

/**
 * 「戻すのをやめる」ができるか。いちばん新しい巻き戻しだけ。
 * 戻したあとで、エージェントの作業が動いた（ファイルが変わった）ときは、やめられない（その作業が消えてしまうため）
 */
export function undoBlock(conv: Pick<Conversation, 'rewinds' | 'runs'>, rewindId: string): 'not_latest' | 'after_work' | null {
  const latest = latestRewind(conv)
  if (!latest || latest.id !== rewindId) return 'not_latest'
  const worked = conv.runs.some((r) => r.startedAt > latest.createdAt && (r.board ?? []).some((s) => s.agent))
  return worked ? 'after_work' : null
}

/**
 * チャットで「さっきの所まで戻して」：今の発言（current）より前の、人の発言を turns 個さかのぼり、その手前まで戻す。
 * 返すのは、戻す先の発言（これより後を畳む）と、畳むのをやめる発言（今の発言。今の発言と返事は畳まない）
 */
export function chatRewindTarget(conv: Pick<Conversation, 'entries'>, current: string | undefined, turns = 1): { entryId: string; until?: string } | null {
  const end = current ? conv.entries.findIndex((e) => e.id === current) : conv.entries.length
  const before = conv.entries.slice(0, end < 0 ? conv.entries.length : end)
  const userIdx = before.map((e, i) => (e.seatId === null && e.kind === 'message' && !e.rewound ? i : -1)).filter((i) => i >= 0)
  // いちばん最後の人の発言は「戻して」そのもの。それより前を、turns 個さかのぼる
  const own = userIdx[userIdx.length - 1]
  const candidates = userIdx.slice(0, -1)
  const n = Math.max(1, Math.min(20, Math.floor(turns)))
  const pick = candidates[candidates.length - n]
  if (own === undefined || pick === undefined) return null
  // 戻す先は、さかのぼった人の発言の、ひとつ前の（畳んでいない）発言
  const prev = [...before.slice(0, pick)].reverse().find((e) => !e.rewound)
  if (!prev) return null
  return { entryId: prev.id, until: conv.entries[own].id }
}

/** 巻き戻しの記録を作る */
export function newRewind(id: string, entryId: string, at: number, items: RewindItem[], sessions: Rewind['sessions'], integrated: string[], folded: number): Rewind {
  return { id, entryId, at, createdAt: Date.now(), items, sessions, folded, ...(integrated.length > 0 ? { integrated } : {}) }
}
