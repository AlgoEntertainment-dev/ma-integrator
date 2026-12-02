import { describe, expect, it } from 'vitest'
import { buildOpenAIChatRequest, createOpenAIProvider, OPENAI_KEY_CHECK } from './openai'
import { authHeadersIn, fakeFetch, json, messages, schema, sse } from './testUtil'

describe('OpenAI（Responses API）：組み立てたリクエストの中身', () => {
  it('宛先は Responses API。認証のヘッダーは付けない（キーは中継が付ける）', () => {
    const spec = buildOpenAIChatRequest({ model: 'model-a', messages })
    expect(spec.url).toBe('https://api.openai.com/v1/responses')
    expect(spec.method).toBe('POST')
    expect(spec.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(authHeadersIn(spec)).toEqual([])
    expect(authHeadersIn(OPENAI_KEY_CHECK)).toEqual([])
  })

  it('役割の指示は会話の中ではなく、トップレベルの instructions に入れる。会話のロール名は user / assistant', () => {
    const body = buildOpenAIChatRequest({ model: 'model-a', messages }).body as Record<string, unknown>
    expect(body).toEqual({
      model: 'model-a',
      instructions: 'あなたは席Aです。',
      input: [
        { role: 'user', content: '[ユーザー]\nこんにちは' },
        { role: 'assistant', content: 'どうも' },
        { role: 'user', content: '[ユーザー]\n続けて' },
      ],
      stream: true,
      store: false,
    })
    // Chat Completions の欄は使わない
    expect(body.messages).toBeUndefined()
  })

  it('system が複数あれば、つないで instructions にする。無ければ instructions を付けない', () => {
    const two = buildOpenAIChatRequest({
      model: 'm',
      messages: [{ role: 'system', content: '1つ目' }, { role: 'system', content: '2つ目' }, { role: 'user', content: 'q' }],
    }).body as Record<string, unknown>
    expect(two.instructions).toBe('1つ目\n\n2つ目')
    const none = buildOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: 'q' }] }).body as Record<string, unknown>
    expect('instructions' in none).toBe(false)
  })

  it('出力上限は max_output_tokens（max_tokens や max_completion_tokens ではない）', () => {
    const body = buildOpenAIChatRequest({ model: 'm', messages, maxTokens: 1234 }).body as Record<string, unknown>
    expect(body.max_output_tokens).toBe(1234)
    expect(body.max_tokens).toBeUndefined()
    expect(body.max_completion_tokens).toBeUndefined()
  })

  it('JSON スキーマ指定は text.format の json_schema（strict）', () => {
    const body = buildOpenAIChatRequest({ model: 'm', messages, jsonSchema: schema }).body as Record<string, unknown>
    expect(body.text).toEqual({
      format: { type: 'json_schema', name: 'task_review', schema: schema.schema, strict: true },
    })
    expect(body.response_format).toBeUndefined()
  })
})

describe('OpenAI（Responses API）：モデル一覧と応答の読み取り', () => {
  it('一覧は /v1/models から取る', async () => {
    const f = fakeFetch(() => json({ data: [{ id: 'model-b' }, { id: 'model-a' }] }))
    expect(await createOpenAIProvider(f.impl).listModels()).toEqual([
      { id: 'model-b', name: 'model-b', supportsJsonSchema: true },
      { id: 'model-a', name: 'model-a', supportsJsonSchema: true },
    ])
    expect(f.seen[0].url).toBe('https://api.openai.com/v1/models')
  })

  it('response.output_text.delta をつなぎ、response.completed の usage から使用量を取る', async () => {
    const f = fakeFetch(() =>
      sse([
        'event: response.created',
        'data: {"type":"response.created","response":{"status":"in_progress"}}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"はい、"}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"続けます"}',
        '',
        'event: response.completed',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":20,"output_tokens":6,"total_tokens":26}}}',
      ]),
    )
    const deltas: string[] = []
    const r = await createOpenAIProvider(f.impl).streamChat({ model: 'm', messages, onDelta: (t) => deltas.push(t) })
    expect(r).toEqual({
      text: 'はい、続けます',
      usage: { promptTokens: 20, completionTokens: 6 },
      costUsd: undefined,
      truncated: false,
    })
    expect(deltas).toEqual(['はい、', '続けます'])
  })

  it('出力上限で打ち切られたら（response.incomplete / max_output_tokens）truncated を立てる', async () => {
    const f = fakeFetch(() =>
      sse([
        'data: {"type":"response.output_text.delta","delta":"途中"}',
        'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":5,"output_tokens":2}}}',
      ]),
    )
    const r = await createOpenAIProvider(f.impl).streamChat({ model: 'm', messages, maxTokens: 16 })
    expect(r).toMatchObject({ text: '途中', truncated: true, usage: { promptTokens: 5, completionTokens: 2 } })
  })

  it('response.failed と error イベントは失敗として扱う', async () => {
    const failed = fakeFetch(() =>
      sse(['data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_error","message":"upstream failed"}}}']),
    )
    await expect(createOpenAIProvider(failed.impl).streamChat({ model: 'm', messages })).rejects.toThrow('upstream failed')
    const error = fakeFetch(() => sse(['data: {"type":"error","code":"rate_limit_exceeded","message":"slow down"}']))
    await expect(createOpenAIProvider(error.impl).streamChat({ model: 'm', messages })).rejects.toThrow('slow down')
  })

  it('本文が無く、断りの文だけが届いたら（refusal）失敗として扱う', async () => {
    const f = fakeFetch(() =>
      sse([
        'data: {"type":"response.refusal.delta","delta":"お手伝いできません"}',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":4}}}',
      ]),
    )
    await expect(createOpenAIProvider(f.impl).streamChat({ model: 'm', messages })).rejects.toThrow('refusal')
  })

  it('終わりの合図（response.completed）なしで切れたら、通信の失敗として扱う（空の返事を、成功にしない）', async () => {
    // 本物で起きた形：始まりのイベントだけが届いて、切れた
    const empty = fakeFetch(() => sse(['data: {"type":"response.created","response":{"status":"in_progress"}}']))
    await expect(createOpenAIProvider(empty.impl).streamChat({ model: 'm', messages })).rejects.toThrow(/^network:/)
    // 原因を調べるための記録が、エラーに付く：届いたイベントの数、最後のイベントの種類、提供元が言っていた状態、届いた文字数（会話の中身は入らない）
    await expect(createOpenAIProvider(empty.impl).streamChat({ model: 'm', messages })).rejects.toThrow('[events=1 last=response.created state=in_progress text=0]')
    // 途中まで届いて、切れた
    const partial = fakeFetch(() => sse(['data: {"type":"response.output_text.delta","delta":"途中"}']))
    await expect(createOpenAIProvider(partial.impl).streamChat({ model: 'm', messages })).rejects.toThrow(/^network:/)
    // 何も届かなかった
    const nothing = fakeFetch(() => sse([]))
    await expect(createOpenAIProvider(nothing.impl).streamChat({ model: 'm', messages })).rejects.toThrow(/^network:/)
  })

  it('考える分で出力の上限を使い切ったとき：本文は空、truncated、考える分のトークン数を返す（どう知らせるかは、エンジンが決める）', async () => {
    const f = fakeFetch(() =>
      sse([
        'data: {"type":"response.created","response":{"status":"in_progress"}}',
        'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":50,"output_tokens":4096,"output_tokens_details":{"reasoning_tokens":4096}}}}',
      ]),
    )
    const r = await createOpenAIProvider(f.impl).streamChat({ model: 'm', messages, maxTokens: 4096 })
    expect(r).toMatchObject({ text: '', truncated: true, reasoningTokens: 4096, usage: { promptTokens: 50, completionTokens: 4096 } })
  })

  it('道具：tools に function として入れる。呼び出しは function_call、結果は function_call_output。前の応答の出力（考える分も）を、そのまま戻す', async () => {
    const tools = [{ name: 'doc_read', description: '文書を読む', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }]
    const calls = [{ id: 'c1', name: 'doc_read', input: { id: 'd1' } }]
    const results = [{ callId: 'c1', name: 'doc_read', content: '中身' }, { callId: 'c2', name: 'doc_read', content: '失敗', isError: true }]

    const items = [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'xxx', summary: [] }, { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'doc_read', arguments: '{"id":"d1"}' }]
    const body = buildOpenAIChatRequest({
      model: 'm',
      tools,
      messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: calls, providerData: items }, { role: 'tool', content: '', toolResults: results }],
    }).body as { tools: unknown[]; input: unknown[] }
    expect(body.tools).toEqual([{ type: 'function', name: 'doc_read', description: '文書を読む', parameters: tools[0].inputSchema, strict: false }])
    expect(body.input).toEqual([
      { role: 'user', content: 'x' },
      ...items,
      { type: 'function_call_output', call_id: 'c1', output: '中身' },
      { type: 'function_call_output', call_id: 'c2', output: '失敗' },
    ])

    const f = fakeFetch(() =>
      sse([
        'data: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","encrypted_content":"xxx","summary":[]}}',
        'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_9","name":"doc_read","arguments":""}}',
        'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"id\\":"}',
        'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_9","name":"doc_read","arguments":"{\\"id\\":\\"d1\\"}"}}',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":20,"output_tokens":40}}}',
      ]),
    )
    const r = await createOpenAIProvider(f.impl).streamChat({ model: 'm', messages, tools })
    expect(r.toolCalls).toEqual([{ id: 'call_9', name: 'doc_read', input: { id: 'd1' } }])
    expect(r.providerData).toEqual([
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'xxx', summary: [] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'doc_read', arguments: '{"id":"d1"}' },
    ])
    expect(r.text).toBe('')
  })
})
