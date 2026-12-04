import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { LIMITS, TOOL_LIMITS } from '../engine'
import { LimitInput } from './LimitInput'
import { LANGUAGES, language, setLanguage, t, type Language } from '../i18n'
import { McpSettings } from './Mcp'
import { ControlSettings } from './Control'
import { BrowserSettings } from './Browser'
import { VaultSettings } from './Vault'
import { GenSettings, ImageSettings } from './Images'
import { MemorySettings } from './Memory'
import { ToolSettings } from './Tools'
import { DataSettings } from './DataSettings'
import { checkUpdateNow, controlAdmin, dataAdmin, keys, openSettings, openSettingsPage, refreshKeyStatus, refreshNow, updateSettings, useApp, type SettingsPage } from '../app/client'
import { useConnection } from '../app/connections'
import { REFRESH_HOURS } from '../app/types'
import type { KeyStatus } from '../app/platform'
import { GENERATOR_META, KEY_PROVIDERS, providerMeta, type ProviderMeta } from '../providers'
import {
  API_FORMATS,
  AUTH_KINDS,
  catalogModels,
  fillHoles,
  presetHoles,
  PROVIDER_PRESETS,
  readCustomProviders,
  searchPresets,
  type ApiFormat,
  type AuthKind,
  type ProviderPreset,
} from '../providers/custom'
import { destinationText } from '../providers/destinations'
import { About } from './About'
import { AgentSettings, CliSeatSection, useAgentDiscovery } from './Agents'
import { fmtError } from './format'
import { UpdateError } from './UpdateBanner'
import { CopyReportButton, ErrorBoundary } from './ErrorBoundary'
import { autostartAvailable, getAutostart, setAutostart } from '../platform/autostart'

/** 0.6.47：左の一覧のまとまり（この順に並べる） */
type NavGroup = 'basic' | 'ai' | 'features' | 'app'
const NAV_GROUPS: NavGroup[] = ['basic', 'ai', 'features', 'app']

/**
 * 0.6.31：設定の画面。左に項目の一覧、右に、選んだ項目だけを出す（前は1つの長い画面で、半分以上を「詳しい設定」にたたんでいて、
 * どこに何があるか分かりにくかった。持ち主の「あらゆる設定が使いにくいわ。整理しろ」から）。
 * 文字で探すと、全部の項目から、当たったまとまりだけを出す
 */
export function SettingsDialog() {
  const status = useApp((s) => s.keyStatus)
  const stored = useApp((s) => s.settingsPage)
  const discovery = useAgentDiscovery()
  const [query, setQuery] = useState('')
  const searching = query.trim() !== ''
  const hits = useSettingsSearch(query)
  const p = t.settings.pages

  // 0.6.47：持ち主の「設定一覧整理せえ」から、項目を4つのまとまりに分けた（基本・AI とつなぐ・できること・アプリ）。
  // 契約で動く CLI が無い環境（スマホ・つないだ先など）では、その項目を出さない
  const pages: { id: SettingsPage; group: NavGroup; label: string; body: React.ReactNode }[] = [
    { id: 'general', group: 'basic', label: p.general, body: <GeneralPage /> },
    { id: 'limits', group: 'basic', label: p.limits, body: <LimitsPage /> },
    ...(discovery.available
      ? [
          {
            id: 'plan' as SettingsPage,
            group: 'ai' as NavGroup,
            label: p.plan,
            body: (
              <div data-settings-block>
                <p className="small muted">{t.settings.planHint}</p>
                <CliSeatSection discovery={discovery} />
              </div>
            ),
          },
        ]
      : []),
    // 0.6.57：持ち主の「CLIをAPIより上にして」。契約で動く CLI を先に、API キーをその下に
    { id: 'keys', group: 'ai', label: p.keys, body: <KeySection status={status} /> },
    {
      id: 'agents',
      group: 'ai',
      label: p.agents,
      body: (
        <div data-settings-block>
          <AgentSettings discovery={discovery} />
        </div>
      ),
    },
    {
      id: 'tools',
      group: 'features',
      label: p.tools,
      body: (
        <>
          <div data-settings-block>
            <ToolSettings />
          </div>
          <div data-settings-block>
            <ErrorBoundary section="browser">
              <BrowserSettings />
            </ErrorBoundary>
          </div>
          <div data-settings-block>
            <ErrorBoundary section="browser">
              <VaultSettings />
            </ErrorBoundary>
          </div>
          <div data-settings-block>
            <MemorySettings />
          </div>
        </>
      ),
    },
    {
      id: 'media',
      group: 'features',
      label: p.media,
      body: (
        <>
          <div data-settings-block>
            <ImageSettings />
          </div>
          <div data-settings-block>
            <GenSettings />
          </div>
          {/* 0.6.59：持ち主の「画像・動画・音楽の設定にまたAPI入れるとこうつせよ」から、生成の道具の会社のキーも、API キーのページへ戻した */}
          <MediaKeyLink />
        </>
      ),
    },
    {
      id: 'mcp',
      group: 'features',
      label: p.mcp,
      body: (
        <>
          <div data-settings-block>
            <McpSettings />
          </div>
          {/* 0.6.40：ほかの AI から、このアプリを操作する（PC のアプリだけ） */}
          {controlAdmin() && (
            <div data-settings-block>
              <ControlSettings />
            </div>
          )}
        </>
      ),
    },
    // データの大きさは、データを扱える環境（デスクトップアプリ）でだけ
    ...(dataAdmin()
      ? [
          {
            id: 'data' as SettingsPage,
            group: 'app' as NavGroup,
            label: p.data,
            body: (
              <div data-settings-block>
                <DataSettings />
              </div>
            ),
          },
        ]
      : []),
    {
      id: 'about',
      group: 'app',
      label: p.about,
      body: (
        <>
          {/* 0.6.8（B）：不具合の報告に使う情報を、クリップボードに写す（どこにも送らない） */}
          <div data-settings-block>
            <h3>{t.report.section}</h3>
            <div className="report-row">
              <CopyReportButton withHint />
            </div>
          </div>
          <div data-settings-block>
            <About />
          </div>
        </>
      ),
    },
  ]
  // 開くように言われた項目が、この環境に無いとき（契約で動く CLI が無いなど）は、API キーの項目を開く
  const page = pages.some((x) => x.id === stored) ? stored : stored === 'plan' ? 'keys' : 'general'

  return (
    <div className="overlay" onClick={() => openSettings(false)}>
      <div className="dialog settings-dialog settings-wide" role="dialog" aria-modal="true" aria-label={t.settings.title} onClick={(e) => e.stopPropagation()}>
        <h2>{t.settings.title}</h2>
        <div className="settings-search">
          <input type="search" value={query} placeholder={t.settings.search} aria-label={t.settings.search} onChange={(e) => setQuery(e.target.value)} />
          {hits.count !== null && (
            <span className="small muted" role="status">
              {t.settings.searchHits(hits.count)}
            </span>
          )}
        </div>

        <div className="settings-body">
          {!searching && (
            <nav className="settings-nav" aria-label={p.label}>
              {NAV_GROUPS.map((group) => {
                const items = pages.filter((x) => x.group === group)
                if (items.length === 0) return null
                return (
                  <div key={group} className="settings-nav-group" role="group" aria-label={p.groups[group]}>
                    <div className="settings-nav-heading">{p.groups[group]}</div>
                    {items.map((x) => (
                      <button key={x.id} type="button" className={x.id === page ? 'settings-nav-item active' : 'settings-nav-item'} aria-current={x.id === page ? 'page' : undefined} onClick={() => openSettingsPage(x.id)}>
                        {x.label}
                      </button>
                    ))}
                  </div>
                )
              })}
            </nav>
          )}
          <div ref={hits.ref} className="settings-content">
            {pages
              .filter((x) => searching || x.id === page)
              .map((x) => (
                <section key={x.id} data-settings-page>
                  {searching && <div className="settings-part-title">{x.label}</div>}
                  {x.body}
                </section>
              ))}
          </div>
        </div>

        <div className="dialog-actions">
          <button className="primary" onClick={() => openSettings(false)}>
            {t.common.close}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 0.6.31：一般（画面の言葉・アプリの更新・モデルの一覧の取り直し） */
function GeneralPage() {
  const settings = useApp((s) => s.settings)
  const catalog = useApp((s) => s.catalog)
  return (
    <>
      <div data-settings-block>
        <label className="key-row">
          <span>{t.settings.language}</span>
          <select value={language} onChange={(e) => setLanguage(e.target.value as Language)}>
            {LANGUAGES.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
          <span className="small muted">{t.settings.languageHint}</span>
        </label>
      </div>
      <div data-settings-block>
        <UpdateSection />
      </div>
      {autostartAvailable() && (
        <div data-settings-block>
          <AutostartSection />
        </div>
      )}
      <div data-settings-block>
        <h3>{t.settings.catalogTitle}</h3>
        <label className="key-row">
          <span>{t.settings.refreshHours}</span>
          <span className="key-input">
            <input
              type="number"
              min={REFRESH_HOURS.min}
              max={REFRESH_HOURS.max}
              value={settings.refreshHours}
              onChange={(e) => {
                const v = Math.round(Number(e.target.value))
                if (Number.isFinite(v) && v >= REFRESH_HOURS.min) updateSettings({ refreshHours: v })
              }}
            />
            <button type="button" onClick={refreshNow}>
              {t.settings.refreshNow}
            </button>
          </span>
          <span className="small muted">
            {t.settings.refreshHoursHint} {t.settings.catalogInfo(catalog.revision, catalog.updatedAt)}
          </span>
        </label>
      </div>
    </>
  )
}

/** 0.6.31：予算と上限（新しい会話の既定値・道具の回数・出力の上限） */
function LimitsPage() {
  const settings = useApp((s) => s.settings)
  // 入力の途中（空や、下限より小さい値）でも打てるように、文字列のまま持つ
  const [maxTokensText, setMaxTokensText] = useState(String(settings.maxOutputTokens))
  return (
    <div data-settings-block>
      <h3>{t.settings.limitsTitle}</h3>
      {/* 0.6.14：予算・差し戻し・道具の回数は、数か「無制限」 */}
      <div className="key-row">
        <span>{t.settings.defaultBudget}</span>
        <LimitInput
          value={settings.defaultBudgetUsd}
          range={{ min: 0.01, max: 100000, default: LIMITS.defaultBudgetUsd }}
          step={0.05}
          integer={false}
          label={t.settings.defaultBudget}
          onChange={(v) => updateSettings({ defaultBudgetUsd: v })}
        />
      </div>
      <div className="key-row">
        <span>{t.limits.defaultMaxRejects}</span>
        <LimitInput
          value={settings.defaultMaxRejects}
          range={{ min: LIMITS.minRejects, max: LIMITS.maxRejects, default: LIMITS.defaultRejects }}
          label={t.limits.defaultMaxRejects}
          onChange={(v) => updateSettings({ defaultMaxRejects: v })}
        />
      </div>
      <div className="key-row">
        <span>{t.limits.keys.seatToolCalls}</span>
        <LimitInput value={settings.seatToolCalls} range={TOOL_LIMITS.seatCalls} label={t.limits.keys.seatToolCalls} onChange={(v) => updateSettings({ seatToolCalls: v })} />
      </div>
      <div className="key-row">
        <span>{t.limits.keys.browserToolCalls}</span>
        <LimitInput value={settings.browserToolCalls} range={TOOL_LIMITS.browserCalls} label={t.limits.keys.browserToolCalls} onChange={(v) => updateSettings({ browserToolCalls: v })} />
      </div>
      <p className="small muted">{t.limits.unlimitedHint}</p>

      <div className="key-row">
        <span>{t.settings.maxOutputTokens}</span>
        <label className="auto-latest">
          <input
            type="checkbox"
            checked={settings.maxOutputTokens === 0}
            onChange={(e) => {
              const next = e.target.checked ? 0 : LIMITS.defaultMaxTokens
              setMaxTokensText(String(next))
              updateSettings({ maxOutputTokens: next })
            }}
          />
          {t.settings.maxOutputAuto}
        </label>
        {settings.maxOutputTokens > 0 && (
          <input
            type="number"
            min={LIMITS.minMaxTokens}
            step={256}
            value={maxTokensText}
            aria-label={t.settings.maxOutputTokens}
            onBlur={() => setMaxTokensText(String(settings.maxOutputTokens))}
            onChange={(e) => {
              setMaxTokensText(e.target.value)
              const v = Math.round(Number(e.target.value))
              if (Number.isFinite(v) && v >= LIMITS.minMaxTokens) updateSettings({ maxOutputTokens: v })
            }}
          />
        )}
        <span className="small muted">{settings.maxOutputTokens === 0 ? t.settings.maxOutputAutoHint : t.settings.maxOutputTokensHint}</span>
      </div>
    </div>
  )
}

/**
 * 0.6.1（C）：設定を文字で探す。data-settings-block の付いたまとまりのうち、文字（見出し・説明・欄の例）に当たるものだけを出す。
 * まとまりの中身は、あとから届く（エージェントを探した結果など）ので、探しているあいだは、中身が変わったら探し直す。
 * 0.6.31：当たるまとまりが1つも無い項目は、項目の名前ごと隠す
 */
function useSettingsSearch(query: string): { ref: React.RefObject<HTMLDivElement | null>; count: number | null } {
  const ref = useRef<HTMLDivElement | null>(null)
  const [count, setCount] = useState<number | null>(null)
  const q = query.trim().toLowerCase()
  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return
    const apply = (): void => {
      const blocks = [...root.querySelectorAll<HTMLElement>('[data-settings-block]')]
      const sections = [...root.querySelectorAll<HTMLElement>('[data-settings-page]')]
      if (!q) {
        for (const b of blocks) b.hidden = false
        for (const s of sections) s.hidden = false
        setCount(null)
        return
      }
      let n = 0
      for (const b of blocks) {
        const placeholders = [...b.querySelectorAll<HTMLInputElement>('input, textarea')].map((e) => e.placeholder ?? '').join(' ')
        const hit = `${b.textContent ?? ''} ${placeholders}`.toLowerCase().includes(q)
        if (b.hidden !== !hit) b.hidden = !hit
        if (hit) n++
      }
      for (const s of sections) {
        const empty = ![...s.querySelectorAll<HTMLElement>('[data-settings-block]')].some((b) => !b.hidden)
        if (s.hidden !== empty) s.hidden = empty
      }
      setCount(n)
    }
    apply()
    if (!q) return
    const watch = new MutationObserver(apply)
    watch.observe(root, { childList: true, subtree: true, characterData: true })
    return () => watch.disconnect()
  }, [q])
  return { ref, count }
}

/** アプリ本体の版と、更新の確認。更新の仕組みがある環境（デスクトップアプリ）でだけ出す */
function UpdateSection() {
  const version = useApp((s) => s.appVersion)
  const update = useApp((s) => s.update)
  if (version === null) return null
  const note =
    update.status === 'checking'
      ? t.update.checking
      : update.status === 'none'
        ? t.update.upToDate
        : update.status === 'available' || update.status === 'installing'
          ? t.update.available(update.info.version)
          : update.status === 'error'
            ? update.info
              ? t.update.available(update.info.version)
              : t.update.checkFailed
            : update.status === 'unconfigured'
              ? t.update.unconfigured
              : ''
  return (
    <>
      <h3>{t.update.section}</h3>
      <div className="key-row">
        <span>{t.update.current(version)}</span>
        <span className="key-input">
          <button type="button" disabled={update.status === 'checking' || update.status === 'installing' || update.status === 'unconfigured'} onClick={checkUpdateNow}>
            {t.update.check}
          </button>
          <span className="small" role="status">
            {note}
          </span>
        </span>
        {update.status === 'error' && <UpdateError message={update.message} />}
        {update.status !== 'unconfigured' && <span className="small muted">{t.update.hint}</span>}
      </div>
    </>
  )
}

/**
 * 0.6.65：PC にサインインしたら、裏で起動する（タスクバーの隅に入る。画面は開かない）。
 * 決まった時間の実行と、作業を、PC を起動しただけで続けられるようにする。OS への登録は、ここでオンにしたときだけ
 */
function AutostartSection() {
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    getAutostart()
      .then((v) => alive && setOn(v))
      .catch((e: unknown) => alive && setError(fmtError(String(e))))
    return () => {
      alive = false
    }
  }, [])
  const change = (next: boolean): void => {
    setBusy(true)
    setError('')
    setAutostart(next)
      .then(setOn)
      .catch((e: unknown) => setError(fmtError(String(e))))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <h3>{t.settings.autostartTitle}</h3>
      <label className="check-row">
        <input type="checkbox" checked={on === true} disabled={on === null || busy} onChange={(e) => change(e.target.checked)} />
        {t.settings.autostart}
      </label>
      <p className="small muted">{t.settings.autostartHint}</p>
      {error && (
        <p className="warning small" role="alert">
          {t.settings.autostartError(error)}
        </p>
      )}
    </>
  )
}

/**
 * 0.6.59：キーを登録した会社と、この画面で「探す」から選んだ会社だけを出す（持ち主の「GPTとかその辺は別にAPIのとこに初期表示してなくていい」）。
 * 生成の道具（画像・音楽・3D・動画）だけに使う会社も、ここに出す（持ち主の「画像・動画・音楽の設定にまたAPI入れるとこうつせよ」）
 */
function useShownKeys(status: KeyStatus | null): { shown: ProviderMeta[]; reveal: (id: string) => void } {
  const asked = useApp((s) => s.keyReveal)
  const [revealed, setRevealed] = useState<string[]>([])
  const [focus, setFocus] = useState('')
  useEffect(() => {
    if (!asked || !KEY_PROVIDERS.some((m) => m.id === asked)) return
    setRevealed((r) => (r.includes(asked) ? r : [...r, asked]))
    setFocus(asked)
    useApp.setState({ keyReveal: '' })
  }, [asked])
  useEffect(() => {
    if (!focus) return
    focusKeyRow(focus)
    setFocus('')
  }, [focus])
  const shown = KEY_PROVIDERS.filter((m) => status?.providers[m.id]?.configured || revealed.includes(m.id))
  const reveal = (id: string): void => {
    setRevealed((r) => (r.includes(id) ? r : [...r, id]))
    setFocus(id)
  }
  return { shown, reveal }
}

/**
 * API キーのページ。0.6.47：持ち主の「なんで API の追加もこんな中途半端な位置に配置してんねん」から、並びを直した。
 * いちばん上に「接続先を足す」（名前で探す：最初から入っている会社も、足せるサービスも、同じ欄で探せる）、
 * その下に「接続先とキー」（最初から入っている会社と、自分で足したもの）、いちばん下に「キーの守り方」。
 * 生成の道具（音楽・3D・画像）だけに使う会社のキーは、「画像・音楽・動画」のページへ移した
 */
function KeySection({ status }: { status: KeyStatus | null }) {
  const [note, setNote] = useState('')
  const remote = useConnection((s) => s.current.kind === 'remote')
  const { shown, reveal } = useShownKeys(status)
  const g = t.settings.custom

  if (!status)
    return (
      <div data-settings-block>
        <h3>{t.settings.apiKeys}</h3>
        <p className="muted small">{t.common.loading}</p>
      </div>
    )
  // サーバーなどにつないでいるとき：キーは、つないだ先に登録する。ここでは、登録してあるかどうかを見るだけ
  if (!status.available && remote) {
    return (
      <div data-settings-block>
        <h3>{t.settings.apiKeys}</h3>
        <p className="notice">{t.connections.remote.keys}</p>
        {KEY_PROVIDERS.map((meta) => {
          const entry = status.providers[meta.id]
          return (
            <div key={meta.id} className="key-row">
              <span>{meta.label}</span>
              <span className={entry?.configured ? 'badge ok' : 'badge'}>{entry?.configured ? t.settings.keyLast4(entry.last4) : t.settings.keyMissing}</span>
            </div>
          )
        })}
      </div>
    )
  }
  if (!status.available)
    return (
      <div data-settings-block>
        <h3>{t.settings.apiKeys}</h3>
        <p className="notice">{t.settings.keyDesktopOnly}</p>
      </div>
    )

  const unlock = async (): Promise<void> => {
    setNote('')
    try {
      await keys().unlock()
    } catch (err) {
      setNote(t.settings.unlockFailed(fmtError(String(err))))
    }
    await refreshKeyStatus()
  }

  const toggleAuth = async (required: boolean): Promise<void> => {
    setNote('')
    try {
      await keys().setRequireAuth(required)
    } catch (err) {
      setNote(t.settings.authFailed(fmtError(String(err))))
    }
    await refreshKeyStatus()
  }

  return (
    <>
      {status.locked ? (
        <div data-settings-block>
          <h3>{t.settings.apiKeys}</h3>
          <div className="unverified-banner" role="alert">
            <span>{t.settings.locked}</span>
            <button className="primary" onClick={() => void unlock()}>
              {t.settings.unlock}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div data-settings-block>
            <h3>{g.add}</h3>
            <p className="small muted">{t.settings.keysHint}</p>
            {keys().addCustom ? <ProviderFinder reveal={reveal} /> : null}
          </div>
          <div data-settings-block>
            <h3>{g.listTitle}</h3>
            {shown.length === 0 && readCustomProviders(status.custom).length === 0 && <p className="small muted">{g.emptyList}</p>}
            {shown
              .filter((meta) => !GENERATOR_META.includes(meta))
              .map((meta) => (
                <KeyRow key={meta.id} meta={meta} entry={status.providers[meta.id] ?? { configured: false, last4: '' }} />
              ))}
            <CustomProviderRows status={status} />
            {shown.some((meta) => GENERATOR_META.includes(meta)) && (
              <>
                <h4>{g.genKeysTitle}</h4>
                <p className="small muted">{g.genKeysHint}</p>
                {shown
                  .filter((meta) => GENERATOR_META.includes(meta))
                  .map((meta) => (
                    <KeyRow key={meta.id} meta={meta} entry={status.providers[meta.id] ?? { configured: false, last4: '' }} />
                  ))}
              </>
            )}
          </div>
        </>
      )}
      <div data-settings-block>
        <h3>{g.safetyTitle}</h3>
        <p className="notice">🔒 {t.settings.keyNotice}</p>
        <p className="advice">💡 {t.settings.keyAdvice}</p>
        <p className="small muted">{t.settings.directNotice}</p>
        <label className="check-row">
          <input
            type="checkbox"
            checked={status.requireAuth}
            disabled={!status.authSupported || status.locked}
            onChange={(e) => void toggleAuth(e.target.checked)}
          />
          <span>
            {t.settings.requireAuth}
            <span className="small muted block">{status.authSupported ? t.settings.requireAuthHint : t.settings.authUnsupported}</span>
          </span>
        </label>
        {note && <p className="error-text small">{note}</p>}
      </div>
    </>
  )
}

/** 0.6.59：「画像・音楽・動画」のページから、API キーのページへ（キーの欄は、API キーのページだけに置く） */
function MediaKeyLink() {
  const status = useApp((s) => s.keyStatus)
  if (!status?.available) return null
  return (
    <div data-settings-block>
      <p className="small muted">
        {t.settings.custom.mediaKeys}{' '}
        <button type="button" className="link" onClick={() => openSettingsPage('keys')}>
          {t.settings.custom.mediaKeysOpen}
        </button>
      </p>
    </div>
  )
}

/** 自分で足した接続先の行（キーと「外す」） */
function CustomProviderRows({ status }: { status: KeyStatus }) {
  const custom = readCustomProviders(status.custom)
  const [error, setError] = useState('')
  const g = t.settings.custom
  if (custom.length === 0) return null
  const remove = async (id: string, name: string): Promise<void> => {
    if (!window.confirm(g.confirmRemove(name))) return
    setError('')
    try {
      await keys().removeCustom?.(id)
    } catch (err) {
      setError(fmtError(String(err)))
    }
    await refreshKeyStatus()
  }
  return (
    <div className="custom-providers">
      <h4>{g.title}</h4>
      {custom.map((def) => {
        const meta = providerMeta(def.id)
        const entry = status.providers[def.id] ?? { configured: false, last4: '' }
        return (
          <div key={def.id} className="custom-provider">
            {def.local || !meta ? (
              <div className="key-row">
                <span className="key-head">
                  <strong>{def.label}</strong>
                  <span className="badge ok">{g.localBadge}</span>
                </span>
                <span className="small muted key-host">{def.baseUrl}</span>
              </div>
            ) : (
              <KeyRow meta={meta} entry={entry} />
            )}
            <button type="button" className="custom-remove" onClick={() => void remove(def.id, def.label)}>
              {g.remove}
            </button>
          </div>
        )
      })}
      {error && <span className="small error-text">{error}</span>}
    </div>
  )
}

/** 最初から入っている会社のキーの欄へ移る */
function focusKeyRow(id: string): void {
  const input = document.getElementById(`key-input-${id}`)
  input?.scrollIntoView({ block: 'center' })
  input?.focus()
}

/**
 * 接続先を足す：名前で探す。最初から入っている会社（選ぶと、その会社のキーの欄へ移る）と、足せる AI のサービス（0.6.46：models.dev から作った一覧）を、同じ欄で探す。
 * 選ぶと、その場で URL の穴・モデルの名前・キーを入れて「足して確かめる」。URL とキーの確かめは Rust の側
 */
function ProviderFinder({ reveal }: { reveal: (id: string) => void }) {
  const [query, setQuery] = useState('')
  // 0.6.59：「使うモデルの ID」の欄は、モデルの一覧を出さないサービスのときだけ出す（持ち主の「モデルの名前ってなんや」）
  const [needModels, setNeedModels] = useState(false)
  const [preset, setPreset] = useState<ProviderPreset | null>(null)
  const [other, setOther] = useState(false)
  const [label, setLabel] = useState('')
  const [url, setUrl] = useState('')
  const [format, setFormat] = useState<ApiFormat>('openai')
  const [auth, setAuth] = useState<AuthKind>('bearer')
  const [modelsText, setModelsText] = useState('')
  const [holes, setHoles] = useState<Record<string, string>>({})
  // 打ったキーは、足すボタンを押すまでこの部品の中にだけあり、Rust に渡したらすぐ消す
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const g = t.settings.custom
  const holeNames = preset ? presetHoles(preset.baseUrl) : []
  const filledUrl = preset ? fillHoles(preset.baseUrl, holes) : url.trim()
  const chosenUrl = filledUrl ?? ''
  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(chosenUrl)
  const chosenLabel = preset ? preset.label : label
  const models = modelsText
    .split(/\r?\n/)
    .map((m) => m.trim())
    .filter(Boolean)
  const holesFilled = holeNames.every((name) => (holes[name] ?? '').trim())
  const ready = (preset || other) && chosenLabel.trim() && (chosenUrl || (preset && holesFilled)) && (local || draft.trim())
  const choosing = !preset && !other

  const reset = (): void => {
    setPreset(null)
    setOther(false)
    setLabel('')
    setUrl('')
    setFormat('openai')
    setAuth('bearer')
    setModelsText('')
    setHoles({})
    setDraft('')
    setQuery('')
    setNeedModels(false)
  }

  const submit = async (): Promise<void> => {
    if (!keys().addCustom || !ready) return
    if (preset && filledUrl === null) {
      setResult({ ok: false, text: g.errors.holes })
      return
    }
    // 確かめていない宛先・自分で入れた宛先には、キーを送る前に、宛先を見せて確かめる
    if (!local && (!preset || !preset.verified || holeNames.length > 0)) {
      let host = chosenUrl
      try {
        host = new URL(chosenUrl).host
      } catch {
        // 形の確かめは Rust の側
      }
      if (!window.confirm(g.confirmSend(host))) return
    }
    setBusy(true)
    setResult({ ok: true, text: g.checking })
    const catalog = preset ? (await catalogModels(preset.id)).length > 0 : false
    const r = await keys().addCustom!({
      label: chosenLabel.trim(),
      baseUrl: chosenUrl,
      ...(preset ? { preset: preset.id } : {}),
      format: preset ? preset.format : format,
      auth: preset ? preset.auth : auth,
      models,
      catalog,
      key: local ? '' : draft.trim(),
    })
    setBusy(false)
    setDraft('')
    if (r.ok) {
      setResult({ ok: true, text: r.verified ? g.added(chosenLabel.trim()) : g.addedUnverified(chosenLabel.trim()) })
      reset()
    } else {
      const reason = r.reason
      if (reason === 'custom_no_models' || reason === 'custom_bad_model') setNeedModels(true)
      const known = (g.errors as Record<string, unknown>)[reason]
      const text =
        reason === 'invalid_key'
          ? t.settings.keyInvalid
          : typeof known === 'string'
            ? known
            : reason.startsWith('custom_unreachable')
              ? g.errors.unreachable(reason.replace(/^custom_unreachable:\s*/, ''))
              : fmtError(reason)
      setResult({ ok: false, text: t.settings.keyRejected(text) })
    }
    await refreshKeyStatus()
  }

  const q = query.trim().toLowerCase()
  const builtins = KEY_PROVIDERS.filter((m) => !q || m.label.toLowerCase().includes(q) || m.id.includes(q))
  const hits = searchPresets(query)
  const page = preset ? (preset.keys ?? preset.doc) : undefined
  return (
    <div className="custom-add">
      {choosing && (
        <>
          <input type="search" placeholder={g.search} aria-label={g.search} value={query} onChange={(e) => setQuery(e.target.value)} />
          <span className="small muted">{g.searchCount(KEY_PROVIDERS.length, PROVIDER_PRESETS.length)}</span>
          <div className="custom-presets">
            {builtins.map((m) => (
              // 0.6.62：持ち主の「最初からってややこしいから外して」。最初から入っている会社も、足せるサービスと同じ形にする
              // （公式の文書で確かめてあるので、同じく ✓ を付ける）
              <button key={m.id} type="button" onClick={() => reveal(m.id)} title={g.builtinHint}>
                {m.label}
                <span className="custom-verified"> ✓</span>
              </button>
            ))}
            {hits.map((p) => (
              <button key={p.id} type="button" onClick={() => setPreset(p)} title={p.baseUrl}>
                {p.label}
                {p.verified && <span className="custom-verified"> ✓</span>}
              </button>
            ))}
            <button type="button" className="link" onClick={() => setOther(true)}>
              {g.other}
            </button>
          </div>
          {builtins.length === 0 && hits.length === 0 && <p className="small muted">{g.noHit}</p>}
          <span className="small muted">{g.source}</span>
        </>
      )}
      {preset && (
        <>
          <div className="key-head">
            <strong>{preset.label}</strong>
            {preset.verified && <span className="badge ok">{g.verified}</span>}
            <span className="small muted key-host">{preset.baseUrl}</span>
            {page && (
              <button type="button" className="link" onClick={() => keys().openUrl(page)}>
                {preset.keys ? t.settings.keyPage : g.docPage} ↗
              </button>
            )}
          </div>
          {!preset.verified && <p className="small muted">{g.unverifiedNote}</p>}
          {holeNames.length > 0 && (
            <fieldset className="custom-holes">
              <legend className="small">{g.holes}</legend>
              {holeNames.map((name) => (
                <label key={name} className="field">
                  <span>{name}</span>
                  <input value={holes[name] ?? ''} spellCheck={false} maxLength={100} onChange={(e) => setHoles({ ...holes, [name]: e.target.value })} />
                </label>
              ))}
              <span className="small muted">{g.holeHint}</span>
            </fieldset>
          )}
        </>
      )}
      {other && (
        <>
          <label className="field">
            <span>{g.name}</span>
            <input value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label className="field">
            <span>{g.url}</span>
            <input value={url} spellCheck={false} placeholder="https://api.example.com/v1" onChange={(e) => setUrl(e.target.value)} />
          </label>
          <p className="small muted">{g.urlHint}</p>
          <label className="field">
            <span>{g.format}</span>
            <select value={format} onChange={(e) => setFormat(e.target.value as ApiFormat)}>
              {API_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {g.formats[f]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{g.auth}</span>
            <select value={auth} onChange={(e) => setAuth(e.target.value as AuthKind)}>
              {AUTH_KINDS.map((a) => (
                <option key={a} value={a}>
                  {g.auths[a]}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {!choosing && (
        <>
          {(needModels || modelsText.trim() !== '') && (
            <label className="field">
              <span>{g.models}</span>
              <textarea rows={2} spellCheck={false} value={modelsText} placeholder={g.modelsPlaceholder} onChange={(e) => setModelsText(e.target.value)} />
              <span className="small muted">{g.modelsHint}</span>
            </label>
          )}
          {local ? (
            <p className="small muted">{g.local}</p>
          ) : (
            <>
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                aria-label={`${chosenLabel} ${t.settings.apiKeys}`}
                placeholder={t.settings.keyPlaceholder}
                value={draft}
                disabled={busy}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submit()
                }}
              />
              <p className="small muted">{g.price}</p>
            </>
          )}
          <span className="key-input">
            <button type="button" className="primary" disabled={busy || !ready} onClick={() => void submit()}>
              {g.submit}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                reset()
                setResult(null)
              }}
            >
              {g.cancel}
            </button>
          </span>
        </>
      )}
      {result && <span className={`small ${result.ok ? 'muted' : 'error-text'}`}>{result.text}</span>}
    </div>
  )
}

function KeyRow({ meta, entry }: { meta: ProviderMeta; entry: { configured: boolean; last4: string; host?: string } }) {
  // 打ったキーは、登録のボタンを押すまでこの部品の中にだけあり、Rust に渡したらすぐ消す
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)

  const register = async (): Promise<void> => {
    const key = draft.trim()
    if (!key) return
    setBusy(true)
    setResult({ ok: true, text: t.settings.keyChecking })
    const r = await keys().set(meta.id, key)
    setBusy(false)
    if (r.ok) {
      setDraft('')
      setResult({ ok: true, text: r.check === 'ok' ? t.settings.keyOk : t.settings.keyUnverified(fmtError(r.detail)) })
    } else {
      setResult({ ok: false, text: t.settings.keyRejected(r.reason === 'invalid_key' ? t.settings.keyInvalid : fmtError(r.reason)) })
    }
    await refreshKeyStatus()
  }

  const remove = async (): Promise<void> => {
    if (!window.confirm(t.settings.keyConfirmDelete(meta.label))) return
    setResult(null)
    await keys().remove(meta.id)
    await refreshKeyStatus()
  }

  return (
    <div className="key-row">
      <span className="key-head">
        <strong>{meta.label}</strong>
        <span className={`badge ${entry.configured ? 'ok' : ''}`}>
          {entry.configured ? t.settings.keyLast4(entry.last4) : t.settings.keyMissing}
        </span>
        {meta.keyPageUrl && (
          <button type="button" className="link" onClick={() => keys().openKeyPage(meta.id)}>
            {t.settings.keyPage} ↗
          </button>
        )}
      </span>
      <span className="key-input">
        <input
          id={`key-input-${meta.id}`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${meta.label} ${t.settings.apiKeys}`}
          placeholder={t.settings.keyPlaceholder}
          value={draft}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void register()
          }}
        />
        <button type="button" className="primary" disabled={busy || !draft.trim()} onClick={() => void register()}>
          {entry.configured ? t.settings.keyReplace : t.settings.keyRegister}
        </button>
        {entry.configured && (
          <button type="button" disabled={busy} onClick={() => void remove()}>
            {t.settings.keyDelete}
          </button>
        )}
      </span>
      {/* このキーを送る先。Rust 側の中継が実際に送る宛先のドメインを、そのまま表示する */}
      {(entry.host || meta.host) && <span className="small muted key-host">{t.settings.keyHost(entry.host || meta.host || '')}</span>}
      {destinationText(meta.id) && <span className="small muted key-host">{t.settings.dataDestination(destinationText(meta.id) ?? '')}</span>}
      {result && <span className={`small ${result.ok ? 'muted' : 'error-text'}`}>{result.text}</span>}
    </div>
  )
}
