import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { runScheduleNow, selectConversation, setSchedule, useApp } from '../app/client'
import {
  ALL_DAYS,
  cleanTimes,
  everyHours,
  nextRun,
  SCHEDULE_MAIL_DEFAULT,
  SCHEDULE_MAIL_MAX,
  SCHEDULE_NAME_MAX,
  SCHEDULE_TEXT_MAX,
  SCHEDULE_TIMES_MAX,
  scheduleLabel,
  SCHEDULES_MAX,
  type Schedule,
} from '../app/schedule'
import { resolveMode } from '../engine'
import { parseScheduleText, type ScheduleDraft } from '../app/scheduleText'
import type { Conversation } from '../app/types'
import { Icon } from './icons'
import { More } from './More'
import { useMailboxes, WatchPanel } from './Watch'

// 0.6.24：決まった時間に動かす（会話の上の帯の「⏰」）。その時刻に、決めた依頼を、この会話に送る。
// 0.6.42：1日に何回も（時刻をいくつも・何時間ごと）・送る先（この会話／毎回新しい会話）・回の履歴・今すぐ動かす
// 0.6.64：計画を自動で承認する（マネージャー型・並列の会話でだけ出す。オンにしてあれば、方式を変えても出す）
// 0.6.65：入力欄の文から読み取った予定（initial）で開ける。決めたら onSaved
// 0.6.65：同じ画面に「出来事で動かす」のタブ（決まった送り主のメール・新しい Issue・CI の失敗）
// 0.8.46：会話ごとに、予定をいくつも（一覧と、予定ごとの編集）。予定ごとに、その時間にメールを読んで依頼に添える

const pad = (n: number): string => String(n).padStart(2, '0')
const whenText = (ms: number): string => {
  const d = new Date(ms)
  return t.schedule.when(d.getMonth() + 1, d.getDate(), t.schedule.days[d.getDay()], `${pad(d.getHours())}:${pad(d.getMinutes())}`)
}
const HOURS = [1, 2, 3, 4, 6, 8, 12]
const MAIL_COUNTS = [5, 10, 20, 30].filter((n) => n <= SCHEDULE_MAIL_MAX)

/** 予定の短い言い方（「毎日 09:00」「平日 18:30・21:00」「月・木 15:00」） */
export function scheduleWhen(draft: Pick<ScheduleDraft, 'times' | 'days'>): string {
  const g = t.schedule
  const days = draft.days.length === 7 ? g.everyDay : draft.days.join() === '1,2,3,4,5' ? g.weekdays : draft.days.join() === '0,6' ? g.weekends : draft.days.map((d) => g.days[d]).join(g.sep)
  const times = draft.times.length > 4 ? `${draft.times.slice(0, 3).join(g.sep)} ${g.more(draft.times.length - 3)}` : draft.times.join(g.sep)
  return `${days} ${times}`
}

/** 0.6.65：入力欄の文が、決まった時間の頼みに読めるとき、入力欄の上に出す（押すと、新しい予定を、中身を入れて開く） */
export function ScheduleHint({ conv, text, onSaved }: { conv: Conversation; text: string; onSaved: () => void }) {
  const [open, setOpen] = useState<ScheduleDraft | undefined>(undefined)
  const draft = parseScheduleText(text)
  if (!draft && !open) return null
  return (
    <>
      {draft && (
        <div className="schedule-hint small" role="status">
          <Icon name="clock" />
          <span>{t.schedule.fromText(scheduleWhen(draft), draft.text.length > 60 ? `${draft.text.slice(0, 60)}…` : draft.text)}</span>
          <button type="button" className="link" onClick={() => setOpen(draft)}>
            {t.schedule.fromTextOpen}
          </button>
        </div>
      )}
      {open && <ScheduleDialog conv={conv} initial={open} onSaved={onSaved} onClose={() => setOpen(undefined)} />}
    </>
  )
}

/** 0.8.46：オンの予定の中で、いちばん近い回の時刻（無ければ、1つ目の時刻） */
function headerLabel(list: Schedule[]): string | undefined {
  const on = list.filter((s) => s.enabled)
  if (on.length === 0) return undefined
  const now = Date.now()
  const next = on.map((s) => nextRun(s, now)).filter((x): x is number => x !== undefined).sort((a, b) => a - b)[0]
  const first = next !== undefined ? `${pad(new Date(next).getHours())}:${pad(new Date(next).getMinutes())}` : on[0].times[0]
  const more = on.length > 1 ? on.length - 1 : on[0].times.length - 1
  return more > 0 ? `${first} ${t.schedule.more(more)}` : first
}

export function ScheduleButton({ conv }: { conv: Conversation }) {
  const [open, setOpen] = useState(false)
  const timed = headerLabel(conv.schedules ?? [])
  const watching = conv.watch?.enabled === true
  const label = timed ?? (watching ? t.watch.buttonOn : t.schedule.button)
  return (
    <>
      <button type="button" className={`hdr-btn${timed || watching ? ' on schedule-on' : ''}`} title={t.schedule.buttonHint} onClick={() => setOpen(true)}>
        <Icon name="clock" />
        {label}
      </button>
      {open && <ScheduleDialog conv={conv} onClose={() => setOpen(false)} />}
    </>
  )
}

export function ScheduleDialog({ conv, onClose, initial, onSaved }: { conv: Conversation; onClose: () => void; initial?: ScheduleDraft; onSaved?: () => void }) {
  const list = conv.schedules ?? []
  const full = list.length >= SCHEDULES_MAX
  // 編集している予定（'new' は新しい予定。undefined は一覧）
  const [editing, setEditing] = useState<string | undefined>(initial && !full ? 'new' : undefined)
  const [tab, setTab] = useState<'time' | 'event'>(!initial && list.length === 0 && conv.watch ? 'event' : 'time')
  const current = editing && editing !== 'new' ? list.find((s) => s.id === editing) : undefined
  // ほかの画面で消した予定を開いていたら、一覧に戻る
  useEffect(() => {
    if (editing && editing !== 'new' && !current) setEditing(undefined)
  }, [editing, current])
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={t.watch.dialogTitle} onClick={(e) => e.stopPropagation()}>
        <h2>{t.watch.dialogTitle}</h2>
        <div className="usage-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'time'} className={tab === 'time' ? 'terminal-tab active' : 'terminal-tab'} onClick={() => setTab('time')}>
            {t.watch.tabTime}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'event'} className={tab === 'event' ? 'terminal-tab active' : 'terminal-tab'} onClick={() => setTab('event')}>
            {t.watch.tabEvent}
          </button>
        </div>
        {tab === 'event' ? (
          <WatchPanel conv={conv} onClose={onClose} />
        ) : editing ? (
          <ScheduleEditor
            key={editing}
            conv={conv}
            s={current}
            initial={editing === 'new' ? initial : undefined}
            onSaved={() => {
              onSaved?.()
              setEditing(undefined)
            }}
            onBack={() => setEditing(undefined)}
            onClose={onClose}
          />
        ) : (
          <ScheduleList conv={conv} list={list} full={full} onEdit={setEditing} onClose={onClose} />
        )}
      </div>
    </div>
  )
}

/** 0.8.46：この会話の予定の一覧 */
function ScheduleList({ conv, list, full, onEdit, onClose }: { conv: Conversation; list: Schedule[]; full: boolean; onEdit: (id: string) => void; onClose: () => void }) {
  const g = t.schedule
  const now = Date.now()
  return (
    <>
      <p className="small">{g.listIntro}</p>
      <More summary={g.notesTitle}>
        <ul className="schedule-notes">
          {g.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </More>
      {list.length === 0 ? (
        <p className="small muted">{g.empty}</p>
      ) : (
        <ul className="schedule-list">
          {list.map((s) => {
            const next = nextRun(s, now)
            return (
              <li key={s.id} className={s.enabled ? 'schedule-item' : 'schedule-item off'}>
                <div className="schedule-item-main">
                  <strong>{scheduleLabel(s)}</strong>
                  <span className="small muted">
                    {scheduleWhen(s)}
                    {s.mail ? `${g.sep}${g.mailBadge}` : ''}
                    {s.enabled ? '' : `${g.sep}${g.off}`}
                  </span>
                  <span className="small muted">
                    {next ? g.next(whenText(next)) : g.noNext}
                    {s.last && <> {s.last.result === 'started' ? g.lastStarted(whenText(s.last.at)) : g.lastSkipped(whenText(s.last.at), g.reasons[s.last.reason ?? 'busy'])}</>}
                  </span>
                </div>
                <div className="schedule-item-actions">
                  <button type="button" onClick={() => onEdit(s.id)}>
                    {g.edit}
                  </button>
                  {s.text.trim() !== '' && (
                    <button type="button" title={g.runNowHint} onClick={() => runScheduleNow(conv.id, s.id)}>
                      {g.runNow}
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {list.length >= SCHEDULES_MAX && <p className="small warning">{g.full(SCHEDULES_MAX)}</p>}
      <div className="dialog-actions">
        <button type="button" className="primary" disabled={full} onClick={() => onEdit('new')}>
          {g.add}
        </button>
        <button type="button" onClick={onClose}>
          {t.common.close}
        </button>
      </div>
    </>
  )
}

/** 予定を1つ決める・変える（s が無ければ、新しい予定） */
function ScheduleEditor({ conv, s, initial, onSaved, onBack, onClose }: { conv: Conversation; s?: Schedule; initial?: ScheduleDraft; onSaved: () => void; onBack: () => void; onClose: () => void }) {
  const conversations = useApp((st) => st.conversations)
  const [name, setName] = useState(s?.name ?? '')
  const [enabled, setEnabled] = useState(initial ? true : (s?.enabled ?? true))
  const [times, setTimes] = useState<string[]>(initial?.times ?? s?.times ?? ['08:00'])
  const [draft, setDraft] = useState('12:00')
  const [start, setStart] = useState(initial?.times[0] ?? s?.times[0] ?? '09:00')
  const [hours, setHours] = useState(3)
  const [days, setDays] = useState<number[]>(initial?.days ?? s?.days ?? [1, 2, 3, 4, 5])
  const [text, setText] = useState(initial?.text ?? s?.text ?? '')
  const [target, setTarget] = useState<'here' | 'new'>(s?.target ?? 'here')
  const [autoApprove, setAutoApprove] = useState(s?.autoApprove === true)
  const [mailOn, setMailOn] = useState(!!s?.mail)
  const [mailboxId, setMailboxId] = useState(s?.mail?.mailboxId ?? '')
  const [mailMax, setMailMax] = useState(s?.mail?.max ?? SCHEDULE_MAIL_DEFAULT)
  const [skipEmpty, setSkipEmpty] = useState(s?.mail?.skipEmpty ?? true)
  const mailboxes = useMailboxes()
  const planned = resolveMode(conv.mode, conv.seats.length) === 'manager' || s?.autoApprove === true
  const g = t.schedule
  const toggleDay = (d: number): void => setDays((list) => (list.includes(d) ? list.filter((x) => x !== d) : [...list, d].sort()))
  // 受け箱が1つだけなら、それを選んでおく
  useEffect(() => {
    if (!mailboxId && mailboxes?.length === 1) setMailboxId(mailboxes[0].id)
  }, [mailboxes, mailboxId])
  const clean = cleanTimes(times)
  const mailReady = !mailOn || mailboxId !== ''
  const ready = clean.length > 0 && days.length > 0 && text.trim() !== '' && mailReady
  const next = s ? nextRun(s, Date.now()) : undefined
  const save = (): void => {
    if (!ready) return
    setSchedule(conv.id, s?.id, {
      ...(name.trim() ? { name: name.trim().slice(0, SCHEDULE_NAME_MAX) } : {}),
      enabled,
      text: text.slice(0, SCHEDULE_TEXT_MAX),
      times: clean,
      days,
      target,
      ...(planned && autoApprove ? { autoApprove: true } : {}),
      ...(mailOn ? { mail: { mailboxId, max: mailMax, skipEmpty } } : {}),
    })
    onSaved()
  }
  const exists = (id: string): boolean => conversations.some((c) => c.id === id)
  return (
    <>
      <h3>{s ? scheduleLabel(s) : g.newTitle}</h3>
      <label className="small">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> {g.enabled}
      </label>
      <label className="small schedule-row">
        <span>{g.name}</span>
        <input type="text" value={name} placeholder={g.namePlaceholder} maxLength={SCHEDULE_NAME_MAX} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="schedule-row small" role="group" aria-label={g.time}>
        <span>{g.time}</span>
        {clean.map((time) => (
          <span key={time} className="schedule-time">
            {time}
            <button type="button" className="icon" title={g.removeTime(time)} aria-label={g.removeTime(time)} onClick={() => setTimes(clean.filter((x) => x !== time))}>
              ×
            </button>
          </span>
        ))}
      </div>
      <div className="schedule-row small">
        <input type="time" value={draft} aria-label={g.addTime} onChange={(e) => setDraft(e.target.value)} />
        <button type="button" disabled={clean.length >= SCHEDULE_TIMES_MAX || !/^\d\d:\d\d$/.test(draft)} onClick={() => setTimes(cleanTimes([...clean, draft]))}>
          {g.addTime}
        </button>
        <span className="muted">{g.timesHint}</span>
      </div>
      <div className="schedule-row small">
        <span>{g.every}</span>
        <label>
          {g.everyStart} <input type="time" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <select value={hours} aria-label={g.everyHours(hours)} onChange={(e) => setHours(Number(e.target.value))}>
          {HOURS.map((h) => (
            <option key={h} value={h}>
              {g.everyHours(h)}
            </option>
          ))}
        </select>
        <button type="button" disabled={!/^\d\d:\d\d$/.test(start)} onClick={() => setTimes(everyHours(start, hours))}>
          {g.everyApply}
        </button>
      </div>
      <div className="schedule-row small" role="group" aria-label={g.daysLabel}>
        <span>{g.daysLabel}</span>
        {ALL_DAYS.map((d) => (
          <label key={d}>
            <input type="checkbox" checked={days.includes(d)} onChange={() => toggleDay(d)} /> {g.days[d]}
          </label>
        ))}
      </div>
      <div className="schedule-row small" role="radiogroup" aria-label={g.target}>
        <span>{g.target}</span>
        <label>
          <input type="radio" name="schedule-target" checked={target === 'here'} onChange={() => setTarget('here')} /> {g.targetHere}
        </label>
        <label>
          <input type="radio" name="schedule-target" checked={target === 'new'} onChange={() => setTarget('new')} /> {g.targetNew}
        </label>
      </div>
      {planned && (
        <div className="small">
          <label>
            <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} /> {g.autoApprove}
          </label>
          <div className="muted">{g.autoApproveHint}</div>
        </div>
      )}
      <div className="small schedule-mail">
        <label>
          <input type="checkbox" checked={mailOn} onChange={(e) => setMailOn(e.target.checked)} /> {g.mailUse}
        </label>
        <div className="muted">{g.mailHint}</div>
        {mailOn &&
          (mailboxes && mailboxes.length === 0 ? (
            <p className="warning">{t.watch.noMailbox}</p>
          ) : (
            <>
              <label className="schedule-row">
                <span>{t.watch.mailbox}</span>
                <select value={mailboxId} onChange={(e) => setMailboxId(e.target.value)}>
                  <option value="">—</option>
                  {(mailboxes ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label || m.user}
                    </option>
                  ))}
                </select>
              </label>
              <label className="schedule-row">
                <span>{g.mailMax}</span>
                <select value={mailMax} onChange={(e) => setMailMax(Number(e.target.value))}>
                  {[...new Set([...MAIL_COUNTS, mailMax])]
                    .sort((a, b) => a - b)
                    .map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                <input type="checkbox" checked={skipEmpty} onChange={(e) => setSkipEmpty(e.target.checked)} /> {g.mailSkipEmpty}
              </label>
            </>
          ))}
      </div>
      <label className="small schedule-text">
        {g.text}
        <textarea rows={4} value={text} maxLength={SCHEDULE_TEXT_MAX} placeholder={mailOn ? g.mailTextPlaceholder : g.textPlaceholder} onChange={(e) => setText(e.target.value)} />
      </label>
      {s && (
        <div className="small muted">
          {next ? g.next(whenText(next)) : g.noNext}
          {s.last && <div>{s.last.result === 'started' ? g.lastStarted(whenText(s.last.at)) : g.lastSkipped(whenText(s.last.at), g.reasons[s.last.reason ?? 'busy'])}</div>}
        </div>
      )}
      {s?.last?.error && <p className="small warning">{s.last.error}</p>}
      {s?.history && s.history.length > 0 && (
        <details className="small schedule-history">
          <summary>{g.history}</summary>
          <ul>
            {s.history.map((h, i) => (
              <li key={`${h.at}-${i}`}>
                {h.result === 'started' ? g.historyStarted(whenText(h.at)) : g.historySkipped(whenText(h.at), g.reasons[h.reason ?? 'busy'])}
                {h.manual ? g.manual : ''}
                {h.mails !== undefined ? g.mails(h.mails) : ''}
                {h.convId && exists(h.convId) && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="link"
                      onClick={() => {
                        selectConversation(h.convId!)
                        onClose()
                      }}
                    >
                      {g.openRun}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!ready && !(mailOn && mailboxes?.length === 0) && <p className="small warning">{mailReady ? g.need : g.mailNeed}</p>}
      <div className="dialog-actions">
        <button type="button" className="primary" disabled={!ready} onClick={save}>
          {g.save}
        </button>
        {s && s.text.trim() !== '' && (
          <button type="button" title={g.runNowHint} onClick={() => runScheduleNow(conv.id, s.id)}>
            {g.runNow}
          </button>
        )}
        {s && (
          <button
            type="button"
            className="danger"
            onClick={() => {
              setSchedule(conv.id, s.id, null)
              onBack()
            }}
          >
            {g.remove}
          </button>
        )}
        <button type="button" onClick={onBack}>
          {g.back}
        </button>
      </div>
    </>
  )
}
