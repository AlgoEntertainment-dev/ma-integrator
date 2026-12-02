import type { Entry, Seat } from './types'

export const seat = (id: string, name = id.toUpperCase(), role?: string): Seat => ({
  id,
  name,
  providerId: 'mock',
  modelId: 'mock/model',
  role,
})

let counter = 0

export const userEntry = (content: string, runId = 'r1'): Entry => ({
  id: `u${++counter}`,
  runId,
  seatId: null,
  speakerName: 'ユーザー',
  kind: 'message',
  status: 'done',
  content,
  createdAt: counter,
})

export const seatEntry = (s: Seat, content: string, extra: Partial<Entry> = {}): Entry => ({
  id: `e${++counter}`,
  runId: 'r1',
  seatId: s.id,
  speakerName: s.name,
  kind: 'message',
  status: 'done',
  content,
  createdAt: counter,
  ...extra,
})

/** 連番のID（テストを決定的にする） */
export const idGen = (prefix = 'id'): (() => string) => {
  let n = 0
  return () => `${prefix}${++n}`
}
