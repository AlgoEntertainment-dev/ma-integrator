import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import { repairConversation } from './repair'
import { cleanTimes, dueSlot, everyHours, nextRun, normalizeSchedule, passedSlot, recordRun, scheduleSkip, SCHEDULE_GRACE_MS, SCHEDULE_HISTORY_MAX, type Schedule } from './schedule'
import type { Conversation } from './types'

// 0.6.24：決まった時間に動かす。時刻は、この PC の時刻（テストでは、決めた日時にする）

/** 2026-12-01（火）の、その時刻 */
const at = (h: number, m = 0, day = 1): number => new Date(2026, 11, day, h, m, 0, 0).getTime()
const base: Schedule = { id: 'main', enabled: true, text: 'CI を見て', times: ['08:00'], days: [1, 2, 3, 4, 5] }
/** 0.6.41 までの形（time の1つだけ） */
const legacy = { enabled: true, text: 'CI を見て', time: '08:00', days: [1, 2, 3, 4, 5] }

describe('0.6.24：決まった時間（計算）', () => {
  it('形を整える：時刻・曜日・依頼が無ければオンにしない。知らない形は外す', () => {
    expect(normalizeSchedule({ ...base, days: [2, 2, 9, -1, 1.5] })).toMatchObject({ enabled: true, days: [2] })
    expect(normalizeSchedule({ ...legacy, time: '8:00' })).toBeUndefined()
    expect(normalizeSchedule({ ...legacy, time: '24:00' })).toBeUndefined()
    // 0.6.41 までの形も読める
    expect(normalizeSchedule(legacy)).toMatchObject({ enabled: true, times: ['08:00'] })
    expect(normalizeSchedule({ ...base, times: [] })).toBeUndefined()
    expect(normalizeSchedule({ ...base, text: '  ' })?.enabled).toBe(false)
    expect(normalizeSchedule({ ...base, days: [] })?.enabled).toBe(false)
    expect(normalizeSchedule({ ...base, last: { at: 1, result: 'skipped', reason: 'nope' } })?.last).toEqual({ at: 1, result: 'skipped' })
    expect(normalizeSchedule('x')).toBeUndefined()
    expect(normalizeSchedule({ ...base, text: 'あ'.repeat(5000) })?.text.length).toBe(4000)
  })

  it('時刻から 15 分のあいだに1回だけ。曜日が違う日・時刻の前・遅すぎるときは動かさない', () => {
    expect(dueSlot(base, at(7, 59))).toBeUndefined()
    expect(dueSlot(base, at(8, 0))).toBe(at(8))
    expect(dueSlot(base, at(8, 14))).toBe(at(8))
    expect(dueSlot(base, at(8) + SCHEDULE_GRACE_MS + 1)).toBeUndefined()
    expect(dueSlot({ ...base, lastSlot: at(8) }, at(8, 5))).toBeUndefined()
    // 2026-12-06 は日曜
    expect(dueSlot(base, at(8, 1, 6))).toBeUndefined()
    expect(dueSlot({ ...base, enabled: false }, at(8, 1))).toBeUndefined()
  })

  it('決めたとき、今日の時刻をもう過ぎていれば、次の回から。次に動く時刻を出す', () => {
    expect(passedSlot(base, at(9))).toBe(at(8))
    expect(passedSlot(base, at(7))).toBeUndefined()
    expect(nextRun(base, at(7))).toBe(at(8))
    expect(nextRun({ ...base, lastSlot: at(8) }, at(8, 5))).toBe(at(8, 0, 2))
    // 金曜（12/4）の夜なら、次は月曜（12/7）
    expect(nextRun(base, at(21, 0, 4))).toBe(at(8, 0, 7))
    expect(nextRun({ ...base, enabled: false }, at(7))).toBeUndefined()
  })

  it('Google の CLI の席・動いている・答え待ち・取り込み前・送れないときは、動かさない', () => {
    const conv = { seats: [{ providerId: 'cli', modelId: 'claude' }], runs: [] } as unknown as Conversation
    expect(scheduleSkip(conv, false, false)).toBeUndefined()
    // 0.6.31：Antigravity CLI の席は飛ばさない。Gemini CLI の席だけ飛ばす
    expect(scheduleSkip({ ...conv, seats: [{ providerId: 'cli', modelId: 'antigravity' }] } as unknown as Conversation, false, false)).toBeUndefined()
    expect(scheduleSkip({ ...conv, seats: [{ providerId: 'cli', modelId: 'gemini' }] } as unknown as Conversation, false, false)).toBe('google')
    expect(scheduleSkip({ ...conv, runs: [{ status: 'running' }] } as unknown as Conversation, false, false)).toBe('busy')
    expect(scheduleSkip({ ...conv, runs: [{ status: 'awaiting_approval' }] } as unknown as Conversation, false, false)).toBe('busy')
    expect(scheduleSkip({ ...conv, approvals: [{ id: 'a' }] } as unknown as Conversation, false, false)).toBe('busy')
    expect(scheduleSkip(conv, false, true)).toBe('integrate')
    expect(scheduleSkip(conv, true, false)).toBe('blocked')
  })

  it('保存してあった会話を読むとき、形の違う予定は外す', () => {
    const raw = { id: 'c', seats: [], entries: [], runs: [], schedule: { ...legacy, time: 'x' } }
    expect(repairConversation(raw, 1)?.schedules?.[0]).toBeUndefined()
    expect(repairConversation({ ...raw, schedule: base }, 1)?.schedules?.[0]).toMatchObject({ times: ['08:00'], enabled: true })
    expect(repairConversation({ ...raw, schedule: legacy }, 1)?.schedules?.[0]).toMatchObject({ times: ['08:00'], enabled: true })
  })
})

describe('0.6.42：1日に何回も・送る先・履歴（計算）', () => {
  it('時刻を整える・何時間ごとに並べる', () => {
    expect(cleanTimes(['12:00', '08:00', '12:00', '25:00', 3, '8:00'])).toEqual(['08:00', '12:00'])
    expect(everyHours('09:30', 3)).toEqual(['09:30', '12:30', '15:30', '18:30', '21:30'])
    expect(everyHours('00:00', 1)).toHaveLength(24)
    expect(everyHours('09:00', 0)).toEqual(['09:00'])
    expect(everyHours('x', 3)).toEqual([])
  })

  it('1日に何回も：それぞれの時刻に1回ずつ。待つ上限に2つあれば、新しいほうだけ', () => {
    const s: Schedule = { ...base, times: ['08:00', '12:00', '18:00'] }
    expect(dueSlot(s, at(12, 3))).toBe(at(12))
    expect(dueSlot({ ...s, lastSlot: at(12) }, at(12, 5))).toBeUndefined()
    expect(dueSlot({ ...s, lastSlot: at(8) }, at(12, 5))).toBe(at(12))
    expect(nextRun({ ...s, lastSlot: at(12) }, at(12, 5))).toBe(at(18))
    expect(passedSlot(s, at(13))).toBe(at(12))
    expect(dueSlot({ ...base, times: ['08:00', '08:10'] }, at(8, 12))).toBe(at(8, 10))
  })

  it('履歴は新しい順に、決まった数まで', () => {
    let s: Schedule = base
    for (let i = 0; i < SCHEDULE_HISTORY_MAX + 5; i++) s = recordRun(s, { at: i, result: 'started' })
    expect(s.history).toHaveLength(SCHEDULE_HISTORY_MAX)
    expect(s.history?.[0].at).toBe(SCHEDULE_HISTORY_MAX + 4)
    expect(s.last).toEqual({ at: SCHEDULE_HISTORY_MAX + 4, result: 'started' })
    expect(normalizeSchedule({ ...base, history: [{ at: 1, result: 'skipped', reason: 'busy', manual: true, convId: 'c2' }, { at: 'x' }] })?.history).toEqual([
      { at: 1, result: 'skipped', reason: 'busy', manual: true, convId: 'c2' },
    ])
  })

  it('新しい会話で動かすとき：前の回の会話が動いている・答えを待っているときだけ見送る。取り込みは見ない', () => {
    const conv = { seats: [{ providerId: 'cli', modelId: 'claude' }], runs: [{ status: 'running' }], schedule: { ...base, target: 'new' } } as unknown as Conversation
    expect(scheduleSkip(conv, false, true, undefined, 'new')).toBeUndefined()
    expect(scheduleSkip(conv, false, false, { runs: [{ status: 'awaiting_approval' }], seats: [] } as unknown as Conversation, 'new')).toBe('busy')
    expect(scheduleSkip(conv, false, false, { runs: [{ status: 'completed' }], seats: [] } as unknown as Conversation, 'new')).toBeUndefined()
    expect(scheduleSkip({ ...conv, seats: [{ providerId: 'cli', modelId: 'gemini' }] } as unknown as Conversation, false, false, undefined, 'new')).toBe('google')
  })
})

describe('0.6.24：決まった時間（エンジン）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  async function rig() {
    const mock = createMockProvider({ delayMs: 1, respond: () => ({ text: '見ました', costUsd: 0.001 }) })
    const core = createCore(
      {
        provider: (id) => (id === 'mock' ? mock : undefined),
        storage: memoryStorage(),
        keyReadiness: async () => ({ locked: false, ready: {} }),
        onKeysChanged: () => undefined,
        catalog: bundledOnlyCatalog(),
      },
      () => undefined,
    )
    await core.init()
    const conv = (): Conversation => core.getState().conversations[0]
    const convId = conv().id
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    return { core, conv, convId }
  }

  it('時刻になったら、決めた依頼を1回だけ送る。決めたときに過ぎていた回は送らない', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(at(9))
    const r = await rig()
    // 9:00 に「毎日 9:00」と決めた：今日の回は、もう過ぎた（送らない）
    r.core.handle({ type: 'schedule_set', convId: r.convId, schedule: { enabled: true, text: 'CI を見て', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] } })
    expect(r.conv().schedules?.[0]).toMatchObject({ enabled: true, lastSlot: at(9) })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(r.conv().entries).toHaveLength(0)
    // 次の日の 9:00 に送る
    vi.setSystemTime(at(8, 59, 2))
    await vi.advanceTimersByTimeAsync(90_000)
    vi.useRealTimers()
    for (let i = 0; i < 200 && !r.conv().entries.some((e) => e.seatId !== null && e.status === 'done'); i++) await new Promise((res) => setTimeout(res, 5))
    expect(r.conv().entries[0]).toMatchObject({ seatId: null, content: 'CI を見て' })
    expect(r.conv().entries.filter((e) => e.seatId === null)).toHaveLength(1)
    expect(r.conv().schedules?.[0]?.last).toMatchObject({ result: 'started' })
    expect(r.conv().schedules?.[0]?.lastSlot).toBe(at(9, 0, 2))
  })

  it('Gemini CLI の席がある会話は、送らずに見送った訳を残す。やめたら消える（0.6.31：Antigravity CLI の席は、飛ばさない）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(at(7))
    const r = await rig()
    r.core.handle({ type: 'seat_update', convId: r.convId, seatId: r.conv().seats[0].id, patch: { providerId: 'cli', modelId: 'gemini' } })
    r.core.handle({ type: 'schedule_set', convId: r.convId, schedule: { enabled: true, text: 'CI を見て', time: '08:00', days: [2] } })
    vi.setSystemTime(at(8, 0))
    await vi.advanceTimersByTimeAsync(31_000)
    expect(r.conv().entries).toHaveLength(0)
    expect(r.conv().schedules?.[0]?.last).toMatchObject({ result: 'skipped', reason: 'google' })
    r.core.handle({ type: 'schedule_set', convId: r.convId, schedule: null })
    expect(r.conv().schedules?.[0]).toBeUndefined()
  })

  it('0.6.42：毎回新しい会話で動かす（同じ席で、題名に回の時刻）。今すぐ動かすは、回の時刻を進めない', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(at(7))
    const r = await rig()
    r.core.handle({ type: 'schedule_set', convId: r.convId, schedule: { enabled: true, text: 'CI を見て', times: ['08:00', '20:00'], days: [2], target: 'new' } })
    expect(r.conv().schedules?.[0]).toMatchObject({ times: ['08:00', '20:00'], target: 'new' })
    vi.setSystemTime(at(8, 0))
    await vi.advanceTimersByTimeAsync(31_000)
    vi.useRealTimers()
    const all = () => r.core.getState().conversations
    for (let i = 0; i < 200 && !all().some((c) => c.entries.some((e) => e.seatId !== null && e.status === 'done')); i++) await new Promise((res) => setTimeout(res, 5))
    const origin = all().find((c) => c.id === r.convId)!
    const made = all().find((c) => c.id !== r.convId)!
    expect(origin.entries).toHaveLength(0)
    expect(made.entries[0]).toMatchObject({ seatId: null, content: 'CI を見て' })
    expect(made.seats[0]).toMatchObject({ providerId: 'mock', modelId: 'mock/model' })
    expect(made.schedules?.[0]).toBeUndefined()
    expect(made.title).toContain('12/1 08:00')
    expect(origin.schedules?.[0]?.history?.[0]).toMatchObject({ result: 'started', convId: made.id })
    const slot = origin.schedules?.[0]?.lastSlot
    r.core.handle({ type: 'schedule_run', convId: r.convId })
    for (let i = 0; i < 200 && all().length < 3; i++) await new Promise((res) => setTimeout(res, 5))
    const after = all().find((c) => c.id === r.convId)!.schedules![0]
    expect(after.history?.[0]).toMatchObject({ result: 'started', manual: true })
    expect(after.lastSlot).toBe(slot)
    expect(all()).toHaveLength(3)
  })

  it('0.6.42：後回し・片づけた。送ると、ふだんの一覧に戻る。形の違うものは読み込みで外す', async () => {
    const r = await rig()
    r.core.handle({ type: 'conversation_shelf', id: r.convId, shelf: 'later' })
    expect(r.conv().shelf).toMatchObject({ kind: 'later' })
    r.core.handle({ type: 'conversation_shelf', id: r.convId, shelf: 'done' })
    expect(r.conv().shelf).toMatchObject({ kind: 'done' })
    r.core.handle({ type: 'conversation_shelf', id: r.convId, shelf: 'x' as never })
    expect(r.conv().shelf).toBeUndefined()
    r.core.handle({ type: 'conversation_shelf', id: r.convId, shelf: 'done' })
    r.core.handle({ type: 'send', convId: r.convId, text: 'もう一度' })
    expect(r.conv().shelf).toBeUndefined()
    const raw = { id: 'c', seats: [], entries: [], runs: [] }
    expect(repairConversation({ ...raw, shelf: { kind: 'later', at: 5, auto: 'nope' } }, 1)?.shelf).toEqual({ kind: 'later', at: 5 })
    expect(repairConversation({ ...raw, shelf: { kind: 'gone' } }, 1)?.shelf).toBeUndefined()
  })

  it('0.6.64：計画を自動で承認する。予約の回は、人を待たずに作業まで進み、人の承認の数に入れない。オフなら、承認を待つ', async () => {
    const plan = JSON.stringify({ tasks: [{ id: 't1', seat: 'AI 2', instruction: '見る', doneCriteria: ['ある', '短い', '日本語'], dependsOn: [] }], overallCriteria: ['ある', '短い', '日本語'] })
    const mock = createMockProvider({
      delayMs: 1,
      respond: (req) => {
        const system = String(req.messages[0].content)
        if (system.includes('{"tasks":[')) return plan
        if (system.includes('作業ノート')) return '{"decisions":"","progress":"- 見た","artifacts":""}'
        if (system.includes('"criteria"')) return '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
        if (system.includes('最終報告')) return '最終報告です'
        return '見ました'
      },
    })
    const core = createCore(
      { provider: (id) => (id === 'mock' ? mock : undefined), storage: memoryStorage(), keyReadiness: async () => ({ locked: false, ready: {} }), onKeysChanged: () => undefined, catalog: bundledOnlyCatalog() },
      () => undefined,
    )
    await core.init()
    const conv = (): Conversation => core.getState().conversations[0]
    const convId = conv().id
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    core.handle({ type: 'seat_add', convId })
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[1].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    core.handle({ type: 'mode_set', convId, change: { roles: 'manager' } })
    const until = async (check: () => boolean): Promise<void> => {
      for (let i = 0; i < 2000 && !check(); i++) await new Promise((res) => setTimeout(res, 5))
      expect(check()).toBe(true)
    }
    const last = () => conv().runs.at(-1)

    // オン：計画ができたら、そのまま作業へ進み、終わる
    core.handle({ type: 'schedule_set', convId, schedule: { enabled: true, text: 'CI を見て', times: ['03:00'], days: [1], autoApprove: true } })
    expect(conv().schedules?.[0]?.autoApprove).toBe(true)
    core.handle({ type: 'schedule_run', convId })
    await until(() => last()?.status === 'completed')
    expect(last()).toMatchObject({ autoApprove: true, autoApproved: true })
    expect(last()?.effort?.approvals ?? 0).toBe(0)

    // ふつうに送った回は、自動で承認しない
    core.handle({ type: 'send', convId, text: '手で頼む' })
    await until(() => last()?.status === 'awaiting_approval')
    expect(last()?.autoApprove).toBeUndefined()
    core.handle({ type: 'run_cancel', convId })
    await until(() => last()?.status === 'stopped')

    // オフ：予約の回でも、承認を待つ
    core.handle({ type: 'schedule_set', convId, schedule: { enabled: true, text: 'CI を見て', times: ['03:00'], days: [1] } })
    expect(conv().schedules?.[0]?.autoApprove).toBeUndefined()
    core.handle({ type: 'schedule_run', convId })
    await until(() => conv().runs.length === 3 && last()?.status === 'awaiting_approval')
    expect(last()?.autoApproved).toBeUndefined()
  })

  it('0.6.65：予約の回は、どの席にも「報告の前に残りを確かめる」を頼み、報告から抜けた終わっていない作業を、アプリが報告に足す', async () => {
    const plan = JSON.stringify({
      tasks: [
        { id: 't1', seat: 'AI 2', instruction: '見る', doneCriteria: ['ある', '短い', '日本語'], dependsOn: [] },
        { id: 't2', seat: 'AI 2', instruction: '壊れる', doneCriteria: ['ある', '短い', '日本語'], dependsOn: [] },
      ],
      overallCriteria: ['ある', '短い', '日本語'],
    })
    const systems: string[] = []
    let broken = 0
    const mock = createMockProvider({
      delayMs: 1,
      respond: (req) => {
        const system = String(req.messages[0].content)
        systems.push(system)
        if (system.includes('{"tasks":[')) return plan
        if (system.includes('作業ノート')) return '{"decisions":"","progress":"- 見た","artifacts":""}'
        if (system.includes('"criteria"')) return '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
        if (system.includes('最終報告')) return '最終報告です'
        if (String(req.messages[1]?.content).includes('壊れる')) return (broken++, { text: '', error: 'boom' })
        return '見ました'
      },
    })
    const core = createCore(
      { provider: (id) => (id === 'mock' ? mock : undefined), storage: memoryStorage(), keyReadiness: async () => ({ locked: false, ready: {} }), onKeysChanged: () => undefined, catalog: bundledOnlyCatalog() },
      () => undefined,
    )
    await core.init()
    const conv = (): Conversation => core.getState().conversations[0]
    const convId = conv().id
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    core.handle({ type: 'seat_add', convId })
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[1].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    core.handle({ type: 'mode_set', convId, change: { roles: 'manager' } })
    const until = async (check: () => boolean): Promise<void> => {
      for (let i = 0; i < 2000 && !check(); i++) await new Promise((res) => setTimeout(res, 5))
      expect(check()).toBe(true)
    }
    const last = () => conv().runs.at(-1)
    core.handle({ type: 'schedule_set', convId, schedule: { enabled: true, text: 'CI を見て', times: ['03:00'], days: [1], autoApprove: true } })
    core.handle({ type: 'schedule_run', convId })
    await until(() => last()?.status === 'completed')
    expect(last()?.scheduled).toBe(true)
    // 失敗した作業は、報告の前に、もう一度だけやった
    expect(broken).toBe(2)
    expect(systems.every((x) => x.includes('出来事をきっかけに、自動で動いている実行'))).toBe(true)
    const report = conv().entries.filter((e) => e.kind === 'report').at(-1)!
    expect(report.content).toContain('最終報告です')
    expect(report.content).toContain('## 残り（報告に書かれていなかったので、アプリが足しました）')
    expect(report.content).toContain('- t2（中止')
    expect(report.content).not.toContain('- t1（')
    // ふつうに送った回には、頼まない
    systems.length = 0
    core.handle({ type: 'send', convId, text: '手で頼む' })
    await until(() => last()?.status === 'awaiting_approval')
    expect(last()?.scheduled).toBeUndefined()
    expect(systems.some((x) => x.includes('出来事をきっかけに、自動で動いている実行'))).toBe(false)
  })

  it('形の違う予定は受け付けない', async () => {
    const r = await rig()
    r.core.handle({ type: 'schedule_set', convId: r.convId, schedule: { enabled: true, text: 'x', time: '25:00', days: [1] } })
    expect(r.conv().schedules?.[0]).toBeUndefined()
  })
})
