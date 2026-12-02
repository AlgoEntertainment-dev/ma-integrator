import type { Entry } from '../engine/types'
import type { Conversation } from './types'

/**
 * Google の Web 検索（Grounding with Google Search）を使った答えの、保存の決まり（Gemini API の規約）。
 * - 答えの文章：本人が自分の履歴を見るためなら、残してよい（2年まで。2年を過ぎた扱いは、ISSUES に書いて後回し）。
 * - 検索の候補（Search Suggestions）：法令を守るためにだけ残せる。履歴のためには、残さない。
 * - 出典のリンク：残してよいものとして、書かれていない。だから残さない。
 * 答えを出したその場では、候補と出典を並べて見せる（規約で求められている）。PC の履歴に書くときにだけ、外す。
 */

/** この発言は、Google の検索を使った答えか（前の版で保存したものも、見分ける） */
export function isGoogleGrounded(entry: Entry): boolean {
  if (entry.searchNotKept) return true
  if (entry.searchSuggestions) return true
  return entry.providerId === 'google' && ((entry.sources?.length ?? 0) > 0 || (entry.searchQueries?.length ?? 0) > 0)
}

/** 発言から、検索の候補・出典・検索に使った言葉を外す（外すものが無ければ、同じものを返す） */
export function withoutGrounding(entry: Entry): Entry {
  if (!isGoogleGrounded(entry)) return entry
  if (entry.searchNotKept && !entry.sources && !entry.searchQueries && !entry.searchSuggestions) return entry
  const next: Entry = { ...entry, searchNotKept: true }
  delete next.sources
  delete next.searchQueries
  delete next.searchSuggestions
  return next
}

/** PC に書く形：Google の検索の候補と出典を、外す（外すものが無ければ、同じものを返す） */
export function forStorage(conv: Conversation): Conversation {
  let changed = false
  const entries = conv.entries.map((e) => {
    const next = withoutGrounding(e)
    if (next !== e) changed = true
    return next
  })
  return changed ? { ...conv, entries } : conv
}
