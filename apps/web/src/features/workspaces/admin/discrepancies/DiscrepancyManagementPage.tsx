import { reportError } from '../../../../components/ui/feedback';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { CircleCheck, CircleX, FileDown, RefreshCw, Scale } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  getCustodyDiscrepancies,
  getCustodyTransfer,
  prepareDiscrepancyResolution,
} from '../../../custody-transfers/custody-transfer.api';
import type { AdminCustodyDiscrepancy } from '../../../custody-transfers/custody-transfer.types';
import { submitProductionTransaction } from '../../../production-flow/production-flow.transaction';
import { authRequestScope } from '../../../auth/auth-request-scope';
import { reconcileRecord } from '../../../blockchain/reconcile-record';
import {
  Alert,
  Badge,
  Btn,
  Card,
  EmptyState,
  InventorySummaryCard,
  SectionTitle,
  StatCard,
  T,
  TechnicalDetails,
  Textarea,
} from '../../shared/ui';

export default function DiscrepancyManagementPage() {
  const [items, setItems] = useState<AdminCustodyDiscrepancy[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [reasons, setReasons] = useState<Record<string, string>>({});

  /** Decisions mined on-chain; their form stays hidden so they cannot be sent twice. */
  const [decided, setDecided] = useState<string[]>([]);
  // Bumped by every load and record update, so an older list answer is dropped.
  const version = useRef(0);
  const readback = useRef(new AbortController());

  const load = useCallback(async () => {
    const request = ++version.current;
    setLoading(true);
    setError('');
    try {
      const next = await getCustodyDiscrepancies();
      if (request === version.current) setItems(next);
    } catch (cause) {
      if (request === version.current)
        setError(reportError(cause, 'Discrepancies could not be loaded.'));
    } finally {
      if (request === version.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    readback.current = new AbortController();
    void load();
    return () => readback.current.abort();
  }, [load]);

  const resolve = async (item: AdminCustodyDiscrepancy, acceptActual: boolean) => {
    const reason = reasons[item.transferId]?.trim();
    if (reason && reason.length > 4000) {
      setError('Reason must be 4000 characters or fewer.');
      return;
    }
    if (!reason || busyId) return;
    setBusyId(item.transferId);
    setError('');
    const owner = authRequestScope();
    const { signal } = readback.current;
    const stale = () => signal.aborted || owner !== authRequestScope();
    const release = () => setBusyId((current) => (current === item.transferId ? '' : current));
    let mined = false;
    try {
      const prepared = await prepareDiscrepancyResolution({
        acceptActual,
        reason,
        transferId: item.transferId,
      });
      if (stale()) return;
      await submitProductionTransaction(prepared.transaction, prepared.actorWallet);
      if (stale()) return;
      mined = true;
      setDecided((current) => [...current, item.transferId]);
      release();
      // Only this transfer is read; the list is not reloaded.
      const transfer = await reconcileRecord(
        `discrepancy:${item.transferId}`,
        async () => {
          const found = await getCustodyTransfer(item.transferId);
          if (found.status === item.status)
            throw Object.assign(new Error('Transfer still updating'), {
              status: 409,
              code: 'DISCREPANCY_READ_PENDING',
            });
          return found;
        },
        signal,
        { pendingCode: 'DISCREPANCY_READ_PENDING', message: 'The record is still updating.' },
      );
      if (stale()) return;
      version.current += 1;
      setItems((current) =>
        current.map((entry) =>
          entry.transferId === item.transferId ? { ...entry, ...transfer, resolved: true } : entry,
        ),
      );
      setLoading(false);
    } catch (cause) {
      if (stale()) return;
      setError(
        mined
          ? 'The decision is confirmed, but the record has not updated yet. Choose Refresh; do not submit it again.'
          : reportError(cause, 'The discrepancy decision failed.'),
      );
    } finally {
      release();
    }
  };

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <SectionTitle
        title="Receipt discrepancies"
        action={
          <Btn icon={<RefreshCw size={14} />} onClick={() => void load()} variant="outline">
            Refresh
          </Btn>
        }
      />

      <div className="admin-discrepancy-summary" aria-label="Receipt discrepancy summary">
        <InventorySummaryCard
          icon={<Scale size={20} />}
          label="Needs review"
          value={items.filter((item) => !item.resolved).length}
        />
        <InventorySummaryCard
          icon={<CircleCheck size={20} />}
          label="Actual quantity accepted"
          value={items.filter((item) => item.resolved && item.status === 1).length}
        />
        <InventorySummaryCard
          icon={<CircleX size={20} />}
          label="Transfers cancelled"
          value={items.filter((item) => item.resolved && item.status !== 1).length}
        />
      </div>

      <Alert
        message="Accepting the actual quantity reopens the transfer for a separate recipient confirmation. Cancelling releases the sender's reserved inventory."
        type="info"
      />
      {error && <Alert message={error} type="error" />}
      {loading && <LoadingIndicator page label="Loading discrepancies…" />}

      {!loading && items.length === 0 ? (
        <EmptyState
          icon={<Scale size={42} />}
          sub="Shortage and excess reports will appear here after they are recorded on-chain."
          title="No receipt discrepancies"
        />
      ) : (
        items.map((item) => {
          const evidence = item.privateDetails?.evidence ?? [];
          const isBusy = busyId === item.transferId;
          const [status, statusNote] = !item.resolved
            ? ['Review required', '']
            : item.status === 1
              ? ['Accepted', 'The recipient still has to confirm receipt.']
              : ['Cancelled', "The contract released the sender's reserved inventory."];
          return (
            <Card key={item.transferId} style={{ padding: 20 }}>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 12,
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                }}
              >
                <div>
                  <div style={{ color: T.text2, fontSize: 'var(--text-label, 13px)' }}>
                    {item.productReference}
                  </div>
                  <h3 style={{ margin: '3px 0 0', color: T.text, fontSize: 16 }}>
                    {item.productName}
                  </h3>
                  <div
                    style={{ marginTop: 5, color: T.text2, fontSize: 'var(--text-label, 13px)' }}
                  >
                    {item.senderName ?? 'Sender'} → {item.recipientName ?? 'Recipient'}
                  </div>
                  {statusNote && (
                    <div
                      style={{ marginTop: 5, color: T.text2, fontSize: 'var(--text-label, 13px)' }}
                    >
                      {statusNote}
                    </div>
                  )}
                </div>
                <Badge
                  label={status}
                  variant={item.resolved ? (item.status === 1 ? 'pending' : 'rejected') : 'pending'}
                />
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                  gap: 10,
                  marginTop: 18,
                }}
              >
                <StatCard label="Expected" value={item.expectedQuantity} />
                <StatCard label="Reported actual" value={item.actualQuantity} />
                <StatCard label="Difference" value={difference(item)} />
                <StatCard label="Type" value={typeLabel(item.discrepancyType)} />
              </div>

              {item.privateDetails?.notes && (
                <div
                  style={{
                    marginTop: 14,
                    padding: 12,
                    border: `1px solid ${T.border}`,
                    borderRadius: 8,
                    color: T.text,
                    fontSize: 'var(--text-label, 13px)',
                  }}
                >
                  <strong>Recipient notes</strong>
                  <p style={{ margin: '5px 0 0', color: T.text2 }}>{item.privateDetails.notes}</p>
                </div>
              )}

              {evidence.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
                  {evidence.map((file, index) => (
                    <Btn
                      icon={<FileDown size={13} />}
                      key={`${file.mediaType}-${index}`}
                      onClick={() => downloadEvidence(file.dataBase64, file.mediaType, index)}
                      size="sm"
                      variant="outline"
                    >
                      Evidence {index + 1}
                    </Btn>
                  ))}
                </div>
              )}

              {!item.resolved && decided.includes(item.transferId) && (
                <p role="status" style={{ marginTop: 16, color: T.text2 }}>
                  Decision confirmed. Waiting for the record to update.
                </p>
              )}

              {!item.resolved && !decided.includes(item.transferId) && (
                <div style={{ display: 'grid', gap: 10, marginTop: 16 }}>
                  <Textarea
                    label="Decision reason"
                    onChange={(value) =>
                      setReasons((current) => ({ ...current, [item.transferId]: value }))
                    }
                    placeholder="Explain the decision. Only its cryptographic hash is written on-chain."
                    rows={3}
                    value={reasons[item.transferId] ?? ''}
                  />
                  <div className="action-row">
                    <Btn
                      disabled={isBusy || !(reasons[item.transferId] ?? '').trim()}
                      onClick={() => void resolve(item, false)}
                      variant="danger"
                    >
                      Cancel transfer
                    </Btn>
                    <Btn
                      disabled={isBusy || !(reasons[item.transferId] ?? '').trim()}
                      onClick={() => void resolve(item, true)}
                    >
                      {isBusy ? 'Waiting for MetaMask…' : 'Accept actual quantity'}
                    </Btn>
                  </div>
                </div>
              )}

              <TechnicalDetails
                fields={[
                  { label: 'Transfer ID', value: item.technical.transferId },
                  { label: 'Details hash', value: item.technical.detailsHash },
                  { label: 'Encrypted evidence CID', value: item.technical.evidenceCid },
                  { label: 'Sender wallet', value: item.technical.senderWallet },
                  { label: 'Recipient wallet', value: item.technical.recipientWallet },
                ]}
              />
            </Card>
          );
        })
      )}
    </div>
  );
}

function typeLabel(type: string) {
  const text = type.replace(/_/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function difference(item: AdminCustodyDiscrepancy) {
  const value = BigInt(item.actualQuantity) - BigInt(item.expectedQuantity);
  return value > 0n ? `+${value}` : value.toString();
}

function downloadEvidence(dataBase64: string, mediaType: string, index: number) {
  const binary = atob(dataBase64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `tracechain-receipt-evidence-${index + 1}.${extension(mediaType)}`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function extension(mediaType: string) {
  return mediaType === 'application/pdf'
    ? 'pdf'
    : mediaType === 'image/jpeg'
      ? 'jpg'
      : mediaType === 'image/webp'
        ? 'webp'
        : 'png';
}
