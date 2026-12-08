import express from 'express';
import request from 'supertest';
import { id } from 'ethers';
import { createOrderCredentialRouter } from '../order-credentials/order-credential.routes.js';
import { describe, expect, it, vi } from 'vitest';
import { IngredientCredentialService } from './ingredient-credential.service.js';
import { ProductCredentialService } from '../product-credentials/product-credential.service.js';
import type { BatchRuntime } from '../order-credentials/batch-runtime.js';

function fixture(
  kind: string,
  Service: typeof IngredientCredentialService | typeof ProductCredentialService,
) {
  const resolved = {
    actor: { address: 'supplier' },
    context: { evidence: { kind } },
  };
  const detail = {
    credentialId: 'batch-vc',
    attached: true,
    verification: { verified: true },
    attachmentPending: false,
  };
  const runtime = {
    resolveOrderIfBatch: vi.fn().mockResolvedValue(resolved),
    detail: vi.fn().mockResolvedValue(detail),
    approval: vi.fn().mockResolvedValue({ credentialId: 'batch-vc' }),
    ready: vi.fn(),
    dispatch: vi.fn().mockResolvedValue('ALLOWED'),
    context: vi.fn(),
  };
  const service = new Service(runtime as never);
  return { service, runtime, resolved, detail };
}

describe.each([
  ['ingredient', IngredientCredentialService],
  ['product', ProductCredentialService],
] as const)('%s Batch VC order attachment', (kind, Service) => {
  it('reuses verified batch evidence and never prepares an issuance transaction', async () => {
    const f = fixture(kind, Service);
    expect(await f.service.detail('session', 'order')).toMatchObject({ credentialId: 'batch-vc' });
    expect(f.runtime.detail).toHaveBeenCalledWith('session', 'order', f.resolved);
  });
  it('refuses unverified batch evidence and never issues a fallback credential', async () => {
    const f = fixture(kind, Service);
    f.detail.verification.verified = false;
    await expect(f.service.attachmentReady('session', 'order')).rejects.toMatchObject({
      code: 'BATCH_EVIDENCE_REQUIRED',
    });
  });
  it('removes per-order registration and revocation endpoints without touching the shared Batch VC', async () => {
    const f = fixture(kind, Service);
    const app = express();
    app.use(express.json());
    app.use(
      createOrderCredentialRouter(() => f.service, 'session', {
        code: 'UNAVAILABLE',
        message: 'Unavailable',
      }),
    );
    await request(app)
      .post(`/${id('order')}/prepare`)
      .send({})
      .expect(404);
    await request(app)
      .post(`/${id('order')}/revoke/prepare`)
      .send({})
      .expect(404);
    expect(f.runtime.resolveOrderIfBatch).not.toHaveBeenCalled();
  });
  it('rejects another item-kind substitution', async () => {
    const f = fixture(kind, Service);
    f.resolved.context.evidence.kind = kind === 'ingredient' ? 'product' : 'ingredient';
    await expect(f.service.detail('session', 'order')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    expect(f.runtime.detail).not.toHaveBeenCalled();
  });
  it('propagates participant denial and unavailable evidence without a local fallback', async () => {
    const f = fixture(kind, Service);
    f.runtime.resolveOrderIfBatch.mockRejectedValue(new Error('Not authorized'));
    await expect(f.service.detail('session', 'order')).rejects.toThrow('Not authorized');
    f.runtime.resolveOrderIfBatch.mockResolvedValue(undefined);
    await expect(f.service.attachmentReady('session', 'order')).rejects.toMatchObject({
      code: 'BATCH_EVIDENCE_REQUIRED',
    });
  });
  it('checks current evidence for approval and dispatch, and does no issuance-file reads for lists', async () => {
    const f = fixture(kind, Service);
    await f.service.approvalState('session', 'order');
    expect(f.runtime.approval).toHaveBeenCalledWith('session', 'order', f.resolved);
    expect(await f.service.dispatchState('order', { seller: 'supplier', buyer: 'buyer' })).toBe(
      'ALLOWED',
    );
    expect(f.runtime.dispatch).toHaveBeenCalledWith(
      'order',
      { seller: 'supplier', buyer: 'buyer' },
      f.resolved,
    );
    f.runtime.resolveOrderIfBatch.mockClear();
    expect(await f.service.statuses(['order'])).toEqual(new Map());
    expect(f.runtime.resolveOrderIfBatch).not.toHaveBeenCalled();
  });
  it('does not accept an attachment whose approval event is still indexing', async () => {
    const f = fixture(kind, Service);
    f.detail.attached = false;
    f.detail.attachmentPending = true;
    await expect(f.service.attachmentReady('session', 'order')).rejects.toMatchObject({
      code: 'BATCH_ATTACHMENT_SYNCING',
    });
  });
});
