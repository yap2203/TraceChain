import { Router, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';

import { AuthError } from '../auth/auth.service.js';
import {
  ProductCredentialError,
  type ProductCredentialService,
} from './product-credential.service.js';

const orderId = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'A 32-byte order reference is required.');

export function createProductCredentialRouter(
  resolve: () => ProductCredentialService,
  cookieName: string,
) {
  const router = Router();
  router.use((_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  const handle =
    (operation: 'detail' | 'prepare' | 'prepareRevocation') =>
    async (request: Request, response: Response) => {
      try {
        // These actions take no body; any submitted value is refused.
        z.object({})
          .strict()
          .parse(request.body ?? {});
        response.json(
          await resolve()[operation](
            request.cookies?.[cookieName],
            orderId.parse(request.params.orderId),
          ),
        );
      } catch (error) {
        if (error instanceof ZodError) {
          response
            .status(400)
            .json({ error: { code: 'INVALID_REQUEST', message: error.issues[0]?.message } });
          return;
        }
        if (error instanceof ProductCredentialError || error instanceof AuthError) {
          response
            .status(error.status)
            .json({ error: { code: error.code, message: error.message } });
          return;
        }
        // No RPC URLs, calldata or private documents are reflected to clients.
        response.status(503).json({
          error: {
            code: 'PRODUCT_CREDENTIAL_UNAVAILABLE',
            message: 'The Product Credential service is unavailable. Retry.',
          },
        });
      }
    };
  router.get('/:orderId', handle('detail'));
  router.post('/:orderId/prepare', handle('prepare'));
  router.post('/:orderId/revoke/prepare', handle('prepareRevocation'));
  return router;
}
