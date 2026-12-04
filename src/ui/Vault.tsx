import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { openExternal } from '../app/client'
import { addLogin, addMailbox, getVault, GOOGLE_APP_PASSWORDS, MAIL_PRESETS, removeLogin, removeMailbox, testMailbox, vaultAvailable, type NewLogin, type NewMailbox, type VaultView } from '../platform/vault'
import { fmtError } from './format'

// 0.6.65：設定の「内蔵ブラウザ」の下の「保管したログイン」。AI が内蔵ブラウザでログインするとき、アプリがここから入れて送る。
// パスワード・アプリ パスワードは、入れたら Rust に渡すだけ（画面には戻ってこない。直すときは、空なら前のまま）

interface LoginDraft extends NewLogin {
  useMail: boolean
}

interface MailDraft extends NewMailbox {
  preset: string
}

const emptyLogin = (): LoginDraft => ({ site: '', username: '', password: '', label: '', sender: '', useMail: false })
const emptyMail = (): MailDraft => ({ preset: 'gmail', label: '', host: MAIL_PRESETS[0].host, port: 993, user: '', password: '' })

export function VaultSettings() {
  const [view, setView] = useState<VaultView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [login, setLogin] = useState<LoginDraft | null>(null)
  const [mail, setMail] = useState<MailDraft | null>(null)

  useEffect(() => {
    if (!vaultAvailable()) return
    getVault()
      .then(setView)
      .catch(() => undefined)
  }, [])

  if (!vaultAvailable() || !view) return null

  const act = async (work: () => Promise<VaultView | null>, done?: () => void): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await work()
      if (next) setView(next)
      done?.()
    } catch (err) {
      setError(t.vault.errors[String(err).split(':')[0]] ?? fmtError(String(err)))
    } finally {
      setBusy(false)
    }
  }

  const saveLogin = (draft: LoginDraft): void => {
    const { useMail, ...rest } = draft
    const body: NewLogin = { ...rest, mailbox: useMail ? draft.mailbox : undefined, sender: useMail ? draft.sender : '' }
    void act(() => addLogin(body), () => setLogin(null))
  }

  const saveMail = (draft: MailDraft): void => {
    const { preset: _preset, ...body } = draft
    void act(() => addMailbox(body), () => setMail(null))
  }

  const test = async (id: string): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      setNotice(t.vault.testOk(await testMailbox(id)))
    } catch (err) {
      setError(t.vault.errors[String(err).split(':')[0]] ?? fmtError(String(err)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <h3>{t.vault.title}</h3>
      <p className="small muted">{t.vault.intro}</p>
      <p className="small muted">{t.vault.still}</p>
      <div className="browser-tabs small" role="group" aria-label={t.vault.logins}>
        <span className="muted">{t.vault.logins}</span>
        {view.logins.length === 0 && <div className="muted">{t.vault.none}</div>}
        {view.logins.map((l) => (
          <div key={l.id} className="browser-tab">
            <span className="browser-url">
              {l.site}
              {l.label && <span className="muted">{t.browser.paren(l.label)}</span>}
            </span>{' '}
            <span className="muted">{l.username}</span>
            {l.mailbox && <span className="muted">{t.vault.withCode(l.sender)}</span>}{' '}
            <button className="link" disabled={busy} onClick={() => setLogin({ ...emptyLogin(), id: l.id, site: l.site, username: l.username, label: l.label, mailbox: l.mailbox, sender: l.sender, useMail: !!l.mailbox })}>
              {t.vault.edit}
            </button>{' '}
            <button
              className="link danger"
              disabled={busy}
              onClick={() => {
                if (window.confirm(t.vault.removeLoginConfirm(l.site))) void act(() => removeLogin(l.id))
              }}
            >
              {t.vault.remove}
            </button>
          </div>
        ))}
      </div>
      {login ? (
        <LoginForm draft={login} mailboxes={view.mailboxes} busy={busy} onChange={setLogin} onCancel={() => setLogin(null)} onSave={saveLogin} />
      ) : (
        <div className="mcp-add">
          <button type="button" disabled={busy} onClick={() => setLogin(emptyLogin())}>
            {t.vault.addLogin}
          </button>
        </div>
      )}
      <div className="browser-tabs small" role="group" aria-label={t.vault.mailboxes}>
        <span className="muted">{t.vault.mailboxes}</span>
        <div className="muted">{t.vault.mailboxIntro}</div>
        {view.mailboxes.length === 0 && <div className="muted">{t.vault.none}</div>}
        {view.mailboxes.map((m) => (
          <div key={m.id} className="browser-tab">
            <span className="browser-url">{m.label}</span> <span className="muted">{`${m.user} · ${m.host}`}</span>{' '}
            <button className="link" disabled={busy} onClick={() => void test(m.id)}>
              {t.vault.test}
            </button>{' '}
            <button
              className="link danger"
              disabled={busy}
              onClick={() => {
                if (window.confirm(t.vault.removeMailboxConfirm(m.label))) void act(() => removeMailbox(m.id))
              }}
            >
              {t.vault.remove}
            </button>
          </div>
        ))}
      </div>
      {mail ? (
        <MailForm draft={mail} busy={busy} onChange={setMail} onCancel={() => setMail(null)} onSave={saveMail} />
      ) : (
        <div className="mcp-add">
          <button type="button" disabled={busy} onClick={() => setMail(emptyMail())}>
            {t.vault.addMailbox}
          </button>
        </div>
      )}
      {notice && (
        <p className="small muted" role="status">
          {notice}
        </p>
      )}
      {error && <p className="small error-text">{error}</p>}
    </>
  )
}

function LoginForm({
  draft,
  mailboxes,
  busy,
  onChange,
  onCancel,
  onSave,
}: {
  draft: LoginDraft
  mailboxes: VaultView['mailboxes']
  busy: boolean
  onChange: (d: LoginDraft) => void
  onCancel: () => void
  onSave: (d: LoginDraft) => void
}) {
  const set = (patch: Partial<LoginDraft>): void => onChange({ ...draft, ...patch })
  const editing = !!draft.id
  const ready = draft.site.trim() !== '' && (editing || draft.password !== '') && (!draft.useMail || (!!draft.mailbox && draft.sender.trim() !== ''))
  return (
    <form
      className="mcp-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) onSave(draft)
      }}
    >
      <label className="key-row">
        <span>{t.vault.site}</span>
        <input value={draft.site} placeholder={t.vault.sitePlaceholder} autoComplete="off" onChange={(e) => set({ site: e.target.value })} />
        <span className="small muted">{t.vault.siteHint}</span>
      </label>
      <label className="key-row">
        <span>{t.vault.username}</span>
        <input value={draft.username} autoComplete="off" onChange={(e) => set({ username: e.target.value })} />
      </label>
      <label className="key-row">
        <span>{editing ? t.vault.passwordKeep : t.vault.password}</span>
        <input type="password" value={draft.password} autoComplete="new-password" onChange={(e) => set({ password: e.target.value })} />
      </label>
      <label className="key-row">
        <span>{t.vault.label}</span>
        <input value={draft.label} autoComplete="off" onChange={(e) => set({ label: e.target.value })} />
      </label>
      <label className="check-row">
        <input type="checkbox" checked={draft.useMail} disabled={mailboxes.length === 0} onChange={(e) => set({ useMail: e.target.checked, mailbox: draft.mailbox ?? mailboxes[0]?.id })} />
        <span>{t.vault.useMail}</span>
      </label>
      {mailboxes.length === 0 && <p className="small muted">{t.vault.useMailFirst}</p>}
      {draft.useMail && (
        <>
          <label className="key-row">
            <span>{t.vault.codeMailbox}</span>
            <select value={draft.mailbox ?? ''} onChange={(e) => set({ mailbox: e.target.value })}>
              {mailboxes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <label className="key-row">
            <span>{t.vault.sender}</span>
            <input value={draft.sender} placeholder={t.vault.senderPlaceholder} autoComplete="off" onChange={(e) => set({ sender: e.target.value })} />
            <span className="small muted">{t.vault.senderHint}</span>
          </label>
        </>
      )}
      <div className="mcp-add">
        <button type="submit" disabled={busy || !ready}>
          {editing ? t.vault.save : t.vault.add}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.vault.cancel}
        </button>
      </div>
    </form>
  )
}

function MailForm({ draft, busy, onChange, onCancel, onSave }: { draft: MailDraft; busy: boolean; onChange: (d: MailDraft) => void; onCancel: () => void; onSave: (d: MailDraft) => void }) {
  const set = (patch: Partial<MailDraft>): void => onChange({ ...draft, ...patch })
  const ready = draft.host.trim() !== '' && draft.user.trim() !== '' && draft.password !== ''
  return (
    <form
      className="mcp-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) onSave(draft)
      }}
    >
      <label className="key-row">
        <span>{t.vault.preset}</span>
        <select
          value={draft.preset}
          onChange={(e) => {
            const preset = MAIL_PRESETS.find((p) => p.id === e.target.value) ?? MAIL_PRESETS[0]
            set({ preset: preset.id, host: preset.host, port: preset.port })
          }}
        >
          {MAIL_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {t.vault.presets[p.id]}
            </option>
          ))}
        </select>
        <span className="small muted">{t.vault.presetHints[draft.preset]}</span>
      </label>
      {draft.preset === 'gmail' && (
        <div className="mcp-add">
          <button type="button" onClick={() => openExternal(GOOGLE_APP_PASSWORDS)}>
            {t.vault.googleAppPasswords} ↗
          </button>
        </div>
      )}
      {draft.preset === 'other' && (
        <>
          <label className="key-row">
            <span>{t.vault.host}</span>
            <input value={draft.host} placeholder="imap.example.com" autoComplete="off" onChange={(e) => set({ host: e.target.value })} />
          </label>
          <label className="key-row">
            <span>{t.vault.port}</span>
            <input type="number" min={1} max={65535} value={draft.port} onChange={(e) => set({ port: Number(e.target.value) || 993 })} />
          </label>
        </>
      )}
      <label className="key-row">
        <span>{t.vault.user}</span>
        <input value={draft.user} autoComplete="off" onChange={(e) => set({ user: e.target.value })} />
      </label>
      <label className="key-row">
        <span>{t.vault.appPassword}</span>
        <input type="password" value={draft.password} autoComplete="new-password" onChange={(e) => set({ password: draft.preset === 'gmail' ? e.target.value.replace(/\s+/g, '') : e.target.value })} />
        <span className="small muted">{t.vault.appPasswordHint}</span>
      </label>
      <label className="key-row">
        <span>{t.vault.mailboxLabel}</span>
        <input value={draft.label} autoComplete="off" onChange={(e) => set({ label: e.target.value })} />
      </label>
      <p className="small muted">{t.vault.outlookNote}</p>
      <div className="mcp-add">
        <button type="submit" disabled={busy || !ready}>
          {t.vault.add}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.vault.cancel}
        </button>
      </div>
    </form>
  )
}
