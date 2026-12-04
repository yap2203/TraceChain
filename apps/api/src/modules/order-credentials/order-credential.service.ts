import { createHash, randomBytes } from 'node:crypto';

import { CredentialStatusCode, type CompanyRole } from '@tracechain/shared';
import type { TraceChainAgent } from '@tracechain/ssi';
import type { BatchRuntime } from './batch-runtime.js';
import { getAddress, hexlify } from 'ethers';

import { assertAuthorizationAvailable, type AuthService } from '../auth/auth.service.js';
import type { ChainRecord } from '../orders/orders.gateway.js';
import type { CredentialContentStore } from '../ssi/encrypted-credential.store.js';
import type { TraceChainAgentProvider } from '../ssi/ssi.service.js';
import type {
  ChainOrderCredential,
  ChainOrderItem,
  OrderCredentialGateway,
} from './order-credential.gateway.js';
import type {
  OrderCredentialRecord,
  OrderCredentialRepository,
  OrderCredentialStatus,
} from './order-credential.repository.js';

export class OrderCredentialError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export interface OrderCredentialPolicy {
  /** CredentialRegistry.CredentialType number. */
  credentialType: number;
  codePrefix: string;
  label: string;
  issuer: 'Manufacturer' | 'Supplier';
  issuerRole: CompanyRole;
  orderNoun: string;
}

export interface OrderCredentialDependencies<R extends OrderCredentialRecord, G> {
  agentProvider: TraceChainAgentProvider;
  authService: Pick<AuthService, 'getSession'>;
  contentStore: CredentialContentStore;
  ecosystemId: () => string;
  gateway: () => G;
  repository: OrderCredentialRepository<R>;
  clock?: () => Date;
}

export interface SignedExpectation {
  issuerDid: string;
  ecosystemId: string;
  orderId: string;
  batchId: string;
  holderWallet: string;
  now: number;
}

export interface OrderCredentialDraft {
  expiresAt: number;
  sign(
    agent: TraceChainAgent,
    context: {
      credentialId: string;
      ecosystemId: string;
      issuerDid: string;
      holderWallet: string;
      issuedAt: number;
    },
  ): Promise<string>;
}

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const sha256 = (value: string) => `0x${createHash('sha256').update(value).digest('hex')}`;
export const chainStatus = (status: number): OrderCredentialStatus =>
  status === CredentialStatusCode.REVOKED
    ? 'REVOKED'
    : status === CredentialStatusCode.SUSPENDED
      ? 'SUSPENDED'
      : 'REGISTERED';
const logDegraded = (message: string, error: unknown) =>
  console.warn(message, { name: (error as Error)?.name, code: (error as { code?: string })?.code });

export function matchesOrderCredential(
  chain: ChainOrderCredential,
  record: OrderCredentialRecord,
  order: { seller?: string; buyer?: string },
  credentialType: number,
) {
  return (
    same(chain.credentialHash, record.credentialHash) &&
    same(chain.issuer, String(order.seller)) &&
    same(chain.subject, String(order.buyer)) &&
    chain.credentialType === credentialType
  );
}

/** Re-reads earlier IDs too: a stale failover read must not unblock a replacement or disclosure. */
export async function revokedByAdministrator(
  gateway: OrderCredentialGateway,
  record: OrderCredentialRecord,
  includeCurrent: boolean,
) {
  const ids = [
    ...(record.revokedCredentialIds ?? []),
    ...(includeCurrent ? [record.credentialId] : []),
  ];
  const flags = await Promise.all(ids.map((id) => gateway.administratorRevoked(id)));
  return flags.some(Boolean);
}

export abstract class OrderCredentialService<
  O extends ChainOrderItem,
  R extends OrderCredentialRecord,
  C extends { credentialId: string },
  G extends OrderCredentialGateway,
> {
  protected batchRuntime?: BatchRuntime;
  configureBatchRuntime(runtime: BatchRuntime) {
    this.batchRuntime = runtime;
  }
  protected async resolveBatchIfPresent(
    orderId: string,
    options: { sessionId?: string; internal?: boolean; allowGrant?: boolean } = {},
  ) {
    if (!this.batchRuntime) return { useBatch: false as const };
    if (!(await this.dependencies.repository.list())[this.key(orderId)])
      return { useBatch: true as const, resolved: undefined };
    const resolved = await this.batchRuntime.resolveOrderIfBatch(orderId, options);
    return resolved ? { useBatch: true as const, resolved } : { useBatch: false as const };
  }
  async approvalState(sessionId: string | undefined, orderId: string) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId });
    if (batch.useBatch) return this.batchRuntime!.approval(sessionId, orderId, batch.resolved);
  }
  async batchReady(batchId: string, owner: string, allowLegacy = false) {
    if (this.batchRuntime)
      await this.batchRuntime.ready(
        this.policy.credentialType === 2 ? 'ingredient' : 'product',
        batchId,
        owner,
        allowLegacy,
      );
  }
  async attachmentReady(sessionId: string | undefined, orderId: string) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId });
    if (batch.useBatch) {
      const detail = await this.batchRuntime!.detail(sessionId, orderId, batch.resolved);
      if (!detail.attached || !detail.verification.verified)
        throw this.error(
          detail.attachmentPending ? 'BATCH_ATTACHMENT_SYNCING' : 'BATCH_EVIDENCE_REQUIRED',
          detail.attachmentPending
            ? 'Approval confirmed. Updating the existing Batch VC attachment; retry loading, not approval.'
            : 'Verified batch evidence must be attached before arranging delivery.',
        );
    }
  }
  private readonly pending = new Map<string, Promise<unknown>>();
  protected abstract readonly policy: OrderCredentialPolicy;

  constructor(private readonly dependencies: OrderCredentialDependencies<R, G>) {}

  /** Undefined when the order is not of this credential's item kind. */
  protected abstract chainOrder(
    gateway: G,
    orderId: string,
    order: ChainRecord,
  ): Promise<O | undefined>;
  /** Cancelled or rejected, or expired with nothing delivered or on its way. */
  protected abstract isDead(order: O, now: number): boolean;
  /** Throws unless this approved order may receive a credential now. */
  protected abstract requirePreconditions(order: O): Promise<void>;
  /** Current batch state, reported beside credential verification and never part of it. */
  protected abstract batchState(
    gateway: G,
    batchId: string,
  ): Promise<{ fields: object; blockedReason: string | null }>;
  /** Reads the claim sources; signing happens only after the ecosystem and issuer DID resolve. */
  protected abstract draft(orderId: string, order: O): Promise<OrderCredentialDraft>;
  protected abstract expired(): OrderCredentialError;
  protected abstract createIssuerDid(agent: TraceChainAgent, wallet: string): Promise<string>;
  protected abstract findIssuerDid(
    agent: TraceChainAgent,
    wallet: string,
  ): Promise<string | undefined>;
  protected abstract verifySigned(
    agent: TraceChainAgent,
    sdJwt: string,
    expected: SignedExpectation,
  ): Promise<C>;
  protected abstract claimedIssuerWallet(claims: C): string;
  protected abstract record(base: OrderCredentialRecord, batchId: string): R;
  protected abstract batchOf(record: R): string;

  /** Product display and dispatch specialize this without exposing the signing material. */
  protected displayCredential(claims: C, sdJwt: string, holder: boolean): object | undefined {
    return holder ? { sdJwt, claims } : undefined;
  }
  protected async dispatchEvidenceValid(
    _orderId: string,
    _record: R,
    _chain: ChainOrderCredential,
  ) {
    return true;
  }

  protected error(code: string, message: string, status = 409) {
    return new OrderCredentialError(code, message, status);
  }

  protected isOurs(
    chain: ChainOrderCredential,
    record: R,
    order: { seller?: string; buyer?: string },
  ) {
    return matchesOrderCredential(chain, record, order, this.policy.credentialType);
  }

  async prepare(sessionId: string | undefined, orderId: string) {
    if (this.batchRuntime) {
      const detail = await this.detail(sessionId, orderId);
      if (detail.model === 'batch-v1' && detail.verification?.verified)
        return { state: 'REGISTERED' as const, credentialId: detail.credentialId };
      throw this.error(
        'BATCH_UPGRADE_REQUIRED',
        'Per-order issuance is no longer available. Complete batch credential setup or request an approved upgrade.',
      );
    }
    const { codePrefix: p, label } = this.policy;
    const { gateway, order, actor } = await this.requireIssuer(sessionId, orderId);
    return this.serial(`order:${orderId.toLowerCase()}`, async () => {
      if (!(await gateway.canIssue(actor)))
        throw this.error(
          `${p}_PERMISSION_REQUIRED`,
          `An active ${this.policy.issuer} with the ${label} permission is required.`,
          403,
        );
      const key = this.key(orderId);
      let record = (await this.dependencies.repository.list())[key];
      let registered = record && (await gateway.credential(record.credentialId));
      const holder = record && (await gateway.hashHolder(record.credentialHash));
      // Our registration can be mined between the two reads: look at the ID again.
      if (record && !registered && holder && same(holder, record.credentialId))
        registered = await gateway.credential(record.credentialId);
      const ours = !!(record && registered && this.isOurs(registered, record, order.order));
      if (record && registered && ours) {
        const state = chainStatus(registered.status);
        await this.observe(key, record, state);
        // Revocation is final on chain, so a live order gets a replacement below.
        if (state !== 'REVOKED' || this.isDead(order, this.now()))
          return { state, credentialId: record.credentialId };
      }
      if (
        record &&
        (await revokedByAdministrator(
          gateway,
          record,
          ours && registered?.status === CredentialStatusCode.REVOKED,
        ))
      )
        throw this.error(
          `${p}_REVOKED_BY_ADMINISTRATOR`,
          `The administrator revoked this ${label}, so it cannot be replaced.`,
        );

      if (order.decision !== 1)
        throw this.error(
          'ORDER_NOT_APPROVED',
          'Approve this order and wait for the approval to be confirmed first.',
        );
      if (this.isDead(order, this.now()))
        throw this.error('ORDER_DEAD', 'This order is cancelled or expired.');
      await this.requirePreconditions(order);

      if (!record) {
        record = await this.issue(orderId, order);
        await this.dependencies.repository.create(key, record);
      } else {
        if (
          !same(record.issuerWallet, order.order.seller) ||
          !same(record.holderWallet, order.order.buyer) ||
          !same(this.batchOf(record), order.batchId)
        )
          throw this.error(`${p}_CONFLICT`, 'The saved credential does not match this order.');
        if (ours) {
          const fresh = {
            ...(await this.issue(orderId, order)),
            // One collision replacement per order, across revocations.
            replacedCredentialId: record.replacedCredentialId,
            revokedCredentialIds: [...(record.revokedCredentialIds ?? []), record.credentialId],
          };
          await this.dependencies.repository.update(key, record.credentialId, fresh);
          record = fresh;
        }
        // The ID is held by a record that is not ours, or another ID holds the hash.
        else if (registered || (holder && !same(holder, record.credentialId))) {
          if (record.replacedCredentialId)
            throw this.error(
              'CREDENTIAL_ID_CONFLICT',
              'A replacement credential ID was also taken. Ask the API operator to investigate.',
            );
          const fresh = {
            ...(await this.issue(orderId, order)),
            replacedCredentialId: record.credentialId,
            revokedCredentialIds: record.revokedCredentialIds,
          };
          await this.dependencies.repository.update(key, record.credentialId, fresh);
          record = fresh;
        } else await this.observe(key, record, 'PENDING');
      }
      if (record.expiresAt <= this.now()) throw this.expired();
      const prepared = record;
      return {
        state: 'REGISTRATION_REQUIRED' as const,
        credentialId: prepared.credentialId,
        transaction: await this.simulated(() => gateway.prepareRegistration(actor, prepared)),
      };
    });
  }

  async prepareRevocation(sessionId: string | undefined, orderId: string) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId });
    if (batch.useBatch) {
      await this.batchRuntime!.detail(sessionId, orderId, batch.resolved);
      throw this.error(
        'SHARED_BATCH_REVOCATION_FORBIDDEN',
        'Cancelling one order does not revoke shared batch evidence.',
      );
    }
    const { codePrefix: p } = this.policy;
    const { gateway, order, actor } = await this.requireIssuer(sessionId, orderId);
    if (this.batchRuntime)
      throw this.error(
        'HISTORICAL_CREDENTIAL_READ_ONLY',
        'Historical per-order credentials are read-only. Cancelling an order does not change shared evidence.',
      );
    if (!this.isDead(order, this.now()))
      throw this.error(
        'ORDER_STILL_ACTIVE',
        'Only a cancelled, rejected or expired order releases its credential for revocation.',
      );
    const key = this.key(orderId);
    const record = (await this.dependencies.repository.list())[key];
    const registered = record && (await gateway.credential(record.credentialId));
    if (!record || !registered || !this.isOurs(registered, record, order.order))
      throw this.error(`${p}_NOT_REGISTERED`, 'There is no registered credential to revoke.');
    if (chainStatus(registered.status) === 'REVOKED') {
      await this.observe(key, record, 'REVOKED');
      return { state: 'REVOKED' as const, credentialId: record.credentialId };
    }
    if (await this.suspendedByAdministrator(gateway, record.credentialId, registered.status))
      throw this.error(
        `${p}_ADMINISTRATOR_SUSPENDED`,
        'The administrator suspended this credential, so only the administrator can revoke it.',
      );
    return {
      state: 'REVOCATION_REQUIRED' as const,
      credentialId: record.credentialId,
      transaction: await this.simulated(() =>
        gateway.prepareRevocation(actor, record.credentialId),
      ),
    };
  }

  /** Full verification for the issuing Manufacturer and the holding Retailer only. */
  async detail(sessionId: string | undefined, orderId: string) {
    const batch = await this.resolveBatchIfPresent(orderId, { sessionId });
    if (batch.useBatch) return this.batchRuntime!.detail(sessionId, orderId, batch.resolved);
    const { label } = this.policy;
    const { gateway, order, actor } = await this.participant(sessionId, orderId);
    const key = this.key(orderId);
    const [supported, records] = await Promise.all([
      gateway.supported(),
      this.dependencies.repository.list(),
    ]);
    // An older deployment may lack these reads, and its panel is hidden anyway.
    const batchState = supported
      ? await this.batchState(gateway, order.batchId)
      : { fields: {}, blockedReason: null };
    const record = records[key];
    const orderDead = this.isDead(order, this.now());
    const chain = supported && record ? await gateway.credential(record.credentialId) : undefined;
    const ours = chain && record && this.isOurs(chain, record, order.order) ? chain : undefined;
    let status: OrderCredentialStatus | 'NOT_ISSUED' = record?.status ?? 'NOT_ISSUED';
    if (record && supported) {
      status = ours ? chainStatus(ours.status) : 'PENDING';
      await this.observe(key, record, status);
    }
    // Display only: a failed read hides the buttons, and prepare still fails closed.
    let replacementBlockedReason: string | null = null;
    let revocable = orderDead && (status === 'REGISTERED' || status === 'SUSPENDED');
    try {
      if (record && status === 'REVOKED')
        replacementBlockedReason = (await revokedByAdministrator(gateway, record, true))
          ? 'ADMINISTRATOR_REVOKED'
          : orderDead
            ? 'ORDER_DEAD'
            : order.decision !== 1
              ? 'ORDER_NOT_APPROVED'
              : batchState.blockedReason;
      if (record && ours && revocable)
        revocable = !(await this.suspendedByAdministrator(
          gateway,
          record.credentialId,
          ours.status,
        ));
    } catch (error) {
      logDegraded(`${label} administrator state could not be read`, error);
      replacementBlockedReason = status === 'REVOKED' ? 'UNAVAILABLE' : null;
      revocable = false;
    }
    const base = {
      model: 'legacy-order' as const,
      readOnly: !!this.batchRuntime,
      orderId,
      supported,
      status,
      credentialId: record?.credentialId,
      validUntil: record?.expiresAt,
      expired: !!record && record.expiresAt <= this.now(),
      orderDead,
      revocationRequired: !this.batchRuntime && revocable,
      ...batchState.fields,
      // Offers the button only; prepare enforces every precondition.
      replacementAvailable:
        !this.batchRuntime && status === 'REVOKED' && replacementBlockedReason === null,
      replacementBlockedReason,
    };
    if (!record || !ours) return { ...base, verification: null };

    const { sdJwt, claims, verification } = await this.verifyRegistered(
      orderId,
      order,
      record,
      ours,
    );
    return {
      ...base,
      verification,
      ...(claims
        ? { credential: this.displayCredential(claims, sdJwt, same(actor, order.order.buyer)) }
        : {}),
    };
  }

  /**
   * Checks the stored full copy against the order and its registration. `claims` is present only
   * when it may be disclosed; `sdJwt` is the full credential, so the caller decides who reads it.
   */
  protected async verifyRegistered(
    orderId: string,
    order: O,
    record: R,
    chain: ChainOrderCredential,
  ) {
    const sdJwt = await this.storedSdJwt(record);
    const ecosystemId = this.ecosystemId();
    const agent = await this.agent();
    const issuerDid = await this.findIssuerDid(agent, order.order.seller);
    let claims: C | undefined;
    if (issuerDid && issuerDid === record.issuerDid)
      claims = await this.verifySigned(agent, sdJwt, {
        issuerDid,
        ecosystemId,
        orderId,
        batchId: order.batchId,
        holderWallet: order.order.buyer,
        now: this.now(),
      }).catch(() => undefined);
    const checks = {
      hashMatches: same(sha256(sdJwt), chain.credentialHash),
      // isOurs already bound issuer, holder and type to the order.
      credentialValid: chain.valid,
      // Signature, trusted issuer DID, type, ecosystem, order, batch, holder and expiry.
      signedClaimsValid:
        !!claims &&
        same(claims.credentialId, record.credentialId) &&
        same(this.claimedIssuerWallet(claims), order.order.seller),
      orderActive: !this.isDead(order, this.now()),
    };
    return {
      sdJwt,
      // Claims of a revoked credential are hidden from everyone.
      claims: checks.hashMatches && chainStatus(chain.status) !== 'REVOKED' ? claims : undefined,
      verification: { verified: Object.values(checks).every(Boolean), checks },
    };
  }

  supported() {
    return this.dependencies.gateway().supported();
  }

  /** Dispatch gate. Allowed on older deployments; RPC and record failures throw. */
  async dispatchState(orderId: string, order: { seller: string; buyer: string }) {
    const batch = await this.resolveBatchIfPresent(orderId, { internal: true });
    if (batch.useBatch) return this.batchRuntime!.dispatch(orderId, order, batch.resolved);
    const gateway = this.dependencies.gateway();
    if (!(await gateway.supported())) return 'ALLOWED' as const;
    const key = this.key(orderId);
    const record = (await this.dependencies.repository.list())[key];
    if (!record) return 'REQUIRED' as const;
    const chain = await gateway.credential(record.credentialId);
    if (!chain || !this.isOurs(chain, record, order)) return 'REQUIRED' as const;
    const status = chainStatus(chain.status);
    await this.observe(key, record, status);
    if (status === 'SUSPENDED') return status;
    if (!chain.valid) return 'REQUIRED' as const;
    if (!(await this.dispatchEvidenceValid(orderId, record, chain))) return 'REQUIRED' as const;
    return (await revokedByAdministrator(gateway, record, false))
      ? ('ADMINISTRATOR_REVOKED' as const)
      : ('ALLOWED' as const);
  }

  /** Local records only, one file read for any number of orders. Display only. */
  async statuses(orderIds: string[]) {
    const found = new Map<string, OrderCredentialStatus>();
    try {
      const records = await this.dependencies.repository.list();
      for (const orderId of orderIds) {
        const record = records[this.key(orderId)];
        if (record) found.set(orderId, record.status);
      }
    } catch (error) {
      logDegraded(`${this.policy.label} statuses could not be read`, error);
    }
    return found;
  }

  private async suspendedByAdministrator(gateway: G, credentialId: string, status: number) {
    return chainStatus(status) === 'SUSPENDED' && gateway.administratorSuspended(credentialId);
  }

  /** Signs, checks and stores a credential with a new random ID. */
  private async issue(orderId: string, order: O): Promise<R> {
    const draft = await this.draft(orderId, order);
    const issuerWallet = getAddress(order.order.seller);
    const holderWallet = getAddress(order.order.buyer);
    const ecosystemId = this.ecosystemId();
    const agent = await this.agent();
    // Two orders of one issuer must not race to create the same DID alias.
    const issuerDid = await this.serial(`issuer:${issuerWallet}`, () =>
      this.createIssuerDid(agent, issuerWallet),
    );
    const credentialId = hexlify(randomBytes(32));
    const now = this.now();
    const sdJwt = await draft.sign(agent, {
      credentialId,
      ecosystemId,
      issuerDid,
      holderWallet,
      issuedAt: now,
    });
    await this.verifySigned(agent, sdJwt, {
      issuerDid,
      ecosystemId,
      orderId,
      batchId: order.batchId,
      holderWallet,
      now,
    });
    const stored = await this.dependencies.contentStore
      .encryptAndStore(
        JSON.stringify({ credentialFormat: 'SD_JWT_VC', sdJwt, version: 1 }),
        credentialId,
      )
      .catch(() => {
        throw this.error(
          'ENCRYPTED_STORAGE_UNAVAILABLE',
          `The encrypted ${this.policy.label} could not be stored. No transaction was prepared.`,
          503,
        );
      });
    return this.record(
      {
        credentialId,
        credentialHash: sha256(sdJwt),
        encryptedCid: stored.cid,
        encryptedPayload: stored.payload,
        issuerDid,
        issuerWallet,
        holderWallet,
        expiresAt: draft.expiresAt,
        status: 'PENDING',
      },
      order.batchId,
    );
  }

  private async storedSdJwt(record: R) {
    try {
      const { sdJwt } = JSON.parse(
        await this.dependencies.contentStore.decrypt(record.encryptedPayload),
      );
      if (typeof sdJwt !== 'string') throw new Error('Missing credential.');
      return sdJwt;
    } catch {
      throw this.error(
        `${this.policy.codePrefix}_UNREADABLE`,
        `The stored ${this.policy.label} could not be read.`,
        503,
      );
    }
  }

  private async participant(sessionId: string | undefined, orderId: string) {
    const session = await this.dependencies.authService.getSession(sessionId, {
      includeCompanyIdentity: false,
    });
    assertAuthorizationAvailable(session);
    if (!session.authenticated || !session.authorizationReady || !session.address)
      throw this.error(
        'AUTHORIZATION_REQUIRED',
        'Sign in with an active authorized company wallet.',
        403,
      );
    const gateway = this.dependencies.gateway();
    await gateway.assertDeployment();
    const actor = getAddress(session.address);
    const raw = await gateway.order(orderId);
    const order =
      same(raw.seller, actor) || same(raw.buyer, actor)
        ? await this.chainOrder(gateway, orderId, raw)
        : undefined;
    if (!order)
      throw this.error(
        `${this.policy.codePrefix}_NOT_FOUND`,
        `This ${this.policy.orderNoun} order is unavailable to your company.`,
        404,
      );
    return { gateway, order, actor, role: session.role };
  }

  protected async requireIssuer(sessionId: string | undefined, orderId: string) {
    const value = await this.participant(sessionId, orderId);
    const { issuer, issuerRole, codePrefix, label } = this.policy;
    if (value.role !== issuerRole || !same(value.order.order.seller, value.actor))
      throw this.error(
        `${issuer.toUpperCase()}_REQUIRED`,
        `Only this order’s ${issuer} manages its credential.`,
        403,
      );
    if (!(await value.gateway.supported()))
      throw this.error(
        `${codePrefix}_UPGRADE_REQUIRED`,
        `Deploy the updated contract suite to issue ${label}s.`,
      );
    return value;
  }

  /** Remembers the chain state for lists. A failed write never changes a decision. */
  private async observe(key: string, record: R, status: OrderCredentialStatus) {
    if (record.status === status) return;
    try {
      await this.dependencies.repository.update(key, record.credentialId, { ...record, status });
    } catch (error) {
      logDegraded(`${this.policy.label} status could not be saved`, error);
    }
  }

  protected key(orderId: string) {
    return `${this.dependencies.gateway().deployment}:${orderId.toLowerCase()}`;
  }

  protected ecosystemId() {
    try {
      return this.dependencies.ecosystemId();
    } catch {
      throw this.error(
        'ECOSYSTEM_NOT_CONFIGURED',
        'Ask the API operator to configure TRACECHAIN_ECOSYSTEM_ID and TRACECHAIN_ECOSYSTEM_NAME.',
        503,
      );
    }
  }

  protected async agent() {
    try {
      return await this.dependencies.agentProvider();
    } catch {
      throw this.error(
        'ISSUER_SERVICE_UNAVAILABLE',
        'The credential issuer service is not available.',
        503,
      );
    }
  }

  private async simulated<T>(prepare: () => Promise<T>) {
    try {
      return await prepare();
    } catch (error) {
      if ((error as { code?: string }).code !== 'CALL_EXCEPTION') throw error;
      throw this.error(
        `${this.policy.codePrefix}_TRANSACTION_REJECTED`,
        `The registry would reject this transaction. Refresh and check the ${this.policy.issuer} permission.`,
      );
    }
  }

  protected now() {
    return Math.floor((this.dependencies.clock?.() ?? new Date()).getTime() / 1000);
  }

  // shortcut: serialises within one API process only, like the other JSON workflows.
  protected async serial<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.pending.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(operation);
    this.pending.set(key, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(key) === next) this.pending.delete(key);
    }
  }
}
