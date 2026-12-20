import { Table, type TableProps } from '@mantine/core'
import type { ReactNode } from 'react'

/**
 * Table of the lists in settings and administration. Where there is little room (phones, narrow windows) every row
 * becomes a small block: the first cell on a line of its own, the others below it, the last one at the end. So nobody
 * has to push a table sideways to find out that there are buttons. A cell that needs its column title to be
 * understood has it in `data-label`.
 */
export function ListTable({
  head,
  widths,
  beside,
  children,
  ...props
}: Omit<TableProps, 'children'> & {
  /** Titles of the columns; `null` for the one with the buttons. */
  head?: (string | null)[]
  /** Widths of the columns, where the browser's own choice would break short words. */
  widths?: string[]
  /** In a block, the last cell stays beside the first one, above the others. For one or two small buttons. */
  beside?: boolean
  children: ReactNode
}) {
  return (
    <div className="tp-list-frame">
      <Table
        verticalSpacing="sm"
        highlightOnHover
        className="tp-list-table"
        data-beside={beside || undefined}
        {...props}
      >
        {widths && (
          <colgroup>
            {widths.map((width, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
              <col key={index} style={{ width }} />
            ))}
          </colgroup>
        )}
        {head && (
          <Table.Thead>
            <Table.Tr>
              {head.map((title) => (
                <Table.Th key={title}>{title}</Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
        )}
        <Table.Tbody>{children}</Table.Tbody>
      </Table>
    </div>
  )
}
