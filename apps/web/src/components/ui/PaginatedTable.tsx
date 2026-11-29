import { useListState } from './ListNavigation';
import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  useId,
  type ReactElement,
  type ReactNode,
} from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import './pagination.css';

type ElementWithChildren = ReactElement<{ children?: ReactNode }>;

function flattenRows(children: ReactNode): ReactNode[] {
  return Children.toArray(children).flatMap((child) =>
    isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment
      ? flattenRows(child.props.children)
      : [child],
  );
}

/** Page state for any list. `keys` identify the current rows, in order. */
export interface PaginationState {
  page: number;
  pageSize: number;
  total: number;
  setPage: (page: number) => void;
  setPageSize: (size: number) => void;
}

export function usePagination(
  keys: readonly unknown[],
  resetKey?: unknown,
  scopeKey: unknown = 'default',
  stateKey?: string,
) {
  const signature = JSON.stringify(resetKey);
  const scope = JSON.stringify(scopeKey);
  const [selections, setSelections] = useListState<
    Record<string, { signature: string | undefined; page: number; pageSize: number }>
  >(stateKey, {});
  const selection = selections[scope] ?? { signature, page: 1, pageSize: 10 };
  const pageSize = selection.pageSize;
  const total = keys.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page =
    selection.signature === signature ? Math.max(1, Math.min(selection.page, totalPages)) : 1;
  if (selection.signature !== signature || selection.page !== page) {
    setSelections((current) => ({ ...current, [scope]: { signature, page, pageSize } }));
  }
  const start = (page - 1) * pageSize;
  return {
    page,
    pageSize,
    start,
    end: start + pageSize,
    total,
    totalPages,
    setPage: (next: number) =>
      setSelections((current) => ({
        ...current,
        [scope]: { signature, page: Math.max(1, Math.min(next, totalPages)), pageSize },
      })),
    setPageSize: (size: number) =>
      setSelections((current) => ({ ...current, [scope]: { signature, page: 1, pageSize: size } })),
  };
}

/** The shared "Records per page · 1–10 of 42 · Page 1 of 5" footer. */
export function PaginationBar({
  pagination,
  label = 'Table pages',
  disabled = false,
}: {
  pagination: PaginationState;
  label?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const { pageSize, total, setPage, setPageSize } = pagination;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.max(1, Math.min(pagination.page, totalPages));
  const start = (page - 1) * pageSize;
  return (
    <div className="table-pagination" aria-label="Table pagination">
      <label htmlFor={id}>
        Records per page
        <select
          id={id}
          value={pageSize}
          disabled={disabled}
          onChange={(event) => setPageSize(Number(event.target.value))}
        >
          {[10, 25, 50].map((size) => (
            <option key={size} value={size}>
              {size}
            </option>
          ))}
        </select>
      </label>
      <span role="status" aria-live="polite">
        {total === 0 ? 0 : start + 1}–{Math.min(start + pageSize, total)} of {total}
      </span>
      <nav aria-label={label}>
        <button
          type="button"
          aria-label="Previous page"
          disabled={disabled || page <= 1}
          onClick={() => setPage(page - 1)}
        >
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
        <span>
          Page {page} of {totalPages}
        </span>
        <button
          type="button"
          aria-label="Next page"
          disabled={disabled || page >= totalPages}
          onClick={() => setPage(page + 1)}
        >
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      </nav>
    </div>
  );
}

/** Pages already-loaded records; never use this for a partial server response. */
export function PaginatedRecords<T>({
  records,
  resetKey,
  scopeKey,
  label,
  children,
}: {
  records: readonly T[];
  resetKey?: unknown;
  scopeKey?: unknown;
  label?: string;
  children: (page: readonly T[]) => ReactNode;
}) {
  const pagination = usePagination(records, resetKey, scopeKey, label ?? 'record-pagination');
  return (
    <>
      {children(records.slice(pagination.start, pagination.end))}
      <PaginationBar pagination={pagination} label={label} />
    </>
  );
}

/** Paginates the direct tbody rows while preserving each table's cells and handlers. */
export function PaginatedTable({
  children,
  paginate = true,
  resetKey,
}: {
  children: ElementWithChildren;
  paginate?: boolean;
  resetKey?: unknown;
}) {
  const sections = Children.toArray(children.props.children);
  const body = sections.find(
    (section): section is ElementWithChildren =>
      isValidElement(section) && section.type === 'tbody',
  );
  const rows = flattenRows(body?.props.children);
  const pagination = usePagination(
    rows.map((row) => (isValidElement(row) ? row.key : null)),
    resetKey,
    undefined,
    paginate ? 'table-pagination' : undefined,
  );
  const table = cloneElement(
    children,
    undefined,
    sections.map((section) =>
      section === body
        ? cloneElement(
            body,
            undefined,
            paginate ? rows.slice(pagination.start, pagination.end) : rows,
          )
        : section,
    ),
  );

  return (
    <div className="paginated-table">
      <div
        className="paginated-table__scroll"
        tabIndex={0}
        role="region"
        aria-label="Scrollable table"
      >
        {table}
      </div>
      {paginate && <PaginationBar pagination={pagination} />}
    </div>
  );
}
