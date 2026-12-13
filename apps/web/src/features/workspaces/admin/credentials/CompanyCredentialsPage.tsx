import { useListState } from '../../../../components/ui/ListNavigation';
import { PaginatedRecords } from '../../../../components/ui/PaginatedTable';
import { notify, reportError } from '../../../../components/ui/feedback';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { BadgeCheck, RefreshCw, Search } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BrowserProvider } from 'ethers';

import {
  getCompanyCredential,
  getCompanyCredentials,
  getMyCompanyCredential,
  type ChainCredential,
} from '../../../blockchain/blockchain.api';
import { invalidateReadCache } from '../../shared/read-cache';
import { sendPreparedTransaction } from '../../../blockchain/blockchain.api';
import { beginWorkflowProgress } from '../../../blockchain/transaction-progress';
import { prepareAdministratorCredentialOnChain } from '../../../auth/auth.api';
import { authRequestScope } from '../../../auth/auth-request-scope';
import { reconcileRecord } from '../../../blockchain/reconcile-record';
import { credentialStatusBadge } from '../../shared/credential-status';
import {
  Badge,
  Btn,
  Card,
  EmptyState,
  SectionTitle,
  StatusTabs,
  Table,
  TD,
  TR,
} from '../../shared/ui';
import { CredDetail } from './CredentialDetail';
import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { Alert, LoadFailed } from '../../shared/ui';

export function CompanyCredentials() {
  const [credentials, setCredentials] = useState<ChainCredential[]>([]);
  const [roleFilter, setRoleFilter] = useListState('CompanyCredentialsPage.roleFilter', 'all');
  const [accessFilter, setAccessFilter] = useListState(
    'CompanyCredentialsPage.accessFilter',
    'all',
  );
  const [search, setSearch] = useListState('CompanyCredentialsPage.search', '');
  const [params, setParams] = useSearchParams();
  const selectedId = params.get('credentialId');
  const selected = selectedId
    ? credentials.find((record) => record.credentialId.toLowerCase() === selectedId.toLowerCase())
    : undefined;
  const selectCredential = (credentialId?: string) => {
    const next = new URLSearchParams(params);
    if (credentialId) next.set('credentialId', credentialId);
    else next.delete('credentialId');
    setParams(next);
  };
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [reading, setReading] = useState(false);
  // Single-record reads that a list answer may still trail.
  const singles = useRef(new Map<string, ChainCredential>());
  const [connectingAdmin, setConnectingAdmin] = useState(false);
  // The wallet session with a linked Admin credential; the registry list does not carry it.
  const [connectedScope, setConnectedScope] = useState<string>();
  const loaded = useRef(false);
  const reads = useRef(0);
  const load = useCallback(async () => {
    const version = ++reads.current,
      ownerScope = authRequestScope();
    const current = () => version === reads.current && ownerScope === authRequestScope();
    setLoading(true);
    setError('');
    try {
      const records = (await getCompanyCredentials()).credentials;
      if (current()) setCredentials(records.map((record) => newest(record, singles.current)));
    } catch (cause) {
      if (current()) setError(reportError(cause, 'Credential registry read failed.'));
    } finally {
      loaded.current = true;
      if (version === reads.current) setLoading(false);
    }
  }, []);
  const readAdminCredential = useCallback(async () => {
    const ownerScope = authRequestScope();
    try {
      await getMyCompanyCredential();
    } catch {
      // Not linked or unreadable: the connect button stays, and connecting again is safe.
      return false;
    }
    if (ownerScope === authRequestScope()) setConnectedScope(ownerScope);
    return true;
  }, []);
  useEffect(() => {
    void load();
    void readAdminCredential();
  }, [load, readAdminCredential]);
  const connectAdministratorCredential = async () => {
    if (!window.ethereum) {
      setError('MetaMask is required.');
      return;
    }
    setConnectingAdmin(true);
    setError('');
    let progress: ReturnType<typeof beginWorkflowProgress> | undefined;
    const ownerScope = authRequestScope();
    try {
      let prepared = await prepareAdministratorCredentialOnChain();
      if (prepared.credentialRegistrationTransaction)
        progress = beginWorkflowProgress(['Register credential', 'Connect credential']);
      const signer = await new BrowserProvider(window.ethereum).getSigner();
      if (prepared.credentialRegistrationTransaction) {
        const transaction = await sendPreparedTransaction(
          signer,
          prepared.credentialRegistrationTransaction,
        );
        await transaction.wait();
        progress?.advance();
        prepared = await prepareAdministratorCredentialOnChain();
      }
      if (prepared.credentialReferenceTransaction) {
        const transaction = await sendPreparedTransaction(
          signer,
          prepared.credentialReferenceTransaction,
        );
        await transaction.wait();
      }
      if (ownerScope !== authRequestScope()) return;
      invalidateReadCache('blockchain');
      // A node behind the receipt still answers "not linked", so read until it shows the credential.
      const linked = await reconcileRecord(
        'admin-credential',
        async () => {
          if (await readAdminCredential()) return true;
          throw Object.assign(new Error('Not linked yet.'), { status: 409, code: 'STALE' });
        },
        new AbortController().signal,
        { pendingCode: 'STALE', message: 'Not linked yet.', delays: [0, 1500, 3000, 5000] },
      ).catch(() => false);
      if (ownerScope !== authRequestScope()) return;
      notify(
        linked ? 'Admin credential connected.' : 'Transactions confirmed. Refresh to check it.',
        linked ? 'success' : 'info',
      );
      void load();
    } catch (cause) {
      setError(reportError(cause, 'Admin credential connection failed.'));
    } finally {
      progress?.finish();
      setConnectingAdmin(false);
    }
  };
  if (loading && credentials.length === 0 && !loaded.current)
    return <LoadingIndicator page layout="table" label="Loading records…" />;
  if (selected)
    return (
      <CredDetail
        key={selected.credentialId}
        cred={selected}
        onBack={() => selectCredential()}
        refreshing={loading || reading}
        refreshError={error}
        onChanged={async () => {
          setReading(true);
          setError('');
          try {
            // A list answer saved before this change must not be served again.
            invalidateReadCache('blockchain');
            const { credential } = await getCompanyCredential(selected.credentialId);
            singles.current.set(credential.credentialId, credential);
            setCredentials((records) =>
              records.map((entry) =>
                entry.credentialId === credential.credentialId ? credential : entry,
              ),
            );
            return credential;
          } finally {
            setReading(false);
          }
        }}
      />
    );
  if (selectedId)
    return (
      <div className="admin-company-detail">
        <BackNavigation onClick={() => selectCredential()}>Back to companies</BackNavigation>
        {error ? (
          <Alert type="error" message={error} />
        ) : (
          <EmptyState
            icon={<BadgeCheck size={40} />}
            title="Company record unavailable"
            sub="No accessible company credential matches this link. Return to Manage companies or refresh the records."
          />
        )}
        <div className="action-row">
          <Btn variant="outline" onClick={() => void load()}>
            Refresh records
          </Btn>
        </div>
      </div>
    );
  const roles = ['Supplier', 'Manufacturer', 'Distributor', 'Retailer'];
  const filtered = credentials.filter(
    (record) =>
      (roleFilter === 'all' || displayRole(record.role) === roleFilter) &&
      (accessFilter === 'all' || record.stakeholderStatus === accessFilter) &&
      [record.companyName, record.companyRegistrationNumber, record.subject].some((value) =>
        value?.toLowerCase().includes(search.trim().toLowerCase()),
      ),
  );
  const administratorConnected =
    connectedScope === authRequestScope() ||
    credentials.some((item) => item.role === 'SYSTEM_ADMIN');
  return (
    <div className="admin-company-list">
      <SectionTitle
        title="Manage companies"
        sub={loading ? 'Loading companies…' : `${credentials.length} company records`}
        action={
          <div className="action-row">
            {!administratorConnected && (
              <Btn
                size="xs"
                variant="outline"
                disabled={connectingAdmin}
                onClick={() => void connectAdministratorCredential()}
              >
                {connectingAdmin ? 'Connecting Admin credential…' : 'Connect Admin credential'}
              </Btn>
            )}
            <Btn
              size="sm"
              variant="outline"
              icon={<RefreshCw size={15} />}
              disabled={loading || connectingAdmin}
              onClick={() => {
                void load();
                void readAdminCredential();
              }}
            >
              {loading ? 'Refreshing…' : 'Refresh companies'}
            </Btn>
          </div>
        }
      />
      <div className="admin-company-filters">
        <p className="admin-company-note">
          Credential records:{' '}
          {['active', 'suspended', 'revoked', 'expired']
            .map(
              (status) =>
                `${credentials.filter((record) => record.status === status).length} ${status}`,
            )
            .join(' · ')}
        </p>
        <StatusTabs
          label="Filter companies by role"
          value={roleFilter}
          onChange={setRoleFilter}
          tabs={['all', ...roles].map((name) => ({
            value: name,
            label: name === 'all' ? 'All companies' : name,
            count: loading
              ? undefined
              : name === 'all'
                ? credentials.length
                : credentials.filter((record) => displayRole(record.role) === name).length,
          }))}
        />
        <div className="admin-company-search-row">
          <label className="admin-company-search">
            <Search size={17} aria-hidden="true" />
            <span className="sr-only">Search companies</span>
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search company, registration or wallet"
            />
          </label>
          <label className="admin-company-access-filter">
            Company access
            <select value={accessFilter} onChange={(event) => setAccessFilter(event.target.value)}>
              <option value="all">All statuses</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="revoked">Revoked</option>
              <option value="unknown">Unknown</option>
            </select>
          </label>
        </div>
        <p className="admin-company-note" role="status">
          Showing {filtered.length} of {credentials.length} company records
        </p>
      </div>
      {error && <LoadFailed message={error} onRetry={() => void load()} />}
      <Card padding="0">
        {(!error || credentials.length > 0) && (
          <PaginatedRecords records={filtered} resetKey={[search, roleFilter, accessFilter]}>
            {(page) => (
              <>
                {' '}
                {!loading && filtered.length === 0 ? (
                  <EmptyState
                    icon={<BadgeCheck size={44} />}
                    title={credentials.length ? 'No matching companies' : 'No issued credentials'}
                    sub={
                      credentials.length
                        ? 'Change the role, access status or search to find a company.'
                        : 'Approve a company application and register its credential first.'
                    }
                  />
                ) : (
                  <Table
                    paginate={false}
                    headers={[
                      'Company',
                      'Registration',
                      'Role',
                      'Credential ID',
                      'Issued',
                      'Expiry',
                      'Credential status',
                      'Company access',
                      '',
                    ]}
                  >
                    {page.map((credential) => (
                      <TR
                        key={credential.credentialId}
                        onClick={() => selectCredential(credential.credentialId)}
                      >
                        <TD bold>{credential.companyName || 'Company name unavailable'}</TD>
                        <TD mono muted>
                          {credential.companyRegistrationNumber}
                        </TD>
                        <TD>{displayRole(credential.role)}</TD>
                        <TD mono muted>
                          {short(credential.credentialId)}
                        </TD>
                        <TD muted>{date(credential.issuedAt)}</TD>
                        <TD muted>{date(credential.expiresAt)}</TD>
                        <TD>
                          <Badge {...credentialStatusBadge(credential.status)} />
                        </TD>
                        <TD>
                          <Badge {...credentialStatusBadge(credential.stakeholderStatus)} />
                        </TD>
                        <TD>
                          <Btn
                            size="xs"
                            variant="outline"
                            onClick={(event) => {
                              event.stopPropagation();
                              selectCredential(credential.credentialId);
                            }}
                          >
                            Manage
                          </Btn>
                        </TD>
                      </TR>
                    ))}
                  </Table>
                )}
              </>
            )}
          </PaginatedRecords>
        )}
      </Card>
    </div>
  );
}

/** Keeps a single read over a list row whose on-chain update times are older. */
function newest(listed: ChainCredential, singles: Map<string, ChainCredential>) {
  const single = singles.get(listed.credentialId);
  return single &&
    single.updatedAt >= listed.updatedAt &&
    single.stakeholderUpdatedAt >= listed.stakeholderUpdatedAt &&
    (single.updatedAt > listed.updatedAt ||
      single.stakeholderUpdatedAt > listed.stakeholderUpdatedAt)
    ? single
    : listed;
}
function date(timestamp: number) {
  return new Date(timestamp * 1_000).toLocaleDateString();
}
function short(value: string) {
  return `${value.slice(0, 10)}...${value.slice(-6)}`;
}
function displayRole(role: string) {
  return role
    .toLowerCase()
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}
