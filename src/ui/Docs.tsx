import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { t } from '../i18n'
import { newDoc, openDoc, removeDoc, restoreDoc, saveDoc, saveFile, useApp } from '../app/client'
import type { Conversation } from '../app/types'
import { docFileName, lineDiff, versionsOf, type Doc } from '../docs/docs'
import { markdownToDocx, sheetToCsv, sheetToMarkdown, sheetToXlsx } from '../docs/export'
import { addTotalRow, colName, evaluate, formatCsv, isFormula, parseCsv, showValue, sortRows, squareUp, SHEET_LIMITS, type Rows } from '../docs/sheet'
import { Markdown } from './Markdown'
import { Icon } from './icons'

// 文書と表の画面：会話の横に開く。見る・直す・版の履歴（戻す）・書き出す。

const fmtWhen = (at: number): string => {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}


/** 印刷の画面を開く（プリンターで「PDF に保存」を選ぶと、PDF になる）。印刷のあいだだけ、文書だけを出す */
function printMarkdown(title: string, markdown: string): void {
  const host = document.createElement('div')
  host.className = 'print-root'
  document.body.appendChild(host)
  const root = createRoot(host)
  root.render(
    <article className="print-doc">
      <Markdown text={markdown} />
    </article>,
  )
  const before = document.title
  document.title = title
  document.documentElement.classList.add('printing')
  const done = (): void => {
    document.documentElement.classList.remove('printing')
    document.title = before
    root.unmount()
    host.remove()
    window.removeEventListener('afterprint', done)
  }
  window.addEventListener('afterprint', done)
  // 描き終わってから、印刷の画面を開く
  setTimeout(() => window.print(), 150)
}

/** 会話の上の、文書と表のボタン（数つき）。押すと、横の画面を開く・閉じる */
export function DocsButton({ conv }: { conv: Conversation }) {
  const open = useApp((s) => s.docView[conv.id])
  const count = conv.docs?.length ?? 0
  return (
    <button type="button" className={`hdr-btn${open ? ' on' : ''}`} title={t.docs.buttonHint} aria-pressed={!!open} onClick={() => openDoc(conv.id, open ? null : count === 1 ? conv.docs![0].id : 'list')}>
      <Icon name="doc" />
      {t.docs.button(count)}
    </button>
  )
}

/** AI が、新しい文書・表を作ったら、横に開く（この画面を開いたあとに、できたものだけ） */
export function useAutoOpenDocs(conv: Conversation): void {
  const known = useRef<{ convId: string; ids: Set<string> } | null>(null)
  useEffect(() => {
    const ids = new Set((conv.docs ?? []).map((d) => d.id))
    const before = known.current
    known.current = { convId: conv.id, ids }
    if (!before || before.convId !== conv.id) return
    const fresh = (conv.docs ?? []).filter((d) => !before.ids.has(d.id))
    // マネージャー型の成果物は、いくつも出来るので、勝手には開かない
    const target = fresh.filter((d) => !d.source).at(-1)
    if (target) openDoc(conv.id, target.id)
  }, [conv.id, conv.docs])
}

/** 会話の横の画面。開いていなければ、何も出さない */
export function DocPanel({ conv }: { conv: Conversation }) {
  const view = useApp((s) => s.docView[conv.id])
  if (!view) return null
  const doc = conv.docs?.find((d) => d.id === view)
  return (
    <aside className="doc-panel" aria-label={t.docs.title}>
      {doc ? <DocView key={doc.id} conv={conv} doc={doc} /> : <DocList conv={conv} />}
    </aside>
  )
}

function DocList({ conv }: { conv: Conversation }) {
  const docs = conv.docs ?? []
  return (
    <>
      <header className="doc-head">
        <strong>{t.docs.title}</strong>
        <span className="spacer" />
        <button type="button" onClick={() => newDoc(conv.id, 'doc')}>
          {t.docs.newDoc}
        </button>
        <button type="button" onClick={() => newDoc(conv.id, 'sheet')}>
          {t.docs.newSheet}
        </button>
        <button type="button" className="link" onClick={() => openDoc(conv.id, null)}>
          {t.docs.close}
        </button>
      </header>
      <div className="doc-body">
        {docs.length === 0 ? (
          <p className="muted small">{t.docs.none}</p>
        ) : (
          <ul className="doc-list">
            {[...docs].reverse().map((d) => (
              <li key={d.id}>
                <button type="button" className="doc-row" onClick={() => openDoc(conv.id, d.id)}>
                  <span className="tag">{t.docs.kind[d.kind]}</span>
                  <span className="doc-row-title">{d.title}</span>
                  <span className="small muted">{t.docs.meta(d.rev, d.by, fmtWhen(d.updatedAt))}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}

function DocView({ conv, doc }: { conv: Conversation; doc: Doc }) {
  // 直している途中の中身（保存するまで、ここだけにある）。null は、直していない
  const [draft, setDraft] = useState<string | null>(null)
  const [title, setTitle] = useState(doc.title)
  const [editing, setEditing] = useState(doc.kind === 'doc' && doc.content === '')
  // 見ている版（null は、いまの版）
  const [viewRev, setViewRev] = useState<number | null>(null)
  const [note, setNote] = useState('')
  // 前の版を見ているときに、いまの版との違いを出すか
  const [showDiff, setShowDiff] = useState(false)
  // 直し始めたときの版。ほかで更新されたら、知らせる
  const baseRev = useRef(doc.rev)
  const versions = useMemo(() => versionsOf(doc), [doc])
  const old = viewRev !== null ? versions.find((v) => v.rev === viewRev) : undefined
  const content = old ? old.content : (draft ?? doc.content)
  const dirty = !old && ((draft !== null && draft !== doc.content) || title.trim() !== doc.title)
  const changedElsewhere = dirty && doc.rev !== baseRev.current

  useEffect(() => {
    // 直していないあいだは、題名を、いまの版に合わせる
    if (draft === null) {
      setTitle(doc.title)
      baseRev.current = doc.rev
    }
  }, [doc.rev, doc.title, draft])

  const flash = (text: string): void => {
    setNote(text)
    setTimeout(() => setNote(''), 2000)
  }
  const change = (next: string): void => {
    if (draft === null) baseRev.current = doc.rev
    setDraft(next)
  }
  const save = (): void => {
    if (!dirty) return
    saveDoc(conv.id, doc.id, { ...(draft !== null && draft !== doc.content ? { content: draft } : {}), ...(title.trim() && title.trim() !== doc.title ? { title: title.trim() } : {}) })
    setDraft(null)
    flash(t.docs.saved)
  }
  const discard = (): void => {
    setDraft(null)
    setTitle(doc.title)
  }
  const copy = (): void => {
    const text = doc.kind === 'sheet' ? sheetToMarkdown(parseCsv(content)) : content
    void navigator.clipboard?.writeText(text).then(
      () => flash(t.docs.copied),
      () => undefined,
    )
  }
  const exportAs = (kind: string): void => {
    const name = old ? old.title : title.trim() || doc.title
    if (kind === 'pdf') return printMarkdown(name, content)
    const file =
      kind === 'md'
        ? { data: content, type: 'text/markdown;charset=utf-8' }
        : kind === 'docx'
          ? { data: markdownToDocx(name, content), type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
          : kind === 'csv'
            ? { data: sheetToCsv(parseCsv(content)), type: 'text/csv;charset=utf-8' }
            : { data: sheetToXlsx(name, parseCsv(content)), type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
    void saveFile(docFileName(name, kind), file.data, file.type).then(
      (path) => {
        if (path !== null) flash(path ? t.docs.exported(path) : t.docs.exportedDownload)
      },
      () => flash(t.docs.exportFailed),
    )
  }

  return (
    <>
      <header className="doc-head">
        <button type="button" className="link" onClick={() => openDoc(conv.id, 'list')}>
          ‹ {t.docs.back}
        </button>
        <span className="tag">{t.docs.kind[doc.kind]}</span>
        <input className="doc-title" type="text" value={old ? old.title : title} disabled={!!old} aria-label={t.docs.titleLabel} onChange={(e) => setTitle(e.target.value)} />
        <button type="button" className="link" onClick={() => openDoc(conv.id, null)}>
          {t.docs.close}
        </button>
      </header>
      <div className="doc-tools small">
        <span className="muted">
          {t.docs.meta(doc.rev, doc.by, fmtWhen(doc.updatedAt))}
          {doc.source ? `${t.common.dot}${t.docs.fromTask}` : ''}
        </span>
        <span className="spacer" />
        {doc.kind === 'doc' && !old && (
          <button type="button" onClick={() => setEditing((e) => !e)}>
            {editing ? t.docs.view : t.docs.edit}
          </button>
        )}
        {versions.length > 1 && (
          <select aria-label={t.docs.history} value={viewRev ?? doc.rev} onChange={(e) => setViewRev(Number(e.target.value) === doc.rev ? null : Number(e.target.value))}>
            {versions.map((v) => (
              <option key={v.rev} value={v.rev}>
                {v.rev === doc.rev ? `${t.docs.current}${t.common.colon}` : ''}
                {t.docs.version(v.rev, v.by, fmtWhen(v.at))}
              </option>
            ))}
          </select>
        )}
        <select aria-label={t.docs.export} value="" onChange={(e) => exportAs(e.target.value)}>
          <option value="" disabled>
            {t.docs.export}
          </option>
          {doc.kind === 'doc' ? (
            <>
              <option value="md">{t.docs.exportMd}</option>
              <option value="docx">{t.docs.exportDocx}</option>
              <option value="pdf" title={t.docs.exportPdfHint}>
                {t.docs.exportPdf}
              </option>
            </>
          ) : (
            <>
              <option value="csv">{t.docs.exportCsv}</option>
              <option value="xlsx">{t.docs.exportXlsx}</option>
            </>
          )}
        </select>
        <button type="button" onClick={copy}>
          {t.docs.copy}
        </button>
        <button
          type="button"
          className="link"
          onClick={() => {
            if (window.confirm(t.docs.confirmRemove(doc.title))) {
              removeDoc(conv.id, doc.id)
              openDoc(conv.id, 'list')
            }
          }}
        >
          {t.docs.remove}
        </button>
      </div>
      {old && (
        <div className="doc-notice small">
          {t.docs.viewingOld(old.rev)}
          <button
            type="button"
            className="primary"
            onClick={() => {
              restoreDoc(conv.id, doc.id, old.rev)
              setViewRev(null)
              setDraft(null)
            }}
          >
            {t.docs.restore}
          </button>
          <button type="button" onClick={() => setViewRev(null)}>
            {t.docs.backToCurrent}
          </button>
          <button type="button" onClick={() => setShowDiff((d) => !d)}>
            {showDiff ? t.docs.diffHide : t.docs.diff}
          </button>
        </div>
      )}
      {(dirty || note) && (
        <div className="doc-notice small" role="status">
          {dirty ? (changedElsewhere ? t.docs.changedElsewhere : t.docs.dirty) : note}
          {dirty && (
            <>
              <button type="button" className="primary" onClick={save}>
                {t.docs.save}
              </button>
              <button type="button" onClick={discard}>
                {t.docs.discard}
              </button>
            </>
          )}
        </div>
      )}
      <div
        className="doc-body"
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 's') {
            e.preventDefault()
            save()
          }
        }}
      >
        {old && showDiff ? (
          <VersionDiff before={old.content} after={doc.content} />
        ) : doc.kind === 'sheet' ? (
          <SheetGrid csv={content} readOnly={!!old} onChange={change} />
        ) : editing && !old ? (
          <textarea className="doc-editor" value={content} spellCheck={false} onChange={(e) => change(e.target.value)} />
        ) : content.trim() ? (
          <div className="doc-rendered">
            <Markdown text={content} />
          </div>
        ) : (
          <p className="muted small">{t.docs.empty}</p>
        )}
      </div>
    </>
  )
}

/** 前の版と、いまの版の違い（行ごと）。− は、前の版にだけある行。＋ は、いまの版にだけある行 */
function VersionDiff({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => lineDiff(before, after), [before, after])
  if (rows.every((r) => r.kind === 'same')) return <p className="muted small">{t.docs.diffSame}</p>
  return (
    <div className="version-diff">
      <p className="small muted">{t.docs.diffNote}</p>
      <pre>
        {rows.map((row, i) => (
          <span key={i} className={`diff-row ${row.kind}`}>
            {row.kind === 'add' ? '+ ' : row.kind === 'del' ? '− ' : '  '}
            {row.text}
            {'\n'}
          </span>
        ))}
      </pre>
    </div>
  )
}

/** 表：セルを直せる。式（= で始まる）は、計算した値を見せる（選ぶと、式が見える）。見出しの ▲▼ で、並べ替える */
function SheetGrid({ csv, readOnly, onChange }: { csv: string; readOnly: boolean; onChange: (csv: string) => void }) {
  const rows: Rows = useMemo(() => {
    const parsed = squareUp(parseCsv(csv))
    // 空の表は、3×3 から始める
    return parsed.length > 0 ? parsed : Array.from({ length: 3 }, () => ['', '', ''])
  }, [csv])
  const values = useMemo(() => evaluate(rows), [rows])
  const [focus, setFocus] = useState<string | null>(null)
  const width = rows[0]?.length ?? 0
  const commit = (next: Rows): void => onChange(formatCsv(next))
  const setCell = (r: number, c: number, value: string): void => commit(rows.map((row, i) => (i === r ? row.map((cell, j) => (j === c ? value : cell)) : row)))

  return (
    <div className="sheet">
      {!readOnly && (
        <div className="sheet-tools small">
          <button type="button" disabled={rows.length >= SHEET_LIMITS.maxRows} onClick={() => commit([...rows, Array<string>(width).fill('')])}>
            {t.docs.sheet.addRow}
          </button>
          <button type="button" disabled={width >= SHEET_LIMITS.maxCols} onClick={() => commit(rows.map((row) => [...row, '']))}>
            {t.docs.sheet.addCol}
          </button>
          <button type="button" disabled={rows.length <= 1} onClick={() => commit(rows.slice(0, -1))}>
            {t.docs.sheet.removeRow}
          </button>
          <button type="button" disabled={width <= 1} onClick={() => commit(rows.map((row) => row.slice(0, -1)))}>
            {t.docs.sheet.removeCol}
          </button>
          <button type="button" onClick={() => commit(addTotalRow(rows, t.docs.sheet.total))}>
            {t.docs.sheet.addTotal}
          </button>
        </div>
      )}
      <div className="sheet-scroll">
        <table className="sheet-table">
          <thead>
            <tr>
              <th className="sheet-corner" />
              {Array.from({ length: width }, (_, c) => (
                <th key={c}>
                  <span>{colName(c)}</span>
                  {!readOnly && rows.length > 2 && (
                    <span className="sheet-sort">
                      <button type="button" className="icon" title={t.docs.sheet.sortAsc} aria-label={`${colName(c)} ${t.docs.sheet.sortAsc}`} onClick={() => commit(sortRows(rows, c, 'asc'))}>
                        ▲
                      </button>
                      <button type="button" className="icon" title={t.docs.sheet.sortDesc} aria-label={`${colName(c)} ${t.docs.sheet.sortDesc}`} onClick={() => commit(sortRows(rows, c, 'desc'))}>
                        ▼
                      </button>
                    </span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r} className={r === 0 ? 'sheet-header' : ''}>
                <th>{r + 1}</th>
                {row.map((cell, c) => {
                  const key = `${r},${c}`
                  const shown = focus === key ? cell : showValue(values[r][c])
                  const numeric = typeof values[r][c] === 'number' || /^[-+¥$]?[\d,.]+%?$/.test(cell.trim())
                  return (
                    <td key={c} className={`${isFormula(cell) ? 'formula' : ''}${numeric ? ' num' : ''}`}>
                      {readOnly ? (
                        <span className="sheet-cell">{shown}</span>
                      ) : (
                        <input
                          className="sheet-cell"
                          type="text"
                          value={shown}
                          title={isFormula(cell) ? cell : undefined}
                          aria-label={`${colName(c)}${r + 1}`}
                          onFocus={() => setFocus(key)}
                          onBlur={() => setFocus((f) => (f === key ? null : f))}
                          onChange={(e) => setCell(r, c, e.target.value)}
                        />
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!readOnly && <p className="small muted">{t.docs.sheet.hint}</p>}
    </div>
  )
}
