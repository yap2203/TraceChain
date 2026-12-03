/** Admin preparation/display policy. Actual permission and lifecycle checks stay on-chain. */
export const OPERATIONAL_PERMISSIONS = [
  {
    name: 'REGISTER_INGREDIENT',
    label: 'Register ingredient batches',
    roles: [2],
    impact:
      'Also controls existing ingredient listings, images and archiving, seller order decisions/evidence/allocation/dispatch, delivery arrangement, Supplier warehouse dispatch and rejected-goods returns. Deny is not limited to new batches.',
  },
  {
    name: 'ISSUE_INGREDIENT_CREDENTIAL',
    label: 'Issue ingredient credentials',
    roles: [2],
    impact:
      'Controls ingredient and evidence-presentation credential issuance and issuer lifecycle management.',
  },
  {
    name: 'REQUEST_EVIDENCE',
    label: 'Request evidence and warehouse ingredients',
    roles: [3, 5],
    impact:
      'Controls EvidenceRegistry requests and Manufacturer warehouse ingredient requests. Ordinary ingredient/product requests and company-proof requests use separate role checks; this is not a universal order-request switch.',
  },
  {
    name: 'REGISTER_PRODUCT',
    label: 'Register products and receive ingredients',
    roles: [3],
    impact:
      'Also controls Manufacturer physical ingredient receipt in the delivery contracts. Deny can prevent receiving existing deliveries.',
  },
  {
    name: 'ISSUE_PRODUCT_CREDENTIAL',
    label: 'Issue product credentials',
    roles: [3],
    impact:
      'Controls product credential issuance and issuer lifecycle management; required product evidence remains a dispatch prerequisite.',
  },
  {
    name: 'INITIATE_TRANSFER',
    label: 'Arrange and dispatch products',
    roles: [3, 4],
    impact:
      'Controls role-compatible product transfers and deliveries, including Manufacturer seller order actions and Distributor product dispatch.',
  },
  {
    name: 'RECEIVE_TRANSFER',
    label: 'Accept custody and receive deliveries',
    roles: [4, 5],
    impact:
      'Controls intended-recipient receipt and Distributor custody/delivery actions. Deny can also block arrangement or dispatch that requires an authorized carrier/recipient.',
  },
] as const;
export function operationalRole(value: string | number | undefined): number {
  if (typeof value === 'number' || /^\d+$/.test(value ?? '')) return Number(value);
  return (
    ({ SUPPLIER: 2, MANUFACTURER: 3, DISTRIBUTOR: 4, RETAILER: 5 } as Record<string, number>)[
      String(value).toUpperCase()
    ] ?? 0
  );
}
export function permissionCompatible(role: string | number | undefined, name: string) {
  return OPERATIONAL_PERMISSIONS.some(
    (permission) =>
      permission.name === name &&
      (permission.roles as readonly number[]).includes(operationalRole(role)),
  );
}
