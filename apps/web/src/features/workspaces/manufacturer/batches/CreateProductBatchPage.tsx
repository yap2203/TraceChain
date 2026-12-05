import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { AsyncFieldStatus } from '../../../../components/ui/AsyncFieldStatus';
import { beginWorkflowProgress } from '../../../blockchain/transaction-progress';
import { formatLocationLabel } from '../../../orders/location-format';
import { RequiredMarker } from '../../../../components/ui/RequiredLabel';
import { reportError } from '../../../../components/ui/feedback';
import { useEffect, useRef, useState } from 'react';
import { apiBase, failRequest } from '../../../orders/order-credential.api';
import type { PreparedTransaction } from '../../../blockchain/blockchain.api';

import {
  listProductionIngredients,
  prepareProduct,
  type ProductionIngredient,
} from '../../../production-flow/production-flow.api';
import {
  completePreparedWorkflow,
  submitProductionTransaction,
  WorkflowRefreshPendingError,
} from '../../../production-flow/production-flow.transaction';
import {
  Alert,
  Badge,
  Btn,
  Card,
  Input,
  SelectField,
  StepProgress,
  T,
  Textarea,
  TechnicalDetails,
} from '../../shared/ui';
import { registeredIngredientQuantity, ingredientUnitOptions } from './ingredient-quantities';
import { shortChainId } from '../../shared/operational-format';
import {
  getOrders,
  imageFilePayload,
  uploadProductCatalogueImage,
} from '../../../orders/orders.api';
import {
  textError,
  quantityError,
  referenceError,
  batchDateErrors,
} from '../../../validation/form-validation';

type ProductPreparationInput = Parameters<typeof prepareProduct>[0];
type IngredientBalance = { batchId: string; remaining: string; unit: string };
type SubmittedProduct = {
  batchId?: string;
  batchReference: string;
  ingredientBalances: IngredientBalance[];
  imageFile?: File;
  producedAt: string;
  productName: string;
  request: ProductPreparationInput;
};

export function CreateProductBatch({
  onBack,
  onViewProduct,
  onCreated,
  resumeBatchId,
}: {
  onBack: () => void;
  onViewProduct: (batchId: string) => void;
  onCreated?: (batchId: string) => void;
  resumeBatchId?: string;
}) {
  const [step, setStep] = useState(0);
  const [recoveredBatchId] = useState(resumeBatchId);
  const submissionLock = useRef(false);
  const [locationsLoading, setLocationsLoading] = useState(true);
  const [locationsError, setLocationsError] = useState('');
  const [locationAttempt, retryLocations] = useState(0);
  const [stockAttempt, retryStock] = useState(0);
  const [focusField, setFocusField] = useState('');
  const [focusRequest, setFocusRequest] = useState(0);
  const wizardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusRequest) return;
    const panel = wizardRef.current?.querySelector(`[data-product-step="${step}"]`);
    const control = Array.from(
      panel?.querySelectorAll<HTMLElement>(
        'input:not([hidden]),select,textarea,[data-focus-field]',
      ) ?? [],
    ).find(
      (element) =>
        !!focusField &&
        (element.getAttribute('data-focus-field') === focusField ||
          element.getAttribute('aria-label') === focusField ||
          element.closest('label')?.textContent?.trim().startsWith(focusField)),
    );
    (control ?? panel?.querySelector<HTMLElement>('h3'))?.focus();
  }, [step, focusField, focusRequest]);
  const [ingredients, setIngredients] = useState<ProductionIngredient[]>([]);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [ingredientUnits, setIngredientUnits] = useState<Record<string, string>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const [stockLoading, setStockLoading] = useState(true);
  const [stockError, setStockError] = useState('');
  const [confirmedStock, setConfirmedStock] = useState<ProductionIngredient[]>([]);
  const [locations, setLocations] = useState<
    { location: string; label: string; address?: string }[]
  >([]);
  const [productionLocation, setProductionLocation] = useState('');
  const [productName, setProductName] = useState('');
  const [batchReference, setBatchReference] = useState('');
  const [category, setCategory] = useState('');
  const [origin, setOrigin] = useState('');
  const [description, setDescription] = useState('');
  const [quantity, setQuantity] = useState('');
  const [price, setPrice] = useState('');
  const [currency, setCurrency] = useState('MYR');
  const [imageFile, setImageFile] = useState<File>();
  const [imagePreview, setImagePreview] = useState('');
  const [imageError, setImageError] = useState('');
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [unit, setUnit] = useState('each');
  const [producedAt, setProducedAt] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [credentialWarning, setCredentialWarning] = useState('');
  const [presentationWarning, setPresentationWarning] = useState('');
  const [refreshPending, setRefreshPending] = useState<SubmittedProduct>();
  const [createdProduct, setCreatedProduct] = useState<{
    actorWallet?: string;
    production?: { location: string; recordedAt: number };
    producedAt?: string;
    batchId: string;
    batchReference: string;
    ingredientBalances: IngredientBalance[];
    locationName: string;
    output: string;
    productName: string;
  }>();

  useEffect(() => {
    if (!imageFile) {
      setImagePreview('');
      return;
    }
    const preview = URL.createObjectURL(imageFile);
    setImagePreview(preview);
    return () => URL.revokeObjectURL(preview);
  }, [imageFile]);

  useEffect(() => {
    if (recoveredBatchId) return;
    let active = true;
    setLocationsLoading(true);
    setLocationsError('');
    void getOrders()
      .then((result) => {
        if (!active) return;
        setNames(
          Object.fromEntries(
            result.catalogue.flatMap((item) =>
              item.batches.map((batchId: string) => [batchId, item.name]),
            ),
          ),
        );
        setLocations(
          result.locations
            .filter((location) => location.company.toLowerCase() === result.actor.toLowerCase())
            .map((location) => ({
              location: location.location,
              label: location.label ?? location.location,
              address: location.address,
            })),
        );
      })
      .catch(() => {
        if (active) setLocationsError('Locations could not be loaded.');
      })
      .finally(() => {
        if (active) setLocationsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [locationAttempt]);
  useEffect(() => {
    if (recoveredBatchId) return;
    let active = true;
    setStockLoading(true);
    setStockError('');
    void listProductionIngredients(productionLocation || undefined, 'production')
      .then((result) => {
        if (active)
          setIngredients(result.batches.filter((batch) => BigInt(batch.availableQuantity) > 0n));
      })
      .catch((cause) => {
        if (active) setStockError(reportError(cause, 'Could not load received stock.'));
      })
      .finally(() => {
        if (active) setStockLoading(false);
      });
    return () => {
      active = false;
    };
  }, [productionLocation, stockAttempt]);

  const selections = ingredients
    .filter((ingredient) => selected[ingredient.batchId])
    .map((ingredient) => {
      const converted = registeredIngredientQuantity(
        amounts[ingredient.batchId] ?? '',
        ingredientUnits[ingredient.batchId] ?? ingredient.unit,
        ingredient.unit,
      );
      const excess =
        converted.quantity !== undefined &&
        BigInt(converted.quantity) > BigInt(ingredient.availableQuantity);
      return {
        ingredient,
        quantity: converted.quantity,
        error:
          converted.error ??
          (excess ? 'Amount exceeds received stock at this location.' : undefined),
      };
    });
  const links = selections
    .filter((entry) => entry.quantity && !entry.error)
    .map((entry) => ({ batchId: entry.ingredient.batchId, quantity: entry.quantity! }));
  const productNameError = productName ? textError(productName, 'Product name', 160) : '';
  const batchReferenceError = batchReference ? referenceError(batchReference) : '';
  const outputQuantityError = quantity ? quantityError(quantity) : '';
  const priceError =
    price && !/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/.test(price)
      ? 'Enter a non-negative unit price with at most two decimal places.'
      : '';
  const dates = batchDateErrors(producedAt, expiresAt);
  const showDates = Boolean(producedAt && expiresAt);
  const stepIssue = (page: number): { field: string; message: string } | undefined => {
    const invalidIngredient = selections.find((entry) => entry.error);
    const checks: [string, string | undefined][] =
      page === 0
        ? [
            ['Product name', textError(productName, 'Product name', 160)],
            ['Product batch reference', referenceError(batchReference)],
            ['Quantity produced', quantityError(quantity)],
            [
              'Custom product unit',
              textError(unit, 'Unit', 31) ||
                (!/^[A-Za-z0-9._/-]+$/.test(unit.trim())
                  ? 'Unit contains unsupported characters.'
                  : ''),
            ],
            ['Production date', !producedAt ? 'Enter a production date.' : dates.produced],
            ['Expiry date', !expiresAt ? 'Enter an expiry date.' : dates.expiry],
          ]
        : page === 1
          ? [
              [
                'Production stock location',
                locationsLoading
                  ? 'Wait for locations to finish loading.'
                  : locationsError ||
                    (!productionLocation ||
                    !locations.some((location) => location.location === productionLocation)
                      ? 'Select the receiving / production location holding your ingredients.'
                      : ''),
              ],
              ['Product category', category ? textError(category, 'Category', 100) : ''],
              [
                'Country of manufacture',
                origin ? textError(origin, 'Country of manufacture', 120) : '',
              ],
              [
                'Product description',
                description ? textError(description, 'Description', 1000) : '',
              ],
              ['Indicative price', priceError],
              [
                'Currency code',
                price && !/^[A-Z]{3}$/.test(currency) ? 'Enter a three-letter currency code.' : '',
              ],
              ['Product image', imageError],
            ]
          : [
              ['', stockLoading ? 'Wait for ingredient stock to finish loading.' : stockError],
              [
                invalidIngredient
                  ? `Quantity to use for ${names[invalidIngredient.ingredient.batchId] ?? shortChainId(invalidIngredient.ingredient.batchId)}`
                  : '',
                invalidIngredient?.error,
              ],
              [
                '',
                !links.length || links.length > 50
                  ? 'Select between 1 and 50 valid ingredient batches.'
                  : '',
              ],
            ];
    const failed = checks.find(([, message]) => !!message);
    return failed ? { field: failed[0], message: failed[1]! } : undefined;
  };
  const navigateStep = (target: number) => {
    if (busy) return;
    if (target > step)
      for (let page = 0; page < target; page++) {
        const issue = stepIssue(page);
        if (issue) {
          setStep(page);
          setError(issue.message);
          setFocusField(issue.field);
          setFocusRequest((value) => value + 1);
          return;
        }
      }
    setError('');
    setFocusField('');
    setStep(target);
  };
  const refreshStock = async (location: string) => {
    try {
      setConfirmedStock((await listProductionIngredients(location, 'production')).batches);
      setStockError('');
    } catch {
      setStockError(
        'Product creation succeeded, but the updated stock could not be loaded. Refresh before creating another product.',
      );
    }
  };
  const registerProductCredential = async (batchId: string, actorWallet?: string) => {
    if (!actorWallet) return;
    const response = await fetch(
      `${apiBase}/api/product-batch-credentials/${encodeURIComponent(batchId)}/prepare`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    if (!response.ok) {
      await failRequest(response, 'Product credential registration could not be prepared.');
    }
    const prepared = (await response.json()) as {
      state: string;
      transaction?: PreparedTransaction;
    };
    if (prepared.state === 'REGISTRATION_REQUIRED' && prepared.transaction) {
      await submitProductionTransaction(prepared.transaction, actorWallet);
    }
  };
  const showCreatedProduct = async (
    result: {
      actorWallet?: string;
      batchId?: string;
      production?: { location: string; recordedAt: number };
    },
    submitted: SubmittedProduct,
    outer?: ReturnType<typeof beginWorkflowProgress>,
  ) => {
    if (!result.batchId)
      throw new Error('The confirmed product did not include its on-chain batch ID.');
    onCreated?.(result.batchId);
    const steps = [
      'Create product',
      'Register product credential',
      ...(submitted.imageFile ? ['Attach image'] : []),
    ];
    const flow = outer ?? beginWorkflowProgress(steps, 1, 'Registering product credential');
    if (outer) outer.advance('Registering product credential');
    try {
      if (result.actorWallet) {
        try {
          await registerProductCredential(result.batchId, result.actorWallet);
          setCredentialWarning('');
        } catch (cause) {
          setCredentialWarning(
            (cause as { code?: string }).code === 'REJECTED'
              ? 'Product created. Complete Product Batch VC registration below.'
              : 'Product created. ' +
                  reportError(
                    cause,
                    'Product credential registration did not complete. Retry only this step.',
                  ),
          );
        }
      }
      if (submitted.imageFile) {
        flow.advance('Preparing image');
        try {
          await uploadProductCatalogueImage(
            result.batchId,
            await imageFilePayload(submitted.imageFile),
          );
          setPresentationWarning('');
        } catch (cause) {
          setPresentationWarning(
            (cause as { code?: string }).code === 'REJECTED'
              ? 'Product created. Add the image later from product details.'
              : 'Product already created. ' +
                  reportError(
                    cause,
                    'Image attachment did not complete; retry the image step or add it from product details.',
                  ),
          );
        }
      }
      flow.finish();
      setCreatedProduct({
        ...(result.actorWallet ? { actorWallet: result.actorWallet } : {}),
        production: result.production,
        producedAt: submitted.producedAt,
        batchId: result.batchId,
        batchReference: submitted.batchReference,
        ingredientBalances: submitted.ingredientBalances,
        locationName:
          locations.find((entry) => entry.location === submitted.request.productionLocation)
            ?.label ?? 'Recorded production location',
        output: `${submitted.request.quantity} ${submitted.request.unit}`,
        productName: submitted.productName,
      });
      setRefreshPending(undefined);
      await refreshStock(submitted.request.productionLocation ?? '');
    } finally {
      flow.finish();
    }
  };
  const submit = async () => {
    if (busy || submissionLock.current || step !== 3) return;
    for (let page = 0; page < 3; page++) {
      const issue = stepIssue(page);
      if (issue) {
        setStep(page);
        setError(issue.message);
        setFocusField(issue.field);
        setFocusRequest((value) => value + 1);
        return;
      }
    }
    const submittedProductName = productName.trim();
    const submittedBatchReference = batchReference.trim();
    const selectedLocation = locations.find((entry) => entry.location === productionLocation);
    const request: ProductPreparationInput = {
      ...(productionLocation ? { productionLocation } : {}),
      ...(selectedLocation?.label ? { productionLocationName: selectedLocation.label } : {}),
      batchReference: submittedBatchReference,
      category: category.trim(),
      origin: origin.trim(),
      description: description.trim(),
      ...(price ? { price, currency } : {}),
      expiresAt: new Date(`${expiresAt}T23:59:59`).toISOString(),
      ingredientLinks: links,
      privateMetadata: { productName: submittedProductName, category },
      producedAt: new Date(`${producedAt}T00:00:00`).toISOString(),
      productName: submittedProductName,
      quantity,
      unit,
    };
    const submitted: SubmittedProduct = {
      batchReference: submittedBatchReference,
      ...(imageFile ? { imageFile } : {}),
      ingredientBalances: links.map((link) => {
        const ingredient = ingredients.find((item) => item.batchId === link.batchId)!;
        return {
          batchId: link.batchId,
          remaining: (BigInt(ingredient.availableQuantity) - BigInt(link.quantity)).toString(),
          unit: ingredient.unit,
        };
      }),
      producedAt,
      productName: submittedProductName,
      request,
    };
    submissionLock.current = true;
    setBusy(true);
    setError('');
    const progress = beginWorkflowProgress(
      [
        'Create product',
        'Register product credential',
        ...(submitted.imageFile ? ['Attach image'] : []),
      ],
      0,
      'Preparing product',
    );
    try {
      const result = await completePreparedWorkflow(() => prepareProduct(request));
      await showCreatedProduct(result, submitted, progress);
    } catch (cause) {
      if (cause instanceof WorkflowRefreshPendingError) {
        const prepared = cause.prepared as { batchId?: string } | undefined;
        if (prepared?.batchId) onCreated?.(prepared.batchId);
        setRefreshPending({ ...submitted, batchId: prepared?.batchId });
      } else setError(reportError(cause, 'Product creation failed.'));
    } finally {
      progress?.finish();
      submissionLock.current = false;
      setBusy(false);
    }
  };

  const refreshConfirmedProduct = async () => {
    if (!refreshPending || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await prepareProduct(refreshPending.request);
      if (result.state !== 'COMPLETE') {
        setError(
          'The confirmed product is not readable yet. Wait briefly and refresh records again; do not create it again.',
        );
        return;
      }
      await showCreatedProduct(result, refreshPending);
    } catch {
      setError(
        'The confirmed product is not readable yet. Wait briefly and refresh records again; do not create it again.',
      );
    } finally {
      setBusy(false);
    }
  };

  if (recoveredBatchId)
    return (
      <Card>
        <h2>Product batch recovery</h2>
        <p>
          Check the confirmed batch records before continuing. Do not submit product creation again.
        </p>
        <div className="action-row">
          <Btn onClick={() => onViewProduct(recoveredBatchId)}>View product</Btn>
          <Btn variant="outline" onClick={onBack}>
            Back to products
          </Btn>
        </div>
      </Card>
    );
  if (createdProduct) {
    return (
      <div className="workspace-editor product-success">
        <h2>Product batch created</h2>
        <Alert
          type="success"
          message="Confirmed on-chain. Your product batch and Product Batch VC are registered."
        />
        {credentialWarning && (
          <div className="action-row">
            <Alert type="warning" message={credentialWarning} />
            <Btn
              disabled={busy}
              onClick={() => {
                if (submissionLock.current) return;
                submissionLock.current = true;
                setBusy(true);
                void registerProductCredential(createdProduct.batchId, createdProduct.actorWallet)
                  .then(() => setCredentialWarning(''))
                  .catch((cause) =>
                    setCredentialWarning(
                      reportError(
                        cause,
                        'Product credential registration did not complete. Retry only this step.',
                      ),
                    ),
                  )
                  .finally(() => {
                    submissionLock.current = false;
                    setBusy(false);
                  });
              }}
            >
              Retry product credential
            </Btn>
          </div>
        )}
        {presentationWarning && (
          <div className="action-row">
            <Alert type="warning" message={presentationWarning} />
            {imageFile && (
              <Btn
                disabled={busy}
                onClick={() => {
                  if (submissionLock.current) return;
                  submissionLock.current = true;
                  setBusy(true);
                  const progress = beginWorkflowProgress(
                    ['Create product', 'Attach image'],
                    1,
                    'Preparing image',
                  );
                  void imageFilePayload(imageFile)
                    .then((image) => uploadProductCatalogueImage(createdProduct.batchId, image))
                    .then(() => setPresentationWarning(''))
                    .catch((cause) =>
                      setPresentationWarning(
                        reportError(
                          cause,
                          'Photo attachment could not be completed. The product is already created.',
                        ),
                      ),
                    )
                    .finally(() => {
                      progress.finish();
                      submissionLock.current = false;
                      setBusy(false);
                    });
                }}
              >
                Resume photo attachment
              </Btn>
            )}
          </div>
        )}
        <div className="product-success__layout">
          <Card className="product-success__details">
            <h3>Product summary</h3>
            <dl className="workspace-record-facts">
              <div>
                <dt>Product name</dt>
                <dd>{createdProduct.productName}</dd>
              </div>
              <div>
                <dt>Batch reference</dt>
                <dd>{createdProduct.batchReference}</dd>
              </div>
              <div>
                <dt>Output quantity</dt>
                <dd>{createdProduct.output}</dd>
              </div>
              <div>
                <dt>Production location</dt>
                <dd>{createdProduct.locationName}</dd>
              </div>
              <div>
                <dt>Production date</dt>
                <dd>{createdProduct.producedAt ?? 'Unavailable'}</dd>
              </div>
              <div>
                <dt>Linked ingredients</dt>
                <dd>{createdProduct.ingredientBalances.length}</dd>
              </div>
              <div>
                <dt>Recorded on-chain</dt>
                <dd>
                  {createdProduct.production?.recordedAt
                    ? new Date(createdProduct.production.recordedAt * 1000).toLocaleString()
                    : 'Unavailable'}
                </dd>
              </div>
            </dl>
            <h3>Remaining ingredient stock</h3>
            {stockError && <Alert type="warning" message={stockError} />}
            <dl className="product-success__stock">
              {links.map((link) => {
                const stock = confirmedStock.find((item) => item.batchId === link.batchId);
                const submittedBalance = createdProduct.ingredientBalances.find(
                  (item) => item.batchId === link.batchId,
                );
                return (
                  <div key={link.batchId}>
                    <dt>{names[link.batchId] ?? 'Ingredient'}</dt>
                    <dd>
                      {stock
                        ? `${stock.availableQuantity} ${stock.unit}`
                        : submittedBalance
                          ? `${submittedBalance.remaining} ${submittedBalance.unit}`
                          : 'Refreshing / unavailable'}
                    </dd>
                  </div>
                );
              })}
            </dl>
            <TechnicalDetails
              fields={[
                { label: 'Product batch ID', value: createdProduct.batchId },
                {
                  label: 'Production location ID',
                  value: createdProduct.production?.location ?? productionLocation,
                },
                ...createdProduct.ingredientBalances.map((item) => ({
                  label: `Ingredient ID (${names[item.batchId] ?? 'Ingredient'})`,
                  value: item.batchId,
                })),
              ]}
            />
          </Card>
        </div>
        <div className="product-success__actions action-row">
          <Btn
            variant="outline"
            onClick={() => {
              setCreatedProduct(undefined);
              setStep(0);
              setError('');
              setFocusField('');
              setProductName('');
              setBatchReference('');
              setQuantity('');
              setImageFile(undefined);
              setSelected({});
              setAmounts({});
            }}
          >
            Create another batch
          </Btn>
          <Btn
            variant="outline"
            onClick={() => {
              window.history.pushState(
                {},
                '',
                `/manufacturer/transfers?batchId=${encodeURIComponent(createdProduct.batchId)}`,
              );
              window.dispatchEvent(new PopStateEvent('popstate'));
            }}
          >
            Transfer product
          </Btn>
          <Btn onClick={() => onViewProduct(createdProduct.batchId)}>View product</Btn>
          <Btn variant="outline" onClick={onBack}>
            Back to products
          </Btn>
        </div>
      </div>
    );
  }

  if (refreshPending) {
    return (
      <div className="workspace-editor">
        <BackNavigation record={false} onClick={onBack}>
          Return to products
        </BackNavigation>
        <Alert
          type="success"
          message="The product transaction was confirmed. TraceChain is waiting to refresh the authoritative product record. Do not submit the transaction again."
        />
        {error && <Alert type="warning" message={error} />}
        <Card>
          <h3>Product confirmation pending refresh</h3>
          <p>
            {refreshPending.productName} · {refreshPending.batchReference}
          </p>
          {refreshPending.batchId && (
            <p>Product batch ID: {shortChainId(refreshPending.batchId)}</p>
          )}
          <div className="action-row">
            <Btn disabled={busy} onClick={() => void refreshConfirmedProduct()}>
              {busy ? 'Refreshing records…' : 'Refresh records'}
            </Btn>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="workspace-editor product-wizard" ref={wizardRef}>
      <BackNavigation record={false} onClick={onBack}>
        Back to products
      </BackNavigation>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
        <h2 style={{ margin: 0, color: T.navy }}>Create Product Batch</h2>
      </div>
      <StepProgress
        steps={[
          'Product details',
          'Product presentation',
          'Ingredients and quantities',
          'Review and create',
        ]}
        current={step}
        completed={[0, 1, 2].filter((page) => !stepIssue(page))}
        onSelect={navigateStep}
        disabled={busy}
      />
      {error && <Alert type="error" message={error} />}
      <div hidden={step !== 0} data-product-step="0">
        <Card>
          <h3 tabIndex={-1}>1. Product details</h3>
          <div className="product-wizard__fields">
            <Input
              label="Product name"
              maxLength={160}
              value={productName}
              onChange={setProductName}
              error={productNameError || undefined}
              required
            />
            <Input
              label="Product batch reference"
              maxLength={120}
              pattern="[A-Za-z0-9._:/-]+"
              value={batchReference}
              onChange={setBatchReference}
              error={batchReferenceError || undefined}
              required
            />
            <Input
              label="Quantity produced"
              inputMode="numeric"
              pattern="[1-9][0-9]{0,38}"
              maxLength={39}
              value={quantity}
              onChange={setQuantity}
              error={outputQuantityError || undefined}
              required
            />
            <SelectField
              label="Product output unit"
              value={['each', 'kg', 'g', 'litre', 'ml'].includes(unit) ? unit : 'custom'}
              onChange={(value) => setUnit(value === 'custom' ? '' : value)}
              options={['each', 'kg', 'g', 'litre', 'ml', 'custom'].map((value) => ({
                value,
                label: value === 'custom' ? 'Other unit' : value,
              }))}
            />
            {!['each', 'kg', 'g', 'litre', 'ml'].includes(unit) && (
              <Input
                label="Custom product unit"
                value={unit}
                onChange={setUnit}
                maxLength={31}
                required
              />
            )}
            <Input
              label="Production date"
              type="date"
              value={producedAt}
              onChange={setProducedAt}
              error={(showDates && dates.produced) || undefined}
              required
            />
            <Input
              label="Expiry date"
              type="date"
              value={expiresAt}
              onChange={setExpiresAt}
              error={(showDates && dates.expiry) || undefined}
              required
            />
          </div>
        </Card>
      </div>
      <div hidden={step !== 1} data-product-step="1">
        <Card>
          <h3 tabIndex={-1}>2. Product presentation</h3>
          <p style={{ color: T.text2 }}>
            These catalogue details are encrypted off chain and remain separate from the signed and
            on-chain product identity.
          </p>
          <SelectField
            label="Production location"
            ariaLabel="Production stock location"
            required
            value={productionLocation}
            loading={locationsLoading}
            loadError={locationsError}
            loadingLabel="Loading locations…"
            emptyLabel="No registered locations"
            onRetry={() => retryLocations((attempt) => attempt + 1)}
            disabled={busy}
            onChange={(value) => {
              setProductionLocation(value);
              setSelected({});
              setAmounts({});
              setIngredientUnits({});
            }}
            options={[
              { value: '', label: 'Select production location' },
              ...locations.map((location) => ({
                value: location.location,
                label: formatLocationLabel(location, location.location),
              })),
            ]}
          />
          <div className="product-wizard__fields" style={{ marginTop: 14 }}>
            <Input
              label="Product category (optional)"
              maxLength={100}
              value={category}
              onChange={setCategory}
            />
            <Input
              label="Country of manufacture (optional)"
              maxLength={120}
              value={origin}
              onChange={setOrigin}
            />
            <Input
              label={`Indicative price per ${unit || 'unit'} (optional)`}
              value={price}
              onChange={setPrice}
              type="number"
              min="0"
              step="0.01"
              error={priceError || undefined}
              hint="Indicative catalogue price only; this is not a payment or on-chain sale price."
            />
            <Input
              label="Currency code"
              value={currency}
              onChange={(value) => setCurrency(value.toUpperCase())}
              maxLength={3}
            />
          </div>
          <div style={{ marginTop: 14 }}>
            <Textarea
              label="Product description (optional)"
              value={description}
              onChange={setDescription}
              maxLength={1_000}
              rows={4}
            />
          </div>
          <div className="ingredient-photo-review" tabIndex={-1} data-focus-field="Product image">
            <div>
              <span className="ingredient-photo-review__label">Product image (optional)</span>
              {imagePreview && imageFile ? (
                <>
                  <img src={imagePreview} alt="Product image preview" />
                  <span className="ingredient-photo-review__filename" title={imageFile.name}>
                    {imageFile.name}
                  </span>
                </>
              ) : (
                <span className="ingredient-photo-review__empty">No image selected</span>
              )}
            </div>
            <div>
              <input
                ref={imageInputRef}
                aria-label="Product image"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                disabled={busy}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
                    setImageError('Choose a PNG, JPEG or WebP image.');
                    event.currentTarget.value = '';
                    return;
                  }
                  if (file.size > 2 * 1024 * 1024) {
                    setImageError('Images must not exceed 2 MB.');
                    event.currentTarget.value = '';
                    return;
                  }
                  setImageError('');
                  setImageFile(file);
                }}
              />
              <Btn
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => imageInputRef.current?.click()}
              >
                {imageFile ? 'Replace image' : 'Choose image'}
              </Btn>
              {imageFile && (
                <Btn
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setImageFile(undefined);
                    setImageError('');
                    if (imageInputRef.current) imageInputRef.current.value = '';
                  }}
                >
                  Remove image
                </Btn>
              )}
            </div>
          </div>
          {imageError && <Alert type="error" message={imageError} />}
        </Card>
      </div>
      <div hidden={step !== 2} data-product-step="2">
        <Card>
          <h3 tabIndex={-1}>3. Select received ingredients</h3>
          <p style={{ color: T.text2, fontSize: 12, marginTop: 0 }}>
            Choose received ingredients and the amount to use. Remaining stock updates
            automatically; ingredient evidence is optional.
          </p>
          {stockLoading && (
            <LoadingIndicator page layout="table" label="Reading ingredient stock…" />
          )}
          <AsyncFieldStatus
            loadError={stockError}
            onRetry={() => retryStock((attempt) => attempt + 1)}
          />
          {!stockLoading && !stockError && ingredients.length === 0 ? (
            <Alert
              type="warning"
              message="No received ingredient stock is available here. Confirm receipt of a Supplier-approved request at this location first. Ingredient evidence is optional."
            />
          ) : (
            <div style={{ display: 'grid', gap: 10 }}>
              {ingredients.map((ingredient) => {
                const selection = selections.find(
                  (entry) => entry.ingredient.batchId === ingredient.batchId,
                );
                return (
                  <div
                    key={ingredient.batchId}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)',
                      alignItems: 'center',
                      gap: 12,
                      border: `1px solid ${T.border}`,
                      borderRadius: 9,
                      padding: 12,
                    }}
                  >
                    <div>
                      <label className="flex items-start gap-[8px]">
                        <input
                          type="checkbox"
                          aria-label={`Select ${names[ingredient.batchId] ?? shortChainId(ingredient.batchId)}`}
                          disabled={
                            busy ||
                            !productionLocation ||
                            BigInt(ingredient.availableQuantity) === 0n
                          }
                          checked={!!selected[ingredient.batchId]}
                          onChange={(event) =>
                            setSelected((current) => ({
                              ...current,
                              [ingredient.batchId]: event.target.checked,
                            }))
                          }
                        />
                        <b>{names[ingredient.batchId] ?? shortChainId(ingredient.batchId)}</b>
                      </label>
                      <div style={{ fontSize: 12, color: T.text2 }}>
                        {ingredient.supplierName ?? 'Verified Supplier'} ·{' '}
                        {ingredient.availableQuantity} {ingredient.unit} received and available
                      </div>
                      {selected[ingredient.batchId] && (
                        <p aria-live="polite">
                          Remaining after production:{' '}
                          {selection?.quantity && !selection.error
                            ? `${BigInt(ingredient.availableQuantity) - BigInt(selection.quantity)} ${ingredient.unit}`
                            : 'Enter a valid amount'}
                        </p>
                      )}
                    </div>
                    {selected[ingredient.batchId] && (
                      <div className="grid gap-[8px]">
                        <SelectField
                          label={`Ingredient unit for ${names[ingredient.batchId] ?? shortChainId(ingredient.batchId)}`}
                          value={ingredientUnits[ingredient.batchId] ?? ingredient.unit}
                          onChange={(value) =>
                            setIngredientUnits((current) => ({
                              ...current,
                              [ingredient.batchId]: value,
                            }))
                          }
                          options={ingredientUnitOptions(ingredient.unit)}
                        />
                        <Input
                          label={`Quantity to use for ${names[ingredient.batchId] ?? shortChainId(ingredient.batchId)}`}
                          value={amounts[ingredient.batchId] ?? ''}
                          inputMode="decimal"
                          maxLength={46}
                          error={amounts[ingredient.batchId] ? selection?.error : undefined}
                          onChange={(value) =>
                            setAmounts((current) => ({ ...current, [ingredient.batchId]: value }))
                          }
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <div style={{ marginTop: 14 }}>
            <Alert
              type="info"
              message="Private product metadata is encrypted off chain. The contract receives only the metadata hash, encrypted content reference, quantities, dates, and accepted ingredient links."
            />
          </div>
        </Card>
      </div>
      <div hidden={step !== 3} data-product-step="3">
        <Card>
          <h3 tabIndex={-1}>4. Review and create</h3>
          <div className="ingredient-photo-review">
            <div>
              <span className="ingredient-photo-review__label">Product image</span>
              {imagePreview && imageFile ? (
                <>
                  <img src={imagePreview} alt="Product image review preview" />
                  <span className="ingredient-photo-review__filename" title={imageFile.name}>
                    {imageFile.name}
                  </span>
                </>
              ) : (
                <span className="ingredient-photo-review__empty">No image selected</span>
              )}
            </div>
            <Btn variant="outline" size="sm" disabled={busy} onClick={() => navigateStep(1)}>
              {imageFile ? 'Change image' : 'Add image'}
            </Btn>
          </div>
          <dl className="workspace-record-facts">
            <div>
              <dt>Product</dt>
              <dd>{productName || 'Not entered'}</dd>
            </div>
            <div>
              <dt>Batch reference</dt>
              <dd>{batchReference || 'Not entered'}</dd>
            </div>
            <div>
              <dt>Category</dt>
              <dd>{category || 'Not provided'}</dd>
            </div>
            <div>
              <dt>Description</dt>
              <dd>{description || 'Not provided'}</dd>
            </div>
            <div>
              <dt>Country of manufacture</dt>
              <dd>{origin || 'Not provided'}</dd>
            </div>
            <div>
              <dt>Output</dt>
              <dd>
                {quantity && unit
                  ? `${quantity} ${unit === 'each' ? 'units' : unit}`
                  : 'Not entered'}
              </dd>
            </div>
            <div>
              <dt>Indicative price</dt>
              <dd>
                {price ? `${currency} ${Number(price).toFixed(2)} / ${unit}` : 'Not provided'}
              </dd>
            </div>
            <div>
              <dt>Ingredient batches</dt>
              <dd>
                {links.length
                  ? links
                      .map(
                        (link) =>
                          `${names[link.batchId] ?? shortChainId(link.batchId)} — ${link.quantity} ${ingredients.find((item) => item.batchId === link.batchId)?.unit ?? ''}`,
                      )
                      .join(', ')
                  : 'None selected'}
              </dd>
            </div>
            <div>
              <dt>Production location</dt>
              <dd>
                {locations.find((entry) => entry.location === productionLocation)?.label ??
                  'Not selected'}
              </dd>
            </div>
            <div>
              <dt>Production date</dt>
              <dd>{producedAt || 'Not entered'}</dd>
            </div>
            <div>
              <dt>Expiry</dt>
              <dd>{expiresAt || 'Not entered'}</dd>
            </div>
          </dl>
          <div className="action-row">
            <Btn variant="ghost" onClick={() => navigateStep(0)}>
              Edit product details
            </Btn>
            <Btn variant="ghost" onClick={() => navigateStep(1)}>
              Edit presentation
            </Btn>
            <Btn variant="ghost" onClick={() => navigateStep(2)}>
              Edit ingredients
            </Btn>
          </div>
          <div className="action-row">
            <Btn disabled={busy} style={{ marginLeft: 'auto' }} onClick={() => void submit()}>
              {busy ? 'Confirming product…' : 'Create product batch'}
            </Btn>
          </div>
        </Card>
      </div>
      <div className="action-row">
        {step > 0 && (
          <Btn variant="outline" disabled={busy} onClick={() => navigateStep(step - 1)}>
            Back
          </Btn>
        )}
        {step < 3 && (
          <Btn
            disabled={
              busy ||
              (step === 1 && (locationsLoading || !!locationsError)) ||
              (step === 2 && (stockLoading || !!stockError))
            }
            style={{ marginLeft: 'auto' }}
            onClick={() => navigateStep(step + 1)}
          >
            Next
          </Btn>
        )}
      </div>
    </div>
  );
}
