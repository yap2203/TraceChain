import { LoadingIndicator } from '../../../../components/ui/LoadingIndicator';
import { type ReactNode, type CSSProperties, type MouseEventHandler } from 'react';
import { Link } from 'react-router-dom';

export type BtnVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';

export type BtnSize = 'xs' | 'sm' | 'md' | 'lg';

const variants: Record<BtnVariant, string> = {
  primary: 'bg-ws-teal text-ws-on-accent border-ws-teal',
  secondary: 'bg-ws-surface text-ws-teal border-ws-teal',
  outline: 'bg-transparent text-ws-text2 border-ws-border2',
  ghost: 'bg-transparent text-ws-text2 border-transparent',
  danger: 'bg-ws-red text-white border-ws-red',
};
const sizes: Record<BtnSize, string> = {
  xs: 'min-h-[28px] px-[10px] py-[4px] text-[length:var(--text-label,13px)] rounded-[6px]',
  sm: 'min-h-[32px] px-[14px] py-[6px] text-[length:var(--text-label,13px)] rounded-[7px]',
  md: 'min-h-[38px] px-[18px] py-[9px] text-[length:var(--text-body,14px)] rounded-[8px]',
  lg: 'min-h-[44px] px-[24px] py-[12px] text-[length:var(--text-body,14px)] rounded-[9px]',
};

const base =
  'workspace-button inline-flex flex-row flex-nowrap items-center justify-center gap-[6px] font-semibold font-ui min-w-0 max-w-full border border-solid transition-all duration-150 ease-[ease]';

/** A link that looks like a Btn: `to` for in-app routes, `href` for external or out-of-router pages. */
export function BtnLink({
  children,
  to,
  href,
  variant = 'primary',
  size = 'md',
  external = false,
}: {
  children: ReactNode;
  to?: string;
  href?: string;
  variant?: BtnVariant;
  size?: BtnSize;
  /** Opens in a new tab. */
  external?: boolean;
}) {
  const className = `${base} ${variants[variant]} ${sizes[size]} no-underline cursor-pointer`;
  if (to)
    return (
      <Link to={to} className={className}>
        {children}
      </Link>
    );
  return (
    <a
      href={href}
      className={className}
      {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    >
      {children}
    </a>
  );
}

export function Btn({
  children,
  onClick,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  full = false,
  icon,
  style: sx,
  type = 'button',
  'aria-current': ariaCurrent,
  'aria-pressed': ariaPressed,
  'aria-label': ariaLabel,
}: {
  children: ReactNode;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  variant?: BtnVariant;
  size?: BtnSize;
  disabled?: boolean;
  /** Spinner in place of the icon while this button's own action runs; also disables it. */
  loading?: boolean;
  full?: boolean;
  icon?: ReactNode;
  style?: CSSProperties;
  type?: 'button' | 'submit';
  'aria-current'?: 'page';
  'aria-pressed'?: boolean;
  'aria-label'?: string;
}) {
  return (
    <button
      type={type}
      aria-current={ariaCurrent}
      aria-pressed={ariaPressed}
      aria-label={ariaLabel}
      aria-busy={loading || undefined}
      onClick={onClick}
      disabled={disabled || loading || (!onClick && type !== 'submit')}
      title={!onClick && type !== 'submit' ? 'This action is not available yet' : undefined}
      className={`workspace-button inline-flex flex-row flex-nowrap items-center justify-center gap-[6px] font-semibold font-ui min-w-0 max-w-full border border-solid transition-all duration-150 ease-[ease] ${variants[variant]} ${sizes[size]} ${full ? 'w-full' : ''} ${disabled || loading ? 'cursor-not-allowed opacity-50' : 'cursor-pointer opacity-100'}`}
      style={sx}
    >
      {loading ? (
        <span className="workspace-button__icon workspace-button__spinner">
          <LoadingIndicator size="small" label="Working" />
        </span>
      ) : (
        icon && <span className="workspace-button__icon">{icon}</span>
      )}
      <span className="workspace-button__label">{children}</span>
    </button>
  );
}
