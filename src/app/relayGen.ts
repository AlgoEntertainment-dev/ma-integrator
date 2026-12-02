import { genPrice, imageModelKey, imageModelsOf, imagePrice, type Catalog } from '../catalog'
import { GEN_KINDS, type GenModel, type ImageModel, type ImageQuality } from '../catalog/types'
import type { AppGen, ImageChoice, RelayGenSpec } from '../engine'
import { currentGenModel } from './generators'
import type { Settings } from './types'

// 0.6.9（A）：作業者（エージェント）に中継で渡す、アプリの生成の道具を、カタログと設定から決める。
// - 画像は、Google（Gemini）の画像のモデルを優先する（利用者が Google のモデルを選んでいれば、それ。無ければ nano-banana など）。
//   Google のキーが無ければ、設定で選んだ画像のモデル
// - 曲・3D・動画は、チャットの席と同じ、設定で選んだモデル
// - 値段は、承認の画面の見込みに使う。Tripo は、作り方（文・画像・向きごと）で違うので、高いほう（向きごと・テクスチャ付き）で見る

/** 画像のモデルを、Rust 側の宛先の名前にする（無ければ、作業者には渡せない） */
export function imageService(model: ImageModel): string | undefined {
  if (model.api === 'openai-images') return 'openai-image'
  if (model.api === 'google-interactions') return 'google-image'
  return model.service
}

/** Google の画像のモデルの、優先の順（同じキャラの別の向きを作れる、元の画像を渡せるもの） */
const GOOGLE_ORDER = ['gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-3.1-flash-lite-image']

export function relayImageModel(catalog: Catalog, settings: Pick<Settings, 'imageModel'>, ready: (providerId: string) => boolean): ImageModel | undefined {
  const usable = imageModelsOf(catalog).filter((m) => ready(m.providerId) && imageService(m))
  const google = usable.filter((m) => m.providerId === 'google')
  const chosen = usable.find((m) => imageModelKey(m) === settings.imageModel)
  if (chosen?.providerId === 'google') return chosen
  if (google.length > 0) return [...google].sort((a, b) => rank(a.id) - rank(b.id))[0]
  return chosen ?? usable[0]
}

const rank = (id: string): number => {
  const i = GOOGLE_ORDER.indexOf(id)
  return i < 0 ? GOOGLE_ORDER.length : i
}

/** 画像のモデルを、中継で渡す形にする（宛先が無いモデルは、渡せない） */
export function relayImageSpec(image: ImageModel, quality: ImageQuality): RelayGenSpec | undefined {
  const service = imageService(image)
  if (!service) return undefined
  const q = image.qualities[quality] ?? Object.values(image.qualities)[0]
  return {
    service,
    model: image.id,
    label: image.label,
    sizes: Object.fromEntries(Object.entries(image.sizes).filter((e): e is [string, string] => typeof e[1] === 'string')),
    ...(q?.value ? { quality: q.value } : {}),
    ...(image.rates ? { rates: image.rates } : {}),
    ...(image.edit && image.api !== 'gen' ? { edit: true } : {}),
  }
}

/** 0.6.13（C・ISSUES 325）：計画で選べる画像のモデル（キーを登録してあるもの。Google は勧める順で先に） */
export function imageChoices(catalog: Catalog, settings: Pick<Settings, 'imageQuality'>, ready: (providerId: string) => boolean): ImageChoice[] {
  const quality: ImageQuality = settings.imageQuality ?? 'low'
  const usable = imageModelsOf(catalog).filter((m) => ready(m.providerId))
  const sorted = [...usable.filter((m) => m.providerId === 'google').sort((a, b) => rank(a.id) - rank(b.id)), ...usable.filter((m) => m.providerId !== 'google')]
  return sorted.map((m) => {
    const spec = relayImageSpec(m, quality)
    return { key: imageModelKey(m), label: m.label, vendor: m.providerId, priceUsd: imagePrice(m, quality), ...(spec ? { spec } : {}) }
  })
}

export function relayGen(catalog: Catalog, settings: Pick<Settings, 'imageModel' | 'imageQuality' | 'genModels'>, ready: (providerId: string) => boolean): AppGen {
  const out: AppGen = {}
  const image = relayImageModel(catalog, settings, ready)
  const quality: ImageQuality = settings.imageQuality ?? 'low'
  const spec = image && relayImageSpec(image, quality)
  if (image && spec) {
    // 0.6.10（E2）：1枚の見込みは、カタログの1枚の値段に、考える・読むぶん（文字・入力の単価）を足したもの（imagePrice）。前の 1.7 倍はやめた
    out.image = { model: image.label, priceUsd: imagePrice(image, quality), spec }
  }
  for (const kind of GEN_KINDS) {
    const model = currentGenModel(catalog, settings, kind, ready)
    if (!model) continue
    out[kind] = { model: model.label, priceUsd: unitPrice(model), spec: genSpec(model) }
  }
  return out
}

function unitPrice(model: GenModel): number {
  const t = model.tripo
  if (t) {
    const credits = Math.max(t.text[1], t.image[1], t.multiview[1])
    if (credits > 0 && t.creditUsd > 0) return credits * t.creditUsd
  }
  return genPrice(model, model.seconds?.default)
}

function genSpec(model: GenModel): RelayGenSpec {
  const t = model.tripo
  return {
    service: model.service,
    model: model.id,
    label: model.label,
    ...(model.seconds ? { seconds: [model.seconds.default, model.seconds.min, model.seconds.max] as [number, number, number] } : {}),
    ...(t ? { tripo: { creditUsd: t.creditUsd, text: t.text, image: t.image, multiview: t.multiview, detailed: t.detailed } } : {}),
  }
}
