import { beforeEach, describe, expect, it } from 'vitest'
import { devLicense } from '../platform/devLicense'
import { fmtPrice, licenseError, planSummary } from '../ui/Plan'
import {
  activateLicense,
  cancelCheckout,
  claimLicense,
  daysLeft,
  featureLocked,
  licenseAvailable,
  loadPlans,
  needsRefreshSoon,
  reloadLicense,
  removeLicense,
  resetLicenseForTest,
  setupLicense,
  startCheckout,
  startTrial,
  useLicense,
  type LicenseStatus,
} from './license'

// プラン（ライセンス）の、画面の側。番号の確かめ・署名・期限の本物は、Rust 側のテストにある（crates/core/src/license.rs）。

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const status = (): LicenseStatus => useLicense.getState().status!

beforeEach(() => resetLicenseForTest())

const base: LicenseStatus = {
  configured: true,
  enforced: true,
  plan: 'free',
  trial: false,
  seats: 1,
  paidUntil: null,
  validUntil: null,
  status: 'none',
  hasKey: false,
  keyLast4: null,
  checkedAt: 0,
  pendingCheckout: false,
}

describe('プランごとに、使える機能', () => {
  it('無料では、エージェント・遠隔操作・サーバー・チームが、使えない。開発者向けでは、チームだけが使えない', () => {
    for (const feature of ['agents', 'remote', 'server', 'team'] as const) expect(featureLocked(base, feature)).toBe(true)
    const dev = { ...base, plan: 'dev' as const, status: 'active' as const }
    expect([featureLocked(dev, 'agents'), featureLocked(dev, 'remote'), featureLocked(dev, 'server'), featureLocked(dev, 'team')]).toEqual([false, false, false, true])
    const team = { ...base, plan: 'team' as const, status: 'active' as const }
    expect(featureLocked(team, 'team')).toBe(false)
  })

  it('出し分けをしない設定のあいだと、状態が分からないあいだは、何も止めない', () => {
    expect(featureLocked({ ...base, enforced: false }, 'agents')).toBe(false)
    expect(featureLocked(null, 'team')).toBe(false)
  })

  it('期限までの日数は、切り上げ。過ぎていたら 0', () => {
    const now = Date.UTC(2026, 10, 17)
    expect(daysLeft(null, now)).toBeNull()
    expect(daysLeft(now / 1000 + 86_400 * 13 + 60, now)).toBe(14)
    expect(daysLeft(now / 1000 - 5, now)).toBe(0)
  })

  it('しばらく確かめられていないときだけ、猶予の知らせを出す', () => {
    const now = Date.UTC(2026, 10, 17)
    const sec = now / 1000
    const active = { ...base, plan: 'dev' as const, status: 'active' as const, paidUntil: sec + 20 * 86_400 }
    // 確かめたばかり：出さない
    expect(needsRefreshSoon({ ...active, validUntil: sec + 14 * 86_400, checkedAt: sec - 3600 }, now)).toBe(false)
    // 12日間、確かめられていない（札の期限まで、あと2日）：出す
    expect(needsRefreshSoon({ ...active, validUntil: sec + 2 * 86_400, checkedAt: sec - 12 * 86_400 }, now)).toBe(true)
    // 契約の終わりが近いだけ（確かめは、できている）：出さない
    expect(needsRefreshSoon({ ...active, validUntil: sec + 2 * 86_400, checkedAt: sec - 3600 }, now)).toBe(false)
    expect(needsRefreshSoon(base, now)).toBe(false)
  })
})

describe('プランの画面の操作', () => {
  it('仕組みが無い端末（スマホ）では、何も出さない・何も止めない', async () => {
    expect(licenseAvailable()).toBe(false)
    await reloadLicense()
    expect(useLicense.getState().status).toBeNull()
    await expect(activateLicense('MAIC-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA')).rejects.toThrow('license_not_available')
  })

  it('試用：始めると、開発者向けが、14日間使える。同じメールアドレスでは、もう一度は始められない', async () => {
    const dev = devLicense()
    setupLicense(dev.api)
    await tick()
    expect(status().plan).toBe('free')
    await expect(startTrial('メールではない')).rejects.toThrow('license_bad_input')
    await startTrial('me@example.com')
    expect([status().plan, status().trial, featureLocked(status(), 'agents')]).toEqual(['dev', true, false])
    expect(daysLeft(status().paidUntil, Date.now())).toBe(14)
    await removeLicense()
    expect(status().plan).toBe('free')
    await expect(startTrial(' ME@example.com ')).rejects.toThrow('license_trial_used')
  })

  it('番号の登録：画面に戻ってくるのは、プランと、番号の末尾4文字だけ', async () => {
    const dev = devLicense()
    setupLicense(dev.api)
    await expect(activateLicense('こんにちは')).rejects.toThrow('license_bad_key')
    await activateLicense('maic-team2-team2-team2-team2-team2')
    expect([status().plan, status().seats, status().keyLast4]).toEqual(['team', 5, 'EAM2'])
    expect(JSON.stringify(useLicense.getState())).not.toContain('TEAM2-TEAM2')
  })

  it('申し込み：支払いが済むまでは「途中」。済んだら、プランが変わる。やめることもできる', async () => {
    const dev = devLicense()
    setupLicense(dev.api)
    await startCheckout('team', 4, 'me@example.com')
    expect(status().pendingCheckout).toBe(true)
    expect(dev.calls.at(-1)).toEqual({ op: 'checkout', args: ['team', 4, 'me@example.com'] })
    await claimLicense()
    expect([status().pendingCheckout, status().plan]).toEqual([true, 'free'])
    await claimLicense()
    expect([status().pendingCheckout, status().plan, status().seats]).toEqual([false, 'team', 4])

    await removeLicense()
    await startCheckout('dev', 1)
    await cancelCheckout()
    expect(status().pendingCheckout).toBe(false)
    await expect(claimLicense()).rejects.toThrow('license_none')
  })

  it('値段は、サーバーの設定から。決まっていなければ、そう出す', async () => {
    setupLicense(devLicense().api)
    await loadPlans()
    expect(useLicense.getState().plans?.trial.days).toBe(14)
    expect(fmtPrice(null, false)).toBe('値段は、まだ決まっていません')
    expect(fmtPrice({ amount: 1200, currency: 'JPY', interval: 'month' }, false)).toContain('1,200')
    expect(fmtPrice({ amount: 1000, currency: 'JPY', interval: 'month' }, true)).toContain('1人あたり')
  })
})

describe('プランの画面の文', () => {
  const now = Date.UTC(2026, 10, 17)
  const sec = now / 1000

  it('いまのプランを、1文で出す', () => {
    expect(planSummary(base, now)).toBe('無料')
    expect(planSummary({ ...base, plan: 'dev', trial: true, status: 'active', paidUntil: sec + 5 * 86_400 }, now)).toBe('開発者向け（試用中。あと5日）')
    expect(planSummary({ ...base, plan: 'team', seats: 8, status: 'active', paidUntil: sec + 30 * 86_400 }, now)).toContain('チーム（8人）')
    expect(planSummary({ ...base, status: 'expired' }, now)).toContain('期限が切れています')
  })

  it('エラーは、種類ごとの文にする。知らない種類は、決まった文にする（中身を、そのまま出さない）', () => {
    expect(licenseError(new Error('license_too_many_devices'))).toContain('端末の数')
    expect(licenseError('license_trial_used')).toContain('もう試用')
    expect(licenseError(new Error('license_not_found'))).toContain('見つからない')
    expect(licenseError(new Error('something odd <script>'))).toBe('いまは、手続きができません。少し待ってから、もう一度お試しください。')
  })
})
