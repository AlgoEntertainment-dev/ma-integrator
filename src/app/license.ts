import { create } from 'zustand'
import config from '../../app.config.json'

// ライセンス（この PC のプラン）。持っているのは、Rust 側。画面は、状態を見て、操作を頼むだけ。
// - ライセンスの番号は、画面には戻ってこない（末尾4文字だけ）
// - 運営のサーバーに送られるのは、番号と、この PC の識別子だけ（試用と購入のときだけ、メールアドレス）
// - スマホのアプリには、この仕組みは無い（プランは、つなぐ相手の側で決まる）

export type PlanId = 'free' | 'dev' | 'team'

export interface LicenseStatus {
  /** ライセンスのサーバーと、公開鍵が、設定されているか */
  configured: boolean
  /** プランごとの出し分けを、するか（しない設定のあいだは、全部の機能が使える） */
  enforced: boolean
  plan: PlanId
  trial: boolean
  seats: number
  /** 契約（または試用）の期限（秒） */
  paidUntil: number | null
  /** いまの札で使える期限（秒）。つながらないときの、猶予の終わり */
  validUntil: number | null
  status: 'none' | 'active' | 'expired'
  hasKey: boolean
  keyLast4: string | null
  checkedAt: number
  /** 購入の途中（支払いのページを開いたあと、番号を受け取る前） */
  pendingCheckout: boolean
}

export interface PlanPrice {
  amount: number
  currency: string
  interval: string
}

export interface PlanList {
  plans: { id: 'dev' | 'team'; price: PlanPrice | null; perSeat: boolean }[]
  trial: { days: number; plan: string }
}

export interface LicenseApi {
  status(): Promise<LicenseStatus>
  activate(key: string): Promise<LicenseStatus>
  trial(email: string): Promise<LicenseStatus>
  refresh(): Promise<LicenseStatus>
  /** 支払いのページを、既定のブラウザで開く */
  checkout(plan: 'dev' | 'team', seats: number, email?: string): Promise<LicenseStatus>
  /** 支払いが済んでいれば、番号を受け取って登録する */
  claim(): Promise<LicenseStatus>
  cancelCheckout(): Promise<LicenseStatus>
  /** 契約の管理のページを、既定のブラウザで開く */
  portal(): Promise<void>
  deactivate(): Promise<LicenseStatus>
  plans(): Promise<PlanList>
}

export type Feature = 'agents' | 'remote' | 'server' | 'team' | 'mcp' | 'memory' | 'docs' | 'images' | 'tasks'

/** 新しい機能（MCP・記憶・文書と表・画像）の要るプランは、app.config.json の featurePlans で決める（最初は、全部、無料） */
const planNamed = (name: unknown, fallback: PlanId = 'free'): PlanId => (name === 'team' || name === 'dev' || name === 'free' ? name : fallback)
const configured = (config as { featurePlans?: Record<string, unknown> }).featurePlans ?? {}

export const NEEDED: Record<Feature, PlanId> = {
  agents: 'dev',
  remote: 'dev',
  server: 'dev',
  team: 'team',
  mcp: planNamed(configured.mcp),
  memory: planNamed(configured.memory),
  docs: planNamed(configured.docs),
  images: planNamed(configured.images),
  // 新しい「並列」（人が作業を分けて、エージェントを同時に動かす）。最初は、開発者向け
  tasks: planNamed(configured.tasks, 'dev'),
}
const ORDER: PlanId[] = ['free', 'dev', 'team']

/** その機能が、いまのプランで使えないか（出し分けをしない設定・状態が分からないあいだは、止めない） */
export function featureLocked(status: LicenseStatus | null, feature: Feature): boolean {
  if (!status || !status.enforced) return false
  return ORDER.indexOf(status.plan) < ORDER.indexOf(NEEDED[feature])
}

/** 期限までの日数（切り上げ。過ぎていたら 0） */
export function daysLeft(untilSec: number | null, nowMs: number): number | null {
  if (untilSec === null) return null
  return Math.max(0, Math.ceil((untilSec * 1000 - nowMs) / 86_400_000))
}

/** つながらないあいだの猶予に入っているか（契約の期限より前に、札の期限が来る＝取り直せていない） */
export function needsRefreshSoon(status: LicenseStatus, nowMs: number): boolean {
  if (status.status !== 'active' || status.validUntil === null) return false
  const left = daysLeft(status.validUntil, nowMs) ?? 0
  return left <= 3 && nowMs / 1000 - status.checkedAt > 2 * 86_400
}

interface LicenseState {
  status: LicenseStatus | null
  plans: PlanList | null
}

export const useLicense = create<LicenseState>()(() => ({ status: null, plans: null }))

let api: LicenseApi | undefined

/** この端末に、ライセンスの仕組みがあるか（デスクトップアプリだけ） */
export const licenseAvailable = (): boolean => !!api

export function setupLicense(license: LicenseApi): void {
  api = license
  void reloadLicense()
}

const need = (): LicenseApi => {
  if (!api) throw new Error('license_not_available')
  return api
}

const apply = (status: LicenseStatus): LicenseStatus => {
  useLicense.setState({ status })
  return status
}

export const reloadLicense = async (): Promise<void> => {
  if (!api) return
  try {
    apply(await api.status())
  } catch {
    // 読めなかったら、何も止めない（状態が分からないあいだは、出し分けをしない）
  }
}

export const activateLicense = async (key: string): Promise<LicenseStatus> => apply(await need().activate(key))
export const startTrial = async (email: string): Promise<LicenseStatus> => apply(await need().trial(email))
export const refreshLicense = async (): Promise<LicenseStatus> => apply(await need().refresh())
export const startCheckout = async (plan: 'dev' | 'team', seats: number, email?: string): Promise<LicenseStatus> => apply(await need().checkout(plan, seats, email))
export const claimLicense = async (): Promise<LicenseStatus> => apply(await need().claim())
export const cancelCheckout = async (): Promise<LicenseStatus> => apply(await need().cancelCheckout())
export const openPortal = (): Promise<void> => need().portal()
export const removeLicense = async (): Promise<LicenseStatus> => apply(await need().deactivate())

export async function loadPlans(): Promise<void> {
  if (!api) return
  try {
    useLicense.setState({ plans: await api.plans() })
  } catch {
    useLicense.setState({ plans: null })
  }
}

/** テスト用：はじめの状態に戻す */
export function resetLicenseForTest(): void {
  api = undefined
  useLicense.setState({ status: null, plans: null })
}
