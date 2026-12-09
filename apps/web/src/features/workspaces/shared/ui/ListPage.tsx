import { createContext, useContext, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { WorkspacePageHeading } from '../WorkspacePageHeading';
import { Btn } from './Button';
import { useListNavigation } from '../../../../components/ui/ListNavigation';

/** Shared list chrome, using the shipment list's existing theme and responsive rules. */
export function ListPageHeader({
  title,
  subtitle,
  icon,
  status,
  onRefresh,
  refreshDisabled,
  refreshLabel = 'Refresh',
  actions,
  beforeTabs = true,
}: {
  title: string;
  subtitle?: string;
  icon: ReactNode;
  status?: ReactNode;
  onRefresh?: () => void;
  refreshDisabled?: boolean;
  refreshLabel?: string;
  actions?: ReactNode;
  beforeTabs?: boolean;
}) {
  const navigation = useListNavigation();
  if (navigation?.detail) return null;
  const heading = (
    <header className="shipment-list-heading">
      <div className="shipment-list-heading__identity">
        <span className="shipment-list-heading__icon" aria-hidden="true">
          {icon}
        </span>
        <div>
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
      </div>
      {(status || actions || onRefresh) && (
        <div className="shipment-heading-controls">
          <span className="shipment-heading-status">{status}</span>
          {actions}
          {onRefresh && (
            <Btn
              variant="outline"
              size="sm"
              icon={<RefreshCw size={16} />}
              disabled={refreshDisabled}
              onClick={onRefresh}
            >
              {refreshLabel}
            </Btn>
          )}
        </div>
      )}
    </header>
  );
  return beforeTabs ? <WorkspacePageHeading>{heading}</WorkspacePageHeading> : heading;
}

/** A page can inject a control into the status row of every ListToolbar rendered below it. */
export const ListToolbarExtraContext = createContext<ReactNode>(null);
/** The page owns the search and status filter, so they stay the same across Evidence exchange filters. `parentToolbar` means the page also draws the toolbar and the list below drops its own. */
export const SiblingListContext = createContext<{
  search: string;
  status: 'all' | 'action' | 'open' | 'closed';
  setSearch?: (value: string) => void;
  setStatus?: (value: 'all' | 'action' | 'open' | 'closed') => void;
  parentToolbar?: boolean;
} | null>(null);

export function ListToolbar({
  label,
  search,
  sort,
  filters,
  extra,
  clear,
  onClear,
  children,
}: {
  label: string;
  search?: ReactNode;
  sort?: ReactNode;
  filters?: ReactNode;
  extra?: ReactNode;
  clear?: boolean;
  onClear?: () => void;
  children?: ReactNode;
}) {
  const injected = useContext(ListToolbarExtraContext);
  return (
    <div className="shipment-filters workspace-list-toolbar" role="group" aria-label={label}>
      {(search || sort) && (
        <div className={`shipment-filter-toolbar${sort ? '' : ' is-search-only'}`}>
          {search}
          {sort}
        </div>
      )}
      {(filters || extra || injected || (onClear && clear)) && (
        <div className="shipment-filter-status-row">
          {filters}
          {extra}
          {injected}
          {onClear && (
            <div className="shipment-filter-clear">
              {clear && (
                <Btn variant="ghost" size="sm" onClick={onClear}>
                  Clear filters
                </Btn>
              )}
            </div>
          )}
        </div>
      )}
      {children}
    </div>
  );
}

export function ListResultCount({
  count,
  singular = 'result',
  plural = 'results',
}: {
  count?: number;
  singular?: string;
  plural?: string;
}) {
  return (
    <div className="shipment-results-heading">
      <strong aria-live="polite">
        {count === undefined ? (
          <span className="page-skeleton__line shipment-results-loading" aria-hidden="true" />
        ) : (
          <>
            {count} {count === 1 ? singular : plural}
          </>
        )}
      </strong>
    </div>
  );
}

/** Reserves the list toolbar/count space without announcing invented counts. */
export function ListToolbarLoading({ sort = true }: { sort?: boolean }) {
  return (
    <>
      <div className="shipment-filters shipment-filters--loading" aria-hidden="true">
        <div className={`shipment-filter-toolbar${sort ? '' : ' is-search-only'}`}>
          <span className="page-skeleton__line" />
          {sort && <span className="page-skeleton__line" />}
        </div>
        <div className="shipment-filter-status-row">
          <span className="page-skeleton__line" />
        </div>
      </div>
      <ListResultCount />
    </>
  );
}
