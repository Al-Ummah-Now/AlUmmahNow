/**
 * Column widths for admin tables (owner 2026-12-20: "no horizontal scroll"). The tables are laid out
 * with fixed columns from md (globals.css): short values get a fixed width from here, and the
 * columns without one (titles, names, messages) share what is left. Put the class on the column's
 * <th> (and DataColumn.minWidth for DataTable). Whole class names, so Tailwind finds them.
 */
export const col = {
  /** A checkbox. */
  check: 'md:w-12',
  /** A short date ("Dec 20", "Dec 20, 2025"). */
  date: 'md:w-28',
  /** Two short dates or a date with a word ("Created Dec 20"). */
  dates: 'md:w-40',
  /** A count. */
  num: 'md:w-24',
  /** An amount of money. */
  money: 'md:w-28',
  /** A status badge or a short word. */
  status: 'md:w-32',
  /** A short label (a kind, a language, a role). */
  short: 'md:w-36',
  /** An id, a key or an email (shortened in the cell). */
  id: 'md:w-44',
  /** Row buttons. */
  actions: 'md:w-40',
  /** A wide second text column (a channel, an owner). */
  medium: 'md:w-56',
} as const;

export type ColumnWidth = keyof typeof col;
