import { useState } from 'react'
import { APP } from '../appConfig'
import { demoAvailable, forgetProfile, useConnection, useDemo, useRemote, type Profile } from '../app/connections'
import { t } from '../i18n'
import { App } from './App'
import { AddConnection, linkErrorKind } from './Connections'
import { fmtError } from './format'

// スマホ版の画面。遠隔操作の画面だけで、エンジンは入っていない。
// - つなぐ相手（PC のアプリ、または自分のサーバー）を選ぶまでは、つなぎ先の画面を出す
// - つないだら、PC と同じ画面（幅に合わせて並びが変わる）で、進み具合を見る・計画を承認する・止める
// - API キーは、このスマホには置かない。買う・契約する操作も、ここには無い

export function MobileApp() {
  const current = useConnection((s) => s.current)
  return current.kind === 'local' ? <MobileStart /> : <App />
}

/** まだ、どこにもつないでいないときの画面：つなぎ先の一覧、足す（QR コード）、デモ */
function MobileStart() {
  const profiles = useConnection((s) => s.profiles)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async (work: () => Promise<void>): Promise<void> => {
    setError('')
    setBusy(true)
    try {
      await work()
    } catch (err) {
      setError(t.connections.errors[linkErrorKind(String(err))] ?? fmtError(String(err)))
    } finally {
      setBusy(false)
    }
  }
  const forget = (profile: Profile): void => {
    if (window.confirm(t.connections.confirmForget(profile.name))) void run(() => forgetProfile(profile.id))
  }
  return (
    <main className="mobile-start">
      <h1>{APP.mobileDisplayName}</h1>
      <p className="small muted">{t.connections.mobile.intro}</p>
      {profiles.length > 0 && <h2>{t.connections.mobile.servers}</h2>}
      {profiles.map((profile) => (
        <div key={profile.id} className="agent-row">
          <div className="agent-row-head">
            <strong>{profile.name}</strong>
            <button type="button" className="primary" disabled={busy} onClick={() => void run(() => useRemote(profile))}>
              {t.connections.use}
            </button>
            <button type="button" disabled={busy} onClick={() => forget(profile)}>
              {t.connections.forget}
            </button>
          </div>
        </div>
      ))}
      {profiles.length === 0 && <p className="small">{t.connections.mobile.start}</p>}
      <AddConnection busy={busy} run={run} />
      {error && <div className="error-text small">{error}</div>}
      <p className="small muted">{t.connections.mobile.notifications}</p>
      {demoAvailable() && (
        <section className="host-section">
          <p className="small muted">{t.connections.mobile.tryDemo}</p>
          <button type="button" disabled={busy} onClick={() => void run(useDemo)}>
            {t.connections.mobile.demo}
          </button>
        </section>
      )}
    </main>
  )
}
