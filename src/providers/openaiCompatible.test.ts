import { describe, expect, it } from 'vitest'
import { createProvider, KEY_PROVIDERS, OPENAI_COMPATIBLE, providerMeta } from './index'
import { matchOpenRouterModel } from '../app/priceMap'
import { buildCompatibleChatRequest, createOpenAICompatibleProvider, parseCompatibleModels, type OpenAICompatibleDef } from './openaiCompatible'
import { ProviderError } from './http'
import { fakeFetch, sse } from './testUtil'

const def = (id: string): OpenAICompatibleDef => OPENAI_COMPATIBLE.find((d) => d.id === id)!

/** SSE の応答（1件ずつ、data: の行にしたもの） */
const events = (items: string[]): Response => sse(items.map((item) => `data: ${item}`))

const request = { model: 'm-1', messages: [{ role: 'system' as const, content: '役割' }, { role: 'user' as const, content: 'こんにちは' }], maxTokens: 256 }
const schema = { name: 'answer', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } }

describe('「OpenAI 互換」の接続先', () => {
  it('同梱の定義（providers/openai-compatible.json）は、数行で1つの接続先になる', () => {
    expect(OPENAI_COMPATIBLE.map((d) => d.id)).toEqual(['deepseek', 'xai'])
    for (const d of OPENAI_COMPATIBLE) {
      // 名前・ベースURL・認証方式・許可するエンドポイント
      expect(d.label).toBeTruthy()
      expect(d.baseUrl).toMatch(/^https:\/\/[a-z0-9.-]+(\/[a-z0-9/]+)?$/)
      expect(d.auth).toBe('bearer')
      expect(Object.keys(d.endpoints).sort()).toEqual(['chat', 'models'])
      // 定義を書くだけで、キーを登録できる接続先の一覧に入る
      const meta = providerMeta(d.id)
      expect(meta).toMatchObject({ needsKey: true, keyForModels: true, host: new URL(d.baseUrl).host, keyPageUrl: d.pages.keys })
      expect(KEY_PROVIDERS.some((p) => p.id === d.id)).toBe(true)
      expect(meta?.keyCheck).toEqual({ url: `${d.baseUrl}${d.endpoints.models}`, method: 'GET', headers: {} })
    }
  })

  it('enabled: false の定義（Meta Muse）は、仕組みだけ。接続先にも、キーの一覧にも出ない', () => {
    expect(providerMeta('meta')).toBeUndefined()
    expect(KEY_PROVIDERS.some((p) => p.id === 'meta')).toBe(false)
  })

  it('要求には、認証のヘッダーを入れない（キーは Rust 側の中継が付ける）', () => {
    for (const d of OPENAI_COMPATIBLE) {
      const spec = buildCompatibleChatRequest(d, request)
      expect(Object.keys(spec.headers).map((h) => h.toLowerCase())).toEqual(['content-type'])
      expect(JSON.stringify(spec)).not.toMatch(/authorization|bearer|api[-_]?key/i)
    }
  })

  it('DeepSeek：/chat/completions に、max_tokens で送る。JSON スキーマ出力には対応していないので、指定を付けない', () => {
    const spec = buildCompatibleChatRequest(def('deepseek'), { ...request, jsonSchema: schema })
    expect(spec.url).toBe('https://api.deepseek.com/chat/completions')
    expect(spec.method).toBe('POST')
    expect(spec.body).toEqual({
      model: 'm-1',
      messages: [{ role: 'system', content: '役割' }, { role: 'user', content: 'こんにちは' }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 256,
    })
  })

  it('xAI：/v1/chat/completions に、max_completion_tokens で送る（max_tokens は非推奨）。JSON スキーマ出力を使う', () => {
    const spec = buildCompatibleChatRequest(def('xai'), { ...request, jsonSchema: schema })
    expect(spec.url).toBe('https://api.x.ai/v1/chat/completions')
    const body = spec.body as Record<string, unknown>
    expect(body.max_completion_tokens).toBe(256)
    expect(body).not.toHaveProperty('max_tokens')
    expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: schema.schema } })
  })

  it('モデル一覧（{data:[{id,…}]}）を読む。JSON スキーマ出力に対応するかは、接続先の定義で決まる', () => {
    const json = { object: 'list', data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'deepseek', name: 'DeepSeek Flash', context_window: 128000, max_output_tokens: 8192 }, { id: 'deepseek-v4-pro' }, { nope: true }] }
    expect(parseCompatibleModels(def('deepseek'), json)).toEqual([
      { id: 'deepseek-flash', name: 'DeepSeek Flash', contextLength: 128000, maxOutputTokens: 8192, supportsJsonSchema: false, supportsWebSearch: true },
      { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', contextLength: undefined, maxOutputTokens: undefined, supportsJsonSchema: false, supportsWebSearch: false },
    ])
    expect(parseCompatibleModels(def('xai'), { data: [{ id: 'grok-5' }] })[0].supportsJsonSchema).toBe(true)
    expect(() => parseCompatibleModels(def('xai'), { models: [] })).toThrow(ProviderError)
  })

  it('ストリーミングの応答を読み、最後のチャンクの使用量を取る', async () => {
    const { impl: fetchImpl, seen: calls } = fakeFetch(() =>
      events([
        '{"choices":[{"delta":{"role":"assistant","content":""}}]}',
        '{"choices":[{"delta":{"reasoning_content":"考え中"}}]}',
        '{"choices":[{"delta":{"content":"こん"}}]}',
        '{"choices":[{"delta":{"content":"にちは"},"finish_reason":"stop"}],"usage":null}',
        '{"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}',
        '[DONE]',
      ]),
    )
    const deltas: string[] = []
    const provider = createOpenAICompatibleProvider(def('xai'), fetchImpl)
    const result = await provider.streamChat({ ...request, onDelta: (d) => deltas.push(d) })
    expect(result).toEqual({ text: 'こんにちは', usage: { promptTokens: 12, completionTokens: 5 }, costUsd: undefined, truncated: false })
    expect(deltas).toEqual(['こん', 'にちは'])
    expect(calls[0].url).toBe('https://api.x.ai/v1/chat/completions')
  })

  it('出力上限で切れたこと（finish_reason: length）と、提供元のエラーを伝える', async () => {
    const cut = fakeFetch(() => events(['{"choices":[{"delta":{"content":"途中"},"finish_reason":"length"}]}', '[DONE]']))
    expect((await createOpenAICompatibleProvider(def('deepseek'), cut.impl).streamChat(request)).truncated).toBe(true)

    const failed = fakeFetch(() => new Response(JSON.stringify({ error: { message: 'Insufficient Balance', type: 'unknown_error', code: 'invalid_request_error' } }), { status: 402 }))
    await expect(createOpenAICompatibleProvider(def('deepseek'), failed.impl).streamChat(request)).rejects.toThrow('HTTP 402 [invalid_request_error]: Insufficient Balance')
  })

  it('接続先の実体は、その接続先あての通信の出口（中継）で作られる', async () => {
    const asked: string[] = []
    const { impl: fetchImpl } = fakeFetch(() => new Response(JSON.stringify({ data: [{ id: 'grok-5' }] })))
    const provider = createProvider('xai', (providerId) => {
      asked.push(providerId)
      return fetchImpl
    })
    expect(provider?.id).toBe('xai')
    expect((await provider!.listModels()).map((m) => m.id)).toEqual(['grok-5'])
    expect(asked).toEqual(['xai'])
  })

  it('料金は、OpenRouter の一覧の、その提供元のモデルから借りる', () => {
    const list = [
      { id: 'deepseek/deepseek-flash', name: 'x', promptPrice: 1e-7, completionPrice: 4e-7 },
      { id: 'x-ai/grok-5', name: 'y', promptPrice: 3e-6, completionPrice: 15e-6 },
    ]
    expect(matchOpenRouterModel('deepseek', 'deepseek-flash', list)?.id).toBe('deepseek/deepseek-flash')
    expect(matchOpenRouterModel('xai', 'grok-5', list)?.id).toBe('x-ai/grok-5')
    expect(matchOpenRouterModel('xai', 'deepseek-flash', list)).toBeUndefined()
  })
})
