import { CLI_PROVIDER_ID, CLI_SEAT_KINDS, cliBilling, type CliSeatKind, type CliStatus } from '../engine'
import type { Conversation, Settings } from './types'

// 0.6.1（ISSUES 246）：初めて使うとき、ログインしてある契約の CLI があれば、それを最初の席にする（無ければ、今のまま）。
// 最初の依頼までのクリックを減らすため（0.6.0 の計測で、契約だけの人は、接続先とモデルを選び直す 4 クリックが余分だった）

/** 最初の席にしてよい、まだ何も決めていない会話か（席を1度も選んでいない・何も送っていない） */
export function pristineFirstConversation(conversations: Conversation[], settings: Pick<Settings, 'lastSeat'>): Conversation | undefined {
  if (settings.lastSeat || conversations.length !== 1) return undefined
  const conv = conversations[0]
  if (conv.entries.length > 0 || conv.runs.length > 0 || conv.seats.length !== 1) return undefined
  const seat = conv.seats[0]
  return seat.providerId !== CLI_PROVIDER_ID && !seat.modelId ? conv : undefined
}

/**
 * ログインしてある CLI から、最初の席を選ぶ：CLI_SEAT_KINDS の順（Claude Code・Codex…）。
 * 0.6.51：契約のログイン（定額）と分かるものだけ。API キーでログインしてある CLI・分からないものは選ばない（料金がかかるかもしれないため。利用者が自分で選ぶ）
 */
export function firstCliSeat(statuses: CliStatus[]): CliSeatKind | undefined {
  const usable = statuses.filter(
    (s): s is CliStatus & { kind: CliSeatKind } => (CLI_SEAT_KINDS as readonly string[]).includes(s.kind) && s.loggedIn === true && cliBilling(s.kind, s.method) === 'plan',
  )
  return usable.sort((a, b) => CLI_SEAT_KINDS.indexOf(a.kind) - CLI_SEAT_KINDS.indexOf(b.kind))[0]?.kind
}
