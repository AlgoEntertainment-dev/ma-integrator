import { Fragment, useMemo, useState } from 'react'
import { t } from '../i18n'
import { diffStat, parseDiff, type DiffFile, type DiffHunk } from './diff'
import { placeComment, type CommentStatus, type DiffComment, type TaskImage } from '../engine'

/** これより行の多いファイルは、最初は閉じておく（開けば見られる） */
const OPEN_LINES = 400
/** コメントに添える、前後の行の数 */
const CONTEXT_LINES = 2

/** 0.6.0（C）：差分の行のコメント。onAdd があれば、行にコメントを付けられる */
export interface DiffComments {
  list: DiffComment[]
  statusOf(c: DiffComment): CommentStatus
  onAdd?(add: { file: string; line: number; side: 'new' | 'old'; context: string; lineText?: string; text: string }): void
  onRemove?(id: string): void
}

/**
 * 差分を見る部品：ファイルごとに分け、足した行と消した行を色分けする。
 * 中身は文字として出すだけ（HTML として解釈しない）。0.6.0 から、行にコメントを付けられる
 */
export function DiffView({ diff, images, comments }: { diff: string; images?: TaskImage[]; comments?: DiffComments }) {
  const files = useMemo(() => parseDiff(diff), [diff])
  const stat = diffStat(files)
  if (files.length === 0) return <div className="small muted">{t.diff.empty}</div>
  return (
    <div className="diff">
      <div className="small muted">{t.diff.summary(stat.files, stat.additions, stat.deletions)}</div>
      {comments?.onAdd && <div className="small muted">{t.diff.commentHint}</div>}
      {files.map((file) => (
        <DiffFileView key={`${file.oldPath ?? ''}→${file.path}`} file={file} image={images?.find((img) => img.thumb && img.name === file.path)} comments={comments} />
      ))}
    </div>
  )
}

/** その行と、前後の行（差分のまま） */
function contextOf(hunk: DiffHunk, index: number): string {
  return hunk.lines
    .slice(Math.max(0, index - CONTEXT_LINES), index + CONTEXT_LINES + 1)
    .map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`)
    .join('\n')
}

function DiffFileView({ file, image, comments }: { file: DiffFile; image?: TaskImage; comments?: DiffComments }) {
  const lines = file.hunks.reduce((n, h) => n + h.lines.length, 0)
  const mine = comments?.list.filter((c) => c.file === file.path) ?? []
  const [open, setOpen] = useState<string | null>(null)
  const [text, setText] = useState('')
  // 直したあと行がずれても、同じ中身の行に出す。行が無くなったコメントは、ファイルの頭にまとめる
  const rows: { no: number; side: 'new' | 'old'; text: string }[] = []
  for (const l of file.hunks.flatMap((h) => h.lines)) {
    const no = l.kind === 'del' ? l.oldNo : l.newNo
    if (no !== undefined) rows.push({ no, side: l.kind === 'del' ? 'old' : 'new', text: l.text })
  }
  const placed = new Map(mine.map((c) => [c.id, placeComment(c, rows)]))
  const loose = mine.filter((c) => placed.get(c.id) === undefined)
  const note = (c: DiffComment) => (
    <div key={c.id} className={`diff-comment status-${comments!.statusOf(c)}`} role="note">
      <span className="tag">{t.diff.commentStatus[comments!.statusOf(c)]}</span> {c.text}
      {c.sent === undefined && comments?.onRemove && (
        <button type="button" className="link" onClick={() => comments.onRemove!(c.id)}>
          {t.diff.commentRemove}
        </button>
      )}
    </div>
  )
  return (
    <details className="diff-file" open={lines <= OPEN_LINES || mine.length > 0}>
      <summary>
        <span className={`tag diff-${file.status}`}>{t.diff.status[file.status]}</span>
        <span className="diff-path">{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</span>
        <span className="diff-counts small">
          <span className="diff-plus">+{file.additions}</span> <span className="diff-minus">−{file.deletions}</span>
        </span>
        {mine.length > 0 && <span className="tag">💬 {mine.length}</span>}
      </summary>
      {file.binary && image?.thumb ? (
        // 画像のファイルは、小さい写しで見せる（確認に渡したものと同じ）
        <figure className="thumb pad-s">
          <img src={image.thumb} alt={file.path} />
        </figure>
      ) : file.binary ? (
        <div className="small muted pad-s">{t.diff.binary}</div>
      ) : (
        <div className="diff-body" role="table" aria-label={file.path}>
          {loose.map((c) => (
            <Fragment key={c.id}>
              <div className="small muted pad-s">{t.diff.commentMoved(c.line, c.lineText ?? '')}</div>
              {note(c)}
            </Fragment>
          ))}
          {file.hunks.map((hunk, i) => (
            <div key={i} role="rowgroup">
              <div className="diff-line diff-hunk" role="row">
                <span className="diff-no" />
                <span className="diff-no" />
                <span className="diff-text">{hunk.header}</span>
              </div>
              {hunk.lines.map((line, j) => {
                const side: 'new' | 'old' = line.kind === 'del' ? 'old' : 'new'
                const no = side === 'old' ? line.oldNo : line.newNo
                const key = `${i}:${j}`
                const here = no === undefined ? [] : mine.filter((c) => placed.get(c.id) === no && c.side === side)
                return (
                  <Fragment key={j}>
                    <div className={`diff-line diff-${line.kind}${comments?.onAdd && no !== undefined ? ' commentable' : ''}`} role="row">
                      <span className="diff-no">{line.oldNo ?? ''}</span>
                      <span className="diff-no">{line.newNo ?? ''}</span>
                      <span className="diff-text">
                        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                        {line.text}
                      </span>
                      {comments?.onAdd && no !== undefined && (
                        <button type="button" className="link diff-comment-add" title={t.diff.commentAdd} aria-label={t.diff.commentAdd} onClick={() => (setOpen(open === key ? null : key), setText(''))}>
                          💬
                        </button>
                      )}
                    </div>
                    {here.map(note)}
                    {open === key && no !== undefined && (
                      <div className="diff-comment-form">
                        <textarea rows={2} value={text} autoFocus placeholder={t.diff.commentPlaceholder} onChange={(e) => setText(e.target.value)} />
                        <div className="plan-actions">
                          <button
                            type="button"
                            className="primary"
                            disabled={!text.trim()}
                            onClick={() => {
                              comments?.onAdd?.({ file: file.path, line: no, side, context: contextOf(hunk, j), lineText: line.text, text: text.trim() })
                              setOpen(null)
                              setText('')
                            }}
                          >
                            {t.diff.commentSave}
                          </button>
                          <button type="button" onClick={() => setOpen(null)}>
                            {t.common.cancel}
                          </button>
                        </div>
                      </div>
                    )}
                  </Fragment>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </details>
  )
}
