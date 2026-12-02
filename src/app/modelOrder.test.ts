import { describe, expect, it } from 'vitest'
import type { ModelInfo } from '../engine'
import { compareVersions, orderModels, parseModelId } from './modelOrder'

// モデル選びの一覧の並べ方：
// 「いちばん賢い系列の最新版 → 次に賢い系列の最新版 → … → いちばん賢い系列の1つ前の版 → …」

/** 出力の単価（100万トークンあたりの米ドル）つきのモデル */
const m = (id: string, perM?: number): ModelInfo => ({ id, name: id, ...(perM === undefined ? {} : { promptPrice: perM / 5_000_000, completionPrice: perM / 1_000_000 }) })
const ids = (list: ModelInfo[]): string[] => list.map((x) => x.id)

describe('モデルIDから、系列と版を読み取る', () => {
  const line = (id: string): string => parseModelId(id).line
  const version = (id: string): number[] => parseModelId(id).version

  it('版の番号は、名前の前にあっても、後ろにあっても、同じ系列になる', () => {
    expect(parseModelId('claude-opus-4-7')).toEqual({ line: 'claude-opus', version: [4, 7], stamp: 0 })
    expect(parseModelId('claude-3-5-sonnet-20241022')).toEqual({ line: 'claude-sonnet', version: [3, 5], stamp: 20241022 })
    expect(parseModelId('claude-sonnet-4-5-20250929')).toEqual({ line: 'claude-sonnet', version: [4, 5], stamp: 20250929 })
    expect(parseModelId('claude-fable-5')).toEqual({ line: 'claude-fable', version: [5], stamp: 0 })
  })

  it('「.」でも「-」でも、同じ版になる。提供元と、変種（:free など）は、系列の名前に残る', () => {
    expect(parseModelId('anthropic/claude-opus-4.7')).toEqual({ line: 'anthropic/claude-opus', version: [4, 7], stamp: 0 })
    expect(line('meta/llama-3.1-70b-instruct:free')).toBe('meta/llama-70b-instruct:free')
    expect(version('meta/llama-3.1-70b-instruct:free')).toEqual([3, 1])
  })

  it('日付や刻みは、版には数えない', () => {
    expect(parseModelId('gpt-4o-2024-11-20')).toEqual({ line: 'gpt', version: [4], stamp: 20241120 })
    expect(parseModelId('gpt-3.5-turbo-0125')).toEqual({ line: 'gpt-turbo', version: [3, 5], stamp: 125 })
    expect(parseModelId('gemini-2.0-flash-001')).toEqual({ line: 'gemini-flash', version: [2, 0], stamp: 1 })
    expect(parseModelId('gemini-2.5-flash-preview-09-2025')).toEqual({ line: 'gemini-flash', version: [2, 5], stamp: 92025 })
    expect(parseModelId('command-r-plus-08-2024').version).toEqual([])
    expect(parseModelId('grok-4-0709')).toEqual({ line: 'grok', version: [4], stamp: 709 })
  })

  it('大きさの違い（mini・fast など）は、別の系列。「preview」などは、同じ系列', () => {
    expect(line('gpt-5.2-mini')).toBe('gpt-mini')
    expect(line('gpt-4o-mini')).toBe('gpt-mini')
    expect(line('grok-4-1-fast-reasoning')).toBe('grok-fast-reasoning')
    expect(version('grok-4-1-fast-reasoning')).toEqual([4, 1])
    expect(line('grok-code-fast-1')).toBe('grok-code-fast')
    expect(line('gemini-3-pro-preview')).toBe('gemini-pro')
    expect(line('gemini-2.5-flash-lite')).toBe('gemini-flash-lite')
  })

  it('文字と数字がつながった名前（o3・qwen3・v3.1）も、読める', () => {
    expect(parseModelId('o3')).toEqual({ line: 'o', version: [3], stamp: 0 })
    expect(parseModelId('o4-mini')).toEqual({ line: 'o-mini', version: [4], stamp: 0 })
    expect(parseModelId('qwen3-max')).toEqual({ line: 'qwen-max', version: [3], stamp: 0 })
    expect(parseModelId('deepseek/deepseek-chat-v3.1')).toEqual({ line: 'deepseek/deepseek-chat', version: [3, 1], stamp: 0 })
    expect(parseModelId('gemma-3-27b-it')).toEqual({ line: 'gemma-27b-it', version: [3], stamp: 0 })
  })

  it('版の比べ方：大きいほうが新しい。[5] より [5, 1] が新しい', () => {
    expect(compareVersions([5, 1], [5])).toBeGreaterThan(0)
    expect(compareVersions([4, 10], [4, 9])).toBeGreaterThan(0)
    expect(compareVersions([5], [4, 8])).toBeGreaterThan(0)
    expect(compareVersions([3, 5], [3, 5])).toBe(0)
    expect(compareVersions([], [1])).toBeLessThan(0)
  })
})

describe('モデルの並べ方', () => {
  it('最新版を、賢い系列（料金の高い系列）から順に。そのあとに、1つ前の版を、同じ順で', () => {
    const list = [
      m('claude-haiku-4-5-20251001', 5),
      m('claude-3-5-haiku-20241022', 4),
      m('claude-sonnet-4-5-20250929', 15),
      m('claude-sonnet-4-6', 15),
      m('claude-opus-4-7', 25),
      m('claude-opus-4-1-20250805', 75),
      m('claude-opus-4-8', 25),
      m('claude-3-opus-20240229', 75),
    ]
    expect(ids(orderModels(list))).toEqual([
      // 最新版：上位 → 中位 → 安いもの
      'claude-opus-4-8',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      // 1つ前の版（前の世代の上位は、いまの世代のいちばん安いものの、次に来る）
      'claude-opus-4-7',
      'claude-sonnet-4-5-20250929',
      'claude-3-5-haiku-20241022',
      // さらに前
      'claude-opus-4-1-20250805',
      'claude-3-opus-20240229',
    ])
  })

  it('同じ版は、日付なしの名前を先に、次に、日付の新しいもの', () => {
    const list = [m('gpt-5-2025-08-07', 10), m('gpt-5', 10), m('gpt-5-2025-10-01', 10), m('gpt-4.1', 8)]
    expect(ids(orderModels(list))).toEqual(['gpt-5', 'gpt-5-2025-10-01', 'gpt-5-2025-08-07', 'gpt-4.1'])
  })

  it('料金が1つも分からないときは、名前の言葉から見当を付ける（pro は上、mini・fast は下）', () => {
    const list = [m('grok-4-fast'), m('grok-3-mini'), m('grok-4'), m('grok-4-pro'), m('grok-3')]
    expect(ids(orderModels(list))).toEqual(['grok-4-pro', 'grok-4', 'grok-4-fast', 'grok-3', 'grok-3-mini'])
  })

  it('止まっている古い系列は、最新の世代の列には入れない（新しい世代の数だけ、後ろにずらす）', () => {
    // gpt-turbo は 4 で止まっている。料金は高いが、gpt の 5 の世代があるので、1つ前の版の列に入る
    const list = [m('gpt-4-turbo', 30), m('gpt-5.2', 14), m('gpt-5.2-mini', 2), m('gpt-5.1', 10), m('gpt-4.1-mini', 1.6), m('gpt-3.5-turbo', 1.5)]
    expect(ids(orderModels(list))).toEqual(['gpt-5.2', 'gpt-5.2-mini', 'gpt-4-turbo', 'gpt-5.1', 'gpt-4.1-mini', 'gpt-3.5-turbo'])
    // 版の読めない名前（いつも最新を指す名前）は、ずらさない
    expect(ids(orderModels([m('mistral-small-3.2', 0.3), m('mistral-large-latest', 6)]))).toEqual(['mistral-large-latest', 'mistral-small-3.2'])
  })

  it('料金の分からないモデル（埋め込み・音声など）は、いちばん後ろ', () => {
    const openai = [m('text-embedding-3-large'), m('o3', 8), m('gpt-6-luna', 0.5), m('tts-1-hd'), m('gpt-6.1-sol', 10), m('gpt-6-sol', 10), m('gpt-5.5-pro', 180), m('whisper-1')]
    const order = ids(orderModels(openai))
    expect(order.slice(-3)).toEqual(['text-embedding-3-large', 'tts-1-hd', 'whisper-1'])
    // 同じ系列では、新しい版が先
    expect(order.indexOf('gpt-6.1-sol')).toBeLessThan(order.indexOf('gpt-6-sol'))
  })

  it('提供元が違えば、別の系列（OpenRouter の一覧）。無料の変種は、下に来る', () => {
    const list = [m('openai/gpt-6-sol', 20), m('anthropic/claude-opus-5.5', 25), m('anthropic/claude-opus-5', 25), m('meta/llama-4:free', 0), m('meta/llama-4', 0.6)]
    expect(ids(orderModels(list))).toEqual(['anthropic/claude-opus-5.5', 'openai/gpt-6-sol', 'meta/llama-4', 'meta/llama-4:free', 'anthropic/claude-opus-5'])
  })
})
