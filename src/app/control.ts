import { isRunActive, isRunAwaiting } from '../engine'
import type { Conversation } from './types'

// 0.6.40：ほかの AI（Claude Code など）から、このアプリを操作する MCP の道具の中身。
// 受け口（127.0.0.1 だけ・合言葉つき）は Rust 側。ここは、コアの状態を読んで答え、コアの今の仕組みで送る・止めるだけ。
// 人の承認が要るもの（計画・道具・取り込み・判断）と、設定・キー・会話を消すは、ここには無い（承認は、アプリの画面で人がする）。
// AI に返す文は英語（道具を使う AI 向け）。

export const CONTROL_TOOLS = ['list_conversations', 'read_conversation', 'new_conversation', 'send_message', 'stop', 'wait_for_reply'] as const
export type ControlTool = (typeof CONTROL_TOOLS)[number]

/** 1つの発言に返す長さの上限（長いものは、ここで切る） */
export const CONTROL_TEXT_MAX = 4000
/** 送る文の長さの上限 */
export const CONTROL_SEND_MAX = 20000
/** 「終わったら送る」に入れられる長さ（作業中の入力欄と同じ） */
export const CONTROL_QUEUE_MAX = 4000
export const CONTROL_WAIT_MAX_S = 120

/**
 * 会話の様子（AI 向け）。idle＝まだ何もしていない／working＝動いている／waiting_for_human＝アプリの画面で、人の答えを待っている／
 * done＝最後の実行が終わった／failed＝失敗・予算で止まった／stopped＝人が止めた
 */
export type ControlStatus = 'idle' | 'working' | 'waiting_for_human' | 'done' | 'failed' | 'stopped'

export function controlStatus(conv: Conversation, busy = false): ControlStatus {
  if (waitingFor(conv)) return 'waiting_for_human'
  if (busy || conv.runs.some((r) => isRunActive(r.status))) return 'working'
  const last = conv.runs.at(-1)
  if (!last) return 'idle'
  if (last.status === 'completed') return 'done'
  if (last.status === 'failed' || last.status === 'budget_exceeded') return 'failed'
  return 'stopped'
}

/** 人の答えを待っているなら、その中身（AI 向けの短い説明） */
export function waitingFor(conv: Conversation): string | null {
  const run = conv.runs.find((r) => isRunAwaiting(r.status) || !!r.amendAsk)
  if (run?.status === 'awaiting_approval') return 'a person must approve the plan in the app'
  if (run?.status === 'awaiting_decision') return 'a person must make a decision in the app'
  if (run?.status === 'interrupted') return 'interrupted work; a person must choose how to continue in the app'
  if (run?.amendAsk) return 'a person must approve the changed tasks in the app'
  if ((conv.approvals ?? []).length > 0) return 'a person must approve a tool use in the app'
  if (conv.askIntegrate) return 'a person must answer whether to merge the previous work in the app'
  return null
}

const shorten = (text: string, max = CONTROL_TEXT_MAX): string => (text.length <= max ? text : `${text.slice(0, max)}\n...(shortened; ${text.length} characters in total)`)

const iso = (ms: number | undefined): string | undefined => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined)

/** 発言を、AI 向けの形にする（巻き戻しで畳んだもの・やり直す前のものは除く） */
function messagesOf(conv: Conversation, filter?: (runId: string) => boolean): Record<string, unknown>[] {
  return conv.entries
    .filter((e) => !e.rewound && !e.superseded && (!filter || filter(e.runId)))
    .map((e) => ({
      id: e.id,
      from: e.seatId === null ? 'user' : 'ai',
      speaker: e.speakerName,
      kind: e.kind,
      status: e.status,
      at: iso(e.createdAt),
      text: shorten(e.content),
      ...(e.error ? { error: shorten(e.error, 500) } : {}),
    }))
}

export function listConversations(conversations: Conversation[], limit: number, busy: (id: string) => boolean): string {
  const items = [...conversations]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map((c) => ({ id: c.id, title: c.title, status: controlStatus(c, busy(c.id)), updated_at: iso(c.updatedAt), messages: c.entries.length }))
  return JSON.stringify({ conversations: items, total: conversations.length })
}

export function readConversation(conv: Conversation, last: number, busy: boolean, onlyLastRun = false): string {
  const lastRun = conv.runs.at(-1)?.id
  const messages = messagesOf(conv, onlyLastRun && lastRun ? (id) => id === lastRun : undefined)
  const waiting = waitingFor(conv)
  return JSON.stringify({
    id: conv.id,
    title: conv.title,
    status: controlStatus(conv, busy),
    ...(waiting ? { waiting_for: waiting } : {}),
    ...((conv.queued?.length ?? 0) > 0 ? { queued_messages: conv.queued!.length } : {}),
    messages: messages.slice(-last),
    ...(messages.length > last ? { earlier_messages_not_shown: messages.length - last } : {}),
  })
}

/** コアの中の、道具に使う口（テストでは、偽物） */
export interface ControlPorts {
  conversations(): Conversation[]
  /** 送る準備や返事の途中など、実行の記録に出ていない動きがあるか */
  busy(convId: string): boolean
  newId(): string
  create(id: string, title?: string): void
  /** 送れないなら、その理由（画面と同じ判断） */
  blocker(convId: string): string | null
  send(convId: string, text: string): void
  queue(convId: string, text: string): void
  stop(convId: string): void
  sleep(ms: number): Promise<void>
  now(): number
}

export interface ControlOutcome {
  content: string
  isError?: boolean
}

const fail = (content: string): ControlOutcome => ({ content, isError: true })
const ok = (value: unknown): ControlOutcome => ({ content: typeof value === 'string' ? value : JSON.stringify(value) })

const intArg = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(min, n))
}
const strArg = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

export async function runControl(tool: string, args: Record<string, unknown>, ports: ControlPorts): Promise<ControlOutcome> {
  if (!(CONTROL_TOOLS as readonly string[]).includes(tool)) return fail('Unknown tool.')
  if (tool === 'list_conversations') return ok(listConversations(ports.conversations(), intArg(args.limit, 1, 100, 30), (id) => ports.busy(id)))

  if (tool === 'new_conversation') {
    const title = strArg(args.title).slice(0, 200)
    const message = strArg(args.message)
    if (message.length > CONTROL_SEND_MAX) return fail(`The message is too long (max ${CONTROL_SEND_MAX} characters).`)
    const id = ports.newId()
    ports.create(id, title || undefined)
    if (!message) return ok({ conversation_id: id, result: 'created' })
    const blocker = ports.blocker(id)
    if (blocker) return ok({ conversation_id: id, result: 'created_not_sent', reason: blocker })
    ports.send(id, message)
    return ok({ conversation_id: id, result: 'sent', next: 'Call wait_for_reply to get the answer.' })
  }

  const convId = strArg(args.conversation_id)
  const find = (): Conversation | undefined => ports.conversations().find((c) => c.id === convId)
  const conv = find()
  if (!conv) return fail('Unknown conversation_id. Call list_conversations to see the ids.')

  if (tool === 'read_conversation') return ok(readConversation(conv, intArg(args.last, 1, 50, 10), ports.busy(convId)))

  if (tool === 'stop') {
    ports.stop(convId)
    return ok({ result: 'stop_requested' })
  }

  if (tool === 'send_message') {
    const text = strArg(args.text)
    if (!text) return fail('text is empty.')
    if (text.length > CONTROL_SEND_MAX) return fail(`The text is too long (max ${CONTROL_SEND_MAX} characters).`)
    const waiting = waitingFor(conv)
    if (waiting) return fail(`Not sent: ${waiting}. Ask the person to check the app.`)
    if (controlStatus(conv, ports.busy(convId)) === 'working') {
      if (text.length > CONTROL_QUEUE_MAX) return fail(`The conversation is working. Only messages up to ${CONTROL_QUEUE_MAX} characters can be queued; call wait_for_reply first.`)
      const before = conv.queued?.length ?? 0
      ports.queue(convId, text)
      if ((find()?.queued?.length ?? 0) <= before) return fail('Not queued: the queue is full. Call wait_for_reply first.')
      return ok({ result: 'queued', note: 'The conversation is working. The message will be sent when the current work ends.' })
    }
    const blocker = ports.blocker(convId)
    if (blocker) return fail(`Not sent: ${blocker}`)
    ports.send(convId, text)
    return ok({ result: 'sent', next: 'Call wait_for_reply to get the answer.' })
  }

  // wait_for_reply：動き終わるか、人の答えを待つまで待つ（「終わったら送る」の残りも、送り終わるまで）
  const timeout = intArg(args.timeout_seconds, 1, CONTROL_WAIT_MAX_S, 60) * 1000
  const until = ports.now() + timeout
  for (;;) {
    const now = find()
    if (!now) return fail('The conversation was removed.')
    const status = controlStatus(now, ports.busy(convId))
    const pending = status !== 'waiting_for_human' && (status === 'working' || (now.queued?.length ?? 0) > 0)
    if (!pending || ports.now() >= until) {
      const body = JSON.parse(readConversation(now, 20, ports.busy(convId), true)) as Record<string, unknown>
      return ok(pending ? { ...body, timed_out: true, note: 'Still working. Call wait_for_reply again.' } : body)
    }
    await ports.sleep(500)
  }
}
