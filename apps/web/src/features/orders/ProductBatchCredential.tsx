import { BrowserProvider } from 'ethers';
import { getConnectedWalletProvider } from '../auth/metamask-connection';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Badge, Btn, Card, TechnicalDetails } from '../workspaces/shared/ui';
import { LoadingIndicator } from '../../components/ui/LoadingIndicator';
import { authRequestScope, subscribeAuthRequestScope } from '../auth/auth-request-scope';
import { reconcileRecord } from '../blockchain/reconcile-record';
import { submitProductionTransaction } from '../production-flow/production-flow.transaction';
import { TransactionSyncBanner } from './TransactionSyncBanner';
import { apiBase, failRequest } from './order-credential.api';
import type { PreparedTransaction } from '../blockchain/blockchain.api';

interface Detail {
  actorWallet: string;
  chainId: number;
  credentialRegistry: string;
  credentialId: string;
  status: string;
  expired: boolean;
  valid: boolean;
  registrationAvailable: boolean;
}
/** Step two only. Closing, refreshing or retrying this panel never creates a product again. */
export function ProductBatchCredential({ batchId }: { batchId: string }) {
  const scope = useSyncExternalStore(subscribeAuthRequestScope, authRequestScope, authRequestScope);
  const [detail, setDetail] = useState<Detail>(),
    [error, setError] = useState(''),
    [phase, setPhase] = useState(''),
    [txHash, setTxHash] = useState<string>(),
    [reload, setReload] = useState(0),
    [pending, setPending] = useState(false);
  const active = useRef(0),
    locked = useRef(false),
    controller = useRef<AbortController | undefined>(undefined);
  const key = (d: Detail) =>
    `tracechain:batch-registration:${d.chainId}:${d.credentialRegistry.toLowerCase()}:${d.actorWallet.toLowerCase()}:${d.credentialId.toLowerCase()}`;
  const read = async (signal?: AbortSignal): Promise<Detail> => {
    const r = await fetch(
      `${apiBase}/api/product-batch-credentials/${encodeURIComponent(batchId)}`,
      { credentials: 'include', signal },
    );
    if (!r.ok) await failRequest(r, 'Batch credential status is unavailable.');
    return r.json();
  };
  const marker = (d: Detail) => {
    try {
      return !!sessionStorage.getItem(key(d));
    } catch {
      return false;
    }
  };
  const save = (d: Detail, value?: object) => {
    try {
      if (value) sessionStorage.setItem(key(d), JSON.stringify(value));
      else sessionStorage.removeItem(key(d));
    } catch {
      /* Tracking only; live registry checks remain mandatory. */
    }
  };
  useEffect(() => {
    const generation = ++active.current,
      abort = new AbortController();
    controller.current = abort;
    locked.current = false;
    setDetail(undefined);
    setError('');
    setPhase('');
    setTxHash(undefined);
    setPending(false);
    read(abort.signal).then(
      (d) => {
        if (active.current !== generation) return;
        setDetail(d);
        const hasMarker = marker(d) && d.status === 'PENDING';
        setPending(hasMarker);
        if (hasMarker) {
          try {
            const saved = JSON.parse(sessionStorage.getItem(key(d)) ?? 'null') as {
              hash?: string;
            } | null;
            if (saved?.hash) setTxHash(saved.hash);
          } catch {}
        }
        if (d.status !== 'PENDING') save(d);
      },
      (e) => {
        if (active.current === generation && !abort.signal.aborted) setError((e as Error).message);
      },
    );
    return () => {
      active.current++;
      abort.abort();
    };
  }, [batchId, scope, reload]);
  const reconcile = async (d: Detail, generation: number) => {
    const value = await reconcileRecord(
      'batch-registration:' + d.credentialId,
      async (signal) => {
        const next = await read(signal);
        if (next.status === 'PENDING')
          throw Object.assign(new Error('Registration updating'), {
            status: 409,
            code: 'BATCH_INDEX_PENDING',
          });
        return next;
      },
      controller.current!.signal,
      {
        pendingCode: 'BATCH_INDEX_PENDING',
        message: 'Your transaction is confirmed. The latest details are taking longer to appear.',
      },
    );
    if (generation === active.current) {
      setDetail(value);
      setPending(false);
      save(d);
      setPhase('');
    }
  };
  const run = async () => {
    if (!detail || locked.current) return;
    locked.current = true;
    const generation = active.current,
      d = detail;
    setError('');
    try {
      if (marker(d)) {
        setPhase('Confirmed. Updating product credential…');
        let tracked: { hash?: string } | undefined;
        try {
          tracked = JSON.parse(sessionStorage.getItem(key(d)) ?? 'null');
        } catch {}
        const provider = getConnectedWalletProvider();
        if (tracked?.hash && /^0x[\da-f]{64}$/i.test(tracked.hash) && provider) {
          const wallet = new BrowserProvider(provider);
          if (Number((await wallet.getNetwork()).chainId) === d.chainId) {
            const receipt = await wallet.getTransactionReceipt(tracked.hash);
            if (receipt?.status === 0) {
              save(d);
              setPending(false);
              throw new Error(
                'The registration transaction failed. The product still exists; retry only Batch VC registration.',
              );
            }
          }
        }
        await reconcile(d, generation);
        return;
      }
      setPhase('Preparing batch credential registration…');
      const r = await fetch(
        `${apiBase}/api/product-batch-credentials/${encodeURIComponent(batchId)}/prepare`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: controller.current!.signal,
        },
      );
      if (!r.ok) await failRequest(r, 'Batch credential registration could not be prepared.');
      const prepared = (await r.json()) as { state: string; transaction?: PreparedTransaction };
      if (generation !== active.current) return;
      if (prepared.state === 'COMPLETE') {
        await reconcile(d, generation);
        return;
      }
      if (!prepared.transaction) throw new Error('The registration transaction was not provided.');
      setPhase('Confirm Batch VC registration in MetaMask');
      let submittedHash: string | undefined;
      const receipt = await submitProductionTransaction(prepared.transaction, d.actorWallet, {
        onSubmitted: (hash) => {
          submittedHash = hash;
          save(d, { phase: 'submitted', hash, batchId });
          if (generation === active.current) {
            setTxHash(hash);
            setPending(true);
            setPhase('Waiting for confirmation…');
          }
        },
      });
      const confirmedHash = receipt?.hash ?? submittedHash;
      save(d, { phase: 'confirmed', hash: confirmedHash, batchId });
      if (generation !== active.current) return;
      if (confirmedHash) setTxHash(confirmedHash);
      setPending(true);
      setPhase('Confirmed. Updating product credential…');
      await reconcile(d, generation);
    } catch (e) {
      if (generation === active.current) {
        if ((e as { phase?: string }).phase === 'mined') {
          save(d);
          setPending(false);
        }
        setError((e as Error).message);
        setPhase('');
      }
    } finally {
      if (generation === active.current) locked.current = false;
    }
  };
  // A registered, valid credential needs no card; it only appears when there is something to do.
  if (detail?.status === 'REGISTERED' && detail.valid && !detail.expired) return null;
  return (
    <Card aria-label="Product credential" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0">Product credential</h3>
        {detail && (
          <Badge
            label={
              detail.expired
                ? 'Expired'
                : detail.status === 'REGISTERED'
                  ? detail.valid
                    ? 'Verified'
                    : 'Verification failed'
                  : detail.status === 'PENDING'
                    ? 'Pending'
                    : detail.status === 'REVOKED'
                      ? 'Revoked'
                      : 'Unavailable'
            }
            variant={
              detail.status === 'REGISTERED' && detail.valid && !detail.expired
                ? 'verified'
                : 'pending'
            }
          />
        )}
      </div>
      <ol className="m-0 grid gap-1 pl-4 text-sm text-[var(--c-text2)]">
        <li>Product creation — {detail ? 'Complete' : 'Checking'}</li>
        <li>Product credential — {detail?.status === 'REGISTERED' ? 'Complete' : 'Pending'}</li>
      </ol>
      <p className="m-0 text-sm text-[var(--c-text2)]">
        Registered once for this batch and reused across orders without dispatching stock.
      </p>
      {!detail && !error && (
        <LoadingIndicator embedded layout="detail" label="Loading product credential" />
      )}
      {error && <Alert type="warning" message={error} />}
      {(phase || pending) && (
        <TransactionSyncBanner
          status={phase ? 'syncing' : 'timeout'}
          syncingMessage={phase || 'Confirmed. Updating product credential…'}
          timeoutMessage="Your transaction is confirmed. The latest details are taking longer to appear."
          txHash={txHash}
          busy={!!phase}
          onRetry={pending && !phase ? () => void run() : undefined}
        />
      )}
      {detail?.expired && (
        <Alert
          type="warning"
          message="This product credential has expired and cannot authorize new dispatch."
        />
      )}
      {detail && detail.status === 'REGISTERED' && (
        <Alert
          type={detail.valid ? 'success' : 'warning'}
          message={
            detail.valid
              ? 'Product credential registered and verified.'
              : 'Product credential registered, but verification checks did not pass.'
          }
        />
      )}
      {detail && detail.status !== 'REGISTERED' && detail.status !== 'PENDING' && (
        <p role="status" className="m-0 text-sm">
          Credential {detail.status.toLowerCase()}.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {detail?.registrationAvailable && !pending && (
          <Btn disabled={!!phase} onClick={() => void run()}>
            Register product credential
          </Btn>
        )}
        {error && !pending && (
          <Btn variant="outline" disabled={!!phase} onClick={() => setReload((v) => v + 1)}>
            Check for updates
          </Btn>
        )}
      </div>
      {detail && (
        <TechnicalDetails fields={[{ label: 'Credential ID', value: detail.credentialId }]} />
      )}
    </Card>
  );
}
