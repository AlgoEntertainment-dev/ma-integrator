// ライセンスの窓口の、入口（どの道に来たかを見て、中身に渡す）。
// Lambda（handlers/license-http.ts）と、手元のサーバー（dev-server.mjs）が、同じものを使う。
import { countUp, errorCode, parseObject, rateKey, type Clock, type CounterStore, type Logger } from '../shared/util.ts'
import type { LicenseService, Reply } from './service.ts'

export interface HttpRequest {
  method: string
  /** 道（例：/v1/activate）。問い合わせの部分（? 以降）は、含めない */
  path: string
  /** 名前を小文字にそろえたヘッダー */
  headers: Record<string, string>
  /** 届いた本文そのまま */
  body: string
  ip: string
}

export interface HttpDeps {
  service: LicenseService
  counters: CounterStore
  clock: Clock
  logger: Logger
}

/** 同じ IP アドレスからは、1分に 20 回まで */
export const HTTP_LIMIT = 20
const MAX_BODY = 4096
const MAX_WEBHOOK_BODY = 256 * 1024

const fail = (status: number, error: string): Reply => ({ status, body: { error } })

// 総当たりに関わる4つ（activate・refresh・claim・trial）は、まとめて数える。ほかの3つは、別に数える
const GROUPS: Record<string, string> = { trial: 'core', claim: 'core', activate: 'core', refresh: 'core', checkout: 'side', deactivate: 'side', portal: 'side' }

export async function handleLicenseHttp(deps: HttpDeps, request: HttpRequest): Promise<Reply> {
  const { service } = deps
  const match = /^\/v1\/([a-z]+)(?:\/([a-z0-9_-]{1,32}))?$/.exec(request.path)
  const [name, rest] = [match?.[1] ?? '', match?.[2]]
  try {
    if (request.method === 'GET') return name === 'plans' && !rest ? service.plans() : fail(404, 'not_found')
    if (request.method !== 'POST') return fail(405, 'method_not_allowed')

    if (name === 'webhook' && rest) {
      if (request.body.length > MAX_WEBHOOK_BODY) return fail(413, 'too_large')
      return await service.webhook(rest, request.body, request.headers)
    }

    if (rest || !Object.hasOwn(GROUPS, name)) return fail(404, 'not_found')
    if ((await countUp(deps.counters, rateKey('http_' + GROUPS[name], request.ip), deps.clock())) > HTTP_LIMIT) return fail(429, 'rate_limited')
    if (request.body.length > MAX_BODY) return fail(413, 'too_large')
    const input = parseObject(request.body)
    if (!input) return fail(400, 'bad_request')
    switch (name) {
      case 'trial':
        return await service.trial(input)
      case 'checkout':
        return await service.checkout(input)
      case 'claim':
        return await service.claim(input)
      case 'activate':
        return await service.activate(input)
      case 'refresh':
        return await service.refresh(input)
      case 'deactivate':
        return await service.deactivate(input)
      default:
        return await service.portal(input)
    }
  } catch (error) {
    // エラーの文は、記録に出さない（保存先の返事などに、値が混ざることがあるため）
    deps.logger.warn('internal_error', { route: name, reason: errorCode(error) })
    return fail(500, 'internal')
  }
}
