import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUpdateWatcher, type UpdateInfo, type UpdateState, type UpdaterApi } from './updater'

const info: UpdateInfo = { version: '0.3.0', notes: '・新しいモデルに対応\n・不具合の修正', date: '2026-11-20' }

function fakeApi(over: Partial<UpdaterApi> = {}): UpdaterApi & { checks: number; installs: number } {
  const api = {
    checks: 0,
    installs: 0,
    configured: async () => true,
    currentVersion: async () => '0.2.0',
    check: async (): Promise<UpdateInfo | null> => {
      api.checks++
      return null
    },
    install: async (onProgress: (fraction: number | null) => void) => {
      api.installs++
      onProgress(0.5)
      onProgress(1)
    },
    ...over,
  }
  return api
}

const watch = (api: UpdaterApi, intervalMs = 1000) => {
  const states: UpdateState[] = []
  const watcher = createUpdateWatcher(api, (s) => states.push(s), { intervalMs, now: () => 1234 })
  return { watcher, states }
}

afterEach(() => vi.useRealTimers())

describe('定期の確認を、環境の側（Rust 側）が受け持つとき', () => {
  it('画面の側は起動時に1回だけ確認し、あとは「見つけた」の知らせを受けてお知らせを出す', async () => {
    let checks = 0
    let found: ((info: UpdateInfo) => void) | undefined
    const states: UpdateState[] = []
    const api: UpdaterApi = {
      configured: async () => true,
      currentVersion: async () => '0.2.0',
      check: async () => {
        checks++
        return null
      },
      install: async () => undefined,
      onFound: (listener) => {
        found = listener
      },
    }
    const watcher = createUpdateWatcher(api, (s) => states.push(s), { intervalMs: 5 })
    watcher.start()
    await new Promise((r) => setTimeout(r, 40))
    // 間隔（5ミリ秒）を何回分も過ぎたが、画面の側からは、起動時の1回しか確認していない
    expect(checks).toBe(1)
    expect(watcher.getState().status).toBe('none')

    // 画面を閉じているあいだも確認している側から、知らせが届く
    found?.({ version: '0.3.0', notes: '直したこと' })
    expect(watcher.getState()).toEqual({ status: 'available', info: { version: '0.3.0', notes: '直したこと' } })
    watcher.stop()
    // 止めたあとの知らせは、受けない
    found?.({ version: '0.4.0', notes: '' })
    expect(watcher.getState()).toMatchObject({ status: 'available', info: { version: '0.3.0' } })
  })

  it('適用の途中に届いた知らせでは、表示を変えない', async () => {
    let found: ((info: UpdateInfo) => void) | undefined
    let finish: (() => void) | undefined
    const api: UpdaterApi = {
      configured: async () => true,
      currentVersion: async () => '0.2.0',
      check: async () => ({ version: '0.3.0', notes: '' }),
      install: () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
      onFound: (listener) => {
        found = listener
      },
    }
    const watcher = createUpdateWatcher(api, () => undefined)
    watcher.start()
    await new Promise((r) => setTimeout(r, 10))
    void watcher.install()
    expect(watcher.getState().status).toBe('installing')
    found?.({ version: '0.3.0', notes: '' })
    expect(watcher.getState().status).toBe('installing')
    finish?.()
    watcher.stop()
  })
})

describe('アプリ本体の更新', () => {
  it('新しい版が無ければ、何も出さない', async () => {
    const { watcher, states } = watch(fakeApi())
    await watcher.checkNow()
    expect(states).toEqual([{ status: 'checking' }, { status: 'none', checkedAt: 1234 }])
  })

  it('新しい版があれば、版の番号と更新内容を知らせる', async () => {
    const { watcher } = watch(fakeApi({ check: async () => info }))
    await watcher.checkNow()
    expect(watcher.getState()).toEqual({ status: 'available', info })
  })

  it('ワンクリックで適用する：進み具合を知らせながら、ダウンロードして入れ替える', async () => {
    const api = fakeApi({ check: async () => info })
    const { watcher, states } = watch(api)
    await watcher.checkNow()
    await watcher.install()
    expect(api.installs).toBe(1)
    expect(states.filter((s) => s.status === 'installing').map((s) => (s.status === 'installing' ? s.progress : null))).toEqual([0, 0.5, 1])
  })

  it('更新が見つかっていないときは、適用しない', async () => {
    const api = fakeApi()
    const { watcher } = watch(api)
    await watcher.install()
    await watcher.checkNow()
    await watcher.install()
    expect(api.installs).toBe(0)
  })

  it('起動時に1回確認し、そのあとも定期的に確認する', async () => {
    vi.useFakeTimers()
    const api = fakeApi()
    const { watcher } = watch(api, 1000)
    watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(api.checks).toBe(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(api.checks).toBe(4)
    watcher.stop()
    await vi.advanceTimersByTimeAsync(3000)
    expect(api.checks).toBe(4)
  })

  it('起動中に新しい版が出たら、次の定期確認で見つける', async () => {
    vi.useFakeTimers()
    let published: UpdateInfo | null = null
    const { watcher } = watch(fakeApi({ check: async () => published }), 1000)
    watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(watcher.getState().status).toBe('none')
    published = info
    await vi.advanceTimersByTimeAsync(1000)
    expect(watcher.getState()).toEqual({ status: 'available', info })
    watcher.stop()
  })

  it('更新の配布元がまだ設定されていなければ、確認しにいかない', async () => {
    vi.useFakeTimers()
    const api = fakeApi({ configured: async () => false })
    const { watcher } = watch(api, 1000)
    watcher.start()
    await vi.advanceTimersByTimeAsync(5000)
    await watcher.checkNow()
    expect(api.checks).toBe(0)
    expect(watcher.getState()).toEqual({ status: 'unconfigured' })
  })

  it('設定されているかを確かめられなかったら、確認しにいく', async () => {
    vi.useFakeTimers()
    const api = fakeApi({
      configured: async () => {
        throw new Error('unknown command')
      },
    })
    const { watcher } = watch(api, 1000)
    watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(api.checks).toBe(1)
    watcher.stop()
  })

  it('確認に失敗したら、そのことを伝える。次の確認で、また試す', async () => {
    let fail = true
    const { watcher } = watch(
      fakeApi({
        check: async () => {
          if (fail) throw new Error('network')
          return info
        },
      }),
    )
    await watcher.checkNow()
    expect(watcher.getState()).toEqual({ status: 'error', message: 'network' })
    fail = false
    await watcher.checkNow()
    expect(watcher.getState().status).toBe('available')
  })

  it('見つけた更新は、あとの確認が失敗しても消さない', async () => {
    let fail = false
    const { watcher } = watch(
      fakeApi({
        check: async () => {
          if (fail) throw new Error('network')
          return info
        },
      }),
    )
    await watcher.checkNow()
    fail = true
    await watcher.checkNow()
    expect(watcher.getState()).toEqual({ status: 'available', info })
  })

  it('適用に失敗したら、理由を伝え、もう一度適用できる', async () => {
    let fail = true
    const api = fakeApi({
      check: async () => info,
      install: async () => {
        if (fail) throw new Error('signature mismatch')
      },
    })
    const { watcher } = watch(api)
    await watcher.checkNow()
    await watcher.install()
    expect(watcher.getState()).toEqual({ status: 'error', message: 'signature mismatch', info })
    fail = false
    await watcher.install()
    expect(watcher.getState().status).toBe('installing')
  })

  it('適用の途中では、重ねて確認しない', async () => {
    let finish: (() => void) | undefined
    const api = fakeApi({
      check: async () => {
        api.checks++
        return info
      },
      install: () => new Promise<void>((resolve) => (finish = resolve)),
    })
    const { watcher } = watch(api)
    await watcher.checkNow()
    const installing = watcher.install()
    await watcher.checkNow()
    expect(api.checks).toBe(1)
    finish?.()
    await installing
  })
})
