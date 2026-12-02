import { isAgentSeat, type Seat, type ToolRun, type ToolSpec } from '../engine'
import type { Conversation, Settings, ToolApproval } from './types'

// AI が使う「道具」の、コアの側の決まり（状態は持たない。計算だけ）。
// 道具の出どころ（文書と表・記憶・画像・MCP）は、ここで決めた形の道具を、コアに渡す。
// コアは、それをまとめて、エンジンに渡す窓口（ToolHost）を作り、承認が要る道具は、人の承認を待つ。
// 設計は docs/design/tools.md。

/** アプリに入っている道具の組（MCP のサーバーは、「mcp:サーバーの番号」） */
export const BUILTIN_TOOL_GROUPS = ['docs', 'memory', 'image', 'music', '3d', 'video'] as const

/** 新しい席に、最初から付ける道具の組（設定で変えられる。MCP は、最初はオフ） */
export const DEFAULT_TOOL_GROUPS: string[] = ['docs', 'memory', 'image', 'music', '3d', 'video']

/** MCP のサーバーの道具の組の名前 */
export const mcpGroup = (serverId: string): string => `mcp:${serverId}`
export const isMcpGroup = (group: string): boolean => group.startsWith('mcp:')

/** 道具を動かすときに渡すもの */
export interface ToolContext {
  convId: string
  seat: Seat
  runId: string
  entryId: string
  /** 0.6.13（C）：計画の作業の中で呼んだときの、作業の id */
  taskId?: string
  signal?: AbortSignal
  /** 0.6.52：この実行で、あと使える額（いまの値。ToolHooks.budgetLeft） */
  budgetLeft?: number
}

/** 1つの道具 */
export interface AppTool {
  spec: ToolSpec
  /**
   * none＝承認なしで動かす（会話の中だけで、元に戻せるもの）
   * ask＝毎回、中身（引数）を見せて、人の承認を取る（書き込む・送る・消す・お金がかかる。外の道具は、既定でこれ）
   */
  approval: 'none' | 'ask'
  /** 「いつも許す」を選べるか（読むだけの道具で、人がそう決められるもの） */
  canAlways?: boolean
  /** 承認の画面に出す値段（米ドル） */
  price?(input: Record<string, unknown>, ctx?: ToolContext): number | undefined
  /** 承認をたずねる前に、引数を確かめる。動かせないもの（空・覚えられないもの、など）は、ここで結果を返して、たずねない */
  precheck?(input: Record<string, unknown>, ctx: ToolContext): ToolRun | undefined
  /** 承認の画面に出す、中身の説明（無ければ、引数の JSON） */
  preview?(input: Record<string, unknown>, ctx?: ToolContext): string
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolRun>
}

/** 道具の出どころ（文書と表・記憶・画像・MCP） */
export interface ToolSource {
  /** その席で使える組（groups）の中から、この出どころの道具を返す */
  tools(conv: Conversation, seat: Seat, groups: string[]): AppTool[]
  /** 道具と一緒に、AI への指示に足す文（いまある文書の一覧など）。無ければ、足さない */
  note?(conv: Conversation, seat: Seat, groups: string[], runId?: string): string | undefined
}

/** その席で使える道具の組。席に書いていなければ、設定の既定。エージェントの席には、道具を見せない */
export function seatToolGroups(seat: Seat, settings: Pick<Settings, 'defaultTools'>): string[] {
  if (isAgentSeat(seat)) return []
  return seat.tools ?? settings.defaultTools ?? DEFAULT_TOOL_GROUPS
}

/** 「いつも許す」の印に使う、道具の名前（組と、道具の名前） */
export const toolKey = (group: string, name: string): string => `${group}/${name}`

/** 0.6.52：料金のかかる道具の、あと使える額。会話の記録から数えた額と、実行が知らせたいまの額の、小さいほう（分からなければ undefined） */
export function leftOf(fromRecords: number | undefined, live: number | undefined): number | undefined {
  if (fromRecords === undefined) return live
  if (live === undefined) return fromRecords
  return Math.min(fromRecords, live)
}

/** その道具は、承認なしで動かしてよいか */
export function needsApproval(tool: AppTool, settings: Pick<Settings, 'toolAlways'>): boolean {
  if (tool.approval === 'none') return false
  // 「いつも許す」が効くのは、そう選べる道具（読むだけ）で、人が選んだものだけ
  return !(tool.canAlways && (settings.toolAlways ?? []).includes(toolKey(tool.spec.group, tool.spec.name)))
}

/** 承認の画面に出す引数（JSON を、読みやすく。長ければ、頭だけ） */
export function approvalInput(tool: AppTool, input: Record<string, unknown>, max = 4000, ctx?: ToolContext): string {
  let text: string
  try {
    text = tool.preview?.(input, ctx) ?? JSON.stringify(input, null, 2)
  } catch {
    text = String(input)
  }
  return text.length > max ? `${text.slice(0, max)}\n…` : text
}

/** 承認待ちを作る */
export function makeApproval(id: string, tool: AppTool, input: Record<string, unknown>, ctx: ToolContext, now: number): ToolApproval {
  const price = tool.price?.(input, ctx)
  return {
    id,
    runId: ctx.runId,
    entryId: ctx.entryId,
    seatName: ctx.seat.name,
    tool: tool.spec.name,
    title: tool.spec.title,
    group: tool.spec.group,
    input: approvalInput(tool, input, 4000, ctx),
    ...(price !== undefined ? { priceUsd: price } : {}),
    ...(tool.canAlways ? { canAlways: true } : {}),
    createdAt: now,
  }
}

/** 同じ名前の道具が2つあると、AI が呼び分けられない。あとから来たものを外す */
export function uniqueTools(tools: AppTool[]): AppTool[] {
  const seen = new Set<string>()
  return tools.filter((t) => (seen.has(t.spec.name) ? false : (seen.add(t.spec.name), true)))
}
