import '../../supplier/batches/ingredient-creation.css';
import { ArrowLeft, ArrowRight, LoaderCircle, Upload } from 'lucide-react';
import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { AsyncFieldStatus } from '../../../../components/ui/AsyncFieldStatus';
import { beginWorkflowProgress } from '../../../blockchain/transaction-progress';
import { formatLocationLabel } from '../../../orders/location-format';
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
  Textarea,
  TechnicalDetails,
} from '../../shared/ui';
import { registeredIngredientQuantity, ingredientUnitOptions } from './ingredient-quantities';
import { shortChainId } from '../../shared/operational-format';
import {
  getCompanyProfile,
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
type UsedIngredientSummary = {
  batchId: string;
  name: string;
  used: string;
  unit: string;
};
type SubmittedProduct = {
  batchId?: string;
  batchReference: string;
  category?: string;
  expiresAt: string;
  imageFile?: File;
  imagePreview?: string;
  priceLabel?: string;
  producedAt: string;
  productName: string;
  request: ProductPreparationInput;
  usedIngredients: UsedIngredientSummary[];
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
  const [stockConfirmed, setStockConfirmed] = useState(false);
  const [confirmedStock, setConfirmedStock] = useState<ProductionIngredient[]>([]);
  const [locations, setLocations] = useState<
    { location: string; label: string; address?: string; detailsUnavailable?: boolean }[]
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
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState('');
  const [credentialWarning, setCredentialWarning] = useState('');
  const [presentationWarning, setPresentationWarning] = useState('');
  const [refreshPending, setRefreshPending] = useState<SubmittedProduct>();
  const [createdProduct, setCreatedProduct] = useState<{
    actorWallet?: string;
    production?: { location: string; recordedAt: number };
    producedAt?: string;
    expiresAt?: string;
    category?: string;
    priceLabel?: string;
    imagePreview?: string;
    txHash?: string;
    credentialTxHash?: string;
    credentialStatus: 'REGISTERED' | 'PENDING';
    batchId: string;
    batchReference: string;
    usedIngredients: UsedIngredientSummary[];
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
    void getCompanyProfile()
      .then((profile) => {
        if (!active) return;
        setLocations(
          profile.locations.map((location) => ({
            location: location.location,
            label:
              location.label ??
              (location.detailsUnavailable ? 'Location details unavailable' : location.location),
            address: location.address,
            detailsUnavailable: location.detailsUnavailable,
          })),
        );
      })
      .catch(() => {
        if (active) setLocationsError('Locations could not be loaded.');
      })
      .finally(() => {
        if (active) setLocationsLoading(false);
      });
    void getOrders('catalogue')
      .then((result) => {
        if (!active) return;
        setNames(
          Object.fromEntries(
            result.catalogue.flatMap((item) =>
              item.batches.map((batchId: string) => [batchId, item.name]),
            ),
          ),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [locationAttempt, recoveredBatchId]);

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
  }, [productionLocation, stockAttempt, recoveredBatchId]);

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
      setStockConfirmed(true);
      setStockError('');
    } catch {
      setStockConfirmed(false);
      setStockError(
        'Product batch created, but updated ingredient stock could not be loaded. Refresh before creating another batch.',
      );
    }
  };
  const prepareCredentialStep = async (batchId: string) => {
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
    return (await response.json()) as {
      state: string;
      transaction?: PreparedTransaction;
    };
  };
  const registerProductCredential = async (
    batchId: string,
    actorWallet?: string,
  ): Promise<{ status: 'REGISTERED' | 'PENDING'; txHash?: string }> => {
    if (!actorWallet) return { status: 'PENDING' };
    setStatusMessage('Preparing product credential…');
    const prepared = await prepareCredentialStep(batchId);
    if (prepared.state === 'COMPLETE') {
      return { status: 'REGISTERED' };
    }
    if (prepared.state === 'REGISTRATION_REQUIRED' && prepared.transaction) {
      setStatusMessage('Waiting for wallet confirmation for product credential…');
      const receipt = await submitProductionTransaction(prepared.transaction, actorWallet);
      setStatusMessage('Verifying product credential registration…');
      const verified = await prepareCredentialStep(batchId);
      if (verified.state === 'COMPLETE') {
        return { status: 'REGISTERED', txHash: receipt?.hash };
      }
      return { status: 'PENDING', txHash: receipt?.hash };
    }
    return { status: 'PENDING' };
  };
  const showCreatedProduct = async (
    result: {
      actorWallet?: string;
      batchId?: string;
      production?: { location: string; recordedAt: number };
    },
    submitted: SubmittedProduct,
    outer?: ReturnType<typeof beginWorkflowProgress>,
    productTxHash?: string,
  ) => {
    if (!result.batchId)
      throw new Error('The confirmed product did not include its product batch ID.');
    onCreated?.(result.batchId);
    const steps = [
      'Create product',
      'Register product credential',
      ...(submitted.imageFile ? ['Attach image'] : []),
    ];
    const flow = outer ?? beginWorkflowProgress(steps, 1, 'Registering product credential');
    if (outer) outer.advance('Registering product credential');
    let credentialStatus: 'REGISTERED' | 'PENDING' = 'PENDING';
    let credentialTxHash: string | undefined;
    try {
      if (result.actorWallet) {
        try {
          const outcome = await registerProductCredential(result.batchId, result.actorWallet);
          credentialStatus = outcome.status;
          credentialTxHash = outcome.txHash;
          if (outcome.status === 'REGISTERED') {
            setCredentialWarning('');
          } else {
            setCredentialWarning(
              'Product batch created, but product credential registration is still updating. Retry below to confirm.',
            );
          }
        } catch (cause) {
          setCredentialWarning(
            (cause as { code?: string }).code === 'REJECTED'
              ? 'Product batch created. Complete product credential registration below.'
              : 'Product batch created. ' +
                  reportError(
                    cause,
                    'Product credential registration did not complete. Retry only this step.',
                  ),
          );
        }
      } else {
        setCredentialWarning(
          'Product batch created. Product credential status is pending verification.',
        );
      }
      if (submitted.imageFile) {
        setStatusMessage('Saving product image…');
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
        expiresAt: submitted.expiresAt,
        category: submitted.category,
        priceLabel: submitted.priceLabel,
        imagePreview: submitted.imagePreview,
        txHash: productTxHash,
        credentialTxHash,
        credentialStatus,
        batchId: result.batchId,
        batchReference: submitted.batchReference,
        usedIngredients: submitted.usedIngredients,
        locationName:
          locations.find((entry) => entry.location === submitted.request.productionLocation)
            ?.label ?? 'Recorded production location',
        output: `${submitted.request.quantity} ${submitted.request.unit}`,
        productName: submitted.productName,
      });
      setRefreshPending(undefined);
      await refreshStock(submitted.request.productionLocation ?? '');
    } finally {
      setStatusMessage('');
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
      ...(category.trim() ? { category: category.trim() } : {}),
      expiresAt,
      ...(imageFile ? { imageFile } : {}),
      ...(imagePreview ? { imagePreview } : {}),
      ...(price ? { priceLabel: `${currency} ${Number(price).toFixed(2)} / ${unit}` } : {}),
      producedAt,
      productName: submittedProductName,
      request,
      usedIngredients: links.map((link) => {
        const ingredient = ingredients.find((item) => item.batchId === link.batchId)!;
        return {
          batchId: link.batchId,
          name: names[link.batchId] ?? shortChainId(link.batchId),
          used: link.quantity,
          unit: ingredient.unit,
        };
      }),
    };
    submissionLock.current = true;
    setBusy(true);
    setError('');
    setStatusMessage('Preparing product batch…');
    let latestTxHash: string | undefined;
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
      const result = await completePreparedWorkflow(
        () => prepareProduct(request),
        (stage, txHash) => {
          if (txHash) latestTxHash = txHash;
          setStatusMessage(
            stage === 'wallet'
              ? 'Waiting for wallet confirmation in MetaMask…'
              : stage === 'confirming'
                ? 'Waiting for transaction confirmation…'
                : 'Updating product records…',
          );
        },
      );
      await showCreatedProduct(result, submitted, progress, latestTxHash);
    } catch (cause) {
      if (cause instanceof WorkflowRefreshPendingError) {
        const prepared = cause.prepared as { batchId?: string } | undefined;
        if (prepared?.batchId) onCreated?.(prepared.batchId);
        setRefreshPending({ ...submitted, batchId: prepared?.batchId });
      } else setError(reportError(cause, 'Product creation failed.'));
    } finally {
      progress?.finish();
      setStatusMessage('');
      submissionLock.current = false;
      setBusy(false);
    }
  };

  const refreshConfirmedProduct = async () => {
    if (!refreshPending || busy) return;
    setBusy(true);
    setError('');
    setStatusMessage('Updating product records…');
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
      setStatusMessage('');
      setBusy(false);
    }
  };

  if (recoveredBatchId)
    return (
      <div className="ingredient-create">
        <BackNavigation record={false} onClick={onBack}>
          Back to products
        </BackNavigation>
        <Card>
          <h2>Product batch recovery</h2>
          <p>
            Check the confirmed batch records before continuing. Do not submit product creation
            again.
          </p>
          <div className="action-row">
            <Btn onClick={() => onViewProduct(recoveredBatchId)}>View product</Btn>
            <Btn variant="outline" onClick={onBack}>
              Back to products
            </Btn>
          </div>
        </Card>
      </div>
    );

  if (createdProduct) {
    const credentialVerified =
      createdProduct.credentialStatus === 'REGISTERED' && !credentialWarning;
    return (
      <div className="ingredient-create product-success">
        <header className="ingredient-create-header">
          <div className="product-success__header">
            <h2>Product batch created</h2>
            <Badge
              label={credentialVerified ? 'Credential registered' : 'Credential pending'}
              variant={credentialVerified ? 'verified' : 'pending'}
            />
          </div>
        </header>
        {credentialVerified ? (
          <Alert
            type="success"
            message="Product batch created. Your product credential is registered."
          />
        ) : (
          <div className="action-row">
            <Alert
              type="warning"
              message={
                credentialWarning ||
                'Product batch created. Complete product credential registration below.'
              }
            />
            {createdProduct.actorWallet && (
              <Btn
                disabled={busy}
                onClick={() => {
                  if (submissionLock.current) return;
                  submissionLock.current = true;
                  setBusy(true);
                  void registerProductCredential(createdProduct.batchId, createdProduct.actorWallet)
                    .then((outcome) => {
                      if (outcome.status === 'REGISTERED') {
                        setCreatedProduct((current) =>
                          current
                            ? {
                                ...current,
                                credentialStatus: 'REGISTERED',
                                credentialTxHash: outcome.txHash ?? current.credentialTxHash,
                              }
                            : current,
                        );
                        setCredentialWarning('');
                      } else {
                        setCredentialWarning(
                          'Product batch created, but product credential registration is still updating. Retry below to confirm.',
                        );
                      }
                    })
                    .catch((cause) =>
                      setCredentialWarning(
                        reportError(
                          cause,
                          'Product credential registration did not complete. Retry only this step.',
                        ),
                      ),
                    )
                    .finally(() => {
                      setStatusMessage('');
                      submissionLock.current = false;
                      setBusy(false);
                    });
                }}
              >
                {busy ? 'Retrying…' : 'Retry product credential'}
              </Btn>
            )}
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
        {statusMessage && (
          <div className="ingredient-registration-status" role="status" aria-live="polite">
            <LoaderCircle size={18} className="animate-spin shrink-0" aria-hidden="true" />
            <span>{statusMessage}</span>
          </div>
        )}
        <Card className="product-success__details">
          <div className="product-success__hero">
            {createdProduct.imagePreview && !presentationWarning && (
              <img
                src={createdProduct.imagePreview}
                alt={createdProduct.productName}
                className="ingredient-create-image"
              />
            )}
            <div className="product-success__hero-meta">
              <h3>Product summary</h3>
              <p className="product-success__hero-sub">
                {createdProduct.productName} · {createdProduct.batchReference}
              </p>
              <div className="product-success__hero-facts">
                <span>{createdProduct.output}</span>
                <span>{createdProduct.locationName}</span>
              </div>
            </div>
          </div>
          <dl className="workspace-review-grid">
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
              <dd>{formatReviewDate(createdProduct.producedAt ?? '')}</dd>
            </div>
            <div>
              <dt>Expiry date</dt>
              <dd>{formatReviewDate(createdProduct.expiresAt ?? '')}</dd>
            </div>
            {createdProduct.category && (
              <div>
                <dt>Category</dt>
                <dd>{createdProduct.category}</dd>
              </div>
            )}
            {createdProduct.priceLabel && (
              <div>
                <dt>Indicative price</dt>
                <dd>{createdProduct.priceLabel}</dd>
              </div>
            )}
          </dl>
          <section className="ingredient-review-section" style={{ marginTop: 18 }}>
            <h3>Remaining ingredient stock</h3>
            {stockError && <Alert type="warning" message={stockError} />}
            <dl className="product-success__stock">
              {createdProduct.usedIngredients.map((item) => {
                const stock = confirmedStock.find((entry) => entry.batchId === item.batchId);
                return (
                  <div key={item.batchId}>
                    <dt>{item.name}</dt>
                    <dd>
                      <span>
                        Used: {item.used} {item.unit}
                      </span>
                      {' · '}
                      <span>
                        {stockConfirmed && !stockError
                          ? stock
                            ? `Remaining: ${stock.availableQuantity} ${stock.unit}`
                            : `Remaining: 0 ${item.unit}`
                          : 'Remaining stock unavailable'}
                      </span>
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
          <div style={{ marginTop: 16 }}>
            <TechnicalDetails
              fields={[
                { label: 'Product batch ID', value: createdProduct.batchId },
                {
                  label: 'Production location ID',
                  value: createdProduct.production?.location ?? productionLocation,
                },
                ...(createdProduct.txHash
                  ? [{ label: 'Product transaction hash', value: createdProduct.txHash }]
                  : []),
                ...(createdProduct.credentialTxHash
                  ? [
                      {
                        label: 'Credential transaction hash',
                        value: createdProduct.credentialTxHash,
                      },
                    ]
                  : []),
                ...(createdProduct.production?.recordedAt
                  ? [
                      {
                        label: 'Blockchain timestamp',
                        value: new Date(createdProduct.production.recordedAt * 1000).toISOString(),
                      },
                    ]
                  : []),
                ...createdProduct.usedIngredients.map((item) => ({
                  label: `Ingredient ID (${item.name})`,
                  value: item.batchId,
                })),
              ]}
            />
          </div>
        </Card>
        <div className="product-success__actions">
          <Btn onClick={() => onViewProduct(createdProduct.batchId)}>View product</Btn>
          <Btn variant="outline" onClick={onBack}>
            Back to products
          </Btn>
          <Btn
            variant="ghost"
            onClick={() => {
              setCreatedProduct(undefined);
              setStep(0);
              setError('');
              setCredentialWarning('');
              setPresentationWarning('');
              setStockConfirmed(false);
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
        </div>
      </div>
    );
  }

  if (refreshPending) {
    return (
      <div className="ingredient-create">
        <BackNavigation record={false} onClick={onBack}>
          Return to products
        </BackNavigation>
        <Alert
          type="info"
          message="Your product transaction is confirmed. TraceChain is waiting to refresh the authoritative product record. Do not submit the transaction again."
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
              {busy ? 'Updating records…' : 'Refresh records'}
            </Btn>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="ingredient-create product-wizard" ref={wizardRef}>
      <BackNavigation record={false} onClick={onBack} disabled={busy}>
        Back to products
      </BackNavigation>
      <header className="ingredient-create-header">
        <h2>Create product batch</h2>
        <p>
          Record a new product batch from received ingredients. You confirm it in MetaMask at the
          last step.
        </p>
      </header>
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
      <Card>
        <div hidden={step !== 0} data-product-step="0">
          <fieldset disabled={busy} className="ingredient-create-fields">
            <h3 tabIndex={-1} style={{ margin: 0 }}>
              1. Product details
            </h3>
            <div className="workspace-form-grid">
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
              <div className="ingredient-quantity-fields">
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
              </div>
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
          </fieldset>
        </div>

        <div hidden={step !== 1} data-product-step="1">
          <fieldset disabled={busy} className="ingredient-create-fields">
            <h3 tabIndex={-1} style={{ margin: 0 }}>
              2. Product presentation
            </h3>
            <p className="ingredient-help" style={{ margin: 0 }}>
              Select the production location holding your ingredients. Catalogue details below are
              optional and encrypted separately.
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
            <h4 className="ingredient-form-divider">Optional listing details</h4>
            <div className="workspace-form-grid">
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
                hint="Indicative catalogue price only; not a payment or sale price."
              />
              <Input
                label="Currency code"
                value={currency}
                onChange={(value) => setCurrency(value.toUpperCase())}
                maxLength={3}
              />
            </div>
            <Textarea
              label="Product description (optional)"
              value={description}
              onChange={setDescription}
              maxLength={1_000}
              rows={3}
            />
            <div
              className="ingredient-listing-upload"
              tabIndex={-1}
              data-focus-field="Product image"
            >
              <label htmlFor="product-listing-image">Product image (optional)</label>
              <input
                ref={imageInputRef}
                id="product-listing-image"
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
              {imagePreview && imageFile ? (
                <div className="ingredient-image-selection">
                  <img
                    src={imagePreview}
                    alt="Product image preview"
                    className="ingredient-create-image"
                  />
                  <div className="ingredient-image-file">
                    <strong className="ingredient-photo-review__filename" title={imageFile.name}>
                      {imageFile.name}
                    </strong>
                    <small className="ingredient-help">
                      {(imageFile.size / 1024).toFixed(1)} KB
                    </small>
                    <div className="ingredient-image-actions">
                      <Btn
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => imageInputRef.current?.click()}
                      >
                        Replace image
                      </Btn>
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
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <span className="ingredient-photo-review__empty ingredient-help">
                    No image selected
                  </span>
                  <Btn
                    variant="outline"
                    icon={<Upload size={16} aria-hidden="true" />}
                    disabled={busy}
                    onClick={() => imageInputRef.current?.click()}
                  >
                    Choose image
                  </Btn>
                </>
              )}
              <small className="ingredient-help">
                PNG, JPEG or WebP · Up to 2 MB · Manufacturer-provided listing photo.
              </small>
              {imageError && <Alert type="error" message={imageError} />}
            </div>
          </fieldset>
        </div>

        <div hidden={step !== 2} data-product-step="2">
          <fieldset disabled={busy} className="ingredient-create-fields">
            <h3 tabIndex={-1} style={{ margin: 0 }}>
              3. Select received ingredients
            </h3>
            <p className="ingredient-help" style={{ margin: 0 }}>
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
              <div className="grid gap-3">
                {ingredients.map((ingredient) => {
                  const selection = selections.find(
                    (entry) => entry.ingredient.batchId === ingredient.batchId,
                  );
                  const batchLabel = names[ingredient.batchId] ?? shortChainId(ingredient.batchId);
                  return (
                    <div
                      key={ingredient.batchId}
                      className="grid grid-cols-1 md:grid-cols-2 items-start gap-3 rounded-xl border border-solid border-ws-border bg-ws-surface p-4"
                    >
                      <div className="grid gap-1">
                        <label className="flex items-center gap-2 font-semibold text-ws-text cursor-pointer">
                          <input
                            type="checkbox"
                            aria-label={`Select ${batchLabel}`}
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
                          <span>{batchLabel}</span>
                        </label>
                        <div className="ingredient-help">
                          {ingredient.supplierName ?? 'Verified Supplier'} ·{' '}
                          {ingredient.availableQuantity} {ingredient.unit} received and available
                        </div>
                        {selected[ingredient.batchId] && (
                          <p aria-live="polite" className="ingredient-help m-0 font-medium">
                            Remaining after production:{' '}
                            {selection?.quantity && !selection.error
                              ? `${BigInt(ingredient.availableQuantity) - BigInt(selection.quantity)} ${ingredient.unit}`
                              : 'Enter a valid amount'}
                          </p>
                        )}
                      </div>
                      {selected[ingredient.batchId] && (
                        <div className="grid gap-2">
                          <SelectField
                            label={`Ingredient unit for ${batchLabel}`}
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
                            label={`Quantity to use for ${batchLabel}`}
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
            <Alert
              type="info"
              message="Private product details stay encrypted. Only quantities, dates, production location, and ingredient links are recorded on the ledger."
            />
          </fieldset>
        </div>

        <div hidden={step !== 3} data-product-step="3">
          <div className="ingredient-create-review">
            <h3 tabIndex={-1} style={{ margin: 0 }}>
              4. Review and create
            </h3>
            <section className="ingredient-review-section" aria-labelledby="product-review-heading">
              <header className="ingredient-review-heading">
                <h3 id="product-review-heading">Product details</h3>
                <Btn variant="ghost" size="sm" disabled={busy} onClick={() => navigateStep(0)}>
                  Edit product details
                </Btn>
              </header>
              <dl className="workspace-review-grid">
                <div>
                  <dt>Product</dt>
                  <dd>{productName || 'Not entered'}</dd>
                </div>
                <div>
                  <dt>Batch reference</dt>
                  <dd>{batchReference || 'Not entered'}</dd>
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
                  <dt>Production date</dt>
                  <dd>{producedAt ? formatReviewDate(producedAt) : 'Not entered'}</dd>
                </div>
                <div>
                  <dt>Expiry</dt>
                  <dd>{expiresAt ? formatReviewDate(expiresAt) : 'Not entered'}</dd>
                </div>
              </dl>
            </section>

            <section
              className="ingredient-review-section"
              aria-labelledby="presentation-review-heading"
            >
              <header className="ingredient-review-heading">
                <h3 id="presentation-review-heading">Production &amp; listing</h3>
                <Btn variant="ghost" size="sm" disabled={busy} onClick={() => navigateStep(1)}>
                  Edit presentation
                </Btn>
              </header>
              <dl className="workspace-review-grid">
                <div>
                  <dt>Production location</dt>
                  <dd>
                    {locations.find((entry) => entry.location === productionLocation)?.label ??
                      'Not selected'}
                  </dd>
                </div>
                <div>
                  <dt>Category</dt>
                  <dd>{category || 'Not provided'}</dd>
                </div>
                <div>
                  <dt>Country of manufacture</dt>
                  <dd>{origin || 'Not provided'}</dd>
                </div>
                <div>
                  <dt>Indicative price</dt>
                  <dd>
                    {price ? `${currency} ${Number(price).toFixed(2)} / ${unit}` : 'Not provided'}
                  </dd>
                </div>
                <div>
                  <dt>Description</dt>
                  <dd>{description || 'Not provided'}</dd>
                </div>
              </dl>
              <div className="ingredient-listing-upload">
                <span className="ingredient-help">Product image</span>
                {imagePreview && imageFile ? (
                  <div className="ingredient-image-selection">
                    <img
                      src={imagePreview}
                      alt="Product image review preview"
                      className="ingredient-create-image"
                    />
                    <div className="ingredient-image-file">
                      <strong className="ingredient-photo-review__filename" title={imageFile.name}>
                        {imageFile.name}
                      </strong>
                      <small className="ingredient-help">
                        {(imageFile.size / 1024).toFixed(1)} KB
                      </small>
                    </div>
                  </div>
                ) : (
                  <span className="ingredient-photo-review__empty ingredient-help">
                    No image selected
                  </span>
                )}
              </div>
            </section>

            <section
              className="ingredient-review-section"
              aria-labelledby="ingredients-review-heading"
            >
              <header className="ingredient-review-heading">
                <h3 id="ingredients-review-heading">Ingredients used</h3>
                <Btn variant="ghost" size="sm" disabled={busy} onClick={() => navigateStep(2)}>
                  Edit ingredients
                </Btn>
              </header>
              <dl className="workspace-review-grid">
                {links.length ? (
                  links.map((link) => {
                    const ingredient = ingredients.find((item) => item.batchId === link.batchId);
                    return (
                      <div key={link.batchId}>
                        <dt>{names[link.batchId] ?? shortChainId(link.batchId)}</dt>
                        <dd>
                          {link.quantity} {ingredient?.unit ?? ''}
                        </dd>
                      </div>
                    );
                  })
                ) : (
                  <div>
                    <dt>Ingredient batches</dt>
                    <dd>None selected</dd>
                  </div>
                )}
              </dl>
            </section>

            <section className="ingredient-confirm" aria-labelledby="product-confirm-title">
              <h3 id="product-confirm-title">Before you create</h3>
              <p className="ingredient-confirm__summary">
                <strong>{productName || 'Product'}</strong> · batch {batchReference || '—'} ·{' '}
                {quantity || '0'} {unit || 'unit'} · {links.length}{' '}
                {links.length === 1 ? 'ingredient' : 'ingredients'}
              </p>
              <ul>
                <li>
                  Batch details, dates, production location, and ingredient links are recorded
                  permanently and cannot be edited later.
                </li>
                <li>
                  Creating the batch opens MetaMask to confirm the batch and register its product
                  credential. Adding a photo is a separate optional step.
                </li>
              </ul>
            </section>

            {statusMessage && (
              <div className="ingredient-registration-status" role="status" aria-live="polite">
                {busy && (
                  <LoaderCircle size={18} className="animate-spin shrink-0" aria-hidden="true" />
                )}
                <span>{statusMessage}</span>
              </div>
            )}
          </div>
        </div>

        <div className="ingredient-create-actions">
          {step > 0 && (
            <Btn
              variant="outline"
              icon={<ArrowLeft size={16} aria-hidden="true" />}
              disabled={busy}
              onClick={() => navigateStep(step - 1)}
            >
              Back
            </Btn>
          )}
          {step < 3 ? (
            <Btn
              disabled={
                busy ||
                (step === 1 && (locationsLoading || !!locationsError)) ||
                (step === 2 && (stockLoading || !!stockError))
              }
              onClick={() => navigateStep(step + 1)}
            >
              Next <ArrowRight size={16} aria-hidden="true" />
            </Btn>
          ) : (
            <Btn disabled={busy} onClick={() => void submit()}>
              {busy ? 'Confirming product…' : 'Create product batch'}
            </Btn>
          )}
        </div>
      </Card>
    </div>
  );
}

function formatReviewDate(value: string) {
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(date.getTime())
    ? value || 'Unavailable'
    : new Intl.DateTimeFormat('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(date);
}
