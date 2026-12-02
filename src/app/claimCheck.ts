// 0.6.18（ISSUES 348）：AI が「止めました」「開きました」「戻しました」と答えても、アプリが本当の様子で確かめる。
// 食い違えば、会話に正しい1行を出し、AI にも返す（API キーの席は、同じ返事の中で1回だけ。ほかの席は、次のやり取りの履歴で）。
// ここには、通信をしない決まり（答えから言い分を拾う・様子と比べる）だけを置く。様子を集めて1行を足すのはコア。

import type { OpenNote } from './openByChat'

/** AI の言い分の種類 */
export type ClaimKind = 'stop' | 'open' | 'terminal' | 'folder' | 'rewind' | 'unrewind'

// 文ごとに見る（「止めましたか？」のような問いは、言い分にしない）
const SENTENCE_SPLIT = /[。！!？?\n]+|\.\s+/

const JA_DONE = '(?!か)'
const RE = {
  stop: new RegExp(`(止めました|停止しました|閉じました|終了しました|止まりました|終わらせました)${JA_DONE}`),
  stopEn: /\b(?:i(?:'ve| have)? (?:stopped|closed|shut down|killed)|(?:has|have) been (?:stopped|closed|shut down)|is (?:now )?(?:stopped|closed))\b/i,
  opened: new RegExp(`(開きました|開いています|開けました|起動しました|表示しました|立ち上げました)${JA_DONE}`),
  openedEn: /\b(?:i(?:'ve| have)? (?:opened|started|launched)|(?:has|have) been (?:opened|started|launched)|is (?:now )?(?:open|running))\b/i,
  terminal: /ターミナル|terminal/i,
  folder: /フォルダ|エクスプローラー|VS ?Code|folder|explorer/i,
  unrewind: new RegExp(`(戻すのをやめました|巻き戻しを取り消しました|元に戻しました)${JA_DONE}`),
  unrewindEn: /\b(?:undid|undone|cancel(?:l)?ed) the rewind\b/i,
  rewind: new RegExp(`(巻き戻しました|戻しました)${JA_DONE}`),
  rewindEn: /\b(?:rewound|rolled back)\b/i,
}

/** 答えの文から、言い分を拾う（同じ種類は1つ） */
export function claimsOf(text: string): ClaimKind[] {
  const found = new Set<ClaimKind>()
  for (const raw of text.split(SENTENCE_SPLIT)) {
    const s = raw.trim()
    if (!s) continue
    if (RE.unrewind.test(s) || RE.unrewindEn.test(s)) found.add('unrewind')
    else if (RE.rewind.test(s) || RE.rewindEn.test(s)) found.add('rewind')
    if (RE.stop.test(s) || RE.stopEn.test(s)) found.add('stop')
    if (RE.opened.test(s) || RE.openedEn.test(s)) {
      if (RE.terminal.test(s)) found.add('terminal')
      else if (RE.folder.test(s)) found.add('folder')
      else found.add('open')
    }
  }
  return [...found]
}

/** 確かめる様子（コアが集める） */
export interface ClaimState {
  /** いま動いている（立ち上げ中も）ものの説明 */
  active: string[]
  /** 人の同意を待っているもの（まだ開いていない） */
  consent: boolean
  /** いま動いているターミナルの数（分からなければ undefined） */
  terminals?: number
  /** いちばん新しい巻き戻し：戻したまま・やめた・無い */
  rewind: 'active' | 'undone' | 'none'
  /** この発言で、道具が足した1行（道具は、本当の様子を見て答えている） */
  notes: Pick<OpenNote, 'action' | 'state'>[]
}

/** 食い違い（会話の1行と、AI に返す文の材料） */
export interface ClaimMismatch {
  kind: ClaimKind
  where?: string
  /** 同意を待っている（開いていない理由） */
  consent?: boolean
}

const toolDid = (notes: ClaimState['notes'], actions: string[], states: string[]): boolean => notes.some((n) => actions.includes(n.action) && states.includes(n.state))

/** 言い分と様子を比べる。道具を呼んでいれば、道具の答え（本当の様子を見たもの）を信じる */
export function checkClaims(kinds: ClaimKind[], state: ClaimState): ClaimMismatch[] {
  const out: ClaimMismatch[] = []
  for (const kind of kinds) {
    if (kind === 'stop') {
      if (toolDid(state.notes, ['stop'], ['stopped'])) continue
      if (state.active.length > 0) out.push({ kind, where: state.active.join('、') })
    } else if (kind === 'open') {
      if (toolDid(state.notes, ['open', 'play'], ['opened', 'consent', 'ask', 'failed'])) continue
      if (state.active.length > 0) continue
      out.push(state.consent ? { kind, consent: true } : { kind })
    } else if (kind === 'terminal') {
      if (toolDid(state.notes, ['terminal'], ['opened', 'failed'])) continue
      if (state.terminals === undefined || state.terminals > 0) continue
      out.push({ kind })
    } else if (kind === 'folder') {
      if (toolDid(state.notes, ['folder', 'vscode'], ['opened', 'failed', 'ask'])) continue
      out.push({ kind })
    } else if (kind === 'rewind') {
      if (toolDid(state.notes, ['rewind'], ['done', 'failed'])) continue
      if (state.rewind !== 'active') out.push({ kind })
    } else if (kind === 'unrewind') {
      if (toolDid(state.notes, ['unrewind'], ['done', 'failed'])) continue
      if (state.rewind === 'active') out.push({ kind })
    }
  }
  return out
}

/** 会話に出す1行 */
export function mismatchNote(m: ClaimMismatch): OpenNote {
  return { action: m.kind, state: 'mismatch', ...(m.where ? { where: m.where } : {}), ...(m.consent ? { reason: 'consent' } : {}) }
}

/** 同じ発言に、同じ食い違いを2回出さない（その種類の最後の1行が、もう食い違いなら、足さない） */
export function alreadyNoted(notes: Pick<OpenNote, 'action' | 'state'>[] | undefined, kind: ClaimKind): boolean {
  const last = [...(notes ?? [])].reverse().find((n) => n.action === kind || (kind === 'folder' && n.action === 'vscode') || (kind === 'open' && n.action === 'play'))
  return last?.state === 'mismatch'
}
