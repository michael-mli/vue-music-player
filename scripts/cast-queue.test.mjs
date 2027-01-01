import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import ts from 'typescript'

const source = await fs.readFile(new URL('../src/utils/castQueue.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const { createCastQueue } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`)
const settle = () => new Promise(resolve => setImmediate(resolve))

test('commands go one at a time, in order, and superseded ones are dropped', async () => {
  const sent = [], release = []
  const queue = createCastQueue((action, body) => { sent.push([action, body]); return new Promise(resolve => release.push(resolve)) })
  queue.push('next'); await settle()
  for (const time of [1, 2, 3]) queue.push('seek', { time })
  queue.push('pause'); queue.push('resume')
  assert.equal(sent.length, 1)
  assert.ok(queue.busy() && queue.waiting())
  for (let i = 0; i < 3; i++) { release.shift()(); await settle() }
  assert.deepEqual(sent, [['next', undefined], ['seek', { time: 3 }], ['resume', undefined]])
  assert.ok(!queue.busy())
})
test('a new song replaces what was meant for the last one, and reads its order when sent', async () => {
  const sent = []
  let order = 'old'
  const queue = createCastQueue(async (action, body) => { sent.push([action, body]) })
  queue.push('order', () => ({ order })); queue.push('seek', { time: 9 }); queue.push('volume', { level: 1 })
  queue.push('play', () => ({ order }))
  order = 'new'; await settle()
  assert.deepEqual(sent, [['volume', { level: 1 }], ['play', { order: 'new' }]])
})
