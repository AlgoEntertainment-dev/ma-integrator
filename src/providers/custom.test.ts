import { describe, expect, it } from 'vitest'
import { createProvider, KEY_PROVIDERS, PROVIDER_META, providerMeta, setCustomProviders } from '.'
import {
  catalogModels,
  fillHoles,
  mergeModels,
  presetHoles,
  PROVIDER_PRESETS,
  readCustomProviders,
  searchPresets,
  toCompatibleDef,
  type CustomProviderDef,
} from './custom'
import { parseCompatibleModels } from './openaiCompatible'

const def = (over: Partial<CustomProviderDef> & Pick<CustomProviderDef, 'id' | 'label' | 'baseUrl'>): CustomProviderDef => ({
  local: false,
  format: 'openai',
  auth: 'bearer',
  models: [],
  ...over,
})
const GROQ = def({ id: 'custom-groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', preset: 'groq' })
const OLLAMA = def({ id: 'custom-ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', local: true })
const sse = (lines: string[]): Response => new Response(lines.join('\n\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })

// 0.6.45：利用者が自分で足す接続先。0.6.46：世にある AI のサービスを名前で探せる・Anthropic と同じ形・同梱のモデルの一覧と単価
describe('自分で足す接続先', () => {
  it('世にある AI のサービスを、名前で探せる', () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(250)
    expect(searchPresets('groq')[0].id).toBe('groq')
    expect(searchPresets('OLLAMA').map((p) => p.id)).toContain('ollama')
    expect(searchPresets('azure')[0]).toMatchObject({ id: 'azure', auth: 'api-key', verified: true })
    // 何も入れないときは、確かめ済みのものだけ
    expect(searchPresets('').every((p) => p.verified)).toBe(true)
    expect(searchPresets('存在しないサービス')).toEqual([])
    expect(searchPresets('a').length).toBeLessThanOrEqual(40)
    expect(PROVIDER_PRESETS.some((p) => p.format === 'anthropic')).toBe(true)
    // 一覧の URL は https か、この PC の中だけ（穴 {NAME} は、足すときに埋める）
    for (const p of PROVIDER_PRESETS) expect(p.baseUrl).toMatch(/^(https:\/\/[^/:?#]+|http:\/\/(localhost|127\.0\.0\.1):\d+)(\/[\w./{}~-]*)?$/)
    // 専用の実装がある接続先は、入れない
    for (const id of ['openai', 'anthropic', 'openrouter', 'google', 'deepseek', 'xai']) expect(PROVIDER_PRESETS.some((p) => p.id === id)).toBe(false)
  })

  it('URL の穴（アカウントの ID・地域など）を埋める。使えない値は断る', () => {
    const azure = PROVIDER_PRESETS.find((p) => p.id === 'azure')!
    expect(presetHoles(azure.baseUrl)).toEqual(['RESOURCE'])
    expect(fillHoles(azure.baseUrl, { RESOURCE: 'my-res' })).toBe('https://my-res.openai.azure.com/openai/v1')
    for (const bad of ['', 'a/b', 'a b', 'evil.example/x', '..', 'a?b', 'a#b']) expect(fillHoles(azure.baseUrl, { RESOURCE: bad }), bad).toBeNull()
    expect(fillHoles('https://api.example.com/v1', {})).toBe('https://api.example.com/v1')
  })

  it('受け取った一覧の形を確かめる（ID の頭・URL の形・API の形）', () => {
    const list = readCustomProviders([
      { id: 'custom-groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', preset: 'groq', local: false },
      { id: 'custom-ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', local: true },
      { id: 'custom-mm', label: 'MiniMax', baseUrl: 'https://api.minimax.io/anthropic/v1', format: 'anthropic', auth: 'x-api-key', models: ['MiniMax-M2', 3] },
      { id: 'openai', label: 'x', baseUrl: 'https://evil.example/v1' },
      { id: 'custom-x', label: 'x', baseUrl: 'http://evil.example/v1' },
      { id: 'custom-y', label: 3, baseUrl: 'https://a.example' },
    ])
    expect(list.map((d) => d.id)).toEqual(['custom-groq', 'custom-ollama', 'custom-mm'])
    expect(list[0]).toMatchObject({ format: 'openai', auth: 'bearer', models: [] })
    expect(list[2]).toMatchObject({ format: 'anthropic', auth: 'x-api-key', models: ['MiniMax-M2'] })
    expect(readCustomProviders(null)).toEqual([])
  })

  it('同梱の「OpenAI 互換」と同じ実装で動く（決まった2つのパス・選んだキーの渡し方・JSON スキーマは使わない）', () => {
    const d = toCompatibleDef(GROQ)
    expect(d.endpoints).toEqual({ chat: '/chat/completions', models: '/models' })
    expect(d.auth).toBe('bearer')
    expect(d.jsonSchema).toBe(false)
    expect(d.pages.keys).toBe('https://console.groq.com/keys')
    expect(toCompatibleDef(def({ id: 'custom-az', label: 'Azure', baseUrl: 'https://r.openai.azure.com/openai/v1', auth: 'api-key' })).auth).toEqual({ header: 'api-key' })
  })

  it('足すと、接続先の一覧に入り（API キーの一覧には入れない）、外すと消える', () => {
    const before = PROVIDER_META.map((m) => m.id)
    const keysBefore = KEY_PROVIDERS.length
    expect(setCustomProviders([GROQ, OLLAMA])).toBe(true)
    const ids = PROVIDER_META.map((m) => m.id)
    // 同梱の API キーの接続先の後ろ、コーディングエージェントの前
    expect(ids.indexOf('custom-groq')).toBeLessThan(ids.indexOf('agent'))
    expect(ids.indexOf('custom-groq')).toBeGreaterThan(ids.indexOf('openrouter'))
    expect(providerMeta('custom-groq')).toMatchObject({ label: 'Groq', needsKey: true, host: 'api.groq.com', keyPageUrl: 'https://console.groq.com/keys' })
    expect(providerMeta('custom-ollama')).toMatchObject({ needsKey: false, keyForModels: false, host: 'localhost:11434' })
    expect(providerMeta('custom-groq')?.keyCheck?.url).toBe('https://api.groq.com/openai/v1/models')
    expect(createProvider('custom-groq', () => () => Promise.reject(new Error('x')))?.id).toBe('custom-groq')
    expect(KEY_PROVIDERS).toHaveLength(keysBefore)
    // 同じものなら、入れ替えない
    expect(setCustomProviders(readCustomProviders([GROQ, OLLAMA]))).toBe(false)
    expect(setCustomProviders([])).toBe(true)
    expect(PROVIDER_META.map((m) => m.id)).toEqual(before)
    expect(createProvider('custom-groq', () => () => Promise.reject(new Error('x')))).toBeUndefined()
  })

  it('この PC の中のものは、料金を 0 にする', async () => {
    setCustomProviders([OLLAMA])
    const provider = createProvider('custom-ollama', () => async () =>
      sse(['data: {"choices":[{"delta":{"content":"OK"}}]}', 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1}}', 'data: [DONE]', '']),
    )!
    const result = await provider.streamChat({ model: 'llama3', messages: [{ role: 'user', content: 'hi' }], onDelta: () => undefined } as never)
    expect(result.costUsd).toBe(0)
    setCustomProviders([])
  })

  it('モデルの一覧が配列だけの形でも読む（Mistral の文書の例）', () => {
    const d = toCompatibleDef(def({ id: 'custom-mistral', label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1' }))
    expect(parseCompatibleModels(d, [{ id: 'mistral-small' }]).map((m) => m.id)).toEqual(['mistral-small'])
    expect(parseCompatibleModels(d, { data: [{ id: 'a' }] }).map((m) => m.id)).toEqual(['a'])
  })

  it('同梱の一覧のモデルに、単価がある（100 万トークンあたりを、1 トークンあたりにする）', async () => {
    const models = await catalogModels('groq')
    expect(models.length).toBeGreaterThan(0)
    const priced = models.find((m) => m.promptPrice !== undefined)!
    expect(priced.promptPrice!).toBeLessThan(0.001)
    expect(priced.completionPrice).toBeDefined()
    expect(await catalogModels('no-such-service')).toEqual([])
    expect(await catalogModels(undefined)).toEqual([])
  })

  it('読めたモデルに同梱の単価を足す。読めないときは、手で入れた名前と同梱の一覧', () => {
    const fromCatalog = [{ id: 'a', name: 'A', promptPrice: 1e-6, completionPrice: 2e-6, contextLength: 1000 }]
    expect(mergeModels([{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }], fromCatalog, [])).toEqual([
      { id: 'a', name: 'A', promptPrice: 1e-6, completionPrice: 2e-6, contextLength: 1000 },
      { id: 'b', name: 'b' },
    ])
    expect(mergeModels([], fromCatalog, ['mine']).map((m) => m.id)).toEqual(['mine', 'a'])
    expect(mergeModels([], [], [])).toEqual([])
  })

  it('/models が無いサービスは、手で入れた名前で動く。キーの確かめでのエラー（401）は、隠さない', async () => {
    setCustomProviders([def({ id: 'custom-nolist', label: 'NoList', baseUrl: 'https://api.nolist.example/v1', models: ['m1'] })])
    const notFound = createProvider('custom-nolist', () => async () => new Response('{"error":"not found"}', { status: 404 }))!
    expect((await notFound.listModels()).map((m) => m.id)).toEqual(['m1'])
    const denied = createProvider('custom-nolist', () => async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }))!
    await expect(denied.listModels()).rejects.toThrow()
    setCustomProviders([])
  })

  it('Anthropic と同じ形：/messages に送り、Anthropic だけの機能は使わない', async () => {
    setCustomProviders([def({ id: 'custom-mm', label: 'MiniMax', baseUrl: 'https://api.minimax.io/anthropic/v1', format: 'anthropic', auth: 'x-api-key' })])
    const sent: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = []
    const provider = createProvider('custom-mm', () => async (url, init) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')), headers: (init?.headers ?? {}) as Record<string, string> })
      if (String(url).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'MiniMax-M2', display_name: 'MiniMax M2' }] }), { status: 200 })
      return sse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
        '',
      ])
    })!
    expect((await provider.listModels()).map((m) => m.name)).toEqual(['MiniMax M2'])
    expect(sent[0].url).toBe('https://api.minimax.io/anthropic/v1/models')
    const result = await provider.streamChat({
      model: 'MiniMax-M2',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      webSearch: true,
      jsonSchema: { name: 'x', schema: {} },
      onDelta: () => undefined,
    } as never)
    expect(result.text).toBe('OK')
    const chat = sent[1]
    expect(chat.url).toBe('https://api.minimax.io/anthropic/v1/messages')
    expect(chat.headers['anthropic-version']).toBe('2023-06-01')
    expect(chat.body.system).toBe('be brief')
    expect(chat.body.cache_control).toBeUndefined()
    expect(chat.body.output_config).toBeUndefined()
    expect(chat.body.tools).toBeUndefined()
    setCustomProviders([])
  })
})
