import { useEffect, useMemo, useState } from 'react'
import { AGENT_LABEL, estimateContextTokens, isUnlimited, resolveMode, sumTotals, viewForMode, type AgentKind, type Seat } from '../engine'
import { localLabel, t } from '../i18n'
import { saveFile, useApp } from '../app/client'
import { budgetOf } from '../app/limits'
import { modelInfoFor } from '../app/selectors'
import type { Conversation } from '../app/types'
import { COST_GROUPS, costCsv, costRows, dayKey, liveQuotas, quotaViews, toolCostRows, type CostGroup } from '../app/usage'
import { PROVIDER_META } from '../providers'
import { fmtCost, fmtNum } from './format'
import { Icon } from './icons'

// 0.6.17：使った量と費用の画面。
// - この会話：席ごとの、次の呼び出しの入力の見込み（コンテキストの上限に対して）・回数・費用・予算と、0.6.14 の知らせ
// - 契約の枠：Claude Code・Codex CLI が出力に出した知らせだけ（ログインの情報は読まない）。無ければ「分からない」
// - 費用の内訳：全部の会話を、会話・席・会社・モデル・日・月でまとめる。CSV に保存できる

type Tab = 'conv' | 'quota' | 'cost'
type Period = 'all' | 'month' | 'd30' | 'd7'

const periodStart = (p: Period, now = Date.now()): number | undefined => {
  if (p === 'all') return undefined
  if (p === 'month') {
    const d = new Date(now)
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
  }
  return now - (p === 'd30' ? 30 : 7) * 24 * 3600 * 1000
}

const providerLabel = (id: string): string | undefined => {
  const meta = PROVIDER_META.find((p) => p.id === id)
  return meta ? localLabel(meta.label) : undefined
}

const toolName = (kind: string): string => (kind in AGENT_LABEL ? AGENT_LABEL[kind as AgentKind] : kind)

/** 戻る時刻を短く（今日なら時刻だけ） */
const resetTime = (sec: number, now: number): string => {
  const d = new Date(sec * 1000)
  const sameDay = new Date(now).toDateString() === d.toDateString()
  return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/**
 * 0.6.36：左の一覧の下に、いつも出す「契約の残り」。CLI が出力に出した知らせだけ（ログインの情報は読まない）。
 * 分かったものが無ければ、何も出さない
 */
export function QuotaMeter() {
  const conversations = useApp((s) => s.conversations)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const list = useMemo(() => liveQuotas(conversations, now), [conversations, now])
  if (list.length === 0) return null
  const m = t.usage.meter
  return (
    <div className="quota-meter small" title={m.hint}>
      <div className="muted">{m.title}</div>
      {list.map((q) => {
        const left = q.utilization !== undefined ? Math.max(0, Math.round((1 - q.utilization) * 100)) : undefined
        const state = q.status === 'rejected' ? m.reached : left !== undefined ? m.left(left) : q.status === 'allowed_warning' ? m.near : m.ok
        return (
          <div key={q.kind} className={`quota-row${q.status === 'rejected' ? ' quota-out' : ''}`}>
            <span className="quota-name">{toolName(q.kind)}</span>
            {left !== undefined && <meter min={0} max={100} low={20} optimum={100} value={left} aria-label={m.left(left)} />}
            <span>{state}</span>
            {q.resetsAt !== undefined && <span className="muted">{m.resets(resetTime(q.resetsAt, now))}</span>}
          </div>
        )
      })}
    </div>
  )
}

/** 会話の上の帯の、費用のボタン（押すと、使った量と費用の画面） */
export function UsageButton({ conv }: { conv: Conversation }) {
  const [open, setOpen] = useState(false)
  const totals = sumTotals(conv.entries)
  return (
    <>
      <button type="button" className="hdr-btn cost-button" title={t.usage.buttonHint} onClick={() => setOpen(true)}>
        <Icon name="usage" />
        {totals.calls > 0 ? fmtCost(totals.costUsd, totals.estimatedCalls > 0) : t.usage.button}
      </button>
      {open && <UsageDialog conv={conv} onClose={() => setOpen(false)} />}
    </>
  )
}

export function UsageDialog({ conv, onClose }: { conv: Conversation; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('conv')
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog wide usage-dialog" role="dialog" aria-modal="true" aria-label={t.usage.title} onClick={(e) => e.stopPropagation()}>
        <h2>{t.usage.title}</h2>
        <div className="usage-tabs" role="tablist">
          {(['conv', 'quota', 'cost'] as Tab[]).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'terminal-tab active' : 'terminal-tab'} onClick={() => setTab(k)}>
              {t.usage.tabs[k]}
            </button>
          ))}
        </div>
        {tab === 'conv' && <ConvUsage conv={conv} />}
        {tab === 'quota' && <QuotaUsage />}
        {tab === 'cost' && <CostUsage />}
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            {t.usage.close}
          </button>
        </div>
      </div>
    </div>
  )
}

/** この会話：席ごとのコンテキストの見込み・回数・費用、予算、0.6.14 の知らせ */
function ConvUsage({ conv }: { conv: Conversation }) {
  const models = useApp((s) => s.models)
  const view = viewForMode(resolveMode(conv.mode, conv.seats.length))
  const totals = sumTotals(conv.entries)
  const budget = budgetOf(conv)
  const watches = conv.runs.flatMap((r) => (r.watch ?? []).map((w) => ({ run: r, w }))).slice(-5)
  const row = (seat: Seat) => {
    const limit = modelInfoFor(seat, models)?.contextLength
    const est = estimateContextTokens(seat, conv.entries, view)
    const mine = sumTotals(conv.entries.filter((e) => e.seatId === seat.id))
    const ratio = limit ? Math.min(1, est.tokens / limit) : undefined
    return (
      <tr key={seat.id}>
        <td>{seat.name}</td>
        <td className="small muted">{seat.modelId}</td>
        <td>
          {limit ? (
            <>
              <span className={ratio !== undefined && ratio >= 0.8 ? 'warn' : ''}>{t.usage.context(fmtNum(est.tokens), fmtNum(limit), Math.round((ratio ?? 0) * 100))}</span>
              <div className="usage-bar" aria-hidden="true">
                <span style={{ width: `${Math.round((ratio ?? 0) * 100)}%` }} />
              </div>
            </>
          ) : (
            <span className="muted">{t.usage.contextUnknown(fmtNum(est.tokens))}</span>
          )}
          {est.basis === 'estimate' && <span className="small muted"> {t.usage.estimated}</span>}
        </td>
        <td className="num">{mine.calls}</td>
        <td className="num">{mine.calls > 0 ? fmtCost(mine.costUsd, mine.estimatedCalls > 0) : '—'}</td>
      </tr>
    )
  }
  return (
    <div className="usage-section">
      <table className="usage-table">
        <thead>
          <tr>
            <th>{t.usage.cols.seat}</th>
            <th>{t.usage.cols.model}</th>
            <th>{t.usage.cols.context}</th>
            <th className="num">{t.usage.cols.calls}</th>
            <th className="num">{t.usage.cols.cost}</th>
          </tr>
        </thead>
        <tbody>{conv.seats.map(row)}</tbody>
      </table>
      <p className="small muted">{t.usage.contextHint}</p>
      <p>
        {t.conversation.totals(totals.calls, fmtNum(totals.promptTokens), fmtNum(totals.completionTokens), fmtCost(totals.costUsd, totals.estimatedCalls > 0))}
        {totals.unpricedCalls > 0 && <span className="small muted"> {t.usage.unpriced(totals.unpricedCalls)}</span>}
      </p>
      <p>{isUnlimited(conv.budgetUsd) ? t.usage.budgetUnlimited : t.usage.budget(fmtCost(budget, false), fmtCost(totals.costUsd, totals.estimatedCalls > 0))}</p>
      <h3>{t.usage.watchTitle}</h3>
      {watches.length === 0 ? (
        <p className="small muted">{t.usage.watchNone}</p>
      ) : (
        <ul className="small">
          {watches.map(({ run, w }) => (
            <li key={`${run.id}-${w.at}`}>
              {new Date(w.at).toLocaleString()} {w.kind === 'cost' ? t.limits.watchCost(conv.title, `$${w.usd ?? 0}`) : t.limits.watchRepeat(conv.title, w.taskId ?? '', w.count ?? 0)}
            </li>
          ))}
        </ul>
      )}
      <p className="small muted">{t.usage.watchHint}</p>
    </div>
  )
}

/** 契約の枠：CLI が出力に出した、いちばん新しい知らせ。無ければ「分からない」 */
function QuotaUsage() {
  const conversations = useApp((s) => s.conversations)
  const list = useMemo(() => quotaViews(conversations), [conversations])
  const time = (sec?: number): string => (sec ? new Date(sec * 1000).toLocaleString() : t.usage.unknown)
  const kind = (type?: string): string => {
    if (!type || type === 'unknown') return t.usage.unknown
    const m = /^window_(\d+)$/.exec(type)
    if (m) return t.usage.window(Number(m[1]))
    return t.agents.limit.kinds[type] ?? type
  }
  return (
    <div className="usage-section">
      <table className="usage-table">
        <thead>
          <tr>
            <th>{t.usage.cols.tool}</th>
            <th>{t.usage.cols.window}</th>
            <th>{t.usage.cols.used}</th>
            <th>{t.usage.cols.resets}</th>
            <th>{t.usage.cols.seen}</th>
          </tr>
        </thead>
        <tbody>
          {list.map((q) => (
            <tr key={q.kind}>
              <td>{toolName(q.kind)}</td>
              <td>{kind(q.type)}</td>
              <td>
                {q.status === 'rejected'
                  ? t.usage.reached
                  : q.utilization !== undefined
                    ? t.usage.usedPercent(Math.round(q.utilization * 100))
                    : q.status
                      ? t.usage.statusOnly[q.status] ?? t.usage.unknown
                      : t.usage.unknown}
              </td>
              <td>{time(q.resetsAt)}</td>
              <td className="small muted">{q.seenAt ? new Date(q.seenAt).toLocaleString() : t.usage.notSeen}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small muted">{t.usage.quotaHint}</p>
    </div>
  )
}

/** 費用の内訳：全部の会話を、まとめ方と期間で。CSV に保存できる */
function CostUsage() {
  const conversations = useApp((s) => s.conversations)
  const [group, setGroup] = useState<CostGroup>('conversation')
  const [period, setPeriod] = useState<Period>('month')
  const [note, setNote] = useState('')
  const since = periodStart(period)
  const rows = useMemo(() => costRows(conversations, group, since, providerLabel), [conversations, group, since])
  const tools = useMemo(() => toolCostRows(conversations, since), [conversations, since])
  const total = rows.reduce((n, r) => n + r.costUsd, 0)
  const estimated = rows.some((r) => r.estimatedCalls > 0)
  const unpriced = rows.reduce((n, r) => n + r.unpricedCalls, 0)
  const save = (): void => {
    setNote('')
    const name = `cost-${group}-${period}-${dayKey(Date.now())}.csv`
    const header = [t.usage.groups[group], t.usage.cols.calls, t.usage.cols.input, t.usage.cols.output, t.usage.cols.costUsd, t.usage.cols.estimatedCalls, t.usage.cols.unpricedCalls, t.usage.cols.subscriptionCalls]
    saveFile(name, costCsv(rows, header), 'text/csv;charset=utf-8').then(
      (path) => {
        if (path !== null) setNote(path ? t.usage.saved(path) : t.usage.savedDownload)
      },
      () => setNote(t.usage.saveFailed),
    )
  }
  return (
    <div className="usage-section">
      <div className="usage-controls">
        <label>
          {t.usage.groupBy}{' '}
          <select value={group} onChange={(e) => setGroup(e.target.value as CostGroup)}>
            {COST_GROUPS.map((g) => (
              <option key={g} value={g}>
                {t.usage.groups[g]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.usage.period}{' '}
          <select value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
            {(['month', 'd30', 'd7', 'all'] as Period[]).map((p) => (
              <option key={p} value={p}>
                {t.usage.periods[p]}
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={rows.length === 0} onClick={save}>
          {t.usage.csv}
        </button>
        {note && (
          <span className="small" role="status">
            {note}
          </span>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="muted">{t.usage.empty}</p>
      ) : (
        <div className="usage-scroll">
          <table className="usage-table">
            <thead>
              <tr>
                <th>{t.usage.groups[group]}</th>
                <th className="num">{t.usage.cols.calls}</th>
                <th className="num">{t.usage.cols.tokens}</th>
                <th className="num">{t.usage.cols.cost}</th>
                <th>{t.usage.cols.note}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td>{r.label}</td>
                  <td className="num">{r.calls}</td>
                  <td className="num">
                    {fmtNum(r.promptTokens)} / {fmtNum(r.completionTokens)}
                  </td>
                  <td className="num">{fmtCost(r.costUsd, r.estimatedCalls > 0)}</td>
                  <td className="small muted">
                    {[r.subscriptionCalls > 0 ? t.usage.subscription(r.subscriptionCalls) : '', r.unpricedCalls > 0 ? t.usage.unpriced(r.unpricedCalls) : ''].filter(Boolean).join(t.common.slash)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>{t.usage.total}</td>
                <td className="num">{rows.reduce((n, r) => n + r.calls, 0)}</td>
                <td />
                <td className="num">{fmtCost(total, estimated)}</td>
                <td className="small muted">{unpriced > 0 ? t.usage.unpriced(unpriced) : ''}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <h3>{t.usage.toolsTitle}</h3>
      {tools.length === 0 ? (
        <p className="small muted">{t.usage.toolsNone}</p>
      ) : (
        <table className="usage-table">
          <thead>
            <tr>
              <th>{t.usage.cols.toolName}</th>
              <th className="num">{t.usage.cols.calls}</th>
              <th className="num">{t.usage.cols.cost}</th>
            </tr>
          </thead>
          <tbody>
            {tools.map((r) => (
              <tr key={r.key}>
                <td>{t.usage.toolLabel(r.key)}</td>
                <td className="num">{r.calls}</td>
                <td className="num">{r.costUsd > 0 ? fmtCost(r.costUsd, false) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="small muted">{t.usage.costHint}</p>
    </div>
  )
}
