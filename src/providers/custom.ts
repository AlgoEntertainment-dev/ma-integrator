import presetFile from '../../providers/presets.json'
import type { ModelInfo } from '../engine'
import type { OpenAICompatibleDef } from './openaiCompatible'

// 0.6.45：利用者が自分で足す接続先（サービスの名前・URL・キーを入れれば使える）。
// 0.6.46：世にある AI のサービスを、名前で探せるようにした（providers/presets.json。公開の一覧 models.dev から作る。MIT ライセンス）。
//   API の形は「OpenAI と同じ形」と「Anthropic と同じ形」。キーの渡し方は Bearer・x-api-key・api-key。
//   モデルの一覧の口（/models）が無いサービスは、同梱のモデルの一覧（providers/preset-models.json）か、手で入れた名前を使う。
//   同梱の一覧に単価があるモデルは、その単価で料金を数える（予算の上限が効く）。
// 定義（名前と URL）は Rust の側（crates/core/src/custom_providers.rs）が持ち、検査する。画面とエンジンは、キーの状態と一緒に受け取る。
// 宛先は、その URL の決まったパス（会話と /models）だけ（中継が確かめる）。

export type ApiFormat = 'openai' | 'anthropic'
export type AuthKind = 'bearer' | 'x-api-key' | 'api-key'
export const API_FORMATS: ApiFormat[] = ['openai', 'anthropic']
export const AUTH_KINDS: AuthKind[] = ['bearer', 'x-api-key', 'api-key']

/** 足した接続先（キーは入らない） */
export interface CustomProviderDef {
  id: string
  label: string
  baseUrl: string
  /** サービスの一覧から選んだときの、その ID */
  preset?: string
  /** この PC の中で動くもの（キーを送らない・料金は 0） */
  local: boolean
  format: ApiFormat
  auth: AuthKind
  /** 手で入れたモデルの名前（/models が無いサービスのため） */
  models: string[]
}

/** 名前で探せる AI のサービス（providers/presets.json） */
export interface ProviderPreset {
  id: string
  label: string
  /** {NAME} の穴は、足すときに入れてもらう（アカウントの ID・地域など） */
  baseUrl: string
  format: ApiFormat
  auth: AuthKind
  /** キーの管理のページ */
  keys?: string
  /** 説明のページ */
  doc?: string
  /** 私が各社の公式の文書で宛先を確かめたもの */
  verified: boolean
}

interface PresetFile {
  source: string
  license: string
  generated: string
  providers: { id: string; label: string; baseUrl: string; format: string; auth: string; keys?: string; doc?: string; verified?: boolean }[]
}

const file = presetFile as PresetFile
const isFormat = (v: unknown): v is ApiFormat => v === 'openai' || v === 'anthropic'
const isAuth = (v: unknown): v is AuthKind => v === 'bearer' || v === 'x-api-key' || v === 'api-key'

export const PROVIDER_PRESETS: ProviderPreset[] = file.providers.flatMap((p) =>
  isFormat(p.format) && isAuth(p.auth)
    ? [{ id: p.id, label: p.label, baseUrl: p.baseUrl, format: p.format, auth: p.auth, ...(p.keys ? { keys: p.keys } : {}), ...(p.doc ? { doc: p.doc } : {}), verified: p.verified === true }]
    : [],
)
/** 一覧のもと（画面に出す） */
export const PRESET_SOURCE = { source: file.source, generated: file.generated }

export const CUSTOM_ID_PREFIX = 'custom-'
export const isCustomProviderId = (id: string): boolean => id.startsWith(CUSTOM_ID_PREFIX)

/** 探した結果に出す数の上限 */
export const SEARCH_LIMIT = 40

/** 名前・ID・URL で探す（大文字・小文字を区別しない）。名前の頭が合うもの・確かめ済みのものを先に */
export function searchPresets(query: string, limit = SEARCH_LIMIT): ProviderPreset[] {
  const q = query.trim().toLowerCase()
  const rank = (p: ProviderPreset): number => {
    const label = p.label.toLowerCase()
    const base = label.startsWith(q) || p.id.startsWith(q) ? 0 : label.includes(q) || p.id.includes(q) ? 1 : p.baseUrl.toLowerCase().includes(q) ? 2 : -1
    return base < 0 ? -1 : base * 2 + (p.verified ? 0 : 1)
  }
  if (!q) return PROVIDER_PRESETS.filter((p) => p.verified).slice(0, limit)
  return PROVIDER_PRESETS.map((p) => ({ p, r: rank(p) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.p.label.localeCompare(b.p.label))
    .slice(0, limit)
    .map((x) => x.p)
}

const HOLE = /\{([A-Z0-9_]{1,40})\}/g

/** URL の穴（{NAME}）の名前（重なりなし） */
export const presetHoles = (baseUrl: string): string[] => [...new Set([...baseUrl.matchAll(HOLE)].map((m) => m[1]))]

/** 穴に入れてよい値：英数字と . _ -（`..` は使えない）。1〜100 文字 */
export const validHoleValue = (value: string): boolean => /^[A-Za-z0-9._-]{1,100}$/.test(value) && !value.includes('..')

/** 穴を埋める。入っていない穴・使えない値があれば null */
export function fillHoles(baseUrl: string, values: Record<string, string>): string | null {
  let ok = true
  const url = baseUrl.replace(HOLE, (_, name: string) => {
    const v = (values[name] ?? '').trim()
    if (!validHoleValue(v)) ok = false
    return v
  })
  return ok ? url : null
}

/** 足した接続先を、同梱の「OpenAI 互換」と同じ実装で動かすための定義にする */
export function toCompatibleDef(def: CustomProviderDef): OpenAICompatibleDef {
  const keys = PROVIDER_PRESETS.find((p) => p.id === def.preset)?.keys
  return {
    id: def.id,
    label: def.label,
    baseUrl: def.baseUrl,
    auth: def.auth === 'bearer' ? 'bearer' : { header: def.auth },
    endpoints: { chat: '/chat/completions', models: '/models' },
    // 多くのサービスが受け付ける名前（Groq・Moonshot などは非推奨だが、受け付ける）
    maxTokensParam: 'max_tokens',
    // JSON スキーマ出力に対応しているかは分からないので、使わない（エンジンは指定なしで頼む）
    jsonSchema: false,
    pages: { keys: keys ?? '' },
  }
}

/** キーの管理のページ（無ければ説明のページ） */
export function presetPage(presetId: string | undefined): string | undefined {
  const p = PROVIDER_PRESETS.find((x) => x.id === presetId)
  return p?.keys ?? p?.doc
}

/** 受け取ったものの形を確かめる（形の違うものは外す） */
export function readCustomProviders(value: unknown): CustomProviderDef[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((v): CustomProviderDef[] => {
    const o = v as Record<string, unknown>
    if (typeof o?.id !== 'string' || !isCustomProviderId(o.id) || typeof o.label !== 'string' || typeof o.baseUrl !== 'string') return []
    if (!/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/])/.test(o.baseUrl)) return []
    const models = Array.isArray(o.models) ? o.models.filter((m): m is string => typeof m === 'string' && m.length > 0 && m.length <= 200).slice(0, 200) : []
    return [
      {
        id: o.id,
        label: o.label,
        baseUrl: o.baseUrl,
        ...(typeof o.preset === 'string' ? { preset: o.preset } : {}),
        local: o.local === true,
        format: isFormat(o.format) ? o.format : 'openai',
        auth: isAuth(o.auth) ? o.auth : 'bearer',
        models,
      },
    ]
  })
}

// ---- 同梱のモデルの一覧と単価（大きいので、要るときに読む） ----

/** [id, 名前（同じなら 0）, 入力, 出力, キャッシュ読み（100 万トークンあたりの米ドル）, 文脈の長さ, 出力の上限, 画像を受け取れるか] */
type ModelRow = [string, string | 0, number | null, number | null, number | null, number | null, number | null, 0 | 1]

let catalog: Promise<Record<string, ModelRow[]>> | undefined

async function loadCatalog(): Promise<Record<string, ModelRow[]>> {
  catalog ??= import('../../providers/preset-models.json').then((m) => (m.default as unknown as { models: Record<string, ModelRow[]> }).models)
  return catalog
}

const perToken = (usdPerMillion: number | null): number | undefined => (typeof usdPerMillion === 'number' ? usdPerMillion / 1_000_000 : undefined)

export function modelFromRow(row: ModelRow): ModelInfo {
  const [id, name, input, output, cacheRead, context, maxOut, image] = row
  const promptPrice = perToken(input)
  const completionPrice = perToken(output)
  const cacheReadPrice = perToken(cacheRead)
  return {
    id,
    name: name || id,
    ...(context ? { contextLength: context } : {}),
    ...(maxOut ? { maxOutputTokens: maxOut } : {}),
    ...(promptPrice !== undefined && completionPrice !== undefined ? { promptPrice, completionPrice } : {}),
    ...(cacheReadPrice !== undefined && promptPrice !== undefined ? { cacheReadPrice } : {}),
    ...(image ? { supportsImages: true } : {}),
  }
}

/** そのサービスの、同梱の一覧のモデル（無ければ空） */
export async function catalogModels(presetId: string | undefined): Promise<ModelInfo[]> {
  if (!presetId) return []
  try {
    return ((await loadCatalog())[presetId] ?? []).map(modelFromRow)
  } catch {
    return []
  }
}

/**
 * 読めたモデルの一覧に、同梱の一覧の単価・文脈の長さを足す（足りないところだけ）。
 * 読めなかったとき（/models が無い）は、手で入れた名前と、同梱の一覧を使う
 */
export function mergeModels(listed: ModelInfo[], fromCatalog: ModelInfo[], manual: string[]): ModelInfo[] {
  const byId = new Map(fromCatalog.map((m) => [m.id, m]))
  const fill = (m: ModelInfo): ModelInfo => {
    const c = byId.get(m.id)
    if (!c) return m
    return {
      ...c,
      ...Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)),
      name: m.name && m.name !== m.id ? m.name : c.name,
    } as ModelInfo
  }
  if (listed.length > 0) {
    const seen = new Set(listed.map((m) => m.id))
    return [...listed.map(fill), ...manual.filter((id) => !seen.has(id)).map((id) => fill({ id, name: id }))]
  }
  const own = manual.map((id) => fill({ id, name: id }))
  const ownIds = new Set(manual)
  return [...own, ...fromCatalog.filter((m) => !ownIds.has(m.id))]
}
