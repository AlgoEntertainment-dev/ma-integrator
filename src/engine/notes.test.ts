import { describe, expect, it } from 'vitest'
import { DISCARDED_RUN_MARK, emptyNote, humanEdit, humanLines, noteDelta, revertRunNote, type WorkNote } from './notes'
import { dropAccessDenials } from './prompts'

// 0.6.1（ISSUES 241）：実行を捨てたら、その実行でマネージャーが書いたノートの行を外す。人の行は、印を付けて残す

const note = (decisions: string, progress = '', artifacts = ''): WorkNote => ({ ...emptyNote(), decisions, progress, artifacts })

describe('捨てた実行のノート（ISSUES 241）', () => {
  it('その実行で足した決めごとを外し、消した行を戻す', () => {
    const before = note('- 色は青', '- 1回目：画面を作った')
    const after = note('- 色は赤\n- 文字は大きく', '- 1回目：画面を作った\n- 2回目：色を変えた')
    const delta = noteDelta(before, after)
    expect(delta.added.decisions).toEqual(['- 色は赤', '- 文字は大きく'])
    expect(delta.removed.decisions).toEqual(['- 色は青'])
    const back = revertRunNote(after, delta, [])
    expect(back.decisions).toBe('- 色は青')
    expect(back.progress).toBe('- 1回目：画面を作った')
  })

  it('同じ実行で2回書き直したら、重ねて数える（足してから消した行は、数えない）', () => {
    const v0 = note('- A')
    const v1 = note('- A\n- B\n- C')
    const v2 = note('- A\n- C\n- D')
    const d = noteDelta(v1, v2, noteDelta(v0, v1))
    expect(d.added.decisions).toEqual(['- C', '- D'])
    expect(d.removed.decisions ?? []).toEqual([])
    expect(revertRunNote(v2, d).decisions).toBe('- A')
  })

  it('人の行は残す。実行のあいだに人が書いた行には、印を付ける', () => {
    const start = humanEdit(note('- A'), 'decisions', '- A\n- 人が前から決めていたこと')
    const humanAtStart = humanLines(start)
    const managerWrote = note('- A\n- 人が前から決めていたこと\n- マネージャーの決めごと')
    const withManager = { ...managerWrote, human: start.human }
    const delta = noteDelta(start, withManager)
    const humanLater = humanEdit(withManager, 'decisions', `${withManager.decisions}\n- 実行中に人が足したこと`)
    const back = revertRunNote(humanLater, delta, humanAtStart)
    expect(back.decisions).toContain('- 人が前から決めていたこと')
    expect(back.decisions).not.toContain(`${DISCARDED_RUN_MARK}人が前から`)
    expect(back.decisions).toContain(`- ${DISCARDED_RUN_MARK}実行中に人が足したこと`)
    expect(back.decisions).not.toContain('マネージャーの決めごと')
    expect(back.human?.decisions).toContain(`- ${DISCARDED_RUN_MARK}実行中に人が足したこと`)
  })

  it('変えた行が無ければ、ノートはそのまま', () => {
    const n = note('- A')
    expect(revertRunNote(n, undefined)).toBe(n)
  })
})

describe('報告係の「読めなかった」を外す（ISSUES 240）', () => {
  it('権限が無い・拒否された、という文を外す', () => {
    const report = 'ログイン画面を直しました。ファイルの読み取り権限が拒否されたため、中身は確かめられません。テストは通りました。'
    const out = dropAccessDenials(report)
    expect(out).toContain('ログイン画面を直しました。')
    expect(out).toContain('テストは通りました。')
    expect(out).not.toContain('拒否')
  })

  it('箇条書きの行ごと外し、空の箇条書きを残さない', () => {
    const out = dropAccessDenials('## 結果\n- 画面を直した\n- 作業フォルダへのアクセス権限がありません\n- 速さを測った')
    expect(out).toBe('## 結果\n- 画面を直した\n- 速さを測った')
  })

  it('英語の permission denied も外す', () => {
    expect(dropAccessDenials('Fixed the bug. Permission denied when reading src/a.ts.')).toBe('Fixed the bug.')
  })

  it('「許可は要らない」のような、ふつうの文は外さない', () => {
    const text = 'この変更に、人の許可は要りません。'
    expect(dropAccessDenials(text)).toBe(text)
  })
})
