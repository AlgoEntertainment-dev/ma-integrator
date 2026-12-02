import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { browserForget, browserOpen, browserPick, browserSend, browserSendBackground, browserStatus, browserTab, browserTile, canPick, canTile, canUseBrowser, onBrowserChanged, setBrowserEnabled, updateSettings, useApp } from '../app/client'
import { composerText, setComposerText } from '../app/composerText'
import { appendPicked, latestHumanTab } from '../app/designPick'
import type { BrowserTabView, BrowserView, PendingSend } from '../app/platform'
import { fmtError } from './format'
import { fileSize, waitText } from './browserText'
import { StatusMark, browserTone } from './StatusMark'

// 0.6.0（B）：設定の中の「内蔵ブラウザ」。使えるようにする・人のタブを開く（ログインは、その窓で人がする）・
// 開いているタブ（AI のタブは、止める・AI に戻す）・ログインしているかもしれないサイトの控えを消す。

/** 開いているあいだ、タブの様子を見直す間隔 */
const POLL_MS = 2000

export function BrowserSettings() {
  const [view, setView] = useState<BrowserView | null>(null)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mirrored = useApp((s) => s.settings.builtinBrowser === true)

  // エンジンが読む設定の写しを、Rust の設定にそろえる（設定を戻したときなど）
  useEffect(() => {
    if (view && view.enabled !== mirrored) updateSettings({ builtinBrowser: view.enabled })
  }, [view?.enabled, mirrored])

  useEffect(() => {
    if (!canUseBrowser()) return
    let alive = true
    const load = (): void => {
      browserStatus()
        .then((v) => alive && setView(v))
        .catch(() => undefined)
    }
    load()
    const timer = setInterval(load, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  if (!canUseBrowser() || !view) return null

  const act = async (work: () => Promise<BrowserView | null>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const next = await work()
      if (next) setView(next)
    } catch (err) {
      setError(t.browser.errors[String(err).split(':')[0]] ?? fmtError(String(err)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <h3>{t.browser.title}</h3>
      <p className="small muted">{t.browser.intro}</p>
      {!view.available ? (
        <p className="small muted">{t.browser.unavailable}</p>
      ) : (
        <>
          <label className="small">
            <input type="checkbox" checked={view.enabled} disabled={busy} onChange={(e) => void act(() => setBrowserEnabled(e.target.checked))} /> {t.browser.enable}
          </label>
          <p className="small warning">{t.browser.terms}</p>
          <p className="small muted">{t.browser.cannot}</p>
          {view.enabled && (
            <>
              <form
                className="browser-open"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (url.trim()) void act(() => browserOpen(url.trim()))
                }}
              >
                <input type="url" value={url} placeholder={t.browser.urlPlaceholder} onChange={(e) => setUrl(e.target.value)} aria-label={t.browser.urlPlaceholder} />
                <button type="submit" disabled={busy || !url.trim()}>
                  {t.browser.open}
                </button>
              </form>
              <div className="browser-tabs small" role="group" aria-label={t.browser.tabs}>
                <span className="muted">{t.browser.tabs}</span>
                {view.tabs.length === 0 && <div className="muted">{t.browser.noTabs}</div>}
                {view.tabs.map((tab) => (
                  <BrowserTabRow key={tab.tab} tab={tab} busy={busy} act={act} />
                ))}
              </div>
              {(view.downloads ?? []).length > 0 && (
                <div className="browser-tabs small" role="group" aria-label={t.browser.downloads}>
                  <span className="muted">{t.browser.downloads}</span>
                  {[...(view.downloads ?? [])].reverse().map((d, i) => (
                    <div key={`${d.at}-${i}`} className="browser-tab">
                      <span className="browser-owner">{t.browser.ai(d.taskId || '?')}</span>{' '}
                      <span className="browser-url" title={d.from}>
                        {d.path || d.name}
                        {d.size > 0 && <span className="muted">{t.browser.paren(fileSize(d.size))}</span>}
                      </span>{' '}
                      <StatusMark tone={d.status === 'saved' ? 'done' : 'stopped'} label={t.browser.downloadStatus[d.status] ?? d.status} />
                    </div>
                  ))}
                </div>
              )}
              {view.recentSends.length > 0 && (
                <div className="browser-tabs small" role="group" aria-label={t.browser.recent}>
                  <span className="muted">{t.browser.recent}</span>
                  {[...view.recentSends].reverse().map((r, i) => (
                    <div key={`${r.at}-${i}`} className="browser-tab">
                      <span className="browser-owner">{t.browser.ai(r.taskId || '?')}</span> <span className="browser-url">{`${r.method} ${r.site}`}</span>{' '}
                      <StatusMark tone={r.answer === 'allowed' || r.answer === 'site' ? 'done' : 'stopped'} label={t.browser.answers[r.answer] ?? r.answer} />
                    </div>
                  ))}
                </div>
              )}
              <div className="small">
                <span className="muted">{t.browser.sites(view.humanSites.length)}</span>{' '}
                <button className="link" disabled={busy || view.humanSites.length === 0} onClick={() => void act(() => browserForget(false))}>
                  {t.browser.forget}
                </button>{' '}
                <button
                  className="link danger"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t.browser.clearConfirm)) void act(() => browserForget(true))
                  }}
                >
                  {t.browser.clearData}
                </button>
              </div>
            </>
          )}
        </>
      )}
      {error && <p className="small error-text">{error}</p>}
    </>
  )
}

/**
 * 0.6.1（A）：AI のタブからの送信を、人に聞く帯（会話の画面の上に出す。PC の画面だけ）。
 * 送信は、人が「許す」を押すまで、ブラウザの部品の段階で止めてある
 */
export function BrowserSendBar() {
  const [pending, setPending] = useState<PendingSend[]>([])
  const [waitSecs, setWaitSecs] = useState(600)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!canUseBrowser()) return
    let alive = true
    const load = (): void => {
      browserStatus()
        .then((v) => {
          if (!alive) return
          setPending(v?.pendingSends ?? [])
          if (v?.sendWaitSecs) setWaitSecs(v.sendWaitSecs)
        })
        .catch(() => undefined)
    }
    load()
    onBrowserChanged(load)
    // 知らせを取りこぼしたときのため、ゆっくり見直す
    const timer = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  if (pending.length === 0) return null
  const act = async (work: () => Promise<BrowserView | null>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const v = await work()
      if (v) setPending(v.pendingSends)
    } catch (err) {
      setError(t.browser.errors[String(err).split(':')[0]] ?? fmtError(String(err)))
      void browserStatus().then((v) => setPending(v?.pendingSends ?? []))
    } finally {
      setBusy(false)
    }
  }
  const answer = (id: string, allow: boolean, site: boolean): Promise<void> => act(() => browserSend(id, allow, site))
  // 0.6.12（ISSUES 323）：AI の操作のあとの送信は1件ずつ、ページが自分で出す裏の送信は、タブごとにまとめて聞く
  const asks = pending.filter((p) => !p.background)
  const background = pending.filter((p) => p.background)
  const bgTab = background[0]?.tab
  return (
    <>
      {asks.length > 0 && <SendAsk first={asks[0]} count={asks.length} waitSecs={waitSecs} busy={busy} answer={answer} />}
      {bgTab && <BackgroundSends sends={background.filter((p) => p.tab === bgTab)} busy={busy} answer={answer} denyAll={(quiet) => act(() => browserSendBackground(bgTab, quiet))} />}
      {error && <p className="small error-text">{error}</p>}
    </>
  )
}

/** AI の操作のあとの送信・計画に無いサイトを開く・落とす（1件ずつ聞く） */
function SendAsk({ first, count, waitSecs, busy, answer }: { first: PendingSend; count: number; waitSecs: number; busy: boolean; answer: (id: string, allow: boolean, site: boolean) => Promise<void> }) {
  // 0.6.2（E1）：計画に無いサイトを開くことも、同じ帯で聞く
  const nav = first.kind === 'navigate'
  // 0.6.3（A）：計画に無いサイトからファイルを落とすことも、同じ帯で聞く（許し方は、開くのと同じ）
  const download = first.kind === 'download'
  const opens = nav || download
  const files = first.files ?? []
  return (
    <div className="notice notice-warning send-bar" role="alertdialog" aria-labelledby="send-bar-title">
      <strong id="send-bar-title">{download ? t.browser.downloadTitle(count) : nav ? t.browser.navTitle(count) : t.browser.sendTitle(count)}</strong>
      <div className="send-what">
        <span className="tag">{t.browser.sendKind[first.kind] ?? t.browser.sendKind.other}</span>{' '}
        {download ? t.browser.downloadWhat(first.taskId || '?', first.site) : nav ? t.browser.navWhat(first.taskId || '?', first.site) : t.browser.sendWhat(first.taskId || '?', first.method, first.site)}
      </div>
      {!opens && first.reason && <div className="small">{t.browser.sendReason[first.reason] ?? ''}</div>}
      {!opens && first.cause && <div className="small muted">{t.browser.sendCause(first.cause)}</div>}
      <dl className="send-detail small">
        <dt>{opens ? t.browser.navTo : t.browser.sendTo}</dt>
        <dd className="mono">{first.url}</dd>
        {download && (
          <>
            <dt>{t.browser.downloadFile}</dt>
            <dd>{first.summary}</dd>
          </>
        )}
        {files.length > 0 && (
          <>
            <dt>{t.browser.uploadFiles}</dt>
            <dd>
              <ul className="send-files">
                {files.map((f, i) => (
                  <li key={`${f.name}-${i}`}>
                    <span className="mono">{f.name}</span>
                    <span className="muted">{t.browser.paren(fileSize(f.size))}</span>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {!opens && (
          <>
            <dt>{t.browser.sendBody}</dt>
            <dd>{first.summary || <span className="muted">{t.browser.sendEmpty}</span>}</dd>
          </>
        )}
      </dl>
      <div className="plan-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void answer(first.id, true, false)}>
          {t.browser.sendAllow}
        </button>
        <button type="button" disabled={busy} onClick={() => void answer(first.id, true, true)}>
          {opens ? t.browser.navAllowTask : t.browser.sendAllowSite}
        </button>
        <button type="button" className="danger" disabled={busy} onClick={() => void answer(first.id, false, false)}>
          {t.browser.sendDeny}
        </button>
        <button type="button" className="link" disabled={busy} onClick={() => void browserTab(first.tab, 'show')}>
          {t.browser.show}
        </button>
      </div>
      <p className="small muted">{download ? t.browser.downloadHint(waitText(waitSecs)) : nav ? t.browser.navHint(waitText(waitSecs)) : t.browser.sendHint(waitText(waitSecs))}</p>
    </div>
  )
}

/** 0.6.12（ISSUES 323）：ページが自分で出す裏の送信（AI の操作のあとではないもの）を、タブごとに1つの帯にまとめる */
function BackgroundSends({ sends, busy, answer, denyAll }: { sends: PendingSend[]; busy: boolean; answer: (id: string, allow: boolean, site: boolean) => Promise<void>; denyAll: (quiet: boolean) => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const first = sends[0]
  const sites = [...new Set(sends.map((p) => p.site))]
  return (
    <div className="notice send-bar send-bar-background" role="group" aria-labelledby="send-bg-title">
      <strong id="send-bg-title">{t.browser.bgTitle(sends.length)}</strong>
      <div className="send-what">{t.browser.bgWhat(first.taskId || '?', sites)}</div>
      <div className="plan-actions">
        <button type="button" className="danger" disabled={busy} onClick={() => void denyAll(false)}>
          {t.browser.bgDenyAll}
        </button>
        <button type="button" disabled={busy} onClick={() => void denyAll(true)}>
          {t.browser.bgQuiet}
        </button>
        <button type="button" className="link" disabled={busy} onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? t.browser.bgHide : t.browser.bgList}
        </button>
        <button type="button" className="link" disabled={busy} onClick={() => void browserTab(first.tab, 'show')}>
          {t.browser.show}
        </button>
      </div>
      {open && (
        <ul className="send-bg-list small">
          {sends.map((p) => (
            <li key={p.id}>
              <span className="tag">{t.browser.sendKind[p.kind] ?? t.browser.sendKind.other}</span> <span className="mono">{`${p.method} ${p.url}`}</span>
              {p.summary && <div className="muted">{p.summary}</div>}
              <span className="plan-actions">
                <button type="button" className="link" disabled={busy} onClick={() => void answer(p.id, true, false)}>
                  {t.browser.sendAllow}
                </button>{' '}
                <button type="button" className="link danger" disabled={busy} onClick={() => void answer(p.id, false, false)}>
                  {t.browser.sendDeny}
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="small muted">{t.browser.bgHint}</p>
    </div>
  )
}

function BrowserTabRow({ tab, busy, act }: { tab: BrowserTabView; busy: boolean; act: (work: () => Promise<BrowserView | null>) => Promise<void> }) {
  const ai = tab.owner.kind === 'ai'
  return (
    <div className={`browser-tab${ai ? ' ai' : ''}${tab.paused ? ' paused' : ''}`}>
      <span className="browser-owner">{tab.owner.kind === 'ai' ? t.browser.ai(tab.owner.taskId) : t.browser.human}</span>{' '}
      <span className="browser-url" title={tab.url}>
        {tab.host || tab.url || 'about:blank'}
      </span>
      {tab.loggedIn && <StatusMark tone="attention" label={t.browser.loggedIn} />}
      {ai && (tab.paused || tab.stopped) && <StatusMark tone={browserTone(tab)} label={tab.stopped ? t.browser.stopped : t.browser.paused} />}{' '}
      <button className="link" disabled={busy} onClick={() => void act(() => browserTab(tab.tab, 'show'))}>
        {t.browser.show}
      </button>
      {canTile() && (
        <>
          {' '}
          <button className="link" disabled={busy} title={t.layout.tileHint} onClick={() => void act(() => browserTile(tab.tab).then(() => null))}>
            {t.layout.tile}
          </button>
        </>
      )}
      {ai && !tab.stopped && (
        <>
          {' '}
          <button className="link danger" disabled={busy} onClick={() => void act(() => browserTab(tab.tab, 'stop'))}>
            {t.browser.stop}
          </button>
        </>
      )}
      {ai && tab.paused && !tab.stopped && (
        <>
          {' '}
          <button className="link" disabled={busy} onClick={() => void act(() => browserTab(tab.tab, 'resume'))}>
            {t.browser.resume}
          </button>
        </>
      )}{' '}
      <button className="link" disabled={busy} onClick={() => void act(() => browserTab(tab.tab, 'close'))}>
        {t.browser.close}
      </button>
    </div>
  )
}

/** 0.6.24：デザインモードで、様子を聞く間隔と、待つ上限 */
const PICK_POLL_MS = 800
const PICK_LIMIT_MS = 5 * 60 * 1000
/** ページの読み込みなどで選ぶのが消えたとき、入れ直す回数の上限 */
const PICK_RESTARTS = 30

/**
 * 0.6.24：デザインモード（入力欄の上）。内蔵ブラウザの人のタブで、部品をクリックすると、その HTML・見た目・場所の名前を、入力欄に入れる。
 * 勝手には送らない（人が見て、直してほしいことを書いてから送る）
 */
export function DesignPick({ convId, disabled }: { convId: string; disabled: boolean }) {
  const enabled = useApp((s) => s.settings.builtinBrowser === true)
  const [phase, setPhase] = useState<'idle' | 'url' | 'waiting'>('idle')
  const [url, setUrl] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const run = useRef<{ tab: string; alive: boolean } | null>(null)

  // 画面を閉じたら（会話を替えたら）、選ぶのをやめる
  useEffect(
    () => () => {
      const r = run.current
      if (r?.alive) {
        r.alive = false
        void browserPick(r.tab, 'stop').catch(() => undefined)
      }
    },
    [],
  )

  if (!canPick() || !enabled) return null
  const p = t.browser.pick
  const fail = (err: unknown): void => {
    setError(t.browser.errors[String(err).split(':')[0]] ?? fmtError(String(err)))
    setPhase('idle')
  }

  const watch = async (tab: string): Promise<void> => {
    const me = { tab, alive: true }
    run.current = me
    setPhase('waiting')
    setNote('')
    setError('')
    const until = Date.now() + PICK_LIMIT_MS
    let restarts = 0
    let started = false
    const wait = (): Promise<void> => new Promise((r) => setTimeout(r, PICK_POLL_MS))
    while (me.alive) {
      if (Date.now() > until) {
        me.alive = false
        void browserPick(tab, 'stop').catch(() => undefined)
        setNote(p.timeout)
        break
      }
      try {
        if (!started) {
          await browserPick(tab, 'start')
          started = true
        } else {
          const v = await browserPick(tab, 'poll')
          if (!me.alive) break
          if (v?.status === 'picked' && v.element) {
            me.alive = false
            setComposerText(convId, appendPicked(composerText(convId), v.element))
            setNote(p.added)
            break
          }
          if (v?.status === 'cancelled') {
            me.alive = false
            setNote(p.cancelled)
            break
          }
          // ページが読み込み直された：選ぶスクリプトを、入れ直す
          if (v?.status === 'lost') {
            if (++restarts > PICK_RESTARTS) {
              me.alive = false
              setNote(p.lost)
              break
            }
            started = false
          }
        }
      } catch (err) {
        const code = String(err).split(':')[0]
        // 読み込みの途中は、入れられないことがある：少し待って、入れ直す
        if ((code === 'browser_pick_failed' || code === 'browser_timeout') && ++restarts <= PICK_RESTARTS) {
          started = false
        } else {
          me.alive = false
          fail(err)
          break
        }
      }
      await wait()
    }
    if (run.current === me) setPhase('idle')
  }

  const begin = async (): Promise<void> => {
    setNote('')
    setError('')
    try {
      const view = await browserStatus()
      if (!view?.enabled) return fail('browser_off')
      const tab = latestHumanTab(view.tabs)
      if (!tab) return setPhase('url')
      await watch(tab)
    } catch (err) {
      fail(err)
    }
  }

  const openAndPick = async (): Promise<void> => {
    setError('')
    try {
      const view = await browserOpen(url.trim())
      const tab = view ? latestHumanTab(view.tabs) : undefined
      if (!tab) return fail('browser_unavailable')
      await watch(tab)
    } catch (err) {
      fail(err)
    }
  }

  const cancel = (): void => {
    const r = run.current
    if (r?.alive) {
      r.alive = false
      void browserPick(r.tab, 'stop').catch(() => undefined)
    }
    setPhase('idle')
    setNote(p.cancelled)
  }

  return (
    <div className="design-pick small">
      {phase === 'idle' && (
        <button type="button" disabled={disabled} title={p.buttonHint} onClick={() => void begin()}>
          🎯 {p.button}
        </button>
      )}
      {phase === 'url' && (
        <form
          className="browser-open"
          onSubmit={(e) => {
            e.preventDefault()
            if (url.trim()) void openAndPick()
          }}
        >
          <input type="url" value={url} placeholder={p.urlPlaceholder} aria-label={p.urlPlaceholder} onChange={(e) => setUrl(e.target.value)} autoFocus />
          <button type="submit" disabled={!url.trim()}>
            {p.open}
          </button>
          <button type="button" className="link" onClick={() => setPhase('idle')}>
            {p.cancel}
          </button>
        </form>
      )}
      {phase === 'waiting' && (
        <span role="status">
          {p.waiting}{' '}
          {canTile() && run.current && (
            <>
              <button type="button" className="link" title={t.layout.tileHint} onClick={() => run.current && void browserTile(run.current.tab).catch(() => undefined)}>
                {t.layout.tile}
              </button>{' '}
            </>
          )}
          <button type="button" className="link" onClick={cancel}>
            {p.cancel}
          </button>
        </span>
      )}
      {note && phase === 'idle' && <span className="muted"> {note}</span>}
      {error && <span className="error-text"> {error}</span>}
    </div>
  )
}
