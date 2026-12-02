// 0.6.17：使った量と費用の画面の計算（通信をしない。画面に出す数と、CSV の中身だけ）。
// - 会話・席・会社・モデル・日・月ごとの費用（全部の会話の発言から。巻き戻しで畳んだ発言・やり直す前の返事も、料金はかかったので数える）
// - 道具ごとの費用（会話の合計に、もう入っている内訳。合計に二重に足さない）
// - 契約の利用枠：CLI が出力に出した知らせだけ（ログインの情報は読まない）。知らせが無ければ「分からない」

import { AGENT_LABEL, AGENT_PROVIDER_ID, CLI_PROVIDER_ID, type AgentKind, type Entry } from '../engine'
import type { Conversation } from './types'

export type CostGroup = 'conversation' | 'seat' | 'provider' | 'model' | 'day' | 'month'
export const COST_GROUPS: CostGroup[] = ['conversation', 'seat', 'provider', 'model', 'day', 'month']

export interface CostRow {
  key: string
  label: string
  calls: number
  promptTokens: number
  completionTokens: number
  costUsd: number
  /** トークン数×単価で見積もった呼び出しの数 */
  estimatedCalls: number
  /** 料金が分からなかった呼び出しの数（合計に入っていない） */
  unpricedCalls: number
  /** 契約の枠で動いた呼び出しの数（ドルの料金はかからない） */
  subscriptionCalls: number
}

const pad = (n: number): string => String(n).padStart(2, '0')
export const dayKey = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
export const monthKey = (ms: number): string => dayKey(ms).slice(0, 7)

const toolLabel = (kind: string | undefined): string => (kind && kind in AGENT_LABEL ? AGENT_LABEL[kind as AgentKind] : (kind ?? '?'))

/** 発言の会社（接続先）。CLI の席とエージェントは、そのツールごと */
function providerKey(e: Entry): { key: string; label?: string } {
  if (e.providerId === CLI_PROVIDER_ID) return { key: `cli:${e.modelId ?? ''}`, label: toolLabel(e.modelId) }
  if (e.providerId === AGENT_PROVIDER_ID || e.agent) return { key: `agent:${e.agent?.kind ?? e.modelId ?? ''}`, label: toolLabel(e.agent?.kind ?? e.modelId) }
  return { key: e.providerId ?? 'unknown' }
}

function groupKey(conv: Conversation, e: Entry, group: CostGroup): { key: string; label?: string } {
  switch (group) {
    case 'conversation':
      return { key: conv.id, label: conv.title }
    case 'seat':
      return { key: e.speakerName, label: e.speakerName }
    case 'provider':
      return providerKey(e)
    case 'model':
      return { key: e.modelId ?? 'unknown', label: e.modelId ?? '?' }
    case 'day':
      return { key: dayKey(e.createdAt), label: dayKey(e.createdAt) }
    case 'month':
      return { key: monthKey(e.createdAt), label: monthKey(e.createdAt) }
  }
}

/** AI の発言（人の発言を除く）。since があれば、その時刻から */
function* aiEntries(convs: Conversation[], since?: number): Generator<[Conversation, Entry]> {
  for (const conv of convs) for (const e of conv.entries) if (e.seatId !== null && (since === undefined || e.createdAt >= since)) yield [conv, e]
}

/** まとめ方ごとの費用（多い順。日・月は新しい順） */
export function costRows(convs: Conversation[], group: CostGroup, since?: number, label: (key: string) => string | undefined = () => undefined): CostRow[] {
  const rows = new Map<string, CostRow>()
  for (const [conv, e] of aiEntries(convs, since)) {
    const k = groupKey(conv, e, group)
    let row = rows.get(k.key)
    if (!row) {
      row = { key: k.key, label: k.label ?? label(k.key) ?? k.key, calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, estimatedCalls: 0, unpricedCalls: 0, subscriptionCalls: 0 }
      rows.set(k.key, row)
    }
    row.calls++
    row.promptTokens += e.usage?.promptTokens ?? 0
    row.completionTokens += e.usage?.completionTokens ?? 0
    if (e.costUsd === undefined) {
      if (e.status === 'done') row.unpricedCalls++
    } else {
      row.costUsd += e.costUsd
      if (e.costEstimated) row.estimatedCalls++
    }
    if (e.subscription || e.agentUsage?.subscription) row.subscriptionCalls++
  }
  const list = [...rows.values()]
  return group === 'day' || group === 'month' ? list.sort((a, b) => b.key.localeCompare(a.key)) : list.sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls)
}

export interface ToolCostRow {
  key: string
  calls: number
  costUsd: number
}

/** 道具ごとの費用（会話の合計に、もう入っている内訳）。料金のかからない道具は、回数だけ */
export function toolCostRows(convs: Conversation[], since?: number): ToolCostRow[] {
  const rows = new Map<string, ToolCostRow>()
  const add = (key: string, calls: number, usd: number): void => {
    const row = rows.get(key) ?? { key, calls: 0, costUsd: 0 }
    row.calls += calls
    row.costUsd += usd
    rows.set(key, row)
  }
  for (const [, e] of aiEntries(convs, since)) {
    for (const tool of e.tools ?? []) if (tool.status === 'done' || tool.costUsd !== undefined) add(tool.name, 1, tool.costUsd ?? 0)
    if (e.searchCount) add('web_search', e.searchCount, e.searchUnpriced ? 0 : (e.searchCostUsd ?? 0))
    if (e.agentImages?.count) add('agent_images', e.agentImages.count, e.agentImages.costUsd ?? 0)
    for (const g of e.agentGen ?? []) add(`gen:${g.kind}`, g.count, g.costUsd)
  }
  return [...rows.values()].sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls)
}

export interface QuotaView {
  kind: string
  /** 分かったこと（知らせが無ければ undefined ＝「分からない」） */
  type?: string
  status?: string
  utilization?: number
  /** 戻る時刻（UNIX 秒） */
  resetsAt?: number
  /** その知らせを受けた時刻 */
  seenAt?: number
}

/** 上限に当たったエラー（エンジンが「agent_usage_limit[種類] 枠 時刻:」の形で入れている） */
const LIMIT_ERROR = /^agent_usage_limit\[([a-z]+)\] ([a-z_0-9]+) (\d+):/

/** CLI ごとの、いちばん新しい利用枠の知らせ。kinds に挙げたものは、知らせが無くても「分からない」で並べる */
export function quotaViews(convs: Conversation[], kinds: string[] = ['claude', 'codex']): QuotaView[] {
  const latest = new Map<string, QuotaView>()
  const offer = (v: QuotaView): void => {
    const cur = latest.get(v.kind)
    if (!cur || (cur.seenAt ?? 0) <= (v.seenAt ?? 0)) latest.set(v.kind, v)
  }
  for (const conv of convs)
    for (const e of conv.entries) {
      if (e.quota) offer({ ...e.quota, seenAt: e.createdAt })
      const m = e.error ? LIMIT_ERROR.exec(e.error) : null
      if (m) offer({ kind: m[1], type: m[2], status: 'rejected', ...(Number(m[3]) > 0 ? { resetsAt: Number(m[3]) } : {}), seenAt: e.createdAt })
    }
  for (const kind of kinds) if (!latest.has(kind)) latest.set(kind, { kind })
  return [...latest.values()].sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind))
}

/** 古い知らせを、いまの残りとして見せない目安（戻る時刻が分からない知らせ） */
export const QUOTA_STALE_MS = 6 * 60 * 60 * 1000

/**
 * 0.6.36：いつも見える場所に出す、契約の枠（CLI が出力に出した知らせだけ）。分かったものだけを並べる。
 * 戻る時刻を過ぎたもの（枠が戻った）と、戻る時刻が分からず古いものは、出さない
 */
export function liveQuotas(convs: Conversation[], now: number): QuotaView[] {
  return quotaViews(convs, []).filter((q) => {
    if (q.status === undefined && q.utilization === undefined) return false
    if (q.resetsAt !== undefined) return q.resetsAt * 1000 > now
    return q.seenAt !== undefined && now - q.seenAt < QUOTA_STALE_MS
  })
}

/** CSV（表計算ソフトで開ける形）。頭に BOM を付ける（Excel で日本語が化けないように） */
export function costCsv(rows: CostRow[], header: string[]): string {
  const quote = (cell: string): string => (/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)
  const lines = [header, ...rows.map((r) => [r.label, String(r.calls), String(r.promptTokens), String(r.completionTokens), r.costUsd.toFixed(6), String(r.estimatedCalls), String(r.unpricedCalls), String(r.subscriptionCalls)])]
  return '\uFEFF' + lines.map((l) => l.map(quote).join(',')).join('\r\n') + '\r\n'
}
