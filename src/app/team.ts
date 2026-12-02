import { sumTotals } from '../engine'
import type { Actor, Conversation, TeamCarry, TeamInfo, TeamRole } from './types'

// チームで動かすエンジンの、予算の計算（エンジンと画面の両方で使う。副作用なし）。
// - 予算は、月ごと（世界標準時の月）。チームの全体の予算と、メンバーごとの上限がある
// - 使った額は、会話に残っている実行の記録から数える（だれが始めた実行かは、実行の記録にある）。
//   消した会話のぶんは、消すときに「繰り越し」に足しておく（消しても、予算の計算から抜けないように）
// - 権限の確かめは、ここではしない（Rust 側が、コマンドを通す前に確かめる）

export const TEAM_ROLES: TeamRole[] = ['viewer', 'runner', 'approver', 'admin']

/** その権限で、できるか（上の権限は、下の権限でできることが、全部できる） */
export const roleAtLeast = (role: TeamRole | undefined, needed: TeamRole): boolean =>
  role !== undefined && TEAM_ROLES.indexOf(role) >= TEAM_ROLES.indexOf(needed)

/** その時刻の「月」（例：2026-11） */
export const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7)

/** だれが始めたか分からない実行（チームにする前の実行など）の、合計の置き場所 */
export const NOBODY = ''

/** その会話で、その月に使った額（メンバーごと） */
export function spendOfConversation(conv: Conversation, month: string): Record<string, number> {
  const spent: Record<string, number> = {}
  for (const run of conv.runs) {
    if (monthOf(run.startedAt) !== month) continue
    const cost = sumTotals(conv.entries.filter((e) => e.runId === run.id)).costUsd
    if (cost <= 0) continue
    const who = run.by?.id ?? NOBODY
    spent[who] = (spent[who] ?? 0) + cost
  }
  return spent
}

export function addSpend(into: Record<string, number>, more: Record<string, number>): Record<string, number> {
  const sum = { ...into }
  for (const [who, usd] of Object.entries(more)) sum[who] = (sum[who] ?? 0) + usd
  return sum
}

export interface TeamSpend {
  month: string
  total: number
  byMember: Record<string, number>
}

/** その月に、チームで使った額（消した会話のぶんの繰り越しを含む） */
export function teamSpend(conversations: Conversation[], carry: TeamCarry | undefined, now: number): TeamSpend {
  const month = monthOf(now)
  let byMember: Record<string, number> = carry?.month === month ? { ...carry.spent } : {}
  for (const conv of conversations) byMember = addSpend(byMember, spendOfConversation(conv, month))
  return { month, total: Object.values(byMember).reduce((a, b) => a + b, 0), byMember }
}

/** 会話を消すときに、その会話のぶんを足した、新しい繰り越し（足すものが無ければ、そのまま） */
export function carryAfterRemoval(carry: TeamCarry | undefined, conv: Conversation, now: number): TeamCarry | undefined {
  const month = monthOf(now)
  const spent = spendOfConversation(conv, month)
  if (Object.keys(spent).length === 0) return carry?.month === month ? carry : undefined
  return { month, spent: addSpend(carry?.month === month ? carry.spent : {}, spent) }
}

export interface TeamCap {
  /** この実行で、使ってよい額の上限（この実行が、ここまでに使った額を含む） */
  usd: number
  /** どちらの上限か */
  scope: 'member' | 'team'
  /** これから使える額。0 以下なら、使い切っている（料金の見積もりができない呼び出しも、始めない） */
  left: number
}

/**
 * チームの予算から決まる、この実行の上限。チームでない・上限が無いときは undefined。
 * spentInRun は、この実行が、ここまでに使った額（spend にも、含まれている）
 */
export function teamCap(team: TeamInfo | null | undefined, spend: TeamSpend, by: Actor | undefined, spentInRun: number): TeamCap | undefined {
  if (!team) return undefined
  const caps: { left: number; scope: TeamCap['scope'] }[] = []
  if (typeof team.budgetUsd === 'number') caps.push({ left: team.budgetUsd - spend.total, scope: 'team' })
  const limit = by ? team.members.find((m) => m.id === by.id)?.limitUsd : undefined
  if (by && typeof limit === 'number') caps.push({ left: limit - (spend.byMember[by.id] ?? 0), scope: 'member' })
  if (caps.length === 0) return undefined
  const tightest = caps.reduce((a, b) => (b.left < a.left ? b : a))
  return { usd: spentInRun + Math.max(0, tightest.left), scope: tightest.scope, left: tightest.left }
}

/** エンジンに届いたチームの情報を、決まった形にする（おかしな値は、捨てる） */
export function normalizeTeam(raw: unknown): TeamInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as { budgetUsd?: unknown; members?: unknown }
  const amount = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
  const members = Array.isArray(r.members) ? r.members : []
  return {
    budgetUsd: amount(r.budgetUsd),
    members: members.flatMap((m) => {
      const x = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>
      if (typeof x.id !== 'string' || typeof x.name !== 'string' || !TEAM_ROLES.includes(x.role as TeamRole)) return []
      return [{ id: x.id, name: x.name.slice(0, 60), role: x.role as TeamRole, limitUsd: amount(x.limitUsd), active: x.active !== false }]
    }),
  }
}
