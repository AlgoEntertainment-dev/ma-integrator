import { useState } from 'react'
import { t } from '../i18n'
import { runScheduleNow, selectConversation, setSchedule, useApp } from '../app/client'
import { ALL_DAYS, cleanTimes, everyHours, nextRun, SCHEDULE_TEXT_MAX, SCHEDULE_TIMES_MAX } from '../app/schedule'
import { resolveMode } from '../engine'
import { parseScheduleText, type ScheduleDraft } from '../app/scheduleText'
import type { Conversation } from '../app/types'
import { Icon } from './icons'
import { WatchPanel } from './Watch'

// 0.6.24：決まった時間に動かす（会話の上の帯の「⏰」）。その時刻に、決めた依頼を、この会話に送る。
// 0.6.42：1日に何回も（時刻をいくつも・何時間ごと）・送る先（この会話／毎回新しい会話）・回の履歴・今すぐ動かす
// 0.6.64：計画を自動で承認する（マネージャー型・並列の会話でだけ出す。オンにしてあれば、方式を変えても出す）
// 0.6.65：入力欄の文から読み取った予定（initial）で開ける。決めたら onSaved
// 0.6.65：同じ画面に「出来事で動かす」のタブ（決まった送り主のメール・新しい Issue・CI の失敗）

const pad = (n: number): string => String(n).padStart(2, '0')
const whenText = (ms: number): string => {
  const d = new Date(ms)
  return t.schedule.when(d.getMonth() + 1, d.getDate(), t.schedule.days[d.getDay()], `${pad(d.getHours())}:${pad(d.getMinutes())}`)
}
const HOURS = [1, 2, 3, 4, 6, 8, 12]

/** 予定の短い言い方（「毎日 09:00」「平日 18:30・21:00」「月・木 15:00」） */
export function scheduleWhen(draft: Pick<ScheduleDraft, 'times' | 'days'>): string {
  const g = t.schedule
  const days = draft.days.length === 7 ? g.everyDay : draft.days.join() === '1,2,3,4,5' ? g.weekdays : draft.days.join() === '0,6' ? g.weekends : draft.days.map((d) => g.days[d]).join(g.sep)
  const times = draft.times.length > 4 ? `${draft.times.slice(0, 3).join(g.sep)} ${g.more(draft.times.length - 3)}` : draft.times.join(g.sep)
  return `${days} ${times}`
}

/** 0.6.65：入力欄の文が、決まった時間の頼みに読めるとき、入力欄の上に出す（押すと、予定の画面を、中身を入れて開く） */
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

export function ScheduleButton({ conv }: { conv: Conversation }) {
  const [open, setOpen] = useState(false)
  const s = conv.schedule
  const on = s?.enabled === true
  const watching = conv.watch?.enabled === true
  const label = on ? `${s!.times[0]}${s!.times.length > 1 ? ` ${t.schedule.more(s!.times.length - 1)}` : ''}` : watching ? t.watch.buttonOn : t.schedule.button
  return (
    <>
      <button type="button" className={`hdr-btn${on || watching ? ' on schedule-on' : ''}`} title={t.schedule.buttonHint} onClick={() => setOpen(true)}>
        <Icon name="clock" />
        {label}
      </button>
      {open && <ScheduleDialog conv={conv} onClose={() => setOpen(false)} />}
    </>
  )
}

export function ScheduleDialog({ conv, onClose, initial, onSaved }: { conv: Conversation; onClose: () => void; initial?: ScheduleDraft; onSaved?: () => void }) {
  const s = conv.schedule
  const conversations = useApp((st) => st.conversations)
  const [enabled, setEnabled] = useState(initial ? true : (s?.enabled ?? true))
  const [times, setTimes] = useState<string[]>(initial?.times ?? s?.times ?? ['08:00'])
  const [draft, setDraft] = useState('12:00')
  const [start, setStart] = useState(initial?.times[0] ?? s?.times[0] ?? '09:00')
  const [hours, setHours] = useState(3)
  const [days, setDays] = useState<number[]>(initial?.days ?? s?.days ?? [1, 2, 3, 4, 5])
  const [text, setText] = useState(initial?.text ?? s?.text ?? '')
  const [target, setTarget] = useState<'here' | 'new'>(s?.target ?? 'here')
  const [autoApprove, setAutoApprove] = useState(s?.autoApprove === true)
  const planned = resolveMode(conv.mode, conv.seats.length) === 'manager' || s?.autoApprove === true
  const g = t.schedule
  const toggleDay = (d: number): void => setDays((list) => (list.includes(d) ? list.filter((x) => x !== d) : [...list, d].sort()))
  const clean = cleanTimes(times)
  const ready = clean.length > 0 && days.length > 0 && text.trim() !== ''
  const next = s ? nextRun(s, Date.now()) : undefined
  const save = (): void => {
    if (!ready) return
    setSchedule(conv.id, { enabled, text: text.slice(0, SCHEDULE_TEXT_MAX), times: clean, days, target, ...(planned && autoApprove ? { autoApprove: true } : {}) })
    onSaved?.()
    onClose()
  }
  const exists = (id: string): boolean => conversations.some((c) => c.id === id)
  const [tab, setTab] = useState<'time' | 'event'>(!initial && !s && conv.watch ? 'event' : 'time')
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
        ) : (
          <>
        <p className="small">{g.intro}</p>
        {initial && s && <p className="small warning">{g.fromTextReplace}</p>}
        <ul className="small schedule-notes">
          {g.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
        <label className="small">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> {g.enabled}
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
        <label className="small schedule-text">
          {g.text}
          <textarea rows={4} value={text} maxLength={SCHEDULE_TEXT_MAX} placeholder={g.textPlaceholder} onChange={(e) => setText(e.target.value)} />
        </label>
        {s && (
          <div className="small muted">
            {next ? g.next(whenText(next)) : g.noNext}
            {s.last && <div>{s.last.result === 'started' ? g.lastStarted(whenText(s.last.at)) : g.lastSkipped(whenText(s.last.at), g.reasons[s.last.reason ?? 'busy'])}</div>}
          </div>
        )}
        {s?.history && s.history.length > 0 && (
          <details className="small schedule-history">
            <summary>{g.history}</summary>
            <ul>
              {s.history.map((h, i) => (
                <li key={`${h.at}-${i}`}>
                  {h.result === 'started' ? g.historyStarted(whenText(h.at)) : g.historySkipped(whenText(h.at), g.reasons[h.reason ?? 'busy'])}
                  {h.manual ? g.manual : ''}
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
        {!ready && <p className="small warning">{g.need}</p>}
        <div className="dialog-actions">
          <button type="button" className="primary" disabled={!ready} onClick={save}>
            {g.save}
          </button>
          {s && s.text.trim() !== '' && (
            <button type="button" title={g.runNowHint} onClick={() => runScheduleNow(conv.id)}>
              {g.runNow}
            </button>
          )}
          {s && (
            <button
              type="button"
              className="danger"
              onClick={() => {
                setSchedule(conv.id, null)
                onClose()
              }}
            >
              {g.remove}
            </button>
          )}
          <button type="button" onClick={onClose}>
            {t.common.close}
          </button>
        </div>
          </>
        )}
      </div>
    </div>
  )
}
