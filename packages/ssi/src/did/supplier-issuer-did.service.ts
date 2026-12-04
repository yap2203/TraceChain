import { getAddress } from 'ethers';

import type { TraceChainAgent } from '../agent/tracechain-agent.js';
import { createOrGetAuthorityDid, findAuthorityDid } from './authority-did.service.js';

const aliasOf = (wallet: string) => `tracechain-supplier-${getAddress(wallet).toLowerCase()}`;

export async function createOrGetSupplierIssuerDid(agent: TraceChainAgent, supplierWallet: string) {
  const wallet = getAddress(supplierWallet);
  const alias = aliasOf(wallet);
  const result = await createOrGetAuthorityDid(agent, alias);
  return { ...result, alias, supplierWallet: wallet };
}

/** Verification only: never creates a DID. Undefined when this Supplier has no issuer here. */
export async function findSupplierIssuerDid(agent: TraceChainAgent, supplierWallet: string) {
  return findAuthorityDid(agent, () => aliasOf(supplierWallet));
}
