import { describe, expect, it } from 'vitest'
import { createCore } from '../app/core'
import type { CoreEvent } from '../app/protocol'
import { readSSE } from '../providers/sse'
import { bridgeFetch, bridgePlatform, createBridge, type Bridge, type Incoming, type Outgoing } from './bridge'
import { installPolyfills, polyfillParts } from './polyfills'

// サーバー版の橋渡し：エンジンと Rust のあいだは、JSON のやり取りだけ。ここでは、Rust の側を、小さな代用品で演じる。

/** Rust の窓口の代用品。頼まれた操作を記録して、決めた返事をする */
function fakeHost(handlers: Record<string, (args: Record<string, unknown>, stream: (data: unknown) => void) => unknown> = {}) {
  const sent: Outgoing[] = []
  const events: CoreEvent[] = []
  const blobs = new Map<string, unknown>()
  const conversations = new Map<string, unknown>()
  let settings: unknown
  let ready = false
  const defaults: typeof handlers = {
    storage_load: () => ({ conversations: [...conversations.values()], settings }),
    storage_save_conversation: (a) => void conversations.set((a.conversation as { id: string }).id, a.conversation),
    storage_delete_conversation: (a) => void conversations.delete(a.id as string),
    storage_save_settings: (a) => void (settings = a.settings),
    storage_load_blob: (a) => blobs.get(a.name as string) ?? null,
    storage_save_blob: (a) => void blobs.set(a.name as string, a.value),
    key_readiness: () => ({ locked: false, ready: { openai: true } }),
    agent_list: () => [],
    workspace_get: () => null,
  }
  const bridge: Bridge = createBridge((message) => {
    // 本番と同じく、JSON にできる値だけが通る
    const copy = JSON.parse(JSON.stringify(message)) as Outgoing
    sent.push(copy)
    if (copy.t === 'event') events.push(copy.event)
    if (copy.t === 'ready') ready = true
    if (copy.t === 'timer') setTimeout(() => deliver({ t: 'timer', id: copy.id }), copy.ms)
    if (copy.t === 'call') {
      const handler = handlers[copy.op] ?? defaults[copy.op]
      queueMicrotask(async () => {
        try {
          if (!handler) throw new Error('not_allowed')
          const value = await handler(copy.args as Record<string, unknown>, (data) => deliver({ t: 'stream', id: copy.id, data }))
          deliver({ t: 'result', id: copy.id, ok: true, value: value ?? null })
        } catch (err) {
          deliver({ t: 'result', id: copy.id, ok: false, error: String(err instanceof Error ? err.message : err) })
        }
      })
    }
  })
  const deliver = (message: Incoming): void => bridge.receive(JSON.parse(JSON.stringify(message)) as Incoming)
  return { bridge, sent, events, deliver, conversations, isReady: () => ready, calls: () => sent.filter((m): m is Extract<Outgoing, { t: 'call' }> => m.t === 'call') }
}

const until = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timeout: ${what}`)
}

describe('エンジンと Rust の橋渡し', () => {
  it('コアは、橋を通して、保存・キーの状態・カタログを頼み、イベントを出す', async () => {
    const host = fakeHost()
    const core = createCore(bridgePlatform(host.bridge), (event) => host.bridge.emit(event))
    host.bridge.onCommand((command) => core.handle(command))
    await core.init()
    host.bridge.ready()
    expect(host.isReady()).toBe(true)
    expect(host.calls().map((c) => c.op)).toEqual(expect.arrayContaining(['storage_load', 'key_readiness']))

    // 画面からのコマンドは、Rust を通って届く
    host.deliver({ t: 'command', command: { type: 'hello' } })
    await until(() => host.events.some((e) => e.type === 'snapshot'), 'snapshot')
    host.deliver({ t: 'command', command: { type: 'conversation_new', id: 'c1' } })
    await until(() => host.events.some((e) => e.type === 'conversation'), 'conversation')
    await until(() => host.conversations.has('c1'), 'saved')
    const snapshot = host.events.find((e) => e.type === 'snapshot')
    expect(snapshot?.type === 'snapshot' && snapshot.state.keys).toEqual({ locked: false, ready: { openai: true } })
    // キーを読む操作は、頼んでいない（頼める操作の中に、無い）
    expect(host.calls().some((c) => /key_(get|set|delete)/.test(c.op))).toBe(false)
  })

  it('頼みごとの失敗は、エラーとして返る。知らない操作は、Rust が断る', async () => {
    const host = fakeHost()
    await expect(host.bridge.call('shell', { command: 'rm -rf /' })).rejects.toThrow('not_allowed')
  })

  it('知らせ（キーや登録が変わった）と、タイマーが届く', async () => {
    const host = fakeHost()
    let keys = 0
    let agents = 0
    host.bridge.onNotify('keys', () => keys++)
    host.bridge.onNotify('agents', () => agents++)
    host.deliver({ t: 'notify', what: 'keys' })
    expect([keys, agents]).toEqual([1, 0])
    let fired = 0
    host.bridge.timers.setTimer(() => fired++, 5)
    const cancelled = host.bridge.timers.setTimer(() => fired++, 5)
    host.bridge.timers.clearTimer(cancelled)
    await until(() => fired === 1, 'timer')
    await new Promise((r) => setTimeout(r, 20))
    expect(fired).toBe(1)
    expect(host.sent.some((m) => m.t === 'timer_clear' && m.id === cancelled)).toBe(true)
  })
})

describe('中継への出口（fetch と同じ形）', () => {
  const relay = (events: unknown[], status = 200) =>
    fakeHost({
      relay_fetch: async (_args, stream) => {
        for (const event of events) {
          await new Promise((r) => setTimeout(r, 1))
          stream(event)
        }
        return status
      },
      relay_cancel: () => null,
    })

  it('要求を Rust に渡し、応答の断片を順に読める（SSE の読み取りと、つながる）', async () => {
    const host = relay([{ event: 'head', data: { status: 200 } }, { event: 'chunk', data: { text: 'data: {"a":1}\n\ndata: こん' } }, { event: 'chunk', data: { text: 'にちは\n\n' } }, { event: 'end' }])
    const res = await bridgeFetch(host.bridge, 'openai')('https://api.openai.com/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"x":1}' })
    expect(res.status).toBe(200)
    expect(res.ok).toBe(true)
    const lines: string[] = []
    await readSSE(res.body!, (data) => lines.push(data))
    expect(lines).toEqual(['{"a":1}', 'こんにちは'])
    const call = host.calls()[0]
    expect(call.op).toBe('relay_fetch')
    expect((call.args as { request: unknown }).request).toEqual({ provider: 'openai', method: 'POST', url: 'https://api.openai.com/v1/responses', headers: { 'content-type': 'application/json' }, body: '{"x":1}' })
    // キーや認証のヘッダーは、ここには無い（Rust 側が付ける）
    expect(JSON.stringify(call.args)).not.toMatch(/authorization|api[-_]key/i)
  })

  it('エラーの応答も、本文を読める', async () => {
    const host = relay([{ event: 'head', data: { status: 401 } }, { event: 'chunk', data: { text: '{"error":{"message":"bad key"}}' } }, { event: 'end' }], 401)
    const res = await bridgeFetch(host.bridge, 'openai')('https://api.openai.com/v1/models')
    expect(res.ok).toBe(false)
    expect(await res.json()).toEqual({ error: { message: 'bad key' } })
  })

  it('Rust が断ったら（宛先が許可リストに無い、など）、失敗として返る', async () => {
    const host = fakeHost({
      relay_fetch: () => {
        throw new Error('endpoint_not_allowed')
      },
    })
    await expect(bridgeFetch(host.bridge, 'openai')('https://evil.example/')).rejects.toThrow('endpoint_not_allowed')
  })

  it('停止したら、Rust 側の通信も切り、読み取りは中断で終わる', async () => {
    const host = fakeHost({
      relay_fetch: async (_args, stream) => {
        stream({ event: 'head', data: { status: 200 } })
        await new Promise((r) => setTimeout(r, 200))
        return 200
      },
      relay_cancel: () => null,
    })
    const ac = new AbortController()
    const res = await bridgeFetch(host.bridge, 'openai')('https://api.openai.com/v1/responses', { signal: ac.signal })
    const reading = res.text()
    ac.abort()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(host.calls().some((c) => c.op === 'relay_cancel')).toBe(true)
    // 始める前に止まっていれば、Rust には頼まない
    const before = host.calls().length
    await expect(bridgeFetch(host.bridge, 'openai')('https://api.openai.com/v1/responses', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(host.calls().length).toBe(before)
  })
})

describe('足りない道具の用意（QuickJS の中で使うもの）', () => {
  const { Decoder, Encoder, SimpleUrl, Controller, Exception } = polyfillParts

  it('UTF-8 の断片が、文字の途中で切れていても、正しくつながる', () => {
    const bytes = new Encoder().encode('こんにちは🙂 abc')
    expect(Array.from(bytes)).toEqual(Array.from(new TextEncoder().encode('こんにちは🙂 abc')))
    for (let cut = 1; cut < bytes.length; cut++) {
      const decoder = new Decoder()
      const text = decoder.decode(bytes.slice(0, cut), { stream: true }) + decoder.decode(bytes.slice(cut), { stream: true }) + decoder.decode()
      expect(text).toBe('こんにちは🙂 abc')
    }
    // 形の合わないバイトは、置き換えの文字になる（落ちない）
    expect(new Decoder().decode(new Uint8Array([0x61, 0xff, 0x62]))).toBe('a�b')
    expect(new Decoder().decode(new Uint8Array([0xe3, 0x81]))).toBe('�')
  })

  it('URL から、宛先のドメインを取り出せる', () => {
    const url = new SimpleUrl('https://API.example.com:8443/v1/models?x=1#top')
    expect([url.protocol, url.hostname, url.port, url.host, url.pathname, url.search, url.hash]).toEqual(['https:', 'api.example.com', '8443', 'api.example.com:8443', '/v1/models', '?x=1', '#top'])
    expect(new SimpleUrl('https://generativelanguage.googleapis.com/v1beta').host).toBe('generativelanguage.googleapis.com')
    expect(new SimpleUrl('https://user:pw@example.com/').host).toBe('example.com')
    expect(() => new SimpleUrl('not a url')).toThrow()
  })

  it('中断の合図は、聞いている相手に1回だけ届く', () => {
    const controller = new Controller()
    const seen: string[] = []
    const once = (): void => void seen.push('once')
    const removed = (): void => void seen.push('removed')
    controller.signal.addEventListener('abort', once, { once: true })
    controller.signal.addEventListener('abort', removed)
    controller.signal.removeEventListener('abort', removed)
    controller.abort()
    controller.abort()
    expect(seen).toEqual(['once'])
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toMatchObject({ name: 'AbortError' })
    expect(new Exception('x', 'AbortError').name).toBe('AbortError')
  })

  it('もとからある道具は、置き換えない。無いものだけを足す', () => {
    const target: Record<string, unknown> = { setTimeout: 'keep' }
    const timers: (() => void)[] = []
    installPolyfills({ setTimer: (fn) => timers.push(fn), clearTimer: () => undefined, random: (n) => 'ab'.repeat(n), log: () => undefined }, target)
    expect(target.setTimeout).toBe('keep')
    for (const name of ['clearTimeout', 'setInterval', 'AbortController', 'TextDecoder', 'TextEncoder', 'URL', 'crypto', 'console', 'structuredClone', 'queueMicrotask', 'DOMException']) {
      expect(target[name], name).toBeDefined()
    }
    const crypto = target.crypto as { randomUUID(): string; getRandomValues(a: Uint8Array): Uint8Array }
    expect(crypto.randomUUID()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(Array.from(crypto.getRandomValues(new Uint8Array(3)))).toEqual([0xab, 0xab, 0xab])
    // 繰り返しのタイマーは、止めるまで続く
    let ticks = 0
    const id = (target.setInterval as (fn: () => void, ms: number) => number)(() => ticks++, 10)
    timers.shift()?.()
    timers.shift()?.()
    ;(target.clearInterval as (id: number) => void)(id)
    timers.shift()?.()
    expect(ticks).toBe(2)
  })
})
