import type { BatchRuntime } from '../order-credentials/batch-runtime.js';
import type { ProductCredentialReader } from '../orders/orders.service.js';

export class OrderCredentialError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

/** Order attachments reuse original-holder batch evidence; they never issue per-order VCs. */
export class OrderCredentialService implements ProductCredentialReader {
  constructor(
    private readonly runtime: BatchRuntime,
    private readonly kind: 'ingredient' | 'product',
  ) {}

  private async resolve(sessionId: string | undefined, orderId: string, internal = false) {
    const resolved = await this.runtime.resolveOrderIfBatch(orderId, { sessionId, internal });
    if (!resolved)
      throw new OrderCredentialError(
        'BATCH_EVIDENCE_REQUIRED',
        `This ${this.kind} needs valid registered Batch VC evidence.`,
      );
    if (resolved.context.evidence.kind !== this.kind)
      throw new OrderCredentialError(
        'NOT_FOUND',
        `The ${this.kind} order evidence was not found.`,
        404,
      );
    return resolved;
  }
  async detail(sessionId: string | undefined, orderId: string) {
    return this.runtime.detail(sessionId, orderId, await this.resolve(sessionId, orderId));
  }
  async approvalState(sessionId: string | undefined, orderId: string) {
    return this.runtime.approval(sessionId, orderId, await this.resolve(sessionId, orderId));
  }
  async attachmentReady(sessionId: string | undefined, orderId: string) {
    const detail = await this.detail(sessionId, orderId);
    if (!detail.attached || !detail.verification.verified)
      throw new OrderCredentialError(
        detail.attachmentPending ? 'BATCH_ATTACHMENT_SYNCING' : 'BATCH_EVIDENCE_REQUIRED',
        detail.attachmentPending
          ? 'Approval confirmed. Retry loading its Batch VC attachment; do not repeat approval.'
          : 'Valid attached Batch VC evidence is required for this operation.',
      );
  }
  batchReady(batchId: string, owner: string) {
    return this.runtime.ready(this.kind, batchId, owner);
  }
  async supported() {
    await this.runtime.context(this.kind);
    return true;
  }
  async statuses(_orderIds: string[]): Promise<Map<string, string>> {
    return new Map();
  }
  async dispatchState(orderId: string, order: { seller: string; buyer: string }) {
    return this.runtime.dispatch(orderId, order, await this.resolve(undefined, orderId, true));
  }
}
