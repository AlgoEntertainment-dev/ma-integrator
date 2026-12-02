import { useEffect, useState } from 'react'
import { useApp } from '../app/client'
import { remoteRequest, useConnection } from '../app/connections'
import { NOBODY, TEAM_ROLES, roleAtLeast, teamSpend } from '../app/team'
import type { TeamInfo, TeamMember, TeamRole } from '../app/types'
import { t } from '../i18n'
import { fmtCost } from './format'

// チームの画面：メンバーと権限、予算、記録（だれが、何をしたか）。
// チームで動かしているサーバーにつないだときだけ、出る。データは、そのサーバーにある（運営のサーバーには、無い）。
// 権限は、サーバーの側（Rust）が確かめる。ここでは、できない操作のボタンを、出さないだけ。

interface AuditRecord {
  seq: number
  at: number
  who: { id: string; name: string; role: string } | null
  action: string
  detail: Record<string, unknown>
}

const errorText = (err: unknown): string => {
  const raw = String(err instanceof Error ? err.message : err)
  const key = Object.keys(t.team.errors).find((k) => raw.includes(k))
  return key ? t.team.errors[key] : raw
}

/** 額の入力欄の文字を、数（空なら「上限なし」）にする。数でなければ undefined */
export function parseAmount(text: string): number | null | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/** サイドバーに出すボタン。チームで動かしているサーバーにつないだときだけ */
export function TeamButton() {
  const team = useConnection((s) => s.caps.team)
  const member = useConnection((s) => s.member)
  const [open, setOpen] = useState(false)
  if (!team || !member) return null
  return (
    <>
      <button className="settings-button" onClick={() => setOpen(true)} title={t.team.title}>
        <span className="icon-lead" data-icon="👥">
          {t.team.button(t.team.roles[member.role] ?? member.role)}
        </span>
      </button>
      {open && <TeamDialog onClose={() => setOpen(false)} />}
    </>
  )
}

/** 「見るだけ」の人に、入力欄の上で、そう知らせる */
export function ViewerNote() {
  const team = useConnection((s) => s.caps.team)
  const member = useConnection((s) => s.member)
  if (!team || !member || roleAtLeast(member.role as TeamRole, 'runner')) return null
  return <div className="small warning viewer-note">{t.team.viewerNote}</div>
}

export function TeamDialog({ onClose }: { onClose: () => void }) {
  const me = useConnection((s) => s.member)
  const team = useApp((s) => s.team)
  const conversations = useApp((s) => s.conversations)
  const carry = useApp((s) => s.settings.teamCarry)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [invite, setInvite] = useState<{ name: string; code: string; svg: string; minutes: number } | null>(null)
  const role = me?.role as TeamRole | undefined
  const admin = roleAtLeast(role, 'admin')
  const spend = teamSpend(conversations, carry, Date.now())

  const run = async (work: () => Promise<unknown>): Promise<void> => {
    setError('')
    setBusy(true)
    try {
      await work()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (!me || !team) return null
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog team-dialog" role="dialog" aria-modal="true" aria-label={t.team.title} onClick={(e) => e.stopPropagation()}>
        <h2>{t.team.title}</h2>
        <p className="small muted">{t.team.hint}</p>
        <p className="small">
          {t.team.you}{t.common.colon}<strong>{me.name}</strong>{t.common.paren(t.team.roles[me.role] ?? me.role)}<span className="muted"> — {t.team.roleHints[me.role] ?? ''}</span>
        </p>

        <h3>{t.team.budget}</h3>
        <p className="small">
          {t.team.total(fmtCost(spend.total))}
          {typeof team.budgetUsd === 'number' && `${t.common.slash}${fmtCost(team.budgetUsd)}`}
          {(spend.byMember[NOBODY] ?? 0) > 0 && <span className="muted"> {t.team.unknownSpend(fmtCost(spend.byMember[NOBODY]))}</span>}
        </p>
        {admin && <BudgetForm team={team} busy={busy} save={(budgetUsd) => run(() => remoteRequest('team_budget_set', { budgetUsd }))} />}
        <p className="small muted">{t.team.budgetHint}</p>

        <h3>{t.team.members}</h3>
        {team.members.map((member) => (
          <MemberRow
            key={member.id}
            member={member}
            mine={member.id === me.id}
            admin={admin}
            busy={busy}
            spent={spend.byMember[member.id] ?? 0}
            update={(patch) => run(() => remoteRequest('team_member_update', { id: member.id, patch }))}
            invite={() =>
              run(async () => {
                const made = await remoteRequest<{ code: string; svg: string; minutes: number }>('team_invite', { id: member.id })
                setInvite({ name: member.name, ...made })
              })
            }
            remove={() => {
              if (window.confirm(t.team.confirmRemove(member.name))) void run(() => remoteRequest('team_member_remove', { id: member.id }))
            }}
          />
        ))}
        {invite && (
          <div className="pairing">
            {/* サーバーが作った QR コードの絵（SVG）。スクリプトを動かせない形（画像）で出す */}
            <img className="qr" alt={t.connections.phone.qrAlt} src={`data:image/svg+xml;utf8,${encodeURIComponent(invite.svg)}`} />
            <p className="small">{t.team.inviteHint(invite.name, invite.minutes)}</p>
            <textarea readOnly rows={3} value={invite.code} onFocus={(e) => e.target.select()} />
            <button type="button" onClick={() => setInvite(null)}>
              {t.common.close}
            </button>
          </div>
        )}
        {admin && <AddMember busy={busy} add={(name, memberRole, limitUsd) => run(() => remoteRequest('team_member_add', { name, role: memberRole, limitUsd }))} />}
        {error && <div className="error-text small">{error}</div>}

        {roleAtLeast(role, 'approver') && <AuditSection />}

        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            {t.common.close}
          </button>
        </div>
      </div>
    </div>
  )
}

function BudgetForm({ team, busy, save }: { team: TeamInfo; busy: boolean; save: (budgetUsd: number | null) => void }) {
  const [text, setText] = useState(typeof team.budgetUsd === 'number' ? String(team.budgetUsd) : '')
  const value = parseAmount(text)
  return (
    <div className="team-form">
      <input inputMode="decimal" value={text} placeholder={t.team.noLimit} onChange={(e) => setText(e.target.value)} aria-label={t.team.budget} />
      <button type="button" disabled={busy || value === undefined || value === (team.budgetUsd ?? null)} onClick={() => value !== undefined && save(value)}>
        {t.team.save}
      </button>
    </div>
  )
}

function MemberRow(props: {
  member: TeamMember
  mine: boolean
  admin: boolean
  busy: boolean
  spent: number
  update: (patch: { role?: TeamRole; limitUsd?: number | null }) => void
  invite: () => void
  remove: () => void
}) {
  const { member, mine, admin, busy, spent } = props
  const [limit, setLimit] = useState(typeof member.limitUsd === 'number' ? String(member.limitUsd) : '')
  const value = parseAmount(limit)
  const hasLimit = typeof member.limitUsd === 'number'
  return (
    <div className={`agent-row ${member.active ? '' : 'muted'}`}>
      <div className="agent-row-head">
        <strong>{member.name}</strong>
        {mine && <span className="tag">{t.team.you}</span>}
        {!member.active && <span className="tag">{t.team.removed}</span>}
        {admin && member.active ? (
          <select value={member.role} disabled={busy} aria-label={t.team.role} onChange={(e) => props.update({ role: e.target.value as TeamRole })}>
            {TEAM_ROLES.map((r) => (
              <option key={r} value={r}>
                {t.team.roles[r]}
              </option>
            ))}
          </select>
        ) : (
          <span className="small">{t.team.roles[member.role] ?? member.role}</span>
        )}
        <span className="small muted">{hasLimit ? t.team.spentOf(fmtCost(spent), fmtCost(member.limitUsd ?? 0)) : t.team.spent(fmtCost(spent))}</span>
      </div>
      {admin && member.active && (
        <div className="team-form">
          <label className="small">
            {t.team.limit}
            <input inputMode="decimal" value={limit} placeholder={t.team.noLimit} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <button type="button" disabled={busy || value === undefined || value === (member.limitUsd ?? null)} onClick={() => value !== undefined && props.update({ limitUsd: value })}>
            {t.team.save}
          </button>
          <button type="button" disabled={busy} onClick={props.invite}>
            {t.team.invite}
          </button>
          <button type="button" disabled={busy} onClick={props.remove}>
            {t.team.remove}
          </button>
        </div>
      )}
    </div>
  )
}

function AddMember({ busy, add }: { busy: boolean; add: (name: string, role: TeamRole, limitUsd: number | null) => Promise<void> }) {
  const [name, setName] = useState('')
  const [role, setRole] = useState<TeamRole>('runner')
  const [limit, setLimit] = useState('')
  const value = parseAmount(limit)
  return (
    <section className="host-section">
      <h3>{t.team.add}</h3>
      <div className="team-form">
        <input value={name} placeholder={t.team.name} maxLength={60} onChange={(e) => setName(e.target.value)} aria-label={t.team.name} />
        <select value={role} aria-label={t.team.role} onChange={(e) => setRole(e.target.value as TeamRole)}>
          {TEAM_ROLES.map((r) => (
            <option key={r} value={r}>
              {t.team.roles[r]}
            </option>
          ))}
        </select>
        <input inputMode="decimal" value={limit} placeholder={`${t.team.limit}${t.common.paren(t.team.noLimit)}`} onChange={(e) => setLimit(e.target.value)} aria-label={t.team.limit} />
        <button
          type="button"
          className="primary"
          disabled={busy || !name.trim() || value === undefined}
          onClick={() => {
            if (value === undefined) return
            void add(name.trim(), role, value).then(() => {
              setName('')
              setLimit('')
            })
          }}
        >
          {t.team.add}
        </button>
      </div>
      <p className="small muted">
        {t.team.roleHints[role]} {t.team.addHint}
      </p>
    </section>
  )
}

/** 記録の1行を、文にする（入っているのは、操作の種類と、番号だけ） */
export function auditLine(record: AuditRecord, members: TeamMember[]): string {
  const action = t.team.actions[record.action] ?? record.action
  const detail = record.detail ?? {}
  const target = typeof detail.member === 'string' ? (members.find((m) => m.id === detail.member)?.name ?? detail.member) : undefined
  const what = typeof detail.command === 'string' ? (t.team.actions[detail.command] ?? detail.command) : typeof detail.op === 'string' ? detail.op : undefined
  // 通らなかった操作は、「何をしようとしたか」を、後ろに付ける
  if (record.action === 'refused') return what ? t.team.refusedWhat(what) : action
  const extra = [target, what, typeof detail.role === 'string' ? t.team.roles[detail.role] : undefined].filter(Boolean).join(t.common.listSep)
  return extra ? `${action}${t.common.paren(extra)}` : action
}

function AuditSection() {
  const members = useApp((s) => s.team?.members ?? [])
  const [records, setRecords] = useState<AuditRecord[]>([])
  const [more, setMore] = useState(true)
  const [check, setCheck] = useState('')
  const load = (before?: number): void =>
    void remoteRequest<{ records: AuditRecord[] }>('audit_list', { limit: 30, ...(before ? { before } : {}) }).then(
      (page) => {
        setRecords((old) => (before ? [...old, ...page.records] : page.records))
        setMore(page.records.length === 30)
      },
      () => setMore(false),
    )
  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const verify = (): void => {
    // 確かめるついでに、一覧も、最新にする
    load()
    void remoteRequest<{ ok: boolean; count?: number; head?: string; error?: string }>('audit_verify').then(
      (r) => setCheck(r.ok ? t.team.auditOk(r.count ?? 0, (r.head ?? '').slice(0, 12)) : t.team.auditBroken(r.error ?? '')),
      (err) => setCheck(errorText(err)),
    )
  }
  return (
    <section className="host-section">
      <h3>{t.team.audit}</h3>
      <p className="small muted">{t.team.auditHint}</p>
      <button type="button" onClick={verify}>
        {t.team.auditVerify}
      </button>
      {check && <p className="small">{check}</p>}
      <ol className="audit-list small">
        {records.map((record) => (
          <li key={record.seq}>
            <span className="muted">{new Date(record.at * 1000).toLocaleString('ja-JP')}</span> <strong>{record.who ? t.team.auditBy(record.who.name) : t.team.auditServer}</strong>{t.common.colon}{auditLine(record, members)}
          </li>
        ))}
      </ol>
      {more && records.length > 0 && (
        <button type="button" onClick={() => load(records[records.length - 1].seq)}>
          {t.team.auditMore}
        </button>
      )}
    </section>
  )
}
