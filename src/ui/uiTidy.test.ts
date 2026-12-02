import { describe, expect, it } from 'vitest'
import { OTHER_MODES, PRIMARY_MODES, MODE_CHOICES } from '../app/modeChoice'
import type { Entry } from '../engine'
import { browserTone, seatBarTone, seatTone, taskTone } from './StatusMark'
import { entriesByRun } from './Transcript'

// 0.6.1（C・D）：様子の印をそろえる・進め方の並び・長い会話を実行ごとに分ける

describe('様子の印（席のタブ・作業のカード・ブラウザのタブ）', () => {
  it('同じ様子には、同じ印を付ける', () => {
    expect(seatTone('working')).toBe('active')
    expect(taskTone('working')).toBe('active')
    expect(seatTone('done')).toBe('done')
    expect(taskTone('done')).toBe('done')
    expect(seatTone('waiting')).toBe('idle')
    expect(taskTone('waiting')).toBe('idle')
  })

  it('人が見ること（差し戻し・確認不能・中断・人が止めたタブ）は、注意の印。止めたものは、止めた印', () => {
    for (const s of ['rejected', 'unverified', 'interrupted']) expect(taskTone(s)).toBe('attention')
    expect(taskTone('aborted')).toBe('stopped')
    expect(browserTone({ paused: true })).toBe('attention')
    expect(browserTone({ stopped: true, paused: true })).toBe('stopped')
    expect(browserTone({})).toBe('active')
  })

  it('席の帯の札：人の答えを待っているマネージャーは、注意の印。ほかは席のタブと同じ', () => {
    expect(seatBarTone('asking')).toBe('attention')
    expect(seatBarTone('working')).toBe('active')
    expect(seatBarTone('done')).toBe('done')
  })
})

describe('進め方の並び', () => {
  it('1対1とマネージャーを先に出し、ほかの4つを、ほかの進め方にまとめる（どれも消さない）', () => {
    expect(PRIMARY_MODES).toEqual(['single', 'manager'])
    expect(OTHER_MODES).toEqual(['parallel', 'debate', 'pipeline', 'tasks'])
    expect([...PRIMARY_MODES, ...OTHER_MODES].sort()).toEqual([...MODE_CHOICES].sort())
  })
})

describe('長い会話：実行ごとの発言', () => {
  it('会話の発言を1回だけ見て、実行ごとに分ける（順番はそのまま）', () => {
    const e = (id: string, runId?: string) => ({ id, runId }) as unknown as Entry
    const map = entriesByRun([e('a', 'r1'), e('b', 'r2'), e('c', 'r1'), e('d')])
    expect(map.get('r1')?.map((x) => x.id)).toEqual(['a', 'c'])
    expect(map.get('r2')?.map((x) => x.id)).toEqual(['b'])
    expect(map.size).toBe(2)
  })
})
