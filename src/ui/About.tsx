import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { previousDataApi, useApp } from '../app/client'
import type { PreviousDataView } from '../app/platform'
import licenses from '../licenses.json'
import appIcon from '../assets/app-icon.png'
import { dataBytes } from './DataSettings'

interface LicenseRow {
  name: string
  version: string
  license: string
}

const GROUPS: { label: string; rows: LicenseRow[] }[] = [
  { label: t.about.npm, rows: licenses.npm },
  { label: t.about.rust, rows: licenses.rust },
]

/** 設定画面の「このアプリについて」：版と、このアプリに入っている OSS の一覧（自動で作ったもの） */
export function About() {
  const version = useApp((s) => s.appVersion)
  const [query, setQuery] = useState('')
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const match = (row: LicenseRow): boolean => terms.every((term) => `${row.name} ${row.license}`.toLowerCase().includes(term))
  return (
    <section className="about">
      <h3>{t.about.title}</h3>
      <div className="about-name">
        <img src={appIcon} alt={t.about.icon} width={48} height={48} />
        <div>
          <div>
            <strong>{t.appName}</strong>
            {version ? <span className="small muted"> {t.about.version(version)}</span> : null}
          </div>
          <div className="small muted">{t.about.fullName}</div>
        </div>
      </div>
      <p className="small muted">{t.about.notice}</p>
      <PreviousData />
      <details>
        <summary>{t.about.licenses(licenses.npm.length + licenses.rust.length)}</summary>
        <input type="search" aria-label={t.about.search} placeholder={t.about.search} value={query} onChange={(e) => setQuery(e.target.value)} />
        {GROUPS.map((group) => {
          const rows = group.rows.filter(match)
          return (
            <div key={group.label}>
              <div className="small muted">{t.about.group(group.label, rows.length)}</div>
              <div className="license-list">
                {rows.map((row) => (
                  <div key={`${row.name}@${row.version}`} className="license-row small">
                    <span className="license-name">{row.name}</span>
                    <span className="muted">{row.version}</span>
                    <span>{row.license}</span>
                  </div>
                ))}
              </div>
            </div>
          )
        })}
        <p className="small muted">{t.about.licensesNote}</p>
      </details>
    </section>
  )
}

/** 0.6.20：前の版（マルチAIチャット）のデータ。引き継いだあと、残っているあいだだけ出す。消すかは人が決める */
function PreviousData() {
  const api = previousDataApi()
  const [view, setView] = useState<PreviousDataView | null>(null)
  const [size, setSize] = useState<number | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!api) return
    void api.status().then((v) => {
      setView(v)
      if (v.migrated && v.previousExists) void api.size().then(setSize, () => undefined)
    }, () => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const p = t.about.previous
  if (!api || !view?.migrated || (!view.previousExists && !note)) return null
  const remove = (): void => {
    if (!window.confirm(p.confirm)) return
    setBusy(true)
    setNote(p.removing)
    api.remove().then(
      (v) => {
        setView(v)
        setNote(p.removed)
        setBusy(false)
      },
      (err: unknown) => {
        setNote(p.failed(err instanceof Error ? err.message : String(err)))
        setBusy(false)
      },
    )
  }
  return (
    <div className="about-previous">
      <div className="small">
        <strong>{p.title}</strong>
      </div>
      {view.previousExists && (
        <>
          <p className="small muted">{size === null ? p.measuring : p.kept(dataBytes(size))}</p>
          <button type="button" disabled={busy} onClick={remove}>
            {p.remove}
          </button>
        </>
      )}
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
    </div>
  )
}

/** 0.6.20：「前の版のデータを引き継ぎました」を、1回だけ知らせる（閉じたら、次からは出さない） */
export function PreviousDataNotice() {
  const api = previousDataApi()
  const [view, setView] = useState<PreviousDataView | null>(null)
  useEffect(() => {
    if (!api) return
    void api.status().then(setView, () => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  if (!api || !view?.migrated || view.notified) return null
  const close = (): void => {
    setView({ ...view, notified: true })
    void api.seen().catch(() => undefined)
  }
  return (
    <div className="news-banner" role="status">
      <span>ℹ {t.about.previous.notice(view.keys)}</span>
      <button type="button" onClick={close}>
        {t.about.previous.close}
      </button>
    </div>
  )
}
