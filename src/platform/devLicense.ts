import type { LicenseApi, LicenseStatus, PlanList } from '../app/license'

// 開発用と、テスト用の、ライセンスの代用品。通信はしない。本物の確かめ（署名・期限）は、Rust 側にある。
// - 番号は、「MAIC-」で始まる決まった形なら、開発者向けとして通る（「TEAM」が入っていれば、チーム・5人）
// - 試用は、メールアドレス1つにつき1回。購入は、「支払いが済んだ」を、2回目の確かめで返す

export interface DevLicense {
  api: LicenseApi
  /** テスト用：届いた操作 */
  calls: { op: string; args: unknown[] }[]
  /** テスト用：出し分けをするか、期限を切らすか */
  set(patch: Partial<LicenseStatus>): void
}

const KEY = /^MAIC(-[A-Z0-9]{5}){5}$/
const DAY = 86_400

export function devLicense(initial: Partial<LicenseStatus> = {}): DevLicense {
  const now = (): number => Math.floor(Date.now() / 1000)
  let status: LicenseStatus = {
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
    ...initial,
  }
  const calls: { op: string; args: unknown[] }[] = []
  const trials = new Set<string>()
  let pending: { plan: 'dev' | 'team'; seats: number; asked: number } | null = null
  const copy = (): LicenseStatus => ({ ...status })
  const grant = (plan: 'dev' | 'team', seats: number, key: string, days: number, trial = false): LicenseStatus => {
    status = { ...status, plan, trial, seats, paidUntil: now() + days * DAY, validUntil: now() + Math.min(14, days + 3) * DAY, status: 'active', hasKey: true, keyLast4: key.slice(-4), checkedAt: now(), pendingCheckout: false }
    return copy()
  }
  const log = (op: string, ...args: unknown[]): void => void calls.push({ op, args })

  const api: LicenseApi = {
    async status() {
      return copy()
    },
    async activate(key) {
      log('activate', key)
      const tidy = key.trim().toUpperCase()
      if (!KEY.test(tidy)) throw new Error('license_bad_key')
      if (tidy.includes('GONE')) throw new Error('license_not_found')
      return tidy.includes('TEAM') ? grant('team', 5, tidy, 30) : grant('dev', 1, tidy, 30)
    },
    async trial(email) {
      log('trial', email)
      const tidy = email.trim().toLowerCase()
      if (!tidy.includes('@')) throw new Error('license_bad_input')
      if (trials.has(tidy)) throw new Error('license_trial_used')
      trials.add(tidy)
      return grant('dev', 1, 'MAIC-TRIAL-TRIAL-TRIAL-TRIAL-TR1AL', 14, true)
    },
    async refresh() {
      log('refresh')
      if (!status.hasKey) throw new Error('license_none')
      status = { ...status, checkedAt: now() }
      return copy()
    },
    async checkout(plan, seats, email) {
      log('checkout', plan, seats, email)
      if (seats < 1 || seats > 500) throw new Error('license_bad_input')
      pending = { plan, seats: plan === 'team' ? seats : 1, asked: 0 }
      status = { ...status, pendingCheckout: true }
      return copy()
    },
    async claim() {
      log('claim')
      if (!pending) throw new Error('license_none')
      pending.asked += 1
      // 見本：1回目は「まだ」、2回目で「済んだ」
      if (pending.asked < 2) return copy()
      const done = pending
      pending = null
      return grant(done.plan, done.seats, 'MAIC-BOUGH-TBOUG-HTBOU-GHTBO-UGHT9', 30)
    },
    async cancelCheckout() {
      log('cancelCheckout')
      pending = null
      status = { ...status, pendingCheckout: false }
      return copy()
    },
    async portal() {
      log('portal')
      if (!status.hasKey) throw new Error('license_none')
    },
    async deactivate() {
      log('deactivate')
      status = { ...status, plan: 'free', trial: false, seats: 1, paidUntil: null, validUntil: null, status: 'none', hasKey: false, keyLast4: null, checkedAt: 0 }
      return copy()
    },
    async plans(): Promise<PlanList> {
      return {
        plans: [
          { id: 'dev', price: null, perSeat: false },
          { id: 'team', price: null, perSeat: true },
        ],
        trial: { days: 14, plan: 'dev' },
      }
    },
  }
  return {
    api,
    calls,
    set(patch) {
      status = { ...status, ...patch }
    },
  }
}
