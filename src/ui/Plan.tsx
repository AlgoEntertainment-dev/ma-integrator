import { useEffect, useState } from 'react'
import {
  activateLicense,
  cancelCheckout,
  claimLicense,
  daysLeft,
  featureLocked,
  licenseAvailable,
  loadPlans,
  needsRefreshSoon,
  openPortal,
  refreshLicense,
  reloadLicense,
  removeLicense,
  startCheckout,
  startTrial,
  useLicense,
  type Feature,
  type LicenseStatus,
  type PlanPrice,
} from '../app/license'
import { useConnection } from '../app/connections'
import { t } from '../i18n'

// 設定の「プラン」：いまのプラン、試用、番号の登録、購入、契約の管理。デスクトップアプリだけに出る。
// 番号は、Rust 側だけが持つ。ここに戻ってくるのは、末尾4文字と、プランの状態だけ。

/** ライセンスの操作のエラーを、画面の文言にする */
export function licenseError(err: unknown): string {
  const raw = String(err instanceof Error ? err.message : err)
  const key = Object.keys(t.license.errors)
    .sort((a, b) => b.length - a.length)
    .find((k) => raw.includes(k))
  return key ? t.license.errors[key] : t.license.errors.license_unavailable
}

const fmtDate = (sec: number | null): string => (sec === null ? '' : new Date(sec * 1000).toLocaleDateString('ja-JP'))

/** 値段の表示（決まっていなければ、そう書く） */
export function fmtPrice(price: PlanPrice | null | undefined, perSeat: boolean): string {
  if (!price) return t.license.priceUnknown
  const amount = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: price.currency }).format(price.amount)
  const interval = price.interval === 'year' ? t.license.perYear : t.license.perMonth
  return `${amount}${t.common.slash}${interval}${perSeat ? t.license.perSeat : ''}`
}

/** いまのプランを、1文にする */
export function planSummary(status: LicenseStatus, nowMs: number): string {
  if (status.status === 'expired') return t.license.expired
  if (status.plan === 'free') return t.license.names.free
  const name = status.plan === 'team' ? t.license.teamWith(status.seats) : t.license.names.dev
  if (status.trial) return t.license.trialLeft(name, daysLeft(status.paidUntil, nowMs) ?? 0)
  return t.license.activeUntil(name, fmtDate(status.paidUntil))
}

/** その機能が、いまのプランで使えないときに出す、短い知らせ */
export function PlanLock({ feature }: { feature: Feature }) {
  const status = useLicense((s) => s.status)
  const current = useConnection((s) => s.current.kind)
  // 別のサーバーにつないでいるあいだは、出さない（そこで使える機能は、そのサーバーのプランで決まる）
  if (!licenseAvailable() || current !== 'local' || !featureLocked(status, feature)) return null
  return <div className="small warning plan-lock">{t.license.locked[feature]}</div>
}

export function PlanSection() {
  const status = useLicense((s) => s.status)
  const plans = useLicense((s) => s.plans)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [key, setKey] = useState('')
  const [email, setEmail] = useState('')
  const [seats, setSeats] = useState('3')
  const current = useConnection((s) => s.current.kind)

  useEffect(() => {
    void reloadLicense()
    void loadPlans()
  }, [])

  // 購入の途中：支払いが済んだかを、ときどき確かめる
  const pending = status?.pendingCheckout ?? false
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => void claimLicense().catch(() => undefined), 5000)
    return () => clearInterval(timer)
  }, [pending])

  // 別のサーバーにつないでいるあいだは、出さない（設定の画面は、そのサーバーのもの。この PC のプランは、この PC につないでいるときに見る）
  if (!licenseAvailable() || !status || current !== 'local') return null

  const run = async (work: () => Promise<unknown>, done = ''): Promise<void> => {
    setError('')
    setNote('')
    setBusy(true)
    try {
      await work()
      setNote(done)
    } catch (err) {
      setError(licenseError(err))
    } finally {
      setBusy(false)
    }
  }
  const now = Date.now()
  const seatCount = Number(seats)
  const seatsOk = Number.isInteger(seatCount) && seatCount >= 1 && seatCount <= 500
  const price = (id: 'dev' | 'team'): string => fmtPrice(plans?.plans.find((p) => p.id === id)?.price, id === 'team')

  return (
    <>
      <h3>{t.license.title}</h3>
      <p className="small">
        <strong>{planSummary(status, now)}</strong>
        {status.hasKey && <span className="muted"> {t.license.keyTail(status.keyLast4 ?? '')}</span>}
      </p>
      {!status.enforced && <p className="small muted">{t.license.notEnforced}</p>}
      {!status.configured && <p className="small muted">{t.license.notConfigured}</p>}
      {status.status === 'expired' && <p className="small warning">{t.license.expiredHint}</p>}
      {needsRefreshSoon(status, now) && <p className="small warning">{t.license.offline(daysLeft(status.validUntil, now) ?? 0)}</p>}

      <table className="plan-table small">
        <tbody>
          <tr>
            <th>{t.license.names.free}</th>
            <td>{t.license.includes.free}</td>
            <td>{t.license.freePrice}</td>
          </tr>
          <tr>
            <th>{t.license.names.dev}</th>
            <td>{t.license.includes.dev}</td>
            <td>{price('dev')}</td>
          </tr>
          <tr>
            <th>{t.license.names.team}</th>
            <td>{t.license.includes.team}</td>
            <td>{price('team')}</td>
          </tr>
        </tbody>
      </table>
      <p className="small muted">{t.license.safety}</p>

      {status.configured && status.pendingCheckout && (
        <div className="plan-box">
          <p className="small">{t.license.pending}</p>
          <div className="team-form">
            <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => {
              const next = await claimLicense()
              if (next.pendingCheckout) throw new Error('license_pending')
            }, t.license.done)}>
              {t.license.checkPaid}
            </button>
            <button type="button" disabled={busy} onClick={() => void run(cancelCheckout)}>
              {t.license.cancelCheckout}
            </button>
          </div>
        </div>
      )}

      {status.configured && !status.pendingCheckout && status.plan === 'free' && (
        <>
          {!status.hasKey && (
            <div className="plan-box">
              <strong className="small">{t.license.trialTitle(plans?.trial.days ?? 14)}</strong>
              <div className="team-form">
                <input type="email" value={email} placeholder={t.license.email} onChange={(e) => setEmail(e.target.value)} aria-label={t.license.email} />
                <button type="button" disabled={busy || !email.includes('@')} onClick={() => void run(() => startTrial(email), t.license.trialStarted)}>
                  {t.license.startTrial}
                </button>
              </div>
              <p className="small muted">{t.license.trialHint}</p>
            </div>
          )}
          <div className="plan-box">
            <strong className="small">{t.license.buyTitle}</strong>
            <div className="team-form">
              <button type="button" disabled={busy} onClick={() => void run(() => startCheckout('dev', 1, email || undefined))}>
                {t.license.buyDev}
              </button>
              <label className="small">
                {t.license.seats}
                <input inputMode="numeric" value={seats} onChange={(e) => setSeats(e.target.value)} />
              </label>
              <button type="button" disabled={busy || !seatsOk} onClick={() => void run(() => startCheckout('team', seatCount, email || undefined))}>
                {t.license.buyTeam}
              </button>
            </div>
            <p className="small muted">{t.license.buyHint}</p>
          </div>
          <div className="plan-box">
            <strong className="small">{t.license.haveKey}</strong>
            <div className="team-form">
              <input className="plan-key" value={key} placeholder="MAIC-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" onChange={(e) => setKey(e.target.value)} aria-label={t.license.haveKey} autoComplete="off" spellCheck={false} />
              <button type="button" disabled={busy || key.trim().length < 20} onClick={() => void run(() => activateLicense(key).then(() => setKey('')), t.license.done)}>
                {t.license.activate}
              </button>
            </div>
          </div>
        </>
      )}

      {status.configured && status.hasKey && (
        <div className="team-form">
          <button type="button" disabled={busy} onClick={() => void run(refreshLicense, t.license.refreshed)}>
            {t.license.refresh}
          </button>
          {!status.trial && (
            <button type="button" disabled={busy} onClick={() => void run(openPortal)}>
              {t.license.portal}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (window.confirm(t.license.confirmRemove)) void run(removeLicense)
            }}
          >
            {t.license.remove}
          </button>
        </div>
      )}
      {note && <div className="small">{note}</div>}
      {error && <div className="error-text small">{error}</div>}
      <p className="small muted">{t.license.privacy}</p>
    </>
  )
}
