import { describe, expect, it } from 'vitest'
import { buildOpenRouterChatRequest, createOpenRouterProvider, OPENROUTER_KEY_CHECK, parseOpenRouterModels } from './openrouter'
import { createSSEParser } from './sse'
import { authHeadersIn, fakeFetch, json, messages, schema, sse } from './testUtil'

describe('SSE パーサー', () => {
  it('途中で切れた行をつなぎ、コメント行を読み飛ばす', () => {
    const got: string[] = []
    const p = createSSEParser((d) => got.push(d))
    p.feed(': OPENROUTER PROCESSING\n\nda')
    p.feed('ta: {"a":1}\r\n\r\ndata: [DO')
    p.feed('NE]')
    p.end()
    expect(got).toEqual(['{"a":1}', '[DONE]'])
  })
})

describe('OpenRouter：組み立てたリクエストの中身', () => {
  it('宛先は Chat Completions。認証のヘッダーは付けない（キーは中継が付ける）', () => {
    const spec = buildOpenRouterChatRequest({ model: 'x/a', messages })
    expect(spec.url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(spec.method).toBe('POST')
    expect(spec.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(authHeadersIn(spec)).toEqual([])
    expect(authHeadersIn(OPENROUTER_KEY_CHECK)).toEqual([])
  })

  it('役割の指示は messages の中に system として入れる。ロール名は system / user / assistant', () => {
    const body = buildOpenRouterChatRequest({ model: 'x/a', messages }).body as Record<string, unknown>
    expect(body).toEqual({
      model: 'x/a',
      stream: true,
      messages: [
        { role: 'system', content: 'あなたは席Aです。' },
        { role: 'user', content: '[ユーザー]\nこんにちは' },
        { role: 'assistant', content: 'どうも' },
        { role: 'user', content: '[ユーザー]\n続けて' },
      ],
    })
  })

  it('出力上限は max_tokens', () => {
    const body = buildOpenRouterChatRequest({ model: 'x/a', messages, maxTokens: 2048 }).body as Record<string, unknown>
    expect(body.max_tokens).toBe(2048)
    expect(body.max_completion_tokens).toBeUndefined()
  })

  it('JSON スキーマ指定は response_format の json_schema（strict）', () => {
    const body = buildOpenRouterChatRequest({ model: 'x/a', messages, jsonSchema: schema }).body as Record<string, unknown>
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'task_review', strict: true, schema: schema.schema },
    })
    expect((buildOpenRouterChatRequest({ model: 'x/a', messages }).body as Record<string, unknown>).response_format).toBeUndefined()
  })
})

describe('OpenRouter：モデル一覧と応答の読み取り', () => {
  it('一覧から、ID・名前・コンテキスト長・出力上限・単価・JSON スキーマ対応を取る', () => {
    const models = parseOpenRouterModels({
      data: [
        {
          id: 'x/a',
          name: 'A',
          context_length: 131072,
          top_provider: { max_completion_tokens: 300 },
          supported_parameters: ['max_tokens', 'structured_outputs'],
          pricing: { prompt: '0.0000001', completion: '0.0000004' },
        },
        { id: 'x/router', name: 'Router', supported_parameters: ['max_tokens'], pricing: { prompt: '-1', completion: '-1' } },
        { name: 'IDなし' },
      ],
    })
    expect(models).toEqual([
      {
        id: 'x/a',
        name: 'A',
        contextLength: 131072,
        maxOutputTokens: 300,
        supportsJsonSchema: true,
        promptPrice: 0.0000001,
        completionPrice: 0.0000004,
      },
      { id: 'x/router', name: 'Router', supportsJsonSchema: false },
    ])
  })

  it('モデル一覧は、キーの要らない公開の窓口から取る', async () => {
    const f = fakeFetch(() => json({ data: [] }))
    await createOpenRouterProvider(f.impl).listModels()
    expect(f.seen[0].url).toBe('https://openrouter.ai/api/v1/models')
    expect(f.seen[0].method).toBe('GET')
  })

  it('断片をつなぎ、最後のチャンクの usage から使用量と料金を取る', async () => {
    const f = fakeFetch(() =>
      sse([
        ': OPENROUTER PROCESSING',
        '',
        'data: {"choices":[{"delta":{"content":"こん"}}]}',
        '',
        'data: {"choices":[{"delta":{"content":"にちは"}}]}',
        '',
        'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"cost":0.00042}}',
        '',
        'data: [DONE]',
      ]),
    )
    const deltas: string[] = []
    const r = await createOpenRouterProvider(f.impl).streamChat({ model: 'x/a', messages, onDelta: (t) => deltas.push(t) })
    expect(r).toEqual({
      text: 'こんにちは',
      usage: { promptTokens: 12, completionTokens: 3 },
      costUsd: 0.00042,
      truncated: false,
    })
    expect(deltas.join('')).toBe('こんにちは')
  })

  it('出力上限で切れたら（finish_reason: length）truncated を立てる', async () => {
    const f = fakeFetch(() =>
      sse(['data: {"choices":[{"delta":{"content":"途中まで"},"finish_reason":"length"}]}', 'data: [DONE]']),
    )
    const r = await createOpenRouterProvider(f.impl).streamChat({ model: 'x/a', messages, maxTokens: 2 })
    expect(r.truncated).toBe(true)
  })

  it('途中のエラー（HTTP 200 のチャンク内の error）は失敗として扱う', async () => {
    const f = fakeFetch(() =>
      sse([
        'data: {"choices":[{"delta":{"content":"途中"}}]}',
        'data: {"error":{"code":502,"message":"Provider disconnected"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}',
      ]),
    )
    await expect(createOpenRouterProvider(f.impl).streamChat({ model: 'x/a', messages })).rejects.toThrow('Provider disconnected')
  })

  it('HTTP エラーは、本文の説明を付けて投げる', async () => {
    const f = fakeFetch(() => json({ error: { code: 401, message: 'No auth credentials found' } }, 401))
    await expect(createOpenRouterProvider(f.impl).streamChat({ model: 'x/a', messages })).rejects.toThrow(
      'HTTP 401: No auth credentials found',
    )
  })

  it('終わりの合図（[DONE] か finish_reason）なしで切れたら：1文字も届いていなければ失敗、途中まで届いていれば「途中で切れた」', async () => {
    const empty = fakeFetch(() => sse([': OPENROUTER PROCESSING']))
    await expect(createOpenRouterProvider(empty.impl).streamChat({ model: 'm', messages })).rejects.toThrow(/^network:/)
    const partial = fakeFetch(() => sse(['data: {"choices":[{"delta":{"content":"途中"}}]}']))
    expect(await createOpenRouterProvider(partial.impl).streamChat({ model: 'm', messages })).toMatchObject({ text: '途中', truncated: true })
    // finish_reason だけ（[DONE] なし）でも、終わりとして扱う
    const stop = fakeFetch(() => sse(['data: {"choices":[{"delta":{"content":"答え"},"finish_reason":"stop"}]}']))
    expect(await createOpenRouterProvider(stop.impl).streamChat({ model: 'm', messages })).toMatchObject({ text: '答え', truncated: false })
  })

  it('道具：tools に function として入れる。呼び出しは tool_calls（断片をつなぐ）、結果は role: tool のメッセージ', async () => {
    const tools = [{ name: 'doc_read', description: '文書を読む', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }]
    const calls = [{ id: 'c1', name: 'doc_read', input: { id: 'd1' } }]
    const results = [{ callId: 'c1', name: 'doc_read', content: '中身' }, { callId: 'c2', name: 'doc_read', content: '失敗', isError: true }]

    const body = buildOpenRouterChatRequest({
      model: 'm',
      tools,
      messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: calls, providerData: { reasoning_details: [{ type: 'reasoning.encrypted', data: 'zzz' }] } }, { role: 'tool', content: '', toolResults: results }],
    }).body as { tools: unknown[]; messages: unknown[] }
    expect(body.tools).toEqual([{ type: 'function', function: { name: 'doc_read', description: '文書を読む', parameters: tools[0].inputSchema } }])
    expect(body.messages.slice(1)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'doc_read', arguments: '{"id":"d1"}' } }], reasoning_details: [{ type: 'reasoning.encrypted', data: 'zzz' }] },
      { role: 'tool', tool_call_id: 'c1', content: '中身' },
      { role: 'tool', tool_call_id: 'c2', content: '失敗' },
    ])

    const f = fakeFetch(() =>
      sse([
        'data: {"choices":[{"delta":{"content":"見ます"}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_7","function":{"name":"doc_read","arguments":"{\\"id\\":"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"d1\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":7,"cost":0.0001}}',
        'data: [DONE]',
      ]),
    )
    const r = await createOpenRouterProvider(f.impl).streamChat({ model: 'm', messages, tools })
    expect(r).toMatchObject({ text: '見ます', toolCalls: [{ id: 'call_7', name: 'doc_read', input: { id: 'd1' } }], costUsd: 0.0001, truncated: false })
  })
})
