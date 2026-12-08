import { createHash, randomBytes } from 'node:crypto';
import { BATCH_ORDER_PROOF, type BatchRuntime } from '../order-credentials/batch-runtime.js';

import { parseWalletPresentation } from '@tracechain/shared';
import { PRODUCT_SELECTIVE_CLAIMS } from '@tracechain/ssi';
import { getAddress, hexlify, id } from 'ethers';

import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import type {
  CompanyProofReference,
  CompanyProofReferences,
} from '../production-flow/company-proof.gateway.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { ProductCredentialGateway } from './product-credential.gateway.js';
import { ProductCredentialError } from './product-credential.service.js';
import {
  parseProductRequest,
  PRODUCT_PROOF_KIND,
  productRequestStatus,
  type ProductProofRequest,
} from './product-presentation.request.js';

const DAY = 24 * 60 * 60;

interface Dependencies {
  authService: Pick<AuthService, 'getSession'>;
  contentStore: CredentialContentStore;
  ecosystemId: () => string;
  gateway: () => ProductCredentialGateway;
  references?: () => CompanyProofReferences;
  batchRuntime: BatchRuntime;
  clock?: () => Date;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sha256 = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`;
function walletProof(presentation: string) {
  let proof;
  try {
    const outer = JSON.parse(presentation);
    if (outer.format === BATCH_ORDER_PROOF) presentation = outer.presentation;
    proof = parseWalletPresentation(presentation);
  } catch {
    throw invalid();
  }
  if (!proof || !Number.isSafeInteger(proof.proof.context?.issuedAt)) throw invalid();
  return proof;
}
const invalid = () =>
  new ProductCredentialError(
    'PRODUCT_PRESENTATION_INVALID',
    'The presentation, its holder signature or its bindings did not verify.',
  );

export interface CreateProductRequest {
  presenterWallet?: string;
  productBatchId: string;
  purpose?: string;
  requiredClaims: string[];
  optionalClaims: string[];
  expiresAt?: number;
}

/**
 * Selective presentation of original Manufacturer-held Product evidence to a process participant, over the
 * unchanged CompanyProofRegistry. State lives on chain and in encrypted content; nothing is stored
 * locally.
 */
export class ProductPresentationService {
  constructor(private readonly dependencies: Dependencies) {}

  async create(sessionId: string | undefined, input: CreateProductRequest) {
    const actor = await this.actor(sessionId);
    const references = this.references();
    const gateway = this.dependencies.gateway();
    await gateway.assertDeployment();
    if (!(await gateway.supported()))
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_UPGRADE_REQUIRED',
        'Deploy the updated contract suite to request Product Credentials.',
      );
    const rawPresenter = input.presenterWallet;
    if (!rawPresenter)
      throw new ProductCredentialError('PRESENTER_REQUIRED', 'Provide presenterWallet.', 400);
    const presenter = getAddress(rawPresenter.toLowerCase());
    if (same(presenter, actor))
      throw new ProductCredentialError(
        'PRESENTER_NOT_ELIGIBLE',
        'Choose another participating company to present product evidence.',
      );
    const [manufacturerOk, productInfo] = await Promise.all([
      gateway.isActiveManufacturer(presenter),
      gateway.product(input.productBatchId),
    ]);
    if (!manufacturerOk || !same(String(productInfo.product.manufacturer), presenter))
      throw new ProductCredentialError(
        'PRODUCT_HOLDER_REQUIRED',
        'Request this Product Batch VC from its original Manufacturer holder.',
        403,
      );
    const processOrderId = await gateway.findBatchOrder(actor, input.productBatchId);
    if (!processOrderId)
      throw new ProductCredentialError(
        'REQUESTER_NOT_PARTICIPANT',
        'Only participating organisations in this product process can request evidence.',
        403,
      );
    const now = this.now();
    const expiresAt = input.expiresAt ?? now + DAY;
    if (expiresAt <= now || expiresAt > now + 7 * DAY)
      throw new ProductCredentialError(
        'PRESENTATION_DEADLINE_INVALID',
        'Choose a deadline within the next seven days.',
        400,
      );
    const request: ProductProofRequest = {
      version: 1,
      kind: PRODUCT_PROOF_KIND,
      chainId: references.domain.chainId,
      registry: references.domain.verifyingContract,
      requestId: hexlify(randomBytes(32)),
      presenter,
      verifier: actor,
      productBatchId: input.productBatchId,
      ...(processOrderId ? { processOrderId } : {}),
      ecosystemId: this.ecosystemId(),
      purpose: input.purpose ?? 'Verify product credential fields',
      requiredClaims: input.requiredClaims,
      optionalClaims: input.optionalClaims,
      challenge: randomBytes(32).toString('base64url'),
      expiresAt,
    };
    const serialized = JSON.stringify(request);
    const stored = await this.dependencies.contentStore.encryptAndStore(
      serialized,
      `${request.requestId}-product-request`,
    );
    return {
      requestId: request.requestId,
      expiresAt,
      transaction: references.prepare('request', [
        request.requestId,
        presenter,
        id(request.challenge),
        expiresAt,
        sha256(serialized),
        stored.cid,
      ]),
    };
  }

  async status(sessionId: string | undefined, requestId: string) {
    const { request, reference } = await this.load(sessionId, requestId);
    return this.summary(request, reference);
  }

  /** The holder's current credentials for the requested batch, with only the requested disclosures. */
  async material(sessionId: string | undefined, requestId: string) {
    const { request, reference, actor } = await this.load(sessionId, requestId, 'presenter');
    this.requireOpen(reference);
    return {
      ...this.summary(request, reference),
      credentials: await this.dependencies.batchRuntime.presentationCandidates(
        actor,
        request,
        this.references().domain,
      ),
      skippedCredentials: [],
    };
  }

  async present(sessionId: string | undefined, requestId: string, presentation: string) {
    const { request, reference } = await this.load(sessionId, requestId, 'presenter');
    if (
      (reference.status === 2 || reference.status === 3) &&
      same(reference.responseHash, sha256(presentation))
    )
      return { state: 'COMPLETE' as const };
    this.requireOpen(reference);
    const result = await this.check(request, presentation, this.now());
    if (!result.checks.credentialCurrent)
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_SUPERSEDED',
        'This credential was replaced. Present the current credential for the order.',
      );
    if (!result.checks.credentialValid || !result.checks.orderActive)
      throw new ProductCredentialError(
        'PRODUCT_CREDENTIAL_NOT_VALID',
        'This credential or its order is no longer valid.',
      );
    if (!result.checks.signedClaimsValid || !result.checks.matchesRegisteredCopy) throw invalid();
    const { missing, unrequested } = this.disclosure(request, result.claims!);
    if (missing.length)
      throw new ProductCredentialError(
        'REQUIRED_CLAIM_MISSING',
        `Disclose every required field: ${missing.join(', ')}.`,
      );
    if (unrequested)
      throw new ProductCredentialError(
        'UNREQUESTED_CLAIM_DISCLOSED',
        'Disclose only the fields the requesting company asked for.',
      );
    const stored = await this.dependencies.contentStore.encryptAndStore(
      presentation,
      `${request.requestId}-product-presentation`,
    );
    return {
      state: 'TRANSACTION_REQUIRED' as const,
      transaction: this.references().prepare('respond', [
        request.requestId,
        reference.challengeHash,
        sha256(presentation),
        stored.cid,
      ]),
    };
  }

  /** Technical verification only; accepting is the separate transaction it offers. */
  async verify(sessionId: string | undefined, requestId: string) {
    const { request, reference } = await this.load(sessionId, requestId, 'verifier');
    if (!reference.responseCid)
      throw new ProductCredentialError(
        'PRESENTATION_NOT_RECEIVED',
        'The Manufacturer has not presented anything for this request.',
      );
    const presentation = await this.retrieve(reference.responseCid, reference.responseHash);
    // The short signing window was enforced on submission; here only its integrity matters.
    const signedAt = walletProof(presentation).proof.context.issuedAt;
    const result = await this.check(request, presentation, Math.min(signedAt, this.now()));
    return {
      ...this.summary(request, reference),
      verified: result.verified,
      model: result.model,
      checks: result.checks,
      ...result.productState,
      // Never returned for a revoked, replaced, expired or unverifiable credential, once rejected,
      // or after the request deadline, even when it was accepted.
      ...(result.verified && reference.status !== 5 && reference.expiresAt > this.now()
        ? { claims: result.claims }
        : {}),
      ...(result.verified && reference.status === 2 && reference.expiresAt > this.now()
        ? { transaction: this.references().prepare('review', [request.requestId, false]) }
        : {}),
    };
  }

  async decline(sessionId: string | undefined, requestId: string) {
    const { request, reference } = await this.load(sessionId, requestId, 'presenter');
    if (reference.status !== 1) throw this.answered();
    return { transaction: this.references().prepare('review', [request.requestId, true]) };
  }

  async reject(sessionId: string | undefined, requestId: string, reason: string) {
    const { request, reference } = await this.load(sessionId, requestId, 'verifier');
    if (reference.status !== 2) throw this.answered();
    return { transaction: this.references().prepare('reject', [request.requestId, id(reason)]) };
  }

  private async check(request: ProductProofRequest, presentation: string, signedAt: number) {
    return this.dependencies.batchRuntime.checkPresentation(
      request,
      presentation,
      this.references().domain,
      signedAt,
    );
  }

  private disclosure(request: ProductProofRequest, claims: Record<string, any>) {
    const requested = [...request.requiredClaims, ...request.optionalClaims];
    return {
      missing: request.requiredClaims.filter((claim) => claims[claim] === undefined),
      unrequested: PRODUCT_SELECTIVE_CLAIMS.some(
        (claim) => claims[claim] !== undefined && !requested.includes(claim),
      ),
    };
  }

  private summary(request: ProductProofRequest, reference: CompanyProofReference) {
    return {
      requestId: request.requestId,
      status: productRequestStatus(reference, this.now()),
      productBatchId: request.productBatchId,
      presenterWallet: request.presenter,
      requesterWallet: request.verifier,
      purpose: request.purpose,
      requiredClaims: request.requiredClaims,
      optionalClaims: request.optionalClaims,
      expiresAt: request.expiresAt,
    };
  }

  private async load(
    sessionId: string | undefined,
    requestId: string,
    only?: 'presenter' | 'verifier',
  ) {
    const actor = await this.actor(sessionId);
    const references = this.references();
    const reference = await references.get(requestId);
    const allowed =
      reference &&
      (only ? [reference[only]] : [reference.presenter, reference.verifier]).some((wallet) =>
        same(wallet, actor),
      );
    const missing = new ProductCredentialError(
      'PRESENTATION_REQUEST_NOT_FOUND',
      'This product request is unavailable to your company.',
      404,
    );
    if (!reference || !allowed) throw missing;
    const serialized = await this.retrieve(reference.requestCid, reference.requestHash);
    let request: ProductProofRequest;
    try {
      request = parseProductRequest(
        JSON.parse(serialized),
        requestId,
        reference,
        references.domain,
      );
    } catch {
      throw missing;
    }
    if (!request.processOrderId) throw missing;
    const gateway = this.dependencies.gateway();
    const [product, involved] = await Promise.all([
      gateway.product(request.productBatchId),
      gateway.isOrderParticipant(
        request.verifier,
        request.productBatchId,
        request.processOrderId,
        request.presenter,
      ),
    ]);
    if (!involved || !same(String(product.product.manufacturer), request.presenter)) throw missing;
    return { request, reference, actor };
  }

  private async retrieve(cid: string, hash: string) {
    try {
      const content = await this.dependencies.contentStore.retrieveAndDecrypt?.(cid);
      if (!content || !same(sha256(content), hash)) throw new Error('Content integrity failed');
      return content;
    } catch {
      throw new ProductCredentialError(
        'PRESENTATION_CONTENT_UNAVAILABLE',
        'The encrypted request content could not be retrieved and checked.',
        503,
      );
    }
  }

  private requireOpen(reference: CompanyProofReference) {
    if (reference.status !== 1) throw this.answered();
    if (reference.expiresAt <= this.now())
      throw new ProductCredentialError(
        'PRESENTATION_REQUEST_EXPIRED',
        'This request has expired. Ask for a new one.',
      );
  }

  private answered() {
    return new ProductCredentialError(
      'PRESENTATION_REQUEST_ANSWERED',
      'This request is not in a state that allows that action.',
    );
  }

  private async actor(sessionId: string | undefined) {
    const session = await this.dependencies.authService.getSession(sessionId, {
      includeCompanyIdentity: false,
    });
    assertAuthorizationAvailable(session);
    if (!session.authenticated || !session.authorizationReady || !session.address)
      throw new ProductCredentialError(
        'AUTHORIZATION_REQUIRED',
        'Sign in with an active authorized company wallet.',
        403,
      );
    return getAddress(session.address);
  }

  private ecosystemId() {
    try {
      return this.dependencies.ecosystemId();
    } catch {
      throw new ProductCredentialError(
        'ECOSYSTEM_NOT_CONFIGURED',
        'Ask the API operator to configure TRACECHAIN_ECOSYSTEM_ID and TRACECHAIN_ECOSYSTEM_NAME.',
        503,
      );
    }
  }

  private references() {
    const references = this.dependencies.references?.();
    if (!references)
      throw new ProductCredentialError(
        'COMPANY_PROOF_REGISTRY_REQUIRED',
        'Deploy and configure CompanyProofRegistry before sharing product fields.',
        503,
      );
    return references;
  }

  private now() {
    return Math.floor((this.dependencies.clock?.() ?? new Date()).getTime() / 1000);
  }
}
