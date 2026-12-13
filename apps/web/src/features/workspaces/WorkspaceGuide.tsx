import { ArrowRight } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import type { WorkspaceRole } from './workspace-navigation';
import { workspacePath } from './workspace-paths';

const startingPoints: Record<WorkspaceRole, readonly (readonly [string, string])[]> = {
  admin: [
    ['applications', 'Review applications'],
    ['credentials', 'Manage companies'],
    ['roles', 'Role permissions'],
  ],
  supplier: [
    ['batches', 'Manage ingredients'],
    ['orders', 'Review orders'],
    ['shipments', 'Track shipments'],
  ],
  manufacturer: [
    ['products', 'Manage products'],
    ['orders', 'Manage ingredient orders'],
    ['shipments', 'Receive ingredients'],
  ],
  distributor: [
    ['intake', 'Review custody offers'],
    ['inventory', 'Check custody stock'],
    ['shipments', 'Manage deliveries'],
  ],
  retailer: [
    ['browse', 'Find products'],
    ['shipments', 'Receive products'],
  ],
};

/** Overview quick actions, rendered by each overview directly under its page title. */
export function WorkspaceGuide() {
  const role = useLocation().pathname.split('/')[1] as WorkspaceRole;
  const points = startingPoints[role];
  if (!points) return null;
  return (
    <section className="workspace-start" aria-label="Quick actions">
      {points.map(([id, label]) => (
        <Link key={id} to={workspacePath(role, id)}>
          <strong>
            {label}
            <ArrowRight size={16} aria-hidden="true" />
          </strong>
        </Link>
      ))}
    </section>
  );
}
