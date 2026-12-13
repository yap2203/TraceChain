import { Building2, Image as ImageIcon, Leaf, Package } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { CatalogueMediaError, fetchCatalogueMedia } from './orders.api';
import { mediaVersion, subscribeMediaVersions } from './catalogue-media-version';

type MediaState = 'loading' | 'missing' | 'denied' | 'failed' | 'ready';

function useNearViewport() {
  const [element, setElement] = useState<Element | null>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (visible || !element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, visible]);
  return { setElement, visible };
}

export function CatalogueImage({
  path,
  alt,
  category,
  large = false,
  compact = false,
  packageFallback = false,
  metadataUnavailable = false,
}: {
  path?: string;
  alt: string;
  category?: string;
  large?: boolean;
  compact?: boolean;
  packageFallback?: boolean;
  metadataUnavailable?: boolean;
}) {
  const [media, setMedia] = useState<{ path?: string; source: string; state: MediaState }>({
    path,
    source: '',
    state: path ? 'loading' : 'missing',
  });
  const current =
    media.path === path ? media : { path, source: '', state: path ? 'loading' : 'missing' };
  const source = current.source;
  const state = !path && metadataUnavailable ? 'failed' : current.state;
  const { setElement, visible } = useNearViewport();
  const version = useSyncExternalStore(subscribeMediaVersions, () => mediaVersion(path));
  useEffect(() => {
    let active = true;
    let url = '';
    setMedia({ path, source: '', state: path ? 'loading' : 'missing' });
    if (path && visible) {
      // The version only exists once a picture was replaced; it keeps older reads from being reused. A first read passes none.
      void fetchCatalogueMedia(path, ...(version ? [version] : []))
        .then((blob) => {
          if (!active) return;
          url = URL.createObjectURL(blob);
          setMedia((value) =>
            value.path === path && value.state === 'loading'
              ? { path, source: url, state: 'loading' }
              : value,
          );
        })
        .catch((error) => {
          if (!active) return;
          setMedia({
            path,
            source: '',
            state:
              error instanceof CatalogueMediaError
                ? error.reason === 'denied'
                  ? 'denied'
                  : 'failed'
                : 'failed',
          });
        });
    }
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path, visible, version]);
  useEffect(() => {
    if (state !== 'loading' || !visible) return;
    const timeout = setTimeout(() => setMedia({ path, source: '', state: 'failed' }), 30_000);
    return () => clearTimeout(timeout);
  }, [path, state, visible]);
  // Resource identity is keyed to the path, so a late image event cannot restore an old page.
  const finishImage = (next: MediaState) =>
    setMedia((value) =>
      value.path === path && value.source === source ? { ...value, state: next } : value,
    );
  if (source && (state === 'ready' || state === 'loading'))
    return (
      <div
        ref={setElement}
        className={`catalogue-image catalogue-image-frame ${large ? 'catalogue-image--large' : ''}`}
        aria-busy={state === 'loading'}
      >
        {state === 'loading' && (
          <span className="catalogue-image-skeleton" role="status" aria-label={`Loading ${alt}`} />
        )}
        <img
          key={source}
          src={source}
          className={large ? 'catalogue-image--large' : undefined}
          alt={alt}
          loading="lazy"
          decoding="async"
          onLoad={() => finishImage('ready')}
          onError={() => finishImage('failed')}
          ref={(image) => {
            if (image?.complete && image.naturalWidth > 0 && state === 'loading')
              finishImage('ready');
          }}
          style={{ visibility: state === 'loading' ? 'hidden' : 'visible' }}
        />
      </div>
    );
  const text = category?.toLowerCase() ?? '';
  const Icon =
    state === 'failed' || state === 'denied'
      ? Package
      : packageFallback
        ? Package
        : text.includes('plant') || text.includes('produce')
          ? Leaf
          : text
            ? Package
            : ImageIcon;
  return (
    <div
      ref={setElement}
      className={`catalogue-image catalogue-image--fallback ${state === 'loading' ? 'catalogue-image-skeleton' : ''} ${large ? 'catalogue-image--large' : ''}${compact ? ' catalogue-image--compact' : ''}`}
      role={state === 'loading' ? 'status' : 'img'}
      aria-label={
        state === 'loading'
          ? `Loading ${alt}`
          : state === 'denied'
            ? `${category || 'Ingredient'} image is not available to this account`
            : state === 'failed'
              ? `${category || 'Ingredient'} image could not be loaded`
              : `${category || 'Ingredient'} image placeholder`
      }
      data-media-state={state}
    >
      {state !== 'loading' && <Icon aria-hidden="true" size={large ? 52 : 34} />}
      {!compact && state !== 'loading' && <span>{category || 'Ingredient'}</span>}
      <small className={compact || state === 'loading' ? 'sr-only' : undefined}>
        {state === 'denied'
          ? 'Image access unavailable'
          : state === 'failed'
            ? 'Image could not be loaded'
            : state === 'loading'
              ? 'Loading image'
              : 'No image provided'}
      </small>
    </div>
  );
}

export function CompanyAvatar({
  name,
  logoPath,
  revision = 0,
  size = 'md',
}: {
  name: string;
  logoPath?: string;
  revision?: number;
  size?: 'sm' | 'md' | 'lg';
}) {
  const [source, setSource] = useState('');
  const { setElement, visible } = useNearViewport();
  const initials = useMemo(
    () =>
      name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase())
        .join('') || 'TC',
    [name],
  );
  useEffect(() => {
    let active = true;
    let url = '';
    setSource('');
    if (logoPath && visible)
      void fetchCatalogueMedia(logoPath, revision)
        .then((blob) => {
          if (!active) return;
          url = URL.createObjectURL(blob);
          setSource(url);
        })
        .catch(() => undefined);
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [logoPath, revision, visible]);
  return (
    <span ref={setElement} className={`company-avatar company-avatar--${size}`}>
      {source ? (
        <img
          src={source}
          alt={`${name} company logo`}
          loading="lazy"
          decoding="async"
          onError={() => setSource('')}
        />
      ) : (
        <>
          <Building2 aria-hidden="true" size={size === 'sm' ? 12 : 14} />
          <span aria-label={`${name} initials`}>{initials}</span>
        </>
      )}
    </span>
  );
}
