import type { ChatMessage, JsonSchemaSpec, Seat } from './types'
import type { TaskState } from './manager'
import { criteriaOf, extractJson, type Plan } from './plan'

/**
 * 0.6.0（A）：実行の途中で、人が「全体」のタブから、マネージャーに話しかける。
 * マネージャーは、新しい作業を足すか（0.6.65。承認は要らない）、計画を変えるか（まだ始まっていない作業の書き直し。人の承認が要る）、作業者に伝えるか、
 * 決めたことを作業ノートに書くか、答えるだけかを、決める。新しい権限（ネット・MCP）は、ここでは足さない（足すなら、計画の承認から）
 */
export type TalkDecision =
  | { action: 'tell'; seatId: string; text: string; reply: string }
  | { action: 'plan'; tasks: { id: string; instruction?: string; doneCriteria?: string }[]; reply: string }
  /** 0.6.65：新しい作業を足す（人の頼みごと。承認は要らない。いまの作業は止めない） */
  | { action: 'add'; tasks: { seatId: string; instruction: string; doneCriteria: string }[]; reply: string }
  | { action: 'note'; decision: string; reply: string }
  | { action: 'reply'; reply: string }

export const TALK_SCHEMA: JsonSchemaSpec = {
  name: 'manager_talk',
  schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['tell', 'add', 'plan', 'note', 'reply'] },
      seat: { type: 'string' },
      text: { type: 'string' },
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, seat: { type: 'string' }, instruction: { type: 'string' }, doneCriteria: { type: 'string' } },
          required: ['id', 'seat', 'instruction', 'doneCriteria'],
          additionalProperties: false,
        },
      },
      decision: { type: 'string' },
      reply: { type: 'string' },
    },
    required: ['action', 'seat', 'text', 'tasks', 'decision', 'reply'],
    additionalProperties: false,
  },
}

const oneLine = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max)

const TALK_INSTRUCTION = `あなたは、作業を進めているチームのマネージャーです。作業の途中で、人（ユーザー）が、あなたに話しかけました。
人の言うことを踏まえて、次のどれか1つを選び、JSON だけで答えてください。
- tell：作業中（か、これから始める）作業者に、伝えれば足りる。seat に作業者の席の id、text に作業者へ伝える文を書く
- add：人が、新しい頼みごと（いまの計画に無い作業）を足した。tasks に、作業をする作業者の席の id（seat）と、instruction・doneCriteria を書く（id は空の文字列）。人の承認なしで、計画の後ろに足し、この実行の中で行う（いまの作業は止めない）
- plan：まだ始まっていない作業の、指示か完成の条件を変える必要がある。tasks に、変える作業の id と、新しい instruction・doneCriteria（変えないものは空の文字列。seat も空の文字列）を書く。人が承認してから変わる
- note：決めたこと（方針・決まり）が変わった。decision に、作業ノートの「決めたこと」に足す1行を書く
- reply：答えるだけでよい（質問への答えなど）
人の話しかけに、新しい頼みごとや直してほしいことが入っていれば、reply や note だけで済ませず、tell か add を選んでください。頼みごとが いくつもあれば、add の tasks に全部入れてください。1つも落とさないでください。
どれでも、reply に、人への短い返事を書いてください（何をするかを、やさしい日本語で）。
新しい権限（ネットや MCP を使うこと）は、ここでは足せません。要るときは、reply で、そのことを伝えてください。
使わない欄は、空の文字列か、空の配列にしてください。`

/** マネージャーに渡すもの：依頼・計画と作業の様子・決めたこと・人が作業者に伝えたこと・人の話しかけ */
export function talkMessages(input: {
  manager: Seat
  request: string
  plan: Plan
  board: TaskState[]
  seats: Seat[]
  decisions: string
  text: string
}): ChatMessage[] {
  const nameOf = (id: string): string => input.seats.find((s) => s.id === id)?.name ?? id
  const tasks = input.plan.tasks
    .map((task) => {
      const state = input.board.find((s) => s.taskId === task.id)
      const direct = state?.direct?.length ? `\n  人が直接伝えたこと：${state.direct.map((d) => oneLine(d, 200)).join(' / ')}` : ''
      return `- ${task.id}（席 ${task.seatId}・${nameOf(task.seatId)}・${state?.status ?? 'waiting'}）：${oneLine(task.instruction, 400)}\n  完成の条件：${criteriaOf(task.doneCriteria).map((c) => oneLine(c, 160)).join(' / ')}${direct}`
    })
    .join('\n')
  const body = [
    `# 依頼\n${input.request.slice(0, 4000)}`,
    `# 計画と、いまの様子\n${tasks}`,
    input.decisions.trim() ? `# 作業ノートの「決めたこと」\n${input.decisions.slice(0, 4000)}` : '',
    `# 人の話しかけ\n${input.text.slice(0, 4000)}`,
  ]
    .filter(Boolean)
    .join('\n\n')
  return [
    { role: 'system', content: [input.manager.role?.trim(), TALK_INSTRUCTION].filter(Boolean).join('\n\n') },
    { role: 'user', content: body },
  ]
}

/** マネージャーの答えを、決まった形にする。おかしなところは、答えるだけ（reply）に落とす */
export function parseTalk(content: string, plan: Plan, board: TaskState[]): TalkDecision {
  let raw: Record<string, unknown> = {}
  try {
    const v = extractJson(content)
    if (v && typeof v === 'object' && !Array.isArray(v)) raw = v as Record<string, unknown>
  } catch {
    raw = {}
  }
  const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const reply = str(raw.reply, 2000) || (Object.keys(raw).length === 0 ? content.trim().slice(0, 2000) : '')
  const workers = new Set(plan.tasks.map((t) => t.seatId))
  if (raw.action === 'tell') {
    const seatId = str(raw.seat, 200)
    const text = str(raw.text, 4000)
    if (workers.has(seatId) && text) return { action: 'tell', seatId, text, reply }
  }
  if (raw.action === 'add' && Array.isArray(raw.tasks)) {
    const tasks = raw.tasks
      .slice(0, 10)
      .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
      .map((t) => ({ seatId: str(t.seat, 200), instruction: str(t.instruction, 20000), doneCriteria: str(t.doneCriteria, 4000) }))
      .filter((t) => workers.has(t.seatId) && t.instruction)
    if (tasks.length > 0) return { action: 'add', tasks, reply }
  }
  if (raw.action === 'plan' && Array.isArray(raw.tasks)) {
    const waiting = new Set(board.filter((s) => s.status === 'waiting').map((s) => s.taskId))
    const tasks = raw.tasks
      .slice(0, 50)
      .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
      .map((t) => ({ id: str(t.id, 200), instruction: str(t.instruction, 20000), doneCriteria: str(t.doneCriteria, 4000) }))
      .filter((t) => waiting.has(t.id) && (t.instruction || criteriaOf(t.doneCriteria).length > 0))
      .map((t) => ({ id: t.id, ...(t.instruction ? { instruction: t.instruction } : {}), ...(criteriaOf(t.doneCriteria).length > 0 ? { doneCriteria: t.doneCriteria } : {}) }))
    if (tasks.length > 0) return { action: 'plan', tasks, reply }
  }
  if (raw.action === 'note') {
    const decision = oneLine(str(raw.decision, 400), 400)
    if (decision) return { action: 'note', decision, reply }
  }
  return { action: 'reply', reply: reply || '（答えがありませんでした）' }
}
