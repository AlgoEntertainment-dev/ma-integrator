import { useEffect, useState } from 'react'
import {
  canScan,
  connectionsAvailable,
  defaultDeviceName,
  dismissRefused,
  forgetProfile,
  hostApi,
  localAvailable,
  pairWith,
  scanCode,
  sshApi,
  useConnection,
  useLocal,
  useRemote,
  type PairedDevice,
  type Profile,
  type SshPlan,
} from '../app/connections'
import { dismissEditNotice, useApp } from '../app/client'
import { t } from '../i18n'
import { fmtError } from './format'

// つなぎ先の画面：この画面が、どのエンジンを操作するか（この PC／自分のサーバー）を選ぶ。
// この PC のエンジンに、スマホをつなぐための組み合わせ（QR コード）と、組み合わせた端末の取り消しも、ここで行う。

/** サイドバーに出すボタン。いまのつなぎ先と、つながりの状態を出す */
export function ConnectionButton() {
  const current = useConnection((s) => s.current)
  const status = useConnection((s) => s.status)
  const [open, setOpen] = useState(false)
  if (!connectionsAvailable()) return null
  // 0.6.39：PC のアプリでは、出さなかった（スマホとつなぐには中継のサーバーが要り、まだ置いていないため）。
  // 0.6.43：SSH で別の PC につなげるようにしたので、SSH が使える PC のアプリでは、また出す（中継が無くても使える）
  if (localAvailable() && current.kind === 'local' && !sshApi()) return null
  const name = current.kind === 'local' ? t.connections.localButton : current.kind === 'demo' ? t.connections.demo : current.profile.name
  const mark = current.kind !== 'remote' ? '' : status?.state === 'online' ? t.connections.online : status?.state === 'connecting' ? t.connections.connecting : t.connections.offline
  return (
    <>
      <button className="settings-button connection-button" onClick={() => setOpen(true)} title={t.connections.buttonHint}>
        <span className="icon-lead" data-icon="⇄">
          {name}
        </span>
        {mark && <span className={`small ${status?.state === 'online' ? 'muted' : 'warning'}`}>{t.common.paren(mark)}</span>}
      </button>
      {open && <ConnectionsDialog onClose={() => setOpen(false)} />}
    </>
  )
}

/** 同じ会話を、ほかの画面（PC とスマホ）と同時に編集したときの知らせ */
export function EditNotice() {
  const notice = useApp((s) => s.editNotice)
  const currentId = useApp((s) => s.currentId)
  if (!notice || notice.convId !== currentId) return null
  return (
    <div className="banner warning" role="status">
      {t.connections.editConflict[notice.kind]}{' '}
      <button type="button" className="link" onClick={dismissEditNotice}>
        {t.common.close}
      </button>
    </div>
  )
}

/** つながっていないときと、操作を通してもらえなかったときの知らせ（画面の上に出す） */
export function ConnectionBanner() {
  const current = useConnection((s) => s.current)
  const status = useConnection((s) => s.status)
  const refused = useConnection((s) => s.refused)
  if (current.kind === 'demo') return <div className="banner">{t.connections.demoBanner}</div>
  if (current.kind === 'local') return null
  return (
    <>
      {status?.state === 'offline' && (
        <div className="banner warning" role="status">
          {status.fatal ? t.connections.lost(current.profile.name, t.connections.errors[linkErrorKind(status.error)]) : t.connections.retrying(current.profile.name)}
        </div>
      )}
      {refused && (
        <div className="banner warning" role="alert">
          {t.connections.refused(t.connections.refusedReasons[refused.reason] ?? refused.reason)}{' '}
          <button type="button" className="link" onClick={dismissRefused}>
            {t.common.close}
          </button>
        </div>
      )}
    </>
  )
}

/** つなげなかった理由を、画面の文言の種類にする */
export function linkErrorKind(error: string): keyof typeof t.connections.errors {
  if (error.includes('team_no_member')) return 'no_member'
  if (error.includes('revoked') || error.includes('not_paired') || error.includes('not_allowed')) return 'revoked'
  if (error.includes('pairing_bad_code')) return 'bad_code'
  if (error.includes('pairing_')) return 'pairing'
  if (error.includes('offline')) return 'engine_offline'
  if (error.includes('link_crypto_failed')) return 'wrong_engine'
  if (error.includes('license')) return 'license'
  if (error.includes('busy') || error.includes('rate_limited')) return 'busy'
  return 'unreachable'
}

export function ConnectionsDialog({ onClose }: { onClose: () => void }) {
  const hasLocal = localAvailable()
  const current = useConnection((s) => s.current)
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
  const isCurrent = (profile: Profile): boolean => current.kind === 'remote' && current.profile.id === profile.id
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={t.connections.title} onClick={(e) => e.stopPropagation()}>
        <h2>{t.connections.title}</h2>
        <p className="small muted">{t.connections.hint}</p>
        <div className="connection-list">
          {hasLocal && (
            <div className="agent-row">
              <div className="agent-row-head">
                <strong>{t.connections.local}</strong>
                {current.kind === 'local' ? (
                  <span className="tag">{t.connections.inUse}</span>
                ) : (
                  <button type="button" className="primary" disabled={busy} onClick={() => void run(useLocal)}>
                    {t.connections.use}
                  </button>
                )}
              </div>
              <div className="small muted">{t.connections.localHint}</div>
            </div>
          )}
          {profiles.map((profile) => (
            <div key={profile.id} className="agent-row">
              <div className="agent-row-head">
                <strong>{profile.name}</strong>
                {isCurrent(profile) ? (
                  <span className="tag">{t.connections.inUse}</span>
                ) : (
                  <button type="button" className="primary" disabled={busy} onClick={() => void run(() => useRemote(profile))}>
                    {t.connections.use}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t.connections.confirmForget(profile.name))) void run(() => forgetProfile(profile.id))
                  }}
                >
                  {t.connections.forget}
                </button>
              </div>
              <div className="small muted">{[...(profile.direct ?? []), ...(profile.relay ? [t.connections.viaRelay] : [])].join(t.common.slash)}</div>
            </div>
          ))}
          {!hasLocal && profiles.length === 0 && <p className="small muted">{t.connections.none}</p>}
          {!hasLocal && current.kind !== 'local' && (
            <button type="button" disabled={busy} onClick={() => void run(async () => { await useLocal(); onClose() })}>
              {t.connections.leave}
            </button>
          )}
        </div>
        {hasLocal && sshApi() && <SshSection />}
        <AddConnection busy={busy} run={run} />
        {error && <div className="error-text small">{error}</div>}
        {hasLocal && hostApi() && current.kind === 'local' && <HostSection />}
        <div className="dialog-actions">
          <button onClick={onClose}>{t.common.close}</button>
        </div>
      </div>
    </div>
  )
}

/** つなぎ先を足す：相手（サーバーや PC）が出したコードを、貼り付けるか、QR コードで読み取る */
export function AddConnection({ busy, run }: { busy: boolean; run: (work: () => Promise<void>) => Promise<void> }) {
  const [code, setCode] = useState('')
  const [name, setName] = useState(defaultDeviceName())
  const add = (text: string): Promise<void> =>
    run(async () => {
      const profile = await pairWith(text, name || t.connections.thisDevice)
      setCode('')
      await useRemote(profile)
    })
  return (
    <details className="add-connection" open={useConnection.getState().profiles.length === 0}>
      <summary>{t.connections.add}</summary>
      <p className="small muted">{t.connections.addHint}</p>
      <label className="stack">
        <span className="small">{t.connections.deviceName}</span>
        <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </label>
      {canScan() && (
        <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => add(await scanCode()))}>
          {t.connections.scan}
        </button>
      )}
      <label className="stack">
        <span className="small">{t.connections.code}</span>
        <textarea rows={3} spellCheck={false} value={code} placeholder="maic1:…" onChange={(e) => setCode(e.target.value)} />
      </label>
      <button type="button" disabled={busy || !code.trim().startsWith('maic1:')} onClick={() => void add(code)}>
        {t.connections.pair}
      </button>
    </details>
  )
}

/**
 * 0.6.43：SSH で、別の PC（自分のサーバー・家のデスクトップなど）のサーバー版につなぐ。
 * この PC の ssh を、新しいターミナルで動かす（パスワードや鍵の合言葉は、そのターミナルで入れる）。トンネルは、両方の PC の 127.0.0.1 のあいだだけ。
 * 出てきた組み合わせのコードを、下の「つなぎ先を足す」に貼ると、あとは今までの「直接つなぐ」と同じ
 */
function SshSection() {
  const ssh = sshApi()
  const g = t.connections.ssh
  const [host, setHost] = useState('')
  const [mode, setMode] = useState<SshPlan['mode']>('start')
  const [config, setConfig] = useState('~/.config/multiaichat/server.toml')
  const [pair, setPair] = useState(useConnection.getState().profiles.length === 0)
  const [localPort, setLocalPort] = useState(8787)
  const [remotePort, setRemotePort] = useState(8787)
  const [error, setError] = useState('')
  const [started, setStarted] = useState(false)
  const plan: SshPlan = { host: host.trim(), localPort, remotePort, mode, config: config.trim(), pair: mode === 'start' && pair }
  const start = async (): Promise<void> => {
    if (!ssh) return
    setError('')
    setStarted(false)
    try {
      const line = await ssh.line(plan)
      if (!window.confirm(g.confirm(line))) return
      await ssh.open(plan)
      setStarted(true)
    } catch (err) {
      const key = String(err).replace(/^Error: /, '')
      setError(g.errors[key] ?? fmtError(String(err)))
    }
  }
  const port = (value: string, set: (n: number) => void): void => {
    const n = Number(value)
    if (Number.isInteger(n) && n >= 0 && n <= 65535) set(n)
  }
  return (
    <details className="add-connection">
      <summary>{g.title}</summary>
      <p className="small muted">{g.intro}</p>
      <ul className="small muted schedule-notes">
        {g.notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
      <label className="stack">
        <span className="small">{g.host}</span>
        <input value={host} maxLength={255} spellCheck={false} placeholder={g.hostPlaceholder} onChange={(e) => setHost(e.target.value)} />
      </label>
      <div className="schedule-row small" role="radiogroup" aria-label={g.modeLabel}>
        <label>
          <input type="radio" name="ssh-mode" checked={mode === 'start'} onChange={() => setMode('start')} /> {g.modeStart}
        </label>
        <label>
          <input type="radio" name="ssh-mode" checked={mode === 'tunnel'} onChange={() => setMode('tunnel')} /> {g.modeTunnel}
        </label>
      </div>
      {mode === 'start' && (
        <>
          <label className="stack">
            <span className="small">{g.config}</span>
            <input value={config} maxLength={300} spellCheck={false} onChange={(e) => setConfig(e.target.value)} />
          </label>
          <label className="small">
            <input type="checkbox" checked={pair} onChange={(e) => setPair(e.target.checked)} /> {g.pair}
          </label>
        </>
      )}
      <div className="schedule-row small">
        <label>
          {g.localPort} <input type="number" min={1024} max={65535} value={localPort} onChange={(e) => port(e.target.value, setLocalPort)} />
        </label>
        <label>
          {g.remotePort} <input type="number" min={1024} max={65535} value={remotePort} onChange={(e) => port(e.target.value, setRemotePort)} />
        </label>
      </div>
      <button type="button" className="primary" disabled={!plan.host} onClick={() => void start()}>
        {g.start}
      </button>
      {started && <p className="small">{mode === 'start' && pair ? g.startedPair : g.started}</p>}
      {error && <div className="error-text small">{error}</div>}
    </details>
  )
}

/** この PC のエンジンに、スマホをつなぐ：組み合わせの QR コードと、組み合わせた端末の一覧 */
function HostSection() {
  const host = hostApi()
  const [status, setStatus] = useState<{ relay: boolean; devices: PairedDevice[]; connected: string[]; pairing: boolean } | null>(null)
  const [pairing, setPairing] = useState<{ code: string; svg: string; minutes: number } | null>(null)
  const [error, setError] = useState('')
  const refresh = (): void => void host?.status().then(setStatus, () => undefined)
  useEffect(() => {
    refresh()
    // 組み合わせが済んだら、一覧に出るように、開いているあいだは、ときどき読み直す
    const timer = setInterval(refresh, 3000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  if (!host || !status) return null
  const open = async (): Promise<void> => {
    setError('')
    try {
      setPairing(await host.openPairing())
      refresh()
    } catch (err) {
      setError(fmtError(String(err)))
    }
  }
  // 0.6.43：スマホとつなぐ部分は、中継のサーバーがあるときだけ出す（0.6.39 の判断のまま。SSH でつなぐために、つなぎ先の画面をまた出したので）
  if (!status.relay) return null
  return (
    <section className="host-section">
      <h3>{t.connections.phone.title}</h3>
      <p className="small muted">{t.connections.phone.hint}</p>
      {!status.relay ? (
        <p className="small warning">{t.connections.phone.noRelay}</p>
      ) : pairing && status.pairing ? (
        <div className="pairing">
          {/* Rust 側が作った QR コードの絵（SVG）。スクリプトを動かせない形（画像）で出す */}
          <img className="qr" alt={t.connections.phone.qrAlt} src={`data:image/svg+xml;utf8,${encodeURIComponent(pairing.svg)}`} />
          <p className="small">{t.connections.phone.scanThis(pairing.minutes)}</p>
          <details>
            <summary className="small">{t.connections.phone.showCode}</summary>
            <textarea readOnly rows={3} value={pairing.code} onFocus={(e) => e.target.select()} />
          </details>
          <button
            type="button"
            onClick={() => {
              void host.closePairing().then(() => {
                setPairing(null)
                refresh()
              })
            }}
          >
            {t.connections.phone.stop}
          </button>
        </div>
      ) : (
        <button type="button" className="primary" onClick={() => void open()}>
          {t.connections.phone.start}
        </button>
      )}
      {error && <div className="error-text small">{error}</div>}
      {status.devices.length > 0 && <div className="small muted">{t.connections.phone.devices}</div>}
      {status.devices.map((device) => (
        <div key={device.id} className="agent-row">
          <div className="agent-row-head">
            <strong>{device.name}</strong>
            <span className="small muted">{device.platform}</span>
            {status.connected.includes(device.id) && <span className="tag">{t.connections.online}</span>}
            <button
              type="button"
              onClick={() => {
                if (window.confirm(t.connections.phone.confirmRevoke(device.name))) void host.revoke(device.id).then(refresh)
              }}
            >
              {t.connections.phone.revoke}
            </button>
          </div>
        </div>
      ))}
    </section>
  )
}
