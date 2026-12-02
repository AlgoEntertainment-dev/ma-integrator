import type { ConnectionsApi, HostApi, LinkStatus, PairedDevice, Profile } from '../app/connections'
import { createCore, type Core } from '../app/core'
import type { CoreCommand, CoreEvent } from '../app/protocol'
import type { TeamInfo, TeamRole } from '../app/types'
import { createProvider } from '../providers'
import { bundledOnlyCatalog, memoryStorage } from './memory'
import type { RemoteMessage } from './remote'

// 開発用と、テスト用の、つなぎ先の代用品。通信はしない。
// 「自分のサーバー」の代わりに、同じページの中で、もう1つのエンジンを動かし、本物と同じ形のメッセージで、やり取りする。
// 組み合わせのコードは、「maic1:」で始まれば、何でも通る（本物の確かめは、Rust 側にある）。

export interface DevRemote {
  api: ConnectionsApi
  /** テスト用：サーバーの側から、つながりを切る・取り消す */
  drop(fatal: boolean): void
  /** テスト用：サーバーの側のエンジン（つないでいるとき） */
  serverCore(): Core | undefined
  /** テスト用：サーバーに届いた頼みごと */
  requests: { op: string; args: unknown }[]
  /** テスト用：通さないコマンドの種類（権限が無い、の見本） */
  refuse: Set<string>
}

/** 見本の QR コード（絵だけ。読み取れない） */
const SAMPLE_QR =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21" width="240" height="240"><rect width="21" height="21" fill="#fff"/><path d="M1 1h7v7H1zM13 1h7v7h-7zM1 13h7v7H1zM10 10h2v2h-2zM13 13h3v3h-3zM17 17h3v3h-3z" fill="#000"/></svg>'

export function devRemote(options: { withHost?: boolean } = {}): DevRemote {
  let profiles: Profile[] = []
  const messageListeners: ((message: RemoteMessage) => void)[] = []
  const statusListeners: ((status: LinkStatus) => void)[] = []
  let core: Core | undefined
  let open = false
  const requests: { op: string; args: unknown }[] = []
  const refuse = new Set<string>()
  const chosen = new Map<string, string>()
  // チームの見本（コードに「team」が入っているときだけ）。あなたは、管理できる人
  const ME = { id: 'm1', name: 'さくら' }
  let team: TeamInfo = {
    budgetUsd: 50,
    members: [
      { id: 'm1', name: 'さくら', role: 'admin', limitUsd: null, active: true },
      { id: 'm2', name: 'さくら', role: 'runner', limitUsd: 10, active: true },
      { id: 'm3', name: 'たろう', role: 'viewer', limitUsd: null, active: true },
    ],
  }
  let isTeam = false
  const audit: { seq: number; at: number; who: { id: string; name: string; role: string } | null; action: string; detail: unknown }[] = [
    { seq: 1, at: Math.floor(Date.now() / 1000) - 86400, who: null, action: 'server_start', detail: {} },
    { seq: 2, at: Math.floor(Date.now() / 1000) - 86000, who: { ...ME, role: 'admin' }, action: 'member_add', detail: { member: 'm2', role: 'runner' } },
    { seq: 3, at: Math.floor(Date.now() / 1000) - 4000, who: { id: 'm3', name: 'たろう', role: 'viewer' }, action: 'refused', detail: { command: 'send' } },
  ]
  const record = (action: string, detail: unknown): void => void audit.push({ seq: audit.length + 1, at: Math.floor(Date.now() / 1000), who: { ...ME, role: 'admin' }, action, detail })
  const syncTeam = (): void => core?.handle({ type: 'team_sync', team })
  const teamAnswer = (op: string, args: Record<string, unknown>): unknown => {
    const amount = (v: unknown): number | null => {
      if (v === null || v === undefined) return null
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error('team_bad_amount')
      return v
    }
    const done = (): unknown => ({ team, me: { ...ME, role: 'admin' } })
    switch (op) {
      case 'team_get':
        return done()
      case 'team_member_add': {
        const name = String(args.name ?? '').trim()
        if (!name) throw new Error('team_bad_name')
        const id = `m${team.members.length + 1}`
        team = { ...team, members: [...team.members, { id, name, role: args.role as TeamRole, limitUsd: amount(args.limitUsd), active: true }] }
        record('member_add', { member: id, role: args.role })
        syncTeam()
        return { team, added: id }
      }
      case 'team_member_update': {
        const patch = (args.patch ?? {}) as { name?: string; role?: TeamRole; limitUsd?: number | null }
        const admins = team.members.filter((m) => m.active && m.role === 'admin').length
        const target = team.members.find((m) => m.id === args.id && m.active)
        if (!target) throw new Error('team_no_member')
        if (target.role === 'admin' && patch.role && patch.role !== 'admin' && admins <= 1) throw new Error('team_last_admin')
        team = { ...team, members: team.members.map((m) => (m.id === args.id ? { ...m, ...(patch.name ? { name: patch.name } : {}), ...(patch.role ? { role: patch.role } : {}), ...('limitUsd' in patch ? { limitUsd: amount(patch.limitUsd) } : {}) } : m)) }
        record('member_update', { member: args.id, role: patch.role })
        syncTeam()
        return done()
      }
      case 'team_member_remove': {
        const target = team.members.find((m) => m.id === args.id && m.active)
        if (!target) throw new Error('team_no_member')
        if (target.role === 'admin' && team.members.filter((m) => m.active && m.role === 'admin').length <= 1) throw new Error('team_last_admin')
        team = { ...team, members: team.members.map((m) => (m.id === args.id ? { ...m, active: false } : m)) }
        record('member_remove', { member: args.id })
        syncTeam()
        return done()
      }
      case 'team_invite':
        if (!team.members.some((m) => m.id === args.id && m.active)) throw new Error('team_no_member')
        record('member_invite', { member: args.id })
        return { code: 'maic1:dev-sample-invite', svg: SAMPLE_QR, minutes: 10 }
      case 'team_budget_set':
        team = { ...team, budgetUsd: amount(args.budgetUsd) }
        record('team_budget_set', { budgetUsd: team.budgetUsd })
        syncTeam()
        return done()
      case 'audit_list': {
        const before = typeof args.before === 'number' ? args.before : Infinity
        return { records: audit.filter((r) => r.seq < before).reverse().slice(0, Number(args.limit ?? 50)) }
      }
      case 'audit_verify':
        return { ok: true, count: audit.length, head: '3f9a…（見本）' }
      default:
        throw new Error('not_allowed')
    }
  }
  const deliver = (message: RemoteMessage): void => {
    // 本番と同じく、JSON にできる値だけが通る
    const copy = JSON.parse(JSON.stringify(message)) as RemoteMessage
    for (const l of messageListeners) l(copy)
  }
  const status = (s: LinkStatus): void => statusListeners.forEach((l) => l(s))

  const answer = (op: string, args: Record<string, unknown>): unknown => {
    requests.push({ op, args })
    const convId = String(args.convId ?? '')
    switch (op) {
      case 'key_status':
        return { available: false, locked: false, authSupported: false, requireAuth: false, providers: { openai: { configured: true, last4: '1234', host: 'api.openai.com' } } }
      case 'agent_list':
        return [{ kind: 'codex', program: '/usr/local/bin/codex', version: '疑似 0.144.0', isolated: true }]
      case 'workspace_list':
        return [
          { name: 'app', git: true },
          { name: 'docs', git: false },
        ]
      case 'workspace_choose': {
        const name = typeof args.name === 'string' ? args.name : null
        if (name && !['app', 'docs'].includes(name)) throw new Error('not_allowed')
        if (name) chosen.set(convId, name)
        else chosen.delete(convId)
        return { workspace: name ? { path: `/srv/repos/${name}`, git: name === 'app' } : null, name }
      }
      case 'workspace_get':
        return { workspace: chosen.has(convId) ? { path: `/srv/repos/${chosen.get(convId)}`, git: chosen.get(convId) === 'app' } : null, name: chosen.get(convId) ?? null }
      case 'commands_get':
        return { test: 'npm test', allowed: ['npm test'], network: false, consent: [] }
      case 'attach_put':
        return { attached: [{ id: `a${requests.length}`, name: String(args.name), kind: 'text', mime: 'text/plain', size: String(args.data).length }], skipped: [] }
      default:
        if (isTeam) return teamAnswer(op, args)
        throw new Error('not_allowed')
    }
  }

  const host: HostApi | undefined = options.withHost
    ? (() => {
        let devices: PairedDevice[] = []
        let pairing = false
        return {
          status: async () => ({ relay: true, devices, connected: devices.slice(0, 1).map((d) => d.id), pairing }),
          openPairing: async () => {
            pairing = true
            // 見本：少しすると、スマホが組み合わさったことにする
            setTimeout(() => {
              if (!pairing) return
              pairing = false
              devices = [...devices, { id: `d${devices.length + 1}`, name: '見本のスマホ', platform: 'ios', addedAt: Date.now(), lastSeenAt: Date.now() }]
            }, 4000)
            return { code: 'maic1:dev-sample-code', svg: SAMPLE_QR, minutes: 10 }
          },
          closePairing: async () => {
            pairing = false
          },
          revoke: async (id) => {
            const before = devices.length
            devices = devices.filter((d) => d.id !== id)
            return devices.length !== before
          },
        }
      })()
    : undefined

  return {
    requests,
    refuse,
    serverCore: () => core,
    drop(fatal) {
      open = false
      status({ state: 'offline', error: fatal ? 'link_denied: revoked' : 'link_closed', fatal })
    },
    api: {
      host,
      deviceName: 'この PC',
      profiles: async () => profiles,
      async pair(code, name) {
        if (!code.startsWith('maic1:')) throw new Error('pairing_bad_code')
        if (code.includes('expired')) throw new Error('link_denied: pairing_not_open')
        // コードに「team」が入っていれば、チームで動かすサーバーの見本
        const kind = code.includes('team') ? 'team' : 'server'
        const profile: Profile = { id: `${kind}-${profiles.length + 1}`, name: `見本の${kind === 'team' ? 'チームの' : ''}サーバー（${name}）`, direct: ['ws://10.0.0.5:8787'] }
        profiles = [...profiles, profile]
        return profile
      },
      async forget(id) {
        profiles = profiles.filter((p) => p.id !== id)
        return profiles
      },
      async open(id) {
        if (!profiles.some((p) => p.id === id)) throw new Error('remote_unknown_profile')
        // サーバーの側のエンジン（モックの接続先だけが使える。保存は、メモリの中だけ）
        core = createCore(
          {
            provider: (providerId) => createProvider(providerId, () => () => Promise.reject(new Error('desktop_only'))),
            storage: memoryStorage(),
            keyReadiness: async () => ({ locked: false, ready: { openai: true } }),
            onKeysChanged: () => undefined,
            catalog: bundledOnlyCatalog(),
          },
          (event: CoreEvent) => {
            if (open) deliver({ t: 'evt', events: [event] })
          },
        )
        await core.init()
        open = true
        status({ state: 'connecting' })
        status({ state: 'online', via: 'direct' })
        isTeam = id.startsWith('team-')
        if (isTeam) syncTeam()
        deliver({
          t: 'welcome',
          engine: { name: '見本のサーバー', kind: 'server', version: '0.0.0', protocol: 3 },
          caps: { keys: 'server', agents: 'server', workspaces: 'list', attach: 'upload', devices: true, ...(isTeam ? { team: true } : {}) },
          ...(isTeam ? { member: { ...ME, role: 'admin' } } : {}),
        })
      },
      async close() {
        open = false
        core = undefined
      },
      send(message) {
        if (!open || !core) return
        const m = JSON.parse(JSON.stringify(message)) as { t: string; command?: CoreCommand; id?: number; op?: string; args?: Record<string, unknown> }
        if (m.t === 'cmd' && m.command) {
          if (refuse.has(m.command.type)) deliver({ t: 'refused', reason: 'role', command: m.command.type })
          else if (m.command.type === 'team_sync') deliver({ t: 'refused', reason: 'bad_command', command: m.command.type })
          else core.handle(m.command, isTeam ? ME : undefined)
        } else if (m.t === 'req' && typeof m.id === 'number') {
          const id = m.id
          queueMicrotask(() => {
            try {
              deliver({ t: 'res', id, ok: true, value: answer(m.op ?? '', m.args ?? {}) ?? null })
            } catch (err) {
              deliver({ t: 'res', id, ok: false, error: String(err instanceof Error ? err.message : err) })
            }
          })
        }
      },
      onMessage: (listener) => void messageListeners.push(listener),
      onStatus: (listener) => void statusListeners.push(listener),
    },
  }
}
