import { describe, expect, it } from 'vitest'
import { canRewindAt, chatRewindTarget, latestRewind, rewindRange, undoBlock } from './rewind'
import { visibleEntries } from '../engine/history'
import type { Entry } from '../engine'
import type { Conversation, Rewind, RunRecord } from './types'

const entry = (id: string, runId: string, seatId: string | null, createdAt: number, extra: Partial<Entry> = {}): Entry =>
  ({ id, runId, seatId, speakerName: seatId ?? '人', kind: 'message', status: 'done', content: id, createdAt, ...extra }) as Entry

const run = (id: string, startedAt: number, extra: Partial<RunRecord> = {}): RunRecord => ({ id, mode: 'manager', status: 'completed', startedAt, ...extra }) as RunRecord

const agentRun = (id: string, startedAt: number, extra: Partial<RunRecord> = {}): RunRecord =>
  run(id, startedAt, { board: [{ taskId: 'd1', status: 'done', agent: { kind: 'claude', key: 't1', files: [], additions: 0, deletions: 0 } }] as unknown as RunRecord['board'], ...extra })

function conv(entries: Entry[], runs: RunRecord[], rewinds: Rewind[] = []): Conversation {
  return { id: 'c1', entries, runs, rewinds } as unknown as Conversation
}

describe('0.6.17：巻き戻し', () => {
  const entries = [entry('u1', 'r1', null, 100), entry('a1', 'r1', 's1', 110), entry('u2', 'r2', null, 200), entry('a2', 'r2', 's1', 210), entry('u3', 'r3', null, 300), entry('a3', 'r3', 's1', 310)]
  const runs = [agentRun('r1', 100), agentRun('r2', 200), run('r3', 300), agentRun('r4', 400, { integration: { status: 'merged' } as RunRecord['integration'] })]

  it('その発言のあとを畳む。ファイルを戻すのは、そのあとのエージェントの作業がある実行だけ（取り込んだものは別に返す）', () => {
    const range = rewindRange(conv(entries, runs), 'a1')!
    expect(range.after.map((e) => e.id)).toEqual(['u2', 'a2', 'u3', 'a3'])
    expect(range.at).toBe(199)
    expect(range.runIds).toEqual(['r2', 'r4'])
    expect(range.integrated).toEqual(['r4'])
    // until があれば、その手前まで
    expect(rewindRange(conv(entries, runs), 'a1', 'u3')!.after.map((e) => e.id)).toEqual(['u2', 'a2'])
    // いちばん最後の発言は、畳むものが無い
    expect(rewindRange(conv(entries, runs), 'a3')).toBeNull()
    expect(canRewindAt(conv(entries, runs), entries[5])).toBe(false)
    expect(canRewindAt(conv(entries, runs), entries[0])).toBe(true)
  })

  it('畳んだ発言は、あとの呼び出しの履歴に入らない', () => {
    const folded = entries.map((e) => (['u2', 'a2'].includes(e.id) ? { ...e, rewound: 'rw1' } : e))
    expect(visibleEntries(folded, 's1', 'all').map((e) => e.id)).toEqual(['u1', 'a1', 'u3', 'a3'])
    // 畳んだ発言では「ここまで戻す」を出さない
    expect(canRewindAt(conv(folded, runs), folded[2])).toBe(false)
  })

  it('チャットの「さっきの所まで戻して」は、ひとつ前の依頼の手前まで（今の依頼と返事は残す）', () => {
    // u3 が「戻して」、a3 がその返事（書いている途中）
    expect(chatRewindTarget(conv(entries, runs), 'a3')).toEqual({ entryId: 'a1', until: 'u3' })
    expect(chatRewindTarget(conv(entries, runs), 'a3', 2)).toBeNull()
    const more = [...entries, entry('u4', 'r5', null, 400), entry('a4', 'r5', 's1', 410)]
    expect(chatRewindTarget(conv(more, runs), 'a4', 2)).toEqual({ entryId: 'a1', until: 'u4' })
  })

  it('戻すのをやめられるのは、いちばん新しい巻き戻しで、そのあとにエージェントの作業が動いていないときだけ', () => {
    const rw = (id: string, createdAt: number, undone = false): Rewind => ({ id, entryId: 'a1', at: 199, createdAt, folded: 2, items: [], sessions: [], ...(undone ? { undone } : {}) })
    const c = conv(entries, runs, [rw('x', 500), rw('y', 600)])
    expect(latestRewind(c)?.id).toBe('y')
    expect(undoBlock(c, 'x')).toBe('not_latest')
    expect(undoBlock(c, 'y')).toBeNull()
    expect(undoBlock(conv(entries, [...runs, agentRun('r9', 700)], [rw('y', 600)]), 'y')).toBe('after_work')
    expect(latestRewind(conv(entries, runs, [rw('x', 500), rw('y', 600, true)]))?.id).toBe('x')
  })
})
