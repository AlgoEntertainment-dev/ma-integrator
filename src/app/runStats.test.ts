import { describe, expect, it } from 'vitest'
import { runChanges, runElapsedMs, shortDuration } from './runStats'
import type { RunRecord } from './types'

// 0.6.36：返事ごとの、かかった時間と、変えたファイル

const agent = (files: string[], additions: number, deletions: number) => ({ kind: 'codex', branch: 'b', files, additions, deletions })

describe('かかった時間と、変えたファイル（0.6.36）', () => {
  it('時間は、待った時間を引く。終わっていなければ出さない', () => {
    expect(runElapsedMs({ startedAt: 1000, endedAt: 13000 })).toBe(12000)
    expect(runElapsedMs({ startedAt: 1000, endedAt: 13000, waitedMs: 5000 })).toBe(7000)
    expect(runElapsedMs({ startedAt: 1000 })).toBeUndefined()
  })

  it('時間を、時・分・秒に分ける', () => {
    expect(shortDuration(12400)).toEqual({ h: 0, m: 0, s: 12 })
    expect(shortDuration(192000)).toEqual({ h: 0, m: 3, s: 12 })
    expect(shortDuration(3900000)).toEqual({ h: 1, m: 5, s: 0 })
  })

  it('変えたファイルは、作業ごとを合わせ、同じファイルは1つと数える', () => {
    const board = [
      { taskId: 'a', status: 'done', agent: agent(['x.ts', 'y.ts'], 20, 3) },
      { taskId: 'b', status: 'done', agent: agent(['y.ts'], 7, 0) },
      { taskId: 'c', status: 'done' },
    ] as unknown as RunRecord['board']
    expect(runChanges({ board })).toEqual({ files: 2, additions: 27, deletions: 3 })
    expect(runChanges({ board: [] })).toBeUndefined()
    expect(runChanges({})).toBeUndefined()
  })
})
