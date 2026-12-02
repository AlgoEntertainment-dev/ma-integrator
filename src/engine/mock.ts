import type { ChatRequest, ChatResult, ModelInfo, Provider, ToolCall } from './types'

export interface MockReply {
  text: string
  costUsd?: number
  promptTokens?: number
  completionTokens?: number
  /** 入力のうち、キャッシュから読んだ分・書いた分 */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** 指定すると、この内容のエラーで失敗する */
  error?: string
  /** 出力の上限で止まった返事にする。考える分に使ったトークン数 */
  truncated?: boolean
  reasoningTokens?: number
  /** 道具を呼びたい、という返事にする */
  toolCalls?: ToolCall[]
  /** Web 検索の出典と、検索の回数（検索を頼まれたときの返事に付ける） */
  sources?: { url: string; title?: string }[]
  /** 出典のリンクを差し込んだ本文 */
  citedText?: string
  searchCount?: number
  searchSuggestions?: string
  searchNotKept?: boolean
}

export interface MockProviderOptions {
  id?: string
  models?: ModelInfo[]
  /** 要求を見て返事を決める。文字列だけ返してもよい。 */
  respond?: (req: ChatRequest, callIndex: number) => MockReply | string
  /** 断片を流す間隔（ミリ秒）。0 なら待たない。 */
  delayMs?: number
  chunkSize?: number
}

export interface MockProvider extends Provider {
  /** 受け取った要求の記録（テストで履歴の組み立てを確かめる） */
  requests: ChatRequest[]
  /** いま同時に走っている呼び出しの数の最大値 */
  maxConcurrent: number
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(new DOMException('Aborted', 'AbortError'))
    })
  })

/** 通信をしないプロバイダー。テストと、キーなしでの動作確認に使う。 */
export function createMockProvider(options: MockProviderOptions = {}): MockProvider {
  const delayMs = options.delayMs ?? 0
  const chunkSize = options.chunkSize ?? 8
  let active = 0
  const provider: MockProvider = {
    id: options.id ?? 'mock',
    requests: [],
    maxConcurrent: 0,
    async listModels() {
      return options.models ?? [{ id: 'mock/model', name: 'Mock Model', contextLength: 8000 }]
    },
    async streamChat(req: ChatRequest): Promise<ChatResult> {
      const index = provider.requests.length
      provider.requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) })
      active++
      provider.maxConcurrent = Math.max(provider.maxConcurrent, active)
      try {
        const raw = options.respond ? options.respond(req, index) : `reply ${index + 1}`
        const reply: MockReply = typeof raw === 'string' ? { text: raw } : raw
        // 同時実行を観測できるよう、必ず1回は非同期の区切りを入れる
        await sleep(delayMs, req.signal)
        if (reply.error) throw new Error(reply.error)
        for (let i = 0; i < reply.text.length; i += chunkSize) {
          if (req.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
          req.onDelta?.(reply.text.slice(i, i + chunkSize))
          if (delayMs > 0) await sleep(delayMs, req.signal)
        }
        return {
          text: reply.text,
          usage: {
            promptTokens: reply.promptTokens ?? 10,
            completionTokens: reply.completionTokens ?? 5,
            ...(reply.cacheReadTokens ? { cacheReadTokens: reply.cacheReadTokens } : {}),
            ...(reply.cacheWriteTokens ? { cacheWriteTokens: reply.cacheWriteTokens } : {}),
          },
          costUsd: reply.costUsd,
          ...(reply.truncated ? { truncated: true } : {}),
          ...(reply.toolCalls?.length ? { toolCalls: reply.toolCalls, providerData: { mock: reply.toolCalls.map((c) => c.id) } } : {}),
          ...(reply.reasoningTokens !== undefined ? { reasoningTokens: reply.reasoningTokens } : {}),
          ...(reply.sources ? { sources: reply.sources } : {}),
          ...(reply.citedText ? { citedText: reply.citedText } : {}),
          ...(reply.searchSuggestions ? { searchSuggestions: reply.searchSuggestions } : {}),
          ...(reply.searchNotKept ? { searchNotKept: true } : {}),
          ...(reply.searchCount !== undefined ? { searchCount: reply.searchCount } : {}),
        }
      } finally {
        active--
      }
    },
  }
  return provider
}
