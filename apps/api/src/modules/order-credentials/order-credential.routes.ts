import { Router, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';

import { AuthError } from '../auth/auth.service.js';
import { OrderCredentialError } from './order-credential.service.js';

export const orderCredentialReference = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, 'A 32-byte reference is required.');
const orderId = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'A 32-byte order reference is required.');
export const noBody = z.object({}).strict();

export type OrderCredentialHandler = (
  operation: (request: Request, session: string | undefined) => Promise<unknown>,
) => (request: Request, response: Response) => Promise<void>;

type Operation = (session: string | undefined, orderId: string) => Promise<unknown>;

/** GET /:orderId, POST /:orderId/prepare and POST /:orderId/revoke/prepare. */
export function createOrderCredentialRouter(
  resolve: () => Record<'detail' | 'prepare' | 'prepareRevocation', Operation>,
  cookieName: string,
  unavailable: { code: string; message: string },
  /** Routes registered ahead of the /:orderId ones. */
  extend?: (router: Router, handle: OrderCredentialHandler) => void,
) {
  const router = Router();
  router.use((_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  const handle: OrderCredentialHandler = (operation) => async (request, response) => {
    try {
      response.json(await operation(request, request.cookies?.[cookieName]));
    } catch (error) {
      if (error instanceof ZodError) {
        response
          .status(400)
          .json({ error: { code: 'INVALID_REQUEST', message: error.issues[0]?.message } });
        return;
      }
      if (error instanceof OrderCredentialError || error instanceof AuthError) {
        response.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
      }
      // No RPC URLs, calldata or private documents are reflected to clients.
      response.status(503).json({ error: unavailable });
    }
  };
  const order = (operation: 'detail' | 'prepare' | 'prepareRevocation') =>
    handle((request, session) => {
      // These actions take no body; any submitted value is refused.
      noBody.parse(request.body ?? {});
      return resolve()[operation](session, orderId.parse(request.params.orderId));
    });
  extend?.(router, handle);
  router.get('/:orderId', order('detail'));
  router.post('/:orderId/prepare', order('prepare'));
  router.post('/:orderId/revoke/prepare', order('prepareRevocation'));
  return router;
}
