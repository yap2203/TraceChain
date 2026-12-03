import { AlertTriangle, Check, Circle, Clock3 } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';

export interface StatusTimelineStep {
  actor?: ReactNode;
  detail?: string;
  icon?: ReactNode;
  label: string;
  state: 'complete' | 'current' | 'pending' | 'blocked';
}

export function StatusTimeline({
  label = 'Workflow status',
  steps,
  variant = 'default',
  columns,
}: {
  label?: string;
  steps: StatusTimelineStep[];
  variant?: 'default' | 'custody' | 'arrival' | 'route' | 'shipment';
  columns?: number;
}) {
  return (
    <ol
      className={`workspace-status-timeline workspace-status-timeline--${variant}`}
      aria-label={label}
      style={columns ? ({ '--workflow-columns': columns } as CSSProperties) : undefined}
    >
      {steps.map((step) => {
        const Icon =
          step.state === 'complete'
            ? Check
            : step.state === 'current'
              ? Clock3
              : step.state === 'blocked'
                ? AlertTriangle
                : Circle;
        return (
          <li
            key={step.label}
            className={`is-${step.state}`}
            aria-label={
              variant === 'shipment'
                ? `${step.label}: ${step.state === 'complete' ? 'Complete' : step.state === 'current' ? 'Current' : step.state === 'blocked' ? 'Needs attention' : 'Pending'}`
                : undefined
            }
            aria-current={step.state === 'current' ? 'step' : undefined}
          >
            <span className="workspace-status-timeline__icon" aria-hidden="true">
              {step.icon ?? <Icon size={16} />}
              {variant === 'custody' && step.state === 'complete' && (
                <span className="workspace-status-timeline__check">
                  <Check size={12} strokeWidth={3} />
                </span>
              )}
            </span>
            <span className="workspace-status-timeline__copy">
              <strong>{step.label}</strong>
              {step.actor && <span>{step.actor}</span>}
              {step.detail && <small>{step.detail}</small>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
