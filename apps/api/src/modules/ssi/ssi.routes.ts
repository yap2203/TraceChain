import { Router } from 'express';

import { SsiController } from './ssi.controller.js';

export function createSsiRouter(controller: SsiController) {
  const router = Router();

  router.use((_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.post('/company-role/verify', controller.verifyCompanyRole);
  router.get('/company-role/me', controller.getMyCompanyIdentity);
  router.post('/company-role/me/verify', controller.verifyMyCompanyIdentity);
  router.post('/company-role/issue', controller.issueCompanyRole);
  router.get(
    '/company-role/applications/:applicationId/status',
    controller.getApplicationCredentialStatus,
  );
  router.post('/company-role/admin/on-chain', controller.prepareAdministratorCredential);

  return router;
}
