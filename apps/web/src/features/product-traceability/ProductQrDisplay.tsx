import { requirePhoneQrOrigin } from '../auth/qr-navigation';
import { reportError } from '../../components/ui/feedback';
import { Check, Clipboard, Download, Printer, QrCode } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Btn } from '../workspaces/shared/ui';
import { getProductQrConfiguration } from './product-traceability.api';

import {
  createProductQrModel,
  createQrModel,
  renderQrCanvas,
  productQrPngFilename,
  type ProductQrConfiguration,
  type ProductQrModel,
} from './product-qr';
import './product-traceability.css';

export function ProductQrDisplay({
  batchId,
  batchReference,
  configuration,
  productName,
  encodedPayload,
  labelTitle = 'Product Traceability QR',
  instruction = 'Scan with a phone camera to view the blockchain traceability record.',
}: {
  batchId: string;
  batchReference: string;
  configuration?: ProductQrConfiguration;
  productName: string;
  encodedPayload?: string;
  labelTitle?: string;
  instruction?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [loaded, setLoaded] = useState<{
    batchId: string;
    configuration?: ProductQrConfiguration;
    error?: unknown;
  }>();
  useEffect(() => {
    if (configuration || encodedPayload) return;
    let active = true;
    setLoaded({ batchId });
    void getProductQrConfiguration().then(
      (value) => {
        if (active) setLoaded({ batchId, configuration: value });
      },
      (error) => {
        if (active) setLoaded({ batchId, error });
      },
    );
    return () => {
      active = false;
    };
  }, [batchId, configuration, encodedPayload]);
  const result = useMemo(() => {
    try {
      const resolved =
        configuration ?? (loaded?.batchId === batchId ? loaded.configuration : undefined);
      if (!encodedPayload && !resolved) {
        if (loaded?.batchId === batchId && loaded.error) throw loaded.error;
        return { loading: true };
      }
      if (encodedPayload) requirePhoneQrOrigin(new URL(encodedPayload).origin);
      return {
        model: encodedPayload
          ? createQrModel(encodedPayload)
          : createProductQrModel(batchId, resolved!),
      };
    } catch (error) {
      return {
        error: reportError(error, 'The product QR could not be created.'),
      };
    }
  }, [batchId, configuration, encodedPayload, loaded]);
  if (result.loading)
    return (
      <div className="product-qr-label" role="status">
        Loading product QR…
      </div>
    );
  if (!result.model)
    return (
      <div className="product-trace-error" role="alert">
        <QrCode aria-hidden="true" /> {result.error}
      </div>
    );
  const model = result.model;
  return (
    <section className="product-qr-label" aria-label={labelTitle}>
      <div>
        <span className="product-trace-eyebrow">TraceChain</span>
        <h3>{labelTitle}</h3>
        <div className="product-qr-identity">
          <strong>{productName || 'Registered product'}</strong>
          <span>{batchReference || 'Batch reference unavailable'}</span>
        </div>
      </div>
      <QrSvg model={model} delivery={!!encodedPayload} />
      <p>{instruction}</p>
      <div className="product-qr-actions">
        <a href={model.payload} target="_blank" rel="noopener noreferrer">
          Open link
        </a>
        <Btn
          icon={<Download size={15} />}
          onClick={() => downloadPng(model, batchReference, !!encodedPayload)}
        >
          Download PNG
        </Btn>
        <Btn
          variant="outline"
          icon={copied ? <Check size={15} /> : <Clipboard size={15} />}
          onClick={() => {
            void navigator.clipboard.writeText(model.payload).then(() => setCopied(true));
          }}
        >
          {copied ? 'Copied' : 'Copy link'}
        </Btn>
        <Btn variant="outline" icon={<Printer size={15} />} onClick={() => window.print()}>
          Print label
        </Btn>
      </div>
      <small>
        {encodedPayload
          ? 'Contains only version, chain, Orders registry address and request ID. Scanning alone does not confirm receipt.'
          : 'Contains only version, chain, ProductRegistry address, and product batch ID.'}
      </small>
    </section>
  );
}

function QrSvg({ model, delivery }: { model: ProductQrModel; delivery?: boolean }) {
  const size = model.modules.length;
  return (
    <svg
      className="product-qr-svg"
      aria-label={
        delivery
          ? 'TraceChain ingredient delivery QR code'
          : 'TraceChain product traceability QR code'
      }
      role="img"
      viewBox={`-4 -4 ${size + 8} ${size + 8}`}
    >
      <rect x="-4" y="-4" width={size + 8} height={size + 8} fill="#fff" />
      {model.modules.flatMap((row, rowIndex) =>
        row.map((dark, columnIndex) =>
          dark ? (
            <rect
              key={`${rowIndex}-${columnIndex}`}
              x={columnIndex}
              y={rowIndex}
              width="1"
              height="1"
              fill="#07111f"
            />
          ) : null,
        ),
      )}
    </svg>
  );
}

function downloadPng(model: ProductQrModel, batchReference: string, delivery = false) {
  const canvas = renderQrCanvas(model, document.createElement('canvas'));
  const link = document.createElement('a');
  link.download = delivery
    ? productQrPngFilename(batchReference).replace(
        'tracechain-product-',
        'tracechain-ingredient-delivery-',
      )
    : productQrPngFilename(batchReference);
  link.href = canvas.toDataURL('image/png');
  link.click();
}
