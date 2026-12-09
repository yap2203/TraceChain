import { shipmentStatusVariant } from '../../shared/shipment-status';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { PackageCheck, QrCode } from 'lucide-react';
import { useOperationalData } from '../../../blockchain/useOperationalData';
import {
  Badge,
  Btn,
  Card,
  EmptyState,
  LoadFailed,
  SectionTitle,
  Table,
  TD,
  TR,
} from '../../shared/ui';
import { chainDate, transferStatuses } from '../../shared/operational-format';
export function ReceiveProductList({
  onSelect,
  onAccept,
  onScanReceipt,
}: {
  onSelect: (id: string) => void;
  onAccept: (id: string, ref: string) => void;
  onScanReceipt?: () => void;
}) {
  const { data, error, loading, reload } = useOperationalData();
  const rows = data.transfers.filter((t) => t.direction === 'incoming' && t.status === 1);
  if (loading) return <LoadingIndicator page label="Loading records…" />;
  return (
    <div>
      <SectionTitle
        title="Receive products"
        sub="On-chain transfers awaiting receipt"
        action={
          <Btn onClick={onScanReceipt} variant="secondary" icon={<QrCode size={14} />}>
            Scan receipt QR
          </Btn>
        }
      />
      {error && <LoadFailed message={error} onRetry={() => void reload()} />}
      {rows.length === 0 ? (
        !error && (
          <EmptyState
            icon={<PackageCheck size={44} />}
            title="No incoming shipments"
            sub="Transfers from distributors will appear here."
          />
        )
      ) : (
        <Card padding="0">
          <Table headers={['Shipment', 'Product', 'Quantity', 'Dispatched', 'Status', '']}>
            {rows.map((t) => (
              <TR key={t.transferId}>
                <TD bold>From {t.senderName ?? 'Distributor'}</TD>
                <TD>Product batch</TD>
                <TD>{t.quantity}</TD>
                <TD muted>{chainDate(t.dispatchedAt)}</TD>
                <TD>
                  <Badge
                    label={transferStatuses[t.status]}
                    variant={shipmentStatusVariant(transferStatuses[t.status] ?? 'Unknown')}
                  />
                </TD>
                <TD>
                  <div className="action-row">
                    <Btn size="xs" variant="outline" onClick={() => onSelect(t.transferId)}>
                      View
                    </Btn>
                    <Btn size="xs" onClick={() => onAccept(t.transferId, t.transferId)}>
                      Receive
                    </Btn>
                  </div>
                </TD>
              </TR>
            ))}
          </Table>
        </Card>
      )}
    </div>
  );
}
