import { genModelKey, genModelsOf, genPrice, genSeconds, tripoCredits, type Catalog, type GenKind, type GenModel, type TripoChoice } from '../catalog'
import type { AttachmentRef } from '../engine'
import { t } from '../i18n'
import { MAX_IMAGES, type GeneratedImage } from './images'
import { leftOf, type AppTool, type ToolSource } from './tools'
import type { Conversation, Settings } from './types'

// 生成の道具（音楽・3D・動画）の、コアの側。状態は持たない。
// - 作る前に、毎回、モデル・長さ・値段の目安・使ってよい範囲を見せて、人の承認を取る（お金がかかるため）
// - 予算に収まらないなら、たずねずに断る。料金は、予算に数える
// - 作ったものは、PC の中（その会話の添付の置き場所）に、Rust 側が保存する。会話には、控えと小さい写し（3D は4つの向き、動画は4つの時点）を入れる
// - 宛先とキーは Rust 側（crates/core/src/gen.rs）。ここから渡すのは、サービスの名前・モデル・頼み・長さだけ

/** Rust 側に頼む、1回の生成 */
export interface GenRunRequest {
  requestId: string
  convId: string
  service: string
  model: string
  prompt: string
  seconds?: number
  shape?: string
  /** 保存するときの名前 */
  name: string
  /** Tripo の選び方（画像は、その会話の添付の番号に直してある） */
  tripo?: TripoChoice
}

export interface GenRunResult {
  attachment: AttachmentRef
  /** 会社が知らせた料金（米ドル）。知らせなければ、無い（カタログの目安で数える） */
  costUsd?: number
  /** 一緒に返ってきた文（歌詞など） */
  text?: string
}

/** 生成の道具の窓口（デスクトップアプリでは、Rust 側と、エンジンの窓の描画） */
export interface GenPlatform {
  run(request: GenRunRequest, signal?: AbortSignal): Promise<GenRunResult>
  /** 画像の小さい写し（SVG を含む） */
  thumbnail?(base64: string, mime: string): Promise<string>
  /** 3D（glb）を4つの向きから描いた絵（2×2 の JPEG の data URL） */
  modelViews?(base64: string): Promise<string>
  /** 動画の4つの時点の絵（2×2 の JPEG の data URL） */
  videoFrames?(base64: string, mime: string): Promise<string>
}

/** 道具の名前と、道具の組（席の設定で、オン・オフする単位） */
export const GEN_TOOL: Record<GenKind, string> = { music: 'music_generate', '3d': 'model3d_generate', video: 'video_generate' }
export const GEN_GROUP: Record<GenKind, string> = { music: 'music', '3d': '3d', video: 'video' }
const MEDIA_OF: Record<GenKind, NonNullable<GeneratedImage['media']>> = { music: 'audio', '3d': 'model', video: 'video' }
const ID_PREFIX: Record<GenKind, string> = { music: 'snd', '3d': 'obj', video: 'vid' }
const EXT: Record<GenKind, string> = { music: 'mp3', '3d': 'glb', video: 'mp4' }
const MAX_PROMPT_CHARS = 2000

/** 会話の中での番号（snd1・obj1・vid1…） */
export const nextMediaId = (images: GeneratedImage[], kind: GenKind): string => {
  const prefix = ID_PREFIX[kind]
  const re = new RegExp(`^${prefix}(\\d+)$`)
  return `${prefix}${images.reduce((n, i) => Math.max(n, Number(re.exec(i.id)?.[1] ?? 0)), 0) + 1}`
}

/** いま使う、その種類のモデル：設定で選んだもの（キーがあれば）。無ければ、勧める順で、キーがある最初のもの */
export function currentGenModel(catalog: Catalog, settings: Pick<Settings, 'genModels'>, kind: GenKind, ready: (providerId: string) => boolean): GenModel | undefined {
  const usable = genModelsOf(catalog, kind).filter((m) => ready(m.providerId))
  return usable.find((m) => genModelKey(m) === settings.genModels?.[kind]) ?? usable[0]
}

const VIEW_NAMES = ['front', 'left', 'back', 'right'] as const
const TEXTURES = ['none', 'standard', 'detailed'] as const
const ANIMATION = /^preset:[a-z0-9_:]{1,60}$/

/**
 * AI が渡した、Tripo の選び方を読む（Rust の tripo.rs の check と同じ決まり）。
 * おかしければ error（AI に返す文）。画像は、まだ会話の画像の番号（img1 など）のまま
 */
export function readTripoChoice(model: GenModel, input: Record<string, unknown>): { choice: TripoChoice; error?: string } {
  const choice: TripoChoice = {}
  const bad = (what: string) => ({ choice, error: t.gen.tool.tripoBad(what) })
  if (!model.tripo) return { choice }
  // 四角い面は、P2 だけ（カタログに、四角い面の料金があるモデル）。面の数の範囲も、四角い面のものになる
  if (input.quad === true) {
    if (model.tripo.quad === undefined) return bad('quad')
    choice.quad = true
  } else if (input.quad !== undefined && input.quad !== false) return bad('quad')
  if (input.faceLimit !== undefined) {
    const range = choice.quad ? (model.tripo.quadFaceLimit ?? model.tripo.faceLimit) : model.tripo.faceLimit
    if (!range) return bad('faceLimit')
    if (typeof input.faceLimit !== 'number' || !Number.isInteger(input.faceLimit)) return bad('faceLimit')
    choice.faceLimit = Math.min(range.max, Math.max(range.min, input.faceLimit))
  }
  if (input.texture !== undefined) {
    if (!TEXTURES.includes(input.texture as (typeof TEXTURES)[number])) return bad('texture')
    choice.texture = input.texture as TripoChoice['texture']
  }
  if (input.image !== undefined) {
    if (typeof input.image !== 'string' || !input.image.trim()) return bad('image')
    choice.image = input.image.trim()
  }
  if (input.views !== undefined) {
    if (!input.views || typeof input.views !== 'object' || Array.isArray(input.views)) return bad('views')
    const views: NonNullable<TripoChoice['views']> = {}
    for (const [view, id] of Object.entries(input.views as Record<string, unknown>)) {
      if (!VIEW_NAMES.includes(view as (typeof VIEW_NAMES)[number]) || typeof id !== 'string' || !id.trim()) return bad('views')
      views[view as (typeof VIEW_NAMES)[number]] = id.trim()
    }
    if (Object.keys(views).length > 0) {
      if (!views.front || Object.keys(views).length < 2) return bad('views')
      if (choice.image) return bad('image')
      choice.views = views
    }
  }
  for (const flag of ['segment', 'retopology', 'rig'] as const) {
    if (input[flag] === true) choice[flag] = true
    else if (input[flag] !== undefined && input[flag] !== false) return bad(flag)
  }
  if (input.smartUv === true) {
    if (model.tripo.smartUv === undefined) return bad('smartUv')
    choice.smartUv = true
  } else if (input.smartUv !== undefined && input.smartUv !== false) return bad('smartUv')
  // 四角い面のあとは、骨と動きだけ（ほかの後処理は、三角の glb を返す）。Smart UV は、作ったものに直接かける（ほかの後処理と一緒にしない）
  if (choice.quad && (choice.segment || choice.retopology || choice.smartUv)) return bad('quad')
  if (choice.smartUv && (choice.segment || choice.retopology || choice.rig)) return bad('smartUv')
  if (input.retopologyFaces !== undefined) {
    if (typeof input.retopologyFaces !== 'number' || !Number.isInteger(input.retopologyFaces) || input.retopologyFaces < 500 || input.retopologyFaces > 20000) return bad('retopologyFaces')
    choice.retopologyFaces = input.retopologyFaces
  }
  if (input.animations !== undefined) {
    if (!Array.isArray(input.animations) || input.animations.length > 5 || !input.animations.every((a) => typeof a === 'string' && ANIMATION.test(a))) return bad('animations')
    if (input.animations.length > 0) {
      if (!choice.rig) return bad('animations')
      choice.animations = input.animations as string[]
    }
  }
  return { choice }
}

/** 承認の画面に出す、選び方の行（作り方・面・テクスチャ・後処理と、クレジットとドル） */
export function tripoPreview(model: GenModel, choice: TripoChoice): string[] {
  if (!model.tripo) return []
  const parts: string[] = []
  if (choice.views) parts.push(t.gen.tool.tripoViews(Object.entries(choice.views).map(([v, id]) => `${t.gen.tool.view[v] ?? v}=${id}`).join('、')))
  else if (choice.image) parts.push(t.gen.tool.tripoImage(choice.image))
  if (choice.quad) parts.push(t.gen.tool.tripoQuad)
  if (choice.faceLimit !== undefined) parts.push(t.gen.tool.tripoFaces(choice.faceLimit))
  if (choice.texture) parts.push(t.gen.tool.tripoTexture[choice.texture])
  if (choice.segment) parts.push(t.gen.tool.tripoSegment)
  if (choice.retopology) parts.push(t.gen.tool.tripoRetopology(choice.retopologyFaces))
  if (choice.rig) parts.push(t.gen.tool.tripoRig(choice.animations ?? []))
  if (choice.smartUv) parts.push(t.gen.tool.tripoSmartUv)
  const credits = tripoCredits(model.tripo, choice)
  return [...parts, t.gen.tool.tripoCredits(credits, credits * model.tripo.creditUsd)]
}

/** 作れなかった理由を、AI に返す文（と、画面に出す短い文）にする */
/** 0.6.52：Rust の生成の失敗の文に付く、もうかかった額の印（crates/core/src/gen.rs の CHARGED_TAG） */
const CHARGED_MARK = /\s*\[gen_charged=([0-9.eE+-]+|estimate)\]/

/**
 * 0.6.52：会社が受け付けたあとの失敗（時間切れ・取りに行けない・途中の段階の失敗・止めた）で、もうかかった額。
 * 額が分からなければ見込みの額（estimate）。かかっていなければ undefined
 */
export function chargedUsd(err: unknown, estimate: number): number | undefined {
  const m = CHARGED_MARK.exec(err instanceof Error ? err.message : String(err))
  if (!m) return undefined
  if (m[1] === 'estimate') return estimate
  const usd = Number(m[1])
  return Number.isFinite(usd) && usd >= 0 ? usd : estimate
}

export function genFailure(err: unknown): { content: string; summary: string } {
  const message = (err instanceof Error ? err.message : String(err)).replace(CHARGED_MARK, '')
  if (/gen_refused/.test(message)) return { content: `${t.gen.refused}\n${t.gen.tool.refusedNext}\n(${message.slice(0, 300)})`, summary: t.gen.refused }
  if (/gen_empty/.test(message)) return { content: `${t.gen.empty}\n(${message.slice(0, 300)})`, summary: t.gen.empty }
  if (/gen_timeout/.test(message)) return { content: t.gen.timeout, summary: t.gen.timeout }
  if (/gen_not_riggable/.test(message)) return { content: t.gen.tool.notRiggable, summary: t.gen.notRiggable }
  if (/gen_bad_image/.test(message)) return { content: t.gen.tool.badImage, summary: t.gen.tool.badImage }
  return { content: t.gen.tool.failed(message.slice(0, 400)), summary: t.gen.failedShort(message.slice(0, 200)) }
}

export function genToolSource(options: {
  platform: GenPlatform
  catalog: () => Catalog
  settings: () => Settings
  ready: (providerId: string) => boolean
  conv: (convId: string) => Conversation | undefined
  /** 添付の中身を読む（base64。小さい写しを作るため） */
  load: (convId: string, fileId: string) => Promise<string>
  add: (convId: string, make: (images: GeneratedImage[]) => GeneratedImage | null) => GeneratedImage | null
  budgetLeft: (convId: string, runId: string) => number | undefined
  now: () => number
}): ToolSource {
  const plan = (kind: GenKind, input: Record<string, unknown>): { model: GenModel; seconds?: number; price: number; tripo?: TripoChoice; tripoError?: string } | undefined => {
    const model = currentGenModel(options.catalog(), options.settings(), kind, options.ready)
    if (!model) return undefined
    const seconds = genSeconds(model, input.seconds)
    if (kind === '3d' && model.tripo) {
      // Tripo：選び方の分だけ、クレジットを足して数える
      const { choice, error } = readTripoChoice(model, input)
      return { model, price: tripoCredits(model.tripo, choice) * model.tripo.creditUsd, tripo: choice, ...(error ? { tripoError: error } : {}) }
    }
    return { model, ...(seconds !== undefined ? { seconds } : {}), price: genPrice(model, seconds) }
  }

  /** 会話の画像の番号（img1 など）を、添付の番号に直す。無ければ、その番号 */
  const attachmentOf = (convId: string, id: string): string | { missing: string } => {
    const found = options.conv(convId)?.images?.find((i) => i.id === id && i.media === undefined)
    return found ? found.file.id : { missing: id }
  }
  const resolveTripo = (convId: string, choice: TripoChoice): TripoChoice | { missing: string } => {
    const out: TripoChoice = { ...choice }
    if (choice.image) {
      const id = attachmentOf(convId, choice.image)
      if (typeof id !== 'string') return id
      out.image = id
    }
    if (choice.views) {
      const views: NonNullable<TripoChoice['views']> = {}
      for (const [view, image] of Object.entries(choice.views)) {
        const id = attachmentOf(convId, image)
        if (typeof id !== 'string') return id
        views[view as keyof typeof views] = id
      }
      out.views = views
    }
    return out
  }
  /** Tripo の選び方の、引数の形（モデルが Tripo のときだけ、見せる） */
  const tripoSchema = (model: GenModel | undefined): Record<string, unknown> => {
    if (!model?.tripo) return {}
    const imageId = { type: 'string', description: t.gen.tool.tripoArgs.imageId }
    return {
      image: { ...imageId, description: t.gen.tool.tripoArgs.image },
      views: { type: 'object', description: t.gen.tool.tripoArgs.views, properties: { front: imageId, left: imageId, back: imageId, right: imageId } },
      ...(model.tripo.faceLimit ? { faceLimit: { type: 'integer', minimum: model.tripo.faceLimit.min, maximum: model.tripo.faceLimit.max, description: t.gen.tool.tripoArgs.faceLimit } } : {}),
      texture: { type: 'string', enum: [...TEXTURES], description: t.gen.tool.tripoArgs.texture },
      segment: { type: 'boolean', description: t.gen.tool.tripoArgs.segment },
      retopology: { type: 'boolean', description: t.gen.tool.tripoArgs.retopology },
      retopologyFaces: { type: 'integer', minimum: 500, maximum: 20000, description: t.gen.tool.tripoArgs.retopologyFaces },
      rig: { type: 'boolean', description: t.gen.tool.tripoArgs.rig },
      animations: { type: 'array', items: { type: 'string' }, maxItems: 5, description: t.gen.tool.tripoArgs.animations },
      ...(model.tripo.quad !== undefined ? { quad: { type: 'boolean', description: t.gen.tool.tripoArgs.quad } } : {}),
      ...(model.tripo.smartUv !== undefined ? { smartUv: { type: 'boolean', description: t.gen.tool.tripoArgs.smartUv } } : {}),
    }
  }

  const toolOf = (kind: GenKind): AppTool => ({
    spec: {
      name: GEN_TOOL[kind],
      title: t.gen.tool.title[kind],
      group: GEN_GROUP[kind],
      description: t.gen.tool.description[kind],
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: t.gen.tool.promptArg[kind] },
          ...(kind !== '3d' ? { seconds: { type: 'integer', description: t.gen.tool.secondsArg } } : {}),
          ...(kind === '3d' ? tripoSchema(plan(kind, {})?.model) : {}),
        },
        required: ['prompt'],
      },
    },
    // お金がかかるので、毎回、値段と中身を見せて、人が決める
    approval: 'ask',
    price: (input) => plan(kind, input)?.price,
    preview: (input) => {
      const p = plan(kind, input)
      const lines = [String(input.prompt ?? '').trim()]
      if (p) {
        lines.push('', t.gen.tool.previewModel(p.model.label))
        const length = p.seconds ?? p.model.fixedSeconds
        if (length !== undefined && !p.model.tripo) lines.push(t.gen.tool.previewSeconds(length, p.seconds === undefined))
        if (p.tripo) lines.push(...tripoPreview(p.model, p.tripo))
        lines.push(t.gen.previewLicense(p.model.license))
      }
      return lines.join('\n')
    },
    precheck: (input, ctx) => {
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
      if (!prompt) return { content: t.gen.tool.noPrompt, isError: true }
      const p = plan(kind, input)
      if (!p) return { content: t.gen.tool.noModel[kind], isError: true, summary: t.gen.noModel[kind] }
      if (p.tripoError) return { content: p.tripoError, isError: true }
      if (p.tripo) {
        const resolved = resolveTripo(ctx.convId, p.tripo)
        if ('missing' in resolved) return { content: t.gen.tool.noImage(resolved.missing), isError: true }
      }
      if ((options.conv(ctx.convId)?.images?.length ?? 0) >= MAX_IMAGES) return { content: t.images.tool.tooMany, isError: true }
      const left = leftOf(options.budgetLeft(ctx.convId, ctx.runId), ctx.budgetLeft)
      if (left !== undefined && p.price > left) return { content: t.gen.tool.overBudget, isError: true, summary: t.gen.overBudget }
      return undefined
    },
    run: async (input, ctx) => {
      const p = plan(kind, input)
      if (!p) return { content: t.gen.tool.noModel[kind], isError: true }
      if (p.tripoError) return { content: p.tripoError, isError: true }
      const tripo = p.tripo ? resolveTripo(ctx.convId, p.tripo) : undefined
      if (tripo && 'missing' in tripo) return { content: t.gen.tool.noImage(tripo.missing), isError: true }
      const prompt = String(input.prompt ?? '').trim().slice(0, MAX_PROMPT_CHARS)
      const reserved = nextMediaId(options.conv(ctx.convId)?.images ?? [], kind)
      let made: GenRunResult
      try {
        made = await options.platform.run(
          {
            requestId: `gen-${ctx.runId}-${ctx.entryId}-${reserved}-${options.now()}`,
            convId: ctx.convId,
            service: p.model.service,
            model: p.model.id,
            prompt,
            ...(p.seconds !== undefined ? { seconds: p.seconds } : {}),
            // 四角い面（Tripo P2）は、FBX で届く
            name: `${reserved}.${p.tripo?.quad ? 'fbx' : EXT[kind]}`,
            ...(tripo ? { tripo } : {}),
          },
          ctx.signal,
        )
      } catch (err) {
        // 0.6.52：受け付けられたあとの失敗・停止は、もうかかった額を数える（止めても、会社の側の仕事は止まらない）
        const charged = chargedUsd(err, p.price)
        if (ctx.signal?.aborted) {
          if (charged === undefined) throw err
          return { ...genFailure(err), isError: true, costUsd: charged }
        }
        return { ...genFailure(err), isError: true, ...(charged !== undefined ? { costUsd: charged } : {}) }
      }
      // 料金は、ここで確定する（写しを作れなくても、作った分は、かかっている）
      const costUsd = made.costUsd ?? p.price
      let thumb: string | undefined
      try {
        if (kind === '3d' && options.platform.modelViews) thumb = await options.platform.modelViews(await options.load(ctx.convId, made.attachment.id))
        if (kind === 'video' && options.platform.videoFrames) thumb = await options.platform.videoFrames(await options.load(ctx.convId, made.attachment.id), made.attachment.mime)
      } catch {
        // 描けない環境（WebGL が無いなど）では、写し無しで続ける（確認では、人が確かめる）
        thumb = undefined
      }
      const item = options.add(ctx.convId, (images) => ({
        id: nextMediaId(images, kind),
        file: made.attachment,
        prompt,
        model: p.model.label,
        media: MEDIA_OF[kind],
        ...(p.seconds !== undefined ? { seconds: p.seconds } : p.model.fixedSeconds !== undefined ? { seconds: p.model.fixedSeconds } : {}),
        ...(thumb ? { thumb } : {}),
        ...(made.text ? { text: made.text.slice(0, 2000) } : {}),
        costUsd,
        ...(made.costUsd === undefined ? { estimated: true } : {}),
        runId: ctx.runId,
        entryId: ctx.entryId,
        createdAt: options.now(),
      }))
      if (!item) return { content: t.gen.tool.failed('conversation not found'), isError: true, costUsd }
      return { content: t.gen.tool.done(item.id, made.attachment.name), costUsd, summary: prompt.slice(0, 80), ref: { kind: 'image', id: item.id } }
    },
  })

  const kinds: GenKind[] = ['music', '3d', 'video']
  return {
    tools: (_conv, _seat, groups) => kinds.filter((k) => groups.includes(GEN_GROUP[k]) && plan(k, {})).map(toolOf),
  }
}
