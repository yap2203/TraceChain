import { requestStatus } from './order-status.js';
type Row = Record<string, any>;
export const actionWallet = (a?: string, b?: string) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
export function orderNeedsAction(row: Row, actor: string) {
  return actionWallet(row.seller, actor) && requestStatus(row).group === 'attention';
}
export function shipmentNeedsAction(row: Row, actor?: string) {
  if (!actor) return false;
  if (row.workflowOrderId)
    return (
      actionWallet(row.productDelivery?.distributor, actor) &&
      [2, 3].includes(Number(row.productDelivery?.stage))
    );
  if (row.pickupOfferId) return actionWallet(row.sender, actor);
  if (actionWallet(row.recipient, actor))
    return row.kind === 'product' ? Number(row.status) === 1 : [1, 2].includes(Number(row.status));
  return (
    row.kind === 'ingredient' &&
    Number(row.leg) === 1 &&
    Number(row.status) === 4 &&
    actionWallet(row.sender, actor)
  );
}
export function offerActionPage(row: Row, actor: string, role: string, now = Date.now() / 1000) {
  if (Number(row.expiresAt) <= now) return undefined;
  if (
    role.toLowerCase() === 'distributor' &&
    actionWallet(row.distributor, actor) &&
    ['REQUESTED', 'ACCEPTED'].includes(row.status)
  )
    return 'intake';
  if (actionWallet(row.sender, actor) && row.status === 'SCHEDULED') return 'transfers';
  return undefined;
}
export function ingredientEvidenceActionGroup(row: Row, side: 'received' | 'sent') {
  if (Number(row.status) === 1 && Number(row.dueAt) * 1000 > Date.now())
    return side === 'received' ? ('action' as const) : ('open' as const);
  if (Number(row.status) === 2) return side === 'sent' ? ('action' as const) : ('open' as const);
  return 'closed' as const;
}
export function companyEvidenceNeedsAction(row: Row) {
  return (
    Number(row.expiresAt) * 1000 > Date.now() &&
    (row.direction === 'received'
      ? ['REQUESTED', 'PENDING'].includes(row.status)
      : ['PRESENTED', 'SHARED'].includes(row.status))
  );
}
