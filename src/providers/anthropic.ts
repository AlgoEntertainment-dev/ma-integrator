import type { ChatMessage, ChatRequest, ChatResult, ModelInfo, Provider } from '../engine'
import {
  ensureOk,
  joinSystem,
  num,
  ProviderError,
  send,
  sendForJson,
  tidySources,
  streamCutError,
  type FetchLike,
  type HttpRequestSpec,
} from './http'
import { readSSE } from './sse'

// Anthropic を直接呼ぶ接続先。Messages API を HTTP で呼ぶ
// （キーを Rust 側の中継で付けるため、公式SDKではなく、ほかの接続先と同じ形にしている）。
// 公式ドキュメント（https://platform.claude.com/docs）で確認した内容：
// - キーの渡し方：x-api-key（中継が付ける）。anthropic-version ヘッダーが必須
// - 役割の指示：会話（messages）の中ではなく、トップレベルの system に入れる
// - 会話：messages に {role, content}。ロール名は user / assistant
// - 出力上限：max_tokens（必須）
// - ストリーミング：stream: true で SSE。message_start（入力の使用量）→ content_block_delta
//   （delta.type が text_delta のものが本文）→ message_delta（stop_reason と出力の使用量）→ message_stop。
//   思考（thinking）のブロックは本文に入れない
// - 使用量：message_start の message.usage.input_tokens（キャッシュの読み書きは別の欄）と、
//   message_delta の usage.output_tokens
// - JSON スキーマ出力：output_config: {format: {type: "json_schema", schema}}。
//   対応しているかは、モデル一覧の capabilities.structured_outputs.supported で分かる
// - モデル一覧（GET /v1/models）にも応答にも料金は含まれない。画像・PDF・Web 検索に対応するかは、
//   一覧の capabilities（image_input・pdf_input・server_tools.web_search）の supported で分かる
// - Web 検索：tools: [{type: "web_search_20250305", name: "web_search", max_uses}]。追加のヘッダーは要らない。
//   出典は、content_block_delta の citations_delta（本文で引用したもの）と、content_block_start の
//   web_search_tool_result（検索で見つけたもの）。検索の回数は、message_delta の usage.server_tool_use.web_search_requests
//   （1,000回あたり10ドル）。stop_reason が pause_turn のときは、長い検索の途中で止まっている
// - 道具：tools に {name, description, input_schema}。AI が呼びたいときは、content に tool_use のブロック（id・name・input。
//   input は、input_json_delta の断片をつないで読む）が出て、stop_reason が tool_use になる。結果は、次の user の content に
//   tool_result のブロック（tool_use_id・content・is_error）で返す。そのとき、前の assistant の content は、
//   受け取ったブロックを、そのまま（考える分のブロックと、その署名も）戻す
// - キャッシュ：要求のいちばん上に cache_control を付けると、最後のブロックまでが、自動でキャッシュされる（会話が伸びるたびに、
//   前の部分は、キャッシュから読まれる）。指示（system）にも印を付けて、指示と道具の定義だけでも、キャッシュが効くようにする。
//   短すぎる要求（モデルごとの下限に届かないもの）は、キャッシュされないだけで、失敗には、ならない。
//   使用量は、message_start の usage に、cache_creation_input_tokens（書いた分。1.25倍の単価）と、
//   cache_read_input_tokens（読んだ分。0.1倍の単価）が、input_tokens とは別に入る
// - 添付：ユーザーの発言の content を配列にする。本文は {type: "text"}、画像は {type: "image", source: {type: "base64", media_type, data}}、
//   PDF は {type: "document", source: {type: "base64", media_type: "application/pdf", data}}
const BASE = 'https://api.anthropic.com/v1'
export const ANTHROPIC_VERSION = '2026-10-21'
const HEADERS = { 'Content-Type': 'application/json', 'anthropic-version': ANTHROPIC_VERSION }

/** キャッシュの印（5分のあいだ、効く） */
const CACHE = { type: 'ephemeral' } as const

/** 出力上限が渡されなかったときに使う、どのモデルでも通る値（エンジンは必ず渡す） */
const FALLBACK_MAX_TOKENS = 4096

export const ANTHROPIC_KEY_CHECK: HttpRequestSpec = {
  url: `${BASE}/models?limit=1`,
  method: 'GET',
  headers: { 'anthropic-version': ANTHROPIC_VERSION },
}

/**
 * 0.6.46：Anthropic と同じ形の API を出している、ほかのサービス（利用者が足した接続先）。
 * 宛先はそのサービスの URL。Anthropic だけの機能（提供元の検索・要求の上のキャッシュの印・JSON スキーマ出力）は使わない
 * （受け付けるか分からないため）。anthropic-version は、多くのサービスが受け付ける最初の版
 */
export interface AnthropicLike {
  id: string
  base: string
}
export const THIRD_PARTY_ANTHROPIC_VERSION = '2023-06-01'

export function buildAnthropicChatRequest(req: ChatRequest, other?: AnthropicLike): HttpRequestSpec {
  const system = joinSystem(req.messages)
  const tools = [
    ...(req.tools ?? []).map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
    ...(req.webSearch && !other ? [{ type: 'web_search_20250305', name: 'web_search', max_uses: MAX_SEARCHES }] : []),
  ]
  return {
    url: `${other?.base ?? BASE}/messages`,
    method: 'POST',
    headers: other ? { 'Content-Type': 'application/json', 'anthropic-version': THIRD_PARTY_ANTHROPIC_VERSION } : HEADERS,
    body: {
      model: req.model,
      max_tokens: req.maxTokens ?? FALLBACK_MAX_TOKENS,
      // 会話の前の部分を、キャッシュから読めるようにする（5分のあいだ）
      ...(other ? {} : { cache_control: CACHE }),
      ...(system ? { system: other ? system : [{ type: 'text', text: system, cache_control: CACHE }] } : {}),
      messages: req.messages.filter((m) => m.role !== 'system').map(toAnthropicMessage),
      stream: true,
      ...(tools.length > 0 ? { tools } : {}),
      ...(req.jsonSchema && !other ? { output_config: { format: { type: 'json_schema', schema: req.jsonSchema.schema } } } : {}),
    },
  }
}

/** 1回の呼び出しで行ってよい検索の回数（料金と、長い検索の途中で止まることを抑える） */
export const MAX_SEARCHES = 5

/** メッセージを、Anthropic の形にする。道具の結果は user の tool_result、道具を呼んだ返事は、受け取ったブロックをそのまま */
function toAnthropicMessage(m: ChatMessage): { role: string; content: unknown } {
  if (m.role === 'tool') {
    return {
      role: 'user',
      // 画像があれば、tool_result の content を、文と画像のブロックの並びにする（公式：content は text・image・document などの並びでよい）
      content: (m.toolResults ?? []).map((r) => ({
        type: 'tool_result',
        tool_use_id: r.callId,
        content: r.images?.length
          ? [{ type: 'text', text: r.content }, ...r.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } }))]
          : r.content,
        ...(r.isError ? { is_error: true } : {}),
      })),
    }
  }
  if (m.role === 'assistant' && m.toolCalls?.length) {
    if (Array.isArray(m.providerData)) return { role: 'assistant', content: m.providerData }
    return {
      role: 'assistant',
      content: [...(m.content ? [{ type: 'text', text: m.content }] : []), ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input }))],
    }
  }
  return { role: m.role, content: contentOf(m) }
}

/** 添付があるときだけ、content を配列にする */
function contentOf(m: ChatMessage): unknown {
  if (!m.attachments?.length) return m.content
  return [
    ...m.attachments.map((a) => ({ type: a.kind === 'image' ? 'image' : 'document', source: { type: 'base64', media_type: a.mime, data: a.data } })),
    { type: 'text', text: m.content },
  ]
}

interface AnthropicModel {
  id?: string
  display_name?: string
  max_input_tokens?: number | null
  max_tokens?: number | null
  capabilities?: {
    structured_outputs?: { supported?: boolean }
    image_input?: { supported?: boolean }
    pdf_input?: { supported?: boolean }
    server_tools?: { web_search?: { supported?: boolean } }
  }
}

interface AnthropicUsage {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  server_tool_use?: { web_search_requests?: number }
}

/** 返事の中のブロック（本文・考える分・道具の呼び出しなど）。道具を呼んだ返事は、これをそのまま、次の要求に戻す */
type AnthropicBlock = Record<string, unknown> & { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; content?: unknown }

interface AnthropicEvent {
  type?: string
  index?: number
  message?: { usage?: AnthropicUsage }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    signature?: string
    partial_json?: string
    stop_reason?: string | null
    citation?: { url?: string; title?: string }
  }
  content_block?: AnthropicBlock
  usage?: AnthropicUsage
  error?: { message?: string }
}

export function createAnthropicProvider(fetchImpl: FetchLike, other?: AnthropicLike): Provider {
  return {
    id: other?.id ?? 'anthropic',
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
      // ほかのサービスは、問い合わせ（?limit など）を付けずに1回だけ読む（中継が、決まったパスだけを通すため）
      if (other) {
        const json = (await sendForJson(
          fetchImpl,
          { url: `${other.base}/models`, method: 'GET', headers: { 'anthropic-version': THIRD_PARTY_ANTHROPIC_VERSION } },
          signal,
        )) as { data?: AnthropicModel[] } | AnthropicModel[]
        const data = Array.isArray(json) ? json : json?.data
        if (!Array.isArray(data)) throw new ProviderError('unexpected models response')
        return data
          .filter((m) => typeof m?.id === 'string')
          .map((m) => ({ id: m.id as string, name: m.display_name ?? (m.id as string), contextLength: num(m.max_input_tokens), maxOutputTokens: num(m.max_tokens), supportsJsonSchema: false }))
      }
      const out: ModelInfo[] = []
      let after: string | undefined
      do {
        const url = `${BASE}/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`
        const json = (await sendForJson(
          fetchImpl,
          { url, method: 'GET', headers: { 'anthropic-version': ANTHROPIC_VERSION } },
          signal,
        )) as { data?: AnthropicModel[]; has_more?: boolean; last_id?: string | null }
        for (const m of json.data ?? []) {
          if (typeof m.id !== 'string') continue
          out.push({
            id: m.id,
            name: m.display_name ?? m.id,
            contextLength: num(m.max_input_tokens),
            maxOutputTokens: num(m.max_tokens),
            supportsJsonSchema: m.capabilities?.structured_outputs?.supported,
            supportsImages: m.capabilities?.image_input?.supported,
            supportsPdf: m.capabilities?.pdf_input?.supported,
            supportsWebSearch: m.capabilities?.server_tools?.web_search?.supported,
          })
        }
        after = json.has_more && json.last_id ? json.last_id : undefined
      } while (after)
      return out
    },
    async streamChat(req: ChatRequest): Promise<ChatResult> {
      const res = await ensureOk(await send(fetchImpl, buildAnthropicChatRequest(req, other), req.signal))
      if (!res.body) throw new ProviderError('empty response body')
      let text = ''
      let inputTokens: number | undefined
      let outputTokens: number | undefined
      let cacheReadTokens = 0
      let cacheWriteTokens = 0
      let stopReason: string | undefined
      let problem: string | undefined
      // 終わりの合図（止まった理由つきの message_delta か、message_stop）が届いたか
      let finished = false
      let events = 0
      let last: string | undefined
      const cited: { url?: unknown; title?: unknown }[] = []
      const found: { url?: unknown; title?: unknown }[] = []
      let searches: number | undefined
      // 返事のブロックを、届いた順に組み立て直す（道具を呼んだ返事を、そのまま戻すため）
      const blocks: AnthropicBlock[] = []
      const partial: string[] = []
      await readSSE(res.body, (data) => {
        let event: AnthropicEvent
        try {
          event = JSON.parse(data)
        } catch {
          return
        }
        events++
        if (typeof event.type === 'string') last = event.type
        switch (event.type) {
          case 'message_start': {
            const u = event.message?.usage
            // キャッシュの読み書きも入力として数える
            if (u) {
              cacheReadTokens = u.cache_read_input_tokens ?? 0
              cacheWriteTokens = u.cache_creation_input_tokens ?? 0
              inputTokens = (u.input_tokens ?? 0) + cacheWriteTokens + cacheReadTokens
            }
            break
          }
          case 'content_block_stop': {
            const at = event.index ?? blocks.length - 1
            const block = blocks[at]
            // 道具の引数は、断片をつないでから、JSON として読む
            if (block && (block.type === 'tool_use' || block.type === 'server_tool_use') && partial[at]) {
              try {
                block.input = JSON.parse(partial[at])
              } catch {
                block.input = {}
              }
            }
            break
          }
          case 'content_block_start':
            if (event.content_block) {
              const at = event.index ?? blocks.length
              blocks[at] = { ...event.content_block }
              partial[at] = ''
            }
            // 検索の結果（見つけたページの一覧）。検索に失敗したときは、content が配列ではなく、エラーの入れ物になる
            if (event.content_block?.type === 'web_search_tool_result' && Array.isArray(event.content_block.content)) {
              found.push(...(event.content_block.content as { url?: unknown; title?: unknown }[]))
            }
            break
          case 'content_block_delta': {
            const at = event.index ?? blocks.length - 1
            const block = blocks[at]
            if (block && event.delta) {
              if (event.delta.type === 'text_delta') block.text = (block.text ?? '') + (event.delta.text ?? '')
              else if (event.delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + (event.delta.thinking ?? '')
              else if (event.delta.type === 'signature_delta') block.signature = event.delta.signature
              else if (event.delta.type === 'input_json_delta') partial[at] = (partial[at] ?? '') + (event.delta.partial_json ?? '')
              else if (event.delta.type === 'citations_delta' && event.delta.citation) block.citations = [...((block.citations as unknown[]) ?? []), event.delta.citation]
            }
            // 本文（text_delta）だけを取る。思考（thinking_delta）や、検索の言葉（input_json_delta）は、表示にも履歴にも入れない
            if (event.delta?.type === 'text_delta' && event.delta.text) {
              text += event.delta.text
              req.onDelta?.(event.delta.text)
            } else if (event.delta?.type === 'citations_delta' && event.delta.citation) {
              cited.push(event.delta.citation)
            }
            break
          }
          case 'message_stop':
            finished = true
            break
          case 'message_delta':
            if (event.delta?.stop_reason) {
              stopReason = event.delta.stop_reason
              finished = true
            }
            if (event.usage?.output_tokens !== undefined) outputTokens = event.usage.output_tokens
            if (event.usage?.server_tool_use?.web_search_requests !== undefined) searches = event.usage.server_tool_use.web_search_requests
            break
          case 'error':
            problem = event.error?.message ?? 'stream error'
            break
        }
      })
      if (problem) throw new ProviderError(problem)
      // 通信が途中で切れた（空の返事や、途中までの返事を、成功にしない）
      if (!finished) throw streamCutError({ events, last, state: stopReason, chars: text.length, outputTokens })
      if (stopReason === 'refusal') throw new ProviderError('refusal')
      // AI が呼びたいと言った道具（こちらで動かすもの。提供元の側で動く検索は、含めない）
      const toolCalls = blocks
        .filter((b) => b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string')
        .map((b) => ({ id: b.id as string, name: b.name as string, input: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown> }))
      return {
        text,
        // 空の本文のブロックは、戻すと断られるので、外す
        ...(toolCalls.length > 0 ? { toolCalls, providerData: blocks.filter((b) => b && !(b.type === 'text' && !b.text)) } : {}),
        usage:
          inputTokens !== undefined && outputTokens !== undefined
            ? { promptTokens: inputTokens, completionTokens: outputTokens, ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}), ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}) }
            : undefined,
        costUsd: undefined,
        // 長い検索の途中で止まったとき（pause_turn）も、「途中で切れた」として扱う
        truncated: stopReason === 'max_tokens' || stopReason === 'pause_turn',
        // 本文で引用した出典を先に、無ければ、検索で見つけたページを出す
        sources: tidySources(cited.length > 0 ? cited : found),
        ...(req.webSearch ? { searchCount: searches } : {}),
      }
    },
  }
}
