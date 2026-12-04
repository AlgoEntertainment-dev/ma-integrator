import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { checkWatchNow, selectConversation, setWatch, useApp } from '../app/client'
import { WATCH_KINDS, WATCH_TEXT_MAX, watchProblem, type WatchKind } from '../app/watch'
import { resolveMode } from '../engine'
import type { Conversation } from '../app/types'
import { getVault, vaultAvailable, type VaultMailbox } from '../platform/vault'
import { More } from './More'

// 0.6.65：出来事で動かす（「自動で動かす」の画面の、2つ目のタブ）。決まった送り主のメール・新しい Issue・CI の失敗。
// アプリが 5 分ごとに確かめ、新しい出来事があれば、決めた依頼に、その中身を添えて送る

const pad = (n: number): string => String(n).padStart(2, '0')
const whenText = (ms: number): string => {
  const d = new Date(ms)
  return t.schedule.when(d.getMonth() + 1, d.getDate(), t.schedule.days[d.getDay()], `${pad(d.getHours())}:${pad(d.getMinutes())}`)
}

/** 0.8.46：「保管したログイン」の受け箱（読めないときは空。読むまでは null） */
export function useMailboxes(): VaultMailbox[] | null {
  const [mailboxes, setMailboxes] = useState<VaultMailbox[] | null>(null)
  useEffect(() => {
    if (!vaultAvailable()) return setMailboxes([])
    getVault()
      .then((v) => setMailboxes(v.mailboxes))
      .catch(() => setMailboxes([]))
  }, [])
  return mailboxes
}

export function WatchPanel({ conv, onClose }: { conv: Conversation; onClose: () => void }) {
  const w = conv.watch
  const g = t.watch
  const conversations = useApp((st) => st.conversations)
  const [enabled, setEnabled] = useState(w?.enabled ?? true)
  const [kind, setKind] = useState<WatchKind>(w?.kind ?? 'mail')
  const [mailboxId, setMailboxId] = useState(w?.mailboxId ?? '')
  const [sender, setSender] = useState(w?.sender ?? '')
  const [subject, setSubject] = useState(w?.subject ?? '')
  const [label, setLabel] = useState(w?.label ?? '')
  const [branch, setBranch] = useState(w?.branch ?? '')
  const [text, setText] = useState(w?.text ?? '')
  const [target, setTarget] = useState<'here' | 'new'>(w?.target ?? 'here')
  const [autoApprove, setAutoApprove] = useState(w?.autoApprove === true)
  const mailboxes = useMailboxes()
  const planned = resolveMode(conv.mode, conv.seats.length) === 'manager' || w?.autoApprove === true

  // 受け箱が1つだけなら、それを選んでおく
  useEffect(() => {
    if (!mailboxId && mailboxes?.length === 1) setMailboxId(mailboxes[0].id)
  }, [mailboxes, mailboxId])

  const problem = watchProblem({ kind, text, mailboxId, sender })
  const save = (): void => {
    if (problem) return
    setWatch(conv.id, {
      enabled,
      kind,
      text: text.slice(0, WATCH_TEXT_MAX),
      ...(kind === 'mail' ? { mailboxId, sender: sender.trim(), ...(subject.trim() ? { subject: subject.trim() } : {}) } : {}),
      ...(kind === 'issue' && label.trim() ? { label: label.trim() } : {}),
      ...(kind === 'ci' && branch.trim() ? { branch: branch.trim() } : {}),
      target,
      ...(planned && autoApprove ? { autoApprove: true } : {}),
    })
    onClose()
  }
  const exists = (id: string): boolean => conversations.some((c) => c.id === id)
  return (
    <>
      <p className="small">{g.intro}</p>
      <More summary={t.schedule.notesTitle}>
        <ul className="schedule-notes">
          {g.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </More>
      <label className="small">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> {g.enabled}
      </label>
      <div className="schedule-row small" role="radiogroup" aria-label={g.kind}>
        <span>{g.kind}</span>
        {WATCH_KINDS.map((k) => (
          <label key={k}>
            <input type="radio" name="watch-kind" checked={kind === k} onChange={() => setKind(k)} /> {g.kinds[k]}
          </label>
        ))}
      </div>
      <More summary={g.kindsTitle}>{g.kindsNote}</More>
      {kind === 'mail' && (
        <>
          {mailboxes && mailboxes.length === 0 ? (
            <p className="small warning">{g.noMailbox}</p>
          ) : (
            <label className="small schedule-row">
              <span>{g.mailbox}</span>
              <select value={mailboxId} onChange={(e) => setMailboxId(e.target.value)}>
                <option value="">—</option>
                {(mailboxes ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label || m.user}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="small schedule-row">
            <span>{g.sender}</span>
            <input type="text" value={sender} placeholder={g.senderPlaceholder} maxLength={200} onChange={(e) => setSender(e.target.value)} />
          </label>
          <label className="small schedule-row">
            <span>{g.subject}</span>
            <input type="text" value={subject} maxLength={100} onChange={(e) => setSubject(e.target.value)} />
          </label>
        </>
      )}
      {kind !== 'mail' && <p className="small muted">{g.githubNote}</p>}
      {kind === 'issue' && (
        <label className="small schedule-row">
          <span>{g.label}</span>
          <input type="text" value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} />
        </label>
      )}
      {kind === 'ci' && (
        <>
          <p className="small muted">{g.ciNote}</p>
          <label className="small schedule-row">
            <span>{g.branch}</span>
            <input type="text" value={branch} placeholder="main" maxLength={200} onChange={(e) => setBranch(e.target.value)} />
          </label>
        </>
      )}
      <div className="schedule-row small" role="radiogroup" aria-label={t.schedule.target}>
        <span>{t.schedule.target}</span>
        <label>
          <input type="radio" name="watch-target" checked={target === 'here'} onChange={() => setTarget('here')} /> {t.schedule.targetHere}
        </label>
        <label>
          <input type="radio" name="watch-target" checked={target === 'new'} onChange={() => setTarget('new')} /> {t.schedule.targetNew}
        </label>
      </div>
      {planned && (
        <div className="small">
          <label>
            <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} /> {t.schedule.autoApprove}
          </label>
          <div className="muted">{t.schedule.autoApproveHint}</div>
        </div>
      )}
      <label className="small schedule-text">
        {g.text}
        <textarea rows={4} value={text} maxLength={WATCH_TEXT_MAX} placeholder={g.textPlaceholder[kind]} onChange={(e) => setText(e.target.value)} />
      </label>
      {w && (
        <div className="small muted">
          <div>{w.checkedAt ? g.checked(whenText(w.checkedAt)) : g.notYet}</div>
          {w.primedAt !== undefined && !w.history?.length && <div>{g.primed}</div>}
          {w.waiting && <div>{g.waiting(t.schedule.reasons[w.waiting] ?? w.waiting)}</div>}
        </div>
      )}
      {w?.error && <p className="small warning">{w.error}</p>}
      {w?.history && w.history.length > 0 && (
        <details className="small schedule-history">
          <summary>{g.history}</summary>
          <ul>
            {w.history.map((h, i) => (
              <li key={`${h.at}-${i}`}>
                {g.historyItem(whenText(h.at), h.events.join(t.schedule.sep))}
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
      {problem && <p className="small warning">{g.need[problem]}</p>}
      <div className="dialog-actions">
        <button type="button" className="primary" disabled={!!problem} onClick={save}>
          {g.save}
        </button>
        {w?.enabled && (
          <button type="button" title={g.checkNowHint} onClick={() => checkWatchNow(conv.id)}>
            {g.checkNow}
          </button>
        )}
        {w && (
          <button
            type="button"
            className="danger"
            onClick={() => {
              setWatch(conv.id, null)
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
  )
}
