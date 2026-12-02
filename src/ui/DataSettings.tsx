import { useState } from 'react'
import { t } from '../i18n'
import { dataAdmin } from '../app/client'
import type { DataSizeView, OldRecordsView } from '../app/platform'
import { fmtError } from './format'

// 0.6.7（C）：設定の中の「データの大きさ」。内訳を数える・古い実行の記録を消す（消す前に、何がどれだけ消えるかを出し、人が押したときだけ消す）

/** 大きさ（1024 で割る。画面のほかの場所と同じ MB） */
export function dataBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

const DAY_CHOICES = [7, 30, 90, 180] as const

export function DataSettings() {
  const admin = dataAdmin()
  const [size, setSize] = useState<DataSizeView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [days, setDays] = useState<number>(30)
  const [preview, setPreview] = useState<{ days: number; old: OldRecordsView } | null>(null)
  const [done, setDone] = useState('')

  if (!admin) return null
  const d = t.settings.data

  const act = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (err) {
      setError(d.failed(fmtError(String(err))))
    } finally {
      setBusy(false)
    }
  }
  const measure = (): Promise<void> => act(async () => setSize(await admin.size()))
  const count = (): Promise<void> =>
    act(async () => {
      setDone('')
      setPreview({ days, old: await admin.oldRecords(days) })
    })
  const remove = (): Promise<void> =>
    act(async () => {
      if (!preview || preview.old.runs === 0) return
      const gone = await admin.deleteOldRecords(preview.days)
      setPreview(null)
      setDone(d.deleted(gone.runs, dataBytes(gone.bytes)))
      if (size) setSize(await admin.size())
    })

  return (
    <div className="data-settings">
      <h3>{d.title}</h3>
      <p className="small muted">{d.what}</p>
      <button type="button" disabled={busy} onClick={() => void measure()}>
        {busy && !preview ? d.measuring : d.measure}
      </button>
      {size && (
        <table className="data-size small">
          <tbody>
            {size.parts
              .filter((p) => p.bytes > 0 || p.files > 0)
              .map((p) => (
                <tr key={p.key}>
                  <td>{d.parts[p.key] ?? p.key}</td>
                  <td className="num">{dataBytes(p.bytes)}</td>
                  <td className="num muted">{d.files(p.files)}</td>
                </tr>
              ))}
            <tr className="total">
              <td>{d.total(dataBytes(size.total))}</td>
              <td />
              <td />
            </tr>
          </tbody>
        </table>
      )}

      <h4>{d.oldTitle}</h4>
      <p className="small muted">{d.oldWhat}</p>
      <div className="key-row data-old">
        <select
          aria-label={d.days}
          value={days}
          disabled={busy}
          onChange={(e) => {
            setDays(Number(e.target.value))
            setPreview(null)
          }}
        >
          {DAY_CHOICES.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <span>{d.days}</span>
        <button type="button" disabled={busy} onClick={() => void count()}>
          {d.count}
        </button>
      </div>
      {preview && (
        <p className="small" role="status">
          {d.preview(preview.old.runs, preview.old.shots, dataBytes(preview.old.bytes), preview.old.orphans)}{' '}
          {preview.old.runs > 0 && (
            <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
              {d.delete}
            </button>
          )}
        </p>
      )}
      {done && (
        <p className="small" role="status">
          {done}
        </p>
      )}
      {error && <p className="small warn-text">{error}</p>}
    </div>
  )
}
