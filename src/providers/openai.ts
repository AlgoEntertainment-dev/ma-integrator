import type { ChatMessage, ChatRequest, ChatResult, ModelInfo, Provider } from '../engine'
import {
  dataUrl,
  ensureOk,
  inlineCitations,
  joinSystem,
  num,
  ProviderError,
  send,
  sendForJson,
  streamCutError,
  tidySources,
  type FetchLike,
  type HttpRequestSpec,
} from './http'
import { readSSE } from './sse'

// OpenAI を直接呼ぶ接続先。Responses API を使う（新規のプロジェクトでは Responses が推奨のため）。
// 公式ドキュメントで確認した内容：
// - キーの渡し方：Authorization: Bearer（中継が付ける）
// - 役割の指示：会話（input）の中ではなく、トップレベルの instructions に入れる
// - 会話：input に {role, content} の配列。ロール名は user / assistant
// - 出力上限：max_output_tokens（推論のトークンも含む）
// - ストリーミング：stream: true で SSE。type が "response.output_text.delta" のイベントの delta が本文の断片。
//   "response.completed" で終わり、"response.incomplete"（incomplete_details.reason）は途中で打ち切り、
//   "response.failed"（response.error.message）と "error"（message）は失敗
// - 使用量：最後のイベントの response.usage（input_tokens / output_tokens）
// - 最後のイベント（response.completed か response.incomplete）が届かずに終わったら、通信が途中で切れている。失敗として扱う
// - JSON スキーマ出力：text: {format: {type: "json_schema", name, schema, strict: true}}
// - 応答は既定でサーバーに保存されるので、store: false で保存しない
// - モデル一覧（GET /v1/models）にも応答にも料金は含まれない。JSON スキーマ出力に対応するかも一覧には無い
// - Web 検索：tools: [{type: "web_search"}]。出典は "response.output_text.annotation.added" の annotation
//   （type: "url_citation"、url と title）。検索の回数は、出力の中の web_search_call の数（1,000回あたり10ドル）
//   本文に引用の印が付かないこともある（短い答えなど）。そのときのために、include: ["web_search_call.action.sources"] で、
//   検索で見たページの一覧（web_search_call の action.sources。url）と、検索の言葉（action.query / queries）も受け取る
// - 道具：tools に {type: "function", name, description, parameters, strict}。AI が呼びたいときは、出力に function_call
//   （call_id・name・arguments。arguments は JSON の文字）が出る。結果は、入力に {type: "function_call_output", call_id, output} を足して返す。
//   そのとき、前の応答の出力（考える分の reasoning と、function_call）も、そのまま入力に戻す
//   （保存しない設定では、reasoning に、暗号化した中身が付いてくるので、それをそのまま戻せばよい）
// - 添付：ユーザーの発言の content を配列にする。本文は {type: "input_text"}、画像は {type: "input_image", image_url: "data:…"}、
//   PDF は {type: "input_file", filename, file_data: "data:application/pdf;base64,…"}
const BASE = 'https://api.openai.com/v1'
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export const OPENAI_KEY_CHECK: HttpRequestSpec = { url: `${BASE}/models`, method: 'GET', headers: {} }

export function buildOpenAIChatRequest(req: ChatRequest): HttpRequestSpec {
  const instructions = joinSystem(req.messages)
  const tools = [
    // strict を付けると、引数の形に、きびしい決まり（全部が必須、など）が要る。外の道具（MCP）の形は、そうなっていないので、付けない
    ...(req.tools ?? []).map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.inputSchema, strict: false })),
    ...(req.webSearch ? [{ type: 'web_search' }] : []),
  ]
  return {
    url: `${BASE}/responses`,
    method: 'POST',
    headers: JSON_HEADERS,
    body: {
      model: req.model,
      ...(instructions ? { instructions } : {}),
      input: req.messages.filter((m) => m.role !== 'system').flatMap(toOpenAIInput),
      stream: true,
      store: false,
      ...(tools.length > 0 ? { tools } : {}),
      ...(req.webSearch ? { include: ['web_search_call.action.sources'] } : {}),
      ...(req.maxTokens ? { max_output_tokens: req.maxTokens } : {}),
      ...(req.jsonSchema
        ? {
            text: {
              format: { type: 'json_schema', name: req.jsonSchema.name, schema: req.jsonSchema.schema, strict: true },
            },
          }
        : {}),
    },
  }
}

/** メッセージを、Responses の入力の形にする。道具の結果は function_call_output、道具を呼んだ返事は、受け取った出力をそのまま */
function toOpenAIInput(m: ChatMessage): unknown[] {
  // 画像があれば、output を、文と画像の並びにする（公式：output は文字か、input_text・input_image・input_file の並び）
  if (m.role === 'tool')
    return (m.toolResults ?? []).map((r) => ({
      type: 'function_call_output',
      call_id: r.callId,
      output: r.images?.length ? [{ type: 'input_text', text: r.content }, ...r.images.map((i) => ({ type: 'input_image', image_url: dataUrl(i.mime, i.data) }))] : r.content,
    }))
  if (m.role === 'assistant' && m.toolCalls?.length) {
    if (Array.isArray(m.providerData)) return m.providerData
    return [
      ...(m.content ? [{ role: 'assistant', content: m.content }] : []),
      ...m.toolCalls.map((c) => ({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.input) })),
    ]
  }
  return [{ role: m.role, content: contentOf(m) }]
}

/** 添付があるときだけ、content を配列にする */
function contentOf(m: ChatMessage): unknown {
  if (!m.attachments?.length) return m.content
  return [
    { type: 'input_text', text: m.content },
    ...m.attachments.map((a) =>
      a.kind === 'image' ? { type: 'input_image', image_url: dataUrl(a.mime, a.data) } : { type: 'input_file', filename: a.name, file_data: dataUrl(a.mime, a.data) },
    ),
  ]
}

interface ResponsesEvent {
  type?: string
  delta?: string
  message?: string
  annotation?: { type?: string; url?: string; title?: string; start_index?: number; end_index?: number }
  item?: Record<string, unknown> & {
    type?: string
    call_id?: string
    name?: string
    arguments?: string
    action?: { query?: unknown; queries?: unknown; sources?: { url?: unknown; title?: unknown }[] }
  }
  response?: {
    status?: string
    usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number } }
    error?: { message?: string } | null
    incomplete_details?: { reason?: string } | null
  }
}

/** 道具の引数（JSON の文字）を読む。読めなければ、空 */
export function parseArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function createOpenAIProvider(fetchImpl: FetchLike): Provider {
  return {
    id: 'openai',
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
      const json = (await sendForJson(fetchImpl, OPENAI_KEY_CHECK, signal)) as { data?: unknown }
      if (!Array.isArray(json.data)) throw new ProviderError('unexpected models response')
      return (json.data as { id?: unknown }[])
        .filter((m): m is { id: string } => typeof m?.id === 'string')
        // 一覧に対応の有無が無いので、まず JSON スキーマ出力を頼み、断られたらエンジンが指定なしでやり直す
        .map((m) => ({ id: m.id, name: m.id, supportsJsonSchema: true }))
    },
    async streamChat(req: ChatRequest): Promise<ChatResult> {
      const res = await ensureOk(await send(fetchImpl, buildOpenAIChatRequest(req), req.signal))
      if (!res.body) throw new ProviderError('empty response body')
      let text = ''
      let refusal = ''
      let usage: NonNullable<ResponsesEvent['response']>['usage']
      let problem: string | undefined
      let truncated = false
      // 終わりの合図（response.completed か response.incomplete）が届いたか
      let finished = false
      // 切れたときの記録：届いたイベントの数、最後のイベントの種類、提供元が言っていた応答の状態
      let events = 0
      let last: string | undefined
      let state: string | undefined
      const cited: { url?: unknown; title?: unknown }[] = []
      // 検索で見たページと、検索の言葉（本文に引用の印が無いときに、出典として出す）
      const found: { url?: unknown; title?: unknown }[] = []
      const queries = new Set<string>()
      let searches = 0
      // 出力の項目（考える分・本文・道具の呼び出し）を、届いた順に控える（道具を呼んだ返事を、そのまま戻すため）
      const items: Record<string, unknown>[] = []
      await readSSE(res.body, (data) => {
        let event: ResponsesEvent
        try {
          event = JSON.parse(data)
        } catch {
          return
        }
        events++
        if (typeof event.type === 'string') last = event.type
        if (typeof event.response?.status === 'string') state = event.response.status
        switch (event.type) {
          case 'response.output_text.delta':
            if (typeof event.delta === 'string' && event.delta) {
              text += event.delta
              req.onDelta?.(event.delta)
            }
            break
          case 'response.refusal.delta':
            if (typeof event.delta === 'string') refusal += event.delta
            break
          case 'response.output_text.annotation.added':
            if (event.annotation?.type === 'url_citation') cited.push(event.annotation)
            break
          case 'response.output_item.done':
            if (event.item) items.push(event.item)
            // 検索の呼び出し1回ごとに、料金がかかる
            if (event.item?.type === 'web_search_call') {
              searches++
              const action = event.item.action
              if (Array.isArray(action?.sources)) found.push(...action.sources)
              for (const q of [action?.query, ...(Array.isArray(action?.queries) ? action.queries : [])]) if (typeof q === 'string' && q.trim()) queries.add(q.trim())
            }
            break
          case 'response.completed':
            finished = true
            usage = event.response?.usage
            break
          case 'response.incomplete':
            finished = true
            usage = event.response?.usage
            if (event.response?.incomplete_details?.reason === 'max_output_tokens') truncated = true
            else problem = `blocked: ${event.response?.incomplete_details?.reason ?? 'incomplete'}`
            break
          case 'response.failed':
            problem = event.response?.error?.message ?? 'response failed'
            break
          case 'error':
            problem = event.message ?? 'stream error'
            break
        }
      })
      if (problem) throw new ProviderError(problem)
      if (!finished) throw streamCutError({ events, last, state, chars: text.length, outputTokens: num(usage?.output_tokens) })
      if (!text && refusal) throw new ProviderError(`refusal: ${refusal}`)
      const promptTokens = num(usage?.input_tokens)
      const completionTokens = num(usage?.output_tokens)
      const toolCalls = items
        .filter((i) => i.type === 'function_call' && typeof i.call_id === 'string' && typeof i.name === 'string')
        .map((i) => ({ id: i.call_id as string, name: i.name as string, input: parseArguments(i.arguments) }))
      return {
        text,
        ...(toolCalls.length > 0 ? { toolCalls, providerData: items } : {}),
        // キャッシュは、自動で効く（要求の前の部分が、前の要求と同じとき）。読んだ分は、安い単価で数える
        usage: promptTokens !== undefined && completionTokens !== undefined ? { promptTokens, completionTokens, ...(num(usage?.input_tokens_details?.cached_tokens) ? { cacheReadTokens: num(usage?.input_tokens_details?.cached_tokens) } : {}) } : undefined,
        costUsd: undefined,
        truncated,
        ...(num(usage?.output_tokens_details?.reasoning_tokens) !== undefined ? { reasoningTokens: num(usage?.output_tokens_details?.reasoning_tokens) } : {}),
        // 本文で引用した出典を先に、無ければ、検索で見たページを出す
        sources: tidySources(cited.length > 0 ? cited : found),
        // OpenAI の決まり：出典は、本文の中の、目立つ・押せるリンクで見せる（ISSUES 149）
        ...(() => {
          const citedText = cited.length > 0 ? inlineCitations(text, cited) : undefined
          return citedText ? { citedText } : {}
        })(),
        ...(req.webSearch ? { searchCount: searches } : {}),
        ...(queries.size > 0 ? { searchQueries: [...queries].slice(0, 10) } : {}),
      }
    },
  }
}
