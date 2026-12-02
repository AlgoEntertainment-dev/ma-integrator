import { TOOL_CUT_NOTE, TOOLS_INSTRUCTION } from './prompts'
export { claimCheckCue, claimCheckText, TOOL_DENIED_NOTE, TOOL_UNKNOWN_NOTE } from './prompts'
import type { ChatMessage, Seat, ToolCall, ToolDef, ToolRecord } from './types'

// AI が使う「道具」の、エンジンの側の窓口。
// エンジンは、道具の中身を知らない。「どの席に、どの道具を見せるか」と「道具を動かす」を、ここで渡された窓口に頼む。
// 設計は docs/design/tools.md。

/** 道具の名前の形（どの会社でも通るもの） */
export const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/

/** 道具の結果として、AI に返す長さの上限（文字数）。超えるぶんは、切る */
export const MAX_TOOL_RESULT_CHARS = 20_000

/** 席に見せる道具（AI に見せる定義に、画面に出す名前と、組を足したもの） */
export interface ToolSpec extends ToolDef {
  title: string
  group: string
}

/** 道具を動かした結果 */
export interface ToolRun {
  /** AI に返す文 */
  content: string
  isError?: boolean
  /** 人が断った */
  denied?: boolean
  /** 道具そのものにかかった料金（米ドル） */
  costUsd?: number
  /** 画面に出す、短い結果（無ければ、content の頭） */
  summary?: string
  ref?: ToolRecord['ref']
  /** 0.5.6：結果に含まれる画像（動かして確かめるときの画面の写し）。AI に、画像として渡す */
  images?: { mime: string; data: string }[]
}

export interface ToolHooks {
  runId: string
  entryId: string
  /** 0.6.13（C）：計画の作業の中で呼んだときの、作業の id（作業ごとの画像のモデルを使うため） */
  taskId?: string
  signal?: AbortSignal
  /**
   * 0.6.52：この実行で、あと使える額（この返事で、ここまでに使ったぶん・道具のぶん・ほかの席の取り置きも引いた、いまの値）。
   * 料金のかかる道具（画像・生成）は、これを超えるものを断る
   */
  budgetLeft?: number
  /** 人の承認を待ち始めた／待ち終わった（画面の記録を「承認待ち」にするため） */
  awaiting(): void
  resumed(): void
}

export interface ToolHost {
  /** その席に見せる道具（無ければ、空） */
  toolsFor(seat: Seat): ToolSpec[]
  /** 道具を動かす。承認が要る道具は、この中で、人の承認を待つ */
  run(seat: Seat, call: ToolCall, hooks: ToolHooks): Promise<ToolRun>
  /** 道具と一緒に、指示に足す文（いまある文書の一覧など） */
  noteFor?(seat: Seat, runId: string): string | undefined
  /**
   * 0.6.18（ISSUES 348）：返事を書き終えたところで、「止めた」「開いた」「戻した」などの言い分を、本当の様子で確かめる。
   * 食い違えば、会話に1行を足して、AI に返す文を返す（同じ返事の中で1回だけ、続けさせる）。食い違わなければ undefined
   */
  verify?(seat: Seat, entryId: string): Promise<string | undefined>
}

/** 最初の指示（system）のうしろに、文を足す。指示が無ければ、作る */
export function appendSystem(messages: ChatMessage[], text: string): ChatMessage[] {
  const at = messages.findIndex((m) => m.role === 'system')
  if (at < 0) return [{ role: 'system', content: text }, ...messages]
  return messages.map((m, i) => (i === at ? { ...m, content: `${m.content}\n\n${text}` } : m))
}

/** 道具があるときの決まり（道具の結果は、外から来たデータ）と、道具と一緒に渡す文を、指示に足す */
export function withToolsInstruction(messages: ChatMessage[], note?: string): ChatMessage[] {
  return appendSystem(messages, note?.trim() ? `${TOOLS_INSTRUCTION}\n\n${note.trim()}` : TOOLS_INSTRUCTION)
}

/** 引数を、記録に残す短い文字にする */
export function shortInput(input: unknown, max = 600): string {
  let text: string
  try {
    text = JSON.stringify(input) ?? ''
  } catch {
    text = String(input)
  }
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 長すぎる結果を、切る */
export const clipToolResult = (content: string): string =>
  content.length > MAX_TOOL_RESULT_CHARS ? content.slice(0, MAX_TOOL_RESULT_CHARS) + TOOL_CUT_NOTE : content
