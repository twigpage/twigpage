/**
 * Tells the editor about a caret that the person has just moved.
 *
 * The browser moves the caret at once, but reports it (`selectionchange`) a moment later. If the editor is changed in
 * between, for example because a letter of somebody else arrives, it puts the caret back to the last place it knew, and
 * the next words land there. So everything that changes the editor without a key or a click of the person calls this
 * first. Nothing happens if the editor knows the caret already; the browser's own report then finds nothing new.
 */
export function readOwnCaret(): void {
  document.dispatchEvent(new Event('selectionchange'))
}
