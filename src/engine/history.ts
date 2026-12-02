import { baseInstruction, claimCheckHistory, DEFAULT_CUE, LABEL_HOST, LABEL_USER, speakerLabel } from './prompts'
import type { ChatMessage, Entry, EntryKind, Seat, View } from './types'

/**
 * 履歴に入れる発言の種類。マネージャー型の計画・個々の成果物・確認は作業用の記録なので入れず、
 * あとのターンには「依頼」と「最終報告」だけを渡す。
 */
const HISTORY_KINDS: ReadonlySet<EntryKind> = new Set<EntryKind>(['message', 'summary', 'report'])

/** その席に見せる記録を選ぶ。失敗・中断・生成中の発言は履歴に入れない。 */
export function visibleEntries(transcript: Entry[], seatId: string, view: View): Entry[] {
  return transcript.filter(
    (e) =>
      e.status === 'done' &&
      !e.superseded &&
      !e.rewound &&
      HISTORY_KINDS.has(e.kind) &&
      e.content.trim() !== '' &&
      (view === 'all' || e.seatId === null || e.seatId === seatId),
  )
}

export function buildSystem(seat: Seat, instruction?: string): string {
  return [seat.role?.trim(), baseInstruction(seat.name), instruction?.trim()].filter(Boolean).join('\n\n')
}

/** 同じ role が続いたら1つにまとめる（交互でないと受け付けないAPIがあるため）。 */
export function mergeConsecutive(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const m of messages) {
    const last = out[out.length - 1]
    if (last && last.role === m.role) {
      last.content += '\n\n' + m.content
      if (m.attachmentRefs?.length) last.attachmentRefs = [...(last.attachmentRefs ?? []), ...m.attachmentRefs]
    } else out.push({ ...m })
  }
  return out
}

export interface BuildMessagesInput {
  seat: Seat
  transcript: Entry[]
  view: View
  instruction?: string
  cue?: string
}

/**
 * 1本の記録を、ある席の視点で API 用のメッセージ列に組み立て直す。
 * - その席自身の発言 → assistant
 * - ユーザーとほかの席の発言 → 話者ラベル付きの user
 * - 役割の指示とモードの指示 → system
 * - 最後は必ず user で終わる（終わらなければ進行役の一言を足す）
 */
export function buildMessages(input: BuildMessagesInput): ChatMessage[] {
  const { seat, transcript, view, instruction, cue } = input
  const body: ChatMessage[] = visibleEntries(transcript, seat.id, view).map((e) =>
    e.seatId === seat.id
      ? { role: 'assistant', content: e.content + claimCheckHistory(e.openNotes) }
      : {
          role: 'user',
          content: `${speakerLabel(e.seatId === null ? LABEL_USER : e.speakerName)}\n${e.content}${claimCheckHistory(e.openNotes)}`,
          ...(e.attachments?.length ? { attachmentRefs: e.attachments } : {}),
        },
  )
  if (cue) body.push({ role: 'user', content: `${speakerLabel(LABEL_HOST)}\n${cue}` })
  const merged = mergeConsecutive(body)
  if (merged.length === 0 || merged[merged.length - 1].role !== 'user') {
    merged.push({ role: 'user', content: `${speakerLabel(LABEL_HOST)}\n${DEFAULT_CUE}` })
  }
  return [{ role: 'system', content: buildSystem(seat, instruction) }, ...merged]
}
