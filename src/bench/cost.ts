import { matchOpenRouterModel } from '../app/priceMap'
import type { Conversation, ModelsState, RunRecord } from '../app/types'
import { AGENT_KINDS, AGENT_PROVIDER_ID, AGENT_VENDOR, type AgentKind, type AgentModelUsage } from '../engine'
import type { BenchPrice } from './config'

// 費用を、トークン数×単価で計算する（エージェントも、API のモデルも、同じやり方で）。
// ツールが自分で知らせた費用（手元の見積もり）は、別に取っておく（比べられるように）。
// 単価が分からないモデルがあれば、費用は「分からない」（null）にする（間違った単価で、計算しない）。

/** モデルごとに足し合わせた、トークン数 */
export interface TokenLine {
  /** agent＝コーディングエージェント ／ api＝API のモデルの席 */
  source: 'agent' | 'api'
  /** 単価を引く接続先（anthropic・openai・google・openrouter など） */
  provider: string
  /** モデルの ID。分からなければ null（単価を引けない） */
  model: string | null
  /** reported＝ツールが知らせた ／ declared＝設定（agentModels）に書いてあった ／ seat＝席のモデル ／ unknown＝分からない */
  modelSource: 'reported' | 'declared' | 'seat' | 'unknown'
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens?: number
  /** tree＝エージェントの中の下請け（サブエージェント）のぶんも含む ／ main＝含まない（または、分からない） */
  scope: 'tree' | 'main'
}

export interface RunTokens {
  lines: TokenLine[]
  /** ツールと接続先が知らせた費用の合計（知らせが1つも無ければ null） */
  reportedUsd: number | null
  /** トークン数を知らせなかった呼び出しがある（費用は、分かったぶんだけ） */
  incomplete: boolean
  /** 費用を読むときの注意（結果に、そのまま書く） */
  notes: string[]
}

/**
 * Claude Code で、続きとして頼んだ呼び出しの結果が、「そのセッションの、ここまでの合計」になる版か。
 * 公式の文書：v2.1.277 から、続きの呼び出しの結果には、前の呼び出しのぶんも入る（足し合わせると、二重に数える）。
 * 版が読めないときは、新しい版として扱う（二重に数えないほうに倒す）
 */
export function claudeResumeIsCumulative(version: string | undefined): boolean {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')
  if (!found) return true
  const [major, minor, patch] = found.slice(1).map(Number)
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 277)))
}

const isAgentKind = (kind: string | undefined): kind is AgentKind => AGENT_KINDS.some((k) => k === kind)

interface SessionTotal {
  kind: AgentKind
  models: AgentModelUsage[]
  scope: 'tree' | 'main'
  costUsd?: number
}

const addModels = (into: AgentModelUsage[], more: AgentModelUsage[]): AgentModelUsage[] => {
  const out = into.map((m) => ({ ...m }))
  for (const m of more) {
    const same = out.find((o) => o.model === m.model)
    if (!same) {
      out.push({ ...m })
      continue
    }
    same.inputTokens += m.inputTokens
    same.cachedInputTokens += m.cachedInputTokens
    same.cacheWriteTokens += m.cacheWriteTokens
    same.outputTokens += m.outputTokens
    if (m.reasoningTokens !== undefined || same.reasoningTokens !== undefined) same.reasoningTokens = (same.reasoningTokens ?? 0) + (m.reasoningTokens ?? 0)
    if (m.costUsd !== undefined || same.costUsd !== undefined) same.costUsd = (same.costUsd ?? 0) + (m.costUsd ?? 0)
  }
  return out
}

export interface TokenOptions {
  /** モデルの名前を知らせないエージェントが使っているモデル（設定の agentModels） */
  agentModels: Partial<Record<AgentKind, string>>
  /** エージェントの版（Claude Code の、続きの呼び出しの数え方を決めるのに使う） */
  agentVersions: Partial<Record<AgentKind, string>>
}

/** その実行で使ったトークン数を、モデルごとにまとめる */
export function tokensOf(conv: Conversation, run: RunRecord, options: TokenOptions): RunTokens {
  const entries = conv.entries.filter((e) => e.runId === run.id && e.seatId !== null)
  const notes: string[] = []
  let reported: number | null = null
  const report = (usd: number | undefined): void => {
    if (typeof usd === 'number') reported = (reported ?? 0) + usd
  }

  // ---- エージェント：セッションごとに足す。続きの呼び出しが「ここまでの合計」を知らせる版では、最後の知らせで置き換える ----
  const sessions = new Map<string, SessionTotal>()
  let silent = 0
  let replaced = false
  for (const e of entries) {
    if (e.providerId !== AGENT_PROVIDER_ID || !isAgentKind(e.modelId)) continue
    const usage = e.agentUsage
    if (!usage) {
      // 始める前に止めた呼び出しは、数えない。動いたのに、知らせが無かった呼び出しは、費用が分からない
      if (e.status !== 'aborted' || e.content) silent++
      // ツールが費用だけを知らせていたら、それは控える
      report(e.costUsd)
      continue
    }
    const kind = e.modelId
    const key = `${kind}:${usage.sessionId ?? e.id}`
    const before = sessions.get(key)
    const cumulative = kind === 'claude' && usage.resumed === true && !!usage.sessionId && claudeResumeIsCumulative(options.agentVersions.claude)
    if (!before || cumulative) {
      if (before && cumulative) replaced = true
      sessions.set(key, { kind, models: usage.models.map((m) => ({ ...m })), scope: usage.scope, ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}) })
    } else {
      sessions.set(key, {
        kind,
        models: addModels(before.models, usage.models),
        scope: before.scope === 'tree' && usage.scope === 'tree' ? 'tree' : 'main',
        ...(before.costUsd !== undefined || usage.costUsd !== undefined ? { costUsd: (before.costUsd ?? 0) + (usage.costUsd ?? 0) } : {}),
      })
    }
  }
  if (replaced) notes.push('Claude Code の、続きとして頼んだ呼び出しは、そのセッションの合計を知らせるので、最後の知らせだけを数えました（二重に数えないため）。')
  if (silent > 0) notes.push(`エージェントが、トークン数を知らせなかった呼び出しが ${silent} 回あります（途中で止まった、など）。そのぶんの費用は、入っていません。`)

  const lines: TokenLine[] = []
  const push = (line: TokenLine): void => {
    const same = lines.find((l) => l.source === line.source && l.provider === line.provider && l.model === line.model && l.modelSource === line.modelSource)
    if (!same) {
      lines.push({ ...line })
      return
    }
    same.inputTokens += line.inputTokens
    same.cachedInputTokens += line.cachedInputTokens
    same.cacheWriteTokens += line.cacheWriteTokens
    same.outputTokens += line.outputTokens
    if (line.reasoningTokens !== undefined || same.reasoningTokens !== undefined) same.reasoningTokens = (same.reasoningTokens ?? 0) + (line.reasoningTokens ?? 0)
    if (line.scope === 'main') same.scope = 'main'
  }
  for (const total of sessions.values()) {
    report(total.costUsd)
    const declared = options.agentModels[total.kind]
    for (const m of total.models) {
      push({
        source: 'agent',
        provider: AGENT_VENDOR[total.kind],
        model: m.model ?? declared ?? null,
        modelSource: m.model ? 'reported' : declared ? 'declared' : 'unknown',
        inputTokens: m.inputTokens,
        cachedInputTokens: m.cachedInputTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        outputTokens: m.outputTokens,
        ...(m.reasoningTokens !== undefined ? { reasoningTokens: m.reasoningTokens } : {}),
        scope: total.scope,
      })
    }
  }
  if (lines.some((l) => l.source === 'agent' && l.scope === 'main')) {
    notes.push('エージェントの中の下請け（サブエージェント）のぶんが、トークン数に入っているかは、このツールの知らせからは分かりません（下請けを使わせない設定なら、関係ありません）。')
  }

  // ---- API のモデルの席（計画・レビュー・確認・最終報告） ----
  for (const e of entries) {
    if (e.providerId === AGENT_PROVIDER_ID) continue
    report(e.costUsd)
    if (!e.usage || !e.providerId) continue
    push({ source: 'api', provider: e.providerId, model: e.modelId ?? null, modelSource: e.modelId ? 'seat' : 'unknown', inputTokens: e.usage.promptTokens, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: e.usage.completionTokens, scope: 'main' })
  }
  return { lines, reportedUsd: reported, incomplete: silent > 0, notes }
}

/** 単価の出どころ：config＝設定ファイルの prices ／ list＝エンジンが持っているモデル一覧（OpenRouter の公開の一覧） */
export type PricedBy = BenchPrice & { source: 'config' | 'list' }
export type PriceLookup = (provider: string, model: string) => PricedBy | undefined

/** 末尾の日付（-20251101 や -2024-08-06）を外す */
const withoutDate = (id: string): string => id.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')

/**
 * 単価の引き方：まず、設定ファイルの prices（モデルの ID そのまま。無ければ、末尾の日付を外したもの）。
 * 無ければ、エンジンが持っているモデル一覧の単価（アプリの料金の推定と同じ、OpenRouter の公開の一覧）。
 * 一覧には、キャッシュから読んだ入力の単価が無いので、そのぶんは、入力と同じ単価で数える（高めに出る）
 */
export function priceLookup(prices: Record<string, BenchPrice>, models: Record<string, ModelsState> = {}): PriceLookup {
  return (provider, model) => {
    const direct = prices[model] ?? prices[withoutDate(model)]
    if (direct) return { ...direct, source: 'config' }
    const list = models.openrouter?.list ?? []
    const listed = provider === 'openrouter' ? list.find((m) => m.id === model) : matchOpenRouterModel(provider, model, list)
    if (listed?.promptPrice === undefined || listed.completionPrice === undefined) return undefined
    return { input: listed.promptPrice * 1_000_000, output: listed.completionPrice * 1_000_000, source: 'list' }
  }
}

export interface RunCost {
  /** トークン数×単価（米ドル）。単価が分からないモデルが1つでもあれば null */
  usd: number | null
  /** 単価が分かったぶんだけの合計 */
  pricedUsd: number
  /** 単価が分からなかったモデル */
  unpriced: string[]
  /** モデルごとの内訳 */
  byModel: { model: string; usd: number; source: 'config' | 'list' }[]
}

export function costOf(lines: TokenLine[], lookup: PriceLookup): RunCost {
  const unpriced: string[] = []
  const byModel: RunCost['byModel'] = []
  let pricedUsd = 0
  for (const line of lines) {
    const price = line.model ? lookup(line.provider, line.model) : undefined
    if (!price || !line.model) {
      const name = line.model ?? `${line.provider}（モデルの名前が、分からない）`
      if (!unpriced.includes(name)) unpriced.push(name)
      continue
    }
    const usd = (line.inputTokens * price.input + line.cachedInputTokens * (price.cachedInput ?? price.input) + line.cacheWriteTokens * (price.cacheWrite ?? price.input) + line.outputTokens * price.output) / 1_000_000
    pricedUsd += usd
    const same = byModel.find((m) => m.model === line.model)
    if (same) same.usd += usd
    else byModel.push({ model: line.model, usd, source: price.source })
  }
  return { usd: unpriced.length === 0 ? pricedUsd : null, pricedUsd, unpriced, byModel }
}
