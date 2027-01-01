import type { CastAction } from '@/types'

type Body = object | (() => object) | undefined

/**
 * Sends a page's commands to a Cast device one at a time, in order. A command still waiting is
 * dropped when a later one makes it pointless, so a dragged slider sends its last position only.
 */
export function createCastQueue(send: (action: CastAction, body?: object) => Promise<void>) {
  const REPLACES: Partial<Record<CastAction, CastAction[]>> = {
    seek: ['seek'], volume: ['volume'], sleep: ['sleep'], order: ['order'], karaoke: ['karaoke'],
    pause: ['pause', 'resume'], resume: ['pause', 'resume'],
    play: ['play', 'pause', 'resume', 'next', 'previous', 'seek', 'karaoke', 'order'],
  }
  let waiting: { action: CastAction; body: Body }[] = []
  let sending = false, revision = 0

  async function run() {
    if (sending) return
    sending = true
    try {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        await send(next.action, typeof next.body === 'function' ? (next.body as () => object)() : next.body)
      }
    } finally { sending = false }
  }

  return {
    push(action: CastAction, body?: Body) {
      revision++
      const replaced = REPLACES[action] || []
      waiting = waiting.filter(item => !replaced.includes(item.action))
      waiting.push({ action, body })
      // Commands given together (an order change, then a new song) get to replace each other first.
      queueMicrotask(() => { void run() })
    },
    clear() { waiting = []; revision++ },
    busy: () => sending || waiting.length > 0,
    waiting: () => waiting.length > 0,
    revision: () => revision,
  }
}
