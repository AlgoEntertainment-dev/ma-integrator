import { agentKindOf, agentModelOf, agentVendor, diffExcerpt, INTEGRATION_KEY, isAgentSeat, vendorOfSeat, type AgentAccessReport, type AgentCommandResult, type AgentKind, type CopyReport, type PortRange, type AgentCheckpoint, type IntegrationBuild, type IntegrationCheck, type LargeFile, type PlaceFile, type SeatFile, isMediaFile, placeOf } from './agents'
import { buildMessages } from './history'
import { mergeManagerNote, NOTE_LIMIT, NOTE_SECTIONS, noteAdditions, noteLength, noteText, type WorkNote } from './notes'
import {
  criteriaOf,
  extractJson,
  formatCriteria,
  imagePlaces,
  parseCrossReview,
  parsePlan,
  readPlanOpen,
  type PlanOpen,
  deferScreenCriteria,
  SCREEN_DEFERRED,
  isScreenCriterion,
  parseReview,
  PLAY_CHECK_MARK,
  plannedImages,
  planErrorText,
  rejectionText,
  taskAttachments,
  userAttachments,
  type CriterionVerdict,
  type Plan,
  type PlanError,
  type PlanTask,
  type ReviewIssue,
} from './plan'
import { clampRejects, estimateRejects, limitValue, type CallEstimate } from './presets'
import {
  ACCEPTED_UNVERIFIED_NOTE,
  AGENT_CONTINUE_CUE,
  agentAccessNote,
  agentBrief,
  agentInterruptedNote,
  agentRejectCue,
  agentRestartNote,
  agentAttachmentsNote,
  agentShotsNote,
  REJECT_SHOTS_NOTE,
  conflictFixTask,
  CROSS_REVIEW_INSTRUCTION,
  CROSS_REVIEW_SCHEMA,
  crossReviewBrief,
  findingsNote,
  noteInstruction,
  NOTE_SCHEMA,
  playCheckCrossNote,
  playCheckReviewNote,
  PLAY_CHECK_NO_ANSWER_CUE,
  OVERALL_INSTRUCTION,
  overallBrief,
  overallReportNote,
  playCheckReportNote,
  REPAIR_SCHEMA,
  repairInstruction,
  SCREEN_CHECK_FAILED,
  SCREEN_NOT_PLAYED,
  SCREEN_OVERALL,
  FIX_NO_CHANGE,
  workspaceExcerptsText,
  screenCriteriaNote,
  type BriefExtras,
  testFilesNote,
  LABEL_HOST,
  PLAN_CUE,
  PLAN_OPEN_NOTE,
  PLAN_OPEN_SCHEMA,
  PLAN_SCHEMA,
  planInstruction,
  planNeedsCue,
  planRetryCue,
  reviewImagesNote,
  reviewMediaNote,
  reviewPlacementNote,
  inputImagesNote,
  redoUnverifiedReason,
  rejectCue,
  REPORT_INSTRUCTION,
  reportBrief,
  unfinishedReportNote,
  interjectionReportNote,
  SOLO_DONE_CRITERIA,
  UNATTENDED_RETRY_REASON,
  reviewInstruction,
  REVIEW_RETRY_CUE,
  REVIEW_SCHEMA,
  reviewBrief,
  speakerLabel,
  TASK_STATUS_LABEL,
  workerBrief,
  workerInstruction,
  type FileExcerpt,
} from './prompts'
import { imageFiles, isModelFile, seenImages, unseenMedia, type Gate, type RunContext, type RunOutcome, type TaskImage } from './runner'
import { accessNeeded, agentImageVia, gapText, hasAbility, needGaps, requestedImageVendor, taskAccess, type ImageChoice, type SeatCard } from './team'
import type { AttachmentRef, ChatMessage, ModeConfig, ReviewerChoice, Seat, Step, Strictness } from './types'
import { cliKindOf } from './cliSeat'
import { checkLabel } from './checkTools'

// ---- 作業ボードの状態 ----

/**
 * waiting=待ち / working=作業中 / reviewing=確認中 / rejected=差し戻し（やり直し中）
 * unverified=確認不能（確認結果を読み取れず、ユーザーの判断を待っている） / done=完了 / aborted=中止
 * interrupted=中断（アプリが終わったために、エージェントの作業が途中で止まった。続きから・残す・捨てるの判断を待っている）
 */
import type { DiffComment } from './diffComments'

export type TaskStatus = 'waiting' | 'working' | 'reviewing' | 'rejected' | 'unverified' | 'done' | 'aborted' | 'interrupted'

/** 0.6.11：API キーの席が内蔵ブラウザで落としたファイルの置き場（置き場の中の場所） */
const DOWNLOADS_DIR = 'assets/downloads/'
/** ファイルの名前の拡張子（小文字。無ければ空） */
const extOf = (path: string): string => {
  const name = path.split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

// タスクの状態遷移を1か所に明示する。ここにない遷移は起こさない。
const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  waiting: ['working', 'aborted'],
  working: ['reviewing', 'aborted'],
  reviewing: ['done', 'rejected', 'unverified', 'aborted'],
  rejected: ['reviewing', 'aborted'],
  // 確認不能は、ユーザーが「採用」（done）か「やり直し」（rejected）を選ぶ
  unverified: ['done', 'rejected', 'aborted'],
  // 完了は、「終わったら止めて見る」作業で、人が差し戻したときだけ、差し戻しに戻る。
  // 新しい「並列」で、終わった作業を、あとからレビューする・マネージャーに任せるときは、確認中に戻る
  done: ['rejected', 'reviewing'],
  // 0.6.65：人が見ていない実行（決まった時間）で、報告の前に、失敗で止まった作業をもう一度やる（rejected）・それを待っていた作業を待ちに戻す（waiting）
  aborted: ['rejected', 'waiting'],
  // 中断は、保存してあった実行を読み込んだときにだけ付く。「続きから」で作業中に戻り、「残す」「捨てる」で中止になる
  interrupted: ['working', 'aborted'],
}

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to)
}

export type AbortReason = 'stopped' | 'budget_exceeded' | 'dependency' | 'error'

/** エージェントの作業の結果（作業ボードと、差分の画面に出す。差分そのものは、ここには入れない） */
export interface TaskAgentInfo {
  kind: AgentKind
  /** 作業用のコピーとブランチの名前に使う、作業の名前 */
  key: string
  /** 続きを頼むときに使う、エージェントのセッションID */
  sessionId?: string
  /** 作業のブランチ（1回でも最後まで動いたら、入る） */
  branch?: string
  files: string[]
  additions: number
  deletions: number
  /** エージェントの要約 */
  summary?: string
  /** アプリが動かした、テストのコマンドの結果 */
  test?: { command: string; passed: boolean; timedOut: boolean; output: string }
  /** 0.6.17：アプリが動かした、準備の台本の結果（作業用のコピーを作った回のもの） */
  setup?: { command: string; passed: boolean; timedOut: boolean; output: string }
  /** 0.6.17：元の作業場所から写したファイル */
  copy?: CopyReport
  /** 0.6.17：その作業のポートの範囲 */
  ports?: PortRange
  /** 0.6.17：巻き戻しの控え（古い順。多すぎたら古いものから外す） */
  checkpoints?: AgentCheckpoint[]
  /** 0.6.17：作業のカードから戻したとき（undo＝戻す前の控え。「戻すのをやめる」で使う。sessionId＝外した CLI の会話の続き） */
  rewound?: { to: number; undo: number; at: number; sessionId?: string; error?: string }
  /** 「別の会社のレビュー」をした席の名前と、その指摘 */
  reviewerName?: string
  findings?: string[]
  reviewSummary?: string
  /** 「別の会社のレビュー」をする設定だが、作業者と違う会社のモデルを選べなかったので、レビューをしなかった */
  reviewSkipped?: boolean
  /** 何を許して、何を使ったか（ネット・MCP。最後の回のもの） */
  access?: AgentAccessReport
  /** 0.6.0（E）：人が、公式のアプリで直して、読み直した回数 */
  humanEdits?: number
  /** 0.6.4（A）：大きいので git に入れなかったファイル */
  large?: LargeFile[]
}

/** 0.6.6（ISSUES 286）：差し戻しを始められない理由。settling＝取り込み・PR の途中、busy＝この会話で呼び出しが動いている、open＝ほかの実行が動いている・承認や判断を待っている、stopped＝この実行が終わった形でない */
export type SendBackBlock = 'settling' | 'busy' | 'open' | 'stopped'

export interface TaskState {
  taskId: string
  status: TaskStatus
  /** 作業者を呼んだ回数 */
  attempts: number
  /** 差し戻した回数 */
  rejects: number
  deliverable?: string
  /** 直近の確認の理由（差し戻しの理由など）。確認不能のときは、読み取れなかった確認の文面 */
  reason?: string
  /** 直近の確認の、条件ごとの判定（完成の条件の順。満たしているかと、その根拠） */
  verdicts?: CriterionVerdict[]
  /** 直近の確認で見つかった、元の依頼に照らした問題 */
  issues?: ReviewIssue[]
  /** 差し戻しの上限に達したので、不合格のまま採用した */
  forced?: boolean
  /** 0.6.14：直近の差し戻しの、満たしていない条件の印と、同じ印で続けて差し戻した回数（知らせを出すため） */
  failKey?: string
  failStreak?: number
  /** 確認結果を読み取れなかったが、ユーザーの判断で採用した */
  acceptedUnverified?: boolean
  abortReason?: AbortReason
  error?: string
  /** エージェントが、いまやっていること・書き換えたファイル（作業中だけ） */
  activity?: string
  touched?: string[]
  /** エージェントが担当した作業の結果 */
  agent?: TaskAgentInfo
  /** 中断した作業について、ユーザーが選んだ扱い（続きから／ブランチのまま残す／捨てる） */
  recovery?: RecoveryChoice
  /** 成果物の画像（縮小した写しの添付と、小さい写し）。確認・レビュー・後の作業に、画像として渡す */
  images?: TaskImage[]
  /** 「終わったら止めて見る」作業：waiting＝人が見るのを待っている（後の作業は始めない）／passed＝人が「続ける」を選んだ */
  checkpoint?: 'waiting' | 'passed'
  /** 人が差し戻した回数（止めて見たところで） */
  humanRejects?: number
  /** 作業用のコピーに置いた、先行の作業の画像（置いた場所） */
  placed?: string[]
  /** 0.6.10（A）：API キーのチャットの席が、その作業の置き場で作った・落としたファイル（次の作業・確認・取り込みに渡す） */
  seatFiles?: SeatFile[]
  /** 作業者が「ネット・MCP が要るのに許されていない」と言って止まった（人が、許すかを決めるまで待つ。checkpoint は waiting） */
  accessAsk?: { needs: string[]; reason: string }
  /**
   * この実行で作業者が書き換えた台本（テスト・準備・設定のファイル）を、人がまだ確かめていないので、テストに、この作業場所の秘密を渡さなかった。
   * 人が確かめて OK すれば、秘密を渡してテストをやり直す（確認の前に待つ。0.5.4）
   */
  secretsAsk?: string[]
  /** 0.5.5「動かして確かめる」の様子（確認する席が、ブラウザで開いて確かめた結果と、そのときの画面の写し） */
  playCheck?: PlayCheckState
  /** 0.6.0（C）：人が、差分の行に付けたコメント（下書きと、差し戻しで送ったもの） */
  comments?: DiffComment[]
  /** 0.6.6（ISSUES 286）：差し戻しを始められなかったときの理由と時刻（始められたら消す） */
  sendBackBlocked?: { reason: SendBackBlock; at: number }
  /** 0.6.0（A）：人が、この作業の作業者に、直接伝えたこと（マネージャーの確認にも渡す） */
  direct?: string[]
  /** 0.6.0（A）：人の話しかけのうち、まだ作業者に渡していないもの（区切りで渡す。実行が終わっても残っていれば、アプリが、個別の直しで渡す） */
  unheard?: string[]
  /**
   * 0.6.35：人が、この作業者の会話を、アプリの中のターミナルで、対話のまま引き継いでいる（「AI に戻す」まで、作業者は動かさない）。
   * at は引き継いだ時刻。error は、ターミナルを開けなかった理由（開けなくても、「AI に戻す」で続けられる）
   */
  handover?: { at: number; error?: string }
}

/**
 * 動かして確かめる：checking＝確かめている／checked＝確かめた／skipped＝確かめられなかった（reason。確認は、いつもどおり続ける）。
 * results は、計画の playChecks の順の判定（マネージャーの確認で判定したとき）。shots は、確かめたときの画面の写し
 */
export interface PlayCheckState {
  status: 'checking' | 'checked' | 'skipped'
  url?: string
  browser?: string
  reason?: string
  results?: CriterionVerdict[]
  shots?: TaskImage[]
}

/**
 * 契約で動く席のうち、動かして確かめる確認ができる席（Claude Code と Codex。中継の MCP でブラウザの道具を渡す）。
 * 0.5.6 から、API キーの席も、道具の結果の画像を渡せるモデルなら、動かして確かめられる（RunContext.canPlayCheck）
 */
export const canPlayCheck = (seat: Seat | undefined): boolean => {
  const kind = seat ? cliKindOf(seat) : undefined
  return kind === 'claude' || kind === 'codex'
}

/** 止めて見たところでの、人の判断：続ける／意見を添えて差し戻す／残りの計画を変えて続ける */
export type CheckpointDecision =
  | { taskId: string; action: 'continue' }
  | { taskId: string; action: 'redo'; notes: string }
  | { taskId: string; action: 'replan'; tasks: { id: string; instruction?: string; doneCriteria?: string }[] }
  /** 作業者が「要る」と言って止まったもの（accessAsk）を、許して、続けさせる（計画の needs に足す） */
  | { taskId: string; action: 'grant' }
  /** 許さずに、使わない形で続けさせる */
  | { taskId: string; action: 'deny' }
  /**
   * 0.6.0（A）：人が、この作業の作業者に、直接話しかけた。now は「今すぐ割り込む」（作業者を止めてから、続きとして渡す）。
   * delivered は、もう作業者に届いている（Claude Code の公式の差し込み）。記録と、マネージャーの確認に使うだけ
   */
  | { taskId: string; action: 'message'; text: string; now?: boolean; delivered?: boolean }
  /** 0.6.0（A）：マネージャーが出し、人が承認した、まだ始まっていない作業の書き直し（新しい権限は、足さない） */
  | { taskId: string; action: 'amend'; tasks: { id: string; instruction?: string; doneCriteria?: string }[] }
  /**
   * 0.6.65：人の話しかけから、マネージャーが足す、新しい作業（いまの作業は止めない。計画の後ろに足して、この実行の中で行う）。
   * text は、人の話しかけ（この実行の中で足せなかったら、実行のあとで、新しい依頼として送る）
   */
  | { taskId: string; action: 'add'; tasks: { seatId: string; instruction: string; doneCriteria: string }[]; text: string }
  /**
   * 0.6.0（A）：マネージャーが書き直しを出し、人の答えを待っているあいだ、その作業を始めない（on）。やめたら、外す（off）。
   * 待たずに始めると、承認しても、もう書き直せない（0.6.0 の試しで、そうなった）
   */
  | { taskId: string; action: 'amend_hold'; ids: string[]; on: boolean }
  /**
   * 0.6.35：人が「ターミナルで引き継ぐ」を押した。作業者を止めたところ（か、終わったところ）で、
   * アプリの中のターミナルに、その会話の続きを開き、人が「AI に戻す」を押すまで待つ
   */
  | { taskId: string; action: 'handover' }
  /** 0.6.35：人が「AI に戻す」を押した（text は、人が添えた一言） */
  | { taskId: string; action: 'handback'; text?: string }
  /** 書き換わった台本を確かめた。秘密を渡して、テストをやり直す（secretsAsk） */
  | { taskId: string; action: 'secrets_ok' }
  /** 秘密を渡さずに、そのまま確認へ進む（secretsAsk） */
  | { taskId: string; action: 'secrets_skip' }

/** 人が、途中で要ると分かったものを許したときに、作業者に渡す理由 */
export const accessGrantedReason = (needs: string[]): string =>
  `人（ユーザー）が、${needs.map((n) => (n === 'network' ? 'ネット（network）' : `MCP（${n.slice(4)}）`)).join('・')}の使用を、この作業に限って許しました。止まったところから、続けてください。`
/** 人が、許さなかったときに、作業者に渡す理由 */
export const ACCESS_DENIED_REASON = '人（ユーザー）は、頼まれたネット・MCP の使用を許しませんでした。それを使わずに、できるところまで進めてください。できなかったことは、報告に書いてください。'

/** 止めて見たところでの判断を、実行の途中で受け取る窓口（アプリが持つ） */
export interface CheckpointInbox {
  /** たまっている判断を、取り出す */
  take(): CheckpointDecision[]
  /** 次に判断が届いたら、解決する */
  next(): Promise<void>
}

/** 0.6.0（A）：作業の途中で、人の話しかけを続きとして渡す回数の上限（1回の作業の中で） */
export const MAX_DIRECT_ROUNDS = 5

/** 0.6.0（A）：人が、作業者に直接話しかけたことを、続きとして渡す文 */
export function agentDirectCue(texts: string[], cut: boolean): string {
  const head = cut
    ? '# 人からの割り込み\n人（ユーザー）が、作業の途中で割り込みました（作業は、いったん止めました）。作業フォルダには、止めたところまでの変更が残っています。次のことを踏まえて、続きを進めてください。'
    : '# 人からの話しかけ\n人（ユーザー）が、あなたに直接、次のことを伝えました。これを踏まえて、続きを進めてください（指示書とぶつかるときは、人の言うことを優先してください）。'
  return `${head}\n${texts.map((t) => `- ${t.replace(/\s+/g, ' ').trim()}`).join('\n')}\n終わったら、何をどう変えたかを、短く報告してください。`
}

/** 0.6.35：人が、ターミナルで引き継いだことを、マネージャーの確認にも伝える一言（direct に入れる） */
export const HANDOVER_DIRECT_NOTE = '（人が、ターミナルで、この作業を直接引き継いで、作業用のコピーを触りました。人が変えたところは、人の判断として扱ってください）'

/** 0.6.35：人が、ターミナルで引き継いだあと、作業者に戻すときの指示（said は、引き継ぐ前後に届いた、まだ渡していない話しかけ） */
export function agentHandbackCue(text: string, said: string[]): string {
  const lines = [text.trim(), ...said].map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean)
  return [
    '# 人が引き継いだあとの続き',
    '人（ユーザー）が、作業の途中で、あなたとの会話をターミナルで引き継ぎ、作業フォルダで直接作業しました（あなたは、いったん止めました）。作業フォルダには、人が変えたものも残っています。人が変えたところは、人の判断なので、元に戻さないでください。',
    'まず、作業フォルダのいまの状態（git status・git diff など）を確かめてから、指示書の残りを続けてください。',
    ...(lines.length > 0 ? ['人からの一言：', ...lines.map((t) => `- ${t}`)] : []),
    '終わったら、人が変えたところと、あなたが変えたところを分けて、短く報告してください。',
  ].join('\n')
}

/** 0.6.0（A）：マネージャーの確認に渡す、人が作業者に直接伝えたこと */
export function reviewDirectNote(texts: string[]): string {
  if (texts.length === 0) return ''
  return `# 人が、作業者に直接伝えたこと\n人（ユーザー）は、作業の途中で、作業者に直接、次のことを伝えました。人の言うことは、指示書より優先します。これに沿っていれば、指示書とずれていても、差し戻さないでください。\n${texts.map((t) => `- ${t.replace(/\s+/g, ' ').trim()}`).join('\n')}`
}

/** 人が差し戻したときに、作業者に渡す理由 */
export const humanRejectReason = (notes: string): string =>
  `人（ユーザー）が、できあがりを見て、差し戻しました。人の意見：\n${notes.trim() || '（意見は書かれていません。指示書と完成の条件を、もう一度見直してください）'}`

/**
 * 止めて見たところでの判断を、ボードと計画に当てる。
 * - continue：止めを外す（後の作業が始まる）
 * - redo：人の差し戻し（作業者に、人の意見を渡して、やり直させる。終わったら、また止める）
 * - replan：まだ始まっていない作業の、指示書と完成の条件を変えて、止めを外す
 */
export function applyCheckpoint(plan: Plan, board: TaskState[], decision: CheckpointDecision): { plan: Plan; board: TaskState[] } {
  if (decision.action === 'message' || decision.action === 'amend_hold' || decision.action === 'add') return { plan, board }
  // 0.6.0（A）：まだ始まっていない作業の、指示書と完成の条件だけを変える（止めは関係ない。ネット・MCP の許しは、変えない）
  if (decision.action === 'amend') {
    const waiting = new Set(board.filter((s) => s.status === 'waiting').map((s) => s.taskId))
    let changed = false
    const tasks = plan.tasks.map((t) => {
      const edit = decision.tasks.find((e) => e.id === t.id)
      if (!edit || !waiting.has(t.id)) return t
      changed = true
      return {
        ...t,
        ...(typeof edit.instruction === 'string' && edit.instruction.trim() ? { instruction: edit.instruction.slice(0, 20000) } : {}),
        ...(typeof edit.doneCriteria === 'string' && criteriaOf(edit.doneCriteria).length > 0 ? { doneCriteria: edit.doneCriteria.slice(0, 4000) } : {}),
      }
    })
    return { plan: changed ? { ...plan, tasks } : plan, board }
  }
  const target = board.find((s) => s.taskId === decision.taskId)
  if (!target || target.checkpoint !== 'waiting') return { plan, board }
  // 途中で要ると分かったもの：許す（計画の needs に足し、外した印を消す）か、許さないで、同じ作業を続けさせる
  if (target.accessAsk && (decision.action === 'grant' || decision.action === 'deny' || decision.action === 'continue')) {
    const asked = target.accessAsk.needs
    const grant = decision.action === 'grant'
    const tasks = grant
      ? plan.tasks.map((t) => {
          if (t.id !== decision.taskId) return t
          const revoked = (t.revoked ?? []).filter((n) => !asked.includes(n))
          return { ...t, needs: [...new Set([...(t.needs ?? []), ...asked])], ...(revoked.length > 0 ? { revoked } : { revoked: undefined }) }
        })
      : plan.tasks
    return {
      plan: grant ? { ...plan, tasks } : plan,
      board: board.map((s) =>
        s.taskId === decision.taskId ? { ...s, status: 'rejected', checkpoint: undefined, accessAsk: undefined, reason: grant ? accessGrantedReason(asked) : ACCESS_DENIED_REASON, forced: undefined } : s,
      ),
    }
  }
  if (decision.action === 'grant' || decision.action === 'deny' || decision.action === 'secrets_ok' || decision.action === 'secrets_skip' || decision.action === 'handover' || decision.action === 'handback') return { plan, board }
  if (decision.action === 'redo') {
    return {
      plan,
      board: board.map((s) =>
        s.taskId === decision.taskId
          ? { ...s, status: 'rejected', checkpoint: undefined, rejects: s.rejects + 1, humanRejects: (s.humanRejects ?? 0) + 1, reason: humanRejectReason(decision.notes.slice(0, 4000)), forced: undefined }
          : s,
      ),
    }
  }
  const passed = board.map((s) => (s.taskId === decision.taskId ? { ...s, checkpoint: 'passed' as const } : s))
  if (decision.action === 'continue') return { plan, board: passed }
  const waiting = new Set(board.filter((s) => s.status === 'waiting').map((s) => s.taskId))
  const tasks = plan.tasks.map((t) => {
    const edit = decision.tasks.find((e) => e.id === t.id)
    if (!edit || !waiting.has(t.id)) return t
    return {
      ...t,
      ...(typeof edit.instruction === 'string' && edit.instruction.trim() ? { instruction: edit.instruction.slice(0, 20000) } : {}),
      ...(typeof edit.doneCriteria === 'string' && edit.doneCriteria.trim() ? { doneCriteria: edit.doneCriteria.slice(0, 4000) } : {}),
    }
  })
  return { plan: { ...plan, tasks }, board: passed }
}

/** 止めて見るのを待っている作業があるか */
export const hasCheckpoint = (board: TaskState[]): boolean => board.some((s) => s.checkpoint === 'waiting')

/** 仕上げ（全部の作業を合わせた結果の確認）の記録。画面に、全体の条件の ✓✗ と根拠を出す */
export interface Finishing {
  status: 'running' | 'done' | 'failed'
  /** 全体の完成の条件の判定（合わせた結果で） */
  verdicts?: { criterion: string; met: boolean; evidence: string; human?: boolean }[]
  /** 合わせた結果での、テストの結果 */
  test?: { command: string; passed: boolean; timedOut: boolean; output: string }
  /** 合わせた結果の、変わったファイル */
  files?: string[]
  /** 直す作業（計画に足した作業の id） */
  fixes: string[]
  /** ぶつかった回数 */
  conflicts: number
  /** 直すために回した回数 */
  rounds: number
  /** 仕上げられなかった理由 */
  problem?: string
  /** 全部の作業を、合わせるための作業用のコピー（maic/<実行>/integ）で、合わせ終えた（取り込むのは、これ1つ） */
  merged?: boolean
  /** 合わせた結果の画像（縮小した写し） */
  images?: TaskImage[]
}

export type RecoveryChoice = 'continue' | 'keep' | 'discard'

/** 中断した作業のうち、扱いをまだ選んでいないものがあるか */
/** 仕上げの直す作業のうち、続きから動かすもの（許可への判断で差し戻した・中断から「続きから」を選んだ） */
const leftoverFix = (s: TaskState | undefined): boolean => s?.status === 'rejected' || (s?.status === 'interrupted' && s.recovery === 'continue')

export const hasPendingRecovery =(board: TaskState[]): boolean => board.some((s) => s.status === 'interrupted' && !s.recovery)

/**
 * 中断した作業について、ユーザーの選択をボードに反映する。
 * 「続きから」は、中断のまま印を付ける（実行を再開したときに、続きを頼む）。「残す」「捨てる」は、中止にする。
 */
export function recoverTask(board: TaskState[], taskId: string, choice: RecoveryChoice): TaskState[] {
  return board.map((s) => {
    if (s.taskId !== taskId || s.status !== 'interrupted') return s
    return choice === 'continue' ? { ...s, recovery: choice } : { ...s, status: 'aborted', abortReason: 'stopped', recovery: choice }
  })
}

/** 作業用のコピーとブランチの名前に使う、作業の名前。計画の中の順番で決める（計画の id は、どんな文字でも書けるため） */
export function agentTaskKey(plan: Plan, taskId: string): string {
  return `t${plan.tasks.findIndex((t) => t.id === taskId) + 1}`
}

export const initialBoard = (plan: Plan): TaskState[] =>
  plan.tasks.map((t) => ({ taskId: t.id, status: 'waiting', attempts: 0, rejects: 0 }))

export const hasUnverified = (board: TaskState[]): boolean => board.some((s) => s.status === 'unverified')

export type UnverifiedDecision = 'accept' | 'redo'

/** 確認不能のタスクについて、ユーザーの選択（採用／やり直し）をボードに反映する。 */
export function decideUnverified(board: TaskState[], taskId: string, decision: UnverifiedDecision): TaskState[] {
  return board.map((s) => {
    if (s.taskId !== taskId || s.status !== 'unverified') return s
    return decision === 'accept'
      ? { ...s, status: 'done', acceptedUnverified: true }
      : { ...s, status: 'rejected', rejects: s.rejects + 1, reason: redoUnverifiedReason(s.reason ?? '') }
  })
}

// ---- 席の割り当て ----

export interface ManagerSetup {
  manager: Seat
  workers: Seat[]
  /** 「別の会社のレビュー」の席（選んであるときだけ）。作業者にはならない */
  reviewer?: Seat
}

/**
 * マネージャー席と作業者の席を決める。席が1つだけなら、その席が両方を兼ねる。
 * 「別の会社のレビュー」の席は、作業者から外す（ほかに作業者がいるときだけ）。
 */
export function managerSetup(config: ModeConfig, seats: Seat[]): ManagerSetup | null {
  if (seats.length === 0) return null
  // 新しい「並列」：全部の席が作業者。「マネージャーに任せる」ときの確認役は、チャットの席（無ければ、実行のときに選ぶ）
  if (config.direct) return { manager: seats.find((s) => !isAgentSeat(s)) ?? seats[0], workers: seats }
  const manager = seats.find((s) => s.id === config.managerSeatId) ?? seats[0]
  const others = seats.filter((s) => s.id !== manager.id)
  const picked = others.find((s) => s.id === config.reviewerSeatId && !isAgentSeat(s))
  const reviewer = picked && others.length > 1 ? picked : undefined
  const workers = others.filter((s) => s.id !== reviewer?.id)
  return { manager, workers: workers.length > 0 ? workers : [manager], ...(reviewer ? { reviewer } : {}) }
}

/**
 * 承認後の呼び出し回数。最小は差し戻しなし（作業＋確認）×タスク＋報告。
 * 最大は、全タスクが上限まで差し戻され、確認が毎回1回出し直しになった場合。
 * crossReviews は、「別の会社のレビュー」を受けるタスク（エージェントが担当するタスク）の数。
 */
/** 0.6.14：差し戻しの「どの条件で落ちたか」の印。満たしていない条件の番号と、テストが落ちたか */
export function failKeyOf(verdicts: CriterionVerdict[] | undefined, test?: { passed: boolean }): string {
  const unmet = (verdicts ?? []).flatMap((v, i) => (v.met ? [] : [i + 1]))
  return `${unmet.join(',') || '-'}|${test && !test.passed ? 'test' : ''}`
}

export function countManagerCalls(plan: Plan, maxRejects: number, crossReviews = 0, finishing = false): CallEstimate {
  const n = plan.tasks.length
  // 0.6.14：差し戻しが無制限のときは、既定の回数で見込む
  const rounds = 1 + estimateRejects(maxRejects)
  // 仕上げ：全体の条件の判定（1回）と、作業ノートの書き直し（1回）。直すときは、1回ごとに、直す作業を書く・直す作業と確認・判定し直す
  const finish = finishing ? { min: (plan.overallCriteria?.length ? 1 : 0) + 1, max: 2 + 2 + MAX_FINISH_ROUNDS * (2 + rounds * 2 + 2) } : { min: 0, max: 0 }
  return { min: n * 2 + 1 + crossReviews + finish.min, max: n * rounds * 3 + 1 + crossReviews * rounds + finish.max }
}

/** 「別の会社のレビュー」をする設定か（レビューの席を決めてあるか、作業ごとに自動で選ぶか） */
export const crossReviewOn = (config: ModeConfig, reviewer: Seat | undefined): boolean => !!reviewer || config.autoReview === true

const VENDOR_CYCLE = ['anthropic', 'openai', 'google']

/**
 * 1つの作業の「別の会社のレビュー」をする席を選ぶ。
 * - レビューの席が決めてあり、作業者と違う会社なら、その席
 * - そうでなければ、候補（会社ごとに1つ）のうち、作業者と違う会社のもの。会社の輪で、作業者の会社の次の会社を先にする（その作業のための、会話に無い席を作る）
 * - どれも作業者と同じ会社なら、skipped（その作業は、レビューなし）
 * レビューをしない設定なら null
 */
export function pickReviewer(
  config: ModeConfig,
  reviewer: Seat | undefined,
  choices: ReviewerChoice[],
  kind: AgentKind,
  /** 作業者のモデル（OpenCode・Cursor CLI は、モデルの会社が「作業者の会社」になる） */
  model?: string,
): { seat: Seat } | { skipped: true } | null {
  if (!crossReviewOn(config, reviewer)) return null
  const vendor = agentVendor(kind, model)
  if (reviewer && vendorOfSeat(reviewer) !== vendor) return { seat: reviewer }
  // 会社の輪（Anthropic → OpenAI → Google → Anthropic）で、作業者の会社の「次」の会社から選ぶ。
  // 3社の作業者がいても、レビューが1社に偏らない（Claude Code は OpenAI、Codex は Google、agy は Anthropic が見る）
  const at = VENDOR_CYCLE.indexOf(vendor)
  const rank = (v: string): number => {
    const i = VENDOR_CYCLE.indexOf(v)
    return i < 0 || at < 0 ? VENDOR_CYCLE.length : (i - at + VENDOR_CYCLE.length) % VENDOR_CYCLE.length
  }
  const choice = choices
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => c.vendor !== vendor)
    .sort((x, y) => rank(x.c.vendor) - rank(y.c.vendor) || x.i - y.i)[0]?.c
  if (!choice) return { skipped: true }
  return {
    seat: {
      id: `review:${choice.providerId}:${choice.modelId}`,
      // 表示名は、モデルの名前（指摘の見出しと、作業ボードに出る）
      name: choice.modelId,
      providerId: choice.providerId,
      modelId: choice.modelId,
      ...(reviewer?.role ? { role: reviewer.role } : {}),
    },
  }
}

/** 0.5.6：差し戻しで作業者に渡す、確認の画面の写しの数の上限と、エージェントの作業用のコピーで置く場所（Rust の SHOTS_DIR と同じ） */
export const MAX_REDO_SHOTS = 4
export const REDO_SHOTS_DIR = '.maic-shots'

/** 0.6.5（ISSUES 44）：作業用のコピーに置ける、添付の画像の種類 */
const PLACEABLE_IMAGE = ['image/png', 'image/jpeg', 'image/webp']

/** 添付の画像を置くときの名前（写しと重ならないように、attach- を頭に付ける） */
export function attachmentFileName(ref: Pick<AttachmentRef, 'name' | 'mime'>, index: number): string {
  const base = (ref.name.split(/[\\/]/).pop() ?? 'image').replace(/\.[a-z0-9]+$/i, '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 40) || 'image'
  const ext = ref.mime === 'image/png' ? 'png' : ref.mime === 'image/webp' ? 'webp' : 'jpg'
  return `attach-${index + 1}-${base}.${ext}`
}

/** 作業用のコピーに置く、写しのファイルの名前（英数字と - _ . だけ。順の番号を頭に付けて、重ならないように） */
export function shotFileName(shot: TaskImage, index: number): string {
  const base = (shot.name.split(/[\\/]/).pop() ?? 'shot').replace(/\.[a-z0-9]+$/i, '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 50) || 'shot'
  const ext = shot.ref.mime === 'image/png' ? 'png' : shot.ref.mime === 'image/webp' ? 'webp' : 'jpg'
  return `${index + 1}-${base}.${ext}`
}

/**
 * 0.5.6：確認する席の名刺（動かして確かめられるか）。マネージャーと、レビューの席（決めてあれば）か、作業ごとに選ぶ候補（会社ごとに1つ）
 */
function checkerCards(ctx: RunContext, config: ModeConfig, manager: Seat, reviewer: Seat | undefined): (SeatCard & { role: 'manager' | 'reviewer' })[] {
  const out: (SeatCard & { role: 'manager' | 'reviewer' })[] = [{ ...ctx.card(manager), role: 'manager' }]
  if (!crossReviewOn(config, reviewer)) return out
  const seats: Seat[] = reviewer
    ? [reviewer]
    : ctx.reviewers.slice(0, 3).map((c) => ({ id: `review:${c.providerId}:${c.modelId}`, name: c.modelId, providerId: c.providerId, modelId: c.modelId }))
  return [...out, ...seats.map((s) => ({ ...ctx.card(s), role: 'reviewer' as const }))]
}

/** 計画の中で、「別の会社のレビュー」を受けるタスクの数（作業者と違う会社を選べないものも数える。多めの見積もり） */
export function countCrossReviews(plan: Plan, config: ModeConfig, seats: Seat[]): number {
  const setup = managerSetup(config, seats)
  if (!setup || !crossReviewOn(config, setup.reviewer)) return 0
  return plan.tasks.filter((t) => seats.some((s) => s.id === t.seatId && isAgentSeat(s))).length
}

const system = (seat: Seat, instruction: string): string => [seat.role?.trim(), instruction].filter(Boolean).join('\n\n')

const hostMessage = (text: string): ChatMessage => ({ role: 'user', content: `${speakerLabel(LABEL_HOST)}\n${text}` })

// ---- 1. 計画 ----

/** 0.6.13（C）：自前の画像の機能を持つエージェントの、その画像の会社 */
const AGENT_OWN_IMAGE_VENDOR: Partial<Record<AgentKind, string>> = { codex: 'openai' }

/**
 * 0.6.13（C・ISSUES 325）：作業ごとの画像のモデルを決める。
 * - 計画に書いた名前が、選べるモデルに無ければ、消す
 * - 計画に無く、設定で画像のモデルを選んでいない（空の）とき、依頼の文が会社を指していて、その会社のモデルがあれば、それにする
 * - 依頼の文が指す会社のモデルが無ければ、imageAsked.missing（承認の画面で知らせる。黙って別の会社にしない）
 * - 自前の画像の機能を持つエージェント（Codex＝OpenAI）で、依頼の文が別の会社を指していれば、アプリのキーの道具（imageTool "app"）で作らせる
 */
export function pickImageModels(plan: Plan, images: { choices: ImageChoice[]; chosen: boolean }, request: string, cards: SeatCard[] = []): Plan {
  const { choices, chosen } = images
  const imageTasks = plan.tasks.filter((t) => t.needs?.includes('image'))
  if (imageTasks.length === 0 || choices.length === 0) return plan
  const vendor = requestedImageVendor(request)
  const byVendor = vendor ? choices.find((c) => c.vendor === vendor) : undefined
  const tasks = plan.tasks.map((t) => {
    if (!t.needs?.includes('image')) return t
    const card = cards.find((c) => c.seatId === t.seatId)
    const own = card?.kind === 'agent' && card.image?.via === 'agent' && card.appGen?.image && card.agentKind ? AGENT_OWN_IMAGE_VENDOR[card.agentKind] : undefined
    const viaApp = (task: PlanTask): PlanTask => (own && byVendor && own !== byVendor.vendor && task.imageModel === byVendor.key ? { ...task, imageTool: 'app' } : task)
    if (t.imageModel && choices.some((c) => c.key === t.imageModel)) return viaApp(t)
    const { imageModel: _bad, ...rest } = t
    return !chosen && byVendor ? viaApp({ ...rest, imageModel: byVendor.key }) : rest
  })
  return { ...plan, tasks, imageChoices: choices, ...(vendor ? { imageAsked: { vendor, missing: !byVendor } } : {}) }
}

export type PlanOutcome =
  /** 0.6.15：open があれば、計画の代わりに、開く・止めるだけを頼まれた（plan は空。entryId は、その返事の発言） */
  | { ok: true; plan: Plan; open?: PlanOpen & { entryId: string } }
  | { ok: false; outcome: Exclude<RunOutcome, 'completed'>; error?: PlanError; message?: string }

/**
 * マネージャー席に計画をJSONで出させる。読めなければ1回だけ出し直させる。
 * ここでは作業を始めない（承認はエンジンの外で待つ）。
 */
export async function planWithManager(ctx: RunContext, config: ModeConfig, extras: { note?: WorkNote; previous?: string[]; files?: string[]; excerpts?: FileExcerpt[]; unintegrated?: boolean; open?: boolean } = {}): Promise<PlanOutcome> {
  const setup = managerSetup(config, ctx.seats)
  if (!setup) return { ok: false, outcome: 'failed', message: 'no_seats' }
  const { manager, workers, reviewer } = setup
  // ユーザーの添付の名前。マネージャーは、どのタスクの作業者に渡すかを、計画に書く
  const attachmentNames = userAttachments(ctx.transcript).map((a) => a.name)
  // 部下の名刺（会社・モデル・種類・使える機能・役割）と、チーム全体の決まり
  const cards = workers.map((w) => ctx.card(w))
  // 全体の完成の条件（overallCriteria）は、必ず書かせる。前の実行の成果物は、一覧にある名前だけを読む
  const parseOptions = { overall: true, previous: extras.previous ?? [] }
  const team = {
    parallel: config.parallel ? ctx.taskLimit : 1,
    budgetUsd: ctx.budgetUsd,
    crossReview: crossReviewOn(config, reviewer) && workers.some(isAgentSeat),
  }
  const step: Step = {
    id: 'plan',
    seatIds: [manager.id],
    order: 'sequential',
    context: { type: 'transcript', view: 'all' },
    instruction: [
      planInstruction(cards, attachmentNames, team, {
        note: noteText(extras.note),
        previous: extras.previous,
        files: extras.files,
        excerpts: extras.excerpts,
        unintegrated: extras.unintegrated,
        imageChoices: ctx.imageChoices().choices,
      }),
      // 0.6.15：開く・止めるだけの頼みは、計画の代わりに open に書かせる（作業場所のある会話だけ）
      ...(extras.open ? [PLAN_OPEN_NOTE] : []),
    ].join('\n\n'),
    cue: PLAN_CUE,
    jsonSchema: extras.open ? PLAN_OPEN_SCHEMA : PLAN_SCHEMA,
    kind: 'plan',
    attempt: 1,
  }
  const messages = buildMessages({
    seat: manager,
    transcript: ctx.transcript,
    view: 'all',
    instruction: step.instruction,
    cue: step.cue,
  })
  const entry = await ctx.call(step, manager, messages)
  if (!entry) return { ok: false, outcome: ctx.haltReason() }
  if (entry.status === 'aborted') return { ok: false, outcome: 'stopped' }
  if (entry.status !== 'done') return { ok: false, outcome: 'failed', message: entry.error }
  const open = extras.open ? readPlanOpen(entry.content) : undefined
  if (open) return { ok: true, plan: { tasks: [] }, open: { ...open, entryId: entry.id } }
  let parsed = parsePlan(entry.content, workers, attachmentNames, parseOptions)
  let last = { messages, content: entry.content }

  if (!parsed.ok) {
    // JSONとして読めなければ、1回だけ出し直させる
    const retryMessages: ChatMessage[] = [...messages, { role: 'assistant', content: entry.content }, hostMessage(planRetryCue(planErrorText(parsed.error)))]
    const retry = await ctx.call({ ...step, id: 'plan-retry', attempt: 2 }, manager, retryMessages)
    if (!retry) return { ok: false, outcome: ctx.haltReason() }
    if (retry.status === 'aborted') return { ok: false, outcome: 'stopped' }
    if (retry.status !== 'done') return { ok: false, outcome: 'failed', message: retry.error }
    parsed = parsePlan(retry.content, workers, attachmentNames, parseOptions)
    if (!parsed.ok) return { ok: false, outcome: 'failed', error: parsed.error }
    last = { messages: retryMessages, content: retry.content }
  }

  // 要る機能（needs）と、割り振った作業者の名刺を、突き合わせる。足りなければ、どこが足りないかを書いて、1回だけ出し直させる。
  // それでも合わなければ、その計画のまま承認の画面に出す（画面が、その作業に注意を出し、人が作業者を替えられる）
  const gaps = needGaps(parsed.plan.tasks, cards)
  if (gaps.length > 0 && ctx.gate() === 'ok') {
    const fixMessages: ChatMessage[] = [...last.messages, { role: 'assistant', content: last.content }, hostMessage(planNeedsCue(gapText(gaps)))]
    const fix = await ctx.call({ ...step, id: 'plan-needs', attempt: 3 }, manager, fixMessages)
    if (fix?.status === 'aborted') return { ok: false, outcome: 'stopped' }
    const fixed = fix?.status === 'done' ? parsePlan(fix.content, workers, attachmentNames, parseOptions) : undefined
    // 出し直した計画が読めて、足りない機能が減っていれば、そちらを使う
    if (fixed?.ok && needGaps(fixed.plan.tasks, cards).length <= gaps.length) parsed = fixed
  }
  // 0.5.6：動かして確かめることがあれば、確認する席（マネージャーと、レビューの席か、作業ごとに選ぶ候補）が動かして確かめられるかを、承認の画面に出す
  const checkers = parsed.plan.tasks.some((t) => (t.playChecks ?? []).length > 0) ? checkerCards(ctx, config, manager, reviewer) : []
  // 0.6.13（C）：作業ごとの画像のモデル（計画の名前を確かめ、依頼の文が会社を指していれば、その会社のモデルにする）
  const request = [...ctx.transcript].reverse().find((e) => e.seatId === null)?.content ?? ''
  const images = pickImageModels(parsed.plan, ctx.imageChoices(), request, cards)
  return { ok: true, plan: { ...images, cards, ...(checkers.length > 0 ? { checkers } : {}) } }
}

// ---- 3〜5. 作業・確認・最終報告 ----

export interface ExecutePlanOptions {
  plan: Plan
  config: ModeConfig
  /** ユーザーの元の依頼（最終報告に渡す） */
  request: string
  /** 途中から再開するときの作業ボード（確認不能のタスクにユーザーが答えたあと） */
  board?: TaskState[]
  /**
   * エージェントだけで実行する（「効果を測る」の A）：マネージャーの確認も、別の会社のレビューも、最終報告も、しない。
   * エージェントの作業が終わったら、そのまま完了にする
   */
  solo?: boolean
  /**
   * 「別の会社のレビュー」の席が無いとき、マネージャー席が、差分のレビュー（指摘の一覧）もする。そのあと、いつもの確認（合否）をする。
   * 比較検証の「X が書いて、Y がレビューする」で使う（Y がマネージャー席。書き手と同じ会社のモデルでも、よい）
   */
  reviewByManager?: boolean
  /** 最終報告を書かない（作業が1つだけで、報告が要らない実行。比較検証で使う） */
  noReport?: boolean
  /**
   * 0.6.65：人が見ていない実行（決まった時間）。報告の前に、終わっていない作業（失敗で止まったもの）を、もう一度だけやる
   * （人が止めたもの・予算で止まったものは、やらない）
   */
  unattended?: boolean
  /** 0.6.65：この実行の途中で、人が全体（マネージャー）に伝えたこと。最終報告で、1つずつ、どうしたかを書かせる */
  interjections?: () => string[]
  /** この実行で、作業ノートをもう書き直した（続きから動かしたとき。書き直さない。ISSUES 229） */
  noteWritten?: boolean
  /**
   * 人が分けた作業を、そのまま動かす（新しい「並列」）：マネージャーの確認・別の会社のレビュー・仕上げ・最終報告をしない。
   * 作業が終わったら、そのまま完了にする（solo と同じ）。取り込みは、いままでどおり（ぶつかったら止まる）
   */
  direct?: boolean
  /**
   * 新しい「並列」で、終わった作業を、あとから見直す：cross＝別の会社にレビューしてもらう（指摘を出すだけ）／
   * manager＝マネージャーに任せる（確認して、不合格なら、いつもどおり差し戻す）。その作業だけを動かす。diff は、その作業の差分
   */
  followUp?: { taskId: string; kind: 'cross' | 'manager'; diff?: string }
  /** 作業ノート：作業者に渡す「決めたこと」と、実行の終わりに書き直すノート（マネージャー型だけ） */
  note?: WorkNote
  /** 前の実行の成果物（計画の previous に名前が書かれたものを、参考として渡す） */
  previous?: { name: string; deliverable: string }[]
  /** 止めて見たところでの、人の判断を、実行の途中で受け取る窓口 */
  checkpoints?: CheckpointInbox
  /** 作業場所の主なファイルの中身（直す作業の指示を書くときに渡す。0.6.0・ISSUES 238） */
  excerpts?(): Promise<FileExcerpt[]>
  /** 0.6.0：作業場所の設定を、作業者に読ませる（指示のファイルを自分では読まない CLI に、読むように頼む） */
  projectConfig?: boolean
  onBoard?(board: TaskState[]): void
  /** 計画が変わった（直す作業を足した・残りの計画を人が変えた） */
  onPlan?(plan: Plan): void
  /** 仕上げの進み具合 */
  onFinishing?(finishing: Finishing): void
  /** マネージャーが書き直した作業ノート */
  onNote?(note: WorkNote): void
}

/** needs_decision = 確認不能のタスクがあるか、止めて見る作業があり、ユーザーの判断を待つ（実行は終わっていない） */
export type ExecuteOutcome = RunOutcome | 'needs_decision'

export interface ExecutePlanResult {
  outcome: ExecuteOutcome
  board: TaskState[]
  /** 0.6.65：最終報告のときに、終わっていなかった作業（アプリが数えたもの。報告に書かれたかを、呼んだ側で確かめる） */
  unfinished?: UnfinishedTask[]
  /** 実行のあいだに変わった計画（直す作業を足した、など） */
  plan?: Plan
  finishing?: Finishing
}

/** 仕上げで、直すために回す回数の上限 */
export const MAX_FINISH_ROUNDS = 3
/** 0.6.65：人の話しかけから、1つの実行に足せる作業の数 */
export const MAX_ADDED_TASKS = 10

/** 0.6.65：人が見ていない実行で、報告の前に、終わっていない作業をやり直す回数 */
export const UNATTENDED_RETRIES = 1

/** 0.6.65：最終報告のときに、終わっていなかった作業 */
export interface UnfinishedTask {
  taskId: string
  status: TaskStatus
  reason?: string
}

/** 終わっていない作業（完了でないもの）。理由は、止まった訳かエラー */
export function unfinishedTasks(board: TaskState[]): UnfinishedTask[] {
  return board
    .filter((s) => s.status !== 'done')
    .map((s) => ({ taskId: s.taskId, status: s.status, ...(s.abortReason || s.error ? { reason: [s.abortReason, s.error].filter(Boolean).join('：').slice(0, 300) } : {}) }))
}

/** 報告の文に、終わっていない作業の全部が書かれているか（作業の番号が出ているか）。書かれていないものを返す */
export function missingFromReport(report: string, unfinished: UnfinishedTask[]): UnfinishedTask[] {
  return unfinished.filter((u) => !new RegExp(`(^|[^A-Za-z0-9_-])${u.taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_-])`).test(report))
}

/** 承認された計画を実行する：作業 → マネージャーの確認（不合格なら差し戻し）→ 最終報告。 */
export async function executePlan(ctx: RunContext, options: ExecutePlanOptions): Promise<ExecutePlanResult> {
  const { config, request } = options
  // 計画は、実行のあいだに変わる（直す作業を足す・止めて見たところで、残りの計画を人が変える）
  let plan: Plan = { ...options.plan, tasks: [...options.plan.tasks] }
  // マネージャーの確認をしない実行（「効果を測る」の A と、新しい「並列」）
  const solo = options.solo === true || options.direct === true
  // ユーザーの添付（計画に名前が書かれたものだけが、そのタスクの作業者に渡る）
  const attachments = userAttachments(ctx.transcript)
  const setup = managerSetup(config, ctx.seats)
  if (!setup) return { outcome: 'failed', board: [] }
  const { reviewer } = setup
  // 確認役。新しい「並列」で、チャットの席が無いときは、「マネージャーに任せる」作業のときに、ほかの会社のモデルから選ぶ
  let manager = setup.manager
  const follow = options.followUp
  /** その作業を、マネージャーの確認なしで終えるか（「マネージャーに任せる」作業だけ、確認する） */
  const isSolo = (taskId: string): boolean => solo && !(follow?.kind === 'manager' && follow.taskId === taskId)
  // 0.6.14：無制限（UNLIMITED）は Infinity。合格するまで差し戻す
  const maxRejects = limitValue(clampRejects(config.maxRejects))
  const strictness: Strictness = config.strictness ?? 'normal'
  // 0.6.35：前の回で、人が引き継いだまま止まった作業は、引き継ぎの印を外す（その回のターミナルの待ちは、もう無い）
  const board = new Map<string, TaskState>((options.board ?? initialBoard(plan)).map((s) => [s.taskId, { ...s, handover: undefined }]))
  for (const t of plan.tasks) if (!board.has(t.id)) board.set(t.id, { taskId: t.id, status: 'waiting', attempts: 0, rejects: 0 })
  const taskById = (id: string): PlanTask | undefined => plan.tasks.find((t) => t.id === id)
  const snapshot = (): TaskState[] => plan.tasks.map((t) => ({ ...board.get(t.id)! }))
  const setPlan = (next: Plan): void => {
    plan = next
    options.onPlan?.(plan)
  }
  // 作業者に自動で渡すのは、作業ノートの「決めたこと」だけ
  const decisions = options.note?.decisions.trim() ?? ''
  const previousFor = (task: PlanTask): { name: string; deliverable: string }[] => (options.previous ?? []).filter((p) => task.previous?.includes(p.name))
  /** チャットの作業者が作った画像を、計画で決めた場所（imageFiles）に置くための一覧 */
  const chatPlaces = (id: string): (PlaceFile & { from: string })[] => {
    const task = taskById(id)
    const state = board.get(id)
    if (!task || !state || state.agent || state.status !== 'done') return []
    const sources = (state.images ?? []).flatMap((i) => (i.source ? [i.source] : []))
    const paths = imagePlaces(task, sources.map((s) => s.mime))
    const images = sources.map((s, i) => ({ path: paths[i], attachment: s.id, from: id }))
    // 0.6.10（A）：その席の置き場で作った・落としたファイル（置き場の中の場所から写す。置く場所は、置き場と同じ形）。
    // 0.6.11：内蔵ブラウザで落としたファイル（assets/downloads/）は、計画で決めた場所（imageFiles の、画像で使っていない残り）のうち、
    // 同じ種類（拡張子）の場所に、落とした順に置く（例：Tripo のサイトで落とした glb を assets/models/chest.glb に）。当てる場所が無ければ、置き場と同じ形
    const free = (task.imageFiles ?? []).slice(images.length).filter((p) => !images.some((i) => i.path === p))
    const seat = (state.seatFiles ?? [])
      .filter((f) => !images.some((i) => i.path === f.place))
      .map((f) => {
        const at = f.place.startsWith(DOWNLOADS_DIR) ? free.findIndex((p) => extOf(p) !== '' && extOf(p) === extOf(f.place)) : -1
        const path = at >= 0 ? free.splice(at, 1)[0] : f.place
        return { path, attachment: f.path, seat: id, from: id }
      })
    return [...images, ...seat]
  }
  /** 0.6.10（A）：API キーの席の置き場に写す、人の添付の画像と、前の作業の成果物（チャットの作業者の画像・置き場のファイル、エージェントの作業の画像・3D など） */
  const seatInputs = (task: PlanTask): PlaceFile[] => {
    // 計画でその作業に渡した、人の添付の画像も（assets/attach-番号-名前）
    const attached = taskAttachments(task, attachments).filter((r) => r.kind === 'image' && PLACEABLE_IMAGE.includes(r.mime))
    const out: PlaceFile[] = [...attached.map((r, i) => ({ path: `assets/${attachmentFileName(r, i)}`, attachment: r.id })), ...task.dependsOn.flatMap(chatPlaces).map(placeOf)]
    for (const id of task.dependsOn) {
      const agent = board.get(id)?.agent
      if (!agent?.branch || board.get(id)?.status !== 'done') continue
      const made = (agent.access?.gen ?? []).flatMap((g) => g.files)
      for (const f of [...new Set([...agent.files, ...made])].filter(isMediaFile).slice(0, 20)) out.push({ path: f, attachment: f, agent: agent.key })
    }
    return out.filter((f, i) => out.findIndex((g) => g.path === f.path) === i).slice(0, 30)
  }

  const update = (taskId: string, patch: Partial<TaskState>): void => {
    const cur = board.get(taskId)!
    if (patch.status && patch.status !== cur.status && !canTransitionTask(cur.status, patch.status)) {
      throw new Error(`illegal task transition: ${cur.status} -> ${patch.status}`)
    }
    board.set(taskId, { ...cur, ...patch })
    options.onBoard?.(snapshot())
  }
  const abort = (taskId: string, abortReason: AbortReason, error?: string): void =>
    update(taskId, { status: 'aborted', abortReason, error })
  /**
   * エージェントの作業を確かめるときは、その作業用のコピーを、確かめる席に読むだけで見せる（契約で動く席だけが使う）。
   * 0.5.2：本物で試したら、契約の席の確かめ役が、自分の空のフォルダを探して「ファイルが無い」と差し戻していた
   */
  const agentWorktree = (taskId: string): { integrationRun?: string; reviewTask?: string } => {
    const key = board.get(taskId)?.agent?.key
    return key ? { integrationRun: ctx.runId, reviewTask: key } : {}
  }

  // ---- 0.5.5「動かして確かめる」 ----
  /** 動かして確かめている作業（作業の id → 始めた check） */
  const checks = new Map<string, { id: string; url: string; browser: string }>()
  /** 動かして確かめたときの画面の写し（作業の id → 「呼び出しの ID/shot-N.png」） */
  const shotRefs = new Map<string, string[]>()
  /** 確認の前に、その作業用のコピーを動かす（動かして確かめることがあり、確認する席が使えるときだけ） */
  const startCheck = async (task: PlanTask, key: string, critic: Seat | undefined): Promise<void> => {
    if ((task.playChecks ?? []).length === 0) return
    shotRefs.delete(task.id)
    if (!ctx.canPlayCheck(manager) && !ctx.canPlayCheck(critic)) {
      update(task.id, { playCheck: { status: 'skipped', reason: 'check_seat' } })
      return
    }
    const started = await ctx.playCheckStart(key)
    if ('error' in started) {
      update(task.id, { playCheck: { status: 'skipped', reason: started.error } })
      return
    }
    checks.set(task.id, started)
    update(task.id, { playCheck: { status: 'checking', url: started.url, browser: started.browser } })
  }
  /** 確かめ終えた：動かしたものを止め、使ったブラウザを閉じる。撮った写しを、カードに出せる形にする */
  const finishCheck = async (taskId: string, results?: CriterionVerdict[], failed?: string): Promise<void> => {
    const check = checks.get(taskId)
    if (!check) return
    checks.delete(taskId)
    await ctx.playCheckStop(check.id)
    // カードに出せる写しの数には限りがあるので、あとの確認（マネージャーの判定）の写しを先に、前の確認（別の会社のレビュー）の写しを後に並べる
    // （0.5.5 の本物の試しで、レビューの写しだけで埋まり、判定の根拠の写しが出なかったのを見て直した）
    const groups = new Map<string, string[]>()
    for (const ref of shotRefs.get(taskId) ?? []) groups.set(ref.split('/')[0], [...(groups.get(ref.split('/')[0]) ?? []), ref])
    const refs = [...groups.values()].reverse().flat()
    const shots = refs.length > 0 ? await ctx.taskImages({ shots: { runId: ctx.runId, refs } }) : []
    const prev = board.get(taskId)?.playCheck
    // failed：動かして確かめたが、確認の答えが読めなかった（写しは残す。確認は、計画の完成の条件だけで続けた）
    const done: PlayCheckState = failed ? { ...prev, status: 'skipped', reason: failed, results: undefined } : { ...prev, status: 'checked', ...(results ? { results } : {}) }
    update(taskId, { playCheck: { ...done, ...(shots.length > 0 ? { shots } : {}) } })
  }
  /** その席の呼び出しに、動かして確かめるブラウザを渡すか */
  const checkFor = (taskId: string, seat: Seat): { id: string; url: string; browser: string } | undefined => (ctx.canPlayCheck(seat) ? checks.get(taskId) : undefined)
  const keepShots = (taskId: string, shots: string[] | undefined): void => {
    if (shots?.length) shotRefs.set(taskId, [...(shotRefs.get(taskId) ?? []), ...shots])
  }

  /**
   * 「別の会社のレビュー」：作業者と違う会社のモデルの席に、エージェントの差分を見直させる。
   * 指摘は、マネージャーの確認に添える。読み取れなかったときは、返ってきた文面を、そのまま1つの指摘として扱う。
   */
  const crossReview = async (
    task: PlanTask,
    seat: Seat,
    deliverable: string,
    diff: string,
    attempt: number,
  ): Promise<{ findings: string[]; summary: string } | { halted: AbortReason; error?: string }> => {
    // 差分に画像があれば、画像として添える（見直す席が読めるときだけ）
    const made = board.get(task.id)?.images ?? []
    const images = seenImages(made)
    const visible = images.length > 0 && ctx.canSeeImage(seat, images[0].ref)
    const others = unseenMedia(made)
    const imageNote = [
      images.length === 0 ? '' : visible ? reviewImagesNote(images.map((i) => i.name), true) : `## 成果物の画像\n画像のファイルがありますが、あなたには見えません。画像の中身は、見直さなくてかまいません。`,
      others.length > 0 ? `## 成果物の音・3D・動画\n${others.map((i) => `- ${i.name}`).join('\n')}\nあなたには聞けない・見えないので、中身は見直さなくてかまいません。` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const check = checkFor(task.id, seat)
    const messages: ChatMessage[] = [
      { role: 'system', content: system(seat, CROSS_REVIEW_INSTRUCTION) },
      {
        role: 'user',
        // 0.6.0（A）：人が作業中に作業者へ直接伝えたことも、依頼の一部として渡す（渡さないと、範囲の外の変更と言われる。0.6.0 の試し）
        content: [crossReviewBrief(task, deliverable, diff), imageNote, check ? playCheckCrossNote(check.url, check.browser, task.playChecks ?? []) : '', reviewDirectNote(board.get(task.id)?.direct ?? [])].filter(Boolean).join('\n\n'),
        ...(visible ? { attachmentRefs: images.map((i) => i.ref) } : {}),
      },
    ]
    const entry = await ctx.call(
      {
        id: `xreview-${task.id}-${attempt}`,
        seatIds: [seat.id],
        order: 'sequential',
        context: { type: 'brief', messages },
        jsonSchema: CROSS_REVIEW_SCHEMA,
        kind: 'review',
        taskId: task.id,
        attempt,
        ...agentWorktree(task.id),
        ...(check ? { playCheck: check.id, checkLabel: checkLabel(task.id, 'xreview', attempt) } : {}),
      },
      seat,
      messages,
    )
    keepShots(task.id, entry?.shots)
    if (!entry) return { halted: ctx.haltReason() }
    if (entry.status !== 'done') return { halted: entry.status === 'aborted' ? 'stopped' : 'error', error: entry.error }
    return parseCrossReview(entry.content) ?? { findings: entry.content.trim() ? [entry.content.trim()] : [], summary: '' }
  }

  /** マネージャーに確認させる。読めなければ1回だけ出し直させ、それでも読めなければ null。 */
  const review = async (
    task: PlanTask,
    deliverable: string,
    attempt: number,
  ): Promise<{ review: ReturnType<typeof parseReview>; raw: string; criteria: string[]; played: boolean; checkFailed?: boolean } | { halted: AbortReason; error?: string }> => {
    // 動かして確かめる：確認する席がブラウザを使えるときは、動かして確かめることを、完成の条件の後ろに足して、1つずつ判定させる
    const check = checkFor(task.id, manager)
    const plays = check ? (task.playChecks ?? []) : []
    const criteria = [...criteriaOf(task.doneCriteria), ...plays.map((c) => `${PLAY_CHECK_MARK}${c}`)]
    const { messages, humanAllowed } = reviewMessages(task, deliverable, criteria, check)
    const step: Step = {
      id: `review-${task.id}-${attempt}`,
      seatIds: [manager.id],
      order: 'sequential',
      context: { type: 'brief', messages },
      jsonSchema: REVIEW_SCHEMA,
      kind: 'review',
      taskId: task.id,
      attempt,
      ...agentWorktree(task.id),
      ...(check ? { playCheck: check.id, checkLabel: checkLabel(task.id, 'review', attempt) } : {}),
    }
    const played = !!check
    const first = await ctx.call(step, manager, messages)
    keepShots(task.id, first?.shots)
    if (!first) return { halted: ctx.haltReason() }
    // 0.6.5（通しの試し）：確認の返事が空のとき（動かして確かめて、道具の回数の上限まで使い、答えを書かずに終わった など）は、
    // 読めなかった返事と同じく、1回だけ出し直させる（前は、実行が失敗になり、確かめた写しも判定も、むだになった）
    const empty = first.status === 'error' && /^empty_reply\b/.test(first.error ?? '')
    if (first.status !== 'done' && !empty) return { halted: first.status === 'aborted' ? 'stopped' : 'error', error: first.error }
    const parsed = empty ? null : parseReview(first.content, criteria.length, strictness, humanAllowed)
    // 動かして確かめない確認では、画面で確かめる条件を、人が確かめる条件に回す（直しの理由にしない。ISSUES 238）
    if (parsed) return { review: check ? parsed : deferScreenCriteria(parsed, criteria, strictness, SCREEN_NOT_PLAYED), raw: first.content, criteria, played }

    // 出し直しでは、動かして確かめさせない（読めなかった返事を、形だけ直させる）。
    // 動かして確かめた返事が読めなかったとき（回数の上限で、答えを書かずに終わった など）は、ブラウザ無しでは動かして確かめることを判定できないので、
    // 計画の完成の条件だけで判定し直させ、動かして確かめたことは「確かめられなかった」にする（0.5.5 の本物の試しで、ここから、むだな差し戻しが出たのを見て直した）
    const retryCriteria = check ? criteriaOf(task.doneCriteria) : criteria
    const retryBase = check ? reviewMessages(task, deliverable, retryCriteria, undefined).messages : messages
    const retryMessages: ChatMessage[] = [
      ...retryBase,
      // 空の返事は、そのままでは送れない会社があるので、空だったことを書く
      { role: 'assistant', content: first.content.trim() || '（答えを書かずに終わりました）' },
      { role: 'user', content: check ? `${PLAY_CHECK_NO_ANSWER_CUE}\n${REVIEW_RETRY_CUE}` : REVIEW_RETRY_CUE },
    ]
    const retry = await ctx.call({ ...step, id: `${step.id}-retry`, playCheck: undefined }, manager, retryMessages)
    if (!retry) return { halted: ctx.haltReason() }
    if (retry.status !== 'done') return { halted: retry.status === 'aborted' ? 'stopped' : 'error', error: retry.error }
    const reparsed = parseReview(retry.content, retryCriteria.length, strictness, humanAllowed || retryCriteria.some(isScreenCriterion))
    return {
      review: reparsed ? deferScreenCriteria(reparsed, retryCriteria, strictness, check ? SCREEN_CHECK_FAILED : SCREEN_NOT_PLAYED) : reparsed,
      raw: retry.content,
      criteria: retryCriteria,
      played: false,
      ...(check ? { checkFailed: true } : {}),
    }
  }

  /** 確認の指示（criteria は、判定させる条件。check があれば、動かして確かめる手順を添える） */
  function reviewMessages(task: PlanTask, deliverable: string, criteria: string[], check: { url: string; browser: string } | undefined): { messages: ChatMessage[]; humanAllowed: boolean } {
    const plays = criteria.filter((c) => c.startsWith(PLAY_CHECK_MARK)).length
    // 成果物に画像があれば、画像として添える。確認する側が画像を読めなければ、画像の中身でしか確かめられない条件を、人に回させる
    const made = board.get(task.id)?.images ?? []
    const images = seenImages(made)
    const sounds = unseenMedia(made).map((i) => i.name)
    const visible = images.length > 0 && ctx.canSeeImage(manager, images[0].ref)
    const brief = reviewBrief(task, deliverable, request, criteria, plan.tasks.filter((t) => t.id !== task.id))
    const direct = board.get(task.id)?.direct ?? []
    // 動かして確かめない確認：画面で確かめる条件は、判定させずに、人に回させる
    const screens = check ? [] : criteria.map((c, i) => (isScreenCriterion(c) ? i + 1 : 0)).filter((n) => n > 0)
    const messages: ChatMessage[] = [
      { role: 'system', content: system(manager, reviewInstruction(strictness)) },
      // 元の依頼も渡す（条件だけでなく、依頼に照らして、抜け・誤り・質を見るため）。
      // ほかのタスクの受け持ちを、このタスクの抜けとして差し戻さないよう、ほかのタスクも添える
      {
        role: 'user',
        content: [
          brief,
          reviewImagesNote(images.map((i) => i.name), visible),
          reviewMediaNote(sounds),
          made.length > 0 ? reviewPlacementNote(task.imageFiles ?? []) : '',
          check && plays > 0 ? playCheckReviewNote(check.url, check.browser, criteria.length - plays + 1, criteria.length) : '',
          screens.length > 0 ? screenCriteriaNote(screens) : '',
          direct.length > 0 ? reviewDirectNote(direct) : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        ...(visible ? { attachmentRefs: images.map((i) => i.ref) } : {}),
      },
    ]
    return { messages, humanAllowed: (images.length > 0 && !visible) || sounds.length > 0 || screens.length > 0 }
  }

  /**
   * エージェントに、1回ぶんの作業をさせる。終わったら、作業ボードに結果を書き、マネージャーの確認に渡す文章を返す。
   * 始められなかった・止まった・失敗したときは、タスクを中止にして null を返す。
   */
  const agentWork = async (
    task: PlanTask,
    worker: Seat,
    kind: AgentKind,
    attempt: number,
    inputs: { id: string; deliverable: string }[],
    /** 差し戻しの理由（最初の作業では undefined） */
    redoReason: string | undefined,
    /** 中断した作業の続きか */
    interrupted: boolean,
    /** 0.5.6：差し戻しの理由に使った、確認の画面の写し（作業用のコピーに、読むだけで置く） */
    redoShots: TaskImage[] = [],
  ): Promise<{ content: string; reviewInput: string } | null> => {
    const key = agentTaskKey(plan, task.id)
    const before = board.get(task.id)!.agent
    // 作業用のコピーができるので、ここで控えておく（止まっても、あとで片付けられるように）
    update(task.id, { agent: { files: [], additions: 0, deletions: 0, ...before, kind, key }, activity: undefined, touched: undefined })
    // 先行タスクのうち、エージェントが担当したものは、そのブランチから続ける。仕上げの直す作業は、合わせた結果から続ける
    const dependsOn = task.fix ? [INTEGRATION_KEY] : task.dependsOn.filter((id) => board.get(id)?.agent?.branch).map((id) => agentTaskKey(plan, id))
    // 先行の作業（チャットの作業者）が作った画像を、計画で決めた場所に置く（最初の作業のときだけ）
    const places = task.fix ? [] : task.dependsOn.flatMap(chatPlaces)
    const files: PlaceFile[] = places.map(placeOf)
    const extras: BriefExtras = { decisions, previous: previousFor(task), placed: places.map(({ path, from }) => ({ path, from })), ...(options.projectConfig ? { projectConfig: true } : {}) }
    // 自前の画像の機能：計画で、画像が要る作業（needs に image）で、そのエージェントが画像を作れるときだけ、使わせる
    const card = ctx.card(worker)
    // 0.6.9（A）：Codex は、計画が imageTool に "app" と書いたときだけ、アプリのキー（中継の道具）で作る。それ以外は自前
    const allowed = agentImageVia(task, card) === 'own' ? plannedImages(task) : 0
    // ネット・MCP：承認した計画で、この作業に許したもの（名刺にあって、人が外していないもの）。作業場所の「いつも断る」は、Rust 側で効く
    const access = taskAccess(task, card, plan.imageChoices)
    // アプリのキーで画像を作るエージェントは、作る前に、見込みの料金が予算に収まるかを見る（計画の承認が、このお金の承認）
    // 0.6.9（A）：アプリの生成の道具（中継）で作るものの、承認した見込みの額も、同じように見る
    const imageCost = (allowed > 0 && card.image?.via === 'agent' && card.image.billing === 'key' && card.image.priceUsd !== undefined ? allowed * card.image.priceUsd : 0) + (access.gen?.capUsd ?? 0)
    if (!before?.branch && imageCost > ctx.budgetLeft()) {
      update(task.id, { attempts: attempt - 1 })
      abort(task.id, 'budget_exceeded')
      return null
    }
    // エージェントには、テキストの添付を、指示書に書き入れて渡す。0.6.5（ISSUES 44）：画像の添付（PNG・JPEG・WebP。4つまで）は、
    // 作業用のコピーの .maic-shots に、読むだけで置いて、場所を書く。PDF は、渡せないと書く
    // マネージャーの下で働くこと（確認・別の会社のレビューがあるか）を、指示書に書く。エージェントだけの実行では、書かない
    const team = isSolo(task.id) ? undefined : { crossReview: !options.direct && !!pickReviewer(config, reviewer, ctx.reviewers, kind, agentModelOf(worker)) }
    const refs = taskAttachments(task, attachments)
    const attached = refs.filter((r) => r.kind === 'image' && PLACEABLE_IMAGE.includes(r.mime)).slice(0, MAX_REDO_SHOTS)
    const pictureFiles: PlaceFile[] = attached.map((r, i) => ({ path: attachmentFileName(r, i), attachment: r.id }))
    const pictureNote = pictureFiles.length > 0 ? `\n\n${agentAttachmentsNote(REDO_SHOTS_DIR, attached.map((r, i) => ({ name: r.name, file: pictureFiles[i].path })))}` : ''
    const brief =
      agentBrief(task, inputs, worker.role, kind, allowed, team, { ...extras, access }) + (await ctx.inlineAttachments(refs.filter((r) => !attached.includes(r)))) + pictureNote
    if (places.length > 0) update(task.id, { placed: places.map((p) => p.path) })
    // 作業ノートの「決めたこと」は、読むだけの写しとして、作業用のコピーに置く（差分には入らない）
    const notes = decisions || undefined
    const step = (suffix = ''): Step => ({
      id: `task-${task.id}-${attempt}${suffix}`,
      seatIds: [worker.id],
      order: 'sequential',
      context: { type: 'brief', messages: [] },
      kind: 'task',
      taskId: task.id,
      attempt,
    })
    const onProgress = (p: { activity?: string; files: string[]; sessionId?: string }): void => {
      const cur = board.get(task.id)!
      // セッションIDは、分かった時点で控える（途中で止まっても、続きを頼めるように）
      const agent = p.sessionId && cur.agent && cur.agent.sessionId !== p.sessionId ? { ...cur.agent, sessionId: p.sessionId } : cur.agent
      update(task.id, { activity: p.activity, touched: p.files, agent })
    }
    // 差し戻しと、中断からの復帰は、同じエージェントに、続きとして頼む（同じ作業用のコピーで）。
    // 続きにできないとき（続きのための ID が無い・続きの呼び出しが失敗した）は、理由を添えて、作業用のコピーのいまの状態から、新しく頼む
    const again = interrupted || redoReason !== undefined
    // 差し戻しの写し：作業用のコピーの .maic-shots に、読むだけで置き、場所を指示に書く（0.5.6）
    const shots: PlaceFile[] = interrupted ? [] : redoShots.slice(0, MAX_REDO_SHOTS).map((s, i) => ({ path: shotFileName(s, i), attachment: s.ref.id }))
    // 添付の画像は、差し戻し・続きのときも置き直す（置く場所は、毎回作り直されるため）
    const placedShots = [...pictureFiles, ...shots]
    const shotsNote = shots.length > 0 ? `\n\n${agentShotsNote(REDO_SHOTS_DIR, shots.map((s) => s.path))}` : ''
    const cue = interrupted ? AGENT_CONTINUE_CUE : agentRejectCue(redoReason ?? '') + shotsNote
    const restart = (why: string): string => `${brief}\n\n${interrupted ? agentInterruptedNote(why) : agentRestartNote(redoReason ?? '', why) + shotsNote}`
    const session = again ? before?.sessionId : undefined
    const redo = placedShots.length > 0 ? { shots: placedShots } : {}
    // 0.6.0（A）：始める前に、人がこの作業者に話しかけていたら、指示書に添える
    takeDecisions()
    const early = takeSaid(task.id)
    const heard = early.length > 0 ? `\n\n${agentDirectCue(early, false)}` : ''
    let work = !again
      ? await ctx.callAgent(step(), worker, { taskId: key, prompt: `${brief}${heard}`, dependsOn, images: allowed > 0, files, notes, access, ...redo }, onProgress)
      : session
        ? await ctx.callAgent(step(), worker, { taskId: key, prompt: `${access.network || access.mcp.length > 0 || access.browser || access.engines || access.gen ? `${cue}\n\n${agentAccessNote(access)}` : cue}${heard}`, resume: session, dependsOn, images: allowed > 0, notes, access, ...redo }, onProgress)
        : await ctx.callAgent(step(), worker, { taskId: key, prompt: `${restart('続きのための記録が無い')}${heard}`, dependsOn, images: allowed > 0, notes, access, ...redo }, onProgress)
    if (work && session && work.entry.status === 'error') {
      work = await ctx.callAgent(step('-fresh'), worker, { taskId: key, prompt: restart(work.entry.error ?? '続きの呼び出しが失敗した'), dependsOn, images: allowed > 0, notes, access, ...redo }, onProgress)
    }
    // 0.6.0（A）：人が、この作業者に直接話しかけた。区切り（この呼び出しが終わったところ）で、続きとして渡す。
    // 「今すぐ割り込む」で止めたときは、止めたところから、続きとして渡す（どちらも、同じ作業用のコピーと、同じセッション）
    for (let n = 1; work && n <= MAX_DIRECT_ROUNDS; n++) {
      takeDecisions()
      // 0.6.35：人が「ターミナルで引き継ぐ」を押した。止めたところ（か、ちょうど終わったところ）で、人に渡し、「AI に戻す」まで待つ。
      // 戻ったら、同じセッションの続きとして、作業用のコピーのいまの状態から続けさせる
      if (handoverWanted.has(task.id) && (work.entry.status === 'done' || (work.entry.status === 'aborted' && ctx.gate() === 'ok'))) {
        handoverWanted.delete(task.id)
        const sid = board.get(task.id)?.agent?.sessionId ?? work.summary?.sessionId
        const back = await handOver(task.id, key, kind, sid)
        if (back === null) break
        const cue = agentHandbackCue(back, takeSaid(task.id))
        work = sid
          ? await ctx.callAgent(step(`-hand${n}`), worker, { taskId: key, prompt: cue, resume: sid, dependsOn, images: allowed > 0, notes, access }, onProgress)
          : await ctx.callAgent(step(`-hand${n}`), worker, { taskId: key, prompt: `${brief}\n\n${cue}`, dependsOn, images: allowed > 0, notes, access }, onProgress)
        continue
      }
      const cut = work.entry.status === 'aborted' && ctx.gate() === 'ok' && (board.get(task.id)?.unheard?.length ?? 0) > 0
      if (work.entry.status !== 'done' && !cut) break
      const texts = takeSaid(task.id)
      if (texts.length === 0) break
      const sid = board.get(task.id)?.agent?.sessionId ?? work.summary?.sessionId
      const text = agentDirectCue(texts, cut)
      work = sid
        ? await ctx.callAgent(step(`-msg${n}`), worker, { taskId: key, prompt: text, resume: sid, dependsOn, images: allowed > 0, notes, access }, onProgress)
        : await ctx.callAgent(step(`-msg${n}`), worker, { taskId: key, prompt: `${brief}\n\n${text}`, dependsOn, images: allowed > 0, notes, access }, onProgress)
    }
    if (!work) {
      // 始めなかった呼び出しは、作業の回数に数えない
      update(task.id, { attempts: attempt - 1 })
      abort(task.id, ctx.haltReason())
      return null
    }
    const { entry, summary, result } = work
    if (entry.status !== 'done' || !summary || !result) {
      const reason: AbortReason = entry.status === 'aborted' ? (ctx.gate() === 'budget_exceeded' ? 'budget_exceeded' : 'stopped') : 'error'
      update(task.id, { activity: undefined })
      abort(task.id, reason, entry.error)
      return null
    }
    const info: TaskAgentInfo = {
      kind,
      key,
      sessionId: summary.sessionId ?? before?.sessionId,
      branch: result.branch,
      files: result.diff.files,
      additions: result.diff.additions,
      deletions: result.diff.deletions,
      ...(result.diff.large?.length ? { large: result.diff.large } : {}),
      summary: summary.text,
      ...(result.test ? { test: { command: result.test.command, passed: result.test.passed, timedOut: result.test.timedOut, output: result.test.output } } : {}),
      // 準備と写したファイルは、作業用のコピーを作った回だけ届く。続きの回では、前の回のものを残す
      ...(result.setup
        ? { setup: { command: result.setup.command, passed: result.setup.passed, timedOut: result.setup.timedOut, output: result.setup.output } }
        : before?.setup
          ? { setup: before.setup }
          : {}),
      ...(result.copy ? { copy: result.copy } : before?.copy ? { copy: before.copy } : {}),
      ...(result.ports ? { ports: result.ports } : before?.ports ? { ports: before.ports } : {}),
      ...(result.checkpoints?.length || before?.checkpoints?.length ? { checkpoints: [...(before?.checkpoints ?? []), ...(result.checkpoints ?? [])].slice(-60) } : {}),
      ...(result.access ? { access: result.access } : {}),
    }
    // 途中で「ネット・MCP が要る」と分かって止まった：勝手には許さない。人に、許すかをたずねる（止めて見るのと同じ。スマホにも知らせる）。
    // 名刺に無いもの（作業場所が「いつも断る」など）は、たずねても許せないので、ふつうの報告として扱う
    const ask = accessNeeded(`${summary.text}\n${entry.content}`, access)
    const askable = ask ? { ...ask, needs: ask.needs.filter((n) => hasAbility(card, n)) } : undefined
    if (askable && askable.needs.length > 0) {
      // 状態は、確認中を通って、完了（止めて見る）にする（作業中から完了へは、直接は移らない）
      update(task.id, { deliverable: entry.content, agent: info, activity: undefined, touched: undefined, status: 'reviewing' })
      update(task.id, { status: 'done', checkpoint: 'waiting', accessAsk: askable })
      return null
    }
    // この作業場所の秘密：作業者が書き換えた台本を、人がまだ確かめていないので、テストに渡さなかった（0.5.4）。
    // 確認の前に、人に一覧を見せて待つ。OK なら、秘密を渡して、テストだけをやり直す。人を待てない実行では、渡さないまま進める
    const held = result.test?.secretsHeld ?? []
    // 人が「渡さずに進める」を選んだのと同じ一覧なら、もう聞かない（差し戻しのたびに聞かない）
    if (held.length > 0 && options.checkpoints && ctx.canRetest && secretsSkipped.get(task.id) !== held.join('|')) {
      update(task.id, { deliverable: entry.content, agent: info, activity: undefined, touched: undefined, status: 'reviewing', secretsAsk: held.slice(0, 50) })
      const answer = await waitSecrets(task.id)
      update(task.id, { secretsAsk: undefined })
      if (!answer) {
        abort(task.id, ctx.haltReason())
        return null
      }
      if (answer === 'secrets_skip') secretsSkipped.set(task.id, held.join('|'))
      if (answer === 'secrets_ok') {
        const again = await ctx.retest(key)
        if (again) info.test = { command: again.command, passed: again.passed, timedOut: again.timedOut, output: again.output }
      }
    }
    // 差分に入った画像を、確認・レビューに画像として渡せる形にする（縮小した写し）
    // 0.6.9（B）：3D モデル（glb）も、画面で4つの向きから描いて、絵として渡す（アプリの生成の道具で作ったものは、差分に入らないことがあるので、その記録からも）
    const madeFiles = (result.access?.gen ?? []).flatMap((g) => g.files)
    const listed = [...result.diff.files, ...madeFiles]
    const pictures = [...new Set([...imageFiles(listed), ...listed.filter(isModelFile)])]
    const images = pictures.length > 0 ? await ctx.taskImages({ agent: { runId: ctx.runId, taskKey: key, files: pictures } }) : []
    update(task.id, { deliverable: entry.content, agent: info, activity: undefined, touched: undefined, images: images.length > 0 ? images : undefined })
    update(task.id, { status: 'reviewing' })
    // テストのファイルを書き換えていたら、そのことを、差分に添える（テストのほうを弱めていないかを、見てもらう）
    const testsNote = testFilesNote(result.diff.files)
    const diff = testsNote ? `${diffExcerpt(result.diff)}\n\n${testsNote}` : diffExcerpt(result.diff)
    let extra = ''
    // 差分を見直す席：作業ごとに、作業者と違う会社のモデル（レビューの席か、自動で選んだもの）。
    // レビューをしない設定なら、頼まれたときだけ、マネージャー席（比較検証）
    const pick = isSolo(task.id) || options.direct ? null : pickReviewer(config, reviewer, ctx.reviewers, kind, agentModelOf(worker))
    const critic = pick && 'seat' in pick ? pick.seat : !pick && options.reviewByManager && !isSolo(task.id) ? manager : undefined
    if (pick && 'skipped' in pick) update(task.id, { agent: { ...info, reviewSkipped: true } })
    // 0.5.5：確認の前に、作ったものを開くのと同じ仕組みで動かす（動かして確かめることがある作業だけ）
    await startCheck(task, key, critic)
    if (critic) {
      // 見直している席を、先に作業ボードに出す
      update(task.id, { agent: { ...info, reviewerName: critic.name } })
      const cross = await crossReview(task, critic, entry.content, diff, attempt)
      if ('halted' in cross) {
        await finishCheck(task.id)
        abort(task.id, cross.halted, cross.error)
        return null
      }
      update(task.id, { agent: { ...info, reviewerName: critic.name, findings: cross.findings, reviewSummary: cross.summary } })
      extra = `\n\n${findingsNote(critic.name, cross.findings, cross.summary)}`
    }
    // マネージャーの確認には、成果物（要約・変わったファイル・テストの結果）に、差分の一部と、レビューの指摘を添える
    return { content: entry.content, reviewInput: `${entry.content}\n\n${diff}${extra}` }
  }

  const runTask = async (task: PlanTask): Promise<void> => {
    const worker = ctx.seat(task.seatId)
    if (!worker) return abort(task.id, 'error', `seat_not_found:${task.seatId}`)
    const agentKind = agentKindOf(worker)
    if (isAgentSeat(worker) && !agentKind) return abort(task.id, 'error', 'agent_unavailable')
    // 作業者に渡すのは、指示書と先行タスクの成果物だけ
    const inputs = task.dependsOn.map((id) => ({ id, deliverable: board.get(id)?.deliverable ?? '' }))
    // 計画に名前が書かれた添付だけを、いっしょに渡す
    const refs = taskAttachments(task, attachments)
    // 先行タスクの画像も、画像として渡す（チャットの作業者で、読めるときだけ。エージェントは、先行タスクのブランチから続けるので、ファイルがある）
    const inputImages = agentKind ? [] : seenImages(task.dependsOn.flatMap((id) => board.get(id)?.images ?? [])).slice(0, 8)
    const shownInputs = inputImages.length > 0 && ctx.canSeeImage(worker, inputImages[0].ref) ? inputImages : []
    const allRefs = [...refs, ...shownInputs.map((i) => i.ref)]
    const messages: ChatMessage[] = [
      { role: 'system', content: system(worker, workerInstruction(worker.name)) },
      {
        role: 'user',
        content: [workerBrief(task, inputs, { decisions, previous: previousFor(task) }), inputImagesNote(shownInputs.map((i) => i.name))].filter(Boolean).join('\n\n'),
        ...(allRefs.length > 0 ? { attachmentRefs: allRefs } : {}),
      },
    ]
    // 再開時にやり直しから始まるタスクには、前の成果物と理由を渡す
    const resumed = board.get(task.id)!
    /** 差し戻しの理由（エージェントに、続きとして頼むのに使う） */
    let redoReason: string | undefined
    /** 差し戻しの理由に使った、確認の画面の写し（0.5.6） */
    let redoShots: TaskImage[] = []
    /** 中断した作業を、続きから進める（最初の1回だけ） */
    let interrupted = resumed.status === 'interrupted'
    if (resumed.status === 'rejected' && resumed.deliverable !== undefined) {
      messages.push({ role: 'assistant', content: resumed.deliverable }, { role: 'user', content: rejectCue(resumed.reason ?? '') })
      redoReason = resumed.reason ?? ''
    }
    // 新しい「並列」：終わった作業を、あとから見直す（作業はしなおさず、いまの成果物と差分から始める）
    const later = follow?.taskId === task.id && resumed.status === 'reviewing' ? follow : undefined
    const laterDiff = later?.diff ? diffExcerpt({ diff: later.diff, truncated: false, files: resumed.agent?.files ?? [], additions: resumed.agent?.additions ?? 0, deletions: resumed.agent?.deletions ?? 0 }) : ''
    /** 見直しが止まったときは、作業を捨てずに、完了に戻す */
    const backToDone = (error?: string): void => update(task.id, { status: 'done', ...(error ? { error } : {}) })
    if (later?.kind === 'cross') {
      const pick = agentKind ? pickReviewer({ ...config, autoReview: true }, undefined, ctx.reviewers, agentKind, agentModelOf(worker)) : null
      const info = resumed.agent
      if (!pick || !('seat' in pick) || !info) return update(task.id, { status: 'done', ...(info ? { agent: { ...info, reviewSkipped: true } } : {}) })
      update(task.id, { agent: { ...info, reviewerName: pick.seat.name } })
      const cross = await crossReview(task, pick.seat, resumed.deliverable ?? '', laterDiff, Math.max(1, resumed.attempts))
      if ('halted' in cross) return backToDone(cross.error ?? cross.halted)
      return update(task.id, { status: 'done', agent: { ...info, reviewerName: pick.seat.name, findings: cross.findings, reviewSummary: cross.summary } })
    }
    let carried: { content: string; reviewInput: string } | undefined
    if (later?.kind === 'manager') {
      // 確認役：チャットの席が無ければ、作業者と違う会社のモデルから選ぶ
      if (isAgentSeat(manager)) {
        const pick = pickReviewer({ ...config, autoReview: true }, undefined, ctx.reviewers, agentKind ?? 'claude', agentModelOf(worker))
        const choice = pick && 'seat' in pick ? pick.seat : undefined
        if (!choice) return backToDone('no_manager')
        manager = { ...choice, id: `manager:${choice.providerId}:${choice.modelId}` }
      }
      const findings = resumed.agent?.findings?.length ? `\n\n${findingsNote(resumed.agent.reviewerName ?? '', resumed.agent.findings, resumed.agent.reviewSummary ?? '')}` : ''
      carried = { content: resumed.deliverable ?? '', reviewInput: `${resumed.deliverable ?? ''}${laterDiff ? `\n\n${laterDiff}` : ''}${findings}` }
    }
    for (;;) {
      const state = board.get(task.id)!
      // 始められない（停止済み・予算に収まらない）なら、作業中にせずに中止する（あとからの見直しなら、完了に戻す）
      const blocked = ctx.gate()
      if (blocked !== 'ok') return carried ? backToDone(blocked) : abort(task.id, blocked)
      let attempt = Math.max(1, state.attempts)
      let content: string
      let reviewInput: string
      const first = carried
      if (carried) {
        ;({ content, reviewInput } = carried)
        carried = undefined
      } else if (agentKind) {
        attempt = state.attempts + 1
        update(task.id, { status: state.status === 'waiting' || state.status === 'interrupted' ? 'working' : state.status, attempts: attempt, recovery: undefined })
        const done = await agentWork(task, worker, agentKind, attempt, inputs, redoReason, interrupted, redoShots)
        interrupted = false
        redoShots = []
        if (!done) return
        // エージェントだけの実行では、確認をせずに、そのまま完了にする
        if (isSolo(task.id)) return update(task.id, { status: 'done' })
        ;({ content, reviewInput } = done)
      } else {
        attempt = state.attempts + 1
        update(task.id, { status: state.status === 'waiting' || state.status === 'interrupted' ? 'working' : state.status, attempts: attempt, recovery: undefined })
        // 0.6.0（A）：チャットの作業者には、人の話しかけを、次の呼び出しの頼みに添える（チャットは1回の呼び出しなので、それが区切り）
        takeDecisions()
        const heard = takeSaid(task.id)
        const last = messages[messages.length - 1]
        if (heard.length > 0 && last?.role === 'user' && typeof last.content === 'string') messages[messages.length - 1] = { ...last, content: `${last.content}

${agentDirectCue(heard, false)}` }
        // 0.6.9（C）：API キーのチャットの作業者に、内蔵ブラウザを渡す（承認した計画の needs に browser・browser:web があって、名刺にあるときだけ）
        const chatAccess = taskAccess(task, ctx.card(worker), plan.imageChoices)
        // 0.6.10（A）：内蔵ブラウザを使う席には、その作業だけの置き場を用意して、前の作業の成果物を写しておく（そこから上げられるように）
        const inputs = chatAccess.browser ? seatInputs(task) : []
        if (chatAccess.browser) await ctx.seatFiles(task.id, inputs, true)
        const seatPrepared = inputs.map((f) => f.path)
        const work = await ctx.call(
          {
            id: `task-${task.id}-${attempt}`,
            seatIds: [worker.id],
            order: 'sequential',
            context: { type: 'brief', messages },
            kind: 'task',
            taskId: task.id,
            attempt,
            ...(chatAccess.browser ? { seatBrowser: { external: chatAccess.browser === 'external', sites: chatAccess.sites ?? [], files: seatPrepared } } : {}),
          },
          worker,
          messages,
        )
        if (!work) {
          // 始めなかった呼び出しは、作業の回数に数えない
          update(task.id, { attempts: attempt - 1 })
          return abort(task.id, ctx.haltReason())
        }
        if (work.status !== 'done') return abort(task.id, work.status === 'aborted' ? 'stopped' : 'error', work.error)
        content = reviewInput = work.content
        // 画像の道具で作った画像（この回の作業のぶん）を、確認に画像として渡せる形にする
        const made = (work.tools ?? []).filter((r) => r.status === 'done' && r.ref?.kind === 'image').map((r) => r.ref!.id)
        const images = made.length > 0 ? await ctx.taskImages({ chat: made }) : []
        // 0.6.10（A）：置き場で作った・落としたファイル（画像の道具の画像は、会話の画像として、もう上にある）。絵と 3D は、確認に絵として渡す
        const seatFiles = chatAccess.browser ? await ctx.seatFiles(task.id, [], false) : []
        const ownImages = new Set(made.map((id) => id.replace(/[^A-Za-z0-9_-]/g, '')))
        const seatOwn = seatFiles.filter((f) => !ownImages.has((f.path.split('/').pop() ?? '').replace(/(-\d+)?\.[A-Za-z0-9]+$/, '')))
        const seatPictures = seatOwn.map((f) => f.path).filter((p) => isMediaFile(p) && (imageFiles([p]).length > 0 || isModelFile(p)))
        const seatImages = seatPictures.length > 0 ? await ctx.taskImages({ agent: { runId: ctx.runId, taskKey: task.id, files: seatPictures, seat: true } }) : []
        if (seatFiles.length > 0) update(task.id, { seatFiles: seatOwn })
        if (images.length > 0 || seatImages.length > 0) update(task.id, { images: [...images, ...seatImages] })
        update(task.id, { deliverable: content })
        update(task.id, { status: 'reviewing' })
        // 新しい「並列」では、チャットの作業も、確認をせずに、そのまま完了にする
        if (isSolo(task.id)) return update(task.id, { status: 'done' })
      }
      const result = await review(task, reviewInput, attempt)
      // 動かして確かめたものを止める（確認の結果にかかわらず）。動かして確かめることの判定は、条件の後ろの部分
      const own = criteriaOf(task.doneCriteria).length
      const played = !('halted' in result) && result.played && result.review?.criteria ? result.review.criteria.slice(own) : undefined
      await finishCheck(task.id, played, !('halted' in result) && result.checkFailed ? 'check_no_answer' : undefined)
      if ('halted' in result) return first ? backToDone(result.error ?? result.halted) : abort(task.id, result.halted, result.error)
      // 2回とも読めなければ、合格とはみなさず、ユーザーの判断を待つ
      if (!result.review) return update(task.id, { status: 'unverified', reason: result.raw.trim(), verdicts: undefined, issues: undefined })
      let verdict = result.review
      // アプリが動かしたテストが通っていなければ、マネージャーが何と言っても、不合格（「甘め」のときだけ、マネージャーの判定に任せる）
      const test = board.get(task.id)!.agent?.test
      if (test && !test.passed && strictness !== 'lenient') {
        const failed: ReviewIssue = { severity: 'major', note: `テストが通っていません（${test.command}）${test.timedOut ? '。時間切れ' : ''}。通るように、直してください。` }
        verdict = { ...verdict, pass: false, issues: [failed, ...(verdict.issues ?? [])] }
      }
      // 作業ボードの「条件ごとの判定」は、計画の完成の条件のぶんだけ（動かして確かめることの判定は、playCheck に出す）
      const detail = { verdicts: verdict.criteria?.slice(0, own), issues: verdict.issues?.length ? verdict.issues : undefined }
      if (verdict.pass) return update(task.id, { status: 'done', reason: verdict.reason, ...detail })
      // 作業者に返す理由：満たしていない条件（と、その根拠。動かして確かめて通らなかったことも）、依頼に照らした問題
      const reason = rejectionText(result.criteria, verdict) || verdict.reason
      const rejects = board.get(task.id)!.rejects
      // 差し戻しの上限に達したら、不合格のまま採用して先へ進む
      if (rejects >= maxRejects) return update(task.id, { status: 'done', reason, forced: true, ...detail })
      // 0.6.14：同じ条件で不合格が続いた回数（満たしていない条件・テストの合否が、前の差し戻しと同じなら数える）。知らせを出すため
      const failKey = failKeyOf(detail.verdicts, test)
      const before = board.get(task.id)!
      const failStreak = before.failKey === failKey ? (before.failStreak ?? 1) + 1 : 1
      update(task.id, { status: 'rejected', rejects: rejects + 1, reason, failKey, failStreak, ...detail })
      // 0.5.6：動かして確かめた確認で差し戻すときは、その確認の画面の写しを、作業者に渡す（縮小した写し。新しい確認のものから）
      redoShots = seenImages(board.get(task.id)!.playCheck?.shots ?? []).slice(0, MAX_REDO_SHOTS)
      const shown = redoShots.length > 0 && ctx.canSeeImage(worker, redoShots[0].ref) ? redoShots : []
      messages.push(
        { role: 'assistant', content },
        { role: 'user', content: shown.length > 0 ? `${rejectCue(reason)}\n\n${REJECT_SHOTS_NOTE}` : rejectCue(reason), ...(shown.length > 0 ? { attachmentRefs: shown.map((s) => s.ref) } : {}) },
      )
      redoReason = reason
    }
  }


  let halted: Gate = 'ok'
  /** 0.6.65：人が見ていない実行で、報告の前にやり直した回数 */
  let retries = 0
  // 並列なら、互いに依存しないタスクを、同時に進める（上限の数まで。1つ終わるたびに、次に始められるものを探す）。そうでなければ1つずつ
  const limit = config.parallel ? ctx.taskLimit : 1
  const running = new Map<string, Promise<void>>()
  /** 1度始めたタスク（同じ実行の中で、2度は始めない。runTask の中で、差し戻しのあいだ status が rejected になるため） */
  const started = new Set<string>()
  /** 止めて見る作業が、人を待っているか（後の作業は、始めない） */
  const held = (id: string): boolean => board.get(id)?.checkpoint === 'waiting'
  /** 0.6.0（A）：書き直しの承認を待っている、まだ始まっていない作業 */
  const amendHeld = new Set<string>()
  /** 0.6.0（A）：この実行で、人が承認した計画の書き直し（仕上げの判定に渡す） */
  const amendments: { id: string; instruction: string }[] = []
  /** 止めて見たところでの、人の判断を当てる */
  /** 書き換わった台本についての、人の答え（作業ごと。待っている作業が、受け取る） */
  const secretsAnswers = new Map<string, 'secrets_ok' | 'secrets_skip'>()
  /** 人が「渡さずに進める」を選んだ一覧（作業ごと） */
  const secretsSkipped = new Map<string, string>()
  /** 0.6.0（A）：人が、作業者に直接話しかけたもので、まだ渡していないもの（作業ボードの unheard）を取り出す */
  const takeSaid = (id: string): string[] => {
    const texts = board.get(id)?.unheard ?? []
    if (texts.length > 0) update(id, { unheard: undefined })
    return texts
  }
  /** 0.6.35：人が「ターミナルで引き継ぐ」を押した作業と、「AI に戻す」で添えた一言 */
  const handoverWanted = new Set<string>()
  const handbackAnswers = new Map<string, string>()
  /**
   * 0.6.35：止めた作業者の会話を、人に渡す。アプリの中のターミナルで、その会話の続きを開き、人が「AI に戻す」を押すまで待つ。
   * 戻ったら、人の一言を返す。実行が止まったら null
   */
  const handOver = async (id: string, key: string, kind: AgentKind, sid: string | undefined): Promise<string | null> => {
    update(id, { handover: { at: Date.now() }, activity: undefined, touched: undefined })
    const error = await ctx.openHandover(key, kind, sid)
    if (error) update(id, { handover: { at: Date.now(), error } })
    for (;;) {
      takeDecisions()
      const answer = handbackAnswers.get(id)
      if (answer !== undefined) {
        handbackAnswers.delete(id)
        update(id, { handover: undefined })
        return answer
      }
      if (ctx.gate() !== 'ok' || !options.checkpoints) {
        update(id, { handover: undefined })
        return null
      }
      await Promise.race([options.checkpoints.next(), ctx.stopped()])
    }
  }
  /** 人の答えを待つ。止まったら null */
  const waitSecrets = async (id: string): Promise<'secrets_ok' | 'secrets_skip' | null> => {
    for (;;) {
      takeDecisions()
      const answer = secretsAnswers.get(id)
      if (answer) {
        secretsAnswers.delete(id)
        return answer
      }
      if (ctx.gate() !== 'ok' || !options.checkpoints) return null
      await Promise.race([options.checkpoints.next(), ctx.stopped()])
    }
  }
  const takeDecisions = (): void => {
    for (const decision of options.checkpoints?.take() ?? []) {
      // 0.6.0（A）：人の話しかけ。記録（マネージャーの確認に渡す）と、まだ届いていなければ、渡す待ちに入れる
      if (decision.action === 'message') {
        const s = board.get(decision.taskId)
        if (!s) continue
        const text = decision.text.slice(0, 4000)
        update(decision.taskId, { direct: [...(s.direct ?? []), text].slice(-20), ...(decision.delivered ? {} : { unheard: [...(s.unheard ?? []), text].slice(-20) }) })
        continue
      }
      if (decision.action === 'amend_hold') {
        for (const id of decision.ids) {
          if (decision.on && board.get(id)?.status === 'waiting') amendHeld.add(id)
          else amendHeld.delete(id)
        }
        continue
      }
      // 0.6.65：人の話しかけから、マネージャーが足した作業。計画の後ろに足して、この実行の中で行う（席は、この計画の作業者だけ）
      if (decision.action === 'add') {
        const workers = new Set(plan.tasks.filter((t) => !t.fix).map((t) => t.seatId))
        let added = false
        for (const a of decision.tasks) {
          const instruction = a.instruction.trim().slice(0, 20000)
          if (!workers.has(a.seatId) || !instruction || plan.tasks.filter((t) => t.added).length >= MAX_ADDED_TASKS) continue
          let n = plan.tasks.filter((t) => t.added).length + 1
          while (plan.tasks.some((t) => t.id === `add${n}`)) n++
          const doneCriteria = criteriaOf(a.doneCriteria).length > 0 ? a.doneCriteria.slice(0, 4000) : SOLO_DONE_CRITERIA
          const task: PlanTask = { id: `add${n}`, seatId: a.seatId, instruction, doneCriteria, dependsOn: [], added: true }
          setPlan({ ...plan, tasks: [...plan.tasks, task] })
          board.set(task.id, { taskId: task.id, status: 'waiting', attempts: 0, rejects: 0 })
          added = true
        }
        if (added) options.onBoard?.(snapshot())
        continue
      }
      if (decision.action === 'amend') {
        for (const t of decision.tasks) {
          amendHeld.delete(t.id)
          if (board.get(t.id)?.status === 'waiting' && t.instruction?.trim()) amendments.push({ id: t.id, instruction: t.instruction })
        }
      }
      if (decision.action === 'secrets_ok' || decision.action === 'secrets_skip') {
        if (board.get(decision.taskId)?.secretsAsk) secretsAnswers.set(decision.taskId, decision.action)
        continue
      }
      // 0.6.35：人が、ターミナルで引き継ぐ（作業中の作業だけ）・AI に戻す（引き継いでいる作業だけ）
      if (decision.action === 'handover') {
        if (board.get(decision.taskId)?.status === 'working') handoverWanted.add(decision.taskId)
        continue
      }
      if (decision.action === 'handback') {
        const s = board.get(decision.taskId)
        if (!s?.handover || handbackAnswers.has(decision.taskId)) continue
        const text = (decision.text ?? '').trim().slice(0, 4000)
        handbackAnswers.set(decision.taskId, text)
        update(decision.taskId, { direct: [...(s.direct ?? []), text ? `${HANDOVER_DIRECT_NOTE} ${text}` : HANDOVER_DIRECT_NOTE].slice(-20) })
        continue
      }
      const applied = applyCheckpoint(plan, snapshot(), decision)
      for (const s of applied.board) board.set(s.taskId, s)
      if (applied.plan !== plan) setPlan(applied.plan)
      // 人の差し戻し・途中で要ると分かったものへの判断：同じ作業を、もう一度始める
      if (decision.action === 'redo' || board.get(decision.taskId)?.status === 'rejected') started.delete(decision.taskId)
      options.onBoard?.(snapshot())
    }
  }
  /** 作業が終わったら：「終わったら止めて見る」作業なら、人が見るまで止める */
  const afterTask = (task: PlanTask): void => {
    const s = board.get(task.id)
    if (task.checkpoint && s?.status === 'done' && s.checkpoint !== 'passed') update(task.id, { checkpoint: 'waiting' })
  }
  for (;;) {
    halted = ctx.gate()
    if (halted === 'ok') {
      takeDecisions()
      const waiting = plan.tasks.filter((t) => board.get(t.id)!.status === 'waiting')
      // 先行タスクが中止になったタスクは、実行できないので中止にする
      for (const t of waiting) {
        if (t.dependsOn.some((d) => board.get(d)?.status === 'aborted')) abort(t.id, 'dependency')
      }
      const ready = plan.tasks.filter((t) => {
        // あとからの見直しは、その作業だけを動かす
        if (follow) return !started.has(t.id) && t.id === follow.taskId && board.get(t.id)!.status === 'reviewing'
        // 仕上げの直す作業は、仕上げの中で動かす
        if (started.has(t.id) || t.fix) return false
        const status = board.get(t.id)!.status
        // rejected は、再開時に「やり直し」が選ばれたタスク（と、止めて見たところで、人が差し戻したタスク）
        if (status === 'rejected') return true
        // interrupted は、中断からの復帰で「続きから」が選ばれたタスク
        if (status === 'interrupted') return board.get(t.id)!.recovery === 'continue'
        // 先行の作業が、止めて見るのを待っていれば、まだ始めない（その作業に頼らない作業は、進める）
        return status === 'waiting' && !amendHeld.has(t.id) && t.dependsOn.every((d) => board.get(d)?.status === 'done' && !held(d))
      })
      for (const t of ready.slice(0, Math.max(0, limit - running.size))) {
        started.add(t.id)
        running.set(
          t.id,
          runTask(t)
            .then(() => afterTask(t))
            .finally(() => running.delete(t.id)),
        )
      }
    }
    if (running.size === 0) {
      // 判断が、ちょうど届いていれば、もう一回りする
      if (halted === 'ok' && options.checkpoints && hasCheckpoint(snapshot())) {
        const before = snapshot().filter((s) => s.checkpoint === 'waiting').length
        takeDecisions()
        if (snapshot().filter((s) => s.checkpoint === 'waiting').length < before) continue
      }
      // 0.6.65：人が見ていない実行（決まった時間）：報告の前に、失敗で止まった作業を、もう一度だけやる。
      // それを待っていて止まった作業は、待ちに戻す（もう一度失敗すれば、また止まる）
      if (halted === 'ok' && ctx.gate() === 'ok' && options.unattended && !solo && !follow && retries < UNATTENDED_RETRIES) {
        const failed = plan.tasks.filter((t) => !t.fix && board.get(t.id)?.status === 'aborted' && board.get(t.id)?.abortReason === 'error')
        if (failed.length > 0) {
          retries++
          for (const t of failed) {
            started.delete(t.id)
            update(t.id, { status: 'rejected', abortReason: undefined, error: undefined, reason: UNATTENDED_RETRY_REASON })
          }
          for (const t of plan.tasks) {
            if (board.get(t.id)?.status === 'aborted' && board.get(t.id)?.abortReason === 'dependency') {
              started.delete(t.id)
              update(t.id, { status: 'waiting', abortReason: undefined, error: undefined })
            }
          }
          continue
        }
      }
      // 0.6.65：終わる直前に、人の話しかけから作業が足されていれば、もう一回り（足した作業も、この実行の中で行う）
      if (halted === 'ok' && options.checkpoints && !follow) {
        const count = plan.tasks.length
        takeDecisions()
        if (plan.tasks.length > count) continue
      }
      // 書き直しの承認を待っている作業があれば、人の答えを待つ（答えが来たら、もう一回り）
      if (halted === 'ok' && options.checkpoints && amendHeld.size > 0) {
        await Promise.race([options.checkpoints.next(), ctx.stopped()])
        continue
      }
      break
    }
    await Promise.race([...running.values(), ...(options.checkpoints ? [options.checkpoints.next()] : [])])
  }

  if (halted === 'ok') halted = ctx.gate()
  if (halted !== 'ok') {
    for (const t of plan.tasks) {
      const status = board.get(t.id)!.status
      if (status === 'waiting' || status === 'interrupted') abort(t.id, halted)
    }
    return { outcome: halted, board: snapshot(), plan }
  }
  // 確認不能のタスクか、止めて見るのを待っている作業が残っていたら、最終報告を書かずにユーザーの判断を待つ
  if (hasUnverified(snapshot()) || hasCheckpoint(snapshot())) return { outcome: 'needs_decision', board: snapshot(), plan }
  if (!snapshot().some((s) => s.status === 'done')) {
    const states = snapshot()
    // 中断からの復帰で、利用者が、全部の作業を「残す」か「捨てる」にしたときは、選んだとおりに終わったので、失敗ではなく「停止」（ISSUES 141）
    const chosen = states.some((s) => s.recovery && s.recovery !== 'continue') && states.every((s) => s.status === 'aborted' && (s.abortReason === 'stopped' || s.abortReason === 'dependency'))
    return { outcome: chosen ? 'stopped' : 'failed', board: states, plan }
  }
  if (solo || options.noReport) return { outcome: 'completed', board: snapshot(), plan }

  // 6. 仕上げ：全部の作業を合わせた結果で、テストと全体の条件を確かめる。足りなければ、直す作業を足す
  const finishing = await finish()
  if (finishing && ctx.gate() !== 'ok') return { outcome: ctx.gate() as RunOutcome, board: snapshot(), plan, finishing }

  // 7. 作業ノートを書き直す（最終報告の前。マネージャーだけが書く）
  //    続きから動かした実行で、もう書いていれば、書かない（同じことを2回書かないため）
  if (options.note && !options.noteWritten) await rewriteNote(options.note, finishing)

  // 8. 最終報告（この実行のことだけ。全体の条件の判定と、画像を添える）
  const states = snapshot()
  const unfinished = unfinishedTasks(states)
  const reportImages = seenImages(finishing?.images?.length ? finishing.images : states.flatMap((s) => s.images ?? [])).slice(0, MAX_REPORT_IMAGES)
  const visible = reportImages.length > 0 && ctx.canSeeImage(manager, reportImages[0].ref)
  const reportMessages: ChatMessage[] = [
    { role: 'system', content: system(manager, REPORT_INSTRUCTION) },
    {
      role: 'user',
      content: [
        reportBrief(
          request,
          states.map((s) => {
            const task = taskById(s.taskId)!
            return {
              id: s.taskId,
              seatName: ctx.seat(task.seatId)?.name ?? task.seatId,
              status: TASK_STATUS_LABEL[s.status],
              instruction: task.instruction,
              deliverable: s.deliverable,
              note: s.forced
                ? `差し戻しの上限に達したため、不合格のまま採用しました。理由：${s.reason ?? ''}`
                : s.acceptedUnverified
                  ? ACCEPTED_UNVERIFIED_NOTE
                  : s.error,
            }
          }),
        ),
        overallReportNote(finishing?.verdicts ?? []),
        states.some((s) => (s.direct ?? []).length > 0)
          ? `${reviewDirectNote(states.flatMap((s) => (s.direct ?? []).map((t) => `${s.taskId}：${t}`)))}\n報告でも、これは依頼の一部として扱ってください（範囲の外の変更と書かない）。`
          : '',
        playCheckReportNote(
          states.flatMap((s) => {
            const checks = taskById(s.taskId)?.playChecks ?? []
            const p = s.playCheck
            return p && checks.length > 0 ? [{ id: s.taskId, checks, status: p.status, results: p.results, reason: p.reason, shots: p.shots?.length }] : []
          }),
        ),
        finishing?.problem ? `# 仕上げで、できなかったこと\n${finishing.problem}` : '',
        finishing?.test ? `# 合わせた結果のテスト\n${finishing.test.command}：${finishing.test.passed ? '通った' : '通らなかった'}` : '',
        reportImages.length > 0 ? reviewImagesNote(reportImages.map((i) => i.name), visible) : '',
        // 0.6.65：終わっていない作業は、アプリが数えて渡し、報告で全部を書かせる（呼んだ側で、書かれたかを確かめる）
        unfinishedReportNote(unfinished.map((u) => ({ id: u.taskId, status: TASK_STATUS_LABEL[u.status] ?? u.status, reason: u.reason }))),
        // 0.6.65：途中で人が全体に伝えたことを、1つずつ、どうしたかを書かせる（割り込みを、報告で落とさない）
        interjectionReportNote(options.interjections?.() ?? []),
      ]
        .filter(Boolean)
        .join('\n\n'),
      ...(visible ? { attachmentRefs: reportImages.map((i) => i.ref) } : {}),
    },
  ]
  const report = await ctx.call(
    {
      id: 'report',
      seatIds: [manager.id],
      order: 'sequential',
      context: { type: 'brief', messages: reportMessages },
      kind: 'report',
    },
    manager,
    reportMessages,
  )
  if (!report) return { outcome: ctx.haltReason(), board: states, plan, ...(finishing ? { finishing } : {}) }
  const outcome: RunOutcome = report.status === 'done' ? 'completed' : report.status === 'aborted' ? 'stopped' : 'failed'
  return { outcome, board: states, plan, ...(finishing ? { finishing } : {}), ...(unfinished.length > 0 ? { unfinished } : {}) }

  // ---- 仕上げ ----

  /** 全体の条件を、合わせた結果で判定させる。読めなければ1回だけ出し直させる */
  /**
   * 0.6.0（A）：実行の途中で、人が変えたこと（承認した計画の書き直し・作業者に直接伝えたこと）。全体の条件より優先する。
   * 渡さないと、仕上げが、元の条件に戻す直しを作る（0.6.0 の試しで、そうなった）
   */
  function laterWishes(): string {
    const lines = [
      ...amendments.map((a) => `- ${a.id}（計画の書き直し。人が承認）：${a.instruction.replace(/\s+/g, ' ').slice(0, 300)}`),
      ...snapshot().flatMap((s) => (s.direct ?? []).map((t) => `- ${s.taskId}（人が作業者に直接）：${t.replace(/\s+/g, ' ').slice(0, 300)}`)),
    ]
    if (lines.length === 0) return ''
    return `# 実行の途中で、人が変えたこと（全体の条件より優先）\n全体の条件が、これとぶつかるときは、こちらに合っていれば満たしているとしてください。元の条件に戻す直しは、作らないでください。\n${lines.join('\n')}`
  }

  async function judge(
    criteria: string[],
    evidence: { test?: string; files: string[]; diff: string },
    made: TaskImage[],
    round: number,
  ): Promise<NonNullable<Finishing['verdicts']> | { halted: AbortReason }> {
    const images = seenImages(made)
    const sounds = unseenMedia(made).map((i) => i.name)
    const visible = images.length > 0 && ctx.canSeeImage(manager, images[0].ref)
    const messages: ChatMessage[] = [
      { role: 'system', content: system(manager, OVERALL_INSTRUCTION) },
      {
        role: 'user',
        content: [overallBrief(request, criteria, evidence), laterWishes(), images.length > 0 ? reviewImagesNote(images.map((i) => i.name), visible) : '', reviewMediaNote(sounds)].filter(Boolean).join('\n\n'),
        ...(visible ? { attachmentRefs: images.map((i) => i.ref) } : {}),
      },
    ]
    const humanAllowed = (images.length > 0 && !visible) || sounds.length > 0
    const step: Step = {
      id: `overall-${round}`,
      seatIds: [manager.id],
      order: 'sequential',
      context: { type: 'brief', messages },
      jsonSchema: REVIEW_SCHEMA,
      kind: 'review',
      attempt: round,
      integrationRun: ctx.runId,
    }
    const first = await ctx.call(step, manager, messages)
    if (!first) return { halted: ctx.haltReason() }
    if (first.status !== 'done') return { halted: first.status === 'aborted' ? 'stopped' : 'error' }
    let parsed = parseReview(first.content, criteria.length, 'normal', humanAllowed)
    if (!parsed) {
      const retryMessages: ChatMessage[] = [...messages, { role: 'assistant', content: first.content }, { role: 'user', content: REVIEW_RETRY_CUE }]
      const retry = await ctx.call({ ...step, id: `${step.id}-retry` }, manager, retryMessages)
      if (!retry) return { halted: ctx.haltReason() }
      if (retry.status !== 'done') return { halted: retry.status === 'aborted' ? 'stopped' : 'error' }
      parsed = parseReview(retry.content, criteria.length, 'normal', humanAllowed)
    }
    return criteria.map((criterion, i) => {
      const v = parsed?.criteria?.[i]
      return { criterion, met: v?.met === true, evidence: v?.evidence || '（判定を読み取れませんでした）', ...(v?.human ? { human: true } : {}) }
    })
  }

  /** 合わせた結果を直す作業を、マネージャーに1つ書かせる（書けなければ null） */
  async function repairTask(agents: Seat[], unmet: string[], testText: string | undefined, round: number): Promise<{ seat: Seat; instruction: string; doneCriteria: string } | null> {
    // 計画と同じく、ファイルの中身（頭の部分）を渡す（0.5.6 の試しで、canvas のゲームに「CSS を直す」直しの指示が出たため）
    const excerpts = (await options.excerpts?.().catch(() => [] as FileExcerpt[])) ?? []
    const messages: ChatMessage[] = [
      { role: 'system', content: system(manager, repairInstruction(agents.map((a) => a.name))) },
      {
        role: 'user',
        content: [
          request.trim() ? `# ユーザーの元の依頼\n${request.trim()}` : '',
          unmet.length > 0 ? `# 満たしていない全体の条件\n${unmet.map((u) => `- ${u}`).join('\n')}` : '',
          laterWishes(),
          testText ? `# テストの結果\n${testText}` : '',
          excerpts.length > 0 ? workspaceExcerptsText(excerpts) : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ]
    const entry = await ctx.call({ id: `repair-${round}`, seatIds: [manager.id], order: 'sequential', context: { type: 'brief', messages }, jsonSchema: REPAIR_SCHEMA, kind: 'plan', attempt: round }, manager, messages)
    if (!entry || entry.status !== 'done') return null
    let raw: unknown
    try {
      raw = extractJson(entry.content)
    } catch {
      return null
    }
    const o = (raw && typeof raw === 'object' ? raw : {}) as { seat?: unknown; instruction?: unknown; doneCriteria?: unknown }
    const name = typeof o.seat === 'string' ? o.seat.replace(/[「」]/g, '').trim() : ''
    const seat = agents.find((a) => a.name === name) ?? agents[0]
    const instruction = typeof o.instruction === 'string' ? o.instruction.trim() : ''
    const criteria = Array.isArray(o.doneCriteria) ? o.doneCriteria.filter((c): c is string => typeof c === 'string' && !!c.trim()) : []
    if (!instruction || criteria.length === 0) return null
    return { seat, instruction: instruction.slice(0, 20000), doneCriteria: formatCriteria(criteria) }
  }

  /** 直す作業を、計画の終わりに足す */
  function addFix(seatId: string, body: { instruction: string; doneCriteria: string }, fix: NonNullable<PlanTask['fix']>): PlanTask {
    let n = plan.tasks.filter((t) => t.fix).length + 1
    while (plan.tasks.some((t) => t.id === `fix${n}`)) n++
    const task: PlanTask = { id: `fix${n}`, seatId, instruction: body.instruction, doneCriteria: body.doneCriteria, dependsOn: [], fix }
    setPlan({ ...plan, tasks: [...plan.tasks, task] })
    board.set(task.id, { taskId: task.id, status: 'waiting', attempts: 0, rejects: 0 })
    options.onBoard?.(snapshot())
    return task
  }

  async function finish(): Promise<Finishing | undefined> {
    const criteria = plan.overallCriteria ?? []
    const integration = ctx.integration
    const agentTasks = (): PlanTask[] => plan.tasks.filter((t) => !t.fix && board.get(t.id)?.status === 'done' && board.get(t.id)?.agent?.branch)
    // エージェントの作業が無く、全体の条件も無ければ、仕上げはしない
    if (criteria.length === 0 && (!integration || agentTasks().length === 0)) return undefined
    const finishing: Finishing = { status: 'running', fixes: [], conflicts: 0, rounds: 0 }
    const emit = (): void => options.onFinishing?.({ ...finishing, fixes: [...finishing.fixes] })
    emit()
    const agentSeats = setup!.workers.filter(isAgentSeat)
    const fail = (problem: string): Finishing => {
      finishing.problem = finishing.problem ? `${finishing.problem}\n${problem}` : problem
      return finishing
    }
    /** 直す作業を動かして、合わせた結果に入れる。入らなければ、理由を返す */
    const runFix = async (task: PlanTask): Promise<string | null> => {
      if (!finishing.fixes.includes(task.id)) finishing.fixes.push(task.id)
      emit()
      for (;;) {
        // 許したもの（計画の needs）を渡すため、いつも計画から読み直す
        await runTask(plan.tasks.find((t) => t.id === task.id) ?? task)
        // 途中で「ネット・MCP が要る」と言って止まった：終わったものとして合わせずに、人の判断を待って、同じ直す作業を続ける
        if (!board.get(task.id)?.accessAsk) break
        if (!options.checkpoints) return `直す作業（${task.id}）が、ネット・MCP を使う許可を待っています。`
        for (;;) {
          takeDecisions()
          if (!held(task.id) || ctx.gate() !== 'ok') break
          await Promise.race([options.checkpoints.next(), ctx.stopped()])
        }
        if (ctx.gate() !== 'ok') return `直す作業（${task.id}）は、許可を待つあいだに止まりました。`
        // 許した・許さなかった：差し戻しとして、続きから動かす
        if (board.get(task.id)?.status !== 'rejected') break
      }
      const s = board.get(task.id)!
      if (s.status !== 'done') return `直す作業（${task.id}）が終わりませんでした（${TASK_STATUS_LABEL[s.status]}）。`
      if (!integration) return null
      try {
        const left = await integration.mergeFix(ctx.runId, agentTaskKey(plan, task.id))
        return left.length > 0 ? `直す作業（${task.id}）のあとも、ぶつかりの印が残っています：${left.slice(0, 5).join('、')}` : null
      } catch (e) {
        return `直す作業（${task.id}）の結果を、合わせられませんでした：${String(e)}`
      }
    }
    // 合わせるときに置く、チャットの作業者の画像（計画で決めた場所）
    const files: PlaceFile[] = plan.tasks.flatMap((t) => chatPlaces(t.id)).map(placeOf)
    let placedOnce = false
    // 前に止まった直す作業（許可を待っていて人が判断した・中断から続ける）は、新しく作らずに、先に終わらせる
    let stuck = false
    for (const t of plan.tasks.filter((t) => t.fix && leftoverFix(board.get(t.id)))) {
      const problem = await runFix(t)
      if (problem) {
        fail(problem)
        stuck = true
        break
      }
    }
    for (let round = 1; !stuck; round++) {
      if (ctx.gate() !== 'ok') break
      let evidence: { test?: string; files: string[]; diff: string }
      let testFailed = false
      if (integration && (agentTasks().length > 0 || files.length > 0)) {
        let built: IntegrationBuild
        try {
          built = await integration.build(
            ctx.runId,
            agentTasks().map((t) => agentTaskKey(plan, t.id)),
            placedOnce ? [] : files,
          )
          placedOnce = true
        } catch (e) {
          fail(`作業を合わせられませんでした：${String(e)}`)
          break
        }
        finishing.merged = built.ok
        if (!built.ok && built.conflict) {
          finishing.conflicts++
          emit()
          const conflict = built.conflict
          const source = plan.tasks.find((t) => agentTaskKey(plan, t.id) === conflict.task)
          if (!source || finishing.rounds >= MAX_FINISH_ROUNDS || agentSeats.length === 0) {
            fail(`作業を合わせるときに、ぶつかりました（${source?.id ?? conflict.task}：${conflict.files.join('、')}）。直す回数の上限に達したため、直していません。`)
            break
          }
          finishing.rounds++
          const others = plan.tasks.filter((t) => built.merged.includes(agentTaskKey(plan, t.id)) && (board.get(t.id)?.agent?.files ?? []).some((f) => conflict.files.includes(f)))
          const seat = ctx.seat(source.seatId) && isAgentSeat(ctx.seat(source.seatId)!) ? source.seatId : agentSeats[0].id
          const fixTask = addFix(seat, conflictFixTask(conflict.files, [source, ...others]), { kind: 'conflict', task: source.id })
          try {
            await integration.prepareFix(ctx.runId, agentTaskKey(plan, fixTask.id), conflict.task)
          } catch (e) {
            abort(fixTask.id, 'error', String(e))
            fail(`ぶつかりを直す作業を用意できませんでした：${String(e)}`)
            break
          }
          const problem = await runFix(fixTask)
          if (problem) {
            fail(problem)
            break
          }
          continue
        }
        let check: IntegrationCheck
        try {
          check = await integration.check(ctx.runId)
        } catch (e) {
          fail(`合わせた結果で、テストを動かせませんでした：${String(e)}`)
          break
        }
        const setupFailed = check.setup && !check.setup.passed ? check.setup : undefined
        const test = check.test ?? undefined
        finishing.test = test ? { command: test.command, passed: test.passed, timedOut: test.timedOut, output: test.output } : undefined
        finishing.files = check.diff.files
        testFailed = (test ? !test.passed : false) || !!setupFailed
        const pictures = imageFiles(check.diff.files)
        // 合わせた結果の画像に、チャットの作業者が作った曲・3D・動画を添える（置いたファイルの中身を、確認で見る・人が聞くため）
        const placedMedia = snapshot().flatMap((s) => (s.images ?? []).filter((i) => i.media))
        finishing.images = [...(pictures.length > 0 ? await ctx.taskImages({ agent: { runId: ctx.runId, taskKey: INTEGRATION_KEY, files: pictures } }) : []), ...placedMedia].slice(0, MAX_REPORT_IMAGES)
        emit()
        evidence = {
          test: [setupFailed ? commandText(setupFailed) : '', test ? commandText(test) : ''].filter(Boolean).join('\n\n') || undefined,
          files: check.diff.files,
          diff: diffExcerpt(check.diff),
        }
      } else {
        // 合わせるものが無い（チャットの作業者だけ）：成果物そのものを根拠にする
        const states = snapshot().filter((s) => s.status === 'done')
        finishing.images = states.flatMap((s) => s.images ?? []).slice(0, MAX_REPORT_IMAGES)
        evidence = { files: [], diff: `## 成果物\n${states.map((s) => `### ${s.taskId}\n${s.deliverable ?? ''}`).join('\n\n')}` }
      }
      if (criteria.length > 0) {
        // 画面で確かめる条件は、ファイルを読むだけの仕上げでは判定しない（人が確かめる条件として出し、直す作業も作らない。ISSUES 238）
        const judged = criteria.filter((c) => !isScreenCriterion(c))
        const verdicts = judged.length > 0 ? await judge(judged, evidence, finishing.images ?? [], round) : []
        if ('halted' in verdicts) {
          fail('全体の条件を判定できませんでした。')
          break
        }
        let next = 0
        finishing.verdicts = criteria.map((criterion) =>
          isScreenCriterion(criterion) ? { criterion, met: true, human: true, evidence: `${SCREEN_DEFERRED}（${SCREEN_OVERALL}）` } : verdicts[next++],
        )
        emit()
      }
      const unmet = (finishing.verdicts ?? []).filter((v) => !v.met)
      if (unmet.length === 0 && !testFailed) break
      // 直せるのは、合わせた結果のコピーで動くエージェントだけ
      if (!integration || agentSeats.length === 0 || agentTasks().length === 0) break
      if (finishing.rounds >= MAX_FINISH_ROUNDS) {
        fail('直す回数の上限に達したため、満たしていない条件が残っています。')
        break
      }
      finishing.rounds++
      emit()
      const body = await repairTask(agentSeats, unmet.map((v) => `${v.criterion}（根拠：${v.evidence}）`), testFailed ? evidence.test : undefined, round)
      if (!body) {
        fail('合わせた結果を直す作業を、マネージャーが書けませんでした。')
        break
      }
      const fixTask = addFix(body.seat.id, body, { kind: 'repair' })
      const problem = await runFix(fixTask)
      if (problem) {
        fail(problem)
        break
      }
      // 直す作業が、何も変えなかった：もう一度判定しても同じ。直す作業を重ねない（すでに満たしている・条件が今のコードとずれている、など。人が確かめる）
      if (board.get(fixTask.id)?.agent && (board.get(fixTask.id)?.agent?.files ?? []).length === 0) {
        fail(FIX_NO_CHANGE(fixTask.id))
        break
      }
    }
    finishing.status = finishing.problem || (finishing.verdicts ?? []).some((v) => !v.met) || finishing.test?.passed === false ? 'failed' : 'done'
    emit()
    return finishing
  }

  /** 作業ノートを、マネージャーに書き直させる（人が書いた行は、消えても足し戻す） */
  async function rewriteNote(before: WorkNote, finishing: Finishing | undefined): Promise<void> {
    const states = snapshot()
    const additions = states.flatMap((s) => noteAdditions(s.deliverable ?? '').map((a) => `- ${a}（${s.taskId}）`))
    const marked = (s: (typeof NOTE_SECTIONS)[number]): string => {
      const human = new Set((before.human?.[s] ?? []).map((l) => l.trim()))
      return before[s]
        .split('\n')
        .map((l) => (human.has(l.trim()) ? `【人】${l}` : l))
        .join('\n')
    }
    const current = NOTE_SECTIONS.map((s) => `## ${s}\n${marked(s) || '（空）'}`).join('\n\n')
    const run = states
      .map((s) => {
        const task = taskById(s.taskId)
        const files = s.agent?.files.length ? `\n  ファイル：${s.agent.files.slice(0, 20).join('、')}` : ''
        const placed = s.placed?.length ? `\n  置いた画像：${s.placed.join('、')}` : ''
        return `- ${s.taskId}（${TASK_STATUS_LABEL[s.status]}）：${(task?.instruction ?? '').replace(/\s+/g, ' ').slice(0, 200)}${files}${placed}`
      })
      .join('\n')
    let replaced: string[] = []
    const ask = async (body: string, id: string): Promise<Record<string, string> | null> => {
      const messages: ChatMessage[] = [
        { role: 'system', content: system(manager, noteInstruction(NOTE_LIMIT)) },
        { role: 'user', content: body },
      ]
      const entry = await ctx.call({ id, seatIds: [manager.id], order: 'sequential', context: { type: 'brief', messages }, jsonSchema: NOTE_SCHEMA, kind: 'review' }, manager, messages)
      if (!entry || entry.status !== 'done') return null
      try {
        const raw = extractJson(entry.content) as Record<string, unknown>
        const out: Record<string, string> = {}
        for (const s of NOTE_SECTIONS) out[s] = typeof raw?.[s] === 'string' ? (raw[s] as string).replace(/【人】\s*/g, '') : ''
        // 人の決めたことを外せるのは、この実行に人の依頼があるときだけ（最初の書き直しの返事から）
        if (id === 'note' && request.trim() && Array.isArray(raw?.replaced)) {
          replaced = (raw.replaced as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 20)
        }
        return out
      } catch {
        return null
      }
    }
    const body = [
      `# いまの作業ノート（decisions＝決めたこと／progress＝進み具合／artifacts＝成果物の一覧）\n${current}`,
      request.trim() ? `# この実行の依頼\n${request.trim()}` : '',
      `# この実行の作業\n${run}`,
      additions.length > 0 ? `# 作業者の「ノートに足すこと」\n${additions.join('\n')}` : '',
      finishing?.verdicts?.length ? overallReportNote(finishing.verdicts) : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const written = await ask(body, 'note')
    if (!written) return
    let note = mergeManagerNote(before, written as Record<(typeof NOTE_SECTIONS)[number], string>, replaced)
    if (noteLength(note) > NOTE_LIMIT) {
      // 長すぎたら、1回だけ縮めてもらう。それでも長ければ、進み具合の古いほうから切る
      const shorter = await ask(`次の作業ノートが、${NOTE_LIMIT}字を超えています。意味を変えずに、${NOTE_LIMIT}字以内に縮めてください。\n\n${NOTE_SECTIONS.map((s) => `## ${s}\n${note[s]}`).join('\n\n')}`, 'note-shorten')
      if (shorter) note = mergeManagerNote(before, shorter as Record<(typeof NOTE_SECTIONS)[number], string>, replaced)
      const over = noteLength(note) - NOTE_LIMIT
      if (over > 0) note = { ...note, progress: note.progress.slice(Math.min(note.progress.length, over)) }
    }
    options.onNote?.(note)
  }
}

/** 最終報告に添える画像の数の上限 */
export const MAX_REPORT_IMAGES = 8

const commandText = (r: AgentCommandResult): string => `${r.command}：${r.passed ? '通った' : r.timedOut ? '時間切れ' : '通らなかった'}\n${r.output.slice(-3000)}`
