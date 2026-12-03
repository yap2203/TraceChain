import type { OrderRecord } from './orders.api';

/** Presentation only. Never infer the seller from the viewer's role or alter order state. */
export function orderSellerWording(order: OrderRecord, item?: OrderRecord) {
  const kind = [order.kind, order.item?.kind, item?.kind]
    .map((value) => String(value ?? '').toLowerCase())
    .find((value) => ['1', '2', 'ingredient', 'product'].includes(value));
  const product = kind ? ['2', 'product'].includes(kind) : !!order.productDelivery;
  const ingredient = !!kind && ['1', 'ingredient'].includes(kind);
  return {
    kind: product ? 'product' : ingredient ? 'ingredient' : undefined,
    role: product ? 'Manufacturer' : ingredient ? 'Supplier' : 'Seller',
    buyerRole: product ? 'Retailer' : ingredient ? 'Manufacturer' : 'requesting company',
    company: product
      ? 'Manufacturing company'
      : ingredient
        ? 'Supplying company'
        : 'Selling company',
    waiting: product
      ? 'Waiting for Manufacturer'
      : ingredient
        ? 'Waiting for Supplier'
        : 'Waiting for seller',
  };
}
