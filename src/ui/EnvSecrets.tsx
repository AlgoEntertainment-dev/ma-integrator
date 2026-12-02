import { useEffect, useState } from 'react'
import { canEditSecrets, deleteWorkspaceSecret, envNames, setEnvPolicy, setWorkspaceSecret } from '../app/client'
import type { EnvName, EnvView } from '../app/platform'
import type { Conversation } from '../app/types'
import { isAgentSeat, type PlanTask, type Seat } from '../engine'
import { t } from '../i18n'
import { fmtError } from './format'

// この作業場所の秘密（名前と値。値は Rust 側で OS の保存領域へ入れ、画面には戻らない）と、
// 子プロセスに渡す PC の環境変数の一覧（名前だけ）。

/** Rust 側の決まった理由の文字を、画面の言葉にする */
const errorText = (err: unknown, table: Record<string, string>): string => {
  const text = String(err)
  const known = Object.keys(table).find((code) => text.includes(code))
  return known ? table[known] : fmtError(text)
}

/** 作業場所の決まりの窓に出す、「この作業場所の秘密」。onChange には、保存した後の名前の一覧を渡す */
export function WorkspaceSecrets({ conv, names, onChange }: { conv: Conversation; names: string[]; onChange: (names: string[]) => void }) {
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const editable = canEditSecrets()

  const add = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const saved = await setWorkspaceSecret(conv.id, name.trim(), value)
      onChange(saved.secrets ?? [])
      setName('')
      setValue('')
    } catch (err) {
      setError(errorText(err, t.secrets.errors))
    } finally {
      setBusy(false)
    }
  }
  const remove = async (target: string): Promise<void> => {
    if (!window.confirm(t.secrets.removeConfirm(target))) return
    setError('')
    try {
      onChange((await deleteWorkspaceSecret(conv.id, target)).secrets ?? [])
    } catch (err) {
      setError(errorText(err, t.secrets.errors))
    }
  }

  return (
    <div className="workspace-secrets">
      <strong className="small">{t.secrets.title}</strong>
      <p className="small muted">{t.secrets.hint}</p>
      <p className="small warning">{t.secrets.warn}</p>
      {names.length === 0 ? (
        <div className="small muted">{t.secrets.none}</div>
      ) : (
        names.map((n) => (
          <div key={n} className="key-row env-row">
            <code>{n}</code>
            <span className="muted small">••••••</span>
            {editable && (
              <button type="button" onClick={() => void remove(n)}>
                {t.secrets.remove}
              </button>
            )}
          </div>
        ))
      )}
      {editable && (
        <div className="key-row">
          <input aria-label={t.secrets.name} placeholder={t.secrets.name} value={name} spellCheck={false} autoComplete="off" onChange={(e) => setName(e.target.value)} />
          <input aria-label={t.secrets.value} placeholder={t.secrets.value} type="password" value={value} autoComplete="new-password" onChange={(e) => setValue(e.target.value)} />
          <button type="button" className="primary" disabled={busy || !name.trim() || !value.trim()} onClick={() => void add()}>
            {t.secrets.add}
          </button>
        </div>
      )}
      {error && <div className="error-text small">{error}</div>}
    </div>
  )
}

/** 計画の承認の前に出す注意：エージェントの作業があって、この作業場所に秘密があれば、名前だけを出して「渡します」と知らせる */
export function SecretsApprovalNote({ conv, tasks, seats }: { conv: Conversation; tasks: PlanTask[]; seats: Seat[] }) {
  const names = conv.workspace?.secrets ?? []
  const agentWork = tasks.some((task) => {
    const seat = seats.find((s) => s.id === task.seatId)
    return !!seat && isAgentSeat(seat)
  })
  if (names.length === 0 || !agentWork) return null
  return <p className="warning small">🔑 {t.secrets.approval(names.join(t.common.listSep))}</p>
}

/** 開いたものの箱に出す注意（秘密を渡して動かすこと） */
export function SecretsPlayNote({ conv }: { conv: Conversation }) {
  const names = conv.workspace?.secrets ?? []
  if (names.length === 0) return null
  return <div className="small muted">🔑 {t.secrets.play(names.join(t.common.listSep))}</div>
}

/** 設定の「子プロセスに渡す、この PC の環境変数」。名前だけを扱う（値は Rust 側でも読まず、画面に来ない） */
export function EnvPassSettings() {
  const [view, setView] = useState<EnvView | null>(null)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (open && !view) void envNames().then(setView, (err) => setError(fmtError(String(err))))
  }, [open, view])

  const apply = async (block: string[], allow: string[]): Promise<boolean> => {
    setError('')
    try {
      const next = await setEnvPolicy(block, allow)
      if (next) setView(next)
      return true
    } catch (err) {
      setError(errorText(err, t.envPass.errors))
      return false
    }
  }
  const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()
  const without = (list: string[], name: string): string[] => list.filter((n) => !same(n, name))
  const actions = (row: EnvName) => {
    if (!view || row.locked) return null
    const { block, allow } = view.policy
    const button = (label: string, run: () => Promise<boolean>) => (
      <button type="button" onClick={() => void run()}>
        {label}
      </button>
    )
    if (row.reason === 'pass') return button(t.envPass.block, () => apply([...block, row.name], allow))
    if (row.reason === 'user') return button(t.envPass.unblock, () => apply(without(block, row.name), allow))
    if (row.reason === 'allowed') return button(t.envPass.reset, () => apply(block, without(allow, row.name)))
    return button(t.envPass.unblock, () => apply(block, [...allow, row.name]))
  }
  const rowView = (row: EnvName) => (
    <div key={row.name} className="key-row env-row">
      <code>{row.name}</code>
      {t.envPass.reason[row.reason] && <span className="small muted">{t.envPass.reason[row.reason]}</span>}
      {!row.present && <span className="small muted">{t.envPass.absent}</span>}
      {actions(row)}
    </div>
  )
  const passed = view?.names.filter((n) => n.passed) ?? []
  const blocked = view?.names.filter((n) => !n.passed) ?? []

  return (
    <details className="env-pass" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="small">{t.envPass.title}</summary>
      <p className="small muted">{t.envPass.hint}</p>
      {view && (
        <>
          <details>
            <summary className="small">{t.envPass.blocked(blocked.length)}</summary>
            {blocked.map(rowView)}
          </details>
          <details>
            <summary className="small">{t.envPass.passed(passed.length)}</summary>
            {passed.map(rowView)}
          </details>
          <label className="stack">
            <span className="small">{t.envPass.addLabel}</span>
            <div className="key-row">
              <input value={text} spellCheck={false} autoComplete="off" onChange={(e) => setText(e.target.value)} />
              <button
                type="button"
                disabled={!text.trim()}
                onClick={() =>
                  void apply([...view.policy.block, text.trim()], without(view.policy.allow, text.trim())).then((ok) => ok && setText(''))
                }
              >
                {t.envPass.addButton}
              </button>
            </div>
          </label>
        </>
      )}
      {error && <div className="error-text small">{error}</div>}
    </details>
  )
}
