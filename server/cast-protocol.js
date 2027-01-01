// Google Cast wire protocol (CASTV2): length-prefixed protobuf CastMessages over TLS on port 8009,
// with JSON payloads. Ported from the Mics Cinema remote cast sender.
import tls from 'node:tls'

export const DEFAULT_RECEIVER = 'CC1AD845'
export const PLATFORM = 'receiver-0'
export const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
}
const MAX_FRAME = 1 << 20

function varint(value) {
  const out = []
  while (value > 0x7f) { out.push((value & 0x7f) | 0x80); value >>>= 7 }
  out.push(value)
  return Buffer.from(out)
}

function readVarint(data, pos) {
  let value = 0, scale = 1
  for (let count = 0; count < 10; count++) {
    if (pos >= data.length) throw new Error('truncated varint')
    const byte = data[pos++]
    value += (byte & 0x7f) * scale
    if (byte < 0x80) return [value, pos]
    scale *= 128
  }
  throw new Error('bad varint')
}

function textField(number, value) {
  const data = Buffer.from(value)
  return Buffer.concat([varint((number << 3) | 2), varint(data.length), data])
}

/** One framed CastMessage carrying payload as JSON text. */
export function encode({ source, destination, namespace, payload }) {
  const body = Buffer.concat([
    Buffer.from([0x08, 0x00]), // protocol_version CASTV2_1_0
    textField(2, source), textField(3, destination), textField(4, namespace),
    Buffer.from([0x28, 0x00]), // payload_type STRING
    textField(6, JSON.stringify(payload)),
  ])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  return Buffer.concat([length, body])
}

/** The addresses, namespace and JSON payload (null if it is not text) of one CastMessage body. */
export function decode(body) {
  const fields = {}
  let pos = 0
  while (pos < body.length) {
    let key, value
    ;[key, pos] = readVarint(body, pos)
    if ((key & 7) === 0) [value, pos] = readVarint(body, pos)
    else if ((key & 7) === 2) {
      let size
      ;[size, pos] = readVarint(body, pos)
      if (pos + size > body.length) throw new Error('truncated field')
      value = body.subarray(pos, pos + size)
      pos += size
    } else throw new Error('unexpected wire type')
    fields[key >>> 3] = value
  }
  const text = number => (Buffer.isBuffer(fields[number]) ? fields[number].toString() : '')
  return {
    source: text(2), destination: text(3), namespace: text(4),
    payload: Buffer.isBuffer(fields[6]) ? JSON.parse(text(6)) : null,
  }
}

/** Splits a byte stream into CastMessages; unreadable ones are skipped. */
export function createFrameReader(onMessage) {
  let buffer = Buffer.alloc(0)
  return chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    while (buffer.length >= 4) {
      const size = buffer.readUInt32BE(0)
      if (size > MAX_FRAME) throw new Error('frame too large')
      if (buffer.length < 4 + size) return
      const body = buffer.subarray(4, 4 + size)
      buffer = buffer.subarray(4 + size)
      let message
      try { message = decode(body) } catch { continue }
      onMessage(message)
    }
  }
}

/**
 * Open a Cast connection. Cast devices present certificates of their own making, so the certificate
 * proves nothing; the address comes from discovery on the configured private networks only.
 */
export function connect({ address, port, timeout = 5000, onMessage, onClose }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: address, port, rejectUnauthorized: false })
    let open = false, closed = false
    const finish = () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      socket.destroy()
      if (open) onClose()
      else reject(new Error('unreachable'))
    }
    const timer = setTimeout(finish, timeout)
    const read = createFrameReader(onMessage)
    socket.on('data', chunk => { try { read(chunk) } catch { finish() } })
    socket.on('error', finish)
    socket.on('close', finish)
    socket.on('secureConnect', () => {
      if (closed) return
      open = true
      clearTimeout(timer)
      socket.setNoDelay(true)
      resolve({
        send: message => { if (!closed) socket.write(encode(message)) },
        // A deliberate close: what was written still goes out, and onClose is not called.
        close: () => { if (!closed) { closed = true; socket.end(); setTimeout(() => socket.destroy(), 2000).unref() } },
      })
    })
  })
}
