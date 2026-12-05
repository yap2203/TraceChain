import { stdout } from 'node:process';
import { createHash } from 'node:crypto';
import '../config/load-env.js';
import { loadBackendSecrets } from '../config/backend-runtime.js';
import { loadBlockchainEnvironment } from '../config/blockchain-env.js';
import { loadCredentialStoragePaths } from '../config/credential-storage-env.js';
import { JsonProductionFlowRepository } from '../modules/production-flow/production-flow.repository.js';
import { IpfsEncryptedCredentialStore } from '../modules/ssi/encrypted-credential.store.js';
import { EthersOrdersGateway } from '../modules/orders/orders.gateway.js';
import type { CustodyOffer } from '../modules/orders/custody-offers.js';

/**
 * Dry-run assessment of legacy local custody offers in production-flow.json.
 * Never modifies local records, never submits transactions, and never prints secrets or PII.
 */
async function main() {
  const apply = process.argv.includes('--apply');
  if (apply) {
    throw new Error(
      'CustodyOfferRegistry writes require stakeholder wallet signatures. Export prepared calldata per participant instead of server-side signing.',
    );
  }
  const { ipfsEncryptionKey } = loadBackendSecrets();
  const { productionWorkflowStorePath } = loadCredentialStoragePaths();
  const chain = loadBlockchainEnvironment();
  if (!process.env.SUPPLY_ORDERS_ADDRESS || !chain.CUSTODY_OFFER_REGISTRY_ADDRESS) {
    throw new Error('Configure SUPPLY_ORDERS_ADDRESS and CUSTODY_OFFER_REGISTRY_ADDRESS first.');
  }

  const repository = new JsonProductionFlowRepository(productionWorkflowStorePath);
  const store = new IpfsEncryptedCredentialStore(ipfsEncryptionKey, '', '');
  const gateway = new EthersOrdersGateway(
    Number(process.env.CHAIN_ID ?? 11155111),
    process.env.SUPPLY_ORDERS_ADDRESS,
    chain.CHAIN_RPC_URL,
    {
      stakeholders: chain.STAKEHOLDER_REGISTRY_ADDRESS,
      credentials: chain.CREDENTIAL_REGISTRY_ADDRESS,
      ingredients: chain.INGREDIENT_REGISTRY_ADDRESS,
      products: chain.PRODUCT_REGISTRY_ADDRESS,
      evidence: chain.EVIDENCE_REGISTRY_ADDRESS,
      custody: chain.CUSTODY_TRANSFER_ADDRESS,
      custodyOffers: chain.CUSTODY_OFFER_REGISTRY_ADDRESS,
    },
  );

  const records = (await repository.listPrivate('transfers')).filter(
    (record) => record.recordType === 'custody-offer',
  );
  const summary = {
    totalLocalOffers: records.length,
    alreadyOnChain: 0,
    alreadyDispatchedOnChain: 0,
    pendingRecoverable: [] as Array<{ offerId: string; kind: number; status: string; cid: string }>,
    expiredOrClosed: 0,
    corruptedOrUnreadable: 0,
  };

  for (const record of records) {
    try {
      const serialized = await store.decrypt(record.payload);
      const hash = `0x${createHash('sha256').update(serialized).digest('hex')}`;
      if (hash.toLowerCase() !== record.contentHash.toLowerCase()) {
        summary.corruptedOrUnreadable++;
        continue;
      }
      const offer = JSON.parse(serialized) as CustodyOffer;
      const chainOffer = await gateway.read('custodyOffers', 'getOffer', [offer.offerId]);
      if (Number(chainOffer.status ?? 0) !== 0) {
        summary.alreadyOnChain++;
        continue;
      }
      if (
        ['REJECTED', 'CANCELLED', 'EXPIRED'].includes(offer.status) ||
        offer.expiresAt <= Date.now() / 1000
      ) {
        summary.expiredOrClosed++;
        continue;
      }
      if (offer.shipmentId) {
        summary.alreadyDispatchedOnChain++;
        continue;
      }
      summary.pendingRecoverable.push({
        offerId: offer.offerId,
        kind: offer.kind,
        status: offer.status,
        cid: record.cid,
      });
    } catch {
      summary.corruptedOrUnreadable++;
    }
  }

  stdout.write(JSON.stringify({ dryRun: true, ...summary }, null, 2) + '\n');
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
