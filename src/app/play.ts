// 作ったものを開く（Web のもの）：エージェントが作ったもの（作業用のコピー）や作業場所を、この PC の中だけで動かして見る。
// 0.6.16 から、開くのは、チャットで「開いて」と頼んだときだけ（実行のカードのボタンと、終わったときに自動で開くのは、やめた）。
// ここには、画面とコアの両方が使う、通信をしない決まりだけを置く（動かすのは Rust 側）。

import { INTEGRATION_KEY, type AgentKind, type CheckToolsPlatform, type TaskState } from '../engine'
import type { OpenNote, OpenProbe } from './openByChat'
import type { RunRecord } from './types'

/**
 * consent＝作業場所への同意を待っている／starting＝立ち上げ中／running＝動いている／stopped＝止まった／failed＝始められなかった
 */
export type PlayStatus = 'consent' | 'starting' | 'running' | 'stopped' | 'failed'

/** 動かしているもの1つの様子（実行の記録に入る。キーは、作業用のコピーの名前か、合わせた結果の integ） */
export interface PlayState {
  status: PlayStatus
  /** Rust 側の ID */
  id?: string
  url?: string
  /** script＝package.json の台本／static＝読むだけで配る */
  kind?: 'script' | 'static'
  /** 動かしたもの（npm run dev など） */
  command?: string
  /** 出力の最後の部分（秘密らしき文字列は、Rust 側で伏せてある） */
  log?: string[]
  exitCode?: number
  /** 始められなかった・止まった理由（エラーの種類。idle＝しばらく使わなかった） */
  error?: string
  /** 0.6.15 までの記録：終わったときに自動で開いた（0.6.16 から、自動では開かない。前の記録を読めるように残す） */
  auto?: boolean
  /** この作業場所の秘密を渡さずに動かした理由の、書き換わった台本（人がまだ確かめていないもの。0.5.4） */
  secretsHeld?: string[]
  /** 0.6.17：チャットで開くように頼まれた発言（開いた・止まったの1行を、ここに足す） */
  noteEntry?: string
}

/** Rust 側から返る形 */
export interface PlayView {
  id: string
  runId: string
  taskId: string
  kind: string
  command: string
  url?: string | null
  running: boolean
  exitCode?: number | null
  log: string[]
  reason?: string | null
  /** この作業場所の秘密を渡さなかった理由の、書き換わった台本（人がまだ確かめていないもの） */
  secretsHeld?: string[]
}

export type PlayOpen = 'window' | 'browser'

/** 動かす窓口（デスクトップ版だけ。無ければ、作ったものを開くことはできない） */
export interface PlayPlatform {
  start(convId: string, runId: string, taskKey: string, open: PlayOpen | 'none'): Promise<PlayView>
  open(id: string, how: PlayOpen): Promise<void>
  stop(id: string): Promise<void>
  status(id: string): Promise<PlayView | null>
  /**
   * 0.6.15：言葉で開く。作業場所そのもの（取り込んだあと）を動かす・その書き換わった台本を人が確かめた・
   * フォルダか VS Code で開く（開けるのは、その会話の作業場所か、その会話の実行の作業用のコピーだけ。返すのは開いた場所）・
   * 中継の道具の呼び出しに答える
   */
  workspace?: {
    start(convId: string, baseRun: string | undefined, open: PlayOpen | 'none'): Promise<PlayView>
    approve(convId: string, baseRun: string): Promise<string[]>
    openIn(convId: string, runId: string | undefined, taskKey: string | undefined, how: 'folder' | 'vscode'): Promise<string>
    answer(reqId: string, content: string, isError: boolean): Promise<void>
    /** 0.6.16：その場所の中身の見立て（Web のものか・動かせないプロジェクトか・既定のアプリで開けるファイル） */
    probe?(convId: string, runId: string | undefined, taskKey: string | undefined): Promise<OpenProbe>
    /** 0.6.16：その場所の中の1つのファイル（相対パス）を、この PC の既定のアプリで開く。返すのは開いた場所。種類と場所は Rust が確かめる */
    openFile?(convId: string, runId: string | undefined, taskKey: string | undefined, path: string): Promise<string>
    /** 0.6.17：言葉で「ターミナル開いて」。PC の画面に、ターミナルを開く（出力は AI に見せない）。返すのは開いた場所 */
    terminal?(convId: string, runId: string | undefined, taskKey: string | undefined): Promise<string>
    /** 0.6.18：その会話で、いま動いているターミナルの数（AI の「ターミナルを開いた」を確かめるため。出力は読まない） */
    terminals?(convId: string): Promise<number>
    /**
     * 0.6.35：人が、作業者（Claude Code・Codex CLI）の会話を引き継ぐ。その作業用のコピーで、PC の画面にターミナルを開き、
     * その会話の続き（claude --resume・codex resume）を打ち込む。キーは渡さない（その CLI の、ふだんのログインで動く）。PC のアプリだけ
     */
    handover?(convId: string, runId: string, taskKey: string, kind: AgentKind, session: string | undefined): Promise<void>
  }
  /**
   * 0.5.5「動かして確かめる」：確認の前に動かす（窓は開かない）・止める・画面の写しを読む。
   * start は、計画の承認を、作業場所ごとの同意の代わりにする（承認の画面に、そう出す）
   */
  check?: {
    start(convId: string, runId: string, taskKey: string): Promise<{ id: string; url: string; browser: string }>
    stop(id: string): Promise<void>
    shot(runId: string, ref: string): Promise<{ mime: string; base64: string }>
    /** 0.5.6：API キーの席が、ブラウザの道具を使う（始める・呼ぶ・終える。決まりは、Rust 側の中継で守る） */
    tools?: CheckToolsPlatform
  }
}

/** 作業用のコピーが、まだ残っている（取り込む前の）実行か */
const worktreesKept = (run: RunRecord): boolean => !run.integration || run.integration.status === 'pending' || run.integration.status === 'pr'

/** エージェントが作業して、終わった作業（作業用のコピーがあるもの） */
export const doneAgentTasks = (run: RunRecord): TaskState[] => (run.board ?? []).filter((s) => s.agent && s.status === 'done')

/** 「全部を合わせたもの」を開けるか：マネージャー型は仕上げで合わせ終えたとき、並列はエージェントの作業が2つ以上終わったとき（その場で合わせる） */
export function wholePlayable(run: RunRecord): boolean {
  if (!worktreesKept(run) || run.status !== 'completed') return false
  if (run.direct) return doneAgentTasks(run).length >= 2
  return run.finishing?.merged === true
}

/** その作業用のコピーを開けるか（作業ごと）。取り込む前なら、実行が終わる前でも、終わった作業は開ける */
export function taskPlayable(run: RunRecord, state: TaskState): boolean {
  return worktreesKept(run) && !!state.agent && state.status === 'done' && run.status !== 'interrupted'
}

/** 開いてよい鍵（作業用のコピーの名前と、integ）。届いた命令を確かめるのに使う */
export function playKeys(run: RunRecord): string[] {
  const keys = (run.board ?? []).filter((s) => taskPlayable(run, s)).map((s) => s.agent!.key)
  return wholePlayable(run) ? [...keys, INTEGRATION_KEY] : keys
}

/**
 * 満たしていない条件があるか（箱に、そう出す）。
 * マネージャー型：仕上げが「できた」でない・合格にしないまま採用した作業がある。並列：終わっていない作業がある
 */
export function playUnmet(run: RunRecord): boolean {
  const board = run.board ?? []
  if (board.some((s) => s.status !== 'done' || s.forced || s.acceptedUnverified)) return true
  if (run.direct) return false
  return !!run.finishing && run.finishing.status !== 'done'
}

/**
 * 0.6.2（D）・0.6.16・0.6.17：カードに、開くことについて聞く箱を出すか。出すのは、ボタンが要るとき
 * （同意を待っている・秘密を渡さずに動いていて、台本の確かめを待っている）と、人が差し戻せるものがあるときだけ。
 * 動いている様子・「止める」は出さない（開く・止めるは、チャットで頼む。開いた・止まったは、発言の下の1行）。
 * 捨てた実行・取り込んだあとの実行に、「許しますか」のカードを残さない
 */
export function showPlayBox(run: RunRecord, taskKey: string): boolean {
  const play = run.play?.[taskKey]
  if (playActive(play) && (play?.secretsHeld?.length ?? 0) > 0) return true
  if (!playKeys(run).includes(taskKey)) return false
  if (play?.status === 'consent') return true
  return taskKey === INTEGRATION_KEY ? sendBackTargets(run).length > 0 : (run.board ?? []).some((s) => s.agent?.key === taskKey && canSendBack(run, s))
}

/**
 * 0.6.16：その実行の成果を、チャットの「開いて」で開けるか（カードに、その1行を出す）。
 * 取り込む前の作業用のコピーがあるか、取り込んだあと（作業場所そのものを開ける）
 */
export const openableByChat = (run: RunRecord): boolean => playKeys(run).length > 0 || (run.integration?.status === 'merged' && doneAgentTasks(run).length > 0)

/** 人が差し戻せるか：取り込む前の、終わった実行の、終わった作業 */
export function canSendBack(run: RunRecord, state: TaskState): boolean {
  return run.status === 'completed' && worktreesKept(run) && state.status === 'done' && !!run.plan
}

/** 全部を合わせたものを差し戻すときの、戻し先の候補（エージェントの作業。計画の順） */
export const sendBackTargets = (run: RunRecord): TaskState[] => (run.board ?? []).filter((s) => s.agent && canSendBack(run, s))

/** 動いている（か、立ち上げ中の）ものがあるか */
export const playActive = (p: PlayState | undefined): boolean => p?.status === 'running' || p?.status === 'starting'

/** 前回の起動で動いていたものは、もう止まっている（アプリを終えると、Rust 側が止める） */
export function settlePlays(run: RunRecord): RunRecord {
  if (!run.play || !Object.values(run.play).some((p) => playActive(p) || p?.status === 'consent')) return run
  // 0.6.16：前回の同意の待ち（前の版の自動で開くものを含む）は、もう誰も待っていないので、捨てる（開くのは、また頼んだとき）
  const kept = Object.entries(run.play).filter(([, p]) => p?.status !== 'consent')
  return { ...run, play: Object.fromEntries(kept.map(([k, p]) => [k, playActive(p) ? { ...p, status: 'stopped' as const } : p])) }
}

/** Rust 側の様子を、記録の形にする（出力は、最後の 60 行まで） */
export function fromView(view: PlayView, before?: PlayState): PlayState {
  // idle＝しばらく使わなかった・closed＝窓を閉じた（0.6.17）は、止めたのであって、失敗ではない
  const failed = !view.running && !!view.reason && view.reason !== 'idle' && view.reason !== 'closed'
  return {
    status: view.running ? 'running' : failed ? 'failed' : 'stopped',
    id: view.id,
    ...(view.url ? { url: view.url } : {}),
    ...(view.kind === 'script' || view.kind === 'static' ? { kind: view.kind } : {}),
    command: view.command.slice(0, 200),
    log: view.log.slice(-60).map((l) => l.slice(0, 2000)),
    ...(typeof view.exitCode === 'number' ? { exitCode: view.exitCode } : {}),
    ...(view.reason ? { error: view.reason === 'exposed' ? 'play_exposed' : view.reason } : {}),
    ...(view.secretsHeld && view.secretsHeld.length > 0 ? { secretsHeld: view.secretsHeld.slice(0, 50).map((f) => f.slice(0, 300)) } : {}),
    ...(before?.noteEntry ? { noteEntry: before.noteEntry } : {}),
  }
}

/**
 * 0.6.17：開いたものの様子が変わったときに、チャットに足す1行。開く・止めるのボタンが無いので、
 * 同意のあとに開いた・窓を閉じた・しばらく使わなかった・止まったことは、頼んだ発言の下の1行で知らせる。
 * チャットで「止めて」と頼んで止めたときは、その返事に1行が付くので、ここでは足さない（止めた側が、先に「止まった」にする）
 */
export function playChangeNote(before: PlayState | undefined, after: PlayState, where: string | undefined, lastState: string | undefined): OpenNote | undefined {
  if (after.status === 'running' && before?.status !== 'running' && lastState === 'consent') {
    return { action: 'open', state: 'opened', ...(where ? { where } : {}), ...(after.url ? { url: after.url } : {}) }
  }
  // 立ち上げに失敗したときは、頼んだ返事に理由が付く。同意のあとに始めて失敗したときだけ、ここで足す
  if (before?.status === 'starting' && after.status === 'failed' && lastState === 'consent') {
    return { action: 'open', state: 'failed', ...(where ? { where } : {}), reason: after.error ?? 'play_failed' }
  }
  if (before?.status === 'running' && !playActive(after)) {
    const reason = after.status === 'failed' ? (after.error ?? 'play_failed') : after.error === 'idle' || after.error === 'closed' ? after.error : 'exited'
    return after.status === 'failed'
      ? { action: 'open', state: 'failed', ...(where ? { where } : {}), reason }
      : { action: 'stop', state: 'stopped', ...(where ? { where } : {}), reason }
  }
  return undefined
}
