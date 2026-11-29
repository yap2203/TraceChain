import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import {
  workspaceNavigation,
  type WorkspaceRole,
} from '../../features/workspaces/workspace-navigation';
import { workspacePath } from '../../features/workspaces/workspace-paths';

const recordParameters = [
  'shipmentId',
  'offerId',
  'orderId',
  'reviewOrderId',
  'referenceId',
  'requestId',
  'credentialId',
  'applicationId',
  'batchId',
  'productBatchId',
  'id',
];
export function isRecordLocation(search: string) {
  const params = new URLSearchParams(search);
  return (
    recordParameters.some((name) => !!params.get(name)) ||
    /detail|review|disclosure/.test(params.get('view') ?? '')
  );
}

/** Return destinations are list routes in the current role, never arbitrary URLs. */
export function safeListReturn(value: unknown, role: WorkspaceRole): string | undefined {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    /[\\\u0000-\u001f]/.test(value)
  )
    return;
  try {
    const url = new URL(value, 'https://tracechain.invalid');
    const listPages = new Set([
      'orders',
      'product-orders',
      'shipments',
      'product-shipments',
      'arrivals',
      'transfers',
      'intake',
      'batches',
      'products',
      'ingredients',
      'inventory',
      'product-inventory',
      'requests',
      'sent-requests',
      'applications',
      'credentials',
      'accesscontrol',
      'history',
      'audit',
      'receive',
      'incoming',
      'discrepancies',
      'stakeholders',
    ]);
    const allowed = workspaceNavigation[role]
      .filter(([id]) => listPages.has(id))
      .map(([id]) => workspacePath(role, id));
    if (
      url.origin !== 'https://tracechain.invalid' ||
      !allowed.includes(url.pathname) ||
      url.hash ||
      isRecordLocation(url.search)
    )
      return;
    if (url.searchParams.has('returnTo') || url.searchParams.has('qr')) return;
    const view = url.searchParams.get('view');
    if (view && !['ingredients', 'products', 'list', 'grid'].includes(view)) return;
    return url.pathname + url.search;
  } catch {
    return;
  }
}

type NavigationContext = {
  detail: boolean;
  hasBack: boolean;
  register: (id: string, active: boolean) => void;
  returnTo?: string;
  role: WorkspaceRole;
  scope: string;
  values: Map<string, unknown>;
  location: Location;
  setRecord: (name: string, id: string) => void;
  goToList: (target: string) => void;
};
const Context = createContext<NavigationContext | undefined>(undefined);

/** Memory contains list controls only, and is discarded with the wallet/network workspace. */
export function ListNavigationBoundary({
  role,
  children,
}: {
  role: WorkspaceRole;
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const values = useRef(new Map<string, unknown>());
  const [details, setDetails] = useState<Set<string>>(() => new Set());
  const register = useMemo(
    () => (id: string, active: boolean) =>
      setDetails((current) => {
        const next = new Set(current);
        if (active) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  const detail = details.size > 0 || isRecordLocation(location.search);
  const lastList = useRef<string | undefined>(undefined);
  const scroll = useRef({ window: 0, content: 0 });
  const wasDetail = useRef(detail);
  const previousLocation = useRef(location);
  const predecessors = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    const previous = previousLocation.current;
    if (previous.key !== location.key) {
      const path = safeListReturn(previous.pathname + previous.search, role);
      if (path) predecessors.current.set(location.key, path);
      else predecessors.current.delete(location.key);
      if (predecessors.current.size > 200)
        predecessors.current.delete(predecessors.current.keys().next().value!);
      previousLocation.current = location;
    }
  }, [location, role]);
  const explicit = safeListReturn(
    (location.state as { listReturnTo?: unknown } | null)?.listReturnTo,
    role,
  );
  const returnTo = detail
    ? (explicit ?? lastList.current)
    : safeListReturn(location.pathname + location.search, role);
  useLayoutEffect(() => {
    if (!detail) lastList.current = safeListReturn(location.pathname + location.search, role);
    if (wasDetail.current && !detail) {
      const content = document.getElementById('workspace-content');
      const target = { ...scroll.current };
      const restore = () => {
        if (typeof window.scrollTo === 'function' && !/jsdom/i.test(navigator.userAgent))
          window.scrollTo(0, target.window);
        if (content) content.scrollTop = target.content;
      };
      restore();
      // List data can finish loading after navigation; restore again as its rows mount.
      const observer = content ? new MutationObserver(restore) : undefined;
      if (content) observer?.observe(content, { childList: true, subtree: true });
      const timer = window.setTimeout(() => observer?.disconnect(), 3000);
      wasDetail.current = detail;
      return () => {
        clearTimeout(timer);
        observer?.disconnect();
      };
    }
    wasDetail.current = detail;
  }, [detail, location.pathname, location.search, role]);
  useEffect(() => {
    if (detail) return;
    const content = document.getElementById('workspace-content');
    const capture = () => {
      scroll.current = { window: window.scrollY, content: content?.scrollTop ?? 0 };
    };
    window.addEventListener('scroll', capture, { passive: true });
    content?.addEventListener('scroll', capture, { passive: true });
    return () => {
      window.removeEventListener('scroll', capture);
      content?.removeEventListener('scroll', capture);
    };
  }, [detail]);
  const setRecord = (name: string, id: string) => {
    const params = new URLSearchParams(location.search);
    if ((params.get(name) ?? '') === id) return;
    if (id) params.set(name, id);
    else params.delete(name);
    const listTarget = safeListReturn(location.pathname + (params.size ? '?' + params : ''), role);
    if (!id && listTarget && predecessors.current.get(location.key) === listTarget) {
      navigate(-1);
      return;
    }
    navigate(
      { pathname: location.pathname, search: params.toString() },
      {
        state: {
          ...location.state,
          listReturnTo: returnTo ?? safeListReturn(location.pathname + location.search, role),
        },
      },
    );
  };
  return (
    <Context.Provider
      value={{
        detail,
        hasBack: details.size > 0,
        register,
        returnTo,
        role,
        scope: location.pathname,
        values: values.current,
        location,
        setRecord,
        goToList: (target) => {
          const safe =
            safeListReturn(target, role) ?? (target === `/${role}/overview` ? target : undefined);
          if (safe) {
            if (predecessors.current.get(location.key) === safe) navigate(-1);
            else navigate(safe);
          }
        },
      }}
    >
      {children}
    </Context.Provider>
  );
}

export function useListNavigation() {
  return useContext(Context);
}
export function useRecordId(
  name: string,
  initial = '',
): [string, Dispatch<SetStateAction<string>>] {
  const context = useListNavigation();
  const [local, setLocal] = useState(initial);
  const firstKey = useRef(context?.location.key);
  const value = context
    ? (new URLSearchParams(context.location.search).get(name) ??
      (context.location.key === firstKey.current ? initial : ''))
    : local;
  return [
    value,
    (next) => {
      const id = typeof next === 'function' ? next(value) : next;
      if (context) context.setRecord(name, id);
      else setLocal(id);
    },
  ];
}
export function useDetailNavigation(active = true) {
  const context = useListNavigation();
  const id = useId();
  const register = context?.register;
  useLayoutEffect(() => {
    if (!active) return;
    register?.(id, true);
    return () => register?.(id, false);
  }, [active, id, register]);
}

export function ParentListNavigation({ children }: { children: ReactNode }) {
  return useListNavigation()?.detail ? null : children;
}

export function listDestinationLabel(path: string) {
  if (/information-requests/.test(path)) return 'evidence requests';
  if (/\/intake$|\/transfers$/.test(path)) return 'custody offers';
  if (/shipment|\/arrivals$/.test(path)) return 'shipments';
  if (/order/.test(path)) return 'orders';
  if (/received-products/.test(path)) return 'receipt history';
  if (/ingredient/.test(path)) return 'ingredients';
  if (/product-batches|\/products$/.test(path)) return 'products';
  if (/inventory/.test(path)) return 'custody inventory';
  if (/application/.test(path)) return 'applications';
  if (/credentials|stakeholders/.test(path)) return 'companies';
  return 'overview';
}

/** Loading, invalid and unavailable direct links still have a safe way to the list. */
export function PendingRecordBack() {
  const context = useListNavigation();
  if (!context?.detail || context.hasBack) return null;
  const params = new URLSearchParams(context.location.search);
  for (const key of [...recordParameters, 'view', 'qr', 'returnTo']) params.delete(key);
  const fallback =
    safeListReturn(context.location.pathname + (params.size ? '?' + params : ''), context.role) ??
    `/${context.role}/overview`;
  return (
    <div className="page-back-navigation">
      <Link className="page-back-navigation__control" to={context.returnTo ?? fallback}>
        <ChevronLeft size={17} aria-hidden="true" />
        <span>Back to {listDestinationLabel(context.returnTo ?? fallback)}</span>
      </Link>
    </div>
  );
}

export function useListState<T>(
  name: string | undefined,
  initial: T | (() => T),
): [T, Dispatch<SetStateAction<T>>] {
  const context = useListNavigation();
  const key = name && context ? `${context.scope}:${name}` : undefined;
  const [value, setValue] = useState<T>(() =>
    key && context?.values.has(key)
      ? (context.values.get(key) as T)
      : typeof initial === 'function'
        ? (initial as () => T)()
        : initial,
  );
  useEffect(() => {
    if (!key || !context) return;
    context.values.set(key, value);
    if (context.values.size > 200) context.values.delete(context.values.keys().next().value!);
  }, [key, context?.values, value]);
  return [value, setValue];
}
