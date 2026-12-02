import { create } from 'zustand'
import { createRemote, type Capabilities, type EngineInfo, type MemberInfo, type Remote, type RemoteLink, type RemoteMessage } from '../platform/remote'
import { connect, disconnectClient, type ConnectOptions } from './client'
import type { KeyApi } from './platform'

// つなぎ先：この画面が、どのエンジンを操作するか。
// - この PC（デスクトップアプリの中のエンジン）
// - 自分のサーバー（サーバー版）や、スマホから見た PC。組み合わせた相手にだけ、暗号化された通り道でつなぐ
// つなぎ先を替えると、画面の状態は、新しいつなぎ先のものに入れ替わる（会話や設定は、それぞれのエンジンが持っている）。

/** つなぎ先の控え（公開してよいものだけ。秘密は、Rust 側が持つ） */
export interface Profile {
  id: string
  name: string
  direct?: string[]
  relay?: string | null
}

/** この端末に組み合わせた、ほかの端末（スマホなど） */
export interface PairedDevice {
  id: string
  name: string
  platform: string
  addedAt: number
  lastSeenAt: number
  member?: string | null
}

export type LinkStatus = { state: 'connecting' } | { state: 'online'; via: string } | { state: 'offline'; error: string; fatal: boolean }

/** この PC のエンジンに、スマホをつなぐための操作（デスクトップアプリだけ） */
export interface HostApi {
  status(): Promise<{ relay: boolean; devices: PairedDevice[]; connected: string[]; pairing: boolean }>
  /** 組み合わせの受け付けを開く。返るのは、スマホに見せる QR コード（SVG）と、同じ中身の文字 */
  openPairing(): Promise<{ code: string; svg: string; minutes: number }>
  closePairing(): Promise<void>
  revoke(id: string): Promise<boolean>
}

/** つなぎ先を扱う操作（Rust 側が受け持つ） */
export interface ConnectionsApi {
  profiles(): Promise<Profile[]>
  /** 組み合わせる：相手が出したコードを渡して、この端末を覚えてもらう */
  pair(code: string, deviceName: string): Promise<Profile>
  forget(id: string): Promise<Profile[]>
  /** つなぐ（前のつなぎ先は、切る）。切れたら、Rust 側が、つなぎ直す */
  open(id: string): Promise<void>
  close(): Promise<void>
  send(message: unknown): void
  onMessage(listener: (message: RemoteMessage) => void): void
  onStatus(listener: (status: LinkStatus) => void): void
  /** QR コードを読み取る（スマホだけ） */
  scan?(): Promise<string>
  host?: HostApi
  /** この端末の名前の、初めの値（組み合わせのときに、相手に見せる） */
  deviceName?: string
  /** 0.6.43：SSH で別の PC のサーバー版につなぐ（PC のアプリだけ） */
  ssh?: SshApi
}

/** 0.6.43：SSH でつなぐ内容（Rust の maic_core::ssh::SshPlan と同じ形） */
export interface SshPlan {
  host: string
  localPort: number
  remotePort: number
  mode: 'start' | 'tunnel'
  config: string
  pair: boolean
}

/** 0.6.43：SSH の1行を組み立てる（押す前に見せる）・新しいターミナルで始める */
export interface SshApi {
  line(plan: SshPlan): Promise<string>
  open(plan: SshPlan): Promise<void>
}

export interface ConnectionState {
  /**
   * いまのつなぎ先。local は、この PC のエンジン（スマホ版では「まだ、どこにもつないでいない」）。
   * demo は、スマホ版の「デモ」（つなぐ相手が無くても試せる、通信をしない見本のエンジン）
   */
  current: { kind: 'local' } | { kind: 'remote'; profile: Profile } | { kind: 'demo' }
  status: LinkStatus | null
  /** つないだ先の情報と、この画面からできること */
  engine: EngineInfo | null
  caps: Capabilities
  member: MemberInfo | null
  /** 通してもらえなかった操作の知らせ（権限が無い、など） */
  refused: { reason: string; command: string; at: number } | null
  profiles: Profile[]
}

export const useConnection = create<ConnectionState>()(() => ({
  current: { kind: 'local' },
  status: null,
  engine: null,
  caps: {},
  member: null,
  refused: null,
  profiles: [],
}))

let api: ConnectionsApi | undefined
let localOptions: ConnectOptions | undefined
let localOpeners: Pick<KeyApi, 'openKeyPage' | 'openUrl' | 'openLink' | 'openSuggestion'> | undefined
let demoOptions: (() => ConnectOptions) | undefined
/** つないだ（切れた）ときに呼ぶもの（スマホ版が、通知の宛先の登録に使う） */
let statusHook: ((status: LinkStatus, profile: Profile) => void) | undefined
/** 最後につないだ相手を、覚えておく場所（次に開いたときに、つなぎ直す）。秘密は入らない */
const LAST_KEY = 'maic.lastConnection'
const remember = (id: string | null): void => {
  try {
    if (id) localStorage.setItem(LAST_KEY, id)
    else localStorage.removeItem(LAST_KEY)
  } catch {
    // 覚えられない環境（テストなど）では、何もしない
  }
}
let remote: Remote | undefined
/** つなぎ先を替えるたびに増える番号。前のつなぎ先から遅れて届いたものを、捨てるのに使う */
let generation = 0

export const connectionsAvailable = (): boolean => !!api
/** この端末の中に、エンジンがあるか（PC のアプリ）。無ければ（スマホ）、つなぎ先を選ぶまで、何も動かせない */
export const localAvailable = (): boolean => !!localOptions
export const demoAvailable = (): boolean => !!demoOptions
export const hostApi = (): HostApi | undefined => api?.host
export const sshApi = (): SshApi | undefined => api?.ssh
export const canScan = (): boolean => !!api?.scan
export const scanCode = (): Promise<string> => api?.scan?.() ?? Promise.reject(new Error('not_available'))
export const defaultDeviceName = (): string => api?.deviceName ?? ''
/** つないだ先のエンジンへの頼みごと（つないでいなければ、失敗） */
export const remoteRequest = <T>(op: string, args?: unknown): Promise<T> => remote?.request<T>(op, args) ?? Promise.reject(new Error('not_connected'))

/**
 * つなぎ先の仕組みを、使えるようにする。
 * `local` は、この PC のエンジンにつなぐときの設定（スマホには無い）。`openers` は、リンクを、この端末で開く操作
 */
export function setupConnections(options: {
  api: ConnectionsApi
  local?: ConnectOptions
  openers: Pick<KeyApi, 'openKeyPage' | 'openUrl' | 'openLink' | 'openSuggestion'>
  /** スマホ版の「デモ」のエンジンにつなぐ設定を作る */
  demo?: () => ConnectOptions
  onStatus?: (status: LinkStatus, profile: Profile) => void
}): void {
  api = options.api
  localOptions = options.local
  localOpeners = options.openers
  demoOptions = options.demo
  statusHook = options.onStatus
  api.onStatus((status) => {
    const current = useConnection.getState().current
    if (current.kind !== 'remote') return
    useConnection.setState({ status })
    statusHook?.(status, current.profile)
  })
  void refreshProfiles()
}

/** スマホ版：前につないでいた相手がいれば、つなぎ直す */
export async function resumeLastConnection(): Promise<void> {
  await refreshProfiles()
  let last: string | null = null
  try {
    last = localStorage.getItem(LAST_KEY)
  } catch {
    last = null
  }
  const profile = useConnection.getState().profiles.find((p) => p.id === last)
  if (profile) await useRemote(profile)
}

/** スマホ版の「デモ」に、切り替える（通信をしない見本のエンジン。つなぐ相手が無くても、画面を試せる） */
export async function useDemo(): Promise<void> {
  if (!demoOptions) return
  generation++
  remote = undefined
  await api?.close().catch(() => undefined)
  remember(null)
  useConnection.setState({ current: { kind: 'demo' }, status: null, engine: null, caps: {}, member: null, refused: null })
  connect(demoOptions())
}

export async function refreshProfiles(): Promise<void> {
  if (!api) return
  try {
    useConnection.setState({ profiles: await api.profiles() })
  } catch {
    // 読めなければ、前の表示のまま
  }
}

/** 組み合わせる。うまくいったら、つなぎ先の一覧に入る */
export async function pairWith(code: string, deviceName: string): Promise<Profile> {
  if (!api) throw new Error('not_available')
  const profile = await api.pair(code.trim(), deviceName.trim())
  await refreshProfiles()
  return profile
}

export async function forgetProfile(id: string): Promise<void> {
  if (!api) return
  const state = useConnection.getState()
  if (state.current.kind === 'remote' && state.current.profile.id === id) await useLocal()
  useConnection.setState({ profiles: await api.forget(id) })
}

/** そのつなぎ先に、切り替える */
export async function useRemote(profile: Profile): Promise<void> {
  if (!api || !localOpeners) return
  const mine = ++generation
  const source = api
  // 前のつなぎ先から遅れて届いたものは、捨てる
  const link: RemoteLink = {
    send: (message) => {
      if (mine === generation) source.send(message)
    },
    onMessage: (listener) =>
      source.onMessage((message) => {
        if (mine === generation) listener(message)
      }),
  }
  remote = createRemote(link, localOpeners)
  remote.onWelcome((welcome) => {
    useConnection.setState({ engine: welcome.engine, caps: welcome.caps ?? {}, member: welcome.member ?? null })
  })
  remote.onRefused((reason, command) => useConnection.setState({ refused: { reason, command, at: Date.now() } }))
  useConnection.setState({ current: { kind: 'remote', profile }, status: { state: 'connecting' }, engine: null, caps: {}, member: null, refused: null })
  // 画面の状態を、新しいつなぎ先のものに入れ替える。状態の全体は、つながったとき（welcome）に取りに行く
  connect({ transport: remote.transport, keyApi: remote.keyApi, files: remote.files, agents: remote.agents, waitForLink: true })
  remember(profile.id)
  await api.open(profile.id)
}

/** この PC のエンジンに、戻る */
export async function useLocal(): Promise<void> {
  if (!api) return
  generation++
  remote = undefined
  await api.close().catch(() => undefined)
  remember(null)
  useConnection.setState({ current: { kind: 'local' }, status: null, engine: null, caps: {}, member: null, refused: null })
  // この端末の中にエンジンがあれば、そこに戻る。無ければ（スマホ）、どこにもつないでいない状態にする
  if (localOptions) connect(localOptions)
  else disconnectClient()
}

export const dismissRefused = (): void => useConnection.setState({ refused: null })

/** テスト用：はじめの状態に戻す */
export function resetConnectionsForTest(): void {
  api = undefined
  localOptions = undefined
  localOpeners = undefined
  demoOptions = undefined
  statusHook = undefined
  remote = undefined
  generation = 0
  useConnection.setState({ current: { kind: 'local' }, status: null, engine: null, caps: {}, member: null, refused: null, profiles: [] })
}
