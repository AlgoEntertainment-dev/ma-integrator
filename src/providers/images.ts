import type { ImageModel, ImageQuality, ImageSize } from '../catalog/types'
import { extractErrorMessage, extractErrorTag, type FetchLike } from './http'

// 画像の生成（OpenAI の Image API と、Google の Interactions API）。
// ほかの通信と同じく、ここで組み立てる要求には、API キーを入れない（キーは、Rust 側の中継が付ける）。
// 仕様は、2026-11 の公式の文書で確かめた：
// - OpenAI：POST /v1/images/generations、/v1/images/edits（JSON。images に、元の画像）。応答は data[0].b64_json と usage
// - Google：POST /v1beta/interactions（response_format で画像を頼む）。応答は steps[].content[] の中の image。保存は、させない（store: false）

export interface ImageSource {
  mime: string
  base64: string
}

export interface ImageRequest {
  model: ImageModel
  prompt: string
  size: ImageSize
  quality: ImageQuality
  /** 元になる画像（直してもらうとき） */
  sources?: ImageSource[]
}

export interface ImageResult {
  base64: string
  mime: string
  /** 応答に入っていた、使ったトークン数から計算した料金（米ドル）。分からなければ、無い */
  costUsd?: number
}

/** 画像を作れなかったときの、理由の印（画面で、分かる言葉に直す） */
export const IMAGE_ERRORS = {
  /** 内容が、その会社の決まりに合わないとして、断られた */
  refused: 'image_refused',
  /** 応答に、画像が入っていなかった */
  empty: 'image_empty',
} as const

export class ImageError extends Error {
  readonly code: string
  readonly status?: number
  constructor(code: string, detail: string, status?: number) {
    super(`${code}: ${detail}`)
    this.name = 'ImageError'
    this.code = code
    this.status = status
  }
}

const GOOGLE_API_REVISION = '2026-05-20'

/** 画像の中身から、種類（mime）を決める（応答に書いていないとき） */
export function sniffImageMime(base64: string): string {
  if (base64.startsWith('iVBOR')) return 'image/png'
  if (base64.startsWith('/9j/')) return 'image/jpeg'
  if (base64.startsWith('UklGR')) return 'image/webp'
  if (base64.startsWith('R0lGOD')) return 'image/gif'
  return 'image/png'
}

/** 要求を組み立てる（どこに、何を送るか）。テストで、形を確かめられるように、分けてある */
export function buildImageRequest(request: ImageRequest): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { model, prompt } = request
  const size = model.sizes[request.size]
  const quality = model.qualities[request.quality]?.value
  const sources = request.sources ?? []
  if (model.api === 'openai-images') {
    const common = { model: model.id, prompt, n: 1, ...(size ? { size } : {}), ...(quality ? { quality } : {}) }
    if (sources.length > 0) {
      return {
        url: 'https://api.openai.com/v1/images/edits',
        headers: { 'Content-Type': 'application/json' },
        body: { ...common, images: sources.map((s) => ({ image_url: `data:${s.mime};base64,${s.base64}` })) },
      }
    }
    return { url: 'https://api.openai.com/v1/images/generations', headers: { 'Content-Type': 'application/json' }, body: { ...common, output_format: 'png' } }
  }
  return {
    url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
    headers: { 'Content-Type': 'application/json', 'Api-Revision': GOOGLE_API_REVISION },
    body: {
      model: model.id,
      input: sources.length > 0 ? [{ type: 'text', text: prompt }, ...sources.map((s) => ({ type: 'image', mime_type: s.mime, data: s.base64 }))] : prompt,
      response_format: { type: 'image', ...(size ? { aspect_ratio: size } : {}), ...(quality ? { image_size: quality } : {}) },
      // Google の側に、やり取りを保存させない
      store: false,
    },
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const perM = (tokens: number, rate: number): number => (tokens * rate) / 1_000_000

/** OpenAI の応答から、画像と料金を取り出す */
/**
 * 0.6.10（E2・ISSUES 310）：Google の画像の料金。画像の出力は画像の単価、文字の出力と考えたぶんは文字の出力の単価（公式の値段の表の「text and thinking」）、
 * 読んだぶんは入力の単価で、分けて数える。出力の種類ごとの数が無ければ、出力は全部、画像の単価。文字の単価が分からなければ、画像の単価（多めの側）
 */
export function googleImageCost(usage: { total_input_tokens?: unknown; total_output_tokens?: unknown; total_thought_tokens?: unknown; output_tokens_by_modality?: unknown }, rates: NonNullable<ImageModel['rates']>): number | undefined {
  const total = num(usage.total_output_tokens)
  const thought = num(usage.total_thought_tokens)
  if (total + thought <= 0) return undefined
  const by = Array.isArray(usage.output_tokens_by_modality) ? (usage.output_tokens_by_modality as { modality?: unknown; tokens?: unknown }[]) : undefined
  const of = (kind: string): number => (by ?? []).filter((m) => typeof m?.modality === 'string' && m.modality.toLowerCase() === kind).reduce((sum, m) => sum + num(m.tokens), 0)
  const split = by && of('image') + of('text') > 0
  const image = split ? of('image') : total
  const text = split ? of('text') : 0
  const textOut = rates.textOut && rates.textOut > 0 ? rates.textOut : rates.imageOut
  return perM(num(usage.total_input_tokens), rates.textIn) + perM(image, rates.imageOut) + perM(text + thought, textOut)
}

export function readOpenAIImage(body: unknown, model: ImageModel): ImageResult {
  const data = (body as { data?: { b64_json?: unknown }[] } | null)?.data
  const base64 = Array.isArray(data) && typeof data[0]?.b64_json === 'string' ? data[0].b64_json : ''
  if (!base64) throw new ImageError(IMAGE_ERRORS.empty, 'no image in response')
  const usage = (body as { usage?: { input_tokens?: unknown; output_tokens?: unknown; input_tokens_details?: { text_tokens?: unknown; image_tokens?: unknown } } }).usage
  let costUsd: number | undefined
  if (usage && model.rates) {
    const imageIn = num(usage.input_tokens_details?.image_tokens)
    const textIn = usage.input_tokens_details ? num(usage.input_tokens_details.text_tokens) : Math.max(0, num(usage.input_tokens) - imageIn)
    const out = num(usage.output_tokens)
    if (out > 0) costUsd = perM(textIn, model.rates.textIn) + perM(imageIn, model.rates.imageIn) + perM(out, model.rates.imageOut)
  }
  return { base64, mime: sniffImageMime(base64), ...(costUsd !== undefined ? { costUsd } : {}) }
}

interface InteractionContent {
  type?: unknown
  data?: unknown
  mime_type?: unknown
  text?: unknown
}

/** Google の応答から、画像と料金を取り出す。画像が無ければ、理由（文章・errors）を添えて、失敗にする */
export function readGoogleImage(body: unknown, model: ImageModel): ImageResult {
  const b = (body ?? {}) as {
    status?: unknown
    steps?: { type?: unknown; content?: InteractionContent[] }[]
    outputs?: InteractionContent[]
    errors?: { code?: unknown; message?: unknown }[]
    usage?: { total_input_tokens?: unknown; total_output_tokens?: unknown; total_thought_tokens?: unknown; output_tokens_by_modality?: unknown }
  }
  const blocks: InteractionContent[] = [...(Array.isArray(b.steps) ? b.steps.flatMap((s) => (Array.isArray(s?.content) ? s.content : [])) : []), ...(Array.isArray(b.outputs) ? b.outputs : [])]
  // 考えている途中の絵が混ざることがあるので、最後の画像を使う
  const image = [...blocks].reverse().find((c) => c?.type === 'image' && typeof c.data === 'string' && c.data.length > 0)
  if (!image) {
    const said = blocks
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text as string)
      .join(' ')
      .trim()
    const errors = (Array.isArray(b.errors) ? b.errors : []).map((e) => `${String(e?.code ?? '')} ${String(e?.message ?? '')}`.trim()).join(' / ')
    const detail = [typeof b.status === 'string' ? `status=${b.status}` : '', errors, said.slice(0, 300)].filter(Boolean).join(' ')
    // 画像の代わりに、文章だけが返ってきた（断りの文）か、安全の決まりで止まった
    const refused = /safety|blocked|prohibited|policy/i.test(`${errors} ${String(b.status ?? '')}`) || (said.length > 0 && !errors)
    throw new ImageError(refused ? IMAGE_ERRORS.refused : IMAGE_ERRORS.empty, detail || 'no image in response')
  }
  const base64 = image.data as string
  let costUsd: number | undefined
  if (b.usage && model.rates) costUsd = googleImageCost(b.usage, model.rates)
  return { base64, mime: typeof image.mime_type === 'string' && image.mime_type.startsWith('image/') ? image.mime_type : sniffImageMime(base64), ...(costUsd !== undefined ? { costUsd } : {}) }
}

/** 断られたことを表す、エラーの印か（OpenAI の moderation_blocked など） */
const isRefusal = (tag: string | undefined, message: string): boolean => /moderation_blocked|content_policy|safety|image_generation_user_error|prohibited/i.test(`${tag ?? ''} ${message}`)

/** 画像を作る窓口。fetchFor は、接続先ごとの通信（Rust 側の中継）を返す */
export function createImageClient(fetchFor: (providerId: string) => FetchLike): { generate(request: ImageRequest, signal?: AbortSignal): Promise<ImageResult> } {
  return {
    async generate(request, signal) {
      const spec = buildImageRequest(request)
      const res = await fetchFor(request.model.providerId)(spec.url, { method: 'POST', headers: spec.headers, body: JSON.stringify(spec.body), signal })
      const text = await res.text()
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        body = undefined
      }
      if (!res.ok) {
        const message = extractErrorMessage(body) ?? text.slice(0, 300)
        const tag = extractErrorTag(body)
        if (res.status === 400 && isRefusal(tag, message)) throw new ImageError(IMAGE_ERRORS.refused, message, res.status)
        // そのほかの失敗は、ほかの通信と同じ形（HTTP 状態コード [種類の印]: 説明）にそろえる
        throw new ImageError(`HTTP ${res.status}${tag ? ` [${tag}]` : ''}`, message, res.status)
      }
      return request.model.api === 'openai-images' ? readOpenAIImage(body, request.model) : readGoogleImage(body, request.model)
    },
  }
}
