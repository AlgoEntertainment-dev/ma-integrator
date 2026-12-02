// 外への HTTP の呼び出し（通知で使う）。Node の標準機能だけを使う。

/** 外への HTTP の呼び出し。テストでは、送らずに、組み立てた中身だけを確かめる */
export type HttpCall = (request: { method: string; url: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; body: string }>

export const fetchCall: HttpCall = async (request) => {
  const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: AbortSignal.timeout(10_000) })
  return { status: response.status, body: await response.text() }
}
