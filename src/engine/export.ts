import type { Entry, EntryKind } from './types'

export interface ExportLabels {
  user: string
  kinds: Record<EntryKind, string>
  round(n: number): string
  task(id: string, attempt: number): string
  aborted: string
  error(message: string): string
}

export const DEFAULT_EXPORT_LABELS: ExportLabels = {
  user: 'ユーザー',
  kinds: { message: '', summary: 'まとめ', plan: '計画', task: '成果物', review: '確認', report: '最終報告' },
  round: (n) => `ラウンド ${n}`,
  task: (id, attempt) => `タスク ${id}・${attempt}回目`,
  aborted: '（途中で停止）',
  error: (message) => `（エラー：${message}）`,
}

/** 会話の記録を Markdown にする。話者ごとに見出しを付け、記録の順に並べる。 */
export function toMarkdown(title: string, entries: Entry[], labels: ExportLabels = DEFAULT_EXPORT_LABELS): string {
  const out: string[] = [`# ${title}`, '']
  for (const e of entries) {
    if (e.status === 'streaming') continue
    const isUser = e.seatId === null
    const tags = [
      labels.kinds[e.kind],
      e.round !== undefined ? labels.round(e.round) : '',
      e.kind === 'task' || e.kind === 'review' ? labels.task(e.taskId ?? '?', e.attempt ?? 1) : '',
    ].filter(Boolean)
    const who = isUser ? labels.user : `${e.speakerName}${e.modelId ? `（${e.modelId}）` : ''}`
    out.push(`## ${who}${tags.length > 0 ? ` — ${tags.join('・')}` : ''}`, '')
    if (e.content.trim()) out.push(e.content.trim(), '')
    if (e.status === 'aborted') out.push(labels.aborted, '')
    if (e.status === 'error') out.push(labels.error(e.error ?? ''), '')
  }
  return out.join('\n').trimEnd() + '\n'
}

/** ファイル名に使えない文字を除く */
export function exportFileName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  return `${base || 'conversation'}.md`
}
