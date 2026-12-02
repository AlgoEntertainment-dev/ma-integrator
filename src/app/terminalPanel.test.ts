import { describe, expect, it } from 'vitest'
import { chunkInput, closeTerminalPanel, isLightColor, lastLines, nextPollDelay, openTerminalPanel, pasteBlock, terminalKey, terminalPanel } from './terminalPanel'

describe('0.6.17：ターミナルの欄', () => {
  it('開くと、その会話の欄を出し、閉じると消える（ターミナルは止めない）', () => {
    openTerminalPanel('c1', 'term1')
    expect(terminalPanel()).toMatchObject({ convId: 'c1', focus: 'term1' })
    const seq = terminalPanel()!.seq
    openTerminalPanel('c1', 'term1')
    expect(terminalPanel()!.seq).toBeGreaterThan(seq)
    closeTerminalPanel()
    expect(terminalPanel()).toBeNull()
  })

  it('0.6.18：長い貼り付けは、送れる長さに分ける（サロゲートペアの途中では切らない）', () => {
    expect(chunkInput('abcdef', 4)).toEqual(['abcd', 'ef'])
    expect(chunkInput('abc😀d', 4)).toEqual(['abc', '😀d'])
    expect(chunkInput('', 4)).toEqual([])
    expect(chunkInput('x'.repeat(40_000)).map((c) => c.length)).toEqual([16_000, 16_000, 8_000])
  })

  it('0.6.18：出力を読む間隔は、届いたらすぐ、届かなければ 250ms まで空ける', () => {
    expect(nextPollDelay(250, true)).toBe(16)
    let d = 16
    for (let i = 0; i < 20; i++) d = nextPollDelay(d, false)
    expect(d).toBe(250)
  })

  it('0.6.18：Ctrl+C は、選んでいればコピー、選んでいなければシェルへ（止める）。Ctrl+V は貼り付け。Mac は何もしない', () => {
    const key = (k: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({ type: 'keydown', key: k, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods })
    expect(terminalKey(key('c', { ctrlKey: true }), false, false)).toBe('pass')
    expect(terminalKey(key('c', { ctrlKey: true }), true, false)).toBe('copy')
    expect(terminalKey(key('C', { ctrlKey: true, shiftKey: true }), false, false)).toBe('copy')
    expect(terminalKey(key('v', { ctrlKey: true }), false, false)).toBe('paste')
    expect(terminalKey(key('V', { ctrlKey: true, shiftKey: true }), false, false)).toBe('paste')
    expect(terminalKey(key('v', { ctrlKey: true }), false, true)).toBe('pass')
    expect(terminalKey({ ...key('c', { ctrlKey: true }), type: 'keyup' }, true, false)).toBe('pass')
    expect(terminalKey(key('a', { ctrlKey: true }), true, false)).toBe('pass')
  })

  it('0.6.18：背景が明るいかを見る（明るいときは、読める 16 色にする）', () => {
    expect(isLightColor('#eef0f4')).toBe(true)
    expect(isLightColor('#262a32')).toBe(false)
    expect(isLightColor('#fff')).toBe(true)
    expect(isLightColor('rgb(38, 42, 50)')).toBe(false)
    expect(isLightColor('rgba(250 250 250 / 1)')).toBe(true)
    expect(isLightColor('var(--x)')).toBe(true)
  })

  it('0.6.18：選んでいないときは、画面の最後の行（後ろの空の行は外す）', () => {
    expect(lastLines(['a', 'b  ', 'c', '', '  '], 2)).toBe('b\nc')
    expect(lastLines([], 5)).toBe('')
  })

  it('会話に貼るときは、入力欄の後ろに、コードの囲みで足す', () => {
    expect(pasteBlock('', 'npm test\nok\n')).toBe('```\nnpm test\nok\n```\n')
    expect(pasteBlock('これを見て  ', 'err')).toBe('これを見て\n\n```\nerr\n```\n')
    expect(pasteBlock('', 'a ``` b')).toBe('````\na ``` b\n````\n')
  })
})
