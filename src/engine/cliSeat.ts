/**
 * 契約で動く席（CLI の席）。利用者の PC に入っていて、利用者がログインしてある CLI（Claude Code・Codex CLI・OpenCode・Cursor CLI）を、
 * 画面を出さずに・読むだけで1回動かして、マネージャーや他社の確認の席として使う。
 * API キーは使わない（月額の契約の枠の中で動く）。起動は Rust 側が行い、ここでは、指示の組み立てと、出力の読み取りだけをする
 */
import { agentModelProblem, AGENT_LABEL, createAgentParser, type AgentKind } from './agents'
import type { Billing, ChatMessage, ChatRequest, ChatResult, ModelInfo, Provider, Seat } from './types'

export const CLI_PROVIDER_ID = 'cli'

/**
 * 契約の席にできる CLI。DeepSeek Harness は、入れない（契約が無い）。
 * Antigravity CLI（agy）は、0.6.30 から、設定なしで席にできる（LOGIN_AT_CALL_CLI_SEAT_KINDS）。
 * Gemini CLI は、利用者が設定でオンにしたときだけ（0.6.23。GOOGLE_OPT_IN_CLI_SEAT_KINDS）。
 * Grok Build・Muse Code は、0.6.26〜0.6.33 は設定でオンにしたときだけ、0.6.34 から設定なしで席にできる（LOGIN_AT_CALL_CLI_SEAT_KINDS）。
 * Kiro CLI は、設定でオンにしたときだけ（0.6.33。OPT_IN_CLI_SEAT_KINDS）
 */
export type CliSeatKind = Extract<AgentKind, 'claude' | 'codex' | 'opencode' | 'cursor' | 'antigravity' | 'gemini' | 'grok' | 'muse' | 'copilot' | 'kiro'>
/** いつも席にできる CLI（最初の席・「契約だけで始める」で、自動で選ぶのは、この中からだけ） */
export const CLI_SEAT_KINDS: readonly CliSeatKind[] = ['claude', 'codex', 'opencode', 'cursor']
/** 0.6.23：Google の CLI（0.6.31 から、予約の実行で飛ばすのは Gemini CLI だけ。schedule.ts） */
export const GOOGLE_CLI_SEAT_KINDS: readonly CliSeatKind[] = ['antigravity', 'gemini']
/**
 * 0.6.30：設定なしで席にできるが、ログインを確かめる公式のコマンドが無い CLI（Antigravity CLI）。
 * 2026-12-01 の Antigravity の規約（第6項）とよくある質問が、改造しない agy を、ほかのしくみから画面なしで呼ぶことを許した。
 * 登録してあれば候補に出す（ログインしていなければ、呼んだときに分かる）。ログインが分からないので、自動では選ばない。
 * 0.6.33：GitHub Copilot CLI も（GitHub の文書が、スクリプト・自動化から画面なしで動かすことを案内している。持ち主の判断で、警告は出さない）。
 * 0.6.34：Grok Build・Muse Code も（どちらの規約も、ほかのアプリから改造しない CLI を動かすことを禁じていない。持ち主の「はっきり禁止されてないならClaudeと同じやん、入れてよ」から）
 */
export const LOGIN_AT_CALL_CLI_SEAT_KINDS: readonly CliSeatKind[] = ['antigravity', 'copilot', 'grok', 'muse']
/**
 * 0.6.23：利用者の Google のログイン（契約）のまま、設定でオンにしたときだけ席にできる Google の CLI（Gemini CLI）。
 * Gemini CLI の規約は、Gemini CLI の OAuth で、ほかのソフトからサービスに直にアクセスすることを認めていない（アカウントを止めることがある）。
 * そのため既定はオフ。設定でオンにしたときだけ候補に出す。自動では選ばない
 */
export const GOOGLE_OPT_IN_CLI_SEAT_KINDS: readonly CliSeatKind[] = ['gemini']
/**
 * 設定でオンにしたときだけ候補に出す、ほかの会社の CLI。自動では選ばない。
 * 0.6.26〜0.6.33 は Grok Build・Muse Code もここにあった（0.6.34 で LOGIN_AT_CALL_CLI_SEAT_KINDS へ）。
 * 0.6.33：Kiro CLI（AWS）（Kiro の料金のよくある質問が、Kiro の画面の外へ頼みを回す、ほかの自動化のしくみでの利用を認めていない。当たるかが、はっきりしない）
 */
export const OPT_IN_CLI_SEAT_KINDS: readonly CliSeatKind[] = ['kiro']
const ALL_CLI_SEAT_KINDS: readonly CliSeatKind[] = [...CLI_SEAT_KINDS, ...GOOGLE_CLI_SEAT_KINDS, ...LOGIN_AT_CALL_CLI_SEAT_KINDS, ...OPT_IN_CLI_SEAT_KINDS]

export const isGoogleCliKind = (kind: string): boolean => (GOOGLE_CLI_SEAT_KINDS as readonly string[]).includes(kind)
/** 0.6.30：設定でオンにしたときだけ席にできる Google の CLI か（Gemini CLI） */
export const isGoogleOptInCliKind = (kind: string): boolean => (GOOGLE_OPT_IN_CLI_SEAT_KINDS as readonly string[]).includes(kind)
/** 0.6.26：設定でオンにしたときだけ席にできる、ほかの会社の CLI か */
export const isOptInCliKind = (kind: string): boolean => (OPT_IN_CLI_SEAT_KINDS as readonly string[]).includes(kind)
/** 0.6.26：設定でオンにする CLI（0.6.34 から Gemini CLI・Kiro CLI。0.6.30 から、Antigravity CLI は入らない）。最初の席・「契約だけで始める」・最後に選んだ席にしない */
export const isManualCliKind = (kind: string): boolean => isGoogleOptInCliKind(kind) || isOptInCliKind(kind)

/**
 * 席の一覧に出す、モデルの候補（無印＝その CLI の既定も、いつも出す）。OpenCode で Anthropic のモデルは、選べない。
 * 0.8.48：Codex CLI・Antigravity CLI は、CLI の公式の一覧のコマンドで、そのアカウントで使えるものを取る（CliStatus の models）。
 * Claude Code は、別名（CLI の側で、いつも新しいモデルを指す。公式の cli-reference に fable も）。GitHub Copilot CLI は auto（Copilot が選ぶ）
 */
export const CLI_MODEL_CHOICES: Record<CliSeatKind, readonly string[]> = {
  claude: ['opus', 'sonnet', 'haiku', 'fable'],
  codex: [],
  opencode: ['openai/gpt-5.5', 'deepseek/deepseek-v4-pro', 'xai/grok-4.7'],
  cursor: ['auto'],
  antigravity: [],
  gemini: [],
  grok: [],
  muse: [],
  copilot: ['auto'],
  kiro: [],
}

export const isCliSeat = (seat: Pick<Seat, 'providerId'>): boolean => seat.providerId === CLI_PROVIDER_ID

/**
 * 0.6.51：CLI の払い方を、ログインの状態から決める。
 * このアプリは、CLI に API キーを渡さず、キーの環境変数も外す（STRIPPED_ENV）。それでも、CLI そのものに API キーで
 * ログインしてあれば（Claude Code の Console・Codex の API キーなど）、CLI はそれで動き、使ったぶんだけ料金がかかる。
 * - ログインの種類が分かるもの：key＝従量、subscription＝定額
 * - OpenCode：登録したログインとキーの中から、モデルごとに使うものが決まる。分かるのは「キーがある」ときだけなので、ほかは unknown
 * - ログインの種類を確かめる口が無いもの（Antigravity CLI・GitHub Copilot CLI・Kiro CLI）と、
 *   Google のログインに決めて動かす Gemini CLI の席：契約のログインでだけ動く＝定額
 * - 0.6.52：Grok Build・Muse Code は、キーと分かれば key、ほかは unknown（定額と言い切れない）
 * - ほか：確かめられない＝unknown（定額の欄に出すが、注意を出す）
 */
export function cliBilling(kind: AgentKind, method: string | null | undefined): Billing {
  if (method === 'key') return 'key'
  if (kind === 'opencode') return 'unknown'
  // 0.6.52：Grok Build は、ログインの見分けが弱く（grok models の出力の言葉だけ）、定額のはずのときも料金を知らせてくる。
  // Muse Code は、作業者のとき、このアプリが1トークンごとの単価で料金を数える。どちらも定額と言い切らない（迷ったら不明の側）
  if (kind === 'grok' || kind === 'muse') return 'unknown'
  if (method === 'subscription') return 'plan'
  if (kind === 'antigravity' || kind === 'copilot' || kind === 'kiro' || kind === 'gemini') return 'plan'
  return 'unknown'
}

/**
 * 0.6.51：作業者（エージェント）の払い方。keyBilled＝このアプリの設定で API キーを渡す（Rust の key_billed）。
 * Gemini CLI・DeepSeek Harness の作業者は、いつも API キー（前の版の Rust が keyBilled を返さなくても、従量にする）
 */
export function agentBilling(kind: AgentKind, keyBilled: boolean | undefined, method: string | null | undefined): Billing {
  if (keyBilled || kind === 'gemini' || kind === 'deepseek') return 'key'
  return cliBilling(kind, method)
}

/** 0.6.50：CLI の席の名前。名前が CLI で終わるもの（Codex CLI など）は、そのまま。ほかは「（CLI）」を付ける */
export const cliName = (kind: CliSeatKind): string => (/CLI$/.test(AGENT_LABEL[kind]) ? AGENT_LABEL[kind] : `${AGENT_LABEL[kind]}（CLI）`)

/** 席のモデルID（「種類」か「種類:モデル」）から、CLI の種類 */
export function cliKindOf(seat: Pick<Seat, 'providerId' | 'modelId'>): CliSeatKind | undefined {
  if (!isCliSeat(seat)) return undefined
  const head = seat.modelId.split(':')[0]
  return ALL_CLI_SEAT_KINDS.find((k) => k === head)
}

/** 0.6.23：Google の CLI の席か（Antigravity CLI を含む。予約の実行で飛ばす） */
export const isGoogleCliSeat = (seat: Pick<Seat, 'providerId' | 'modelId'>): boolean => {
  const kind = cliKindOf(seat)
  return kind !== undefined && isGoogleCliKind(kind)
}

/** 0.6.26：設定でオンにする CLI の席か（0.6.34 から Gemini CLI・Kiro CLI） */
export const isManualCliSeat = (seat: Pick<Seat, 'providerId' | 'modelId'>): boolean => {
  const kind = cliKindOf(seat)
  return kind !== undefined && isManualCliKind(kind)
}

/** 0.6.26：設定でオンにする CLI の席の、名前に添える注意（どの会社のログインで動くか） */
export const OPT_IN_CLI_NOTE: Record<'kiro', string> = { kiro: 'AWS のログインで動く・規約に当たるおそれ' }

export function cliModelOf(seat: Pick<Seat, 'providerId' | 'modelId'>): string | undefined {
  if (!cliKindOf(seat)) return undefined
  const at = seat.modelId.indexOf(':')
  const model = at < 0 ? '' : seat.modelId.slice(at + 1).trim()
  return model || undefined
}

/** Rust 側に渡す、1回の呼び出し */
export interface CliChatInput {
  requestId: string
  kind: CliSeatKind
  model?: string
  prompt: string
  schema?: Record<string, unknown>
  images: { mime: string; data: string }[]
  webSearch: boolean
  /** 仕上げの判定：合わせた作業用のコピー（その実行の）を、読むだけで見せる */
  integrationRun?: string
  /** 作業の確認：その作業のエージェントの作業用のコピー（integrationRun の実行の）を、読むだけで見せる（0.5.2） */
  reviewTask?: string
  /** 0.5.5「動かして確かめる」：その実行で動かしたもの（URL）を見るブラウザの道具を渡す（check の id。Claude Code と Codex だけ） */
  playCheck?: string
  /** 0.5.6：画面の写しの名前の頭（「t1-review2」など） */
  checkLabel?: string
  /** 0.6.15：言葉で開く道具（開く・止める・フォルダ・VS Code）を中継で渡す会話（Claude Code と Codex だけ） */
  openConv?: string
  timeLimitSec?: number
  /** 0.6.23：Google の CLI の席を、利用者が設定でオンにしている（Rust 側は、これが無い Google の呼び出しを断る） */
  googleLogin?: boolean
  /** 0.6.26：設定でオンにする CLI の席（0.6.34 から Kiro CLI だけ）を、利用者がオンにしている（Rust 側は、これが無い呼び出しを断る） */
  optIn?: boolean
}

export interface CliChatOutcome {
  lines: string[]
  exitCode: number | null
  timedOut: boolean
  stopped: boolean
  stderr: string
  /** 動かして確かめたときの画面の写し（「呼び出しの ID/shot-N.png」） */
  shots?: string[]
}

/** ログインの状態。loggedIn：分からなければ null。method：subscription＝契約のログイン／key＝API キー */
export interface CliStatus {
  kind: AgentKind
  loggedIn: boolean | null
  method: 'subscription' | 'key' | null
  /** 0.6.56：ログインのほかに要るもの（payment＝支払い方法の登録。Muse Code） */
  need?: 'payment'
  /** 0.8.48：そのアカウントで、いま使えるモデル（CLI の公式の一覧のコマンドから。Codex CLI・Antigravity CLI） */
  models?: CliModel[]
}

/** 0.8.48：CLI で使えるモデル（id＝--model に渡す名前、name＝表示名） */
export interface CliModel {
  id: string
  name: string
}

/**
 * 0.8.48：席・作業者の候補に出すモデル。CLI の公式の一覧のコマンドで取れたものを先に使い、取れなければ固定の候補
 * （Claude Code の別名など、CLI の側で、いつも新しいモデルを指すもの）
 */
export function modelChoicesOf(status: Pick<CliStatus, 'models'> | undefined, fallback: readonly string[] | undefined): CliModel[] {
  if (status?.models?.length) return status.models
  return (fallback ?? []).map((id) => ({ id, name: id }))
}

/** 0.6.58：確かめるコマンドが無い CLI（GitHub Copilot CLI）を、1回だけ聞いて確かめた結果。reason：policy・login・timeout・failed */
export interface CliTry {
  ok: boolean
  reason?: 'policy' | 'login' | 'timeout' | 'failed'
}

/** CLI を動かす口（デスクトップ版の Rust 側） */
export interface CliSeatHost {
  chat(input: CliChatInput): Promise<CliChatOutcome>
  stop(requestId: string): Promise<void>
  status(): Promise<CliStatus[]>
}

/** 契約で動く席の、1回の実行での上限（ドルの予算の代わり）。calls＝呼び出しの回数、minutes＝時間（分） */
export const CLI_LIMITS = {
  calls: { min: 1, max: 500, default: 60 },
  minutes: { min: 1, max: 480, default: 60 },
} as const

/** 呼び出しの時間の上限（秒）。読むだけの答えなので、作業者より短い */
export const CLI_SEAT_TIME_SEC = 600
/** 動かして確かめる確認の時間の上限（秒）。ブラウザで操作して写しを撮るぶん、長くする */
export const CLI_CHECK_TIME_SEC = 900

/** 会話を、CLI に渡す1つの指示の文章にする（CLI は、会話の形では受け取らない） */
export function cliPrompt(messages: ChatMessage[]): string {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content.trim()).filter(Boolean)
  const turns = messages.filter((m) => m.role === 'user' || m.role === 'assistant')
  const parts: string[] = []
  if (system.length > 0) parts.push(`# 決まりごと\n\n${system.join('\n\n')}`)
  parts.push(
    '# この呼び出しについて\n\nあなたは、会話の席の1つとして答えます。ファイルを書き換えたり、コマンドを動かしたりはしないでください（読むだけの道具しかありません）。下の会話の続きとして、最後の「利用者」の発言に答えてください。',
  )
  const body = turns
    .map((m) => {
      const pdfs = (m.attachments ?? []).filter((a) => a.kind === 'pdf').map((a) => `（添付「${a.name}」は PDF のため、この席には渡せていません）`)
      return `## ${m.role === 'user' ? '利用者' : 'あなた（前の発言）'}\n\n${[m.content.trim(), ...pdfs].filter(Boolean).join('\n\n')}`
    })
    .join('\n\n')
  parts.push(`# 会話\n\n${body}`)
  return parts.join('\n\n')
}

/** 失敗の文面（ErrorNote が、ログインの手順や、枠の戻る時刻を出せる形にする） */
// 0.6.52：Muse Code は「missing meta credentials: run `muse login`」と出す
const NOT_LOGGED_IN = /not logged in|please run \/login|login required|unauthorized|authentication|auth(entication)? required|no credentials|missing [a-z ]*credentials|sign in/i
const USAGE_LIMIT = /you['’]?ve hit your [a-z0-9 ]*limit|usage limit reached|you['’]?ve reached your [a-z0-9 ]*limit|rate limit/i

export interface CliSeatProviderOptions {
  host: CliSeatHost
  newId?: () => string
  /** 0.6.23：Gemini CLI の席を、利用者が設定でオンにしているか（書いていなければ、オフ）。0.6.30 から、Antigravity CLI には使わない */
  googleLogin?: (kind: CliSeatKind) => boolean
  /** 0.6.26：設定でオンにする CLI の席（0.6.34 から Kiro CLI だけ）を、利用者がオンにしているか（書いていなければ、オフ） */
  optIn?: () => { kiro?: boolean }
}

/** 契約で動く席の「接続先」 */
export function createCliSeatProvider(o: CliSeatProviderOptions): Provider {
  const newId = o.newId ?? (() => crypto.randomUUID())
  const googleOn = (kind: CliSeatKind): boolean => o.googleLogin?.(kind) === true
  const optOn = (kind: CliSeatKind): boolean => kind === 'kiro' && o.optIn?.()[kind] === true
  /** 0.6.52：一覧を作ったときの、CLI ごとの払い方（返事の料金を、定額のときだけ 0 にするため） */
  const billingOf = new Map<CliSeatKind, Billing>()
  const billingFor = async (kind: CliSeatKind): Promise<Billing> => {
    const known = billingOf.get(kind)
    if (known) return known
    const method = await o.host
      .status()
      .then((list) => list.find((s) => s.kind === kind)?.method)
      .catch(() => undefined)
    return cliBilling(kind, method)
  }
  return {
    id: CLI_PROVIDER_ID,
    async listModels(): Promise<ModelInfo[]> {
      const statuses = await o.host.status()
      billingOf.clear()
      for (const s of statuses) {
        const kind = ALL_CLI_SEAT_KINDS.find((k) => k === s.kind)
        if (kind) billingOf.set(kind, cliBilling(kind, s.method))
      }
      const out: ModelInfo[] = []
      for (const s of statuses) {
        const kind = CLI_SEAT_KINDS.find((k) => k === s.kind)
        // ログインしてある CLI だけを、席の候補に出す（分からないものも出さない）
        if (!kind || s.loggedIn !== true) continue
        const common = { supportsJsonSchema: true, supportsImages: kind !== 'cursor', supportsPdf: false, supportsWebSearch: kind !== 'cursor', billing: cliBilling(kind, s.method) }
        out.push({ id: kind, name: cliName(kind), ...common })
        for (const model of modelChoicesOf(s, CLI_MODEL_CHOICES[kind])) out.push({ id: `${kind}:${model.id}`, name: `${AGENT_LABEL[kind]}（${model.name}）`, ...common })
      }
      // 0.6.30：Antigravity CLI は、設定なしで出す。ログインを確かめる公式のコマンドが無いので、登録してあれば出す
      // （ログインしていなければ、呼んだときに「ログインしていない」と出る）。作業フォルダの外（添付の画像の置き場）を読ませず、Web も読ませない
      for (const s of statuses) {
        const kind = LOGIN_AT_CALL_CLI_SEAT_KINDS.find((k) => k === s.kind)
        if (!kind || s.loggedIn === false) continue
        const common = { supportsJsonSchema: true, supportsImages: false, supportsPdf: false, supportsWebSearch: false, billing: cliBilling(kind, s.method) }
        out.push({ id: kind, name: cliName(kind), ...common })
        // 0.8.48：モデルの候補も（Antigravity CLI は agy models から。GitHub Copilot CLI は auto）
        for (const model of modelChoicesOf(s, CLI_MODEL_CHOICES[kind])) out.push({ id: `${kind}:${model.id}`, name: `${AGENT_LABEL[kind]}（${model.name}）`, ...common })
      }
      // 0.6.23：Gemini CLI は、設定でオンにしたときだけ。名前に、いつも規約の注意を入れる
      for (const s of statuses) {
        const kind = GOOGLE_OPT_IN_CLI_SEAT_KINDS.find((k) => k === s.kind)
        if (!kind || !googleOn(kind) || s.loggedIn === false) continue
        out.push({ id: kind, name: `${AGENT_LABEL[kind]}（Google のログインで動く・規約違反のおそれ）`, supportsJsonSchema: true, supportsImages: true, supportsPdf: false, supportsWebSearch: true, billing: cliBilling(kind, s.method) })
      }
      // 0.6.26：設定でオンにする CLI（0.6.34 から Kiro CLI だけ）も、オンにしたときだけ。
      // 「ログインしていない」と分かったときだけ外す（ログインしていなければ、呼んだときに出る）。名前に、いつも注意を入れる。
      // 画像（作業フォルダの外）と、CLI の自前の Web 検索は、使わない
      for (const s of statuses) {
        const kind = OPT_IN_CLI_SEAT_KINDS.find((k) => k === s.kind)
        if (!kind || !optOn(kind) || s.loggedIn === false) continue
        out.push({ id: kind, name: `${AGENT_LABEL[kind]}（${OPT_IN_CLI_NOTE[kind as 'kiro']}）`, supportsJsonSchema: true, supportsImages: false, supportsPdf: false, supportsWebSearch: false, billing: cliBilling(kind, s.method) })
      }
      return out
    },
    async streamChat(req: ChatRequest): Promise<ChatResult> {
      const seat = { providerId: CLI_PROVIDER_ID, modelId: req.model }
      const kind = cliKindOf(seat)
      if (!kind) throw new Error(`cli_unknown: ${req.model}`)
      // 0.6.23：設定でオフにしたあとに残っている Gemini CLI の席は、動かさない（0.6.30 から、Antigravity CLI は設定なしで動く）
      const google = isGoogleOptInCliKind(kind)
      if (google && !googleOn(kind)) throw new Error(`cli_google_off[${kind}]`)
      // 0.6.26：設定でオフにしたあとに残っている、設定でオンにする CLI（0.6.34 から Kiro CLI だけ）の席も、動かさない
      const optIn = isOptInCliKind(kind)
      if (optIn && !optOn(kind)) throw new Error(`cli_opt_in_off[${kind}]`)
      const model = cliModelOf(seat)
      if (agentModelProblem(kind, model)) throw new Error(`agent_model_forbidden[${kind}]: ${model ?? ''}`)
      if (req.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const requestId = newId().replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) || `c${Date.now()}`
      const images = req.messages.flatMap((m) => (m.attachments ?? []).filter((a) => a.kind === 'image').map((a) => ({ mime: a.mime, data: a.data }))).slice(-16)
      const input: CliChatInput = {
        requestId,
        kind,
        ...(model ? { model } : {}),
        prompt: cliPrompt(req.messages),
        ...(req.jsonSchema ? { schema: req.jsonSchema.schema } : {}),
        images,
        webSearch: req.webSearch === true,
        timeLimitSec: CLI_SEAT_TIME_SEC,
        ...(google ? { googleLogin: true } : {}),
        ...(optIn ? { optIn: true } : {}),
      }
      if (req.integrationRun) input.integrationRun = req.integrationRun
      if (req.openConv && !req.jsonSchema && !req.integrationRun && (kind === 'claude' || kind === 'codex')) input.openConv = req.openConv
      if (req.integrationRun && req.reviewTask) input.reviewTask = req.reviewTask
      if (req.integrationRun && req.reviewTask && req.playCheck) {
        input.playCheck = req.playCheck
        if (req.checkLabel) input.checkLabel = req.checkLabel
        input.timeLimitSec = CLI_CHECK_TIME_SEC
      }
      const stop = (): void => void o.host.stop(requestId).catch(() => undefined)
      req.signal?.addEventListener('abort', stop, { once: true })
      let outcome: CliChatOutcome
      try {
        outcome = await o.host.chat(input)
      } finally {
        req.signal?.removeEventListener('abort', stop)
      }
      if (outcome.stopped || req.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const result = readCliOutcome(kind, outcome, req, await billingFor(kind))
      return outcome.shots?.length ? { ...result, shots: outcome.shots } : result
    },
  }
}

/** CLI の出力を、返事にする */
export function readCliOutcome(kind: CliSeatKind, outcome: CliChatOutcome, req: Pick<ChatRequest, 'jsonSchema' | 'onDelta'> = {}, billing: Billing = 'unknown'): ChatResult {
  const parser = createAgentParser(kind)
  for (const line of outcome.lines) parser.push(line)
  const summary = parser.summary()
  const detail = (summary.error || outcome.stderr || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  if (outcome.timedOut) throw new Error(`cli_timeout[${kind}]`)
  if (summary.limit || (summary.ok !== true && USAGE_LIMIT.test(detail))) {
    throw new Error(`agent_usage_limit[${kind}] ${summary.limit?.type ?? 'unknown'} ${summary.limit?.resetsAt ?? 0}: ${detail}`)
  }
  const failed = summary.ok === false || (summary.ok === undefined && outcome.exitCode !== 0)
  if (failed && NOT_LOGGED_IN.test(detail)) throw new Error(`agent_not_logged_in[${kind}] ${detail}`)
  let text = summary.structured !== undefined ? JSON.stringify(summary.structured) : summary.text
  if (failed && !text) throw new Error(`cli_failed[${kind}] exit ${outcome.exitCode ?? '?'}: ${detail}`)
  // JSON の形を頼んだのに、前後に説明を付けてきたときは、いちばん外側の { } だけを取り出す
  if (req.jsonSchema && text && !text.trim().startsWith('{')) {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) text = text.slice(start, end + 1)
  }
  if (text) req.onDelta?.(text)
  // 契約のログインで動いたか。CLI が知らせたときは、そのとおり。知らせないときは、ログインの種類で決める。
  // 0.6.52：定額と分かるときだけ 0。API キー・分からないときは、CLI が知らせた料金（無ければ「料金不明」）にする
  const subscription = summary.subscription ?? billing === 'plan'
  return {
    text,
    ...(summary.usage ? { usage: summary.usage } : {}),
    costUsd: subscription ? 0 : summary.costUsd,
    subscription,
    ...(summary.limitWarning ? { limitWarning: summary.limitWarning } : {}),
    ...(summary.quota ? { quota: { kind, ...summary.quota } } : {}),
  }
}
