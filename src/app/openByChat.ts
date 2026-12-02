// 0.6.15：言葉で開く・止める・フォルダを開く・VS Code で開く。
// 「開いて」「さっきの見せて」「止めて」などと頼まれたら、AI が道具を呼ぶ。0.6.16 から、開くのは、このチャットで頼んだときだけ
// （実行のカードのボタンと、終わったときに自動で開くのは、やめた）。
// - Web のもの（index.html・package.json の開発サーバーの台本）：この PC の中だけ（127.0.0.1）で動かして、アプリの別の窓で開く
//   （初めての作業場所では同意を聞く・秘密の扱い・書き換わった台本の確かめ）。
// - 1つのファイル（画像・3D・PDF・動画・Markdown など）：この PC の既定のアプリで開く（開いてよい種類と場所は、Rust が確かめる）。
// - 決められないとき：候補（ファイルと、フォルダで開く）を AI に返し、人に聞かせる。
// 開けるのは、その会話の作業場所（取り込んだあとのもの）と、その会話のいちばん新しい実行の成果（取り込む前のもの）だけ。
// ここには、通信をしない決まり（候補・選び方・AI に返す文・道具の定義）だけを置く。動かすのはコア。

import { INTEGRATION_KEY, type ToolSpec } from '../engine'
export { fileArg } from '../engine'
import { playActive, playKeys, type PlayState } from './play'
import type { Conversation, RunRecord } from './types'

export type OpenAction = 'open' | 'stop' | 'folder' | 'vscode' | 'terminal' | 'rewind' | 'unrewind'
export const OPEN_ACTIONS: readonly OpenAction[] = ['open', 'stop', 'folder', 'vscode', 'terminal', 'rewind', 'unrewind']
export const isOpenAction = (v: unknown): v is OpenAction => typeof v === 'string' && (OPEN_ACTIONS as readonly string[]).includes(v)

/** 作業場所そのもの（取り込んだあと）を指す名前 */
export const WORKSPACE_TARGET = 'workspace'
/** 0.6.17：「止めて」で、動いているものを全部止めるときの名前 */
export const STOP_ALL = 'all'
/** AI に見せる道具の名前（API キーの席。契約の CLI の席とエージェントは、中継の app_open__…） */
export const OPEN_TOOL_PREFIX = 'app_open_'
export const openToolName = (action: OpenAction): string => `${OPEN_TOOL_PREFIX}${action}`
export const openActionOf = (name: string): OpenAction | undefined => {
  // 中継の名前（app_open__）を先に見る（app_open_ でも始まるため）
  const rest = name.startsWith('app_open__') ? name.slice('app_open__'.length) : name.startsWith(OPEN_TOOL_PREFIX) ? name.slice(OPEN_TOOL_PREFIX.length) : ''
  return isOpenAction(rest) ? rest : undefined
}

/** 開ける候補の1つ。runId と key があれば実行の成果（作業用のコピー。key は作業の鍵か integ）、無ければ作業場所 */
export interface OpenChoice {
  id: string
  runId?: string
  key?: string
  taskId?: string
}

/** いちばん新しい、エージェントの作業がある実行 */
export function latestAgentRun(conv: Pick<Conversation, 'runs'>): RunRecord | undefined {
  return [...conv.runs].reverse().find((r) => (r.board ?? []).some((s) => s.agent))
}

/** 書き換わった台本を比べる実行：その会話で、取り込んだいちばん新しい実行（無ければ undefined） */
export function workspaceBaseRun(conv: Pick<Conversation, 'runs'>): string | undefined {
  return [...conv.runs].reverse().find((r) => r.integration?.status === 'merged' && (r.board ?? []).some((s) => s.agent))?.id
}

/** 開ける候補：いちばん新しい実行の成果（取り込む前のもの）と、作業場所。この順 */
export function openChoices(conv: Pick<Conversation, 'runs' | 'workspace'>): OpenChoice[] {
  const out: OpenChoice[] = []
  const run = latestAgentRun(conv)
  if (run) {
    for (const key of playKeys(run)) {
      const taskId = key === INTEGRATION_KEY ? undefined : run.board?.find((s) => s.agent?.key === key)?.taskId
      out.push({ id: `${run.id}:${key}`, runId: run.id, key, ...(taskId ? { taskId } : {}) })
    }
  }
  if (conv.workspace) out.push({ id: WORKSPACE_TARGET })
  return out
}

export type OpenPick = { ok: true; choice: OpenChoice } | { ok: false; reason: 'none' | 'ask' | 'unknown'; choices: OpenChoice[] }

/**
 * どれを開くか。target があれば、その名前（候補の id・作業の id・作業の鍵・integ・workspace）。
 * 無ければ：いちばん新しい実行の成果があれば、全部を合わせたもの → 1つだけならそれ → 2つ以上なら人に聞く。成果が無ければ作業場所
 */
export function pickChoice(conv: Pick<Conversation, 'runs' | 'workspace'>, target?: string): OpenPick {
  const choices = openChoices(conv)
  if (choices.length === 0) return { ok: false, reason: 'none', choices }
  const want = target?.trim()
  if (want) {
    const exact = choices.find((c) => c.id === want)
    if (exact) return { ok: true, choice: exact }
    const loose = choices.filter((c) => c.runId && (c.key === want || c.taskId === want))
    return loose.length === 1 ? { ok: true, choice: loose[0] } : { ok: false, reason: 'unknown', choices }
  }
  const results = choices.filter((c) => c.runId)
  if (results.length === 0) return { ok: true, choice: choices[0] }
  const whole = results.find((c) => c.key === INTEGRATION_KEY)
  if (whole) return { ok: true, choice: whole }
  if (results.length === 1) return { ok: true, choice: results[0] }
  return { ok: false, reason: 'ask', choices }
}

/** いま動いている（立ち上げ中も）ものの一覧（止めるとき）。target があれば、その候補だけ */
export function activePlays(conv: Pick<Conversation, 'runs' | 'wsPlay'>): OpenChoice[] {
  const out: OpenChoice[] = []
  for (const run of conv.runs) for (const [key, p] of Object.entries(run.play ?? {})) if (playActive(p)) out.push({ id: `${run.id}:${key}`, runId: run.id, key })
  if (playActive(conv.wsPlay)) out.push({ id: WORKSPACE_TARGET })
  return out
}

/** 候補の説明（AI に返す一覧の1行）。label は、画面と同じ言い方 */
export function choiceLabel(conv: Pick<Conversation, 'workspace'>, c: OpenChoice): string {
  if (!c.runId) return `作業場所（取り込んだあとのもの。${conv.workspace?.path ?? ''}）`
  if (c.key === INTEGRATION_KEY) return 'いちばん新しい実行の成果（全部を合わせたもの。まだ取り込んでいない）'
  return `いちばん新しい実行の成果（作業 ${c.taskId ?? c.key}。まだ取り込んでいない）`
}

export const choicesText = (conv: Pick<Conversation, 'workspace'>, choices: OpenChoice[]): string => choices.map((c) => `- ${c.id}：${choiceLabel(conv, c)}`).join('\n')

/** 道具を動かした結果（AI に返す文と、チャットに出す1行） */
export interface OpenOutcome {
  content: string
  isError?: boolean
  note?: OpenNote
}

/**
 * 0.6.15：チャットに出す1行（発言の下）。opened＝開いた（url は Web のものだけ）／consent＝同意を待っている／
 * stopped＝止めた／failed＝開けなかった（reason は短い理由）／ask＝どれを開くか人に聞く／mismatch＝AI の言い分が本当の様子と食い違った（0.6.18）。
 * action の 'play' は、0.6.15 の記録（今の 'open' と同じに読む）。file は、1つのファイルを既定のアプリで開いた（0.6.16）
 */
export interface OpenNote {
  action: OpenAction | 'play'
  /** 0.6.18：mismatch＝AI が「止めた」などと答えたが、アプリが本当の様子を見ると食い違っていた */
  state: 'opened' | 'consent' | 'stopped' | 'failed' | 'ask' | 'done' | 'mismatch'
  where?: string
  url?: string
  reason?: string
  file?: boolean
  /** 0.6.17：満たしていない条件があるまま開いた */
  unmet?: boolean
  /** 0.6.17：巻き戻しで畳んだ発言の数と、戻した作業用のコピーの数 */
  count?: number
  files?: number
}

/** Web のものの様子から、AI に返す文と1行 */
export function playOutcome(where: string, play: PlayState | undefined, error?: string, unmet = false): OpenOutcome {
  if (play?.status === 'consent') {
    return {
      content: `まだ開いていません。この作業場所で動かすのは初めてなので、画面に出たカードで、人が「許す」を押す必要があります（押すと、そのまま開きます）。人に、そう伝えてください。開くもの：${where}`,
      note: { action: 'open', state: 'consent', where },
    }
  }
  if (play?.status === 'running' || play?.status === 'starting') {
    const url = play.url ?? ''
    const held = play.secretsHeld?.length ? `（作業者が書き換えた台本〈${play.secretsHeld.slice(0, 5).join('、')}〉を人がまだ確かめていないので、この作業場所の秘密は渡さずに動かしています。画面のカードで確かめられます）` : ''
    const notMet = unmet ? '満たしていない条件があるまま開いています（人に、そう伝えてください）。' : ''
    return { content: `開きました：${where}${url ? `（${url}）` : ''}。アプリの別の窓に出ています。止めるときは、人が「止めて」と頼むか、窓を閉じます。${notMet}${held}`, note: { action: 'open', state: 'opened', where, ...(url ? { url } : {}), ...(unmet ? { unmet } : {}) } }
  }
  const reason = error ?? play?.error ?? 'play_failed'
  // 0.6.17：画面に起動の出力を出さないので、出力の最後を AI に渡す（秘密らしき文字は、Rust 側で伏せてある）
  const tail = play?.log?.slice(-15).join('\n').slice(-1500)
  return { content: `開けませんでした（${reason}）。開くもの：${where}${tail ? `\n起動の出力の最後：\n${tail}` : ''}`, isError: true, note: { action: 'open', state: 'failed', where, reason } }
}

/** 0.6.16：開ける1つのファイル（Rust が見立てたもの。path は場所の中の相対パス） */
export interface OpenFile {
  path: string
  kind: string
}

/** 0.6.16：その場所の中身の見立て（Web のものか・動かせないプロジェクトか・既定のアプリで開けるファイル） */
export interface OpenProbe {
  web: boolean
  engine?: string
  files: OpenFile[]
  more?: boolean
}

/** Web のページ（既定のアプリではなく、アプリの別の窓で開くもの） */
export const isWebFile = (file: string): boolean => /\.html?$/i.test(file)

const KIND_LABEL: Record<string, string> = { image: '画像', model: '3D', pdf: 'PDF', video: '動画', audio: '音', text: '文書', doc: '文書' }

/**
 * 決められないときに、AI に返す候補の文（ファイルと、フォルダで開く）。
 * probe.engine は、このアプリでは動かせないプロジェクト（godot・unity）。probe.files は、既定のアプリで開けるもの
 */
export function fileChoicesText(where: string, probe: OpenProbe | undefined, head: string): string {
  const files = probe?.files ?? []
  const lines = files.slice(0, 30).map((f) => `- file: "${f.path}"（${KIND_LABEL[f.kind] ?? f.kind}。この PC の既定のアプリで開きます）`)
  if (probe?.more || files.length > 30) lines.push('- ほかにもあります（人に名前を聞いて、file に入れてください）')
  lines.push('- フォルダで開く（フォルダの道具。エクスプローラーで開きます）')
  const engine = probe?.engine ? `${probe.engine} のプロジェクトは、このアプリでは動かせません（${probe.engine} で開いてください）。` : ''
  return `${head}${engine}人に、次のどれを開くか聞いてください（決まったら、その file を入れて、もう一度呼びます）。開くもの：${where}\n${lines.join('\n')}`
}

/** 1つのファイルを開いた・開けなかったときの、AI に返す文と1行 */
export function fileOutcome(where: string, file: string, opened: { ok: true; path: string } | { ok: false; reason: string }): OpenOutcome {
  if (opened.ok) return { content: `この PC の既定のアプリで開きました：${opened.path}`, note: { action: 'open', state: 'opened', where: opened.path, file: true } }
  const why =
    opened.reason === 'open_kind'
      ? 'この種類のファイルは、既定のアプリでは開きません（プログラムや .html などは開きません）'
      : opened.reason === 'open_not_found'
        ? 'そのファイルが見つかりません'
        : opened.reason === 'open_bad_path'
          ? '場所の書き方が正しくありません（中の相対パスだけ）'
          : opened.reason === 'open_no_app'
            ? 'この PC に、この種類のファイルを開くアプリがありません。人に伝えて、フォルダで開くこともできます'
            : opened.reason === 'open_failed'
            ? 'この PC に、その種類を開くアプリが無いかもしれません。フォルダで開くこともできます'
            : opened.reason
  return { content: `開けませんでした（${why}）。ファイル：${file}。開くもの：${where}`, isError: true, note: { action: 'open', state: 'failed', where: file, reason: opened.reason } }
}

/** API キーの席に見せる道具（契約の CLI の席とエージェントには、中継が同じものを見せる） */
export function openToolSpecs(): ToolSpec[] {
  const target = {
    type: 'string',
    description: `Optional. "${WORKSPACE_TARGET}" for the conversation's workspace, or a name from the list of choices. Leave it out to let the app choose; if it cannot, it returns the choices so you can ask the person.`,
  }
  const file = {
    type: 'string',
    description:
      'Optional. To open one file (an image, a 3D model such as .glb, a PDF, a video, Markdown...), its path relative to the folder, for example "assets/chest.glb". Use "?" to get the list of files that can be opened. Leave it out to let the app decide.',
  }
  const common = 'Only the workspace of this conversation and the results of its latest run can be opened. Use this only when the person asks.'
  const schema = { type: 'object', properties: { target }, additionalProperties: false }
  return [
    {
      name: openToolName('open'),
      title: '開く',
      group: 'open',
      description: `Open what was made. A web page or web app is started on this PC only (127.0.0.1) and shown in a separate app window. One file (image, 3D model, PDF, video, Markdown...) is opened in the default app of this PC. If the app cannot decide, it returns the choices (including opening the folder) so you can ask the person. Use it when the person says things like "open it", "show me what you made", "open the image". ${common}`,
      inputSchema: { type: 'object', properties: { target, file }, additionalProperties: false },
    },
    { name: openToolName('stop'), title: '止める', group: 'open', description: `Stop the web page or app that "open" started and close its window ("stop", "close it"). Without target, stops everything running in this conversation. ${common}`, inputSchema: schema },
    { name: openToolName('folder'), title: 'フォルダを開く', group: 'open', description: `Open the folder in the file explorer of this PC. ${common}`, inputSchema: schema },
    { name: openToolName('vscode'), title: 'VS Code で開く', group: 'open', description: `Open the folder in VS Code (the official app on this PC). ${common}`, inputSchema: schema },
    {
      name: openToolName('terminal'),
      title: 'ターミナルを開く',
      group: 'open',
      description: `Open a terminal tab for the person inside this app, in the workspace or in a work copy (a work copy gets its own ports). The terminal is for the person: you never see its output unless the person pastes it into the conversation. ${common}`,
      inputSchema: schema,
    },
    {
      name: openToolName('rewind'),
      title: '巻き戻す',
      group: 'open',
      description:
        'Rewind the conversation when the person asks ("go back to where we were", "undo that"). The person\'s latest requests before this one, and everything after them, are folded as "rewound" (not deleted), and the files of the work copies go back to that point. target: how many of the person\'s earlier requests to go back (default "1"). Use this only when the person asks.',
      inputSchema: { type: 'object', properties: { target: { type: 'string', description: 'Optional. How many earlier requests to go back, as a number like "1" (default) or "2".' } }, additionalProperties: false },
    },
    { name: openToolName('unrewind'), title: '戻すのをやめる', group: 'open', description: 'Undo the latest rewind ("stop rewinding", "put it back"): unfold the folded messages and put the files back. Use this only when the person asks.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  ]
}

/** 道具と一緒に、AI に渡す文（API キーの席・契約の CLI の席・エージェント） */
export const OPEN_TOOLS_NOTE =
  'この会話には作業場所があります。人が「開いて」「さっきの見せて」「その画像を開いて」と頼んだら、開く道具（app_open_open。中継では app_open__open）を呼んでください。Web のものはアプリの別の窓で、1つのファイル（画像・3D の glb・PDF・動画・Markdown など）はこの PC の既定のアプリで開きます。特定のファイルを開くときは file にその相対パスを入れます（名前が分からなければ file に「?」を入れると一覧が返ります）。「止めて」「閉じて」なら止める道具、「フォルダ開いて」ならフォルダの道具、「VS Code で開いて」なら VS Code の道具、「ターミナル開いて」ならターミナルの道具、「さっきの所まで戻して」なら戻す道具（rewind。target に、さかのぼる依頼の数）、「戻すのをやめて」なら unrewind です。開く・止める・戻すは、必ず道具を呼んでください。道具を呼ばずに「開きました」「止めました」「戻しました」と答えてはいけません（前の発言で止めたように見えても、いまの状態は道具の答えで確かめます）。開けるのは、この会話の作業場所と、いちばん新しい実行の成果だけです。どれを開くか決められないと道具が答えたら、候補を人に見せて、どれにするか聞いてください。頼まれていないときは、呼ばないでください。'
