import { Fragment, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SIDE_SLOT_ID, useSplitView } from '../app/layout'
import { TerminalButton } from './Terminal'
import { AGENT_APP_KEY_KINDS, cliBilling, isSeatOnlyAgentKind, AGENT_INSTALL_COMMAND, AGENT_KINDS, AGENT_LABEL, AGENT_LIMITS, CLI_LIMITS, CLI_SEAT_KINDS, GOOGLE_OPT_IN_CLI_SEAT_KINDS, LOGIN_AT_CALL_CLI_SEAT_KINDS, OPT_IN_CLI_SEAT_KINDS, type CliSeatKind, type CliStatus, type CliTry, AGENT_NEEDS_KEY_AUTH, AGENT_REPORTS_COST, agentKindOf, commentStatus, INTEGRATION_KEY, hasPendingRecovery, isAgentSeat, isRunOpen, type AgentKind, type PlanTask, type Seat, type TaskState, type TaskAgentInfo } from '../engine'
import { PlaySettings } from './Play'
import { MakePrButton, PrPanel } from './PullRequest'
import { t } from '../i18n'
import {
  addDiffComment,
  agentTools,
  agentViewKey,
  canOpenIn,
  openWorktreeIn,
  removeDiffComment,
  rereadTask,
  sendBackComments,
  cliInstall,
  cliInstallLines,
  cliLogin,
  cliStatus,
  cliTry,
  openExternal,
  openLink,
  canEditAgents,
  canManageAgents,
  cancelPlan,
  closeAutoNotice,
  closeWatch,
  stop,
  discardRun,
  discoverAgents,
  integrateRun,
  keepRun,
  recoverTask,
  registerAgent,
  requestAgentView,
  resumeRun,
  saveWorkspaceCommands,
  rewindTaskTo,
  undoTaskRewind,
  workspaceShared,
  approveWorkspaceShared,
  saveWorkspaceShared,
  selectConversation,
  setAgentAppKey,
  setGoogleAppKey,
  setAgyApiKey,
  setNodePath,
  undoAutoIntegration,
  unregisterAgent,
  updateSettings,
  useAutoIntegrateIn,
  useApp,
  workspaceCommands,
  wslStatus,
} from '../app/client'
import { netPolicyOf, type AgentInfo, type NetPolicy, type SharedView, type ToolsView, type WorkspaceCommands, type WslStatus } from '../app/platform'
import { changedAgentConfig, integrableTasks, interruptedConversations, runLargeFiles, runsInWsl } from '../app/selectors'
import { manualCliSeatOn, manualCliSeatPatch, type AutoStop, type Conversation, type ManualCliKind, type RunRecord } from '../app/types'
import { autoIntegrateOn, autoNotices } from '../app/autoIntegrate'
import { SMALL_PLAN_MAX_TASKS } from '../app/autoApprove'
import { watchNotices } from '../app/limits'
import { LimitInput } from './LimitInput'
import { cliInstallPage } from '../providers'
import { destinationText } from '../providers/destinations'

/** 契約で動く席の、データの送り先の会社（OpenCode は、選んだモデルの会社へ、PC から直接） */
const CLI_VENDOR_ID: Record<string, string | undefined> = { claude: 'anthropic', codex: 'openai', cursor: 'cursor', opencode: undefined, antigravity: 'google', gemini: 'google', grok: 'xai', muse: 'meta', copilot: 'github', kiro: 'aws' }
import { DiffView, type DiffComments } from './DiffView'
import { LargeFilesMerged, LargeFilesNote, LargeLimitSetting } from './LargeFiles'
import { canSendBack } from '../app/play'
import { EnvPassSettings, WorkspaceSecrets } from './EnvSecrets'
import { fmtError } from './format'
import { ErrorBoundary } from './ErrorBoundary'

// コーディングエージェントの画面の部品：登録（設定画面）、作業場所ごとの決まり、作業ボードの進み具合、差分とログ、成果の扱い、中断からの復帰。

// ---- 設定画面：見つけて、登録する ----

/** 0.6.1（C）：設定画面で、エージェントを探した結果（「契約で動く席」と「コーディングエージェント」で分けて使う） */
export interface AgentDiscovery {
  found: AgentInfo[] | null
  registered: AgentInfo[]
  busy: boolean
  error: string
  available: boolean
  editable: boolean
  discover(): Promise<void>
  /** 0.6.56：うまくいったら true（登録のあとに、ログインの手引きを出すため） */
  act(work: () => Promise<AgentInfo[]>): Promise<boolean>
  /** 0.6.56：ログインの手引きを出している CLI（「使う」か「ログインする」を押したもの） */
  guide: AgentKind | null
  startGuide(kind: AgentKind | null): void
}

/** 設定の数の欄（エージェントと、契約で動く席の上限）。0.6.14：時間と回数は「無制限」も選べる */
function NumberSetting({ name, range, label }: { name: 'agentMaxParallel' | 'agentTimeLimitMin' | 'agentMaxTurns' | 'cliMaxCalls' | 'cliMaxMinutes'; range: { min: number; max: number; default: number }; label: string }) {
  const value = useApp((s) => s.settings[name])
  if (name !== 'agentMaxParallel')
    return (
      <div className="key-row">
        <span>{label}</span>
        <LimitInput value={value} range={range} label={label} onChange={(v) => updateSettings({ [name]: v })} />
      </div>
    )
  return (
    <label className="key-row">
      <span>{label}</span>
      <input
        type="number"
        min={range.min}
        max={range.max}
        value={value}
        onChange={(e) => {
          const v = Math.round(Number(e.target.value))
          if (Number.isFinite(v) && v >= range.min && v <= range.max) updateSettings({ [name]: v })
        }}
      />
    </label>
  )
}

/** 0.6.1（C）：設定の「よく使う設定」に出す、契約で動く席（ログインの状態と、1回の実行の上限） */
export function CliSeatSection({ discovery }: { discovery: AgentDiscovery }) {
  if (!discovery.available) return null
  return (
    <section className="cli-seat-section">
      <CliSeatSettings
        registered={discovery.registered}
        found={discovery.found}
        editable={discovery.editable}
        onRegister={(a) => void discovery.act(() => registerAgent(a.kind, a.program)).then((ok) => ok && discovery.startGuide(a.kind))}
        rediscover={discovery.discover}
        guide={discovery.guide}
        onGuide={discovery.startGuide}
      />
      <NumberSetting name="cliMaxCalls" range={CLI_LIMITS.calls} label={t.agents.cli.maxCalls} />
      <NumberSetting name="cliMaxMinutes" range={CLI_LIMITS.minutes} label={t.agents.cli.maxMinutes} />
      <p className="small muted">{t.agents.cli.limitsHint}</p>
    </section>
  )
}

/** 設定画面で、1回だけエージェントを探す（登録してあるものを見せるため） */
export function useAgentDiscovery(): AgentDiscovery {
  const [found, setFound] = useState<AgentInfo[] | null>(null)
  const [registered, setRegistered] = useState<AgentInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const available = canManageAgents()
  // サーバーにつないでいるときは、見るだけ（登録は、サーバーの設定で行う）
  const editable = canEditAgents()

  const discover = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const view = await discoverAgents()
      setFound(view.candidates)
      setRegistered(view.registered)
    } catch (err) {
      setError(fmtError(String(err)))
    } finally {
      setBusy(false)
    }
  }
  // 開いたときに、1回探す（登録してあるものを見せるため）
  useEffect(() => {
    if (available) void discover()
  }, [available])

  const act = async (work: () => Promise<AgentInfo[]>): Promise<boolean> => {
    setError('')
    try {
      setRegistered(await work())
      return true
    } catch (err) {
      setError(fmtError(String(err)))
      return false
    }
  }
  const [guide, setGuide] = useState<AgentKind | null>(null)
  // 手引きを出すのは、ログインのある CLI だけ（API キーでだけ動く Gemini CLI・DeepSeek Harness、設定でオンにする Kiro CLI は出さない）
  const startGuide = (kind: AgentKind | null): void => setGuide(kind !== null && isGuideKind(kind) ? kind : null)
  return { found, registered, busy, error, available, editable, discover, act, guide, startGuide }
}

/** 設定画面の「コーディングエージェント」。この PC から探し、見つけた場所と版を見せて、ユーザーが「使う」を選ぶ */
export function AgentSettings({ discovery }: { discovery: AgentDiscovery }) {
  const { found, registered, busy, error, available, editable, discover, act, guide, startGuide } = discovery
  // 0.6.49：同じ種類がもう登録してあれば、別の場所で見つかったものは出さない（前は、場所が違うと、もう1つ「使う」が出ていた。
  // 例：GitHub Copilot CLI の本体と、VS Code が置く copilot-shim）。まだ登録していない種類も、1つだけ出す（「shim」の名前の入口は後回し）
  const isRegistered = (a: AgentInfo): boolean => registered.some((r) => r.kind === a.kind)
  const shim = (a: AgentInfo): number => (/shim/i.test(a.program) ? 1 : 0)
  const offered = [...(found ?? [])]
    .filter((a) => !isRegistered(a))
    .sort((a, b) => shim(a) - shim(b))
    .filter((a, i, all) => all.findIndex((b) => b.kind === a.kind) === i)

  return (
    <section className="agent-settings">
      <h3>{t.agents.title}</h3>
      <p className="small muted">{t.agents.notice}</p>
      {!available ? (
        <p className="small muted">{t.agents.desktopOnly}</p>
      ) : (
        <>
          <div className="small muted">{t.agents.registered}</div>
          {registered.length === 0 && <div className="small muted pad-s">{t.agents.noneRegistered}</div>}
          {registered.map((a) => (
            <Fragment key={`r-${a.kind}`}>
              <AgentRow agent={a}>
                {editable && (
                  <button type="button" onClick={() => void act(() => unregisterAgent(a.kind))}>
                    {t.agents.remove}
                  </button>
                )}
              </AgentRow>
              {editable && guide === a.kind && <LoginGuide kind={a.kind} onClose={() => startGuide(null)} />}
            </Fragment>
          ))}
          {!editable && <p className="small muted">{t.connections.remote.agents}</p>}
          {editable && (
            <div className="plan-actions">
              <button type="button" disabled={busy} onClick={() => void discover()}>
                {busy ? t.agents.discovering : t.agents.discover}
              </button>
            </div>
          )}
          {found && found.length === 0 && <div className="small muted">{t.agents.none}</div>}
          {found && <InstallCommands present={[...registered, ...found].map((a) => a.kind)} />}
          {offered.length > 0 && <div className="small muted">{t.agents.found}</div>}
          {offered.map((a) => (
            <AgentRow key={`${a.kind}-${a.program}`} agent={a}>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  // Gemini CLI・DeepSeek Harness は、API キーでだけ動くので、登録の前に確かめる（0.6.30：Antigravity CLI は、契約のログインで動く）
                  if (AGENT_NEEDS_KEY_AUTH[a.kind] && !window.confirm(t.agents.keyAuthConfirm(AGENT_LABEL[a.kind], a.kind))) return
                  // 0.6.56：登録したら、そのままログインまで案内する
                  void act(() => registerAgent(a.kind, a.program)).then((ok) => ok && startGuide(a.kind))
                }}
              >
                {t.agents.use}
              </button>
            </AgentRow>
          ))}
          {error && <div className="error-text small">{error}</div>}
          {editable && [...registered, ...(found ?? [])].some((a) => a.kind === 'antigravity') && <AgyApiKeyChoice />}
          {editable && [...registered, ...(found ?? [])].some((a) => a.kind === 'antigravity' || a.kind === 'gemini') && <GoogleKeyChoice />}
          {editable && <AppKeyChoices kinds={AGENT_APP_KEY_KINDS.filter((k) => [...registered, ...(found ?? [])].some((a) => a.kind === k))} />}
          {editable && <NodeLocation />}
          {editable && <EnvPassSettings />}
          <NumberSetting name="agentMaxParallel" range={AGENT_LIMITS.parallel} label={t.agents.maxParallel} />
          <NumberSetting name="agentTimeLimitMin" range={AGENT_LIMITS.timeMin} label={t.agents.timeLimit} />
          <NumberSetting name="agentMaxTurns" range={AGENT_LIMITS.turns} label={t.agents.maxTurns} />
          <p className="small muted">{t.agents.limitsHint}</p>
          {editable && <KeepAwakeSetting />}
          {editable && <AutoIntegrateSetting />}
          {editable && <AutoApproveSmallSetting />}
          {editable && <LargeLimitSetting />}
          {editable && <PlaySettings />}
        </>
      )}
    </section>
  )
}

/**
 * 契約で動く席（Claude Code・Codex CLI・OpenCode・Cursor CLI を、読むだけで動かして、マネージャーや確認の席にする）の、ログインの状態。
 * 入っていない：公式の入れ方のページへの案内だけ。ログインしていない：「ログインする」でターミナルを開く（ログインは、利用者がする）。
 * 状態は、CLI 自身の確かめるコマンドで見る（ログインの情報のファイルは、読まない）
 */
/** 0.6.44：「入れる」のあと、見つかるまで探し直す長さと間かく */
const INSTALL_WAIT_MS = 10 * 60 * 1000
const INSTALL_POLL_MS = 20 * 1000

function CliSeatSettings({
  registered,
  found,
  editable,
  onRegister,
  rediscover,
  guide,
  onGuide,
}: {
  registered: AgentInfo[]
  found: AgentInfo[] | null
  editable: boolean
  onRegister: (agent: AgentInfo) => void
  rediscover: () => Promise<void>
  guide: AgentKind | null
  onGuide: (kind: AgentKind | null) => void
}) {
  const [statuses, setStatuses] = useState<CliStatus[] | null>(null)
  const [confirmed, setConfirmed] = useState<string[]>(loginConfirmedKinds)
  // 0.6.41：入っていない CLI の、公式の入れ方（Rust の決まった表。画面からは、種類しか渡せない）
  const [installLines, setInstallLines] = useState<Record<string, string>>({})
  // 0.6.41：「入れる」を押したら、このアプリに戻ってきたときに、探し直す。
  // 0.6.44：入れ終わる前に戻ってくることがある（入れるのに数分かかる）ので、見つかるまで（10 分まで）、戻るたびと 20 秒ごとに探し直す
  const installing = useRef<{ kind: string; until: number } | null>(null)
  const [waitingKind, setWaitingKind] = useState<string | null>(null)
  const startWaiting = (kind: string): void => {
    installing.current = { kind, until: Date.now() + INSTALL_WAIT_MS }
    setWaitingKind(kind)
  }
  const rediscovering = useRef(false)
  const rediscoverOnce = (): void => {
    if (rediscovering.current) return
    rediscovering.current = true
    void rediscover()
      .then(() => check())
      .finally(() => (rediscovering.current = false))
  }
  useEffect(() => {
    void cliInstallLines()
      .then((lines) => setInstallLines(Object.fromEntries(lines.map((l) => [l.kind, l.command]))))
      .catch(() => undefined)
  }, [])
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      setStatuses(await cliStatus())
    } catch (err) {
      setError(fmtError(String(err)))
    } finally {
      setChecking(false)
    }
  }
  const registeredKey = registered.map((a) => a.kind).join(',')
  useEffect(() => {
    void check()
    // ターミナルでログインして、このアプリに戻ってきたら、確かめ直す（0.6.41：入れたあとなら、探し直してから）
    const onFocus = (): void => {
      if (installing.current && Date.now() < installing.current.until) rediscoverOnce()
      else void check()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [registeredKey])
  // 0.6.44：入れている CLI が見つかったら、待つのをやめる。見つかるまでは 20 秒ごとに探し直す
  const waitingFound = waitingKind !== null && (registered.some((a) => a.kind === waitingKind) || (found ?? []).some((a) => a.kind === waitingKind))
  useEffect(() => {
    if (waitingKind === null) return
    if (waitingFound) {
      installing.current = null
      setWaitingKind(null)
      return
    }
    const timer = window.setInterval(() => {
      if (!installing.current || Date.now() >= installing.current.until) {
        installing.current = null
        setWaitingKind(null)
      } else rediscoverOnce()
    }, INSTALL_POLL_MS)
    return () => window.clearInterval(timer)
  }, [waitingKind, waitingFound])
  return (
    <div className="cli-seats">
      <h4>{t.agents.cli.title}</h4>
      <p className="small muted">{t.agents.cli.notice}</p>
      {PLAN_ROW_KINDS.map((kind) => {
        // 0.6.30：Antigravity CLI は、ログインを確かめる公式のコマンドが無い（呼んだときに分かる）。ログインのボタンも出さない（ターミナルで agy）
        const loginAtCall = (LOGIN_AT_CALL_CLI_SEAT_KINDS as readonly string[]).includes(kind)
        // 0.6.33・0.6.34：GitHub Copilot CLI・Grok Build・Muse Code の説明（どの規約が当たるか・料金）
        const info = kind === 'copilot' || kind === 'grok' || kind === 'muse' ? t.agents.cli[kind] : null
        const isRegistered = registered.some((a) => a.kind === kind)
        const isFound = isRegistered || (found ?? []).some((a) => a.kind === kind)
        // 探し終わるまでは「入っていません」と出さない（0.6.1：この欄を設定の上に出したので、開いてすぐ見える）
        const searching = found === null && !isRegistered
        const status = statuses?.find((s) => s.kind === kind)
        const page = cliInstallPage(kind)
        let state: string
        if (searching) state = t.agents.cli.checking
        else if (!isFound) state = t.agents.cli.notInstalled
        else if (!isRegistered) state = isSeatOnlyAgentKind(kind) ? t.agents.cli.notRegisteredSeatOnly : t.agents.cli.notRegistered
        else if (loginAtCall && (status?.loggedIn ?? null) === null && confirmed.includes(kind)) state = t.agents.cli.loginVerified
        else if (loginAtCall && (status?.loggedIn ?? null) === null) state = info ? info.loginAtCall : t.agents.cli.loginAtCall
        else if (!status) state = checking ? t.agents.cli.checking : t.agents.cli.unknown
        // 0.6.56：「（契約）」と出すのは、定額と分かるときだけ（Grok Build・Muse Code などは、分からないと出す）
        else if (status.loggedIn === true) state = loggedInText(kind, status)
        else if (status.loggedIn === false) state = t.agents.cli.notLoggedIn
        else state = t.agents.cli.unknown
        // 0.6.58：持ち主の「ログイン済(使用可能)なら色緑にして」。API キーのログイン（料金がかかる）は、注意の色
        const usable = isRegistered && (status?.loggedIn === true || (loginAtCall && (status?.loggedIn ?? null) === null && confirmed.includes(kind)))
        const stateClass = !usable ? '' : status?.loggedIn === true && cliBilling(kind, status.method) === 'key' ? ' warning' : ' cli-state-ok'
        return (
          <Fragment key={kind}>
          <div className="key-row cli-seat-row">
            <span>
              <strong>{AGENT_LABEL[kind]}</strong> <span className={`small${stateClass}`}>{state}</span>
              {kind === 'antigravity' && <span className="small muted block">{t.agents.cli.google.antigravity.about}</span>}
              {kind === 'antigravity' && <span className="small muted block">{t.agents.cli.google.antigravity.note}</span>}
              {info && <span className="small muted block">{info.about}</span>}
              {info && <span className="small muted block">{info.note}</span>}
              <span className="small muted block">{t.settings.dataDestination(destinationText(CLI_VENDOR_ID[kind]) ?? t.agents.cli.destinationByModel)}</span>
            </span>
            {!isFound && !searching && editable && installLines[kind] && <InstallButton kind={kind} command={installLines[kind]} onStarted={() => startWaiting(kind)} onError={setError} />}
            {!isFound && !searching && page && (
              <button type="button" onClick={() => openExternal(page)}>
                {t.agents.cli.install}
              </button>
            )}
            {editable && !isRegistered && <RegisterFoundButton kind={kind} found={found} onRegister={onRegister} />}
            {/* 0.6.33：GitHub Copilot CLI・Grok Build・Muse Code には、公式のログインのコマンドがある。0.6.56：Antigravity CLI は agy を開く。
                押すと、ログインの手引きを出す（ターミナルを開き、戻ったら確かめる） */}
            {isRegistered && editable && status?.loggedIn !== true && guide !== kind && (
              <button
                type="button"
                className={confirmed.includes(kind) ? '' : 'primary'}
                onClick={() => {
                  setError('')
                  onGuide(kind)
                }}
              >
                {confirmed.includes(kind) ? t.agents.cli.relogin : t.agents.cli.login}
              </button>
            )}
          </div>
          {isRegistered && editable && guide === kind && (
            <LoginGuide
              kind={kind}
              onStatus={(s) => setStatuses((all) => [...(all ?? []).filter((x) => x.kind !== s.kind), s])}
              onConfirmed={() => setConfirmed(loginConfirmedKinds())}
              onClose={() => onGuide(null)}
            />
          )}
          </Fragment>
        )
      })}
      {/* 0.6.27：自分の判断で席にする CLI も、同じ一覧の行に並べる（別の欄にすると、どれが席になるのか分かりにくい） */}
      <h4>{t.agents.cli.manual.heading}</h4>
      <p className="small muted">{t.agents.cli.manual.hint}</p>
      {MANUAL_ROW_KINDS.map((kind) => (
        <ManualCliSeatRow
          key={kind}
          kind={kind}
          registered={registered}
          found={found}
          status={statuses?.find((s) => s.kind === kind)}
          editable={editable}
          onRegister={onRegister}
          install={installLines[kind] ? <InstallButton kind={kind} command={installLines[kind]} onStarted={() => startWaiting(kind)} onError={setError} /> : null}
        />
      ))}
      <p className="small muted">{t.agents.cli.manual.cost}</p>
      <div className="plan-actions">
        <button
          type="button"
          disabled={checking || found === null}
          title={t.agents.cli.recheckHint}
          onClick={() => {
            setChecking(true)
            void rediscover().then(() => check())
          }}
        >
          {checking || found === null ? t.agents.cli.checking : t.agents.cli.recheck}
        </button>
      </div>
      {error && <div className="error-text small">{error}</div>}
    </div>
  )
}

/** 0.6.56：ログインしている CLI の状態の文（「（契約）」は、定額と分かるときだけ） */
function loggedInText(kind: AgentKind, status: CliStatus): string {
  const billing = cliBilling(kind, status.method)
  return billing === 'key' ? t.agents.cli.loggedInKey : billing === 'plan' ? t.agents.cli.loggedIn : t.agents.cli.loggedInUnknown
}

/** 0.6.56：ログインの手引きを出す CLI（ログインのある、契約で動く席） */
const isGuideKind = (kind: AgentKind): boolean => (PLAN_ROW_KINDS as readonly string[]).includes(kind)
/** 0.6.56：ログインを前もって確かめる公式のコマンドが無い CLI（ログインは、呼んだときに分かる）。0.6.57：Antigravity CLI は、公式の agy models で確かめる */
const UNCHECKABLE_LOGIN_KINDS: readonly AgentKind[] = ['copilot']
/**
 * 0.6.58：確かめるコマンドが無い CLI を、手引きの「動くか試す」で1回聞いて、答えが返ったもの（この PC の画面の覚え）。
 * 席の欄に「ログイン済み（契約。試して動きました）」と緑で出し、青い「ログインする」を「ログインし直す」にする。
 * 0.6.57 は「終わった」を押しただけで「ログインしました」と出していた。持ち主の Copilot は、ログインできていても、
 * GitHub の設定で CLI が断られていた（Access denied by policy settings）ので、試して動いたときだけにした（覚えの名前も変えて、前の覚えは使わない）
 */
const LOGIN_CONFIRMED_KEY = 'maic.cliVerified'
/** 0.6.58：GitHub の Copilot の設定のページ（CLI 自身が「visit your Copilot settings」と案内する宛先。開く前に、宛先を見せて確かめる） */
const COPILOT_SETTINGS_URL = 'https://github.com/settings/copilot'
function loginConfirmedKinds(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LOGIN_CONFIRMED_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}
function setLoginConfirmed(kind: AgentKind, on: boolean): void {
  try {
    const rest = loginConfirmedKinds().filter((k) => k !== kind)
    localStorage.setItem(LOGIN_CONFIRMED_KEY, JSON.stringify(on ? [...rest, kind] : rest))
  } catch {
    // 覚えられなくても、表示が前のままになるだけ
  }
}
/** 0.6.56：手引きが、ログインを待つ長さと、確かめ直す間かく */
const GUIDE_WAIT_MS = 10 * 60 * 1000
const GUIDE_POLL_MS = 8 * 1000
/** 0.6.56：Muse Code の支払い方法を登録するページ（CLI 自身が「subscribe at …」と案内する宛先。開く前に、宛先を見せて確かめる） */
const MUSE_PAYMENT_URL = 'https://accountscenter.meta.com/muse_code/'
/** 0.6.56：手引きが、ターミナルを自分で開いた最後（設定の別の頁で、同じ手引きが出し直されても、すぐには開き直さない） */
let lastAutoLogin = { kind: '', at: 0 }

/**
 * 0.6.56：「使う」のあと、ログインまで順に案内する（持ち主の「ログインまで使うで手引するようなシステムにしといてや」）。
 * 登録 →（Muse Code は、支払い方法の登録）→ ターミナルでログイン（開くのは、このアプリ。ログインは、利用者）→ 戻ったら、自動で確かめる → 使える。
 * 確かめは、CLI の公式のコマンドだけ（ログインの情報は読まない）。API キーでログインしていたら、料金がかかると知らせる
 */
function LoginGuide({ kind, onStatus, onConfirmed, onClose }: { kind: AgentKind; onStatus?: (status: CliStatus) => void; onConfirmed?: () => void; onClose: () => void }) {
  const g = t.agents.cli.guide
  const name = AGENT_LABEL[kind]
  const checkable = !UNCHECKABLE_LOGIN_KINDS.includes(kind)
  const [status, setStatus] = useState<CliStatus | null>(null)
  const [checking, setChecking] = useState(false)
  const [opened, setOpened] = useState(false)
  // Muse Code は、支払い方法が無いと、ログインの直後に CLI が外す。先に、登録してあるかを利用者に聞く
  const [paymentOk, setPaymentOk] = useState(kind !== 'muse')
  const [manualDone, setManualDone] = useState(false)
  const [trying, setTrying] = useState(false)
  const [tryReason, setTryReason] = useState<CliTry['reason'] | null>(null)
  const tryOnce = async (): Promise<void> => {
    setTrying(true)
    setTryReason(null)
    setError('')
    try {
      const result = await cliTry(kind)
      setLoginConfirmed(kind, result.ok)
      onConfirmed?.()
      if (result.ok) setManualDone(true)
      else setTryReason(result.reason ?? 'failed')
    } catch (err) {
      setError(fmtError(String(err)))
    } finally {
      setTrying(false)
    }
  }
  const [error, setError] = useState('')
  const busy = useRef(false)
  const started = useRef(false)
  const until = useRef(0)
  const loggedIn = status?.loggedIn === true
  const done = loggedIn || manualDone

  const check = async (): Promise<CliStatus | null> => {
    if (!checkable || busy.current) return null
    busy.current = true
    setChecking(true)
    try {
      const found = (await cliStatus(kind)).find((s) => s.kind === kind) ?? null
      setStatus(found)
      if (found) onStatus?.(found)
      if (found?.need === 'payment') setPaymentOk(false)
      return found
    } catch (err) {
      setError(fmtError(String(err)))
      return null
    } finally {
      busy.current = false
      setChecking(false)
    }
  }
  const openLogin = (): void => {
    setError('')
    // ログインし直すあいだは、前の「終わった」を外す
    if (!checkable) {
      setLoginConfirmed(kind, false)
      onConfirmed?.()
    }
    // 開く前の確かめの結果では「まだログインしていません」と出さない（開いたあとの確かめから出す）
    setStatus(null)
    until.current = Date.now() + GUIDE_WAIT_MS
    setOpened(true)
    cliLogin(kind).catch((err: unknown) => setError(fmtError(String(err))))
  }
  // 出したら、まず確かめる。ログインしていなければ、ターミナルを開く（Muse Code は、支払い方法を確かめてから。1回だけ）
  useEffect(() => {
    if (started.current) return
    started.current = true
    void (async () => {
      const first = checkable ? await check() : null
      if (first?.loggedIn === true || kind === 'muse') return
      if (lastAutoLogin.kind === kind && Date.now() - lastAutoLogin.at < GUIDE_WAIT_MS) {
        // もう開いてある（別の頁で開いた）。開き直さず、待つ
        until.current = Date.now() + GUIDE_WAIT_MS
        setOpened(true)
        return
      }
      lastAutoLogin = { kind, at: Date.now() }
      openLogin()
    })()
  }, [kind])
  // ターミナルを開いたら、このアプリに戻ったときと、8秒ごと（10分まで）に確かめる
  useEffect(() => {
    if (!opened || loggedIn || !checkable) return
    const onFocus = (): void => void check()
    window.addEventListener('focus', onFocus)
    const timer = window.setInterval(() => {
      if (Date.now() < until.current) void check()
    }, GUIDE_POLL_MS)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.clearInterval(timer)
    }
  }, [opened, loggedIn])

  // 済んだ手順・いまの手順（太字）・まだの手順（薄く）
  const stepClass = (finished: boolean, active: boolean, pending: boolean): string => `login-guide-step${finished ? ' done' : active ? ' active' : pending ? ' pending' : ''}`
  return (
    <div className="login-guide" role="group" aria-label={g.title(name)}>
      <strong>{g.title(name)}</strong>
      <ol>
        <li className={stepClass(true, false, false)}>{g.registered}</li>
        {kind === 'muse' && (
          <li className={stepClass(paymentOk, !paymentOk, false)}>
            {g.payment}
            {!paymentOk && (
              <span className="login-guide-actions">
                <button type="button" onClick={() => openLink(MUSE_PAYMENT_URL)}>
                  {g.paymentOpen}
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    setPaymentOk(true)
                    openLogin()
                  }}
                >
                  {g.paymentDone}
                </button>
              </span>
            )}
          </li>
        )}
        <li className={stepClass(done, paymentOk && !opened && !done, !paymentOk)}>
          {opened ? g.loginOpened : g.login}
          {g.how[kind] && <span className="small muted block">{g.how[kind]}</span>}
          {paymentOk && !done && (
            <span className="login-guide-actions">
              <button type="button" className={opened ? '' : 'primary'} onClick={openLogin}>
                {opened ? g.reopen : g.open}
              </button>
            </span>
          )}
        </li>
        <li className={stepClass(done, opened && !done, !opened)}>
          {checkable ? g.check : g.checkManual}
          {opened && !done && (
            <span className="login-guide-actions">
              {checkable ? (
                <button type="button" disabled={checking} onClick={() => void check()}>
                  {checking ? t.agents.cli.checking : g.checkNow}
                </button>
              ) : (
                <button type="button" className="primary" disabled={trying} onClick={() => void tryOnce()}>
                  {trying ? g.trying : g.tryNow}
                </button>
              )}
            </span>
          )}
          {checkable && opened && status && !loggedIn && !checking && <span className="small warning block">{status.need === 'payment' ? g.needPayment : g.notYet}</span>}
          {!checkable && tryReason && !trying && (
            <span className="small warning block">
              {tryReason === 'policy' ? g.tryPolicy : tryReason === 'login' ? g.tryLogin : tryReason === 'timeout' ? g.tryTimeout : g.tryFailed}
              {tryReason === 'policy' && (
                <span className="login-guide-actions">
                  <button type="button" onClick={() => openLink(COPILOT_SETTINGS_URL)}>
                    {g.tryPolicyOpen}
                  </button>
                </span>
              )}
            </span>
          )}
        </li>
      </ol>
      {loggedIn && status && cliBilling(kind, status.method) === 'key' && <div className="small warning">{g.keyWarning}</div>}
      {loggedIn && status && cliBilling(kind, status.method) !== 'key' && <div className="small cli-state-ok">{g.ready(name)}</div>}
      {manualDone && <div className="small cli-state-ok">{g.ready(name)}</div>}
      {done && status && cliBilling(kind, status.method) === 'unknown' && <div className="small warning">{g.billingUnknown}</div>}
      {error && <div className="error-text small">{error}</div>}
      <div className="login-guide-actions">
        <button
          type="button"
          className={done ? 'primary' : ''}
          onClick={() => {
            // 閉じたあとで「ログインする」を押したら、また開く
            lastAutoLogin = { kind: '', at: 0 }
            onClose()
          }}
        >
          {done ? g.close : g.later}
        </button>
      </div>
    </div>
  )
}

/**
 * 0.6.41：入っていない CLI を、ボタン1つで入れる（持ち主の「CLI入ってないやつに関してはボタン1つで入れられるようにしといてや」）。
 * 動かすのは、公式の文書の入れ方の1行だけ（Rust の決まった表）。押すと、そのコマンドを見せて確かめ、新しいターミナルで、見えるように動かす。
 * 入れ終わってこのアプリに戻ると、探し直す
 */
function InstallButton({ kind, command, onStarted, onError }: { kind: AgentKind; command: string; onStarted: () => void; onError: (text: string) => void }) {
  const name = AGENT_LABEL[kind]
  return (
    <button
      type="button"
      className="primary"
      title={command}
      onClick={() => {
        if (!window.confirm(t.agents.cli.installConfirm(name, command))) return
        onError('')
        onStarted()
        cliInstall(kind).catch((err: unknown) => onError(fmtError(String(err))))
      }}
    >
      {t.agents.cli.installNow}
    </button>
  )
}

/** 0.6.30：契約で動く席の一覧の行（ログインしてあれば席にできる CLI と、設定なしで席にできる Antigravity CLI） */
const PLAN_ROW_KINDS: readonly CliSeatKind[] = [...CLI_SEAT_KINDS, ...LOGIN_AT_CALL_CLI_SEAT_KINDS]

/** 0.6.27：自分の判断で席にする CLI（最初はオフ）。席の一覧の行に並べ、「席にする…」で、規約の警告を読んでからオンにする。0.6.30：Antigravity CLI は外した */
const MANUAL_ROW_KINDS: readonly ManualCliKind[] = [...GOOGLE_OPT_IN_CLI_SEAT_KINDS, ...OPT_IN_CLI_SEAT_KINDS] as ManualCliKind[]

/**
 * 0.6.31：見つかったが登録していない CLI を、席の一覧の行から、そのまま登録する（前は「詳しい設定」→「コーディングエージェント」の「使う」だけで、
 * 設定のいちばん下にたたまれていて、見つけにくかった。持ち主の「下に詳細設定なんかないんやが」から）。
 * 登録は「コーディングエージェント」の「使う」と同じ（API キーでだけ動く作業者は、登録の前に確かめる）
 */
function RegisterFoundButton({ kind, found, onRegister }: { kind: AgentKind; found: AgentInfo[] | null; onRegister: (agent: AgentInfo) => void }) {
  const agent = (found ?? []).find((a) => a.kind === kind)
  if (!agent) return null
  return (
    <button
      type="button"
      className="primary"
      onClick={() => {
        if (AGENT_NEEDS_KEY_AUTH[agent.kind] && !window.confirm(t.agents.keyAuthConfirm(AGENT_LABEL[agent.kind], agent.kind))) return
        onRegister(agent)
      }}
    >
      {t.agents.use}
    </button>
  )
}

function ManualCliSeatRow({ kind, registered, found, status, editable, onRegister, install }: { kind: ManualCliKind; registered: AgentInfo[]; found: AgentInfo[] | null; status: CliStatus | undefined; editable: boolean; onRegister: (agent: AgentInfo) => void; install: React.ReactNode }) {
  const on = useApp((s) => manualCliSeatOn(s.settings, kind))
  const m = t.agents.cli.manual
  const name = AGENT_LABEL[kind]
  const isRegistered = registered.some((a) => a.kind === kind)
  const isFound = isRegistered || (found ?? []).some((a) => a.kind === kind)
  const searching = found === null && !isRegistered
  const page = cliInstallPage(kind)
  let state: string
  if (searching) state = t.agents.cli.checking
  else if (!isFound) state = t.agents.cli.notInstalled
  else if (!isRegistered) state = isSeatOnlyAgentKind(kind) ? t.agents.cli.notRegisteredSeatOnly : t.agents.cli.notRegistered
  else if (!on) state = m.off
  else if (status?.loggedIn === false) state = t.agents.cli.notLoggedIn
  else state = m.on
  // 0.6.28：Gemini CLI は、Google の規約の注意を出す（0.6.30 から、Antigravity CLI は、この行に出さない）
  // 0.6.34：この行は、Gemini CLI と Kiro CLI だけ（Grok Build・Muse Code は、設定なしの席になった）
  const g = kind === 'gemini' ? t.agents.cli.google.gemini : t.agents.cli.kiro
  const turnOn = (): void => {
    // 押したら、いつも説明を出す（読んで「OK」を押したときだけ、オンにする）
    if (!window.confirm(m.confirm(name, g.warning))) return
    updateSettings(manualCliSeatPatch(kind, true))
  }
  return (
    <div className="key-row cli-seat-row">
      <span>
        <strong>{name}</strong> <span className="small">{state}</span>
        {g && <span className="small muted block">{g.about}</span>}
        <span className="small error-text block">{g.note}</span>
        <span className="small muted block">{t.settings.dataDestination(destinationText(CLI_VENDOR_ID[kind]) ?? t.agents.cli.destinationByModel)}</span>
      </span>
      {!isFound && !searching && editable && install}
      {!isFound && !searching && page && (
        <button type="button" onClick={() => openExternal(page)}>
          {t.agents.cli.install}
        </button>
      )}
      {editable && !isRegistered && <RegisterFoundButton kind={kind} found={found} onRegister={onRegister} />}
      {isRegistered && editable && !on && (
        <button type="button" className="danger" onClick={turnOn}>
          {m.seatOn}
        </button>
      )}
      {editable && on && (
        <button type="button" onClick={() => updateSettings(manualCliSeatPatch(kind, false))}>
          {m.seatOff}
        </button>
      )}
    </div>
  )
}

/** 見つからなかったエージェントの、公式の入れ方（このアプリは、入れない。コマンドを見せるだけ。ターミナルで、人が実行する） */
function InstallCommands({ present }: { present: AgentKind[] }) {
  const windows = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)
  const missing = (Object.keys(AGENT_INSTALL_COMMAND) as AgentKind[]).filter((kind) => !present.includes(kind))
  if (missing.length === 0) return null
  return (
    <div className="small muted">
      {missing.map((kind) => {
        const command = AGENT_INSTALL_COMMAND[kind]!
        return (
          <div key={kind}>
            {t.agents.installCommand(AGENT_LABEL[kind])} <code>{windows ? command.windows : command.unix}</code>
          </div>
        )
      })}
      <div>{t.agents.installCommandNote}</div>
    </div>
  )
}

/** 見つけた（登録した）エージェントの1行：名前・版・場所・費用を知らせるか・隔離できるか */
function AgentRow({ agent, children }: { agent: AgentInfo; children: React.ReactNode }) {
  return (
    <div className="agent-row">
      <div className="agent-row-head">
        <strong>{AGENT_LABEL[agent.kind] ?? agent.kind}</strong>
        <span className="small muted">{t.agents.version(agent.version)}</span>
        {children}
      </div>
      <div className="small muted agent-path">{agent.program}</div>
      {/* 0.6.33：席にだけ使う CLI（GitHub Copilot CLI・Kiro CLI）は、作業者にしないので、費用と囲いの行を出さない */}
      {!isSeatOnlyAgentKind(agent.kind) && <div className="small muted">{AGENT_REPORTS_COST[agent.kind] ? t.agents.costKnown : t.agents.costUnknown}</div>}
      {!isSeatOnlyAgentKind(agent.kind) && <div className={`small ${agent.isolated ? 'muted' : 'warning'}`}>{agent.isolated ? t.agents.isolated : t.agents.notIsolated}</div>}
      {(agent.kind === 'antigravity' || agent.kind === 'gemini') && <div className={agent.kind === 'antigravity' ? 'small muted' : 'small warning'}>{t.agents.keyAuthNote(agent.kind)}</div>}
      {t.agents.kindNote[agent.kind] && <div className="small warning">{t.agents.kindNote[agent.kind]}</div>}
    </div>
  )
}

/**
 * OpenCode・DeepSeek Harness・Grok Build に、このアプリに登録したキーを渡すか（既定は、渡さない）。
 * 渡すのは、そのモデルの会社のキーだけ（キーそのものは、画面には来ない。起動のときに Rust 側が渡す）
 */
function AppKeyChoices({ kinds }: { kinds: AgentKind[] }) {
  const [on, setOn] = useState<AgentKind[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    void agentTools().then((loaded) => setOn(loaded?.agentAppKeys ?? []))
  }, [])
  if (on === null || kinds.length === 0) return null
  return (
    <div className="google-key-choice">
      {kinds.map((kind) => (
        <label key={kind} className="check-row">
          <input
            type="checkbox"
            checked={on.includes(kind)}
            onChange={(e) => {
              setError('')
              setAgentAppKey(kind, e.target.checked).then(
                (view) => setOn(view?.agentAppKeys ?? []),
                (err) => setError(fmtError(String(err))),
              )
            }}
          />
          {t.agents.appKey.label(AGENT_LABEL[kind])}
        </label>
      ))}
      <p className="small muted">{t.agents.appKey.hint}</p>
      {error && <div className="error-text small">{error}</div>}
    </div>
  )
}

/**
 * 0.6.30：Antigravity CLI の作業者を、API キーで動かすか（最初はオフ＝契約のログインで動かす。0.6.29 は、ログインがオプトインだった）。
 * 決めるのは Rust 側の設定（エンジンや会話からは、指定できない）
 */
function AgyApiKeyChoice() {
  const [on, setOn] = useState<boolean | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    void agentTools().then((loaded) => setOn(loaded?.agyApiKey === true))
  }, [])
  if (on === null) return null
  return (
    <div className="google-key-choice">
      <label className="check-row">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            const next = e.target.checked
            setError('')
            setAgyApiKey(next).then(
              (view) => setOn(view?.agyApiKey === true),
              (err) => setError(fmtError(String(err))),
            )
          }}
        />
        {t.agents.agyApiKey.label}
      </label>
      <p className="small muted">{t.agents.agyApiKey.hint}</p>
      {error && <div className="error-text small">{error}</div>}
    </div>
  )
}

/** Google のエージェントに、このアプリに登録した Google のキーを使わせるか（キーそのものは、画面には来ない。起動のときに Rust 側が渡す） */
function GoogleKeyChoice() {
  const [on, setOn] = useState<boolean | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    void agentTools().then((loaded) => setOn(loaded?.googleAppKey === true))
  }, [])
  if (on === null) return null
  return (
    <div className="google-key-choice">
      <label className="check-row">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            const next = e.target.checked
            setError('')
            setGoogleAppKey(next).then(
              (view) => setOn(view?.googleAppKey === true),
              (err) => setError(fmtError(String(err))),
            )
          }}
        />
        {t.agents.googleKey.label}
      </label>
      <p className="small muted">{t.agents.googleKey.hint}</p>
      {error && <div className="error-text small">{error}</div>}
    </div>
  )
}

/** 0.5.5：マネージャー型・並列の実行中は、PC を眠らせない（既定はオン） */
function KeepAwakeSetting() {
  const keepAwake = useApp((s) => s.settings.keepAwake !== false)
  return (
    <>
      <label className="check-row small">
        <input type="checkbox" checked={keepAwake} onChange={(e) => updateSettings({ keepAwake: e.target.checked })} />
        {t.agents.keepAwake}
      </label>
      <p className="small muted">{t.agents.keepAwakeHint}</p>
    </>
  )
}

/** 0.6.13：マネージャー型・並列の実行が、最後まで合格したら、自動で取り込む（既定はオン。会話ごとにも変えられる） */
function AutoIntegrateSetting() {
  const on = useApp((s) => s.settings.autoIntegrate !== false)
  return (
    <>
      <label className="check-row small">
        <input type="checkbox" checked={on} onChange={(e) => updateSettings({ autoIntegrate: e.target.checked })} />
        {t.agents.autoIntegrate}
      </label>
      <p className="small muted">{t.agents.autoIntegrateHint}</p>
    </>
  )
}

/** 0.6.65：小さな計画は、承認を待たずに始める（既定はオフ） */
function AutoApproveSmallSetting() {
  const on = useApp((s) => s.settings.autoApproveSmall === true)
  return (
    <>
      <label className="check-row small">
        <input type="checkbox" checked={on} onChange={(e) => updateSettings({ autoApproveSmall: e.target.checked })} />
        {t.agents.autoApproveSmall}
      </label>
      <p className="small muted">{t.agents.autoApproveSmallHint(SMALL_PLAN_MAX_TASKS)}</p>
    </>
  )
}

/** node の場所：いま見つかっている場所を出し、見つからないときは、場所を指定できる */
function NodeLocation() {
  const [tools, setTools] = useState<ToolsView | null>(null)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    void agentTools().then((loaded) => {
      setTools(loaded)
      setText(loaded?.nodePath ?? '')
    })
  }, [])
  if (!tools) return null
  const apply = async (path: string | null): Promise<void> => {
    setError('')
    try {
      const next = await setNodePath(path)
      setTools(next)
      setText(next?.nodePath ?? '')
    } catch (err) {
      setError(String(err).includes('node_not_found') ? t.agents.node.invalid : fmtError(String(err)))
    }
  }
  return (
    <details className="node-location">
      <summary className="small">
        {t.agents.node.title}{t.common.colon}<span className="muted">{tools.nodeFound ? t.agents.node.found(tools.nodeFound) : t.agents.node.notFound}</span>
      </summary>
      <p className="small muted">{t.agents.node.hint}</p>
      <div className="key-row">
        <input value={text} spellCheck={false} placeholder={t.agents.node.placeholder} onChange={(e) => setText(e.target.value)} />
        <button type="button" disabled={!text.trim()} onClick={() => void apply(text.trim())}>
          {t.agents.node.set}
        </button>
        {tools.nodePath && (
          <button type="button" onClick={() => void apply(null)}>
            {t.agents.node.clear}
          </button>
        )}
      </div>
      {error && <div className="error-text small">{error}</div>}
    </details>
  )
}

/** WSL に入っている Linux の状態を、1行で（足りないものがあれば、その名前を並べる） */
function wslLine(s: WslStatus): string {
  if (s.ready) return t.agents.wsl.ready(s.name, s.claude ?? '')
  const parts = t.agents.wsl.parts
  const missing = s.version !== 2 ? [parts.wsl2] : [!s.claude && parts.claude, !s.git && parts.git, !s.bwrap && parts.bwrap, !s.socat && parts.socat].filter((p): p is string => !!p)
  return t.agents.wsl.notReady(s.name, missing.join(t.common.comma))
}

/** Windows で、Claude Code を WSL の中（Linux の囲いの中）で動かすかを選ぶ。WSL が無い環境（Mac など）では、何も出さない */
function WslChoice({ value, onChange }: { value: string | null | undefined; onChange: (name: string | null) => void }) {
  const [list, setList] = useState<WslStatus[] | null>(null)
  useEffect(() => {
    void wslStatus().then(setList, () => setList([]))
  }, [])
  if (list === null) return <p className="small muted">{t.agents.wsl.loading}</p>
  // 入っていなくても、前に選んだ名前が残っていれば、外せるように出す
  if (list.length === 0 && !value) return null
  const chosen = list.find((s) => s.name === value)
  return (
    <div className="wsl-box">
      <strong>{t.agents.wsl.title}</strong>
      <p className="small muted">{t.agents.wsl.hint}</p>
      <label className="check-row">
        <input type="radio" name="wsl" checked={!value} onChange={() => onChange(null)} />
        {t.agents.wsl.none}
      </label>
      {list.map((s) => (
        <label key={s.name} className="check-row">
          <input type="radio" name="wsl" checked={value === s.name} disabled={!s.ready && value !== s.name} onChange={() => onChange(s.name)} />
          {wslLine(s)}
        </label>
      ))}
      {list.length === 0 && <p className="small warning">{t.agents.wsl.missing}</p>}
      {list.some((s) => !s.ready) && <p className="small muted">{t.agents.wsl.install}</p>}
      {value && chosen && !chosen.ready && <p className="small warning">{wslLine(chosen)}</p>}
      <p className="small muted">{t.agents.wsl.note}</p>
    </div>
  )
}

// ---- 作業場所ごとの決まり（使ってよいコマンド・ネットワーク・隔離できないエージェントへの同意） ----

/** 作業場所の行に出すボタン。git のリポジトリを選んでいて、エージェントを使える環境のときだけ出す */
export function WorkspaceRulesButton({ conv }: { conv: Conversation }) {
  const [open, setOpen] = useState(false)
  if (!canManageAgents() || !conv.workspace?.git) return null
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {t.agents.editCommands}
      </button>
      {open && <WorkspaceRulesDialog conv={conv} onClose={() => setOpen(false)} />}
    </>
  )
}

function WorkspaceRulesDialog({ conv, onClose }: { conv: Conversation; onClose: () => void }) {
  const agents = useApp((s) => s.models.agent?.list ?? [])
  const [rules, setRules] = useState<WorkspaceCommands | null>(null)
  const [allowedText, setAllowedText] = useState('')
  const [copyText, setCopyText] = useState('')
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => {
    workspaceCommands(conv.id).then(
      (loaded) => {
        setRules(loaded)
        setAllowedText(loaded.allowed.join('\n'))
        setCopyText((loaded.copy ?? []).join('\n'))
      },
      (err) => setNote({ ok: false, text: fmtError(String(err)) }),
    )
  }, [conv.id])
  // 隔離できないエージェント（登録してあるもの）だけ、同意を取る
  const usesClaude = agents.some((a) => a.id === 'claude')
  // 同意はツールの種類ごと。モデル違いの行（claude:sonnet など）は、同じ種類の同意を使うので、出さない（0.6.17：出していて、保存が断られていた）
  const unisolated = agents.filter((a) => a.agentIsolated === false && !a.id.includes(':') && !(a.id === 'claude' && rules?.wsl))
  const consent = rules?.consent ?? []
  const toggleConsent = (kind: AgentKind, on: boolean): void =>
    setRules((r) => (r ? { ...r, consent: on ? [...new Set([...(r.consent ?? []), kind])] : (r.consent ?? []).filter((k) => k !== kind) } : r))

  const save = async (): Promise<void> => {
    if (!rules) return
    try {
      const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean)
      const saved = await saveWorkspaceCommands(conv.id, { ...rules, allowed: lines(allowedText), copy: lines(copyText) })
      setRules(saved)
      setAllowedText(saved.allowed.join('\n'))
      setCopyText((saved.copy ?? []).join('\n'))
      setNote({ ok: true, text: t.agents.saved })
    } catch (err) {
      setNote({ ok: false, text: String(err).includes('agent_bad_command') ? t.agents.invalid : fmtError(String(err)) })
    }
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={t.agents.commandsTitle} onClick={(e) => e.stopPropagation()}>
        <h2>{t.agents.commandsTitle}</h2>
        <p className="small muted workspace-path">{conv.workspace?.path}</p>
        <p className="small muted">{canEditAgents() ? t.agents.commandsHint : t.connections.remote.agents}</p>
        {!rules ? (
          <p className="small muted">{note ? note.text : t.common.loading}</p>
        ) : (
          <>
            <label className="stack">
              <span className="small">{t.agents.setup}</span>
              <input value={rules.setup ?? ''} spellCheck={false} onChange={(e) => setRules({ ...rules, setup: e.target.value })} />
            </label>
            <label className="stack">
              <span className="small">{t.agents.copy}</span>
              <textarea rows={2} spellCheck={false} value={copyText} onChange={(e) => setCopyText(e.target.value)} />
            </label>
            <p className="small muted">{t.agents.copyNote}</p>
            <label className="stack">
              <span className="small">{t.agents.cleanup}</span>
              <input value={rules.cleanup ?? ''} spellCheck={false} onChange={(e) => setRules({ ...rules, cleanup: e.target.value })} />
            </label>
            <p className="small muted">{t.agents.envNote}</p>
            <SharedConfigBox conv={conv} onApproved={(hash) => setRules((r) => (r ? { ...r, sharedOk: hash } : r))} />
            <label className="stack">
              <span className="small">{t.agents.test}</span>
              <input value={rules.test ?? ''} spellCheck={false} onChange={(e) => setRules({ ...rules, test: e.target.value })} />
            </label>
            <label className="stack">
              <span className="small">{t.agents.allowed}</span>
              <textarea rows={4} spellCheck={false} value={allowedText} onChange={(e) => setAllowedText(e.target.value)} />
            </label>
            <p className="small muted">{t.agents.allowedNote}</p>
            <label className="stack">
              <span className="small">{t.agents.network}</span>
              <select value={netPolicyOf(rules)} onChange={(e) => setRules({ ...rules, netPolicy: e.target.value as NetPolicy, network: e.target.value === 'always' })}>
                {(['plan', 'always', 'never'] as const).map((p) => (
                  <option key={p} value={p}>
                    {t.agents.netPolicy[p]}
                  </option>
                ))}
              </select>
            </label>
            <p className="small muted">{t.agents.networkHint}</p>
            <label className="check-row">
              <input type="checkbox" checked={rules.projectConfig !== false} onChange={(e) => setRules({ ...rules, projectConfig: e.target.checked ? null : false })} />
              {t.agents.projectConfig}
            </label>
            <p className="small muted">{t.agents.projectConfigHint}</p>
            {usesClaude && <WslChoice value={rules.wsl} onChange={(wsl) => setRules({ ...rules, wsl })} />}
            <WorkspaceSecrets conv={conv} names={rules.secrets ?? []} onChange={(secrets) => setRules({ ...rules, secrets })} />
            {unisolated.length > 0 && (
              <div className="consent-box">
                <strong>⚠ {t.agents.consentTitle}</strong>
                <p className="small">{t.agents.notIsolated}</p>
                {unisolated.map((a) => (
                  <div key={a.id}>
                    <label className="check-row">
                      <input type="checkbox" checked={consent.includes(a.id as AgentKind)} onChange={(e) => toggleConsent(a.id as AgentKind, e.target.checked)} />
                      {t.agents.consent(a.name)}
                    </label>
                    {t.agents.consentLimits[a.id] && <p className="small consent-limits">{t.agents.consentLimits[a.id]}</p>}
                  </div>
                ))}
                <p className="small muted">{t.agents.consentHint}</p>
              </div>
            )}
            {note && <div className={`small ${note.ok ? 'muted' : 'error-text'}`}>{note.text}</div>}
          </>
        )}
        <div className="dialog-actions">
          <button onClick={onClose}>{t.common.close}</button>
          {canEditAgents() && (
            <button className="primary" disabled={!rules} onClick={() => void save()}>
              {t.agents.save}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/** 0.6.17：共有の設定（.multiaichat/workspace.json）。中身を見せて、確かめて「使う」を押したものだけを使う。ここから書くこともできる */
function SharedConfigBox({ conv, onApproved }: { conv: Conversation; onApproved: (hash: string) => void }) {
  const [view, setView] = useState<SharedView | null>(null)
  const [setup, setSetup] = useState('')
  const [copy, setCopy] = useState('')
  const [cleanup, setCleanup] = useState('')
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const fill = (v: SharedView | null): void => {
    setView(v)
    setSetup(v?.config?.setup ?? '')
    setCopy((v?.config?.copy ?? []).join('\n'))
    setCleanup(v?.config?.cleanup ?? '')
  }
  useEffect(() => {
    workspaceShared(conv.id).then(fill, (err) => setNote({ ok: false, text: fmtError(String(err)) }))
  }, [conv.id])
  if (!view) return note ? <p className="small error-text">{note.text}</p> : null
  const editable = canEditAgents()
  const approve = async (): Promise<void> => {
    if (!view.hash) return
    try {
      const next = await approveWorkspaceShared(conv.id, view.hash)
      fill(next)
      if (next?.hash) onApproved(next.hash)
      setNote({ ok: true, text: t.agents.shared.approved })
    } catch (err) {
      setNote({ ok: false, text: fmtError(String(err)) })
    }
  }
  const save = async (): Promise<void> => {
    try {
      const next = await saveWorkspaceShared(conv.id, { setup: setup.trim() || null, copy: copy.split('\n').map((l) => l.trim()).filter(Boolean), cleanup: cleanup.trim() || null })
      fill(next)
      if (next?.hash) onApproved(next.hash)
      setNote({ ok: true, text: t.agents.shared.saved })
    } catch (err) {
      setNote({ ok: false, text: String(err).includes('agent_bad_command') ? t.agents.invalid : fmtError(String(err)) })
    }
  }
  const status = view.error ? t.agents.shared.error(fmtError(view.error)) : !view.exists ? t.agents.shared.none : view.approved ? t.agents.shared.approved : t.agents.shared.unapproved
  return (
    <div className="shared-config">
      <strong className="small">{t.agents.shared.title}</strong>
      <p className="small muted">{t.agents.shared.hint}</p>
      <p className={`small ${view.exists && !view.approved && !view.error ? 'warn-text' : 'muted'}`}>{status}</p>
      {view.exists && view.config && (
        <pre className="small shared-config-content">
          {`setup: ${view.config.setup ?? t.agents.shared.empty}\ncopy: ${(view.config.copy ?? []).join(', ') || t.agents.shared.empty}\ncleanup: ${view.config.cleanup ?? t.agents.shared.empty}`}
        </pre>
      )}
      {editable && view.exists && view.hash && !view.approved && (
        <button onClick={() => void approve()}>{t.agents.shared.approve}</button>
      )}
      {editable && (
        <details className="shared-config-edit">
          <summary className="small">{t.agents.shared.save}</summary>
          <label className="stack">
            <span className="small">{t.agents.setup}</span>
            <input value={setup} spellCheck={false} onChange={(e) => setSetup(e.target.value)} />
          </label>
          <label className="stack">
            <span className="small">{t.agents.copy}</span>
            <textarea rows={2} spellCheck={false} value={copy} onChange={(e) => setCopy(e.target.value)} />
          </label>
          <label className="stack">
            <span className="small">{t.agents.cleanup}</span>
            <input value={cleanup} spellCheck={false} onChange={(e) => setCleanup(e.target.value)} />
          </label>
          <button onClick={() => void save()}>{t.agents.shared.save}</button>
        </details>
      )}
      {note && note.text !== status && <div className={`small ${note.ok ? 'muted' : 'error-text'}`}>{note.text}</div>}
    </div>
  )
}

/** 0.6.17：その作業用のコピーで、ターミナルを開く（作業用のコピーがあるあいだだけ。その作業のポートの環境変数も入る） */
function TaskTerminal({ conv, run, state }: { conv: Conversation; run: RunRecord; state: TaskState }) {
  const gone = run.integration && ['merged', 'kept', 'discarded', 'reverted'].includes(run.integration.status)
  if (!state.agent?.branch || gone) return null
  return (
    <div>
      <TerminalButton conv={conv} runId={run.id} taskId={state.agent.key} />
    </div>
  )
}

/** 0.6.17：作業ごとの巻き戻し。その作業の控え（作業者が動く前・終わったあと）を選んで、その作業のファイルだけを戻す */
function TaskRewind({ conv, run, state }: { conv: Conversation; run: RunRecord; state: TaskState }) {
  const agent = state.agent
  // 作業用のコピーがあるあいだだけ（取り込んだ・残した・捨てたあとは、取り込みの「取り消す」を使う）
  const gone = run.integration && ['merged', 'kept', 'discarded', 'reverted'].includes(run.integration.status)
  if (!agent || gone || state.status === 'working' || !canEditAgents()) return null
  const list = [...(agent.checkpoints ?? [])].filter((c) => c.label !== 'before-rewind').reverse().slice(0, 12)
  const rw = agent.rewound
  const time = (at: number): string => new Date(at).toLocaleString()
  return (
    <details className="task-rewind">
      <summary className="muted">{t.rewind.task.title}</summary>
      {rw && !rw.error && (
        <div>
          {t.rewind.task.done(time(list.find((c) => c.seq === rw.to)?.at ?? rw.at))}{' '}
          <button type="button" className="link small" onClick={() => undoTaskRewind(conv.id, run.id, state.taskId)}>
            {t.rewind.task.undo}
          </button>
        </div>
      )}
      {rw?.error && <div className="error-text">{t.rewind.errors[rw.error] ?? t.rewind.task.failed(rw.error)}</div>}
      {list.length === 0 ? (
        <div className="muted">{t.rewind.task.none}</div>
      ) : (
        <ul className="task-rewind-list">
          {list.map((c) => (
            <li key={c.seq}>
              <span className="muted">
                {time(c.at)}・{t.rewind.task.label[c.label] ?? c.label}
              </span>{' '}
              <button type="button" className="link small" onClick={() => rewindTaskTo(conv.id, run.id, state.taskId, c.seq)}>
                {t.rewind.task.restore}
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}

/** 0.6.17：作業のカードに出す、準備の台本の結果・写したファイル・その作業のポート */
function PrepLines({ agent }: { agent: TaskAgentInfo }) {
  const { setup, copy, ports } = agent
  if (!setup && !copy && !ports) return null
  return (
    <>
      {setup && (
        <div className={setup.passed ? '' : 'error-text'}>
          <span className="muted">{t.agents.prep.setupTitle}{t.common.colon}</span>
          {(setup.passed ? t.agents.testPassed : setup.timedOut ? t.agents.testTimedOut : t.agents.testFailed)(setup.command)}
          {setup.output && (
            <details>
              <summary className="small muted">{t.agents.prep.output}</summary>
              <div className="pre small">{setup.output.slice(-3000)}</div>
            </details>
          )}
        </div>
      )}
      {copy && (
        <div>
          <span className="muted">{t.agents.prep.copyTitle}{t.common.colon}</span>
          {t.agents.prep.copied(copy.copiedCount)}
          {copy.skipped > 0 && ` ${t.agents.prep.skipped(copy.skipped)}`}
          {copy.truncated && ` ${t.agents.prep.truncated}`}
          {copy.copied.length > 0 && (
            <details>
              <summary className="small muted">{t.agents.prep.copiedList}</summary>
              <div className="pre small">{copy.copied.join('\n')}</div>
            </details>
          )}
          {copy.secretCount > 0 && (
            <div className="warn-text small">
              {t.agents.prep.secret(copy.secretCount, copy.secret.slice(0, 5).join(t.common.comma))}
            </div>
          )}
        </div>
      )}
      {ports && (
        <div className="muted">
          {t.agents.prep.ports(ports.base, ports.base + ports.count - 1)}
        </div>
      )}
    </>
  )
}

// ---- 席：エージェントの席の説明 ----

/** エージェントの席に出す説明：費用を知らせるか、隔離できるか（できなければ、同意が要る） */
/** 0.6.2（A）：席の札の「隔離なし」：OS の囲いの外で動くエージェントで、この作業場所でまだ同意していない（WSL の中で動かすときは除く） */
export function agentUnisolated(conv: Conversation, seat: Seat, isolated: boolean | undefined): boolean {
  const kind = agentKindOf(seat)
  if (!kind || isolated !== false) return false
  if (runsInWsl(conv, kind) && conv.workspace?.wsl) return false
  return !conv.workspace?.consent?.includes(kind)
}

export function AgentSeatNote({ conv, seat }: { conv: Conversation; seat: Seat }) {
  const info = useApp((s) => s.models.agent?.list.find((m) => m.id === seat.modelId))
  const kind = agentKindOf(seat)
  if (!kind) return null
  const consented = conv.workspace?.consent?.includes(kind)
  const wsl = runsInWsl(conv, kind) ? conv.workspace?.wsl : undefined
  return (
    <div className="seat-notes small">
      <div className="seat-note">{AGENT_REPORTS_COST[kind] ? t.agents.costKnown : t.agents.costUnknown}</div>
      {wsl ? (
        <div className="seat-note">{t.agents.wsl.inUse(wsl)}</div>
      ) : info?.agentIsolated === false ? (
        <div className={`seat-note ${consented ? '' : 'warn'}`}>{t.agents.notIsolated}</div>
      ) : (
        info && <div className="seat-note">{t.agents.isolated}</div>
      )}
      {(AGENT_NEEDS_KEY_AUTH[kind] || kind === 'antigravity') && <div className={kind === 'antigravity' ? 'seat-note' : 'seat-note warn'}>{t.agents.keyAuthNote(kind)}</div>}
    </div>
  )
}

/** 計画の承認の前に出す注意：費用を知らせないエージェントが担当するタスクがある */
export function UnknownCostNote({ tasks, seats }: { tasks: PlanTask[]; seats: Seat[] }) {
  const names = [...new Set(tasks.map((task) => seats.find((s) => s.id === task.seatId)).filter((s): s is Seat => !!s && isAgentSeat(s) && !AGENT_REPORTS_COST[agentKindOf(s) ?? 'codex']).map((s) => s.name))]
  if (names.length === 0) return null
  return <p className="warning small">⚠ {t.agents.unknownCostNote(names.map((n) => `${t.common.quote(n)}`).join(t.common.comma))}</p>
}

// ---- 作業ボード：進み具合・結果・差分とログ ----

/** 作業ボードのカードに出す、エージェントの進み具合と結果 */
export function AgentTaskPanel({ conv, run, task, state }: { conv: Conversation; run: RunRecord; task: PlanTask; state: TaskState }) {
  const [view, setView] = useState<'diff' | 'log' | null>(null)
  const agent = state.agent
  if (!agent) return null
  const working = state.status === 'working' || state.status === 'rejected'
  return (
    <div className="agent-panel small">
      {working && (state.activity || (state.touched?.length ?? 0) > 0) && (
        <div className="agent-activity" role="status">
          {state.activity && (
            <div>
              <span className="muted">{t.agents.activity}{t.common.colon}</span>
              {state.activity}
            </div>
          )}
          {state.touched && state.touched.length > 0 && (
            <details>
              <summary className="muted">{t.agents.touched(state.touched.length)}</summary>
              <div className="pre">{state.touched.join('\n')}</div>
            </details>
          )}
        </div>
      )}
      {agent.branch && (
        <>
          <div>
            <span className="tag">{agent.branch}</span> {t.agents.stat(agent.files.length, agent.additions, agent.deletions)}
          </div>
          <PrepLines agent={agent} />
          <TaskRewind conv={conv} run={run} state={state} />
          <TaskTerminal conv={conv} run={run} state={state} />
          <div className={agent.test && !agent.test.passed ? 'error-text' : ''}>
            <span className="muted">{t.agents.testTitle}{t.common.colon}</span>
            {agent.test ? (agent.test.passed ? t.agents.testPassed : agent.test.timedOut ? t.agents.testTimedOut : t.agents.testFailed)(agent.test.command) : t.agents.testNone}
          </div>
          {/* どこが見直したか（見直している途中も出す）。別の会社を選べなかった作業は、レビューなし */}
          {agent.reviewerName && !agent.findings && <div className="muted">{t.agents.reviewedBy(agent.reviewerName)}</div>}
          {agent.findings && (
            <div>
              <span className="muted">{t.agents.findings(agent.reviewerName ?? t.agents.reviewer)}{t.common.colon}</span>
              {agent.findings.length === 0 ? t.agents.noFindings : `${agent.findings.length}`}
            </div>
          )}
          {agent.reviewSkipped && <div className="muted">{t.agents.reviewSkipped}</div>}
        </>
      )}
      <CommentSummary run={run} task={task} state={state} />
      <ConfigChanged files={changedAgentConfig([state])} />
      <OpenInApps conv={conv} run={run} state={state} />
      <div className="plan-actions">
        {agent.branch && (
          <button type="button" onClick={() => setView('diff')}>
            {t.agents.showDiff}
          </button>
        )}
        <button type="button" onClick={() => setView('log')}>
          {t.agents.showLog}
        </button>
      </div>
      {view && <AgentViewDialog conv={conv} run={run} task={task} state={state} what={view} onClose={() => setView(null)} />}
    </div>
  )
}

/** 0.6.0（C）：差分の行のコメント（取り込む前の、終わった作業だけ、付けられる） */
function diffComments(conv: Conversation, run: RunRecord, task: PlanTask, state: TaskState): DiffComments {
  const editable = canSendBack(run, state)
  const doneCriteria = run.plan?.tasks.find((x) => x.id === task.id)?.doneCriteria
  return {
    list: state.comments ?? [],
    statusOf: (c) => commentStatus(c, doneCriteria, state),
    ...(editable
      ? {
          onAdd: (add: Parameters<NonNullable<DiffComments['onAdd']>>[0]) => addDiffComment(conv.id, run.id, state.taskId, add),
          onRemove: (id: string) => removeDiffComment(conv.id, run.id, state.taskId, id),
        }
      : {}),
  }
}

/** 0.6.0（C）：下書きのコメントがあれば、「コメントを付けて差し戻す」 */
function CommentSendBack({ conv, run, state }: { conv: Conversation; run: RunRecord; state: TaskState }) {
  const drafts = (state.comments ?? []).filter((c) => c.sent === undefined).length
  if (drafts === 0 || !canSendBack(run, state)) return null
  return (
    <div className="plan-actions">
      <button type="button" className="primary" onClick={() => sendBackComments(conv.id, run.id, state.taskId)}>
        {t.agents.comments.sendBack(drafts)}
      </button>
      {/* 0.6.6（ISSUES 286）：前に押したとき、始められなかった理由 */}
      {state.sendBackBlocked && (
        <span className="warning small" role="status">
          {t.agents.comments.blocked[state.sendBackBlocked.reason]}
        </span>
      )}
    </div>
  )
}

/** 0.6.0（C）：コメントの様子のまとめ（作業のカードに出す） */
function CommentSummary({ run, task, state }: { run: RunRecord; task: PlanTask; state: TaskState }) {
  const list = state.comments ?? []
  if (list.length === 0) return null
  const doneCriteria = run.plan?.tasks.find((x) => x.id === task.id)?.doneCriteria
  const count = (s: string): number => list.filter((c) => commentStatus(c, doneCriteria, state) === s).length
  return (
    <div>
      <span className="muted">💬 {t.agents.comments.title}{t.common.colon}</span>
      {t.agents.comments.summary(count('fixed'), count('still'), count('fixing'), count('draft'))}
    </div>
  )
}

/** 0.6.0（E）：作業用のコピーを、公式のアプリで開く・戻ったら読み直す（PC の画面だけ。取り込む前の、終わった作業だけ） */
function OpenInApps({ conv, run, state }: { conv: Conversation; run: RunRecord; state: TaskState }) {
  const [note, setNote] = useState<string | null>(null)
  if (!state.agent?.branch || !canOpenIn() || !canSendBack(run, state)) return null
  const open = (app: 'vscode' | 'claude'): void => {
    setNote(null)
    openWorktreeIn(run.id, state.agent!.key, app).catch((e: unknown) => setNote(String(e).includes('app_not_found') ? t.agents.openIn.notFound : t.agents.openIn.failed))
  }
  return (
    <div className="open-in">
      <div className="plan-actions">
        <button type="button" onClick={() => open('vscode')}>
          {t.agents.openIn.vscode}
        </button>
        <button type="button" onClick={() => open('claude')}>
          {t.agents.openIn.claude}
        </button>
        <button type="button" onClick={() => rereadTask(conv.id, run.id, state.taskId)}>
          {t.agents.openIn.reread}
        </button>
      </div>
      <div className="muted">{t.agents.openIn.hint}</div>
      {(state.agent.humanEdits ?? 0) > 0 && <div>✎ {t.agents.openIn.edited(state.agent.humanEdits!)}</div>}
      {note && <div className="error-text">{note}</div>}
    </div>
  )
}

/** 差分の画面（テストの結果・エージェントの要約・レビューの指摘つき）と、ログの画面。中身は、開いたときにコアに頼んで読む */
function AgentViewDialog({ conv, run, task, state, what, onClose }: { conv: Conversation; run: RunRecord; task: PlanTask; state: TaskState; what: 'diff' | 'log'; onClose: () => void }) {
  const text = useApp((s) => s.agentViews[agentViewKey(run.id, task.id, what)])
  useEffect(() => {
    requestAgentView(conv.id, run.id, task.id, what)
  }, [conv.id, run.id, task.id, what, state.attempts, state.status])
  const agent = state.agent
  const title = what === 'diff' ? t.agents.diffTitle(task.id) : t.agents.logTitle(task.id)
  // 0.6.24：横に並べているときは、会話の右の欄に出す（重ねて出さない）
  const split = useSplitView()
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useEffect(() => setSlot(split ? document.getElementById(SIDE_SLOT_ID) : null), [split])
  const body = (
    <>
        <h2>{title}</h2>
        {what === 'diff' && agent && <ConfigChanged files={changedAgentConfig([state])} />}
        {what === 'diff' && agent && <LargeFilesNote files={agent.large} />}
        {what === 'diff' && agent && (
          <div className="agent-result">
            <h3>{t.agents.testTitle}</h3>
            {agent.test ? (
              <>
                <div className={agent.test.passed ? '' : 'error-text'}>
                  {(agent.test.passed ? t.agents.testPassed : agent.test.timedOut ? t.agents.testTimedOut : t.agents.testFailed)(agent.test.command)}
                </div>
                {agent.test.output && (
                  <details>
                    <summary className="small muted">{t.agents.testOutput}</summary>
                    <div className="pre small">{agent.test.output}</div>
                  </details>
                )}
              </>
            ) : (
              <div className="small muted">{t.agents.testNone}</div>
            )}
            <h3>{t.agents.summary}</h3>
            <div className="pre small">{agent.summary || t.agents.empty}</div>
            {agent.findings && (
              <>
                <h3>{t.agents.findings(agent.reviewerName ?? t.agents.reviewer)}</h3>
                {agent.findings.length === 0 ? (
                  <div className="small muted">{t.agents.noFindings}</div>
                ) : (
                  <ul className="findings">
                    {agent.findings.map((f, i) => (
                      <li key={i}>{f}</li>
                    ))}
                  </ul>
                )}
                {agent.reviewSummary && <div className="small">{agent.reviewSummary}</div>}
              </>
            )}
            <h3>{t.agents.showDiff}</h3>
          </div>
        )}
        {text === undefined ? (
          <p className="small muted">{t.agents.loading}</p>
        ) : what === 'diff' ? (
          <>
            <ErrorBoundary section="diff" convId={conv.id}>
              <DiffView diff={text} images={state.images} comments={diffComments(conv, run, task, state)} />
            </ErrorBoundary>
            <CommentSendBack conv={conv} run={run} state={state} />
          </>
        ) : (
          <div className="pre small agent-log">{text || t.agents.empty}</div>
        )}
        <p className="small muted">{t.agents.logNote}</p>
        <div className="dialog-actions">
          <button onClick={onClose}>{t.common.close}</button>
        </div>
    </>
  )
  if (slot) {
    return createPortal(
      <section className="side-view" aria-label={title}>
        {body}
      </section>,
      slot,
    )
  }
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog wide" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        {body}
      </div>
    </div>
  )
}

// ---- 中断からの復帰 ----

/** 中断した実行の、作業ボードの上に出す知らせと、「続きを実行する」「残りを取り消す」 */
export function InterruptedBanner({ conv, run }: { conv: Conversation; run: RunRecord }) {
  if (run.status !== 'interrupted' || !run.board) return null
  const choosing = run.board.some((s) => s.status === 'interrupted')
  return (
    <div className="unverified-banner" role="alert">
      <span>⚠ {choosing ? t.board.interruptedBanner : t.board.interruptedNothing}</span>
      <button className="primary" disabled={hasPendingRecovery(run.board)} onClick={() => resumeRun(conv.id)}>
        {t.board.resume}
      </button>
      <button onClick={() => cancelPlan(conv.id)}>{t.board.cancelRun}</button>
    </div>
  )
}

/** 中断した作業の、カードの中の選択：続きから／ブランチのまま残す／捨てる */
export function RecoveryBox({ conv, run, task, state }: { conv: Conversation; run: RunRecord; task: PlanTask; state: TaskState }) {
  if (state.recovery && state.status !== 'interrupted') return <div className="small muted">{t.board.recovery.chosen[state.recovery]}</div>
  if (state.status !== 'interrupted' || run.status !== 'interrupted') return null
  const discard = (): void => {
    if (window.confirm(t.board.recovery.confirmDiscard(task.id))) recoverTask(conv.id, task.id, 'discard')
  }
  return (
    <div className="unverified-box">
      <strong>⚠ {t.board.recovery.note}</strong>
      {state.recovery === 'continue' && <div className="small">{t.board.recovery.chosen.continue}</div>}
      <div className="plan-actions">
        <button className={state.recovery === 'continue' ? '' : 'primary'} title={t.board.recovery.continueHint} onClick={() => recoverTask(conv.id, task.id, 'continue')}>
          {t.board.recovery.continue}
        </button>
        <button onClick={() => recoverTask(conv.id, task.id, 'keep')}>{t.board.recovery.keep}</button>
        <button onClick={discard}>{t.board.recovery.discard}</button>
      </div>
      <div className="small muted">{t.board.recovery.continueHint}</div>
    </div>
  )
}

/** 起動したときの知らせ：前回、途中で止まった実行がある会話 */
export function InterruptedNotice() {
  const conversations = useApp((s) => s.conversations)
  const currentId = useApp((s) => s.currentId)
  const stuck = interruptedConversations(conversations)
  if (stuck.length === 0) return null
  const other = stuck.find((c) => c.id !== currentId)
  return (
    <div className="news-banner warn" role="alert">
      <span>⚠ {t.agents.interruptedNotice(stuck.map((c) => `${t.common.quote(c.title)}`).join(t.common.comma))}</span>
      {other && <button onClick={() => selectConversation(other.id)}>{t.agents.open}</button>}
    </div>
  )
}

/** 0.6.13：自動の取り込みの知らせ：取り込んだ（取り消せる）・自動では取り込まなかった（理由）。開く・閉じるで消える */
export function AutoIntegrateNotice() {
  const conversations = useApp((s) => s.conversations)
  const currentId = useApp((s) => s.currentId)
  const items = autoNotices(conversations)
  if (items.length === 0) return null
  return (
    <>
      {items.map(({ conv, run }) => {
        const merged = run.integration?.status === 'merged'
        const undo = (): void => {
          if (window.confirm(t.agents.integration.confirmUndo)) undoAutoIntegration(conv.id, run.id)
        }
        return (
          <div key={run.id} className={`news-banner${merged ? '' : ' warn'}`} role="status">
            <span>
              {merged ? '✓' : '⚠'} {merged ? t.agents.integration.noticeMerged(conv.title) : t.agents.integration.noticeStopped(conv.title, autoStopText(run.integration?.autoStop ?? []))}
            </span>
            {conv.id !== currentId && <button onClick={() => selectConversation(conv.id)}>{t.agents.open}</button>}
            {merged && run.integration?.auto && <button onClick={undo}>{t.agents.integration.undo}</button>}
            <button onClick={() => closeAutoNotice(conv.id, run.id)}>{t.agents.integration.noticeClose}</button>
          </div>
        )
      })}
    </>
  )
}

/** 0.6.14：止めずに知らせたこと（上限を無制限にした実行で、同じ条件の不合格が続いた・費用が大きく増えた）。止める・閉じる */
export function WatchNotice() {
  const conversations = useApp((s) => s.conversations)
  const currentId = useApp((s) => s.currentId)
  const items = watchNotices(conversations)
  if (items.length === 0) return null
  return (
    <>
      {items.map(({ conv, run, watch }) => (
        <div key={`${run.id}-${watch.at}`} className="news-banner warn" role="alert">
          <span>
            ⚠ {watch.kind === 'cost' ? t.limits.watchCost(conv.title, `$${watch.usd ?? 0}`) : t.limits.watchRepeat(conv.title, watch.taskId ?? '', watch.count ?? 0)}
          </span>
          {conv.id !== currentId && <button onClick={() => selectConversation(conv.id)}>{t.limits.watchOpen}</button>}
          <button onClick={() => stop(conv.id)}>{t.limits.watchStop}</button>
          <button onClick={() => closeWatch(conv.id, run.id)}>{t.limits.watchClose}</button>
        </div>
      ))}
    </>
  )
}

/** 0.6.13：自動で取り込まなかった理由を、1行の文にする（作業と、ファイルを添える） */
export function autoStopText(stops: AutoStop[]): string {
  const i = t.agents.integration
  return stops
    .map((s) => `${i.autoStop[s.code]}${s.tasks?.length ? i.autoStopTasks(s.tasks.join(t.common.comma)) : ''}${s.files?.length ? i.autoStopFiles(s.files.slice(0, 5).join(t.common.comma)) : ''}`)
    .join(t.common.slash)
}

/** 0.6.13：その会話で、合格したら自動で取り込むか（会話の設定。設定と同じなら、設定のとおり） */
export function AutoIntegrateToggle({ conv }: { conv: Conversation }) {
  const on = useApp((s) => autoIntegrateOn(conv, s.settings))
  return (
    <label className="check-row small">
      <input type="checkbox" checked={on} onChange={(e) => useAutoIntegrateIn(conv.id, e.target.checked)} />
      {t.agents.integration.autoUse}
    </label>
  )
}

/** 0.6.13：自動で取り込んだものを、取り消す（取り込みの分だけを戻すコミットを足す） */
function UndoAutoIntegration({ conv, run }: { conv: Conversation; run: RunRecord }) {
  const problem = run.integration?.undoProblem
  const undo = (): void => {
    if (window.confirm(t.agents.integration.confirmUndo)) undoAutoIntegration(conv.id, run.id)
  }
  return (
    <>
      {problem && (
        <p className="warning small" role="alert">
          {problem.reason === 'dirty'
            ? t.agents.integration.undoDirty(problem.files.join(t.common.comma))
            : problem.reason === 'conflict'
              ? t.agents.integration.undoConflict(problem.files.join(t.common.comma))
              : problem.reason === 'missing'
                ? t.agents.integration.undoMissing
                : t.agents.integration.error(fmtError(problem.detail))}
        </p>
      )}
      <div className="plan-actions small">
        <button onClick={undo} title={t.agents.integration.undoHint}>
          {t.agents.integration.undo}
        </button>
      </div>
      <p className="small muted">{t.agents.integration.undoHint}</p>
    </>
  )
}

// ---- 成果の扱い：取り込む・ブランチのまま残す・捨てる ----

/** 0.6.0：作業者が、設定のファイル（.claude・AGENTS.md・.mcp.json など）を書き換えた。取り込む前に、中身を確かめてほしい */
function ConfigChanged({ files }: { files: string[] }) {
  if (files.length === 0) return null
  return (
    <div className="warning config-changed" role="alert">
      <strong>⚠ {t.agents.configChanged.title}</strong>
      <div className="small">{t.agents.configChanged.body(files.slice(0, 10).join(t.common.comma))}</div>
    </div>
  )
}

export function IntegrationPanel({ conv, run }: { conv: Conversation; run: RunRecord }) {
  const integration = run.integration
  if (!integration) return null
  // 仕上げで合わせ終えていれば、合わせた結果を1回で取り込む
  const whole = run.finishing?.merged === true
  const ready = whole ? [{ taskId: INTEGRATION_KEY }] : integrableTasks(run)
  const problem = integration.problem
  const stops = integration.autoStop ?? []
  const discard = (): void => {
    if (window.confirm(t.agents.integration.confirmDiscard)) discardRun(conv.id, run.id)
  }
  return (
    <div className="integration" role="region" aria-label={t.agents.integration.title}>
      <h3>{t.agents.integration.title}</h3>
      {integration.status === 'pending' && (
        <>
          <p className="small">{ready.length > 0 ? t.agents.integration.pending : t.agents.integration.nothing}</p>
          {/* 0.6.13：自動では取り込まなかった理由（動いているあいだは、前の判定なので、出さない） */}
          {stops.length > 0 && !isRunOpen(run.status) && (
            <p className="warning small" role="alert">
              ⚠ {t.agents.integration.autoStopped(autoStopText(stops))}
            </p>
          )}
          {ready.length > 0 && <p className="small muted">{whole ? t.agents.integration.mergeWholeHint : t.agents.integration.mergeHint}</p>}
          <ConfigChanged files={changedAgentConfig(run.board ?? [])} />
          <LargeFilesNote files={runLargeFiles(run)} />
          {problem && (
            <p className="warning small" role="alert">
              {problem.reason === 'dirty'
                ? t.agents.integration.dirty(problem.files.join(t.common.comma))
                : problem.reason === 'conflict'
                  ? t.agents.integration.conflict(problem.taskId ?? '?', problem.files.join(t.common.comma))
                  : t.agents.integration.error(fmtError(problem.detail))}
            </p>
          )}
          <div className="plan-actions">
            <button className="primary" disabled={ready.length === 0} onClick={() => integrateRun(conv.id, run.id)}>
              {t.agents.integration.merge}
            </button>
            <MakePrButton conv={conv} run={run} />
            <button onClick={() => keepRun(conv.id, run.id)}>{t.agents.integration.keep}</button>
            <button onClick={discard}>{t.agents.integration.discard}</button>
          </div>
        </>
      )}
      {integration.status === 'pr' && (
        <>
          <PrPanel conv={conv} run={run} />
          <div className="plan-actions small">
            <button disabled={ready.length === 0} onClick={() => integrateRun(conv.id, run.id)}>
              {t.agents.integration.merge}
            </button>
            <button onClick={() => keepRun(conv.id, run.id)}>{t.agents.integration.keep}</button>
            <button onClick={discard}>{t.agents.integration.discard}</button>
          </div>
        </>
      )}
      {integration.status === 'merging' && <p className="small muted">{t.agents.integration.merging}</p>}
      {integration.status === 'merged' && (
        <p className="small">
          ✓ {integration.auto ? t.agents.integration.autoMerged : t.agents.integration.merged}
          {integration.branches?.length ? ` ${t.agents.integration.mergedLeft(integration.branches.join(t.common.comma))}` : ''}
        </p>
      )}
      {integration.status === 'merged' && <LargeFilesMerged convId={conv.id} files={integration.large} />}
      {integration.status === 'merged' && integration.auto && <UndoAutoIntegration conv={conv} run={run} />}
      {integration.status === 'reverting' && <p className="small muted">{t.agents.integration.reverting}</p>}
      {integration.status === 'reverted' && (
        <>
          <p className="small">↩ {t.agents.integration.reverted}</p>
          {integration.large?.length ? <p className="small muted">{t.agents.integration.revertedLarge}</p> : null}
        </>
      )}
      {integration.status === 'kept' && (
        <>
          <p className="small">{t.agents.integration.kept((integration.branches ?? []).join(t.common.comma))}</p>
          {runLargeFiles(run).length > 0 && <p className="small muted">{t.agents.integration.keptLarge}</p>}
          <div className="plan-actions small">
            {ready.length > 0 && <button onClick={() => integrateRun(conv.id, run.id)}>{t.agents.integration.mergeKept}</button>}
            <button onClick={discard}>{t.agents.integration.discard}</button>
          </div>
        </>
      )}
      {integration.status === 'discarded' && <p className="small muted">{t.agents.integration.discarded}</p>}
    </div>
  )
}

/** 選び方の「作業ごとに、自動で選ぶ」の値（席の ID とは、重ならない） */
const AUTO_REVIEW = '__auto'

/**
 * 「別の会社のレビュー」を選ぶ（マネージャー型で、エージェントの席があるときだけ出す）。
 * しない／作業ごとに自動で選ぶ／席（その席が作業者と同じ会社の作業は、自動で選ぶ）
 */
export function ReviewerSelect({
  seats,
  managerId,
  value,
  auto,
  onChange,
}: {
  seats: Seat[]
  managerId: string
  value: string | null | undefined
  auto: boolean | undefined
  onChange: (change: { reviewerSeatId: string | null; autoReview: boolean }) => void
}) {
  // 0.6.39：方式の欄の1行として、いつも出す（エージェントが無いときは、選べない形で。テンプレートを当てはめても、行が増えないように）
  const hasAgents = seats.some(isAgentSeat)
  const candidates = seats.filter((s) => !isAgentSeat(s) && s.id !== managerId)
  const selected = !hasAgents ? '' : candidates.some((s) => s.id === value) ? (value ?? '') : auto ? AUTO_REVIEW : ''
  const agents = seats.filter((s) => isAgentSeat(s) && s.id !== managerId).map((s) => s.name)
  // 0.6.13（D・ISSUES 324）：確認に置けるのはチャットの AI だけ。エージェントとして置いた AI は、作業者になる
  const hint = hasAgents ? [t.agents.reviewerHint, t.agents.reviewerChatOnly(agents.join(t.common.comma))].join('\n') : t.agents.reviewerNeedsAgent
  return (
    <>
      <span className="mode-form-label" title={hint}>
        {t.agents.reviewer}
      </span>
      <span className="mode-form-control" title={hint}>
        <select
          value={selected}
          disabled={!hasAgents}
          onChange={(e) => {
            const v = e.target.value
            onChange(v === '' ? { reviewerSeatId: null, autoReview: false } : v === AUTO_REVIEW ? { reviewerSeatId: null, autoReview: true } : { reviewerSeatId: v, autoReview: true })
          }}
        >
          <option value="">{hasAgents ? t.agents.reviewerNone : t.agents.reviewerNeedsAgentShort}</option>
          <option value={AUTO_REVIEW}>{t.agents.reviewerAuto}</option>
          {candidates.map((s) => (
            <option key={s.id} value={s.id}>
              {t.agents.reviewerSeatOption(s.name)}
            </option>
          ))}
        </select>
      </span>
    </>
  )
}

export { AGENT_KINDS }
