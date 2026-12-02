import { describe, expect, it } from 'vitest'
import { BUNDLED_IMAGE_MODELS, imageModelsOf, imagePrice, parseImageModels, pickImageQuality, pickImageSize, BUNDLED_CATALOG, type ImageModel } from '../catalog'
import { IMAGE_ERRORS, ImageError, buildImageRequest, createImageClient, readGoogleImage, readOpenAIImage, sniffImageMime, googleImageCost } from './images'

// 画像の生成：各社への要求の形と、応答の読み方。本物の API は、呼ばない（その場で作った応答を返す）。

const openai: ImageModel = {
  providerId: 'openai',
  id: 'img-model-a',
  label: 'A',
  api: 'openai-images',
  sizes: { square: '1024x1024', landscape: '1536x1024', portrait: '1024x1536' },
  qualities: { low: { value: 'low', price: 0.006 }, high: { value: 'high', price: 0.2 } },
  edit: true,
  rates: { textIn: 5, imageIn: 8, imageOut: 30 },
}
const google: ImageModel = {
  providerId: 'google',
  id: 'img-model-b',
  label: 'B',
  api: 'google-interactions',
  sizes: { square: '1:1', landscape: '16:9' },
  qualities: { low: { value: '1K', price: 0.0336 } },
  edit: true,
  rates: { textIn: 0.25, imageIn: 0.25, imageOut: 30 },
}
const PNG = 'iVBORw0KGgoAAAANSUhEUg'

describe('カタログの、画像のモデル', () => {
  it('同梱の一覧が読める。モデルの名前・大きさ・品質・値段が、入っている', () => {
    expect(BUNDLED_IMAGE_MODELS.length).toBeGreaterThanOrEqual(2)
    expect(new Set(BUNDLED_IMAGE_MODELS.map((m) => m.providerId))).toEqual(new Set(['openai', 'google', 'recraft', 'bfl', 'xai']))
    for (const m of BUNDLED_IMAGE_MODELS) {
      expect(Object.keys(m.sizes).length, m.id).toBeGreaterThan(0)
      expect(m.qualities.low?.price, m.id).toBeGreaterThan(0)
    }
    // 同梱のカタログ（0.5.4 から、1つのファイル）の一覧。カタログに書いてあれば、そちら
    expect(imageModelsOf(BUNDLED_CATALOG)).toEqual(BUNDLED_IMAGE_MODELS)
    expect(imageModelsOf({ ...BUNDLED_CATALOG, images: [openai] })).toEqual([openai])
  })

  it('形が違うものは、読まない', () => {
    expect(parseImageModels([openai, google])).toEqual([openai, google])
    for (const bad of [
      { ...openai, api: 'other' },
      { ...openai, id: '' },
      { ...openai, sizes: {} },
      { ...openai, sizes: { square: '1024x1024; rm -rf' } },
      { ...openai, qualities: { low: { value: 'low', price: -1 } } },
      { ...openai, qualities: { low: { value: 'low' } } },
      { ...openai, rates: { textIn: 1 } },
    ]) {
      expect(() => parseImageModels([bad]), JSON.stringify(bad).slice(0, 80)).toThrow(/catalog:/)
    }
  })

  it('頼まれた品質・大きさが無いモデルでは、近いものを選ぶ（高い方には、上げない）', () => {
    expect(pickImageQuality(openai, 'medium')).toBe('low')
    expect(pickImageQuality(openai, 'high')).toBe('high')
    expect(pickImageQuality(google, 'high')).toBe('low')
    expect(pickImageSize(google, 'portrait')).toBe('square')
    expect(pickImageSize(google, 'landscape')).toBe('landscape')
    expect(imagePrice(openai, 'medium')).toBe(0.006)
    expect(imagePrice(openai, 'high')).toBe(0.2)
  })
})

describe('要求の形', () => {
  it('OpenAI：新しく作る', () => {
    const spec = buildImageRequest({ model: openai, prompt: '赤いりんご', size: 'landscape', quality: 'low' })
    expect(spec.url).toBe('https://api.openai.com/v1/images/generations')
    expect(spec.body).toEqual({ model: 'img-model-a', prompt: '赤いりんご', n: 1, size: '1536x1024', quality: 'low', output_format: 'png' })
    // 認証のヘッダーは、入れない（キーは、Rust 側の中継が付ける）
    expect(Object.keys(spec.headers).map((h) => h.toLowerCase())).toEqual(['content-type'])
  })

  it('OpenAI：元の画像を渡して、直す', () => {
    const spec = buildImageRequest({ model: openai, prompt: '青くして', size: 'square', quality: 'high', sources: [{ mime: 'image/png', base64: PNG }] })
    expect(spec.url).toBe('https://api.openai.com/v1/images/edits')
    expect(spec.body).toEqual({ model: 'img-model-a', prompt: '青くして', n: 1, size: '1024x1024', quality: 'high', images: [{ image_url: `data:image/png;base64,${PNG}` }] })
  })

  it('Google：画像を頼む形。やり取りは、保存させない', () => {
    const made = buildImageRequest({ model: google, prompt: '青い鳥', size: 'landscape', quality: 'low' })
    expect(made.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
    expect(made.body).toEqual({ model: 'img-model-b', input: '青い鳥', response_format: { type: 'image', aspect_ratio: '16:9', image_size: '1K' }, store: false })
    expect(Object.keys(made.headers).map((h) => h.toLowerCase()).sort()).toEqual(['api-revision', 'content-type'])
    const edit = buildImageRequest({ model: google, prompt: '赤くして', size: 'square', quality: 'low', sources: [{ mime: 'image/jpeg', base64: '/9j/x' }] })
    expect(edit.body.input).toEqual([
      { type: 'text', text: '赤くして' },
      { type: 'image', mime_type: 'image/jpeg', data: '/9j/x' },
    ])
  })
})

describe('応答の読み方', () => {
  it('OpenAI：画像と、使った量からの料金', () => {
    const result = readOpenAIImage({ data: [{ b64_json: PNG }], usage: { input_tokens: 120, output_tokens: 200, input_tokens_details: { text_tokens: 20, image_tokens: 100 } } }, openai)
    expect(result.base64).toBe(PNG)
    expect(result.mime).toBe('image/png')
    expect(result.costUsd).toBeCloseTo((20 * 5 + 100 * 8 + 200 * 30) / 1_000_000, 10)
    // 使った量が入っていなければ、料金は分からない（呼んだ側が、目安の値段を使う）
    expect(readOpenAIImage({ data: [{ b64_json: PNG }] }, openai).costUsd).toBeUndefined()
    expect(() => readOpenAIImage({ data: [] }, openai)).toThrow(IMAGE_ERRORS.empty)
  })

  it('Google：最後の画像を使う（考えている途中の絵は、使わない）。種類は、応答から', () => {
    const body = {
      status: 'completed',
      steps: [
        { type: 'thought', content: [{ type: 'image', data: 'INTERIM', mime_type: 'image/png' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'できました' }, { type: 'image', data: '/9j/final', mime_type: 'image/jpeg' }] },
      ],
      usage: { total_input_tokens: 10, total_output_tokens: 1120 },
    }
    const result = readGoogleImage(body, google)
    expect(result).toMatchObject({ base64: '/9j/final', mime: 'image/jpeg' })
    expect(result.costUsd).toBeCloseTo((10 * 0.25 + 1120 * 30) / 1_000_000, 10)
    // 0.6.10（E2）：考えたぶんと文字の出力は、文字の出力の単価（Nano Banana 2.1 の公式の値段：入力 1.5・文字の出力 7.5・画像の出力 30）
    const rates = { textIn: 1.5, imageIn: 1.5, imageOut: 30, textOut: 7.5 }
    const usage = { total_input_tokens: 400, total_output_tokens: 1150, total_thought_tokens: 1300, output_tokens_by_modality: [{ modality: 'image', tokens: 1120 }, { modality: 'text', tokens: 30 }] }
    expect(googleImageCost(usage, rates)).toBeCloseTo((400 * 1.5 + 1120 * 30 + 1330 * 7.5) / 1_000_000, 12)
    expect(googleImageCost({ total_input_tokens: 400, total_output_tokens: 1120, total_thought_tokens: 1300 }, rates)).toBeCloseTo((400 * 1.5 + 1120 * 30 + 1300 * 7.5) / 1_000_000, 12)
    // 文字の単価が無ければ、前と同じ（画像の単価で数える。多めの側）
    expect(googleImageCost({ total_input_tokens: 400, total_output_tokens: 1120, total_thought_tokens: 1300 }, { textIn: 1.5, imageIn: 1.5, imageOut: 30 })).toBeCloseTo((400 * 1.5 + 2420 * 30) / 1_000_000, 12)
    expect(googleImageCost({}, rates)).toBeUndefined()
  })

  it('Google：画像が無く、断りの文だけが返ってきたら、「断られた」にする', () => {
    const refusal = { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'その画像は作れません。' }] }] }
    expect(() => readGoogleImage(refusal, google)).toThrow(IMAGE_ERRORS.refused)
    expect(() => readGoogleImage({ status: 'failed', errors: [{ code: 'x/safety', message: 'blocked by safety settings' }] }, google)).toThrow(IMAGE_ERRORS.refused)
    expect(() => readGoogleImage({ status: 'failed', errors: [{ code: 'x/internal', message: 'boom' }] }, google)).toThrow(IMAGE_ERRORS.empty)
  })

  it('中身から、画像の種類を決める', () => {
    expect([PNG, '/9j/4AAQ', 'UklGRabc', 'R0lGODlh', '????'].map(sniffImageMime)).toEqual(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/png'])
  })
})

describe('通信', () => {
  const client = (status: number, body: unknown, seen: { url?: string; init?: RequestInit; provider?: string } = {}) =>
    createImageClient((provider) => async (url, init) => {
      Object.assign(seen, { url, init, provider })
      return new Response(JSON.stringify(body), { status })
    })

  it('その会社の中継を通して、送る。API キーは、要求に入っていない', async () => {
    const seen: { url?: string; init?: RequestInit; provider?: string } = {}
    const result = await client(200, { data: [{ b64_json: PNG }] }, seen).generate({ model: openai, prompt: 'りんご', size: 'square', quality: 'low' })
    expect(result.base64).toBe(PNG)
    expect(seen.provider).toBe('openai')
    expect(seen.init?.method).toBe('POST')
    expect(JSON.stringify(seen.init?.headers).toLowerCase()).not.toMatch(/authorization|api-key/)
  })

  it('OpenAI：安全の決まりで断られたら、「断られた」と分かる失敗にする', async () => {
    const blocked = { error: { type: 'image_generation_user_error', code: 'moderation_blocked', message: 'Your request was rejected by the safety system.', moderation_details: { moderation_stage: 'input', categories: ['violence'] } } }
    const err = await client(400, blocked)
      .generate({ model: openai, prompt: 'x', size: 'square', quality: 'low' })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ImageError)
    expect((err as ImageError).code).toBe(IMAGE_ERRORS.refused)
  })

  it('そのほかの失敗は、ほかの通信と同じ形（HTTP 状態コード [種類の印]: 説明）にする', async () => {
    const err = await client(401, { error: { code: 'invalid_api_key', message: 'Incorrect API key provided' } })
      .generate({ model: openai, prompt: 'x', size: 'square', quality: 'low' })
      .catch((e: unknown) => e)
    expect((err as Error).message).toBe('HTTP 401 [invalid_api_key]: Incorrect API key provided')
    const bad = await client(400, { error: { code: 'invalid_value', message: 'size is not supported' } })
      .generate({ model: openai, prompt: 'x', size: 'square', quality: 'low' })
      .catch((e: unknown) => e)
    expect((bad as ImageError).code).not.toBe(IMAGE_ERRORS.refused)
  })
})
