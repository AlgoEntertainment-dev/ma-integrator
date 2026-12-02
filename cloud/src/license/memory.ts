// メモリの中だけの、ライセンスの置き場所（テストと、手元のサーバー用）。止めると、全部消える。
import type { LicensePatch, LicenseRecord, LicenseStore } from './types.ts'

export class MemoryLicenseStore implements LicenseStore {
  licenses = new Map<string, LicenseRecord>()
  /** claim（SHA-256）→ ライセンスの ID と、受け取ったか */
  claims = new Map<string, { id: string; taken: boolean }>()
  marks = new Set<string>()
  events = new Set<string>()

  private find(match: (record: LicenseRecord) => boolean): LicenseRecord | null {
    for (const record of this.licenses.values()) if (match(record)) return structuredClone(record)
    return null
  }

  async byKeyHash(keyHash: string) {
    return this.find((record) => record.keyHash === keyHash)
  }

  async bySubscription(provider: string, subscriptionId: string) {
    return this.find((record) => record.provider === provider && record.subscriptionId === subscriptionId)
  }

  async createTrial(record: LicenseRecord, marks: string[]) {
    if (marks.some((mark) => this.marks.has(mark))) return false
    for (const mark of marks) this.marks.add(mark)
    this.licenses.set(record.id, structuredClone(record))
    return true
  }

  async createPaid(record: LicenseRecord, claim: string | null): Promise<'ok' | 'exists' | 'claim_used'> {
    if (record.provider && record.subscriptionId && (await this.bySubscription(record.provider, record.subscriptionId))) return 'exists'
    if (claim && this.claims.has(claim)) return 'claim_used'
    if (claim) this.claims.set(claim, { id: record.id, taken: false })
    this.licenses.set(record.id, structuredClone(record))
    return 'ok'
  }

  async update(id: string, patch: LicensePatch, now: number) {
    const record = this.licenses.get(id)
    if (record) Object.assign(record, patch, { updatedAt: now })
  }

  async addDevice(id: string, device: string, limit: number, now: number): Promise<'added' | 'exists' | 'full'> {
    const record = this.licenses.get(id)
    if (!record) return 'full'
    if (Object.hasOwn(record.devices, device)) return 'exists'
    if (Object.keys(record.devices).length >= limit) return 'full'
    record.devices[device] = now
    record.updatedAt = now
    return 'added'
  }

  async removeDevice(id: string, device: string, now: number) {
    const record = this.licenses.get(id)
    if (!record || !Object.hasOwn(record.devices, device)) return
    delete record.devices[device]
    record.updatedAt = now
  }

  async takeClaim(claim: string, keyHash: string, now: number): Promise<'ok' | 'pending' | 'gone'> {
    const entry = this.claims.get(claim)
    if (!entry) return 'pending'
    if (entry.taken) return 'gone'
    entry.taken = true
    const record = this.licenses.get(entry.id)
    if (record) Object.assign(record, { keyHash, updatedAt: now })
    return 'ok'
  }

  async markEvent(key: string) {
    if (this.events.has(key)) return false
    this.events.add(key)
    return true
  }

  async unmarkEvent(key: string) {
    this.events.delete(key)
  }
}
