import { t } from '../i18n'
import { closeIssues, requestIssue, requestIssues, useApp } from '../app/client'
import { issueServer } from '../app/issues'
import type { Conversation } from '../app/types'

/**
 * 0.6.24：GitHub の Issue から作業を始める（入力欄の上）。作業場所のリポジトリの、開いている Issue を選ぶと、その中身が入力欄に入る。
 * 読むのは、設定で足した GitHub の MCP のサーバー（エンジンが呼ぶ）。送るのは、人が見てから
 */
export function IssuePick({ conv, disabled }: { conv: Conversation; disabled: boolean }) {
  const ready = useApp((s) => !!issueServer(s.mcp))
  const view = useApp((s) => (s.issueView?.convId === conv.id ? s.issueView : null))
  if (!ready || !conv.workspace) return null
  const i = t.issues
  const open = !!view && (view.loading || !!view.items || !!view.error)

  return (
    <div className="issue-pick small">
      {!open && (
        <button type="button" disabled={disabled} title={i.hint} onClick={() => requestIssues(conv.id)}>
          📋 {i.button}
        </button>
      )}
      {view?.note && !open && <span className="muted"> {view.note}</span>}
      {open && (
        <div className="issue-list" role="group" aria-label={i.button}>
          <div className="issue-head">
            <strong>{i.button}</strong>
            <span className="issue-head-actions">
              <button type="button" className="link" disabled={view.loading} onClick={() => requestIssues(conv.id)}>
                {i.reload}
              </button>{' '}
              <button type="button" className="link" onClick={closeIssues}>
                {i.close}
              </button>
            </span>
          </div>
          {view.loading && <div className="muted" role="status">{i.loading}</div>}
          {view.error && <div className="error-text">{view.error}</div>}
          {view.items && view.items.length === 0 && <div className="muted">{i.empty}</div>}
          {view.items && view.items.length > 0 && (
            <ul>
              {view.items.map((it) => (
                <li key={it.number}>
                  <button type="button" className="issue-row" disabled={view.loading || disabled} onClick={() => requestIssue(conv.id, it.number)}>
                    <span className="mono">#{it.number}</span> <span className="issue-title">{it.title}</span>
                    {it.labels.map((l) => (
                      <span key={l} className="tag">
                        {l}
                      </span>
                    ))}
                    {it.comments ? <span className="muted"> {i.comments(it.comments)}</span> : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
