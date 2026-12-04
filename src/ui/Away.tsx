import { useState } from 'react'
import { t } from '../i18n'
import { markAwaySeen, selectConversation, useApp } from '../app/client'
import { awayItems, awaySeeable, type AwayItem } from '../app/away'
import { fmtCost } from './format'

// 0.6.65：留守のあいだに（自動で動いた回のまとめ）。上の帯に数を出し、押すと一覧。「見たことにする」まで残る

const pad = (n: number): string => String(n).padStart(2, '0')
const whenText = (ms: number): string => {
  const d = new Date(ms)
  return t.schedule.when(d.getMonth() + 1, d.getDate(), t.schedule.days[d.getDay()], `${pad(d.getHours())}:${pad(d.getMinutes())}`)
}
const ids = (items: AwayItem[]) => items.map((i) => ({ convId: i.convId, runId: i.runId }))

export function AwayNotice() {
  const conversations = useApp((s) => s.conversations)
  const [open, setOpen] = useState(false)
  const items = awayItems(conversations)
  if (items.length === 0) return null
  const waiting = items.filter((i) => i.needsYou).length
  const seeable = awaySeeable(items)
  return (
    <>
      <div className={`news-banner${waiting > 0 ? ' warn' : ''}`} role="status">
        <span>
          {waiting > 0 ? '⚠' : '✓'} {t.away.banner(items.length, waiting)}
        </span>
        <button type="button" onClick={() => setOpen(true)}>
          {t.away.open}
        </button>
        {seeable.length > 0 && (
          <button type="button" onClick={() => markAwaySeen(ids(seeable))}>
            {t.away.seen}
          </button>
        )}
      </div>
      {open && <AwayDialog items={items} onClose={() => setOpen(false)} />}
    </>
  )
}

function AwayDialog({ items, onClose }: { items: AwayItem[]; onClose: () => void }) {
  const a = t.away
  const seeable = awaySeeable(items)
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={a.title} onClick={(e) => e.stopPropagation()}>
        <h2>{a.title}</h2>
        <p className="small muted">{a.intro}</p>
        <ul className="away-list">
          {items.map((i) => (
            <li key={i.runId} className={i.needsYou ? 'away-item needs' : 'away-item'}>
              <div className="small">
                <strong>{i.convTitle}</strong>
                <span className="muted">
                  {' '}
                  {whenText(i.at)}{t.schedule.sep}{a.trigger[i.trigger]}
                </span>
              </div>
              {i.request && <div className="small away-request">{i.request}</div>}
              <div className="small muted">
                {t.run.status[i.status]}
                {i.unfinished > 0 ? `${t.schedule.sep}${a.left(i.unfinished)}` : ''}
                {i.costUsd > 0 ? `${t.schedule.sep}${a.cost(fmtCost(i.costUsd))}` : ''}
                {i.needsYou ? <strong className="away-needs">{t.schedule.sep}{a.needsYou}</strong> : null}
              </div>
              <div className="away-actions">
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    selectConversation(i.convId)
                    onClose()
                  }}
                >
                  {a.openRun}
                </button>
                {i.status !== 'running' && (
                  <button type="button" className="link" onClick={() => markAwaySeen(ids([i]))}>
                    {a.seen}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
        <div className="dialog-actions">
          {seeable.length > 0 && (
            <button
              type="button"
              onClick={() => {
                markAwaySeen(ids(seeable))
                onClose()
              }}
            >
              {a.seenAll}
            </button>
          )}
          <button type="button" onClick={onClose}>
            {a.close}
          </button>
        </div>
      </div>
    </div>
  )
}
