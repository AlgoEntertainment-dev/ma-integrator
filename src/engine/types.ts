// エンジンの型定義。React にもブラウザ固有の保存先にも依存しない。

import type { AgentUsage } from './agents'

/** 席：会話の参加者。「モデル＋表示名＋役割の指示（任意）」の組。 */
export interface Seat {
  id: string
  name: string
  providerId: string
  modelId: string
  role?: string
  /** この席の呼び出しで、提供元の Web 検索を使う（既定はオフ） */
  webSearch?: boolean
  /** この席が使える道具の組（docs・memory・image・mcp:サーバーの番号）。書いていなければ、設定の既定 */
  tools?: string[]
  /** 自動で（またはボタンで）新しい版に切り替えたときの、切り替える前のモデル。「元に戻す」に使う */
  switchedFrom?: {
    modelId: string
    at: number
    auto: boolean
    /** 接続先も替えたとき（「OpenRouter 経由で試す」）の、替える前の接続先 */
    providerId?: string
  }
}

/** 発言に付けた添付の控え。中身は入れない（中身は、別の置き場所から、送るときに読む） */
export interface AttachmentRef {
  id: string
  name: string
  /** text＝本文に貼り付けて送る／image・pdf＝接続先ごとの形で、要求に入れて送る／media＝生成の道具が作ったもの（音・3D・動画・SVG。AI には送らない） */
  kind: 'text' | 'image' | 'pdf' | 'media'
  mime: string
  /** 大きさ（バイト） */
  size: number
}

/** メッセージに付けて送る添付（画像か PDF）。テキストのファイルは、本文に貼り付けてから渡すので、ここには来ない */
export interface MessageAttachment {
  name: string
  kind: 'image' | 'pdf'
  /** image/png、application/pdf など */
  mime: string
  /** 中身（base64。data: の前置きは付けない） */
  data: string
}

/** AI に見せる道具（名前は、どの会社でも通る形：英数字と _ と -、64字まで） */
export interface ToolDef {
  name: string
  description: string
  /** 引数の形（JSON スキーマ） */
  inputSchema: Record<string, unknown>
}

/** AI が「この道具を、この引数で呼びたい」と言ってきたもの */
export interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

/** 道具の結果（AI に返すもの） */
export interface ToolOutcome {
  callId: string
  name: string
  content: string
  isError?: boolean
  /**
   * 0.5.6：道具の結果に含まれる画像（動かして確かめるときの画面の写し）。base64。
   * 各社の公式の形で渡す：Anthropic は tool_result の中、OpenAI（Responses）は function_call_output の中、
   * Google（Gemini 3 以降）は functionResponse の parts。Chat Completions の形（OpenRouter など）は、道具の結果に入れられないので、
   * 道具の結果のすぐあとの user の発言に添える
   */
  images?: { mime: string; data: string }[]
}

/** 発言の中の、道具の記録（画面に出す。引数と結果は、短くしたもの） */
export interface ToolRecord {
  id: string
  name: string
  /** 画面に出す名前 */
  title: string
  /** 道具の組（docs・memory・image・mcp:サーバーの名前） */
  group: string
  /** 引数（JSON の文字。長ければ、頭だけ） */
  input: string
  /** running＝動かしている／awaiting＝人の承認を待っている／done＝済み／denied＝人が断った／error＝失敗 */
  status: 'running' | 'awaiting' | 'done' | 'denied' | 'error'
  /** 結果の頭（短くしたもの） */
  summary?: string
  /** 道具そのものにかかった料金（画像の生成など） */
  costUsd?: number
  /** 画面が開けるもの（作った文書、画像など） */
  ref?: { kind: 'doc' | 'image' | 'memory'; id: string }
}

export interface ChatMessage {
  /** tool は、道具の結果を返すメッセージ（toolResults に入れる） */
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** assistant：AI が呼びたいと言った道具 */
  toolCalls?: ToolCall[]
  /** tool：道具の結果 */
  toolResults?: ToolOutcome[]
  /** assistant：その返事を、その会社の形のまま控えたもの（考える分の印などを、そのまま戻すため。エンジンは、中を見ない） */
  providerData?: unknown
  /** ユーザーの発言に付けた添付（接続先ごとの送り方は、provider の中で組み立てる） */
  attachments?: MessageAttachment[]
  /** まだ中身を読んでいない添付（エンジンの中だけで使う。接続先に渡す前に、中身を読んで attachments か本文に直す） */
  attachmentRefs?: AttachmentRef[]
}

/** Web 検索の出典 */
export interface Source {
  url: string
  title?: string
}

export interface Usage {
  /** 入力のトークン数（キャッシュから読んだ分・キャッシュに書いた分も、含む） */
  promptTokens: number
  completionTokens: number
  /** 入力のうち、キャッシュから読んだ分（安い単価で数える） */
  cacheReadTokens?: number
  /** 入力のうち、キャッシュに書いた分（高い単価で数える。Anthropic だけ） */
  cacheWriteTokens?: number
}

/** JSON スキーマを指定した出力（各社の「構造化出力」の機能に渡す） */
export interface JsonSchemaSpec {
  name: string
  schema: Record<string, unknown>
}

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  /** 出力トークン数の上限（max_tokens）。エンジンはすべての呼び出しに付ける */
  maxTokens?: number
  /** 指定すると、提供元の JSON スキーマ出力の機能を使って、この形の JSON だけを出させる */
  jsonSchema?: JsonSchemaSpec
  /** 提供元の Web 検索を使う（要求に、検索の指定を足す。検索そのものは提供元が行う） */
  webSearch?: boolean
  /** 仕上げの判定のとき：合わせた作業用のコピーの実行ID（契約で動く席だけが使う。そのフォルダを、読むだけで見せる） */
  integrationRun?: string
  /** 作業の確認のとき：その作業のエージェントの作業用のコピー（integrationRun の実行の、この印のもの）を、読むだけで見せる（0.5.2） */
  reviewTask?: string
  /** 0.5.5「動かして確かめる」：その実行の開いたもの（URL）を見るブラウザの道具を、確認の席に渡す（check の id。契約で動く席だけ） */
  playCheck?: string
  /** 0.5.6：画面の写しの名前の頭（「t1-review2」など。契約で動く席だけが使う） */
  checkLabel?: string
  /** 0.6.15：言葉で開く道具を、中継で渡す会話（契約で動く席の、ふつうの発言だけ） */
  openConv?: string
  /** AI に見せる道具。AI が呼びたいと言ったら、結果の toolCalls に入る（呼ぶのは、エンジンの側） */
  tools?: ToolDef[]
  signal?: AbortSignal
  onDelta?: (text: string) => void
}

export interface ChatResult {
  text: string
  /** 0.5.5：動かして確かめたときの画面の写し（「呼び出しの ID/shot-N.png」） */
  shots?: string[]
  /** AI が呼びたいと言った道具（あれば、この返事は「途中」。結果を付けて、もう一度呼ぶ） */
  toolCalls?: ToolCall[]
  /** この返事を、その会社の形のまま控えたもの（次の要求に、そのまま戻す） */
  providerData?: unknown
  usage?: Usage
  /** 米ドル。提供元が料金を返さないときは undefined。 */
  costUsd?: number
  /** 出力上限に達して、途中で切れた */
  truncated?: boolean
  /** 出力のうち、考える分に使ったトークン数（提供元が返すときだけ） */
  reasoningTokens?: number
  /** Web 検索の出典（タイトルと URL） */
  sources?: Source[]
  /**
   * 本文に、出典の押せるリンク（[1] など）を差し込んだもの（OpenAI の検索。本文で引用した場所の直後に置く）。
   * あれば、流れてきた本文を、これに置き換える
   */
  citedText?: string
  /** 行った検索の回数（料金の計算に使う。提供元が返さなければ undefined） */
  searchCount?: number
  /** 検索に使った言葉（提供元が返すときだけ） */
  searchQueries?: string[]
  /** Google の「検索の候補」の表示（HTML と CSS）。規約で、返事と並べて、そのまま出すことになっている */
  searchSuggestions?: string
  /** Google の検索を使った答え（検索の候補と出典は、PC の履歴に残せない） */
  searchNotKept?: boolean
  /** 契約の枠で動いた（CLI の席）。ドルの料金はかからない（costUsd は 0） */
  subscription?: boolean
  /** 契約の利用枠に近づいた知らせ（CLI が知らせたときだけ） */
  limitWarning?: { type: string; utilization?: number; resetsAt?: number }
  /** 0.6.17：契約の利用枠の、いちばん新しい知らせ（CLI が出力に出したときだけ） */
  quota?: { kind: string; type: string; status: string; utilization?: number; resetsAt?: number }
}

export interface ModelInfo {
  id: string
  name: string
  contextLength?: number
  /** 提供終了の予定日（YYYY-MM-DD）。提供元が一覧に載せているときだけ */
  expiresAt?: string
  /** そのモデルが出せる出力トークン数の上限 */
  maxOutputTokens?: number
  /** JSON スキーマを指定した出力に対応しているか（分からなければ undefined） */
  supportsJsonSchema?: boolean
  /** 画像・PDF を受け取れるか、Web 検索を使えるか（一覧から分からなければ undefined） */
  supportsImages?: boolean
  supportsPdf?: boolean
  supportsWebSearch?: boolean
  /** エージェントの席だけ：この OS で、そのエージェントを OS の囲い（隔離）の中で動かせるか */
  agentIsolated?: boolean
  /**
   * 0.6.51：CLI・エージェントの席だけ：払い方。plan＝月額の契約の枠（ドルの料金はかからない）、
   * key＝API キー（使ったぶんだけ料金がかかる。このアプリでは金額を数えられない）、unknown＝どちらか確かめられない
   */
  billing?: Billing
  /** 1トークンあたりの米ドル */
  promptPrice?: number
  completionPrice?: number
  /** キャッシュから読んだ入力・キャッシュに書いた入力の、1トークンあたりの米ドル（分からなければ、入力と同じ単価で数える） */
  cacheReadPrice?: number
  cacheWritePrice?: number
  /** 答える前に考えるタイプのモデルか（考える分も、出力のトークンを使う。出力上限の目安を、大きめにする） */
  reasoning?: boolean
}

/** 0.6.51：CLI・エージェントの席の払い方（ModelInfo.billing） */
export type Billing = 'plan' | 'key' | 'unknown'

/** 接続先。APIキーは実装側が内部に持ち、エンジンには渡さない。 */
export interface Provider {
  id: string
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>
  streamChat(req: ChatRequest): Promise<ChatResult>
}

export type EntryKind = 'message' | 'summary' | 'plan' | 'task' | 'review' | 'report'
export type EntryStatus = 'streaming' | 'done' | 'error' | 'aborted'

/** 会話の記録の1件。「誰の発言か」を必ず持つ。 */
export interface Entry {
  id: string
  runId: string
  /** null はユーザーの発言 */
  seatId: string | null
  /** 発言時点の表示名（あとで席を改名・削除しても記録は変わらない） */
  speakerName: string
  kind: EntryKind
  status: EntryStatus
  content: string
  createdAt: number
  modelId?: string
  /** 発言した席の接続先（エラーの説明に使う） */
  providerId?: string
  stepId?: string
  /** 会話の記録から入力を組み立てた呼び出しのとき、その見せ方。コンテキスト上限の見込みの基準に使う */
  promptView?: View
  /** ほかの席と同時に、互いを見ずに出した発言か（横並びで表示する） */
  concurrent?: boolean
  round?: number
  taskId?: string
  attempt?: number
  usage?: Usage
  costUsd?: number
  /** costUsd は提供元が返した額ではなく、トークン数×単価で計算した推定 */
  costEstimated?: boolean
  /** 出力上限（max_tokens）に達して、途中で切れた */
  truncated?: boolean
  /** 残りの予算に合わせて、この呼び出しの出力上限を、ここまで下げた（出力上限が「自動」のときだけ） */
  outputCap?: number
  latencyMs?: number
  error?: string
  /** この発言の中で使った道具の記録 */
  tools?: ToolRecord[]
  /** 0.6.15：言葉で開いた・止めた・開けなかった（チャットに1行ずつ出す。中身は app/openByChat の OpenNote） */
  openNotes?: { action: string; state: string; where?: string; url?: string; reason?: string; file?: boolean; unmet?: boolean; count?: number; files?: number }[]
  /** 通信の一時的な失敗のために、やり直した回数 */
  retries?: number
  /** やり直す前の失敗の記録（エラーの文面。途中で切れたときは、最後に届いたイベントの種類などが入る。会話の中身は入らない） */
  retryNotes?: string[]
  /** 道具のあとに中身の無い答えが返って、結果を書くよう頼み直した回数（0.6.0） */
  emptyNudges?: number
  /** 0.6.18：「止めた」などの言い分が本当の様子と食い違ったので、AI に返して、続けさせた回数 */
  claimNudges?: number
  /** 途中で切れた呼び出しについて、費用に数えた見積もり（入力の料金。costUsd に含まれている） */
  wastedCostUsd?: number
  /** やり直す前の返事。表示には残すが、あとの呼び出しの履歴には入れない（料金は合計に数える） */
  superseded?: boolean
  /** 0.6.17：巻き戻しで畳んだ発言（その巻き戻しの id）。表示には残すが、あとの呼び出しの履歴には入れない */
  rewound?: string
  /** ユーザーの発言に付けた添付（控えだけ） */
  attachments?: AttachmentRef[]
  /** Web 検索の出典と、検索の回数・検索に使った言葉 */
  sources?: Source[]
  searchCount?: number
  searchQueries?: string[]
  /** Google の「検索の候補」の表示（HTML と CSS）。画面では、スクリプトを動かせない枠の中に、そのまま出す */
  searchSuggestions?: string
  /**
   * Google の検索を使った答え。規約で、検索の候補と出典は、PC の履歴に残せない（その場では見せる。保存するときに外す）。
   * 開き直したときは、候補と出典の代わりに、その旨を出す
   */
  searchNotKept?: boolean
  /** 検索の料金（costUsd に含めてある額）。単価が分からないときは searchUnpriced が true で、costUsd には入っていない */
  searchCostUsd?: number
  searchUnpriced?: boolean
  /** エージェントの作業の結果（どのブランチに、どれだけの変更があるか）。差分そのものは、ここには入れない */
  agent?: {
    kind: string
    branch: string
    files: string[]
    additions: number
    deletions: number
    /** テストのコマンドを動かしたときの、合否 */
    testPassed?: boolean
  }
  /**
   * エージェントが知らせた、モデルごとのトークン数（失敗した呼び出しでも、知らせがあれば入る）。
   * 比較検証（ベンチマーク）で、費用を「トークン数×単価」で計算するのに使う。画面の費用の表示は、これまでどおり costUsd
   */
  agentUsage?: AgentUsage
  /**
   * エージェントが自前で作った画像。count は枚数。costUsd は、アプリのキーで作った画像の推定の料金（costUsd に含めてある）。
   * subscription は、そのツールの契約の枠の中で作った（ドルの料金はかからない）
   */
  agentImages?: { count: number; costUsd?: number; subscription?: boolean }
  /** 0.6.9（A）：作業者が、アプリの生成の道具（アプリのキー）で、この呼び出しで作ったもの（種類ごと） */
  agentGen?: { kind: string; count: number; costUsd: number; files: string[] }[]
  /** 契約の枠で動いた発言（CLI の席）。費用は「契約の枠」と出す */
  subscription?: boolean
  /** 契約の利用枠に近づいた知らせ（CLI の席） */
  limitWarning?: { type: string; utilization?: number; resetsAt?: number }
  /** 0.6.17：契約の利用枠の、いちばん新しい知らせ（CLI が出力に出したものだけ。kind はツール） */
  quota?: { kind: string; type: string; status: string; utilization?: number; resetsAt?: number }
  /** 0.5.5：動かして確かめたときの画面の写し（「呼び出しの ID/shot-N.png」。中身は、Rust 側の記録の場所にある） */
  shots?: string[]
  /** 0.6.0（A）：人（か、マネージャー）が、この席の作業者に直接話しかけた発言（席の id）。全体の記録と、その席のタブの両方に出る */
  to?: string
  /** 0.6.0（A）：その話しかけの届け方 */
  delivery?: Delivery
  /** 0.6.0（A）：全体のタブでの、人とマネージャーのやりとり */
  talk?: boolean
}

/**
 * 0.6.0（A）：話しかけの届け方。
 * injected＝公式の差し込み（Claude Code）／boundary＝区切りで（作業の呼び出しが終わったところで、続きとして）／
 * interrupt＝いったん止めて、続きとして／fix＝終わった作業の個別の直し（同じ作業用のコピーと、同じセッション）／
 * run＝取り込んだあとの、その席だけの小さな実行／held＝いまは渡せない（実行が終わったら渡す）／dropped＝渡せなかった
 */
export type Delivery = 'injected' | 'boundary' | 'interrupt' | 'fix' | 'run' | 'held' | 'dropped'

/** その席に記録のどこまでを見せるか。own = ユーザーと自分の発言だけ。 */
export type View = 'own' | 'all'

export type StepContext =
  | { type: 'transcript'; view: View }
  /** 会話の記録を使わず、渡した内容だけを見せる（マネージャー型の作業者など） */
  | { type: 'brief'; messages: ChatMessage[] }

/** ステップ：実行の中の1単位。「どの席が話すか／同時か順番か／何を見せるか」。 */
export interface Step {
  id: string
  seatIds: string[]
  order: 'concurrent' | 'sequential'
  context: StepContext
  /** モードごとの指示（system に入る） */
  instruction?: string
  /** 末尾に足す進行役からの一言（user として入る） */
  cue?: string
  /** 出力の形（対応しているモデルでは、提供元の JSON スキーマ出力を使う） */
  jsonSchema?: JsonSchemaSpec
  /** 仕上げの判定：合わせた作業用のコピー（この実行のもの）を、契約で動く席（CLI の席）に、読むだけで見せる */
  integrationRun?: string
  /** 作業の確認：その作業のエージェントの作業用のコピー（この印のもの）を、契約で動く席に、読むだけで見せる（0.5.2） */
  reviewTask?: string
  /** 0.5.5「動かして確かめる」：確認の席に、その実行の開いたもの（URL）を見るブラウザの道具を渡す（check の id） */
  playCheck?: string
  /** 0.5.6：画面の写しの名前の頭（実行の中で、作業と確認ごとに重ならないもの。英数字と - _ だけ） */
  checkLabel?: string
  /** 0.6.9（C）：API キーのチャットの作業者に、アプリの内蔵ブラウザを渡す（計画の needs に browser・browser:web がある作業だけ） */
  seatBrowser?: { external: boolean; sites: string[]; files?: string[] }
  kind: EntryKind
  round?: number
  taskId?: string
  attempt?: number
}

/** 「別の会社のレビュー」を自動で選ぶときの候補（会社ごとに1つ。好ましい順） */
export interface ReviewerChoice {
  providerId: string
  modelId: string
  /** モデルを作った会社（openai・anthropic・google など） */
  vendor: string
}

export interface ModeConfig {
  parallel: boolean
  debate: boolean
  roles: 'off' | 'pipeline' | 'manager'
  rounds: number
  summarizerSeatId: string | null
  managerSeatId: string | null
  maxRejects: number
  /** マネージャー型の「別の会社のレビュー」：エージェントの差分を見直す席（作業者と違う会社のモデル）。無ければ、しない */
  reviewerSeatId?: string | null
  /**
   * マネージャー型の「別の会社のレビュー」を、作業ごとに、作業者と違う会社のモデルから、自動で選ぶ（登録してあるキーとモデルから）。
   * レビューの席を決めてあるときも、その席が作業者と同じ会社なら、その作業だけ、自動で選ぶ。選べなければ、その作業は「レビューなし」
   */
  autoReview?: boolean
  /** マネージャー型：マネージャーの確認の厳しさ（書いていなければ、ふつう） */
  strictness?: Strictness
  /**
   * 新しい「並列」：人が作業を分けて、作業ごとに席（エージェントかチャット）を選ぶ。マネージャーは計画を作らず、
   * 確認・別の会社のレビュー・仕上げ・最終報告もしない。全部の席が作業者。roles が manager のときだけ意味がある
   */
  direct?: boolean
}

/**
 * マネージャーの確認の厳しさ。どれでも、完成の条件が1つでも満たされていなければ、不合格。
 * lenient（甘め）＝条件だけで決める ／ normal（ふつう）＝依頼に照らした重大な問題があれば、不合格 ／ strict（厳しめ）＝小さな問題があっても、不合格
 */
export type Strictness = 'lenient' | 'normal' | 'strict'
export const STRICTNESS: Strictness[] = ['lenient', 'normal', 'strict']

export type ResolvedMode = 'single' | 'parallel' | 'debate' | 'parallel_debate' | 'pipeline' | 'manager'

/**
 * awaiting_approval = 計画の承認待ち / awaiting_decision = 確認不能のタスクについて、ユーザーの判断待ち /
 * interrupted = アプリが終わったために途中で止まった（エージェントの作業を、続きから・残す・捨てるのどれにするか、ユーザーの判断待ち）
 */
export type RunStatus =
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_decision'
  | 'interrupted'
  | 'completed'
  | 'stopped'
  | 'budget_exceeded'
  | 'failed'
