import { describe, expect, it } from 'vitest'
import type { Conversation, ModelsState, RunRecord } from '../app/types'
import type { AgentUsage, Entry } from '../engine'
import { claudeResumeIsCumulative, costOf, priceLookup, tokensOf } from './cost'

let counter = 0
const entry = (over: Partial<Entry>): Entry => ({ id: `e${++counter}`, runId: 'r1', seatId: 's1', speakerName: '席', kind: 'task', status: 'done', content: 'x', createdAt: counter, ...over })
const agent = (kind: string, usage: AgentUsage | undefined, over: Partial<Entry> = {}): Entry => entry({ providerId: 'agent', modelId: kind, ...(usage ? { agentUsage: usage } : {}), ...over })
const conv = (entries: Entry[]): Conversation => ({ id: 'c1', entries, runs: [] }) as unknown as Conversation
const run = { id: 'r1' } as RunRecord
const none = { agentModels: {}, agentVersions: {} }

describe('トークン数を、モデルごとにまとめる', () => {
  it('Claude Code：知らせたモデルごと（下請けのぶんも含む）。API のモデルの席は、席のモデルで数える', () => {
    const tokens = tokensOf(
      conv([
        entry({ seatId: null, kind: 'message' }),
        agent('claude', {
          scope: 'tree',
          costUsd: 0.5,
          sessionId: 's-1',
          models: [
            { model: 'claude-big', inputTokens: 1000, cachedInputTokens: 5000, cacheWriteTokens: 300, outputTokens: 200 },
            { model: 'claude-small', inputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
          ],
        }),
        entry({ kind: 'review', providerId: 'openai', modelId: 'gpt-x', usage: { promptTokens: 900, completionTokens: 40 }, costUsd: 0.01 }),
        entry({ kind: 'review', providerId: 'openai', modelId: 'gpt-x', usage: { promptTokens: 100, completionTokens: 10 }, costUsd: 0.002 }),
        // ほかの実行の発言は、数えない
        entry({ runId: 'r2', providerId: 'openai', modelId: 'gpt-x', usage: { promptTokens: 9999, completionTokens: 9999 }, costUsd: 9 }),
      ]),
      run,
      none,
    )
    expect(tokens.lines).toEqual([
      { source: 'agent', provider: 'anthropic', model: 'claude-big', modelSource: 'reported', inputTokens: 1000, cachedInputTokens: 5000, cacheWriteTokens: 300, outputTokens: 200, scope: 'tree' },
      { source: 'agent', provider: 'anthropic', model: 'claude-small', modelSource: 'reported', inputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10, scope: 'tree' },
      { source: 'api', provider: 'openai', model: 'gpt-x', modelSource: 'seat', inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 50, scope: 'main' },
    ])
    // ツールと接続先が知らせた額は、別に取っておく
    expect(tokens.reportedUsd).toBeCloseTo(0.512)
    expect(tokens.incomplete).toBe(false)
    expect(tokens.notes).toEqual([])
  })

  it('Codex CLI：モデルの名前を知らせないので、設定（agentModels）に書いたモデルで数える。書いていなければ「分からない」', () => {
    const usage: AgentUsage = { scope: 'main', sessionId: 'th-1', models: [{ inputTokens: 600, cachedInputTokens: 400, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 10 }] }
    const declared = tokensOf(conv([agent('codex', usage)]), run, { agentModels: { codex: 'gpt-codex' }, agentVersions: {} })
    expect(declared.lines).toEqual([{ source: 'agent', provider: 'openai', model: 'gpt-codex', modelSource: 'declared', inputTokens: 600, cachedInputTokens: 400, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 10, scope: 'main' }])
    expect(declared.reportedUsd).toBeNull()
    // 下請けのぶんが入っているかは、分からない
    expect(declared.notes.some((n) => n.includes('下請け'))).toBe(true)
    const unknown = tokensOf(conv([agent('codex', usage)]), run, none)
    expect(unknown.lines[0]).toMatchObject({ model: null, modelSource: 'unknown' })
    expect(costOf(unknown.lines, priceLookup({ 'gpt-codex': { input: 1, output: 1 } }))).toMatchObject({ usd: null, unpriced: ['openai（モデルの名前が、分からない）'] })
  })

  it('差し戻しの続き：ふつうは足す。Claude Code の新しい版は「そのセッションの合計」を知らせるので、最後の知らせで置き換える', () => {
    const first: AgentUsage = { scope: 'tree', costUsd: 0.2, sessionId: 's-1', models: [{ model: 'claude-big', inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 }] }
    const second: AgentUsage = { scope: 'tree', costUsd: 0.5, sessionId: 's-1', resumed: true, models: [{ model: 'claude-big', inputTokens: 250, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 25 }] }
    const entries = [agent('claude', first), agent('claude', second)]
    // 古い版（2.1.277 より前）：呼び出しごとの数なので、足す
    const summed = tokensOf(conv(entries), run, { agentModels: {}, agentVersions: { claude: '2.1.200 (Claude Code)' } })
    expect([summed.lines[0].inputTokens, summed.lines[0].outputTokens, summed.reportedUsd]).toEqual([350, 35, 0.7])
    expect(summed.notes).toEqual([])
    // 新しい版：2回目の知らせが、1回目のぶんも含んでいるので、2回目だけを数える
    const replaced = tokensOf(conv(entries), run, { agentModels: {}, agentVersions: { claude: '2.1.300 (Claude Code)' } })
    expect([replaced.lines[0].inputTokens, replaced.lines[0].outputTokens, replaced.reportedUsd]).toEqual([250, 25, 0.5])
    expect(replaced.notes[0]).toContain('最後の知らせだけ')
    // 新しく頼み直した呼び出し（別のセッション）は、どの版でも、足す
    const fresh = tokensOf(conv([agent('claude', first), agent('claude', { ...second, sessionId: 's-2', resumed: undefined })]), run, { agentModels: {}, agentVersions: { claude: '2.1.300' } })
    expect(fresh.lines[0].inputTokens).toBe(350)
    // Codex CLI は、続きでも、その回のぶんだけを知らせる（足す）
    const codex = tokensOf(conv([agent('codex', { ...first, scope: 'main', models: [{ inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 }] }), agent('codex', { ...second, scope: 'main', models: [{ inputTokens: 250, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 25 }] })]), run, none)
    expect(codex.lines[0].inputTokens).toBe(350)
    expect([claudeResumeIsCumulative('2.1.276'), claudeResumeIsCumulative('2.1.277'), claudeResumeIsCumulative('2.2.0'), claudeResumeIsCumulative('3.0.1'), claudeResumeIsCumulative('1.9.999')]).toEqual([false, true, true, true, false])
    // 版が読めないときは、新しい版として扱う（二重に数えないほうに倒す）
    expect([claudeResumeIsCumulative(undefined), claudeResumeIsCumulative('unknown')]).toEqual([true, true])
  })

  it('トークン数を知らせなかった呼び出し（途中で止まった、など）があれば、そのことを残す', () => {
    const tokens = tokensOf(conv([agent('claude', undefined, { status: 'error', error: 'agent_timeout', content: '途中まで' }), agent('claude', undefined, { status: 'aborted', content: '' })]), run, none)
    expect(tokens.lines).toEqual([])
    expect(tokens.incomplete).toBe(true)
    expect(tokens.notes[0]).toContain('1 回')
  })
})

describe('費用を、トークン数×単価で出す', () => {
  const lines = tokensOf(
    conv([
      agent('claude', { scope: 'tree', sessionId: 's', models: [{ model: 'claude-big-20261101', inputTokens: 1_000_000, cachedInputTokens: 2_000_000, cacheWriteTokens: 100_000, outputTokens: 100_000 }] }),
      entry({ kind: 'review', providerId: 'openai', modelId: 'gpt-x', usage: { promptTokens: 500_000, completionTokens: 10_000 } }),
    ]),
    run,
    none,
  ).lines

  it('単価は、100万トークンあたり。キャッシュから読んだ入力と、キャッシュに書いた入力は、別の単価', () => {
    const cost = costOf(lines, priceLookup({ 'claude-big': { input: 3, cachedInput: 0.3, cacheWrite: 3.75, output: 15 }, 'gpt-x': { input: 2, output: 8 } }))
    // 3 + 0.6 + 0.375 + 1.5 ＝ 5.475、1 + 0.08 ＝ 1.08（モデルの ID の末尾の日付は、外して引く）
    expect(cost.byModel).toEqual([
      { model: 'claude-big-20261101', usd: 5.475, source: 'config' },
      { model: 'gpt-x', usd: 1.08, source: 'config' },
    ])
    expect(cost.usd).toBeCloseTo(6.555)
    expect(cost.unpriced).toEqual([])
    // キャッシュの単価を書いていなければ、入力と同じ単価で数える（高めに出る）
    expect(costOf(lines, priceLookup({ 'claude-big': { input: 3, output: 15 }, 'gpt-x': { input: 2, output: 8 } })).usd).toBeCloseTo(3 + 6 + 0.3 + 1.5 + 1.08)
  })

  it('単価が分からないモデルが1つでもあれば、費用は「分からない」（分かったぶんの合計は、別に出す）', () => {
    const cost = costOf(lines, priceLookup({ 'gpt-x': { input: 2, output: 8 } }))
    expect(cost).toMatchObject({ usd: null, unpriced: ['claude-big-20261101'] })
    expect(cost.pricedUsd).toBeCloseTo(1.08)
  })

  it('設定に単価が無いモデルは、エンジンが持っているモデル一覧（OpenRouter の公開の一覧）の単価で引く', () => {
    const models: Record<string, ModelsState> = {
      openrouter: {
        status: 'ready',
        list: [
          { id: 'anthropic/claude-big', name: 'Claude Big', promptPrice: 0.000003, completionPrice: 0.000015 },
          { id: 'openai/gpt-x', name: 'GPT X', promptPrice: 0.000002, completionPrice: 0.000008 },
        ],
      },
    }
    const lookup = priceLookup({}, models)
    expect(lookup('openai', 'gpt-x')).toMatchObject({ source: 'list' })
    expect(lookup('openai', 'gpt-x')?.input).toBeCloseTo(2)
    expect(lookup('openai', 'gpt-x')?.output).toBeCloseTo(8)
    expect(lookup('anthropic', 'claude-big-20261101')?.source).toBe('list')
    expect(lookup('openrouter', 'openai/gpt-x')?.input).toBeCloseTo(2)
    expect(lookup('google', 'gemini-x')).toBeUndefined()
    // 設定に書いた単価が、先
    expect(priceLookup({ 'gpt-x': { input: 9, output: 9 } }, models)('openai', 'gpt-x')).toEqual({ input: 9, output: 9, source: 'config' })
    // 一覧には、キャッシュの単価が無い：入力と同じ単価で数える
    expect(costOf(lines, lookup).usd).toBeCloseTo(3 + 6 + 0.3 + 1.5 + 1.08)
  })
})
