import { useState, type ReactNode } from 'react'
import { type Entry, type PlanTask } from '../engine'
import { t } from '../i18n'
import { decideAmend, handbackSeat, handoverSeat, messageSeat, reopenHandover, terminalApi } from '../app/client'
import { canHandover, canInterrupt, handedOverTask, seatDelivery, seatEntries, seatNextMove, seatRuns, seatTabs, unreadCount, type SeatTab } from '../app/seatTabs'
import type { Conversation, RunRecord } from '../app/types'
import { AgentTaskPanel } from './Agents'
import { EntryView } from './Transcript'
import { StatusMark, seatTone, taskTone } from './StatusMark'

// 0.6.0（A）：役割ごとのタブ。全体（いつもの会話）と、作業者の席ごと（その席への指示・道具の動き・返事・差分・画面の写し・人の話しかけ）

/** タブの帯と、選んだタブの中身。タブが要らない会話では、全体の中身をそのまま出す。end は、帯の右に置くもの（作業ノート） */
export function SeatTabsView({ conv, end, children }: { conv: Conversation; end?: ReactNode; children: ReactNode }) {
  const tabs = seatTabs(conv)
  const [tab, setTab] = useState<string>('all')
  // 前に見た時刻（タブごと）。新しい記録の数に使う（この画面の中だけ）
  const [seen, setSeen] = useState<Record<string, number>>(() => ({}))
  const [opened] = useState(() => Date.now())
  if (!tabs)
    return (
      <>
        {end}
        {children}
      </>
    )
  const current = tabs.find((x) => x.seatId === tab)
  const choose = (next: string): void => {
    const now = Date.now()
    setSeen((s) => ({ ...s, [tab]: now, [next]: now }))
    setTab(next)
  }
  return (
    <>
      <div className="seat-tabs" role="tablist" aria-label={t.seatTabs.label}>
        <button type="button" role="tab" aria-selected={!current} className={!current ? 'active' : ''} onClick={() => choose('all')}>
          {t.seatTabs.all}
        </button>
        {tabs.map((x) => (
          <SeatTabButton key={x.seatId} tab={x} active={current?.seatId === x.seatId} unread={current?.seatId === x.seatId ? 0 : unreadCount(conv, x.seatId, seen[x.seatId] ?? opened)} onClick={() => choose(x.seatId)} />
        ))}
        {end}
      </div>
      {current ? <SeatView key={current.seatId} conv={conv} tab={current} /> : children}
    </>
  )
}

function SeatTabButton({ tab, active, unread, onClick }: { tab: SeatTab; active: boolean; unread: number; onClick: () => void }) {
  const jobs = tab.jobs.map((j) => j.instruction.replace(/\s+/g, ' ').slice(0, 40)).join(' / ')
  return (
    <button type="button" role="tab" aria-selected={active} className={`${active ? 'active' : ''} status-${tab.status}`} title={jobs || undefined} onClick={onClick}>
      <span className="seat-tab-name">{tab.name}</span>
      {tab.jobs.length > 0 && <span className="seat-tab-jobs muted">{t.seatTabs.jobs(tab.jobs.length)}</span>}
      <StatusMark tone={seatTone(tab.status)} label={t.seatTabs.status[tab.status]} className="seat-tab-status" />
      {unread > 0 && (
        <span className="seat-tab-unread" aria-label={t.seatTabs.unread(unread)}>
          {unread}
        </span>
      )}
    </button>
  )
}

/** 1つの席のタブ：その席の作業と記録、話しかける欄 */
function SeatView({ conv, tab }: { conv: Conversation; tab: SeatTab }) {
  const seat = conv.seats.find((s) => s.id === tab.seatId)
  if (!seat) return null
  const runs = seatRuns(conv, seat.id)
  const entries = seatEntries(conv, seat.id)
  // 話しかけだけがある実行（席への話しかけを、まだ渡していないもの）も出す
  const talkRuns = conv.runs.filter((r) => !runs.includes(r) && entries.some((e) => e.runId === r.id))
  const shown = conv.runs.filter((r) => runs.includes(r) || talkRuns.includes(r))
  return (
    <div className="seat-view">
      <div className="seat-head small">
        <strong>{seat.name}</strong> <StatusMark tone={seatTone(tab.status)} label={t.seatTabs.status[tab.status]} />
        <div className="muted">{t.seatTabs.how[seatDelivery(seat)]}</div>
      </div>
      <div className="transcript seat-transcript">
        {shown.length === 0 && <p className="muted pad">{t.seatTabs.noTasks}</p>}
        {shown.map((run) => (
          <SeatRun key={run.id} conv={conv} run={run} seatId={seat.id} entries={entries.filter((e) => e.runId === run.id)} />
        ))}
      </div>
      <SeatComposer conv={conv} seatId={seat.id} name={seat.name} />
    </div>
  )
}

function SeatRun({ conv, run, seatId, entries }: { conv: Conversation; run: RunRecord; seatId: string; entries: Entry[] }) {
  const request = conv.entries.find((e) => e.runId === run.id && e.seatId === null)
  const tasks = (run.plan?.tasks ?? []).filter((x) => x.seatId === seatId && !x.fix)
  const sorted = [...entries].sort((a, b) => a.createdAt - b.createdAt)
  return (
    <section className="run seat-run">
      {request && <div className="small muted">{run.seatRun ? t.seatTabs.seatRun(conv.seats.find((s) => s.id === seatId)?.name ?? '') : `${t.seatTabs.request}${t.common.colon}${request.content.replace(/\s+/g, ' ').slice(0, 120)}`}</div>}
      {tasks.map((task) => (
        <SeatTask key={task.id} conv={conv} run={run} task={task} />
      ))}
      {sorted.map((e) => (e.to ? <TalkLine key={e.id} conv={conv} entry={e} /> : <EntryView key={e.id} entry={e} />))}
    </section>
  )
}

function SeatTask({ conv, run, task }: { conv: Conversation; run: RunRecord; task: PlanTask }) {
  const state = run.board?.find((s) => s.taskId === task.id)
  return (
    <div className="seat-task">
      <div className="small">
        <strong>{task.id}</strong> {state && <StatusMark tone={taskTone(state.status)} label={t.board.status[state.status]} className={state.status === 'unverified' ? 'strong' : ''} />}
      </div>
      <details>
        <summary className="small">{task.instruction.replace(/\s+/g, ' ').slice(0, 100)}</summary>
        <div className="pre small">{task.instruction}</div>
      </details>
      {state?.handover && <div className="small handover-mark">{t.seatTabs.handover.marked}</div>}
      {state && <AgentTaskPanel conv={conv} run={run} task={task} state={state} />}
    </div>
  )
}

/** 話しかけの1行（全体のタブと、席のタブの両方で使う）：だれから・どの席へ・どう届けたか */
export function TalkLine({ conv, entry }: { conv: Conversation; entry: Entry }) {
  const to = entry.to ? conv.seats.find((s) => s.id === entry.to)?.name : undefined
  return (
    <div className={`talk-line small${entry.seatId === null ? ' from-human' : ''}`}>
      <div>
        <strong>{entry.speakerName}</strong>
        {to && <span className="muted"> {t.seatTabs.to(to)}</span>}
        {entry.delivery && <span className={`talk-delivery delivery-${entry.delivery}`}>{t.seatTabs.delivery[entry.delivery]}</span>}
      </div>
      {entry.status === 'error' ? <div className="error-text">{entry.error}</div> : <div className="pre">{entry.content}</div>}
    </div>
  )
}

/** 席に話しかける欄：「区切りで伝える」（既定）か「今すぐ割り込む」 */
function SeatComposer({ conv, seatId, name }: { conv: Conversation; seatId: string; name: string }) {
  const [text, setText] = useState('')
  const [now, setNow] = useState(false)
  const interruptible = canInterrupt(conv, seatId)
  const next = seatNextMove(conv, seatId)
  // 0.6.35：ターミナルで引き継ぐ（PC の画面だけ。アプリの中のターミナルが使えるとき）
  const pc = !!terminalApi()
  const held = handedOverTask(conv, seatId)
  const takeable = pc && !held && canHandover(conv, seatId)
  const submit = (): void => {
    if (!text.trim()) return
    messageSeat(conv.id, seatId, text, now && interruptible)
    setText('')
    setNow(false)
  }
  const handBack = (): void => {
    handbackSeat(conv.id, seatId, text)
    setText('')
  }
  if (held)
    return (
      <div className="composer seat-composer handover">
        <div className="small">
          <strong>{t.seatTabs.handover.title}</strong> {t.seatTabs.handover.body}
        </div>
        {held.handover?.error && <div className="small error-text">{t.seatTabs.handover.failed(handoverError(held.handover.error))}</div>}
        <div className="composer-row">
          <textarea rows={2} placeholder={t.seatTabs.handover.notePlaceholder} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="composer-buttons">
            <button type="button" className="primary" onClick={handBack}>
              {t.seatTabs.handover.back}
            </button>
            {pc && (
              <button type="button" className="link small" title={t.seatTabs.handover.reopenHint} onClick={() => reopenHandover(conv.id, seatId)}>
                {t.seatTabs.handover.reopen}
              </button>
            )}
          </div>
        </div>
      </div>
    )
  return (
    <div className="composer seat-composer">
      <div className="small muted">{t.seatTabs.next[next]}</div>
      {next === 'live' && (
        <div className="small seat-modes" role="radiogroup">
          <label>
            <input type="radio" checked={!now} onChange={() => setNow(false)} /> {t.seatTabs.boundaryMode}
          </label>
          <label title={interruptible ? t.seatTabs.interruptHint : undefined}>
            <input type="radio" checked={now} disabled={!interruptible} onChange={() => setNow(true)} /> {t.seatTabs.interruptMode}
          </label>
          {now && <span className="muted">{t.seatTabs.interruptHint}</span>}
          {takeable && (
            <button type="button" className="link small" title={t.seatTabs.handover.takeHint} onClick={() => handoverSeat(conv.id, seatId)}>
              {t.seatTabs.handover.take}
            </button>
          )}
        </div>
      )}
      <div className="composer-row">
        <textarea
          rows={3}
          placeholder={t.seatTabs.placeholder(name)}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="composer-buttons">
          <button type="button" className="primary" disabled={!text.trim()} onClick={submit}>
            {t.seatTabs.send}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 0.6.35：ターミナルを開けなかった理由を、言葉にする */
const handoverError = (code: string): string => t.seatTabs.handover.errors[code] ?? t.terminal.errors[code] ?? code

/** マネージャー型の実行の中に出す：途中のやりとり（人とマネージャー・席への話しかけ）と、書き直しの承認 */
export function RunTalk({ conv, run, entries }: { conv: Conversation; run: RunRecord; entries: Entry[] }) {
  const request = entries.find((e) => e.seatId === null)
  const talk = entries.filter((e) => e !== request && (e.talk || e.to))
  return (
    <>
      {talk.length > 0 && (
        <div className="run-talk">
          <div className="small muted">{t.seatTabs.talkTitle}</div>
          {talk.map((e) => (
            <TalkLine key={e.id} conv={conv} entry={e} />
          ))}
        </div>
      )}
      {run.amendAsk && (
        <div className="notice small amend-ask">
          <strong>{t.seatTabs.amendTitle}</strong>
          {run.amendAsk.tasks.map((x) => (
            <div key={x.id}>
              <strong>{x.id}</strong>
              {x.instruction && <div className="pre">{x.instruction}</div>}
              {x.doneCriteria && <div className="pre muted">{x.doneCriteria}</div>}
            </div>
          ))}
          <div className="muted">{t.seatTabs.amendNote}</div>
          <div className="plan-actions">
            <button type="button" className="primary" onClick={() => decideAmend(conv.id, run.id, true)}>
              {t.seatTabs.amendApprove}
            </button>
            <button type="button" onClick={() => decideAmend(conv.id, run.id, false)}>
              {t.seatTabs.amendDecline}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
