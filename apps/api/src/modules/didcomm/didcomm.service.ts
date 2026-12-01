import type { AuthService } from '../auth/auth.service.js';
import type { StakeholderDirectory } from '../stakeholder-directory/stakeholder-directory.service.js';
import type { DidCommRepository } from './didcomm.repository.js';
import type { BackendDidCommAgentService } from './backend-agent.service.js';

export class DidCommError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
/** Read-only access to historical messaging records. New exchanges use wallet-signed proofs. */
export class DidCommService {
  constructor(
    private readonly auth: AuthService,
    private readonly repository: DidCommRepository,
    private readonly participants?: Pick<StakeholderDirectory, 'resolve'>,
    private readonly backendAgents?: BackendDidCommAgentService,
  ) {}
  async directory(sessionId?: string) {
    await this.session(sessionId);
    let identities = this.backendAgents
      ? await this.backendAgents.list()
      : await this.repository.listIdentities();
    if (this.participants) {
      const current = await Promise.all(
        identities.map(async (identity) => {
          try {
            return (await this.participants!.resolve(identity.wallet)) ? identity : null;
          } catch {
            // Directory entries are optional discovery data. Fail closed without exposing a
            // participant when its current authorization cannot be resolved.
            return null;
          }
        }),
      );
      identities = current.filter(
        (identity): identity is NonNullable<typeof identity> => !!identity,
      );
    }
    return identities.map(({ did, companyName, role, wallet }) => ({
      did,
      companyName,
      role,
      wallet,
    }));
  }
  async mailbox(sessionId?: string) {
    const session = await this.session(sessionId);
    const identity = this.backendAgents
      ? await this.backendAgents.findByWallet(session.address)
      : await this.repository.findIdentityByWallet(session.address);
    const envelopes = identity
      ? ((await this.repository.listEnvelopesByDid?.(identity.did)) ??
        (await this.repository.listEnvelopes(session.address)))
      : [];
    return {
      envelopes,
      identity,
    };
  }

  private async session(sessionId?: string) {
    const session = await this.auth.getSession(sessionId);
    if (!session.authenticated || !session.authorizationReady || !session.role)
      throw new DidCommError(
        'AUTHORIZATION_REQUIRED',
        'Current on-chain company authorization is required.',
        403,
      );
    return session;
  }
}
