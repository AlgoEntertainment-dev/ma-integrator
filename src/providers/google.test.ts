import { describe, expect, it } from 'vitest'
import { buildGoogleChatRequest, createGoogleProvider, GOOGLE_KEY_CHECK } from './google'
import { authHeadersIn, fakeFetch, json, messages, schema, sse } from './testUtil'

describe('Google（Gemini API）：組み立てたリクエストの中身', () => {
  it('宛先は streamGenerateContent（SSE）。認証のヘッダーも、URL のキーも付けない（キーは中継が付ける）', () => {
    const spec = buildGoogleChatRequest({ model: 'g-1', messages })
    expect(spec.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/g-1:streamGenerateContent?alt=sse')
    expect(spec.method).toBe('POST')
    expect(spec.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(authHeadersIn(spec)).toEqual([])
    expect(spec.url).not.toContain('key=')
    expect(authHeadersIn(GOOGLE_KEY_CHECK)).toEqual([])
    expect(GOOGLE_KEY_CHECK.url).not.toContain('key=')
  })

  it('役割の指示は systemInstruction に入れる。会話のロール名は user / model', () => {
    const body = buildGoogleChatRequest({ model: 'g-1', messages }).body as Record<string, unknown>
    expect(body).toEqual({
      systemInstruction: { parts: [{ text: 'あなたは席Aです。' }] },
      contents: [
        { role: 'user', parts: [{ text: '[ユーザー]\nこんにちは' }] },
        { role: 'model', parts: [{ text: 'どうも' }] },
        { role: 'user', parts: [{ text: '[ユーザー]\n続けて' }] },
      ],
    })
    const roles = (body.contents as { role: string }[]).map((c) => c.role)
    expect(roles).not.toContain('assistant')
    expect(roles).not.toContain('system')
  })

  it('出力上限は generationConfig.maxOutputTokens', () => {
    const body = buildGoogleChatRequest({ model: 'g-1', messages, maxTokens: 500 }).body as Record<string, unknown>
    expect(body.generationConfig).toEqual({ maxOutputTokens: 500 })
  })

  it('JSON スキーマ指定は generationConfig の responseMimeType と responseJsonSchema', () => {
    const body = buildGoogleChatRequest({ model: 'g-1', messages, maxTokens: 500, jsonSchema: schema }).body as Record<string, unknown>
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 500,
      responseMimeType: 'application/json',
      responseJsonSchema: schema.schema,
    })
  })

  it('思考の文面を返させる指定（includeThoughts）は送らない', () => {
    expect(JSON.stringify(buildGoogleChatRequest({ model: 'g-1', messages, maxTokens: 500 }).body)).not.toContain('includeThoughts')
  })
})

describe('Google（Gemini API）：モデル一覧と応答の読み取り', () => {
  it('一覧は generateContent に対応したモデルだけを、ページをたどって集める', async () => {
    const f = fakeFetch((url) =>
      url.includes('pageToken=next')
        ? json({ models: [{ name: 'models/g-2', supportedGenerationMethods: ['generateContent'] }] })
        : json({
            models: [
              {
                name: 'models/g-1',
                displayName: 'G One',
                inputTokenLimit: 1000000,
                outputTokenLimit: 65536,
                supportedGenerationMethods: ['generateContent'],
              },
              { name: 'models/embed-1', supportedGenerationMethods: ['embedContent'] },
            ],
            nextPageToken: 'next',
          }),
    )
    expect(await createGoogleProvider(f.impl).listModels()).toEqual([
      { id: 'g-1', name: 'G One', contextLength: 1000000, maxOutputTokens: 65536, supportsJsonSchema: true },
      { id: 'g-2', name: 'g-2', supportsJsonSchema: true },
    ])
  })

  it('本文の断片をつなぐ。思考の部分（thought）は表示にも結果にも入れない', async () => {
    const f = fakeFetch(() =>
      sse([
        'data: {"candidates":[{"content":{"parts":[{"text":"考え中","thought":true},{"text":"はい、"}]}}]}',
        '',
        'data: {"candidates":[{"content":{"parts":[{"text":"続けます"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":30,"candidatesTokenCount":4,"thoughtsTokenCount":6}}',
      ]),
    )
    const deltas: string[] = []
    const r = await createGoogleProvider(f.impl).streamChat({ model: 'g-1', messages, onDelta: (t) => deltas.push(t) })
    expect(r).toEqual({
      text: 'はい、続けます',
      // 思考のトークンも出力として数える
      usage: { promptTokens: 30, completionTokens: 10 },
      costUsd: undefined,
      truncated: false,
      // 考える分に使ったトークン数（出力の上限を、考える分で使い切ったときの説明に使う）
      reasoningTokens: 6,
    })
    expect(deltas).toEqual(['はい、', '続けます'])
  })

  it('出力上限で止まったら（finishReason: MAX_TOKENS）truncated を立てる', async () => {
    const f = fakeFetch(() => sse(['data: {"candidates":[{"content":{"parts":[{"text":"途中"}]},"finishReason":"MAX_TOKENS"}]}']))
    expect(await createGoogleProvider(f.impl).streamChat({ model: 'g-1', messages, maxTokens: 50 })).toMatchObject({
      text: '途中',
      truncated: true,
    })
  })

  it('入力がブロックされたら失敗として扱う', async () => {
    const f = fakeFetch(() => sse(['data: {"promptFeedback":{"blockReason":"SAFETY"}}']))
    await expect(createGoogleProvider(f.impl).streamChat({ model: 'g-1', messages })).rejects.toThrow('blocked: SAFETY')
  })

  it('終わりの合図（finishReason）なしで切れたら、通信の失敗として扱う', async () => {
    const cut = fakeFetch(() => sse(['data: {"candidates":[{"content":{"parts":[{"text":"途中"}]}}]}']))
    await expect(createGoogleProvider(cut.impl).streamChat({ model: 'm', messages })).rejects.toThrow(/^network:/)
  })

  it('道具：functionDeclarations として見せる。呼び出しは functionCall、結果は functionResponse。返事の部品（考える分の印も）を、そのまま戻す', async () => {
    const tools = [{ name: 'doc_read', description: '文書を読む', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }]
    const calls = [{ id: 'c1', name: 'doc_read', input: { id: 'd1' } }]
    const results = [{ callId: 'c1', name: 'doc_read', content: '中身' }, { callId: 'c2', name: 'doc_read', content: '失敗', isError: true }]

    const parts = [{ functionCall: { name: 'doc_read', args: { id: 'd1' } }, thoughtSignature: 'sig' }]
    const body = buildGoogleChatRequest({
      model: 'g-1',
      tools,
      messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: [{ ...calls[0], id: 'call_1' }], providerData: parts }, { role: 'tool', content: '', toolResults: [{ ...results[0], callId: 'call_1' }, results[1]] }],
    }).body as { tools: unknown[]; contents: unknown[] }
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: 'doc_read', description: '文書を読む', parametersJsonSchema: tools[0].inputSchema }] }])
    expect(body.contents.at(-2)).toEqual({ role: 'model', parts })
    expect(body.contents.at(-1)).toEqual({
      role: 'user',
      parts: [{ functionResponse: { name: 'doc_read', response: { result: '中身' } } }, { functionResponse: { id: 'c2', name: 'doc_read', response: { error: '失敗' } } }],
    })
    // Web 検索を頼まれた席では、検索を優先する（道具は、見せない）
    expect((buildGoogleChatRequest({ model: 'g-1', tools, webSearch: true, messages }).body as { tools: unknown[] }).tools).toEqual([{ google_search: {} }])

    const f = fakeFetch(() =>
      sse([
        'data: {"candidates":[{"content":{"parts":[{"text":"見ます"}]}}]}',
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"doc_read","args":{"id":"d1"}},"thoughtSignature":"sig"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":30,"candidatesTokenCount":4}}',
      ]),
    )
    const r = await createGoogleProvider(f.impl).streamChat({ model: 'g-1', messages, tools })
    expect(r.text).toBe('見ます')
    expect(r.toolCalls).toEqual([{ id: 'call_1', name: 'doc_read', input: { id: 'd1' } }])
    expect(r.providerData).toEqual([{ text: '見ます' }, { functionCall: { name: 'doc_read', args: { id: 'd1' } }, thoughtSignature: 'sig' }])
  })
})
