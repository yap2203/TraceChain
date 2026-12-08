import { reportError } from '../../../../components/ui/feedback';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { OPERATIONAL_PERMISSIONS, permissionCompatible } from '@tracechain/shared';
import { authRequestScope, subscribeAuthRequestScope } from '../../../auth/auth-request-scope';
import { updatePermission, type PermissionUpdate } from './permission-update';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  getPersonalPermissions,
  preparePersonalPermission,
  type ChainCredential,
  type PersonalPermissionRecord,
} from '../../../blockchain/blockchain.api';
import { Alert, Badge, Btn, Card, Modal } from '../../shared/ui';
export const permissionLabels: Record<string, string> = Object.fromEntries(
  OPERATIONAL_PERMISSIONS.map((permission) => [permission.name, permission.label]),
);
const settings = ['Inherit', 'Allow', 'Deny'];
export function PersonalPermissions({ company }: { company: ChainCredential }) {
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [permissions, setPermissions] = useState<PersonalPermissionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refreshNeeded, setRefreshNeeded] = useState(false);
  const [progress, setProgress] = useState('');
  const [pending, setPending] = useState<{
    permission: PersonalPermissionRecord;
    setting: number;
  } | null>(null);
  const scope = useSyncExternalStore(subscribeAuthRequestScope, authRequestScope);
  const controller = useRef(new AbortController());
  const tracking = useRef<{
    change: NonNullable<typeof pending>;
    operation: PermissionUpdate;
  } | null>(null);
  const previousScope = useRef(scope);
  const previousAccount = useRef('');
  const lock = useRef(false);
  const requestVersion = useRef(0);
  const normalizedRole = company.role?.toUpperCase().replaceAll(' ', '_');
  const eligible =
    normalizedRole !== 'SYSTEM_ADMIN' &&
    ['active', 'suspended'].includes(company.stakeholderStatus);
  const account = eligible ? company.subject : '';
  const authorizationBlocked =
    company.status !== 'active' ||
    company.stakeholderStatus !== 'active' ||
    (company.expiresAt > 0 && company.expiresAt * 1000 <= Date.now());
  useEffect(() => {
    if (controller.current.signal.aborted) controller.current = new AbortController();
    const version = ++requestVersion.current;
    let current = true;
    if (previousAccount.current !== account || previousScope.current !== scope) {
      controller.current.abort();
      controller.current = new AbortController();
      tracking.current = null;
      lock.current = false;
      setBusy(false);
      previousScope.current = scope;
      setPermissions([]);
      setNotice('');
      setPending(null);
      setRefreshNeeded(false);
      setProgress('');
      previousAccount.current = account;
    }
    setError('');
    setLoading(Boolean(account));
    if (!account) return;
    getPersonalPermissions(account)
      .then((result) => {
        if (current && version === requestVersion.current) {
          setPermissions(result.permissions);
          setRefreshNeeded(Boolean(tracking.current?.operation.transaction));
        }
      })
      .catch(() => {
        if (current && version === requestVersion.current) {
          setRefreshNeeded(true);
          setError(
            'Company permissions could not be loaded. Refresh to retry; check the API and RPC connection if this continues.',
          );
        }
      })
      .finally(() => {
        if (current && version === requestVersion.current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [
    account,
    refreshVersion,
    company.updatedAt,
    company.stakeholderStatus,
    company.status,
    scope,
  ]);
  useEffect(() => () => controller.current.abort(), []);
  const save = async () => {
    if (lock.current || !account || (!pending && !tracking.current)) return;
    if (!tracking.current) tracking.current = { change: pending!, operation: {} };
    const current = tracking.current;
    const version = requestVersion.current;
    const session = authRequestScope();
    const active = () =>
      version === requestVersion.current &&
      session === authRequestScope() &&
      !controller.current.signal.aborted;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await updatePermission({
        operation: current.operation,
        prepare: () =>
          preparePersonalPermission({
            account,
            permission: current.change.permission.id,
            setting: current.change.setting,
          }),
        read: (signal) => getPersonalPermissions(account, signal),
        matches: (result) =>
          result.permissions.some(
            (row) =>
              row.id === current.change.permission.id && row.setting === current.change.setting,
          ),
        signal: controller.current.signal,
        progress: (message) => {
          if (active()) setProgress(message);
        },
      });
      if (!active()) return;
      setPermissions(result.permissions);
      setRefreshNeeded(false);
      setPending(null);
      tracking.current = null;
      setNotice('Company permission updated. Effective access refreshed from the blockchain.');
    } catch (cause) {
      if (!active()) return;
      const submitted = !!current.operation.transaction && !current.operation.failed;
      setRefreshNeeded(submitted);
      if (submitted) setPending(null);
      else tracking.current = null;
      setError(
        submitted
          ? current.operation.confirmed
            ? 'Your action is confirmed on the blockchain. Your records are still updating, so check again in a moment. You do not need to do it again.'
            : 'We are still waiting for the blockchain to confirm your action. Check MetaMask activity, then check again.'
          : reportError(cause, 'Company permission update failed.'),
      );
    } finally {
      if (active()) {
        lock.current = false;
        setBusy(false);
        setProgress('');
      }
    }
  };
  return (
    <Card className="admin-company-permissions">
      <header className="admin-company-section-heading">
        <div>
          <h2>Operational permissions</h2>
          <p>
            Deny blocks this company. Inherit follows the role default. Allow enables a
            role-compatible operation. Company overrides take precedence over role defaults.
          </p>
        </div>
        {account && (
          <Btn
            size="sm"
            variant="outline"
            icon={<RefreshCw size={15} />}
            disabled={busy || loading}
            onClick={() =>
              tracking.current ? void save() : setRefreshVersion((value) => value + 1)
            }
          >
            {loading ? 'Refreshing…' : refreshNeeded ? 'Retry loading' : 'Refresh permissions'}
          </Btn>
        )}
      </header>
      {!eligible && (
        <p className="admin-company-note">
          Individual overrides apply to active or suspended company wallets. Admin authority and
          revoked records cannot be changed here.
        </p>
      )}
      {eligible && (
        <p className="admin-company-note">
          Each override requires its own MetaMask transaction.{' '}
          {authorizationBlocked
            ? 'Current company or credential status blocks authorization; an Allow override cannot bypass suspension, revocation or expiry.'
            : 'Allow does not bypass contract role requirements or credential validity checks.'}
        </p>
      )}
      {error && !pending && <Alert type="error" message={error} />}
      {progress && !pending && <p role="status">{progress}</p>}
      {notice && (
        <p role="status" className="admin-company-progress">
          {notice}
        </p>
      )}
      {loading && permissions.length === 0 && (
        <LoadingIndicator
          page
          layout="form"
          label="Reading company permissions from the blockchain..."
        />
      )}
      {account && !loading && !error && permissions.length === 0 && (
        <p className="admin-company-note">
          No operational permissions were returned for this company.
        </p>
      )}
      {permissions.length > 0 && (
        <div
          className="admin-company-permission-scroll"
          role="region"
          aria-label="Company permission records"
          tabIndex={0}
          aria-busy={loading}
        >
          <table className="admin-company-permission-table">
            <caption className="sr-only">
              Persisted on-chain permissions for {company.companyName || 'this company'}. Each
              override requires a separate transaction.
            </caption>
            <colgroup>
              <col className="permission-name-column" />
              <col className="permission-default-column" />
              <col className="permission-override-column" />
              <col className="permission-effective-column" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Permission</th>
                <th scope="col">Role default</th>
                <th scope="col">Company override</th>
                <th scope="col">Effective access</th>
              </tr>
            </thead>
            <tbody>
              {permissions
                .filter((permission) => permissionCompatible(company.role, permission.name))
                .map((permission) => {
                  const label = permissionLabels[permission.name] || permission.name;
                  const isPending = pending?.permission.id === permission.id;
                  return (
                    <tr key={permission.id} aria-busy={isPending && busy}>
                      <th scope="row">
                        <span>{label}</span>
                        {permission.name === 'REGISTER_INGREDIENT' && (
                          <small className="block text-ws-text2">
                            Also affects existing listings, orders and deliveries.
                          </small>
                        )}
                        <details>
                          <summary className="cursor-pointer text-ws-text2">
                            Scope and impact
                          </summary>
                          <small className="block text-ws-text2">
                            {
                              OPERATIONAL_PERMISSIONS.find(
                                (operation) => operation.name === permission.name,
                              )?.impact
                            }
                          </small>
                        </details>
                        {permission.setting !== 0 && (
                          <span className="admin-company-override-indicator">
                            Individual override
                          </span>
                        )}
                      </th>
                      <td>
                        <span className="admin-company-default">
                          {permission.roleAllowed ? 'Allow' : 'Deny'}
                        </span>
                      </td>
                      <td>
                        <label className="sr-only" htmlFor={`company-permission-${permission.id}`}>
                          Company override: {label}
                        </label>
                        <select
                          id={`company-permission-${permission.id}`}
                          value={permission.setting}
                          disabled={busy || loading || refreshNeeded || !!error}
                          onChange={(event) => {
                            const setting = Number(event.target.value);
                            if (setting !== permission.setting) {
                              setError('');
                              setPending({ permission, setting });
                            }
                          }}
                        >
                          <option value={0}>Inherit</option>
                          <option value={1}>Allow</option>
                          <option value={2}>Deny</option>
                        </select>
                        {isPending && (
                          <span className="admin-company-row-pending" role="status">
                            {busy ? progress : `Pending: ${settings[pending.setting]} (not saved)`}
                          </span>
                        )}
                      </td>
                      <td>
                        <Badge
                          label={
                            refreshNeeded
                              ? 'Last read: ' + (permission.effective ? 'Allowed' : 'Denied')
                              : permission.effective
                                ? 'Allowed'
                                : 'Denied'
                          }
                          variant={permission.effective ? 'active' : 'revoked'}
                        />
                        {permission.setting === 1 && !permission.effective && (
                          <small className="admin-company-access-note">
                            Allow is recorded; current authorization still blocks access.
                          </small>
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      )}
      {pending && (
        <Modal
          title="Confirm company permission"
          onClose={() => {
            if (!busy) setPending(null);
          }}
        >
          <div className="admin-company-confirmation">
            <p>
              Company: <strong>{company.companyName || 'Company name unavailable'}</strong>
            </p>
            <p>{permissionLabels[pending.permission.name] || pending.permission.name}</p>
            <p>
              {
                OPERATIONAL_PERMISSIONS.find(
                  (operation) => operation.name === pending.permission.name,
                )?.impact
              }
            </p>
            <dl className="admin-company-pending-values">
              <div>
                <dt>Saved override</dt>
                <dd>{settings[pending.permission.setting]}</dd>
              </div>
              <div>
                <dt>Requested override</dt>
                <dd>{settings[pending.setting]} (not saved)</dd>
              </div>
            </dl>
            <p className="admin-company-note">
              Only this company wallet changes. The saved override and effective access stay
              unchanged until the transaction confirms and the record is refreshed.
            </p>
            {progress && <p role="status">{progress}</p>}
            {error && <Alert type="error" message={error} />}
            <div className="action-row">
              <Btn variant="outline" disabled={busy} onClick={() => setPending(null)}>
                Cancel
              </Btn>
              <Btn disabled={busy} onClick={() => void save()}>
                {busy ? 'Waiting for confirmation...' : 'Confirm permission'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}
    </Card>
  );
}
