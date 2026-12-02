import { describe, expect, it } from 'vitest'
import type { FetchLike } from '../providers/http'
import { accessTo, authOf, keyedFetch, keyEnvName, keysFromEnv, redact } from './access'
import { probeModel } from './probe'

const KEY = 'sk-test-0123456789abcdef'

function recorder(respond: (url: string, init?: RequestInit) => Response): { base: FetchLike; calls: { url: string; headers: Headers; redirect?: string }[] } {
  const calls: { url: string; headers: Headers; redirect?: string }[] = []
  return {
    calls,
    base: async (url, init) => {
      calls.push({ url, headers: new Headers(init?.headers), redirect: init?.redirect })
      return respond(url, init)
    },
  }
}

describe('見張りから各社を呼ぶときの、通信の出口', () => {
  it('キーの渡し方は、接続先ごとに決まっている（Rust 側の中継と同じ）', () => {
    expect(authOf('openrouter')).toEqual({ header: 'authorization', prefix: 'Bearer ' })
    expect(authOf('openai')).toEqual({ header: 'authorization', prefix: 'Bearer ' })
    expect(authOf('anthropic')).toEqual({ header: 'x-api-key', prefix: '' })
    expect(authOf('google')).toEqual({ header: 'x-goog-api-key', prefix: '' })
    expect(authOf('deepseek')).toEqual({ header: 'authorization', prefix: 'Bearer ' })
    expect(authOf('evil')).toBeUndefined()
  })

  it('キーは、その接続先のドメインあての要求にだけ付ける。リダイレクトは追わない', async () => {
    const r = recorder(() => new Response('{}'))
    await keyedFetch('anthropic', KEY, { base: r.base })('https://api.anthropic.com/v1/models', { headers: { 'anthropic-version': '2026-10-21' } })
    expect(r.calls[0].headers.get('x-api-key')).toBe(KEY)
    expect(r.calls[0].headers.get('anthropic-version')).toBe('2026-10-21')
    expect(r.calls[0].redirect).toBe('error')
    for (const url of ['https://evil.example/v1/models', 'http://api.anthropic.com/v1/models', 'https://api.anthropic.com.evil.example/v1/models', 'https://api.openai.com/v1/models']) {
      await expect(keyedFetch('anthropic', KEY, { base: r.base })(url)).rejects.toThrow('endpoint_not_allowed')
    }
    await expect(keyedFetch('evil', KEY, { base: r.base })('https://evil.example/')).rejects.toThrow('endpoint_not_allowed')
    // 断った要求は、1つも外に出ていない
    expect(r.calls).toHaveLength(1)
  })

  it('呼び出し側が認証のヘッダーを付けてきたら断る', async () => {
    const r = recorder(() => new Response('{}'))
    await expect(keyedFetch('openai', KEY, { base: r.base })('https://api.openai.com/v1/models', { headers: { Authorization: 'Bearer other' } })).rejects.toThrow('header_not_allowed')
    expect(r.calls).toHaveLength(0)
  })

  it('エラーの文面や応答に、キーが混ざっていたら伏せ字にする', async () => {
    const echo = recorder(() => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }), { status: 401 }))
    const res = await keyedFetch('openai', KEY, { base: echo.base })('https://api.openai.com/v1/models')
    expect(await res.text()).not.toContain(KEY)
    const broken: FetchLike = async () => {
      throw new Error(`connect failed for key ${KEY}`)
    }
    await expect(keyedFetch('openai', KEY, { base: broken })('https://api.openai.com/v1/models')).rejects.toThrow('network: connect failed for key ***')
    expect(redact(`a ${KEY} b`, [KEY, 'short'])).toBe('a *** b')
  })

  it('キーを入れる環境変数の名前は、接続先から決まる', () => {
    expect(['openrouter', 'openai', 'anthropic', 'google', 'deepseek', 'xai'].map(keyEnvName)).toEqual([
      'OPENROUTER_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'DEEPSEEK_API_KEY',
      'XAI_API_KEY',
    ])
    expect(keysFromEnv({ OPENAI_API_KEY: ' k1 ', GOOGLE_API_KEY: 'k2', XAI_API_KEY: '' }, ['openai', 'google', 'xai', 'anthropic'])).toEqual({ openai: 'k1', google: 'k2' })
  })

  it('アプリと同じ実装で実際の要求を組み立てて呼び、応答に含まれる非推奨の警告を拾う', async () => {
    const sse = (items: string[]): Response =>
      new Response(items.map((item) => `data: ${item}\n\n`).join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream', Deprecation: 'true', Sunset: '2027-04-01' } })
    const r = recorder((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { response_format?: unknown }
      return body.response_format
        ? sse(['{"choices":[{"delta":{"content":"{\\"ok\\":true,\\"word\\":\\"pong\\"}"}}]}', '{"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":7}}', '[DONE]'])
        : sse(['{"choices":[{"delta":{"content":"pong"}}],"warnings":["max_tokens is deprecated, use max_completion_tokens"]}', '[DONE]'])
    })
    const access = accessTo('xai', KEY, r.base)!
    const result = await probeModel(access.provider, 'grok-9', { takeWarnings: access.takeWarnings })
    expect(result).toMatchObject({ verdict: 'ok', checks: { chat: 'ok', stream: 'ok', json: 'ok' } })
    expect(result.warnings).toEqual(['deprecation: true', 'sunset: 2027-04-01', 'warnings: ["max_tokens is deprecated, use max_completion_tokens"]'])
    // 実際に送ったのは、アプリが送るのと同じ宛先・同じ形
    expect(r.calls.map((c) => c.url)).toEqual(['https://api.x.ai/v1/chat/completions', 'https://api.x.ai/v1/chat/completions'])
    expect(r.calls[0].headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(access.takeWarnings()).toEqual([])
  })
})
