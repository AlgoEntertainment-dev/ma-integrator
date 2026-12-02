import { buildMessages, visibleEntries } from './history'
import type { ChatMessage, Entry, Seat, View } from './types'

/** この割合を超えたら警告する */
export const CONTEXT_WARN_RATIO = 0.8

/**
 * トークン数の粗い見積もり。日本語などの全角文字は1文字1トークン、
 * それ以外は4文字1トークンとして数える（多めに見積もる）。
 * 実際の数が分からないところ（まだ送っていない分）にだけ使う。
 */
export function estimateTokens(text: string): number {
  let wide = 0
  for (const ch of text) if (ch.charCodeAt(0) > 0x2e7f) wide++
  const narrow = text.length - wide
  return wide + Math.ceil(narrow / 4)
}

/** 画像1枚の、多めのトークン数 */
export const IMAGE_TOKENS = 1500

/**
 * 添付1つのトークン数の粗い見積もり（多めに見積もる）。
 * テキストは大きさから、画像は1枚あたりの定額、PDF は大きさに応じて。
 */
export function estimateAttachmentTokens(a: { kind: 'text' | 'image' | 'pdf' | 'media'; size?: number; data?: string }): number {
  const bytes = a.size ?? (a.data ? Math.floor(a.data.length * 0.75) : 0)
  if (a.kind === 'text') return Math.ceil(bytes / 2)
  if (a.kind === 'image') return IMAGE_TOKENS
  return Math.max(1500, Math.ceil(bytes / 400))
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  return messages.reduce(
    (sum, m) =>
      sum +
      estimateTokens(m.content) +
      4 +
      (m.attachmentRefs ?? []).reduce((n, a) => n + estimateAttachmentTokens(a), 0) +
      (m.attachments ?? []).reduce((n, a) => n + estimateAttachmentTokens(a), 0) +
      (m.toolCalls ?? []).reduce((n, c) => n + estimateTokens(c.name) + estimateTokens(JSON.stringify(c.input ?? {})), 0) +
      (m.toolResults ?? []).reduce((n, r) => n + estimateTokens(r.content) + (r.images ?? []).length * IMAGE_TOKENS, 0),
    0,
  )
}

export interface ContextEstimate {
  tokens: number
  /** usage = 直前の応答の入力トークン数が基準 / estimate = 基準が無く、全部が文字数からの見積もり */
  basis: 'usage' | 'estimate'
}

/**
 * 次にその席を呼ぶときの入力トークン数の見込み。
 * 基準は、その席が同じ見せ方（view）で記録を受け取った直近の応答の「入力トークン数」（提供元が数えた実数）。
 * そこに、それ以降に足された分だけを見積もりで上乗せする。
 * 基準になる応答がまだ無いとき（最初の送信、足したばかりの席）だけ、全体を見積もる。
 */
export function estimateContextTokens(seat: Seat, transcript: Entry[], view: View, draft = ''): ContextEstimate {
  const draftTokens = draft.trim() ? estimateTokens(draft) + 4 : 0
  let baseIndex = -1
  for (let i = transcript.length - 1; i >= 0; i--) {
    const e = transcript[i]
    if (e.seatId === seat.id && e.status === 'done' && e.usage && e.promptView === view) {
      baseIndex = i
      break
    }
  }
  if (baseIndex < 0) {
    return {
      tokens: estimateMessagesTokens(buildMessages({ seat, transcript, view })) + draftTokens,
      basis: 'estimate',
    }
  }
  const base = transcript[baseIndex]
  let tokens = base.usage!.promptTokens
  // 基準の応答よりあとに足された発言。同時に出した発言は、記録上は前にあっても基準の入力には入っていない
  const added = transcript.filter(
    (e, i) =>
      i >= baseIndex ||
      (base.concurrent === true && e.concurrent === true && e.runId === base.runId && e.stepId === base.stepId),
  )
  for (const e of visibleEntries(added, seat.id, view)) {
    // 基準の応答そのものが履歴に残るなら、その出力（実数）が次の入力に加わる
    tokens += e === base ? base.usage!.completionTokens : estimateTokens(e.content) + 4
  }
  return { tokens: tokens + draftTokens, basis: 'usage' }
}

export interface ContextWarning {
  seatId: string
  seatName: string
  estimatedTokens: number
  contextLength: number
  basis: ContextEstimate['basis']
}

export interface ContextWarningOptions {
  ratio?: number
  /** 入力中でまだ送っていない文章 */
  draft?: string
}

/** 履歴がコンテキスト上限に近づいている席を返す。上限が不明な席は対象外。 */
export function contextWarnings(
  seats: Seat[],
  transcript: Entry[],
  view: View,
  contextLengthOf: (seat: Seat) => number | undefined,
  options: ContextWarningOptions = {},
): ContextWarning[] {
  const ratio = options.ratio ?? CONTEXT_WARN_RATIO
  const out: ContextWarning[] = []
  for (const seat of seats) {
    const limit = contextLengthOf(seat)
    if (!limit) continue
    const { tokens, basis } = estimateContextTokens(seat, transcript, view, options.draft)
    if (tokens >= limit * ratio) {
      out.push({ seatId: seat.id, seatName: seat.name, estimatedTokens: tokens, contextLength: limit, basis })
    }
  }
  return out
}
