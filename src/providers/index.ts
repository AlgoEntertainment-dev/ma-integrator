import type { ModelInfo, Provider } from '../engine'
import compatibleDefs from '../../providers/openai-compatible.json'
import builtinPages from '../../providers/pages.json'
import { ANTHROPIC_KEY_CHECK, createAnthropicProvider, THIRD_PARTY_ANTHROPIC_VERSION } from './anthropic'
import { catalogModels, mergeModels, presetPage, toCompatibleDef, type CustomProviderDef } from './custom'
import { createDevMockProvider } from './devMock'
import { createGoogleProvider, GOOGLE_KEY_CHECK } from './google'
import { ProviderError, type FetchLike, type HttpRequestSpec } from './http'
import { createOpenAIProvider, OPENAI_KEY_CHECK } from './openai'
import { compatibleKeyCheck, createOpenAICompatibleProvider, type OpenAICompatibleDef } from './openaiCompatible'
import { createOpenRouterProvider, OPENROUTER_KEY_CHECK } from './openrouter'

/** 既定のブラウザで開く、各社のページ */
export interface ProviderPages {
  /** キーを作る・管理するページ */
  keys: string
  /** 残高を足すページ */
  credits?: string
  /** 自分で決めた利用上限を見直すページ */
  limits?: string
}

/** 接続先の説明（画面とエンジンの両方が使う、通信を伴わない情報） */
export interface ProviderMeta {
  id: string
  label: string
  needsKey: boolean
  /** モデル一覧の取得にもキーが要るか */
  keyForModels?: boolean
  /** 応答に料金が含まれない接続先。OpenRouter のモデル一覧を価格表にして推定する */
  pricedViaOpenRouter?: boolean
  /** OpenRouter のモデル一覧での、この提供元のモデルIDの接頭辞（料金の推定と、「OpenRouter 経由で試す」に使う） */
  openRouterPrefix?: string
  /** キーを送る先のドメイン（表示用。実際の宛先の許可リストは、Rust 側の中継が持つ） */
  host?: string
  /**
   * 提供元の Web 検索を使えるか（無ければ、この接続先では検索できない）。
   * costIncluded：検索の料金が、応答が返す料金に含まれている。models：そのモデルでだけ使える
   */
  webSearch?: { costIncluded?: boolean; models?: string[] }
  /** 受け取れる添付。image は、受け取れる画像の種類（MIME）。pdf は、PDF を要求に直接入れて送れるか */
  attachments?: { image: string[]; pdf: boolean }
  pages?: ProviderPages
  /** キーを作る・管理するページ（各社の公式ページ） */
  keyPageUrl?: string
  /** キーの登録時に1回だけ送る、疎通確認の要求 */
  keyCheck?: HttpRequestSpec
  /** 0.6.45：利用者が自分で足した接続先（URL・この PC の中のものか）。0.6.46：API の形 */
  custom?: { baseUrl: string; local: boolean; format: 'openai' | 'anthropic' }
}

type RealProvider = ProviderMeta & { create(fetchImpl: FetchLike): Provider }

const PAGES = builtinPages as Record<string, ProviderPages>

/** その CLI の、公式の入れ方のページ（契約で動く席。入っていないときに、ここへの案内だけを出す） */
export const cliInstallPage = (kind: string): string | undefined => PAGES[`cli-${kind}`]?.keys

const PNG_JPEG = ['image/png', 'image/jpeg']
const COMMON_IMAGES = [...PNG_JPEG, 'image/webp', 'image/gif']

/** 専用の実装を持つ接続先 */
const BUILTIN: RealProvider[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    needsKey: true,
    host: 'openrouter.ai',
    // 検索の料金は、応答の usage.cost に含まれている
    webSearch: { costIncluded: true },
    attachments: { image: COMMON_IMAGES, pdf: true },
    keyCheck: OPENROUTER_KEY_CHECK,
    create: createOpenRouterProvider,
  },
  {
    id: 'openai',
    label: 'OpenAI（直接）',
    needsKey: true,
    keyForModels: true,
    pricedViaOpenRouter: true,
    openRouterPrefix: 'openai/',
    host: 'api.openai.com',
    webSearch: {},
    attachments: { image: COMMON_IMAGES, pdf: true },
    keyCheck: OPENAI_KEY_CHECK,
    create: createOpenAIProvider,
  },
  {
    id: 'anthropic',
    label: 'Anthropic（直接）',
    needsKey: true,
    keyForModels: true,
    pricedViaOpenRouter: true,
    openRouterPrefix: 'anthropic/',
    host: 'api.anthropic.com',
    webSearch: {},
    attachments: { image: COMMON_IMAGES, pdf: true },
    keyCheck: ANTHROPIC_KEY_CHECK,
    create: createAnthropicProvider,
  },
  {
    id: 'google',
    label: 'Google Gemini（直接）',
    needsKey: true,
    keyForModels: true,
    pricedViaOpenRouter: true,
    openRouterPrefix: 'google/',
    host: 'generativelanguage.googleapis.com',
    webSearch: {},
    // gif は、受け取れる種類に載っていない
    attachments: { image: [...PNG_JPEG, 'image/webp'], pdf: true },
    keyCheck: GOOGLE_KEY_CHECK,
    create: createGoogleProvider,
  },
].map((p) => ({ ...p, pages: PAGES[p.id], keyPageUrl: PAGES[p.id]?.keys }))

/** 「OpenAI 互換」の接続先の定義（providers/openai-compatible.json）。足すときは、そのファイルに数行を書く */
export const OPENAI_COMPATIBLE: OpenAICompatibleDef[] = (compatibleDefs as OpenAICompatibleDef[]).filter((def) => def.enabled !== false)

const compatibleProvider = (def: OpenAICompatibleDef): RealProvider => ({
  id: def.id,
  label: def.label,
  needsKey: true,
  keyForModels: true,
  pricedViaOpenRouter: true,
  openRouterPrefix: def.openRouterPrefix,
  host: new URL(def.baseUrl).host,
  ...(def.webSearch ? { webSearch: { ...(def.webSearch.models ? { models: def.webSearch.models } : {}) } } : {}),
  ...(def.attachments ? { attachments: { image: def.attachments.image ?? [], pdf: def.attachments.pdf === true } } : {}),
  pages: def.pages,
  keyPageUrl: def.pages.keys,
  keyCheck: compatibleKeyCheck(def),
  create: (fetchImpl) => createOpenAICompatibleProvider(def, fetchImpl),
})

const COMPATIBLE: RealProvider[] = OPENAI_COMPATIBLE.map(compatibleProvider)

/** /models が無い・形が違う（このときは、同梱の一覧か手で入れた名前を使う） */
const noModelList = (e: unknown): boolean => e instanceof ProviderError && (e.status === 404 || e.status === 405 || e.message === 'unexpected models response')

/**
 * 0.6.45：利用者が足した接続先。この PC の中のものは料金 0。
 * 0.6.46：Anthropic と同じ形も。モデルの一覧には、同梱の一覧の単価を足す（料金が数えられ、予算の上限が効く）。
 * /models が無いサービスは、手で入れた名前と同梱の一覧を使う
 */
const customProvider = (custom: CustomProviderDef): RealProvider => {
  const def = toCompatibleDef(custom)
  const keys = presetPage(custom.preset)
  return {
    id: custom.id,
    label: custom.label,
    needsKey: !custom.local,
    keyForModels: !custom.local,
    host: new URL(custom.baseUrl).host,
    pages: keys ? { keys } : undefined,
    keyPageUrl: keys,
    keyCheck:
      custom.format === 'anthropic'
        ? { url: `${custom.baseUrl}/models`, method: 'GET', headers: { 'anthropic-version': THIRD_PARTY_ANTHROPIC_VERSION } }
        : compatibleKeyCheck(def),
    custom: { baseUrl: custom.baseUrl, local: custom.local, format: custom.format },
    create: (fetchImpl) => {
      const base =
        custom.format === 'anthropic'
          ? createAnthropicProvider(fetchImpl, { id: custom.id, base: custom.baseUrl })
          : createOpenAICompatibleProvider(def, fetchImpl, { free: custom.local })
      return {
        ...base,
        async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
          let listed: ModelInfo[] = []
          let failure: unknown
          try {
            listed = await base.listModels(signal)
          } catch (e) {
            if (!noModelList(e)) throw e
            failure = e
          }
          const models = mergeModels(listed, await catalogModels(custom.preset), custom.models)
          if (models.length === 0 && failure) throw failure
          return custom.local ? models.map((m) => ({ ...m, promptPrice: 0, completionPrice: 0 })) : models
        },
      }
    },
  }
}

const REAL_PROVIDERS: RealProvider[] = [...BUILTIN, ...COMPATIBLE]

const MOCK: ProviderMeta = {
  id: 'mock',
  label: 'モック（開発用・通信なし）',
  needsKey: false,
  webSearch: {},
  attachments: { image: COMMON_IMAGES, pdf: true },
}

/**
 * コーディングエージェントの席の「接続先」。通信はしない（起動は Rust 側が行う）。
 * 席の「モデル」には、設定画面で登録したエージェントの種類が入る。ID は、エンジンの AGENT_PROVIDER_ID と同じ
 */
const AGENT: ProviderMeta = { id: 'agent', label: 'コーディングエージェント', needsKey: false }

/**
 * 契約で動く席（ログインしてある CLI を、読むだけで動かす）の「接続先」。通信はしない（起動は Rust 側が行う）。
 * 席の「モデル」には、CLI の種類（と、そのモデル）が入る。ID は、エンジンの CLI_PROVIDER_ID と同じ
 */
const CLI: ProviderMeta = { id: 'cli', label: 'CLI', needsKey: false, webSearch: { costIncluded: true }, attachments: { image: COMMON_IMAGES, pdf: false } }

/**
 * モック（通信をしない、見本の接続先）を入れるか。開発時と、スマホ版（つなぐ相手が無くても試せる「デモ」のため）だけ。
 * デスクトップ版とサーバー版の本番ビルドには、入らない
 */
export const MOCK_AVAILABLE: boolean = import.meta.env.DEV || import.meta.env.VITE_DEMO === '1'
export const MOCK_PROVIDER_ID = MOCK.id

const toMeta = ({ create: _create, ...meta }: RealProvider): ProviderMeta => meta

/** 使える接続先の一覧。モックは、開発時と、スマホ版のデモのときだけ入る。0.6.45：利用者が足した接続先は、同梱のものの後ろ（setCustomProviders で入れ替わる） */
export const PROVIDER_META: ProviderMeta[] = [...REAL_PROVIDERS.map(toMeta), AGENT, CLI, ...(MOCK_AVAILABLE ? [MOCK] : [])]

/** 疎通確認の要求（読むだけ。宛先は、Rust 側の中継の許可リストにあるものだけ） */
const check = (url: string): HttpRequestSpec => ({ method: 'GET', url, headers: {} })

/**
 * 生成の道具（音楽・3D・画像）だけに使う会社。会話の席には出さない（キーを登録する場所にだけ出す）。
 * 生成そのものは、Rust 側（crates/core/src/gen.rs）が、決め打ちの宛先に送る
 */
export const GENERATOR_META: ProviderMeta[] = [
  { id: 'elevenlabs', label: 'ElevenLabs（音楽）', needsKey: true, host: 'api.elevenlabs.io', keyCheck: check('https://api.elevenlabs.io/v1/user') },
  { id: 'recraft', label: 'Recraft（画像・SVG）', needsKey: true, host: 'external.api.recraft.ai', keyCheck: check('https://external.api.recraft.ai/v1/users/me') },
  { id: 'bfl', label: 'Black Forest Labs（画像・FLUX）', needsKey: true, host: 'api.bfl.ai', keyCheck: check('https://api.bfl.ai/v1/credits') },
  { id: 'tripo', label: 'Tripo（3D）', needsKey: true, host: 'openapi.tripo3d.ai', keyCheck: check('https://openapi.tripo3d.ai/v3/account/balance') },
  { id: 'meshy', label: 'Meshy（3D）', needsKey: true, host: 'api.meshy.ai', keyCheck: check('https://api.meshy.ai/openapi/v1/balance') },
].map((p) => ({ ...p, pages: PAGES[p.id], keyPageUrl: PAGES[p.id]?.keys }))

/** 接続先の説明（会話の席の接続先と、生成の道具だけの会社） */
export const providerMeta = (id: string): ProviderMeta | undefined => PROVIDER_META.find((d) => d.id === id) ?? GENERATOR_META.find((d) => d.id === id)

/** キーを登録できる接続先（生成の道具だけの会社を含む。自分で足した接続先は含まない：設定では、別の欄に出す） */
export const KEY_PROVIDERS: ProviderMeta[] = [...PROVIDER_META.filter((p) => p.needsKey), ...GENERATOR_META]

let customKey = '[]'
let customDefs: CustomProviderDef[] = []

/** いま足してある接続先 */
export const customProviders = (): CustomProviderDef[] => customDefs

/**
 * 0.6.45：利用者が足した接続先を入れ替える（キーの状態と一緒に届く）。一覧は、同じ配列の中身を入れ替える（ほかの場所が持っている参照も、新しくなる）。
 * 変わったときだけ true
 */
export function setCustomProviders(list: CustomProviderDef[]): boolean {
  // 項目の並び順に左右されないように、決まった順で比べる
  const key = JSON.stringify(list.map((d) => [d.id, d.label, d.baseUrl, d.preset ?? '', d.local, d.format, d.auth, d.models]))
  if (key === customKey) return false
  customKey = key
  customDefs = list
  const real = list.map(customProvider)
  const keep = (p: { id: string }): boolean => !p.id.startsWith('custom-')
  REAL_PROVIDERS.splice(0, REAL_PROVIDERS.length, ...REAL_PROVIDERS.filter(keep), ...real)
  const metas = PROVIDER_META.filter(keep)
  // 自分で足した接続先は、同梱の「API キー」の接続先の後ろ（コーディングエージェント・契約の CLI の前）
  const at = metas.findIndex((m) => m.id === AGENT.id)
  metas.splice(at < 0 ? metas.length : at, 0, ...real.map(toMeta))
  PROVIDER_META.splice(0, PROVIDER_META.length, ...metas)
  return true
}

/**
 * 接続先の実体を作る。fetchFor は、接続先ごとの通信の出口
 * （デスクトップアプリでは Rust 側の中継。キーはそこで付く）。
 */
export function createProvider(id: string, fetchFor: (providerId: string) => FetchLike): Provider | undefined {
  if (id === MOCK.id) return MOCK_AVAILABLE ? createDevMockProvider() : undefined
  return REAL_PROVIDERS.find((p) => p.id === id)?.create(fetchFor(id))
}
