// メモリの中だけの、中継の置き場所（テストと、手元のサーバー用）。止めると、全部消える。
import type { PushTarget } from '../push/types.ts'
import { MemoryCounters } from '../shared/util.ts'
import type { ConnectionRecord, DeviceSession, EngineHello, EngineRecord, RelayStores } from './types.ts'

export interface MemoryRelayStores extends RelayStores {
  data: {
    engines: Map<string, EngineRecord>
    connections: Map<string, ConnectionRecord>
    sessions: Map<string, Map<string, DeviceSession>>
    pushTargets: Map<string, PushTarget>
  }
}

export function createMemoryRelayStores(): MemoryRelayStores {
  const engines = new Map<string, EngineRecord>()
  const connections = new Map<string, ConnectionRecord>()
  const sessions = new Map<string, Map<string, DeviceSession>>()
  const pushTargets = new Map<string, PushTarget>()
  const copy = <T>(value: T | undefined): T | null => (value === undefined ? null : structuredClone(value))

  return {
    data: { engines, connections, sessions, pushTargets },
    engines: {
      get: async (engineId) => copy(engines.get(engineId)),
      async claim(engineId, secretHash) {
        if (!engines.has(engineId)) engines.set(engineId, { engineId, secretHash, licenseId: null, connectionId: null, devices: [], pairing: false })
        return structuredClone(engines.get(engineId)!)
      },
      async attach(engineId, hello: EngineHello) {
        const engine = engines.get(engineId)
        if (!engine) return null
        const previous = engine.connectionId
        Object.assign(engine, { connectionId: hello.connectionId, devices: [...hello.devices], pairing: hello.pairing, licenseId: hello.licenseId })
        return previous
      },
      async allow(engineId, devices, pairing) {
        const engine = engines.get(engineId)
        if (engine) Object.assign(engine, { devices: [...devices], pairing })
      },
      async detach(engineId, connectionId) {
        const engine = engines.get(engineId)
        if (!engine || engine.connectionId !== connectionId) return false
        engine.connectionId = null
        return true
      },
    },
    connections: {
      get: async (connectionId) => copy(connections.get(connectionId)),
      async put(record) {
        connections.set(record.connectionId, structuredClone(record))
      },
      async remove(connectionId) {
        connections.delete(connectionId)
      },
    },
    sessions: {
      async add(engineId, session, max) {
        const list = sessions.get(engineId) ?? new Map<string, DeviceSession>()
        if (list.size >= max) return false
        list.set(session.sid, structuredClone(session))
        sessions.set(engineId, list)
        return true
      },
      get: async (engineId, sid) => copy(sessions.get(engineId)?.get(sid)),
      list: async (engineId) => [...(sessions.get(engineId)?.values() ?? [])].map((session) => structuredClone(session)),
      async remove(engineId, sid) {
        sessions.get(engineId)?.delete(sid)
      },
    },
    pushTargets: {
      get: async (engineId, deviceId) => copy(pushTargets.get(engineId + '/' + deviceId)),
      async put(engineId, deviceId, target) {
        pushTargets.set(engineId + '/' + deviceId, structuredClone(target))
      },
      async remove(engineId, deviceId) {
        pushTargets.delete(engineId + '/' + deviceId)
      },
    },
    counters: new MemoryCounters(),
  }
}
