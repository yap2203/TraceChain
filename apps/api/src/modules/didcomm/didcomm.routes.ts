import { Router } from 'express';
import type { DidCommService } from './didcomm.service.js';
import { DidCommError } from './didcomm.service.js';

export function createDidCommRouter(service: DidCommService, cookieName: string) {
  const router = Router();
  const run =
    (handler: (sessionId: string | undefined) => Promise<unknown>) =>
    async (request: any, response: any, next: any) => {
      try {
        response.setHeader('Cache-Control', 'no-store');
        response.json(await handler(request.cookies?.[cookieName]));
      } catch (error) {
        if (error instanceof DidCommError) {
          response
            .status(error.status)
            .json({ error: { code: error.code, message: error.message } });
          return;
        }
        next(error);
      }
    };
  router.get(
    '/directory',
    run((session) => service.directory(session)),
  );
  router.get(
    '/mailbox',
    run((session) => service.mailbox(session)),
  );
  return router;
}
