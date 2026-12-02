import { beforeEach, describe, expect, it } from 'vitest'
import { createMockProvider } from '../engine'
import { BUNDLED_CATALOG } from '../catalog'
import { bundledOnlyCatalog, inProcessLink, memoryStorage, noKeyApi } from '../platform/memory'
import {
  checkUpdateNow,
  connect,
  dismissEditNotice,
  getAppState,
  installUpdate,
  newConversation,
  receive,
  removeConversation,
  resetClientForTest,
  send,
  updateSeat,
} from './client'
import { createCore } from './core'
import type { CoreCommand, CoreEvent } from './protocol'
import { DEFAULT_SETTINGS } from './types'
import type { UpdateInfo, UpdaterApi } from './updater'

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error('timed out')
}

/** 画面（client）と、同じ場所で動くコアをつなぐ */
async function start() {
  const mock = createMockProvider({ respond: () => 'こんにちは、世界'.repeat(4), delayMs: 1, chunkSize: 3 })
  const link = inProcessLink()
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage(),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
    },
    link.emit,
  )
  link.attach(core)
  await core.init()
  connect({ transport: link.transport, keyApi: noKeyApi })
  return { core, mock }
}

const S = { ...DEFAULT_SETTINGS, defaultBudgetUsd: 0.5, maxOutputTokens: 4096, refreshHours: 6, favorites: [] as string[] }

beforeEach(() => resetClientForTest())

describe('画面側：コアの状態の写しを持ち、操作はコマンドで送る', () => {
  it('つなぐと、状態の全体を受け取り、先頭の会話を開く', async () => {
    const { core } = await start()
    const s = getAppState()
    expect(s.loaded).toBe(true)
    expect(s.conversations).toEqual(core.getState().conversations)
    expect(s.currentId).toBe(core.getState().conversations[0].id)
  })

  it('送信すると、コアが実行し、画面の写しに発言が現れる', async () => {
    const { core } = await start()
    const conv = getAppState().conversations[0]
    updateSeat(conv.id, conv.seats[0].id, { providerId: 'mock', modelId: 'mock/model' })
    send(conv.id, 'やあ')
    await until(() => core.getState().conversations[0].runs[0]?.status === 'completed')
    // 断片は少しためてから反映するので、少し待つ
    await until(() => getAppState().conversations[0].entries[1]?.status === 'done')
    expect(getAppState().conversations[0].entries[1].content).toBe('こんにちは、世界'.repeat(4))
    expect(getAppState().conversations[0]).toEqual(core.getState().conversations[0])
  })

  it('新しい会話を作ると、その会話を開く。開いている会話を消すと、先頭の会話に移る', async () => {
    await start()
    const first = getAppState().currentId
    newConversation()
    const created = getAppState().currentId
    expect(created).not.toBe(first)
    expect(getAppState().conversations.map((c) => c.id)).toEqual([created, first])
    removeConversation(created!)
    expect(getAppState().currentId).toBe(first)
  })

  it('イベントの番号に抜けがあったら、反映せずに、全体を取り直す', () => {
    const sent: CoreCommand[] = []
    const snapshot = (seq: number): CoreEvent => ({
      type: 'snapshot',
      seq,
      state: {
        protocol: 2,
        seq,
        conversations: [],
        settings: { ...S, defaultBudgetUsd: 0.5 },
        models: {},
        keys: { locked: false, ready: {} },
        catalog: BUNDLED_CATALOG,
        news: { items: [], dismissedAt: 0 },
      },
    })
    connect({ transport: { send: (c) => sent.push(c), onEvent: () => undefined }, keyApi: noKeyApi })
    expect(sent).toEqual([{ type: 'hello' }])
    receive(snapshot(10))
    receive({ type: 'settings', seq: 11, settings: { ...S, defaultBudgetUsd: 1 } })
    expect(getAppState().settings.defaultBudgetUsd).toBe(1)
    // 12 が抜けて 13 が届いた
    receive({ type: 'settings', seq: 13, settings: { ...S, defaultBudgetUsd: 9 } })
    expect(getAppState().settings.defaultBudgetUsd).toBe(1)
    expect(sent).toEqual([{ type: 'hello' }, { type: 'hello' }])
    // 取り直した全体が届けば、そこから続きを受け取れる
    receive(snapshot(20))
    receive({ type: 'settings', seq: 21, settings: { ...S, defaultBudgetUsd: 3 } })
    expect(getAppState().settings.defaultBudgetUsd).toBe(3)
  })
})

describe('画面側：アプリ本体の更新', () => {
  const info: UpdateInfo = { version: '0.3.0', notes: '・不具合の修正' }
  const idleTransport = { send: () => undefined, onEvent: () => undefined }

  it('更新の仕組みが無い環境では、何も確認しない', async () => {
    connect({ transport: idleTransport, keyApi: noKeyApi })
    checkUpdateNow()
    installUpdate()
    await tick()
    expect(getAppState().update).toEqual({ status: 'idle' })
    expect(getAppState().appVersion).toBeNull()
  })

  it('つなぐとすぐに更新を確認し、見つかったら、版と更新内容を画面に出す。押すと適用する', async () => {
    let installs = 0
    let available: UpdateInfo | null = null
    const updater: UpdaterApi = {
      configured: async () => true,
      currentVersion: async () => '0.2.0',
      check: async () => available,
      install: async (onProgress) => {
        installs++
        onProgress(1)
      },
    }
    connect({ transport: idleTransport, keyApi: noKeyApi, updater })
    await until(() => getAppState().update.status === 'none')
    expect(getAppState().appVersion).toBe('0.2.0')
    // 更新が無いあいだは、押しても何もしない
    installUpdate()
    await tick()
    expect(installs).toBe(0)

    available = info
    checkUpdateNow()
    await until(() => getAppState().update.status === 'available')
    expect(getAppState().update).toEqual({ status: 'available', info })
    installUpdate()
    await until(() => installs === 1)
    expect(getAppState().update).toEqual({ status: 'installing', info, progress: 1 })
  })

  it('同時に編集したときの知らせ：自分の計画の編集が入らなかった／ほかの画面が、いま見ている会話を変えた', async () => {
    await start()
    const convId = getAppState().currentId!
    const conv = getAppState().conversations.find((c) => c.id === convId)!
    const seq = (): number => getAppState().seq + 1
    // ほかの画面の編集が入らなかった知らせは、この画面には出さない
    receive({ type: 'conflict', convId, what: 'plan', by: 'someone-else', seq: seq() })
    expect(getAppState().editNotice).toBeNull()
    // 入力していないときは、ほかの画面が会話を変えても、知らせない（画面は、最新の内容になる）
    receive({ type: 'conversation', conversation: { ...conv, title: 'ほかの画面が変えた' }, by: 'someone-else', seq: seq() })
    expect(getAppState().conversations.find((c) => c.id === convId)?.title).toBe('ほかの画面が変えた')
    expect(getAppState().editNotice).toBeNull()
    // 入力している途中（入力欄にカーソルがある）に、ほかの画面が変えたら、知らせる
    const realDocument = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = { activeElement: { tagName: 'TEXTAREA' } }
    try {
      receive({ type: 'conversation', conversation: { ...conv, title: 'また変えた' }, by: 'someone-else', seq: seq() })
      expect(getAppState().editNotice).toEqual({ convId, kind: 'other' })
      dismissEditNotice()
      // 実行の進みなど、どの画面のコマンドでもない変化では、知らせない
      receive({ type: 'conversation', conversation: { ...conv, title: '実行が進んだ' }, seq: seq() })
      expect(getAppState().editNotice).toBeNull()
    } finally {
      ;(globalThis as { document?: unknown }).document = realDocument
    }
  })

})
