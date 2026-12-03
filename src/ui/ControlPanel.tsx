import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { templatesFor, type RoleTemplate } from '../catalog'
import { AGENT_LABEL, AGENT_PROVIDER_ID, CLI_PROVIDER_ID, countCalls, type Billing, isAgentSeat, isLightModel, isUnlimited, LIMITS, managerSetup, resolveMode, STRICTNESS, summarizerAllowed, type ModeConfig, type Seat, type Strictness } from '../engine'
import { LIMIT_KEYS, LIMIT_RANGES, type LimitKey } from '../app/limits'
import { LimitInput } from './LimitInput'
import { t } from '../i18n'
import { MIN_SEATS, OTHER_MODES, PRIMARY_MODES, addParts, canRemoveSeat, choiceOf, flowText, seatBadge, seatRole, type ModeChoice, type SeatPart } from '../app/modeChoice'
import { DraftArea, DraftInput } from './DraftText'
import {
  addSeat,
  applyTemplate,
  chooseMode,
  loadModels,
  moveSeat,
  removeSeat,
  setBudget,
  setConvLimits,
  setMode,
  switchSeat,
  undoSeatSwitch,
  updateSeat,
  useApp,
} from '../app/client'
import { adviceFor, modelInfoFor, openRouterEquivalent, openRun, searchSupport } from '../app/selectors'
import { searchBilledPerPrompt, searchPriceOf } from '../catalog'
import type { Conversation, ModelsState } from '../app/types'
import { MOCK_PROVIDER_ID, PROVIDER_META, providerMeta } from '../providers'
import { useConnection } from '../app/connections'
import { AgentSeatNote, ReviewerSelect, agentUnisolated } from './Agents'
import { Popover } from './Popover'
import { useRowOverflow } from './rowOverflow'
import { WorkspaceRow } from './Attachments'
import { ErrorNote } from './ErrorNote'
import { fmtNum, fmtPricePerM } from './format'
import { ModelPicker, confirmCliSeat } from './ModelPicker'
import { SeatTools } from './Tools'
import { MemoryPanel } from './Memory'
import { seatBarStatus } from '../app/seatTabs'
import { cliSeatFixes, cliVariant, wantsWorker, type BillingOf } from '../app/cliFit'
import { StatusMark, seatBarTone } from './StatusMark'

// 会話の上の、細いバー：進め方と、席の並び。
// ふだんは1行だけ（会話を広く使うため）。進め方や席を押すと、その下に、その設定だけが開く。もう一度押すと、閉じる。

/** 開いているもの：進め方（mode）、作業場所と予算（more）、席（seat:席のID）。閉じているときは、空 */
type Open = string
const seatKey = (seatId: string): Open => `seat:${seatId}`

/** 単価が分からないモデルの席か（料金が不明になり、予算上限では止まらない） */
function isUnpriced(seat: Seat, models: Record<string, ModelsState>): boolean {
  // 0.6.6（C）：契約で動く CLI の席は、ドルの料金が無い（回数と時間の上限で止める）。はじめての人が「料金不明」の注意で迷わないよう、出さない
  // 0.6.51：CLI・作業者の席は、払い方で決める。定額なら出さない。API キーで動くもの・分からないものは、金額を数えられず、予算で止まらない
  if (!seat.modelId) return false
  if (seat.providerId === CLI_PROVIDER_ID || seat.providerId === AGENT_PROVIDER_ID) {
    const billing = seatBilling(seat, models)
    return billing === 'key' || billing === 'unknown'
  }
  const info = modelInfoFor(seat, models)
  return info?.promptPrice === undefined || info.completionPrice === undefined
}

/** 0.6.2（A）：席の札の注意（1語で出し、押すと説明） */
type SeatWarning = 'unpriced' | 'notIsolated' | 'keyBilled' | 'billingUnknown'

/** 0.6.51：CLI・作業者の席の払い方（定額・従量・不明）。API の席と、一覧にまだ無いものは undefined */
/** 0.6.58：CLI の、その形（読むだけ cli ／ 作業者 agent）の払い方（一覧に無ければ undefined） */
const billingIn =
  (models: Record<string, ModelsState>): BillingOf =>
  (providerId, kind) => {
    const found = models[providerId]?.list.find((m) => m.id === kind)
    return found ? (found.billing ?? 'unknown') : undefined
  }
const hasModelIn =
  (models: Record<string, ModelsState>) =>
  (providerId: string, modelId: string): boolean =>
    (models[providerId]?.list ?? []).some((m) => m.id === modelId)

function seatBilling(seat: Pick<Seat, 'providerId' | 'modelId'>, models: Record<string, ModelsState>): Billing | undefined {
  if (seat.providerId !== CLI_PROVIDER_ID && seat.providerId !== AGENT_PROVIDER_ID) return undefined
  const list = models[seat.providerId]?.list ?? []
  const found = list.find((m) => m.id === seat.modelId) ?? list.find((m) => m.id === seat.modelId.split(':')[0])
  // 0.6.52：払い方を知らせない前の版のエンジンにつないだときは、定額と言い切らない
  return found ? (found.billing ?? 'unknown') : undefined
}

function seatWarnings(conv: Conversation, seat: Seat, models: Record<string, ModelsState>): SeatWarning[] {
  const out: SeatWarning[] = []
  // 0.6.51：CLI・作業者でも、API キーで動くもの（従量）と、どちらか分からないものは、札に注意を出す（料金がかかるかもしれないため）。
  // そのときは「料金不明」を重ねて出さない（同じことを、くわしく言っている）
  const billing = seatBilling(seat, models)
  if (billing === 'key') out.push('keyBilled')
  else if (billing === 'unknown') out.push('billingUnknown')
  else if (isUnpriced(seat, models)) out.push('unpriced')
  if (isAgentSeat(seat) && agentUnisolated(conv, seat, models.agent?.list.find((m) => m.id === seat.modelId)?.agentIsolated)) out.push('notIsolated')
  return out
}

/** 0.6.3（C2）：全部の席に付く注意は、席の列の端に「⚠」1つだけ出す（押すと、中身が出る） */
function SharedWarnings({ kinds }: { kinds: readonly SeatWarning[] }) {
  return (
    <Popover label="⚠" title={t.bar.sharedWarn(kinds.map((k) => t.bar.warnAll(t.bar.warn[k])))} buttonClass="seat-warning" align="start">
      {() => (
        <>
          {kinds.map((k) => (
            <p key={k} className="small">
              ⚠ {t.bar.warnAll(t.bar.warn[k])}
              {t.common.colon}
              {t.bar.warnDetail[k]}
            </p>
          ))}
        </>
      )}
    </Popover>
  )
}

export function ControlPanel({ conv }: { conv: Conversation }) {
  // 実行中と承認待ちの間は、進め方と席を変えられない
  const busy = !!openRun(conv)
  const models = useApp((s) => s.models)
  // 始めたばかりの会話で、モデルをまだ選んでいない席があれば、その席を開いておく
  const [open, setOpen] = useState<Open>(() => {
    const first = conv.entries.length === 0 ? conv.seats.find((s) => !s.modelId) : undefined
    return first ? seatKey(first.id) : ''
  })
  const toggle = (key: Open): void => setOpen((now) => (now === key ? '' : key))

  // 0.6.7（293）：最初の依頼を送ったら、始めに開いておいた席の欄を閉じる（最初の答えの上に重ならないように）
  const hadEntries = useRef(conv.entries.length > 0)
  useEffect(() => {
    if (hadEntries.current || conv.entries.length === 0) return
    hadEntries.current = true
    setOpen((now) => (now.startsWith('seat:') ? '' : now))
  }, [conv.entries.length])

  // 「席を足す」で足した席は、すぐに開く
  const known = useRef(new Set(conv.seats.map((s) => s.id)))
  const openNew = useRef(false)
  useEffect(() => {
    const added = conv.seats.find((s) => !known.current.has(s.id))
    known.current = new Set(conv.seats.map((s) => s.id))
    if (added && openNew.current) setOpen(seatKey(added.id))
    openNew.current = false
  }, [conv.seats])

  // 0.6.58：定額（CLI）の席の形（読むだけ／作業者）を、役目に合わせる（役目を変えた・席を足した・一覧が届いたとき）。実行中は変えない
  useEffect(() => {
    if (busy) return
    for (const fix of cliSeatFixes(conv.mode, conv.seats, billingIn(models), hasModelIn(models))) updateSeat(conv.id, fix.seatId, { providerId: fix.providerId, modelId: fix.modelId })
  }, [busy, conv.id, conv.mode, conv.seats, models])

  const choice = choiceOf(conv.mode, conv.seats.length)
  const seat = conv.seats.find((s) => seatKey(s.id) === open)
  // 開いていた席が無くなったら、閉じる
  const shown: Open = open === 'mode' || seat ? open : ''
  const ordered = choice === 'pipeline' || choice === 'debate'
  const states = seatBarStatus(conv)
  // 注意：全部の席に同じ注意が付くときは、席の列の端に1つだけ出す
  const warnings = new Map(conv.seats.map((s) => [s.id, seatWarnings(conv, s, models)]))
  const shared = conv.seats.length > 1 ? (['unpriced', 'notIsolated', 'keyBilled', 'billingUnknown'] as const).filter((k) => conv.seats.every((s) => warnings.get(s.id)?.includes(k))) : []
  const rowRef = useRef<HTMLDivElement>(null)

  // 0.6.39：方式の札は、マウスを乗せると開き、札と開いた欄の外に出ると閉じる（欄の中にあるあいだは、閉じない）。
  // 外に出てから少し待つ（札から欄へ動かすあいだに、閉じないように）。欄の中の選ぶ枠（select）を開いているあいだも、閉じない
  const panelRef = useRef<HTMLFieldSetElement>(null)
  const leaveTimer = useRef<number | undefined>(undefined)
  const enterTimer = useRef<number | undefined>(undefined)
  // 乗せる前に開いていたもの（AI の設定など）。離れたら、それに戻す
  const before = useRef<Open>('')
  const stayOpen = (): void => {
    window.clearTimeout(leaveTimer.current)
    leaveTimer.current = undefined
  }
  useEffect(
    () => () => {
      window.clearTimeout(leaveTimer.current)
      window.clearTimeout(enterTimer.current)
    },
    [],
  )
  const hoverIn = (e: ReactPointerEvent): void => {
    if (e.pointerType !== 'mouse') return
    stayOpen()
    if (shown === 'mode') return
    // 札の上を通り過ぎただけでは開かないように、少しだけ待つ
    window.clearTimeout(enterTimer.current)
    enterTimer.current = window.setTimeout(() => {
      setOpen((now) => {
        if (now !== 'mode') before.current = now
        return 'mode'
      })
    }, 120)
  }
  const hoverOut = (e: ReactPointerEvent): void => {
    if (e.pointerType !== 'mouse') return
    window.clearTimeout(enterTimer.current)
    if (shown !== 'mode') return
    stayOpen()
    leaveTimer.current = window.setTimeout(() => {
      const focused = document.activeElement
      if (focused instanceof HTMLSelectElement && panelRef.current?.contains(focused)) return
      setOpen((now) => (now === 'mode' ? before.current : now))
      before.current = ''
    }, 250)
  }

  // 0.6.2（B）：1行に収める。入りきらない札は「…」へ（席は後ろから、次に ＋・注意の順）。開いている席は隠さない。
  // 0.6.60：記憶と作業場所・予算は、入力欄の下（ファイルを添付の横）へ移した（持ち主の「下のファイルを添付とかの場所に移動させて」）
  const seatIds = conv.seats.map((s) => `seat:${s.id}`)
  const extraIds = [...(choice !== 'single' ? ['add'] : []), ...(shared.length > 0 ? ['warn'] : [])]
  const items = [...seatIds, ...extraIds]
  const drop = [...[...seatIds].reverse().filter((id) => id !== shown), ...extraIds]
  const hidden = useRowOverflow(rowRef, items, drop)
  const off = (id: string): { 'data-ov': string; style?: { display: 'none' } } => ({ 'data-ov': id, ...(hidden.has(id) ? { style: { display: 'none' } } : {}) })
  // 0.6.48：＋で足すときに選べる役割（1つも無い進め方では、選ばずに足す）
  const parts = addParts(conv.mode, conv.seats.length)
  const addAs = (part?: SeatPart): void => {
    openNew.current = true
    addSeat(conv.id, part)
  }

  return (
    <section className="seatbar" aria-label={t.bar.label}>
      <div className="seatbar-row" ref={rowRef}>
        <button
          type="button"
          data-fixed=""
          className={`chip mode-chip${shown === 'mode' ? ' open' : ''}`}
          title={t.bar.modeHint}
          aria-expanded={shown === 'mode'}
          onPointerEnter={hoverIn}
          onPointerLeave={hoverOut}
          // マウスで乗せて開いたあとに押しても、閉じない（キーボードとタッチでは、押すたびに開く・閉じる）
          onClick={(e) => {
            if (e.detail > 0 && shown === 'mode' && matchMedia('(hover: hover)').matches) return
            toggle('mode')
          }}
        >
          {t.bar.mode(t.mode.short[choice])}
          <span aria-hidden="true">▾</span>
        </button>
        {conv.seats.map((s, i) => {
          const badge = seatBadge(conv.mode, conv.seats, s.id)
          const role = seatRole(conv.mode, conv.seats, s.id)
          const own = (warnings.get(s.id) ?? []).filter((k) => !shared.includes(k))
          const state = states.get(s.id)
          return (
            <span key={s.id} className="seatbar-item" {...off(`seat:${s.id}`)}>
              {ordered && i > 0 && (
                <span className="seatbar-sep" aria-hidden="true">
                  →
                </span>
              )}
              {/* 0.6.3（C2）：札には、役割の色・名前・様子の印だけ。モデルと注意は、重ねたとき（title）と、押して開いたときに出す */}
              <button
                type="button"
                className={`chip${shown === seatKey(s.id) ? ' open' : ''}${s.modelId && own.length === 0 ? '' : ' warn'}`}
                title={t.bar.seatTitle(s.name, s.modelId ? s.modelId.slice(s.modelId.lastIndexOf('/') + 1) : t.bar.noModel, own.map((k) => t.bar.warn[k]))}
                aria-expanded={shown === seatKey(s.id)}
                onClick={() => toggle(seatKey(s.id))}
              >
                {badge && <span className={`chip-badge role-${role || 'none'}`}>{badge}</span>}
                <span className="chip-name">{s.name}</span>
                {state && state !== 'idle' && <StatusMark compact tone={seatBarTone(state)} label={t.seatTabs.status[state]} />}
              </button>
            </span>
          )
        })}
        {shared.length > 0 && (
          <span {...off('warn')}>
            <SharedWarnings kinds={shared} />
          </span>
        )}
        {choice !== 'single' &&
          (parts.length > 1 ? (
            // 0.6.48：役割を選べる進め方では、＋で、役割のメニューを出す（前は、いつも「作業」で足していた）
            <span {...off('add')}>
              <Popover
                label={
                  <>
                    ＋
                  </>
                }
                title={t.bar.addAs}
                buttonClass="chip add"
                align="start"
                disabled={busy}
              >
                {(close) => (
                  <div className="menu" role="menu" aria-label={t.bar.addAs}>
                    {parts.map((p) => (
                      <button key={p} type="button" role="menuitem" onClick={() => (close(), addAs(p))}>
                        {t.bar.parts[p]}
                        <span className="small muted menu-hint">{t.bar.partHints[p]}</span>
                      </button>
                    ))}
                  </div>
                )}
              </Popover>
            </span>
          ) : (
            <button type="button" {...off('add')} className="chip add" disabled={busy} title={t.bar.add} aria-label={t.bar.add} onClick={() => addAs()}>
              ＋
            </button>
          ))}
        {hidden.size > 0 && (
          <span data-fixed="">
            <Popover label="…" title={t.bar.overflow(hidden.size)} buttonClass="chip overflow-chip" align="start">
              {(close) => (
                <div className="menu" role="menu">
                  {conv.seats
                    .filter((s) => hidden.has(`seat:${s.id}`))
                    .map((s) => (
                      <button key={s.id} type="button" role="menuitem" onClick={() => (close(), toggle(seatKey(s.id)))}>
                        {[seatBadge(conv.mode, conv.seats, s.id), s.name].filter(Boolean).join(' ')}
                        {(warnings.get(s.id) ?? []).filter((k) => !shared.includes(k)).map((k) => ` ⚠ ${t.bar.warn[k]}`)}
                      </button>
                    ))}
                  {hidden.has('add') &&
                    (parts.length > 1 ? (
                      parts.map((p) => (
                        <button key={`add:${p}`} type="button" role="menuitem" disabled={busy} title={t.bar.partHints[p]} onClick={() => (close(), addAs(p))}>
                          ＋ {t.bar.parts[p]}
                        </button>
                      ))
                    ) : (
                      <button type="button" role="menuitem" disabled={busy} onClick={() => (close(), addAs())}>
                        ＋ {t.bar.add}
                      </button>
                    ))}
                  {shared
                    .filter(() => hidden.has('warn'))
                    .map((k) => (
                      <p key={k} className="small warn-text">
                        ⚠ {t.bar.warnAll(t.bar.warn[k])}{t.common.colon}{t.bar.warnDetail[k]}
                      </p>
                    ))}
                </div>
              )}
            </Popover>
          </span>
        )}
        <span className="seatbar-end">
          {/* 0.6.49：「閉じる」は、いつも置いておき、何も開いていないときは見えなくするだけ（開いたときだけ置くと、札がずれる） */}
          <button
            type="button"
            data-fixed=""
            className={`link small seatbar-close${shown ? '' : ' idle'}`}
            aria-hidden={!shown}
            tabIndex={shown ? undefined : -1}
            onClick={() => setOpen('')}
          >
            {t.bar.close}
          </button>
        </span>
      </div>
      {shown && (
        <fieldset
          ref={panelRef}
          disabled={busy}
          className="seatbar-panel"
          onPointerEnter={shown === 'mode' ? stayOpen : undefined}
          onPointerLeave={shown === 'mode' ? hoverOut : undefined}
          // 選ぶ枠で選び終えたら、枠から外す（外に出たときに、閉じられるように）
          onChange={(e) => {
            if (shown === 'mode' && e.target instanceof HTMLSelectElement) e.target.blur()
          }}
        >
          {busy && <div className="muted small">{t.seats.lockedWhileRunning}</div>}
          {shown === 'mode' && <ModePanel conv={conv} choice={choice} />}
          {seat && <SeatPanel conv={conv} seat={seat} />}
        </fieldset>
      )}
    </section>
  )
}

/**
 * 方式（モード）：AI どうしが、どの順で、何を見て答えるか。6つの中から、1つ選ぶ。
 * 0.6.39：左に6つの方式の一覧、右に、選んだ方式の説明・いまの動き・その方式の設定を、決まった大きさで出す
 * （選び直しても、テンプレートを当てはめても、欄の大きさと位置が変わらないように。長い説明は、指を乗せたときに出す）
 */
function ModePanel({ conv, choice }: { conv: Conversation; choice: ModeChoice }) {
  const { mode, seats } = conv
  const resolved = resolveMode(mode, seats.length)
  const change = (c: Partial<ModeConfig>): void => setMode(conv.id, c)
  const manager = managerSetup(mode, seats)?.manager.id ?? ''
  const flow = flowText(mode, seats)
  const calls = countCalls(mode, seats)
  const foot = choice === 'manager' ? t.limits.plannedManager : t.limits.plannedCalls(calls.min, calls.max)
  const summarizer = summarizerAllowed(resolved)
  const light = choice === 'manager' && isLightModel(seats.find((s) => s.id === manager)?.modelId ?? '')
  const seatSelect = (value: string, onPick: (id: string) => void, withNone: boolean) => (
    <select value={value} onChange={(e) => onPick(e.target.value)}>
      {withNone && <option value="">{t.common.none}</option>}
      {seats.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  )
  const row = (label: string, control: ReactNode, title?: string) => (
    <>
      <span className="mode-form-label" title={title}>
        {label}
      </span>
      <span className="mode-form-control" title={title}>
        {control}
      </span>
    </>
  )
  const hasTemplates = choice === 'debate' || choice === 'pipeline' || choice === 'manager'
  const summarizerRow = summarizer && row(t.mode.form.summarizer, seatSelect(mode.summarizerSeatId ?? '', (id) => change({ summarizerSeatId: id || null }), true), t.mode.summarizerHint)
  const templateRow = hasTemplates && <ModeTemplates conv={conv} mode={choice} />
  const settings =
    choice === 'manager' ? (
      <>
        {row(
          t.mode.form.manager,
          <>
            {seatSelect(manager, (id) => change({ managerSeatId: id }), false)}
            {light && (
              <span className="mode-form-warn" title={t.mode.lightChecker} aria-label={t.mode.lightChecker}>
                ⚠ {t.mode.form.light}
              </span>
            )}
          </>,
        )}
        {row(
          t.mode.form.together,
          <label className="mode-form-check">
            <input type="checkbox" checked={mode.parallel} onChange={(e) => change({ parallel: e.target.checked })} />
            {t.mode.form.togetherCheck}
          </label>,
          t.mode.tasksTogether,
        )}
        {row(
          t.mode.form.rejects,
          <LimitInput
            value={mode.maxRejects}
            range={{ min: LIMITS.minRejects, max: LIMITS.maxRejects, default: LIMITS.defaultRejects }}
            label={t.mode.maxRejects}
            onChange={(v) => change({ maxRejects: v })}
          />,
          t.mode.form.rejectsHint(LIMITS.maxRejects),
        )}
        {row(
          t.manager.strictness,
          <select value={mode.strictness ?? 'normal'} onChange={(e) => change({ strictness: e.target.value as Strictness })}>
            {STRICTNESS.map((s) => (
              <option key={s} value={s} title={t.manager.strictnessHint[s]}>
                {t.manager.strictnessOption[s]}
              </option>
            ))}
          </select>,
          t.manager.strictnessHint[mode.strictness ?? 'normal'],
        )}
        <ReviewerSelect seats={seats} managerId={manager} value={mode.reviewerSeatId} auto={mode.autoReview} onChange={(next) => change(next)} />
        {templateRow}
      </>
    ) : choice === 'debate' ? (
      <>
        {row(
          t.mode.form.firstRound,
          <label className="mode-form-check">
            <input type="checkbox" checked={mode.parallel} onChange={(e) => change({ parallel: e.target.checked })} />
            {t.mode.form.firstRoundCheck}
          </label>,
          t.mode.firstRoundTogether,
        )}
        {row(
          t.mode.rounds,
          <input type="number" min={LIMITS.minRounds} max={LIMITS.maxRounds} value={mode.rounds} onChange={(e) => change({ rounds: Number(e.target.value) })} />,
          t.mode.roundsHint(LIMITS.maxRounds),
        )}
        {summarizerRow}
        {templateRow}
      </>
    ) : (
      <>
        {summarizerRow}
        {templateRow}
      </>
    )
  const empty = choice === 'single' || (!summarizer && !hasTemplates)
  const radio = (c: ModeChoice) => {
    return (
      <label key={c} className={`mode-item${choice === c ? ' selected' : ''}`} title={t.mode.choiceHints[c]}>
        <input type="radio" name={`mode-${conv.id}`} checked={choice === c} onChange={() => chooseMode(conv.id, c)} />
        <span className="mode-item-text">
          <span className="mode-item-name">{t.mode.choices[c]}</span>
          <span className="mode-item-line">{t.mode.oneLine[c]}</span>
        </span>
      </label>
    )
  }
  return (
    <div className="mode-panel">
      <div className="mode-list" role="radiogroup" aria-label={t.mode.title}>
        {PRIMARY_MODES.map(radio)}
        <div className="mode-list-sep" aria-hidden="true" />
        {OTHER_MODES.map(radio)}
      </div>
      <div className="mode-side">
        <div className="mode-head">
          <strong>{t.mode.choices[choice]}</strong>
          <p className="mode-desc" title={`${t.mode.choiceHints[choice]}\n${t.mode.seatRule[choice]}`}>
            {t.mode.choiceHints[choice]}
          </p>
        </div>
        <div className="mode-flow" title={flow}>
          {flow}
        </div>
        <div className="mode-form-title">{t.mode.form.title}</div>
        {empty ? <p className="mode-form-empty">{t.mode.form.empty}</p> : <div className="mode-form">{settings}</div>}
        <div className="mode-foot" title={foot}>
          {foot}
        </div>
      </div>
    </div>
  )
}

/**
 * いまの方式で使える、役割の指示のテンプレート。選んで「当てはめる」と、AI の表示名と、役割の指示が入る（モデルは変わらない）。
 * 0.6.39：テンプレートの説明は、選んだ項目に指を乗せたときに出す（選んだとたんに、行が増えて、下が動かないように）
 */
function ModeTemplates({ conv, mode }: { conv: Conversation; mode: RoleTemplate['mode'] }) {
  const catalog = useApp((s) => s.catalog)
  const [templateId, setTemplateId] = useState('')
  const templates = templatesFor(catalog, mode)
  const template = templates.find((tpl) => tpl.id === templateId)
  if (templates.length === 0) return null
  const note = template ? `${template.description} ${t.quick.templateNote}` : t.quick.templateNote
  return (
    <>
      <span className="mode-form-label" title={note}>
        {t.mode.form.template}
      </span>
      <span className="mode-form-control">
        <select value={template ? templateId : ''} title={note} onChange={(e) => setTemplateId(e.target.value)}>
          <option value="">{t.mode.form.templatePick}</option>
          {templates.map((tpl) => (
            <option key={tpl.id} value={tpl.id} title={tpl.description}>
              {tpl.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!template}
          onClick={() => {
            applyTemplate(conv.id, templateId)
            setTemplateId('')
          }}
        >
          {t.quick.apply}
        </button>
      </span>
    </>
  )
}

/** 予算の上限の欄。0.6.5（ISSUES 1）：空にしたり 0 を打ったりしているあいだは、前の額のまま（0 として扱わない）。正の数になったときだけ変える */
/** 予算の欄。0.6.14：数か「無制限」（使った額は、今までどおり数えて出す） */
function BudgetInput({ convId, value }: { convId: string; value: number }) {
  return (
    <LimitInput
      value={value}
      range={{ min: 0.01, max: 100000, default: LIMITS.defaultBudgetUsd }}
      step={0.05}
      integer={false}
      label={t.limits.budget}
      onChange={(v) => setBudget(convId, v)}
    />
  )
}

/** 0.6.14：この会話だけの、時間と道具の回数の上限（設定のとおり／数／無制限） */
function ConvLimitsBox({ conv }: { conv: Conversation }) {
  const settings = useApp((s) => s.settings)
  const show = (v: number): string => (isUnlimited(v) ? t.limits.unlimited : String(v))
  return (
    <details className="conv-limits">
      <summary>{t.limits.convTitle}</summary>
      <p className="small muted">{t.limits.convHint}</p>
      {LIMIT_KEYS.map((key: LimitKey) => {
        const own = conv.limits?.[key]
        return (
          <div key={key} className="mode-row conv-limit-row">
            <span>{t.limits.keys[key]}</span>
            <select
              value={own === undefined ? 'setting' : 'own'}
              onChange={(e) => setConvLimits(conv.id, { [key]: e.target.value === 'setting' ? null : settings[key] })}
            >
              <option value="setting">{t.limits.asSetting(show(settings[key]))}</option>
              <option value="own">{t.limits.custom}</option>
            </select>
            {own !== undefined && <LimitInput value={own} range={LIMIT_RANGES[key]} label={t.limits.keys[key]} onChange={(v) => setConvLimits(conv.id, { [key]: v })} />}
          </div>
        )
      })}
      <p className="small muted">{t.limits.unlimitedHint}</p>
    </details>
  )
}

/**
 * 0.6.60：入力欄の下（ファイルを添付の横）の「記憶」「作業場所・予算」で開く欄。入力欄の上に開く。
 * 実行中と承認待ちの間は、上の帯と同じく、変えられない
 */
export function ComposerExtraPanel({ conv, which }: { conv: Conversation; which: 'more' | 'memory' }) {
  const busy = !!openRun(conv)
  return (
    <fieldset disabled={busy} className="seatbar-panel composer-extra-panel">
      {busy && <div className="muted small">{t.seats.lockedWhileRunning}</div>}
      {which === 'more' ? <MorePanel conv={conv} /> : <MemoryPanel conv={conv} />}
    </fieldset>
  )
}

/**
 * 0.6.60：入力欄の下の「記憶」「作業場所・予算」のボタン（記憶は、記憶が使える環境だけ）。
 * 0.6.61：持ち主の「ボタンの形もそろえて横に置け」から、「ファイルを添付」と同じ形にして、すぐ横に並べる（右の端に離さない）
 */
export function ComposerExtraButtons({ conv, open, onToggle }: { conv: Conversation; open: '' | 'more' | 'memory'; onToggle: (which: 'more' | 'memory') => void }) {
  const hasMemory = useApp((s) => !!s.memory)
  return (
    <>
      {hasMemory && (
        <button type="button" className={open === 'memory' ? 'composer-extra-open' : undefined} title={t.memory.bar.hint} aria-expanded={open === 'memory'} onClick={() => onToggle('memory')}>
          📝 {conv.memoryOff ? t.memory.bar.off : t.memory.bar.chip(conv.memory?.length ?? 0)}
        </button>
      )}
      <button type="button" className={open === 'more' ? 'composer-extra-open' : undefined} title={t.bar.moreHint} aria-expanded={open === 'more'} onClick={() => onToggle('more')}>
        ⚙ {t.bar.more}
      </button>
    </>
  )
}

/** 作業場所と、予算の上限 */
function MorePanel({ conv }: { conv: Conversation }) {
  const models = useApp((s) => s.models)
  const unpriced = conv.seats.filter((s) => isUnpriced(s, models)).map((s) => s.name)
  return (
    <div className="mode-box">
      <WorkspaceRow conv={conv} />
      <div className="mode-row">
        <div className="mode-limit">
          {t.limits.budget}
          <BudgetInput convId={conv.id} value={conv.budgetUsd} />
        </div>
      </div>
      <ConvLimitsBox conv={conv} />
      {unpriced.length > 0 && <div className="warning small">{t.limits.unpricedWarning(unpriced.join(t.common.comma))}</div>}
      <div className="muted small">{t.advanced.note}</div>
    </div>
  )
}

/** 1つの席の設定：表示名、接続先、モデル、役割の指示。並び順と、席を外すボタン */
function SeatPanel({ conv, seat }: { conv: Conversation; seat: Seat }) {
  const convId = conv.id
  const models = useApp((s) => s.models)
  // モック（見本の接続先）は、開発時と、スマホ版のデモのときだけ、選べるようにする
  const showMock = useConnection((s) => s.current.kind === 'demo') || import.meta.env.DEV
  // エージェントの席：料金・新しい版・Web 検索の案内は出さず、費用と隔離の説明を出す
  const agent = isAgentSeat(seat)
  const state = models[seat.providerId]
  // 各社のキーを直接登録した席は、単価だけ OpenRouter の一覧から借りる
  const model = modelInfoFor(seat, models)
  const viaOpenRouter = providerMeta(seat.providerId)?.pricedViaOpenRouter
  const patch = (p: Partial<Seat>): void => updateSeat(convId, seat.id, p)
  const removable = canRemoveSeat(conv.mode, conv.seats.length)
  const index = conv.seats.findIndex((s) => s.id === seat.id)
  // 0.6.3（C2）：札から外した注意は、開いた席の上に出す
  const warnings = seatWarnings(conv, seat, models)
  // 0.6.50：定額（CLI）の欄。読むだけで答える席（cli）と、作業者（agent）の種類を並べる
  // 0.6.51：API キーで動くもの（Gemini CLI の作業者・API キーでログインした CLI など）は、定額の欄に出さず、従量（API）の欄に出す
  const planSeat = seat.providerId === CLI_PROVIDER_ID || seat.providerId === AGENT_PROVIDER_ID
  const planKind = planSeat ? seat.modelId.split(':')[0] : ''
  const billing = seatBilling(seat, models)
  const billingOf = billingIn(models)
  // 0.6.58：この席の役目が「作業」なら、作業者の形（ファイルを直す）。ほかは、読むだけの形
  const worker = wantsWorker(conv.mode, conv.seats, seat.id)
  const baseKinds = (providerId: string): string[] => {
    const ids = (models[providerId]?.list ?? []).map((m) => m.id).filter((id) => !id.includes(':'))
    if (seat.providerId === providerId && planKind && !ids.includes(planKind)) ids.push(planKind)
    return ids
  }
  // 0.6.58：CLI は1つずつだけ並べる（形は、役目から決める）。定額の欄は API キーで動かない形、従量の欄は API キーで動く形
  const allKinds = [...new Set([...baseKinds(CLI_PROVIDER_ID), ...baseKinds(AGENT_PROVIDER_ID)])]
  const planChoices = allKinds.flatMap((kind) => {
    const providerId = cliVariant(kind, worker, billingOf, false)
    return providerId ? [{ providerId, kind }] : []
  })
  const keyCli = allKinds.flatMap((kind) => {
    const providerId = cliVariant(kind, worker, billingOf, true)
    return providerId ? [{ providerId, kind }] : []
  })
  const kindLabel = (k: string): string => (AGENT_LABEL as Record<string, string>)[k] ?? k
  const planValue = planSeat && planKind && billing !== 'key' ? (planChoices.find((c) => c.kind === planKind) ? planKind : '') : ''
  const keyPick = keyCli.find((c) => c.kind === planKind)
  const apiValue = planSeat ? (planKind && billing === 'key' && keyPick ? `${keyPick.providerId}:${planKind}` : '') : seat.providerId
  const choosePlan = (value: string): void => {
    const at = value.indexOf(':')
    const next = { providerId: value.slice(0, at), modelId: value.slice(at + 1) }
    if (!confirmCliSeat(next, seat, kindLabel(next.modelId))) return
    patch(next)
  }

  return (
    <div className="seat-panel">
      <div className="seat-col">
        {warnings.map((k) => (
          <p key={k} className="small warn-text">
            ⚠ {t.bar.warn[k]}
            {t.common.colon}
            {t.bar.warnDetail[k]}
          </p>
        ))}
        {/* 0.6.50：名前・定額（CLI）・従量（API）・モデルの4行。左に項目名 */}
        <div className="seat-fields">
          <span className="seat-field-label">{t.seats.fieldName}</span>
          <DraftInput className="seat-name" aria-label={t.seats.name} placeholder={t.seats.name} value={seat.name} onCommit={(name) => patch({ name })} />
          <span className="seat-field-label" title={t.seats.fieldCliHint}>
            {t.seats.fieldCli}
          </span>
          <select
            aria-label={t.seats.fieldCli}
            title={t.seats.fieldCliHint}
            value={planValue}
            onChange={(e) => {
              const pick = planChoices.find((c) => c.kind === e.target.value)
              if (pick) choosePlan(`${pick.providerId}:${pick.kind}`)
            }}
          >
            <option value="" disabled>
              {t.seats.fieldNone}
            </option>
            {planChoices.map(({ providerId, kind }) => (
              <option key={kind} value={kind}>
                {kindLabel(kind)}
                {billingOf(providerId, kind) === 'unknown' ? t.seats.billingUnknownMark : ''}
              </option>
            ))}
          </select>
          <span className="seat-field-label" title={t.seats.fieldApiHint}>
            {t.seats.fieldApi}
          </span>
          <select
            aria-label={t.seats.fieldApi}
            title={t.seats.fieldApiHint}
            value={apiValue}
            onChange={(e) => (e.target.value.includes(':') ? choosePlan(e.target.value) : patch({ providerId: e.target.value, modelId: '' }))}
          >
            <option value="" disabled>
              {t.seats.fieldNone}
            </option>
            {PROVIDER_META.filter((d) => d.id !== AGENT_PROVIDER_ID && d.id !== CLI_PROVIDER_ID && (d.id !== MOCK_PROVIDER_ID || showMock || seat.providerId === MOCK_PROVIDER_ID)).map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
            {keyCli.length > 0 && (
              <optgroup label={t.seats.keyCliGroup}>
                {keyCli.map(({ providerId, kind }) => (
                  <option key={kind} value={`${providerId}:${kind}`}>
                    {kindLabel(kind)}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <span className="seat-field-label">{t.seats.model}</span>
          <ModelPicker convId={convId} seat={seat} kind={planSeat ? planKind : undefined} />
        </div>
        {/* 0.6.58：CLI の席は、役目から決めた動き方を、1行で見せる */}
        {planSeat && planKind && <div className="seat-meta small muted">{seat.providerId === AGENT_PROVIDER_ID ? t.seats.cliFormWorker : t.seats.cliFormAnswer}</div>}
        <div className="seat-meta small muted">
          {state?.status === 'idle' && t.seats.keyNeededForModels}
          {state?.status === 'loading' && t.seats.modelsLoading}
          {/* 0.6.7（292）：契約で動く CLI の席は、ドルの料金でなく「契約の枠で動く」と出す。
              0.6.51：作業者の席も。API キーで動くもの・分からないものは、料金がかかる（かもしれない）と出す */}
          {state?.status === 'ready' && planSeat && seat.modelId && (
            <div className={billing !== 'plan' ? 'warn-text' : ''}>
              {/* 0.6.52：定額と分かるときだけ「契約の枠」。一覧に無い（ログインが切れた など）ときも、言い切らない */}
              {billing === 'key' ? t.seats.keyMeta : billing === 'plan' ? t.seats.subscriptionMeta : t.seats.unknownMeta}
            </div>
          )}
          {state?.status === 'ready' &&
            !agent &&
            seat.providerId !== CLI_PROVIDER_ID &&
            seat.modelId &&
            model &&
            t.seats.modelMeta(model.contextLength ? fmtNum(model.contextLength) : t.seats.unknown, fmtPricePerM(model.promptPrice), fmtPricePerM(model.completionPrice))}
          {viaOpenRouter && seat.modelId && (
            <div>{model?.priceFrom ? t.seats.priceFrom(model.priceFrom, fmtPricePerM(model.promptPrice), fmtPricePerM(model.completionPrice)) : t.seats.priceUnknown}</div>
          )}
        </div>
        {state?.status === 'error' && (
          <div className="small">
            <ErrorNote raw={state.error} providerId={seat.providerId} />
            <button className="link" onClick={() => loadModels(seat.providerId)}>
              {t.seats.reload}
            </button>
          </div>
        )}
      </div>
      <div className="seat-col wide">
        <DraftArea aria-label={t.seats.role} placeholder={`${t.seats.role} ${t.seats.rolePlaceholder}`} rows={4} value={seat.role ?? ''} onCommit={(role) => patch({ role })} />
        {agent ? <AgentSeatNote conv={conv} seat={seat} /> : <SeatAdviceNotes conv={conv} seat={seat} />}
        {!agent && <SeatTools conv={conv} seat={seat} />}
        <div className="seat-actions small">
          {conv.seats.length > 1 && (
            <>
              <span className="muted">{t.bar.order}</span>
              <button type="button" disabled={index === 0} title={t.seats.moveLeft} aria-label={t.seats.moveLeft} onClick={() => moveSeat(convId, seat.id, -1)}>
                ←
              </button>
              <button type="button" disabled={index === conv.seats.length - 1} title={t.seats.moveRight} aria-label={t.seats.moveRight} onClick={() => moveSeat(convId, seat.id, 1)}>
                →
              </button>
            </>
          )}
          <button
            type="button"
            className="seat-remove"
            disabled={!removable}
            title={removable ? t.seats.remove : t.bar.minSeats(MIN_SEATS[choiceOf(conv.mode, conv.seats.length)])}
            onClick={() => removeSeat(convId, seat.id)}
          >
            ✕ {t.seats.remove}
          </button>
          {!removable && <span className="muted">{t.bar.minSeats(MIN_SEATS[choiceOf(conv.mode, conv.seats.length)])}</span>}
        </div>
      </div>
    </div>
  )
}

/**
 * 席のモデルについてのお知らせ：新しい版、一覧から消えた、提供終了が近い。
 * 新しい版は、モデルの一覧を取り直したときに、同じ系列（名前から、版の番号と日付を除いたもの）の新しい版が一覧にあれば出す。
 * 切り替えは、利用者がボタンで頼んだときだけ（0.5.4 から、自動では切り替えない）。動いている会話では、終わるまで出さない
 */
function SeatAdviceNotes({ conv, seat }: { conv: Conversation; seat: Seat }) {
  const convId = conv.id
  const models = useApp((s) => s.models)
  const advice = adviceFor(seat, models)
  const running = !!openRun(conv)
  const newer = running ? undefined : advice.newer

  return (
    <div className="seat-notes small">
      {seat.switchedFrom && (
        <div className="seat-note ok">
          {seat.switchedFrom.providerId ? t.latest.switchedVia(seat.switchedFrom.modelId, seat.modelId) : t.latest.switched(seat.switchedFrom.modelId, seat.modelId)}{' '}
          {!running && (
            <button className="link" onClick={() => undoSeatSwitch(convId, seat.id)}>
              {t.latest.undo}
            </button>
          )}
        </div>
      )}
      {advice.removed && <div className="seat-note warn">{advice.newer ? t.latest.removed : t.latest.removedNoSuccessor}</div>}
      {advice.retiresOn && <div className="seat-note warn">{t.latest.retiring(advice.retiresOn)}</div>}
      {newer && (
        <div className="seat-note">
          {t.latest.newer(seat.modelId, newer.modelId)}{' '}
          <button className="primary" onClick={() => switchSeat(convId, seat.id)}>
            {t.latest.switchNow}
          </button>
        </div>
      )}
      <SeatSearch convId={convId} seat={seat} />
    </div>
  )
}

/** 席ごとの「Web 検索」のオン・オフ。使えない席には理由を出し、OpenRouter 経由なら使えるときは、そちらを案内する */
function SeatSearch({ convId, seat }: { convId: string; seat: Seat }) {
  const catalog = useApp((s) => s.catalog)
  const models = useApp((s) => s.models)
  const keys = useApp((s) => s.keys)
  const support = searchSupport(seat, models)
  const meta = providerMeta(seat.providerId)
  const via = !support.ok ? openRouterEquivalent(seat.providerId, seat.modelId, { catalog, models, keys }) : undefined
  const viaOk = via ? searchSupport({ providerId: 'openrouter', modelId: via }, models).ok : false
  const price = meta?.webSearch?.costIncluded ? undefined : searchPriceOf(catalog, seat.providerId, seat.modelId)
  const perPrompt = searchBilledPerPrompt(seat.providerId, seat.modelId)
  // 0.6.48：料金は、チェックと同じ行に短く出す（くわしい文は、指を置くと出る）。チェックで行が増えないようにする
  const cost = meta?.webSearch?.costIncluded
    ? { short: t.search.shortIncluded, full: t.search.priceIncluded }
    : price !== undefined
      ? perPrompt
        ? { short: t.search.shortPerPrompt(`$${price}`), full: t.search.pricePerPrompt(`$${price}`) }
        : { short: t.search.shortEach(`$${price}`), full: t.search.priceEach(`$${price}`) }
      : { short: t.search.shortUnknown, full: t.search.priceUnknown }
  return (
    <>
      <div className="seat-search">
        <label className="auto-latest" title={t.search.toggleHint}>
          <input type="checkbox" checked={!!seat.webSearch} onChange={(e) => updateSeat(convId, seat.id, { webSearch: e.target.checked })} />
          {t.search.toggle}
        </label>
        {seat.webSearch && support.ok && (
          <span className="muted seat-search-cost" title={cost.full}>
            {cost.short}
          </span>
        )}
      </div>
      {seat.webSearch && seat.modelId && !support.ok && (
        <div className="seat-note warn">
          {support.reason === 'provider' ? t.search.unsupportedProvider(meta?.label ?? seat.providerId) : t.search.unsupportedModel}
          {via && viaOk && (
            <>
              {' '}
              {t.search.viaOpenRouter(via)}{' '}
              <button className="primary" onClick={() => updateSeat(convId, seat.id, { providerId: 'openrouter', modelId: via, webSearch: true })}>
                {t.search.switchToOpenRouter}
              </button>
            </>
          )}
        </div>
      )}
    </>
  )
}
