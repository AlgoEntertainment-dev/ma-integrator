import { AGENT_CARD_CAUTION, AGENT_LABEL, agentKindOf, type AgentKind } from './agents'
import type { Seat } from './types'

// マネージャーと部下が、互いを知るための部品。
// - 部下の「名刺」：席の設定から、アプリが組み立てる（人が書く必要は無い）。計画の指示に載せる
// - 計画の各作業の「要る機能」（needs）と、名刺の機能を、突き合わせる

/**
 * 機能の名前（計画の needs と、名刺の abilities に使う）。
 * files＝ファイルを直接変える・テストを動かす／image＝画像を作る／music＝音楽を作る／3d＝3Dモデルを作る／video＝動画を作る／
 * docs＝文書と表／web＝Web 検索（チャットの席。アシスタントに振る）／network＝作業者（エージェント）がネットを使う（部品のダウンロード・Web のページを読む、など）／
 * mcp:サーバーの名前＝外のサービス。
 * memory（記憶）は、名刺には載せるが、needs には使わない
 */
export const NEED_NAMES = ['files', 'image', 'music', '3d', 'video', 'docs', 'web', 'network'] as const

/** 生成の道具で作るもの（画像のほか） */
export type MediaNeed = 'music' | '3d' | 'video'
export const MEDIA_NEEDS: MediaNeed[] = ['music', '3d', 'video']
const MEDIA_WORDS: Record<MediaNeed, string> = { music: '音楽', '3d': '3Dモデル', video: '動画' }

/** 自前で画像を作るエージェント。お金の出どころ：subscription＝そのツールの月額の契約の枠／key＝このアプリの Google のキー（料金がかかる） */
export const AGENT_IMAGE: Partial<Record<AgentKind, 'subscription' | 'key'>> = {
  // Codex CLI 0.170 で確かめた：機能 image_generation（既定でオン）。画像は $CODEX_HOME/generated_images/<セッション>/ に置かれる。
  // ChatGPT のログインで動くので、契約の枠の中。--disable image_generation で切れる（2026-11-18 に確かめた）
  codex: 'subscription',
  // agy 1.5.10 は、道具 generate_image を一覧に持つ（中身は Google の画像のモデル。API キーで動かすので、料金がかかる）。
  // ただし、このアプリの動かし方（画面を出さない・確認は request-review）では、画像を頼んでも、6回とも generate_image を呼ばず、
  // スクリプトで描こうとして断られた（2026-11-18 に確かめた）。だから、名刺には載せない（マネージャーは、agy に画像の作業を割り振らない）。
  // もし呼んだときは、runner が回数を数えて、目安の料金を予算に入れる
}

/** 0.6.9（A）：作業者に中継で渡す、アプリの生成の道具の決まり（Rust の relay_gen::GenTool と同じ形。数と額の上限は、承認した計画から足す） */
export interface RelayGenSpec {
  /** Rust 側の宛先の名前（openai-image・google-image・recraft・bfl・xai-image・tripo・meshy・google-lyria・elevenlabs-music・xai-video） */
  service: string
  model: string
  label: string
  /** 画像：形ごとの大きさ（その会社の書き方）・品質・単価・元の画像を渡せるか */
  sizes?: Record<string, string>
  quality?: string
  rates?: { textIn: number; imageIn: number; imageOut: number }
  edit?: boolean
  /** 音楽・動画：長さ（秒）の [既定, 下限, 上限] */
  seconds?: [number, number, number]
  /** Tripo：作り方ごとのクレジット */
  tripo?: { creditUsd: number; text: [number, number]; image: [number, number]; multiview: [number, number]; detailed: number }
}

/** 0.6.9（A）：作業者が、アプリのキーで作れるもの（種類 → モデルの名前・1回の目安の料金・道具の決まり） */
export type GenNeed = 'image' | MediaNeed
export const GEN_NEEDS: GenNeed[] = ['image', 'music', '3d', 'video']
export type AppGen = Partial<Record<GenNeed, { model: string; priceUsd?: number; spec: RelayGenSpec }>>

/** 0.6.9（A）：作業者に渡す、生成の許可（Rust の relay_gen::GenGrant と同じ形） */
export interface TaskGenGrant {
  tools: (RelayGenSpec & { kind: GenNeed; maxCount: number; unitUsd: number })[]
  /** この作業で使ってよい額（承認した見込み。実行するときに、予算の残りで、さらに小さくする） */
  capUsd: number
}

/** アプリが知っている、席の道具と機能（app が、席の設定から作る） */
export interface SeatToolInfo {
  /** 会社とモデルの、画面に出す名前 */
  vendor?: string
  model?: string
  /** 画像の生成の道具（使うモデルの名前）。無ければ、使えない */
  imageModel?: string
  /** 画像1枚の目安の料金（米ドル。チャットの道具と、自前で画像を作るエージェントで、アプリのキーを使うもの） */
  imagePriceUsd?: number
  docs?: boolean
  memory?: boolean
  web?: boolean
  /** MCP のサーバーの名前 */
  mcp?: string[]
  /** 生成の道具（音楽・3D・動画）：使うモデルの名前と、1回の目安の料金（米ドル） */
  gen?: Partial<Record<MediaNeed, { model: string; priceUsd?: number }>>
  /** データの送り先（「会社（国）」。分かるときだけ） */
  destination?: string
  /**
   * エージェントの席：計画の承認があれば使えるもの（作業場所が「いつも断る」でないとき）。
   * network＝ネット／mcp＝渡せる MCP のサーバーの名前／caution＝その CLI での注意（ネットを切れない、など）
   */
  access?: { network: boolean; mcp: string[]; caution?: string; own?: string[]; browser?: boolean; engines?: Record<string, string[]>; gen?: AppGen }
  /** 0.6.9（C）：API キーのチャットの席が、ふだんの作業で、アプリの内蔵ブラウザを使える（画面の写しを読めるモデルだけ） */
  browser?: boolean
  /** 0.6.13（B3）：API キーのチャットの席の、入力の単価（米ドル／トークン。分かるときだけ。承認の画面の見込みに使う） */
  inputPriceUsd?: number
}

/** 部下の名刺（計画の指示に載せる・計画の承認の画面で、突き合わせに使う） */
export interface SeatCard {
  seatId: string
  name: string
  vendor: string
  model: string
  kind: 'agent' | 'chat'
  agentKind?: AgentKind
  /** 使える機能（files・image・docs・web・memory・mcp:名前） */
  abilities: string[]
  /** 画像を作るときの、お金の出どころ（approval＝1枚ごとに人が承認する。チャットの道具） */
  image?: { via: 'tool' | 'agent' | 'relay'; billing: 'subscription' | 'key' | 'approval'; model?: string; priceUsd?: number }
  /** 0.6.9（A）：エージェントの席が、中継で使える、アプリの生成の道具（アプリのキーで作る。計画の承認が、その額の承認） */
  appGen?: AppGen
  /** 音楽・3D・動画を作る道具（チャットの道具。1回ごとに人が承認する） */
  gen?: Partial<Record<MediaNeed, { model: string; priceUsd?: number }>>
  role?: string
  /** データの送り先（「会社（国）」） */
  destination?: string
  /** エージェントの席で、ネット・MCP についての注意（ネットを切れない CLI など） */
  accessCaution?: string
  /** 0.5.6：確認で「動かして確かめる」ができる（ブラウザで開いて、画面の写しを読める）席か */
  playCheck?: boolean
  /** 0.6.0：動かして確かめる席が、軽いモデル（画面のずれを見落とすことがある） */
  lightModel?: boolean
  /** 0.6.0：エージェントの席が読む、自分の MCP（利用者が CLI に登録したもの）の名前。承認の画面で、作業ごとに外せる */
  ownMcp?: string[]
  /** 0.6.4（C）：エンジン（blender・godot）ごとの、操作に使う MCP のサーバーの名前 */
  engineMcp?: Record<string, string[]>
  /** 0.6.13（B3）：API キーのチャットの席の、入力の単価（米ドル／トークン） */
  inputPriceUsd?: number
}

/**
 * 0.6.13（C・ISSUES 325）：計画で選べる、画像のモデル（キーを登録してあるもの）。
 * key＝「会社:モデル」（設定の画像のモデルと同じ書き方）。spec＝エージェントに中継で渡すときの宛先（渡せないものは無い）
 */
export interface ImageChoice {
  key: string
  label: string
  /** 会社（接続先の ID：google・openai・xai など） */
  vendor: string
  /** 1枚の目安の料金（米ドル） */
  priceUsd?: number
  spec?: RelayGenSpec
}

/** 0.6.13（C）：依頼の文が指す、画像の会社（「Gemini で」→ google）。指していなければ undefined */
const IMAGE_VENDOR_WORDS: [string, RegExp][] = [
  ['google', /gemini|ジェミニ|nano[\s-]?banana|ナノ\s?バナナ|imagen|google|グーグル/i],
  ['openai', /gpt[\s-]?image|dall[\s·・-]?e|openai/i],
  ['xai', /grok\s?imagine|xai の画像/i],
  ['recraft', /recraft/i],
  ['bfl', /flux|black\s?forest/i],
]
export function requestedImageVendor(text: string): string | undefined {
  return IMAGE_VENDOR_WORDS.find(([, re]) => re.test(text))?.[0]
}

/** 会社の表示名（接続先のID・エージェントの会社の ID → 名前） */
export const VENDOR_NAME: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', openrouter: 'OpenRouter', deepseek: 'DeepSeek', xai: 'xAI', meta: 'Meta', cursor: 'Cursor', opencode: 'OpenCode', mock: 'テスト用' }

/** 名刺に出す注意：ネット・MCP の注意（承認で使えるときだけ）と、その CLI そのものの注意（Muse Code のログインの確かめ方など） */
const cautionOf = (kind: AgentKind, info: SeatToolInfo): string | undefined => [info.access?.caution, AGENT_CARD_CAUTION[kind]].filter(Boolean).join('。') || undefined

/** 席の名刺を作る */
export function seatCard(seat: Seat, info: SeatToolInfo = {}): SeatCard {
  const kind = agentKindOf(seat)
  const vendor = info.vendor ?? VENDOR_NAME[seat.providerId] ?? seat.providerId
  if (kind) {
    const self = AGENT_IMAGE[kind]
    const appGen = info.access?.gen
    const appImage = appGen?.image
    const media = Object.fromEntries(MEDIA_NEEDS.filter((n) => appGen?.[n]).map((n) => [n, { model: appGen![n]!.model, ...(appGen![n]!.priceUsd !== undefined ? { priceUsd: appGen![n]!.priceUsd } : {}) }])) as SeatCard['gen']
    return {
      seatId: seat.id,
      name: seat.name,
      vendor,
      model: info.model ?? AGENT_LABEL[kind],
      kind: 'agent',
      agentKind: kind,
      abilities: [
        'files',
        ...(self || appImage ? ['image'] : []),
        ...MEDIA_NEEDS.filter((n) => appGen?.[n]),
        ...(info.access?.network ? ['network'] : []),
        ...(info.access?.mcp ?? []).map((name) => `mcp:${name}`),
        ...(info.access?.browser ? BROWSER_NEEDS : []),
        ...Object.keys(info.access?.engines ?? {}).filter(isEngineKind).map((k) => `engine:${k}`),
      ],
      ...(cautionOf(kind, info) ? { accessCaution: cautionOf(kind, info) } : {}),
      ...(info.access?.own?.length ? { ownMcp: info.access.own } : {}),
      ...(info.access?.engines && Object.keys(info.access.engines).length > 0 ? { engineMcp: info.access.engines } : {}),
      ...(self
        ? { image: { via: 'agent' as const, billing: self, ...(self === 'key' && info.imagePriceUsd !== undefined ? { priceUsd: info.imagePriceUsd } : {}) } }
        : appImage
          ? { image: { via: 'relay' as const, billing: 'key' as const, model: appImage.model, ...(appImage.priceUsd !== undefined ? { priceUsd: appImage.priceUsd } : {}) } }
          : {}),
      ...(appGen && Object.keys(appGen).length > 0 ? { appGen } : {}),
      ...(media && Object.keys(media).length > 0 ? { gen: media } : {}),
      ...(seat.role?.trim() ? { role: seat.role.trim() } : {}),
      ...(info.destination ? { destination: info.destination } : {}),
    }
  }
  const abilities: string[] = []
  if (info.imageModel) abilities.push('image')
  for (const need of MEDIA_NEEDS) if (info.gen?.[need]) abilities.push(need)
  if (info.docs) abilities.push('docs')
  if (info.web) abilities.push('web')
  if (info.memory) abilities.push('memory')
  for (const name of info.mcp ?? []) abilities.push(`mcp:${name}`)
  if (info.browser) abilities.push(...BROWSER_NEEDS)
  return {
    seatId: seat.id,
    name: seat.name,
    vendor,
    model: info.model ?? seat.modelId,
    kind: 'chat',
    abilities,
    ...(info.imageModel ? { image: { via: 'tool' as const, billing: 'approval' as const, model: info.imageModel, ...(info.imagePriceUsd !== undefined ? { priceUsd: info.imagePriceUsd } : {}) } } : {}),
    ...(info.gen && MEDIA_NEEDS.some((n) => info.gen?.[n]) ? { gen: info.gen } : {}),
    ...(seat.role?.trim() ? { role: seat.role.trim() } : {}),
    ...(info.destination ? { destination: info.destination } : {}),
    ...(info.inputPriceUsd !== undefined ? { inputPriceUsd: info.inputPriceUsd } : {}),
  }
}

const AGENT_WORDS: Record<string, string> = {
  codex: '画像を作れる（ChatGPT の契約の枠の中。ドルの料金はかからない）',
}

/** 名刺を、計画の指示に載せる文にする（1人あたり数行） */
export function cardText(card: SeatCard): string {
  const lines = [`- 「${card.name}」 ${card.vendor}・${card.model}`]
  if (card.kind === 'agent') {
    lines.push('  種類：エージェント（作業用のコピーで、ファイルを直接変え、テストを動かせる）')
    if (card.image && card.agentKind && AGENT_WORDS[card.agentKind] && card.image.via === 'agent') lines.push(`  自前の機能：${AGENT_WORDS[card.agentKind]}`)
    // 0.6.9（A）：アプリのキーで作れるもの（中継の道具。計画の承認が、その額の承認）
    const gens = GEN_NEEDS.filter((n) => card.appGen?.[n]).map((n) => {
      const g = card.appGen![n]!
      return `${n === 'image' ? '画像' : MEDIA_WORDS[n as MediaNeed]}（${g.model}・${g.priceUsd !== undefined ? `1${n === 'image' ? '枚' : '回'}約 ${g.priceUsd.toFixed(3)} ドル` : '単価は不明'}）`
    })
    if (gens.length > 0) {
      lines.push(`  アプリのキーで作れる：${gens.join('・')}。needs と、images・media の数に書いた作業だけ、その数まで（承認の画面で、人がその額を承認する）。できたファイルは、作業用のコピーの assets/ に置かれる`)
      if (card.image?.via === 'agent' && card.appGen?.image) lines.push('  画像は、自前の機能（契約の枠）とアプリのキーの、どちらでも作れる。アプリのキーで作らせる作業だけ、imageTool に "app" と書く（書かなければ、自前の機能）')
    }
    const net = card.abilities.includes('network')
    const mcp = card.abilities.filter((a) => a.startsWith('mcp:')).map((a) => a.slice(4))
    const browser = card.abilities.includes('browser')
    if (net || mcp.length > 0 || browser) {
      const what = [net ? 'ネット（network）' : '', mcp.length > 0 ? `MCP（${mcp.join('・')}）` : '', browser ? 'アプリの内蔵ブラウザ（browser＝この PC の中のページだけ／browser:web＝外のサイトも。人がログインしたサイトを使える。支払い・送信・削除・パスワードはできない。画面の写しは、アプリが記録に残すだけで、リポジトリのファイルにはならない。完成の条件に、写しのファイルを入れない）' : ''].filter(Boolean).join('・')
      lines.push(`  承認があれば使える：${what}。needs に書いた作業だけ、その作業のあいだだけ使えます`)
    }
    const engines = card.abilities.filter(isEngineNeed)
    if (engines.length > 0) {
      lines.push(`  エンジン（承認があれば使える）：${engines.join('・')}（アプリが、作業用のコピーの中のプロジェクトをエディターで開き、作業者が MCP で操作する。エディターの中ではコードが動くので、人が作業ごとに許したときだけ。Blender は、.blend を作業用のコピーに置く。Godot は、project.godot を作業用のコピーのいちばん上に置く）`)
    }
    if (card.accessCaution) lines.push(`  注意：${card.accessCaution}`)
  } else {
    lines.push('  種類：チャット（文章・表・コードを、文章で返す。ファイルは直接変えない）')
    const tools = [
      card.image ? `画像の生成（${card.image.model ?? '画像のモデル'}。1枚ごとに人が承認）` : '',
      card.abilities.includes('browser') ? `アプリの内蔵ブラウザ（browser＝この PC の中のページだけ／browser:web＝外のサイトも。画面の写しを読んで操作する。写しの枚数だけトークンの料金がかかる。送信・上げるは人に聞く）` : '',
      ...MEDIA_NEEDS.map((n) => (card.gen?.[n] ? `${MEDIA_WORDS[n]}の生成（${card.gen[n]!.model}。1回ごとに人が承認）` : '')),
      card.abilities.includes('docs') ? '文書と表' : '',
      card.abilities.includes('memory') ? '記憶' : '',
      card.abilities.includes('web') ? 'Web 検索' : '',
      ...card.abilities.filter((a) => a.startsWith('mcp:')).map((a) => `MCP（${a.slice(4)}）`),
    ].filter(Boolean)
    lines.push(`  使える道具：${tools.length > 0 ? tools.join('・') : 'なし'}`)
  }
  const needs = card.abilities.filter((a) => a !== 'memory')
  lines.push(`  needs に書ける機能：${needs.length > 0 ? needs.join(', ') : '（なし。文章で返す作業だけ）'}`)
  lines.push(`  役割：${card.role || '（指定なし）'}`)
  return lines.join('\n')
}

/** チーム全体の情報（計画の指示に添える） */
export interface TeamInfo {
  /** 同時に進められる作業の数（同時に進めない設定なら 1） */
  parallel: number
  /** この実行の予算の上限（米ドル） */
  budgetUsd: number
  /** エージェントの作業に、別の会社のレビューが入る */
  crossReview: boolean
}

export function teamText(team: TeamInfo): string {
  return [
    'チームの決まり：',
    team.parallel > 1 ? `- 互いに関係しない作業は、${team.parallel}つまで同時に進みます。` : '- 作業は、1つずつ順に進みます。',
    Number.isFinite(team.budgetUsd)
      ? `- この実行の予算の上限は ${team.budgetUsd.toFixed(2)} ドルです。超えそうになると、作業は止まります。`
      : '- この実行の予算の上限はありません（使った額は数えています）。むだな呼び出しは、しないでください。',
    team.crossReview ? '- エージェントの作業は、別の会社のモデルが、変更を見直します（そのあと、あなたが確認します）。' : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** needs の値を、決まった形に直す（大文字・言い換え・空白）。知らない値は、そのまま小文字で残す */
export function normalizeNeed(raw: string): string | undefined {
  const v = raw.trim()
  if (!v) return undefined
  const lower = v.toLowerCase()
  if (['browser:web', 'browser:external', 'browser:outside', 'browser:internet', '内蔵ブラウザ（外も）'].includes(lower)) return 'browser:web'
  if (['browser', 'browser:local', 'built-in browser', 'builtin browser', '内蔵ブラウザ'].includes(lower)) return 'browser'
  if (['engine:blender', 'blender', 'engine：blender'].includes(lower)) return 'engine:blender'
  if (['engine:godot', 'godot', 'engine：godot', 'godot engine'].includes(lower)) return 'engine:godot'
  if (/^mcp[:：]/i.test(v)) {
    const name = v.slice(4).trim()
    return name ? `mcp:${name}` : undefined
  }
  if (['file', 'files', 'code', 'repo', 'ファイル'].includes(lower)) return 'files'
  if (['image', 'images', 'img', '画像'].includes(lower)) return 'image'
  if (['music', 'bgm', 'audio', 'sound', 'song', '音楽', '音', '曲'].includes(lower)) return 'music'
  if (['3d', '3d_model', '3dmodel', 'model3d', 'glb', 'mesh', '3dモデル'].includes(lower)) return '3d'
  if (['video', 'movie', 'clip', '動画', '映像'].includes(lower)) return 'video'
  if (['doc', 'docs', 'document', 'documents', 'sheet', 'table', '文書', '表'].includes(lower)) return 'docs'
  if (['web', 'search', 'web_search', 'websearch', '検索'].includes(lower)) return 'web'
  if (['network', 'net', 'internet', 'download', 'ネット', 'ネットワーク', 'インターネット'].includes(lower)) return 'network'
  return lower
}

const sameMcp = (a: string, b: string): boolean => a.slice(4).trim().toLowerCase() === b.slice(4).trim().toLowerCase()

/** その名刺が、その機能を持っているか */
export function hasAbility(card: SeatCard | undefined, need: string): boolean {
  if (!card) return false
  if (need.startsWith('mcp:')) return card.abilities.some((a) => a.startsWith('mcp:') && sameMcp(a, need))
  return card.abilities.includes(need)
}

/** 0.6.10（B）：Tripo の Web のサイト（3D の API のキーが無いときの、3D の道） */
export const TRIPO_WEB_SITE = 'tripo3d.ai'

/** 0.6.10（B）：3D を、内蔵ブラウザで Tripo のサイトで作る作業か（needs に 3d と browser:web、sites に tripo3d.ai） */
export function web3dTask(task: { needs?: string[]; sites?: string[]; revoked?: string[] }): boolean {
  const needs = task.needs ?? []
  if (!needs.includes('3d') || !needs.includes('browser:web') || (task.revoked ?? []).includes('browser:web')) return false
  return (task.sites ?? []).some((s) => {
    const host = s.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/:]/)[0]
    return host === TRIPO_WEB_SITE || host.endsWith(`.${TRIPO_WEB_SITE}`)
  })
}

/** 作業の needs の1つを、その名刺で満たせるか。0.6.10（B）：3d は、Tripo のサイトを開ける browser:web の席でも満たせる */
export function meetsNeed(card: SeatCard | undefined, need: string, task: { needs?: string[]; sites?: string[]; revoked?: string[] }): boolean {
  if (hasAbility(card, need)) return true
  return need === '3d' && web3dTask(task) && hasAbility(card, 'browser:web')
}

/** 3D の API（アプリのキーの 3D の道具）を使える作業者がいるか */
export const has3dApi = (cards: SeatCard[]): boolean => cards.some((c) => c.abilities.includes('3d'))

/** 足りない機能（作業ごと）。nobody は、チームの誰も持っていない機能 */
export interface NeedGap {
  taskId: string
  seatName: string
  missing: string[]
  nobody: string[]
}

export function needGaps(tasks: { id: string; seatId: string; needs?: string[]; revoked?: string[]; sites?: string[] }[], cards: SeatCard[]): NeedGap[] {
  const out: NeedGap[] = []
  for (const t of tasks) {
    const card = cards.find((c) => c.seatId === t.seatId)
    const missing = (t.needs ?? []).filter((n) => !meetsNeed(card, n, t) || (t.revoked ?? []).includes(n))
    if (missing.length === 0) continue
    out.push({ taskId: t.id, seatName: card?.name ?? t.seatId, missing, nobody: missing.filter((n) => !cards.some((c) => meetsNeed(c, n, t))) })
  }
  return out
}

/** 出し直しを頼む文（どの作業に、どの機能が足りないか） */
export function gapText(gaps: NeedGap[]): string {
  return gaps
    .map((g) => {
      const who = g.missing.filter((n) => !g.nobody.includes(n))
      return [
        `- ${g.taskId}：担当の「${g.seatName}」は、${g.missing.join(', ')} を持っていません。`,
        who.length > 0 ? `${who.join(', ')} を持っている作業者に、割り振り直してください。` : '',
        g.nobody.length > 0 ? `${g.nobody.join(', ')} は、チームの誰も持っていません。その機能を使わない方法に変えるか、needs から外してください。` : '',
      ]
        .filter(Boolean)
        .join('')
    })
    .join('\n')
}

/** 0.6.0（B）：アプリの内蔵ブラウザ（browser＝この PC の中だけ／browser:web＝外のサイトも） */
export const BROWSER_NEEDS = ['browser', 'browser:web']
export const isBrowserNeed = (need: string): boolean => BROWSER_NEEDS.includes(need)

/** 0.6.4（C）：エンジン（エディターを開いて、MCP で操作する）。エディターの中ではコードが動くので、人が作業ごとに許す（計画を読んだときは、外しておく） */
export const ENGINE_KINDS = ['blender', 'godot'] as const
export type EngineKind = (typeof ENGINE_KINDS)[number]
export const isEngineKind = (kind: string): kind is EngineKind => (ENGINE_KINDS as readonly string[]).includes(kind)
export const ENGINE_NEEDS = ENGINE_KINDS.map((k) => `engine:${k}`)
export const isEngineNeed = (need: string): boolean => ENGINE_NEEDS.includes(need)

/** MCP のサーバーのつなぎ先（コマンドと引数）から、どのエンジンの見本かを見分ける（Rust の engine::server_engine と同じ決まり） */
export function serverEngine(target: string): EngineKind | undefined {
  const lower = target.toLowerCase()
  if (lower.includes('projects.blender.org/lab/blender_mcp') || lower.includes('blender_mcp')) return 'blender'
  if (lower.includes('@coding-solo/godot-mcp') || lower.includes('godot-mcp')) return 'godot'
  return undefined
}

/** その作業で、作業者に許すもの（承認した計画の needs のうち、名刺にあって、人が外していないもの） */
export interface TaskAccess {
  network: boolean
  /** MCP のサーバーの名前 */
  mcp: string[]
  /** 0.6.0（B）：アプリの内蔵ブラウザ（local＝この PC の中だけ／external＝外も）。無ければ、使わせない */
  browser?: 'local' | 'external'
  /** 0.6.0：人が外した、自分の MCP の名前 */
  ownMcpOff?: string[]
  /** 0.6.2（E1）：外のサイトも使う作業で、計画に書いた、開くサイト。ここに無いサイトは、開く前に人に聞く（空なら、開くたびに聞く） */
  sites?: string[]
  /** 0.6.4（C）：エディターを開いて、MCP で操作させるエンジン（人が、この作業で許したものだけ） */
  engines?: EngineKind[]
  /** 0.6.9（A）：アプリの生成の道具（承認した数と額まで） */
  gen?: TaskGenGrant
  /** 0.6.15：言葉で開く・止める道具（その会話の作業場所と成果だけ。計画には書かない。アプリが足す） */
  open?: boolean
}

/** 0.6.2（E1）：計画に書くサイトの名前を、決まった形に直す（小文字・住所の名前だけ・「*.」「www.」を落とす）。形が正しくなければ undefined */
export function normalizeSite(raw: string): string | undefined {
  let s = raw.trim().toLowerCase()
  const scheme = s.indexOf('://')
  if (scheme >= 0) s = s.slice(scheme + 3)
  s = s.split(/[/?#]/)[0]
  s = s.slice(s.lastIndexOf('@') + 1).split(':')[0]
  s = s.replace(/^\*\./, '').replace(/^www\./, '').replace(/\.$/, '')
  return s.length > 0 && s.length <= 253 && s.includes('.') && /^[a-z0-9.-]+$/.test(s) && !s.startsWith('.') && !s.includes('..') ? s : undefined
}

/** 自分の MCP を外した印（task.revoked に入れる） */
export const OWN_MCP = 'own:'

/** 0.6.9（A）：エージェントの作業で、画像をどちらで作るか（own＝自前の機能／app＝アプリのキー。作らなければ undefined） */
export function agentImageVia(task: { needs?: string[]; revoked?: string[]; imageTool?: 'app' }, card: SeatCard | undefined): 'own' | 'app' | undefined {
  if (!card || card.kind !== 'agent' || !task.needs?.includes('image') || task.revoked?.includes('image') || !hasAbility(card, 'image')) return undefined
  const own = card.image?.via === 'agent'
  if (card.appGen?.image && (!own || task.imageTool === 'app')) return 'app'
  return own ? 'own' : undefined
}

/** 0.6.9（A）：その作業で、作業者に渡す生成の許可（承認した数と額。無ければ undefined） */
export function taskGen(
  task: { needs?: string[]; revoked?: string[]; images?: number; media?: Partial<Record<MediaNeed, number>>; imageTool?: 'app'; imageModel?: string },
  card: SeatCard | undefined,
  choices: ImageChoice[] = [],
): TaskGenGrant | undefined {
  if (!card?.appGen || card.kind !== 'agent') return undefined
  const tools: TaskGenGrant['tools'] = []
  // 0.6.13（C）：計画で、この作業の画像のモデルを決めてあれば、それ（中継で渡せるものだけ）
  const chosen = choices.find((c) => c.key === task.imageModel && c.spec)
  for (const kind of GEN_NEEDS) {
    const g = kind === 'image' && card.appGen.image && chosen?.spec ? { model: chosen.label, priceUsd: chosen.priceUsd, spec: chosen.spec } : card.appGen[kind]
    if (!g || !task.needs?.includes(kind) || task.revoked?.includes(kind)) continue
    if (kind === 'image' && agentImageVia(task, card) !== 'app') continue
    const count = kind === 'image' ? plannedImageCount(task) : plannedMediaCount(task, kind)
    if (count <= 0) continue
    tools.push({ ...g.spec, kind, maxCount: count, unitUsd: g.priceUsd ?? 0 })
  }
  if (tools.length === 0) return undefined
  return { tools, capUsd: tools.reduce((sum, t) => sum + t.maxCount * t.unitUsd, 0) }
}

// plan.ts の plannedImages・plannedMedia と同じ数え方（循環の import を避けて、ここにも置く）
const plannedImageCount = (task: { needs?: string[]; images?: number }): number => (task.needs?.includes('image') ? Math.min(8, Math.max(1, Math.round(task.images ?? 1))) : 0)
const plannedMediaCount = (task: { needs?: string[]; media?: Partial<Record<MediaNeed, number>> }, need: MediaNeed): number =>
  task.needs?.includes(need) ? Math.min(4, Math.max(1, Math.round(task.media?.[need] ?? 1))) : 0

export function taskAccess(
  task: { needs?: string[]; revoked?: string[]; sites?: string[]; images?: number; media?: Partial<Record<MediaNeed, number>>; imageTool?: 'app'; imageModel?: string },
  card: SeatCard | undefined,
  choices: ImageChoice[] = [],
): TaskAccess {
  const granted = (task.needs ?? []).filter((n) => !(task.revoked ?? []).includes(n) && hasAbility(card, n))
  const off = (card?.ownMcp ?? []).filter((name) => (task.revoked ?? []).includes(OWN_MCP + name))
  const browser = granted.includes('browser:web') ? 'external' : granted.includes('browser') ? 'local' : undefined
  const engines = ENGINE_KINDS.filter((k) => granted.includes(`engine:${k}`))
  // エンジンを許したら、その操作に使う MCP のサーバーも渡す（エンジンを許していない作業には、エンジンの MCP は、アプリが見せない）
  const engineMcp = engines.flatMap((k) => card?.engineMcp?.[k] ?? [])
  const gen = taskGen(task, card, choices)
  return {
    network: granted.includes('network'),
    mcp: [...new Set([...granted.filter((n) => n.startsWith('mcp:')).map((n) => n.slice(4).trim()), ...engineMcp])],
    ...(engines.length > 0 ? { engines } : {}),
    ...(browser ? { browser } : {}),
    ...(browser === 'external' ? { sites: task.sites ?? [] } : {}),
    ...(off.length > 0 ? { ownMcpOff: off } : {}),
    ...(gen ? { gen } : {}),
  }
}

/** 作業者が「ネット・MCP が要る」と言って止まったときの、決まった書き方（指示書で頼む） */
export const ACCESS_NEEDED_MARK = 'ACCESS_NEEDED:'

/**
 * 作業者の報告から、「要るのに許されていなかったもの」を読む。
 * 形：「ACCESS_NEEDED: network, mcp:名前 — 理由」。読めなければ undefined
 */
export function accessNeeded(text: string, granted: TaskAccess): { needs: string[]; reason: string } | undefined {
  const line = text.split(/\r?\n/).reverse().find((l) => l.includes(ACCESS_NEEDED_MARK))
  if (!line) return undefined
  const rest = line.slice(line.indexOf(ACCESS_NEEDED_MARK) + ACCESS_NEEDED_MARK.length)
  const [head, ...why] = rest.split(/\s[—–-]{1,2}\s|\s:\s/)
  const needs = [...new Set(head.split(/[,、\s]+/).map((n) => normalizeNeed(n.replace(/[`*]/g, ''))).filter((n): n is string => n === 'network' || !!n?.startsWith('mcp:') || isBrowserNeed(n ?? '') || isEngineNeed(n ?? '')))]
  const missing = needs.filter((n) =>
    n === 'network'
      ? !granted.network
      : n === 'browser'
        ? !granted.browser
        : n === 'browser:web'
          ? granted.browser !== 'external'
          : isEngineNeed(n)
            ? !(granted.engines ?? []).some((k) => `engine:${k}` === n)
            : !granted.mcp.some((m) => m.toLowerCase() === n.slice(4).toLowerCase()),
  )
  if (missing.length === 0) return undefined
  return { needs: missing.slice(0, 6), reason: why.join(' ').trim().slice(0, 600) }
}
