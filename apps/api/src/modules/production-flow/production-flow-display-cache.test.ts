import { expect, it, vi } from 'vitest';

import { withDisplayReadScope } from '../blockchain/display-read-cache.js';
import { EthersProductionFlowGateway } from './production-flow.gateway.js';

const evidenceAddress = '0x00000000000000000000000000000000000000e1';
const custodyAddress = '0x00000000000000000000000000000000000000c1';
const wallet = '0x1000000000000000000000000000000000000001';
const requestId = '0x' + 'ab'.repeat(32);
const transferId = '0x' + 'cd'.repeat(32);

function fixture() {
  const getRequest = vi.fn(async () => ({
    challengeHash: '0x' + '01'.repeat(32),
    claimsHash: '0x' + '02'.repeat(32),
    dueAt: 10n,
    ingredientBatchId: '0x' + '03'.repeat(32),
    presentationCid: '',
    presentationExpiresAt: 0n,
    presentationHash: '0x' + '00'.repeat(32),
    requestCid: 'cid',
    requester: wallet,
    status: 1n,
    supplier: wallet,
    updatedAt: 1n,
  }));
  const getTransfer = vi.fn(async () => ({
    expectedAt: 1n,
    productBatchId: '0x' + '04'.repeat(32),
    quantity: 5n,
    recipient: wallet,
    sender: wallet,
    shipmentCid: 'cid',
    shipmentHash: '0x' + '05'.repeat(32),
    status: 1n,
  }));
  const gateway = Object.assign(Object.create(EthersProductionFlowGateway.prototype), {
    chainId: 31337,
    addresses: { evidence: evidenceAddress, custody: custodyAddress },
    evidence: { getRequest },
    custody: { getTransfer },
  }) as EthersProductionFlowGateway;
  return { gateway, getRequest, getTransfer };
}

it('serves repeated display reads of evidence requests and transfers from one contract read', async () => {
  const f = fixture();
  await withDisplayReadScope(async () => {
    await f.gateway.getEvidenceRequest(requestId);
    await f.gateway.getEvidenceRequest(requestId);
    await f.gateway.getTransfer(transferId);
    await f.gateway.getTransfer(transferId);
  });
  expect(f.getRequest).toHaveBeenCalledTimes(1);
  expect(f.getTransfer).toHaveBeenCalledTimes(1);
});

it('always reads the live chain outside a display scope, as actions and validation do', async () => {
  const f = fixture();
  await f.gateway.getEvidenceRequest(requestId);
  await f.gateway.getEvidenceRequest(requestId);
  await f.gateway.getTransfer(transferId);
  await f.gateway.getTransfer(transferId);
  expect(f.getRequest).toHaveBeenCalledTimes(2);
  expect(f.getTransfer).toHaveBeenCalledTimes(2);
});
