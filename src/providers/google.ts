import { googleSearchPerPrompt, type ChatMessage, type ChatRequest, type ChatResult, type ModelInfo, type Provider } from '../engine'
import {
  ensureOk,
  extractErrorMessage,
  joinSystem,
  num,
  ProviderError,
  send,
  sendForJson,
  streamCutError,
  type FetchLike,
  type HttpRequestSpec,
} from './http'
import { readSSE } from './sse'
import { tidySources } from './http'

// Google（Gemini API）を直接呼ぶ接続先。
// 公式ドキュメントで確認した内容：
// - キーの渡し方：x-goog-api-key ヘッダー（中継が付ける。URL には入れない）
// - 役割の指示：会話（contents）の中ではなく、systemInstruction に入れる
// - 会話：contents に {role, parts:[{text}]}。ロール名は user / model（assistant ではない）
// - 出力上限：generationConfig.maxOutputTokens
// - ストリーミング：POST /v1beta/models/{model}:streamGenerateContent?alt=sse で SSE。
//   各チャンクの candidates[0].content.parts[].text が本文の断片。thought: true の部分は思考なので、
//   表示にも履歴にも入れない
// - 使用量：チャンクの usageMetadata（promptTokenCount / candidatesTokenCount / thoughtsTokenCount）
// - JSON スキーマ出力：generationConfig の responseMimeType: "application/json" と responseJsonSchema
// - モデル一覧：GET /v1beta/models（pageSize, pageToken → models[], nextPageToken）。料金は含まれない
// - Web 検索（Grounding with Google Search）：tools: [{google_search: {}}]。出典は、各チャンクの
//   candidates[0].groundingMetadata.groundingChunks[].web（uri と title。ストリーミングでは、まだ送っていないぶんだけが来るので、順に足す）。
//   uri は Google の中継の URL で、title はドメイン名だけ。検索に使った言葉は webSearchQueries（この数を、検索の回数として数える）
// - 添付：parts に {inlineData: {mimeType, data}} を足す（画像も PDF も同じ形）
const BASE = 'https://generativelanguage.googleapis.com/v1beta'
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export const GOOGLE_KEY_CHECK: HttpRequestSpec = { url: `${BASE}/models?pageSize=1`, method: 'GET', headers: {} }

export function buildGoogleChatRequest(req: ChatRequest): HttpRequestSpec {
  const system = joinSystem(req.messages)
  const generationConfig = {
    ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}),
    ...(req.jsonSchema ? { responseMimeType: 'application/json', responseJsonSchema: req.jsonSchema.schema } : {}),
  }
  return {
    url: `${BASE}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`,
    method: 'POST',
    headers: JSON_HEADERS,
    body: {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: req.messages.filter((m) => m.role !== 'system').map(toGeminiContent),
      // Web 検索と、こちらの道具は、同時には頼まない（同時に受け付けないモデルがあるため）。検索を頼まれた席では、検索を優先する
      ...(req.webSearch
        ? { tools: [{ google_search: {} }] }
        : req.tools?.length
          ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }] }
          : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    },
  }
}

/**
 * メッセージを、Gemini の形にする。
 * 道具：tools に {functionDeclarations: [{name, description, parametersJsonSchema}]}。AI が呼びたいときは、返事の部品に functionCall（name・args）が出る。
 * 結果は、次の user の部品に functionResponse（name・response）で返す。そのとき、前の model の部品は、受け取ったものを、そのまま
 * （考える分の印 thoughtSignature も）戻す
 */
function toGeminiContent(m: ChatMessage): { role: string; parts: unknown[] } {
  if (m.role === 'tool') {
    return {
      role: 'user',
      // 画像があれば、functionResponse の parts に inlineData で入れ、response から {"$ref": 名前} で指す（公式の、複数の種類の結果。Gemini 3 以降）
      parts: (m.toolResults ?? []).map((r, n) => {
        const images = (r.images ?? []).map((i, k) => ({ inlineData: { mimeType: i.mime, data: i.data, displayName: `screenshot-${n + 1}-${k + 1}` } }))
        const refs = images.map((p) => ({ $ref: p.inlineData.displayName }))
        const response = r.isError ? { error: r.content } : { result: r.content, ...(refs.length > 0 ? { images: refs } : {}) }
        return {
          functionResponse: { ...(r.callId && !r.callId.startsWith('call_') ? { id: r.callId } : {}), name: r.name, response, ...(images.length > 0 ? { parts: images } : {}) },
        }
      }),
    }
  }
  if (m.role === 'assistant' && m.toolCalls?.length) {
    if (Array.isArray(m.providerData)) return { role: 'model', parts: m.providerData }
    return { role: 'model', parts: [...(m.content ? [{ text: m.content }] : []), ...m.toolCalls.map((c) => ({ functionCall: { name: c.name, args: c.input } }))] }
  }
  return {
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }, ...(m.attachments ?? []).map((a) => ({ inlineData: { mimeType: a.mime, data: a.data } }))],
  }
}

/** 「検索の候補」の表示として受け取る長さの上限（文字数）。超えるものは、受け取らない */
const MAX_SUGGESTIONS_CHARS = 200_000

interface GeminiModel {
  name?: string
  displayName?: string
  inputTokenLimit?: number
  outputTokenLimit?: number
  supportedGenerationMethods?: string[]
}

interface GeminiChunk {
  error?: unknown
  candidates?: {
    content?: { parts?: (Record<string, unknown> & { text?: string; thought?: boolean; functionCall?: { id?: string; name?: string; args?: Record<string, unknown> } })[] }
    finishReason?: string
    groundingMetadata?: {
      groundingChunks?: { web?: { uri?: string; title?: string } }[]
      webSearchQueries?: string[]
      /** 「検索の候補」の表示（HTML と CSS）。規約で、返事と並べて、そのまま出すことになっている */
      searchEntryPoint?: { renderedContent?: string }
    }
  }[]
  promptFeedback?: { blockReason?: string }
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number }
}

export function createGoogleProvider(fetchImpl: FetchLike): Provider {
  return {
    id: 'google',
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
      const out: ModelInfo[] = []
      let pageToken: string | undefined
      do {
        const url = `${BASE}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
        const json = (await sendForJson(fetchImpl, { url, method: 'GET', headers: {} }, signal)) as {
          models?: GeminiModel[]
          nextPageToken?: string
        }
        for (const m of json.models ?? []) {
          if (!m.name || !m.supportedGenerationMethods?.includes('generateContent')) continue
          const id = m.name.replace(/^models\//, '')
          out.push({
            id,
            name: m.displayName ?? id,
            contextLength: num(m.inputTokenLimit),
            maxOutputTokens: num(m.outputTokenLimit),
            // 一覧に対応の有無が無いので、まず JSON スキーマ出力を頼み、断られたらエンジンが指定なしでやり直す
            supportsJsonSchema: true,
          })
        }
        pageToken = json.nextPageToken
      } while (pageToken)
      return out
    },
    async streamChat(req: ChatRequest): Promise<ChatResult> {
      const res = await ensureOk(await send(fetchImpl, buildGoogleChatRequest(req), req.signal))
      if (!res.body) throw new ProviderError('empty response body')
      let text = ''
      let usage: GeminiChunk['usageMetadata']
      let problem: string | undefined
      let truncated = false
      // 終わりの合図（finishReason）が届いたか
      let finished = false
      let events = 0
      // 返事の部品を、届いた順に控える（道具を呼んだ返事を、そのまま戻すため）
      const parts: Record<string, unknown>[] = []
      const toolCalls: { id: string; name: string; input: Record<string, unknown> }[] = []
      const found: { url?: unknown; title?: unknown }[] = []
      const queries = new Set<string>()
      let suggestions: string | undefined
      await readSSE(res.body, (data) => {
        let chunk: GeminiChunk
        try {
          chunk = JSON.parse(data)
        } catch {
          return
        }
        events++
        if (chunk.error) problem = extractErrorMessage(chunk) ?? 'stream error'
        if (chunk.promptFeedback?.blockReason) problem = `blocked: ${chunk.promptFeedback.blockReason}`
        const candidate = chunk.candidates?.[0]
        for (const part of candidate?.content?.parts ?? []) {
          if (!part.thought) parts.push(part)
          if (part.functionCall?.name) {
            // id が付かない版では、順番から作る（結果を返すときに、付けない）
            toolCalls.push({ id: part.functionCall.id ?? `call_${toolCalls.length + 1}`, name: part.functionCall.name, input: part.functionCall.args ?? {} })
          }
          // 思考の部分（thought）は回答に含めない
          if (part.thought || typeof part.text !== 'string' || !part.text) continue
          text += part.text
          req.onDelta?.(part.text)
        }
        for (const c of candidate?.groundingMetadata?.groundingChunks ?? []) if (c.web) found.push({ url: c.web.uri, title: c.web.title })
        for (const q of candidate?.groundingMetadata?.webSearchQueries ?? []) if (typeof q === 'string' && q.trim()) queries.add(q.trim())
        const rendered = candidate?.groundingMetadata?.searchEntryPoint?.renderedContent
        if (typeof rendered === 'string' && rendered.trim() && rendered.length <= MAX_SUGGESTIONS_CHARS) suggestions = rendered
        const finish = candidate?.finishReason
        if (finish) finished = true
        if (finish === 'MAX_TOKENS') truncated = true
        if (finish && finish !== 'STOP' && finish !== 'MAX_TOKENS' && !text) problem = `blocked: ${finish}`
        if (chunk.usageMetadata) usage = chunk.usageMetadata
      })
      if (problem) throw new ProviderError(problem)
      // 通信が途中で切れた（空の返事や、途中までの返事を、成功にしない）
      if (!finished) throw streamCutError({ events, chars: text.length, outputTokens: num(usage?.candidatesTokenCount) })
      const promptTokens = num(usage?.promptTokenCount)
      const completionTokens = num(usage?.candidatesTokenCount)
      return {
        text,
        ...(toolCalls.length > 0 ? { toolCalls, providerData: parts } : {}),
        usage:
          promptTokens !== undefined && completionTokens !== undefined
            ? // 思考のトークンも出力として課金されるので、出力に足す
              // キャッシュは、自動で効く（要求の前の部分が、前の要求と同じとき）。読んだ分（cachedContentTokenCount）は、安い単価で数える
              { promptTokens, completionTokens: completionTokens + (num(usage?.thoughtsTokenCount) ?? 0), ...(num(usage?.cachedContentTokenCount) ? { cacheReadTokens: num(usage?.cachedContentTokenCount) } : {}) }
            : undefined,
        costUsd: undefined,
        truncated,
        ...(num(usage?.thoughtsTokenCount) !== undefined ? { reasoningTokens: num(usage?.thoughtsTokenCount) } : {}),
        sources: tidySources(found),
        // 料金の数え方は、モデルの世代で違う：Gemini 2.5 以前は、検索を使った呼び出し1回ごと。Gemini 3 以降は、検索の言葉1つごと
        ...(req.webSearch ? { searchCount: googleSearchPerPrompt(req.model) ? (queries.size > 0 || found.length > 0 ? 1 : 0) : queries.size } : {}),
        ...(queries.size > 0 ? { searchQueries: [...queries].slice(0, 10) } : {}),
        ...(suggestions ? { searchSuggestions: suggestions } : {}),
        // 規約で、検索の候補と出典は、PC の履歴に残せない（その場では見せる）
        ...(suggestions || found.length > 0 || queries.size > 0 ? { searchNotKept: true } : {}),
      }
    },
  }
}
