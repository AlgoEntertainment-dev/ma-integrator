import { useEffect, useState } from 'react'
import type { AttachmentRef } from '../engine'
import { t } from '../i18n'
import { attachFromWorkspace, canAttach, canChooseWorkspace, canPickWorkspace, chooseWorkspace, clearWorkspace, pickFiles, pickWorkspace, workspaceChoices, workspaceFiles, workspaceName } from '../app/client'
import type { PickResult } from '../app/platform'
import type { Conversation } from '../app/types'
import { WorkspaceRulesButton } from './Agents'

const kb = (bytes: number): string => (bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)

/** 添付できなかったファイルの理由を、画面の文言にする */
export const skipNote = (result: PickResult): string =>
  result.skipped.map((s) => t.attach.skipped(s.name, t.attach.reasons[s.reason] ?? s.reason)).join('\n')

/** これから送る添付の一覧（名前・種類・大きさと、外すボタン） */
export function AttachmentChips({ items, onRemove }: { items: AttachmentRef[]; onRemove?: (id: string) => void }) {
  if (items.length === 0) return null
  return (
    <div className="attachments">
      {items.map((a) => (
        <span key={a.id} className="attachment" title={a.name}>
          <span className="tag">{t.attach.kind[a.kind]}</span>
          <span className="attachment-name">{a.name}</span>
          <span className="small muted">{t.attach.size(kb(a.size))}</span>
          {onRemove && (
            <button type="button" className="icon" aria-label={t.attach.remove(a.name)} title={t.attach.remove(a.name)} onClick={() => onRemove(a.id)}>
              ×
            </button>
          )}
        </span>
      ))}
    </div>
  )
}

/** 入力欄の、添付のボタン（ファイルを選ぶ／作業場所から選ぶ） */
export function AttachButtons({ conv, disabled, onPicked }: { conv: Conversation; disabled: boolean; onPicked: (result: PickResult) => void }) {
  const [picking, setPicking] = useState(false)
  const [browsing, setBrowsing] = useState(false)
  if (!canAttach()) return null
  const pick = async (): Promise<void> => {
    setPicking(true)
    try {
      onPicked(await pickFiles(conv.id))
    } finally {
      setPicking(false)
    }
  }
  return (
    <div className="attach-buttons">
      <button type="button" disabled={disabled || picking} title={t.attach.addHint} onClick={() => void pick()}>
        📎 {t.attach.add}
      </button>
      {conv.workspace && (
        <button type="button" disabled={disabled} onClick={() => setBrowsing(true)}>
          📁 {t.attach.fromWorkspace}
        </button>
      )}
      {browsing && (
        <WorkspaceFilePicker
          conv={conv}
          onClose={() => setBrowsing(false)}
          onPicked={(result) => {
            setBrowsing(false)
            onPicked(result)
          }}
        />
      )}
    </div>
  )
}

/** 一度に並べる件数（多いときは、検索で絞ってもらう） */
const MAX_ROWS = 200

/** 作業場所のファイルを選んで添付する。一覧は Rust 側が作る（無視されたファイルと、秘密が入りがちなファイルは、出てこない） */
function WorkspaceFilePicker({ conv, onClose, onPicked }: { conv: Conversation; onClose: () => void; onPicked: (result: PickResult) => void }) {
  const [files, setFiles] = useState<string[] | null>(null)
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    workspaceFiles(conv.id).then(setFiles, (err) => setError(String(err)))
  }, [conv.id])
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const hits = (files ?? []).filter((f) => terms.every((term) => f.toLowerCase().includes(term)))
  const toggle = (path: string): void => setChosen((c) => (c.includes(path) ? c.filter((p) => p !== path) : c.length < 10 ? [...c, path] : c))
  const add = async (): Promise<void> => onPicked(await attachFromWorkspace(conv.id, chosen))
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={t.attach.pickTitle} onClick={(e) => e.stopPropagation()}>
        <h2>{t.attach.pickTitle}</h2>
        <p className="small muted">{conv.workspace?.path}</p>
        <input autoFocus type="search" aria-label={t.attach.pickSearch} placeholder={t.attach.pickSearch} value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="file-list">
          {files === null && !error && <div className="small muted pad-s">{t.common.loading}</div>}
          {error && <div className="error-text small pad-s">{error}</div>}
          {files !== null && hits.length === 0 && <div className="small muted pad-s">{t.attach.pickNone}</div>}
          {hits.slice(0, MAX_ROWS).map((path) => (
            <label key={path} className="file-row">
              <input type="checkbox" checked={chosen.includes(path)} onChange={() => toggle(path)} />
              <span>{path}</span>
            </label>
          ))}
          {hits.length > MAX_ROWS && <div className="small muted pad-s">{t.picker.more(hits.length - MAX_ROWS)}</div>}
        </div>
        <p className="small muted">{t.attach.pickNote}</p>
        <div className="dialog-actions">
          <button onClick={onClose}>{t.common.close}</button>
          <button className="primary" disabled={chosen.length === 0} onClick={() => void add()}>
            {t.attach.pickAdd(chosen.length)}
          </button>
        </div>
      </div>
    </div>
  )
}

/** サーバーにつないでいるときの作業場所：サーバーの設定にあるものから、名前で選ぶ（場所は、選べない） */
function WorkspaceChoiceRow({ conv }: { conv: Conversation }) {
  const [choices, setChoices] = useState<{ name: string; git: boolean }[]>([])
  const [current, setCurrent] = useState('')
  useEffect(() => {
    void workspaceChoices().then(setChoices, () => setChoices([]))
  }, [])
  useEffect(() => {
    void workspaceName(conv.id).then((name) => setCurrent(name ?? ''), () => setCurrent(''))
  }, [conv.id, conv.workspace?.path])
  return (
    <div className="workspace-row" title={t.workspace.hint}>
      <strong>{t.workspace.label}</strong>
      <select
        aria-label={t.connections.remote.workspace}
        value={current}
        onChange={(e) => {
          setCurrent(e.target.value)
          void chooseWorkspace(conv.id, e.target.value || null)
        }}
      >
        <option value="">{t.connections.remote.workspaceNone}</option>
        {choices.map((c) => (
          <option key={c.name} value={c.name}>
            {c.name}
          </option>
        ))}
      </select>
      <WorkspaceRulesButton conv={conv} />
      {conv.workspace && !conv.workspace.git && <div className="seat-note warn small">{t.workspace.notGit}</div>}
    </div>
  )
}

/** 会話ごとの作業場所（フォルダ）。選ぶのは、この画面のフォルダ選択のダイアログだけ */
export function WorkspaceRow({ conv }: { conv: Conversation }) {
  const available = canPickWorkspace()
  // サーバーにつないでいるときは、サーバーの設定にある作業場所から、名前で選ぶ
  if (canChooseWorkspace()) return <WorkspaceChoiceRow conv={conv} />
  return (
    <div className="workspace-row" title={t.workspace.hint}>
      <strong>{t.workspace.label}</strong>
      <span className={`workspace-path${conv.workspace ? '' : ' muted'}`}>{conv.workspace?.path ?? t.workspace.none}</span>
      {available ? (
        <>
          <button type="button" onClick={() => void pickWorkspace(conv.id)}>
            {conv.workspace ? t.workspace.change : t.workspace.pick}
          </button>
          {conv.workspace && (
            <button type="button" onClick={() => void clearWorkspace(conv.id)}>
              {t.workspace.clear}
            </button>
          )}
        </>
      ) : (
        <span className="small muted">{t.workspace.desktopOnly}</span>
      )}
      <WorkspaceRulesButton conv={conv} />
      {conv.workspace && !conv.workspace.git && <div className="seat-note warn small">{t.workspace.notGit}</div>}
    </div>
  )
}
