
// 設定ファイル（カタログ）の形。
// 0.5.4 から、アプリに同梱するだけ（外からは取りにいかない。署名もしない）。モデルの系列・おすすめ構成・新着は、持たない
// （モデルは、利用者が各社の一覧から選ぶ。新しい版は、アプリが名前で見つける）。
// 置くのは、アプリが動くのに要るものだけ：役割のテンプレート・画像と生成の道具・キャッシュの単価の倍率・出力上限の目安。

export const CATALOG_FORMAT = 2

/** 役割の指示のテンプレート：席の表示名と役割の指示の組 */
export interface RoleTemplate {
  id: string
  label: string
  description: string
  /** どのモードで使うものか */
  mode: 'debate' | 'pipeline' | 'manager'
  /**
   * 当てはめたときの「同時に」のチェック（マネージャー型：互いに関係しない作業を、同時に進める。議論：1ラウンド目だけ同時）。
   * 書いていなければ、マネージャー型はオン、ほかは、いまのまま
   */
  parallel?: boolean
  /** webSearch：その席の「Web 検索」を、オンにする（書かなければオフ） */
  seats: { name: string; role: string; webSearch?: boolean; agent?: boolean; reviewer?: boolean }[]
}

/** 画像の大きさの選び方（どの会社でも、この3つから選ぶ） */
export type ImageSize = 'square' | 'landscape' | 'portrait'
export const IMAGE_SIZES: ImageSize[] = ['square', 'landscape', 'portrait']
/** 画像の品質の選び方（モデルによって、選べるものが違う） */
export type ImageQuality = 'low' | 'medium' | 'high'
export const IMAGE_QUALITIES: ImageQuality[] = ['low', 'medium', 'high']

/** 画像を作るモデル。名前・大きさ・品質・値段は、ここ（カタログ）から取る（アプリのコードには、書かない） */
export interface ImageModel {
  providerId: string
  id: string
  label: string
  /** 呼び方：openai-images（OpenAI の Image API）／google-interactions（Google の Interactions API）／gen（生成の道具。Rust 側が、決め打ちの宛先に送る） */
  api: 'openai-images' | 'google-interactions' | 'gen'
  /** api が gen のときの、サービスの名前（recraft・bfl・xai-image） */
  service?: string
  /** 使ってよい範囲（商用・無料枠の制限・電子透かしなど）。画面と承認に出す */
  license?: string
  /** 大きさ → その会社の書き方（1024x1024、16:9 など） */
  sizes: Partial<Record<ImageSize, string>>
  /** 品質 → その会社の書き方と、1枚あたりの値段の目安（米ドル） */
  qualities: Partial<Record<ImageQuality, { value: string; price: number }>>
  /** 元になる画像を渡して、直せるか */
  edit?: boolean
  /** 100万トークンあたりの単価（米ドル）。応答に、使ったトークン数が入っていれば、これで実際の料金を計算する */
  rates?: { textIn: number; imageIn: number; imageOut: number; /** 0.6.10（E2）：文字の出力（考えたぶんも）の単価。Google の画像のモデル */ textOut?: number }
}

/** 生成の道具の種類（画像は、ImageModel） */
export type GenKind = 'music' | '3d' | 'video'
export const GEN_KINDS: GenKind[] = ['music', '3d', 'video']

/** 音楽・3D・動画を作るモデル。名前・値段・使ってよい範囲は、ここ（カタログ）から取る */
export interface GenModel {
  kind: GenKind
  /** キーの持ち主（キーの保管庫の名前） */
  providerId: string
  /** Rust 側の、決め打ちの宛先の名前（google-lyria・elevenlabs-music・tripo・meshy・xai-video） */
  service: string
  id: string
  label: string
  /** 値段の目安（米ドル）。per が second なら、1秒あたり */
  price: number
  per: 'call' | 'second'
  /** 長さを選べるもの（秒）。無ければ、長さはモデルが決める */
  seconds?: { min: number; max: number; default: number }
  /** 作れる長さの目安（長さを選べないもの。画面に出す） */
  fixedSeconds?: number
  /** 使ってよい範囲（商用・無料枠の制限・電子透かしなど） */
  license: string
  /** Tripo の、作り方・後処理ごとのクレジット（あれば、画像から作る・後処理を選べる。料金は、これで数える） */
  tripo?: TripoPrices
}

/** Tripo（3D）の、作り方・後処理ごとのクレジット（1 クレジット＝creditUsd ドル）。公式の料金の表から（catalog/extras.json） */
export interface TripoPrices {
  creditUsd: number
  /** [テクスチャ無し, 標準のテクスチャ] */
  text: [number, number]
  image: [number, number]
  multiview: [number, number]
  /** 詳細のテクスチャ（detailed）の足し */
  detailed: number
  /** 部品に分ける */
  segment: number
  /** 面を減らす（リトポ） */
  retopology: number
  /** 骨を入れられるかを確かめる */
  rigCheck: number
  /** 骨を入れる */
  rig: number
  /** 動き1つごと */
  retarget: number
  /** 面の数の範囲（選べるモデルだけ） */
  faceLimit?: { min: number; max: number }
  /** 四角い面の足し（四角い面で作れるモデルだけ。P2） */
  quad?: number
  /** 四角い面のときの、面の数の範囲 */
  quadFaceLimit?: { min: number; max: number }
  /** UV を開き直す（Smart UV） */
  smartUv?: number
}

/** model3d_generate の、Tripo の選び方（画像は、その会話の画像の番号） */
export interface TripoChoice {
  faceLimit?: number
  texture?: 'none' | 'standard' | 'detailed'
  image?: string
  views?: Partial<Record<'front' | 'left' | 'back' | 'right', string>>
  segment?: boolean
  retopology?: boolean
  retopologyFaces?: number
  rig?: boolean
  animations?: string[]
  /** 四角い面で作る（P2 だけ。FBX で届く） */
  quad?: boolean
  /** UV を開き直す（Smart UV。ほかの後処理とは一緒にしない） */
  smartUv?: boolean
}

export interface Catalog {
  format: number
  /** 版の通し番号 */
  revision: number
  updatedAt: string
  templates: RoleTemplate[]
  /**
   * Web 検索1回あたりの料金（米ドル）。接続先ID → 料金。応答の料金に検索の料金が含まれる接続先（OpenRouter）は、書かない。
   * 書いていない接続先は、アプリに入れてある値を使い、それも無ければ「不明」と表示する
   */
  searchPrices?: Record<string, number>
  /** 画像を作るモデル（勧める順） */
  images?: ImageModel[]
  /** 音楽・3D・動画を作るモデル（勧める順） */
  generators?: GenModel[]
  /**
   * キャッシュの単価：ふつうの入力の単価に対する倍率（会社ごと）。read＝キャッシュから読んだ分／write＝キャッシュに書いた分。
   * モデルの一覧に、そのモデルのキャッシュの単価が載っていれば、そちらを使う。どちらも無ければ、ふつうの入力と同じ単価で数える
   */
  cacheRates?: Record<string, CacheRate>
  /** モデルごとの、出力上限の目安（設定で、出力上限を「自動」にしているときに使う） */
  outputLimits?: OutputLimits
}

export interface CacheRate {
  read?: number
  write?: number
}

export interface OutputLimits {
  /** ふつうのモデル */
  default: number
  /** 答える前に考えるタイプのモデル（考える分も、出力のトークンを使うので、大きめにする） */
  reasoning: number
  /** モデルの名前に、この文字が入っていれば、その値にする（上から順に見て、最初に合ったもの） */
  models?: { match: string; tokens: number }[]
}
