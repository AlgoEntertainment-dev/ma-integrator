import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { controlAdmin } from '../app/client'
import type { ControlView } from '../app/platform'
import { fmtError } from './format'

// 0.6.40：ほかの AI（Claude Code など）から、このアプリを操作する MCP の設定。
// 合言葉は、画面に出さない（末尾の4文字だけ）。写すボタンを押したときだけ受け取り、そのままクリップボードに写す

/** Claude Code の公式の書き方（claude mcp add --transport http … --header）。どのフォルダからでも使えるように、user にする */
export function claudeCodeCommand(url: string, token: string): string {
  return `claude mcp add --transport http --scope user ma-integration ${url} --header "Authorization: Bearer ${token}"`
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString()

export function ControlSettings() {
  const admin = controlAdmin()
  const [view, setView] = useState<ControlView | null>(null)
  const [port, setPort] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!admin) return
    let alive = true
    const load = (): void => {
      void admin
        .status()
        .then((v) => {
          if (!alive) return
          setView(v)
          setPort((p) => p || String(v.port))
        })
        .catch(() => undefined)
    }
    load()
    // 最近の呼び出しを、開いているあいだだけ、ときどき読み直す
    const timer = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [admin])

  if (!admin || !view) return null
  const c = t.control

  const act = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    setNote('')
    try {
      await work()
    } catch (err) {
      setError(fmtError(String(err)))
    } finally {
      setBusy(false)
    }
  }
  const portNumber = Number(port)
  const portOk = Number.isInteger(portNumber) && portNumber >= 1024 && portNumber <= 65535
  const apply = (enabled: boolean, next: number): Promise<void> => act(async () => setView(await admin.set(enabled, next)))
  const copy = (pick: (info: { url: string; token: string }) => string): Promise<void> =>
    act(async () => {
      const info = await admin.connectInfo()
      try {
        await navigator.clipboard.writeText(pick(info))
        setNote(c.copied)
      } catch {
        setError(c.copyFailed)
      }
    })
  const reset = (): Promise<void> =>
    act(async () => {
      if (!window.confirm(c.resetConfirm)) return
      setView(await admin.resetToken())
      setNote(c.resetDone)
    })

  return (
    <div className="control-settings">
      <h3>{c.title}</h3>
      <p className="small muted">{c.what}</p>
      <label className="check-row">
        <input type="checkbox" checked={view.enabled} disabled={busy || !portOk} onChange={(e) => void apply(e.target.checked, portNumber)} />
        {c.enable}
      </label>
      <div className="control-row">
        <label>
          {c.port}{' '}
          <input type="number" min={1024} max={65535} value={port} disabled={busy} onChange={(e) => setPort(e.target.value)} style={{ width: '7em' }} />
        </label>
        {portOk && portNumber !== view.port && (
          <button type="button" disabled={busy} onClick={() => void apply(view.enabled, portNumber)}>
            {c.save}
          </button>
        )}
        {!portOk && <span className="small error-text">{c.badPort}</span>}
      </div>
      <p className="small" role="status">
        {view.error ? <span className="error-text">{c.failed(view.error)}</span> : view.listening ? c.listening(view.url) : c.off}
      </p>
      {view.enabled && (
        <>
          <div className="control-row">
            <code>{c.tokenMasked(view.tokenLast4 ?? '')}</code>
            <button type="button" disabled={busy} onClick={() => void copy((i) => i.token)}>
              {c.copyToken}
            </button>
            <button type="button" disabled={busy} onClick={() => void reset()}>
              {c.reset}
            </button>
          </div>
          <div className="control-row">
            <button type="button" className="primary" disabled={busy} onClick={() => void copy((i) => claudeCodeCommand(i.url, i.token))}>
              {c.copyCommand}
            </button>
          </div>
          <p className="small muted">{c.commandHint}</p>
        </>
      )}
      {note && <p className="small">{note}</p>}
      {error && <p className="small error-text">{error}</p>}
      {view.enabled && (
        <>
          <div className="settings-part-title">{c.recent}</div>
          {view.recent.length === 0 ? (
            <p className="small muted">{c.noRecent}</p>
          ) : (
            <ul className="control-recent small">
              {view.recent.slice(0, 10).map((r) => (
                <li key={`${r.at}-${r.tool}`}>
                  {clock(r.at)} {c.tools[r.tool] ?? r.tool} {r.ok ? c.callOk : c.callFailed}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <p className="small muted">{c.cloud}</p>
    </div>
  )
}
