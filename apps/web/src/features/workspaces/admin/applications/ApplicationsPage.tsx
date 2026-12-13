import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { useListState, useRecordId } from '../../../../components/ui/ListNavigation';
import { PaginatedRecords } from '../../../../components/ui/PaginatedTable';
import { ListPageHeader, ListToolbar, ListResultCount } from '../../shared/ui/ListPage';
import { ReadModelStatus } from '../../../orders/ReadModelStatus';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { ClipboardList } from 'lucide-react';
import { credentialStatusBadge } from '../../shared/credential-status';
import { invalidateReadCache } from '../../shared/read-cache';
import {
  Alert,
  Badge,
  Btn,
  Card,
  EmptyState,
  LoadFailed,
  StatusTabs,
  Table,
  TD,
  TR,
} from '../../shared/ui';
import { AppDetail } from './ApplicationDetail';
import type { ApplicationStatus, ChainApplication } from './types';
import { useChainApplications } from './useChainApplications';
import { CompanyAvatar } from '../../../orders/CatalogueMedia';

export function Applications() {
  const { applications, error, loading, reload, decide } = useChainApplications();
  const [selectedId, setSelectedId] = useRecordId('applicationId');
  const selected = applications.find((application) => application.id === selectedId);
  const setSelected = (application: ChainApplication | null) =>
    setSelectedId(application?.id ?? '');
  const [filter, setFilter] = useListState<'all' | ApplicationStatus>(
    'ApplicationsPage.filter',
    'all',
  );
  if (selectedId && !selected)
    return (
      <section>
        <BackNavigation onClick={() => setSelected(null)}>Back to applications</BackNavigation>
        <h2>Application details</h2>
        {loading ? (
          <LoadingIndicator embedded layout="detail" label="Loading application" />
        ) : (
          <Alert
            type="warning"
            message={error || 'This application was not found or is not available.'}
          />
        )}
      </section>
    );
  if (selected)
    return (
      <AppDetail
        key={selected.id}
        app={selected}
        onBack={() => setSelected(null)}
        onChanged={(status) => {
          if (status) decide(selected, status);
          else {
            invalidateReadCache('blockchain');
            void reload();
          }
          setSelected(null);
        }}
      />
    );
  const filtered =
    filter === 'all'
      ? applications
      : applications.filter((application) => application.status === filter);
  const filters = [
    'all',
    'pending',
    'additional evidence required',
    'approved',
    'rejected',
    'withdrawn',
  ] as const;
  return (
    <div className="grid min-w-0 gap-[16px]">
      <ListPageHeader
        title="Applications"
        icon={<ClipboardList size={30} />}
        status={<ReadModelStatus refreshing={loading} failed={!!error} />}
        refreshDisabled={loading}
        refreshLabel="Refresh applications"
        onRefresh={() => void reload()}
      />
      <ListToolbar
        label="Application filters"
        clear={filter !== 'all'}
        onClear={() => setFilter('all')}
        filters={
          <StatusTabs
            label="Application status"
            value={filter}
            onChange={setFilter}
            tabs={filters.map((value) => ({
              value,
              label:
                value === 'all'
                  ? 'All'
                  : value === 'additional evidence required'
                    ? 'Needs evidence'
                    : value.charAt(0).toUpperCase() + value.slice(1),
              count:
                loading || error
                  ? undefined
                  : value === 'all'
                    ? applications.length
                    : applications.filter((application) => application.status === value).length,
            }))}
          />
        }
      />
      {!error && (
        <ListResultCount
          count={loading ? undefined : filtered.length}
          singular="application"
          plural="applications"
        />
      )}
      {error && (
        <LoadFailed message={`Applications unavailable: ${error}`} onRetry={() => void reload()} />
      )}
      {loading && !applications.length ? (
        <LoadingIndicator page layout="table" label="Loading applications…" />
      ) : error && !applications.length ? null : (
        <Card padding="0">
          <PaginatedRecords records={filtered} resetKey={filter}>
            {(page) => (
              <>
                {' '}
                {filtered.length === 0 ? (
                  <EmptyState
                    icon={<ClipboardList size={44} />}
                    title="No applications found"
                    sub={
                      filter === 'all'
                        ? 'New company registrations will appear here.'
                        : 'Choose another status to see other applications.'
                    }
                  />
                ) : (
                  <Table
                    paginate={false}
                    headers={[
                      'Company',
                      'Applicant wallet',
                      'Requested role',
                      'Submitted',
                      'Status',
                      'Action',
                    ]}
                  >
                    {page.map((application) => (
                      <TR key={application.id} onClick={() => setSelected(application)}>
                        <TD bold>
                          <span className="workspace-company-cell">
                            <CompanyAvatar
                              name={application.companyName || 'Company'}
                              logoPath={application.pendingLogoPath}
                              size="sm"
                            />
                            {application.companyName || 'Company name unavailable'}
                          </span>
                        </TD>
                        <TD mono>{short(application.applicant)}</TD>
                        <TD>{application.requestedRole}</TD>
                        <TD muted>{new Date(application.submittedAt * 1000).toLocaleString()}</TD>
                        <TD>
                          <Badge {...credentialStatusBadge(application.status)} />
                        </TD>
                        <TD>
                          <Btn variant="outline" size="sm" onClick={() => setSelected(application)}>
                            Review application
                          </Btn>
                        </TD>
                      </TR>
                    ))}
                  </Table>
                )}
              </>
            )}
          </PaginatedRecords>
        </Card>
      )}
    </div>
  );
}
function short(value: string) {
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}
