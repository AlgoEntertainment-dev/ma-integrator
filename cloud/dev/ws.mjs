// 手元のサーバー用の、小さな WebSocket の受け付け（RFC 6455）。外部のパッケージは使わない。
// API Gateway と同じく、受け付けるのは文字（テキスト）だけ。1通は 128KB まで。10分やり取りが無いか、2時間たつと切る。
// 本番では使わない（本番は、API Gateway が WebSocket を受ける）。
import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_MESSAGE = 128 * 1024
const IDLE_MS = 10 * 60 * 1000
const MAX_AGE_MS = 2 * 60 * 60 * 1000

/** 1つの枠（フレーム）を作る。サーバーから送る枠には、マスクを付けない */
function frame(opcode, payload) {
  const length = payload.length
  let head
  if (length < 126) head = Buffer.from([0x80 | opcode, length])
  else if (length < 65536) {
    head = Buffer.alloc(4)
    head[0] = 0x80 | opcode
    head[1] = 126
    head.writeUInt16BE(length, 2)
  } else {
    head = Buffer.alloc(10)
    head[0] = 0x80 | opcode
    head[1] = 127
    head.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([head, payload])
}

/**
 * HTTP の「upgrade」を、WebSocket の接続にする。
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head 握手のすぐあとに、もう届いていた分
 * @param {{ onMessage(text: string): void, onClose(): void }} handlers
 * @returns {{ send(text: string): boolean, close(): void } | null} 握手に失敗したら null
 */
export function acceptWebSocket(request, socket, head, handlers) {
  const key = request.headers['sec-websocket-key']
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase()
  if (upgrade !== 'websocket' || typeof key !== 'string' || request.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    return null
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')

  let open = true
  let buffered = Buffer.alloc(0)
  /** 分けて届いた文字の、これまでの部分 */
  let parts = []
  let partsSize = 0

  function shut(code) {
    if (!open) return
    open = false
    clearTimeout(age)
    const payload = Buffer.alloc(2)
    payload.writeUInt16BE(code, 0)
    if (!socket.destroyed) socket.end(frame(0x8, payload))
    handlers.onClose()
  }
  const age = setTimeout(() => shut(1001), MAX_AGE_MS)
  socket.setTimeout(IDLE_MS, () => shut(1001))
  socket.on('error', () => shut(1006))
  socket.on('close', () => shut(1006))

  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk])
    while (open) {
      if (buffered.length < 2) return
      const fin = (buffered[0] & 0x80) !== 0
      const opcode = buffered[0] & 0x0f
      const masked = (buffered[1] & 0x80) !== 0
      let length = buffered[1] & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffered.length < 4) return
        length = buffered.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffered.length < 10) return
        const long = buffered.readBigUInt64BE(2)
        if (long > BigInt(MAX_MESSAGE)) return shut(1009)
        length = Number(long)
        offset = 10
      }
      // 相手（クライアント）からの枠には、必ずマスクが付く。拡張（RSV）は、使わない
      if (!masked || (buffered[0] & 0x70) !== 0) return shut(1002)
      if (length > MAX_MESSAGE) return shut(1009)
      if (buffered.length < offset + 4 + length) return
      const mask = buffered.subarray(offset, offset + 4)
      const payload = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length))
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      buffered = buffered.subarray(offset + 4 + length)

      if (opcode === 0x8) return shut(1000)
      if (opcode === 0x9) socket.write(frame(0xa, payload))
      else if (opcode === 0xa) continue
      else if (opcode === 0x1 || opcode === 0x0) {
        // 新しい文字の枠は、前の続きが無いときだけ。続きの枠は、前の部分があるときだけ
        if ((opcode === 0x1) === (parts.length > 0)) return shut(1002)
        parts.push(payload)
        partsSize += payload.length
        if (partsSize > MAX_MESSAGE) return shut(1009)
        if (!fin) continue
        const text = Buffer.concat(parts).toString('utf8')
        parts = []
        partsSize = 0
        handlers.onMessage(text)
      } else {
        // バイナリ（0x2）などは、受け付けない
        return shut(1003)
      }
    }
  }
  socket.on('data', onData)
  if (head.length > 0) onData(head)

  return {
    send(text) {
      if (!open || socket.destroyed) return false
      socket.write(frame(0x1, Buffer.from(text, 'utf8')))
      return true
    },
    close: () => shut(1000),
  }
}
