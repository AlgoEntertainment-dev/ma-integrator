import type { CustomProviderDef } from '../providers/custom'
import type { RewindItem } from './platform'
import type { PlayState } from './play'
import type {
  AttachmentRef,
  BudgetBlock,
  CallEstimate,
  Entry,
  Finishing,
  WorkNote,
  NoteDelta,
  ModeConfig,
  ModelInfo,
  Plan,
  PlanError,
  ResolvedMode,
  RunStatus,
  Seat,
  TaskState,
  IntegrationStatus,
  LargeFile,
} from '../engine'
import { AGENT_LIMITS, CLI_LIMITS, clampRejects, LIMITS, TOOL_LIMITS, UNLIMITED } from '../engine'
import { type ConvLimits, limitOrUnlimited } from './limits'
import type { UsedMemory } from '../memory/memory'
import type { Doc } from '../docs/docs'
import type { ImageQuality, ImageSize } from '../catalog/types'
import type { GeneratedImage } from './images'
import type { Schedule } from './schedule'
import type { Watch } from './watch'

/** エージェントの成果の扱い（マネージャー型で、エージェントが作業した実行にだけ付く） */
/** 0.6.0（D）：その実行の PR（GitHub の MCP のサーバーで作って、見張る） */
export interface PullRequest {
  serverId: string
  owner: string
  repo: string
  /** 送り先のブランチ・向かう先 */
  branch: string
  base: string
  /** 最後に送ったコミット */
  head: string
  number?: number
  url?: string
  /** 送った回数 */
  pushes: number
  ci: 'pending' | 'success' | 'failure' | 'unknown'
  checks: { name: string; state: string; description?: string; url?: string }[]
  comments: { id: string; path?: string; line?: number; body: string; user?: string }[]
  /** 直してもらうときに渡した、コメントの id */
  asked?: string[]
  /** 直してもらった（まだ送り直していない） */
  fixing?: boolean
  /**
   * 0.6.42：CI が失敗したら、自動で、この席に直してもらう（max 回まで。used は、もう頼んだ回数）。
   * 渡すのは CI の失敗だけ（レビューのコメントは、人が選んで渡す）。送り直す（push）のは、今までどおり人
   */
  autoFix?: { seatId: string; max: number; used: number }
  checkedAt?: number
  /** PR が閉じた・マージされた */
  state?: 'open' | 'closed' | 'merged'
  error?: string
  busy?: boolean
}

export interface Integration {
  status: IntegrationStatus
  /** 取り込めなかった理由：作業中の変更が残っている／ぶつかった／そのほかの失敗 */
  problem?: { reason: 'dirty' | 'conflict' | 'error'; files: string[]; taskId?: string; detail?: string }
  /** 残したブランチ */
  branches?: string[]
  /** 0.6.4（A）：大きいので git に入れず、作業場所へファイルとして写したもの */
  large?: LargeFile[]
  /** 0.6.13：合格したので、アプリが自動で取り込んだ（before から after までが、取り込みのコミット。「取り消す」で戻す範囲） */
  auto?: { before: string; after: string; at: number }
  /** 0.6.13：自動では取り込まなかった理由（人に任せた） */
  autoStop?: AutoStop[]
  /** 0.6.13：自動で取り込んだものを、取り消した（取り消しのコミット） */
  reverted?: { at: number; commit?: string }
  /** 0.6.13：取り消せなかった理由 */
  undoProblem?: { reason: 'dirty' | 'conflict' | 'missing' | 'error'; files: string[]; detail?: string }
  /** 0.6.13：自動の結果の知らせを、人が閉じた */
  noticed?: boolean
}

/**
 * 0.6.13：自動で取り込まなかった理由。tasks は、その理由に当たる作業（あれば）。files は、ファイル（あれば）
 * - not_completed：実行が、最後まで終わっていない（止めた・失敗した・予算に達した）
 * - not_passed：合格していない作業がある（中止・差し戻しの上限で採用・確認できないまま採用・満たしていない条件）
 * - not_checked：マネージャーの確認をしていない作業がある（並列）
 * - human_check：人が確かめる条件がある
 * - test：テストが通っていない
 * - cross_review：別の会社のレビューが、できなかった
 * - play_check：動かして確かめるが、できなかった・通らなかった
 * - finishing：仕上げ（全部を合わせた結果の確認）が、通っていない
 * - held_messages：作業者に、まだ渡していない話しかけがある
 * - config_files：作業者が、設定のファイルを変えた
 * - large_files：大きいファイルを、git に入れなかった
 * - dirty：作業場所に、コミットしていない変更がある
 * - conflict：ぶつかった
 * - error：取り込めなかった（そのほかの失敗）
 */
export type AutoStopCode =
  | 'not_completed'
  | 'not_passed'
  | 'not_checked'
  | 'human_check'
  | 'test'
  | 'cross_review'
  | 'play_check'
  | 'finishing'
  | 'held_messages'
  | 'config_files'
  | 'large_files'
  | 'dirty'
  | 'conflict'
  | 'error'

export interface AutoStop {
  code: AutoStopCode
  tasks?: string[]
  files?: string[]
}

/** 実行（ユーザーの1回の送信で起きる一連のAI呼び出し）の記録 */
/** 0.6.14：止めずに、人に知らせたこと。noticed は、人が画面の知らせを閉じた */
export interface RunWatch {
  kind: 'repeat_fail' | 'cost'
  /** repeat_fail：その作業と、同じ条件で続けて不合格になった回数 */
  taskId?: string
  count?: number
  /** cost：超えた額（米ドル） */
  usd?: number
  at: number
  noticed?: boolean
}

export interface RunRecord {
  id: string
  mode: ResolvedMode
  status: RunStatus
  startedAt: number
  plannedCalls: CallEstimate
  error?: string
  /** 予算に収まらず、始めなかった呼び出し */
  budgetBlock?: BudgetBlock
  /** その予算が、チームの予算（team）か、メンバーごとの上限（member）だったとき */
  budgetScope?: 'member' | 'team'
  /** だれが始めた実行か（チームで動かすエンジンでだけ入る。予算の計算に使う） */
  by?: Actor
  /** マネージャー型：計画（承認待ちの間はユーザーが編集できる） */
  plan?: Plan
  /** 計画の版。計画が変わるたびに増える（2つの画面から同時に編集したときに、古い版をもとにした編集を、見分けるため） */
  planRev?: number
  /** マネージャー型：計画を読めなかった理由 */
  planError?: PlanError
  /** マネージャー型：作業ボード */
  board?: TaskState[]
  /**
   * ユーザーの新しい発言から始まった実行ではないときの、きっかけ。
   * summarize＝並列の回答を「まとめる」／redo＝返事1つのやり直し。前の実行の続きとして扱う
   */
  origin?: 'summarize' | 'redo'
  /** エージェントが作業した実行の、成果の扱い（取り込む・ブランチのまま残す・捨てる） */
  integration?: Integration
  /** 0.6.14：止めずに、人に知らせたこと（同じ条件で不合格が続いた・予算が無制限で費用が大きく増えた） */
  watch?: RunWatch[]
  /** 0.6.0：前の実行（この id）を取り込まずに続けた実行。計画の席に「ファイルは取り込む前の状態」と伝える */
  unintegratedPrev?: string
  /** 0.6.0（D）：PR にした */
  pr?: PullRequest
  /** 「効果を測る」の一部のとき：どの「効果を測る」の、どちらか（A＝エージェント1つだけ／B＝マネージャー＋エージェント＋レビュー） */
  compare?: { id: string; arm: 'A' | 'B' }
  /**
   * 比較検証（ベンチマーク）の実行のとき：計画の作り方（fixed＝決まった1つの作業／manager＝マネージャーの計画）と、
   * エージェントだけで実行するか（solo）。base は、始めたときの、作業場所のコミット（どの組み合わせも、ここから始める）
   */
  bench?: { plan: 'fixed' | 'manager'; solo: boolean; base?: string }
  /** 終わった時刻 */
  endedAt?: number
  /** ユーザーの操作（計画の承認など）を待っていた時間の合計（ミリ秒）と、いま待ち始めた時刻 */
  waitedMs?: number
  waitingSince?: number
  /** マネージャー型：仕上げ（全部の作業を合わせた結果の確認）。あれば、取り込むのは、合わせた結果（maic/<実行>/integ） */
  finishing?: Finishing
  /** 0.5.6：この実行で、作業ノートをもう書き直したか（続きから動かしたときに、2回書かないため。ISSUES 229） */
  noteWritten?: boolean
  /** 0.6.1（ISSUES 241）：この実行で、マネージャーがノートに足した行・消した行（捨てたら、元に戻す） */
  noteDelta?: NoteDelta
  /** 0.6.1：この実行を始めたときの、人の行（捨てたとき、そのあとに人が書いた行に印を付ける） */
  noteHumanStart?: string[]
  /** マネージャー型：計画に名前を書いてよい、前の実行の成果物（作業ノートの成果物の一覧から） */
  previous?: string[]
  /** 新しい「並列」の実行（人が作業を分けた。マネージャーの確認・レビュー・最終報告をしない） */
  direct?: boolean
  /**
   * 0.6.64：予約の回で、計画を自動で承認する（予約の「計画を自動で承認する」がオン）。承認したら autoApproved（人の承認の数には入れない）。
   * 0.6.65：autoApprove が無くて autoApproved なら、小さな計画の自動の承認（設定）
   */
  autoApprove?: boolean
  autoApproved?: boolean
  /** 0.6.65：決まった時間の実行（人が見ていない）。報告の前に、終わっていないものを確かめさせ、失敗で止まった作業をもう一度やる */
  scheduled?: boolean
  /** 0.6.65：「いま伝える」で、前の返事を止めて送った回（前の依頼の残りも続けるよう、どの席にも頼む） */
  steered?: boolean
  /** 0.6.65：自動で動いた回のきっかけ（無ければ、決まった時間）。event＝出来事で動かす */
  trigger?: 'event'
  /** 0.6.65：「留守のあいだに」のまとめで、見たことにした */
  awaySeen?: boolean
  /** 0.6.0（A）：席のタブから、その席だけに頼んだ小さな実行（席の id。計画の承認は無い。確認は、いつもどおり） */
  seatRun?: string
  /** 0.6.0（A）：全体のタブでの話から、マネージャーが出した、まだ始まっていない作業の書き直し（人の承認待ち） */
  amendAsk?: { id: string; tasks: { id: string; instruction?: string; doneCriteria?: string }[] }
  /**
   * 人の手間（「効果を測る」で並べる）：approvals＝人の判断で先へ進めた回数（計画の承認・確認不能や止めて見るところでの判断・中断からの再開）／
   * conflicts＝取り込みで、ぶつかって止まり、人が直すことになった回数／retries＝人が頼んだやり直し（計画の作り直し・確認不能のやり直し・続きから）。
   * 人の差し戻しの数は、作業ボード（humanRejects）にある。待った時間は、waitedMs
   */
  effort?: { approvals?: number; conflicts?: number; retries?: number }
  /** チャットの「開いて」で動かしたものの様子（作業用のコピーの名前か、全部を合わせた integ → 様子） */
  play?: Record<string, PlayState>
}

/** 「効果を測る」：同じ依頼を、A と B の2通りで実行した記録 */
export interface Comparison {
  id: string
  request: string
  /** A の実行と、B の実行（B は、A が終わってから始まる） */
  a: string
  b?: string
  /** 始めたときの、作業場所のコミット。A も B も、ここから作業を始める（あいだに作業場所が進んでも、同じところから比べるため） */
  base?: string
}

/** 承認待ちの道具：どの席が、どの道具を、どんな引数で使おうとしているか */
export interface ToolApproval {
  id: string
  runId: string
  entryId: string
  seatName: string
  /** 道具の名前（AI に見せている名前）と、画面に出す名前、組 */
  tool: string
  title: string
  group: string
  /** 引数（人が読める形。長ければ、頭だけ） */
  input: string
  /** かかる料金（分かるとき。画像の生成など） */
  priceUsd?: number
  /** 「いつも許す」を選べる（読むだけの道具） */
  canAlways?: boolean
  createdAt: number
}

/** 0.6.36：作業中に書いて、あとで送る依頼 */
export interface QueuedMessage {
  id: string
  text: string
  at: number
  /** 「いま伝える」：いまの返事を止めて、止まったらすぐ送る */
  now?: boolean
}

export interface Conversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  seats: Seat[]
  /** 進め方を「1対1」にしたときに、しまっておく席（2つ目からの席）。ほかの進め方に戻すと、seats に戻る。実行には使わない */
  bench?: Seat[]
  mode: ModeConfig
  /** 1回の実行の予算上限（米ドル） */
  budgetUsd: number
  entries: Entry[]
  runs: RunRecord[]
  /**
   * 作業場所（フォルダ）。選ぶのは PC の画面だけ。git は、エージェントに使えるか（git のリポジトリの中か）。
   * consent は、隔離できないエージェントを、この作業場所で動かすことに同意したエージェントの種類
   */
  workspace?: { path: string; git: boolean; consent?: string[]; wsl?: string; play?: boolean; netPolicy?: 'plan' | 'always' | 'never'; secrets?: string[]; projectConfig?: false }
  /** 「効果を測る」の記録 */
  comparisons?: Comparison[]
  /** 人の承認を待っている道具（承認か、断るまで、その席の発言は、止まって待つ） */
  approvals?: ToolApproval[]
  /**
   * この会話に添えている記憶（最初の送信のときに選んで、そのあとは変えない。AI への指示の頭が、変わらないように）。
   * 画面で、どの記憶を使ったかを見られる
   */
  memory?: UsedMemory[]
  /** この会話では、記憶を使わない（添えない。覚える道具も、見せない） */
  memoryOff?: boolean
  /** 0.6.15：言葉で開いた、作業場所そのもの（取り込んだあと）の様子 */
  wsPlay?: PlayState
  /** 0.5.6：この会話では「動かして確かめる」をしない（急ぐとき。既定はする。切ったときは、作業のカードに理由が出る） */
  playCheckOff?: boolean
  /** 0.6.13：この会話で、合格したら自動で取り込むか（書いていなければ、設定のとおり） */
  autoIntegrate?: boolean
  /** 0.6.14：この会話だけの、時間と道具の回数の上限（書いていない項目は、設定の値。-1 は無制限） */
  limits?: ConvLimits
  /**
   * 0.6.0（ISSUES 239）：取り込んでいない前の実行があるときに、次の依頼を送ろうとした。
   * 「前の実行を取り込みますか？」の答えを待つあいだ、送る中身を控える（答えたら消す）
   */
  askIntegrate?: { runId: string; text: string; attachments?: AttachmentRef[] }
  /**
   * 0.6.36：作業中に書いて「終わったら送る」にした依頼（古い順）。いまの実行が終わったら、前から1つずつ送る。
   * now は「いま伝える」で、いまの返事を止めてから送るもの（先頭に入る）
   */
  queued?: QueuedMessage[]
  /** この会話で作った、文書と表（AI も、人も、直せる。前の版も、入っている） */
  docs?: Doc[]
  /** この会話で作った画像の記録（画像そのものは、PC の中。ここには、小さい写しだけ） */
  images?: GeneratedImage[]
  /** 作業ノート（マネージャー型。決めたこと・進み具合・成果物の一覧。人も直せる。人の直しが勝つ） */
  note?: WorkNote
  /** 0.6.17：巻き戻しの記録（古い順） */
  rewinds?: Rewind[]
  /** 0.6.17：画面のボタンで巻き戻せなかった理由（次に戻せたら消す） */
  rewindError?: { reason: string; at: number }
  /** 0.6.24：決まった時間に動かす。0.8.46 から、会話ごとにいくつも（0.8.45 までの schedule は、読み込むときに、ここへ移す） */
  schedules?: Schedule[]
  /** 0.6.65：出来事で動かす（決まった送り主のメール・新しい Issue・CI の失敗） */
  watch?: Watch
  /**
   * 0.6.42：一覧での置き場所。later＝後回し／done＝片づけた（無ければ、ふだんの一覧）。
   * auto は、アプリが片づけた訳（PR がマージされた・閉じられた）。その会話で送ると、ふだんの一覧に戻る
   */
  shelf?: { kind: 'later' | 'done'; at: number; auto?: 'merged' | 'closed' }
}

/** 0.6.17：巻き戻し（その発言のあとを畳み、作業用のコピーのファイルを、その時点に戻した） */
export interface Rewind {
  id: string
  /** この発言のあとを畳んだ */
  entryId: string
  /** ファイルを戻した時点（ミリ秒） */
  at: number
  createdAt: number
  /** 畳んだ発言の数 */
  folded: number
  /** ファイルを戻した作業（undo＝戻す前の控え） */
  items: RewindItem[]
  /** 巻き戻しで外した、CLI の会話の続きの番号（戻すのをやめたら、戻す） */
  sessions: { runId: string; taskId: string; sessionId: string }[]
  /** 取り込んだので、ファイルを戻さなかった実行 */
  integrated?: string[]
  /** 戻すのをやめた */
  undone?: boolean
}

/** 設定。APIキーはここには無い（OS の安全な保存領域にあり、Rust 側だけが読む）。 */
export interface Settings {
  /** 新しい会話の予算（米ドル）。-1 は無制限（0.6.14） */
  defaultBudgetUsd: number
  /** 0.6.14：新しい会話の、差し戻しの上限（タスクごと）。-1 は無制限（合格するまで） */
  defaultMaxRejects: number
  /** 0.6.14：道具の回数の上限（1回の発言の中）。チャットの席の道具・内蔵ブラウザの道具。-1 は無制限 */
  seatToolCalls: number
  browserToolCalls: number
  /** すべての呼び出しに付ける出力上限（max_tokens）。0 は「自動」（モデルごとの目安を使う。カタログから） */
  maxOutputTokens: number
  /** 出力上限の設定の版（2＝「自動」ができてからの設定。前の版の既定の 4096 を、1回だけ「自動」に読み替えるための印） */
  outputLimitRev?: number
  /** 最後に選んだ接続先とモデル（新しい席の初期値にする） */
  lastSeat?: { providerId: string; modelId: string }
  /** モデル一覧と設定ファイルを取り直す間隔（時間） */
  refreshHours: number
  /** お気に入りのモデル（「接続先ID:モデルID」の形） */
  favorites: string[]
  /** 新しい席に、最初から付ける道具の組（書いていなければ、文書と表・記憶・画像） */
  defaultTools?: string[]
  /** 承認なしで動かしてよい、と人が決めた道具（「組/道具の名前」。読むだけの道具にだけ、効く） */
  toolAlways?: string[]
  /** 0.6.0（B）：アプリの内蔵ブラウザを、エージェントの作業者に使わせられる（Rust の設定の写し。既定は、使わない） */
  builtinBrowser?: boolean
  /**
   * 0.6.23：Google の CLI（Antigravity CLI・Gemini CLI）を、利用者の Google のログイン（契約）のまま、契約で動く席にする。
   * Google の規約は、ほかのアプリから個人の契約で動かすことを認めていない（アカウントを止めることがある）。
   * 書いていなければ、オフ。規約の注意を読んで、利用者がオンにしたときだけ true
   */
  googleCliSeats?: boolean
  /**
   * 0.6.27：Antigravity CLI・Gemini CLI を、1つずつ席にする（席の一覧の行の「席にする」で、警告を読んでオン）。
   * 書いてあれば、こちらが先（false は「外した」）。書いていなければ、前の googleCliSeats（2つまとめて）に従う
   */
  antigravityCliSeats?: boolean
  geminiCliSeats?: boolean
  // 0.6.26〜0.6.33 の grokCliSeats・museCliSeats は、0.6.34 でやめた（Grok Build・Muse Code は、設定なしで席にできる。前の設定に残っていても、読むときに捨てる）
  /** 0.6.33：Kiro CLI（AWS）を、利用者のログインのまま、契約で動く席にする（Kiro の料金のよくある質問が、ほかの自動化のしくみでの利用を認めていない）。書いていなければ、オフ */
  kiroCliSeats?: boolean
  /** 記憶：AI のほうから、覚えることの候補を出してよいか（オフなら、「覚えて」と頼んだときだけ）。書いていなければ、オン */
  memorySuggest?: boolean
  /** 画像の生成：使うモデル（「接続先ID:モデルID」。カタログにあるもの）。書いていなければ、キーがある最初のもの */
  imageModel?: string
  /** 画像の生成：AI が指定しなかったときの、品質と大きさ（書いていなければ、低・正方形） */
  imageQuality?: ImageQuality
  imageSize?: ImageSize
  /** 生成の道具（音楽・3D・動画）：種類ごとに使うモデル（「キーの持ち主:モデルID」）。書いていなければ、キーがある最初のもの */
  genModels?: Partial<Record<'music' | '3d' | 'video', string>>
  /** エージェント：同時に動かす数の上限・1つの作業の時間の上限（分）・回数（ターン）の上限。時間と回数の -1 は無制限（0.6.14） */
  agentMaxParallel: number
  agentTimeLimitMin: number
  agentMaxTurns: number
  /** 契約で動く席（CLI の席）：1回の実行での、呼び出しの回数と時間（分）の上限（ドルの予算の代わり）。-1 は無制限（0.6.14） */
  cliMaxCalls: number
  cliMaxMinutes: number
  /**
   * 作ったもの（Web のもの）を開く場所（書いていなければ、アプリの別の窓）。
   * 0.6.15 までの「終わったら自動で開く」（playAutoOpen）は、0.6.16 でやめた（前の設定に残っていても、読むときに捨てる）
   */
  playOpen?: 'window' | 'browser'
  /** 0.5.5：マネージャー型・並列の実行中は、PC を眠らせない（書いていなければ、オン。画面を消すのは止めない） */
  keepAwake?: boolean
  /** 0.6.13：マネージャー型・並列の実行が、最後まで合格したら、自動で取り込む（書いていなければ、オン。会話ごとにも変えられる） */
  autoIntegrate?: boolean
  /** 0.6.65：小さな計画（作業 3 個まで・ファイルと文書だけ・予算あり）は、承認を待たずに始める（書いていなければ、オフ） */
  autoApproveSmall?: boolean
  /** チームで動かすエンジン：消した会話のぶんの、今月の利用額（エンジンが控える。設定の変更では、変えられない） */
  teamCarry?: TeamCarry
}

export const REFRESH_HOURS = { min: 1, max: 168, default: 1 } as const

export const favoriteKey = (providerId: string, modelId: string): string => `${providerId}:${modelId}`

/** 0.6.27：自分の判断で席にする CLI（最初はオフ。席の一覧の行の「席にする」で、警告を読んでオンにする） */
export type ManualCliKind = 'antigravity' | 'gemini' | 'kiro'

/** その CLI を、席にすることにしてあるか（Google の2つは、1つずつの設定が先。無ければ、前の2つまとめての設定） */
export function manualCliSeatOn(s: Pick<Settings, 'googleCliSeats' | 'antigravityCliSeats' | 'geminiCliSeats' | 'kiroCliSeats'>, kind: string): boolean {
  if (kind === 'antigravity') return s.antigravityCliSeats ?? s.googleCliSeats === true
  if (kind === 'gemini') return s.geminiCliSeats ?? s.googleCliSeats === true
  if (kind === 'kiro') return s.kiroCliSeats === true
  return false
}

/** その CLI を、席にする・外す、の設定の変え方 */
export function manualCliSeatPatch(kind: ManualCliKind, on: boolean): Partial<Settings> {
  if (kind === 'antigravity') return { antigravityCliSeats: on }
  if (kind === 'gemini') return { geminiCliSeats: on }
  return { kiroCliSeats: on }
}

export const DEFAULT_SETTINGS: Settings = {
  defaultBudgetUsd: LIMITS.defaultBudgetUsd,
  defaultMaxRejects: LIMITS.defaultRejects,
  seatToolCalls: TOOL_LIMITS.seatCalls.default,
  browserToolCalls: TOOL_LIMITS.browserCalls.default,
  maxOutputTokens: 0,
  outputLimitRev: 2,
  refreshHours: REFRESH_HOURS.default,
  favorites: [],
  agentMaxParallel: AGENT_LIMITS.parallel.default,
  agentTimeLimitMin: AGENT_LIMITS.timeMin.default,
  agentMaxTurns: AGENT_LIMITS.turns.default,
  cliMaxCalls: CLI_LIMITS.calls.default,
  cliMaxMinutes: CLI_LIMITS.minutes.default,
}

const within = (v: unknown, range: { min: number; max: number; default: number }): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(range.max, Math.max(range.min, Math.round(v))) : range.default

/** 0.6.14：数か、無制限（-1） */
const withinOrUnlimited = (v: unknown, range: { min: number; max: number; default: number }): number => limitOrUnlimited(v, range) ?? range.default

const strings = (list: unknown[], max: number): string[] => [...new Set(list.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200))].slice(0, max)

/**
 * 保存されていた出力上限を読む。0（か、下限より小さい値）は「自動」。
 * 「自動」ができる前の設定（版の印が無い）に入っている 4096 は、前の版の既定の値なので、「自動」に読み替える
 */
function outputLimitOf(value: unknown, rev: unknown): number {
  const fixed = typeof value === 'number' && Number.isFinite(value) && value >= LIMITS.minMaxTokens ? Math.round(value) : 0
  return rev !== 2 && fixed === LIMITS.defaultMaxTokens ? 0 : fixed
}

/** 生成の道具の、種類ごとのモデルの選び（決まった種類と、短い文字だけ） */
function genModelsOf(raw: unknown): Pick<Settings, 'genModels'> {
  if (!raw || typeof raw !== 'object') return {}
  const out: NonNullable<Settings['genModels']> = {}
  for (const kind of ['music', '3d', 'video'] as const) {
    const v = (raw as Record<string, unknown>)[kind]
    if (typeof v === 'string' && v && v.length <= 200) out[kind] = v
  }
  return Object.keys(out).length > 0 ? { genModels: out } : {}
}

/** 保存されていた設定を読む。知らない項目（昔の版の apiKeys など）は捨てる。 */
export function normalizeSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const num = (v: unknown, fallback: number, min: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? v : fallback
  const last = r.lastSeat as { providerId?: unknown; modelId?: unknown } | undefined
  const carry = normalizeCarry(r.teamCarry)
  return {
    defaultBudgetUsd: r.defaultBudgetUsd === UNLIMITED ? UNLIMITED : num(r.defaultBudgetUsd, DEFAULT_SETTINGS.defaultBudgetUsd, 0),
    defaultMaxRejects: typeof r.defaultMaxRejects === 'number' && Number.isFinite(r.defaultMaxRejects) ? clampRejects(r.defaultMaxRejects) : LIMITS.defaultRejects,
    seatToolCalls: withinOrUnlimited(r.seatToolCalls, TOOL_LIMITS.seatCalls),
    browserToolCalls: withinOrUnlimited(r.browserToolCalls, TOOL_LIMITS.browserCalls),
    maxOutputTokens: outputLimitOf(r.maxOutputTokens, r.outputLimitRev),
    outputLimitRev: 2,
    ...(typeof last?.providerId === 'string' && typeof last.modelId === 'string'
      ? { lastSeat: { providerId: last.providerId, modelId: last.modelId } }
      : {}),
    refreshHours: Math.min(REFRESH_HOURS.max, num(r.refreshHours, DEFAULT_SETTINGS.refreshHours, REFRESH_HOURS.min)),
    favorites: Array.isArray(r.favorites) ? [...new Set(r.favorites.filter((f): f is string => typeof f === 'string'))] : [],
    ...(Array.isArray(r.defaultTools) ? { defaultTools: strings(r.defaultTools, 50) } : {}),
    ...(Array.isArray(r.toolAlways) && r.toolAlways.length > 0 ? { toolAlways: strings(r.toolAlways, 500) } : {}),
    ...(r.builtinBrowser === true ? { builtinBrowser: true } : {}),
    ...(r.googleCliSeats === true ? { googleCliSeats: true } : {}),
    ...(typeof r.antigravityCliSeats === 'boolean' ? { antigravityCliSeats: r.antigravityCliSeats } : {}),
    ...(typeof r.geminiCliSeats === 'boolean' ? { geminiCliSeats: r.geminiCliSeats } : {}),
    ...(r.kiroCliSeats === true ? { kiroCliSeats: true } : {}),
    ...(r.memorySuggest === false ? { memorySuggest: false } : {}),
    ...(typeof r.imageModel === 'string' && r.imageModel && r.imageModel.length <= 200 ? { imageModel: r.imageModel } : {}),
    ...(r.imageQuality === 'low' || r.imageQuality === 'medium' || r.imageQuality === 'high' ? { imageQuality: r.imageQuality } : {}),
    ...(r.imageSize === 'square' || r.imageSize === 'landscape' || r.imageSize === 'portrait' ? { imageSize: r.imageSize } : {}),
    ...genModelsOf(r.genModels),
    agentMaxParallel: within(r.agentMaxParallel, AGENT_LIMITS.parallel),
    agentTimeLimitMin: withinOrUnlimited(r.agentTimeLimitMin, AGENT_LIMITS.timeMin),
    agentMaxTurns: withinOrUnlimited(r.agentMaxTurns, AGENT_LIMITS.turns),
    cliMaxCalls: withinOrUnlimited(r.cliMaxCalls, CLI_LIMITS.calls),
    cliMaxMinutes: withinOrUnlimited(r.cliMaxMinutes, CLI_LIMITS.minutes),
    ...(r.playOpen === 'browser' ? { playOpen: 'browser' as const } : {}),
    ...(r.keepAwake === false ? { keepAwake: false } : {}),
    ...(r.autoIntegrate === false ? { autoIntegrate: false } : {}),
    ...(r.autoApproveSmall === true ? { autoApproveSmall: true } : {}),
    ...(carry ? { teamCarry: carry } : {}),
  }
}

function normalizeCarry(raw: unknown): TeamCarry | undefined {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { month?: unknown; spent?: unknown }
  if (typeof r.month !== 'string' || !/^\d{4}-\d{2}$/.test(r.month) || !r.spent || typeof r.spent !== 'object') return undefined
  const spent: Record<string, number> = {}
  for (const [who, usd] of Object.entries(r.spent as Record<string, unknown>)) {
    if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) spent[who.slice(0, 64)] = usd
  }
  return { month: r.month, spent }
}

export interface ModelsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  list: ModelInfo[]
  error?: string
}

/**
 * 接続先ごとに「キーが使える状態か」。キーそのものや、その一部は含まない
 * （この情報は、将来スマホの画面にも渡す）。
 */
export interface KeyReadiness {
  /** 起動時の本人確認がまだで、キーを使えない */
  locked: boolean
  /** 接続先ID → キーが登録されていて使える */
  ready: Record<string, boolean>
  /** 0.6.45：利用者が自分で足した接続先（名前と URL。キーは入らない） */
  custom?: CustomProviderDef[]
}

export const NO_KEYS: KeyReadiness = { locked: false, ready: {} }

/** 新しく一覧に現れたモデル */
export interface NewModel {
  providerId: string
  modelId: string
  name: string
  /** 初めて一覧で見た時刻 */
  seenAt: number
}

/** 新着のお知らせ */
export interface ModelNews {
  /** 最近（NEW_MODEL_DAYS 日以内に）一覧に現れたモデル。一覧での「新着」の目印に使う */
  items: NewModel[]
  /** お知らせを閉じた時刻。これより後に現れたモデルだけを、お知らせに出す */
  dismissedAt: number
}

export const NO_NEWS: ModelNews = { items: [], dismissedAt: 0 }

/** 「新着」として扱う日数 */
export const NEW_MODEL_DAYS = 14

/** チームでの権限：見るだけ ＜ 実行できる ＜ 取り込みを承認できる ＜ 管理 */
export type TeamRole = 'viewer' | 'runner' | 'approver' | 'admin'

export interface TeamMember {
  id: string
  name: string
  role: TeamRole
  /** このメンバーが、1か月に使ってよい額（米ドル）。無ければ、チームの予算だけが効く */
  limitUsd?: number | null
  /** 外したメンバーは false（記録のために、名前は残る） */
  active: boolean
}

/** チーム（メンバーと予算）。チームで動かすエンジンでだけ、入る。持っているのは、そのエンジン（運営のサーバーには、無い） */
export interface TeamInfo {
  /** チームの全体で、1か月に使ってよい額（米ドル）。無ければ、上限なし */
  budgetUsd?: number | null
  members: TeamMember[]
}

/** 消した会話のぶんの、その月の利用額（メンバーの ID → 米ドル） */
export interface TeamCarry {
  month: string
  spent: Record<string, number>
}

/** だれからのコマンドか（チームで動かすエンジンで、権限と予算、記録に使う。1人で使うときは、無い） */
export interface Actor {
  /** メンバーの ID と、表示名 */
  id: string
  name: string
}
