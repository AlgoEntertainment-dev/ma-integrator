import { t } from '../i18n'
import { GLOBAL_SCOPE, looksSecret, tidy, workspaceScope, type AddOutcome, type MemoryScope } from '../memory/memory'
import type { AppTool, ToolSource } from './tools'
import type { Conversation } from './types'

// 記憶の、コアの側（道具と、範囲の決まり）。状態は持たない。
// - 覚えるのは、人が承認したときだけ：AI が道具（memory_save）を呼ぶ → 承認の画面に、覚える文が出る → 人が「許す」を選ぶ
// - 人が「覚えて」と言ったときも、同じ道を通る（何を、どの文で覚えるのかを、覚える前に見られる）
// - 記憶の読み書きそのものは、コアが受け持つ（PC の中の Markdown のメモ）

/** 記憶のメモの置き場所（PC の中）。無い環境（サーバー版・スマホ）では、記憶は使えない */
export interface MemoryStore {
  /** メモの名前（global、ws-…）の一覧 */
  list(): Promise<string[]>
  /** メモを読む（Markdown）。無ければ、空 */
  load(key: string): Promise<string>
  save(key: string, markdown: string): Promise<void>
  remove(key: string): Promise<void>
}

/** その会話の作業場所の、記憶の範囲。作業場所を選んでいなければ、無い */
export function workspaceScopeOf(conv: Pick<Conversation, 'workspace'>): { key: string; label: string } | null {
  return conv.workspace ? { key: workspaceScope(conv.workspace.path), label: conv.workspace.path } : null
}

/** その会話で、読む記憶の範囲（全体と、その作業場所） */
export function scopesFor(conv: Pick<Conversation, 'workspace'>, memory: MemoryScope[]): MemoryScope[] {
  const ws = workspaceScopeOf(conv)
  return memory.filter((scope) => scope.key === GLOBAL_SCOPE || scope.key === ws?.key)
}

export const MEMORY_TOOL = 'memory_save'

/** 記憶に足した結果を、AI に返す文にする */
export function saveResultText(outcome: AddOutcome): { content: string; isError: boolean } {
  if (outcome.ok) return { content: t.memory.tool.saved, isError: false }
  return { content: t.memory.tool[outcome.reason], isError: true }
}

/**
 * 記憶の道具（memory_save）。
 * suggest＝AI のほうから、候補を出してよいか（設定）。オフなら、ユーザーが、はっきり頼んだときだけ。
 * add は、コアが渡す（承認のあとで、メモに書く）
 */
export function memoryToolSource(options: {
  available: () => boolean
  suggest: () => boolean
  add: (convId: string, where: 'global' | 'workspace', text: string) => Promise<AddOutcome>
}): ToolSource {
  const tool = (conv: Conversation): AppTool => {
    const ws = workspaceScopeOf(conv)
    const whereOf = (input: Record<string, unknown>): 'global' | 'workspace' => (input.scope === 'workspace' && ws ? 'workspace' : 'global')
    return {
      spec: {
        name: MEMORY_TOOL,
        title: t.memory.tool.title,
        group: 'memory',
        description: [t.memory.tool.description, options.suggest() ? t.memory.tool.whenSuggest : t.memory.tool.whenAsked, ws ? t.memory.tool.scopeNote : ''].filter(Boolean).join('\n'),
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: t.memory.tool.textArg },
            ...(ws ? { scope: { type: 'string', enum: ['global', 'workspace'], description: t.memory.tool.scopeArg } } : {}),
          },
          required: ['text'],
        },
      },
      // 覚えることは、あとの会話にも効く。毎回、覚える文を見せて、人が決める
      approval: 'ask',
      preview: (input) => `${tidy(String(input.text ?? ''))}\n\n${whereOf(input) === 'workspace' && ws ? t.memory.tool.toWorkspace(ws.label) : t.memory.tool.toGlobal}`,
      // 承認をたずねる前に、覚えられないもの（空・鍵らしいもの）は、断る
      precheck: (input) => {
        const text = tidy(typeof input.text === 'string' ? input.text : '')
        if (!text) return { content: t.memory.tool.empty, isError: true }
        if (looksSecret(text)) return { content: t.memory.tool.secret, isError: true }
        return undefined
      },
      run: async (input, ctx) => {
        const text = typeof input.text === 'string' ? input.text : ''
        const outcome = await options.add(ctx.convId, whereOf(input), text)
        return { ...saveResultText(outcome), ...(outcome.ok ? { summary: outcome.item.text.slice(0, 80) } : {}) }
      },
    }
  }
  return {
    tools: (conv, _seat, groups) => (options.available() && groups.includes('memory') && !conv.memoryOff ? [tool(conv)] : []),
  }
}
