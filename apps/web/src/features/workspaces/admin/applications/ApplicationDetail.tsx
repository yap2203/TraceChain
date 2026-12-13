import { CountryField } from '../../../registration/CountryField';
import { BackNavigation } from '../../../../components/ui/BackNavigation';
import { ApplicationDocumentsPanel } from '../../../registration/ApplicationDocumentsPanel';
import { notify, reportError } from '../../../../components/ui/feedback';
import { BrowserProvider, id } from 'ethers';
import { useCallback, useEffect, useRef, useState } from 'react';

import { targetChainId } from '../../../../config/chain';
import { authRequestScope } from '../../../auth/auth-request-scope';
import {
  getApplicationCredentialStatus,
  issueCompanyRoleCredential,
  type ApplicationCredentialStatus,
} from '../../../auth/auth.api';
import { getConnectedWalletProvider } from '../../../auth/metamask-connection';
import {
  prepareApplicationRejection,
  sendPreparedTransaction,
} from '../../../blockchain/blockchain.api';
import { beginWorkflowProgress } from '../../../blockchain/transaction-progress';
import { credentialStatusBadge } from '../../shared/credential-status';
import {
  Alert,
  Badge,
  Btn,
  Card,
  Input,
  LoadFailed,
  Modal,
  SectionTitle,
  T,
  Textarea,
} from '../../shared/ui';
import type { ChainApplication } from './types';
import { textError, futureDateError } from '../../../validation/form-validation';
import { CompanyAvatar } from '../../../orders/CatalogueMedia';

export function AppDetail({
  app,
  onBack,
  onChanged,
}: {
  app: ChainApplication;
  onBack: () => void;
  /** `status` is the confirmed new application status, when this change set one. */
  onChanged: (status?: 'approved' | 'rejected') => Promise<void> | void;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [approving, setApproving] = useState(false);
  const [companyId, setCompanyId] = useState(app.companyRegistrationNumber ?? '');
  const [registrationCountry, setRegistrationCountry] = useState(app.registrationCountry ?? '');
  const [companyName, setCompanyName] = useState(app.companyName ?? '');
  useEffect(() => {
    setCompanyId(app.companyRegistrationNumber ?? '');
    setRegistrationCountry(app.registrationCountry ?? '');
    setCompanyName(app.companyName ?? '');
  }, [app.id, app.companyRegistrationNumber, app.registrationCountry, app.companyName]);
  const [expirationDate, setExpirationDate] = useState(() => {
    const date = new Date();
    date.setFullYear(date.getFullYear() + 1);
    return date.toISOString().slice(0, 10);
  });
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const workflowPending = useRef(false);
  const [credentialStatus, setCredentialStatus] = useState<ApplicationCredentialStatus>();
  const [statusError, setStatusError] = useState('');
  const [checking, setChecking] = useState(true);
  const statusRequest = useRef(0);
  const refreshStatus = useCallback(async () => {
    const request = ++statusRequest.current;
    setChecking(true);
    setStatusError('');
    try {
      const value = await getApplicationCredentialStatus(app.id);
      if (request === statusRequest.current) setCredentialStatus(value);
      return value;
    } catch {
      if (request === statusRequest.current) {
        setCredentialStatus(undefined);
        setStatusError('Credential status unavailable. Retry the check before activation.');
      }
      return undefined;
    } finally {
      if (request === statusRequest.current) setChecking(false);
    }
  }, [app.id]);
  useEffect(() => {
    setCredentialStatus(undefined);
    void refreshStatus();
    return () => {
      statusRequest.current += 1;
    };
  }, [refreshStatus, app.status]);
  const savedExpiry = credentialStatus?.expirationDate;
  const registrationPending = credentialStatus?.state === 'REGISTRATION_PENDING';
  const mayIssue =
    !checking &&
    !statusError &&
    ((app.status === 'pending' && credentialStatus?.state === 'NOT_APPROVED') ||
      (['pending', 'approved'].includes(app.status) && registrationPending));

  const reject = async () => {
    if (workflowPending.current) return;
    const invalid = textError(reason, 'Rejection reason', 4000);
    if (invalid) {
      setError(invalid);
      return;
    }
    workflowPending.current = true;
    setBusy(true);
    setError('');
    const ownerScope = authRequestScope();
    try {
      const connected = getConnectedWalletProvider();
      if (!connected)
        throw new Error('Reconnect your administrator wallet from Sign in, then retry.');
      const provider = new BrowserProvider(connected);
      const signer = await provider.getSigner();
      const prepared = await prepareApplicationRejection({
        applicationId: app.id,
        reasonHash: id(reason.trim()),
      });
      if (BigInt(prepared.chainId) !== targetChainId)
        throw new Error('The API transaction targets a different chain.');
      const transaction = await sendPreparedTransaction(signer, prepared);
      const receipt = await transaction.wait();
      if (!receipt || receipt.status !== 1)
        throw new Error(
          'The rejection transaction reverted on-chain. Refresh and check the application status before retrying.',
        );
      if (ownerScope !== authRequestScope()) return;
      setRejecting(false);
      notify('Application rejection confirmed.', 'success');
      try {
        await onChanged('rejected');
      } catch (refreshError) {
        reportError(
          refreshError,
          'Application rejection confirmed on-chain, but the list could not be refreshed. Refresh to verify.',
        );
      }
    } catch (cause) {
      setError(reportError(cause, 'Transaction failed.'));
    } finally {
      workflowPending.current = false;
      setBusy(false);
    }
  };

  const approve = async () => {
    if (workflowPending.current || !mayIssue) return;
    const validationError =
      textError(registrationCountry, 'Registration country', 2) ||
      textError(companyId, 'Company registration number', 120) ||
      textError(companyName, 'Verified company name', 200) ||
      futureDateError((savedExpiry ?? expirationDate).slice(0, 10), 'Credential expiration');
    if (validationError) {
      setError(validationError);
      return;
    }
    workflowPending.current = true;
    setBusy(true);
    setError('');
    // Opened before the API call so one loading dialog covers saving and both transactions.
    const progress = beginWorkflowProgress(
      registrationPending
        ? ['Register credential']
        : ['Approve application', 'Register credential'],
      0,
      'Saving credential',
    );
    const ownerScope = authRequestScope();
    try {
      const connected = getConnectedWalletProvider();
      if (!connected)
        throw new Error('Reconnect your administrator wallet from Sign in, then retry.');
      const provider = new BrowserProvider(connected);
      const signer = await provider.getSigner();
      const current = await refreshStatus();
      if (!current)
        throw new Error('Credential status unavailable. Retry the check before activation.');
      if (ownerScope !== authRequestScope()) return;
      if (current.state === 'ACTIVE') {
        setApproving(false);
        await onChanged('approved');
        return;
      }
      if (current.state === 'INACTIVE')
        throw new Error('This credential is inactive. Review it in Manage companies.');
      if (app.status === 'approved' && current.state !== 'REGISTRATION_PENDING')
        throw new Error(
          'Application approval is not confirmed. Refresh applications before continuing.',
        );
      const issued = await issueCompanyRoleCredential({
        applicationId: app.id,
        approvedRole: roleNumber(app.requestedRole),
        companyName: companyName.trim(),
        companyRegistrationNumber: companyId.trim(),
        ...(registrationCountry ? { registrationCountry } : {}),
        expirationDate:
          current.expirationDate ?? new Date(`${expirationDate}T23:59:59.000Z`).toISOString(),
      });
      const transactions = [
        issued.approvalTransaction,
        issued.credentialRegistrationTransaction,
      ].filter((transaction): transaction is NonNullable<typeof transaction> =>
        Boolean(transaction),
      );
      // A retry may have only the registration left.
      if (!registrationPending && app.status === 'pending' && transactions.length === 1)
        progress.advance();
      for (const prepared of transactions) {
        if (BigInt(prepared.chainId) !== targetChainId)
          throw new Error('The API transaction targets a different chain.');
        const transaction = await sendPreparedTransaction(signer, prepared);
        if ((await transaction.wait())?.status !== 1)
          throw new Error('A transaction was not confirmed. Refresh its status before retrying.');
        progress.advance('Preparing the next transaction');
      }
      progress.finish();
      setApproving(false);
      const finalStatus = await refreshStatus();
      if (ownerScope !== authRequestScope()) return;
      notify(
        finalStatus?.state === 'ACTIVE'
          ? 'Company credential active. Available from Company identity.'
          : 'Transactions confirmed. Refresh to check credential activation.',
        'success',
      );
      await onChanged('approved');
    } catch (cause) {
      await refreshStatus();
      const message = reportError(cause, 'Credential issuance failed.');
      const code = (cause as { code?: string }).code;
      setError(
        code === 'BUSINESS_ADDRESS_REQUIRED'
          ? 'This application has no verified business address, so no credential can be issued. The company must submit a new application.'
          : code === 'ECOSYSTEM_NOT_CONFIGURED'
            ? 'Credentials cannot be issued until the ecosystem is configured on the server. Fix the server configuration, then retry.'
            : message,
      );
    } finally {
      progress.finish();
      workflowPending.current = false;
      setBusy(false);
    }
  };

  const rows = [
    ['Application ID', app.id],
    ['Applicant wallet', app.applicant],
    ['Requested role', app.requestedRole],
    ['Status', credentialStatusBadge(app.status).label],
    ['Submitted', new Date(app.submittedAt * 1000).toLocaleString()],
    ['Updated', new Date(app.updatedAt * 1000).toLocaleString()],
    ['Profile hash', app.profileHash],
    ['Encrypted profile reference', app.encryptedProfileCid],
    ['Previous application', app.previousApplicationId],
  ];
  const profileRows = [
    ['Registered company name', app.companyName],
    ['Registration number', app.companyRegistrationNumber],
    ['Registration country', app.registrationCountry],
    ['Business address', app.businessAddress],
    ['Company email', app.companyEmail],
    ['Contact number', app.contactNumber],
    ['Authorised representative', app.representativeName],
    ['Representative position', app.representativePosition],
    ['Company DID', app.companyDid],
    ['Initial location', app.initialLocationName],
    ['Initial location address', app.initialLocationAddress],
  ].filter((row): row is [string, string] => Boolean(row[1]));

  return (
    <div>
      <BackNavigation onClick={onBack}>Back to applications</BackNavigation>
      <SectionTitle
        title={app.companyName || 'Company application'}
        sub="On-chain application"
        action={<Badge {...credentialStatusBadge(app.status)} />}
      />
      <Card>
        <div className="workspace-company-review">
          <CompanyAvatar
            name={app.companyName || 'Company'}
            logoPath={app.pendingLogoPath}
            size="lg"
          />
          <div>
            <strong>{app.companyName || 'Company name unavailable'}</strong>
          </div>
        </div>
        <div style={{ fontWeight: 700, marginBottom: 12 }}>Authoritative local-chain record</div>
        {rows.map(([label, value]) => (
          <div key={label} className="application-record-row">
            <span style={{ color: T.text2, fontSize: 12 }}>{label}</span>
            <code style={{ color: T.text, fontSize: 12, overflowWrap: 'anywhere' }}>{value}</code>
          </div>
        ))}
      </Card>
      <div style={{ marginTop: 14 }}>
        <Alert
          type={app.contentStatus === 'unavailable' ? 'error' : 'info'}
          message={
            app.contentStatus === 'unavailable'
              ? (app.contentError ?? 'The encrypted application content is unavailable.')
              : app.contentStatus === 'legacy-local'
                ? 'Legacy application details are available from this backend cache only. They are not portable to another backend.'
                : 'Private company information is decrypted from the on-chain encrypted manifest reference for this authorized review.'
          }
        />
      </div>
      {profileRows.length > 0 && (
        <Card>
          <h3>Applicant-provided company information</h3>
          <dl className="application-profile-fields">
            {profileRows.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </Card>
      )}
      <ApplicationDocumentsPanel applicationId={app.id} readOnly />
      {checking && <p role="status">Checking credential status…</p>}
      {!checking && credentialStatus?.state === 'ACTIVE' && (
        <Badge label="Credential active" variant="active" />
      )}
      {!checking && credentialStatus?.state === 'INACTIVE' && (
        <Alert
          type="info"
          message="Credential inactive. Review its lifecycle in Manage companies."
        />
      )}
      {!checking && app.status === 'approved' && credentialStatus?.state === 'NOT_APPROVED' && (
        <Alert
          type="info"
          message="Application approval is not confirmed. Refresh applications before continuing."
        />
      )}
      {statusError && <LoadFailed message={statusError} onRetry={() => void refreshStatus()} />}
      {error && <Alert type="error" message={error} />}
      {(app.status === 'pending' || app.status === 'approved') && (
        <div style={{ marginTop: 16 }} className="action-row">
          {app.status === 'pending' &&
            !registrationPending &&
            credentialStatus?.state !== 'ACTIVE' && (
              <Btn onClick={() => setRejecting(true)} variant="danger">
                Reject on-chain
              </Btn>
            )}
          {mayIssue && (
            <Btn disabled={app.contentStatus === 'unavailable'} onClick={() => setApproving(true)}>
              {registrationPending
                ? 'Complete credential activation'
                : 'Issue credential & approve'}
            </Btn>
          )}
        </div>
      )}
      {approving && (
        <Modal
          title="Issue Company Role Credential"
          onClose={() => setApproving(false)}
          width={500}
        >
          <div style={{ display: 'grid', gap: 14 }}>
            <Alert
              type="info"
              message={`Confirm the ${app.requestedRole} role requested on-chain for ${app.applicant}. New issuance needs approval and credential-registration confirmations; a retry prepares only unfinished transactions.`}
            />
            <Input
              label="Approved role (fixed by application)"
              value={app.requestedRole}
              onChange={() => undefined}
            />
            <Input
              label={
                app.companyRegistrationNumber
                  ? 'Company registration number (from application)'
                  : 'Company registration number (legacy application)'
              }
              value={companyId}
              onChange={app.companyRegistrationNumber ? () => undefined : setCompanyId}
              required
            />
            <Input
              label={
                app.companyName
                  ? 'Verified company name (from application)'
                  : 'Verified company name (legacy application)'
              }
              value={companyName}
              onChange={app.companyName ? () => undefined : setCompanyName}
              required
            />
            <CountryField
              label={
                app.registrationCountry
                  ? 'Registration country (from application)'
                  : 'Registration country (verified by Admin)'
              }
              required
              readOnly={Boolean(app.registrationCountry)}
              value={registrationCountry}
              onChange={app.registrationCountry ? () => undefined : setRegistrationCountry}
            />
            {!registrationCountry && (
              <p>
                Legacy issuance without a country cannot satisfy requests for registration country.
              </p>
            )}
            <Input
              label="Credential expiration"
              value={savedExpiry?.slice(0, 10) ?? expirationDate}
              onChange={setExpirationDate}
              readOnly={Boolean(savedExpiry)}
              type="date"
              required
            />
            {error && <Alert type="error" announce={false} message={error} />}
            <div style={{ marginTop: 4 }} className="action-row">
              <Btn onClick={() => setApproving(false)} variant="outline">
                Cancel
              </Btn>
              <Btn
                disabled={
                  app.contentStatus === 'unavailable' ||
                  !companyId.trim() ||
                  !companyName.trim() ||
                  !expirationDate ||
                  !registrationCountry ||
                  !mayIssue ||
                  busy
                }
                onClick={() => void approve()}
              >
                {busy
                  ? 'Issuing and confirming…'
                  : registrationPending
                    ? 'Resume issuance'
                    : 'Issue and approve'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}
      {rejecting && (
        <Modal title="Reject on-chain application" onClose={() => setRejecting(false)} width={440}>
          <Textarea
            label="Reason"
            value={reason}
            onChange={setReason}
            placeholder="Reason is hashed before it is written on-chain."
            rows={3}
          />
          {error && <Alert type="error" announce={false} message={error} />}
          <div style={{ marginTop: 14 }} className="action-row">
            <Btn onClick={() => setRejecting(false)} variant="outline">
              Cancel
            </Btn>
            <Btn disabled={!reason.trim() || busy} onClick={() => void reject()} variant="danger">
              {busy ? 'Confirming…' : 'Confirm rejection'}
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

function roleNumber(role: ChainApplication['requestedRole']) {
  return { Supplier: 2, Manufacturer: 3, Distributor: 4, Retailer: 5 }[role];
}
