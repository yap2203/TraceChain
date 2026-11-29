import { ChevronLeft } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { ReactNode } from 'react';
import {
  listDestinationLabel,
  safeListReturn,
  useDetailNavigation,
  useListNavigation,
} from './ListNavigation';

type BackNavigationProps = {
  children: ReactNode;
  disabled?: boolean;
  record?: boolean;
} & ({ to: string; onClick?: never } | { to?: never; onClick: () => void });

/** Page navigation only; form-step controls remain beside Continue/Submit. */
export function BackNavigation({
  children,
  disabled,
  record = true,
  ...props
}: BackNavigationProps) {
  useDetailNavigation(record);
  const navigation = useListNavigation();
  const destination =
    props.to === undefined
      ? undefined
      : navigation
        ? (safeListReturn(navigation.returnTo, navigation.role) ??
          safeListReturn(props.to, navigation.role) ??
          `/${navigation.role}/overview`)
        : props.to;
  const content = (
    <>
      <ChevronLeft size={17} aria-hidden="true" />
      <span>
        {record &&
        navigation?.returnTo &&
        new URL(navigation.returnTo, window.location.origin).pathname !==
          navigation.location.pathname
          ? `Back to ${listDestinationLabel(navigation.returnTo)}`
          : children}
      </span>
    </>
  );
  return (
    <div className="page-back-navigation">
      {props.to !== undefined ? (
        <Link
          className="page-back-navigation__control"
          to={destination!}
          onClick={(event) => {
            if (
              !navigation ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.shiftKey
            )
              return;
            event.preventDefault();
            navigation.goToList(destination!);
          }}
        >
          {content}
        </Link>
      ) : (
        <button
          className="page-back-navigation__control"
          type="button"
          disabled={disabled}
          onClick={() => {
            const target = navigation?.returnTo;
            if (
              target &&
              new URL(target, window.location.origin).pathname !== navigation?.location.pathname
            )
              navigation?.goToList(target);
            else props.onClick?.();
          }}
        >
          {content}
        </button>
      )}
    </div>
  );
}
