import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const HeadingHost = createContext<HTMLElement | null | undefined>(undefined);

/** Places an opted-in page heading before the layout's navigation tabs. */
export function WorkspaceHeadingBoundary({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <HeadingHost.Provider value={host}>
      <div className="workspace-page-heading-host" ref={setHost} />
      {children}
    </HeadingHost.Provider>
  );
}

export function WorkspacePageHeading({ children }: { children: ReactNode }) {
  const host = useContext(HeadingHost);
  // Standalone screens and tests retain the same heading without a layout host.
  if (host === undefined) return children;
  return host ? createPortal(children, host) : null;
}
