import { BackNavigation } from '../../components/ui/BackNavigation';
import { reportError } from '../../components/ui/feedback';
import { Camera, FileImage, RotateCcw, Search, ShieldCheck } from 'lucide-react';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ZxingTransferQrReader,
  cameraErrorMessage,
  qrImageErrorMessage,
  type TransferQrReader,
} from '../custody-transfers/qr-reader';
import {
  ProductTraceabilityApiError,
  resolveProductTraceability,
} from './product-traceability.api';
import { credentialStatusBadge } from '../workspaces/shared/credential-status';
import { Badge, Btn } from '../workspaces/shared/ui';
import { createConfiguredProductQrPayload } from './product-qr';
import type { ProductTraceabilityResponse } from './product-traceability.types';
import '../workspaces/workspace.css';
import './product-traceability.css';

export function ProductTraceabilityPage({
  initialBatchId,
  onBack,
  reader,
}: {
  initialBatchId?: string;
  onBack?: () => void;
  reader?: TransferQrReader;
}) {
  const readerRef = useRef(reader ?? new ZxingTransferQrReader());
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const stopCameraRef = useRef<(() => void) | undefined>(undefined);
  const activeRequest = useRef(false);
  const [payload, setPayload] = useState('');
  const [result, setResult] = useState<ProductTraceabilityResponse>();
  const [state, setState] = useState<'idle' | 'loading' | 'verified' | 'error'>('idle');
  const [error, setError] = useState('');
  const [cameraActive, setCameraActive] = useState(false);

  const stopCamera = useCallback(() => {
    stopCameraRef.current?.();
    stopCameraRef.current = undefined;
    setCameraActive(false);
  }, []);

  const resolve = useCallback(
    async (value: string) => {
      if (!value.trim() || activeRequest.current) return;
      activeRequest.current = true;
      stopCamera();
      setState('loading');
      setError('');
      try {
        const resolved = await resolveProductTraceability(value.trim());
        setResult(resolved);
        setState('verified');
      } catch (cause) {
        setResult(undefined);
        setError(traceabilityError(cause));
        setState('error');
      } finally {
        activeRequest.current = false;
      }
    },
    [stopCamera],
  );

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const initial = initialBatchId
          ? await createConfiguredProductQrPayload(initialBatchId)
          : window.location.pathname === '/trace/product' && window.location.search
            ? window.location.href
            : undefined;
        if (active && initial) {
          setPayload(initial);
          await resolve(initial);
        }
      } catch (cause) {
        if (active) {
          setError(reportError(cause, 'The product reference is invalid.'));
          setState('error');
        }
      }
    })();
    return () => {
      active = false;
      stopCamera();
    };
  }, [initialBatchId, resolve, stopCamera]);

  const startCamera = async () => {
    stopCamera();
    setError('');
    try {
      setCameraActive(true);
      stopCameraRef.current = await readerRef.current.startCamera(
        videoRef.current!,
        (value) => {
          setPayload(value);
          void resolve(value);
        },
        (cause) => {
          setError(cameraErrorMessage(cause));
          setState('error');
          stopCamera();
        },
      );
    } catch (cause) {
      setError(cameraErrorMessage(cause));
      setState('error');
      stopCamera();
    }
  };

  return (
    <main className="product-trace-page">
      <div className="product-trace-shell">
        {onBack && <BackNavigation onClick={onBack}>Back to workspace</BackNavigation>}
        <header className="product-trace-header">
          <div className="product-trace-brand">
            <img alt="" src="/tracechain-mark.svg" />
            <div>
              <strong>TraceChain</strong>
              <div className="product-trace-muted">Product traceability</div>
            </div>
          </div>
        </header>

        {state === 'loading' && (
          <section className="product-trace-card" aria-live="polite">
            <LoadingIndicator page label="Verifying blockchain traceability record…" />
          </section>
        )}

        {state === 'verified' && result && <TraceabilityRecord result={result} />}

        {(state === 'idle' || state === 'error') && (
          <section className="product-trace-card product-trace-controls">
            <div>
              <span className="product-trace-eyebrow">Read-only verification</span>
              <h1>Verify a product record</h1>
              <p className="product-trace-muted">
                Paste a TraceChain product link, upload its QR image, or use this device’s camera.
              </p>
            </div>
            {error && (
              <div className="product-trace-error" role="alert">
                {error}
              </div>
            )}
            <textarea
              aria-label="Product traceability link"
              onChange={(event) => setPayload(event.target.value)}
              placeholder="https://tracechain.example/trace/product?v=1&chainId=…"
              value={payload}
            />
            <div className="product-trace-buttons">
              <Btn
                icon={<Search size={16} />}
                disabled={!payload.trim()}
                onClick={() => void resolve(payload)}
              >
                Verify product
              </Btn>
              <input
                ref={fileInputRef}
                aria-label="Upload product QR image"
                accept="image/png,image/jpeg,image/webp"
                hidden
                type="file"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (!file) return;
                  if (file.size > 5 * 1024 * 1024) {
                    setError('Select a supported image up to 5 MB.');
                    setState('error');
                    return;
                  }
                  void readerRef.current
                    .decodeImage(file)
                    .then((value) => {
                      setPayload(value);
                      return resolve(value);
                    })
                    .catch((cause) => {
                      setError(qrImageErrorMessage(cause));
                      setState('error');
                    });
                }}
              />
              <Btn
                variant="outline"
                icon={<FileImage size={16} />}
                onClick={() => fileInputRef.current?.click()}
              >
                Upload QR image
              </Btn>
              <Btn variant="outline" icon={<Camera size={16} />} onClick={() => void startCamera()}>
                Use camera
              </Btn>
            </div>
            <small className="product-trace-muted">QR image: PNG, JPEG or WebP, up to 5 MB.</small>
            <div className="product-trace-camera" hidden={!cameraActive}>
              <video ref={videoRef} muted playsInline />
              <Btn variant="outline" onClick={stopCamera}>
                Stop camera
              </Btn>
            </div>
            <small className="product-trace-muted">
              Scanning is read-only. It cannot confirm receipt or change custody.
            </small>
          </section>
        )}

        {state === 'verified' && (
          <div className="product-trace-again">
            <Btn
              variant="outline"
              icon={<RotateCcw size={15} />}
              onClick={() => {
                setResult(undefined);
                setPayload('');
                setState('idle');
              }}
            >
              Verify another product
            </Btn>
          </div>
        )}
      </div>
    </main>
  );
}

function TraceabilityRecord({ result }: { result: ProductTraceabilityResponse }) {
  const attention = result.product.status !== 'ACTIVE';
  const productStatus = credentialStatusBadge(result.product.status);
  return (
    <div className="product-trace-summary">
      <section className="product-trace-card">
        <span className="product-trace-eyebrow">{result.verificationMessage}</span>
        <h1>{result.product.name}</h1>
        <p className="product-trace-muted">{result.product.reference}</p>
        {result.product.description && (
          <p className="product-trace-muted">{result.product.description}</p>
        )}
        <Badge {...productStatus} />
        {attention && (
          <div className="product-trace-warning" style={{ marginTop: 14 }}>
            This product record requires attention: {productStatus.label.toLowerCase()}.
          </div>
        )}
        <dl className="product-trace-fields">
          <div>
            <dt>Manufacturer</dt>
            <dd>{result.product.manufacturerName}</dd>
          </div>
          {result.product.category && (
            <div>
              <dt>Category</dt>
              <dd>{result.product.category}</dd>
            </div>
          )}
          {result.product.price && (
            <div>
              <dt>Indicative price</dt>
              <dd>
                {result.product.currency ?? 'MYR'} {Number(result.product.price).toFixed(2)} /{' '}
                {result.product.unit ?? 'unit'}
              </dd>
            </div>
          )}
          {result.product.productionLocationName && (
            <div>
              <dt>Production location</dt>
              <dd>{result.product.productionLocationName}</dd>
            </div>
          )}
          <div>
            <dt>Current custody organisation</dt>
            <dd>{result.currentCustodianName}</dd>
          </div>
          <div>
            <dt>Produced</dt>
            <dd>{formatDate(result.product.producedAt)}</dd>
          </div>
          <div>
            <dt>Expires</dt>
            <dd>{formatDate(result.product.expiresAt)}</dd>
          </div>
        </dl>
        <div className="product-trace-warning">{result.disclaimer}</div>
      </section>

      <div className="product-trace-grid">
        <section className="product-trace-card">
          <h2>Custody history</h2>
          <div className="product-trace-timeline">
            {result.timeline.map((event, index) => (
              <div
                className="product-trace-event"
                key={`${event.type}-${event.timestamp}-${index}`}
              >
                <div className="product-trace-event-marker" />
                <div>
                  <strong>{event.organizationName}</strong>
                  <div className="product-trace-muted">{event.action}</div>
                  <small className="product-trace-muted">{formatDateTime(event.timestamp)} </small>
                  <Badge {...credentialStatusBadge(event.status)} size="xs" />
                </div>
              </div>
            ))}
          </div>
        </section>
        <section className="product-trace-card">
          <h2>Ingredient verification</h2>
          <p className="product-trace-muted">
            {result.credentialSummary.active} of {result.credentialSummary.total} linked credentials
            are active.
          </p>
          <div className="product-trace-ingredients">
            {result.ingredients.map((ingredient) => (
              <div className="product-trace-ingredient" key={ingredient.reference}>
                <div>
                  <strong>{ingredient.reference}</strong>
                  <div className="product-trace-muted">{ingredient.supplierName}</div>
                </div>
                <Badge
                  {...credentialStatusBadge(
                    ingredient.verified
                      ? 'VERIFIED'
                      : // An active credential on an unverified batch must not read as healthy.
                        ingredient.credentialStatus === 'ACTIVE'
                        ? 'NOT_VERIFIED'
                        : ingredient.credentialStatus,
                  )}
                />
              </div>
            ))}
          </div>
        </section>
      </div>

      {result.technical && (
        <details className="product-trace-card product-trace-technical">
          <summary>Technical details</summary>
          <dl className="product-trace-fields">
            <Tech label="Product batch ID" value={result.technical.batchId} />
            <Tech label="ProductRegistry" value={result.technical.productRegistryAddress} />
            <Tech label="Manufacturer wallet" value={result.technical.manufacturerWallet} />
            <Tech
              label="Current custodian wallet"
              value={result.technical.currentCustodianWallet}
            />
            {result.technical.transfers.flatMap((transfer, index) => [
              <Tech
                key={`transfer-${index}`}
                label={`Transfer ${index + 1} ID`}
                value={transfer.transferId}
              />,
              <Tech
                key={`dispatch-${index}`}
                label={`Dispatch ${index + 1} transaction`}
                value={transfer.dispatchTransactionHash}
              />,
              <Tech
                key={`receipt-${index}`}
                label={`Receipt ${index + 1} transaction`}
                value={transfer.receiptTransactionHash}
              />,
            ])}
          </dl>
        </details>
      )}
      <div
        className="product-trace-card"
        style={{ display: 'flex', gap: 10, alignItems: 'center' }}
      >
        <ShieldCheck color="#52edbd" />
        <span>Data was resolved read-only from the configured TraceChain contracts.</span>
      </div>
    </div>
  );
}

function Tech({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <code>{value}</code>
      </dd>
    </div>
  );
}

function traceabilityError(error: unknown) {
  if (!(error instanceof ProductTraceabilityApiError))
    return 'TraceChain could not reach the configured blockchain service. Try again.';
  return (
    {
      INVALID_PRODUCT_QR: 'This is not a valid TraceChain product QR link.',
      PRODUCT_NOT_FOUND: 'No product record was found for this batch.',
      QR_APP_MISMATCH: 'This QR belongs to a different TraceChain application.',
      QR_CHAIN_MISMATCH: 'This QR is for a different blockchain network.',
      QR_REGISTRY_MISMATCH: 'This QR references a different ProductRegistry deployment.',
      TRACEABILITY_UNAVAILABLE: 'The blockchain traceability service is temporarily unavailable.',
    }[error.code] ?? error.message
  );
}

function formatDate(timestamp: number) {
  return new Date(timestamp * 1_000).toLocaleDateString();
}
function formatDateTime(timestamp: number) {
  return new Date(timestamp * 1_000).toLocaleString();
}
