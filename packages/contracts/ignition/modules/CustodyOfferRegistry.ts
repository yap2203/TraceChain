import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

// Companion deployment for an existing TraceChain deployment.
export default buildModule('CustodyOfferRegistry', (m) => {
  const stakeholderRegistry = m.getParameter('stakeholderRegistry');
  const ingredientRegistry = m.getParameter('ingredientRegistry');
  const productRegistry = m.getParameter('productRegistry');
  const supplyChainOrders = m.getParameter('supplyChainOrders');
  const ingredientDelivery = m.getParameter('ingredientDelivery');
  const custodyTransfer = m.getParameter('custodyTransfer');

  const custodyOfferRegistry = m.contract('CustodyOfferRegistry', [
    stakeholderRegistry,
    ingredientRegistry,
    productRegistry,
    supplyChainOrders,
    ingredientDelivery,
    custodyTransfer,
  ]);

  return { custodyOfferRegistry };
});
