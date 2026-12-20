import { createExtension } from '@blocknote/core'
import { Plugin } from 'prosemirror-state'
import { tellLostPictures } from './lostPictures.ts'
import { cleanedTransfer } from './transfer.ts'

/**
 * What is dragged here from another program is cleaned like a paste. Without this, a picture dragged from a website
 * would stay a picture on that website.
 */
export const dropExtension = createExtension({
  key: 'twigpageCleanDrop',
  // Takes what it finds first.
  runsBefore: ['dropFile'],
  prosemirrorPlugins: [
    new Plugin({
      props: {
        handleDOMEvents: {
          drop(view, event) {
            // Our own blocks being moved.
            if (!view.editable || view.dragging || !event.dataTransfer) return false
            const cleaned = cleanedTransfer(event.dataTransfer, window.location.origin)
            if (!cleaned) return false
            event.preventDefault()
            if (cleaned.lostPictures) tellLostPictures()
            const { clientX, clientY, target } = event
            target?.dispatchEvent(
              new DragEvent('drop', { dataTransfer: cleaned.data, clientX, clientY, bubbles: true, cancelable: true }),
            )
            return true
          },
        },
      },
    }),
  ],
})
