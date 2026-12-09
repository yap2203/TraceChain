import { Router, type RequestHandler } from 'express';

import type { CustodyTransferController } from './custody-transfer.controller.js';

export function createCustodyTransferRouter(
  controller: CustodyTransferController,
  minBlock?: RequestHandler,
) {
  const router = Router();
  router.use((_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  if (minBlock) router.use(minBlock);
  router.post('/resolve-qr', controller.resolveQr);
  router.get('/discrepancies', controller.listDiscrepancies);
  router.post('/transactions/resolve-discrepancy', controller.prepareDiscrepancyResolution);
  router.post('/transactions/reject', controller.prepareRejection);
  router.post('/transactions/attach-credential', controller.prepareAttachCredential);
  router.get('/:transferId', controller.getTransfer);
  router.get('/:transferId/evidence', controller.getPrivateEvidence);
  router.post('/transactions/confirm-receipt', controller.prepareReceiptConfirmation);
  return router;
}
