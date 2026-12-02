import { useState } from 'react'
import { isAgentSeat } from '../engine'
import { t } from '../i18n'
import { fixPr, openLink, pushPr, refreshPr, setPrAutoFix, useApp } from '../app/client'
import { AUTO_FIX_MAX, fixRequest, githubServer } from '../app/pullRequest'
import type { Conversation, RunRecord } from '../app/types'

// 0.6.0（D）：「PR にする」ボタンと、PR の様子（CI・レビューのコメント・直してもらう・送り直す）

export function MakePrButton({ conv, run }: { conv: Conversation; run: RunRecord }) {
  const servers = useApp((s) => s.mcp)
  const github = githubServer(servers)
  return (
    <button disabled={!github} title={github ? t.pr.makeHint : t.pr.needServer} onClick={() => pushPr(conv.id, run.id)}>
      {t.pr.make}
    </button>
  )
}

export function PrPanel({ conv, run }: { conv: Conversation; run: RunRecord }) {
  const pr = run.pr
  // 直してもらう作業者：この実行で、エージェントの作業をした席（計画の順）
  const seats = [...new Set((run.plan?.tasks ?? []).filter((task) => !task.fix).map((task) => task.seatId))]
    .map((id) => conv.seats.find((s) => s.id === id))
    .filter((s): s is NonNullable<typeof s> => !!s && isAgentSeat(s))
  const [seatId, setSeatId] = useState(seats[0]?.id ?? '')
  if (!pr) return null
  const ask = fixRequest(pr)
  const closed = pr.state === 'merged' || pr.state === 'closed'
  return (
    <div className="pr-panel small" role="region" aria-label={t.pr.title(pr.number)}>
      <div className="pr-head">
        <strong>{t.pr.title(pr.number)}</strong> <span className="muted">{`${pr.owner}/${pr.repo} ${pr.branch} → ${pr.base}`}</span>{' '}
        {pr.url && (
          <button className="link" onClick={() => openLink(pr.url!)}>
            {t.pr.open}
          </button>
        )}
      </div>
      {pr.state === 'merged' && <p>✓ {t.pr.merged}</p>}
      {pr.state === 'closed' && <p className="muted">{t.pr.closed}</p>}
      <div className={`pr-ci ${pr.ci}`}>{t.pr.ci[pr.ci]}</div>
      {pr.checks.length > 0 && (
        <ul className="pr-checks">
          {pr.checks.map((c, i) => (
            <li key={`${c.name}-${i}`} className={c.state}>
              {c.name}{t.common.colon}{c.state}
              {c.description ? `${t.common.paren(c.description)}` : ''}
            </li>
          ))}
        </ul>
      )}
      <div className="muted">{pr.comments.length > 0 ? t.pr.comments(pr.comments.length) : t.pr.noComments}</div>
      {pr.comments.length > 0 && (
        <ul className="pr-comments">
          {pr.comments.map((c) => (
            <li key={c.id} className={(pr.asked ?? []).includes(c.id) ? 'asked' : ''}>
              <span className="muted">
                {c.path ? `${c.path}${c.line ? `:${c.line}` : ''}` : ''} {c.user ? `${t.common.paren(c.user)}` : ''}
              </span>{' '}
              {c.body}
            </li>
          ))}
        </ul>
      )}
      {pr.fixing && <p className="muted">{t.pr.fixing}</p>}
      {pr.error && (
        <p className="warning" role="alert">
          {pr.error}
        </p>
      )}
      {!closed && (
        <div className="plan-actions">
          {ask && seats.length > 0 && (
            <>
              <label>
                {t.pr.fixTo}{' '}
                <select value={seatId} onChange={(e) => setSeatId(e.target.value)}>
                  {seats.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <button className="primary" disabled={run.status === 'running' || !seatId} onClick={() => fixPr(conv.id, run.id, seatId)}>
                {t.pr.fix}
              </button>
            </>
          )}
          <button disabled={pr.busy || run.status === 'running'} onClick={() => pushPr(conv.id, run.id)}>
            {pr.busy ? t.pr.busy : t.pr.update}
          </button>
          <button disabled={pr.busy} onClick={() => refreshPr(conv.id, run.id)}>
            {t.pr.refresh}
          </button>
        </div>
      )}
      {!closed && seats.length > 0 && (
        <div className="plan-actions" title={t.pr.autoFixHint}>
          <label>
            <input
              type="checkbox"
              checked={!!pr.autoFix}
              disabled={!seatId}
              onChange={(e) => setPrAutoFix(conv.id, run.id, e.target.checked ? (pr.autoFix?.seatId ?? seatId) : null, pr.autoFix?.max)}
            />{' '}
            {t.pr.autoFix}
          </label>
          {pr.autoFix && (
            <>
              <select value={pr.autoFix.seatId} aria-label={t.pr.fixTo} onChange={(e) => setPrAutoFix(conv.id, run.id, e.target.value, pr.autoFix!.max)}>
                {seats.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <select value={pr.autoFix.max} aria-label={t.pr.autoFixMax(pr.autoFix.max)} onChange={(e) => setPrAutoFix(conv.id, run.id, pr.autoFix!.seatId, Number(e.target.value))}>
                {AUTO_FIX_MAX.map((n) => (
                  <option key={n} value={n}>
                    {t.pr.autoFixMax(n)}
                  </option>
                ))}
              </select>
              <span className="muted">{t.pr.autoFixUsed(pr.autoFix.used, pr.autoFix.max)}</span>
            </>
          )}
        </div>
      )}
      <div className="muted">
        {t.pr.pushes(pr.pushes)}
        {pr.checkedAt ? ` ${t.pr.checked(new Date(pr.checkedAt).toLocaleTimeString())}` : ''}
      </div>
    </div>
  )
}
