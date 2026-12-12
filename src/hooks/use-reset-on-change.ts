import { useState } from 'react'

interface Options<T> {
  /**
   * The value `dep` is treated as having changed FROM on the first render.
   * Omit it and the first render never fires. Pass it to also fire on mount
   * when `dep` already differs, e.g. `{ initial: false }` for an "on dialog
   * open" reset that must also run when the dialog mounts already visible.
   */
  initial: T
}

/**
 * Runs `onChange` during render whenever `dep` changes identity.
 *
 * This is React's documented "adjusting state when a prop changes" pattern.
 * Setting state during render makes React re-run the component immediately,
 * before anything is committed to the DOM, so the stale value is never
 * painted. Doing the same work in an effect renders the stale value first and
 * then re-renders — an extra commit plus a visible flicker on dialog opens.
 *
 * `onChange` runs during render and must therefore only call state setters —
 * no store writes, no fetches, no DOM access.
 */
export function useResetOnChange<T>(
  dep: T,
  onChange: (dep: T, prev: T) => void,
  options?: Options<T>
): void {
  const [prev, setPrev] = useState<{ value: T }>(() => ({
    value: options ? options.initial : dep,
  }))
  if (!Object.is(prev.value, dep)) {
    setPrev({ value: dep })
    onChange(dep, prev.value)
  }
}
