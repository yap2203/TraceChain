import { getAddress } from 'ethers';

import type { TraceChainAgent } from '../agent/tracechain-agent.js';
import { createOrGetAuthorityDid, findAuthorityDid } from './authority-did.service.js';

const alias = (wallet: string) => `tracechain-manufacturer-${getAddress(wallet).toLowerCase()}`;

export async function createOrGetManufacturerIssuerDid(
  agent: TraceChainAgent,
  manufacturerWallet: string,
) {
  return (await createOrGetAuthorityDid(agent, alias(manufacturerWallet))).identifier.did;
}

/** Verification only: never creates a DID. Undefined when this Manufacturer has no issuer here. */
export async function findManufacturerIssuerDid(
  agent: TraceChainAgent,
  manufacturerWallet: string,
) {
  return findAuthorityDid(agent, () => alias(manufacturerWallet));
}
