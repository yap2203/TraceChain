import { app } from './app.js';
import { env } from './config/env.js';
import { openExistingIssuer, BackendStartupError } from './config/backend-runtime.js';
import { loadCredentialStoragePublicEnvironment } from './config/credential-storage-env.js';
import { loadBlockchainEnvironment } from './config/blockchain-env.js';
import {
  blockchainProvider,
  validateBlockchainRpcStartup,
} from './modules/blockchain/rpc-provider.js';
import {
  configureEventIndexStore,
  warmContractEventIndexes,
} from './modules/blockchain/contract-events.js';
import { dataDirectory } from './config/data-directory.js';
import {
  configureIpfsEnvelopeCacheStore,
  flushIpfsEnvelopeCache,
} from './modules/ssi/encrypted-credential.store.js';
import { configureReadModelStore } from './modules/orders/read-model.js';
import {
  configureDisplayReadCacheStore,
  flushDisplayReadCache,
} from './modules/blockchain/display-read-cache.js';

try {
  configureReadModelStore(dataDirectory());
  configureDisplayReadCacheStore(dataDirectory());
  configureIpfsEnvelopeCacheStore(dataDirectory());
  configureEventIndexStore(dataDirectory());
  await openExistingIssuer();
  loadCredentialStoragePublicEnvironment();
  const blockchain = loadBlockchainEnvironment();
  const configuredContracts = [
    blockchain.STAKEHOLDER_REGISTRY_ADDRESS,
    blockchain.CREDENTIAL_REGISTRY_ADDRESS,
    blockchain.EVIDENCE_REGISTRY_ADDRESS,
    blockchain.INGREDIENT_REGISTRY_ADDRESS,
    blockchain.PRODUCT_REGISTRY_ADDRESS,
    blockchain.CUSTODY_TRANSFER_ADDRESS,
    ...[
      process.env.SUPPLY_ORDERS_ADDRESS,
      process.env.COMPANY_PROOF_REGISTRY_ADDRESS,
      blockchain.CUSTODY_OFFER_REGISTRY_ADDRESS,
    ].filter((address): address is string => !!address),
  ];
  await validateBlockchainRpcStartup(blockchain.CHAIN_RPC_URL, env.CHAIN_ID, configuredContracts);
  const server = app.listen(env.PORT, () => {
    console.log(`TraceChain API listening on port ${env.PORT}`);
    void warmContractEventIndexes(
      blockchainProvider(blockchain.CHAIN_RPC_URL, env.CHAIN_ID),
      configuredContracts,
    ).catch(() => undefined);
  });
  // Persist the debounced ciphertext cache so a restart keeps the latest IPFS envelopes.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close();
      void Promise.all([flushIpfsEnvelopeCache(), flushDisplayReadCache()]).finally(() =>
        process.exit(0),
      );
    });
  }
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  console.error(
    error instanceof BackendStartupError
      ? `${error.code}: ${error.message}`
      : message.startsWith('RPC_')
        ? message
        : 'BACKEND_CONFIGURATION_INVALID: Check the IPFS provider and existing encrypted issuer-store configuration.',
  );
  process.exitCode = 1;
}
