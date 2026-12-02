import { describe, expect, it } from 'vitest'
import { createAgentParser, MUSE_REGION_MESSAGE } from './agents'

// 0.6.49：Muse Code（muse 1.4.25 の exec --json）の、本物の行の形（試し用の相手 --provider echo で取ったものを、短くした）
const row = (sequence: number, payloadType: string, payload: Record<string, unknown>, stream = { kind: 'session', id: 'sess-1' }) =>
  JSON.stringify({ schema_version: 1, id: `id-${sequence}`, stream, sequence, recorded_at: 1, record_type: 'event', durability: 'durable', payload_type: payloadType, payload_schema_version: 1, payload })

const run = { kind: 'run', id: 'run-1' }

describe('Muse Code の出力を読む（0.6.49）', () => {
  it('答えの断片をつなぎ、最後の行で終わりを知る。トークン数も読む', () => {
    const parser = createAgentParser('muse')
    const events = [
      row(1, 'runtime.command.accepted', { kind: 'command_accepted', command_kind: 'turn.submit' }),
      row(2, 'run.lifecycle.started', { kind: 'run_started', run_stream: run, prompt: 'hello' }),
      row(3, 'task.lifecycle.started', { kind: 'task_lifecycle', event: { kind: 'started' } }),
      row(4, 'run.output.delta', { kind: 'run_output_delta', run_stream: run, text: 'こんに' }),
      row(5, 'run.output.delta', { kind: 'run_output_delta', run_stream: run, text: 'ちは' }),
      row(6, 'run.usage', { kind: 'run_usage', models: [{ model: 'muse-spark-1.3', input_tokens: 1000, cached_tokens: 400, output_tokens: 50, reasoning_tokens: 10, calls: 1 }] }, { kind: 'exec.usage', id: 'sess-1' }),
      row(7, 'run.terminal.completed', { kind: 'run_terminal', run_stream: run, terminal: 'completed', text: 'こんにちは', reason: null }),
    ].flatMap((line) => parser.push(line))
    expect(events).toEqual([
      { type: 'text', text: 'こんに', delta: true },
      { type: 'text', text: 'ちは', delta: true },
    ])
    const summary = parser.summary()
    expect(summary.text).toBe('こんにちは')
    expect(summary.ok).toBe(true)
    expect(summary.sessionId).toBe('sess-1')
    expect(summary.usage).toEqual({ promptTokens: 1000, completionTokens: 60 })
    expect(parser.tokens()?.models[0]).toMatchObject({ model: 'muse-spark-1.3', inputTokens: 600, cachedInputTokens: 400, outputTokens: 60 })
    expect(summary.costUsd).toBeGreaterThan(0)
  })

  it('失敗の終わり方は、理由をエラーにする。地域で断られたら、そう伝える', () => {
    const failed = createAgentParser('muse')
    failed.push(row(1, 'run.terminal.failed', { kind: 'run_terminal', terminal: 'failed', text: '', reason: { message: 'authentication required' } }))
    expect(failed.summary()).toMatchObject({ ok: false, error: 'authentication required' })

    const region = createAgentParser('muse')
    region.push(row(1, 'run.terminal.failed', { kind: 'run_terminal', terminal: 'failed', reason: 'Muse Code is not available in your region' }))
    expect(region.summary()).toMatchObject({ ok: false, error: MUSE_REGION_MESSAGE })
  })
})
