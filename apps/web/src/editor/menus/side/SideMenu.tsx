import { SideMenu, SideMenuController, type SideMenuProps } from '@blocknote/react'
import { TwigpageDragHandleMenu } from './DragHandleItems.tsx'

function TwigpageSideMenu(props: SideMenuProps) {
  return <SideMenu {...props} dragHandleMenu={TwigpageDragHandleMenu} />
}

export function TwigpageSideMenuController() {
  return <SideMenuController sideMenu={TwigpageSideMenu} />
}
