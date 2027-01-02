// Timed lyrics are only taken for a song when their words are the song's own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/utils/lyricsMatch.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
const { sameLyrics, LONGEST_GAP } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

const eagles = 'You Are Not Alone\nSay goodbye to all your pain and sorrow\nSay goodbye to all those lonely nights\nNow you\'re standing in the light'
const jackson = '[00:07.95] Another day has gone\n[00:12.60] I\'m still all alone\n[00:20.10] How could this be\n[00:24.00] You\'re not here with me\n[00:30.00] You are not alone'
const simplified = '朋友的酒\n朋友的情谊呀比天还高比地还辽阔\n那些岁月我们一定会记得\n朋友的情谊呀我们今生最大的难得'
const traditional = '[00:01.00]朋友的情誼呀比天還高比地還遼闊\n[00:05.00]那些歲月我們一定會記得\n[00:09.00]朋友的情誼呀我們今生最大的難得'
const cases = [
  ['the same song, timed and with word times', eagles, '[00:13.24]Say <00:13.40>goodbye to all your pain and sorrow\n[00:19.58]Say goodbye to all those lonely nights\n[00:32.64]Now you\'re standing in the light', true],
  ['another song of that title', eagles, jackson, false],
  ['simplified against traditional Chinese', simplified, traditional, true],
  ['another Chinese song', simplified, '[00:01.00]繁星流动和你同路\n[00:05.00]从不相识开始心接近\n[00:09.00]默默以真挚待人', false],
  ['too little to tell', 'You Are Not Alone', jackson, null],
  ['nothing at all', '', jackson, null],
]
for (const [name, plain, timed, expected] of cases) test(name, () => assert.equal(sameLyrics(plain, timed), expected))

test('the offline fetch judges the same way, and takes the closest length among the right ones, and none too far off', () => {
  const code = `import json, sys; sys.path.insert(0, 'scripts/karaoke'); from fetch_synced_lyrics import same_lyrics, pick_synced, LONGEST_GAP
given = json.load(sys.stdin); eagles, jackson = given['eagles'], given['jackson']; right = '[00:13.00]' + eagles.replace('\\n', '\\n[00:14.00]')
results = [{'duration': 145, 'syncedLyrics': jackson}, {'duration': 300, 'syncedLyrics': right + ' far'}, {'duration': 155, 'syncedLyrics': right + ' near'}, {'duration': 150, 'syncedLyrics': right}, {'duration': 145, 'syncedLyrics': None}]
print(json.dumps([[same_lyrics(a, b) for a, b in given['cases']], pick_synced(results, 145, eagles) == right, pick_synced(results[:1], 145, eagles), pick_synced(results[:1], 145, '') == jackson, pick_synced(results[1:2], 145, eagles), pick_synced(results[:1], 6377, ''), LONGEST_GAP]))`
  const answer = JSON.parse(execFileSync('python3', ['-c', code], { cwd: new URL('..', import.meta.url), input: JSON.stringify({ eagles, jackson, cases: cases.map(([, a, b]) => [a, b]) }) }))
  assert.deepEqual(answer, [cases.map(entry => entry[3]), true, null, true, null, null, LONGEST_GAP])
})

// The page's own look-up, with the modules it imports put in place
const service = await readFile(new URL('../src/services/lyricsService.ts', import.meta.url), 'utf8')
const timing = await readFile(new URL('../src/utils/lyricsTiming.ts', import.meta.url), 'utf8')
const js = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const url = text => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`
const config = url("export default { lrclibFallback: true, lrclibBaseUrl: 'http://lrclib' }; export const getLyricsUrl = n => '/lyrics/' + n, getSyncedLyricsUrl = id => '/synced/' + id, hasManualLyrics = () => false")
const offset = await readFile(new URL('../src/utils/lyricsOffset.ts', import.meta.url), 'utf8')
const told = globalThis.timingsTold = []
const offsets = url('export const matchLyricsTiming = (...now) => globalThis.timingsTold.push(now)')
const songs = url('export const songService = { getTitleFromLyrics: async () => "" }')
const { lyricsService } = await import(url(js(service).replace(/'@\/config'/g, `'${config}'`).replace("'@/services/songService'", `'${songs}'`)
  .replace(/'@\/utils\/lyricsTiming'/g, `'${url(js(timing))}'`).replace("'@/utils/lyricsMatch'", `'${url(outputText)}'`)
  .replace("'@/composables/useLyricsOffset'", `'${offsets}'`).replace("'@/utils/lyricsOffset'", `'${url(js(offset))}'`)))

test('the page looks timed lyrics up when a song has no file, but not when it is marked as having none that fit', async t => {
  const original = globalThis.fetch, originalWindow = globalThis.window; t.after(() => { globalThis.fetch = original; globalThis.window = originalWindow })
  globalThis.window = globalThis
  const asked = [], right = '[00:13.00]' + eagles.replaceAll('\n', '\n[00:14.00]')
  globalThis.fetch = async address => {
    asked.push(address)
    if (address === '/synced/1') return new Response('<!doctype html>') // the app's page, for a missing file
    if (address === '/synced/2') return new Response('[lyrics:none fit]\n')
    return address.startsWith('http://lrclib') ? Response.json([{ duration: 145, syncedLyrics: right }]) : new Response(eagles)
  }
  const song = id => ({ id, title: 'You Are Not Alone', filename: '', duration: 145 })
  assert.equal((await lyricsService.getSyncedLyrics(song(1), 145)).length, 4)
  asked.length = 0
  assert.equal(await lyricsService.getSyncedLyrics(song(2), 145), null)
  assert.deepEqual(asked, ['/synced/2'])
})

test('the page tells which timing a song has, so that older corrections of it are dropped', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original })
  const files = { '/synced/71': '[timed:2027-01-02]\n[00:01.00]One', '/synced/72': '[00:01.00]One', '/synced/73': '<html></html>' }
  globalThis.fetch = async path => ({ ok: path in files, text: async () => files[path], json: async () => [] })
  told.length = 0
  assert.deepEqual(await lyricsService.getSyncedLyrics({ id: 71, title: 'One' }), [{ time: 1, text: 'One' }])
  await lyricsService.getSyncedLyrics({ id: 72, title: 'One' })
  await lyricsService.getSyncedLyrics({ id: 73, title: '' })
  assert.deepEqual(told, [[71, '2027-01-02'], [72, '']])
})
