import { describe, expect, it } from 'vitest'
import { agentKindOf, agentModelOf, agentModelProblem, agentVendor, createAgentParser, createFakeAgentRunner, vendorOfModelName, vendorOfSeat } from './agents'
import { deepseekCostUsd, deepseekOffPeak } from './offpeak'

const lines = (events: unknown[]): string[] => events.map((e) => JSON.stringify(e))

describe('0.5.0 のエージェント（OpenCode・Cursor CLI・DeepSeek Harness・Grok Build）', () => {
  it('席のモデルID「種類:モデル」から、種類とモデルを読む', () => {
    const seat = { providerId: 'agent', modelId: 'opencode:openai/gpt-5.5' }
    expect(agentKindOf(seat)).toBe('opencode')
    expect(agentModelOf(seat)).toBe('openai/gpt-5.5')
    expect(agentModelOf({ providerId: 'agent', modelId: 'claude' })).toBeUndefined()
    expect(agentKindOf({ providerId: 'agent', modelId: 'nobody:x' })).toBeUndefined()
    expect(agentModelOf({ providerId: 'openai', modelId: 'gpt:x' })).toBeUndefined()
  })

  it('別の会社のレビューの「会社」は、OpenCode・Cursor では、使うモデルの会社', () => {
    expect(vendorOfSeat({ providerId: 'agent', modelId: 'opencode:openai/gpt-5.5' })).toBe('openai')
    expect(vendorOfSeat({ providerId: 'agent', modelId: 'opencode:deepseek/deepseek-v4-pro' })).toBe('deepseek')
    expect(vendorOfSeat({ providerId: 'agent', modelId: 'cursor:sonnet-5' })).toBe('anthropic')
    expect(vendorOfSeat({ providerId: 'agent', modelId: 'cursor:gpt-5.5' })).toBe('openai')
    // モデルが分からないときは、ツールの会社
    expect(vendorOfSeat({ providerId: 'agent', modelId: 'cursor' })).toBe('cursor')
    expect(vendorOfSeat({ providerId: 'agent', modelId: 'cursor:auto' })).toBe('cursor')
    expect(vendorOfSeat({ providerId: 'agent', modelId: 'opencode' })).toBe('opencode')
    expect(agentVendor('grok')).toBe('xai')
    expect(agentVendor('deepseek', 'whatever')).toBe('deepseek')
    expect(vendorOfModelName('openrouter/meta-llama/llama-5')).toBe('meta')
  })

  it('OpenCode で Claude のモデルは選べない（Cursor の契約の Claude は選べる）', () => {
    expect(agentModelProblem('opencode', 'anthropic/claude-sonnet-5')).toBe('forbidden')
    expect(agentModelProblem('opencode', 'openrouter/anthropic/claude-opus-5')).toBe('forbidden')
    expect(agentModelProblem('opencode', 'openai/gpt-5.5')).toBeUndefined()
    expect(agentModelProblem('cursor', 'claude-sonnet-5')).toBeUndefined()
    expect(agentModelProblem('opencode', 'a b')).toBe('bad')
    expect(agentModelProblem('opencode', undefined)).toBeUndefined()
  })

  it('OpenCode の出力：発言・道具・費用（キーなら費用、ChatGPT のログインなら契約の枠）', () => {
    const p = createAgentParser('opencode')
    const events = lines([
      { type: 'tool_use', sessionID: 'ses_1', part: { type: 'tool', tool: 'write', state: { status: 'completed', input: { filePath: 'src/a.ts' } } } },
      { type: 'text', sessionID: 'ses_1', part: { type: 'text', text: 'できました' } },
      { type: 'step_finish', sessionID: 'ses_1', part: { cost: 0.012, tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 300, write: 0 } } } },
    ]).flatMap((l) => p.push(l))
    expect(events).toContainEqual({ type: 'file', path: 'src/a.ts' })
    const s = p.summary()
    expect(s.sessionId).toBe('ses_1')
    expect(s.text).toBe('できました')
    expect(s.costUsd).toBeCloseTo(0.012)
    expect(s.subscription).toBe(false)
    expect(p.tokens()?.models[0]).toMatchObject({ inputTokens: 1000, cachedInputTokens: 300, outputTokens: 250, reasoningTokens: 50 })
    const sub = createAgentParser('opencode')
    sub.push(JSON.stringify({ type: 'step_finish', part: { cost: 0, tokens: { input: 10, output: 5 } } }))
    expect(sub.summary().subscription).toBe(true)
    const failed = createAgentParser('opencode')
    failed.push(JSON.stringify({ type: 'error', error: { name: 'ProviderAuthError', data: { message: 'not logged in' } } }))
    expect(failed.summary()).toMatchObject({ ok: false, error: 'not logged in' })
  })

  it('Cursor CLI の出力：いつも契約の枠。断られた操作を数える', () => {
    const p = createAgentParser('cursor')
    for (const l of lines([
      { type: 'system', subtype: 'init', session_id: 'c1', model: 'gpt-5.5', apiKeySource: 'login' },
      { type: 'tool_call', subtype: 'started', tool_call: { shellToolCall: { args: { command: 'npm test' } } } },
      { type: 'tool_call', subtype: 'completed', tool_call: { shellToolCall: { args: { command: 'curl x' }, result: { rejected: { reason: 'denied' } } } } },
      { type: 'tool_call', subtype: 'started', tool_call: { editToolCall: { args: { path: 'src/b.ts' } } } },
      { type: 'assistant', message: { content: [{ type: 'text', text: '途中' }] } },
      { type: 'result', subtype: 'success', is_error: false, result: '終わりました', session_id: 'c1' },
    ]))
      p.push(l)
    const s = p.summary()
    expect(s).toMatchObject({ sessionId: 'c1', ok: true, text: '終わりました', subscription: true })
    expect(s.costUsd).toBeUndefined()
    expect(s.denied[0]).toContain('curl x')
  })

  it('DeepSeek Harness：トークン数から、DeepSeek の単価で費用を出す（夜間は半額）', () => {
    const p = createAgentParser('deepseek')
    // dsh --json の公式の形：モデルの名前は出ないので、既定（v4 の pro）の単価になる。モデルは、席で選んだものを使う
    p.push(JSON.stringify({ type: 'session', sessionId: 'session-1', cwd: '/w' }))
    p.push(JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 600_000, outputTokens: 400_000 } }))
    p.push(JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { inputTokens: 400_000, outputTokens: 600_000, cacheReadTokens: 0 } }))
    p.push(JSON.stringify({ type: 'final', sessionId: 'session-1', reason: { kind: 'completed' }, text: 'ok' }))
    const s = p.summary()
    expect(s.ok).toBe(true)
    expect(s.text).toBe('ok')
    expect(s.sessionId).toBe('session-1')
    // 混む時間なら 1.32＋3.96、夜間なら半額（2 step ぶんを足す）
    expect([5.28, 2.64].some((v) => Math.abs((s.costUsd ?? 0) - v) < 1e-9)).toBe(true)
  })

  it('夜間の割引の時間：平日の UTC 01〜04・06〜10 時だけが、混む時間', () => {
    const at = (iso: string): boolean => deepseekOffPeak(new Date(iso))
    expect(at('2026-11-18T02:00:00Z')).toBe(false) // 水曜 02 時
    expect(at('2026-11-18T05:30:00Z')).toBe(true)
    expect(at('2026-11-18T09:59:00Z')).toBe(false)
    expect(at('2026-11-18T10:00:00Z')).toBe(true)
    expect(at('2026-11-21T02:00:00Z')).toBe(true) // 土曜
    const used = { input: 1_000_000, cached: 1_000_000, output: 1_000_000 }
    expect(deepseekCostUsd('deepseek-v4-pro', used, new Date('2026-11-18T02:00:00Z'))).toBeCloseTo(1.32 + 0.044 + 3.96)
    expect(deepseekCostUsd('deepseek/deepseek-flash', used, new Date('2026-11-18T12:00:00Z'))).toBeCloseTo((0.3 + 0.006 + 1.2) / 2)
  })

  it('Grok Build：init の apiKeySource で、契約の枠か API キーかを見分ける', () => {
    const oauth = createAgentParser('grok')
    oauth.push(JSON.stringify({ type: 'init', session_id: 'g1', apiKeySource: 'oauth' }))
    oauth.push(JSON.stringify({ type: 'message', role: 'assistant', content: 'やりました' }))
    expect(oauth.summary()).toMatchObject({ sessionId: 'g1', subscription: true, text: 'やりました' })
    const key = createAgentParser('grok')
    key.push(JSON.stringify({ type: 'init', apiKeySource: 'user' }))
    expect(key.summary().subscription).toBe(false)
  })

  it('0.6.26：Grok Build の公式の streaming-json（text の断片・thought・end）と json の1つの物を読む', () => {
    const p = createAgentParser('grok')
    p.push(JSON.stringify({ type: 'thought', data: '考え中' }))
    p.push(JSON.stringify({ type: 'text', data: 'こん' }))
    p.push(JSON.stringify({ type: 'text', data: 'にちは' }))
    p.push(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 's9', usage: { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20, reasoning_tokens: 5 } }))
    expect(p.summary()).toMatchObject({ text: 'こんにちは', sessionId: 's9', ok: true, usage: { promptTokens: 140, completionTokens: 25, cacheReadTokens: 40 } })
    expect(p.summary().costUsd).toBeUndefined()
    expect(p.tokens()?.models[0]).toMatchObject({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 25 })
    // 料金を知らせてきたら（API キーで動いた）、その額を数える。契約のログインと分かっていれば数えない
    const key = createAgentParser('grok')
    key.push(JSON.stringify({ text: '答え', stopReason: 'end_turn', total_cost_usd: 0.012 }))
    expect(key.summary()).toMatchObject({ text: '答え', subscription: false, costUsd: 0.012 })
    const oauth = createAgentParser('grok')
    oauth.push(JSON.stringify({ type: 'init', apiKeySource: 'oauth' }))
    oauth.push(JSON.stringify({ type: 'end', stopReason: 'end_turn', total_cost_usd: 0.5 }))
    expect(oauth.summary().subscription).toBe(true)
    expect(oauth.summary().costUsd).toBeUndefined()
    // 失敗の行
    const failed = createAgentParser('grok')
    failed.push(JSON.stringify({ type: 'error', message: 'not authenticated' }))
    expect(failed.summary()).toMatchObject({ ok: false, error: 'not authenticated' })
  })

  it('疑似エージェントは、新しい種類でも、本物と同じ形で出す（読み取れる）', async () => {
    const runner = createFakeAgentRunner()
    for (const agent of ['opencode', 'cursor', 'deepseek', 'grok'] as const) {
      const parser = createAgentParser(agent)
      const result = await runner.run({ runId: 'r', taskId: `t-${agent}`, agent, prompt: 'p', dependsOn: [], timeLimitSec: 60, maxTurns: 5 }, (l) => parser.push(l))
      expect(result.diff.files).toEqual([`t-${agent}.txt`])
      expect(parser.summary().text).toBe(`t-${agent} の作業を終えました。`)
      expect(parser.summary().sessionId).toBeTruthy()
    }
  })
})
