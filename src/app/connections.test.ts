import { beforeEach, describe, expect, it } from 'vitest'
import { createMockProvider } from '../engine'
import { devRemote } from '../platform/devRemote'
import { bundledOnlyCatalog, inProcessLink, memoryStorage, noKeyApi } from '../platform/memory'
import { createRemote, type RemoteLink, type RemoteMessage } from '../platform/remote'
import { canChooseWorkspace, canEditAgents, chooseWorkspace, connect, getAppState, keys, newConversation, pickFiles, resetClientForTest, type ConnectOptions } from './client'
import { forgetProfile, pairWith, remoteRequest, resetConnectionsForTest, setupConnections, useConnection, useLocal, useRemote } from './connections'
import { createCore } from './core'

// つなぎ先の切り替え：この PC のエンジン ⇄ 自分のサーバーのエンジン。
// サーバーの側は、同じ形のメッセージで話す代用品（platform/devRemote.ts）。本物の暗号化と組み合わせは、Rust 側のテストにある。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out: ${what}`)
}

/** この PC のエンジン（同じ場所で動くコア）につなぐ設定 */
async function localEngine(): Promise<ConnectOptions> {
  const mock = createMockProvider({ respond: () => 'ok' })
  const link = inProcessLink()
  const core = createCore(
    { provider: (id) => (id === 'mock' ? mock : undefined), storage: memoryStorage(), keyReadiness: async () => ({ locked: false, ready: {} }), onKeysChanged: () => undefined, catalog: bundledOnlyCatalog() },
    link.emit,
  )
  link.attach(core)
  await core.init()
  return { transport: link.transport, keyApi: noKeyApi }
}

beforeEach(() => {
  resetClientForTest()
  resetConnectionsForTest()
})

describe('つなぎ先の切り替え', () => {
  it('組み合わせて、サーバーにつなぐと、画面の状態は、サーバーのエンジンのものに入れ替わる。戻ると、この PC のものに戻る', async () => {
    const local = await localEngine()
    const server = devRemote()
    connect(local)
    setupConnections({ api: server.api, local, openers: noKeyApi })
    await until(() => getAppState().loaded, 'local loaded')
    // この PC のエンジンには、最初から会話が1つある。もう1つ作って、題名で見分けられるようにする
    newConversation()
    await until(() => getAppState().conversations.length === 2, 'local conversation')
    const localIds = getAppState().conversations.map((c) => c.id).sort()

    // 組み合わせ：形の違うコード・使えないコードは、断られる
    await expect(pairWith('https://example.com', 'PC')).rejects.toThrow('pairing_bad_code')
    await expect(pairWith('maic1:expired', 'PC')).rejects.toThrow('pairing_not_open')
    const profile = await pairWith('  maic1:sample  ', '  わたしの PC ')
    expect(useConnection.getState().profiles).toEqual([profile])

    await useRemote(profile)
    await until(() => getAppState().loaded && useConnection.getState().status?.state === 'online', 'remote loaded')
    // 前のつなぎ先（この PC）の会話は、画面に残らない（出ているのは、サーバーのエンジンの会話）
    expect(getAppState().conversations.map((c) => c.id)).toEqual(server.serverCore()?.getState().conversations.map((c) => c.id))
    expect(getAppState().conversations.some((c) => localIds.includes(c.id))).toBe(false)
    expect(useConnection.getState()).toMatchObject({ current: { kind: 'remote', profile }, engine: { name: '見本のサーバー', kind: 'server' }, caps: { keys: 'server', workspaces: 'list' } })
    // 操作は、サーバーのエンジンに届く
    const before = server.serverCore()?.getState().conversations.length ?? 0
    newConversation()
    await until(() => getAppState().conversations.length === before + 1, 'remote conversation')
    expect(server.serverCore()?.getState().conversations).toHaveLength(before + 1)

    // この PC に戻ると、この PC の会話が出る
    await useLocal()
    await until(() => getAppState().loaded && getAppState().conversations.length === 2, 'back to local')
    expect(getAppState().conversations.map((c) => c.id).sort()).toEqual(localIds)
    expect(useConnection.getState()).toMatchObject({ current: { kind: 'local' }, status: null, engine: null })
    // 戻ったあとに、前のつなぎ先から遅れて届いたものは、捨てる
    server.drop(false)
    expect(useConnection.getState().status).toBeNull()
  })

  it('サーバーにつないでいるあいだ：キーは見るだけ、エージェントは見るだけ、作業場所は名前で選ぶ', async () => {
    const local = await localEngine()
    const server = devRemote()
    connect(local)
    setupConnections({ api: server.api, local, openers: noKeyApi })
    await useRemote(await pairWith('maic1:sample', 'PC'))
    await until(() => getAppState().loaded, 'remote loaded')
    await until(() => getAppState().keyStatus?.providers.openai?.configured === true, 'key status')
    // キー：登録してあるかどうかと、末尾4文字だけ。登録・削除は、できない
    expect(getAppState().keyStatus).toMatchObject({ available: false, providers: { openai: { configured: true, last4: '1234' } } })
    expect(await keys().set('openai', 'sk-should-not-leave-this-device')).toEqual({ ok: false, reason: 'not_allowed' })
    await expect(keys().remove('openai')).rejects.toThrow('not_allowed')
    expect(JSON.stringify(server.requests)).not.toContain('sk-should-not-leave')
    // エージェント：見るだけ
    expect(canEditAgents()).toBe(false)
    // 作業場所：サーバーの設定にあるものから、名前で選ぶ。無い名前は、サーバーが断る
    expect(canChooseWorkspace()).toBe(true)
    const convId = getAppState().conversations[0].id
    await chooseWorkspace(convId, 'app')
    expect(server.requests.at(-1)).toEqual({ op: 'workspace_choose', args: { convId, name: 'app' } })
    await expect(chooseWorkspace(convId, '/etc')).rejects.toThrow('not_allowed')
    await expect(remoteRequest('agent_register', {})).rejects.toThrow('not_allowed')
  })

  it('切れたら、状態に出る。通してもらえなかった操作は、知らせる。つなぎ先を忘れると、この PC に戻る', async () => {
    const local = await localEngine()
    const server = devRemote()
    connect(local)
    setupConnections({ api: server.api, local, openers: noKeyApi })
    const profile = await pairWith('maic1:sample', 'PC')
    await useRemote(profile)
    await until(() => getAppState().loaded, 'remote loaded')
    // 権限が無くて通らなかったコマンド
    const count = getAppState().conversations.length
    server.refuse.add('conversation_new')
    newConversation()
    await until(() => useConnection.getState().refused !== null, 'refused')
    expect(useConnection.getState().refused).toMatchObject({ reason: 'role', command: 'conversation_new' })
    expect(getAppState().conversations).toHaveLength(count)
    // 切れた（つなぎ直し中）／取り消された（つなぎ直さない）
    server.drop(false)
    expect(useConnection.getState().status).toEqual({ state: 'offline', error: 'link_closed', fatal: false })
    server.drop(true)
    expect(useConnection.getState().status).toMatchObject({ state: 'offline', fatal: true })
    await forgetProfile(profile.id)
    expect(useConnection.getState()).toMatchObject({ current: { kind: 'local' }, profiles: [] })
    await until(() => getAppState().loaded, 'local again')
  })
})

describe('別の場所のエンジンとの橋渡し', () => {
  function fakeLink() {
    const sent: { t: string; [key: string]: unknown }[] = []
    let listener: ((message: RemoteMessage) => void) | undefined
    const link: RemoteLink = { send: (m) => void sent.push(JSON.parse(JSON.stringify(m))), onMessage: (l) => void (listener = l) }
    return { link, sent, deliver: (m: RemoteMessage) => listener?.(m) }
  }

  it('つながるたび（つなぎ直しを含む）と、取りこぼしの知らせで、状態の全体を取り直す', () => {
    const { link, sent, deliver } = fakeLink()
    const remote = createRemote(link, noKeyApi)
    const events: string[] = []
    remote.transport.onEvent((e) => events.push(e.type))
    deliver({ t: 'welcome', engine: { name: 'S' } })
    deliver({ t: 'resync' })
    expect(sent).toEqual([
      { t: 'cmd', command: { type: 'hello' } },
      { t: 'cmd', command: { type: 'hello' } },
    ])
    // イベントは、まとめて届いても、順に渡る
    deliver({ t: 'evt', events: [{ type: 'news', seq: 1, news: { arrivals: [], dismissedAt: 0 } }, { type: 'conversation_removed', seq: 2, id: 'c' }] as never })
    expect(events).toEqual(['news', 'conversation_removed'])
  })

  it('頼みごとは、番号で返事と結び付く。添付は、この画面で選んだファイルを、中身ごと送る', async () => {
    const { link, sent, deliver } = fakeLink()
    const remote = createRemote(link, noKeyApi, async () => [{ name: 'メモ.txt', bytes: new TextEncoder().encode('メモです') }])
    const asked = remote.request<number>('echo', { x: 1 })
    expect(sent[0]).toEqual({ t: 'req', id: 1, op: 'echo', args: { x: 1 } })
    deliver({ t: 'res', id: 1, ok: true, value: 42 })
    expect(await asked).toBe(42)
    const failed = remote.request('nope')
    deliver({ t: 'res', id: 2, ok: false, error: 'not_allowed' })
    await expect(failed).rejects.toThrow('not_allowed')

    const picking = remote.files.pickFiles('c1')
    await until(() => sent.length === 3, 'attach_put')
    expect(sent[2]).toEqual({ t: 'req', id: 3, op: 'attach_put', args: { convId: 'c1', name: 'メモ.txt', data: '44Oh44Oi44Gn44GZ' } })
    deliver({ t: 'res', id: 3, ok: true, value: { attached: [{ id: 'a1', name: 'メモ.txt', kind: 'text', mime: 'text/plain', size: 12 }], skipped: [] } })
    expect((await picking).attached[0].id).toBe('a1')
    // この画面からは、フォルダを選ぶダイアログは使わない
    expect(await remote.files.pickWorkspace('c1')).toBeNull()
    void pickFiles
  })
})
