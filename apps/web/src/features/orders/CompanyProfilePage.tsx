import { TransactionSyncBanner } from './TransactionSyncBanner';
import { ApplicationDocumentsPanel } from '../registration/ApplicationDocumentsPanel';
import { reportError } from '../../components/ui/feedback';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { authRequestScope, subscribeAuthRequestScope } from '../auth/auth-request-scope';
import { chainConfig } from '../../config/network';
import { invalidateOperationalData } from '../blockchain/useOperationalData';
import {
  reconcileLocation,
  readPendingLocation,
  rememberPendingLocation,
  type PendingLocation,
} from './location-reconciliation';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  MapPin,
  PackageCheck,
  Pencil,
  Plus,
  Send,
  Warehouse,
} from 'lucide-react';
import {
  getCompanyProfile,
  getConfirmedCompanyLocation,
  prepareOrder,
  prepareLogistics,
  updateLocationLabel,
  invalidateLocationCaches,
  type CompanyLocation,
  type CompanyProfile,
} from './orders.api';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
import {
  Alert,
  Badge,
  Btn,
  Card,
  EmptyState,
  Input,
  InventorySummaryCard,
  Modal,
  SectionTitle,
  TechnicalDetails,
  Textarea,
} from '../workspaces/shared/ui';
import type { WorkspaceRole } from '../workspaces/workspace-navigation';

export function CompanyProfilePage({ role }: { role: WorkspaceRole }) {
  const [data, setData] = useState<CompanyProfile>(),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [address, setAddress] = useState(''),
    [editAddress, setEditAddress] = useState('');
  const [name, setName] = useState(''),
    [busy, setBusy] = useState(false),
    [adding, setAdding] = useState(false),
    [editing, setEditing] = useState<string>(),
    [editHash, setEditHash] = useState(''),
    [editPending, setEditPending] = useState(false),
    [editName, setEditName] = useState('');
  const lock = useRef(false);
  const scope = useSyncExternalStore(subscribeAuthRequestScope, authRequestScope, authRequestScope);
  // Saved edits that a profile answer may still trail, named by the content hashes they replaced.
  const savedEdits = useRef(new Map<string, SavedEdit>());
  const generation = useRef(0),
    reads = useRef(0),
    reconciliation = useRef<AbortController | undefined>(undefined);
  const [pendingLocation, setPendingLocation] = useState<PendingLocation | undefined>(
    readPendingLocation,
  );
  const previousScope = useRef<string | undefined>(undefined);
  const [phase, setPhase] = useState('');
  const [reconciling, setReconciling] = useState(false);
  const [delayed, setDelayed] = useState(false);
  const load = useCallback(async () => {
    const version = ++reads.current,
      ownerScope = authRequestScope();
    setError('');
    try {
      const answer = await getCompanyProfile();
      if (version !== reads.current || ownerScope !== authRequestScope()) return;
      const result = {
        ...answer,
        locations: answer.locations.map((row) => keepSaved(row, savedEdits.current)),
      };
      setData((current) =>
        (reconciliation.current || readPendingLocation()) &&
        current?.wallet.toLowerCase() === result.wallet.toLowerCase()
          ? {
              ...result,
              locations: [
                ...new Map(
                  [...current.locations, ...result.locations].map((row) => [
                    row.location.toLowerCase(),
                    row,
                  ]),
                ).values(),
              ],
            }
          : result,
      );
      setAddress(
        (current) =>
          current || (!result.locations.length ? (result.initialLocationAddress ?? '') : ''),
      );
      setName(
        (current) =>
          current || (!result.locations.length ? (result.initialLocationName ?? '') : ''),
      );
      return result;
    } catch (cause) {
      if (version === reads.current && ownerScope === authRequestScope())
        setError(reportError(cause, 'Company profile is unavailable.'));
    }
  }, []);
  const showSavedEdits = () =>
    setData(
      (current) =>
        current && {
          ...current,
          locations: current.locations.map((row) => keepSaved(row, savedEdits.current)),
        },
    );
  /** Reads the one edited location for its new content hash, which the next edit needs. */
  const confirmEdit = async (location: string) => {
    const epoch = generation.current,
      ownerScope = authRequestScope();
    try {
      const answer = await getConfirmedCompanyLocation(
        location,
        undefined,
        undefined,
        AbortSignal.timeout(30_000),
      );
      if (epoch !== generation.current || ownerScope !== authRequestScope()) return;
      const row = answer.location,
        edit = savedEdits.current.get(location);
      if (!edit || row.location !== location || edit.replaced.includes(row.contentHash)) return;
      edit.contentHash = row.contentHash;
      // A stand-in label must not replace the one just saved.
      if (!row.detailsUnavailable) Object.assign(edit, { label: row.label, address: row.address });
      showSavedEdits();
    } catch {
      // The save is confirmed; editing stays held until a later read carries the new hash.
    }
  };
  const retainPending = (value: PendingLocation) => {
    setPendingLocation(value);
    rememberPendingLocation(value);
  };
  const resume = async (value: PendingLocation) => {
    if (reconciliation.current && !reconciliation.current.signal.aborted) return;
    const controller = new AbortController();
    reconciliation.current = controller;
    const epoch = generation.current,
      ownerScope = authRequestScope();
    retainPending(value);
    setReconciling(true);
    setDelayed(false);
    setError('');
    setNotice('');
    invalidateLocationCaches();
    invalidateOperationalData();
    try {
      const result = await reconcileLocation(value, controller.signal);
      if (epoch !== generation.current || ownerScope !== authRequestScope()) return;
      reads.current += 1; // A pre-confirmation profile response cannot replace this verified row.
      setData((current) =>
        current && current.wallet.toLowerCase() === result.wallet.toLowerCase()
          ? {
              ...current,
              locations: [
                ...current.locations.filter(
                  (row) => row.location.toLowerCase() !== result.location.location.toLowerCase(),
                ),
                result.location,
              ],
            }
          : current,
      );
      invalidateLocationCaches();
      invalidateOperationalData();
      setPendingLocation(undefined);
      rememberPendingLocation();
      setDelayed(false);
      setName('');
      setAddress('');
      setNotice(
        role === 'distributor' && !result.location.warehouse
          ? 'Location confirmed. Complete warehouse setup on its card.'
          : 'Location registered successfully.',
      );
    } catch (cause) {
      if (
        controller.signal.aborted ||
        epoch !== generation.current ||
        ownerScope !== authRequestScope()
      )
        return;
      setDelayed(true);
      // A slow list is not a failure: the banner below explains it calmly, so only a real refusal is an error.
      if ((cause as { status?: number }).status === 403)
        setError('This location is not available to the current wallet and deployment.');
    } finally {
      if (reconciliation.current === controller) {
        reconciliation.current = undefined;
        if (epoch === generation.current) setReconciling(false);
      }
    }
  };
  useEffect(() => {
    const epoch = ++generation.current;
    if (previousScope.current !== undefined && previousScope.current !== scope)
      rememberPendingLocation();
    previousScope.current = scope;
    savedEdits.current.clear();
    setData(undefined);
    setPendingLocation(readPendingLocation());
    setDelayed(false);
    setReconciling(false);
    setBusy(false);
    lock.current = false;
    setPhase('');
    setNotice('');
    setAdding(false);
    setEditing(undefined);
    setName('');
    setAddress('');
    void load().then((result) => {
      if (!result || epoch !== generation.current) return;
      const pending = readPendingLocation();
      if (
        pending &&
        pending.wallet.toLowerCase() === result.wallet.toLowerCase() &&
        pending.chainId === chainConfig.chainId
      )
        void resume(pending);
      else if (pending) {
        rememberPendingLocation();
        setPendingLocation(undefined);
      }
    });
    return () => {
      generation.current += 1;
      reads.current += 1;
      reconciliation.current?.abort();
      reconciliation.current = undefined;
    };
  }, [load, scope]);
  const retryProfile = async () => {
    const result = await load();
    const pending = readPendingLocation();
    if (
      result &&
      pending &&
      pending.wallet.toLowerCase() === result.wallet.toLowerCase() &&
      pending.chainId === chainConfig.chainId
    )
      void resume(pending);
  };
  const run = async (action: () => Promise<void>, reloadInBackground = false) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    const epoch = generation.current;
    try {
      await action();
      if (epoch !== generation.current) return;
      if (reloadInBackground) void load();
      else await load();
    } catch (cause) {
      if (epoch === generation.current)
        setError(reportError(cause, 'The change could not be completed.'));
    } finally {
      if (epoch === generation.current) {
        lock.current = false;
        setBusy(false);
      }
    }
  };
  const publishWarehouse = async (
    location: string,
    label: string,
    onSubmitted?: (hash: string) => void,
  ) => {
    if (!data) return;
    const ownerScope = authRequestScope(),
      epoch = generation.current;
    setPhase('Location confirmed. Preparing warehouse registration…');
    const prepared = await prepareLogistics({
      action: 'warehouse',
      operationId: crypto.randomUUID(),
      location,
      name: label,
    });
    if (ownerScope !== authRequestScope() || epoch !== generation.current)
      throw new Error('The wallet session changed.');
    setPhase('Approve warehouse registration in MetaMask');
    return submitProductionTransaction(prepared.transaction, data.wallet, { onSubmitted });
  };
  const completeWarehouse = async (location: CompanyLocation) => {
    if (lock.current || pendingLocation || !data?.contractAddress) return;
    const epoch = generation.current;
    lock.current = true;
    setBusy(true);
    setPhase('Approve warehouse registration in MetaMask');
    let pending: PendingLocation | undefined;
    try {
      const base = {
        location: location.location,
        wallet: data.wallet,
        chainId: data.chainId ?? chainConfig.chainId,
        contractAddress: data.contractAddress,
        confirmed: true,
      };
      const receipt = await publishWarehouse(location.location, location.label, (hash) => {
        if (epoch !== generation.current) return;
        pending = { ...base, warehouseTransaction: hash };
        retainPending(pending);
        setPhase('Waiting for warehouse transaction confirmation…');
      });
      if (epoch !== generation.current) return;
      if (!receipt?.hash)
        throw new Error(
          'Warehouse confirmation is unavailable. Check MetaMask activity before retrying.',
        );
      pending = { ...base, warehouseTransaction: receipt.hash };
      retainPending(pending);
    } catch (cause) {
      if (epoch === generation.current && (cause as { code?: string }).code === 'REVERTED') {
        pending = undefined;
        setPendingLocation(undefined);
        rememberPendingLocation();
      }
      if (epoch === generation.current && !pending)
        setError(reportError(cause, 'Warehouse setup could not be completed.'));
    } finally {
      if (epoch === generation.current) {
        lock.current = false;
        setBusy(false);
        setPhase('');
        if (pending) void resume(pending);
      }
    }
  };
  const register = async () => {
    if (lock.current || pendingLocation || !data) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    const epoch = generation.current,
      ownerScope = authRequestScope();
    const current = () => epoch === generation.current && ownerScope === authRequestScope();
    let pending: PendingLocation | undefined;
    try {
      setPhase('Preparing location registration…');
      const prepared = await prepareOrder({
        action: 'location',
        operationId: crypto.randomUUID(),
        label: name.trim(),
        address: address.trim(),
      });
      if (!current()) return;
      const base = {
        location: prepared.resultId,
        wallet: data.wallet,
        chainId: prepared.transaction.chainId,
        contractAddress: prepared.transaction.to,
      };
      setPhase('Approve location registration in MetaMask');
      const receipt = await submitProductionTransaction(prepared.transaction, data.wallet, {
        onSubmitted: (hash) => {
          if (!current()) return;
          pending = { ...base, transactionHash: hash, confirmed: false };
          retainPending(pending);
          setPhase('Waiting for location transaction confirmation…');
        },
      });
      if (!current()) return;
      if (!receipt?.hash)
        throw new Error(
          'The transaction confirmation is unavailable. Check MetaMask before retrying.',
        );
      pending = { ...base, transactionHash: receipt.hash, confirmed: true };
      retainPending(pending);
      invalidateLocationCaches();
      invalidateOperationalData();
      if (role === 'distributor') {
        setPhase('Location confirmed. Approve warehouse registration in MetaMask');
        try {
          const warehouseReceipt = await publishWarehouse(
            prepared.resultId,
            name.trim(),
            (hash) => {
              if (current() && pending) {
                pending = { ...pending, warehouseTransaction: hash };
                retainPending(pending);
                setPhase('Waiting for warehouse transaction confirmation…');
              }
            },
          );
          if (!current()) return;
          if (!warehouseReceipt?.hash) throw new Error('Warehouse confirmation unavailable.');
          pending = { ...pending, warehouseTransaction: warehouseReceipt.hash };
          retainPending(pending);
        } catch (cause) {
          if (!current()) return;
          if ((cause as { code?: string; phase?: string }).code === 'REVERTED' && pending) {
            pending = { ...pending, warehouseTransaction: undefined };
            retainPending(pending);
          }
          /* Only reconcile confirmed steps; never repeat the location registration. */
        }
      }
      setAdding(false);
    } catch (cause) {
      if (!current()) return;
      if ((cause as { code?: string }).code === 'REVERTED' && pending && !pending.confirmed) {
        pending = undefined;
        setPendingLocation(undefined);
        rememberPendingLocation();
      }
      if (!pending) setError(reportError(cause, 'Location registration could not be completed.'));
    } finally {
      if (current()) {
        lock.current = false;
        setBusy(false);
        setPhase('');
        if (pending) {
          setAdding(false);
          void resume(pending);
        }
      }
    }
  };
  if (!data && !error) return <CompanyProfileSkeleton />;
  const incompleteLocations = data?.locations.filter((location) =>
    locationIncomplete(role, location),
  );
  return (
    <div className="workspace-flow-page">
      <SectionTitle
        title="Profile & locations"
        action={
          data ? (
            <Btn
              icon={<Plus size={16} />}
              disabled={busy || Boolean(pendingLocation)}
              onClick={() => setAdding(true)}
            >
              Add location
            </Btn>
          ) : undefined
        }
      />
      {error && <Alert type="error" message={error} />}
      {notice && <Alert type="success" message={notice} />}
      {phase && <Alert type="info" message={phase} />}
      {pendingLocation && !busy && !delayed && (
        <Alert
          type="info"
          message={
            pendingLocation.confirmed
              ? 'Location confirmed. Updating your locations…'
              : 'Checking the submitted location transaction…'
          }
        />
      )}
      {pendingLocation && delayed && !error && (
        <TransactionSyncBanner
          status="timeout"
          timeoutMessage={
            pendingLocation.confirmed
              ? 'Your location is confirmed on the blockchain. It is taking longer than usual to show here.'
              : 'We are still waiting for the blockchain to confirm your location. Check MetaMask activity, then check again.'
          }
          txHash={pendingLocation.transactionHash ?? pendingLocation.warehouseTransaction}
          busy={reconciling}
          onRetry={() => void resume(pendingLocation)}
        />
      )}
      {!data ? (
        <Card className="workspace-profile-error">
          <AlertTriangle size={22} aria-hidden="true" />
          <div>
            <strong>Locations could not be loaded</strong>
            <span>Check the connection and try again. Existing records are unchanged.</span>
          </div>
          <Btn variant="outline" onClick={() => void retryProfile()}>
            {pendingLocation ? 'Retry loading' : 'Retry'}
          </Btn>
        </Card>
      ) : (
        <>
          <div className="profile-summary-grid" aria-label="Location summary">
            <InventorySummaryCard
              label="Total locations"
              loading={Boolean(pendingLocation) && !delayed}
              value={pendingLocation && delayed ? 'Pending update' : data.locations.length}
              icon={<MapPin size={20} />}
            />
            <InventorySummaryCard
              label="Active locations"
              loading={Boolean(pendingLocation) && !delayed}
              value={
                pendingLocation && delayed
                  ? 'Pending update'
                  : data.locations.length - (incompleteLocations?.length ?? 0)
              }
              icon={<CheckCircle2 size={20} />}
            />
            <InventorySummaryCard
              label="Incomplete setup"
              loading={Boolean(pendingLocation) && !delayed}
              value={
                pendingLocation && delayed ? 'Pending update' : (incompleteLocations?.length ?? 0)
              }
              note="Missing address or required warehouse setup"
              icon={<AlertTriangle size={20} />}
            />
          </div>
          <header className="workspace-profile-section-heading">
            <div>
              <h3>Registered locations</h3>
            </div>
            <span>
              {pendingLocation
                ? delayed
                  ? 'Location update pending'
                  : 'Updating locations…'
                : `${data.locations.length} ${data.locations.length === 1 ? 'location' : 'locations'}`}
            </span>
          </header>
          <section
            className={`workspace-profile-locations${data.locations.length ? '' : ' workspace-profile-locations--empty'}`}
            aria-label="Your registered locations"
          >
            {pendingLocation && !delayed && !data.locations.length && (
              <LoadingIndicator
                embedded
                layout="detail"
                rows={2}
                columns={2}
                label="Updating registered location"
              />
            )}
            {!data.locations.length && !pendingLocation && (
              <div className="workspace-profile-empty">
                <EmptyState
                  icon={<MapPin size={30} />}
                  title="No registered locations"
                  sub="Add a location before arranging orders, dispatches or deliveries."
                  action={
                    <Btn icon={<Plus size={16} />} onClick={() => setAdding(true)}>
                      Add your first location
                    </Btn>
                  }
                />
              </div>
            )}
            {data.locations.map((location) => {
              const capabilities = locationCapabilities(role, location.warehouse);
              const incomplete = locationIncomplete(role, location);
              // Editing again needs the new content hash, which only a newer profile answer carries.
              const awaitingRecord = savedEdits.current
                .get(location.location)
                ?.replaced.includes(location.contentHash);
              return (
                <Card key={location.location} className="workspace-location-card">
                  <div className="workspace-location-heading">
                    <span className="workspace-location-heading__icon">
                      {location.warehouse ? <Warehouse size={20} /> : <Building2 size={20} />}
                    </span>
                    <div>
                      <span>{capabilities.type}</span>
                      <h3>{location.label}</h3>
                    </div>
                    <Badge
                      label={incomplete ? 'Setup incomplete' : 'Active'}
                      variant={incomplete ? 'pending' : 'active'}
                    />
                  </div>
                  <div className="workspace-location-address">
                    <MapPin size={16} aria-hidden="true" />
                    <span>{location.address || 'Address not provided'}</span>
                  </div>
                  <dl className="workspace-location-usage">
                    <div>
                      <dt>Supported activities</dt>
                      <dd>{capabilities.activities}</dd>
                    </div>
                  </dl>
                  <div
                    className="workspace-location-capabilities"
                    aria-label="Location capabilities"
                  >
                    <LocationCapability
                      icon={<Send size={15} />}
                      label="Dispatch"
                      enabled={capabilities.dispatch}
                    />
                    <LocationCapability
                      icon={<PackageCheck size={15} />}
                      label="Receiving"
                      enabled={capabilities.receiving}
                    />
                  </div>
                  <div className="workspace-location-actions action-row">
                    <Btn
                      variant="outline"
                      size="sm"
                      disabled={busy || awaitingRecord}
                      icon={<Pencil size={14} />}
                      onClick={() => {
                        setEditing(location.location);
                        setEditPending(false);
                        setEditHash(location.contentHash);
                        setEditName(location.label);
                        setEditAddress(location.address ?? '');
                      }}
                    >
                      Edit location
                    </Btn>
                    {awaitingRecord && (
                      <>
                        <span role="status">Saved. Editing opens once the record updates.</span>
                        <Btn
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            void confirmEdit(location.location);
                            void load();
                          }}
                        >
                          Refresh
                        </Btn>
                      </>
                    )}
                    {role === 'distributor' && !location.warehouse && (
                      <Btn
                        size="sm"
                        disabled={busy || Boolean(pendingLocation)}
                        onClick={() => void completeWarehouse(location)}
                      >
                        Complete warehouse setup
                      </Btn>
                    )}
                  </div>
                  <TechnicalDetails
                    fields={[
                      { label: 'Location ID', value: location.location },
                      { label: 'Original registered name', value: location.registeredLabel },
                    ]}
                  />
                </Card>
              );
            })}
          </section>
          <ApplicationDocumentsPanel collapsible />
        </>
      )}
      {adding && data && (
        <Modal
          title={role === 'distributor' ? 'Add warehouse location' : 'Add location'}
          width={720}
          onClose={() => {
            if (!busy) setAdding(false);
          }}
        >
          <div className="company-location-form">
            <section>
              <span>1. Location name</span>
              <Input
                label={role === 'distributor' ? 'Warehouse name' : 'Location name'}
                value={name}
                onChange={setName}
                maxLength={160}
                required
                placeholder="A name your company can recognize"
              />
            </section>
            <section>
              <span>2. Full address</span>
              <Textarea
                label="Dispatch / receiving address"
                value={address}
                onChange={setAddress}
                required
                maxLength={1000}
                placeholder="Street address, building or unit, city, postcode and country"
              />
            </section>
            <section>
              <span>3. Location capabilities</span>
              <p>{locationCapabilities(role, role === 'distributor').activities}</p>
              {role === 'distributor' && (
                <p className="workspace-list-guidance">
                  Saving requires two MetaMask confirmations: location registration, then warehouse
                  registration.
                </p>
              )}
            </section>
            <section className="company-location-form__review">
              <span>4. Review and save</span>
              <strong>{name.trim() || 'Location name required'}</strong>
              <p>{address.trim() || 'Full address required'}</p>
            </section>
            <div className="company-location-form__actions action-row">
              <Btn variant="ghost" disabled={busy} onClick={() => setAdding(false)}>
                Cancel
              </Btn>
              <Btn
                icon={<Plus size={16} />}
                disabled={busy || Boolean(pendingLocation) || !name.trim() || !address.trim()}
                onClick={() => void register()}
              >
                {busy ? 'Waiting for confirmation…' : 'Save location'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}
      {editing && (
        <Modal
          title="Edit location details"
          onClose={() => {
            if (!busy) setEditing(undefined);
          }}
        >
          <div className="workspace-flow-page">
            <Input
              label="Display name"
              value={editName}
              onChange={setEditName}
              required
              maxLength={160}
            />
            <Textarea
              label="Dispatch / receiving address"
              value={editAddress}
              onChange={setEditAddress}
              required
              maxLength={1000}
            />
            <div className="action-row">
              {editPending && (
                <Btn
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (await load()) {
                        setEditing(undefined);
                        setEditPending(false);
                        setNotice('Location records refreshed.');
                      }
                    })
                  }
                >
                  Refresh saved location
                </Btn>
              )}
              <Btn
                disabled={editPending || busy || !editName.trim() || !editAddress.trim()}
                onClick={() =>
                  void run(async () => {
                    const ownerScope = authRequestScope();
                    let result;
                    try {
                      result = await updateLocationLabel(
                        editing,
                        editHash,
                        editName.trim(),
                        editAddress.trim(),
                      );
                    } catch (cause) {
                      if ((cause as { confirmationSucceeded?: boolean }).confirmationSucceeded)
                        setEditPending(true);
                      throw cause;
                    }
                    if (ownerScope !== authRequestScope()) return;
                    const { label, address } = result;
                    const before = data?.locations.find((row) => row.location === editing);
                    // An unchanged save keeps its content hash, so there is nothing to wait for.
                    if (before && (before.label !== label || before.address !== address)) {
                      savedEdits.current.set(editing, {
                        label,
                        address,
                        replaced: [...(savedEdits.current.get(editing)?.replaced ?? []), editHash],
                      });
                      showSavedEdits();
                      // Started before the list reload; neither holds the button.
                      void confirmEdit(editing);
                    }
                    setEditing(undefined);
                    setNotice('Location details updated.');
                  }, true)
                }
              >
                Save location with MetaMask
              </Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

interface SavedEdit {
  label: string;
  address?: string;
  /** The new content hash, once the single read has seen it. */
  contentHash?: string;
  replaced: string[];
}
function keepSaved<T extends { location: string; contentHash: string }>(
  row: T,
  edits: Map<string, SavedEdit>,
): T {
  const edit = edits.get(row.location);
  return edit?.replaced.includes(row.contentHash)
    ? {
        ...row,
        label: edit.label,
        address: edit.address,
        contentHash: edit.contentHash ?? row.contentHash,
      }
    : row;
}

function locationCapabilities(role: WorkspaceRole, warehouse: boolean) {
  if (role === 'distributor')
    return warehouse
      ? {
          type: 'Distributor warehouse',
          activities: 'Custody intake, inventory, dispatch and receipt',
          dispatch: true,
          receiving: true,
        }
      : {
          type: 'Company location',
          activities: 'Warehouse setup must be completed before custody workflows',
          dispatch: false,
          receiving: false,
        };
  if (role === 'manufacturer')
    return {
      type: 'Production location',
      activities: 'Ingredient receipt, production and product dispatch',
      dispatch: true,
      receiving: true,
    };
  if (role === 'supplier')
    return {
      type: 'Supplier location',
      activities: 'Ingredient stock pickup and custody dispatch',
      dispatch: true,
      receiving: false,
    };
  return {
    type: 'Retail location',
    activities: 'Product receipt and retail custody',
    dispatch: false,
    receiving: true,
  };
}

function locationIncomplete(role: WorkspaceRole, location: CompanyLocation) {
  return !location.address?.trim() || (role === 'distributor' && !location.warehouse);
}

function LocationCapability({
  icon,
  label,
  enabled,
}: {
  icon: ReactNode;
  label: string;
  enabled: boolean;
}) {
  return (
    <span className={enabled ? 'is-enabled' : 'is-disabled'}>
      {icon}
      <span>{label}</span>
      <strong>{enabled ? 'Enabled' : 'Disabled'}</strong>
    </span>
  );
}

function CompanyProfileSkeleton() {
  return (
    <div
      className="workspace-flow-page workspace-profile-skeleton"
      aria-label="Loading company profile"
    >
      <div className="workspace-profile-skeleton__heading" />
      <div className="profile-summary-grid">
        {[0, 1, 2].map((item) => (
          <div className="workspace-profile-skeleton__summary" key={item} />
        ))}
      </div>
      <div className="workspace-profile-skeleton__cards">
        {[0, 1].map((item) => (
          <div className="workspace-profile-skeleton__card" key={item} />
        ))}
      </div>
    </div>
  );
}
