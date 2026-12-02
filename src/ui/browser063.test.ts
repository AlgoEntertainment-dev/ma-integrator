import { describe, expect, it } from 'vitest'
import { en } from '../i18n/en'
import { ja } from '../i18n/ja'
import { fileSize, waitText } from './browserText'

// 0.6.3（A・B3）：帯の待ち時間は、実際の値をそのまま出す・上げるファイルの大きさ

describe('帯の待ち時間（B3）', () => {
  it('分で割り切れれば分、そうでなければ秒で出す（決まった「10 分」ではない）', () => {
    expect(waitText(600)).toBe('10分')
    expect(waitText(300)).toBe('5分')
    expect(waitText(90)).toBe('90秒')
    expect(waitText(45)).toBe('45秒')
  })

  it('帯の文に、その待ち時間が入る（日本語・英語）', () => {
    expect(ja.browser.sendHint('5分')).toContain('5分のあいだ')
    expect(ja.browser.navHint('90秒')).toContain('90秒のあいだ')
    expect(ja.browser.downloadHint('5分')).toContain('5分のあいだ')
    expect(en.browser.sendHint(en.browser.minutes(5))).toContain('for 5 minutes')
    expect(en.browser.navHint(en.browser.seconds(1))).toContain('for 1 second,')
    for (const hint of [ja.browser.sendHint('X'), ja.browser.navHint('X'), en.browser.sendHint('X'), en.browser.navHint('X')]) {
      expect(hint).not.toMatch(/10 ?(分|minutes)/)
    }
  })
})

describe('上げる・落とすファイルの大きさ（A）', () => {
  it('B・KB・MB で出す', () => {
    expect(fileSize(244)).toBe('244 B')
    expect(fileSize(184320)).toBe('180.0 KB')
    expect(fileSize(200 * 1024 * 1024)).toBe('200.0 MB')
  })

  it('落としたファイルの様子と、落とす問いの札に、名前がある', () => {
    for (const status of ['saved', 'executable', 'too_large', 'wrong_type', 'denied', 'timeout', 'no_files', 'outside_site', 'failed', 'stopped', 'archive_executable', 'archive_outside', 'archive_unreadable', 'not_image', 'unreadable_image', 'active_page']) {
      expect(ja.browser.downloadStatus[status]).toBeTruthy()
      expect(en.browser.downloadStatus[status]).toBeTruthy()
    }
    expect(ja.browser.sendKind.download).toBe('ファイルを落とす')
    expect(en.browser.sendKind.download).toBe('Download')
  })
})
