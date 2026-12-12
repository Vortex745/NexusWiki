import { useCallback, useMemo, useState, useSyncExternalStore } from "react"

import { REVEAL_TOKEN_MS, revealTo, tokenBoundaries } from "@core/stream_reveal"

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

export interface StreamRevealController {
  sync(text: string, boundaries: number[], complete: boolean): number
  getSnapshot(): number
  subscribeActive(listener: () => void): () => void
}

export function createStreamRevealController(
  initialText: string,
  fromZero: boolean,
  complete: boolean,
): StreamRevealController {
  let targetLength = initialText.length
  let boundaries: number[] = []
  let shown = fromZero && !complete ? 0 : initialText.length
  let dueMs = 0
  let lastTickMs = 0
  let frameId: number | null = null
  let loopGeneration = 0
  const listeners = new Set<() => void>()

  const stopFrame = () => {
    if (frameId !== null) {
      cancelAnimationFrame(frameId)
      frameId = null
      loopGeneration += 1
    }
  }

  const emit = () => {
    for (const listener of listeners) listener()
  }

  const tick = (now: number) => {
    frameId = null
    const elapsed = lastTickMs ? now - lastTickMs : 0
    lastTickMs = now
    dueMs += elapsed
    const due = Math.floor(dueMs / REVEAL_TOKEN_MS)
    if (due <= 0) {
      if (listeners.size > 0 && shown < targetLength) {
        frameId = requestAnimationFrame(tick)
      } else {
        loopGeneration += 1
      }
      return
    }
    dueMs -= due * REVEAL_TOKEN_MS
    const next = revealTo(shown, targetLength, due, boundaries)
    if (next > shown) {
      shown = next
      emit()
    }
    if (listeners.size > 0 && shown < targetLength) {
      frameId = requestAnimationFrame(tick)
    } else {
      loopGeneration += 1
    }
  }

  const startLoop = () => {
    if (frameId !== null || shown >= targetLength) return
    lastTickMs = 0
    frameId = requestAnimationFrame(tick)
  }

  return {
    sync(text: string, nextBoundaries: number[], isComplete: boolean): number {
      targetLength = text.length
      boundaries = nextBoundaries
      if (shown > targetLength) {
        // Regenerate and edit truncate the message: drop the stale tail.
        shown = targetLength
      }
      if (isComplete || prefersReducedMotion()) {
        stopFrame()
        shown = targetLength
        return -1
      }
      return shown < targetLength ? loopGeneration : -1
    },
    getSnapshot() {
      return shown
    },
    subscribeActive(listener: () => void) {
      listeners.add(listener)
      startLoop()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stopFrame()
      }
    },
  }
}

const subscribeIdle = () => () => {}

/**
 * Reveals answer text one streamed token at a time instead of painting every SSE
 * delta the moment it lands.
 */
export function useStreamReveal(
  text: string,
  fromZero = false,
  complete = false,
): string {
  const [controller] = useState(() =>
    createStreamRevealController(text, fromZero, complete),
  )
  const boundaries = useMemo(() => tokenBoundaries(text), [text])
  const activeKey = controller.sync(text, boundaries, complete)

  const subscribe = useCallback(
    (listener: () => void) =>
      activeKey >= 0 ? controller.subscribeActive(listener) : subscribeIdle(),
    [controller, activeKey],
  )
  const shown = useSyncExternalStore(
    subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )

  return complete || shown >= text.length ? text : text.slice(0, shown)
}
