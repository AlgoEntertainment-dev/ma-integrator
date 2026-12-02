import { describe, expect, it } from 'vitest'
import { agentBilling, cliBilling, createCliSeatProvider, readCliOutcome, type CliSeatHost } from './cliSeat'

// 0.6.51：定額（契約のログイン）と従量（API キー）を取りちがえない。お金にかかわるので、決まりを1つずつ確かめる

describe('CLI の払い方（cliBilling）', () => {
  it('ログインの種類が分かるときは、そのとおり。API キーなら従量', () => {
    expect(cliBilling('claude', 'subscription')).toBe('plan')
    expect(cliBilling('claude', 'key')).toBe('key')
    expect(cliBilling('codex', 'key')).toBe('key')
    expect(cliBilling('cursor', 'subscription')).toBe('plan')
  })

  it('分からないときは unknown（定額と言い切らない）', () => {
    expect(cliBilling('claude', null)).toBe('unknown')
    expect(cliBilling('codex', 'unknown')).toBe('unknown')
    expect(cliBilling('grok', undefined)).toBe('unknown')
  })

  it('OpenCode は、キーがあると分かれば従量、ほかは unknown（モデルごとに、キーかログインかが変わるため）', () => {
    expect(cliBilling('opencode', 'key')).toBe('key')
    expect(cliBilling('opencode', 'subscription')).toBe('unknown')
    expect(cliBilling('opencode', null)).toBe('unknown')
  })

  it('ログインでだけ動かす CLI は定額（このアプリはキーを渡さず、キーの環境変数も外す）', () => {
    for (const kind of ['antigravity', 'copilot', 'kiro', 'gemini'] as const) expect(cliBilling(kind, null)).toBe('plan')
  })

  it('0.6.52：Grok Build・Muse Code は、ログインと読めても定額と言い切らない（キーと分かれば従量）', () => {
    for (const kind of ['grok', 'muse'] as const) {
      expect(cliBilling(kind, 'subscription')).toBe('unknown')
      expect(cliBilling(kind, null)).toBe('unknown')
      expect(cliBilling(kind, 'key')).toBe('key')
    }
  })
})

describe('作業者の払い方（agentBilling）', () => {
  it('このアプリが API キーを渡す設定なら、いつも従量', () => {
    expect(agentBilling('antigravity', true, null)).toBe('key')
    expect(agentBilling('opencode', true, 'subscription')).toBe('key')
    expect(agentBilling('claude', true, 'subscription')).toBe('key')
  })

  it('Gemini CLI・DeepSeek Harness の作業者は、API キーでだけ動く（前の版の Rust が keyBilled を返さなくても従量）', () => {
    expect(agentBilling('gemini', undefined, null)).toBe('key')
    expect(agentBilling('deepseek', false, 'subscription')).toBe('key')
  })

  it('キーを渡さないときは、CLI のログインの種類で決める', () => {
    expect(agentBilling('claude', false, 'subscription')).toBe('plan')
    expect(agentBilling('claude', false, 'key')).toBe('key')
    expect(agentBilling('codex', undefined, null)).toBe('unknown')
    expect(agentBilling('antigravity', false, null)).toBe('plan')
    expect(agentBilling('muse', false, null)).toBe('unknown')
    expect(agentBilling('grok', false, 'subscription')).toBe('unknown')
  })
})

describe('CLI の席の一覧に、払い方が付く', () => {
  it('API キーでログインした CLI は key、モデルごとの候補も同じ', async () => {
    const host: CliSeatHost = {
      chat: () => Promise.reject(new Error('unused')),
      stop: () => Promise.resolve(),
      status: () =>
        Promise.resolve([
          { kind: 'claude', loggedIn: true, method: 'key' },
          { kind: 'codex', loggedIn: true, method: 'subscription' },
          { kind: 'cursor', loggedIn: true, method: null },
        ]),
    }
    const list = await createCliSeatProvider({ host, newId: () => 'x' }).listModels()
    const of = (id: string) => list.find((m) => m.id === id)?.billing
    expect(of('claude')).toBe('key')
    expect(list.filter((m) => m.id.startsWith('claude:')).every((m) => m.billing === 'key')).toBe(true)
    expect(of('codex')).toBe('plan')
    expect(of('cursor')).toBe('unknown')
  })
})

describe('0.6.52：CLI の席の返事の料金', () => {
  const ok = (events: unknown[]) => ({ lines: events.map((e) => JSON.stringify(e)), exitCode: 0, timedOut: false, stopped: false, stderr: '' })
  const codex = ok([
    { type: 'thread.started', thread_id: 't' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'はい' } },
    { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } },
  ])

  it('料金を知らせない CLI は、定額と分かるときだけ 0。API キー・分からないときは「料金不明」', () => {
    expect(readCliOutcome('codex', codex, {}, 'plan')).toMatchObject({ costUsd: 0, subscription: true })
    for (const billing of ['key', 'unknown'] as const) {
      const r = readCliOutcome('codex', codex, {}, billing)
      expect(r.costUsd).toBeUndefined()
      expect(r.subscription).toBe(false)
    }
  })

  it('払い方を渡さなければ、分からない扱い（0 と言い切らない）', () => {
    expect(readCliOutcome('codex', codex).costUsd).toBeUndefined()
  })

  it('席の呼び出しは、一覧で知った払い方を使う（API キーでログインした Codex は 0 にならない）', async () => {
    const host: CliSeatHost = {
      chat: () => Promise.resolve(codex),
      stop: () => Promise.resolve(),
      status: () => Promise.resolve([{ kind: 'codex', loggedIn: true, method: 'key' }]),
    }
    const provider = createCliSeatProvider({ host, newId: () => 'x' })
    const r = await provider.streamChat({ model: 'codex', messages: [{ role: 'user', content: 'hi' }] })
    expect(r.costUsd).toBeUndefined()
    expect(r.subscription).toBe(false)
  })
})
