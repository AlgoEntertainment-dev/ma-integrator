import { IMAGE_QUALITIES, IMAGE_SIZES, imageModelKey, imageModelsOf, imagePrice, pickImageQuality, pickImageSize, type Catalog, type ImageModel, type ImageQuality, type ImageSize } from '../catalog'
import { requestedImageVendor, type AttachmentRef } from '../engine'
import { t } from '../i18n'
import { IMAGE_ERRORS, ImageError, type ImageRequest, type ImageResult } from '../providers/images'
import { chargedUsd, type GenPlatform } from './generators'
import { leftOf, type AppTool, type ToolContext, type ToolSource } from './tools'
import type { Conversation, Settings } from './types'

// 画像の生成の、コアの側（AI が使う道具）。状態は持たない。
// - 作る前に、毎回、値段と中身（説明文・モデル・大きさ・品質）を見せて、人の承認を取る（お金がかかるため）
// - 作った画像は、PC の中（その会話の添付の置き場所）に保存する。会話には、小さい写しを入れる（スマホでも見られる）
// - モデルの名前・大きさ・品質・値段は、カタログから取る

/** 作った画像の記録（会話の中に入る） */
export interface GeneratedImage {
  /** 会話の中での番号（img1、img2…）。AI が、この番号で「この画像を直して」と頼める */
  id: string
  /** 画像そのものの置き場所の控え（PC の中。添付と同じ場所） */
  file: AttachmentRef
  prompt: string
  /** 使ったモデル（画面に出す名前） */
  model: string
  /** 画像の大きさと品質（音・3D・動画には無い） */
  size?: ImageSize
  quality?: ImageQuality
  /** 生成の道具で作った、画像でないもの（audio＝音楽／model＝3D（glb）／video＝動画）。小さい写しは、3D は4つの向き、動画は4つの時点の絵 */
  media?: 'audio' | 'model' | 'video'
  /** 音楽・動画の長さ（秒。頼んだ長さ） */
  seconds?: number
  /** 一緒に返ってきた文（歌詞・曲の組み立てなど） */
  text?: string
  /** 小さい写し（data URL）。会話と一緒に、スマホの画面にも届く */
  thumb?: string
  costUsd?: number
  /** 料金が、目安の値か（応答に、使った量が入っていなかった） */
  estimated?: boolean
  /** もとにした画像（番号か、添付の名前） */
  from?: string
  runId: string
  entryId: string
  createdAt: number
}

/** 画像の生成と保存の窓口（デスクトップアプリでは、Rust 側の中継と、添付の置き場所） */
export interface ImagePlatform {
  generate(request: ImageRequest, signal?: AbortSignal): Promise<ImageResult>
  /** 作った画像を、その会話の添付の置き場所に保存する */
  store(convId: string, name: string, base64: string): Promise<AttachmentRef>
  /** 小さい写しを作る（data URL）。作れない環境では、無い */
  thumbnail?(base64: string, mime: string, maxSide?: number): Promise<string>
}

export const IMAGE_TOOL = 'image_generate'
export const MAX_IMAGES = 200
const MAX_PROMPT_CHARS = 4000

export const nextImageId = (images: GeneratedImage[]): string => `img${images.reduce((n, i) => Math.max(n, Number(/^img(\d+)$/.exec(i.id)?.[1] ?? 0)), 0) + 1}`

/** いま使う、画像のモデル：設定で選んだもの（キーがあれば）。無ければ、勧める順で、キーがある最初のもの */
export function currentImageModel(catalog: Catalog, settings: Pick<Settings, 'imageModel'>, ready: (providerId: string) => boolean): ImageModel | undefined {
  const usable = imageModelsOf(catalog).filter((m) => ready(m.providerId))
  return usable.find((m) => imageModelKey(m) === settings.imageModel) ?? usable[0]
}

const asSize = (v: unknown): ImageSize | undefined => (IMAGE_SIZES.includes(v as ImageSize) ? (v as ImageSize) : undefined)
const asQuality = (v: unknown): ImageQuality | undefined => (IMAGE_QUALITIES.includes(v as ImageQuality) ? (v as ImageQuality) : undefined)

/** この会話で、もとにできる画像：作った画像（番号）と、ユーザーが添付した画像（名前） */
export function sourceImages(conv: Conversation): { key: string; file: AttachmentRef; label: string }[] {
  const generated = (conv.images ?? []).map((i) => ({ key: i.id, file: i.file, label: i.prompt.slice(0, 40) }))
  const attached = conv.entries.flatMap((e) => (e.attachments ?? []).filter((a) => a.kind === 'image').map((a) => ({ key: a.name, file: a, label: t.images.tool.attached })))
  return [...generated, ...attached]
}

const extOf = (mime: string): string => (mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'png')

/** 作れなかった理由を、AI に返す文（と、画面に出す短い文）にする */
export function imageFailure(err: unknown, model: ImageModel): { content: string; summary: string } {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof ImageError && err.code === IMAGE_ERRORS.refused) {
    const summary = t.images.refused(t.images.vendor[model.providerId] ?? model.providerId)
    return { content: `${summary}\n${t.images.tool.refusedNext}\n(${message.slice(0, 300)})`, summary }
  }
  if (err instanceof ImageError && err.code === IMAGE_ERRORS.empty) return { content: `${t.images.empty}\n(${message.slice(0, 300)})`, summary: t.images.empty }
  return { content: t.images.tool.failed(message.slice(0, 400)), summary: t.images.failedShort(message.slice(0, 200)) }
}

export function imageToolSource(options: {
  platform: ImagePlatform
  /** 生成の道具（api が gen の画像のモデル）。無ければ、そのモデルは使えない */
  gen?: GenPlatform
  catalog: () => Catalog
  settings: () => Settings
  /** その接続先のキーが、使えるか */
  ready: (providerId: string) => boolean
  conv: (convId: string) => Conversation | undefined
  /** 添付（元になる画像）の中身を読む（base64） */
  load: (convId: string, fileId: string) => Promise<string>
  add: (convId: string, make: (images: GeneratedImage[]) => GeneratedImage | null) => GeneratedImage | null
  /** その実行で、あと使える予算（米ドル）。分からなければ、無い */
  budgetLeft: (convId: string, runId: string) => number | undefined
  now: () => number
}): ToolSource {
  /**
   * 使う画像のモデル（0.6.13（C・ISSUES 325））：
   * 1. 計画の作業で決めたモデル（キーがあるもの）
   * 2. 設定で選んだモデル
   * 3. 設定が空なら、会話の最後の依頼の文が指す会社のモデル（「Gemini で」→ Google）
   * 4. 今までどおり、勧める順で、キーがある最初のもの
   */
  const modelFor = (settings: Settings, ctx?: Pick<ToolContext, 'convId' | 'runId'> & { taskId?: string }): ImageModel | undefined => {
    const usable = imageModelsOf(options.catalog()).filter((m) => options.ready(m.providerId))
    const conv = ctx ? options.conv(ctx.convId) : undefined
    const planned = ctx?.taskId ? conv?.runs.find((r) => r.id === ctx.runId)?.plan?.tasks.find((t) => t.id === ctx.taskId)?.imageModel : undefined
    const fromPlan = planned ? usable.find((m) => imageModelKey(m) === planned) : undefined
    if (fromPlan) return fromPlan
    if (settings.imageModel) return currentImageModel(options.catalog(), settings, options.ready)
    const asked = conv ? requestedImageVendor([...conv.entries].reverse().find((e) => e.seatId === null)?.content ?? '') : undefined
    return (asked ? usable.find((m) => m.providerId === asked) : undefined) ?? currentImageModel(options.catalog(), settings, options.ready)
  }
  /** 引数から、使うモデル・大きさ・品質を決める */
  const plan = (input: Record<string, unknown>, ctx?: Pick<ToolContext, 'convId' | 'runId'> & { taskId?: string }): { model: ImageModel; size: ImageSize; quality: ImageQuality; price: number } | undefined => {
    const settings = options.settings()
    const model = modelFor(settings, ctx)
    if (!model) return undefined
    const quality = pickImageQuality(model, asQuality(input.quality) ?? settings.imageQuality ?? 'low')
    const size = pickImageSize(model, asSize(input.size) ?? settings.imageSize ?? 'square')
    return { model, size, quality, price: imagePrice(model, quality) }
  }
  const sourceOf = (convId: string, input: Record<string, unknown>): { key: string; file: AttachmentRef } | undefined | null => {
    if (typeof input.source !== 'string' || !input.source.trim()) return undefined
    const conv = options.conv(convId)
    return (conv ? sourceImages(conv).find((s) => s.key === input.source) : undefined) ?? null
  }

  const tool: AppTool = {
    spec: {
      name: IMAGE_TOOL,
      title: t.images.tool.title,
      group: 'image',
      description: t.images.tool.description,
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: t.images.tool.promptArg },
          size: { type: 'string', enum: IMAGE_SIZES, description: t.images.tool.sizeArg },
          quality: { type: 'string', enum: IMAGE_QUALITIES, description: t.images.tool.qualityArg },
          source: { type: 'string', description: t.images.tool.sourceArg },
        },
        required: ['prompt'],
      },
    },
    // お金がかかるので、毎回、値段と中身を見せて、人が決める
    approval: 'ask',
    price: (input, ctx) => plan(input, ctx)?.price,
    preview: (input, ctx) => {
      const p = plan(input, ctx)
      const lines = [String(input.prompt ?? '').trim()]
      if (p) lines.push('', t.images.tool.previewModel(p.model.label), t.images.tool.previewOptions(t.images.size[p.size], t.images.quality[p.quality]))
      if (typeof input.source === 'string' && input.source.trim()) lines.push(t.images.tool.previewSource(input.source.trim()))
      if (p?.model.license) lines.push(t.gen.previewLicense(p.model.license))
      return lines.join('\n')
    },
    precheck: (input, ctx) => {
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
      if (!prompt) return { content: t.images.tool.noPrompt, isError: true }
      const p = plan(input, ctx)
      if (!p) return { content: t.images.tool.noModel, isError: true, summary: t.images.noModel }
      const source = sourceOf(ctx.convId, input)
      if (source === null) return { content: t.images.tool.noSource(String(input.source)), isError: true }
      if (source && !p.model.edit) return { content: t.images.tool.noEdit(p.model.label), isError: true }
      if ((options.conv(ctx.convId)?.images?.length ?? 0) >= MAX_IMAGES) return { content: t.images.tool.tooMany, isError: true }
      const left = leftOf(options.budgetLeft(ctx.convId, ctx.runId), ctx.budgetLeft)
      if (left !== undefined && p.price > left) return { content: t.images.tool.overBudget, isError: true, summary: t.images.overBudget }
      return undefined
    },
    run: async (input, ctx) => {
      const p = plan(input, ctx)
      if (!p) return { content: t.images.tool.noModel, isError: true }
      const prompt = String(input.prompt ?? '').trim().slice(0, MAX_PROMPT_CHARS)
      const source = sourceOf(ctx.convId, input)
      const reserved = nextImageId(options.conv(ctx.convId)?.images ?? [])
      let result: ImageResult
      let file: AttachmentRef | undefined
      try {
        if (p.model.api === 'gen') {
          // 生成の道具の会社（Recraft・BFL・xAI）：Rust 側が作って、そのまま添付の置き場所に保存する
          if (!options.gen) throw new Error('gen_unavailable')
          const made = await options.gen.run(
            { requestId: `gen-${ctx.runId}-${ctx.entryId}-${reserved}-${options.now()}`, convId: ctx.convId, service: p.model.service ?? '', model: p.model.id, prompt, shape: p.size, name: `${reserved}.png` },
            ctx.signal,
          )
          file = made.attachment
          result = { base64: await options.load(ctx.convId, file.id), mime: file.mime, ...(made.costUsd !== undefined ? { costUsd: made.costUsd } : {}) }
        } else {
          const sources = source ? [{ mime: source.file.mime, base64: await options.load(ctx.convId, source.file.id) }] : []
          result = await options.platform.generate({ model: p.model, prompt, size: p.size, quality: p.quality, sources }, ctx.signal)
        }
      } catch (err) {
        // 保存まで済んでいれば、作った分の料金は、かかっている。
        // 0.6.52：生成の道具の会社（Recraft・BFL・xAI）で、受け付けられたあとの失敗・停止も、かかった額を数える
        const charged = file ? p.price : p.model.api === 'gen' ? chargedUsd(err, p.price) : undefined
        if (ctx.signal?.aborted) {
          if (charged === undefined) throw err
          return { ...imageFailure(err, p.model), isError: true, costUsd: charged }
        }
        if (file) return { content: t.images.tool.failed(err instanceof Error ? err.message : String(err)), isError: true, costUsd: p.price }
        return { ...imageFailure(err, p.model), isError: true, ...(charged !== undefined ? { costUsd: charged } : {}) }
      }
      // 料金は、ここで確定する（保存に失敗しても、作った分は、かかっている）
      const costUsd = result.costUsd ?? p.price
      if (!file) {
        try {
          file = await options.platform.store(ctx.convId, `${reserved}.${extOf(result.mime)}`, result.base64)
        } catch (err) {
          return { content: t.images.tool.failed(err instanceof Error ? err.message : String(err)), isError: true, costUsd, summary: t.images.saveFailed }
        }
      }
      let thumb: string | undefined
      try {
        thumb = await options.platform.thumbnail?.(result.base64, result.mime)
      } catch {
        thumb = undefined
      }
      const image = options.add(ctx.convId, (images) => ({
        id: nextImageId(images),
        file,
        prompt,
        model: p.model.label,
        size: p.size,
        quality: p.quality,
        ...(thumb ? { thumb } : {}),
        costUsd,
        ...(result.costUsd === undefined ? { estimated: true } : {}),
        ...(source ? { from: source.key } : {}),
        runId: ctx.runId,
        entryId: ctx.entryId,
        createdAt: options.now(),
      }))
      if (!image) return { content: t.images.tool.failed('conversation not found'), isError: true, costUsd }
      return { content: t.images.tool.done(image.id), costUsd, summary: prompt.slice(0, 80), ref: { kind: 'image', id: image.id } }
    },
  }
  return {
    tools: (_conv, _seat, groups) => (groups.includes('image') ? [tool] : []),
    note: (conv, _seat, groups) => {
      if (!groups.includes('image')) return undefined
      const sources = sourceImages(conv)
      return sources.length > 0 ? [t.images.tool.noteHead, ...sources.slice(-20).map((s) => `- ${s.key}：${s.label}`)].join('\n') : undefined
    },
  }
}
