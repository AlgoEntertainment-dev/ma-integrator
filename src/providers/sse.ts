/**
 * Server-Sent Events の最小パーサー。
 * 断片（途中で切れた行を含む）を feed に渡すと、data: 行の中身ごとに onData を呼ぶ。
 * ":" で始まるコメント行（OpenRouter の ": OPENROUTER PROCESSING" など）は読み飛ばす。
 */
export function createSSEParser(onData: (data: string) => void): { feed(chunk: string): void; end(): void } {
  let buffer = ''
  const handleLine = (raw: string): void => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line === '' || line.startsWith(':')) return
    if (line.startsWith('data:')) onData(line.slice(5).replace(/^ /, ''))
  }
  return {
    feed(chunk: string): void {
      buffer += chunk
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, idx))
        buffer = buffer.slice(idx + 1)
      }
    },
    end(): void {
      if (buffer) handleLine(buffer)
      buffer = ''
    },
  }
}

export async function readSSE(body: ReadableStream<Uint8Array>, onData: (data: string) => void): Promise<void> {
  const parser = createSSEParser(onData)
  const reader = body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parser.feed(decoder.decode(value, { stream: true }))
    }
    parser.feed(decoder.decode())
    parser.end()
  } finally {
    reader.releaseLock()
  }
}
