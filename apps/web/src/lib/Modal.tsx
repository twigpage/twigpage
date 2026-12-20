import {
  type DrawerProps,
  type DrawerRootProps,
  Drawer as LibraryDrawer,
  Modal as LibraryModal,
  type ModalProps,
  type ModalRootProps,
} from '@mantine/core'
import { useTopmost } from './topmost.ts'

/** The library's dialog, but Escape only closes the one on top. Use this one everywhere. */
export function Modal(props: ModalProps) {
  const top = useTopmost(props.opened)
  return <LibraryModal closeOnEscape={top} {...props} />
}

function Root(props: ModalRootProps) {
  const top = useTopmost(props.opened)
  return <LibraryModal.Root closeOnEscape={top} {...props} />
}
Modal.Root = Root
Modal.Overlay = LibraryModal.Overlay
Modal.Content = LibraryModal.Content
Modal.Body = LibraryModal.Body

export function Drawer(props: DrawerProps) {
  const top = useTopmost(props.opened)
  return <LibraryDrawer closeOnEscape={top} {...props} />
}

function DrawerRoot(props: DrawerRootProps) {
  const top = useTopmost(props.opened)
  return <LibraryDrawer.Root closeOnEscape={top} {...props} />
}
Drawer.Root = DrawerRoot
Drawer.Overlay = LibraryDrawer.Overlay
Drawer.Content = LibraryDrawer.Content
Drawer.Body = LibraryDrawer.Body
