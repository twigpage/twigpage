import { Skeleton, Stack } from '@mantine/core'

/** Placeholder with the shape of a page, so the layout does not jump when the content arrives. */
export function PageSkeleton({ withTopBar = true }: { withTopBar?: boolean }) {
  return (
    <div aria-busy="true">
      {withTopBar && (
        <div className="tp-topbar">
          <Skeleton h={14} w={200} radius="sm" />
        </div>
      )}
      <div className="tp-page-content">
        <Stack gap="md" pt={72}>
          <Skeleton h={44} w={44} radius="md" />
          <Skeleton h={34} w="60%" radius="sm" />
          <Skeleton h={12} w={220} radius="sm" mb="lg" />
          <Skeleton h={14} radius="sm" />
          <Skeleton h={14} w="92%" radius="sm" />
          <Skeleton h={14} w="85%" radius="sm" />
          <Skeleton h={14} w="40%" radius="sm" />
        </Stack>
      </div>
    </div>
  )
}
