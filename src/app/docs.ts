import { t } from '../i18n'
import { DOC_LIMITS, cleanTitle, createDoc, replaceOnce, updateDoc, type Doc, type DocError, type DocKind } from '../docs/docs'
import { sheetToMarkdown } from '../docs/export'
import { isFormula, parseCsv } from '../docs/sheet'
import type { AppTool, ToolSource } from './tools'
import type { Conversation } from './types'

// 文書と表の、コアの側（AI が使う道具）。状態は持たない。
// - 道具は3つ：作る（doc_create）、直す（doc_update）、読む（doc_read）
// - 会話の中だけのもので、直すたびに前の版が残る（元に戻せる）ので、承認は、たずねない
// - いまある文書と表の一覧は、指示に添える（AI が、番号で読み書きできるように）

export const DOC_TOOLS = { create: 'doc_create', update: 'doc_update', read: 'doc_read' } as const

/** 道具が、会話の文書を書き換える窓口（コアが渡す）。fn が null を返したら、変えない */
export type ChangeDocs = (convId: string, fn: (docs: Doc[]) => Doc[] | null) => void

const errorText = (error: DocError): string => t.docs.tool.errors[error]

const kindOf = (value: unknown): DocKind => (value === 'sheet' ? 'sheet' : 'doc')

/** AI に見せる、文書・表の中身。表は、計算した値も添える（式があるときだけ） */
export function readForModel(doc: Doc): string {
  const head = t.docs.tool.readHead(doc.id, t.docs.kind[doc.kind], doc.title, doc.rev)
  if (doc.kind !== 'sheet') return `${head}\n\n${doc.content}`
  const rows = parseCsv(doc.content)
  const computed = rows.some((row) => row.some(isFormula)) ? `\n\n${t.docs.tool.computed}\n${sheetToMarkdown(rows)}` : ''
  return `${head}\n\n${doc.content}${computed}`
}

/** いまある文書と表の一覧（指示に添える）。無ければ、足さない */
export function docsNote(docs: Doc[] | undefined): string | undefined {
  if (!docs?.length) return undefined
  return [t.docs.tool.noteHead, ...docs.map((d) => t.docs.tool.noteItem(d.id, t.docs.kind[d.kind], d.title, d.content.length)), t.docs.tool.noteFoot].join('\n')
}

export function docsToolSource(options: { docs: (convId: string) => Doc[]; change: ChangeDocs; now: () => number }): ToolSource {
  const create: AppTool = {
    spec: {
      name: DOC_TOOLS.create,
      title: t.docs.tool.createTitle,
      group: 'docs',
      description: t.docs.tool.createDescription,
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['doc', 'sheet'], description: t.docs.tool.kindArg },
          title: { type: 'string', description: t.docs.tool.titleArg },
          content: { type: 'string', description: t.docs.tool.contentArg },
        },
        required: ['kind', 'title', 'content'],
      },
    },
    approval: 'none',
    run: async (input, ctx) => {
      const title = cleanTitle(typeof input.title === 'string' ? input.title : '')
      const content = typeof input.content === 'string' ? input.content : ''
      if (!title || !content.trim()) return { content: errorText('bad_input'), isError: true }
      const made = createDoc(options.docs(ctx.convId), { kind: kindOf(input.kind), title, content, by: ctx.seat.name, now: options.now() })
      if (!made.ok) return { content: errorText(made.error), isError: true }
      options.change(ctx.convId, () => made.docs)
      return { content: t.docs.tool.created(made.doc.id, made.doc.title), summary: made.doc.title, ref: { kind: 'doc', id: made.doc.id } }
    },
  }
  const update: AppTool = {
    spec: {
      name: DOC_TOOLS.update,
      title: t.docs.tool.updateTitle,
      group: 'docs',
      description: t.docs.tool.updateDescription,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: t.docs.tool.idArg },
          content: { type: 'string', description: t.docs.tool.newContentArg },
          find: { type: 'string', description: t.docs.tool.findArg },
          replace: { type: 'string', description: t.docs.tool.replaceArg },
          title: { type: 'string', description: t.docs.tool.newTitleArg },
        },
        required: ['id'],
      },
    },
    approval: 'none',
    run: async (input, ctx) => {
      const doc = options.docs(ctx.convId).find((d) => d.id === input.id)
      if (!doc) return { content: errorText('not_found'), isError: true }
      let content: string | undefined
      if (typeof input.content === 'string') content = input.content
      else if (typeof input.find === 'string') {
        const replaced = replaceOnce(doc.content, input.find, typeof input.replace === 'string' ? input.replace : '')
        if (!replaced.ok) return { content: errorText(replaced.error), isError: true }
        content = replaced.content
      }
      const title = typeof input.title === 'string' ? input.title : undefined
      if (content === undefined && title === undefined) return { content: errorText('bad_input'), isError: true }
      const next = updateDoc(doc, { ...(content !== undefined ? { content } : {}), ...(title !== undefined ? { title } : {}), by: ctx.seat.name, now: options.now() })
      if (!next.ok) return { content: errorText(next.error), isError: next.error !== 'no_change' }
      options.change(ctx.convId, (docs) => docs.map((d) => (d.id === doc.id ? next.doc : d)))
      return { content: t.docs.tool.updated(next.doc.id, next.doc.rev), summary: next.doc.title, ref: { kind: 'doc', id: next.doc.id } }
    },
  }
  const read: AppTool = {
    spec: {
      name: DOC_TOOLS.read,
      title: t.docs.tool.readTitle,
      group: 'docs',
      description: t.docs.tool.readDescription,
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: t.docs.tool.idArg } }, required: ['id'] },
    },
    approval: 'none',
    run: async (input, ctx) => {
      const doc = options.docs(ctx.convId).find((d) => d.id === input.id)
      if (!doc) return { content: errorText('not_found'), isError: true }
      return { content: readForModel(doc), summary: doc.title, ref: { kind: 'doc', id: doc.id } }
    },
  }
  return {
    // 3つとも、いつも見せる（1回の返事の中で、作ってすぐ直す・読むことがあるため）
    tools: (_conv, _seat, groups) => (groups.includes('docs') ? [create, update, read] : []),
    note: (conv, _seat, groups, runId) => (groups.includes('docs') ? docsNote(docsInView(conv, runId)) : undefined),
  }
}

/**
 * AI に見せる文書の一覧。マネージャー型の実行の中では、ほかの実行の成果物（マネージャー型が残した文書）を外す。
 * 前の実行の成果物を、今回のものと取り違えて、最終報告に書かないように（ISSUES 147）。ふつうのターンでは、全部を見せる（あとから読めるように）
 */
export function docsInView(conv: Pick<Conversation, 'docs' | 'runs'>, runId?: string): Doc[] | undefined {
  const run = runId ? conv.runs.find((r) => r.id === runId) : undefined
  if (run?.mode !== 'manager') return conv.docs
  return conv.docs?.filter((d) => !d.source || d.source.runId === runId)
}

/** マネージャー型の成果物を、文書として残す（同じ作業の文書があれば、新しい版にする）。変わらなければ、null */
export function saveDeliverable(docs: Doc[], input: { runId: string; taskId: string; title: string; content: string; by: string; now: number }): Doc[] | null {
  const content = input.content.slice(0, DOC_LIMITS.maxChars)
  if (!content.trim()) return null
  const existing = docs.find((d) => d.source?.runId === input.runId && d.source.taskId === input.taskId)
  if (existing) {
    const next = updateDoc(existing, { content, by: input.by, now: input.now })
    return next.ok ? docs.map((d) => (d.id === existing.id ? next.doc : d)) : null
  }
  const made = createDoc(docs, { kind: 'doc', title: input.title, content, by: input.by, now: input.now, source: { runId: input.runId, taskId: input.taskId } })
  return made.ok ? made.docs : null
}
