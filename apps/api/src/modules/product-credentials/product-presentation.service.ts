import { createHash, randomBytes } from 'node:crypto';
import { BATCH_ORDER_PROOF, type BatchRuntime } from '../order-credentials/batch-runtime.js';

import { parseWalletPresentation } from '@tracechain/shared';
import {
  findManufacturerIssuerDid,
  PRODUCT_SELECTIVE_CLAIMS,
  presentProductSdJwt,
  readIngredientSdJwtClaims,
  verifyIssuedProductSdJwt,
  verifyProductSdJwtPresentation,
  type DisclosedProductClaims,
} from '@tracechain/ssi';
import { getAddress, hexlify, id } from 'ethers';

import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import type {
  CompanyProofReference,
  CompanyProofReferences,
} from '../production-flow/company-proof.gateway.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { TraceChainAgentProvider } from '../ssi/ssi.service.js';
import { isDeadProductOrder, type ProductCredentialGateway } from './product-credential.gateway.js';
import type {
  ProductCredentialRecord,
  ProductCredentialRepository,
} from './product-credential.repository.js';
import {
  isOurs,
  ProductCredentialError,
  revokedByAdministrator,
} from './product-credential.service.js';
import {
  parseProductRequest,
  PRODUCT_PROOF_KIND,
  productRequestStatus,
  type ProductProofRequest,
} from './product-presentation.request.js';

const DAY = 24 * 60 * 60;

interface Dependencies {
  agentProvider: TraceChainAgentProvider;
  authService: Pick<AuthService, 'getSession'>;
  contentStore: CredentialContentStore;
  ecosystemId: () => string;
  gateway: () => ProductCredentialGateway;
  references?: () => CompanyProofReferences;
  repository: ProductCredentialRepository;
  clock?: () => Date;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sha256 = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`;
const issuerSigned = (sdJwt: string) => sdJwt.split('~')[0];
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
  retailerWallet?: string;
  presenterWallet?: string;
  productBatchId: string;
  purpose?: string;
  requiredClaims: string[];
  optionalClaims: string[];
  expiresAt?: number;
}

/**
 * Selective presentation of a Product Credential from its Retailer to another stakeholder, over the
 * unchanged CompanyProofRegistry. State lives on chain and in encrypted content; nothing is stored
 * locally.
 */
export class ProductPresentationService {
  private batchRuntime?: BatchRuntime;
  configureBatchRuntime(runtime: BatchRuntime) {
    this.batchRuntime = runtime;
  }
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
    const rawPresenter = input.presenterWallet ?? input.retailerWallet;
    if (!rawPresenter)
      throw new ProductCredentialError('PRESENTER_REQUIRED', 'Provide presenterWallet.', 400);
    const presenter = getAddress(rawPresenter.toLowerCase());
    if (same(presenter, actor))
      throw new ProductCredentialError(
        'PRESENTER_NOT_ELIGIBLE',
        'Choose another participating company to present product evidence.',
      );
    const [retailerOk, manufacturerOk, productInfo] = await Promise.all([
      gateway.isActiveRetailer(presenter),
      gateway.isActiveManufacturer?.(presenter) ?? Promise.resolve(false),
      gateway.product(input.productBatchId).catch(() => undefined),
    ]);
    const isBatchManufacturer =
      manufacturerOk &&
      Boolean(productInfo?.product?.manufacturer) &&
      same(String(productInfo!.product.manufacturer), presenter);
    if (!retailerOk && !isBatchManufacturer)
      throw new ProductCredentialError(
        'PRESENTER_NOT_RETAILER',
        'Choose the product Manufacturer or an active Retailer.',
      );
    if (
      gateway.isBatchParticipant &&
      !(await gateway.isBatchParticipant(actor, input.productBatchId))
    ) {
      throw new ProductCredentialError(
        'REQUESTER_NOT_PARTICIPANT',
        'Only participating organisations in this product batch or delivery can request evidence.',
        403,
      );
    }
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
    const requestedClaims = [...new Set([...request.requiredClaims, ...request.optionalClaims])];
    const gateway = this.dependencies.gateway();
    const records = await this.dependencies.repository.list();
    const now = this.now();
    const ecosystemId = this.ecosystemId();
    // Before the loop: an issuer outage is a 503, not every record reported as skipped.
    const agent = await this.dependencies.agentProvider().catch(() => {
      throw new ProductCredentialError(
        'ISSUER_SERVICE_UNAVAILABLE',
        'The credential issuer service is not available.',
        503,
      );
    });
    const skipped: Array<{ orderId: string; credentialId: string }> = [];
    const candidates = await Promise.all(
      Object.entries(records)
        .filter(
          ([key, record]) =>
            key.startsWith(`${gateway.deployment}:`) &&
            same(record.holderWallet, actor) &&
            same(record.productBatchId, request.productBatchId) &&
            record.expiresAt > now,
        )
        .map(async ([key, record]) => {
          const orderId = key.slice(gateway.deployment.length + 1);
          if (this.batchRuntime && (await this.batchRuntime.isBatchOrder(orderId, sessionId)))
            return undefined;
          const skip = (error: unknown) => {
            console.warn('A product credential could not be offered', {
              name: (error as Error)?.name,
              code: (error as { code?: string })?.code,
            });
            skipped.push({ orderId, credentialId: record.credentialId });
            return undefined;
          };
          // One bad record is reported, not fatal. Any other chain failure fails the request.
          const state = await this.chainState(orderId, record).catch((error) => {
            if (
              error instanceof ProductCredentialError ||
              (error as { code?: string }).code === 'CALL_EXCEPTION'
            )
              return skip(error);
            throw error;
          });
          if (!state?.valid || state.dead) return undefined;
          try {
            const full = await this.storedSdJwt(record);
            if (
              !same(sha256(full), state.credentialHash) ||
              (await findManufacturerIssuerDid(agent, state.order.order.seller)) !==
                record.issuerDid
            )
              throw invalid();
            // Only fields requested (required or optional) are disclosed to the holder.
            const sdJwt = await presentProductSdJwt(agent, full, requestedClaims);
            return {
              orderId,
              credentialId: record.credentialId,
              sdJwt,
              claims: await verifyIssuedProductSdJwt(agent, sdJwt, {
                issuerDid: record.issuerDid,
                ecosystemId,
                orderId,
                productBatchId: request.productBatchId,
                holderWallet: actor,
                now,
              }),
              walletContext: {
                ...this.references().domain,
                requestId: request.requestId,
                verifier: request.verifier,
                holder: actor,
                purpose: request.purpose,
                challenge: request.challenge,
                batchId: request.productBatchId,
                issuedAt: now,
                expiresAt: Math.min(request.expiresAt, record.expiresAt),
              },
            };
          } catch (error) {
            return skip(error);
          }
        }),
    );
    return {
      ...this.summary(request, reference),
      credentials: [
        ...candidates.filter((candidate) => candidate !== undefined),
        ...(this.batchRuntime
          ? await this.batchRuntime.presentationCandidates(actor, request, this.references().domain)
          : []),
      ],
      skippedCredentials: skipped,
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
        'The Retailer has not presented anything for this request.',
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
    if (this.batchRuntime) {
      let format: string | undefined;
      try {
        format = JSON.parse(presentation).format;
      } catch {
        throw invalid();
      }
      if (format === BATCH_ORDER_PROOF)
        return this.batchRuntime.checkPresentation(
          request,
          presentation,
          this.references().domain,
          signedAt,
        );
    }
    // Unverified peek, only to find the record; every value is checked again below.
    const proof = walletProof(presentation);
    const peek = await readIngredientSdJwtClaims(proof.presentation).catch(() => {
      throw invalid();
    });
    const orderId = String(peek.orderId);
    const gateway = this.dependencies.gateway();
    const record = (await this.dependencies.repository.list())[
      `${gateway.deployment}:${orderId.toLowerCase()}`
    ];
    if (
      !record ||
      !same(record.holderWallet, request.presenter) ||
      !same(record.productBatchId, request.productBatchId)
    )
      throw invalid();
    if (this.batchRuntime && (await this.batchRuntime.isBatchOrder(orderId, undefined, true)))
      throw invalid();
    const credentialCurrent = same(String(peek.credentialId), record.credentialId);
    const state = await this.chainState(orderId, record);
    const agent = await this.dependencies.agentProvider();
    const issuerDid = await findManufacturerIssuerDid(agent, state.order.order.seller);
    let claims: DisclosedProductClaims | undefined;
    if (issuerDid && issuerDid === record.issuerDid && record.expiresAt > this.now())
      claims = await verifyProductSdJwtPresentation(agent, presentation, {
        issuerDid,
        ecosystemId: this.ecosystemId(),
        orderId,
        productBatchId: request.productBatchId,
        holderWallet: request.presenter,
        now: signedAt,
        requestId: request.requestId,
        purpose: request.purpose,
        challenge: request.challenge,
        audience: request.verifier,
        walletDomain: this.references().domain,
        requiredClaims: [],
        expiresAt: request.expiresAt,
      }).catch(() => undefined);
    const stored = credentialCurrent ? await this.storedSdJwt(record) : undefined;
    const checks = {
      signedClaimsValid: !!claims,
      credentialCurrent,
      // A partial presentation cannot be hashed against the chain: match the signed part instead.
      matchesRegisteredCopy:
        !!stored &&
        issuerSigned(stored) === issuerSigned(proof.presentation) &&
        same(sha256(stored), state.credentialHash),
      credentialValid: state.valid,
      orderActive: !state.dead,
    };
    const disclosed = claims && this.disclosure(request, claims);
    const all = {
      ...checks,
      disclosureMatchesRequest: !!disclosed && !disclosed.missing.length && !disclosed.unrequested,
    };
    return {
      model: 'legacy-order' as const,
      verified: Object.values(checks).every(Boolean) && all.disclosureMatchesRequest,
      checks: all,
      claims,
      productState: await gateway.productState(request.productBatchId),
    };
  }

  private disclosure(request: ProductProofRequest, claims: Record<string, any>) {
    const requested = [...request.requiredClaims, ...request.optionalClaims];
    return {
      missing: request.requiredClaims.filter(
        (claim) => claims[claim as keyof DisclosedProductClaims] === undefined,
      ),
      unrequested: PRODUCT_SELECTIVE_CLAIMS.some(
        (claim) => claims[claim] !== undefined && !requested.includes(claim),
      ),
    };
  }

  private async chainState(orderId: string, record: ProductCredentialRecord) {
    const gateway = this.dependencies.gateway();
    const order = await gateway.productOrder(orderId, await gateway.order(orderId));
    const chain = order && (await gateway.credential(record.credentialId));
    if (!order) throw invalid();
    const ours = !!chain && isOurs(chain, record, order.order);
    return {
      order,
      valid: ours && chain!.valid && !(await revokedByAdministrator(gateway, record, false)),
      credentialHash: ours ? chain!.credentialHash : '',
      dead: isDeadProductOrder(order, this.now()),
    };
  }

  private summary(request: ProductProofRequest, reference: CompanyProofReference) {
    return {
      requestId: request.requestId,
      status: productRequestStatus(reference, this.now()),
      productBatchId: request.productBatchId,
      retailerWallet: request.presenter,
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
    return { request, reference, actor };
  }

  private async retrieve(cid: string, hash: string) {
    const content = await this.dependencies.contentStore.retrieveAndDecrypt?.(cid);
    if (!content || !same(sha256(content), hash))
      throw new ProductCredentialError(
        'PRESENTATION_CONTENT_UNAVAILABLE',
        'The encrypted request content could not be retrieved and checked.',
        503,
      );
    return content;
  }

  private async storedSdJwt(record: ProductCredentialRecord) {
    const { sdJwt } = JSON.parse(
      await this.dependencies.contentStore.decrypt(record.encryptedPayload),
    );
    return String(sdJwt);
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
