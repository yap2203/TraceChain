import { useEffect, useRef, useState } from 'react';
import { Building2 } from 'lucide-react';
import { CompanyAvatar } from '../../orders/CatalogueMedia';
import {
  getOrganisationProfile,
  saveOrganisationProfile,
  imageFilePayload,
  type CatalogueImageUpload,
  type OrganisationProfile,
} from '../../orders/orders.api';
import { authRequestScope } from '../../auth/auth-request-scope';
import {
  publishCompanyBranding,
  selectCompanyBranding,
  useCompanyBrandingState,
} from '../shared/company-branding.state';
import { Alert, Btn, Card, Input, ListPageHeader, LoadFailed } from '../shared/ui';
import { LoadingIndicator } from '../../../components/ui/LoadingIndicator';
import { readableError } from '../../../components/ui/feedback';

export function OrganisationProfilePage() {
  const [profile, setProfile] = useState<OrganisationProfile>();
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<{ file: File; payload: CatalogueImageUpload }>();
  const [removed, setRemoved] = useState(false);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refreshPending, setRefreshPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [validating, setValidating] = useState(false);
  const active = useRef(true);
  const pending = useRef(false);
  const selection = useRef(0);
  const loads = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  useCompanyBrandingState();
  const revision = selectCompanyBranding(profile?.actorWallet).revision;
  const load = async () => {
    const version = ++loads.current;
    const scope = authRequestScope();
    setLoading(true);
    setError('');
    try {
      const result = await getOrganisationProfile();
      if (!active.current || version !== loads.current || scope !== authRequestScope()) return;
      setProfile(result);
      setName(result.branding.companyName);
      setRefreshPending(false);
      setSelected(undefined);
      setRemoved(false);
    } catch {
      if (active.current && version === loads.current)
        setError('Organisation profile unavailable. Retry loading.');
    } finally {
      if (active.current && version === loads.current) setLoading(false);
    }
  };
  useEffect(() => {
    active.current = true;
    void load();
    return () => {
      active.current = false;
      selection.current += 1;
      loads.current += 1;
    };
  }, []);
  useEffect(() => {
    if (!selected) {
      setPreview('');
      return;
    }
    const url = URL.createObjectURL(selected.file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [selected]);
  const choose = async (file?: File) => {
    const version = ++selection.current;
    setError('');
    if (!file) {
      setValidating(false);
      return;
    }
    setValidating(true);
    try {
      const payload = await imageFilePayload(file);
      if (!active.current || version !== selection.current) return;
      setSelected({ file, payload });
      setRemoved(false);
    } catch (cause) {
      if (active.current && version === selection.current)
        setError(
          readableError(
            cause instanceof Error ? cause.message : 'Choose a PNG, JPEG or WebP up to 2 MB.',
          ),
        );
    } finally {
      if (active.current && version === selection.current) setValidating(false);
    }
  };
  const save = async () => {
    if (pending.current || validating || refreshPending || !profile || !name.trim()) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    const scope = authRequestScope();
    try {
      const result = await saveOrganisationProfile({
        expectedHash: profile.contentHash,
        displayName: name.trim(),
        ...(removed ? { logo: null } : selected ? { logo: selected.payload } : {}),
      });
      if (!active.current || scope !== authRequestScope()) return;
      if (result.actorWallet.toLowerCase() !== profile.actorWallet.toLowerCase())
        throw new Error('Wallet changed. Reload the organisation profile.');
      setProfile(result);
      setName(result.branding.companyName);
      setSelected(undefined);
      setRemoved(false);
      publishCompanyBranding(result.actorWallet, result.branding);
      if (picker.current) picker.current.value = '';
      setNotice('Organisation profile saved.');
    } catch (cause) {
      if (
        active.current &&
        scope === authRequestScope() &&
        (cause as { confirmationSucceeded?: boolean }).confirmationSucceeded
      )
        setRefreshPending(true);
      if (active.current && scope === authRequestScope())
        setError(
          readableError(
            cause instanceof Error ? cause.message : 'Profile could not be saved. Retry.',
          ),
        );
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  };
  return (
    <section>
      <ListPageHeader
        title="Organisation profile"
        subtitle="Manage your organisation name and logo."
        icon={<Building2 />}
      />
      {loading && <LoadingIndicator label="Loading organisation profile…" />}
      {!loading && (!profile || refreshPending) ? (
        <LoadFailed
          message={error || 'The organisation profile could not be loaded.'}
          onRetry={() => void load()}
        />
      ) : (
        error && <Alert type="error" message={error} />
      )}
      {profile && (
        <Card>
          <form
            className="organisation-profile-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <Input
              label="Organisation display name"
              required
              maxLength={200}
              value={name}
              onChange={setName}
              disabled={busy}
            />
            <div className="company-branding__row">
              {preview ? (
                <img
                  className="organisation-logo-preview"
                  src={preview}
                  alt="Selected organisation logo"
                />
              ) : (
                <CompanyAvatar
                  name={name || 'Organisation'}
                  logoPath={removed ? undefined : profile.branding.logoPath}
                  revision={revision}
                  size="lg"
                />
              )}
              <div>
                <strong>Organisation logo</strong>
                <p>
                  {selected?.file.name ??
                    (removed ? 'Logo will be removed' : 'PNG, JPEG or WebP · up to 2 MB')}
                </p>
              </div>
            </div>
            <input
              ref={picker}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="Choose organisation logo"
              disabled={busy}
              onChange={(event) => void choose(event.target.files?.[0])}
            />
            <div className="action-row">
              {(selected || (profile.branding.logoPath && !removed)) && (
                <Btn
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    selection.current += 1;
                    setValidating(false);
                    setSelected(undefined);
                    setRemoved(true);
                    if (picker.current) picker.current.value = '';
                  }}
                >
                  Remove logo
                </Btn>
              )}
              <Btn type="submit" disabled={refreshPending || busy || validating || !name.trim()}>
                {busy ? 'Saving…' : validating ? 'Checking image…' : 'Save with MetaMask'}
              </Btn>
            </div>
            <p>
              Presentation only. Signed credentials, authority identity and permissions stay
              unchanged.
            </p>
          </form>
        </Card>
      )}
      {notice && <Alert type="success" message={notice} />}
    </section>
  );
}
