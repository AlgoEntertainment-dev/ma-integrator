import { describe, expect, it } from 'vitest'
import { agentLimitArg, BROWSER_WEB_MIN_TIME_SEC, taskTimeLimitSec } from './agents'

// 0.6.13：外のサイトの生成（3D など）は、サイトの順番待ちで長くかかる。外のサイトを使う作業は、時間の上限を 60 分より短くしない
describe('作業の時間の上限', () => {
  it('外のサイトを使う作業は、60 分より短くしない', () => {
    expect(taskTimeLimitSec(20 * 60, 'external')).toBe(BROWSER_WEB_MIN_TIME_SEC)
    expect(BROWSER_WEB_MIN_TIME_SEC).toBe(60 * 60)
  })
  it('設定のほうが長ければ、設定を使う', () => {
    expect(taskTimeLimitSec(120 * 60, 'external')).toBe(120 * 60)
  })
  it('この PC の中だけ・ブラウザを使わない作業は、設定のまま', () => {
    expect(taskTimeLimitSec(20 * 60, 'local')).toBe(20 * 60)
    expect(taskTimeLimitSec(20 * 60, undefined)).toBe(20 * 60)
  })
})

describe('0.6.14：作業の時間と回数の「無制限」', () => {
  it('無制限（Infinity）は、どの作業でも無制限のまま', () => {
    expect(taskTimeLimitSec(Infinity, 'external')).toBe(Infinity)
    expect(taskTimeLimitSec(Infinity, 'local')).toBe(Infinity)
  })
  it('Rust に渡すときは、無制限を 0 にする（0 は「上限なし」）。数は 1 以上の整数', () => {
    expect(agentLimitArg(Infinity)).toBe(0)
    expect(agentLimitArg(90.4)).toBe(90)
    expect(agentLimitArg(0)).toBe(1)
  })
})
