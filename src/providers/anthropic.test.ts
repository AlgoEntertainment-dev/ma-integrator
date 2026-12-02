import { describe, expect, it } from 'vitest'
import { ANTHROPIC_KEY_CHECK, buildAnthropicChatRequest, createAnthropicProvider } from './anthropic'
import { authHeadersIn, fakeFetch, json, messages, schema, sse } from './testUtil'

describe('Anthropic（Messages API）：組み立てたリクエストの中身', () => {
  it('宛先は Messages API。anthropic-version を付ける。認証のヘッダーは付けない（キーは中継が付ける）', () => {
    const spec = buildAnthropicChatRequest({ model: 'm-1', messages, maxTokens: 1000 })
    expect(spec.url).toBe('https://api.anthropic.com/v1/messages')
    expect(spec.method).toBe('POST')
    expect(spec.headers).toEqual({ 'Content-Type': 'application/json', 'anthropic-version': '2026-10-21' })
    expect(authHeadersIn(spec)).toEqual([])
    expect(authHeadersIn(ANTHROPIC_KEY_CHECK)).toEqual([])
    // ブラウザ向けの設定は付けない
    expect(Object.keys(spec.headers).map((h) => h.toLowerCase())).not.toContain('anthropic-dangerous-direct-browser-access')
  })

  it('役割の指示は会話の中ではなく、トップレベルの system に入れる。会話のロール名は user / assistant', () => {
    const body = buildAnthropicChatRequest({ model: 'm-1', messages, maxTokens: 1000 }).body as Record<string, unknown>
    expect(body).toEqual({
      model: 'm-1',
      max_tokens: 1000,
      // キャッシュの印：要求の全体（会話が伸びても、前の部分は、キャッシュから読まれる）と、指示
      cache_control: { type: 'ephemeral' },
      system: [{ type: 'text', text: 'あなたは席Aです。', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: '[ユーザー]\nこんにちは' },
        { role: 'assistant', content: 'どうも' },
        { role: 'user', content: '[ユーザー]\n続けて' },
      ],
      stream: true,
    })
    const inMessages = (body.messages as { role: string }[]).map((m) => m.role)
    expect(inMessages).not.toContain('system')
  })

  it('max_tokens は必須なので、渡されなくても必ず付ける', () => {
    const body = buildAnthropicChatRequest({ model: 'm-1', messages }).body as Record<string, unknown>
    expect(body.max_tokens).toBe(4096)
    expect((buildAnthropicChatRequest({ model: 'm-1', messages, maxTokens: 64 }).body as Record<string, unknown>).max_tokens).toBe(64)
  })

  it('system が無ければ system を付けない', () => {
    const body = buildAnthropicChatRequest({ model: 'm', messages: [{ role: 'user', content: 'q' }] }).body as Record<string, unknown>
    expect('system' in body).toBe(false)
  })

  it('JSON スキーマ指定は output_config.format の json_schema', () => {
    const body = buildAnthropicChatRequest({ model: 'm', messages, jsonSchema: schema }).body as Record<string, unknown>
    expect(body.output_config).toEqual({ format: { type: 'json_schema', schema: schema.schema } })
    expect('output_config' in (buildAnthropicChatRequest({ model: 'm', messages }).body as object)).toBe(false)
  })

  it('温度などのサンプリングの指定や、思考の指定は送らない（モデルの既定に任せる）', () => {
    const body = buildAnthropicChatRequest({ model: 'm', messages, maxTokens: 100 }).body as Record<string, unknown>
    for (const key of ['temperature', 'top_p', 'top_k', 'thinking']) expect(key in body).toBe(false)
  })
})

describe('Anthropic（Messages API）：モデル一覧と応答の読み取り', () => {
  const stream = (stopReason = 'end_turn'): Response =>
    sse([
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1","role":"assistant","content":[],"usage":{"input_tokens":25,"cache_read_input_tokens":5,"output_tokens":1}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"考え中"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"はい、"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"続けます"}}',
      '',
      'event: message_delta',
      `data: {"type":"message_delta","delta":{"stop_reason":"${stopReason}"},"usage":{"output_tokens":7}}`,
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
    ])

  it('一覧から、ID・表示名・コンテキスト長・出力上限・JSON スキーマ対応を取り、ページをたどる', async () => {
    const f = fakeFetch((url) =>
      url.includes('after_id=m-1')
        ? json({ data: [{ id: 'm-2', display_name: 'M Two', max_input_tokens: 100000, max_tokens: 4096 }], has_more: false })
        : json({
            data: [
              {
                id: 'm-1',
                display_name: 'M One',
                max_input_tokens: 200000,
                max_tokens: 8000,
                capabilities: { structured_outputs: { supported: true } },
              },
            ],
            has_more: true,
            last_id: 'm-1',
          }),
    )
    expect(await createAnthropicProvider(f.impl).listModels()).toEqual([
      { id: 'm-1', name: 'M One', contextLength: 200000, maxOutputTokens: 8000, supportsJsonSchema: true },
      { id: 'm-2', name: 'M Two', contextLength: 100000, maxOutputTokens: 4096 },
    ])
    expect(f.seen[0].url).toBe('https://api.anthropic.com/v1/models?limit=1000')
    expect(f.seen[0].headers.get('anthropic-version')).toBe('2026-10-21')
  })

  it('本文（text_delta）だけをつなぐ。思考は表示にも結果にも入れない', async () => {
    const f = fakeFetch(() => stream())
    const deltas: string[] = []
    const r = await createAnthropicProvider(f.impl).streamChat({ model: 'm-1', messages, onDelta: (t) => deltas.push(t) })
    expect(r).toEqual({
      text: 'はい、続けます',
      // 入力は、キャッシュから読んだ分も足す。読んだ分は、別に控える（安い単価で数えるため）
      usage: { promptTokens: 30, completionTokens: 7, cacheReadTokens: 5 },
      costUsd: undefined,
      truncated: false,
    })
    expect(deltas).toEqual(['はい、', '続けます'])
    expect(deltas.join('')).not.toContain('考え中')
  })

  it('出力上限で止まったら（stop_reason: max_tokens）truncated を立てる', async () => {
    const f = fakeFetch(() => stream('max_tokens'))
    expect((await createAnthropicProvider(f.impl).streamChat({ model: 'm-1', messages, maxTokens: 7 })).truncated).toBe(true)
  })

  it('応答を断られたら（stop_reason: refusal）失敗として扱う', async () => {
    const f = fakeFetch(() => stream('refusal'))
    await expect(createAnthropicProvider(f.impl).streamChat({ model: 'm-1', messages })).rejects.toThrow('refusal')
  })

  it('途中の error イベントと、HTTP エラーは失敗として扱う', async () => {
    const mid = fakeFetch(() => sse(['data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}']))
    await expect(createAnthropicProvider(mid.impl).streamChat({ model: 'm-1', messages })).rejects.toThrow('Overloaded')
    const http = fakeFetch(() => json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401))
    await expect(createAnthropicProvider(http.impl).streamChat({ model: 'm-1', messages })).rejects.toThrow(
      'HTTP 401 [authentication_error]: invalid x-api-key',
    )
  })

  it('終わりの合図（止まった理由か、message_stop）なしで切れたら、通信の失敗として扱う', async () => {
    const cut = fakeFetch(() =>
      sse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"途中"}}',
      ]),
    )
    await expect(createAnthropicProvider(cut.impl).streamChat({ model: 'm', messages })).rejects.toThrow(/^network:/)
    // message_stop だけでも、終わりとして扱う
    const stopped = fakeFetch(() => sse(['data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"答え"}}', 'data: {"type":"message_stop"}']))
    expect((await createAnthropicProvider(stopped.impl).streamChat({ model: 'm', messages })).text).toBe('答え')
  })

  it('途中で切れたときのエラーに、原因を調べるための記録が付く', async () => {
    const cut = fakeFetch(() => sse(['data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"途中"}}']))
    await expect(createAnthropicProvider(cut.impl).streamChat({ model: 'm', messages })).rejects.toThrow('[events=2 last=content_block_delta text=2]')
  })

  it('道具：tools に入れて見せる。呼び出しは tool_use、結果は user の tool_result。道具を呼んだ返事は、受け取ったブロックをそのまま戻す', async () => {
    const tools = [{ name: 'doc_read', description: '文書を読む', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }]
    const calls = [{ id: 'c1', name: 'doc_read', input: { id: 'd1' } }]
    const results = [{ callId: 'c1', name: 'doc_read', content: '中身' }, { callId: 'c2', name: 'doc_read', content: '失敗', isError: true }]

    const blocks = [{ type: 'thinking', thinking: '考え', signature: 'sig' }, { type: 'tool_use', id: 'c1', name: 'doc_read', input: { id: 'd1' } }]
    const body = buildAnthropicChatRequest({
      model: 'm',
      tools,
      webSearch: true,
      messages: [...messages, { role: 'assistant', content: '', toolCalls: calls, providerData: blocks }, { role: 'tool', content: '', toolResults: results }],
    }).body as { tools: unknown[]; messages: { role: string; content: unknown }[] }
    expect(body.tools[0]).toEqual({ name: 'doc_read', description: '文書を読む', input_schema: tools[0].inputSchema })
    expect(body.tools[1]).toMatchObject({ type: 'web_search_20250305' })
    expect(body.messages.at(-2)).toEqual({ role: 'assistant', content: blocks })
    expect(body.messages.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'c1', content: '中身' },
        { type: 'tool_result', tool_use_id: 'c2', content: '失敗', is_error: true },
      ],
    })
    // 控えが無いときは、呼び出しから、tool_use のブロックを作る
    const plain = buildAnthropicChatRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: '見ます', toolCalls: calls }] }).body as { messages: { content: unknown }[] }
    expect(plain.messages.at(-1)!.content).toEqual([{ type: 'text', text: '見ます' }, { type: 'tool_use', id: 'c1', name: 'doc_read', input: { id: 'd1' } }])

    // 応答：引数は、断片をつないで読む。考える分のブロックと署名も、控えに入る
    const f = fakeFetch(() =>
      sse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"考え"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}',
        'data: {"type":"content_block_stop","index":0}',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"見ます"}}',
        'data: {"type":"content_block_stop","index":1}',
        'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"doc_read","input":{}}}',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"id\\":"}}',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"d1\\"}"}}',
        'data: {"type":"content_block_stop","index":2}',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":30}}',
        'data: {"type":"message_stop"}',
      ]),
    )
    const r = await createAnthropicProvider(f.impl).streamChat({ model: 'm', messages, tools })
    expect(r.text).toBe('見ます')
    expect(r.toolCalls).toEqual([{ id: 'toolu_1', name: 'doc_read', input: { id: 'd1' } }])
    expect(r.providerData).toEqual([
      { type: 'thinking', thinking: '考え', signature: 'sig' },
      { type: 'text', text: '見ます' },
      { type: 'tool_use', id: 'toolu_1', name: 'doc_read', input: { id: 'd1' } },
    ])
  })
})
