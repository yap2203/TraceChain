import { Contract, Interface, getAddress } from 'ethers';
import type { PreparedTransaction } from '../blockchain/blockchain-gateway.service.js';
import { blockchainProvider, registerRpcMulticallTarget } from '../blockchain/rpc-provider.js';
import { queryTipContractEvents } from '../blockchain/contract-events.js';

const abi = [
  'function stakeholders() view returns(address)',
  'function get(bytes32) view returns(tuple(address verifier,address presenter,bytes32 challengeHash,bytes32 requestHash,string requestCid,uint64 expiresAt,bytes32 responseHash,string responseCid,uint8 status))',
  'function request(bytes32,address,bytes32,uint64,bytes32,string)',
  'function respond(bytes32,bytes32,bytes32,string)',
  'function review(bytes32,bool)',
  'function reject(bytes32,bytes32)',
  'function bindings(address) view returns(bytes32 sourceHash,bytes32 contentHash,string cid)',
  'function registerBinding(bytes32,bytes32,string)',
  'function getAttachment(bytes32) view returns(tuple(address attachedBy,bytes32 resourceKey,bytes32 credentialHash,bytes32 contentHash,string cid,uint64 attachedAt,uint8 status))',
  'function attachCredential(bytes32,bytes32,bytes32,bytes32,string)',
  'function removeAttachment(bytes32)',
  'event Requested(bytes32 indexed requestId,address indexed verifier,address indexed presenter)',
  'event CredentialAttached(bytes32 indexed attachmentId,bytes32 indexed resourceKey,address indexed attachedBy,bytes32 contentHash,string cid)',
  'event CredentialAttachmentRemoved(bytes32 indexed attachmentId,address indexed removedBy)',
];

export class CompanyProofUpgradeRequiredError extends Error {
  readonly code = 'ATTACHMENT_REGISTRY_UPGRADE_REQUIRED';
  readonly status = 503;

  constructor(
    message = 'The deployed CompanyProofRegistry contract does not support credential attachments. Redeploy CompanyProofRegistry to use this feature.',
  ) {
    super(message);
    this.name = 'CompanyProofUpgradeRequiredError';
  }
}

function isMissingContractFunctionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: unknown;
    reason?: unknown;
    revert?: unknown;
    data?: unknown;
  };
  if (err.code === 'BAD_DATA') return true;
  if (err.code === 'CALL_EXCEPTION') {
    const hasReason = typeof err.reason === 'string' && err.reason.length > 0;
    const hasRevert = Boolean(err.revert);
    const data = typeof err.data === 'string' ? err.data : undefined;
    if (!hasReason && !hasRevert && (!data || data === '0x')) {
      return true;
    }
  }
  return false;
}
export interface CompanyProofReference {
  verifier: string;
  presenter: string;
  challengeHash: string;
  requestHash: string;
  requestCid: string;
  expiresAt: number;
  responseHash: string;
  responseCid: string;
  status: number;
}
export interface CredentialAttachmentReference {
  attachedBy: string;
  resourceKey: string;
  credentialHash: string;
  contentHash: string;
  cid: string;
  attachedAt: number;
  status: number;
}
export interface CredentialAttachmentRemoval {
  removedBy: string;
  removedAt: number;
}
export interface CompanyProofReferences {
  domain: { chainId: number; verifyingContract: string };
  get(id: string): Promise<CompanyProofReference | undefined>;
  list(wallet: string): Promise<string[]>;
  binding(wallet: string): Promise<{ sourceHash: string; contentHash: string; cid: string }>;
  getAttachment?(attachmentId: string): Promise<CredentialAttachmentReference | undefined>;
  listAttachments?(resourceKey: string): Promise<string[]>;
  getAttachmentRemoval?(attachmentId: string): Promise<CredentialAttachmentRemoval | undefined>;
  prepare(
    method:
      | 'request'
      | 'respond'
      | 'review'
      | 'reject'
      | 'registerBinding'
      | 'attachCredential'
      | 'removeAttachment',
    args: unknown[],
  ): PreparedTransaction;
}
export class EthersCompanyProofReferences implements CompanyProofReferences {
  readonly domain;
  private readonly contract: Contract;
  constructor(
    chainId: number,
    url: string,
    address: string,
    private readonly stakeholders: string,
  ) {
    this.domain = { chainId, verifyingContract: getAddress(address) };
    const provider = blockchainProvider(url, chainId);
    this.contract = new Contract(address, abi, provider);
    registerRpcMulticallTarget(provider, address);
  }
  private deploymentVerified?: Promise<void>;
  /** The registry's stakeholder reference never changes, so a verified deployment is checked once. */
  private assertDeployment() {
    this.deploymentVerified ??= (async () => {
      if (getAddress(await this.contract.stakeholders()) !== getAddress(this.stakeholders))
        throw new Error('Company proof registry belongs to another deployment.');
    })();
    this.deploymentVerified.catch(() => {
      this.deploymentVerified = undefined;
    });
    return this.deploymentVerified;
  }
  async get(requestId: string) {
    await this.assertDeployment();
    const r = await this.contract.get(requestId);
    if (!Number(r.status)) return undefined;
    return {
      verifier: String(r.verifier),
      presenter: String(r.presenter),
      challengeHash: String(r.challengeHash),
      requestHash: String(r.requestHash),
      requestCid: String(r.requestCid),
      expiresAt: Number(r.expiresAt),
      responseHash: String(r.responseHash),
      responseCid: String(r.responseCid),
      status: Number(r.status),
    };
  }
  async list(wallet: string) {
    await this.assertDeployment();
    const [sent, received] = await Promise.all([
      queryTipContractEvents(this.contract, this.contract.filters.Requested(null, wallet)),
      queryTipContractEvents(this.contract, this.contract.filters.Requested(null, null, wallet)),
    ]);
    return [
      ...new Set([...sent, ...received].map((event) => String((event as any).args.requestId))),
    ];
  }
  async binding(wallet: string) {
    await this.assertDeployment();
    const r = await this.contract.bindings(wallet);
    return {
      sourceHash: String(r.sourceHash),
      contentHash: String(r.contentHash),
      cid: String(r.cid),
    };
  }
  prepare(
    method: 'request' | 'respond' | 'review' | 'reject' | 'registerBinding',
    args: unknown[],
  ): PreparedTransaction {
    return {
      chainId: this.domain.chainId,
      to: this.domain.verifyingContract,
      value: '0x0',
      data: new Interface(abi).encodeFunctionData(method, args),
    };
  }
}
