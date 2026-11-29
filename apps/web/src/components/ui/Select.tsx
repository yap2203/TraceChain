import { RequiredLabel } from './RequiredLabel';
import { useId, type SelectHTMLAttributes } from 'react';
import { AsyncFieldStatus, type AsyncFieldProps } from './AsyncFieldStatus';

interface SelectOption {
  label: string;
  value: string;
}

interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement>, AsyncFieldProps {
  hint?: string;
  label: string;
  options: readonly SelectOption[];
}

export function Select({
  className = '',
  hint,
  id,
  label,
  options,
  loading,
  loadError,
  onRetry,
  loadingLabel = 'Loading options…',
  emptyLabel = 'No options available',
  ...props
}: SelectProps) {
  const generatedId = useId();
  const selectId = id ?? generatedId;
  const hintId = hint ? `${selectId}-description` : undefined;

  return (
    <div className="min-w-0">
      <label className={`field ${className}`.trim()} htmlFor={selectId}>
        <span className="field__label">
          <RequiredLabel label={label} required={props.required} />
        </span>
        <select
          aria-describedby={hintId}
          className="field__control"
          id={selectId}
          {...props}
          disabled={props.disabled || loading || !!loadError || !options.length}
          aria-busy={loading}
        >
          {loading && !props.value ? (
            <option value="">{loadingLabel}</option>
          ) : loadError && !props.value ? (
            <option value="">Options unavailable</option>
          ) : !options.length ? (
            <option value="">{emptyLabel}</option>
          ) : (
            options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))
          )}
        </select>
        {hint && (
          <span className="field__message" id={hintId}>
            {hint}
          </span>
        )}
      </label>
      <AsyncFieldStatus
        loading={loading}
        loadError={loadError}
        onRetry={onRetry}
        loadingLabel={loadingLabel}
      />
    </div>
  );
}
