import {
  AGENT_LIMITS,
  AGENT_REPORTS_COST,
  agentDeliverable,
  agentKindOf,
  agentModelOf,
  createAgentParser,
  agentLimitArg,
  taskTimeLimitSec,
  type AgentLimits,
  type AgentCommandResult,
  type AgentRunner,
  type AgentRunResult,
  type AgentSummary,
  type IntegrationRunner,
  type PlaceFile,
} from './agents'
import { browserHistory, CHECK_KEEP_IMAGES, CHECK_TOOL_CALLS, checkToolHost, combineHosts, isLightModel, SEAT_KEEP_IMAGES, toolImageMode, type CheckToolsPlatform } from './checkTools'
import { cliKindOf } from './cliSeat'
import { estimateMessagesTokens } from './context'
import { buildMessages } from './history'
import { LIMITS } from './presets'
import { BROWSER_THRIFT_NOTE, TOOL_EMPTY_CUE, TOOL_LIMIT_NOTE, TOOL_UNKNOWN_NOTE, dropAccessDenials, toolResultFrame } from './prompts'
import { appendSystem, clipToolResult, shortInput, withToolsInstruction, type ToolHost, type ToolRun } from './tools'
import type { AgentKind, SeatFile } from './agents'

/** 0.6.10（A）：API キーの席が内蔵ブラウザを使うときの、置き場の決まり（作業者に見せる） */
export function seatFilesNote(files: string[]): string {
  const list = files.length > 0 ? `いま置き場にあるファイル（前の作業の成果物）：${files.slice(0, 20).join('、')}` : 'いま置き場には、前の作業のファイルはありません。'
  return [
    '内蔵ブラウザでファイルを上げるときは、この作業の置き場の中のファイルだけを選べます（置き場からの相対の場所で書く。例：assets/images/front.png）。',
    list,
    '画像の道具で作った画像も、置き場に入ります（道具の結果に、場所を書きます）。落としたファイルは assets/downloads/ に入り、この作業の成果物として、次の作業に渡ります。',
    BROWSER_THRIFT_NOTE,
  ].join('\n')
}

/** 0.6.10（A）：画像の道具の結果に添える、置き場の中の場所 */
export const SEAT_IMAGE_NOTE = (path: string): string => `この画像は、この作業の置き場の ${path} にも置きました（内蔵ブラウザで上げるときは、この場所を使います）。`
import { seatCard, type ImageChoice, type SeatCard, type SeatToolInfo, type TaskAccess } from './team'
import type {
  AttachmentRef,
  ChatMessage,
  ChatResult,
  Entry,
  JsonSchemaSpec,
  MessageAttachment,
  ModelInfo,
  Provider,
  ReviewerChoice,
  Seat,
  Source,
  Step,
  ToolDef,
  ToolOutcome,
  ToolRecord,
  Usage,
} from './types'

/** 検索を頼んだ呼び出しの、予算の事前判定で見込む検索の回数（1回の呼び出しで行われる検索の上限の目安） */
export const MAX_SEARCHES_PER_CALL = 5

export interface RunEvents {
  onEntryStart?(entry: Entry): void
  onEntryDelta?(entryId: string, delta: string): void
  onEntryEnd?(entry: Entry): void
  /** 生成の途中で、発言の記録が変わった（道具を呼んだ・承認待ちになった・道具が終わった） */
  onEntryUpdate?(entry: Entry): void
}

export interface RunContextOptions {
  runId: string
  seats: Seat[]
  /** これまでの記録（今回のユーザーの発言を含む） */
  transcript: Entry[]
  resolveProvider(providerId: string): Provider | undefined
  budgetUsd: number
  /** 同じ実行の前半（マネージャー型の計画など）で使った額 */
  spentUsd?: number
  /** すべての呼び出しに付ける出力上限（max_tokens）。モデルの上限のほうが小さければ、そちらを使う */
  maxTokens?: number
  /**
   * maxTokens が無いとき（自動）の、その席のモデルの出力上限の目安。
   * 自動のときは、残りの予算に収まらなければ、収まるところまで上限を下げて呼ぶ（下げても LIMITS.minAutoTokens に届かなければ、始めない）
   */
  autoMaxTokens?: (seat: Seat) => number
  /** 席のモデルの情報（単価と出力上限）。分からなければ undefined */
  modelInfo?(seat: Seat): ModelInfo | undefined
  /** その席で、Web 検索を使えるか（接続先とモデルが対応しているか）。渡さなければ、検索は頼まない */
  canSearch?(seat: Seat): boolean
  /** 検索1回あたりの料金（米ドル）。'included' は、応答が返す料金に含まれている。undefined は、分からない */
  searchPrice?(seat: Seat): number | 'included' | undefined
  /** 1回の呼び出しで、料金がかかる検索の数の上限（予算の事前判定に使う）。無ければ MAX_SEARCHES_PER_CALL */
  maxSearches?(seat: Seat): number
  /** 添付の中身を読む（テキストは文字列そのまま、画像と PDF は base64） */
  loadAttachment?(ref: AttachmentRef): Promise<string>
  /** その席に、その添付を送れるか。送れなければ false（省いて、省いたことを本文に書く） */
  acceptsAttachment?(seat: Seat, ref: AttachmentRef): boolean
  /** AI が使う道具の窓口。無ければ、道具は使えない */
  tools?: ToolHost
  /**
   * 0.6.15：言葉で開く道具（開く・止める・フォルダ・VS Code）を、契約の CLI の席とエージェントに、中継で渡す会話と、
   * そのとき指示に足す文。無ければ、渡さない（API キーの席には、tools が同じ道具を見せる）
   */
  openConv?: { convId: string; note: string }
  /** どの席の指示にも足す文（この会話で使う記憶など）。実行のあいだ、変えない（キャッシュが効くように） */
  systemNote?: string
  /** エージェントを動かす窓口。無ければ、エージェントの席は使えない */
  agents?: AgentRunner
  /**
   * 0.6.35：人が、作業者（Claude Code・Codex CLI）の会話を、アプリの中のターミナルで、対話のまま引き継ぐ窓口
   * （その作業用のコピーでターミナルを開き、その会話の続きを打ち込む）。無ければ、引き継げない（PC のアプリだけ）
   */
  handover?(taskKey: string, kind: AgentKind, sessionId?: string): Promise<void>
  /** 仕上げ（全部の作業を、合わせるための作業用のコピーで合わせる）の窓口。無ければ、仕上げをしない */
  integration?: IntegrationRunner
  /** エージェントの1つの作業の上限と、同時に動かす数の上限 */
  agentLimits?: Partial<AgentLimits>
  /**
   * 契約で動く席（CLI の席）の上限。ドルの予算の代わりに、1回の実行での呼び出しの回数と、時間（分）で止める。
   * 無ければ、上限なし
   */
  cliLimits?: { maxCalls: number; maxMinutes: number }
  /** 0.6.14：道具の回数の上限（1回の発言の中）。seatCalls＝チャットの席の道具、browserCalls＝内蔵ブラウザの道具（作業・動かして確かめる）。Infinity は無制限 */
  toolLimits?: { seatCalls?: number; browserCalls?: number }
  /** 「別の会社のレビュー」を自動で選ぶときの候補（登録してあるキーとモデルから、アプリが選んだもの） */
  reviewers?: ReviewerChoice[]
  /** 席の道具と機能（名刺に載せる。アプリが、席の設定から作る）。無ければ、席の設定だけから作る */
  seatTools?(seat: Seat): SeatToolInfo
  /** 0.6.13（C・ISSUES 325）：計画で選べる画像のモデル（キーを登録してあるもの）と、設定で画像のモデルを選んであるか */
  imageChoices?(): { choices: ImageChoice[]; chosen: boolean }
  /**
   * 作業の成果物の画像を、確認・レビュー・後の作業に渡せる形（縮小した写しの添付）にする。
   * chat は、チャットの部下が画像の道具で作った画像の番号。agent は、エージェントの作業の差分に入った画像のファイル
   */
  taskImages?(request: TaskImageRequest): Promise<TaskImage[]>
  /**
   * 0.6.10（A）：API キーのチャットの席の置き場（その作業だけの作業用のフォルダ。内蔵ブラウザで上げる・落とすのは、ここだけ）。
   * put は、ファイルを置いて（prepared なら、前の作業の成果物として）、席が作った・落とした成果物の一覧を返す。
   * image は、その呼び出しで画像の道具が作った画像（会話の画像の ID）を置き場に置いて、置き場の中の場所を返す
   */
  seatFiles?: { put(taskId: string, files: PlaceFile[], prepared: boolean): Promise<SeatFile[]>; image(taskId: string, imageId: string): Promise<string | undefined> }
  /**
   * 0.5.5「動かして確かめる」：確認の前に、その作業用のコピーを、作ったものを開くのと同じ仕組みで 127.0.0.1 で動かす。
   * 返すのは、check の id と URL と、使うブラウザの道具の名前。始められなければ、理由（error）。無ければ、使えない
   */
  playCheck?: { start(taskKey: string): Promise<PlayCheckStart>; stop(id: string): Promise<void> }
  /** 0.5.6：API キーの席が、動かして確かめるときのブラウザの道具（デスクトップ版だけ）。無ければ、API キーの席は動かして確かめない */
  checkTools?: CheckToolsPlatform
  signal?: AbortSignal
  /** 通信の一時的な失敗のあと、やり直すまでに空ける間（ミリ秒）。この数だけ、やり直す。省くと、既定の間隔 */
  retryDelaysMs?: readonly number[]
  events?: RunEvents
  now?: () => number
  newId?: () => string
}

/** 作業の成果物の画像を、渡せる形にする頼み */
export interface TaskImageRequest {
  chat?: string[]
  agent?: { runId: string; taskKey: string; files: string[]; /** 0.6.10（A）：API キーの席の置き場から読む */ seat?: boolean }
  /** 0.5.5：動かして確かめたときの画面の写し（「呼び出しの ID/shot-N.png」） */
  shots?: { runId: string; refs: string[] }
}

/** 動かして確かめるのを始めた結果 */
export type PlayCheckStart = { id: string; url: string; browser: string } | { error: string }

/** 作業の成果物の画像（縮小した写しの添付と、カードに出す小さい写し） */
export interface TaskImage {
  name: string
  ref: AttachmentRef
  thumb?: string
  /** 元の画像（チャットの作業者が作ったもの。エージェントの作業用のコピーや、合わせた結果に、ファイルとして置くときに使う） */
  source?: AttachmentRef
  /** 生成の道具で作った、画像でないもの（audio・model・video）。3D と動画は、絵（4つの向き・4つの時点）を ref にする */
  media?: 'audio' | 'model' | 'video'
}

/** 確認する AI に、絵として渡せるもの（画像と、3D・動画を描いた絵） */
export const seenImages = (list: TaskImage[]): TaskImage[] => list.filter((i) => i.ref.kind === 'image')
/** 絵として渡せないもの（音と、絵を作れなかった 3D・動画） */
export const unseenMedia = (list: TaskImage[]): TaskImage[] => list.filter((i) => i.ref.kind !== 'image')

/** 1回の確認・レビューに渡す画像の数の上限 */
export const MAX_REVIEW_IMAGES = 8

/** ok 以外は「残りを止めた」ことを表す。 */
export type Gate = 'ok' | 'stopped' | 'budget_exceeded'
export type Halt = Exclude<Gate, 'ok'>

export type RunOutcome = 'completed' | 'stopped' | 'budget_exceeded' | 'failed'

/** 予算に収まらず、始めなかった呼び出し */
export interface BudgetBlock {
  seatName: string
  /** その呼び出しの最大費用（入力の見積もり×入力単価＋出力上限×出力単価） */
  maxCostUsd: number
  /** そのとき残っていた予算（実行中の呼び出しの最大費用を引いたあと） */
  remainingUsd: number
  /** 契約で動く席の上限で止めた：calls＝呼び出しの回数／time＝時間（このときは、金額は 0） */
  limit?: 'calls' | 'time'
}

/** エージェントに頼む作業（実行IDと上限は、実行の側で足す） */
export interface AgentWork {
  /** 作業の名前（作業用のコピーとブランチの名前に入る。英数字と - _ だけ） */
  taskId: string
  prompt: string
  /** 続きを頼むときの、エージェントのセッションID */
  resume?: string
  dependsOn: string[]
  /** 自前の画像の機能を、使わせる（計画で、画像が要る作業だけ） */
  images?: boolean
  /** 始める前に、作業用のコピーに置くファイル */
  files?: PlaceFile[]
  /** 作業ノートの「決めたこと」（読むだけの写しとして置く） */
  notes?: string
  /** 0.5.6：差し戻しの理由に使った画面の写し（path はファイルの名前。作業用のコピーの .maic-shots に、読むだけで置く） */
  shots?: PlaceFile[]
  /** 承認した計画で、この作業に許したもの（ネット・MCP） */
  access?: { network: boolean; mcp: string[]; ownMcpOff?: string[]; browser?: 'local' | 'external' }
}

/** エージェントの途中経過：いまやっていること・書き換えたファイル・セッションID */
export interface AgentProgress {
  activity?: string
  files: string[]
  sessionId?: string
}

export interface AgentCallResult {
  entry: Entry
  /** エージェントが動いたときの、途中経過のまとめと、作業の結果（始められなかったときは、無い） */
  summary?: AgentSummary
  result?: AgentRunResult
}

/**
 * 少し待てば通るかもしれない、一時的な失敗か（通信が切れた・混んでいる・提供元の障害）。
 * 残高不足や、要求の中身の間違いは、やり直しても通らないので、含めない。
 */
export function isTransientError(message: string): boolean {
  if (/insufficient_quota|credit|billing|spend limit|usage limit/i.test(message)) return false
  return /^HTTP (408|429|500|502|503|504|529)\b/.test(message) || /^network:|failed to fetch|networkerror|load failed|timed? ?out|overloaded|temporarily unavailable/i.test(message)
}

/** ストリーミングの応答が、終わりの合図なしで切れたときのエラーの、頭の文字（接続先の実装が、これで始まるエラーを投げる） */
export const STREAM_CUT = 'network: the response stream ended before it was complete'
export const isStreamCut = (message: string): boolean => message.startsWith(STREAM_CUT)

/** 使用量を足す */
export function addUsage(a: Usage | undefined, b: Usage): Usage {
  if (!a) return { ...b }
  const cacheReadTokens = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0)
  const cacheWriteTokens = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0)
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  }
}

/**
 * 使用量×単価の料金（単価が分かっているとき）。
 * 入力のうち、キャッシュから読んだ分・キャッシュに書いた分は、それぞれの単価で数える（単価が分からなければ、ふつうの入力と同じ）
 */
export function costOfUsage(usage: Usage, info: { promptPrice?: number; completionPrice?: number; cacheReadPrice?: number; cacheWritePrice?: number }): number {
  const input = info.promptPrice ?? 0
  const read = Math.min(usage.cacheReadTokens ?? 0, usage.promptTokens)
  const write = Math.min(usage.cacheWriteTokens ?? 0, usage.promptTokens - read)
  const plain = usage.promptTokens - read - write
  return plain * input + read * (info.cacheReadPrice ?? input) + write * (info.cacheWritePrice ?? input) + usage.completionTokens * (info.completionPrice ?? 0)
}

/** 画像のファイルか（拡張子で見る） */
export const isImageFile = (path: string): boolean => /\.(png|jpe?g|gif|webp)$/i.test(path)
export const imageFiles = (files: string[]): string[] => files.filter(isImageFile)
/** 0.6.9（B）：確認で、4つの向きから描いて見せる 3D モデル（glb） */
export const isModelFile = (path: string): boolean => /\.glb$/i.test(path)

/** エージェントが「ログインしていない」と言って止まったときの見分け */
/** 契約の利用枠の上限（Claude Code「You've hit your session limit · resets …」、Codex「You've hit your usage limit」など） */
const USAGE_LIMIT = /you['’]?ve hit your [a-z0-9 ]*limit|usage limit reached|you['’]?ve reached your [a-z0-9 ]*limit/i
// 0.6.52：Muse Code は「missing meta credentials: run `muse login`」と出す
const NOT_LOGGED_IN = /not logged in|please run \/login|login required|unauthorized|authentication|auth(entication)? required|no credentials|missing [a-z ]*credentials|api key/i

export interface RunResult {
  outcome: RunOutcome
  spentUsd: number
  calls: number
  errors: number
  /** 料金が分からなかった呼び出しの数（予算の判定に入っていない） */
  unpricedCalls: number
  budgetBlock?: BudgetBlock
  transcript: Entry[]
}

// 浮動小数の誤差で、ちょうど収まる呼び出しを止めないための余裕
const EPSILON = 1e-9

/** 1回の実行の共有状態。予算・中断・記録・イベント通知をここに集める。 */
export class RunContext {
  readonly transcript: Entry[]
  spentUsd: number
  calls = 0
  /** 契約で動く席（CLI の席）を呼んだ回数 */
  cliCalls = 0
  errors = 0
  unpricedCalls = 0
  /** 予算に収まらず、始めなかった最初の呼び出し */
  budgetBlock?: BudgetBlock
  /** 実行中の呼び出しのために取ってある額（最大費用の合計） */
  private reservedUsd = 0
  /** 0.6.9（A）：作業ごとの、アプリの生成の道具で作ったものの合計（Rust の記録。前の回を含む）。次の回に渡す数と額を、ここから減らす */
  private genSeen = new Map<string, { usd: number; counts: Record<string, number>; files: Record<string, number> }>()

  /** 0.6.9（A）：その回に渡す生成の許可（前の回に作ったぶんを引き、予算の残りで、さらに小さくする） */
  private scopedAccess(taskKey: string, access: TaskAccess): TaskAccess {
    if (!access.gen) return access
    const seen = this.genSeen.get(taskKey)
    const remaining = this.o.budgetUsd - this.spentUsd - this.reservedUsd
    const tools = access.gen.tools.map((t) => ({ ...t, maxCount: t.maxCount - (seen?.counts[t.kind] ?? 0) })).filter((t) => t.maxCount > 0)
    const cap = Math.max(0, Math.min(access.gen.capUsd - (seen?.usd ?? 0), remaining))
    if (tools.length === 0 || cap <= 0) {
      const { gen: _gen, ...rest } = access
      return rest
    }
    return { ...access, gen: { tools, capUsd: cap } }
  }
  /** Claude Code のセッションごとの、ここまでに数えた費用の合計（続きの呼び出しが、セッションの合計を知らせる版で、二重に数えないため） */
  private readonly agentSessionUsd = new Map<string, number>()
  /** 一度でも呼び出しを止めたら、その理由を覚えて、残りも止める */
  private halt: Halt | null = null
  private readonly now: () => number
  private readonly newId: () => string
  /** 実行を始めた時刻（契約で動く席の、時間の上限に使う） */
  private readonly startedAt: number

  private readonly o: RunContextOptions

  constructor(o: RunContextOptions) {
    this.o = o
    this.transcript = [...o.transcript]
    this.spentUsd = o.spentUsd ?? 0
    this.now = o.now ?? (() => Date.now())
    this.newId = o.newId ?? (() => crypto.randomUUID())
    this.startedAt = this.now()
    // 停止ボタン：動いているエージェントを、全部止める
    if (o.agents) o.signal?.addEventListener('abort', () => o.agents?.stop(o.runId), { once: true })
  }

  /** 決まった時間だけ待つ。停止されたら、すぐに戻る */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const signal = this.o.signal
      const done = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  /** いま動いているエージェントの数と、順番を待っている作業 */
  private agentsActive = 0
  private readonly agentQueue: (() => void)[] = []

  /** 同時に動かすエージェントの数の上限を守る：空きが出るまで待つ */
  private async agentSlot(): Promise<void> {
    const limit = Math.max(1, Math.round(this.o.agentLimits?.concurrency ?? AGENT_LIMITS.parallel.default))
    if (this.agentsActive < limit) {
      this.agentsActive++
      return
    }
    await new Promise<void>((resolve) => this.agentQueue.push(resolve))
  }

  private releaseAgentSlot(): void {
    // 待っている作業があれば、空いた枠をそのまま渡す
    const next = this.agentQueue.shift()
    if (next) next()
    else this.agentsActive--
  }

  /**
   * エージェントの席に、1つの作業をさせ、結果を記録に足す。失敗や中断も、記録として残す。
   * 停止済みか、予算を使い切っているときは、始めずに null を返す。
   * 費用を知らせるエージェントの費用は、予算に数える。知らせないエージェントの費用は「不明」のままにする。
   */
  async callAgent(step: Step, seat: Seat, work: AgentWork, onProgress?: (progress: AgentProgress) => void): Promise<AgentCallResult | null> {
    if (this.gate() !== 'ok') return null
    await this.agentSlot()
    if (this.gate() !== 'ok') {
      this.releaseAgentSlot()
      return null
    }
    const kind = agentKindOf(seat)
    const entry: Entry = {
      id: this.newId(),
      runId: this.o.runId,
      seatId: seat.id,
      speakerName: seat.name,
      kind: step.kind,
      status: 'streaming',
      content: '',
      createdAt: this.now(),
      modelId: seat.modelId,
      providerId: seat.providerId,
      stepId: step.id,
      taskId: step.taskId,
      attempt: step.attempt,
    }
    this.transcript.push(entry)
    this.o.events?.onEntryStart?.({ ...entry })
    this.calls++
    const started = this.now()
    let summary: AgentSummary | undefined
    let result: AgentRunResult | undefined
    let genReserved = 0
    try {
      if (!kind || !this.o.agents) throw new Error('agent_unavailable')
      const parser = createAgentParser(kind)
      const progress: AgentProgress = { files: [] }
      /** 0.6.52：いま、続きの断片（delta）を受けている途中か */
      let streaming = false
      const remaining = this.o.budgetUsd - this.spentUsd - this.reservedUsd
      // 0.6.9（A）：生成の道具の額は、作業のあいだ取っておく（同時に動くほかの作業が、同じ額を使わないように）
      const scoped = work.access ? this.scopedAccess(work.taskId, work.access) : undefined
      // 0.6.15：言葉で開く道具（中継）。この会話の作業場所と成果だけ（決まりは、Rust の中継と、画面の側で守る）
      const access: TaskAccess | undefined = this.o.openConv ? { ...(scoped ?? { network: false, mcp: [] }), open: true } : scoped
      genReserved = access?.gen?.capUsd ?? 0
      this.reservedUsd += genReserved
      result = await this.o.agents.run(
        {
          runId: this.o.runId,
          taskId: work.taskId,
          agent: kind,
          ...(agentModelOf(seat) ? { model: agentModelOf(seat) } : {}),
          prompt: this.o.openConv ? `${work.prompt}\n\n${this.o.openConv.note}` : work.prompt,
          ...(work.resume ? { resume: work.resume } : {}),
          dependsOn: work.dependsOn,
          ...(work.images ? { images: true } : {}),
          ...(work.files?.length ? { files: work.files } : {}),
          ...(work.notes?.trim() ? { notes: work.notes } : {}),
          ...(work.shots?.length ? { shots: work.shots } : {}),
          ...(access && (access.network || access.mcp.length > 0 || access.browser || (access.ownMcpOff?.length ?? 0) > 0 || access.gen || access.open) ? { access } : {}),
          // 0.6.13：外のサイトを使う作業は、サイトの順番待ちがあるので、上限を 60 分より短くしない
          timeLimitSec: agentLimitArg(taskTimeLimitSec(this.o.agentLimits?.timeLimitSec ?? AGENT_LIMITS.timeMin.default * 60, access?.browser)),
          // 0.6.14：無制限は 0 で渡す（Rust の側で、エージェントに回数の指定を付けない）
          maxTurns: agentLimitArg(this.o.agentLimits?.maxTurns ?? AGENT_LIMITS.turns.default),
          // 残りの予算は、自分で費用を数えられるエージェントにだけ伝える
          ...(AGENT_REPORTS_COST[kind] && remaining > 0 && Number.isFinite(remaining) ? { budgetUsd: remaining } : {}),
        },
        (line) => {
          for (const event of parser.push(line)) {
            if (event.type !== 'text') streaming = false
            if (event.type === 'text') {
              // 0.6.52：続きの断片（Muse Code・Grok Build）は、区切らずにつなぐ。初めの断片だけ、前の発言と段落を分ける
              const joined = event.delta === true && streaming
              streaming = event.delta === true
              const piece = (entry.content && !joined ? '\n\n' : '') + event.text
              entry.content += piece
              this.o.events?.onEntryDelta?.(entry.id, piece)
              continue
            }
            if (event.type === 'activity') progress.activity = event.text
            else if (!progress.files.includes(event.path)) progress.files.push(event.path)
            progress.sessionId = parser.summary().sessionId
            onProgress?.({ ...progress, files: [...progress.files] })
          }
          // 続きのための ID は、分かった時点で知らせる（最初の道具の呼び出しより前に止まっても、続きを頼めるように）
          const sessionId = parser.summary().sessionId
          if (sessionId && sessionId !== progress.sessionId) {
            progress.sessionId = sessionId
            onProgress?.({ ...progress, files: [...progress.files] })
          }
        },
      )
      summary = parser.summary()
      entry.usage = summary.usage
      // 月額の契約（ログイン）で動いたときは、API の料金はかからない。ツールが知らせる費用は目安なので、予算には数えない
      entry.costUsd = summary.subscription ? 0 : summary.costUsd
      // Claude Code（v2.1.277 から）は、続きの呼び出しの結果に、そのセッションの合計を知らせる。前に数えたぶんを引いて、差だけを数える。
      // 合計が前より小さければ、呼び出しごとの額を知らせる古い版とみなして、そのまま数える（ISSUES 83）
      if (kind === 'claude' && entry.costUsd !== undefined && !summary.subscription) {
        const before = work.resume ? this.agentSessionUsd.get(work.resume) : undefined
        const cumulative = before !== undefined && entry.costUsd >= before
        const total = cumulative ? entry.costUsd : (before ?? 0) + entry.costUsd
        if (cumulative) entry.costUsd -= before
        if (summary.sessionId) this.agentSessionUsd.set(summary.sessionId, total)
      }
      // 自前で作った画像：Antigravity CLI は、アプリの Google のキーで作るので、枚数×目安の単価を、費用に数える（推定）。
      // Codex CLI は、契約の枠の中（ドルはかからない）。枚数は、差分に入った画像のファイルで数える
      const made = kind === 'antigravity' ? (summary.images ?? 0) : kind === 'codex' ? imageFiles(result.diff.files).length : 0
      if (made > 0) {
        const price = kind === 'antigravity' ? this.o.seatTools?.(seat).imagePriceUsd : undefined
        const imageCost = price !== undefined ? made * price : undefined
        // 0.6.52：Codex CLI の画像が契約の枠の中なのは、定額と分かるときだけ（API キーでログインしていれば、料金がかかる）
        const codexPlan = kind === 'codex' && this.o.modelInfo?.(seat)?.billing === 'plan'
        entry.agentImages = { count: made, ...(imageCost !== undefined ? { costUsd: imageCost } : {}), ...(codexPlan ? { subscription: true } : {}) }
        if (imageCost !== undefined) {
          // トークンの料金が分からないエージェントでも、画像のぶんは数える（呼び出しの料金は「不明」のまま数える）
          if (entry.costUsd === undefined) this.unpricedCalls++
          entry.costUsd = (entry.costUsd ?? 0) + imageCost
          entry.costEstimated = true
        }
      }
      // 0.6.9（A）：アプリの生成の道具で作ったもの：Rust の記録（前の回を含めた合計）から、この回のぶんを数えて、費用に入れる
      const genTotals = result.access?.gen ?? []
      if (genTotals.length > 0) {
        const before = this.genSeen.get(work.taskId) ?? { usd: 0, counts: {}, files: {} }
        const usd = genTotals.reduce((sum, g) => sum + (Number.isFinite(g.costUsd) ? g.costUsd : 0), 0)
        const made = genTotals
          .map((g) => ({ kind: g.kind, count: g.count - (before.counts[g.kind] ?? 0), costUsd: 0, files: g.files.slice(before.files[g.kind] ?? 0) }))
          .filter((g) => g.count > 0 || g.files.length > 0)
        const delta = Math.max(0, usd - before.usd)
        this.genSeen.set(work.taskId, { usd, counts: Object.fromEntries(genTotals.map((g) => [g.kind, g.count])), files: Object.fromEntries(genTotals.map((g) => [g.kind, g.files.length])) })
        if (made.length > 0) entry.agentGen = made.map((g) => ({ ...g, costUsd: delta / made.length }))
        if (delta > 0) {
          if (entry.costUsd === undefined) this.unpricedCalls++
          entry.costUsd = (entry.costUsd ?? 0) + delta
          if (genTotals.some((g) => g.estimated)) entry.costEstimated = true
        }
      }
      // モデルごとのトークン数（知らせるツールだけ）。続きとして頼んだ呼び出しかどうかも、控える
      // 0.6.17：契約の利用枠の、いちばん新しい知らせ（使った量の画面に出す）
      if (summary.quota) entry.quota = { kind, ...summary.quota }
      const tokens = parser.tokens()
      if (tokens) entry.agentUsage = { ...tokens, ...(summary.sessionId ? { sessionId: summary.sessionId } : {}), ...(work.resume ? { resumed: true } : {}), ...(summary.subscription ? { subscription: true } : {}) }
      const failed = summary.ok === false || (summary.ok === undefined && result.process.exitCode !== 0)
      if (result.process.stopped || this.o.signal?.aborted) {
        entry.status = 'aborted'
      } else if (result.process.timedOut) {
        entry.status = 'error'
        entry.error = 'agent_timeout'
        this.errors++
      } else if (failed) {
        const detail = summary.error ?? result.process.stderr.trim().slice(-300)
        entry.status = 'error'
        // どのエージェントかを添える（画面が、そのエージェントのログインの手順を出すのに使う）
        entry.error = summary.limit || USAGE_LIMIT.test(detail)
          ? `agent_usage_limit[${kind}] ${summary.limit?.type ?? 'unknown'} ${summary.limit?.resetsAt ?? 0}: ${detail}`
          : NOT_LOGGED_IN.test(detail)
            ? `agent_not_logged_in[${kind}]: ${detail}`
            : `agent_failed: ${detail || `exit ${String(result.process.exitCode)}`}`
        this.errors++
      } else {
        entry.status = 'done'
        // 記録に残すのは、成果物のまとめ（要約・変わったファイル・テストの結果）。途中の発言は、ログで見られる
        entry.content = agentDeliverable(summary, result)
        entry.agent = {
          kind,
          branch: result.branch,
          files: result.diff.files,
          additions: result.diff.additions,
          deletions: result.diff.deletions,
          ...(result.test ? { testPassed: result.test.passed } : {}),
        }
      }
    } catch (err) {
      if (this.o.signal?.aborted) {
        entry.status = 'aborted'
      } else {
        entry.status = 'error'
        entry.error = err instanceof Error ? err.message : String(err)
        this.errors++
      }
    } finally {
      this.releaseAgentSlot()
      this.reservedUsd -= genReserved
    }
    if (entry.costUsd === undefined) {
      if (entry.status !== 'aborted') this.unpricedCalls++
    } else {
      this.spentUsd += entry.costUsd
      // 予算を超えたら、残りを止める。動いているほかのエージェントも、止める
      if (this.spentUsd > this.o.budgetUsd && !this.halt && !this.o.signal?.aborted) {
        this.halt = 'budget_exceeded'
        this.o.agents?.stop(this.o.runId)
      }
    }
    entry.latencyMs = this.now() - started
    this.o.events?.onEntryEnd?.({ ...entry })
    return { entry, summary, result }
  }

  get runId(): string {
    return this.o.runId
  }

  /** 仕上げの窓口（無ければ、仕上げをしない） */
  get integration(): IntegrationRunner | undefined {
    return this.o.integration
  }

  /** その作業のテストを、もう一度動かせるか（人が、書き換わった台本を確かめたあと） */
  get canRetest(): boolean {
    return !!this.o.agents?.retest
  }

  /** その作業のテストを、もう一度動かす。できなければ null */
  async retest(taskKey: string): Promise<AgentCommandResult | null> {
    return (await this.o.agents?.retest?.(this.o.runId, taskKey).catch(() => null)) ?? null
  }

  get seats(): Seat[] {
    return this.o.seats
  }

  seat(id: string): Seat | undefined {
    return this.o.seats.find((s) => s.id === id)
  }

  /** 「別の会社のレビュー」を自動で選ぶときの候補（会社ごとに1つ。好ましい順） */
  get reviewers(): ReviewerChoice[] {
    return this.o.reviewers ?? []
  }

  /** 0.6.13（C）：計画で選べる画像のモデル */
  imageChoices(): { choices: ImageChoice[]; chosen: boolean } {
    return this.o.imageChoices?.() ?? { choices: [], chosen: false }
  }

  /** 席の名刺（会社・モデル・種類・使える機能） */
  card(seat: Seat): SeatCard {
    const info = this.o.seatTools?.(seat) ?? { web: !!seat.webSearch && (this.o.canSearch?.(seat) ?? false) }
    const card = seatCard(seat, info)
    if (!this.canPlayCheck(seat)) return card
    // 軽いモデルは、画面のずれを見落とすことがある（0.5.6 の試しで、Gemini の Flash 系が2回とも見落とした。ISSUES 236）
    return { ...card, playCheck: true, ...(isLightModel(seat.modelId) ? { lightModel: true } : {}) }
  }

  /** この実行の予算の上限と、残り（実行中の呼び出しのために取ってある額も引く） */
  get budgetUsd(): number {
    return this.o.budgetUsd
  }

  budgetLeft(): number {
    return this.o.budgetUsd - this.spentUsd - this.reservedUsd
  }

  /** その席が、その画像の添付を読めるか */
  canSeeImage(seat: Seat, ref: AttachmentRef): boolean {
    return this.o.acceptsAttachment?.(seat, ref) ?? false
  }

  /** 作業の成果物の画像を、渡せる形にする（できなければ、空） */
  async taskImages(request: TaskImageRequest): Promise<TaskImage[]> {
    if (!this.o.taskImages || (!request.chat?.length && !request.agent?.files.length && !request.shots?.refs.length)) return []
    try {
      return (await this.o.taskImages(request)).slice(0, MAX_REVIEW_IMAGES)
    } catch {
      return []
    }
  }

  /** 0.6.10（A）：API キーの席の置き場に置いて、成果物の一覧を返す（使えない・失敗したら、空） */
  async seatFiles(taskId: string, files: PlaceFile[], prepared: boolean): Promise<SeatFile[]> {
    if (!this.o.seatFiles) return []
    try {
      return await this.o.seatFiles.put(taskId, files, prepared)
    } catch {
      return []
    }
  }

  /**
   * 0.6.35：作業者の会話を、アプリの中のターミナルで、人に渡す（その作業用のコピーで開いて、その会話の続きを打ち込む）。
   * 開けたら undefined、開けなければ理由を返す
   */
  async openHandover(taskKey: string, kind: AgentKind, sessionId?: string): Promise<string | undefined> {
    if (!this.o.handover) return 'agent_handover_unavailable'
    try {
      await this.o.handover(taskKey, kind, sessionId)
      return undefined
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  /** 動かして確かめるのを始める（使えない環境では、理由を返す） */
  async playCheckStart(taskKey: string): Promise<PlayCheckStart> {
    if (!this.o.playCheck) return { error: 'check_unavailable' }
    try {
      return await this.o.playCheck.start(taskKey)
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }

  async playCheckStop(id: string): Promise<void> {
    await this.o.playCheck?.stop(id).catch(() => undefined)
  }

  /**
   * その席が、動かして確かめられるか：契約で動く Claude Code・Codex（中継の MCP）か、
   * 0.5.6 から、道具の結果の画像を公式の形で渡せる API キーの席（画像を読めるモデルだけ）
   */
  canPlayCheck(seat: Seat | undefined): boolean {
    if (!seat) return false
    const cli = cliKindOf(seat)
    if (cli) return cli === 'claude' || cli === 'codex'
    if (!this.o.checkTools || !toolImageMode(seat.providerId, seat.modelId)) return false
    return this.canSeeImage(seat, { id: 'check', name: 'screenshot.png', kind: 'image', mime: 'image/png', size: 400_000 })
  }

  /** マネージャー型で、互いに関係しない作業を、同時に進める数の上限（エージェントを同時に動かす数の上限と同じ） */
  get taskLimit(): number {
    return Math.max(1, Math.round(this.o.agentLimits?.concurrency ?? AGENT_LIMITS.parallel.default))
  }

  /** 次の呼び出しを始めてよいか。停止が予算超過より優先。 */
  gate(): Gate {
    if (this.o.signal?.aborted) return 'stopped'
    if (this.halt) return this.halt
    if (this.spentUsd > this.o.budgetUsd) return (this.halt = 'budget_exceeded')
    return 'ok'
  }

  /** 停止されたら解決する（人の判断を待つあいだに、停止で抜けるため。停止の無い実行では、解決しない） */
  stopped(): Promise<void> {
    const signal = this.o.signal
    if (!signal) return new Promise(() => {})
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }

  /** 呼び出しを始められなかった理由（call が null を返したあとに使う）。 */
  haltReason(): Halt {
    const g = this.gate()
    return g === 'ok' ? 'budget_exceeded' : g
  }

  /** その席の呼び出しに付ける出力上限 */
  maxTokensFor(seat: Seat): number {
    const limit = this.o.modelInfo?.(seat)?.maxOutputTokens
    const wanted = this.o.maxTokens ?? this.o.autoMaxTokens?.(seat) ?? LIMITS.defaultMaxTokens
    return limit && limit > 0 ? Math.min(wanted, limit) : wanted
  }

  /** 出力上限を、モデルごとの目安から決めているか（設定で、数を決めていない） */
  private get autoLimit(): boolean {
    return this.o.maxTokens === undefined && !!this.o.autoMaxTokens
  }

  /**
   * その呼び出しの最大費用。入力トークンの見積もり×入力単価＋出力上限×出力単価。
   * 単価が分からなければ undefined（予算の事前判定はできない）。
   */
  maxCostOf(seat: Seat, messages: ChatMessage[], search = false, maxTokens = this.maxTokensFor(seat)): number | undefined {
    const info = this.o.modelInfo?.(seat)
    if (info?.promptPrice === undefined || info.completionPrice === undefined) return undefined
    const price = search ? this.o.searchPrice?.(seat) : undefined
    const searchCost = typeof price === 'number' ? price * (this.o.maxSearches?.(seat) ?? MAX_SEARCHES_PER_CALL) : 0
    return estimateMessagesTokens(messages) * info.promptPrice + maxTokens * info.completionPrice + searchCost
  }

  /** この呼び出しで、Web 検索を頼むか。JSON の形を指定する呼び出し（計画・確認）では、頼まない（両方を同時に受け付けない提供元があるため） */
  private searchFor(step: Step, seat: Seat): boolean {
    return !!seat.webSearch && !step.jsonSchema && (this.o.canSearch?.(seat) ?? false)
  }

  /**
   * エージェントへの指示書に書き足す、添付の中身。テキストの添付は、そのまま書き入れる。
   * 画像と PDF は、指示書には入れられないので、渡せなかったことだけを書く。
   */
  async inlineAttachments(refs: AttachmentRef[]): Promise<string> {
    let out = ''
    for (const ref of refs) {
      if (ref.kind !== 'text') {
        out += `\n\n（添付「${ref.name}」は、エージェントには渡せないため、渡していません。画像と PDF は、指示書に入れられません）`
        continue
      }
      try {
        if (!this.o.loadAttachment) throw new Error('no loader')
        out += `\n\n添付ファイル「${ref.name}」の中身：\n\`\`\`\n${await this.o.loadAttachment(ref)}\n\`\`\``
      } catch {
        out += `\n\n（添付「${ref.name}」は、読み込めなかったため、渡していません）`
      }
    }
    return out
  }

  /**
   * 添付の中身を読んで、接続先に渡せる形にする。
   * テキストのファイルは、本文に貼り付ける。画像と PDF は attachments に入れる。その席に送れないものは省き、省いたことを本文に書く。
   */
  private async withAttachments(seat: Seat, messages: ChatMessage[]): Promise<ChatMessage[]> {
    if (!messages.some((m) => m.attachmentRefs?.length)) return messages
    const out: ChatMessage[] = []
    for (const m of messages) {
      const { attachmentRefs, ...rest } = m
      if (!attachmentRefs?.length) {
        out.push(rest)
        continue
      }
      let content = rest.content
      const attachments: MessageAttachment[] = []
      for (const ref of attachmentRefs) {
        if (this.o.acceptsAttachment && !this.o.acceptsAttachment(seat, ref)) {
          content += `\n\n（添付「${ref.name}」は、この席のモデルでは受け取れないため、送っていません）`
          continue
        }
        let data: string
        try {
          if (!this.o.loadAttachment) throw new Error('no loader')
          data = await this.o.loadAttachment(ref)
        } catch {
          content += `\n\n（添付「${ref.name}」は、読み込めなかったため、送っていません）`
          continue
        }
        // 生成の道具が作ったもの（音・3D・動画）は、AI には送らない（ここに来るのは、間違いのときだけ）
        if (ref.kind === 'media') continue
        if (ref.kind === 'text') content += `\n\n添付ファイル「${ref.name}」の中身：\n\`\`\`\n${data}\n\`\`\``
        else attachments.push({ name: ref.name, kind: ref.kind, mime: ref.mime, data })
      }
      out.push({ ...rest, content, ...(attachments.length > 0 ? { attachments } : {}) })
    }
    return out
  }

  /**
   * 呼び出しを始めてよいか調べ、よければ最大費用を予約する。
   * 同時に走る呼び出しの分も予約に入っているので、合計が上限を超える組み合わせは始まらない。
   */
  private admit(seat: Seat, messages: ChatMessage[], search: boolean, share = 1): { reserved: number; maxTokens: number; capped: boolean } | null {
    if (this.gate() !== 'ok') return null
    let maxTokens = this.maxTokensFor(seat)
    let maxCost = this.maxCostOf(seat, messages, search, maxTokens) ?? 0
    const remaining = this.o.budgetUsd - this.spentUsd - this.reservedUsd
    // 同時に呼ぶ席があるときは、残りの予算を、席の数で分けた額までを、この席の分にする（先の席が、全部を取ってしまわないように）
    const mine = remaining / Math.max(1, share)
    let capped = false
    if (maxCost > mine + EPSILON && this.autoLimit) {
      // 出力上限が「自動」のとき：収まるところまで、上限を下げて呼ぶ。お金は、予算の上限で守る
      const info = this.o.modelInfo?.(seat)
      const fixed = this.maxCostOf(seat, messages, search, 0)
      if (info?.completionPrice && fixed !== undefined) {
        const affordable = Math.floor((mine - fixed + EPSILON) / info.completionPrice)
        if (affordable >= Math.min(LIMITS.minAutoTokens, maxTokens)) {
          maxTokens = Math.min(maxTokens, affordable)
          maxCost = this.maxCostOf(seat, messages, search, maxTokens) ?? 0
          capped = true
        }
      }
    }
    if (maxCost > (capped ? mine : remaining) + EPSILON) {
      this.halt = 'budget_exceeded'
      this.budgetBlock ??= { seatName: seat.name, maxCostUsd: maxCost, remainingUsd: Math.max(0, remaining) }
      return null
    }
    this.reservedUsd += maxCost
    return { reserved: maxCost, maxTokens, capped }
  }

  /**
   * 契約で動く席（CLI の席）の、回数と時間の上限。超えるなら、残りを止める（ドルの予算と同じ止め方）。
   * 始めてよければ、回数を1つ数えて true
   */
  private cliAdmit(seat: Seat): boolean {
    const limits = this.o.cliLimits
    if (seat.providerId !== 'cli' || !limits) return true
    if (this.gate() !== 'ok') return false
    const over: 'calls' | 'time' | undefined =
      this.cliCalls >= limits.maxCalls ? 'calls' : this.now() - this.startedAt > limits.maxMinutes * 60_000 ? 'time' : undefined
    if (over) {
      this.halt = 'budget_exceeded'
      this.budgetBlock ??= { seatName: seat.name, maxCostUsd: 0, remainingUsd: 0, limit: over }
      return false
    }
    this.cliCalls++
    return true
  }

  /** ステップを1つ実行する。同時なら全席が同じ時点の記録を見る。 */
  async executeStep(step: Step): Promise<Gate> {
    const seats = step.seatIds.map((id) => this.seat(id)).filter((s): s is Seat => !!s)
    if (step.order === 'concurrent') {
      const snapshot = [...this.transcript]
      // call は最初の await の前に予約まで済ませるので、ここで席の順に予算の判定が終わる。
      // 残りの予算は、まだ呼んでいない席の数で分ける（share）
      await Promise.all(seats.map((seat, i) => this.call(step, seat, this.messagesFor(step, seat, snapshot), seats.length - i)))
    } else {
      for (const seat of seats) {
        const entry = await this.call(step, seat, this.messagesFor(step, seat, this.transcript))
        if (!entry) break
      }
    }
    // 最後の呼び出しで使いすぎても、止めたものが無ければ ok（止めたときだけ halt が残る）
    return this.o.signal?.aborted ? 'stopped' : (this.halt ?? 'ok')
  }

  private messagesFor(step: Step, seat: Seat, transcript: Entry[]): ChatMessage[] {
    if (step.context.type === 'brief') return step.context.messages
    return buildMessages({
      seat,
      transcript,
      view: step.context.view,
      instruction: step.instruction,
      cue: step.cue,
    })
  }

  /**
   * 1席を1回呼び、結果を記録に足す。失敗や中断も記録として残す。
   * 停止済みか、予算に収まらないときは、呼び出しを始めずに null を返す。
   */
  async call(step: Step, seat: Seat, messages: ChatMessage[], share = 1): Promise<Entry | null> {
    if (!this.cliAdmit(seat)) return null
    const search = this.searchFor(step, seat)
    const admitted = this.admit(seat, messages, search, share)
    if (admitted === null) return null
    const { reserved, maxTokens } = admitted
    const entry: Entry = {
      id: this.newId(),
      runId: this.o.runId,
      seatId: seat.id,
      speakerName: seat.name,
      kind: step.kind,
      status: 'streaming',
      content: '',
      createdAt: this.now(),
      modelId: seat.modelId,
      providerId: seat.providerId,
      stepId: step.id,
      promptView: step.context.type === 'transcript' ? step.context.view : undefined,
      concurrent: step.order === 'concurrent' && step.seatIds.length > 1 ? true : undefined,
      round: step.round,
      taskId: step.taskId,
      attempt: step.attempt,
      // 残りの予算に合わせて、出力上限を下げた（途中で切れたときに、理由が分かるように）
      ...(admitted.capped ? { outputCap: maxTokens } : {}),
    }
    this.transcript.push(entry)
    this.o.events?.onEntryStart?.({ ...entry })
    this.calls++
    const started = this.now()
    // 途中で切れた呼び出しにも、入力の料金はかかったとみなして、その見積もりを、費用と予算に数える
    let wasted = 0
    // この発言で、ここまでに使った額（道具の行き来を含む、料金の分かった呼び出しの合計）と、道具そのものの料金
    let spentInCall = 0
    let toolCost = 0
    // 使った額を、もう予算に数えたか
    let counted = false
    // 0.5.6：API キーの席が、動かして確かめている呼び出し（終わったら、必ず閉じる）
    let checkSession: { requestId: string; host: ToolHost } | undefined
    // 0.6.9（C）：API キーのチャットの作業者が、内蔵ブラウザを使っている呼び出し（終わったら、必ず閉じる）
    let seatSession: { requestId: string; host: ToolHost } | undefined
    try {
      const provider = this.o.resolveProvider(seat.providerId)
      if (!provider) throw new Error(`provider_not_configured:${seat.providerId}`)
      // 0.5.6：API キーの席が、動かして確かめる確認：その確認だけに、ブラウザの道具（中継の決まりつき）を見せる
      if (step.playCheck && seat.providerId !== 'cli' && this.o.checkTools && this.canPlayCheck(seat)) {
        const requestId = this.newId().replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) || `c${Date.now()}`
        const defs = await this.o.checkTools.open(step.playCheck, requestId, step.checkLabel ?? 'shot')
        checkSession = { requestId, host: checkToolHost(this.o.checkTools, requestId, defs) }
      }
      // 0.6.9（C）：API キーのチャットの作業者が、ふだんの作業で内蔵ブラウザを使う（計画で許した作業・画面の写しを読めるモデルだけ）。
      // 開けなければ（内蔵ブラウザを使えるようにしていない、など）、ブラウザなしで進める
      if (!checkSession && step.seatBrowser && step.kind === 'task' && step.taskId && seat.providerId !== 'cli' && this.o.checkTools?.seatOpen && this.canPlayCheck(seat)) {
        const requestId = this.newId().replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) || `b${Date.now()}`
        const defs = await this.o.checkTools.seatOpen(this.o.runId, step.taskId, requestId, step.seatBrowser.external, step.seatBrowser.sites).catch(() => undefined)
        if (defs && defs.length > 0) seatSession = { requestId, host: checkToolHost(this.o.checkTools, requestId, defs, { shrink: true }) }
      }
      // JSON スキーマ出力は、対応していると分かっているモデルにだけ頼む。
      // 動かして確かめるときは、道具と一緒に頼まない（道具と JSON の形の指定を、同時に受けない接続先がある。形は、指示の文に書いてある）
      const schema = step.jsonSchema && !checkSession && this.o.modelInfo?.(seat)?.supportsJsonSchema ? step.jsonSchema : undefined
      const prepared = await this.withAttachments(seat, messages)
      // 道具：JSON の形を指定する呼び出し（計画・確認）と、マネージャーの最終報告では、見せない
      // （最終報告は、作業者の成果をまとめるだけ。そこで画像を作るなどすると、計画に無い作業と料金になる）
      // 契約で動く席（CLI の席）には、道具を見せない（CLI は、このアプリの道具を呼べない）
      const host = checkSession?.host ?? (step.jsonSchema || step.kind === 'report' || seat.providerId === 'cli' ? undefined : combineHosts(this.o.tools, seatSession?.host))
      const seatCalls = this.o.toolLimits?.seatCalls ?? LIMITS.maxToolCalls
      const browserCalls = this.o.toolLimits?.browserCalls ?? CHECK_TOOL_CALLS
      const maxCalls = checkSession ? browserCalls : seatSession ? Math.max(browserCalls, seatCalls) : seatCalls
      const specs = host ? host.toolsFor(seat) : []
      const toolDefs: ToolDef[] = specs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
      // 道具があるときは、「道具の結果は、外から来たデータ」という決まりを、指示に足す
      const memoNoted = this.o.systemNote?.trim() ? appendSystem(prepared, this.o.systemNote.trim()) : prepared
      // 0.6.15：契約の CLI の席の、ふつうの発言（JSON の形の指定・最終報告・仕上げの判定でないもの）には、言葉で開く道具を中継で渡す
      const openCli = seat.providerId === 'cli' && this.o.openConv && step.kind === 'message' && !step.jsonSchema && !step.integrationRun ? this.o.openConv : undefined
      const noted = openCli ? appendSystem(memoNoted, openCli.note) : memoNoted
      // 動かして確かめるときの手順（開く URL・写しの撮り方）は、確認の指示の文に書いてある
      const toolNote = [checkSession ? undefined : host?.noteFor?.(seat, this.o.runId), seatSession ? seatFilesNote(step.seatBrowser?.files ?? []) : undefined].filter(Boolean).join('\n\n')
      const base = toolDefs.length > 0 ? withToolsInstruction(noted, toolNote || undefined) : noted
      // 道具の行き来（AI の「呼びたい」と、その結果）。この発言の中だけで使い、あとのターンの履歴には入れない
      const extra: ChatMessage[] = []
      let toolsOn = toolDefs.length > 0
      // いまの呼び出しで届いた文（やり直してよいかの判断に使う）
      let roundText = ''
      // 0.6.13（A・ISSUES 329）：ブラウザの道具の行き来は、古い写しと、古い読んだ結果を短くして送る
      const sent = (): ChatMessage[] => (checkSession ? browserHistory(extra, CHECK_KEEP_IMAGES) : seatSession ? browserHistory(extra, SEAT_KEEP_IMAGES) : extra)
      const request = (jsonSchema?: JsonSchemaSpec): Promise<ChatResult> => {
        roundText = ''
        return provider.streamChat({
          model: seat.modelId,
          messages: extra.length > 0 ? [...base, ...sent()] : base,
          maxTokens,
          jsonSchema,
          ...(toolsOn ? { tools: toolDefs } : {}),
          ...(search ? { webSearch: true } : {}),
          ...(step.integrationRun ? { integrationRun: step.integrationRun } : {}),
          ...(openCli ? { openConv: openCli.convId } : {}),
          ...(step.integrationRun && step.reviewTask ? { reviewTask: step.reviewTask } : {}),
          ...(step.integrationRun && step.reviewTask && step.playCheck ? { playCheck: step.playCheck, ...(step.checkLabel ? { checkLabel: step.checkLabel } : {}) } : {}),
          signal: this.o.signal,
          onDelta: (t) => {
            roundText += t
            entry.content += t
            this.o.events?.onEntryDelta?.(entry.id, t)
          },
        })
      }
      // 通信の一時的な失敗は、回数の上限つきで、間を空けてやり直す（返事が1文字も届いていないときだけ）。
      // 回数は、この呼び出しの全体で数える（JSON スキーマなしでの出し直しをはさんでも、増えない）
      const delays = this.o.retryDelaysMs ?? LIMITS.retryDelaysMs
      const priced = this.o.modelInfo?.(seat)
      const cutCost = priced?.promptPrice !== undefined ? estimateMessagesTokens(messages) * priced.promptPrice : 0
      let retried = 0
      const attempt = async (jsonSchema?: JsonSchemaSpec): Promise<ChatResult> => {
        for (;;) {
          try {
            return await request(jsonSchema)
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            if (isStreamCut(message)) wasted += cutCost
            if (retried >= delays.length || this.o.signal?.aborted || roundText !== '' || !isTransientError(message)) throw err
            retried++
            entry.retries = retried
            // なぜやり直したかを、残す（エラーの文面だけ。会話の中身は入らない）
            entry.retryNotes = [...(entry.retryNotes ?? []), message.slice(0, 300)]
            await this.pause(delays[retried - 1])
            if (this.o.signal?.aborted) throw err
          }
        }
      }
      let result: ChatResult
      try {
        result = await attempt(schema)
      } catch (err) {
        // スキーマ指定つきで断られたら、指定なし（指示文だけ）で1回やり直す。
        // 対応していないモデルでも、従来の「読めなければ出し直す」方式で先へ進めるため
        const message = err instanceof Error ? err.message : String(err)
        if (!schema || this.o.signal?.aborted || roundText !== '' || isTransientError(message)) throw err
        result = await attempt(undefined)
      }
      // 使用量と料金は、行き来した全部の呼び出しのぶんを足す
      const info = this.o.modelInfo?.(seat)
      let usage: Usage | undefined
      let unpriced = false
      let estimated = false
      let searches: number | undefined
      const sources: Source[] = []
      const queries: string[] = []
      const absorb = (r: ChatResult): void => {
        // 流れてこなかった文（断片を出さない接続先）は、ここで足す
        if (roundText === '' && r.text) {
          entry.content += r.text
          this.o.events?.onEntryDelta?.(entry.id, r.text)
        }
        // 出典のリンクを差し込んだ本文があれば、この回の本文を、それに置き換える
        const round = roundText || r.text
        if (r.citedText && round && entry.content.endsWith(round) && r.citedText !== round) {
          entry.content = entry.content.slice(0, entry.content.length - round.length) + r.citedText
          this.o.events?.onEntryUpdate?.({ ...entry, tools: entry.tools?.map((x) => ({ ...x })) })
        }
        if (r.usage) usage = addUsage(usage, r.usage)
        let cost = r.costUsd
        // 提供元が料金を返さないときは、応答のトークン数×単価で推定する（単価が分からなければ不明のまま）
        if (cost === undefined && r.usage && info?.promptPrice !== undefined && info.completionPrice !== undefined) {
          cost = costOfUsage(r.usage, info)
          estimated = true
        }
        if (cost === undefined) unpriced = true
        else spentInCall += cost
        for (const s of r.sources ?? []) if (!sources.some((x) => x.url === s.url)) sources.push(s)
        for (const q of r.searchQueries ?? []) if (!queries.includes(q)) queries.push(q)
        if (r.searchSuggestions) entry.searchSuggestions = r.searchSuggestions
        if (r.searchNotKept) entry.searchNotKept = true
        if (r.subscription) entry.subscription = true
        if (r.shots?.length) entry.shots = [...(entry.shots ?? []), ...r.shots]
        if (r.limitWarning) entry.limitWarning = r.limitWarning
        if (r.quota) entry.quota = r.quota
        if (r.searchCount !== undefined) searches = (searches ?? 0) + r.searchCount
      }
      absorb(result)

      // ---- 道具の行き来：AI が道具を呼びたいと言うあいだ、動かして、結果を付けて、もう一度呼ぶ ----
      let toolCalls = 0
      let toolDone = 0
      let emptyNudged = false
      // 0.6.18：「止めた」などの言い分を、本当の様子で確かめたか（同じ返事の中で1回だけ）
      let claimChecked = false
      const publish = (): void => this.o.events?.onEntryUpdate?.({ ...entry, tools: entry.tools?.map((r) => ({ ...r })) })
      for (;;) {
        while (host && result.toolCalls?.length) {
          if (this.o.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
          const outcomes: ToolOutcome[] = []
          for (const call of result.toolCalls) {
            // 0.6.52：止めたら、次の道具を始めない（止めたあとに承認を待ち始めると、待ちが終わらないため。ここまでの道具の料金は数える）
            if (this.o.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
            const spec = specs.find((s) => s.name === call.name)
            if (!spec || toolCalls >= maxCalls) {
              outcomes.push({ callId: call.id, name: call.name, content: toolResultFrame(call.name, spec ? TOOL_LIMIT_NOTE : TOOL_UNKNOWN_NOTE), isError: true })
              continue
            }
            toolCalls++
            const record: ToolRecord = { id: call.id || this.newId(), name: call.name, title: spec.title, group: spec.group, input: shortInput(call.input), status: 'running' }
            entry.tools = [...(entry.tools ?? []), record]
            publish()
            let run: ToolRun
            try {
              run = await host.run(seat, call, {
                runId: this.o.runId,
                entryId: entry.id,
                ...(step.taskId ? { taskId: step.taskId } : {}),
                signal: this.o.signal,
                // 0.6.52：この返事で、ここまでに使ったぶん（道具を含む）と、ほかの席の取り置きを引いた残り
                budgetLeft: this.o.budgetUsd - this.spentUsd - (this.reservedUsd - reserved) - spentInCall - toolCost - wasted,
                awaiting: () => {
                  record.status = 'awaiting'
                  publish()
                },
                resumed: () => {
                  record.status = 'running'
                  publish()
                },
              })
            } catch (err) {
              if (this.o.signal?.aborted) {
                record.status = 'error'
                throw err
              }
              run = { content: `道具を動かせませんでした：${err instanceof Error ? err.message : String(err)}`, isError: true }
            }
            // 0.6.10（A）：内蔵ブラウザを使っている席が、画像の道具で作った画像は、その作業の置き場にも置く（すぐ上げられるように）
            if (seatSession && step.taskId && run.ref?.kind === 'image' && !run.isError && this.o.seatFiles) {
              const at = await this.o.seatFiles.image(step.taskId, run.ref.id).catch(() => undefined)
              if (at) run = { ...run, content: `${run.content}\n\n${SEAT_IMAGE_NOTE(at)}` }
            }
            record.status = run.denied ? 'denied' : run.isError ? 'error' : 'done'
            record.summary = (run.summary ?? run.content).slice(0, 300)
            if (run.ref) record.ref = run.ref
            if (run.costUsd) {
              record.costUsd = run.costUsd
              toolCost += run.costUsd
            }
            if (record.status === 'done') toolDone++
            publish()
            outcomes.push({
              callId: call.id,
              name: call.name,
              content: toolResultFrame(call.name, clipToolResult(run.content)),
              ...(run.isError || run.denied ? { isError: true } : {}),
              ...(run.images?.length ? { images: run.images } : {}),
            })
          }
          extra.push({ role: 'assistant', content: result.text, toolCalls: result.toolCalls, providerData: result.providerData }, { role: 'tool', content: '', toolResults: outcomes })
          // 上限に達したら、次は、道具を見せずに、まとめを書かせる
          if (toolCalls >= maxCalls) toolsOn = false
          // 次の呼び出しの前に、予算の判定（この発言で、ここまでに使ったぶんも、引く）
          const next = this.maxCostOf(seat, [...base, ...sent()], search) ?? 0
          const remaining = this.o.budgetUsd - this.spentUsd - (this.reservedUsd - reserved) - spentInCall - toolCost - wasted
          if (next > remaining + EPSILON) {
            this.halt = 'budget_exceeded'
            this.budgetBlock ??= { seatName: seat.name, maxCostUsd: next, remainingUsd: Math.max(0, remaining) }
            break
          }
          // 道具の前に書いた文と、あとに書く文のあいだを、空ける
          if (entry.content.trim() !== '' && !entry.content.endsWith('\n\n')) {
            const gap = entry.content.endsWith('\n') ? '\n' : '\n\n'
            entry.content += gap
            this.o.events?.onEntryDelta?.(entry.id, gap)
          }
          result = await attempt(undefined)
          absorb(result)
          // 道具のあとに、中身の無い答えが返った（0.5.6 の試しで、Gemini が2回に1回）：同じ流れの中で、1回だけ、結果を書くよう頼み直す。
          // それでも空なら、いままでどおり（読めない答えの扱い）。頼み直した回数は、記録に残す
          // 0.6.52：頼み直しも、1回の呼び出し。予算に収まらなければ、頼み直さない
          const nudgeCost = this.maxCostOf(seat, [...base, ...sent()], search) ?? 0
          const nudgeRoom = this.o.budgetUsd - this.spentUsd - (this.reservedUsd - reserved) - spentInCall - toolCost - wasted
          if (!result.toolCalls?.length && !result.text.trim() && !result.truncated && !emptyNudged && !this.halt && nudgeCost <= nudgeRoom + EPSILON) {
            emptyNudged = true
            entry.emptyNudges = (entry.emptyNudges ?? 0) + 1
            extra.push({ role: 'user', content: TOOL_EMPTY_CUE })
            result = await attempt(undefined)
            absorb(result)
          }
        }
        // 0.6.18（ISSUES 348）：書き終えた返事の言い分（止めた・開いた・戻した）を、アプリが本当の様子で確かめる。
        // 食い違えば、AI に返して、1回だけ続けさせる（道具を見せている席だけ。止める・開くの道具を呼べるように）
        if (!claimChecked && toolsOn && host?.verify && !this.halt && !this.o.signal?.aborted && !result.truncated) {
          claimChecked = true
          const cue = await host.verify(seat, entry.id).catch(() => undefined)
          // 0.6.52：続けさせるのも、1回の呼び出し。予算に収まらなければ、続けさせない
          const claimCost = cue ? (this.maxCostOf(seat, [...base, ...sent()], search) ?? 0) : 0
          const claimRoom = this.o.budgetUsd - this.spentUsd - (this.reservedUsd - reserved) - spentInCall - toolCost - wasted
          if (cue && claimCost <= claimRoom + EPSILON) {
            entry.claimNudges = (entry.claimNudges ?? 0) + 1
            extra.push({ role: 'assistant', content: result.text, providerData: result.providerData }, { role: 'user', content: cue })
            if (entry.content.trim() !== '' && !entry.content.endsWith('\n\n')) {
              const gap = entry.content.endsWith('\n') ? '\n' : '\n\n'
              entry.content += gap
              this.o.events?.onEntryDelta?.(entry.id, gap)
            }
            result = await attempt(undefined)
            absorb(result)
            continue
          }
        }
        break
      }

      entry.usage = usage
      entry.costUsd = unpriced ? undefined : spentInCall
      if (estimated && !unpriced) entry.costEstimated = true
      if (wasted > 0) {
        entry.wastedCostUsd = wasted
        if (entry.costUsd !== undefined) {
          entry.costUsd += wasted
          entry.costEstimated = true
        }
      }
      entry.truncated = result.truncated || undefined
      if (sources.length > 0) entry.sources = sources.slice(0, 20)
      if (queries.length > 0) entry.searchQueries = queries.slice(0, 10)
      // 検索の料金：回数×単価。応答の料金に含まれている接続先では、足さない。回数か単価が分からなければ「不明」
      let searchCost = 0
      if (search && (searches || sources.length > 0)) {
        const price = this.o.searchPrice?.(seat)
        entry.searchCount = searches
        if (price !== 'included') {
          if (typeof price === 'number' && searches !== undefined) {
            searchCost = price * searches
            entry.searchCostUsd = searchCost
          } else {
            entry.searchUnpriced = true
          }
        }
      }
      if (entry.content.trim() === '' && toolDone === 0) {
        // 返事が空。成功にはしない（料金は、かかったぶんを数える）。やり直しても同じことが多いので、自動では、やり直さない
        // - 出力の上限で止まった：考えるタイプのモデルが、上限を、考える分で使い切った。上限を上げてもらう
        // - それ以外：モデルが、何も書かなかった
        // （道具を使って、何かを作っただけで、文を書かなかったときは、失敗にしない）
        const used = result.usage?.completionTokens ?? '?'
        entry.status = 'error'
        entry.error = result.truncated
          ? `output_limit: no answer within the output limit (max ${maxTokens}, used ${used}${result.reasoningTokens !== undefined ? `, reasoning ${result.reasoningTokens}` : ''})`
          : `empty_reply: the model returned no text (output tokens ${used}${result.reasoningTokens !== undefined ? `, reasoning ${result.reasoningTokens}` : ''})`
        entry.truncated = undefined
        this.errors++
      } else {
        entry.status = 'done'
      }
      if (entry.costUsd === undefined) {
        if (entry.status === 'done') this.unpricedCalls++
        // トークンの料金が分からなくても、分かるぶん（検索・道具・料金の分かった呼び出し）は、予算に数える
        this.spentUsd += searchCost + wasted + toolCost + spentInCall
      } else {
        entry.costUsd += searchCost + toolCost
        this.spentUsd += entry.costUsd
      }
      counted = true
    } catch (err) {
      if (this.o.signal?.aborted) {
        entry.status = 'aborted'
      } else {
        entry.status = 'error'
        entry.error = err instanceof Error ? err.message : String(err)
        this.errors++
      }
      if (wasted > 0) entry.wastedCostUsd = wasted
      // 失敗や中断で終わっても、ここまでにかかったぶん（途中で切れた呼び出しの見積もり、道具の行き来、道具の料金）は、費用と予算に数える
      const paid = counted ? 0 : wasted + spentInCall + toolCost
      if (paid > 0) {
        entry.costUsd = paid
        entry.costEstimated = true
        this.spentUsd += paid
      }
    } finally {
      // 予約を外す（実際にかかった額は spentUsd に入っている）
      this.reservedUsd -= reserved
    }
    // 動かして確かめた呼び出しを閉じて、保存した画面の写しを、発言に添える（カードに出し、差し戻しで作業者に渡す）
    if (checkSession && this.o.checkTools) {
      const end = await this.o.checkTools.close(checkSession.requestId).catch(() => undefined)
      if (end?.shots.length) entry.shots = [...(entry.shots ?? []), ...end.shots]
    }
    if (seatSession && this.o.checkTools) {
      const end = await this.o.checkTools.close(seatSession.requestId).catch(() => undefined)
      if (end?.shots.length) entry.shots = [...(entry.shots ?? []), ...end.shots]
    }
    entry.latencyMs = this.now() - started
    // 0.6.1（ISSUES 240）：最終報告から、「ファイルを読む権限が無かった」の類いの文を外す（報告の席は、作業フォルダを見ない）
    if (step.kind === 'report' && entry.status === 'done') entry.content = dropAccessDenials(entry.content)
    this.o.events?.onEntryEnd?.({ ...entry })
    return entry
  }

  result(outcome: RunOutcome): RunResult {
    return {
      outcome,
      spentUsd: this.spentUsd,
      calls: this.calls,
      errors: this.errors,
      unpricedCalls: this.unpricedCalls,
      budgetBlock: this.budgetBlock,
      transcript: this.transcript,
    }
  }
}

/** 決まったステップの並びを順に実行する。停止か予算超過で残りを止める。 */
export async function runStepsIn(ctx: RunContext, steps: Step[]): Promise<RunOutcome> {
  for (let i = 0; i < steps.length; i++) {
    const before = ctx.gate()
    if (before !== 'ok') return before
    const after = await ctx.executeStep(steps[i])
    if (after !== 'ok') return after
  }
  if (ctx.calls > 0 && ctx.errors === ctx.calls) return 'failed'
  return 'completed'
}

export async function runSteps(steps: Step[], options: RunContextOptions): Promise<RunResult> {
  const ctx = new RunContext(options)
  return ctx.result(await runStepsIn(ctx, steps))
}
