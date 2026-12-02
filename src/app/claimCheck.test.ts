import { describe, expect, it } from 'vitest'
import { alreadyNoted, checkClaims, claimsOf, mismatchNote, type ClaimState } from './claimCheck'
import { claimCheckCue, claimCheckHistory, claimCheckText } from '../engine/prompts'
import { buildMessages } from '../engine/history'
import type { Entry, Seat } from '../engine'

describe('0.6.18：AI の言い分を拾う', () => {
  it('止めた・開いた・戻した・ターミナル・フォルダを、文ごとに拾う', () => {
    expect(claimsOf('止めました。')).toEqual(['stop'])
    expect(claimsOf('ゲームを停止しました')).toEqual(['stop'])
    expect(claimsOf('I have stopped the game.')).toEqual(['stop'])
    expect(claimsOf('ゲームを開きました。URL はこちらです')).toEqual(['open'])
    expect(claimsOf('ターミナルを開きました')).toEqual(['terminal'])
    expect(claimsOf('フォルダを開きました。')).toEqual(['folder'])
    expect(claimsOf('VS Code で開きました')).toEqual(['folder'])
    expect(claimsOf('2つ前の依頼まで戻しました。')).toEqual(['rewind'])
    expect(claimsOf('戻すのをやめました')).toEqual(['unrewind'])
    expect(claimsOf('元に戻しました')).toEqual(['unrewind'])
    expect(claimsOf('止めました。そのあと、もう一度開きました。')).toEqual(['stop', 'open'])
  })

  it('問い・これからのこと・できなかったことは、言い分にしない', () => {
    expect(claimsOf('止めましたか？')).toEqual([])
    expect(claimsOf('いまから止めます')).toEqual([])
    expect(claimsOf('開けませんでした（open_failed）')).toEqual([])
    expect(claimsOf('まだ止めていません')).toEqual([])
    expect(claimsOf('Should I stop it?')).toEqual([])
    expect(claimsOf('')).toEqual([])
  })
})

const base: ClaimState = { active: [], consent: false, rewind: 'none', notes: [] }

describe('0.6.18：本当の様子と比べる', () => {
  it('「止めた」：まだ動いていれば食い違い。止める道具を呼んでいれば、道具の答えを信じる', () => {
    expect(checkClaims(['stop'], { ...base, active: ['作業場所'] })).toEqual([{ kind: 'stop', where: '作業場所' }])
    expect(checkClaims(['stop'], base)).toEqual([])
    expect(checkClaims(['stop'], { ...base, active: ['別のもの'], notes: [{ action: 'stop', state: 'stopped' }] })).toEqual([])
  })

  it('「開いた」：何も動いていなければ食い違い。同意を待っているときは、その理由', () => {
    expect(checkClaims(['open'], base)).toEqual([{ kind: 'open' }])
    expect(checkClaims(['open'], { ...base, consent: true })).toEqual([{ kind: 'open', consent: true }])
    expect(checkClaims(['open'], { ...base, active: ['作業場所'] })).toEqual([])
    expect(checkClaims(['open'], { ...base, notes: [{ action: 'open', state: 'opened' }] })).toEqual([])
  })

  it('ターミナル・フォルダ・巻き戻し', () => {
    expect(checkClaims(['terminal'], { ...base, terminals: 0 })).toEqual([{ kind: 'terminal' }])
    expect(checkClaims(['terminal'], { ...base, terminals: 1 })).toEqual([])
    // 数が分からないときは、食い違いにしない
    expect(checkClaims(['terminal'], base)).toEqual([])
    expect(checkClaims(['folder'], base)).toEqual([{ kind: 'folder' }])
    expect(checkClaims(['folder'], { ...base, notes: [{ action: 'vscode', state: 'opened' }] })).toEqual([])
    expect(checkClaims(['rewind'], base)).toEqual([{ kind: 'rewind' }])
    expect(checkClaims(['rewind'], { ...base, rewind: 'undone' })).toEqual([{ kind: 'rewind' }])
    expect(checkClaims(['rewind'], { ...base, rewind: 'active' })).toEqual([])
    expect(checkClaims(['unrewind'], { ...base, rewind: 'active' })).toEqual([{ kind: 'unrewind' }])
    expect(checkClaims(['unrewind'], { ...base, rewind: 'undone' })).toEqual([])
  })

  it('1行と、同じ食い違いを2回出さない決まり', () => {
    expect(mismatchNote({ kind: 'stop', where: 'A' })).toEqual({ action: 'stop', state: 'mismatch', where: 'A' })
    expect(mismatchNote({ kind: 'open', consent: true })).toEqual({ action: 'open', state: 'mismatch', reason: 'consent' })
    expect(alreadyNoted([{ action: 'stop', state: 'mismatch' }], 'stop')).toBe(true)
    // 食い違いのあとに、道具で止めた：もう食い違いではない（また食い違えば、出してよい）
    expect(alreadyNoted([{ action: 'stop', state: 'mismatch' }, { action: 'stop', state: 'stopped' }], 'stop')).toBe(false)
    expect(alreadyNoted(undefined, 'open')).toBe(false)
  })
})

describe('0.6.18：AI に返す文と、履歴', () => {
  it('食い違いの文は、AI に返す言葉になり、次のやり取りの履歴にも入る', () => {
    const note = { action: 'stop', state: 'mismatch', where: '作業場所' }
    expect(claimCheckText(note)).toContain('まだ動いています：作業場所')
    expect(claimCheckText({ action: 'stop', state: 'stopped' })).toBeUndefined()
    expect(claimCheckCue([claimCheckText(note)!])).toContain('（アプリの確かめ）')
    expect(claimCheckHistory([note])).toContain('アプリの確かめ')
    expect(claimCheckHistory([{ action: 'open', state: 'opened' }])).toBe('')

    const seat = { id: 's1', name: 'A', providerId: 'mock', modelId: 'm' } as Seat
    const entry = (patch: Partial<Entry>): Entry => ({ id: 'e', seatId: 's1', speakerName: 'A', kind: 'message', content: '', status: 'done', createdAt: 0, ...patch }) as Entry
    const messages = buildMessages({
      seat,
      transcript: [entry({ id: 'u', seatId: null, speakerName: '人', content: '止めて' }), entry({ content: '止めました。', openNotes: [note] }), entry({ id: 'u2', seatId: null, speakerName: '人', content: 'ほんと？' })],
      view: 'all',
    } as Parameters<typeof buildMessages>[0])
    const assistant = messages.find((m) => m.role === 'assistant')!
    expect(assistant.content).toContain('止めました。')
    expect(assistant.content).toContain('まだ動いています')
  })
})
