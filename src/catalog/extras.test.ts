import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, normalizeSettings } from '../app/types'
import type { ModelInfo } from '../engine'
import { modelInfoFor } from '../app/selectors'
import { buildAnthropicChatRequest } from '../providers/anthropic'
import { cachedUsage } from '../providers/chatCompletions'
import { parseOpenRouterModels } from '../providers/openrouter'
import { BUNDLED_CACHE_RATES, BUNDLED_CATALOG, BUNDLED_OUTPUT_LIMITS, autoOutputLimit, parseCacheRates, parseCatalog, parseOutputLimits, withCachePrices } from './index'
import bundled from '../../catalog/catalog.json'

// カタログの、キャッシュの単価の倍率と、出力上限の目安。各社の応答からの、キャッシュのトークン数の読み取り。

describe('キャッシュの単価', () => {
  it('同梱の値：Anthropic は、読むと 0.1 倍・書くと 1.25 倍。OpenAI と Google は、読むと 0.1 倍', () => {
    expect(BUNDLED_CACHE_RATES.anthropic).toEqual({ read: 0.1, write: 1.25 })
    expect(BUNDLED_CACHE_RATES.openai).toEqual({ read: 0.1 })
    expect(BUNDLED_CACHE_RATES.google).toEqual({ read: 0.1 })
  })

  it('モデルの一覧に、キャッシュの単価が載っていれば、そちら。無ければ、カタログの倍率×入力の単価', () => {
    const info: ModelInfo = { id: 'm', name: 'm', promptPrice: 3e-6, completionPrice: 15e-6 }
    const claude = withCachePrices(info, 'anthropic', BUNDLED_CATALOG)!
    expect(claude.cacheReadPrice).toBeCloseTo(3e-7, 12)
    expect(claude.cacheWritePrice).toBeCloseTo(3.75e-6, 12)
    expect(withCachePrices(info, 'openai', BUNDLED_CATALOG)?.cacheReadPrice).toBeCloseTo(3e-7, 12)
    expect(withCachePrices(info, 'openai', BUNDLED_CATALOG)?.cacheWritePrice).toBeUndefined()
    // 一覧に載っている値は、変えない
    expect(withCachePrices({ ...info, cacheReadPrice: 1e-6 }, 'anthropic', BUNDLED_CATALOG)).toMatchObject({ cacheReadPrice: 1e-6 })
    // 知らない会社・単価が分からないモデルには、足さない
    expect(withCachePrices(info, 'somewhere', BUNDLED_CATALOG)).toEqual(info)
    expect(withCachePrices({ id: 'm', name: 'm' }, 'anthropic', BUNDLED_CATALOG)).toEqual({ id: 'm', name: 'm' })
    // カタログ（署名つき）に書いてあれば、そちらを使う
    expect(withCachePrices(info, 'anthropic', { ...BUNDLED_CATALOG, cacheRates: { anthropic: { read: 0.5 } } })).toMatchObject({ cacheReadPrice: 1.5e-6 })
  })

  it('OpenRouter の一覧から、キャッシュの単価と、考えるタイプかを読む。各社に直接つないだ席は、それを借りる', () => {
    const list = parseOpenRouterModels({
      data: [
        { id: 'anthropic/claude-x-1', name: 'X', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003', input_cache_write: '0.00000375' }, supported_parameters: ['reasoning', 'tools'] },
        { id: 'openai/plain-1', name: 'P', pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['tools'] },
      ],
    })
    expect(list[0]).toMatchObject({ cacheReadPrice: 3e-7, cacheWritePrice: 3.75e-6, reasoning: true })
    expect(list[1].cacheReadPrice).toBeUndefined()
    expect(list[1].reasoning).toBeUndefined()
    const info = modelInfoFor({ id: 's', name: 's', providerId: 'anthropic', modelId: 'claude-x-1' }, { openrouter: { status: 'ready', list } })
    expect(info).toMatchObject({ promptPrice: 3e-6, cacheReadPrice: 3e-7, cacheWritePrice: 3.75e-6, reasoning: true })
  })

  it('形が違うものは、読まない', () => {
    expect(parseCacheRates({ a: { read: 0.1 }, b: {} })).toEqual({ a: { read: 0.1 }, b: {} })
    expect(() => parseCacheRates({ a: { read: -1 } })).toThrow(/catalog:/)
    expect(() => parseCacheRates({ a: { write: 99 } })).toThrow(/catalog:/)
    expect(() => parseCacheRates([])).toThrow(/catalog:/)
  })
})

describe('各社の応答から、キャッシュのトークン数を読む', () => {
  it('OpenAI 互換の形：OpenAI・OpenRouter・xAI（cached_tokens）、OpenRouter（cache_write_tokens）、DeepSeek（prompt_cache_hit_tokens）', () => {
    expect(cachedUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 } })).toEqual({ cacheReadTokens: 80 })
    expect(cachedUsage({ prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 50 } })).toEqual({ cacheReadTokens: 10, cacheWriteTokens: 50 })
    expect(cachedUsage({ prompt_cache_hit_tokens: 64 })).toEqual({ cacheReadTokens: 64 })
    expect(cachedUsage({ prompt_tokens: 100 })).toEqual({})
    expect(cachedUsage(null)).toEqual({})
  })

  it('Anthropic：要求に、キャッシュの印を付ける（全体と、指示）。指示が無ければ、全体だけ', () => {
    const body = buildAnthropicChatRequest({ model: 'm', messages: [{ role: 'user', content: 'こんにちは' }] }).body as Record<string, unknown>
    expect(body.cache_control).toEqual({ type: 'ephemeral' })
    expect(body.system).toBeUndefined()
  })
})

describe('出力上限の目安', () => {
  it('同梱の値：ふつうのモデルは 8,192。考えるタイプは、大きめ', () => {
    expect(BUNDLED_OUTPUT_LIMITS.default).toBe(8192)
    expect(BUNDLED_OUTPUT_LIMITS.reasoning).toBeGreaterThan(BUNDLED_OUTPUT_LIMITS.default)
    expect(autoOutputLimit(BUNDLED_CATALOG, 'some-small-model')).toBe(8192)
    expect(autoOutputLimit(BUNDLED_CATALOG, 'some-thinking-model', true)).toBe(BUNDLED_OUTPUT_LIMITS.reasoning)
  })

  it('モデルの名前で決まるものが先（接続先の前置きが付いていても、大文字でも）', () => {
    const catalog = { ...BUNDLED_CATALOG, outputLimits: { default: 1000, reasoning: 2000, models: [{ match: 'big', tokens: 5000 }, { match: 'big-pro', tokens: 9000 }] } }
    expect(autoOutputLimit(catalog, 'vendor/Big-Pro-1')).toBe(5000)
    expect(autoOutputLimit(catalog, 'small')).toBe(1000)
    expect(autoOutputLimit(catalog, 'small', true)).toBe(2000)
  })

  it('形が違うものは、読まない。署名つきのカタログに書いてあれば、読める', () => {
    expect(() => parseOutputLimits({ default: 10, reasoning: 2000 })).toThrow(/catalog:/)
    expect(() => parseOutputLimits({ default: 8192 })).toThrow(/catalog:/)
    expect(() => parseOutputLimits({ default: 8192, reasoning: 16000, models: [{ match: '', tokens: 1 }] })).toThrow(/catalog:/)
    const parsed = parseCatalog({ ...(bundled as object), outputLimits: { default: 4096, reasoning: 8192 }, cacheRates: { openai: { read: 0.5 } } })
    expect(parsed.outputLimits).toEqual({ default: 4096, reasoning: 8192, models: [] })
    expect(parsed.cacheRates).toEqual({ openai: { read: 0.5 } })
  })
})

describe('設定：出力上限', () => {
  it('既定は「自動」（0）。前の版の既定（4096）が入っている設定は、1回だけ「自動」に読み替える', () => {
    expect(DEFAULT_SETTINGS.maxOutputTokens).toBe(0)
    expect(normalizeSettings({}).maxOutputTokens).toBe(0)
    // 前の版で保存した設定（版の印が無い）
    expect(normalizeSettings({ maxOutputTokens: 4096 }).maxOutputTokens).toBe(0)
    // 前の版で、自分で変えていた値は、そのまま
    expect(normalizeSettings({ maxOutputTokens: 2000 }).maxOutputTokens).toBe(2000)
    // 新しい版で、自分で 4096 にしたものは、そのまま
    const saved = normalizeSettings({ ...normalizeSettings({}), maxOutputTokens: 4096 })
    expect(saved).toMatchObject({ maxOutputTokens: 4096, outputLimitRev: 2 })
    expect(normalizeSettings(saved).maxOutputTokens).toBe(4096)
    // 小さすぎる値・数でないものは、「自動」
    expect(normalizeSettings({ maxOutputTokens: 3, outputLimitRev: 2 }).maxOutputTokens).toBe(0)
    expect(normalizeSettings({ maxOutputTokens: 'x' }).maxOutputTokens).toBe(0)
  })
})
