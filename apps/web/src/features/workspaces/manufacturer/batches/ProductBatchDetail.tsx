import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, FileText, ImagePlus, Pencil, Upload } from 'lucide-react';
import { beginWorkflowProgress } from '../../../blockchain/transaction-progress';
import {
  getOrders,
  getProductBatch,
  getProductPresentation,
  type ProductPresentationRecord,
  saveProductPresentation,
  imageFilePayload,
  uploadProductCatalogueImage,
  type OrderRecord,
} from '../../../orders/orders.api';
import { reportError } from '../../../../components/ui/feedback';
import { CatalogueImage, CompanyAvatar } from '../../../orders/CatalogueMedia';
import { ProductBatchCredential } from '../../../orders/ProductBatchCredential';

import { useOperationalData } from '../../../blockchain/useOperationalData';
import { pendingMinBlock } from '../../../blockchain/min-block';
import { reconcileRecord } from '../../../blockchain/reconcile-record';
import { authRequestScope } from '../../../auth/auth-request-scope';
import {
  createConfiguredProductQrPayload,
  resolveProductTraceability,
  type ProductTraceabilityResponse,
} from '../../../product-traceability';
import '../../supplier/batches/ingredients.css';
import '../../supplier/batches/batch-detail.css';
import { Facts, Section } from '../../supplier/batches/IngredientBatchDetail';
import {
  Alert,
  Badge,
  Btn,
  EmptyState,
  InventoryFact as Fact,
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

const ZERO_HASH = `0x${'00'.repeat(32)}`;
type PresentationValues = Record<'description' | 'category' | 'price' | 'currency', string>;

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
  const listed = data.productBatches.find(
    (x) =>
      x.batchId === batchId &&
      data.actorWallet &&
      x.manufacturer.toLowerCase() === data.actorWallet.toLowerCase(),
  );
  const [fetched, setFetched] = useState<Awaited<ReturnType<typeof getProductBatch>>>();
  // The server returns this record to its Manufacturer only.
  const single = fetched?.productBatch.batchId === batchId ? fetched.productBatch : undefined;
  const p = listed ?? single;
  const productBatchId = p?.batchId;
  // A product created moments ago may be missing from the list, so read that one record.
  const [searching, setSearching] = useState(() => pendingMinBlock() !== undefined);
  const [searchError, setSearchError] = useState('');
  const found = Boolean(p);
  useEffect(() => {
    if (!searching) return;
    if (found) return setSearching(false);
    const controller = new AbortController();
    const ownerScope = authRequestScope();
    let missing = false;
    void reconcileRecord(
      `product-batch:${batchId}`,
      (signal) =>
        getProductBatch(batchId, signal).catch((cause) => {
          missing = cause.code === 'BATCH_NOT_FOUND';
          if (missing) Object.assign(cause, { status: 409, code: 'PRODUCT_BATCH_PENDING' });
          throw cause;
        }),
      controller.signal,
      { pendingCode: 'PRODUCT_BATCH_PENDING', message: 'The product is not visible yet.' },
    )
      .then((result) => {
        if (ownerScope === authRequestScope()) setFetched(result);
      })
      .catch(() => {
        if (!controller.signal.aborted && !missing)
          setSearchError('Could not load this product. Refresh the page to try again.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearching(false);
      });
    return () => controller.abort();
  }, [searching, found, batchId]);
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
  const [signedOpen, setSignedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState('');
  // A confirmed media change that a listing may still trail, named by the hashes it replaced.
  const [saved, setSaved] = useState<{
    batchId: string;
    values: Partial<ProductPresentationRecord>;
    replaced: string[];
  }>();
  const [uploaded, setUploaded] = useState<{ batchId: string; path: string }>();
  const listingFor = useRef<string | undefined>(undefined);
  const [photo, setPhoto] = useState<File>();
  const [photoError, setPhotoError] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const photoLock = useRef(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    const ownerScope = authRequestScope();
    // A reload after a save keeps the page in place; only a first read has nothing to show yet.
    if (listingFor.current !== batchId) setListingLoading(true);
    setListingError('');
    void getOrders()
      .then((result) => {
        if (active && ownerScope === authRequestScope()) {
          listingFor.current = batchId;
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

  if (error && !single) return <Alert type="error" message={error} />;
  if (!p && searchError) return <Alert type="error" message={searchError} />;
  if (!p && (loading || searching))
    return <LoadingIndicator page layout="detail" label="Loading product batch…" />;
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
  const listedItem = ingredients.find((entry) => entry.batches?.includes(p.batchId));
  const listingStale =
    saved?.batchId === p.batchId &&
    saved.replaced.includes(listedItem?.presentationHash ?? ZERO_HASH);
  const catalogueItem: OrderRecord | undefined = listingStale
    ? { ...listedItem, ...saved.values }
    : listedItem;
  const mediaHash: string = catalogueItem?.presentationHash ?? ZERO_HASH;
  // Neither the listing nor the single read has shown the new hash yet.
  const awaitingRecord = saved?.batchId === p.batchId && saved.replaced.includes(mediaHash);
  const imagePath: string | undefined =
    catalogueItem?.imagePath ?? (uploaded?.batchId === p.batchId ? uploaded.path : undefined);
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
  const credentialActive = p.status === 1;
  const authoritativeStorage = storage.filter((entry) => entry.available !== undefined);

  // The image and the presentation share one record, so either change replaces its hash.
  const markReplaced = (hash: string, values?: PresentationValues) =>
    setSaved((current) => {
      const kept = current?.batchId === batchId ? current : undefined;
      // The hash read for an earlier change is now replaced too.
      const { presentationHash: _replaced, ...earlier } = kept?.values ?? {};
      return {
        batchId,
        values: { ...earlier, ...values },
        replaced: [...(kept?.replaced ?? []), hash],
      };
    });

  /** Reads this one product for the new hash and image, ahead of the listing. */
  const readPresentation = async () => {
    const ownerScope = authRequestScope();
    try {
      const record = await getProductPresentation(batchId);
      if (ownerScope !== authRequestScope()) return;
      setSaved((current) =>
        current?.batchId !== batchId || current.replaced.includes(record.presentationHash)
          ? current
          : {
              ...current,
              values: {
                presentationHash: record.presentationHash,
                description: record.description ?? '',
                category: record.category ?? '',
                price: record.price ?? '',
                currency: record.currency,
                imagePath: record.imagePath,
              },
            },
      );
    } catch {
      // The change is confirmed; editing stays held until a later read carries the new hash.
    }
  };

  const handleUploadPhoto = async () => {
    if (!photo || photoLock.current) return;
    photoLock.current = true;
    setPhotoBusy(true);
    setPhotoError('');
    const progress = beginWorkflowProgress(
      ['Create product', 'Attach image'],
      1,
      'Preparing image',
    );
    const ownerScope = authRequestScope();
    try {
      const result = await uploadProductCatalogueImage(batchId, await imageFilePayload(photo));
      if (ownerScope !== authRequestScope()) return;
      setPhoto(undefined);
      // A replaced image keeps its path and reloads itself.
      if (!imagePath) setUploaded({ batchId, path: result.image.path });
      if (result.transacted) {
        markReplaced(mediaHash);
        void readPresentation();
        setListingRevision((value) => value + 1);
      }
    } catch (cause) {
      setPhotoError(
        'Product already created. ' +
          reportError(cause, 'Image attachment did not complete. Retry only this step.'),
      );
    } finally {
      progress.finish();
      photoLock.current = false;
      setPhotoBusy(false);
    }
  };

  if (signedOpen)
    return (
      <div className="batch-detail">
        <BackNavigation onClick={() => setSignedOpen(false)}>Back to product</BackNavigation>
        <header className="batch-detail__header">
          <div>
            <h2>{productName}</h2>
            <p>
              Batch {batchReference}
              {catalogueItem?.category ? ` · ${catalogueItem.category}` : ''}
            </p>
          </div>
          <Badge
            label={recordStatuses[p.status] ?? 'Unknown'}
            variant={p.status === 1 ? 'active' : 'pending'}
          />
        </header>
        <div className="batch-detail__layout">
          <div className="batch-detail__main">
            <Section title="Batch details">
              <Facts
                rows={[
                  ['Product', productName],
                  ['Batch reference', batchReference],
                  ['Manufacturer', p.manufacturerName ?? 'Verified Manufacturer'],
                  ['Quantity produced', formatOperationalQuantity(p.totalQuantity, p.unit)],
                  ['Production date', chainDate(p.producedAt)],
                  ['Expiry date', chainDate(p.expiresAt)],
                  ['Production location', productionLocation],
                ]}
              />
            </Section>
          </div>
          <aside className="batch-detail__aside">
            <Section title="Privacy">
              <TechnicalDetails
                fields={[
                  { label: 'Product batch ID', value: p.batchId },
                  { label: 'Manufacturer wallet', value: p.manufacturer },
                  { label: 'Metadata hash', value: p.metadataHash },
                  { label: 'Public CID', value: p.publicCid },
                ]}
              />
            </Section>
          </aside>
        </div>
      </div>
    );

  return (
    <section className="ingredient-detail-page" aria-label={productName}>
      <BackNavigation onClick={onBack}>Back to products</BackNavigation>
      {listingError && <Alert type="warning" message={listingError} />}
      <div className="ingredient-detail">
        <div className="ingredient-detail__hero">
          <CatalogueImage
            key={listingRevision}
            path={imagePath}
            category={catalogueItem?.category ?? 'Product'}
            alt={`${productName} product image`}
            large
          />
          <div className="ingredient-detail__summary">
            <div className="ingredient-card__meta">
              <Badge
                label={recordStatuses[p.status] ?? 'Unknown'}
                variant={p.status === 1 ? 'active' : 'pending'}
              />
              <Badge
                label={credentialActive ? 'Credential active' : 'Credential unavailable'}
                variant={credentialActive ? 'verified' : 'pending'}
              />
            </div>
            <div>
              <h2>{productName}</h2>
              <p>{[batchReference, catalogueItem?.category].filter(Boolean).join(' · ')}</p>
              <p>
                Manufacturer: <span>{p.manufacturerName ?? 'Verified Manufacturer'}</span>
              </p>
            </div>
            <div className="ingredient-detail__actions">
              <button
                type="button"
                className="ingredient-detail__link"
                onClick={() => setSignedOpen(true)}
              >
                <FileText size={15} aria-hidden="true" /> Signed details & certificates
              </button>
              <button type="button" className="ingredient-detail__link" onClick={onTransfer}>
                <ArrowRightLeft size={15} aria-hidden="true" /> Send to custody
              </button>
            </div>
          </div>
        </div>

        <ProductBatchCredential batchId={batchId} />

        <div className="ingredient-detail__facts">
          <section>
            <h4>Stock</h4>
            <dl>
              <Fact
                label="Quantity produced"
                value={formatOperationalQuantity(p.totalQuantity, p.unit)}
              />
              {authoritativeStorage.map((entry) => (
                <Fact
                  key={`${entry.location ?? ''}:${entry.distributor ?? ''}`}
                  label={entry.warehouseName ?? 'Recorded Distributor location'}
                  value={formatOperationalQuantity(entry.available, p.unit)}
                />
              ))}
            </dl>
          </section>
          <section>
            <h4>Dates and location</h4>
            <dl>
              <Fact label="Produced" value={chainDate(p.producedAt)} />
              <Fact label="Expires" value={chainDate(p.expiresAt)} />
              <Fact label="Production location" value={productionLocation} />
            </dl>
          </section>
          {(listingLoading ||
            listingError ||
            hasPresentationValue(catalogueItem?.price) ||
            hasPresentationValue(catalogueItem?.description) ||
            hasPresentationValue(catalogueItem?.category)) && (
            <section>
              <h4>Presentation</h4>
              <dl>
                {(listingLoading || listingError || hasPresentationValue(catalogueItem?.price)) && (
                  <Fact
                    label="Indicative unit price"
                    value={
                      listingLoading && !hasPresentationValue(catalogueItem?.price)
                        ? 'Loading...'
                        : formatOperationalPrice(
                            catalogueItem?.currency,
                            catalogueItem?.price,
                            p.unit,
                          )
                    }
                  />
                )}
                {hasPresentationValue(catalogueItem?.category) && (
                  <Fact label="Category" value={catalogueItem?.category ?? ''} />
                )}
                {hasPresentationValue(catalogueItem?.description) && (
                  <Fact label="Description" value={catalogueItem?.description ?? ''} />
                )}
              </dl>
            </section>
          )}
        </div>

        {!listingLoading && !listingError && (
          <section className="ingredient-image-manager" aria-labelledby="product-image-title">
            <div>
              <h4 id="product-image-title">Product image</h4>
              <p>{photo ? `Selected: ${photo.name}` : 'PNG, JPEG or WebP, up to 2 MB.'}</p>
            </div>
            <div className="ingredient-image-manager__actions">
              <input
                ref={photoInputRef}
                className="sr-only"
                tabIndex={-1}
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
              <Btn
                size="sm"
                variant="outline"
                icon={<ImagePlus size={15} />}
                disabled={photoBusy}
                onClick={() => photoInputRef.current?.click()}
              >
                {photo ? 'Choose another' : 'Choose image'}
              </Btn>
              <Btn
                size="sm"
                icon={<Upload size={15} />}
                disabled={photoBusy || !photo}
                onClick={() => void handleUploadPhoto()}
              >
                {imagePath ? 'Change image' : 'Upload image'}
              </Btn>
            </div>
          </section>
        )}
        {photoError && <Alert type="error" message={photoError} />}

        {!listingLoading && !listingError && (
          <div className="ingredient-modal-actions">
            <Btn
              variant="outline"
              icon={<Pencil size={14} />}
              disabled={awaitingRecord}
              onClick={() =>
                setEditing({
                  expectedHash: mediaHash,
                  description: catalogueItem?.description ?? '',
                  category: catalogueItem?.category ?? '',
                  price: String(catalogueItem?.price ?? ''),
                  currency: catalogueItem?.currency ?? 'MYR',
                })
              }
            >
              Edit presentation
            </Btn>
            {awaitingRecord && (
              <>
                <span role="status">Saved. Editing opens once the record updates.</span>
                <Btn
                  variant="ghost"
                  onClick={() => {
                    void readPresentation();
                    setListingRevision((value) => value + 1);
                  }}
                >
                  Refresh
                </Btn>
              </>
            )}
          </div>
        )}

        {p.ingredients.length > 0 && (
          <section className="ingredient-detail__custody" aria-label="Linked ingredients">
            <h4>Linked ingredients</h4>
            <div className="hidden md:block w-full overflow-x-auto">
              <Table paginate={false} headers={['Ingredient', 'Supplier', 'Quantity', 'Action']}>
                {p.ingredients.map((i) => (
                  <TR key={i.batchId} onClick={() => onIngredientDetail(i.batchId)}>
                    <TD>
                      {ingredients.find((item) => item.batches?.includes(i.batchId))?.name ??
                        shortChainId(i.batchId)}
                    </TD>
                    <TD>
                      <span className="workspace-company-cell">
                        <CompanyAvatar
                          name={
                            ingredients.find((item) => item.batches?.includes(i.batchId))
                              ?.sellerName ?? 'Unavailable'
                          }
                          logoPath={
                            ingredients.find((item) => item.batches?.includes(i.batchId))
                              ?.sellerLogoPath
                          }
                          size="sm"
                        />
                        {ingredients.find((item) => item.batches?.includes(i.batchId))
                          ?.sellerName ?? 'Unavailable'}
                      </span>
                    </TD>
                    <TD>
                      {formatOperationalQuantity(
                        i.quantity,
                        ingredients.find((item) => item.batches?.includes(i.batchId))?.unit,
                      )}
                    </TD>
                    <TD>
                      <div className="flex justify-end">
                        <Btn
                          size="sm"
                          variant="outline"
                          onClick={(event) => {
                            event.stopPropagation();
                            onIngredientDetail(i.batchId);
                          }}
                        >
                          View ingredient &amp; request
                        </Btn>
                      </div>
                    </TD>
                  </TR>
                ))}
              </Table>
            </div>
            <ul className="md:hidden">
              {p.ingredients.map((i) => {
                const ing = ingredients.find((item) => item.batches?.includes(i.batchId));
                return (
                  <li
                    key={i.batchId}
                    role="button"
                    tabIndex={0}
                    className="cursor-pointer flex-wrap items-center"
                    onClick={() => onIngredientDetail(i.batchId)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onIngredientDetail(i.batchId);
                      }
                    }}
                  >
                    <span>
                      <strong>{ing?.name ?? shortChainId(i.batchId)}</strong>
                      <small>{ing?.sellerName ?? 'Unavailable'}</small>
                    </span>
                    <span>
                      {formatOperationalQuantity(i.quantity, ing?.unit)}
                      <small style={{ color: 'var(--c-teal)' }}>View ingredient →</small>
                    </span>
                  </li>
                );
              })}
            </ul>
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
      </div>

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
                const ownerScope = authRequestScope();
                const { expectedHash, ...values } = editing;
                void saveProductPresentation(batchId, editing)
                  .then(({ transacted }) => {
                    if (ownerScope !== authRequestScope()) return;
                    setEditing(undefined);
                    setEditError('');
                    // An unchanged save needs no transaction and keeps its hash.
                    if (transacted) {
                      markReplaced(expectedHash, values);
                      void readPresentation();
                    }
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
    </section>
  );
}
