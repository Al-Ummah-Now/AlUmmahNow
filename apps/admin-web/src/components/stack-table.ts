/**
 * Data tables that stack on a phone (globals.css `.stack-table`). Below md each row becomes a block
 * and each cell a line led by its column's name (the cell's `data-label`), so a phone never shows a
 * box of cut-off columns. From md it is the normal table. The roles keep the table's semantics while
 * the elements are laid out as blocks (WebKit drops them otherwise).
 *
 * Usage: `<table {...stackTable.table} className={`${stackTable.className} …`}>`, `rowgroup` on
 * thead/tbody, `row` on tr, `columnheader` / `rowheader` / `cell` on the cells, and
 * `data-label={column name}` on every body cell but the row's own heading.
 */
export const stackTable = {
  className: 'stack-table',
  table: { role: 'table' },
  rowgroup: { role: 'rowgroup' },
  row: { role: 'row' },
  columnheader: { role: 'columnheader' },
  rowheader: { role: 'rowheader' },
  cell: (label: string) => ({ role: 'cell', 'data-label': label }),
} as const;
