import { useState } from 'react'
import { t } from '../i18n'
import { addMcpServer, canManageMcp, connectMcp, loginMcp, logoutMcp, openExternal, pickMcpFolder, removeMcpServer, setMcpEnabled, setMcpReadOnly, setMcpTool, updateSettings, useApp } from '../app/client'
import { MCP_PRESETS, type McpPreset, type McpServerView, type NewMcpServer } from '../app/mcp'
import { mcpGroup, toolKey } from '../app/tools'
import { fmtError } from './format'

// 設定の中の「外のサービス（MCP）」。サーバーを足す・外す・オンオフする・道具ごとの許可を決める。
// 足せるのは、PC の画面だけ（鍵・トークンは、この画面から Rust に渡して、OS の安全な保存場所に入れる。スマホや、運営のサーバーには、送らない）。

type Draft = {
  name: string
  kind: 'stdio' | 'http'
  command: string
  args: string
  /** 「名前=値」を、1行に1つ */
  env: string
  url: string
  auth: 'none' | 'token' | 'oauth'
  token: string
  clientId: string
  /** 0.6.65：OAuth のクライアントの秘密（自分で作ったクライアントのとき） */
  clientSecret: string
  /** 見本から選んだとき：その見本（説明を出す・SQL を読むだけにする・入れるまで足せない鍵） */
  preset?: McpPreset
}

const EMPTY: Draft = { name: '', kind: 'stdio', command: '', args: '', env: '', url: '', auth: 'none', token: '', clientId: '', clientSecret: '' }

/** 見本が要る値（鍵・接続文字列）が、全部入っているか */
export const presetEnvReady = (preset: McpPreset | undefined, envText: string): boolean => {
  const env = parseEnv(envText)
  return (preset?.needsEnv ?? []).every((name) => (env[name] ?? '') !== '')
}

/** 引数の欄（空白で区切る。空白を含む引数は、"…" で囲む）を、引数の並びにする */
export function splitArgs(text: string): string[] {
  const out: string[] = []
  const pattern = /"([^"]*)"|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) out.push(match[1] ?? match[2])
  return out
}

/** 環境変数の欄（1行に「名前=値」）を、読む */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const at = line.indexOf('=')
    if (at <= 0) continue
    const name = line.slice(0, at).trim()
    const value = line.slice(at + 1).trim()
    if (name && value) out[name] = value
  }
  return out
}

export function toServer(draft: Draft): NewMcpServer {
  const readOnly = draft.preset?.server.sqlReadOnly ? { sqlReadOnly: true } : {}
  if (draft.kind === 'http') {
    // 見本で決めた範囲と、「URL が鍵」の印は、見本から写す（人が書き換える欄は、出さない）
    const fixed = draft.preset?.server.transport
    const extra = fixed?.kind === 'http' ? { ...(fixed.scope ? { scope: fixed.scope } : {}), ...(fixed.secretUrl ? { secretUrl: true } : {}) } : {}
    const clientId = draft.auth === 'oauth' ? draft.clientId.trim() : ''
    return {
      name: draft.name.trim(),
      transport: { kind: 'http', url: draft.url.trim(), auth: draft.auth, ...(clientId ? { clientId } : {}), ...extra },
      ...(draft.auth === 'token' && draft.token.trim() ? { token: draft.token.trim() } : {}),
      ...(clientId && draft.clientSecret.trim() ? { clientSecret: draft.clientSecret.trim() } : {}),
      ...readOnly,
    }
  }
  return { name: draft.name.trim(), transport: { kind: 'stdio', command: draft.command.trim(), args: splitArgs(draft.args) }, env: parseEnv(draft.env), ...readOnly }
}

/** 見本を、入力欄の下書きにする（要る鍵の名前は、「名前=」まで入れておく。値は、人が入れる） */
export function presetDraft(preset: McpPreset): Draft {
  const server = preset.server
  if (server.transport.kind === 'http') return { ...EMPTY, name: server.name, kind: 'http', url: server.transport.url, auth: server.transport.auth, preset }
  const env = [...Object.entries(server.env ?? {}).map(([k, v]) => `${k}=${v}`), ...(preset.needsEnv ?? []).map((name) => `${name}=`)].join('\n')
  return { ...EMPTY, name: server.name, kind: 'stdio', command: server.transport.command, args: server.transport.args.join(' '), env, preset }
}

export function McpSettings() {
  const servers = useApp((s) => s.mcp) ?? []
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const editable = canManageMcp()

  const act = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    setError('')
    try {
      await work()
      return true
    } catch (err) {
      setError(t.mcp.errors[String(err).split(':')[0]] ?? fmtError(String(err)))
      return false
    } finally {
      setBusy(false)
    }
  }

  /** 0.6.65：足して、OAuth なら、続けてブラウザでログインする。返すのは「足せたか」（ログインに失敗しても、足したものは残る。一覧の「ログインする」でやり直す） */
  const addAndLogin = async (server: NewMcpServer): Promise<boolean> => {
    let added = false
    await act(async () => {
      const before = new Set(servers.map((s) => s.id))
      const after = await addMcpServer(server)
      added = true
      const fresh = after.find((s) => !before.has(s.id))
      if (fresh && server.transport.kind === 'http' && server.transport.auth === 'oauth') await loginMcp(fresh.id)
    })
    return added
  }

  /** 0.6.65：「サービスにつなぐ」のボタン。すでに足してあれば、そのサーバーでログインし直す */
  const useConnector = async (preset: McpPreset): Promise<void> => {
    const transport = preset.server.transport
    const existing = transport.kind === 'http' && transport.url ? servers.find((s) => s.kind === 'http' && s.target === transport.url) : undefined
    if (existing) {
      if (existing.auth === 'oauth' && existing.status !== 'ready') await act(() => loginMcp(existing.id))
      return
    }
    if (preset.connector === 'login') {
      await addAndLogin(preset.server)
      return
    }
    setDraft(presetDraft(preset))
  }

  const usePreset = async (preset: McpPreset): Promise<void> => {
    const base = presetDraft(preset)
    if (preset.needsFolder) {
      // 見せるフォルダを、選んでもらう（選ばなければ、やめる）
      const folder = await pickMcpFolder().catch(() => null)
      if (!folder) return
      base.args = `${base.args} "${folder}"`
    }
    setDraft(base)
  }

  return (
    <>
      <h3>{t.mcp.title}</h3>
      <p className="small muted">{t.mcp.intro}</p>
      {servers.length === 0 && <p className="small muted">{t.mcp.none}</p>}
      {servers.map((server) => (
        <ServerRow key={server.id} server={server} editable={editable} busy={busy} act={act} />
      ))}
      {editable ? (
        draft ? (
          <ServerForm
            draft={draft}
            busy={busy}
            onChange={setDraft}
            onCancel={() => setDraft(null)}
            onAdd={async () => {
              if (await addAndLogin(toServer(draft))) setDraft(null)
            }}
          />
        ) : (
          <>
            <div className="mcp-add">
              <span className="small muted">{t.mcp.connectFrom}</span>
              {MCP_PRESETS.filter((preset) => preset.connector).map((preset) => (
                <button key={preset.id} type="button" disabled={busy} title={t.mcp.presetDetails[preset.label]?.can} onClick={() => void useConnector(preset)}>
                  ＋ {t.mcp.presets[preset.label]}
                </button>
              ))}
            </div>
            <div className="mcp-add">
            <span className="small muted">{t.mcp.addFrom}</span>
            {MCP_PRESETS.filter((preset) => !preset.connector).map((preset) => (
              <button key={preset.id} type="button" disabled={busy} title={t.mcp.presetHints[preset.label] ?? t.mcp.presetDetails[preset.label]?.can} onClick={() => void usePreset(preset)}>
                ＋ {t.mcp.presets[preset.label]}
              </button>
            ))}
            <button type="button" disabled={busy} onClick={() => setDraft(EMPTY)}>
              ＋ {t.mcp.addCustom}
            </button>
            </div>
          </>
        )
      ) : (
        <p className="small muted">{t.mcp.pcOnly}</p>
      )}
      {error && <div className="error-text small">{error}</div>}
    </>
  )
}

function ServerRow({ server, editable, busy, act }: { server: McpServerView; editable: boolean; busy: boolean; act: (work: () => Promise<unknown>) => Promise<boolean> }) {
  const always = useApp((s) => s.settings.toolAlways) ?? []
  const group = mcpGroup(server.id)
  const setAlways = (tool: string, on: boolean): void => {
    const key = toolKey(group, tool)
    updateSettings({ toolAlways: on ? [...new Set([...always, key])] : always.filter((k) => k !== key) })
  }
  return (
    <div className="agent-row mcp-server">
      <div className="agent-row-head">
        <label className="auto-latest">
          <input type="checkbox" checked={server.enabled} disabled={!editable || busy} onChange={(e) => void act(() => setMcpEnabled(server.id, e.target.checked))} />
          <strong>{server.name}</strong>
        </label>
        <span className={`tag mcp-status ${server.status}`}>{t.mcp.status[server.status]}</span>
        {server.version && <span className="small muted">{t.mcp.version(server.version)}</span>}
        {editable && server.enabled && server.status !== 'connecting' && (
          <button type="button" disabled={busy} onClick={() => void act(() => connectMcp(server.id))}>
            {t.mcp.reconnect}
          </button>
        )}
        {editable && server.auth === 'oauth' && (server.status === 'login_needed' || server.status === 'error') && (
          <button type="button" className="primary" disabled={busy} onClick={() => void act(() => loginMcp(server.id))}>
            {t.mcp.login}
          </button>
        )}
        {editable && server.auth === 'oauth' && server.status === 'ready' && (
          <button type="button" disabled={busy} onClick={() => void act(() => logoutMcp(server.id))}>
            {t.mcp.logout}
          </button>
        )}
        {editable && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (window.confirm(t.mcp.confirmRemove(server.name))) void act(() => removeMcpServer(server.id))
            }}
          >
            {t.mcp.remove}
          </button>
        )}
      </div>
      <div className="small muted mcp-target">
        {server.kind === 'stdio' ? t.mcp.kindStdio : t.mcp.kindHttp}{t.common.colon}<code>{server.target}</code>
        {server.envNames.length > 0 && <>{t.common.slash}{t.mcp.envNames(server.envNames.join(t.common.comma))}</>}
      </div>
      {server.error && <div className="error-text small">{t.mcp.errors[server.error.split(':')[0]] ?? server.error}</div>}
      {(server.sqlReadOnly || /dbhub/i.test(server.target)) && (
        <label className="auto-latest small" title={t.mcp.sqlReadOnlyHint}>
          <input
            type="checkbox"
            checked={!!server.sqlReadOnly}
            disabled={!editable || busy}
            onChange={(e) => {
              const on = e.target.checked
              // 外す（変更の SQL も送る）のは、はっきり確かめてから
              if (!on && !window.confirm(t.mcp.confirmSqlWrites(server.name))) return
              void act(() => setMcpReadOnly(server.id, on))
            }}
          />
          {t.mcp.sqlReadOnly}
        </label>
      )}
      {server.status === 'ready' && (
        <details className="small">
          <summary>{t.mcp.tools(server.tools.filter((tool) => tool.enabled).length, server.tools.length)}</summary>
          <div className="mcp-tools">
            {server.tools.map((tool) => (
              <div key={tool.name} className={`mcp-tool${tool.changed ? ' changed' : ''}`}>
                {tool.changed && (
                  <span className="warning mcp-tool-changed" title={t.mcp.toolChangedHint}>
                    ⚠ {t.mcp.toolChanged}
                  </span>
                )}
                <label className="auto-latest" title={tool.description}>
                  <input type="checkbox" checked={tool.enabled} disabled={!editable || busy} onChange={(e) => void act(() => setMcpTool(server.id, tool.name, e.target.checked))} />
                  <code>{tool.name}</code>
                </label>
                {tool.readOnly ? (
                  // サーバーが「読むだけ」と言っている道具だけ、「たずねずに動かす」を選べる（選ぶのは、人）
                  <label className="auto-latest muted" title={t.mcp.alwaysHint}>
                    <input type="checkbox" checked={always.includes(toolKey(group, tool.name))} disabled={!tool.enabled} onChange={(e) => setAlways(tool.name, e.target.checked)} />
                    {t.mcp.always}
                  </label>
                ) : (
                  <span className="muted">{t.mcp.asks}</span>
                )}
                <span className="muted mcp-tool-description">{tool.description}</span>
                {tool.changed && <span className="warning mcp-tool-description">{t.mcp.toolChangedHint}</span>}
              </div>
            ))}
          </div>
          {server.rejected.length > 0 && <div className="muted">{t.mcp.rejected(server.rejected.join(t.common.slash))}</div>}
          <div className="muted">{t.mcp.seatNote}</div>
        </details>
      )}
    </div>
  )
}

function ServerForm({ draft, busy, onChange, onCancel, onAdd }: { draft: Draft; busy: boolean; onChange: (d: Draft) => void; onCancel: () => void; onAdd: () => void }) {
  const set = (patch: Partial<Draft>): void => onChange({ ...draft, ...patch })
  const connector = draft.preset?.connector
  const ready =
    draft.name.trim() !== '' &&
    presetEnvReady(draft.preset, draft.env) &&
    (draft.kind === 'stdio' ? draft.command.trim() !== '' : draft.url.trim() !== '' && (draft.auth !== 'token' || draft.token.trim() !== '')) &&
    (connector !== 'client' || (draft.clientId.trim() !== '' && draft.clientSecret.trim() !== ''))
  const details = draft.preset ? t.mcp.presetDetails[draft.preset.label] : undefined
  return (
    <div className="mcp-form">
      {details && (
        <ul className="small mcp-preset-details">
          <li>{t.mcp.detailCan}{t.common.colon}{details.can}</li>
          <li>{t.mcp.detailCost}{t.common.colon}{details.cost}</li>
          <li>{t.mcp.detailData}{t.common.colon}{details.data}</li>
        </ul>
      )}
      {draft.preset?.guides && (
        <div className="mcp-add">
          <span className="small muted">{t.mcp.guidesLabel}</span>
          {draft.preset.guides.map((guide) => (
            <button key={guide.url} type="button" onClick={() => openExternal(guide.url)}>
              {t.mcp.guides[guide.label]} ↗
            </button>
          ))}
        </div>
      )}
      {connector ? <ConnectorFields draft={draft} set={set} /> : <>
      {draft.preset?.needsEnv && !presetEnvReady(draft.preset, draft.env) && <div className="small warning">{t.mcp.needsEnv(draft.preset.needsEnv.join(t.common.comma))}</div>}
      <label className="key-row">
        <span>{t.mcp.form.name}</span>
        <input value={draft.name} onChange={(e) => set({ name: e.target.value })} />
      </label>
      <div className="key-row">
        <span>{t.mcp.form.kind}</span>
        <span className="tool-defaults">
          <label className="auto-latest">
            <input type="radio" name="mcp-kind" checked={draft.kind === 'stdio'} onChange={() => set({ kind: 'stdio' })} />
            {t.mcp.kindStdio}
          </label>
          <label className="auto-latest">
            <input type="radio" name="mcp-kind" checked={draft.kind === 'http'} onChange={() => set({ kind: 'http' })} />
            {t.mcp.kindHttp}
          </label>
        </span>
      </div>
      {draft.kind === 'stdio' ? (
        <>
          <label className="key-row">
            <span>{t.mcp.form.command}</span>
            <input value={draft.command} placeholder="npx" onChange={(e) => set({ command: e.target.value })} />
          </label>
          <label className="key-row">
            <span>{t.mcp.form.args}</span>
            <input value={draft.args} placeholder='-y @modelcontextprotocol/server-filesystem "C:\Users\me\Documents"' onChange={(e) => set({ args: e.target.value })} />
          </label>
          <label className="key-row">
            <span>{t.mcp.form.env}</span>
            <textarea rows={2} value={draft.env} placeholder="GITHUB_TOKEN=..." onChange={(e) => set({ env: e.target.value })} />
            <span className="small muted">{t.mcp.form.envHint}</span>
          </label>
          <div className="small muted">{t.mcp.form.stdioNote}</div>
        </>
      ) : (
        <>
          <label className="key-row">
            <span>{t.mcp.form.url}</span>
            <input value={draft.url} placeholder="https://example.com/mcp" onChange={(e) => set({ url: e.target.value })} />
          </label>
          <label className="key-row">
            <span>{t.mcp.form.auth}</span>
            <select value={draft.auth} onChange={(e) => set({ auth: e.target.value as Draft['auth'] })}>
              <option value="none">{t.mcp.form.authNone}</option>
              <option value="oauth">{t.mcp.form.authOauth}</option>
              <option value="token">{t.mcp.form.authToken}</option>
            </select>
          </label>
          {draft.auth === 'token' && (
            <label className="key-row">
              <span>{t.mcp.form.token}</span>
              <input type="password" autoComplete="off" value={draft.token} onChange={(e) => set({ token: e.target.value })} />
              <span className="small muted">{t.mcp.form.envHint}</span>
            </label>
          )}
          {draft.auth === 'oauth' && (
            <label className="key-row">
              <span>{t.mcp.form.clientId}</span>
              <input value={draft.clientId} onChange={(e) => set({ clientId: e.target.value })} />
              <span className="small muted">{t.mcp.form.clientIdHint}</span>
            </label>
          )}
          {draft.auth === 'oauth' && draft.clientId.trim() !== '' && (
            <label className="key-row">
              <span>{t.mcp.form.clientSecret}</span>
              <input type="password" autoComplete="off" value={draft.clientSecret} onChange={(e) => set({ clientSecret: e.target.value })} />
              <span className="small muted">{t.mcp.form.clientSecretHint}</span>
            </label>
          )}
          <div className="small muted">{t.mcp.form.httpNote}</div>
        </>
      )}
      </>}
      <div className="approval-actions">
        <button type="button" className="primary" disabled={busy || !ready} onClick={onAdd}>
          {busy ? t.mcp.form.adding : draft.auth === 'oauth' && draft.kind === 'http' ? t.mcp.form.addLogin : t.mcp.form.add}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t.common.cancel}
        </button>
      </div>
    </div>
  )
}

/** 0.6.65：「サービスにつなぐ」の欄（宛先とログインの方式は、見本で決まっている。人が入れるのは、名前・クライアント・鍵を含む URL だけ） */
function ConnectorFields({ draft, set }: { draft: Draft; set: (patch: Partial<Draft>) => void }) {
  return (
    <>
      <label className="key-row">
        <span>{t.mcp.form.name}</span>
        <input value={draft.name} onChange={(e) => set({ name: e.target.value })} />
      </label>
      {draft.preset?.connector === 'secretUrl' && (
        <label className="key-row">
          <span>{t.mcp.form.secretUrl}</span>
          <input type="password" autoComplete="off" value={draft.url} placeholder="https://…" onChange={(e) => set({ url: e.target.value })} />
          <span className="small muted">{t.mcp.form.secretUrlHint}</span>
        </label>
      )}
      {draft.preset?.connector === 'client' && (
        <>
          <label className="key-row">
            <span>{t.mcp.form.googleClientId}</span>
            <input value={draft.clientId} autoComplete="off" onChange={(e) => set({ clientId: e.target.value })} />
          </label>
          <label className="key-row">
            <span>{t.mcp.form.clientSecret}</span>
            <input type="password" autoComplete="off" value={draft.clientSecret} onChange={(e) => set({ clientSecret: e.target.value })} />
            <span className="small muted">{t.mcp.form.clientSecretHint}</span>
          </label>
        </>
      )}
    </>
  )
}
