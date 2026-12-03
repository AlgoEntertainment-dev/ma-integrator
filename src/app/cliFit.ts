import { AGENT_PROVIDER_ID, CLI_PROVIDER_ID, type Billing, type ModeConfig, type Seat } from '../engine'
import { seatRole } from './modeChoice'

// 0.6.58：定額（CLI）の席の「形」を、席の役目から決める（持ち主の「作業者もレビューもマネージャーも定額(CLI)の中に読むだけで答えると
// 作業者(ファイルを直す)の2つあって意味わからん」）。
// 同じ CLI（Claude Code など）には、読むだけで答える形（cli）と、ファイルを直す作業者の形（agent）がある。
// 前は、席ごとに、どちらの形かを利用者が選んでいた。いまは、CLI を1つ選ぶだけにして、形は役目から決める：
// 「作業」の役目は作業者の形、ほか（指揮・レビュー・比較・議論・まとめ役など）は、読むだけの形。
// お金の安全：定額の形から API キーの形（料金がかかる）へは、自動では変えない（逆も）。払い方の分からない形にも変えない

/**
 * その席の役目が「作業」か（作業者の形にする）。役目は、CLI の席を全部「読むだけの形」とみなして数える
 * （マネージャー型は、作業者の形の席を、レビュー役にしない。形で役目が変わると、形と役目が行ったり来たりするため）
 */
export const wantsWorker = (config: ModeConfig, seats: Seat[], seatId: string): boolean =>
  seatRole(
    config,
    seats.map((s) => (s.providerId === AGENT_PROVIDER_ID ? { ...s, providerId: CLI_PROVIDER_ID } : s)),
    seatId,
  ) === 'worker'

/** その CLI の、その形の払い方（一覧に無ければ undefined） */
export type BillingOf = (providerId: string, kind: string) => Billing | undefined

/**
 * その CLI を、その役目で動かす形（接続先の id）。作業の役目で作業者の形が使えなければ、読むだけの形。
 * ほかの役目では、読むだけの形だけ（作業者の形は、マネージャー型の作業者にしかなれない）。
 * key＝API キーで動く形だけから選ぶ（従量の欄）／ そうでなければ、API キーで動かない形だけ（定額の欄）
 */
export function cliVariant(kind: string, worker: boolean, billingOf: BillingOf, key: boolean): string | undefined {
  const fits = (providerId: string): boolean => {
    const billing = billingOf(providerId, kind)
    return billing !== undefined && (key ? billing === 'key' : billing !== 'key')
  }
  // 作業者の形は「作業」の役目でしか動かない（ほかの役目では、読むだけの形だけ）
  return (worker ? [AGENT_PROVIDER_ID, CLI_PROVIDER_ID] : [CLI_PROVIDER_ID]).find(fits)
}

/** 形を替えるときの、新しいモデルの id（新しい形の一覧に同じ id が無ければ、CLI の種類だけにする） */
export function modelIdFor(modelId: string, has: (providerId: string, modelId: string) => boolean, providerId: string): string {
  return has(providerId, modelId) ? modelId : modelId.split(':')[0]
}

/**
 * 役目と形が合っていない定額（CLI）の席と、合う形。役目を変えたとき・席を足したときに、画面が合わせる。
 * 一覧がまだ届いていない（払い方が分からない）ときは、替えない
 */
export function cliSeatFixes(config: ModeConfig, seats: Seat[], billingOf: BillingOf, has: (providerId: string, modelId: string) => boolean): { seatId: string; providerId: string; modelId: string }[] {
  return seats.flatMap((seat) => {
    if (seat.providerId !== CLI_PROVIDER_ID && seat.providerId !== AGENT_PROVIDER_ID) return []
    const kind = seat.modelId.split(':')[0]
    const now = billingOf(seat.providerId, kind)
    if (!kind || now === undefined) return []
    const target = cliVariant(kind, wantsWorker(config, seats, seat.id), billingOf, now === 'key')
    if (!target || target === seat.providerId) return []
    return [{ seatId: seat.id, providerId: target, modelId: modelIdFor(seat.modelId, has, target) }]
  })
}
