/** Read-only chain verification followed by an atomic root .env update. No wallet/key needed. */
import { readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Contract, JsonRpcProvider, ZeroAddress, getAddress, type ContractRunner } from 'ethers';
import { parse } from 'dotenv';

class ConfigurationError extends Error {}
const root = new URL('../../../', import.meta.url);
const environmentPath = fileURLToPath(new URL('.env', root));
// The default matches the ID in the package's deploy:sepolia script.
const deploymentId =
  process.argv.find((value) => value.startsWith('--deployment-id='))?.split('=')[1] ??
  'tracechain-v4';
if (!/^[\w-]+$/.test(deploymentId)) throw new Error('Invalid deployment ID.');
const deploymentFile = (name: string) =>
  fileURLToPath(new URL(`../ignition/deployments/${deploymentId}/${name}`, import.meta.url));
const addressesPath = deploymentFile('deployed_addresses.json');
const journalPath = deploymentFile('journal.jsonl');
const contracts = {
  StakeholderRegistry: 'STAKEHOLDER_REGISTRY_ADDRESS',
  CredentialRegistry: 'CREDENTIAL_REGISTRY_ADDRESS',
  CompanyProofRegistry: 'COMPANY_PROOF_REGISTRY_ADDRESS',
  EvidenceRegistry: 'EVIDENCE_REGISTRY_ADDRESS',
  IngredientRegistry: 'INGREDIENT_REGISTRY_ADDRESS',
  ProductRegistry: 'PRODUCT_REGISTRY_ADDRESS',
  CustodyTransfer: 'CUSTODY_TRANSFER_ADDRESS',
  SupplyChainOrders: 'SUPPLY_ORDERS_ADDRESS',
} as const;

/** Reject the old two-step approval suite before any environment file is written. */
export async function verifyApprovalPolicy(provider: ContractRunner, ordersAddress: string) {
  const orders = new Contract(
    ordersAddress,
    ['function supplierManagementPolicy() view returns(uint8)'],
    provider,
  );
  if (Number(await orders.supplierManagementPolicy()) !== 2)
    throw new ConfigurationError(
      'SupplyChainOrders requires atomic seller approval policy 2. Configure the complete current deployment.',
    );
}

export async function verifyMetadataPolicies(
  provider: ContractRunner,
  ordersAddress: string,
  stakeholderAddress: string,
) {
  const orders = new Contract(
    ordersAddress,
    ['function locationMetadataPolicy() view returns(uint8)'],
    provider,
  );
  const stakeholders = new Contract(
    stakeholderAddress,
    ['function companyBrandingPolicy() view returns(uint8)'],
    provider,
  );
  const [locations, branding] = await Promise.all([
    orders.locationMetadataPolicy(),
    stakeholders.companyBrandingPolicy(),
  ]);
  if (Number(locations) !== 1 || Number(branding) !== 2)
    throw new ConfigurationError(
      'The suite does not support confirmed location/profile metadata with atomic version checks. Deploy the current complete suite.',
    );
}

async function main() {
  const original = await readFile(environmentPath, 'utf8');
  const environment = parse(original);
  const rpc =
    environment.CHAIN_ID === '11155111' ? environment.CHAIN_RPC_URL : environment.SEPOLIA_RPC_URL;
  if (!rpc) throw new ConfigurationError('Configure a Sepolia RPC URL in the root .env first.');
  let deployed: Record<string, string>;
  try {
    deployed = JSON.parse(await readFile(addressesPath, 'utf8'));
  } catch {
    throw new ConfigurationError(
      'No completed Sepolia address file was found. Run npm run deploy:sepolia first.',
    );
  }
  const addresses = {} as Record<keyof typeof contracts, string>;
  for (const name of Object.keys(contracts) as (keyof typeof contracts)[]) {
    try {
      addresses[name] = getAddress(deployed[`TraceChain#${name}`]);
    } catch {
      throw new ConfigurationError(`The Sepolia deployment is missing a valid ${name} address.`);
    }
    if (addresses[name] === ZeroAddress)
      throw new ConfigurationError(`${name} cannot use the zero address.`);
  }
  const provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  try {
    if ((await provider.getNetwork()).chainId !== 11155111n)
      throw new ConfigurationError('The RPC is not Ethereum Sepolia (11155111).');
    for (const [name, address] of Object.entries(addresses))
      if ((await provider.getCode(address)) === '0x')
        throw new ConfigurationError(`No Sepolia contract code exists at the ${name} address.`);
    const check = async (
      from: keyof typeof contracts,
      getter: string,
      to: keyof typeof contracts,
    ) => {
      const contract = new Contract(
        addresses[from],
        [`function ${getter}() view returns (address)`],
        provider,
      );
      if (getAddress(await contract[getter]()) !== addresses[to])
        throw new ConfigurationError(
          `The ${from}.${getter} reference does not match this deployment.`,
        );
    };
    const checks = [
      () => check('StakeholderRegistry', 'credentialRegistry', 'CredentialRegistry'),
      () => check('CredentialRegistry', 'stakeholderRegistry', 'StakeholderRegistry'),
      () => check('CompanyProofRegistry', 'stakeholders', 'StakeholderRegistry'),
      () => check('EvidenceRegistry', 'stakeholders', 'StakeholderRegistry'),
      () => check('EvidenceRegistry', 'credentials', 'CredentialRegistry'),
      () => check('EvidenceRegistry', 'ingredients', 'IngredientRegistry'),
      () => check('IngredientRegistry', 'stakeholders', 'StakeholderRegistry'),
      () => check('IngredientRegistry', 'credentials', 'CredentialRegistry'),
      () => check('IngredientRegistry', 'productRegistry', 'ProductRegistry'),
      () => check('IngredientRegistry', 'supplyOrders', 'SupplyChainOrders'),
      () => check('ProductRegistry', 'stakeholders', 'StakeholderRegistry'),
      () => check('ProductRegistry', 'ingredients', 'IngredientRegistry'),
      () => check('ProductRegistry', 'evidence', 'EvidenceRegistry'),
      () => check('CustodyTransfer', 'stakeholders', 'StakeholderRegistry'),
      () => check('CustodyTransfer', 'products', 'ProductRegistry'),
      () => check('CustodyTransfer', 'supplyOrders', 'SupplyChainOrders'),
      () => check('SupplyChainOrders', 'stakeholders', 'StakeholderRegistry'),
      () => check('SupplyChainOrders', 'ingredients', 'IngredientRegistry'),
      () => check('SupplyChainOrders', 'products', 'ProductRegistry'),
      () => check('SupplyChainOrders', 'evidence', 'EvidenceRegistry'),
      () => check('SupplyChainOrders', 'custody', 'CustodyTransfer'),
    ];
    for (const verify of checks) await verify();
    const offerRegistryCandidate =
      deployed['CustodyOfferRegistry#CustodyOfferRegistry'] ??
      environment.CUSTODY_OFFER_REGISTRY_ADDRESS;
    if (offerRegistryCandidate && offerRegistryCandidate !== ZeroAddress) {
      const offerRegistryAddress = getAddress(offerRegistryCandidate);
      if ((await provider.getCode(offerRegistryAddress)) === '0x') {
        throw new ConfigurationError(
          'No Sepolia contract code exists at the CustodyOfferRegistry address.',
        );
      }
      const offerContract = new Contract(
        offerRegistryAddress,
        [
          'function supplyOrders() view returns (address)',
          'function custodyTransfer() view returns (address)',
          'function stakeholders() view returns (address)',
        ],
        provider,
      );
      const [offerOrders, offerCustody, offerStakeholders] = await Promise.all([
        offerContract.supplyOrders(),
        offerContract.custodyTransfer(),
        offerContract.stakeholders(),
      ]);
      if (
        getAddress(offerOrders) !== addresses.SupplyChainOrders ||
        getAddress(offerCustody) !== addresses.CustodyTransfer ||
        getAddress(offerStakeholders) !== addresses.StakeholderRegistry
      ) {
        throw new ConfigurationError(
          'The CustodyOfferRegistry references do not match this deployment.',
        );
      }
    }
    await verifyApprovalPolicy(provider, addresses.SupplyChainOrders);
    await verifyMetadataPolicies(
      provider,
      addresses.SupplyChainOrders,
      addresses.StakeholderRegistry,
    );
    const phaseTwoReads = [
      {
        contract: 'StakeholderRegistry' as const,
        signature:
          'function getCompanyBranding(address) view returns (tuple(bytes32 contentHash,string encryptedCid,uint64 updatedAt))',
        method: 'getCompanyBranding',
        args: [ZeroAddress],
      },
      {
        contract: 'IngredientRegistry' as const,
        signature:
          'function getMedia(bytes32) view returns (tuple(bytes32 contentHash,string encryptedCid,uint64 updatedAt))',
        method: 'getMedia',
        args: [`0x${'0'.repeat(64)}`],
      },
      {
        contract: 'ProductRegistry' as const,
        signature:
          'function getMedia(bytes32) view returns (tuple(bytes32 contentHash,string encryptedCid,uint64 updatedAt))',
        method: 'getMedia',
        args: [`0x${'0'.repeat(64)}`],
      },
      {
        contract: 'SupplyChainOrders' as const,
        signature: 'function locationDetailsCid(bytes32) view returns (string)',
        method: 'locationDetailsCid',
        args: [`0x${'0'.repeat(64)}`],
      },
    ];
    for (const capability of phaseTwoReads) {
      const target = new Contract(addresses[capability.contract], [capability.signature], provider);
      try {
        await target[capability.method](...capability.args);
      } catch {
        throw new ConfigurationError(
          `${capability.contract} does not expose the Phase 2 encrypted-content reference API.`,
        );
      }
    }
    const registry = new Contract(
      addresses.StakeholderRegistry,
      ['function administrator() view returns (address)'],
      provider,
    );
    const administrator = getAddress(await registry.administrator());
    if (administrator === ZeroAddress)
      throw new ConfigurationError('The deployed registry has no administrator.');
    const journal = (await readFile(journalPath, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const creation = journal.findLast(
      (entry) =>
        entry.type === 'TRANSACTION_CONFIRM' &&
        entry.futureId === 'TraceChain#StakeholderRegistry' &&
        entry.receipt?.contractAddress?.toLowerCase() ===
          addresses.StakeholderRegistry.toLowerCase(),
    );
    const receipt = creation?.hash ? await provider.getTransactionReceipt(creation.hash) : null;
    if (
      !receipt ||
      receipt.status !== 1 ||
      receipt.contractAddress?.toLowerCase() !== addresses.StakeholderRegistry.toLowerCase()
    )
      throw new ConfigurationError(
        'Cannot verify the registry creation block from the Ignition journal.',
      );
    const updates: Record<string, string> = {
      CHAIN_ID: '11155111',
      CHAIN_NAME: 'Sepolia',
      CHAIN_RPC_URL: rpc,
      CHAIN_CURRENCY_SYMBOL: 'ETH',
      CHAIN_EVENT_START_BLOCK: String(receipt.blockNumber),
      BOOTSTRAP_ADMIN_WALLET: administrator,
    };
    for (const [name, key] of Object.entries(contracts))
      updates[key] = addresses[name as keyof typeof contracts];
    const seen = new Set<string>();
    const lines = original.split(/\r?\n/).flatMap((line) => {
      const key = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=/)?.[1];
      if (!key || !(key in updates)) return [line];
      if (seen.has(key)) return [];
      seen.add(key);
      return [`${key}=${updates[key]}`];
    });
    for (const [key, value] of Object.entries(updates))
      if (!seen.has(key)) lines.push(`${key}=${value}`);
    if ((await readFile(environmentPath, 'utf8')) !== original)
      throw new ConfigurationError(
        'The .env changed during verification. Retry without editing it concurrently.',
      );
    await writeFile(environmentPath + '.tmp', lines.join('\n'), { mode: 0o600 });
    await rename(environmentPath + '.tmp', environmentPath);
    console.log(
      `Verified Sepolia suite and updated root .env. Administrator: ${administrator}. Restart the API and web app.`,
    );
  } finally {
    provider.destroy();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]))
  main().catch((error) => {
    console.error(
      'Sepolia configuration was not changed. ' +
        (error instanceof ConfigurationError
          ? error.message
          : 'Deployment verification failed; check the RPC and completed Ignition deployment.'),
    );
    process.exitCode = 1;
  });
