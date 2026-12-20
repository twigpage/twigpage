/**
 * How far outside the window a block counts as near. The browser applies this only where the window itself scrolls.
 * Inside the app, which scrolls an element of its own, a block is near when it appears.
 */
const MARGIN = '1500px 0px'

type Listener = (near: boolean) => void

const listeners = new WeakMap<Element, Listener>()
let observer: IntersectionObserver | undefined

/**
 * Tells when an element comes near the window and when it is far away again. Pages with hundreds of heavy blocks
 * (highlighted code, diagrams) prepare only those the person can soon see. Returns a function that stops it.
 */
export function watchNearView(element: Element, listener: Listener): () => void {
  // Without the browser API (tests, very old browsers) everything counts as visible.
  if (typeof IntersectionObserver === 'undefined') {
    listener(true)
    return () => {}
  }
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting)
    },
    { rootMargin: MARGIN },
  )
  listeners.set(element, listener)
  observer.observe(element)
  return () => {
    observer?.unobserve(element)
    listeners.delete(element)
  }
}
