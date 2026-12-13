import { solidityPackedKeccak256 } from 'ethers';
import { dataFile } from './config/data-directory.js';
import { EthersCompanyProofReferences } from './modules/production-flow/company-proof.gateway.js';
import { CompanyRole } from '@tracechain/shared';
import {
  ApplicationDocuments,
  applicationDocumentsRouter,
} from './modules/blockchain/application-documents.js';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import express from 'express';
import {
  getRpcPerformanceMetrics,
  isRpcUnavailableError,
} from './modules/blockchain/rpc-provider.js';

import { env } from './config/env.js';
import { loadBlockchainEnvironment } from './config/blockchain-env.js';
import {
  loadCredentialStoragePaths,
  loadCredentialStoragePublicEnvironment,
} from './config/credential-storage-env.js';
import { loadBackendSecrets } from './config/backend-runtime.js';
import { AuthController } from './modules/auth/auth.controller.js';
import {
  InMemoryNonceRepository,
  InMemorySessionRepository,
} from './modules/auth/auth.repository.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import {
  AuthService,
  mayUseCachedAuthorization,
  runWithAuthorizationFreshness,
} from './modules/auth/auth.service.js';
import {
  EthersBlockchainAuthorizationService,
  BlockchainAuthorizationUnavailableError,
  type BlockchainAuthorizationService,
} from './modules/blockchain/blockchain-authorization.service.js';
import { BlockchainController } from './modules/blockchain/blockchain.controller.js';
import {
  JsonApplicationMetadataRepository,
  type ApplicationMetadataRepository,
} from './modules/blockchain/application-metadata.repository.js';
import {
  ApplicationManifestError,
  ApplicationManifestService,
} from './modules/blockchain/application-manifest.js';
import {
  BlockchainGatewayService,
  type BlockchainGateway,
} from './modules/blockchain/blockchain-gateway.service.js';
import { createBlockchainRouter } from './modules/blockchain/blockchain.routes.js';
import { GatewayLoginAuthorizationResolver } from './modules/blockchain/login-authorization.service.js';
import { readsCurrentState } from './modules/blockchain/read-timing.js';
import { CustodyTransferController } from './modules/custody-transfers/custody-transfer.controller.js';
import {
  EthersCustodyTransferGateway,
  type CustodyTransferGateway,
} from './modules/custody-transfers/custody-transfer.gateway.js';
import { JsonReceiptWorkflowRepository } from './modules/custody-transfers/custody-transfer.repository.js';
import { createCustodyTransferRouter } from './modules/custody-transfers/custody-transfer.routes.js';
import { CustodyTransferService } from './modules/custody-transfers/custody-transfer.service.js';
import {
  JsonDidCommRepository,
  type DidCommRepository,
} from './modules/didcomm/didcomm.repository.js';
import { createDidCommRouter } from './modules/didcomm/didcomm.routes.js';
import { DidCommService } from './modules/didcomm/didcomm.service.js';
import { BackendDidCommAgentService } from './modules/didcomm/backend-agent.service.js';
import { DocumentExtractionController } from './modules/document-extraction/document-extraction.controller.js';
import { createDocumentExtractionRouter } from './modules/document-extraction/document-extraction.routes.js';
import { DocumentExtractionService } from './modules/document-extraction/document-extraction.service.js';
import { IngredientBatchController } from './modules/ingredient-batches/ingredient-batch.controller.js';
import {
  EthersIngredientBatchGateway,
  type IngredientBatchGateway,
} from './modules/ingredient-batches/ingredient-batch.gateway.js';
import {
  JsonIngredientBatchWorkflowRepository,
  type IngredientBatchWorkflowRepository,
} from './modules/ingredient-batches/ingredient-batch.repository.js';
import { createIngredientBatchRouter } from './modules/ingredient-batches/ingredient-batch.routes.js';
import { loadEcosystemEnvironment } from './config/ssi-env.js';
import { createIngredientCredentialRouter } from './modules/ingredient-credentials/ingredient-credential.routes.js';
import { IngredientCredentialService } from './modules/ingredient-credentials/ingredient-credential.service.js';
import { ProductCredentialGateway } from './modules/product-credentials/product-credential.gateway.js';
import { createProductCredentialRouter } from './modules/product-credentials/product-credential.routes.js';
import { ProductCredentialService } from './modules/product-credentials/product-credential.service.js';
import { ProductPresentationService } from './modules/product-credentials/product-presentation.service.js';
import { IngredientBatchService } from './modules/ingredient-batches/ingredient-batch.service.js';
import { ProductionFlowController } from './modules/production-flow/production-flow.controller.js';
import {
  EthersProductionFlowGateway,
  type ProductionFlowGateway,
} from './modules/production-flow/production-flow.gateway.js';
import {
  JsonProductionFlowRepository,
  type ProductionFlowRepository,
} from './modules/production-flow/production-flow.repository.js';
import { createProductionFlowRouter } from './modules/production-flow/production-flow.routes.js';
import { ProductionFlowService } from './modules/production-flow/production-flow.service.js';
import { EthersOrdersGateway } from './modules/orders/orders.gateway.js';
import { createCompanyCredentialResolver } from './modules/orders/company-credential-attachment.js';
import { ReadModelGateway } from './modules/orders/read-model.js';
import { OrdersService } from './modules/orders/orders.service.js';
import {
  buildCredentialPanel,
  CustodyCredentialVpService,
  resolveProductCredential,
} from './modules/orders/custody-credential-vp.js';
import { INDEX_HOLD_MS, minBlockGate } from './modules/blockchain/min-block-gate.js';
import { isTipReadRequest } from './modules/blockchain/tip-read-routes.js';
import { createOrdersRouter } from './modules/orders/orders.routes.js';
import { ProductTraceabilityController } from './modules/product-traceability/product-traceability.controller.js';
import { EthersProductTraceabilityGateway } from './modules/product-traceability/product-traceability.gateway.js';
import { RepositoryTraceabilityMetadataReader } from './modules/product-traceability/product-traceability.metadata.js';
import { createProductTraceabilityRouter } from './modules/product-traceability/product-traceability.routes.js';
import { ProductTraceabilityService } from './modules/product-traceability/product-traceability.service.js';
import { SsiController } from './modules/ssi/ssi.controller.js';
import {
  IpfsEncryptedCredentialStore,
  sharedIpfsEnvelopeCache,
  type CredentialContentStore,
  type EncryptedEnvelopeCache,
} from './modules/ssi/encrypted-credential.store.js';
import {
  IssuanceJournalError,
  JsonCompanyRoleIssuanceRepository,
  type CompanyRoleIssuanceRepository,
} from './modules/ssi/issuance.repository.js';
import { ProductionFlowPersistenceError } from './modules/production-flow/production-flow.repository.js';
import { ReceiptWorkflowPersistenceError } from './modules/custody-transfers/custody-transfer.repository.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from './modules/storage/json-cache.js';
import { createSsiRouter } from './modules/ssi/ssi.routes.js';
import {
  CompanyRoleSsiService,
  createDefaultTraceChainAgentProvider,
  type TraceChainAgentProvider,
} from './modules/ssi/ssi.service.js';
import { StakeholderDirectoryController } from './modules/stakeholder-directory/stakeholder-directory.controller.js';
import { createStakeholderDirectoryRouter } from './modules/stakeholder-directory/stakeholder-directory.routes.js';
import {
  VerifiedStakeholderDirectory,
  type StakeholderDirectory,
} from './modules/stakeholder-directory/stakeholder-directory.service.js';

interface CreateAppOptions {
  applicationMetadataRepository?: ApplicationMetadataRepository;
  authService?: AuthService;
  blockchainGateway?: BlockchainGateway;
  custodyTransferService?: CustodyTransferService;
  documentExtractionService?: DocumentExtractionService;
  ingredientBatchService?: IngredientBatchService;
  productionFlowService?: ProductionFlowService;
  productTraceabilityService?: ProductTraceabilityService;
  ssi?: {
    agentProvider: TraceChainAgentProvider;
    authorityDidAlias: string;
    clock?: () => Date;
  };
}

function companyProofReferences() {
  const address = process.env.COMPANY_PROOF_REGISTRY_ADDRESS;
  if (!address) return undefined;
  return () => {
    const blockchain = loadBlockchainEnvironment();
    return new EthersCompanyProofReferences(
      env.CHAIN_ID,
      blockchain.CHAIN_RPC_URL,
      address,
      blockchain.STAKEHOLDER_REGISTRY_ADDRESS,
    );
  };
}

export function createApp({
  applicationMetadataRepository,
  authService,
  blockchainGateway,
  custodyTransferService,
  documentExtractionService,
  ingredientBatchService,
  productionFlowService,
  productTraceabilityService,
  ssi,
}: CreateAppOptions = {}) {
  const app = express();
  const sessionTtlMs = env.AUTH_SESSION_TTL_SECONDS * 1_000;
  let resolvedGateway = blockchainGateway;
  const authorizationResolver = {
    resolve: async (address: string) => {
      resolvedGateway ??= createDefaultBlockchainGateway();
      const resolver = new GatewayLoginAuthorizationResolver(resolvedGateway);
      // A role is never judged on a page load's or tip read's older or newer pinned block.
      return readsCurrentState(() => resolver.resolve(address));
    },
  };
  let issuanceRepository: CompanyRoleIssuanceRepository | undefined;
  const lazyIssuanceRepository: CompanyRoleIssuanceRepository = {
    find: async (applicationId) => {
      issuanceRepository ??= createIssuanceDependencies().repository;
      return issuanceRepository.find(applicationId);
    },
    list: async () => {
      issuanceRepository ??= createIssuanceDependencies().repository;
      return issuanceRepository.list();
    },
    save: async (record) => {
      issuanceRepository ??= createIssuanceDependencies().repository;
      return issuanceRepository.save(record);
    },
  };
  let listManifestApplicationIdentities:
    | ((walletAddresses?: string[]) => Promise<
        Array<{
          applicationId: string;
          companyName: string;
          role: CompanyRole;
          walletAddress: string;
        }>
      >)
    | undefined;
  const stakeholderDirectory = new VerifiedStakeholderDirectory(authorizationResolver, {
    list: (walletAddresses) =>
      listManifestApplicationIdentities?.(walletAddresses) ?? Promise.resolve([]),
  });
  const resolvedAuthService =
    authService ??
    new AuthService({
      // Read-only (GET) requests may reuse an AUTHORIZED result this long; actions always re-check.
      authorizationCacheMs: Math.min(
        60_000,
        Math.max(0, Number(process.env.AUTH_STATUS_CACHE_MS ?? 15_000) || 0),
      ),
      authorizationResolver,
      configuration: {
        chainId: env.CHAIN_ID,
        domain: env.SIWE_DOMAIN,
        nonceTtlMs: 5 * 60 * 1_000,
        sessionTtlMs,
        uri: env.SIWE_URI,
      },
      nonceRepository: new InMemoryNonceRepository(),
      sessionRepository: new InMemorySessionRepository(),
      stakeholderDirectory,
    });
  const authController = new AuthController(resolvedAuthService, {
    cookieName: env.AUTH_COOKIE_NAME,
    cookieSecure: env.NODE_ENV === 'production',
    sessionTtlMs,
  });
  const defaultSsi = ssi ?? createDefaultTraceChainAgentProvider();
  const didCommRepository = new JsonDidCommRepository(dataFile('didcomm/state.json'));
  const didCommStorage = loadCredentialStoragePaths();
  const backendDidCommAgents = new BackendDidCommAgentService(
    dataFile('didcomm/backend-agents.json'),
    () => loadBackendSecrets().ipfsEncryptionKey,
  );
  let blockchainService: BlockchainAuthorizationService | undefined;
  const blockchainAuthorization: BlockchainAuthorizationService | undefined = ssi
    ? undefined
    : {
        authorize: async (input) => {
          try {
            if (!blockchainService) {
              const blockchain = loadBlockchainEnvironment();
              blockchainService = new EthersBlockchainAuthorizationService(
                blockchain.CHAIN_RPC_URL,
                blockchain.STAKEHOLDER_REGISTRY_ADDRESS,
                blockchain.CREDENTIAL_REGISTRY_ADDRESS,
                env.CHAIN_ID,
              );
            }
            return blockchainService.authorize(input);
          } catch (error) {
            if (error instanceof BlockchainAuthorizationUnavailableError) throw error;
            throw new BlockchainAuthorizationUnavailableError(
              'Blockchain authorization is not configured correctly.',
            );
          }
        },
      };
  const lazyGateway: BlockchainGateway = {
    getRegistryReferences: () => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return (
        resolvedGateway.getRegistryReferences?.() ?? {
          credentialRegistry: '',
          stakeholderRegistry: '',
        }
      );
    },
    listOperationalData: async (account, options) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      if (!resolvedGateway.listOperationalData)
        throw new Error('Operational blockchain reads are unavailable.');
      return resolvedGateway.listOperationalData(account, options);
    },
    getAdministrator: async () => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getAdministrator();
    },
    applicationExists: async (applicationId) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.applicationExists(applicationId);
    },
    getApplicationForIssuance: async (applicationId) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getApplicationForIssuance(applicationId);
    },
    getCredentialState: async (credentialHash) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getCredentialState(credentialHash);
    },
    getCredential: async (credentialId) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getCredential(credentialId);
    },
    getStakeholder: async (account) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getStakeholder(account);
    },
    getEffectiveRole: async (account) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getEffectiveRole(account);
    },
    getRolePermission: async (role, permission) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getRolePermission(role, permission);
    },
    getPersonalPermission: async (account, permission) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      if (!resolvedGateway.getPersonalPermission)
        throw new Error(
          'Individual permissions are unavailable. Update the StakeholderRegistry deployment.',
        );
      return resolvedGateway.getPersonalPermission(account, permission);
    },
    preparePersonalPermission: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      if (!resolvedGateway.preparePersonalPermission)
        throw new Error('Individual permissions are unavailable.');
      return resolvedGateway.preparePersonalPermission(input);
    },
    listApplications: async () => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.listApplications();
    },
    getApplication: async (applicationId) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.getApplication!(applicationId);
    },
    prepareApplication: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareApplication(input);
    },
    prepareRejection: (applicationId, reasonHash) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareRejection(applicationId, reasonHash);
    },
    prepareApplicationApproval: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareApplicationApproval(input);
    },
    prepareCredentialRegistration: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareCredentialRegistration(input);
    },
    prepareCredentialReference: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareCredentialReference(input);
    },
    prepareCredentialLifecycle: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareCredentialLifecycle(input);
    },
    prepareStakeholderLifecycle: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareStakeholderLifecycle(input);
    },
    prepareRolePermission: (input) => {
      if (!resolvedGateway) resolvedGateway = createDefaultBlockchainGateway();
      return resolvedGateway.prepareRolePermission(input);
    },
  };
  const companyApplicationMetadata =
    applicationMetadataRepository ??
    new JsonApplicationMetadataRepository(dataFile('applications/company-metadata.json'));
  const envelopeCache: EncryptedEnvelopeCache = sharedIpfsEnvelopeCache();
  const lazyCredentialContentStore: CredentialContentStore = {
    invalidateEnvelope: async (cid) =>
      withCredentialContentStore(async (store) => store.invalidateEnvelope?.(cid), envelopeCache),
    retrieveEnvelope: async (cid) =>
      withCredentialContentStore((store) => store.retrieveEnvelope!(cid), envelopeCache),
    retrieveAndDecrypt: async (cid) => {
      return withCredentialContentStore((store) => store.retrieveAndDecrypt!(cid), envelopeCache);
    },
    decrypt: async (payload) => {
      return withCredentialContentStore((store) => store.decrypt(payload), envelopeCache);
    },
    encryptAndStore: async (serialized, credentialId) => {
      return withCredentialContentStore(
        (store) => store.encryptAndStore(serialized, credentialId),
        envelopeCache,
      );
    },
  };
  const registryReferences = lazyGateway.getRegistryReferences?.() ?? {
    credentialRegistry: '',
    stakeholderRegistry: '',
  };
  const applicationManifests = new ApplicationManifestService(
    { chainId: env.CHAIN_ID, registryAddress: registryReferences.stakeholderRegistry },
    lazyCredentialContentStore,
    lazyGateway,
  );
  // Display names only: a full registry scan (3+ serial RPC reads) is shared for 30 s. Approved
  // profile references never change; authorization and admin lists keep reading live.
  let applicationScan:
    { at: number; promise: ReturnType<typeof lazyGateway.listApplications> } | undefined;
  const listApplicationsForDisplay = () => {
    if (!applicationScan || Date.now() - applicationScan.at > 30_000) {
      const scan = { at: Date.now(), promise: lazyGateway.listApplications() };
      scan.promise.catch(() => {
        if (applicationScan === scan) applicationScan = undefined;
      });
      applicationScan = scan;
    }
    return applicationScan.promise;
  };
  const applicantScans = new Map<
    string,
    { at: number; promise: ReturnType<typeof lazyGateway.listApplications> }
  >();
  const listApplicantApplicationsForDisplay = (wallet: string) => {
    const key = wallet.toLowerCase();
    const existing = applicantScans.get(key);
    if (existing && Date.now() - existing.at <= 30_000) return existing.promise;
    if (applicantScans.size >= 200) applicantScans.clear();
    const scan = { at: Date.now(), promise: lazyGateway.listApplicationsForApplicant!(wallet) };
    scan.promise.catch(() => {
      if (applicantScans.get(key) === scan) applicantScans.delete(key);
    });
    applicantScans.set(key, scan);
    return scan.promise;
  };
  listManifestApplicationIdentities = async (walletAddresses) => {
    const selectedWallets = walletAddresses
      ? new Set(walletAddresses.map((wallet) => wallet.toLowerCase()))
      : undefined;
    const applications =
      walletAddresses?.length === 1 && lazyGateway.listApplicationsForApplicant
        ? await listApplicantApplicationsForDisplay(walletAddresses[0])
        : await listApplicationsForDisplay();
    const values = await Promise.all(
      applications
        .filter(
          (application) =>
            application.status === 'approved' &&
            (!selectedWallets || selectedWallets.has(application.applicant.toLowerCase())) &&
            !application.encryptedProfileCid.startsWith('local://'),
        )
        .map(async (application) => {
          const { manifest } = await applicationManifests.resolve(application);
          const role = (
            {
              Supplier: CompanyRole.SUPPLIER,
              Manufacturer: CompanyRole.MANUFACTURER,
              Distributor: CompanyRole.DISTRIBUTOR,
              Retailer: CompanyRole.RETAILER,
            } as const
          )[application.requestedRole as 'Supplier' | 'Manufacturer' | 'Distributor' | 'Retailer'];
          return role
            ? {
                applicationId: application.id,
                companyName: manifest.company.companyName,
                role,
                walletAddress: application.applicant,
              }
            : null;
        }),
    );
    return values.filter((value): value is NonNullable<typeof value> => value !== null);
  };
  let resolveOrders!: () => OrdersService;
  const applicationDocuments = new ApplicationDocuments(
    dataFile('applications/documents.encrypted.json'),
    () => lazyCredentialContentStore,
    applicationManifests,
    lazyGateway,
  );
  const blockchainController = new BlockchainController(
    lazyGateway,
    resolvedAuthService,
    env.AUTH_COOKIE_NAME,
    companyApplicationMetadata,
    lazyIssuanceRepository,
    stakeholderDirectory,
    {
      validatePendingCompanyLogo: (input) => resolveOrders().validatePendingCompanyLogo(input),
      savePendingCompanyLogo: (input) => resolveOrders().savePendingCompanyLogo(input),
      hasPendingCompanyLogo: (applicationId, applicantWallet) =>
        resolveOrders().hasPendingCompanyLogo(applicationId, applicantWallet),
      pendingCompanyLogo: (applicationId, applicantWallet) =>
        resolveOrders().pendingCompanyLogo(applicationId, applicantWallet),
    },
    applicationDocuments,
    () => lazyCredentialContentStore,
    applicationManifests,
  );
  let adminWallet: string | undefined;
  // The on-chain ecosystem administrator, read once; the authority DID signs on its behalf.
  const ecosystemAdminWallet = async () => {
    if (adminWallet) return adminWallet;
    const value = await resolveOrdersGateway().read('stakeholders', 'administrator', []);
    if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)) adminWallet = value;
    return adminWallet;
  };
  let ordersGateway: ReadModelGateway | undefined;
  const resolveOrdersGateway = () => {
    if (!ordersGateway) {
      const chain = loadBlockchainEnvironment();
      if (!process.env.SUPPLY_ORDERS_ADDRESS) throw new Error('Order registry is not configured.');
      ordersGateway = new ReadModelGateway(
        new EthersOrdersGateway(
          env.CHAIN_ID,
          process.env.SUPPLY_ORDERS_ADDRESS,
          chain.CHAIN_RPC_URL,
          {
            stakeholders: chain.STAKEHOLDER_REGISTRY_ADDRESS,
            credentials: chain.CREDENTIAL_REGISTRY_ADDRESS,
            ingredients: chain.INGREDIENT_REGISTRY_ADDRESS,
            products: chain.PRODUCT_REGISTRY_ADDRESS,
            evidence: chain.EVIDENCE_REGISTRY_ADDRESS,
            custody: chain.CUSTODY_TRANSFER_ADDRESS,
            ...(chain.CUSTODY_OFFER_REGISTRY_ADDRESS
              ? { custodyOffers: chain.CUSTODY_OFFER_REGISTRY_ADDRESS }
              : {}),
          },
        ),
      );
      if (!chain.CUSTODY_OFFER_REGISTRY_ADDRESS && process.env.NODE_ENV !== 'test') {
        console.warn(
          '[Orders] CUSTODY_OFFER_REGISTRY_ADDRESS is not set; custody offers are using ephemeral local storage and will not survive container restarts.',
        );
      }
    }
    return ordersGateway;
  };
  let custodyCredentialVpService: CustodyCredentialVpService | undefined;
  const resolveCustodyCredentialVp = () => {
    if (!custodyCredentialVpService) {
      const ordersGateway = resolveOrdersGateway();
      const ordersFlowRepo = new JsonProductionFlowRepository(
        didCommStorage.productionWorkflowStorePath,
      );
      const ingredientBatchRepo = new JsonIngredientBatchWorkflowRepository(
        loadCredentialStoragePaths().ingredientWorkflowStorePath,
      );
      custodyCredentialVpService = new CustodyCredentialVpService({
        authService: resolvedAuthService,
        gateway: ordersGateway,
        contentStore: lazyCredentialContentStore,
        repository: ordersFlowRepo,
        ingredientRecords: ingredientBatchRepo,
        companyRoleRepository: lazyIssuanceRepository,
        references: companyProofReferences(),
        agentProvider: defaultSsi.agentProvider,
        trustedAuthorityDid: async () => {
          const alias = defaultSsi.authorityDidAlias;
          const agent = await defaultSsi.agentProvider();
          return (
            await agent.didManagerGetByAlias({
              alias: typeof alias === 'function' ? alias() : alias,
            })
          ).did;
        },
        ecosystemId: () => loadEcosystemEnvironment().ecosystemId,
        ecosystemAdminWallet,
        companyName: async (wallet) => (await stakeholderDirectory.resolve(wallet))?.companyName,
      });
    }
    return custodyCredentialVpService;
  };
  const custodyTransferController = new CustodyTransferController(
    custodyTransferService ??
      createDefaultCustodyTransferService(
        resolvedAuthService,
        stakeholderDirectory,
        lazyCredentialContentStore,
        () => resolveOrdersGateway(),
        () => resolveCustodyCredentialVp(),
      ),
    env.AUTH_COOKIE_NAME,
  );
  let productCredentialGateway: ProductCredentialGateway | undefined;
  const batchRuntime = new BatchRuntime({
    gateway: resolveOrdersGateway,
    agentProvider: defaultSsi.agentProvider,
    authService: resolvedAuthService,
    contentStore: lazyCredentialContentStore,
    repository: new JsonProductionFlowRepository(didCommStorage.productionWorkflowStorePath),
    ecosystemId: () => loadEcosystemEnvironment().ecosystemId,
  });
  const productPresentationService = new ProductPresentationService({
    authService: resolvedAuthService,
    contentStore: lazyCredentialContentStore,
    ecosystemId: () => loadEcosystemEnvironment().ecosystemId,
    gateway: () =>
      (productCredentialGateway ??= new ProductCredentialGateway(resolveOrdersGateway())),
    references: companyProofReferences(),
    batchRuntime,
  });
  const productCredentialService = new ProductCredentialService(batchRuntime);
  const ingredientCredentialService = new IngredientCredentialService(batchRuntime);
  let ordersService: OrdersService | undefined;
  resolveOrders = () => {
    if (!ordersService) {
      const ordersGateway = resolveOrdersGateway();
      const ordersFlowRepo = new JsonProductionFlowRepository(
        didCommStorage.productionWorkflowStorePath,
      );
      const custodyCredentialVp = resolveCustodyCredentialVp();
      ordersService = new OrdersService(
        resolvedAuthService,
        ordersGateway,
        lazyCredentialContentStore,
        ordersFlowRepo,
        resolvedProductionFlowService,
        didCommService,
        stakeholderDirectory,
        (wallet) => applicationManifests.readInitialLocation(wallet),
        {
          read: async (applicationId, applicantWallet) => {
            const application = (await listApplicationsForDisplay()).find(
              (record) =>
                record.id.toLowerCase() === applicationId.toLowerCase() &&
                record.applicant.toLowerCase() === applicantWallet.toLowerCase() &&
                record.status === 'approved' &&
                !record.encryptedProfileCid.startsWith('local://'),
            );
            if (!application) return undefined;
            try {
              const logo = await applicationManifests.readLogo(application);
              return {
                bytes: logo.bytes,
                contentHash: logo.contentHash,
                fileName: logo.fileName,
                mimeType: logo.mimeType,
              };
            } catch (error) {
              if (error instanceof ApplicationManifestError && error.code === 'MEDIA_NOT_FOUND')
                return undefined;
              throw error;
            }
          },
        },
        productCredentialService,
        ingredientCredentialService,
        custodyCredentialVp,
      );
    }
    return ordersService;
  };
  const ordersRouter = createOrdersRouter(resolveOrders, env.AUTH_COOKIE_NAME);
  // All gateways share one provider, so its event-index watermark covers production-flow and custody reads too.
  const sharedMinBlockGate = minBlockGate(() => resolveOrders().indexSource(), {
    tip: isTipReadRequest,
    holdMs: INDEX_HOLD_MS,
  });
  const ssiController = new SsiController(
    new CompanyRoleSsiService({
      agentProvider: defaultSsi.agentProvider,
      authService: resolvedAuthService,
      authorityDidAlias: defaultSsi.authorityDidAlias,
      blockchainAuthorization,
      blockchainGateway: lazyGateway,
      chainId: env.CHAIN_ID,
      clock: 'clock' in defaultSsi ? defaultSsi.clock : undefined,
      credentialContentStore: lazyCredentialContentStore,
      issuanceRepository: lazyIssuanceRepository,
      ecosystemId: () => loadEcosystemEnvironment().ecosystemId,
      applicationProfile: async (applicationId) => {
        const application = (await lazyGateway.listApplications()).find(
          (record) => record.id.toLowerCase() === applicationId.toLowerCase(),
        );
        if (!application) return undefined;
        if (!application.encryptedProfileCid.startsWith('local://')) {
          const { manifest } = await applicationManifests.resolve(application);
          return manifest.company;
        }
        const metadata = await companyApplicationMetadata.find(applicationId);
        return metadata
          ? {
              companyName: metadata.companyName,
              companyRegistrationNumber: metadata.companyRegistrationNumber,
              registrationCountry: metadata.registrationCountry,
            }
          : undefined;
      },
    }),
    env.AUTH_COOKIE_NAME,
  );
  const resolvedIngredientBatchService =
    ingredientBatchService ??
    createDefaultIngredientBatchService(
      resolvedAuthService,
      defaultSsi.agentProvider,
      lazyCredentialContentStore,
      didCommRepository,
    );
  const ingredientBatchController = new IngredientBatchController(
    resolvedIngredientBatchService,
    env.AUTH_COOKIE_NAME,
  );
  if (!ingredientBatchService)
    resolvedIngredientBatchService.configureBatchContext?.(() =>
      batchRuntime.context('ingredient'),
    );
  const documentExtractionController = new DocumentExtractionController(
    documentExtractionService ??
      new DocumentExtractionService({ access: resolvedIngredientBatchService }),
    env.AUTH_COOKIE_NAME,
  );
  const resolvedProductionFlowService =
    productionFlowService ??
    createDefaultProductionFlowService(
      resolvedAuthService,
      defaultSsi.agentProvider,
      async () => {
        const alias = defaultSsi.authorityDidAlias;
        const agent = await defaultSsi.agentProvider();
        return (
          await agent.didManagerGetByAlias({
            alias: typeof alias === 'function' ? alias() : alias,
          })
        ).did;
      },
      lazyCredentialContentStore,
      stakeholderDirectory,
      didCommRepository,
      lazyIssuanceRepository,
      (record) => resolveOrders().deliveryIdentityParticipants(record),
      ecosystemAdminWallet,
    );
  const productionFlowController = new ProductionFlowController(
    resolvedProductionFlowService,
    env.AUTH_COOKIE_NAME,
  );
  if (!productionFlowService) resolvedProductionFlowService.configureBatchRuntime?.(batchRuntime);
  const didCommService = new DidCommService(
    resolvedAuthService,
    didCommRepository,
    stakeholderDirectory,
    backendDidCommAgents,
  );
  const productTraceabilityController = new ProductTraceabilityController(
    productTraceabilityService ??
      createDefaultProductTraceabilityService(
        resolvedAuthService,
        stakeholderDirectory,
        lazyCredentialContentStore,
      ),
    env.AUTH_COOKIE_NAME,
  );

  app.use(
    cors({
      credentials: true,
      origin: env.FRONTEND_URL,
      // allowedHeaders is unset on purpose: cors then reflects the request's headers, so X-Min-Block passes.
      exposedHeaders: [
        'Server-Timing',
        'Retry-After',
        'X-Index-Block',
        'X-Read-Source',
        'X-Read-Block',
      ],
    }),
  );
  app.use(cookieParser());
  app.use('/api', (request, response, next) => {
    const origin = request.get('origin');
    if (
      origin &&
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      origin !== env.FRONTEND_URL
    ) {
      response.status(403).json({
        error: { code: 'UNTRUSTED_ORIGIN', message: 'The request origin is not trusted.' },
      });
      return;
    }
    // Only allow-listed page-list reads may use a cached authorization; everything else is live.
    runWithAuthorizationFreshness(
      !mayUseCachedAuthorization(request.method, request.originalUrl.split('?')[0]!),
      next,
    );
  });

  app.get('/api/health', (_request, response) => {
    const rpc = getRpcPerformanceMetrics();
    response.json({
      status: 'ok',
      service: 'tracechain-api',
      rpc: {
        failovers: rpc.failovers,
        circuitOpens: rpc.circuitOpens,
        endpoints: Object.fromEntries(
          Object.entries(rpc.endpoints).map(([label, endpoint]) => [
            label,
            {
              health: endpoint.health,
              lastObservedBlock: endpoint.lastObservedBlock,
              rollingDurationMs: Math.round(endpoint.rollingDurationMs),
              averageDurationMs: Math.round(endpoint.averageDurationMs),
              rateLimitErrors: endpoint.rateLimitErrors,
              timeouts: endpoint.timeouts,
              failoverIn: endpoint.failoverIn,
              failoverOut: endpoint.failoverOut,
            },
          ]),
        ),
      },
    });
  });

  app.use('/api/auth', express.json({ limit: '10kb' }), createAuthRouter(authController));
  app.use(
    '/api/didcomm',
    express.json({ limit: '300kb' }),
    createDidCommRouter(didCommService, env.AUTH_COOKIE_NAME),
  );
  app.use(
    '/api/stakeholders',
    createStakeholderDirectoryRouter(
      new StakeholderDirectoryController(
        resolvedAuthService,
        stakeholderDirectory,
        env.AUTH_COOKIE_NAME,
      ),
    ),
  );
  app.use('/api/ssi', express.json({ limit: '256kb' }), createSsiRouter(ssiController));
  app.use('/api/orders', express.json({ limit: '4mb' }), ordersRouter);
  app.use(
    '/api/product-batch-credentials',
    express.json({ limit: '2kb' }),
    createOrderCredentialRouter(
      () => ({
        detail: (session, batchId) => batchRuntime.productDetail(session, batchId),
      }),
      env.AUTH_COOKIE_NAME,
      { code: 'BATCH_EVIDENCE_UNAVAILABLE', message: 'Batch evidence is temporarily unavailable.' },
      (router, handle) => {
        router.post(
          '/:orderId/prepare',
          handle((request, session) => {
            noBody.parse(request.body ?? {});
            return batchRuntime.registerProduct(
              session,
              orderCredentialReference.parse(request.params.orderId),
            );
          }),
        );
      },
    ),
  );
  // A request with every field and a non-Latin purpose can pass 1 KB; a presentation is larger still.
  app.post('/api/product-credentials/presentation-requests', express.json({ limit: '4kb' }));
  app.post(
    '/api/product-credentials/presentation-requests/:requestId/present',
    express.json({ limit: '64kb' }),
  );
  app.use(
    '/api/product-credentials',
    express.json({ limit: '1kb' }),
    createProductCredentialRouter(
      () => productCredentialService,
      env.AUTH_COOKIE_NAME,
      () => productPresentationService,
    ),
  );
  app.use(
    '/api/ingredient-credentials',
    express.json({ limit: '1kb' }),
    createIngredientCredentialRouter(() => ingredientCredentialService, env.AUTH_COOKIE_NAME),
  );
  app.use('/api/ingredients', createDocumentExtractionRouter(documentExtractionController));
  app.use(
    '/api/ingredient-batches',
    sharedMinBlockGate,
    createIngredientBatchRouter(ingredientBatchController),
  );
  app.use(
    '/api/blockchain',
    express.json({ limit: '58mb' }),
    applicationDocumentsRouter(
      applicationDocuments,
      resolvedAuthService,
      lazyGateway,
      env.AUTH_COOKIE_NAME,
    ),
  );
  app.use(
    '/api/blockchain',
    express.json({ limit: '4mb' }),
    createBlockchainRouter(blockchainController),
  );
  app.use(
    '/api/custody-transfers',
    express.json({ limit: '24mb' }),
    createCustodyTransferRouter(custodyTransferController, sharedMinBlockGate),
  );
  app.use(
    '/api/production-flow',
    express.json({ limit: '64kb' }),
    createProductionFlowRouter(productionFlowController, sharedMinBlockGate),
  );
  const companyRoleJournal = new JsonCompanyRoleIssuanceRepository(
    didCommStorage.workflowStorePath,
  );
  app.use(
    '/api/product-traceability',
    express.json({ limit: '4kb' }),
    createProductTraceabilityRouter(productTraceabilityController),
  );

  app.use(
    (
      error: Error & { type?: string },
      _request: express.Request,
      response: express.Response,
      _next: express.NextFunction,
    ) => {
      if (error.type === 'entity.too.large') {
        response.status(413).json({
          error: { code: 'PAYLOAD_TOO_LARGE', message: 'The request is too large.' },
        });
        return;
      }

      if (error instanceof SyntaxError && 'body' in error) {
        response.status(400).json({
          error: { code: 'INVALID_JSON', message: 'The request body must contain valid JSON.' },
        });
        return;
      }

      if (
        error instanceof IssuanceJournalError ||
        error instanceof ProductionFlowPersistenceError ||
        error instanceof ReceiptWorkflowPersistenceError ||
        error instanceof JsonCacheCorruptionError ||
        error instanceof JsonCacheStorageError
      ) {
        response.status(503).json({ error: { code: error.code, message: error.message } });
        return;
      }

      if (isRpcUnavailableError(error)) {
        response.setHeader('Retry-After', '30');
        response.status(503).json({
          error: {
            code: 'BLOCKCHAIN_UNAVAILABLE',
            message: 'Blockchain providers are temporarily busy. Please retry shortly.',
          },
        });
        return;
      }

      console.error('Unhandled API error', {
        message: error.message,
        name: error.name,
        stack: error.stack,
      });

      response.status(500).json({
        error: { code: 'INTERNAL_ERROR', message: 'An unexpected server error occurred.' },
      });
    },
  );

  return app;
}

function createDefaultBlockchainGateway() {
  const blockchain = loadBlockchainEnvironment();
  return new BlockchainGatewayService(
    env.CHAIN_ID,
    blockchain.CHAIN_RPC_URL,
    blockchain.STAKEHOLDER_REGISTRY_ADDRESS,
    blockchain.CREDENTIAL_REGISTRY_ADDRESS,
    blockchain.INGREDIENT_REGISTRY_ADDRESS,
    blockchain.PRODUCT_REGISTRY_ADDRESS,
    blockchain.CUSTODY_TRANSFER_ADDRESS,
    blockchain.EVIDENCE_REGISTRY_ADDRESS,
  );
}

function createDefaultProductTraceabilityService(
  authService: AuthService,
  stakeholderDirectory: StakeholderDirectory,
  contentStore: CredentialContentStore,
) {
  let blockchain: ReturnType<typeof loadBlockchainEnvironment> | undefined;
  let gateway: EthersProductTraceabilityGateway | undefined;
  const configuration = () => {
    blockchain ??= loadBlockchainEnvironment();
    return {
      chainId: env.CHAIN_ID,
      productRegistryAddress: blockchain.PRODUCT_REGISTRY_ADDRESS,
      publicAppUrl: env.VITE_PUBLIC_APP_URL,
    };
  };
  const resolveGateway = () => {
    const resolved = configuration();
    gateway ??= new EthersProductTraceabilityGateway(env.CHAIN_ID, blockchain!.CHAIN_RPC_URL, {
      credential: blockchain!.CREDENTIAL_REGISTRY_ADDRESS,
      custody: blockchain!.CUSTODY_TRANSFER_ADDRESS,
      ingredient: blockchain!.INGREDIENT_REGISTRY_ADDRESS,
      product: resolved.productRegistryAddress,
    });
    return gateway;
  };
  const metadata = new RepositoryTraceabilityMetadataReader(contentStore, {
    ingredient: async (batchId) => {
      const record = await resolveGateway().getIngredient(batchId);
      return record ? { cid: record.encryptedCid, contentHash: record.metadataHash } : undefined;
    },
    product: async (batchId) => {
      const record = await resolveGateway().getProduct(batchId);
      return record ? { cid: record.publicCid, contentHash: record.metadataHash } : undefined;
    },
  });
  return new ProductTraceabilityService({
    authService,
    configuration,
    gateway: {
      getCredential: (id) => resolveGateway().getCredential(id),
      getIngredient: (id) => resolveGateway().getIngredient(id),
      getIngredientLinks: (id) => resolveGateway().getIngredientLinks(id),
      getProduct: (id) => resolveGateway().getProduct(id),
      listTransfers: (id) => resolveGateway().listTransfers(id),
    },
    metadata,
    stakeholderDirectory,
  });
}

function createDefaultCustodyTransferService(
  authService: AuthService,
  stakeholderDirectory: StakeholderDirectory,
  contentStore: CredentialContentStore,
  resolveOrdersGateway?: () => ReadModelGateway,
  resolveCustodyCredentialVp?: () => CustodyCredentialVpService,
) {
  let blockchainEnvironment: ReturnType<typeof loadBlockchainEnvironment> | undefined;
  let gateway: CustodyTransferGateway | undefined;
  let metadataGateway: EthersProductTraceabilityGateway | undefined;
  let permissionGateway: BlockchainGatewayService | undefined;
  const configuration = () => {
    blockchainEnvironment ??= loadBlockchainEnvironment();
    return {
      chainId: env.CHAIN_ID,
      contractAddress: blockchainEnvironment.CUSTODY_TRANSFER_ADDRESS,
      publicAppUrl: env.VITE_PUBLIC_APP_URL,
    };
  };

  const lazyGateway: CustodyTransferGateway = {
    getReceiptEvidenceReference: async (transferId) => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.getReceiptEvidenceReference(transferId);
    },
    getRejectionEvidenceReference: async (transferId) => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.getRejectionEvidenceReference(transferId);
    },
    getDiscrepancy: async (transferId) => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.getDiscrepancy(transferId);
    },
    getTransfer: async (transferId) => {
      const resolvedConfiguration = configuration();
      gateway ??= new EthersCustodyTransferGateway(
        resolvedConfiguration.chainId,
        blockchainEnvironment!.CHAIN_RPC_URL,
        resolvedConfiguration.contractAddress,
      );
      return gateway.getTransfer(transferId);
    },
    listDiscrepancies: async () => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.listDiscrepancies();
    },
    prepareDiscrepancyReport: (input) => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.prepareDiscrepancyReport(input);
    },
    prepareDiscrepancyResolution: (input) => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.prepareDiscrepancyResolution(input);
    },
    prepareReceiptConfirmation: (input) => {
      const resolvedConfiguration = configuration();
      gateway ??= new EthersCustodyTransferGateway(
        resolvedConfiguration.chainId,
        blockchainEnvironment!.CHAIN_RPC_URL,
        resolvedConfiguration.contractAddress,
      );
      return gateway.prepareReceiptConfirmation(input);
    },
    prepareRejection: (input) => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.prepareRejection(input);
    },
    prepareAttachCredential: (input) => {
      configuration();
      gateway ??= new EthersCustodyTransferGateway(
        env.CHAIN_ID,
        blockchainEnvironment!.CHAIN_RPC_URL,
        blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
      );
      return gateway.prepareAttachCredential!(input);
    },
  };

  const productMetadata = new RepositoryTraceabilityMetadataReader(contentStore, {
    ingredient: async (batchId) => {
      const resolved = configuration();
      metadataGateway ??= new EthersProductTraceabilityGateway(
        resolved.chainId,
        blockchainEnvironment!.CHAIN_RPC_URL,
        {
          credential: blockchainEnvironment!.CREDENTIAL_REGISTRY_ADDRESS,
          custody: blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
          ingredient: blockchainEnvironment!.INGREDIENT_REGISTRY_ADDRESS,
          product: blockchainEnvironment!.PRODUCT_REGISTRY_ADDRESS,
        },
      );
      const record = await metadataGateway.getIngredient(batchId);
      return record ? { cid: record.encryptedCid, contentHash: record.metadataHash } : undefined;
    },
    product: async (batchId) => {
      const resolved = configuration();
      metadataGateway ??= new EthersProductTraceabilityGateway(
        resolved.chainId,
        blockchainEnvironment!.CHAIN_RPC_URL,
        {
          credential: blockchainEnvironment!.CREDENTIAL_REGISTRY_ADDRESS,
          custody: blockchainEnvironment!.CUSTODY_TRANSFER_ADDRESS,
          ingredient: blockchainEnvironment!.INGREDIENT_REGISTRY_ADDRESS,
          product: blockchainEnvironment!.PRODUCT_REGISTRY_ADDRESS,
        },
      );
      const record = await metadataGateway.getProduct(batchId);
      return record ? { cid: record.publicCid, contentHash: record.metadataHash } : undefined;
    },
  });

  return new CustodyTransferService({
    authService,
    configuration,
    contentStore,
    gateway: lazyGateway,
    hasReceiptPermission: async (address, permission) => {
      permissionGateway ??= createDefaultBlockchainGateway();
      return (await permissionGateway.getPersonalPermission(address, permission)).effective;
    },
    productMetadata,
    receiptRepository: new JsonReceiptWorkflowRepository(
      dataFile('issuance/custody-receipts.json'),
    ),
    stakeholderDirectory,
    ...(resolveOrdersGateway
      ? {
          resolveCompanyCredential: async (wallet, roleLabel, credentialId, context) => {
            const gateway = resolveOrdersGateway();
            let reference = credentialId;
            if ((!reference || /^0x0{64}$/i.test(reference)) && context) {
              // Another page may hold the reference: this transfer's warehouse position.
              try {
                const location = await gateway.read(
                  'custody',
                  context.side === 'sender' ? 'dispatchLocation' : 'receivingLocation',
                  [context.transferId],
                );
                const sources = [
                  context.transferId,
                  solidityPackedKeccak256(
                    ['bytes32', 'address', 'bytes32'],
                    [context.productBatchId, wallet, location],
                  ),
                ];
                for (const source of sources) {
                  const held = await gateway
                    .read('orders', 'attachedCredentials', [source, wallet])
                    .catch(() => undefined);
                  if (typeof held === 'string' && !/^0x0{64}$/i.test(held)) {
                    reference = held;
                    break;
                  }
                }
              } catch {
                // The transfer's own reference is all that can be shown.
              }
            }
            return createCompanyCredentialResolver(gateway, contentStore)(
              wallet,
              roleLabel,
              reference,
            );
          },
          isValidCompanyRoleCredential: async (credentialId, subject) => {
            try {
              return Boolean(
                await resolveOrdersGateway().read('credentials', 'isValidCompanyRoleCredential', [
                  credentialId,
                  subject,
                ]),
              );
            } catch {
              return true;
            }
          },
          ...(resolveCustodyCredentialVp
            ? {
                buildCredentialPanel: async ({
                  transferId,
                  productBatchId,
                  sender,
                  actorWallet,
                  actorRole,
                  companyCredentials,
                }) => {
                  const vpService = resolveCustodyCredentialVp();
                  const [vpRequests, productCredential] = await Promise.all([
                    actorWallet ? vpService.listForActor(actorWallet) : Promise.resolve([]),
                    resolveProductCredential(resolveOrdersGateway(), contentStore, productBatchId),
                  ]);
                  return buildCredentialPanel({
                    resourceType: 'CUSTODY_TRANSFER',
                    resourceId: transferId,
                    batchId: productBatchId,
                    manufacturerWallet: sender,
                    actorRole,
                    ...(productCredential ? { productCredential } : {}),
                    companyCredentials,
                    vpRequests,
                  });
                },
              }
            : {}),
        }
      : {}),
  });
}

function createDefaultIngredientBatchService(
  authService: AuthService,
  agentProvider: TraceChainAgentProvider,
  contentStore: CredentialContentStore,
  messagingIdentityResolver: Pick<JsonDidCommRepository, 'findIdentityByWallet'>,
) {
  let gateway: IngredientBatchGateway | undefined;
  let repository: IngredientBatchWorkflowRepository | undefined;
  const resolveGateway = () => {
    if (!gateway) {
      const blockchain = loadBlockchainEnvironment();
      gateway = new EthersIngredientBatchGateway(
        env.CHAIN_ID,
        blockchain.CHAIN_RPC_URL,
        blockchain.STAKEHOLDER_REGISTRY_ADDRESS,
        blockchain.CREDENTIAL_REGISTRY_ADDRESS,
        blockchain.INGREDIENT_REGISTRY_ADDRESS,
      );
    }
    return gateway;
  };
  const lazyGateway: IngredientBatchGateway = {
    assertDeployment: () => resolveGateway().assertDeployment(),
    getBatch: (batchId) => resolveGateway().getBatch(batchId),
    getCredential: (credentialId) => resolveGateway().getCredential(credentialId),
    getSupplierAccess: (wallet, credentialHash) =>
      resolveGateway().getSupplierAccess(wallet, credentialHash),
    listBatchIds: (wallet) => resolveGateway().listBatchIds(wallet),
    listIngredientCredentialIds: (wallet) => resolveGateway().listIngredientCredentialIds(wallet),
    prepareBatchRegistration: (input) => resolveGateway().prepareBatchRegistration(input),
    prepareIngredientCredentialRegistration: (input) =>
      resolveGateway().prepareIngredientCredentialRegistration(input),
  };
  const resolveRepository = () => {
    repository ??= new JsonIngredientBatchWorkflowRepository(
      loadCredentialStoragePaths().ingredientWorkflowStorePath,
    );
    return repository;
  };
  const lazyRepository: IngredientBatchWorkflowRepository = {
    findAttachment: (id) => resolveRepository().findAttachment!(id),
    saveAttachment: (record) => resolveRepository().saveAttachment!(record),
    find: (batchId) => resolveRepository().find(batchId),
    listForSupplier: (wallet) => resolveRepository().listForSupplier(wallet),
    save: (record, replaces) => resolveRepository().save(record, replaces),
  };
  return new IngredientBatchService({
    agentProvider,
    authService,
    contentStore,
    gateway: lazyGateway,
    messagingIdentityResolver,
    repository: lazyRepository,
  });
}

function createDefaultProductionFlowService(
  authService: AuthService,
  agentProvider: TraceChainAgentProvider,
  trustedAuthorityDid: () => Promise<string>,
  contentStore: CredentialContentStore,
  stakeholderDirectory: StakeholderDirectory,
  messagingIdentityRepository: DidCommRepository,
  companyRoleRepository: CompanyRoleIssuanceRepository,
  validateDeliveryIdentity: (
    record: import('./modules/production-flow/production-flow.repository.js').EvidenceWorkflowRecord,
  ) => Promise<boolean>,
  ecosystemAdminWallet: () => Promise<string | undefined>,
) {
  let gateway: ProductionFlowGateway | undefined;
  let repository: ProductionFlowRepository | undefined;
  let ingredientRepository: IngredientBatchWorkflowRepository | undefined;
  const storage = () => loadCredentialStoragePaths();
  const resolveGateway = () => {
    if (!gateway) {
      const blockchain = loadBlockchainEnvironment();
      gateway = new EthersProductionFlowGateway(env.CHAIN_ID, blockchain.CHAIN_RPC_URL, {
        credential: blockchain.CREDENTIAL_REGISTRY_ADDRESS,
        custody: blockchain.CUSTODY_TRANSFER_ADDRESS,
        evidence: blockchain.EVIDENCE_REGISTRY_ADDRESS,
        ingredient: blockchain.INGREDIENT_REGISTRY_ADDRESS,
        product: blockchain.PRODUCT_REGISTRY_ADDRESS,
        stakeholder: blockchain.STAKEHOLDER_REGISTRY_ADDRESS,
      });
    }
    return gateway;
  };
  const lazyGateway: ProductionFlowGateway = {
    presentationDomain: () => resolveGateway().presentationDomain!(),
    companyCredential: (wallet) => resolveGateway().companyCredential!(wallet),
    supportsOptionalProductionEvidence: () =>
      resolveGateway().supportsOptionalProductionEvidence!(),
    getProductionRecord: (batchId) => resolveGateway().getProductionRecord!(batchId),
    listProposedProductBatchIds: (wallet) => resolveGateway().listProposedProductBatchIds!(wallet),
    getReceivedAvailable: (...input) => resolveGateway().getReceivedAvailable!(...input),
    assertDeployment: () => resolveGateway().assertDeployment(),
    getAccess: (...input) => resolveGateway().getAccess(...input),
    getAccepted: (...input) => resolveGateway().getAccepted(...input),
    getCredential: (input) => resolveGateway().getCredential(input),
    getEvidenceRequest: (input) => resolveGateway().getEvidenceRequest(input),
    getIngredient: (input) => resolveGateway().getIngredient(input),
    getInventory: (...input) => resolveGateway().getInventory(...input),
    hasPermission: (...input) => resolveGateway().hasPermission(...input),
    getProduct: (input) => resolveGateway().getProduct(input),
    getProductLinks: (input) => resolveGateway().getProductLinks(input),
    getTransfer: (input) => resolveGateway().getTransfer(input),
    isRoleAuthorized: (...input) => resolveGateway().isRoleAuthorized(...input),
    isTransferable: (input) => resolveGateway().isTransferable(input),
    listActiveDistributors: () => resolveGateway().listActiveDistributors(),
    listActiveRetailers: () => resolveGateway().listActiveRetailers(),
    listReceivedProductBatchIds: (input) => resolveGateway().listReceivedProductBatchIds(input),
    listEvidenceRequestIds: (...input) => resolveGateway().listEvidenceRequestIds(...input),
    listIngredients: () => resolveGateway().listIngredients(),
    prepareAccept: (...input) => resolveGateway().prepareAccept(...input),
    prepareClose: (...input) => resolveGateway().prepareClose(...input),
    prepareEvidenceRequest: (input) => resolveGateway().prepareEvidenceRequest(input),
    prepareEvidenceResponse: (input) => resolveGateway().prepareEvidenceResponse(input),
    prepareProduct: (input) => resolveGateway().prepareProduct(input),
    prepareTransfer: (input) => resolveGateway().prepareTransfer(input),
  };
  const resolveRepository = () =>
    (repository ??= new JsonProductionFlowRepository(storage().productionWorkflowStorePath));
  const lazyRepository: ProductionFlowRepository = {
    findEvidence: (input) => resolveRepository().findEvidence(input),
    findEvidenceByOperation: (...input) => resolveRepository().findEvidenceByOperation(...input),
    findPrivate: (...input) => resolveRepository().findPrivate(...input),
    saveEvidence: (input) => resolveRepository().saveEvidence(input),
    savePrivate: (...input) => resolveRepository().savePrivate(...input),
  };
  const resolveIngredientRepository = () =>
    (ingredientRepository ??= new JsonIngredientBatchWorkflowRepository(
      storage().ingredientWorkflowStorePath,
    ));
  const lazyIngredientRepository: IngredientBatchWorkflowRepository = {
    findAttachment: (id) => resolveIngredientRepository().findAttachment!(id),
    saveAttachment: (record) => resolveIngredientRepository().saveAttachment!(record),
    find: (input) => resolveIngredientRepository().find(input),
    listForSupplier: (input) => resolveIngredientRepository().listForSupplier(input),
    save: (input, replaces) => resolveIngredientRepository().save(input, replaces),
  };
  return new ProductionFlowService({
    walletCompanyExchange: true,
    companyReferences: companyProofReferences(),
    validateDeliveryIdentity,
    agentProvider,
    trustedAuthorityDid,
    ecosystemId: () => loadEcosystemEnvironment().ecosystemId,
    ecosystemAdminWallet,
    authService,
    companyRoleRepository,
    contentStore,
    gateway: lazyGateway,
    ingredientRepository: lazyIngredientRepository,
    messagingIdentityRepository,
    presentationDomain: env.SIWE_DOMAIN,
    repository: lazyRepository,
    stakeholderDirectory,
  });
}

function createIssuanceDependencies() {
  return {
    repository: new JsonCompanyRoleIssuanceRepository(
      loadCredentialStoragePaths().workflowStorePath,
    ),
  };
}

async function withCredentialContentStore<T>(
  operation: (store: CredentialContentStore) => Promise<T>,
  envelopeCache: EncryptedEnvelopeCache,
) {
  const key = loadBackendSecrets().ipfsEncryptionKey;
  try {
    const storage = loadCredentialStoragePublicEnvironment();
    return await operation(
      new IpfsEncryptedCredentialStore(
        key,
        storage.pinningApiUrl,
        storage.pinningToken,
        storage.gatewayUrl,
        envelopeCache,
        storage.filebase,
      ),
    );
  } finally {
    key.fill(0);
  }
}

export const app = createApp();
import { BatchRuntime } from './modules/order-credentials/batch-runtime.js';
import {
  createOrderCredentialRouter,
  noBody,
  orderCredentialReference,
} from './modules/order-credentials/order-credential.routes.js';
