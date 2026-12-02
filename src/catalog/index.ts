import { AGENT_PROVIDER_ID, googleSearchPerPrompt, vendorOfSeat, type ModelInfo, type ReviewerChoice, type Seat } from '../engine'
import bundled from '../../catalog/catalog.json'
import {
  CATALOG_FORMAT,
  GEN_KINDS,
  IMAGE_QUALITIES,
  IMAGE_SIZES,
  type CacheRate,
  type Catalog,
  type GenKind,
  type GenModel,
  type ImageModel,
  type ImageQuality,
  type ImageSize,
  type OutputLimits,
  type RoleTemplate,
  type TripoChoice,
  type TripoPrices,
} from './types'

export * from './types'

// ---- 読み込みと検査 ----

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isString = (v: unknown): v is string => typeof v === 'string' && v.length > 0

function fail(message: string): never {
  throw new Error(`catalog: ${message}`)
}

const isPrice = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** 画像のモデルの一覧を読む。形が違うものがあれば、例外を投げる */
export function parseImageModels(input: unknown): ImageModel[] {
  if (!Array.isArray(input)) fail('bad images')
  return input.map((m) => {
    if (!isObject(m) || !isString(m.providerId) || !isString(m.id) || !isString(m.label)) fail('bad image model')
    if (m.api !== 'openai-images' && m.api !== 'google-interactions' && m.api !== 'gen') fail('bad image api')
    if (m.api === 'gen' && (!isString(m.service) || !GEN_IMAGE_SERVICES.includes(m.service))) fail('bad image service')
    if (m.license !== undefined && (!isString(m.license) || m.license.length > 600)) fail('bad image license')
    if (!isObject(m.sizes) || !isObject(m.qualities)) fail('bad image options')
    const sizes: ImageModel['sizes'] = {}
    for (const key of IMAGE_SIZES) {
      const value = (m.sizes as Record<string, unknown>)[key]
      if (value === undefined) continue
      if (!isString(value) || !/^[0-9a-zA-Z:x]{1,20}$/.test(value)) fail('bad image size')
      sizes[key] = value
    }
    const qualities: ImageModel['qualities'] = {}
    for (const key of IMAGE_QUALITIES) {
      const q = (m.qualities as Record<string, unknown>)[key]
      if (q === undefined) continue
      if (!isObject(q) || !isString(q.value) || !/^[0-9a-zA-Z.]{1,20}$/.test(q.value) || !isPrice(q.price)) fail('bad image quality')
      qualities[key] = { value: q.value, price: q.price }
    }
    if (Object.keys(sizes).length === 0 || Object.keys(qualities).length === 0) fail('empty image options')
    let rates: ImageModel['rates']
    if (m.rates !== undefined) {
      if (!isObject(m.rates) || !isPrice(m.rates.textIn) || !isPrice(m.rates.imageIn) || !isPrice(m.rates.imageOut)) fail('bad image rates')
      if (m.rates.textOut !== undefined && !isPrice(m.rates.textOut)) fail('bad image rates')
      rates = { textIn: m.rates.textIn, imageIn: m.rates.imageIn, imageOut: m.rates.imageOut, ...(m.rates.textOut !== undefined ? { textOut: m.rates.textOut as number } : {}) }
    }
    return {
      providerId: m.providerId,
      id: m.id,
      label: m.label,
      api: m.api,
      ...(m.api === 'gen' ? { service: m.service as string } : {}),
      sizes,
      qualities,
      // 生成の道具の画像は、元の画像を渡しての直しに対応していない（ここでは使わない）
      ...(m.edit === true && m.api !== 'gen' ? { edit: true } : {}),
      ...(rates ? { rates } : {}),
      ...(isString(m.license) ? { license: m.license } : {}),
    }
  })
}

/** 画像の生成の道具の、Rust 側の宛先の名前（ここに無い名前は、読まない） */
export const GEN_IMAGE_SERVICES = ['recraft', 'bfl', 'xai-image']
/** 音楽・3D・動画の、Rust 側の宛先の名前 */
export const GEN_SERVICES: Record<GenKind, string[]> = { music: ['google-lyria', 'elevenlabs-music'], '3d': ['tripo', 'meshy'], video: ['xai-video'] }

const isSeconds = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 600

/** 音楽・3D・動画のモデルの一覧を読む。形が違うものがあれば、例外を投げる */
export function parseGenModels(input: unknown): GenModel[] {
  if (!Array.isArray(input)) fail('bad generators')
  return input.map((m) => {
    if (!isObject(m) || !isString(m.providerId) || !isString(m.id) || !isString(m.label) || !isString(m.service)) fail('bad generator')
    if (!GEN_KINDS.includes(m.kind as GenKind)) fail('bad generator kind')
    const kind = m.kind as GenKind
    if (!GEN_SERVICES[kind].includes(m.service)) fail('bad generator service')
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(m.id)) fail('bad generator id')
    if (!isPrice(m.price) || (m.per !== 'call' && m.per !== 'second')) fail('bad generator price')
    if (!isString(m.license) || m.license.length > 600) fail('bad generator license')
    let seconds: GenModel['seconds']
    if (m.seconds !== undefined) {
      const s = m.seconds
      if (!isObject(s) || !isSeconds(s.min) || !isSeconds(s.max) || !isSeconds(s.default) || s.min > s.max || s.default < s.min || s.default > s.max) fail('bad generator seconds')
      seconds = { min: s.min, max: s.max, default: s.default }
    }
    if (m.per === 'second' && !seconds) fail('bad generator seconds')
    if (m.fixedSeconds !== undefined && !isSeconds(m.fixedSeconds)) fail('bad generator seconds')
    if (m.tripo !== undefined && m.service !== 'tripo') fail('bad generator tripo')
    const tripo = m.tripo !== undefined ? parseTripoPrices(m.tripo) : undefined
    return {
      kind,
      providerId: m.providerId,
      service: m.service,
      id: m.id,
      label: m.label,
      price: m.price,
      per: m.per,
      ...(seconds ? { seconds } : {}),
      ...(typeof m.fixedSeconds === 'number' ? { fixedSeconds: m.fixedSeconds } : {}),
      license: m.license,
      ...(tripo ? { tripo } : {}),
    }
  })
}

/** キャッシュの単価の倍率を読む。0 以上、10 以下の数だけ */
export function parseCacheRates(input: unknown): Record<string, CacheRate> {
  if (!isObject(input)) fail('bad cacheRates')
  const out: Record<string, CacheRate> = {}
  for (const [vendor, value] of Object.entries(input)) {
    if (!isObject(value)) fail('bad cache rate')
    const rate: CacheRate = {}
    for (const key of ['read', 'write'] as const) {
      const v = value[key]
      if (v === undefined) continue
      if (!isPrice(v) || v > 10) fail('bad cache rate')
      rate[key] = v
    }
    out[vendor] = rate
  }
  return out
}

const isTokenCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 256 && v <= 1_000_000

/** 出力上限の目安を読む */
export function parseOutputLimits(input: unknown): OutputLimits {
  if (!isObject(input) || !isTokenCount(input.default) || !isTokenCount(input.reasoning)) fail('bad outputLimits')
  const models = input.models === undefined ? [] : input.models
  if (!Array.isArray(models)) fail('bad outputLimits models')
  return {
    default: input.default,
    reasoning: input.reasoning,
    models: models.map((m) => {
      if (!isObject(m) || !isString(m.match) || !isTokenCount(m.tokens)) fail('bad output limit')
      return { match: m.match.toLowerCase(), tokens: m.tokens }
    }),
  }
}

/**
 * 設定ファイルの中身を検査して、カタログとして読む。形が違えば例外を投げる
 * （壊れた設定ファイルや、知らない書式の設定ファイルを使わないため）。0.5.4 から、同梱の1つのファイルだけを読む
 */
export function parseCatalog(input: unknown): Catalog {
  const raw = typeof input === 'string' ? (JSON.parse(input) as unknown) : input
  if (!isObject(raw)) fail('not an object')
  if (raw.format !== CATALOG_FORMAT) fail(`unsupported format: ${String(raw.format)}`)
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 1) fail('bad revision')
  if (!isString(raw.updatedAt)) fail('bad updatedAt')
  if (!Array.isArray(raw.templates)) fail('missing templates')

  const templates: RoleTemplate[] = raw.templates.map((tpl) => {
    if (!isObject(tpl) || !isString(tpl.id) || !isString(tpl.label) || typeof tpl.description !== 'string') fail('bad template')
    if (tpl.mode !== 'debate' && tpl.mode !== 'pipeline' && tpl.mode !== 'manager') fail(`bad template mode: ${String(tpl.id)}`)
    if (!Array.isArray(tpl.seats) || tpl.seats.length === 0) fail(`bad template seats: ${String(tpl.id)}`)
    const seats = tpl.seats.map((s) => {
      if (!isObject(s) || !isString(s.name) || typeof s.role !== 'string') fail(`bad template seat: ${String(tpl.id)}`)
      return {
        name: s.name,
        role: s.role,
        ...(s.webSearch === true ? { webSearch: true } : {}),
        ...(s.agent === true ? { agent: true } : {}),
        ...(s.reviewer === true ? { reviewer: true } : {}),
      }
    })
    return { id: tpl.id, label: tpl.label, description: tpl.description, mode: tpl.mode, ...(typeof tpl.parallel === 'boolean' ? { parallel: tpl.parallel } : {}), seats }
  })

  // Web 検索の料金（無くてもよい）。0 以上の数だけを読む
  let searchPrices: Record<string, number> | undefined
  if (raw.searchPrices !== undefined) {
    if (!isObject(raw.searchPrices)) fail('bad searchPrices')
    const entries = Object.entries(raw.searchPrices).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v >= 0) as [string, number][]
    if (entries.length !== Object.keys(raw.searchPrices).length) fail('bad search price')
    if (entries.length > 0) searchPrices = Object.fromEntries(entries)
  }

  // 画像を作るモデル・生成の道具・キャッシュの単価の倍率・出力上限の目安（無くてもよい）
  const images = raw.images !== undefined ? parseImageModels(raw.images) : undefined
  const generators = raw.generators !== undefined ? parseGenModels(raw.generators) : undefined
  const cacheRates = raw.cacheRates !== undefined ? parseCacheRates(raw.cacheRates) : undefined
  const outputLimits = raw.outputLimits !== undefined ? parseOutputLimits(raw.outputLimits) : undefined

  return {
    format: CATALOG_FORMAT,
    revision: raw.revision,
    updatedAt: raw.updatedAt,
    templates,
    ...(searchPrices ? { searchPrices } : {}),
    ...(images && images.length > 0 ? { images } : {}),
    ...(generators && generators.length > 0 ? { generators } : {}),
    ...(cacheRates ? { cacheRates } : {}),
    ...(outputLimits ? { outputLimits } : {}),
  }
}

// ---- アプリに入れてある値（カタログに書いていないときに使う） ----

/**
 * Web 検索1回あたりの料金（米ドル）。各社の公式の料金表で確かめた値（2026-11）。カタログに書いてあれば、そちらを使う。
 * - OpenAI：1,000回あたり10ドル ／ Anthropic：1,000回あたり10ドル ／ DeepSeek：1,000回あたり0.75ドル
 * - Google：Gemini 3 以降は、検索の言葉1つごとに、1,000回あたり14ドル（毎月の無料枠を超えたぶん）。
 *   Gemini 2.5 以前は、検索を使った呼び出し1回ごとに、1,000回あたり35ドル（'google.perPrompt'）。モデルの世代で、使い分ける
 */
export const BUILTIN_SEARCH_PRICES: Record<string, number> = { openai: 0.01, anthropic: 0.01, google: 0.014, 'google.perPrompt': 0.035, deepseek: 0.00075 }

/** Google の、検索を使った呼び出し1回ごとに数える世代（Gemini 2.5 以前）の料金の、カタログでの名前 */
export const GOOGLE_PER_PROMPT = 'google.perPrompt'

/** その席の検索の料金が、「検索を使った呼び出し1回ごと」か（そうでなければ、検索1回ごと） */
export const searchBilledPerPrompt = (providerId: string, modelId?: string): boolean => providerId === 'google' && !!modelId && googleSearchPerPrompt(modelId)

/** その接続先（とモデル）の、検索1回あたりの料金。分からなければ undefined */
export const searchPriceOf = (catalog: Catalog, providerId: string, modelId?: string): number | undefined => {
  const key = searchBilledPerPrompt(providerId, modelId) ? GOOGLE_PER_PROMPT : providerId
  return catalog.searchPrices?.[key] ?? BUILTIN_SEARCH_PRICES[key]
}

/** 「Web 検索」を最初からオンにする席の名前（カタログに指定が無いときの決まり） */
const SEARCH_SEAT_NAMES = ['調査係']

/** 「開発：マネージャー＋エージェント＋別の会社のレビュー」の、席の役割の指示 */
const DEV_ROLES = {
  manager:
    'あなたは開発チームの責任者です。ユーザーの依頼を、コーディングエージェントが1つずつ仕上げられる大きさのタスクに分けてください。指示書には、目的・触ってよい範囲・完成の条件（どのテストが通ればよいか）を、省略せずに書いてください。確認では、差分とテストの結果を見て、完成の条件を満たしているかを判定してください。',
  worker: 'あなたは実装の担当です。指示書の範囲だけを、小さく確実に変更してください。関係のない書き換えや、依存物の追加は、しないでください。',
  reviewer: 'あなたはレビューの担当です。差分を読み、間違い・抜け・危ない書き方・テストの不足を、ファイルの場所を添えて指摘してください。',
}

export const DEV_AGENT_ID = 'dev-agent-review'
const DEV_AGENT_LABEL = '開発：マネージャー＋エージェント＋別の会社のレビュー'
const DEV_AGENT_DESCRIPTION =
  'マネージャーが計画を立て、コーディングエージェント（Claude Code など）が作業場所のコピーで実装し、別の会社のモデルが差分を見直します。作業場所（git のリポジトリ）と、エージェントの登録が要ります。モデルは、AI ごとに、あなたが選びます。'

/** アプリに入れてあるテンプレート（カタログに同じ ID があれば、カタログの側を使う）。モデルは決めない（席の名前と役割だけ） */
const BUILTIN_TEMPLATE: RoleTemplate = {
  id: DEV_AGENT_ID,
  label: DEV_AGENT_LABEL,
  description: DEV_AGENT_DESCRIPTION,
  mode: 'manager',
  parallel: true,
  seats: [
    { name: 'マネージャー', role: DEV_ROLES.manager },
    { name: '実装係', role: DEV_ROLES.worker, agent: true },
    { name: 'レビュー係', role: DEV_ROLES.reviewer, reviewer: true },
  ],
}

/**
 * カタログに、アプリに入れてある決まりを重ねる：
 * - テンプレートの「調査係」の席は、Web 検索をオンにする（カタログの側で webSearch を書いていれば、そちらが先）
 * - 「開発：マネージャー＋エージェント＋別の会社のレビュー」のテンプレートを足す
 */
export function withBuiltins(catalog: Catalog): Catalog {
  const patch = <T extends { name: string; webSearch?: boolean }>(seat: T): T =>
    seat.webSearch === undefined && SEARCH_SEAT_NAMES.includes(seat.name) ? { ...seat, webSearch: true } : seat
  return {
    ...catalog,
    templates: [
      ...catalog.templates.map((tpl) => ({ ...tpl, seats: tpl.seats.map(patch) })),
      ...(catalog.templates.some((tpl) => tpl.id === DEV_AGENT_ID) ? [] : [BUILTIN_TEMPLATE]),
    ],
  }
}

// ---- 画像を作るモデル ----

/** アプリに同梱の、画像のモデルの一覧 */
export const BUNDLED_IMAGE_MODELS: ImageModel[] = parseImageModels((bundled as { images?: unknown }).images ?? [])

/** いまのカタログの、画像のモデル（勧める順） */
export const imageModelsOf = (catalog: Catalog): ImageModel[] => catalog.images ?? BUNDLED_IMAGE_MODELS

export const imageModelKey = (model: Pick<ImageModel, 'providerId' | 'id'>): string => `${model.providerId}:${model.id}`

/** そのモデルで選べる品質のうち、頼まれたものに、いちばん近いもの（頼まれた品質が無ければ、それより低いもの。それも無ければ、いちばん低いもの） */
export function pickImageQuality(model: ImageModel, wanted: ImageQuality): ImageQuality {
  const have = IMAGE_QUALITIES.filter((q) => model.qualities[q])
  const at = IMAGE_QUALITIES.indexOf(wanted)
  return [...have].reverse().find((q) => IMAGE_QUALITIES.indexOf(q) <= at) ?? have[0]
}

/** そのモデルで選べる大きさ（頼まれたものが無ければ、正方形か、最初にあるもの） */
export function pickImageSize(model: ImageModel, wanted: ImageSize): ImageSize {
  if (model.sizes[wanted]) return wanted
  return model.sizes.square ? 'square' : IMAGE_SIZES.find((s) => model.sizes[s])!
}

/** 1枚あたりの値段の目安（米ドル） */
/**
 * 0.6.10（E2）：考えるモデル（Google の画像）が、1枚で考える・読むトークンの見込み（多めの目安。本物の試しで、考えたぶんは 1枚 約 1,300 トークン）。
 * 考えたぶんは文字の出力の単価、読むぶん（頼みの文と、元にする画像 2枚くらい）は入力の単価で、1枚の値段に足す
 */
export const IMAGE_THINKING_TOKENS = 2000
export const IMAGE_INPUT_TOKENS = 3000

/** 1枚の値段の見込み（カタログの1枚の値段。考えるモデルは、考える・読むぶんを足す） */
export const imagePrice = (model: ImageModel, quality: ImageQuality): number => {
  const base = model.qualities[pickImageQuality(model, quality)]!.price
  const r = model.rates
  if (!r?.textOut) return base
  return base + (IMAGE_THINKING_TOKENS * r.textOut + IMAGE_INPUT_TOKENS * r.imageIn) / 1_000_000
}

// ---- 音楽・3D・動画を作るモデル ----

export const BUNDLED_GEN_MODELS: GenModel[] = parseGenModels((bundled as { generators?: unknown }).generators ?? [])

/** いまのカタログの、その種類のモデル（勧める順） */
export const genModelsOf = (catalog: Catalog, kind: GenKind): GenModel[] => (catalog.generators ?? BUNDLED_GEN_MODELS).filter((m) => m.kind === kind)

export const genModelKey = (model: Pick<GenModel, 'providerId' | 'id'>): string => `${model.providerId}:${model.id}`

/** 長さ（秒）を、そのモデルで選べる範囲に収める。選べないモデルは undefined */
export function genSeconds(model: GenModel, wanted: unknown): number | undefined {
  if (!model.seconds) return undefined
  const n = typeof wanted === 'number' && Number.isFinite(wanted) ? Math.round(wanted) : model.seconds.default
  return Math.min(model.seconds.max, Math.max(model.seconds.min, n))
}

/** 1回あたりの値段の目安（米ドル） */
/** Tripo のクレジットの表を読む */
function parseTripoPrices(input: unknown): TripoPrices {
  if (!isObject(input)) fail('bad tripo prices')
  const credits = (v: unknown): number => (isPrice(v) && v <= 10000 ? v : fail('bad tripo credits'))
  const pair = (v: unknown): [number, number] => (Array.isArray(v) && v.length === 2 ? [credits(v[0]), credits(v[1])] : fail('bad tripo credits'))
  if (!isPrice(input.creditUsd) || input.creditUsd > 1) fail('bad tripo credit price')
  const range = (f: unknown): { min: number; max: number } => {
    if (!isObject(f) || !Number.isInteger(f.min) || !Number.isInteger(f.max) || (f.min as number) < 1 || (f.min as number) > (f.max as number)) fail('bad tripo face limit')
    return { min: f.min as number, max: f.max as number }
  }
  const faceLimit = input.faceLimit !== undefined ? range(input.faceLimit) : undefined
  const quadFaceLimit = input.quadFaceLimit !== undefined ? range(input.quadFaceLimit) : undefined
  return {
    creditUsd: input.creditUsd,
    text: pair(input.text),
    image: pair(input.image),
    multiview: pair(input.multiview),
    detailed: credits(input.detailed),
    segment: credits(input.segment),
    retopology: credits(input.retopology),
    rigCheck: credits(input.rigCheck),
    rig: credits(input.rig),
    retarget: credits(input.retarget),
    ...(faceLimit ? { faceLimit } : {}),
    ...(input.quad !== undefined ? { quad: credits(input.quad) } : {}),
    ...(quadFaceLimit ? { quadFaceLimit } : {}),
    ...(input.smartUv !== undefined ? { smartUv: credits(input.smartUv) } : {}),
  }
}

/** Tripo の選び方の、クレジット（作り方・テクスチャ・後処理の足し算。動きは1つごと） */
export function tripoCredits(prices: TripoPrices, choice: TripoChoice): number {
  const way = choice.views && Object.keys(choice.views).length > 0 ? prices.multiview : choice.image ? prices.image : prices.text
  let credits = choice.texture === 'none' ? way[0] : way[1]
  if (choice.texture === 'detailed') credits += prices.detailed
  if (choice.segment) credits += prices.segment
  if (choice.retopology) credits += prices.retopology
  if (choice.rig) credits += prices.rigCheck + prices.rig + prices.retarget * (choice.animations?.length ?? 0)
  if (choice.quad) credits += prices.quad ?? 0
  if (choice.smartUv) credits += prices.smartUv ?? 0
  return credits
}

export const genPrice = (model: GenModel, seconds?: number): number => (model.per === 'second' ? model.price * (seconds ?? model.seconds?.default ?? 1) : model.price)

// ---- キャッシュの単価と、出力上限の目安 ----

const EXTRAS = bundled as { cacheRates?: unknown; outputLimits?: unknown }
export const BUNDLED_CACHE_RATES: Record<string, CacheRate> = parseCacheRates(EXTRAS.cacheRates ?? {})
export const BUNDLED_OUTPUT_LIMITS: OutputLimits = parseOutputLimits(EXTRAS.outputLimits)

/**
 * モデルの情報に、キャッシュの単価を足す。モデルの一覧に載っていれば、そのまま。
 * 載っていなければ、カタログの倍率（会社ごと）×入力の単価。倍率も無ければ、足さない（ふつうの入力と同じ単価で数える）
 */
export function withCachePrices<T extends ModelInfo>(info: T | undefined, vendor: string | undefined, catalog: Catalog): T | undefined {
  if (!info || info.promptPrice === undefined || !vendor) return info
  const rate = (catalog.cacheRates ?? BUNDLED_CACHE_RATES)[vendor]
  if (!rate) return info
  return {
    ...info,
    ...(info.cacheReadPrice === undefined && rate.read !== undefined ? { cacheReadPrice: info.promptPrice * rate.read } : {}),
    ...(info.cacheWritePrice === undefined && rate.write !== undefined ? { cacheWritePrice: info.promptPrice * rate.write } : {}),
  }
}

/**
 * そのモデルの、出力上限の目安（設定で「自動」にしているときに使う）。
 * モデルの名前で決まるものが先。無ければ、考えるタイプか、ふつうか
 */
export function autoOutputLimit(catalog: Catalog, modelId: string, reasoning?: boolean): number {
  const limits = catalog.outputLimits ?? BUNDLED_OUTPUT_LIMITS
  const id = modelId.toLowerCase()
  const named = limits.models?.find((m) => id.includes(m.match))
  return named?.tokens ?? (reasoning ? limits.reasoning : limits.default)
}

/** アプリに同梱した設定（0.5.4 から、これだけを使う） */
export const BUNDLED_CATALOG: Catalog = parseCatalog(bundled)

// ---- 使える接続先とモデル ----

/** カタログの外から渡す、いまの状況 */
export interface CatalogContext {
  /** 接続先ID → その接続先のモデル一覧（取得済みのものだけ） */
  models: Record<string, ModelInfo[] | undefined>
  /** その接続先が、いま使えるか（キーが登録済みか、キーが要らないか） */
  usable(providerId: string): boolean
  /** 接続先を試す順（OpenRouter を先にするなど） */
  providerOrder: string[]
}

/**
 * 「別の会社のレビュー」を、作業ごとに自動で選ぶときの候補：会社ごとに1つ。
 * 0.5.4 から、アプリがモデルを決め打ちにしない。候補は、利用者が選んだものだけ：
 * - この会話の席で、利用者が選んだ API のモデル（キーが使えるもの）
 * - ログインしてある CLI（契約で動く席）の、既定のモデル（0.6.52 から、定額と分かるものだけ）
 * preferCli（席が全部、契約の席とエージェント）のときは、CLI を先にする（契約だけで動かしている会話で、API の料金をかけない）。
 * エンジンは、この中から、作業者と違う会社の最初のものを選ぶ
 */
export function reviewerChoices(seats: Pick<Seat, 'providerId' | 'modelId'>[], ctx: CatalogContext, options: { preferCli?: boolean } = {}): ReviewerChoice[] {
  const api: ReviewerChoice[] = []
  for (const seat of seats) {
    if (!seat.modelId || seat.providerId === AGENT_PROVIDER_ID || seat.providerId === 'cli' || !ctx.usable(seat.providerId)) continue
    const vendor = vendorOfSeat(seat)
    if (vendor) api.push({ providerId: seat.providerId, modelId: seat.modelId, vendor })
  }
  // CLI の既定のモデル（無印）を使う
  const cli: ReviewerChoice[] = []
  for (const model of ctx.models.cli ?? []) {
    if (model.id.includes(':')) continue
    const seat = { providerId: 'cli', modelId: model.id }
    const vendor = vendorOfSeat(seat)
    // Cursor の auto などは、どの会社のモデルか分からないので、「別の会社」の候補にしない
    if (!vendor || vendor === 'cursor' || vendor === 'opencode') continue
    // 0.6.52：自動で選ぶのは、定額と分かる CLI だけ（API キーでログインした CLI・分からない CLI は、利用者が選ばない限り使わない）
    if (model.billing !== 'plan') continue
    cli.push({ ...seat, vendor })
  }
  const out: ReviewerChoice[] = []
  for (const choice of options.preferCli ? [...cli, ...api] : [...api, ...cli]) if (!out.some((c) => c.vendor === choice.vendor)) out.push(choice)
  return out
}

// ---- 席のモデルについてのお知らせ（新しい版・一覧から消えた・提供終了が近い） ----

/** 提供終了が「近い」とみなす日数 */
export const RETIRING_SOON_DAYS = 90

export interface NewerVersion {
  modelId: string
}

export interface SeatAdvice {
  /** その接続先のモデル一覧から消えた */
  removed: boolean
  /** 提供終了が近い（または過ぎた）日付（各社の一覧に書いてあるときだけ） */
  retiresOn?: string
  /** 同じ系列の、新しい版（名前で見つけたもの。決められないときは、書かない） */
  newer?: NewerVersion
}

export const NO_ADVICE: SeatAdvice = { removed: false }

const daysUntil = (date: string, now: number): number => (Date.parse(`${date}T00:00:00Z`) - now) / 86_400_000

/** モデルの名前を分けたもの：系列（版の番号と日付を除いた名前）・版の番号・日付が付いていたか */
export interface ModelName {
  stem: string
  version: number[]
  dated: boolean
}

/**
 * モデルの名前を、系列と版の番号に分ける（0.5.4。カタログの系列の代わり）。版の番号が無い名前は undefined。
 * - 区切り（- _ / : . @ と空白）で分ける。文字のあとに数字が付いたもの（qwen3・o4・v2）は、分ける。数字が先のもの（4o・70b）は、名前の一部
 * - 日付（4桁以上の数・0 で始まる数と、そのあとに続く数）は、版の番号に入れない
 * 例：claude-3-5-sonnet-20241022 と claude-sonnet-4-5 は、どちらも系列 claude-sonnet（版 3.5 と 4.5）
 */
export function splitModelName(id: string): ModelName | undefined {
  const words = id.toLowerCase().split(/[-_/:.@\s]+/).filter(Boolean)
  const stem: string[] = []
  const version: number[] = []
  let dated = false
  let inDate = false
  for (const word of words) {
    const joined = /^([a-z]+)(\d+)$/.exec(word)
    const parts = joined ? (joined[1] === 'v' ? [joined[2]] : [joined[1], joined[2]]) : [word]
    for (const part of parts) {
      if (/^\d+$/.test(part)) {
        if (inDate || part.length >= 4 || (part.length >= 2 && part.startsWith('0'))) {
          dated = true
          inDate = true
          continue
        }
        version.push(Number(part))
      } else {
        inDate = false
        stem.push(part)
      }
    }
  }
  if (version.length === 0 || stem.length === 0) return undefined
  return { stem: stem.join('-'), version, dated }
}

/** 版の番号を比べる（大きいほうが新しい。[5] < [5, 1]） */
function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 同じ接続先の一覧の中で、同じ系列の、いちばん新しい版（名前で決める）。
 * いちばん新しい版の名前が2つ以上あるとき（日付違いなど）は、日付の付いていない名前が1つだけなら、それ。
 * それでも決められなければ、勧めない（あいまいなものは、いままでの「新着」の印だけ）
 */
export function newerByName(modelId: string, list: ModelInfo[]): string | undefined {
  const own = splitModelName(modelId)
  if (!own) return undefined
  let best: { id: string; name: ModelName }[] = []
  for (const model of list) {
    if (model.id === modelId) continue
    const name = splitModelName(model.id)
    if (!name || name.stem !== own.stem || compareVersion(name.version, own.version) <= 0) continue
    const order = best.length === 0 ? 1 : compareVersion(name.version, best[0].name.version)
    if (order > 0) best = [{ id: model.id, name }]
    else if (order === 0) best.push({ id: model.id, name })
  }
  if (best.length === 1) return best[0].id
  const plain = best.filter((b) => !b.name.dated)
  return plain.length === 1 ? plain[0].id : undefined
}

/** 席のモデルについて、知らせるべきことを調べる。後継は、その接続先のモデルの一覧から、名前で決める */
export function seatAdvice(
  seat: Pick<Seat, 'providerId' | 'modelId'>,
  /** その接続先のモデル一覧。取得できていなければ undefined（消えたかどうかは判断しない） */
  list: ModelInfo[] | undefined,
  now: number = Date.now(),
): SeatAdvice {
  if (!seat.modelId || !list) return NO_ADVICE
  const own = list.find((m) => m.id === seat.modelId)
  const advice: SeatAdvice = { removed: !own }
  if (own?.expiresAt && daysUntil(own.expiresAt, now) <= RETIRING_SOON_DAYS) advice.retiresOn = own.expiresAt
  const newer = newerByName(seat.modelId, list)
  if (newer) advice.newer = { modelId: newer }
  return advice
}

export const hasAdvice = (a: SeatAdvice): boolean => a.removed || !!a.retiresOn || !!a.newer

/** そのモードで使えるテンプレート */
export const templatesFor = (catalog: Catalog, mode: RoleTemplate['mode']): RoleTemplate[] =>
  catalog.templates.filter((tpl) => tpl.mode === mode)
