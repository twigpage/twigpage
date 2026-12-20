import { createExtension } from '@blocknote/core'

/**
 * React stores the selection before every change it makes anywhere in the app. If the focused element says
 * `contentEditable === 'true'`, it does so by walking through all nodes inside, 70,000 on a page with 3,000 blocks,
 * several times per key. ProseMirror takes care of the editor's selection itself, so the editor's root answers
 * "inherit" to this one property. The attribute, and with it everything the browser does, stays as it is.
 */
export const quietRootExtension = createExtension({
  key: 'twigpageQuietRoot',
  mount({ dom }) {
    const native = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'contentEditable')
    if (!native?.get || !native.set) return
    const { get, set } = native
    Object.defineProperty(dom, 'contentEditable', {
      configurable: true,
      get: () => {
        const value: unknown = get.call(dom)
        return value === 'true' ? 'inherit' : value
      },
      set: (value: string) => set.call(dom, value),
    })
    return () => Reflect.deleteProperty(dom, 'contentEditable')
  },
})
