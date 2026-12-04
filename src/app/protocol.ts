import type { AttachmentRef, ModeConfig, NoteSection, Plan, RecoveryChoice, Seat, UnverifiedDecision } from '../engine'
import type { Catalog } from '../catalog'
import type { McpServerView } from './mcp'
import type { IssueDetail, IssueItem } from './issues'
import type { MemoryScope } from '../memory/memory'
import type { ModeChoice, SeatPart } from './modeChoice'
import type { LimitKey } from './limits'
import type { ScheduleInput } from './schedule'
import type { WatchInput } from './watch'
import type { Conversation, KeyReadiness, ModelNews, ModelsState, Settings, TeamInfo } from './types'

// 画面と実行（コア）のあいだの取り決め。
// 画面は「コマンド」を送り、コアは「イベント」を返す。どちらも JSON にできる値だけでできている。
// PC の画面も、将来のスマホの画面も、この同じコマンドとイベントで操作する。
// APIキーの登録・削除は、ここには無い（キーは遠隔の経路を通さない。PC の画面から Rust に直接頼む）。

export const PROTOCOL_VERSION = 3

// 同じ会話を、2つの画面（PC とスマホ）から同時に編集したときの扱い：
// - 席や設定の変更は、項目ごとに届く。別の項目どうしは、両方とも残る。同じ項目は、後から届いたほうが残る
// - 計画の編集は、計画の全体を送るので、古い版をもとにした編集は、受け付けない（plan_edit の base）。受け付けなかったことは、conflict のイベントで知らせる
// - 会話が変わったイベントには、どの画面のコマンドで変わったか（by）が付く。編集中に、ほかの画面が同じ会話を変えたら、画面が知らせる

/** コアが持つ状態の全体。画面は、これの写しを持つ */
export interface CoreState {
  protocol: number
  /** この状態が、何番目のイベントまでを反映しているか */
  seq: number
  conversations: Conversation[]
  settings: Settings
  models: Record<string, ModelsState>
  keys: KeyReadiness
  /** おすすめ構成・テンプレート・モデルの後継の対応（同梱の版か、取得した新しい版） */
  catalog: Catalog
  news: ModelNews
  /** チーム（メンバーと予算）。チームで動かすエンジンでだけ、入る */
  team?: TeamInfo | null
  /** 外のサービス（MCP）のサーバーの様子（名前・状態・道具の一覧。鍵・トークンと、引数の形は、入っていない） */
  mcp?: McpServerView[]
  /**
   * 記憶（PC の中のメモの中身）。記憶が使えない環境（サーバー版）では、無い。
   * 届くのは、PC の画面と、組み合わせた端末（暗号化された通り道）だけ。運営のサーバーには、送らない
   */
  memory?: MemoryScope[]
}

/** どの画面からのコマンドか（画面が、起動のたびに作る名前。同時に編集したときの知らせに使う） */
export type CoreCommand = CoreCommandBody & { origin?: string }

export type CoreCommandBody =
  /** 状態の全体を送り直してもらう（画面を開いた直後や、イベントを取りこぼしたとき） */
  | { type: 'hello' }
  | { type: 'conversation_new'; id: string }
  | { type: 'conversation_rename'; id: string; title: string }
  // 0.6.42：一覧での置き場所（後回し・片づけた・ふだんに戻す）
  | { type: 'conversation_shelf'; id: string; shelf: 'later' | 'done' | null }
  | { type: 'conversation_remove'; id: string }
  // 0.6.48：part を付けると、足した席を、その役割にする（指揮・レビュー・まとめ役。前にその役だった席は、ふつうの席に戻る）
  | { type: 'seat_add'; convId: string; part?: SeatPart }
  | { type: 'seat_update'; convId: string; seatId: string; patch: Partial<Omit<Seat, 'id'>> }
  | { type: 'seat_move'; convId: string; seatId: string; delta: -1 | 1 }
  | { type: 'seat_remove'; convId: string; seatId: string }
  | { type: 'mode_set'; convId: string; change: Partial<ModeConfig> }
  /** 進め方を選ぶ：設定を変えて、その進め方に要る数の席を用意する（1対1なら、2つ目からの席は、しまっておく） */
  | { type: 'mode_choose'; convId: string; choice: ModeChoice }
  /** 予算（米ドル）。-1 は無制限（0.6.14） */
  | { type: 'budget_set'; convId: string; budgetUsd: number }
  /** 0.6.14：この会話だけの、時間と道具の回数の上限（-1 は無制限・null は設定のとおりに戻す） */
  | { type: 'limits_set'; convId: string; patch: Partial<Record<LimitKey, number | null>> }
  /** 0.6.14：止めずに知らせたこと（同じ条件の不合格が続く・費用が増えた）の知らせを閉じる */
  | { type: 'watch_close'; convId: string; runId: string }
  /** attachments は、PC の画面で選んだ添付の控え（中身は入っていない。中身は、コアが送るときに読む） */
  | { type: 'send'; convId: string; text: string; attachments?: AttachmentRef[] }
  /** 0.6.0：「前の実行を取り込みますか？」の答え（integrate＝取り込んでから送る／continue＝取り込まずに続ける／cancel＝送らない） */
  | { type: 'send_choice'; convId: string; choice: 'integrate' | 'continue' | 'cancel' }
  /** PC の画面で作業場所を選んだ・外したので、コアに読み直してもらう（場所そのものは、この命令では渡せない） */
  | { type: 'workspace_sync'; convId: string }
  | { type: 'stop'; convId: string }
  /** base は、この編集のもとにした計画の版（RunRecord.planRev）。いまの版と違えば、受け付けない（ほかの画面が、先に変えた） */
  | { type: 'plan_edit'; convId: string; plan: Plan; base?: number }
  | { type: 'plan_approve'; convId: string }
  | { type: 'plan_regenerate'; convId: string }
  /** 承認待ち・判断待ちの実行を取り消す */
  | { type: 'run_cancel'; convId: string }
  | { type: 'task_decide'; convId: string; taskId: string; decision: UnverifiedDecision }
  /** 中断した作業を、続きから進めるか・ブランチのまま残すか・捨てるか */
  | { type: 'task_recover'; convId: string; taskId: string; choice: RecoveryChoice }
  /**
   * 「終わったら止めて見る」作業への、人の判断：続ける／意見を添えて差し戻す／残りの計画を変えて続ける。
   * 実行の途中でも（ほかの作業が動いていても）、判断待ちのあとでも、送れる。スマホからも送れる
   */
  | { type: 'checkpoint_decide'; convId: string; taskId: string; action: 'continue' | 'redo' | 'replan' | 'grant' | 'deny' | 'secrets_ok' | 'secrets_skip'; notes?: string; tasks?: { id: string; instruction?: string; doneCriteria?: string }[] }
  /**
   * 新しい「並列」で、終わった作業を、あとから見直す：cross＝別の会社にレビューしてもらう／manager＝マネージャーに任せる。
   * 取り込む前の、終わった実行だけ
   */
  | { type: 'task_later'; convId: string; runId: string; taskId: string; kind: 'cross' | 'manager' }
  /** 0.6.16：画面から頼めるのは、止めることだけ（開くのは、チャットで「開いて」と頼んだときだけ。play_start・play_open は、やめた） */
  | { type: 'play_stop'; convId: string; runId: string; key: string }
  | { type: 'play_send_back'; convId: string; runId: string; taskId: string; notes: string }
  /** 0.6.0（C）：差分の行に、コメントを付ける（add）・送る前の下書きを外す（remove） */
  | { type: 'diff_comment'; convId: string; runId: string; taskId: string; add?: { file: string; line: number; side: 'new' | 'old'; context: string; lineText?: string; text: string }; remove?: string }
  /** 0.6.0（C）：下書きのコメントを付けて、その作業を差し戻す */
  | { type: 'diff_send_back'; convId: string; runId: string; taskId: string }
  /** 0.6.0（E）：人が公式のアプリで直した変更を、読み直す */
  | { type: 'task_reread'; convId: string; runId: string; taskId: string }
  /** 0.6.0（A）：席のタブから、その席の作業者に直接話しかける。now は「今すぐ割り込む」 */
  | { type: 'seat_message'; convId: string; seatId: string; text: string; now?: boolean }
  /** 0.6.35：人が、その席の作業者の会話を、ターミナルで引き継ぐ・AI に戻す（一言を添えて）・ターミナルを開き直す（PC の画面だけ。スマホ・チームのサーバーからは通さない） */
  | { type: 'seat_handover'; convId: string; seatId: string }
  | { type: 'seat_handback'; convId: string; seatId: string; text?: string }
  | { type: 'seat_handover_reopen'; convId: string; seatId: string }
  /** 0.6.0（A）：全体のタブから、実行の途中で、マネージャーに話しかける */
  | { type: 'manager_message'; convId: string; text: string }
  /** 0.6.36：作業中の入力欄。「終わったら送る」に足す・取り消す・「いま伝える」 */
  | { type: 'queue_add'; convId: string; text: string }
  | { type: 'queue_remove'; convId: string; id: string }
  | { type: 'steer'; convId: string; text: string }
  /** 0.6.0（A）：マネージャーが出した、作業の書き直しを、承認する・やめる */
  | { type: 'amend_decide'; convId: string; runId: string; approve: boolean }
  /** 開いたもの：書き換わった台本を確かめたので、秘密を渡して、動かし直す */
  | { type: 'play_secrets_ok'; convId: string; runId: string; key: string }
  /** 0.6.15：言葉で開いた、作業場所そのもの（取り込んだあと）：止める（0.6.16 から、画面からは開かない）・書き換わった台本を確かめた */
  | { type: 'ws_play'; convId: string; action: 'stop' }
  | { type: 'ws_play_secrets_ok'; convId: string }
  /** 0.6.15：中継の「言葉で開く」の道具の呼び出し（Rust から。答えは platform.play.workspace.answer で返す）。file は 0.6.16 */
  | { type: 'open_tool'; reqId: string; convId: string; action: string; target?: string | null; file?: string | null }
  /** 0.6.40：ほかの AI から、このアプリを操作する MCP の道具の呼び出し。アプリの中（Rust）だけが送る。スマホ・チームの人からは送れない */
  | { type: 'control_tool'; reqId: string; tool: string; args?: unknown }
  /** 作業ノートの1つの欄を、人が直す（人の直しが勝つ） */
  | { type: 'note_edit'; convId: string; section: NoteSection; text: string }
  /** 作業ノートを、リポジトリにも置くか（既定はオフ） */
  | { type: 'note_repo'; convId: string; inRepo: boolean }
  /** 中断した実行を、再開する（中断した作業の扱いを、全部選んだあと） */
  | { type: 'run_resume'; convId: string }
  | { type: 'settings_update'; patch: Partial<Settings> }
  | { type: 'models_reload'; providerId: string }
  /** 役割の指示のテンプレートを、その会話の席に当てはめる */
  | { type: 'template_apply'; convId: string; templateId: string }
  /** 「契約だけで始める」：ログインしてある CLI と、登録してあるエージェントで、席を組む（API キーを使わない） */
  | { type: 'subscription_start'; convId: string; template: 'single' | 'team' }
  /** 席のモデルを、同じ系列の新しい版に切り替える（ユーザーがボタンで頼んだとき） */
  | { type: 'seat_switch'; convId: string; seatId: string }
  /** 新しい版への切り替えを、元に戻す */
  | { type: 'seat_switch_undo'; convId: string; seatId: string }
  /** 直接つないだ呼び出しが失敗した発言について、その席を OpenRouter 経由に切り替えて、同じ依頼をもう一度送る */
  | { type: 'retry_via_openrouter'; convId: string; entryId: string }
  /** 並列で答えさせたあと、まとめ役の席に、全員の回答を見比べて整理させる */
  | { type: 'summarize'; convId: string }
  /**
   * 承認待ちの道具を、許す／断る。always は、「これからは、たずねずに動かしてよい」（読むだけの道具にだけ、効く）。
   * スマホの遠隔操作からも、送れる
   */
  | { type: 'tool_decide'; convId: string; approvalId: string; allow: boolean; always?: boolean }
  /** 記憶を1つ足す。scope は、範囲の名前（global か、作業場所の ws-…）。作業場所の記憶を、初めて作るときは、その会話（convId）の作業場所から、名前を決める */
  | { type: 'memory_add'; scope: string; text: string; convId?: string }
  | { type: 'memory_edit'; scope: string; id: string; text: string }
  | { type: 'memory_remove'; scope: string; id: string }
  /** 記憶を、全部消す（scope があれば、その範囲だけ） */
  | { type: 'memory_clear'; scope?: string }
  /** メモを、読み直す（人が、メモのファイルを手で直したあと） */
  | { type: 'memory_reload' }
  /** その会話で、記憶を使うか（オフにすると、添えている記憶も、外す。オンに戻すと、次の送信で、選び直す） */
  | { type: 'memory_use'; convId: string; on: boolean }
  | { type: 'play_check_use'; convId: string; on: boolean }
  /** その会話に添えている記憶を、1つ外す（記憶そのものは、消さない） */
  | { type: 'memory_drop'; convId: string; id: string }
  /** 文書・表を、人が新しく作る（空のもの）。id は、画面が開くために、先に決めておく番号（使われていなければ、その番号になる） */
  | { type: 'doc_new'; convId: string; kind: 'doc' | 'sheet' }
  /** 文書・表を、人が直す（中身か、題名）。前の版は、履歴に残る */
  | { type: 'doc_save'; convId: string; docId: string; content?: string; title?: string }
  /** 前の版に戻す（戻したことも、新しい版として残る） */
  | { type: 'doc_restore'; convId: string; docId: string; rev: number }
  | { type: 'doc_remove'; convId: string; docId: string }
  /** 作った画像の、元の大きさのものを送ってもらう（image_view のイベントで届く。会話に入っているのは、小さい写しだけ） */
  | { type: 'image_view'; convId: string; imageId: string }
  /** 返事1つだけをやり直す（後ろの発言に影響しない場面だけ） */
  | { type: 'entry_redo'; convId: string; entryId: string }
  /** 0.6.17：巻き戻し（その発言のあとを畳み、作業用のコピーのファイルを、その時点に戻す）・戻すのをやめる */
  | { type: 'rewind'; convId: string; entryId: string }
  | { type: 'rewind_undo'; convId: string; rewindId: string }
  /** 0.6.17：作業ごとの巻き戻し（作業のカードから。その作業のファイルだけ）・やめる */
  | { type: 'task_rewind'; convId: string; runId: string; taskId: string; seq: number }
  | { type: 'task_rewind_undo'; convId: string; runId: string; taskId: string }
  /** エージェントが作業した実行の成果を、いまのブランチに取り込む／ブランチのまま残す／捨てる */
  | { type: 'agent_integrate'; convId: string; runId: string }
  /** 0.6.13：自動で取り込んだものを、取り消す（取り込みの分だけを戻すコミットを足す）・自動の結果の知らせを閉じる */
  | { type: 'agent_undo_integrate'; convId: string; runId: string }
  | { type: 'auto_notice_close'; convId: string; runId: string }
  /** 0.6.13：その会話で、合格したら自動で取り込むか（設定と同じにすると、設定のとおりに戻る） */
  | { type: 'auto_integrate_use'; convId: string; on: boolean }
  /** 0.6.0（D）：PR にする（もう PR があれば、送り直す）・CI とコメントを見直す・作業者に直してもらう */
  | { type: 'pr_push'; convId: string; runId: string }
  | { type: 'pr_refresh'; convId: string; runId: string }
  | { type: 'pr_fix'; convId: string; runId: string; seatId: string }
  | { type: 'agent_keep'; convId: string; runId: string }
  | { type: 'agent_discard'; convId: string; runId: string }
  /** エージェントの作業の、差分の全体か、全部の出力（ログ）を送ってもらう（agent_view のイベントで届く） */
  | { type: 'agent_view'; convId: string; runId: string; taskId: string; what: 'diff' | 'log' }
  /** 0.6.24：決まった時間に動かす（null は、やめる）。送る依頼・時刻・曜日 */
  // 0.8.46：add は新しい予定を足す・scheduleId はその予定を書き換える（null は消す）。どちらも無ければ、1つ目の予定
  | { type: 'schedule_set'; convId: string; schedule: ScheduleInput | null; scheduleId?: string; add?: boolean }
  // 0.6.42：予定を、今すぐ1回動かす（見送る訳があれば、見送る）。0.8.46：scheduleId が無ければ、1つ目
  | { type: 'schedule_run'; convId: string; scheduleId?: string }
  /** 0.6.65：出来事で動かす（null は、やめる） */
  | { type: 'watch_set'; convId: string; watch: WatchInput | null }
  /** 0.6.65：出来事を、いま確かめる */
  | { type: 'watch_check'; convId: string }
  /** 0.6.65：「留守のあいだに」のまとめで、見たことにする */
  | { type: 'away_seen'; runs: { convId: string; runId: string }[] }
  // 0.6.42：PR の CI が失敗したら、自動で、この席に直してもらう（seatId が null ならやめる。max は 1〜3）
  | { type: 'pr_autofix'; convId: string; runId: string; seatId: string | null; max?: number }
  /** 0.6.24：作業場所のリポジトリの、開いている Issue の一覧を送ってもらう（issue_list のイベントで届く） */
  | { type: 'issue_list'; convId: string }
  /** 0.6.24：1つの Issue を読んで、入力欄に入れる文を送ってもらう（issue_text のイベントで届く） */
  | { type: 'issue_read'; convId: string; number: number }
  /** 「効果を測る」：同じ依頼を、A（エージェント1つだけ）と、B（いまの席とモード）の順に実行する */
  | { type: 'compare_start'; convId: string; text: string }
  /**
   * 比較検証（ベンチマーク）の、1回ぶんの実行を始める（「効果を測る」を、組み合わせごとに1回ずつ動かせる形にしたもの）。
   * plan が fixed なら、依頼をそのまま、エージェントの席への1つの作業にする。manager なら、ふつうのマネージャー型（計画から）。
   * solo が true なら、エージェントだけ（確認もレビューもしない。fixed のときだけ）。
   * false なら、マネージャー席が、差分のレビューと確認をする（差し戻しも、いつもどおり）
   */
  | { type: 'bench_start'; convId: string; text: string; plan: 'fixed' | 'manager'; solo: boolean }
  /** モデル一覧と設定ファイルを、いますぐ取り直す */
  | { type: 'refresh' }
  /** 新着のお知らせを閉じる */
  | { type: 'news_dismiss' }
  | { type: 'favorite_toggle'; providerId: string; modelId: string }
  /**
   * チームのメンバーと予算が変わった。エンジンを動かしているサーバー（Rust 側）だけが送る。
   * 画面からは、送れない（Rust 側が、通さない。メンバーと予算の変更は、権限を確かめる頼みごとで行う）
   */
  | { type: 'team_sync'; team: TeamInfo | null }

export type CoreEventBody =
  | { type: 'snapshot'; state: CoreState }
  /** 会話が1つ、新しくできたか、変わった。by は、どの画面のコマンドで変わったか（実行の進みなど、コマンドによらない変化には、付かない） */
  | { type: 'conversation'; conversation: Conversation; by?: string }
  /** 編集を、受け付けなかった（ほかの画面が、先に変えていた）。画面は、最新の内容を見せて、そのことを知らせる */
  | { type: 'conflict'; convId: string; what: 'plan'; by?: string }
  | { type: 'conversation_removed'; id: string }
  /** 生成中の発言に、文章の断片が足された */
  | { type: 'entry_delta'; convId: string; entryId: string; text: string }
  | { type: 'settings'; settings: Settings }
  | { type: 'models'; providerId: string; models: ModelsState }
  | { type: 'keys'; keys: KeyReadiness }
  | { type: 'catalog'; catalog: Catalog }
  | { type: 'news'; news: ModelNews }
  | { type: 'team'; team: TeamInfo | null }
  | { type: 'mcp'; servers: McpServerView[] }
  | { type: 'memory'; memory: MemoryScope[] }
  /** 頼まれた差分・ログの中身（状態には入れない。頼んだ画面が、その場で見せる） */
  | { type: 'agent_view'; convId: string; runId: string; taskId: string; what: 'diff' | 'log'; text: string }
  /** 0.6.24：頼まれた Issue の一覧（状態には入れない。by は、頼んだ画面） */
  | { type: 'issue_list'; convId: string; items?: IssueItem[]; error?: string; by?: string }
  /** 0.6.24：頼まれた Issue（状態には入れない。頼んだ画面が、入力欄に入れる） */
  | { type: 'issue_text'; convId: string; issue?: IssueDetail; error?: string; by?: string }
  /** 頼まれた画像の中身（base64。状態には入れない） */
  | { type: 'image_view'; convId: string; imageId: string; mime: string; data: string }

/** イベントには通し番号が付く。抜けに気づいたら、画面は hello で全体を取り直す */
export type CoreEvent = CoreEventBody & { seq: number }

/** イベントを状態の写しに反映する（画面側で使う。副作用なし）。 */
export function applyEvent(state: CoreState, event: CoreEvent): CoreState {
  switch (event.type) {
    case 'snapshot':
      return event.state
    case 'conversation': {
      const exists = state.conversations.some((c) => c.id === event.conversation.id)
      return {
        ...state,
        seq: event.seq,
        conversations: exists
          ? state.conversations.map((c) => (c.id === event.conversation.id ? event.conversation : c))
          : [event.conversation, ...state.conversations],
      }
    }
    case 'conversation_removed':
      return { ...state, seq: event.seq, conversations: state.conversations.filter((c) => c.id !== event.id) }
    case 'entry_delta':
      return {
        ...state,
        seq: event.seq,
        conversations: state.conversations.map((c) =>
          c.id === event.convId
            ? { ...c, entries: c.entries.map((e) => (e.id === event.entryId ? { ...e, content: e.content + event.text } : e)) }
            : c,
        ),
      }
    case 'settings':
      return { ...state, seq: event.seq, settings: event.settings }
    case 'models':
      return { ...state, seq: event.seq, models: { ...state.models, [event.providerId]: event.models } }
    case 'keys':
      return { ...state, seq: event.seq, keys: event.keys }
    case 'catalog':
      return { ...state, seq: event.seq, catalog: event.catalog }
    case 'news':
      return { ...state, seq: event.seq, news: event.news }
    case 'team':
      return { ...state, seq: event.seq, team: event.team }
    case 'mcp':
      return { ...state, seq: event.seq, mcp: event.servers }
    case 'memory':
      return { ...state, seq: event.seq, memory: event.memory }
    case 'agent_view':
    case 'issue_list':
    case 'issue_text':
    case 'image_view':
    case 'conflict':
      return { ...state, seq: event.seq }
  }
}

/** イベントの受け取り方：そのまま反映する／無視する／抜けがあるので全体を取り直す */
export type Reception = 'apply' | 'ignore' | 'resync'

export function receptionOf(lastSeq: number | null, event: CoreEvent): Reception {
  if (event.type === 'snapshot') return 'apply'
  // まだ全体を受け取っていない間のイベントは、全体に含まれて届くので無視する
  if (lastSeq === null) return 'ignore'
  if (event.seq <= lastSeq) return 'ignore'
  return event.seq === lastSeq + 1 ? 'apply' : 'resync'
}
