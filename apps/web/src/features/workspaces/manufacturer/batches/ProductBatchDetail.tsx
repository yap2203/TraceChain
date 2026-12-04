import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { ProductBatchCredential } from '../../../orders/ProductBatchCredential';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { useEffect, useRef, useState } from 'react';
import { beginWorkflowProgress } from '../../../blockchain/transaction-progress';
import {
  getOrders,
  saveProductPresentation,
  imageFilePayload,
  uploadProductCatalogueImage,
  type OrderRecord,
} from '../../../orders/orders.api';
import { reportError } from '../../../../components/ui/feedback';
import { CatalogueImage, CompanyAvatar } from '../../../orders/CatalogueMedia';

import { useOperationalData } from '../../../blockchain/useOperationalData';
import {
  createConfiguredProductQrPayload,
  ProductQrDisplay,
  resolveProductTraceability,
  type ProductTraceabilityResponse,
} from '../../../product-traceability';
import {
  Alert,
  Badge,
  Btn,
  Card,
  EmptyState,
  Table,
  TD,
  TechnicalDetails,
  TR,
  Modal,
  Textarea,
  Input,
} from '../../shared/ui';
import {
  chainDate,
  formatOperationalPrice,
  formatOperationalQuantity,
  hasPresentationValue,
  operationalUnit,
  recordStatuses,
  shortChainId,
} from '../../shared/operational-format';
export function ProductBatchDetail({
  batchId,
  onBack,
  onTransfer,
  onIngredientDetail,
}: {
  batchId: string;
  onBack: () => void;
  onTransfer: () => void;
  onIngredientDetail: (batchId: string) => void;
}) {
  const { data, error, loading } = useOperationalData();
  const p = data.productBatches.find(
    (x) =>
      x.batchId === batchId &&
      data.actorWallet &&
      x.manufacturer.toLowerCase() === data.actorWallet.toLowerCase(),
  );
  const productBatchId = p?.batchId;
  const [traceability, setTraceability] = useState<ProductTraceabilityResponse>();
  const [ingredients, setIngredients] = useState<OrderRecord[]>([]);
  const [storage, setStorage] = useState<OrderRecord[]>([]);
  const [locations, setLocations] = useState<OrderRecord[]>([]);
  const [listingError, setListingError] = useState('');
  const [listingLoading, setListingLoading] = useState(true);
  const [listingRevision, setListingRevision] = useState(0);
  const [editing, setEditing] = useState<{
    expectedHash: string;
    description: string;
    category: string;
    price: string;
    currency: string;
  }>();
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState('');
  const [photo, setPhoto] = useState<File>();
  const [photoError, setPhotoError] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const photoLock = useRef(false);
  useEffect(() => {
    let active = true;
    setListingLoading(true);
    setListingError('');
    void getOrders()
      .then((result) => {
        if (active) {
          setIngredients(result.catalogue);
          setLocations(result.locations ?? []);
          setStorage(
            result.catalogue.find((entry) => entry.batches?.includes(batchId))?.storageLocations ??
              [],
          );
        }
      })
      .catch(() => {
        if (active) setListingError('Product listing unavailable. Refresh to retry.');
      })
      .finally(() => {
        if (active) setListingLoading(false);
      });
    return () => {
      active = false;
    };
  }, [batchId, listingRevision]);

  useEffect(() => {
    let active = true;
    setTraceability(undefined);
    if (!productBatchId) return () => undefined;
    void Promise.resolve()
      .then(async () =>
        resolveProductTraceability(await createConfiguredProductQrPayload(productBatchId)),
      )
      .then((result) => {
        if (active) setTraceability(result);
      })
      .catch(() => {
        // The contract record remains usable when optional readable metadata is unavailable.
      });
    return () => {
      active = false;
    };
  }, [productBatchId]);

  if (error) return <Alert type="error" message={error} />;
  if (loading) return <LoadingIndicator page layout="detail" label="Reading ProductRegistry…" />;
  if (!p)
    return (
      <EmptyState
        icon={<span />}
        title="Product not found"
        sub="This product is not available to the authenticated wallet."
      />
    );
  const productName = traceability?.product.name ?? 'Registered product';
  const batchReference = traceability?.product.reference ?? 'Batch reference unavailable';
  const catalogueItem = ingredients.find((entry) => entry.batches?.includes(p.batchId));
  const catalogueBatch = catalogueItem?.batchDetails?.find(
    (entry: OrderRecord) => String(entry.batchId).toLowerCase() === p.batchId.toLowerCase(),
  );
  const productionLocationId =
    catalogueItem?.productionLocation ?? catalogueBatch?.productionLocation;
  const productionLocation =
    catalogueItem?.productionLocationName ??
    locations.find(
      (location) =>
        String(location.location).toLowerCase() ===
        String(productionLocationId ?? '').toLowerCase(),
    )?.label ??
    (productionLocationId ? shortChainId(String(productionLocationId)) : 'Not recorded');
  const unit = operationalUnit(p.unit);
  const authoritativeStorage = storage.filter((entry) => entry.available !== undefined);
  return (
    <div className="workspace-flow-page">
      <BackNavigation onClick={onBack}>Back to products</BackNavigation>
      {listingError && <Alert type="warning" message={listingError} />}
      <ProductBatchCredential batchId={batchId} />
      <div className="workspace-record-heading">
        <div className="workspace-record-heading__identity">
          <span className="workspace-record-heading__eyebrow">Finished product</span>
          <h2>{productName}</h2>
          <p>{batchReference}</p>
        </div>
        <Badge
          label={recordStatuses[p.status] ?? 'Unknown'}
          variant={p.status === 1 ? 'active' : 'pending'}
        />
        <Btn onClick={onTransfer}>Transfer Product</Btn>
        {data.actorWallet?.toLowerCase() === p.manufacturer.toLowerCase() &&
          !listingLoading &&
          !listingError && (
            <Btn
              variant="outline"
              onClick={() =>
                setEditing({
                  expectedHash: catalogueItem?.presentationHash ?? `0x${'00'.repeat(32)}`,
                  description: catalogueItem?.description ?? '',
                  category: catalogueItem?.category ?? '',
                  price: String(catalogueItem?.price ?? ''),
                  currency: catalogueItem?.currency ?? 'MYR',
                })
              }
            >
              Edit presentation
            </Btn>
          )}
      </div>
      {!listingLoading && !listingError && (
        <div className="action-row">
          <label className="ui-button ui-button--secondary ui-button--medium">
            {catalogueItem?.imagePath ? 'Replace image' : 'Add image'}
            <input
              className="sr-only"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="Product image attachment"
              disabled={photoBusy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                if (
                  !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
                  file.size > 2 * 1024 * 1024
                ) {
                  setPhotoError('Choose a PNG, JPEG or WebP image up to 2 MB.');
                  return;
                }
                setPhoto(file);
                setPhotoError('');
              }}
            />
          </label>
          {photo && (
            <>
              <span className="min-w-0 break-all">{photo.name}</span>
              <Btn
                disabled={photoBusy}
                onClick={async () => {
                  if (photoLock.current) return;
                  photoLock.current = true;
                  setPhotoBusy(true);
                  setPhotoError('');
                  const progress = beginWorkflowProgress(
                    ['Create product', 'Attach image'],
                    1,
                    'Preparing image',
                  );
                  try {
                    await uploadProductCatalogueImage(batchId, await imageFilePayload(photo));
                    setPhoto(undefined);
                    setListingRevision((value) => value + 1);
                  } catch (cause) {
                    setPhotoError(
                      'Product already created. ' +
                        reportError(
                          cause,
                          'Image attachment did not complete. Retry only this step.',
                        ),
                    );
                  } finally {
                    progress.finish();
                    photoLock.current = false;
                    setPhotoBusy(false);
                  }
                }}
              >
                Attach image
              </Btn>
            </>
          )}
          {photoError && <Alert type="error" message={photoError} />}
        </div>
      )}
      {editing && (
        <Modal
          title="Edit product presentation"
          onClose={() => {
            if (!saving) setEditing(undefined);
          }}
        >
          {editError && <Alert type="error" message={editError} />}
          <Textarea
            label="Description (optional)"
            maxLength={1000}
            value={editing.description}
            onChange={(description) => setEditing({ ...editing, description })}
            disabled={saving}
          />
          <Input
            label="Category (optional)"
            value={editing.category}
            onChange={(category) => setEditing({ ...editing, category })}
            disabled={saving}
          />
          <Input
            label="Indicative unit price (optional)"
            value={editing.price}
            onChange={(price) => setEditing({ ...editing, price })}
            disabled={saving}
          />
          <Input
            label="Currency"
            value={editing.currency}
            onChange={(currency) => setEditing({ ...editing, currency })}
            disabled={saving}
          />
          <p>
            Listing information only. Product identity, quantities, ingredients and dates stay
            unchanged.
          </p>
          <div className="action-row">
            <Btn variant="outline" disabled={saving} onClick={() => setEditing(undefined)}>
              Cancel
            </Btn>
            <Btn
              disabled={saving}
              onClick={() => {
                if (
                  editing.description.length > 1000 ||
                  !/^(?:|(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?)$/.test(editing.price) ||
                  !/^[A-Z]{3}$/.test(editing.currency)
                ) {
                  setEditError('Enter a valid description, price and three-letter currency.');
                  return;
                }
                setSaving(true);
                void saveProductPresentation(batchId, editing)
                  .then(() => {
                    setEditing(undefined);
                    setListingRevision((value) => value + 1);
                  })
                  .catch((cause) =>
                    setEditError(reportError(cause, 'The presentation could not be saved.')),
                  )
                  .finally(() => setSaving(false));
              }}
            >
              Save presentation
            </Btn>
          </div>
        </Modal>
      )}
      <Card>
        <h3>Product batch summary</h3>
        <div className="ingredient-detail__hero mb-[16px]">
          <CatalogueImage
            key={listingRevision}
            path={catalogueItem?.imagePath}
            category={catalogueItem?.category ?? 'Product'}
            alt={`${productName} product image`}
            large
          />
          <div className="ingredient-detail__summary">
            <div>
              <span className="workspace-record-heading__eyebrow">Product presentation</span>
              <h3>{productName}</h3>
              {hasPresentationValue(catalogueItem?.description) && (
                <p>{catalogueItem?.description}</p>
              )}
            </div>
          </div>
        </div>
        <div className="workspace-company-cell mb-[16px]">
          <CompanyAvatar
            name={p.manufacturerName ?? 'Verified Manufacturer'}
            logoPath={catalogueItem?.sellerLogoPath}
            size="lg"
          />
          <strong>{p.manufacturerName ?? 'Verified Manufacturer'}</strong>
        </div>
        <div className="workspace-record-facts">
          {[
            ['Batch reference', batchReference],
            ['Status', recordStatuses[p.status] ?? 'Unknown'],
            ['Category', catalogueItem?.category || 'Not provided'],
            ['Quantity produced', formatOperationalQuantity(p.totalQuantity, p.unit)],
            ['Production location', productionLocation],
            ['Produced', chainDate(p.producedAt)],
            ['Expires', chainDate(p.expiresAt)],
            [
              'Indicative unit price',
              listingLoading && !hasPresentationValue(catalogueItem?.price)
                ? 'Loading...'
                : formatOperationalPrice(catalogueItem?.currency, catalogueItem?.price, p.unit),
            ],
          ]
            .filter(
              ([label]) =>
                label !== 'Indicative unit price' ||
                listingLoading ||
                listingError ||
                hasPresentationValue(catalogueItem?.price),
            )
            .map(([l, v]) => (
              <div key={l}>
                <dt>{l}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </div>
        {authoritativeStorage.length > 0 && (
          <section className="workspace-authoritative-stock" aria-label="Authoritative stock">
            <h4>Available custody stock</h4>
            {authoritativeStorage.map((entry) => (
              <p key={`${entry.location ?? ''}:${entry.distributor ?? ''}`}>
                {entry.warehouseName ?? 'Recorded Distributor location'}:{' '}
                <strong>{formatOperationalQuantity(entry.available, p.unit)}</strong>
              </p>
            ))}
          </section>
        )}
        <TechnicalDetails
          fields={[
            { label: 'Product batch ID', value: p.batchId },
            { label: 'Manufacturer wallet', value: p.manufacturer },
            { label: 'Metadata hash', value: p.metadataHash },
            { label: 'Public CID', value: p.publicCid },
            {
              label: 'Raw on-chain unit',
              value: unit.raw || 'Not recorded',
            },
          ]}
        />
      </Card>
      <Card>
        <ProductQrDisplay
          batchId={p.batchId}
          batchReference={batchReference}
          productName={productName}
        />
      </Card>
      <Card>
        <b>Linked ingredients</b>
        <Table paginate={false} headers={['Ingredient', 'Supplier', 'Quantity', '']}>
          {p.ingredients.map((i) => (
            <TR key={i.batchId}>
              <TD>
                {ingredients.find((item) => item.batches?.includes(i.batchId))?.name ??
                  shortChainId(i.batchId)}
              </TD>
              <TD>
                <span className="workspace-company-cell">
                  <CompanyAvatar
                    name={
                      ingredients.find((item) => item.batches?.includes(i.batchId))?.sellerName ??
                      'Unavailable'
                    }
                    logoPath={
                      ingredients.find((item) => item.batches?.includes(i.batchId))?.sellerLogoPath
                    }
                    size="sm"
                  />
                  {ingredients.find((item) => item.batches?.includes(i.batchId))?.sellerName ??
                    'Unavailable'}
                </span>
              </TD>
              <TD>
                {formatOperationalQuantity(
                  i.quantity,
                  ingredients.find((item) => item.batches?.includes(i.batchId))?.unit,
                )}
              </TD>
              <TD>
                <Btn size="sm" variant="outline" onClick={() => onIngredientDetail(i.batchId)}>
                  View ingredient & request
                </Btn>
              </TD>
            </TR>
          ))}
        </Table>
      </Card>
    </div>
  );
}
