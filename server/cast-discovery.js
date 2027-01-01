// Finds Google Cast devices. This server runs in WSL behind NAT, which multicast does not cross, so
// the mDNS question goes to every address of the configured networks directly; Cast devices answer that.
import dgram from 'node:dgram'
import net from 'node:net'

const MAX_ADDRESSES = 1024
const QUESTION = Buffer.concat([
  Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
  ...['_googlecast', '_tcp', 'local'].map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
  Buffer.from([0, 0, 12, 0x80, 0x01]), // root, PTR, IN with the unicast-answer bit
])

const toNumber = address => address.split('.').reduce((value, part) => value * 256 + Number(part), 0)
const toAddress = value => [24, 16, 8, 0].map(shift => Math.floor(value / 2 ** shift) % 256).join('.')
export function isPrivate(address) {
  if (!net.isIPv4(address)) return false
  const [a, b] = address.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168)
}

/** Every host address of the private IPv4 networks in text ("192.168.0.0/24, ..."), within a limit. */
export function hostAddresses(text) {
  const hosts = []
  for (const part of text.split(',')) {
    const [base, bits = '32'] = part.trim().split('/')
    const prefix = Number(bits)
    if (!isPrivate(base) || !Number.isInteger(prefix) || prefix < 16 || prefix > 32) continue
    const size = 2 ** (32 - prefix), first = Math.floor(toNumber(base) / size) * size
    if (hosts.length + size > MAX_ADDRESSES) continue
    for (let offset = 0; offset < size; offset++) {
      if (size > 2 && (offset === 0 || offset === size - 1)) continue
      hosts.push(toAddress(first + offset))
    }
  }
  return hosts
}

function skipName(data, pos) {
  for (;;) {
    const size = data.readUInt8(pos)
    if (size >= 0xc0) return pos + 2
    if (!size) return pos + 1
    pos += 1 + size
  }
}

/** The Cast device that an mDNS answer from address describes, or null. */
export function parseAnswer(data, address) {
  const info = {}
  try {
    let pos = 12
    for (let left = data.readUInt16BE(4); left > 0; left--) pos = skipName(data, pos) + 4
    for (let left = data.readUInt16BE(6) + data.readUInt16BE(8) + data.readUInt16BE(10); left > 0; left--) {
      pos = skipName(data, pos)
      const type = data.readUInt16BE(pos), size = data.readUInt16BE(pos + 8)
      const body = data.subarray(pos + 10, pos + 10 + size)
      pos += 10 + size
      if (type === 16) { // TXT: id, fn (the name people gave it), md (model), ca (capabilities)
        for (let at = 0; at < body.length; at += 1 + body[at]) {
          const entry = body.subarray(at + 1, at + 1 + body[at]).toString()
          const split = entry.indexOf('=')
          if (split > 0) info[entry.slice(0, split)] ??= entry.slice(split + 1)
        }
      } else if (type === 33) info.port ??= body.readUInt16BE(4) // SRV
    }
  } catch { return null }
  const id = (info.id || '').toLowerCase()
  if (!/^[0-9a-f-]{8,64}$/.test(id)) return null
  return {
    id, address, port: info.port || 8009,
    name: (info.fn || info.md || 'Cast').trim().slice(0, 60),
    model: (info.md || '').trim().slice(0, 60),
    video: /^\d+$/.test(info.ca || '') && (Number(info.ca) & 1) === 1, // bit 0: has a screen
  }
}

/** The Cast devices (screens and speakers) that answer within wait milliseconds. */
export function searchDevices({ networks, wait = 2000, port = 5353 }) {
  return new Promise(resolve => {
    const found = new Map()
    const socket = dgram.createSocket('udp4')
    let timer
    const finish = () => { clearTimeout(timer); try { socket.close() } catch { /* already closed */ } resolve([...found.values()]) }
    socket.on('error', finish)
    socket.on('message', (data, sender) => {
      if (!isPrivate(sender.address) && sender.address !== '127.0.0.1') return
      const device = parseAnswer(data, sender.address)
      if (device) found.set(device.id, device)
    })
    socket.bind(0, () => {
      timer = setTimeout(finish, wait)
      for (const address of hostAddresses(networks)) socket.send(QUESTION, port, address, () => {})
    })
  })
}
