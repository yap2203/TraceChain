import { Paperclip, PackageCheck } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';

import { Btn, Input, RadioGroup, Textarea } from '../workspaces/shared/ui';

import type { ReceiptEvidenceUpload, ResolvedCustodyTransfer } from './custody-transfer.types';

export interface ReceiptReconciliationInput {
  actualArrivalAt?: string;
  actualQuantity: string;
  damagedQuantity: string;
  evidence: ReceiptEvidenceUpload[];
  notes: string;
  rejectedQuantity: string;
  transferId: string;
}

export function ReceiptReconciliationForm({
  busy,
  onReject,
  onSubmit,
  transfer,
}: {
  busy: boolean;
  onReject: (input: {
    evidence: ReceiptEvidenceUpload[];
    reason: string;
    reasonType: 'COMPLETE_REJECTION' | 'SHIPMENT_REFUSED' | 'WRONG_PRODUCT';
    transferId: string;
  }) => Promise<void>;
  onSubmit: (input: ReceiptReconciliationInput) => Promise<void>;
  transfer: ResolvedCustodyTransfer;
}) {
  const [actual, setActual] = useState(transfer.quantity);
  const [damaged, setDamaged] = useState('0');
  const [rejected, setRejected] = useState('0');
  const [notes, setNotes] = useState('');
  const [arrival, setArrival] = useState('');
  const [evidence, setEvidence] = useState<ReceiptEvidenceUpload[]>([]);
  const [fileError, setFileError] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [pending, setPending] = useState<'confirm' | 'reject'>();
  const fileRef = useRef<HTMLInputElement>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectType, setRejectType] = useState<
    'COMPLETE_REJECTION' | 'SHIPMENT_REFUSED' | 'WRONG_PRODUCT'
  >('COMPLETE_REJECTION');
  const values = useMemo(() => {
    const valid = [actual, damaged, rejected].every((value) => /^(0|[1-9]\d*)$/.test(value));
    if (!valid) return { error: 'Quantities must be non-negative whole numbers.', usable: 0n };
    const actualValue = BigInt(actual);
    const damagedValue = BigInt(damaged);
    const rejectedValue = BigInt(rejected);
    if ([actualValue, damagedValue, rejectedValue].some((value) => value > MAX_SAFE_QUANTITY))
      return { error: 'Quantities must be safe whole numbers.', usable: 0n };
    if (damagedValue + rejectedValue > actualValue)
      return { error: 'Damaged plus rejected cannot exceed actual received.', usable: 0n };
    return { error: '', usable: actualValue - damagedValue - rejectedValue };
  }, [actual, damaged, rejected]);
  const mismatch = /^(0|[1-9]\d*)$/.test(actual) && BigInt(actual) !== BigInt(transfer.quantity);
  const arrivalError =
    arrival && (!Number.isFinite(Date.parse(arrival)) || Date.parse(arrival) > Date.now() + 60_000)
      ? 'Actual arrival must be a valid time that is not in the future.'
      : '';

  const readFiles = async (files: FileList | null) => {
    setFileError('');
    if (!files) return;
    const selected = [...files];
    if (selected.length > 3) {
      setFileError('Attach no more than three evidence files.');
      return;
    }
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
    if (
      selected.some(
        (file) => !allowed.includes(file.type) || !file.size || file.size > 5 * 1024 * 1024,
      )
    ) {
      setFileError('Evidence must be PNG, JPG, WebP, or PDF and no larger than 5 MB each.');
      return;
    }
    setEvidence(
      await Promise.all(
        selected.map(async (file) => ({
          dataBase64: await fileBase64(file),
          mediaType: file.type as ReceiptEvidenceUpload['mediaType'],
        })),
      ),
    );
  };

  return (
    <section className="receipt-reconciliation" aria-labelledby="receipt-reconciliation-title">
      <div>
        <span>Recipient reconciliation</span>
        <h3 id="receipt-reconciliation-title">Record received quantities</h3>
        <p>
          Usable quantity is calculated automatically. MetaMask signs the final blockchain write.
        </p>
      </div>
      <div className="receipt-quantity-grid">
        <Input
          label="Expected quantity"
          value={transfer.quantity}
          onChange={() => undefined}
          readOnly
        />
        <Input
          label="Actual quantity received"
          required
          inputMode="numeric"
          maxLength={16}
          value={actual}
          onChange={setActual}
        />
        <Input
          label="Damaged quantity"
          required
          inputMode="numeric"
          maxLength={16}
          value={damaged}
          onChange={setDamaged}
        />
        <Input
          label="Rejected quantity"
          required
          inputMode="numeric"
          maxLength={16}
          value={rejected}
          onChange={setRejected}
        />
      </div>
      <div className="receipt-usable">
        <PackageCheck size={17} /> Usable quantity: <strong>{values.usable.toString()}</strong>
      </div>
      {mismatch && (
        <div className="transfer-scanner-warning">
          {BigInt(actual) < BigInt(transfer.quantity) ? 'Shortage' : 'Excess'} detected. Submitting
          will report a discrepancy for administrator review.
        </div>
      )}
      {values.error && (
        <div className="transfer-scanner-error" role="alert">
          {values.error}
        </div>
      )}
      <div className="receipt-quantity-grid">
        <Input
          label="Actual arrival time (optional)"
          type="datetime-local"
          value={arrival}
          onChange={setArrival}
        />
        <div className="receipt-evidence">
          <span className="receipt-evidence__label">Supporting evidence (optional)</span>
          <input
            ref={fileRef}
            accept="image/png,image/jpeg,image/webp,application/pdf"
            aria-label="Supporting evidence (optional)"
            hidden
            multiple
            type="file"
            onChange={(event) => void readFiles(event.target.files)}
          />
          <Btn
            variant="outline"
            icon={<Paperclip size={16} />}
            onClick={() => fileRef.current?.click()}
          >
            Attach evidence
          </Btn>
          <small>
            {evidence.length > 0
              ? `${evidence.length} encrypted evidence file(s) ready.`
              : 'PNG, JPEG, WebP or PDF, up to 3 files, 5 MB each.'}
          </small>
        </div>
      </div>
      <Textarea
        label={mismatch ? 'Receipt notes' : 'Receipt notes (optional)'}
        required={mismatch}
        value={notes}
        onChange={setNotes}
      />
      {fileError && (
        <div className="transfer-scanner-error" role="alert">
          {fileError}
        </div>
      )}
      {arrivalError && (
        <div role="alert" className="transfer-scanner-error">
          {arrivalError}
        </div>
      )}
      <div className="receipt-actions">
        <Btn variant="outline" disabled={busy} onClick={() => setRejecting((value) => !value)}>
          Reject or wrong product
        </Btn>
        <div className="receipt-actions__primary">
          {mismatch && !notes.trim() && (
            <small>Add receipt notes to explain the quantity difference.</small>
          )}
          <Btn
            icon={<PackageCheck size={16} />}
            loading={busy && pending === 'confirm'}
            disabled={
              busy ||
              !!values.error ||
              !!fileError ||
              !!arrivalError ||
              notes.length > 4000 ||
              (mismatch && !notes.trim())
            }
            onClick={() => {
              setPending('confirm');
              void onSubmit({
                actualArrivalAt: arrival ? new Date(arrival).toISOString() : undefined,
                actualQuantity: actual,
                damagedQuantity: damaged,
                evidence,
                notes,
                rejectedQuantity: rejected,
                transferId: transfer.transferId,
              });
            }}
          >
            {busy && pending === 'confirm'
              ? 'MetaMask confirmation required…'
              : mismatch
                ? 'Report quantity discrepancy'
                : 'Confirm reconciled receipt'}
          </Btn>
        </div>
      </div>
      {rejecting && (
        <div className="receipt-rejection-panel">
          <RadioGroup
            label="Rejection type"
            required
            value={rejectType}
            onChange={(value) => setRejectType(value as typeof rejectType)}
            options={[
              { value: 'COMPLETE_REJECTION', label: 'Complete rejection' },
              { value: 'WRONG_PRODUCT', label: 'Wrong product' },
              { value: 'SHIPMENT_REFUSED', label: 'Shipment refused' },
            ]}
          />
          <Textarea label="Reason" required value={rejectReason} onChange={setRejectReason} />
          <div className="receipt-actions__primary">
            {!rejectReason.trim() && <small>Enter a reason to submit the rejection.</small>}
            <Btn
              variant="danger"
              loading={busy && pending === 'reject'}
              disabled={busy || !rejectReason.trim() || rejectReason.length > 4000 || !!fileError}
              onClick={() => {
                setPending('reject');
                void onReject({
                  evidence,
                  reason: rejectReason,
                  reasonType: rejectType,
                  transferId: transfer.transferId,
                });
              }}
            >
              {busy && pending === 'reject'
                ? 'MetaMask confirmation required…'
                : 'Submit rejection through MetaMask'}
            </Btn>
          </div>
        </div>
      )}
    </section>
  );
}

async function fileBase64(file: File) {
  const buffer = await file.arrayBuffer();
  let binary = '';
  new Uint8Array(buffer).forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

const MAX_SAFE_QUANTITY = BigInt(Number.MAX_SAFE_INTEGER);
