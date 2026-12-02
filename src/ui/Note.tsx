import { NOTE_LIMIT, NOTE_SECTIONS, noteLength, type WorkNote } from '../engine'
import { t } from '../i18n'
import { editNote, setNoteInRepo } from '../app/client'
import type { Conversation } from '../app/types'
import { DraftArea } from './DraftText'

/**
 * 作業ノート（会話ごとに1つ。マネージャー型の会話でだけ出す）。
 * マネージャーが、実行のたびに、最終報告の前に書き直す。人も、欄ごとに直せる（人の直しが勝つ）
 */
export function NotePanel({ conv }: { conv: Conversation }) {
  if (conv.mode.roles !== 'manager') return null
  const note: WorkNote = conv.note ?? { decisions: '', progress: '', artifacts: '' }
  const length = noteLength(note)
  const empty = length === 0
  return (
    <details className="work-note" open={false}>
      <summary>
        <strong>{t.note.title}</strong>{' '}
        <span className="small muted">{empty ? t.note.empty : t.note.length(length, NOTE_LIMIT)}</span>
      </summary>
      {/* 0.6.5（D）：だれがいつ書き直したかは、開いた中に出す（たたんだ札を短くして、タブの帯の右に入れるため） */}
      {note.updatedAt && note.updatedBy && <p className="small muted">{t.note.updated(t.note.who[note.updatedBy], new Date(note.updatedAt).toLocaleString())}</p>}
      <p className="small muted">{t.note.hint}</p>
      {NOTE_SECTIONS.map((section) => (
        <label key={section} className="stack">
          <span className="small">
            <strong>{t.note.sections[section]}</strong>
          </span>
          <DraftArea rows={section === 'decisions' ? 5 : 4} value={note[section]} onCommit={(text) => text !== note[section] && editNote(conv.id, section, text)} />
        </label>
      ))}
      <label className="small">
        <input type="checkbox" checked={note.inRepo === true} onChange={(e) => setNoteInRepo(conv.id, e.target.checked)} /> {t.note.inRepo}
      </label>
    </details>
  )
}
