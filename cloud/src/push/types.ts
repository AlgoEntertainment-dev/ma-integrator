// スマホへの通知（docs/design/cloud-api.md の 1.7）。
// 文面は、中継が、知らせの種類から決まった文を作る。エンジンは、文面を渡せない（会話の中身は、入らない）。

export type NotifyKind = 'done' | 'approval' | 'budget' | 'play' | 'watch'

/** 決まった文。ここに無い文は、送らない */
export const NOTIFY_TEXT: Record<NotifyKind, string> = {
  done: '作業が終わりました',
  approval: '承認を待っています',
  budget: '予算の上限に達しました',
  // 0.6.16：今のアプリは、もう送らない（前の版のアプリのために残す）
  play: '開く準備ができました',
  // 0.6.14：上限を無制限にした実行で、同じ条件の不合格が続いた・費用が大きく増えた（止めてはいない）
  watch: '確かめてほしいことがあります',
}

export const isNotifyKind = (value: unknown): value is NotifyKind => typeof value === 'string' && Object.hasOwn(NOTIFY_TEXT, value)

export interface PushTarget {
  provider: 'apns' | 'fcm'
  /** 通知の宛先（端末のトークン）。記録（ログ）には、出さない */
  token: string
  /** APNs の、試験用の環境か */
  sandbox: boolean
}

export interface PushMessage {
  /** 題名（アプリの名前） */
  title: string
  body: string
  kind: NotifyKind
}

/**
 * - sent：送った
 * - skipped：鍵が登録されていないので、送らなかった（エラーではない）
 * - invalid：宛先が無効だと返ってきた（呼ぶ側が、その宛先を消す）
 * - failed：送れなかった
 */
export type PushResult = 'sent' | 'skipped' | 'invalid' | 'failed'

export interface PushSender {
  send(target: PushTarget, message: PushMessage): Promise<PushResult>
}
