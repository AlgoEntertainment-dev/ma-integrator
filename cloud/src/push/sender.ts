// 通知の送り先（APNs・FCM）を、1つにまとめる。
// 鍵が登録されていない送り先は、送らずに、そのことを記録するだけ（エラーにしない）。
import { errorCode, type Logger } from '../shared/util.ts'
import type { PushMessage, PushResult, PushSender, PushTarget } from './types.ts'

export interface PushSenders {
  apns?: PushSender | null
  fcm?: PushSender | null
}

export function createPushSender(senders: PushSenders, logger: Logger): PushSender {
  return {
    async send(target: PushTarget, message: PushMessage): Promise<PushResult> {
      const sender = target.provider === 'apns' ? senders.apns : senders.fcm
      if (!sender) {
        logger.info('push_skipped', { provider: target.provider, reason: 'no_credentials' })
        return 'skipped'
      }
      try {
        return await sender.send(target, message)
      } catch (error) {
        // エラーの文には、宛先が混ざることがあるので、種類だけを出す
        logger.warn('push_failed', { provider: target.provider, reason: errorCode(error) })
        return 'failed'
      }
    },
  }
}
