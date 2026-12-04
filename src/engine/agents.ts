import { deepseekCostUsd } from './offpeak'
import type { Seat, Usage } from './types'

// コーディングエージェント（Claude Code・Codex CLI・Antigravity CLI・Gemini CLI・OpenCode・Cursor CLI・DeepSeek Harness・Grok Build・Muse Code）を、
// マネージャー型の作業者として使うための部品。
// エージェントの中身（考え方・道具・ログイン）は、各ツールに任せる。ここにあるのは、
// 「何を頼むか」「途中経過の読み方」「終わったあとの成果物のまとめ方」だけで、起動そのものは持たない（Rust 側が行う）。

/** エージェントの席の接続先ID（席の「モデル」には、エージェントの種類が入る） */
export const AGENT_PROVIDER_ID = 'agent'

export type AgentKind = 'claude' | 'codex' | 'antigravity' | 'gemini' | 'opencode' | 'cursor' | 'deepseek' | 'grok' | 'muse' | 'copilot' | 'kiro'

export const AGENT_KINDS: readonly AgentKind[] = ['claude', 'codex', 'antigravity', 'gemini', 'opencode', 'cursor', 'deepseek', 'grok', 'muse', 'copilot', 'kiro']

/** 0.6.33：契約の席（読むだけ）にだけ使い、作業者（コーディングエージェント）にはしない CLI（GitHub Copilot CLI・Kiro CLI） */
export const SEAT_ONLY_AGENT_KINDS: readonly AgentKind[] = ['copilot', 'kiro']
export const isSeatOnlyAgentKind = (kind: string): boolean => (SEAT_ONLY_AGENT_KINDS as readonly string[]).includes(kind)
/** 作業者にできる種類 */
export const WORKER_AGENT_KINDS: readonly AgentKind[] = AGENT_KINDS.filter((k) => !isSeatOnlyAgentKind(k))

export const AGENT_LABEL: Record<AgentKind, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  antigravity: 'Antigravity CLI',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  cursor: 'Cursor CLI',
  deepseek: 'DeepSeek Harness',
  grok: 'Grok Build',
  muse: 'Muse Code',
  copilot: 'GitHub Copilot CLI',
  kiro: 'Kiro CLI',
}

/**
 * 作っている会社（「別の会社のレビュー」で、違う会社かどうかを見るのに使う）。
 * OpenCode・Cursor CLI は、使うモデルの会社で決まる（agentVendor）。モデルが分からないときだけ、ここの値を使う
 */
export const AGENT_VENDOR: Record<AgentKind, string> = {
  claude: 'anthropic',
  codex: 'openai',
  antigravity: 'google',
  gemini: 'google',
  opencode: 'opencode',
  cursor: 'cursor',
  deepseek: 'deepseek',
  grok: 'xai',
  muse: 'meta',
  copilot: 'github',
  kiro: 'aws',
}

/**
 * 終わったときに、費用（米ドル）を知らせるか。知らせないエージェントの費用は「不明」になり、予算の上限は効かない。
 * OpenCode は、API キーで動いたときに費用（cost）を知らせる（ChatGPT のログインでは 0 なので、契約の枠として扱う）。
 * DeepSeek Harness は、トークン数から、このアプリが DeepSeek の単価（夜間の割引を含む）で計算する。
 * Muse Code は、トークン数から、標準の枠（Standard）の単価で計算する（目安。サブスクリプションの枠で動いたときは、実際には請求されない）
 */
export const AGENT_REPORTS_COST: Record<AgentKind, boolean> = { claude: true, codex: false, antigravity: false, gemini: false, opencode: true, cursor: false, deepseek: true, grok: false, muse: true, copilot: false, kiro: false }

/**
 * Muse Code の標準の枠（Standard）の単価（米ドル / 100万トークン。2026-11-19、Meta の公式の料金のページ）。
 * Contributor の枠（データが Meta の改善に使われる、安い枠）は、使わない（いつも --contributor-mode off で起動する）
 */
export const MUSE_STANDARD_PRICE = { input: 1.25, output: 4.25 } as const
/** Muse Code が、地域の決まりで使えないときに出す言葉 */
export const MUSE_REGION_MESSAGE = 'お住まいの地域では、まだ使えません'
/** 地域の決まりで断られたらしい、エラーの文（決まった文は公式に無いので、広く見る） */
export const isRegionRefusal = (text: string): boolean => /\b(region|country|jurisdiction|geograph\w*|location)\b.{0,60}\b(not (yet )?(available|supported)|unavailable|restricted|blocked)|not (yet )?available in your (region|country|location)|unsupported (region|country)/i.test(text)

/**
 * 提供元の規約で、ログインの使い方に決まりがあるエージェント（登録のときに、注意を出す）。
 * Gemini CLI の規約は、個人向けのプランのログインで、ほかのアプリから動かすことを認めていない。API キーなどで使う。
 * DeepSeek Harness は、API キーでだけ動く（契約のログインが無い）。
 * 0.6.30：Antigravity CLI は外した（2026-12-01 の規約が、改造しない agy を、ほかのしくみから画面なしで呼ぶことを許した。ふだんは契約のログインで動く）
 */
export const AGENT_NEEDS_KEY_AUTH: Record<AgentKind, boolean> = { claude: false, codex: false, antigravity: false, gemini: true, opencode: false, cursor: false, deepseek: true, grok: false, muse: false, copilot: false, kiro: false }

/**
 * 中継の MCP（この PC の中だけ・その作業だけの合言葉つき）を渡せるエージェント。
 * その回だけ、HTTP の MCP と合言葉を渡す方法を、公式の文書で確かめられたものだけ（2026-11-19。DECISIONS.md）。
 * Gemini CLI は、作業場所を信頼しないと MCP がつながらず、信頼すると作業場所の設定も読むので、渡さない。
 * Antigravity CLI は、0.8.47 から渡す（作業ごとのホームの MCP の設定と、その回だけの許可 mcp(maic/*)。見張りも、中継の道具だけを通す）。
 * Muse Code は、その回だけ渡す -c の書き方が公式の文書で確かめられないので、渡さない
 */
export const AGENT_MCP_RELAY: Record<AgentKind, boolean> = { claude: true, codex: true, antigravity: true, gemini: true, opencode: true, cursor: true, deepseek: true, grok: true, muse: false, copilot: false, kiro: false }

/** ネット・MCP についての注意（名刺に出す）。コマンドが使うネットを、OS の囲いで切れないもの */
export const AGENT_ACCESS_CAUTION: Partial<Record<AgentKind, string>> = {
  opencode: 'コマンドが使うネットは、OpenCode では切れません（Web を読む道具は、許可に合わせて止めます）',
  grok: 'コマンドが使うネットは、Grok Build では切れません（Web 検索と Web を読む道具は、許可に合わせて止めます）。利用者の設定にある MCP は、止められません',
  deepseek: 'コマンドが使うネットは、DeepSeek Harness では切れません',
  gemini: 'MCP は、その回だけ作業用のコピーを信頼して渡します（作業場所の Gemini の設定も読まれるので、作業場所の設定を読ませないときは渡しません）。コマンドのネットは、macOS 以外では切れません',
  antigravity: 'MCP は、このアプリの中継だけを渡します（agy に自分で登録した MCP は、使えません）',
  cursor: 'Windows では、コマンドが使うネットを切れません（Web を読む道具は、見張りが許可に合わせて止めます）',
  muse: 'MCP は渡せません（その回だけ渡す書き方が、公式に確かめられないため）。ネットは、Muse Code の囲いで切ります',
}

/**
 * 名刺に出す、そのエージェントの注意（ネット・MCP とは別のもの）。
 * Muse Code は、ログインの状態を確かめる公式のコマンドが無く、下請け（見張り役）を止める公式の方法が一部しか無い
 */
export const AGENT_CARD_CAUTION: Partial<Record<AgentKind, string>> = {
  // 0.6.49：持ち主の「Muse いけたけどわかりにくい」から、やることの順に書き直した（サインイン → 残りの量 → 増やし方）
  muse: '使う前に：ターミナルで muse を1回起動して、Meta のアカウントでサインインします（このアプリからは、サインインの状態を確かめられません）。使える量の残り：ターミナルで muse usage。量を増やす：muse を起動して /settings の「Manage subscription」から。このアプリは、いつも標準の枠（Standard）で動かします。',
}

/** 公式のインストールの手順（このアプリは、入れない。コマンドを見せるだけ） */
export const AGENT_INSTALL_COMMAND: Partial<Record<AgentKind, { windows: string; unix: string }>> = {
  muse: { windows: 'irm https://dev.meta.ai/install.ps1 | iex', unix: 'curl -fsSL https://dev.meta.ai/install.sh | bash' },
  deepseek: { windows: 'npm i -g @deepseek-ai/dsh', unix: 'npm i -g @deepseek-ai/dsh' },
}

/** 「このアプリのキーを渡す」を選べるエージェント（既定は、渡さない。Rust 側の設定） */
export const AGENT_APP_KEY_KINDS: readonly AgentKind[] = ['opencode', 'deepseek', 'grok']

/** モデルを選べるエージェント（席のモデルIDに「種類:モデル」の形で入れる） */
export const AGENT_MODEL_KINDS: readonly AgentKind[] = ['claude', 'codex', 'antigravity', 'opencode', 'cursor', 'deepseek', 'grok', 'muse']

/**
 * 席の一覧に出す、モデルの候補（「種類:モデル」）。無印（そのツールの既定）も、いつも出す。
 * OpenCode は「提供元/モデル」。Anthropic のモデルは、載せない（選べない）。Cursor CLI は auto（Cursor が選ぶ）だけ
 */
export const AGENT_MODEL_CHOICES: Partial<Record<AgentKind, readonly string[]>> = {
  // 0.6.5（ISSUES 139）：Claude Code は、別名（opus・sonnet・haiku。CLI の --model が受け付ける）で選べる。小さな作業は sonnet・haiku で、契約の枠を節約できる
  // 0.8.48：fable も（公式の cli-reference の別名）。Codex CLI・Antigravity CLI は、CLI の公式の一覧のコマンドで取る（固定の候補は持たない）
  claude: ['sonnet', 'opus', 'haiku', 'fable'],
  opencode: ['openai/gpt-5.5', 'deepseek/deepseek-v4-pro', 'deepseek/deepseek-flash', 'xai/grok-4.7'],
  cursor: ['auto'],
  deepseek: ['deepseek-v4-pro', 'deepseek-flash'],
  grok: ['grok-build-0.1'],
  muse: ['muse-spark-1.2', 'muse-spark-1.3'],
}

export const isAgentSeat = (seat: Pick<Seat, 'providerId'>): boolean => seat.providerId === AGENT_PROVIDER_ID

/** 席のモデルID（「種類」か「種類:モデル」）から、エージェントの種類 */
export function agentKindOf(seat: Pick<Seat, 'providerId' | 'modelId'>): AgentKind | undefined {
  if (!isAgentSeat(seat)) return undefined
  const head = seat.modelId.split(':')[0]
  return AGENT_KINDS.find((k) => k === head)
}

/** 席のモデルID（「種類:モデル」）から、使うモデル。無ければ undefined（そのツールの既定） */
export function agentModelOf(seat: Pick<Seat, 'providerId' | 'modelId'>): string | undefined {
  if (!agentKindOf(seat)) return undefined
  const at = seat.modelId.indexOf(':')
  const model = at < 0 ? '' : seat.modelId.slice(at + 1).trim()
  return model || undefined
}

/** Rust 側と同じ、モデルの名前の形（決まった文字だけ） */
export const validAgentModel = (model: string): boolean => model.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9\-_./:@]*$/.test(model)

/**
 * そのエージェントで、そのモデルを選べないときの理由（選べるなら undefined）。
 * OpenCode で Anthropic のモデルは選べない（Claude の個人の契約のログインを、ほかのツールで使わせないため。Rust 側でも断る）
 */
export function agentModelProblem(kind: AgentKind, model: string | undefined): 'forbidden' | 'bad' | undefined {
  if (!model) return undefined
  if (!validAgentModel(model)) return 'bad'
  const lower = model.toLowerCase()
  if (kind === 'opencode' && (lower.startsWith('anthropic/') || lower.includes('claude'))) return 'forbidden'
  return undefined
}

/** モデルの名前から、そのモデルを作っている会社（分からなければ undefined） */
export function vendorOfModelName(model: string): string | undefined {
  const lower = model.toLowerCase()
  const parts = lower.split('/')
  // 提供元/モデル の形（OpenCode）。OpenRouter は、その次が会社
  if (parts.length > 1) {
    const head = parts[0] === 'openrouter' && parts.length > 2 ? parts[1] : parts[0]
    const known: Record<string, string> = { openai: 'openai', anthropic: 'anthropic', google: 'google', deepseek: 'deepseek', xai: 'xai', 'x-ai': 'xai', meta: 'meta', 'meta-llama': 'meta' }
    if (known[head]) return known[head]
  }
  const name = parts[parts.length - 1]
  if (/^(gpt|o\d|codex|chatgpt)/.test(name)) return 'openai'
  if (/^(claude|sonnet|opus|haiku|fable)/.test(name)) return 'anthropic'
  if (/^gemini/.test(name)) return 'google'
  if (/^grok/.test(name)) return 'xai'
  if (/^deepseek/.test(name)) return 'deepseek'
  if (/^(muse|llama)/.test(name)) return 'meta'
  return undefined
}

/** エージェントの席の会社：OpenCode・Cursor CLI は、使うモデルの会社（分からなければ、ツールの会社） */
export function agentVendor(kind: AgentKind, model?: string): string {
  // 0.6.33：GitHub Copilot CLI・Kiro CLI も、いくつもの会社のモデルを使えるので、モデルで決める
  if ((kind === 'opencode' || kind === 'cursor' || kind === 'copilot' || kind === 'kiro') && model) return vendorOfModelName(model) ?? AGENT_VENDOR[kind]
  return AGENT_VENDOR[kind]
}

/** 作業のブランチの名前（Rust 側が作るものと、同じ形） */
export const agentBranch = (runId: string, taskKey: string): string => `maic/${runId}/${taskKey}`

/** 席のモデルを作っている会社。分からなければ undefined（OpenRouter は、モデルIDの先頭で見分ける） */
export function vendorOfSeat(seat: Pick<Seat, 'providerId' | 'modelId'>): string | undefined {
  const kind = agentKindOf(seat)
  if (kind) return agentVendor(kind, agentModelOf(seat))
  // 契約で動く席（CLI の席）：モデルIDは「種類」か「種類:モデル」
  if (seat.providerId === 'cli') {
    const [head, ...rest] = seat.modelId.split(':')
    const cliKind = AGENT_KINDS.find((k) => k === head)
    if (cliKind) return agentVendor(cliKind, rest.join(':').trim() || undefined)
  }
  if (seat.providerId === 'openrouter') return seat.modelId.includes('/') ? seat.modelId.split('/')[0] : undefined
  return seat.providerId || undefined
}

/** 1つの作業の上限（設定で変えられる。Rust 側でも、決まった範囲に収める） */
export interface AgentLimits {
  /** 時間の上限（秒）。Infinity は無制限（0.6.14） */
  timeLimitSec: number
  /** 回数（ターン）の上限。Infinity は無制限（0.6.14） */
  maxTurns: number
  /** 同時に動かすエージェントの数の上限 */
  concurrency: number
}

export const AGENT_LIMITS = {
  timeMin: { min: 1, max: 240, default: 20 },
  turns: { min: 1, max: 200, default: 40 },
  parallel: { min: 1, max: 8, default: 2 },
} as const

/**
 * 0.6.13：内蔵ブラウザで外のサイトを使う作業の、時間の上限の下限（秒）。
 * 外のサイトの生成（3D など）は、サイトの順番待ちで、1 回に 10〜20 分かかることがある。設定の上限（既定 20 分）では、
 * 書き出しの途中で時間切れになった（0.6.13 の本物の Tripo の試しで 2 回）。設定の上限のほうが長ければ、そちらを使う
 */
export const BROWSER_WEB_MIN_TIME_SEC = 60 * 60

/** 0.6.13：その作業の時間の上限（秒）。外のサイトを使う作業は、BROWSER_WEB_MIN_TIME_SEC より短くしない */
export const taskTimeLimitSec = (settingSec: number, browser: 'local' | 'external' | undefined): number =>
  !Number.isFinite(settingSec) ? Infinity : Math.round(browser === 'external' ? Math.max(settingSec, BROWSER_WEB_MIN_TIME_SEC) : settingSec)

/** 0.6.14：Rust に渡す形。無制限（Infinity）は 0（Rust の側で「無制限」と読む） */
export const agentLimitArg = (v: number): number => (Number.isFinite(v) ? Math.max(1, Math.round(v)) : 0)

/** エージェントに頼む、1つの作業。コマンド行は入っていない（引数は、Rust 側が決まった形で組み立てる） */
export interface AgentJob {
  runId: string
  /** 作業の名前。作業用のコピーとブランチの名前に入るので、英数字と - _ だけ */
  taskId: string
  agent: AgentKind
  /** 指示の文章 */
  prompt: string
  /** 続きを頼むときの、エージェントのセッションID */
  resume?: string
  /** 先に終わっている必要がある作業（そのブランチから続ける） */
  dependsOn: string[]
  /** 時間（秒）と回数の上限。0 は無制限（0.6.14） */
  timeLimitSec: number
  maxTurns: number
  /** 残りの予算（米ドル）。指定できるエージェントにだけ伝わる */
  budgetUsd?: number
  /** 始めるコミット（「効果を測る」で、A と B を同じところから始めるため）。無ければ、作業場所のいまのコミット */
  base?: string
  /** エージェントの自前の画像の機能を、使わせるか（計画で、画像が要る作業だけ。切れるツールでは、切る） */
  images?: boolean
  /** 始める前に、作業用のコピーに置くファイル（先行のチャットの作業が作った画像。会話の添付から写す） */
  files?: PlaceFile[]
  /** 作業ノートの「決めたこと」（作業用のコピーに、読むだけの写しとして置く。記録には入らない） */
  notes?: string
  /** 0.5.6：差し戻しの理由に使った画面の写し（path はファイルの名前。作業用のコピーの .maic-shots に、読むだけで置き、コミットの前に外す） */
  shots?: PlaceFile[]
  /** 使うモデル（席の「種類:モデル」のモデル）。無ければ、そのツールの既定 */
  model?: string
  /** 承認した計画で、この作業に許したもの（ネット・MCP のサーバーの名前）。作業場所の「いつも断る」が、これより強い（Rust 側で決める） */
  access?: { network: boolean; mcp: string[]; ownMcpOff?: string[]; browser?: 'local' | 'external'; engines?: string[]; /** 0.6.15：言葉で開く道具（中継） */ open?: boolean }
}

/** 何を許して、何を使ったか（Rust 側が返す） */
export interface AgentAccessReport {
  network: boolean
  /** 見せた MCP のサーバー */
  mcp: string[]
  calls: { server: string; tool: string; count: number; errors: number; paid: boolean }[]
  refused: number
  /** MCP を渡せなかった理由 */
  mcpNote?: string
  /** 作業者の出力に、この作業場所の秘密の名前が出ていたときの注意（秘密は、アプリが動かすテストでだけ使える）・秘密を渡せなかった理由 */
  secretsNote?: string
  /** 0.6.4（C）：エディター（Blender・Godot）を開いたか・開かなかった理由 */
  engineNote?: string
  /** 0.6.0（B）：内蔵ブラウザで開いたサイト */
  sites?: string[]
  /** 0.6.0（B）：内蔵ブラウザで撮った画面の写しの名前 */
  shots?: string[]
  /** 0.6.13：内蔵ブラウザで、聞かずに通した・黙って止めた（広告・計測）送信の、行き先ごとの数 */
  sends?: { site: string; passed: number; blocked: number }[]
  /** 0.6.9（A）：アプリの生成の道具で作ったもの（その作業の、前の回を含めた合計） */
  gen?: AgentGenUse[]
}

/** 0.6.9（A）：アプリの生成の道具で作ったもの（種類ごと） */
export interface AgentGenUse {
  kind: string
  model: string
  count: number
  errors: number
  refused: number
  costUsd: number
  /** 各社が額を知らせず、見込みの額で数えた */
  estimated: boolean
  files: string[]
}

/** 作業用のコピーに置くファイル：置く場所（相対の場所）と、写す元（その会話の添付の ID） */
export interface PlaceFile {
  path: string
  attachment: string
  /** 0.6.10（A）：元が、同じ実行の API キーの席の置き場にあるとき、その作業の ID（attachment は、置き場の中の場所） */
  seat?: string
  /** 0.6.10（A）：元が、同じ実行のエージェントの作業用のコピーにあるとき、その作業の名前（attachment は、コピーの中の場所） */
  agent?: string
}

/** 0.6.10（A）：API キーの席の置き場の成果物（path は置き場の中の場所、place は次の作業・取り込みで置く場所） */
export interface SeatFile {
  path: string
  place: string
  size: number
}

/** 置くファイルの、Rust に渡す形（seat・agent は、あるときだけ） */
export const placeOf = (f: PlaceFile): PlaceFile => ({ path: f.path, attachment: f.attachment, ...(f.seat ? { seat: f.seat } : {}), ...(f.agent ? { agent: f.agent } : {}) })

/** 0.6.10（A）：前の作業の成果物として、API キーの席の置き場に写すファイル（画像・3D・音・動画） */
export const isMediaFile = (path: string): boolean => /\.(png|jpe?g|webp|gif|glb|gltf|fbx|obj|mp3|wav|ogg|m4a|mp4|webm)$/i.test(path)

/** 仕上げ：全部の作業を合わせた結果（ぶつかったら、その作業の手前で止まる） */
export interface IntegrationBuild {
  ok: boolean
  conflict?: { task: string; files: string[] } | null
  merged: string[]
  placed: string[]
}

/** 仕上げ：合わせた結果での、テストと差分 */
export interface IntegrationCheck {
  setup?: AgentCommandResult | null
  test?: AgentCommandResult | null
  diff: AgentDiff
}

/** 仕上げの窓口（エンジンが使う） */
export interface IntegrationRunner {
  build(runId: string, taskIds: string[], files: PlaceFile[]): Promise<IntegrationBuild>
  check(runId: string): Promise<IntegrationCheck>
  /** ぶつかりを直す作業の、作業用のコピーを、マージの途中の状態で用意する。返すのは、ぶつかったファイル */
  prepareFix(runId: string, fixId: string, taskId: string): Promise<string[]>
  /** 直した結果を、合わせた結果に入れる。ぶつかりの印が残っていれば、入れずに、その場所を返す（空なら、入った） */
  mergeFix(runId: string, fixId: string): Promise<string[]>
}

/** 合わせるための作業の名前（作業用のコピーとブランチ：maic/<実行>/integ） */
export const INTEGRATION_KEY = 'integ'

export interface AgentCommandResult {
  command: string
  passed: boolean
  exitCode: number | null
  timedOut: boolean
  /** 出力の最後の部分 */
  output: string
  /** この作業場所の秘密を渡さなかった理由の、書き換わった台本（人がまだ確かめていないもの。0.5.4） */
  secretsHeld?: string[]
}

/** 0.6.4（A）：大きいので git に入れなかったファイル（作業用のコピーには残る。取り込みのときに、作業場所へファイルとして写す） */
export interface LargeFile {
  path: string
  size: number
  /** 取り込みのときに写した先（同じ場所に別のファイルがあれば、名前に印を付ける） */
  copiedTo?: string
  /** 写せなかった理由 */
  problem?: string
}

/** 大きさを、MB で（1MB = 1,000,000 バイト） */
export const largeSize = (size: number): string => `${(size / 1_000_000).toFixed(1)}MB`

/** 「名前（大きさ）」の並び */
export const largeList = (files: LargeFile[]): string => files.map((f) => `${f.path}（${largeSize(f.size)}）`).join('、')

export interface AgentDiff {
  diff: string
  /** 長すぎて、途中で切ってある */
  truncated: boolean
  files: string[]
  additions: number
  deletions: number
  /** 0.6.4（A）：大きいので git に入れなかったファイル */
  large?: LargeFile[]
}

/** Rust 側が返す、1つの作業の結果 */
export interface AgentRunResult {
  process: { exitCode: number | null; timedOut: boolean; stopped: boolean; stderr: string }
  branch: string
  diff: AgentDiff
  /** 準備のコマンドの結果（作業用のコピーを新しく作って、動かしたときだけ） */
  setup?: AgentCommandResult | null
  /** テストのコマンドの結果（登録してあって、エージェントが最後まで動いたときだけ） */
  test?: AgentCommandResult | null
  /** 0.6.17：元の作業場所から写したファイル（作業用のコピーを新しく作って、写すパターンがあるときだけ） */
  copy?: CopyReport | null
  /** 0.6.17：その作業のポートの範囲 */
  ports?: PortRange | null
  /** 0.6.17：この回に控えた、巻き戻しの控え（作業者が動く前と、終わったあと） */
  checkpoints?: AgentCheckpoint[]
  /** 何を許して、何を使ったか */
  access?: AgentAccessReport | null
}

/** 0.6.17：写したファイルの結果 */
export interface CopyReport {
  copied: string[]
  copiedCount: number
  bytes: number
  /** 秘密らしいので写さなかったファイル */
  secret: string[]
  secretCount: number
  skipped: number
  truncated: boolean
}

/** 0.6.17：巻き戻しの控え（label：start＝作業者が動く前・end＝終わったあと・before-rewind＝戻す前） */
export interface AgentCheckpoint {
  seq: number
  at: number
  label: string
  ms?: number
  files?: number
}

/** 0.6.17：作業ごとのポートの範囲（base から count 個） */
export interface PortRange {
  base: number
  count: number
}

/** エージェントを動かす窓口（デスクトップアプリでは Rust、テストと開発では疑似エージェント） */
export interface AgentRunner {
  /** 作業をさせる。onLine には、エージェントの出力が1行ずつ届く（秘密らしき文字列は、伏せてある） */
  run(job: AgentJob, onLine: (line: string) => void): Promise<AgentRunResult>
  /** その実行のエージェントを、全部止める */
  stop(runId: string): void
  /** その作業のテストを、もう一度動かす（人が、書き換わった台本を確かめたあと。秘密を渡して）。テストが無ければ null */
  retest?(runId: string, taskKey: string): Promise<AgentCommandResult | null>
}

// ---- 途中経過の読み方（各ツールの、1行ずつの JSON） ----

export type AgentEvent =
  /** エージェントの発言。0.6.52：delta は、1つの発言の続きの断片（前の断片と、そのままつなぐ） */
  | { type: 'text'; text: string; delta?: boolean }
  /** いまやっていること（道具の名前と、対象） */
  | { type: 'activity'; text: string }
  /** 書き換えたファイル */
  | { type: 'file'; path: string }

/** 0.6.17：契約の利用枠の知らせ。status は allowed・allowed_warning・rejected。utilization は使った割合（0〜1）、resetsAt は戻る時刻（UNIX 秒）。知らせに無いものは undefined */
export interface CliQuota {
  type: string
  status: string
  utilization?: number
  resetsAt?: number
}

/** 0.6.17：Codex CLI の出力に rate_limits（primary・secondary の used_percent・window_minutes・resets_at か resets_in_seconds）があれば読む。無ければ undefined（「分からない」） */
export function codexQuota(e: Record<string, unknown>, now = Date.now()): CliQuota | undefined {
  const rl = obj(e.rate_limits ?? obj(e.msg).rate_limits ?? obj(obj(e.msg).info).rate_limits ?? obj(e.info).rate_limits)
  const windows = [obj(rl.primary), obj(rl.secondary)].filter((w) => typeof w.used_percent === 'number')
  if (windows.length === 0) return undefined
  // 使った割合が高いほう（先に当たる枠）
  const w = windows.reduce((a, b) => (num(b.used_percent) > num(a.used_percent) ? b : a))
  const used = num(w.used_percent) / 100
  const resetsAt = typeof w.resets_at === 'number' ? w.resets_at : typeof w.resets_in_seconds === 'number' ? Math.round(now / 1000 + w.resets_in_seconds) : undefined
  const minutes = num(w.window_minutes)
  return {
    type: minutes > 0 ? `window_${minutes}` : 'unknown',
    status: used >= 1 ? 'rejected' : 'allowed',
    utilization: Math.max(0, Math.min(1, used)),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

export interface AgentSummary {
  sessionId?: string
  /** 最後の報告（エージェントの要約） */
  text: string
  /** エージェント自身が、成功・失敗を知らせたか。知らせが無ければ undefined（終了コードで判断する） */
  ok?: boolean
  error?: string
  costUsd?: number
  usage?: Usage
  /**
   * 月額の契約（ログイン）で動いた。API の料金はかからないので、costUsd は「API で動かした場合の目安」で、予算には数えない。
   * Claude Code は、始めの知らせ（init）の apiKeySource が "none" のとき（claude.ai のログイン）。API キーや、Console のログインでは、false
   */
  subscription?: boolean
  /**
   * 契約の利用枠の上限に当たった（Claude Code の rate_limit_event が rejected）。type は枠の種類（five_hour・seven_day など）、
   * resetsAt は、枠が戻る時刻（UNIX 秒。知らせが無ければ undefined）
   */
  limit?: { type: string; resetsAt?: number }
  /** 契約の利用枠に近づいた（Claude Code の rate_limit_event が allowed_warning）。枠の種類と、使った割合（0〜1。知らせが無ければ undefined） */
  limitWarning?: { type: string; utilization?: number; resetsAt?: number }
  /**
   * 0.6.17：契約の利用枠の、いちばん新しい知らせ（CLI が出力に出したものだけ。ログインの情報は読まない）。
   * Claude Code：rate_limit_event（status・rateLimitType・utilization・resetsAt）。Codex CLI：出力に rate_limits があったときだけ
   */
  quota?: CliQuota
  /** JSON スキーマを指定したときの答え（Claude Code の result の structured_output） */
  structured?: unknown
  /** 許可されずに、断られた操作 */
  denied: string[]
  /** 画像を作る道具を呼んだ回数（数えられるツールだけ。Antigravity CLI の generate_image） */
  images?: number
}

/**
 * エージェントが知らせた、モデルごとのトークン数。比較検証（ベンチマーク）で、費用を「トークン数×単価」で計算するのに使う。
 * 読むのは、各ツールの公式の文書にある項目だけ（無い項目は、0 のまま）：
 * - Claude Code：result の modelUsage（モデルごと。エージェントの中の下請け＝サブエージェントのぶんも、含む）
 * - Codex CLI：turn.completed の usage（input_tokens・cached_input_tokens・output_tokens・reasoning_output_tokens）
 */
export interface AgentModelUsage {
  /** モデルの名前。ツールが知らせないとき（Codex CLI など）は、無い */
  model?: string
  /** 入力（キャッシュから読んだぶんと、キャッシュに書いたぶんは、含めない） */
  inputTokens: number
  /** キャッシュから読んだ入力 */
  cachedInputTokens: number
  /** キャッシュに書いた入力（知らせるツールだけ） */
  cacheWriteTokens: number
  outputTokens: number
  /** 考えるのに使った出力（知らせるツールだけ）。outputTokens に含まれているかは、ツールによる */
  reasoningTokens?: number
  /** ツールが知らせた、そのモデルの費用（米ドル。ツールが手元で見積もった額） */
  costUsd?: number
}

export interface AgentUsage {
  models: AgentModelUsage[]
  /** tree＝エージェントの中の下請け（サブエージェント）のぶんも含む ／ main＝含まない（または、含むかどうかが、文書から分からない） */
  scope: 'tree' | 'main'
  /** ツールが知らせた、費用の合計（米ドル） */
  costUsd?: number
  /** エージェントのセッションID */
  sessionId?: string
  /** 前の作業の続きとして頼んだ呼び出し。ツールによっては、知らせる数が「そのセッションの、ここまでの合計」になる */
  resumed?: boolean
  /** 月額の契約（ログイン）で動いた（costUsd は、API で動かした場合の目安） */
  subscription?: boolean
}

export interface AgentParser {
  push(line: string): AgentEvent[]
  summary(): AgentSummary
  /** モデルごとのトークン数。ツールが知らせなかったときは undefined */
  tokens(): AgentUsage | undefined
}

const TOOL_LABEL: Record<string, string> = {
  Edit: '編集',
  MultiEdit: '編集',
  NotebookEdit: '編集',
  Write: '書き込み',
  Read: '読み取り',
  Bash: 'コマンド',
  Grep: '検索',
  Glob: '検索',
  LS: '一覧',
  TodoWrite: '作業メモ',
  Task: '下請け',
  write_file: '書き込み',
  replace: '編集',
  edit: '編集',
  read_file: '読み取り',
  read_many_files: '読み取り',
  run_shell_command: 'コマンド',
  search_file_content: '検索',
  glob: '検索',
  list_directory: '一覧',
  run_command: 'コマンド',
  view_file: '読み取り',
  search: '検索',
  // Antigravity CLI（agy 1.5.10 の init が知らせる道具の名前と、実際に使われた名前）
  edit_file: '編集',
  write_to_file: '書き込み',
  replace_file_content: '編集',
  multi_replace_file_content: '編集',
  sed_file: '編集',
  list_dir: '一覧',
  find_by_name: '検索',
  grep_search: '検索',
  generate_image: '画像の生成',
  // OpenCode・Cursor CLI
  write: '書き込み',
  read: '読み取り',
  bash: 'コマンド',
  grep: '検索',
  list: '一覧',
  patch: '編集',
}

const WRITE_TOOLS = new Set(['Edit', 'MultiEdit', 'NotebookEdit', 'Write', 'write_file', 'replace', 'edit', 'write', 'patch', 'edit_file', 'create_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file'])

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const oneLine = (text: string, max = 120): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 道具の呼び出しを、画面に出す「いまやっていること」と、書き換えたファイルに直す */
function toolEvents(name: string, input: Record<string, unknown>): AgentEvent[] {
  // Antigravity CLI の引数は、頭が大文字の名前（TargetFile・AbsolutePath・CommandLine など）
  const path =
    str(input.file_path) || str(input.filePath) || str(input.path) || str(input.notebook_path) || str(input.absolute_path) || str(input.target_file) || str(input.TargetFile) || str(input.AbsolutePath) || str(input.FilePath) || str(input.Path) || str(input.DirectoryPath)
  const detail = path || str(input.command) || str(input.CommandLine) || str(input.pattern) || str(input.Pattern) || str(input.description) || str(input.query) || str(input.Query)
  const events: AgentEvent[] = [{ type: 'activity', text: oneLine(`${TOOL_LABEL[name] ?? name}${detail ? `：${detail}` : ''}`) }]
  if (path && WRITE_TOOLS.has(name)) events.push({ type: 'file', path })
  return events
}

/** 端末の色・位置の指定（ESC [ … ）。ふつうの文字で答える CLI の出力から外す */
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

/** エージェントの出力（1行ずつの JSON）を読む。JSON でない行や、知らない種類の行は、読み飛ばす */
export function createAgentParser(kind: AgentKind): AgentParser {
  const summary: AgentSummary = { text: '', denied: [] }
  let tokens: AgentUsage | undefined
  let lastText = ''
  const say = (text: string): AgentEvent[] => {
    if (!text.trim()) return []
    lastText = text
    return [{ type: 'text', text }]
  }

  const claude = (e: Record<string, unknown>): AgentEvent[] => {
    // 契約の利用枠の知らせ。上限に当たったとき（rejected）だけ、控える（近づいた知らせは、使わない）
    if (e.type === 'rate_limit_event') {
      const info = obj(e.rate_limit_info)
      // 0.6.17：いちばん新しい知らせを、使った量の画面のために控える（allowed のときも、戻る時刻が分かる）
      summary.quota = {
        type: str(info.rateLimitType) || 'unknown',
        status: str(info.status) || 'unknown',
        ...(typeof info.utilization === 'number' ? { utilization: info.utilization } : {}),
        ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : {}),
      }
      if (info.status === 'rejected') summary.limit = { type: str(info.rateLimitType) || 'unknown', ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : {}) }
      else if (info.status === 'allowed_warning')
        summary.limitWarning = {
          type: str(info.rateLimitType) || 'unknown',
          ...(typeof info.utilization === 'number' ? { utilization: info.utilization } : {}),
          ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : {}),
        }
      return []
    }
    if (e.type === 'system' && e.subtype === 'init') {
      summary.sessionId = str(e.session_id) || summary.sessionId
      if (typeof e.apiKeySource === 'string') summary.subscription = e.apiKeySource === 'none'
    }
    if (e.type === 'assistant') {
      const content = obj(e.message).content
      const out: AgentEvent[] = []
      for (const block of Array.isArray(content) ? content.map(obj) : []) {
        if (block.type === 'text') out.push(...say(str(block.text)))
        else if (block.type === 'tool_use') out.push(...toolEvents(str(block.name), obj(block.input)))
      }
      return out
    }
    if (e.type === 'result') {
      summary.sessionId = str(e.session_id) || summary.sessionId
      // 成功かどうかは is_error で見る（subtype が success でも、失敗のことがある）
      summary.ok = e.is_error !== true && (e.subtype === undefined || e.subtype === 'success')
      if (typeof e.result === 'string' && e.result.trim()) lastText = e.result
      if (e.structured_output !== undefined && e.structured_output !== null) summary.structured = e.structured_output
      if (!summary.ok) summary.error = oneLine(str(e.result) || str(e.subtype) || 'error', 300)
      if (typeof e.total_cost_usd === 'number') summary.costUsd = e.total_cost_usd
      const usage = obj(e.usage)
      if (Object.keys(usage).length > 0) {
        summary.usage = {
          promptTokens: num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens),
          completionTokens: num(usage.output_tokens),
          ...(num(usage.cache_read_input_tokens) > 0 ? { cacheReadTokens: num(usage.cache_read_input_tokens) } : {}),
        }
      }
      // モデルごとのトークン数（modelUsage）。下請け（サブエージェント）のぶんも、入っている。
      // 無ければ、usage から読む（こちらは、下請けのぶんを含まない）
      const perModel = Object.entries(obj(e.modelUsage)).map(([model, raw]): AgentModelUsage => {
        const u = obj(raw)
        return {
          model,
          inputTokens: num(u.inputTokens),
          cachedInputTokens: num(u.cacheReadInputTokens),
          cacheWriteTokens: num(u.cacheCreationInputTokens),
          outputTokens: num(u.outputTokens),
          ...(typeof u.costUSD === 'number' ? { costUsd: u.costUSD } : {}),
        }
      })
      const total = typeof e.total_cost_usd === 'number' ? { costUsd: e.total_cost_usd } : {}
      if (perModel.length > 0) tokens = { models: perModel, scope: 'tree', ...total }
      else if (Object.keys(usage).length > 0) {
        tokens = {
          models: [{ inputTokens: num(usage.input_tokens), cachedInputTokens: num(usage.cache_read_input_tokens), cacheWriteTokens: num(usage.cache_creation_input_tokens), outputTokens: num(usage.output_tokens) }],
          scope: 'main',
          ...total,
        }
      }
      for (const denial of Array.isArray(e.permission_denials) ? e.permission_denials.map(obj) : []) {
        const input = obj(denial.tool_input)
        summary.denied.push(oneLine(`${str(denial.tool_name)} ${str(input.command) || str(input.file_path) || str(input.url)}`))
      }
    }
    return []
  }

  const codex = (e: Record<string, unknown>): AgentEvent[] => {
    if (e.type === 'thread.started') summary.sessionId = str(e.thread_id) || summary.sessionId
    const quota = codexQuota(e)
    if (quota) summary.quota = quota
    if (e.type === 'item.started' || e.type === 'item.completed') {
      const item = obj(e.item)
      const done = e.type === 'item.completed'
      if (item.type === 'agent_message' && done) return say(str(item.text))
      if (item.type === 'command_execution' && !done) return [{ type: 'activity', text: oneLine(`コマンド：${str(item.command)}`) }]
      if (item.type === 'file_change' && done) {
        const paths = (Array.isArray(item.changes) ? item.changes.map(obj) : []).map((c) => str(c.path)).filter(Boolean)
        return [...(paths.length > 0 ? [{ type: 'activity' as const, text: oneLine(`編集：${paths.join('、')}`) }] : []), ...paths.map((path) => ({ type: 'file' as const, path }))]
      }
    }
    if (e.type === 'turn.completed') {
      summary.ok = summary.ok ?? true
      const usage = obj(e.usage)
      summary.usage = {
        promptTokens: (summary.usage?.promptTokens ?? 0) + num(usage.input_tokens),
        completionTokens: (summary.usage?.completionTokens ?? 0) + num(usage.output_tokens),
      }
      // Codex CLI は、モデルの名前を知らせない。input_tokens は、キャッシュから読んだぶん（cached_input_tokens）を含む数なので、分ける
      const before = tokens?.models[0]
      const cached = num(usage.cached_input_tokens)
      tokens = {
        models: [
          {
            inputTokens: (before?.inputTokens ?? 0) + Math.max(0, num(usage.input_tokens) - cached),
            cachedInputTokens: (before?.cachedInputTokens ?? 0) + cached,
            cacheWriteTokens: 0,
            outputTokens: (before?.outputTokens ?? 0) + num(usage.output_tokens),
            ...(typeof usage.reasoning_output_tokens === 'number' || before?.reasoningTokens !== undefined
              ? { reasoningTokens: (before?.reasoningTokens ?? 0) + num(usage.reasoning_output_tokens) }
              : {}),
          },
        ],
        scope: 'main',
      }
    }
    if (e.type === 'turn.failed' || e.type === 'error') {
      summary.ok = false
      summary.error = oneLine(str(obj(e.error).message) || str(e.message) || 'error', 300)
    }
    return []
  }

  const gemini = (e: Record<string, unknown>): AgentEvent[] => {
    if (e.type === 'init') summary.sessionId = str(e.session_id) || summary.sessionId
    if (e.type === 'message' && e.role === 'assistant') {
      // 断片（delta）で届くときは、つなげて1つの発言として覚える
      const text = str(e.content)
      if (e.delta === true) {
        lastText += text
        return text ? [{ type: 'text', text }] : []
      }
      return say(text)
    }
    if (e.type === 'tool_use') return toolEvents(str(e.tool_name), obj(e.parameters))
    if (e.type === 'error') {
      summary.ok = false
      summary.error = oneLine(str(e.message) || 'error', 300)
    }
    if (e.type === 'result') {
      summary.ok = summary.ok ?? (e.status === undefined || e.status === 'success')
      if (!summary.ok && !summary.error) summary.error = oneLine(str(obj(e.error).message) || str(e.status) || 'error', 300)
      const stats = obj(e.stats)
      if (Object.keys(stats).length > 0) {
        summary.usage = { promptTokens: num(stats.input_tokens), completionTokens: num(stats.output_tokens) }
        // キャッシュのぶんの内訳と、モデルの名前は、読んでいない（項目の名前を、公式の文書で確かめられていないため）
        tokens = { models: [{ inputTokens: num(stats.input_tokens), cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: num(stats.output_tokens) }], scope: 'main' }
      }
    }
    return []
  }

  // Antigravity CLI（agy）：種類は event に入る。発言の断片と、道具の呼び出しは step_update、最後に result
  const seenSteps = new Set<string>()
  const antigravity = (raw: Record<string, unknown>): AgentEvent[] => {
    // 実物（agy 1.5.10）は、中身を、種類と同じ名前の中に入れて届ける：{"event":"step_update","step_update":{…}}・{"event":"result","result":{…}}。
    // 中身が外にある形（古い文書の形）も、そのまま読めるように、ならして読む
    const e = { ...raw, ...obj(raw[str(raw.event)]) }
    const conversation = str(e.conversation_id)
    if (conversation) summary.sessionId = conversation
    if (e.event === 'step_update') {
      if (e.step_type === 'agent_response') {
        const text = str(e.text_delta)
        // 断片で届くので、つなげて1つの発言として覚える（新しい発言が始まったら、覚え直す）
        const step = `r${String(e.step_index)}`
        if (!seenSteps.has(step)) {
          seenSteps.add(step)
          lastText = ''
        }
        lastText += text
        return text ? [{ type: 'text', text }] : []
      }
      if (e.step_type === 'tool') {
        const info = obj(e.tool_info)
        const name = str(e.tool_name) || str(info.name)
        const failure = obj(info.error)
        // 断られた操作は、道具の名前と、そのコマンド（無ければ、断りの文）で覚える
        if (str(failure.type) === 'permission_denied' || /denied/i.test(str(failure.message))) summary.denied.push(oneLine(`${name} ${str(obj(info.parameters).CommandLine) || str(failure.message)}`))
        // 同じ道具の呼び出しは、始まりと終わりの2回届く。画面に出すのは1回だけ
        const step = `t${String(e.step_index)}`
        if (!name || seenSteps.has(step)) return []
        seenSteps.add(step)
        if (name === 'generate_image') summary.images = (summary.images ?? 0) + 1
        return toolEvents(name, obj(info.parameters))
      }
    }
    if (e.event === 'result') {
      summary.ok = e.status === 'SUCCESS'
      if (typeof e.response === 'string' && e.response.trim()) lastText = e.response
      if (!summary.ok) summary.error = oneLine(str(obj(e.error).message) || str(e.error) || str(e.finished_reason) || str(e.status) || 'error', 300)
      const usage = obj(e.usage)
      if (Object.keys(usage).length > 0) {
        summary.usage = { promptTokens: num(usage.input_tokens), completionTokens: num(usage.output_tokens) + num(usage.thinking_tokens) }
        // キャッシュのぶんの内訳と、モデルの名前は、読んでいない（項目の名前を、公式の文書で確かめられていないため）
        tokens = {
          models: [{ inputTokens: num(usage.input_tokens), cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: num(usage.output_tokens) + num(usage.thinking_tokens), reasoningTokens: num(usage.thinking_tokens) }],
          scope: 'main',
        }
      }
      // 断られた操作の一覧。道具の呼び出しのところで、くわしく覚えたものがあれば、そちらだけにする（同じものを2回出さない）
      if (summary.denied.length === 0) {
        for (const denied of Array.isArray(e.denied_actions) ? e.denied_actions : []) {
          const d = obj(denied)
          summary.denied.push(oneLine(typeof denied === 'string' ? denied : [str(d.display_name) || str(d.tool_name) || str(d.name), str(d.action), str(d.reason)].filter(Boolean).join(' ')))
        }
      }
    }
    return []
  }

  // OpenCode（opencode run --format json）：text・tool_use・step_finish・error。費用とトークン数は step_finish の part に入る。
  // API キーで動いたときは cost が入り、ChatGPT のログインのときは 0（契約の枠）
  let opencodeCost = 0
  const opencode = (e: Record<string, unknown>): AgentEvent[] => {
    summary.sessionId = str(e.sessionID) || str(e.sessionId) || summary.sessionId
    const part = obj(e.part)
    if (e.type === 'text') return say(str(part.text))
    if (e.type === 'tool_use') {
      const state = obj(part.state)
      if (state.status === 'error' && /denied|reject|permission/i.test(str(state.error))) summary.denied.push(oneLine(`${str(part.tool)} ${str(obj(state.input).command) || str(state.error)}`))
      return toolEvents(str(part.tool), obj(state.input))
    }
    if (e.type === 'step_finish') {
      opencodeCost += num(part.cost)
      const t = obj(part.tokens)
      const cache = obj(t.cache)
      const before = tokens?.models[0]
      tokens = {
        models: [
          {
            inputTokens: (before?.inputTokens ?? 0) + num(t.input),
            cachedInputTokens: (before?.cachedInputTokens ?? 0) + num(cache.read),
            cacheWriteTokens: (before?.cacheWriteTokens ?? 0) + num(cache.write),
            outputTokens: (before?.outputTokens ?? 0) + num(t.output) + num(t.reasoning),
            reasoningTokens: (before?.reasoningTokens ?? 0) + num(t.reasoning),
          },
        ],
        scope: 'main',
      }
      const m = tokens.models[0]
      summary.usage = { promptTokens: m.inputTokens + m.cachedInputTokens + m.cacheWriteTokens, completionTokens: m.outputTokens, ...(m.cachedInputTokens > 0 ? { cacheReadTokens: m.cachedInputTokens } : {}) }
      // 費用が 0 で、トークンを使っている：ChatGPT のログインなど、契約の枠で動いた
      summary.costUsd = opencodeCost
      summary.subscription = opencodeCost === 0 && m.inputTokens + m.outputTokens > 0
      tokens.costUsd = opencodeCost
    }
    if (e.type === 'error') {
      summary.ok = false
      const err = obj(e.error)
      summary.error = oneLine(str(obj(err.data).message) || str(err.message) || str(err.name) || 'error', 300)
    }
    return []
  }

  // Cursor CLI（agent -p --output-format stream-json）：system/init・assistant・tool_call・result。費用とトークン数は、知らせない（Cursor の契約の枠）
  const cursor = (e: Record<string, unknown>): AgentEvent[] => {
    summary.sessionId = str(e.session_id) || summary.sessionId
    summary.subscription = true
    if (e.type === 'assistant') {
      const content = obj(e.message).content
      return (Array.isArray(content) ? content.map(obj) : []).flatMap((block) => (block.type === 'text' ? say(str(block.text)) : []))
    }
    if (e.type === 'tool_call' && e.subtype === 'started') {
      const call = obj(e.tool_call)
      const [name, raw] = Object.entries(call)[0] ?? ['', {}]
      const args = obj(obj(raw).args)
      const label = name.replace(/ToolCall$/, '')
      const mapped = label === 'shell' ? 'Bash' : label === 'read' ? 'Read' : label === 'edit' ? 'Edit' : label === 'write' ? 'Write' : label === 'delete' ? 'Edit' : label === 'grep' || label === 'glob' ? 'Grep' : label === 'ls' ? 'LS' : label
      return toolEvents(mapped, args)
    }
    if (e.type === 'tool_call' && e.subtype === 'completed') {
      const raw = obj(Object.values(obj(e.tool_call))[0])
      const rejected = obj(obj(raw.result).rejected)
      if (Object.keys(rejected).length > 0) summary.denied.push(oneLine(`${str(obj(raw.args).command) || str(obj(raw.args).path)} ${str(rejected.reason)}`))
    }
    if (e.type === 'result') {
      summary.ok = e.is_error !== true && (e.subtype === undefined || e.subtype === 'success')
      if (typeof e.result === 'string' && e.result.trim()) lastText = e.result
      if (e.structured_output !== undefined && e.structured_output !== null) summary.structured = e.structured_output
      if (!summary.ok) summary.error = oneLine(str(e.result) || str(e.subtype) || 'error', 300)
    }
    return []
  }

  // DeepSeek Harness（dsh --profile headless --json）：公式の headless の README とソースの形。
  // session・status（step_end に usage）・text・thinking・tool_call・tool_result・final・error。費用の欄は無い（トークン数から計算する）
  const deepseek = (e: Record<string, unknown>): AgentEvent[] => {
    summary.sessionId = str(e.sessionId) || summary.sessionId
    if (e.type === 'status' && e.phase === 'step_end') {
      const usage = obj(e.usage)
      if (Object.keys(usage).length > 0) {
        const before = tokens?.models[0]
        const cached = num(usage.cacheReadTokens)
        tokens = {
          models: [
            {
              ...(model ? { model } : {}),
              inputTokens: (before?.inputTokens ?? 0) + Math.max(0, num(usage.inputTokens) - cached),
              cachedInputTokens: (before?.cachedInputTokens ?? 0) + cached,
              cacheWriteTokens: (before?.cacheWriteTokens ?? 0) + num(usage.cacheWriteTokens),
              outputTokens: (before?.outputTokens ?? 0) + num(usage.outputTokens),
              reasoningTokens: (before?.reasoningTokens ?? 0) + num(usage.reasoningTokens),
            },
          ],
          scope: 'main',
        }
        const m = tokens.models[0]
        summary.usage = { promptTokens: m.inputTokens + m.cachedInputTokens, completionTokens: m.outputTokens, ...(m.cachedInputTokens > 0 ? { cacheReadTokens: m.cachedInputTokens } : {}) }
      }
    }
    if (e.type === 'text') return say(str(e.text))
    if (e.type === 'tool_call') return toolEvents(str(e.tool), obj(e.input))
    if (e.type === 'tool_result' && e.status === 'error') {
      const err = obj(e.error)
      if (/denied|reject|approval|permission/i.test(`${str(err.code)} ${str(err.reason)} ${str(err.name)}`)) summary.denied.push(oneLine(`${str(err.name) || str(e.callId)} ${str(err.reason) || str(err.code)}`))
    }
    if (e.type === 'error') {
      summary.ok = false
      summary.error = oneLine(str(e.message) || 'error', 300)
    }
    if (e.type === 'final') {
      if (typeof e.text === 'string' && e.text.trim()) lastText = e.text
      const reason = obj(e.reason)
      summary.ok = summary.ok !== false && str(reason.kind) === 'completed'
      if (!summary.ok && !summary.error) summary.error = oneLine(str(obj(reason.error).message) || str(reason.kind) || 'error', 300)
    }
    return []
  }

  // Muse Code（muse exec --json）：1行ずつの JSON の形は、公式の文書に無い（変更の記録に run.usage の行があるだけ）。
  // よくある項目の名前を広く読み、run.usage の行から、モデルごとのトークン数を足す。地域の決まりで断られたら、そう伝える
  // 0.6.49：本物（muse 1.4.25 の exec --json。試し用の相手 --provider echo で確かめた）の形に合わせた。
  // 1行ごとに schema_version・stream（kind が session なら、その id が会話の番号）・record_type・payload_type・payload。
  // 答えは run.output.delta の payload.text（断片。つないで1つにする）、最後は run.terminal.<終わり方> の payload（terminal・text・reason）。
  // 前の読み方は type・event の名前を見ていて、答えを1つも拾えず、席の答えが空になっていた（持ち主の「Muse やっぱダメ」）
  let museText = ''
  const museReason = (reason: unknown): string => (typeof reason === 'string' ? reason : str(obj(reason).message) || str(obj(reason).kind) || str(obj(reason).code))
  const muse = (e: Record<string, unknown>): AgentEvent[] => {
    const payloadType = str(e.payload_type)
    const type = payloadType || str(e.type) || str(e.event) || str(e.record_type)
    const body = { ...e, ...obj(e.payload) }
    const stream = obj(e.stream)
    summary.sessionId = (str(stream.kind) === 'session' ? str(stream.id) : '') || str(body.session_id) || str(body.sessionId) || summary.sessionId
    if (type === 'run.output.delta') {
      const piece = str(body.text)
      museText += piece
      lastText = museText
      // 0.6.52：断片は、そのままつなぐ（空白・改行だけの断片も、文の一部）
      return piece ? [{ type: 'text', text: piece, delta: true }] : []
    }
    if (type.startsWith('run.terminal.')) {
      const terminal = str(body.terminal) || type.slice('run.terminal.'.length)
      const final = str(body.text)
      if (final.trim()) lastText = final
      summary.ok = terminal === 'completed'
      if (!summary.ok) summary.error = oneLine(museReason(body.reason) || terminal || 'error', 300)
      if (summary.error && isRegionRefusal(summary.error)) summary.error = MUSE_REGION_MESSAGE
      return []
    }
    if (type === 'run.usage' || type === 'run_usage') {
      const rows: Record<string, unknown>[] = Array.isArray(body.models) ? body.models.map(obj) : Object.entries(obj(body.usage ?? body.models)).map(([name, v]) => ({ model: name, ...obj(v) }))
      const models = rows.map((r) => {
        // 本物は cached_tokens・reasoning_tokens。考えた分は、出力に足す（数えすぎる側に倒す。料金と予算の上限のため）
        const cached = num(r.cached_tokens) || num(r.cached_input_tokens) || num(r.cachedInputTokens) || num(r.cache_read_tokens)
        const input = num(r.input_tokens) || num(r.inputTokens) || num(r.prompt_tokens)
        const output = (num(r.output_tokens) || num(r.outputTokens) || num(r.completion_tokens)) + num(r.reasoning_tokens)
        return { ...(str(r.model) ? { model: str(r.model) } : {}), inputTokens: Math.max(0, input - cached), cachedInputTokens: cached, cacheWriteTokens: 0, outputTokens: output }
      })
      if (models.length > 0) {
        tokens = { models, scope: 'main' }
        const input = models.reduce((n, m) => n + m.inputTokens + m.cachedInputTokens, 0)
        const output = models.reduce((n, m) => n + m.outputTokens, 0)
        summary.usage = { promptTokens: input, completionTokens: output }
      }
      return []
    }
    // 本物の形の、ほかの行（会話・作業の始まりと終わりなど）は、使わない。
    // 形が違う行（前の版・ほかの版）だけ、前からの広い読み方に任せる
    if (payloadType) return []
    const events = generic(body)
    if (summary.error && isRegionRefusal(summary.error)) summary.error = MUSE_REGION_MESSAGE
    return events
  }

  // Grok Build：出力の形を、本物で確かめられていない（この PC に入っていない）。よくある項目の名前を、広く読む
  let model: string | undefined
  const generic = (e: Record<string, unknown>): AgentEvent[] => {
    const type = str(e.type) || str(e.event)
    summary.sessionId = str(e.session_id) || str(e.sessionId) || str(obj(e.session).id) || str(e.conversation_id) || summary.sessionId
    model = str(e.model) || model
    // Grok Build：init の apiKeySource が oauth なら grok.com のログイン（契約の枠）、user・api_key なら API キー
    if (typeof e.apiKeySource === 'string') summary.subscription = e.apiKeySource === 'oauth' || e.apiKeySource === 'none'
    const usage = obj(e.usage)
    if (Object.keys(usage).length > 0) {
      const before = tokens?.models[0]
      const input = num(usage.input_tokens) || num(usage.prompt_tokens)
      const cached = num(usage.prompt_cache_hit_tokens) || num(usage.cache_read_input_tokens) || num(usage.cached_tokens) || num(obj(usage.prompt_tokens_details).cached_tokens)
      const output = num(usage.output_tokens) || num(usage.completion_tokens)
      tokens = {
        models: [
          {
            ...(model ? { model } : {}),
            inputTokens: (before?.inputTokens ?? 0) + Math.max(0, input - cached),
            cachedInputTokens: (before?.cachedInputTokens ?? 0) + cached,
            cacheWriteTokens: 0,
            outputTokens: (before?.outputTokens ?? 0) + output,
          },
        ],
        scope: 'main',
      }
      const m = tokens.models[0]
      summary.usage = { promptTokens: m.inputTokens + m.cachedInputTokens, completionTokens: m.outputTokens, ...(m.cachedInputTokens > 0 ? { cacheReadTokens: m.cachedInputTokens } : {}) }
    }
    if (['text', 'message', 'assistant', 'agent_message', 'response'].includes(type)) {
      const content = obj(e.message).content
      const text = str(e.text) || str(e.content) || (Array.isArray(content) ? content.map(obj).map((c) => str(c.text)).join('') : str(content))
      return e.role === 'user' ? [] : say(text)
    }
    if (['tool_call', 'tool_use', 'tool'].includes(type)) return toolEvents(str(e.name) || str(e.tool_name) || str(e.tool), obj(e.input ?? e.arguments ?? e.args ?? e.parameters))
    if (type === 'error') {
      summary.ok = false
      summary.error = oneLine(str(obj(e.error).message) || str(e.message) || str(e.error) || 'error', 300)
    }
    if (['result', 'done', 'final', 'completed', 'finish'].includes(type)) {
      summary.ok = summary.ok ?? (e.is_error !== true && !['error', 'failed'].includes(str(e.status)))
      const final = str(e.result) || str(e.response) || str(e.text)
      if (final.trim()) lastText = final
      if (summary.ok === false && !summary.error) summary.error = oneLine(final || str(e.status) || 'error', 300)
    }
    return []
  }

  // 0.6.26：Grok Build の公式の形（xai-org/grok-build の user-guide「14-headless-mode」）。
  // streaming-json は、1行ごとに type。text の data が返事の断片（つないで1つの返事にする）、thought は考えの途中（出さない）、
  // end が最後に来て、stopReason・sessionId・usage（input_tokens はキャッシュを除いた数）・total_cost_usd を持つ。
  // json（1つの物）は、text・stopReason・sessionId・usage・total_cost_usd。料金は、API キーで動いたときに出る（契約のログインでは出ないことがある）。
  // それ以外の行（init の apiKeySource・道具・error など）は、前からの広い読み方（generic）に任せる
  let grokText = ''
  const grokEnd = (e: Record<string, unknown>): void => {
    summary.sessionId = str(e.sessionId) || str(e.session_id) || summary.sessionId
    const stop = str(e.stopReason) || str(e.stop_reason)
    summary.ok = summary.ok ?? !/error|fail|refus|cancel/i.test(stop)
    const usage = obj(e.usage)
    if (Object.keys(usage).length > 0) {
      const input = num(usage.input_tokens)
      const cached = num(usage.cache_read_input_tokens)
      const output = num(usage.output_tokens) + num(usage.reasoning_tokens)
      tokens = { models: [{ ...(model ? { model } : {}), inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: num(usage.cache_creation_input_tokens), outputTokens: output }], scope: 'main' }
      summary.usage = { promptTokens: input + cached, completionTokens: output, ...(cached > 0 ? { cacheReadTokens: cached } : {}) }
    }
    // 料金を知らせてきたら、API キーで動いたとみなして数える（契約のログインと分かっているときを除く。数えすぎる側に倒す）
    const cost = num(e.total_cost_usd)
    if (cost > 0 && summary.subscription !== true) {
      summary.subscription = false
      summary.costUsd = cost
    }
  }
  const grok = (e: Record<string, unknown>): AgentEvent[] => {
    const type = str(e.type)
    if (type === 'text' && typeof e.data === 'string') {
      grokText += e.data
      lastText = grokText
      return e.data ? [{ type: 'text', text: e.data, delta: true }] : []
    }
    if (type === 'thought') return []
    if (type === 'end') {
      grokEnd(e)
      return []
    }
    if (type === 'error' && typeof e.message === 'string') {
      summary.ok = false
      summary.error = oneLine(e.message, 300)
      return []
    }
    // json の形（type が無く、text と stopReason がある1つの物）
    if (!type && typeof e.text === 'string' && ('stopReason' in e || 'stop_reason' in e)) {
      grokEnd(e)
      return say(e.text)
    }
    return generic(e)
  }

  // 0.6.33：GitHub Copilot CLI（-s）・Kiro CLI（--no-interactive）は、答えを、ふつうの文字で出す（1行ずつの JSON の形は、公式の文書に無い）。
  // 全部の行を、色の指定を外して、そのまま答えにする（JSON の行も、答えの一部として読む）
  const plainText = kind === 'copilot' || kind === 'kiro'
  const plainLines: string[] = []
  const reader: Record<AgentKind, (e: Record<string, unknown>) => AgentEvent[]> = { claude, codex, antigravity, gemini, opencode, cursor, deepseek, grok, muse, copilot: generic, kiro: generic }
  const read = reader[kind]
  /** DeepSeek Harness の費用：トークン数 × DeepSeek の単価（夜間の割引を含む。終わった時刻で決める）。Muse Code：標準の枠の単価 */
  const priced = (): Pick<AgentSummary, 'costUsd'> => {
    if (!tokens) return {}
    if (kind === 'muse') {
      const usd = tokens.models.reduce((n, m) => n + ((m.inputTokens + m.cachedInputTokens) * MUSE_STANDARD_PRICE.input + m.outputTokens * MUSE_STANDARD_PRICE.output) / 1_000_000, 0)
      return { costUsd: usd }
    }
    if (kind !== 'deepseek') return {}
    const m = tokens.models[0]
    return { costUsd: deepseekCostUsd(m.model ?? model, { input: m.inputTokens, cached: m.cachedInputTokens, output: m.outputTokens }, new Date()) }
  }
  return {
    push(line) {
      if (plainText) {
        const text = line.replace(ANSI_ESCAPE, '').replace(/\r$/, '')
        plainLines.push(text)
        lastText = plainLines.join('\n')
        return text.trim() ? [{ type: 'text', text }] : []
      }
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return []
      try {
        return read(obj(JSON.parse(trimmed)))
      } catch {
        return []
      }
    },
    summary: () => ({ ...summary, ...priced(), text: lastText.trim(), denied: [...summary.denied] }),
    tokens: () => (tokens ? { ...tokens, models: tokens.models.map((m) => ({ ...m })) } : undefined),
  }
}

// ---- 成果物のまとめ方 ----

const tail = (text: string, max: number): string => (text.length > max ? `…${text.slice(text.length - max)}` : text)
/**
 * 中身を、コードの囲み（```）で包む。中身は、変えない（変えると、確認役が、作業者の書いた ``` を ''' と読み、正しい作業を差し戻す）。
 * 中身の中の、いちばん長いバッククォートの並びより1つ長い囲みを使う（Markdown の決まりで、短い並びは、囲みの終わりにならない）
 */
export const fence = (text: string, lang = ''): string => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  const mark = '`'.repeat(longest + 1)
  return `${mark}${lang}\n${text}\n${mark}`
}

/** 成果物に載せる、変わったファイルの数の上限 */
const MAX_LISTED_FILES = 50

/** テストの結果を、1行で言う */
export const testVerdict = (test: AgentCommandResult): string =>
  `${test.passed ? '合格' : test.timedOut ? '時間切れ' : '不合格'}（コマンド：${test.command}）`

/**
 * エージェントの作業の成果物（マネージャーの確認と、最終報告に渡す文章）：エージェントの要約・変わったファイル・テストの結果。
 * 差分そのものは、ここには入れない（確認のときに、上限つきで別に渡す）。
 */
export function agentDeliverable(summary: AgentSummary, result: AgentRunResult): string {
  const { diff, test, setup } = result
  const parts = [`## エージェントの報告\n${summary.text || '（報告はありませんでした）'}`]
  if (diff.files.length === 0) {
    parts.push('## 変わったファイル\n変わったファイルは、ありません。')
  } else {
    const listed = diff.files.slice(0, MAX_LISTED_FILES).map((f) => `- ${f}`)
    if (diff.files.length > MAX_LISTED_FILES) listed.push(`- （ほか ${diff.files.length - MAX_LISTED_FILES} 件）`)
    parts.push(`## 変わったファイル（${diff.files.length}件、+${diff.additions} −${diff.deletions}）\n${listed.join('\n')}`)
  }
  // 0.6.4（A）：大きいので git に入れなかったファイル（確認役が「ファイルが無い」と取り違えないように）
  if (diff.large?.length) parts.push(`## 大きいので git に入れていないファイル\n${diff.large.map((f) => `- ${f.path}（${largeSize(f.size)}）`).join('\n')}\nこれらは、差分には出ません。作業用のコピーには残っていて、取り込むときに、作業場所の同じ場所へファイルとして写します（アプリがしたことで、エージェントの報告ではありません）。`)
  if (setup && !setup.passed) parts.push(`## 準備のコマンド\n失敗しました（コマンド：${setup.command}）\n${fence(tail(setup.output, 800))}`)
  // 確認役が「エージェントの言い分」と取り違えないように、アプリが動かした結果であることを書き添える
  if (test) parts.push(`## テストの結果\n${testVerdict(test)}\nこのテストは、作業のあとに、アプリが動かしました（エージェントの報告ではありません）。${test.output ? `\n${fence(tail(test.output, 1500))}` : ''}`)
  else parts.push('## テストの結果\nテストは、動かしていません（テストのコマンドが登録されていません）。')
  if (summary.denied.length > 0) parts.push(`## 許可されずに、断られた操作\n${summary.denied.map((d) => `- ${d}`).join('\n')}`)
  // この作業場所の秘密は、作業者には渡していない（アプリが動かすテストでだけ使える）。作業者のテストが、そのために落ちたことを、取り違えないように
  if (result.access?.secretsNote) parts.push(`## この作業場所の秘密\n${result.access.secretsNote}`)
  return parts.join('\n\n')
}

/** 確認に渡す差分の長さの上限（文字数）。超えたぶんは切り、切ったことを書く */
export const REVIEW_DIFF_LIMIT = 24_000

/** 確認に渡す、差分の一部。大きいときは、先頭から上限までを渡し、切ったことを書く */
export function diffExcerpt(diff: AgentDiff, limit: number = REVIEW_DIFF_LIMIT): string {
  if (!diff.diff.trim()) return '## 差分\n（差分は、ありません）'
  const cut = diff.diff.length > limit
  const note = cut || diff.truncated ? `\n（差分が大きいため、先頭の ${Math.min(limit, diff.diff.length)} 文字だけを載せています。全体は、変わったファイルの一覧を見てください）` : ''
  return `## 差分\n${fence(cut ? diff.diff.slice(0, limit) : diff.diff, 'diff')}${note}`
}

// ---- 疑似エージェント（テストと、開発時の画面の確認に使う。本物のエージェントは呼ばない） ----

export interface FakeAgentScript {
  /** 最後の報告 */
  text?: string
  /** 書き換えるファイル（場所 → 中身）。省くと、作業の名前の付いたファイルを1つ書く */
  files?: Record<string, string>
  /** 指定すると、この内容で失敗する */
  fail?: string
  /** 費用（米ドル）。Claude Code の形のときだけ知らせる */
  costUsd?: number
  /** Claude Code の形の、始めの知らせ（init）に入れる apiKeySource（"none" は、月額の契約のログイン） */
  apiKeySource?: string
  /** Claude Code の形で、契約の利用枠の上限に当たった知らせ（rate_limit_event の rejected）を出す。fail と合わせて使う */
  limit?: { type: string; resetsAt: number }
  /** テストのコマンドの結果（省くと、テストは登録されていない扱い） */
  testPassed?: boolean
  /** テストに、この作業場所の秘密を渡さなかった理由の、書き換わった台本（testPassed と合わせて使う） */
  secretsHeld?: string[]
  /**
   * 知らせるトークン数（比較検証のテスト用）。Claude Code の形では、モデルごと（modelUsage）に知らせる。
   * Codex CLI の形では、最初の1つだけを、turn.completed の usage で知らせる（モデルの名前は、知らせない）
   */
  tokens?: { model: string; input: number; cachedInput?: number; cacheWrite?: number; output: number }[]
}

export interface FakeAgentRunner extends AgentRunner {
  /** 受け取った依頼の記録 */
  jobs: AgentJob[]
  /** 同時に動いていた数の最大値 */
  maxConcurrent: number
  /** 止めるよう頼まれた実行 */
  stopped: string[]
  /** 0.6.0（A）：公式の差し込みで渡した話しかけ（「実行ID/作業の名前」と中身） */
  injected: { key: string; text: string }[]
  /** 0.6.0（A）：1つの作業だけを止める（動いていなければ false） */
  stopTask(runId: string, taskId: string): boolean
  /** 0.6.0（A）：動いている Claude Code の作業に、話しかけを差し込む（ほかは agent_not_listening） */
  inject(runId: string, taskId: string, text: string): void
}

export interface FakeAgentOptions {
  respond?(job: AgentJob, index: number): FakeAgentScript
  /** 作業にかかる時間（ミリ秒） */
  delayMs?: number
}

const fakeDiff = (files: Record<string, string>): AgentDiff => {
  const paths = Object.keys(files).sort()
  let additions = 0
  const diff = paths
    .map((path) => {
      const lines = files[path].replace(/\n$/, '').split('\n')
      additions += lines.length
      return [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n')
    })
    .join('\n')
  return { diff: diff ? `${diff}\n` : '', truncated: false, files: paths, additions, deletions: 0 }
}

/** 本物と同じ形の出力（各ツールの、1行ずつの JSON）を出す、疑似エージェント */
export function createFakeAgentRunner(options: FakeAgentOptions = {}): FakeAgentRunner {
  /** 実行ID/作業の名前 → その作業で書き換えたファイル（差し戻しの続きでは、同じものに書き足す） */
  const worktrees = new Map<string, Record<string, string>>()
  const sessions = new Map<string, string>()
  const waiting = new Map<string, Set<() => void>>()
  let active = 0
  let next = 1

  /** 動いている作業（「実行ID/作業の名前」→ エージェントの種類） */
  const live = new Map<string, string>()
  const sleep = (key: string, ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const set = waiting.get(key) ?? new Set()
      waiting.set(key, set)
      const cancel = (): void => {
        clearTimeout(timer)
        set.delete(cancel)
        resolve(false)
      }
      const timer = setTimeout(() => {
        set.delete(cancel)
        resolve(true)
      }, ms)
      set.add(cancel)
    })

  const runner: FakeAgentRunner = {
    jobs: [],
    maxConcurrent: 0,
    stopped: [],
    injected: [],
    async run(job, onLine) {
      const index = runner.jobs.length
      runner.jobs.push({ ...job, dependsOn: [...job.dependsOn] })
      active++
      runner.maxConcurrent = Math.max(runner.maxConcurrent, active)
      const key = `${job.runId}/${job.taskId}`
      const emit = (event: unknown): void => onLine(JSON.stringify(event))
      try {
        const script = options.respond?.(job, index) ?? {}
        const sessionId = job.resume ?? sessions.get(key) ?? `fake-session-${next++}`
        sessions.set(key, sessionId)
        const files = script.files ?? { [`${job.taskId}.txt`]: `${job.agent} worked on ${job.taskId}\n` }
        const said = (): string => (heard.length > 0 ? `\n（話しかけを受けて直した：${heard.join(' / ')}）` : '')
        const textOf = (): string => `${script.text ?? `${job.taskId} の作業を終えました。`}${said()}`
        if (job.agent === 'claude') emit({ type: 'system', subtype: 'init', session_id: sessionId, ...(script.apiKeySource ? { apiKeySource: script.apiKeySource } : {}) })
        else if (job.agent === 'codex') emit({ type: 'thread.started', thread_id: sessionId })
        else if (job.agent === 'cursor') emit({ type: 'system', subtype: 'init', session_id: sessionId, model: job.model ?? 'auto' })
        else if (job.agent === 'deepseek') emit({ type: 'session', sessionId, cwd: '/w' })
        else if (job.agent !== 'opencode') emit({ type: 'init', session_id: sessionId })

        live.set(key, job.agent)
        const finished = await sleep(key, options.delayMs ?? 0)
        live.delete(key)
        const heard = runner.injected.filter((i) => i.key === key && i.text).map((i) => i.text)
        const base = (): AgentRunResult => ({
          process: { exitCode: finished ? 0 : null, timedOut: false, stopped: !finished, stderr: '' },
          branch: `maic/${job.runId}/${job.taskId}`,
          diff: fakeDiff(worktrees.get(key) ?? {}),
        })
        if (!finished) return base()
        if (script.fail) {
          if (job.agent === 'claude' && script.limit) emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: script.limit.type, resetsAt: script.limit.resetsAt } })
          if (job.agent === 'claude') emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: script.fail, session_id: sessionId })
          else if (job.agent === 'codex') emit({ type: 'turn.failed', error: { message: script.fail } })
          else if (job.agent === 'opencode') emit({ type: 'error', sessionID: sessionId, error: { name: 'UnknownError', data: { message: script.fail } } })
          else if (job.agent === 'cursor') emit({ type: 'result', subtype: 'error', is_error: true, result: script.fail, session_id: sessionId })
          else if (job.agent === 'deepseek') emit({ type: 'error', message: script.fail })
          else emit({ type: 'result', status: 'error', error: { message: script.fail } })
          return { ...base(), process: { exitCode: 1, timedOut: false, stopped: false, stderr: script.fail } }
        }

        const tree = { ...(worktrees.get(key) ?? {}), ...files }
        worktrees.set(key, tree)
        for (const path of Object.keys(files)) {
          if (job.agent === 'claude') emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: path } }] } })
          else if (job.agent === 'codex') emit({ type: 'item.completed', item: { type: 'file_change', changes: [{ path, kind: 'add' }] } })
          else if (job.agent === 'opencode') emit({ type: 'tool_use', sessionID: sessionId, part: { type: 'tool', tool: 'write', state: { status: 'completed', input: { filePath: path } } } })
          else if (job.agent === 'cursor') emit({ type: 'tool_call', subtype: 'started', session_id: sessionId, tool_call: { writeToolCall: { args: { path } } } })
          else if (job.agent === 'deepseek') emit({ type: 'tool_call', callId: `c-${path}`, tool: 'write_file', input: { path } })
          else emit({ type: 'tool_use', tool_name: 'write_file', parameters: { file_path: path } })
        }
        const text = textOf()
        if (job.agent === 'claude') {
          emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
          const modelUsage = script.tokens
            ? { modelUsage: Object.fromEntries(script.tokens.map((t) => [t.model, { inputTokens: t.input, outputTokens: t.output, cacheReadInputTokens: t.cachedInput ?? 0, cacheCreationInputTokens: t.cacheWrite ?? 0 }])) }
            : {}
          emit({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId, total_cost_usd: script.costUsd ?? 0.01, usage: { input_tokens: 100, output_tokens: 50 }, ...modelUsage, permission_denials: [] })
        } else if (job.agent === 'codex') {
          emit({ type: 'item.completed', item: { type: 'agent_message', text } })
          const used = script.tokens?.[0]
          emit({ type: 'turn.completed', usage: used ? { input_tokens: used.input + (used.cachedInput ?? 0), cached_input_tokens: used.cachedInput ?? 0, output_tokens: used.output, reasoning_output_tokens: 0 } : { input_tokens: 100, output_tokens: 50 } })
        } else if (job.agent === 'opencode') {
          emit({ type: 'text', sessionID: sessionId, part: { type: 'text', text } })
          emit({ type: 'step_finish', sessionID: sessionId, part: { type: 'step-finish', cost: script.costUsd ?? 0, tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } } })
        } else if (job.agent === 'cursor') {
          emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, session_id: sessionId })
          emit({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId })
        } else if (job.agent === 'deepseek') {
          // dsh --json の公式の形（headless の README）
          emit({ type: 'text', text })
          emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 50 } })
          emit({ type: 'final', sessionId, reason: { kind: 'completed' }, text })
        } else {
          emit({ type: 'message', role: 'assistant', content: text })
          emit({ type: 'result', status: 'success', stats: { input_tokens: 100, output_tokens: 50 } })
        }
        const test =
          script.testPassed === undefined
            ? null
            : {
                command: 'npm test',
                passed: script.testPassed,
                exitCode: script.testPassed ? 0 : 1,
                timedOut: false,
                output: script.testPassed ? 'all tests passed' : '1 test failed',
                ...(script.secretsHeld ? { secretsHeld: script.secretsHeld } : {}),
              }
        return { ...base(), diff: fakeDiff(tree), test }
      } finally {
        active--
      }
    },
    stop(runId) {
      runner.stopped.push(runId)
      for (const [key, set] of waiting) if (key.startsWith(`${runId}/`)) for (const cancel of [...set]) cancel()
    },
    stopTask(runId, taskId) {
      const set = waiting.get(`${runId}/${taskId}`)
      if (!set || set.size === 0) return false
      for (const cancel of [...set]) cancel()
      return true
    },
    inject(runId, taskId, text) {
      const key = `${runId}/${taskId}`
      if (live.get(key) !== 'claude') throw new Error('agent_not_listening')
      runner.injected.push({ key, text })
    },
  }
  return runner
}
