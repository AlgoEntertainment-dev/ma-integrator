import { deepseekCostUsd, type ChatRequest, type ChatResult, type ModelInfo, type Provider, type Usage } from '../engine'
import { chatCompletionsBody, streamChatCompletions } from './chatCompletions'
import { num, ProviderError, sendForJson, type FetchLike, type HttpRequestSpec } from './http'

// 「OpenAI 互換」の接続先：OpenAI の Chat Completions と同じ形の API を持つ提供元を、1つの実装で扱う。
// 接続先の定義は providers/openai-compatible.json（アプリに同梱。Rust 側の中継も、同じファイルから宛先の許可リストを作る）。
//
// 各社が本当に互換かは、公式ドキュメントで確認した（2026-11）：
// - DeepSeek（https://api-docs.deepseek.com）：ベースURL https://api.deepseek.com、POST /chat/completions、GET /models。
//   キーは Authorization: Bearer。出力上限は max_tokens。stream と stream_options.include_usage に対応し、
//   usage は prompt_tokens / completion_tokens。response_format は text と json_object だけ（JSON スキーマ出力は無い）
// - xAI（https://docs.x.ai）：ベースURL https://api.x.ai/v1、POST /v1/chat/completions、GET /v1/models。
//   キーは Authorization: Bearer。max_tokens は非推奨で、max_completion_tokens を使う。
//   stream_options.include_usage で、最後に使用量のチャンクが来る。response_format あり。
//   公式は、新しく作るものには Responses API を勧めている（Chat Completions は「OpenAI 互換の前身」として残っている）
//
// Web 検索と添付（2026-11 に公式ドキュメントで確認）：
// - DeepSeek：tools: [{type: "deepseek_web_search"}]（案内されているのは deepseek-flash）。出典は最後のチャンクの
//   delta.annotations[].url_citation、料金がかかる検索の回数は usage.server_tool_use.tool_search（1,000回あたり0.75ドル）。
//   画像は image_url で送れる（deepseek-flash。一覧の input_modalities で分かる）。PDF は、要求に直接は入れられない
// - xAI：Chat Completions では、検索は使えない（検索は Responses API だけ）。画像は image_url で送れる（jpeg と png）。
//   PDF は、要求に直接は入れられない

/** 接続先の定義（providers/openai-compatible.json の1件） */
export interface OpenAICompatibleDef {
  id: string
  /** 画面に出す名前 */
  label: string
  /** API のベースURL（https。末尾に / を付けない） */
  baseUrl: string
  /** キーの渡し方。"bearer" は Authorization: Bearer、{header} はその名前のヘッダーにそのまま入れる。付けるのは Rust 側の中継 */
  auth: 'bearer' | { header: string }
  /** 許可するエンドポイント（ベースURLからのパス）。中継は、ここに書いた宛先にだけキーを付けて送る */
  endpoints: { chat: string; models: string }
  /** 出力上限を渡す項目の名前 */
  maxTokensParam: 'max_tokens' | 'max_completion_tokens'
  /** JSON スキーマ出力（response_format: json_schema）に対応しているか */
  jsonSchema: boolean
  /** 料金の推定に使う、OpenRouter のモデルIDの接頭辞（例："deepseek/"）。無ければ、料金は不明のまま */
  openRouterPrefix?: string
  /** 既定のブラウザで開くページ（キーの管理、残高の追加、利用上限） */
  pages: { keys: string; credits?: string; limits?: string }
  /**
   * その提供元が用意している Web 検索（提供元の側で動くもの）。無ければ、この接続先では検索できない。
   * tool は、要求の tools に入れる指定。models があれば、そのモデルでだけ使える
   */
  webSearch?: { tool: Record<string, unknown>; models?: string[] }
  /** 受け取れる添付。image は、受け取れる画像の種類（MIME）。PDF を要求に直接入れて送れるなら pdf を true */
  attachments?: { image?: string[]; pdf?: boolean }
  /** false なら、使わない（仕組みだけ用意して、まだ使えない接続先。Rust 側も、同じ印で外す） */
  enabled?: boolean
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }

export const compatibleKeyCheck = (def: OpenAICompatibleDef): HttpRequestSpec => ({
  url: `${def.baseUrl}${def.endpoints.models}`,
  method: 'GET',
  headers: {},
})

export function buildCompatibleChatRequest(def: OpenAICompatibleDef, req: ChatRequest): HttpRequestSpec {
  return {
    url: `${def.baseUrl}${def.endpoints.chat}`,
    method: 'POST',
    headers: JSON_HEADERS,
    body: chatCompletionsBody(req, {
      maxTokensParam: def.maxTokensParam,
      jsonSchema: def.jsonSchema,
      includeUsage: true,
      webSearchTool: def.webSearch?.tool,
    }),
  }
}

/** モデル一覧（{data: [{id, ...}]}）を読む。料金は一覧に無いものとして扱う。0.6.45：配列だけの形も読む（Mistral の文書の例） */
export function parseCompatibleModels(def: OpenAICompatibleDef, json: unknown): ModelInfo[] {
  const data = Array.isArray(json) ? json : (json as { data?: unknown })?.data
  if (!Array.isArray(data)) throw new ProviderError('unexpected models response')
  return (data as Record<string, unknown>[])
    .filter((m) => typeof m?.id === 'string')
    .map((m) => ({
      id: m.id as string,
      name: typeof m.name === 'string' && m.name ? m.name : (m.id as string),
      contextLength: num(m.context_window) ?? num(m.context_length),
      maxOutputTokens: num(m.max_output_tokens),
      supportsJsonSchema: def.jsonSchema,
      // 一覧に「受け取れる入力の種類」があれば、それで画像を受け取れるかが分かる
      ...(Array.isArray(m.input_modalities) ? { supportsImages: (m.input_modalities as unknown[]).includes('image') } : {}),
      ...(def.webSearch?.models ? { supportsWebSearch: def.webSearch.models.includes(m.id as string) } : {}),
    }))
}

/** free：この PC の中で動くもの（料金は 0） */
export function createOpenAICompatibleProvider(def: OpenAICompatibleDef, fetchImpl: FetchLike, opts: { free?: boolean } = {}): Provider {
  return {
    id: def.id,
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
      return parseCompatibleModels(def, await sendForJson(fetchImpl, compatibleKeyCheck(def), signal))
    },
    streamChat: async (req: ChatRequest): Promise<ChatResult> => {
      const result = await streamChatCompletions(fetchImpl, buildCompatibleChatRequest(def, req), req, { webSearchTool: def.webSearch?.tool })
      // DeepSeek は、料金を返さない。夜間の割引（半額）があるので、終わった時刻とトークン数から、ここで数える
      if (def.id === 'deepseek' && result.costUsd === undefined && result.usage) return { ...result, costUsd: deepseekChatCost(req.model, result.usage, new Date()) }
      if (opts.free) return { ...result, costUsd: 0 }
      return result
    },
  }
}

/** DeepSeek の直接の席の料金（夜間の割引つき） */
export function deepseekChatCost(model: string, usage: Usage, at: Date): number {
  const cached = Math.min(usage.cacheReadTokens ?? 0, usage.promptTokens)
  return deepseekCostUsd(model, { input: usage.promptTokens - cached, cached, output: usage.completionTokens }, at)
}
