import type { CoreCommand, CoreEvent } from '../app/protocol'
import type { Actor } from '../app/types'
import type { PolyfillHost } from './polyfills'

// エンジンと Rust のあいだの、JSON のやり取りの通り道。
// ここは、ほかの部品（接続先の定義など）を取り込まない：足りない道具（polyfills.ts）を入れる前に、動かせるようにするため。

/** エンジン → Rust */
export type Outgoing =
  | { t: 'call'; id: number; op: string; args: unknown }
  | { t: 'timer'; id: number; ms: number }
  | { t: 'timer_clear'; id: number }
  | { t: 'event'; event: CoreEvent }
  | { t: 'ready' }
  | { t: 'log'; text: string }

/** Rust → エンジン */
export type Incoming =
  | { t: 'result'; id: number; ok: true; value: unknown }
  | { t: 'result'; id: number; ok: false; error: string }
  | { t: 'stream'; id: number; data: unknown }
  | { t: 'timer'; id: number }
  | { t: 'command'; command: CoreCommand; actor?: Actor }
  | { t: 'notify'; what: 'keys' | 'agents' }

export interface Bridge {
  /** Rust の窓口に頼む。途中で流れてくるものは onStream に届く */
  call<T>(op: string, args?: unknown, onStream?: (data: unknown) => void): Promise<T>
  /** Rust から届いたものを受け取る */
  receive(message: Incoming): void
  emit(event: CoreEvent): void
  ready(): void
  onCommand(listener: (command: CoreCommand, actor?: Actor) => void): void
  onNotify(what: 'keys' | 'agents', listener: () => void): void
  /** タイマーと、記録（polyfills.ts が使う） */
  timers: Pick<PolyfillHost, 'setTimer' | 'clearTimer' | 'log'>
}

export function createBridge(send: (message: Outgoing) => void): Bridge {
  let nextId = 1
  const calls = new Map<number, { resolve(value: unknown): void; reject(err: Error): void; onStream?: (data: unknown) => void }>()
  const timers = new Map<number, () => void>()
  const commandListeners: ((command: CoreCommand, actor?: Actor) => void)[] = []
  const notifyListeners: { what: string; listener: () => void }[] = []
  return {
    call<T>(op: string, args: unknown = {}, onStream?: (data: unknown) => void): Promise<T> {
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        calls.set(id, { resolve: resolve as (value: unknown) => void, reject, onStream })
        send({ t: 'call', id, op, args })
      })
    },
    receive(message) {
      switch (message.t) {
        case 'result': {
          const call = calls.get(message.id)
          calls.delete(message.id)
          if (!call) return
          if (message.ok) call.resolve(message.value)
          else call.reject(new Error(message.error))
          return
        }
        case 'stream':
          calls.get(message.id)?.onStream?.(message.data)
          return
        case 'timer': {
          const fn = timers.get(message.id)
          timers.delete(message.id)
          fn?.()
          return
        }
        case 'command':
          for (const listener of commandListeners) listener(message.command, message.actor)
          return
        case 'notify':
          for (const l of notifyListeners) if (l.what === message.what) l.listener()
          return
      }
    },
    emit: (event) => send({ t: 'event', event }),
    ready: () => send({ t: 'ready' }),
    onCommand: (listener) => void commandListeners.push(listener),
    onNotify: (what, listener) => void notifyListeners.push({ what, listener }),
    timers: {
      setTimer(fn, ms) {
        const id = nextId++
        timers.set(id, fn)
        send({ t: 'timer', id, ms })
        return id
      },
      clearTimer(id) {
        if (timers.delete(id)) send({ t: 'timer_clear', id })
      },
      log: (text) => send({ t: 'log', text }),
    },
  }
}
