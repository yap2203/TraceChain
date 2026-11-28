import { type ReactNode } from 'react';

export function SectionTitle({
  title,
  sub,
  action,
  icon,
  compact = false,
}: {
  title: string;
  sub?: string;
  action?: ReactNode;
  icon?: ReactNode;
  compact?: boolean;
}) {
  return (
    <header
      className={`workspace-section-title flex justify-between items-start flex-wrap gap-[12px] ${compact ? 'mb-0' : 'mb-[20px]'}`}
    >
      <div>
        <h2 className={`font-bold text-ws-navy m-0 ${icon ? 'flex items-center gap-2' : ''}`}>
          {icon && (
            <span aria-hidden="true" className="text-ws-teal shrink-0">
              {icon}
            </span>
          )}
          {title}
        </h2>
        {sub && (
          <p className="text-[length:var(--text-body,14px)] text-ws-text2 mt-[3px] max-w-[72ch]">
            {sub}
          </p>
        )}
      </div>
      {action && <div>{action}</div>}
    </header>
  );
}
