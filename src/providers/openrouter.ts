import type { ChatRequest, ChatResult, ModelInfo, Provider } from '../engine'
import { chatCompletionsBody, streamChatCompletions } from './chatCompletions'
import { num, ProviderError, sendForJson, type FetchLike, type HttpRequestSpec } from './http'

// OpenRouter（OpenAI 互換の Chat Completions）。公式ドキュメント（https://openrouter.ai/docs）で確認した内容：
// - キーの渡し方：Authorization: Bearer（中継が付ける）
// - 役割の指示：messages の中に role: "system" として入れる。ロール名は system / user / assistant
// - 出力上限：max_tokens
// - ストリーミング：stream: true で SSE。data: {choices:[{delta:{content}}]} が続き、data: [DONE] で終わる。
//   ": OPENROUTER PROCESSING" のようなコメント行は読み飛ばす。途中のエラーは HTTP 200 のまま、チャンクの error で届く
// - 使用量：最後のチャンクの usage（prompt_tokens / completion_tokens / cost）。追加の指定は不要
// - JSON スキーマ出力：response_format: {type: "json_schema", json_schema: {name, strict, schema}}。
//   対応はモデル（の提供元）ごとで、モデル一覧の supported_parameters に "structured_outputs" があれば対応
// - モデル一覧：GET /api/v1/models（認証は任意。キーなしで取得する）。画像・PDF を受け取れるかは、
//   一覧の architecture.input_modalities に "image"・"file" があるかで分かる
// - Web 検索：tools: [{type: "openrouter:web_search"}]（提供元に検索の機能があればそれを、無ければ OpenRouter の検索を使う）。
//   出典は annotations の url_citation。検索の回数は usage.server_tool_use_details.web_search_requests。
//   検索の料金は、応答の usage.cost に含まれている
// - キーの確認：GET /api/v1/key（無効なキーは 401）
const BASE = 'https://openrouter.ai/api/v1'
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export const OPENROUTER_KEY_CHECK: HttpRequestSpec = { url: `${BASE}/key`, method: 'GET', headers: {} }

const OPENROUTER_SEARCH_TOOL = { type: 'openrouter:web_search' }

export function buildOpenRouterChatRequest(req: ChatRequest): HttpRequestSpec {
  return {
    url: `${BASE}/chat/completions`,
    method: 'POST',
    headers: JSON_HEADERS,
    // 使用量は、指定しなくても最後のチャンクで届く
    body: chatCompletionsBody(req, { maxTokensParam: 'max_tokens', jsonSchema: true, includeUsage: false, webSearchTool: OPENROUTER_SEARCH_TOOL }),
  }
}

const price = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number.parseFloat(v) : typeof v === 'number' ? v : NaN
  // "-1" は動的ルーターなどで単価が決まらないことを表す
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function parseOpenRouterModels(json: unknown): ModelInfo[] {
  const data = (json as { data?: unknown })?.data
  if (!Array.isArray(data)) throw new ProviderError('unexpected models response')
  const out: ModelInfo[] = []
  for (const m of data as Record<string, unknown>[]) {
    if (typeof m?.id !== 'string') continue
    const pricing = (m.pricing ?? {}) as Record<string, unknown>
    const top = (m.top_provider ?? {}) as Record<string, unknown>
    const supported = Array.isArray(m.supported_parameters) ? (m.supported_parameters as unknown[]) : undefined
    const modalities = (m.architecture as { input_modalities?: unknown } | undefined)?.input_modalities
    const inputs = Array.isArray(modalities) ? (modalities as unknown[]) : undefined
    out.push({
      id: m.id,
      name: typeof m.name === 'string' ? m.name : m.id,
      contextLength: num(m.context_length),
      maxOutputTokens: num(top.max_completion_tokens),
      // 提供終了の予定日（決まっているモデルだけ。YYYY-MM-DD）
      expiresAt: typeof m.expiration_date === 'string' && m.expiration_date ? m.expiration_date.slice(0, 10) : undefined,
      supportsJsonSchema: supported ? supported.includes('structured_outputs') : undefined,
      supportsImages: inputs ? inputs.includes('image') : undefined,
      supportsPdf: inputs ? inputs.includes('file') : undefined,
      promptPrice: price(pricing.prompt),
      completionPrice: price(pricing.completion),
      // キャッシュから読む・キャッシュに書く入力の単価（載っているモデルだけ）
      ...(price(pricing.input_cache_read) !== undefined ? { cacheReadPrice: price(pricing.input_cache_read) } : {}),
      ...(price(pricing.input_cache_write) !== undefined ? { cacheWritePrice: price(pricing.input_cache_write) } : {}),
      // 答える前に考えるタイプか（考える分の設定を、受け付けるモデル）
      ...(supported && (supported.includes('reasoning') || supported.includes('include_reasoning')) ? { reasoning: true } : {}),
    })
  }
  return out
}

export function createOpenRouterProvider(fetchImpl: FetchLike): Provider {
  return {
    id: 'openrouter',
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
      return parseOpenRouterModels(await sendForJson(fetchImpl, { url: `${BASE}/models`, method: 'GET', headers: {} }, signal))
    },
    streamChat: (req: ChatRequest): Promise<ChatResult> =>
      streamChatCompletions(fetchImpl, buildOpenRouterChatRequest(req), req, { webSearchTool: OPENROUTER_SEARCH_TOOL }),
  }
}
