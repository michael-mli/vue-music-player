interface SongSwipeOptions {
  enabled: () => boolean
  next: () => void
  previous: () => void
}

export function useMobileSongSwipe(options: SongSwipeOptions) {
  let start: { id: number; x: number; y: number } | null = null
  const minimumDistance = 50
  const ignoredTargets = [
    'button', 'a', 'input', 'select', 'textarea', 'label', 'audio', 'video',
    '[contenteditable]:not([contenteditable="false"])',
    '[role="button"]', '[role="slider"]', '[role="dialog"]',
    '.progress-bar-wrapper',
  ].join(',')

  // Match the mobile player layout (Tailwind's sm breakpoint).
  function enabled() {
    return !window.matchMedia('(min-width: 640px)').matches && options.enabled()
  }

  function onTouchCancel() {
    start = null
  }

  function onTouchStart(event: TouchEvent) {
    start = null
    if (!enabled() || event.touches.length !== 1) return
    const target = event.target
    if (!(target instanceof Element) || !target.closest('[data-song-swipe]') || target.closest(ignoredTargets)) return
    const touch = event.touches[0]
    start = { id: touch.identifier, x: touch.clientX, y: touch.clientY }
  }

  function onTouchMove(event: TouchEvent) {
    if (!start) return
    const touch = event.touches[0]
    if (event.touches.length !== 1 || touch.identifier !== start.id) {
      start = null
      return
    }
    const dx = Math.abs(touch.clientX - start.x)
    const dy = Math.abs(touch.clientY - start.y)
    // Once the user starts scrolling, don't turn that gesture into a song change.
    if (dy > 10 && dy > dx) start = null
  }

  function onTouchEnd(event: TouchEvent) {
    const origin = start
    start = null
    if (!origin || !enabled() || event.touches.length !== 0) return
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === origin.id)
    if (!touch) return
    const dx = touch.clientX - origin.x
    const dy = touch.clientY - origin.y
    if (Math.abs(dx) < minimumDistance || Math.abs(dx) < Math.abs(dy) * 1.5) return
    // Suppress the click a browser may synthesize at the end of a swipe.
    if (event.cancelable) event.preventDefault()
    if (dx > 0) options.next()
    else options.previous()
  }

  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel }
}
