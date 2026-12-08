import { readJsonCache, withJsonFileWrite, writeJsonAtomically } from '../storage/json-cache.js';

export interface MessagingIdentity {
  companyName: string;
  did: string;
  registeredAt: string;
  role: string;
  wallet: string;
}
export interface RelayEnvelope {
  businessReference: string;
  createdAt: string;
  envelope: string;
  expiresAt: string;
  fromDid: string;
  id: string;
  ingredientBatchReference?: string;
  messageType: string;
  parentThreadId?: string;
  threadId: string;
  toDid: string;
  deliveryState?: 'SENT' | 'RECEIVED_DECRYPTED';
  receivedAt?: string;
}
interface State {
  identities: MessagingIdentity[];
  envelopes: RelayEnvelope[];
}

export interface DidCommRepository {
  findIdentityByDid(did: string): Promise<MessagingIdentity | undefined>;
  findIdentityByWallet(wallet: string): Promise<MessagingIdentity | undefined>;
  listIdentities(): Promise<MessagingIdentity[]>;
  listEnvelopes(wallet: string): Promise<RelayEnvelope[]>;
  listEnvelopesByDid?(did: string): Promise<RelayEnvelope[]>;
  saveEnvelope(record: RelayEnvelope): Promise<void>;
  saveIdentity(record: MessagingIdentity): Promise<void>;
}

export class JsonDidCommRepository implements DidCommRepository {
  constructor(private readonly path: string) {}
  async findIdentityByDid(did: string) {
    return (await this.read()).identities.find((item) => item.did === did);
  }
  async findIdentityByWallet(wallet: string) {
    return (await this.read()).identities.find(
      (item) => item.wallet.toLowerCase() === wallet.toLowerCase(),
    );
  }
  async listIdentities() {
    return (await this.read()).identities;
  }
  async listEnvelopes(wallet: string) {
    const identities = await this.listIdentities();
    const did = identities.find((item) => item.wallet.toLowerCase() === wallet.toLowerCase())?.did;
    return did
      ? (await this.read()).envelopes.filter((item) => item.fromDid === did || item.toDid === did)
      : [];
  }
  async listEnvelopesByDid(did: string) {
    return (await this.read()).envelopes.filter(
      (item) => item.fromDid === did || item.toDid === did,
    );
  }
  async saveEnvelope(record: RelayEnvelope) {
    await this.update((state) => {
      if (state.envelopes.some((item) => item.id === record.id))
        throw new Error('DUPLICATE_MESSAGE');
      state.envelopes.push(record);
    });
  }
  async saveIdentity(record: MessagingIdentity) {
    await this.update((state) => {
      state.identities = state.identities.filter(
        (item) =>
          item.wallet.toLowerCase() !== record.wallet.toLowerCase() && item.did !== record.did,
      );
      state.identities.push(record);
    });
  }
  private async read(): Promise<State> {
    return readJsonCache(this.path, () => ({ identities: [], envelopes: [] }), isDidCommState);
  }
  private async update(change: (state: State) => void) {
    await withJsonFileWrite(this.path, async () => {
      const state = await this.read();
      change(state);
      await writeJsonAtomically(this.path, state);
    });
  }
}

function isDidCommState(value: unknown): value is State {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'identities' in value &&
    Array.isArray(value.identities) &&
    'envelopes' in value &&
    Array.isArray(value.envelopes)
  );
}
