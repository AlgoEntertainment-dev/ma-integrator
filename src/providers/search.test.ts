import { describe, expect, it } from 'vitest'
import { createMockProvider, googleSearchPerPrompt, runSteps, type Entry, type Seat, type Step } from '../engine'
import { BUILTIN_SEARCH_PRICES, parseCatalog, searchBilledPerPrompt, searchPriceOf, withBuiltins } from '../catalog'
import { searchSupport } from '../app/selectors'
import { buildAnthropicChatRequest, createAnthropicProvider } from './anthropic'
import { buildGoogleChatRequest, createGoogleProvider } from './google'
import { providerMeta, OPENAI_COMPATIBLE } from './index'
import { buildOpenAIChatRequest, createOpenAIProvider } from './openai'
import { buildCompatibleChatRequest, createOpenAICompatibleProvider } from './openaiCompatible'
import { buildOpenRouterChatRequest, createOpenRouterProvider } from './openrouter'
import { fakeFetch, sse } from './testUtil'
import { inlineCitations } from './http'

// Web 検索：接続先ごとの要求の組み立て、出典の取り出し、検索の回数、料金の計上、対応していない席の扱い。

const ask = { model: 'm', messages: [{ role: 'user' as const, content: '今日のニュースは？' }], maxTokens: 100 }
const events = (items: string[]): Response => sse(items.map((item) => `data: ${item}`))
const body = (spec: { body?: unknown }): Record<string, unknown> => spec.body as Record<string, unknown>

describe('Web 検索：要求への指定（宛先は、いままでと同じ）', () => {
  it('検索を頼まないときは、要求は変わらない（tools を足さない）', () => {
    for (const spec of [buildOpenAIChatRequest(ask), buildAnthropicChatRequest(ask), buildGoogleChatRequest(ask), buildOpenRouterChatRequest(ask)]) {
      expect(body(spec)).not.toHaveProperty('tools')
    }
  })

  it('接続先ごとの決まった指定を、同じ宛先への要求に足す', () => {
    const on = { ...ask, webSearch: true }
    const openai = buildOpenAIChatRequest(on)
    expect(openai.url).toBe('https://api.openai.com/v1/responses')
    expect(body(openai).tools).toEqual([{ type: 'web_search' }])
    const anthropic = buildAnthropicChatRequest(on)
    expect(anthropic.url).toBe('https://api.anthropic.com/v1/messages')
    expect(body(anthropic).tools).toEqual([{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }])
    // 追加のヘッダーは要らない（認証のヘッダーも、いままでどおり付けない）
    expect(Object.keys(anthropic.headers).sort()).toEqual(['Content-Type', 'anthropic-version'])
    const google = buildGoogleChatRequest(on)
    expect(google.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/m:streamGenerateContent?alt=sse')
    expect(body(google).tools).toEqual([{ google_search: {} }])
    const openrouter = buildOpenRouterChatRequest(on)
    expect(openrouter.url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(body(openrouter).tools).toEqual([{ type: 'openrouter:web_search' }])
    const deepseek = buildCompatibleChatRequest(OPENAI_COMPATIBLE.find((d) => d.id === 'deepseek')!, on)
    expect(deepseek.url).toBe('https://api.deepseek.com/chat/completions')
    expect(body(deepseek).tools).toEqual([{ type: 'deepseek_web_search' }])
    // xAI は、この呼び出し方では検索を使えないので、頼まれても足さない
    expect(body(buildCompatibleChatRequest(OPENAI_COMPATIBLE.find((d) => d.id === 'xai')!, on))).not.toHaveProperty('tools')
  })
})

describe('Web 検索：出典と、検索の回数の取り出し', () => {
  it('OpenAI：注記（url_citation）から出典を、検索の呼び出しの数から回数を取る', async () => {
    const f = fakeFetch(() =>
      events([
        '{"type":"response.output_item.done","item":{"type":"web_search_call","status":"completed"}}',
        '{"type":"response.output_text.delta","delta":"今日は晴れです。"}',
        '{"type":"response.output_text.annotation.added","annotation":{"type":"url_citation","url":"https://weather.example.com/today","title":"今日の天気","start_index":0,"end_index":7}}',
        '{"type":"response.output_text.annotation.added","annotation":{"type":"url_citation","url":"https://weather.example.com/today","title":"今日の天気"}}',
        '{"type":"response.output_text.annotation.added","annotation":{"type":"file_citation","file_id":"f"}}',
        '{"type":"response.output_item.done","item":{"type":"message"}}',
        '{"type":"response.completed","response":{"usage":{"input_tokens":900,"output_tokens":20}}}',
      ]),
    )
    const result = await createOpenAIProvider(f.impl).streamChat({ ...ask, webSearch: true })
    expect(result).toMatchObject({ text: '今日は晴れです。', searchCount: 1, sources: [{ url: 'https://weather.example.com/today', title: '今日の天気' }] })
    // 出典は、本文で引用した場所の直後に、押せるリンクとして差し込む（ISSUES 149）
    expect(result.citedText).toBe('今日は晴れです [1](https://weather.example.com/today)。')
    // 検索を頼んでいないときは、回数を数えない
    expect((await createOpenAIProvider(fakeFetch(() => events(['{"type":"response.output_text.delta","delta":"x"}', '{"type":"response.completed","response":{}}'])).impl).streamChat(ask)).searchCount).toBeUndefined()

    // 本文に引用の印が無いとき（短い答えなど）は、検索で見たページを、出典として出す。検索の言葉も取る
    expect(buildOpenAIChatRequest({ ...ask, webSearch: true }).body).toMatchObject({ include: ['web_search_call.action.sources'] })
    expect((buildOpenAIChatRequest(ask).body as Record<string, unknown>).include).toBeUndefined()
    const plain = fakeFetch(() =>
      events([
        '{"type":"response.output_item.done","item":{"type":"web_search_call","status":"completed","action":{"type":"search","query":"rust latest stable","sources":[{"type":"url","url":"https://blog.example.com/release"},{"type":"url","url":"https://blog.example.com/release"},{"type":"url","url":"https://docs.example.com/"}]}}}',
        '{"type":"response.output_text.delta","delta":"1.100.0"}',
        '{"type":"response.completed","response":{"usage":{"input_tokens":900,"output_tokens":20}}}',
      ]),
    )
    expect(await createOpenAIProvider(plain.impl).streamChat({ ...ask, webSearch: true })).toMatchObject({
      text: '1.100.0',
      searchCount: 1,
      sources: [{ url: 'https://blog.example.com/release' }, { url: 'https://docs.example.com/' }],
      searchQueries: ['rust latest stable'],
    })
  })

  it('Anthropic：引用した出典を先に、無ければ検索で見つけたページを出す。回数は使用量から。検索のブロックは本文に入れない', async () => {
    const stream = (withCitation: boolean): Response =>
      events([
        '{"type":"message_start","message":{"usage":{"input_tokens":10}}}',
        '{"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","name":"web_search","input":{}}}',
        '{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"x\\"}"}}',
        '{"type":"content_block_start","index":2,"content_block":{"type":"web_search_tool_result","content":[{"type":"web_search_result","title":"見つけたページ","url":"https://found.example.com/a"},{"type":"web_search_result","title":"もう1つ","url":"https://found.example.com/b"}]}}',
        '{"type":"content_block_delta","index":3,"delta":{"type":"text_delta","text":"答えです。"}}',
        ...(withCitation ? ['{"type":"content_block_delta","index":3,"delta":{"type":"citations_delta","citation":{"type":"web_search_result_location","url":"https://found.example.com/b","title":"もう1つ","cited_text":"..."}}}'] : []),
        '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7,"server_tool_use":{"web_search_requests":2}}}',
      ])
    const cited = await createAnthropicProvider(fakeFetch(() => stream(true)).impl).streamChat({ ...ask, webSearch: true })
    expect(cited).toMatchObject({ text: '答えです。', searchCount: 2, sources: [{ url: 'https://found.example.com/b', title: 'もう1つ' }], truncated: false })
    const uncited = await createAnthropicProvider(fakeFetch(() => stream(false)).impl).streamChat({ ...ask, webSearch: true })
    expect(uncited.sources?.map((s) => s.url)).toEqual(['https://found.example.com/a', 'https://found.example.com/b'])
  })

  it('Anthropic：検索に失敗したとき（結果が配列でない）や、長い検索の途中で止まったときも、落ちない', async () => {
    const f = fakeFetch(() =>
      events([
        '{"type":"content_block_start","index":2,"content_block":{"type":"web_search_tool_result","content":{"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}}}',
        '{"type":"content_block_delta","index":3,"delta":{"type":"text_delta","text":"途中まで"}}',
        '{"type":"message_delta","delta":{"stop_reason":"pause_turn"},"usage":{"output_tokens":3}}',
      ]),
    )
    const result = await createAnthropicProvider(f.impl).streamChat({ ...ask, webSearch: true })
    expect(result).toMatchObject({ text: '途中まで', truncated: true })
    expect(result.sources).toBeUndefined()
  })

  it('Google：チャンクごとに届く出典を順に足す。検索に使った言葉の数を、回数として数える', async () => {
    const f = fakeFetch(() =>
      events([
        '{"candidates":[{"content":{"parts":[{"text":"スペインが"}]},"groundingMetadata":{"webSearchQueries":["euro 2024 winner"],"groundingChunks":[{"web":{"uri":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA","title":"uefa.com"}}]}}]}',
        '{"candidates":[{"content":{"parts":[{"text":"優勝しました。"}]},"finishReason":"STOP","groundingMetadata":{"webSearchQueries":["euro 2024 winner","who won euro 2024"],"groundingChunks":[{"web":{"uri":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/BBB","title":"aljazeera.com"}}]}}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":6}}',
      ]),
    )
    const result = await createGoogleProvider(f.impl).streamChat({ ...ask, webSearch: true })
    expect(result).toMatchObject({
      text: 'スペインが優勝しました。',
      searchCount: 2,
      searchQueries: ['euro 2024 winner', 'who won euro 2024'],
      sources: [
        { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', title: 'uefa.com' },
        { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/BBB', title: 'aljazeera.com' },
      ],
    })
  })

  it('Google：「検索の候補」の表示（HTML と CSS）を、そのまま受け取る。検索しなかった返事には、付かない', async () => {
    const html = '<style>.chip{color:red}</style><a class="chip" href="https://www.google.com/search?q=x">x</a>'
    const grounded = fakeFetch(() =>
      events([
        JSON.stringify({ candidates: [{ content: { parts: [{ text: '答え' }] }, finishReason: 'STOP', groundingMetadata: { webSearchQueries: ['x'], searchEntryPoint: { renderedContent: html } } }] }),
      ]),
    )
    expect((await createGoogleProvider(grounded.impl).streamChat({ ...ask, webSearch: true })).searchSuggestions).toBe(html)
    const plain = fakeFetch(() => events(['{"candidates":[{"content":{"parts":[{"text":"答え"}]},"finishReason":"STOP"}]}']))
    expect((await createGoogleProvider(plain.impl).streamChat({ ...ask, webSearch: true })).searchSuggestions).toBeUndefined()
    // 長すぎるものは、受け取らない
    const huge = fakeFetch(() => events([JSON.stringify({ candidates: [{ content: { parts: [{ text: '答え' }] }, finishReason: 'STOP', groundingMetadata: { searchEntryPoint: { renderedContent: 'x'.repeat(200_001) } } }] })]))
    expect((await createGoogleProvider(huge.impl).streamChat({ ...ask, webSearch: true })).searchSuggestions).toBeUndefined()
  })

  it('Google：料金の数え方は、モデルの世代で違う（Gemini 2.5 以前は、検索を使った呼び出し1回ごと。Gemini 3 以降は、検索の言葉1つごと）', async () => {
    const reply = (): Response =>
      events(['{"candidates":[{"content":{"parts":[{"text":"答え"}]},"finishReason":"STOP","groundingMetadata":{"webSearchQueries":["a","b","c"]}}]}'])
    const count = async (model: string): Promise<number | undefined> => (await createGoogleProvider(fakeFetch(reply).impl).streamChat({ ...ask, model, webSearch: true })).searchCount
    expect(await count('gemini-2.5-pro')).toBe(1)
    expect(await count('gemini-2.0-flash')).toBe(1)
    expect(await count('gemini-3.1-pro-preview')).toBe(3)
    expect(await count('gemini-4-carbon')).toBe(3)
    // 検索しなかったときは、古い世代でも 0 回
    const none = fakeFetch(() => events(['{"candidates":[{"content":{"parts":[{"text":"答え"}]},"finishReason":"STOP"}]}']))
    expect((await createGoogleProvider(none.impl).streamChat({ ...ask, model: 'gemini-2.5-flash', webSearch: true })).searchCount).toBe(0)
    expect(googleSearchPerPrompt('gemini-2.5-flash-lite')).toBe(true)
    expect(googleSearchPerPrompt('models/gemini-1.5-pro')).toBe(true)
    expect(googleSearchPerPrompt('gemini-3-flash-preview')).toBe(false)
    expect(googleSearchPerPrompt('gemini-25-ultra')).toBe(false)
  })

  it('OpenRouter と DeepSeek：注記の出典（途中のチャンクでも、最後のチャンクでも）と、使用量の中の検索の回数を取る', async () => {
    const openrouter = fakeFetch(() =>
      events([
        '{"choices":[{"delta":{"content":"答え","annotations":[{"type":"url_citation","url_citation":{"url":"https://a.example.com/1","title":"A"}}]}}]}',
        '{"choices":[{"delta":{},"finish_reason":"stop","message":{"annotations":[{"type":"url_citation","url_citation":{"url":"https://b.example.com/2","title":"B"}}]}}]}',
        '{"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":5,"cost":0.0081,"server_tool_use_details":{"web_search_requests":1}}}',
        '[DONE]',
      ]),
    )
    expect(await createOpenRouterProvider(openrouter.impl).streamChat({ ...ask, webSearch: true })).toMatchObject({
      text: '答え',
      costUsd: 0.0081,
      searchCount: 1,
      sources: [
        { url: 'https://a.example.com/1', title: 'A' },
        { url: 'https://b.example.com/2', title: 'B' },
      ],
    })
    const deepseek = fakeFetch(() =>
      events([
        '{"choices":[{"delta":{"content":"答え"},"server_tool_event":{"type":"call_started"}}]}',
        '{"choices":[{"delta":{"annotations":[{"type":"url_citation","url_citation":{"url":"https://c.example.com/3","title":"C"}}],"server_tool_calls":[]},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":5,"server_tool_use":{"web_search_requests":1,"tool_search":3}}}',
        '[DONE]',
      ]),
    )
    const def = OPENAI_COMPATIBLE.find((d) => d.id === 'deepseek')!
    // 料金がかかるのは、検索の言葉ごと（tool_search）
    expect(await createOpenAICompatibleProvider(def, deepseek.impl).streamChat({ ...ask, webSearch: true })).toMatchObject({ text: '答え', searchCount: 3, sources: [{ url: 'https://c.example.com/3', title: 'C' }] })
  })

  it('出典は、https の宛先だけを残す（ほかの形の宛先は、出典として出さない）', async () => {
    const f = fakeFetch(() =>
      events([
        '{"choices":[{"delta":{"content":"x","annotations":[{"type":"url_citation","url_citation":{"url":"javascript:alert(1)","title":"悪い"}},{"type":"url_citation","url_citation":{"url":"http://plain.example.com","title":"平文"}},{"type":"url_citation","url_citation":{"url":"https://ok.example.com","title":"  よい  "}}]}}]}',
        '[DONE]',
      ]),
    )
    expect((await createOpenRouterProvider(f.impl).streamChat({ ...ask, webSearch: true })).sources).toEqual([{ url: 'https://ok.example.com', title: 'よい' }])
  })
})

describe('Web 検索：席ごとのオン・オフと、対応していない席', () => {
  const none = {}
  it('接続先とモデルが対応しているときだけ使える', () => {
    expect(searchSupport({ providerId: 'openai', modelId: 'gpt-x' }, none)).toEqual({ ok: true })
    expect(searchSupport({ providerId: 'openrouter', modelId: 'x-ai/grok-9' }, none)).toEqual({ ok: true })
    // xAI は、いまの呼び出し方（Chat Completions）では検索を使えない
    expect(searchSupport({ providerId: 'xai', modelId: 'grok-9' }, none)).toEqual({ ok: false, reason: 'provider' })
    // DeepSeek は、案内されているモデルだけ
    expect(searchSupport({ providerId: 'deepseek', modelId: 'deepseek-flash' }, none)).toEqual({ ok: true })
    expect(searchSupport({ providerId: 'deepseek', modelId: 'deepseek-v4-pro' }, none)).toEqual({ ok: false, reason: 'model' })
    // 一覧に「対応していない」と出ているモデル
    const models = { anthropic: { status: 'ready' as const, list: [{ id: 'old', name: 'Old', supportsWebSearch: false }, { id: 'new', name: 'New', supportsWebSearch: true }] } }
    expect(searchSupport({ providerId: 'anthropic', modelId: 'old' }, models)).toEqual({ ok: false, reason: 'model' })
    expect(searchSupport({ providerId: 'anthropic', modelId: 'new' }, models)).toEqual({ ok: true })
    expect(providerMeta('openrouter')?.webSearch?.costIncluded).toBe(true)
  })
})

describe('Web 検索：エンジンでの扱い（頼むかどうか、料金、予算）', () => {
  const seat: Seat = { id: 's1', name: '調査係', providerId: 'mock', modelId: 'mock/model', webSearch: true }
  const step: Step = { id: 'answer', seatIds: ['s1'], order: 'sequential', context: { type: 'transcript', view: 'all' }, kind: 'message' }
  const user: Entry = { id: 'u', runId: 'r', seatId: null, speakerName: 'ユーザー', kind: 'message', status: 'done', content: '調べて', createdAt: 0 }
  const info = { id: 'mock/model', name: 'M', promptPrice: 1e-6, completionPrice: 1e-6 }
  const searching = (searchCount: number | undefined, costUsd?: number) =>
    createMockProvider({ respond: () => ({ text: '調べました', costUsd, sources: [{ url: 'https://example.com/a', title: 'A' }], ...(searchCount !== undefined ? { searchCount } : {}) }) })
  const run = (provider: ReturnType<typeof searching>, over: Partial<Parameters<typeof runSteps>[1]> = {}, theSeat = seat, theStep = step) =>
    runSteps([theStep], { runId: 'r', seats: [theSeat], transcript: [user], resolveProvider: () => provider, budgetUsd: 1, modelInfo: () => info, canSearch: () => true, searchPrice: () => 0.01, ...over })

  it('席の「Web 検索」がオンで、対応しているときだけ、検索を頼む', async () => {
    const provider = searching(1, 0.001)
    await run(provider)
    expect(provider.requests[0].webSearch).toBe(true)
    await run(provider, {}, { ...seat, webSearch: false })
    expect(provider.requests[1].webSearch).toBeUndefined()
    await run(provider, { canSearch: () => false })
    expect(provider.requests[2].webSearch).toBeUndefined()
    // JSON の形を指定する呼び出し（計画・確認）では、頼まない
    await run(provider, {}, seat, { ...step, jsonSchema: { name: 'x', schema: {} } })
    expect(provider.requests[3].webSearch).toBeUndefined()
  })

  it('出典を発言に残し、検索の料金（回数×単価）を費用に足して、予算に効かせる', async () => {
    const result = await run(searching(3, 0.001))
    const reply = result.transcript.at(-1)!
    expect(reply).toMatchObject({ sources: [{ url: 'https://example.com/a', title: 'A' }], searchCount: 3, searchCostUsd: 0.03 })
    expect(reply.costUsd).toBeCloseTo(0.031)
    expect(result.spentUsd).toBeCloseTo(0.031)
    expect(reply.searchUnpriced).toBeUndefined()
  })

  it('検索の料金が応答の料金に含まれる接続先では、足さない', async () => {
    const result = await run(searching(2, 0.02), { searchPrice: () => 'included' })
    expect(result.transcript.at(-1)).toMatchObject({ costUsd: 0.02, searchCount: 2 })
    expect(result.transcript.at(-1)!.searchCostUsd).toBeUndefined()
  })

  it('単価か回数が分からなければ「不明」とし、費用には足さない', async () => {
    const noPrice = await run(searching(2, 0.001), { searchPrice: () => undefined })
    expect(noPrice.transcript.at(-1)).toMatchObject({ costUsd: 0.001, searchUnpriced: true })
    const noCount = await run(searching(undefined, 0.001))
    expect(noCount.transcript.at(-1)).toMatchObject({ costUsd: 0.001, searchUnpriced: true })
  })

  it('予算の事前の判定に、検索の料金の見込み（5回ぶん）を入れる', async () => {
    const provider = searching(1, 0.001)
    // 単価 0.01 × 5回 = 0.05 が、残りの予算 0.04 に収まらないので、始めない
    const blocked = await run(provider, { budgetUsd: 0.04 })
    expect(blocked.outcome).toBe('budget_exceeded')
    expect(provider.requests).toHaveLength(0)
    // 検索を頼まない席なら、同じ予算で始められる
    const allowed = await run(provider, { budgetUsd: 0.04 }, { ...seat, webSearch: false })
    expect(allowed.outcome).toBe('completed')
  })
})

describe('Web 検索：料金の表と、テンプレートの「調査係」', () => {
  const base = { format: 2, revision: 1, updatedAt: '2026-11-17', templates: [] }

  it('検索の単価は、カタログに書いてあればそれを、無ければアプリに入れてある値を使う。どちらにも無ければ不明', () => {
    const plain = parseCatalog(base)
    expect(searchPriceOf(plain, 'openai')).toBe(BUILTIN_SEARCH_PRICES.openai)
    expect(searchPriceOf(plain, 'xai')).toBeUndefined()
    const priced = parseCatalog({ ...base, searchPrices: { openai: 0.02, xai: 0.005 } })
    expect(searchPriceOf(priced, 'openai')).toBe(0.02)
    expect(searchPriceOf(priced, 'xai')).toBe(0.005)
    expect(searchPriceOf(priced, 'anthropic')).toBe(BUILTIN_SEARCH_PRICES.anthropic)
    // Google は、モデルの世代で単価が違う（Gemini 2.5 以前は、検索を使った呼び出し1回ごとの単価）
    expect(searchPriceOf(plain, 'google', 'gemini-3.1-pro-preview')).toBe(0.014)
    expect(searchPriceOf(plain, 'google', 'gemini-2.5-pro')).toBe(0.035)
    expect(searchPriceOf(plain, 'google')).toBe(0.014)
    expect(searchBilledPerPrompt('google', 'gemini-2.5-pro')).toBe(true)
    expect(searchBilledPerPrompt('openrouter', 'google/gemini-2.5-pro')).toBe(false)
    expect(searchPriceOf(parseCatalog({ ...base, searchPrices: { 'google.perPrompt': 0.04 } }), 'google', 'gemini-2.5-pro')).toBe(0.04)
    expect(() => parseCatalog({ ...base, searchPrices: { openai: -1 } })).toThrow('bad search price')
    expect(() => parseCatalog({ ...base, searchPrices: { openai: 'free' } })).toThrow('bad search price')
  })

  it('テンプレートの「調査係」の席は、Web 検索がオンになる（カタログで決めてあれば、そちらが先）', () => {
    const c = withBuiltins(
      parseCatalog({
        ...base,
        templates: [
          { id: 't', label: 'T', description: '', mode: 'manager', seats: [{ name: 'マネージャー', role: '' }, { name: '調査係', role: '調べる' }, { name: '執筆係', role: '書く', webSearch: true }] },
        ],
      }),
    )
    expect(c.templates[0].seats.map((s) => s.webSearch)).toEqual([undefined, true, true])
  })
})

describe('OpenAI の出典を、本文の中のリンクにする', () => {
  const a = 'https://a.example.com/x?utm_source=openai'
  const b = 'https://b.example.com/'
  it('引用した場所の直後に、一覧と同じ番号で差し込む。同じ場所の同じ出典は1つだけ', () => {
    const text = '晴れ。雨は無い。'
    expect(inlineCitations(text, [{ url: a, start_index: 0, end_index: 2 }, { url: b, start_index: 3, end_index: 7 }, { url: a, start_index: 3, end_index: 7 }, { url: b, start_index: 3, end_index: 7 }])).toBe(
      `晴れ [1](${a})。雨は無い [2](${b}) [1](${a})。`,
    )
  })
  it('もうリンクになっている引用・場所の分からない引用・https でない出典には、足さない', () => {
    const linked = `答え（[a.example.com](${a})）`
    expect(inlineCitations(linked, [{ url: a, start_index: 3, end_index: linked.length - 1 }])).toBeUndefined()
    expect(inlineCitations('答え', [{ url: a }])).toBeUndefined()
    expect(inlineCitations('答え', [{ url: 'http://x.example.com', start_index: 0, end_index: 2 }])).toBeUndefined()
    expect(inlineCitations('答え', [{ url: a, start_index: 0, end_index: 99 }])).toBeUndefined()
  })
  it('文字の数は、絵文字も1文字として数える', () => {
    expect(inlineCitations('😀晴れ。', [{ url: b, start_index: 1, end_index: 3 }])).toBe(`😀晴れ [1](${b})。`)
  })
})
