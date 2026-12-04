import { PRODUCT_SELECTIVE_CLAIMS } from '@tracechain/ssi';
import type { Request } from 'express';
import { z } from 'zod';

import {
  createOrderCredentialRouter,
  noBody,
  orderCredentialReference as reference,
} from '../order-credentials/order-credential.routes.js';
import type { ProductCredentialService } from './product-credential.service.js';
import type { ProductPresentationService } from './product-presentation.service.js';

const claims = z
  .array(z.enum(PRODUCT_SELECTIVE_CLAIMS as [string, ...string[]]))
  .max(PRODUCT_SELECTIVE_CLAIMS.length)
  .default([]);
const grantRequest = z
  .object({
    claims: z
      .array(z.enum(PRODUCT_SELECTIVE_CLAIMS as [string, ...string[]]))
      .max(PRODUCT_SELECTIVE_CLAIMS.length),
  })
  .strict();
const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const createRequest = z
  .object({
    retailerWallet: wallet.optional(),
    presenterWallet: wallet.optional(),
    productBatchId: reference,
    purpose: z.string().trim().min(1).max(200).optional(),
    expiresAt: z.number().int().positive().optional(),
    requiredClaims: claims,
    optionalClaims: claims,
  })
  .strict()
  .refine((v) => Boolean(v.retailerWallet || v.presenterWallet), {
    message: 'Provide presenterWallet or retailerWallet.',
  })
  .refine(
    ({ requiredClaims, optionalClaims }) => {
      const all = [...requiredClaims, ...optionalClaims];
      return all.length > 0 && new Set(all).size === all.length;
    },
    { message: 'Choose at least one field, each once, as required or optional.' },
  );
export function createProductCredentialRouter(
  resolve: () => ProductCredentialService,
  cookieName: string,
  presentations?: () => ProductPresentationService,
) {
  const unavailable = {
    code: 'PRODUCT_CREDENTIAL_UNAVAILABLE',
    message: 'The Product Credential service is unavailable. Retry.',
  };
  return createOrderCredentialRouter(resolve, cookieName, unavailable, (router, handle) => {
    const order = (request: Request) => reference.parse(request.params.orderId);
    router.get(
      '/:orderId/access-grant',
      handle((request, session) => resolve().accessGrant(session, order(request))),
    );
    router.post(
      '/:orderId/access-grant',
      handle((request, session) =>
        resolve().saveAccessGrant(session, order(request), grantRequest.parse(request.body).claims),
      ),
    );
    router.post(
      '/:orderId/access-grant/revoke',
      handle((request, session) => {
        noBody.parse(request.body ?? {});
        return resolve().revokeAccessGrant(session, order(request));
      }),
    );
    router.get(
      '/:orderId/shared',
      handle((request, session) => resolve().shared(session, order(request))),
    );
    if (presentations) {
      const base = '/presentation-requests';
      const key = (request: Request) => reference.parse(request.params.requestId);
      const bodiless = (operation: 'status' | 'material' | 'verify' | 'decline') =>
        handle((request, session) => {
          noBody.parse(request.body ?? {});
          return presentations()[operation](session, key(request));
        });
      router.get(`${base}/:requestId/material`, bodiless('material'));
      router.post(
        base,
        handle((request, session) =>
          presentations().create(session, createRequest.parse(request.body)),
        ),
      );
      router.get(`${base}/:requestId`, bodiless('status'));
      router.post(
        `${base}/:requestId/present`,
        handle((request, session) => {
          const body = z
            .object({ presentation: z.string().min(1).max(60_000) })
            .strict()
            .parse(request.body);
          return presentations().present(session, key(request), body.presentation);
        }),
      );
      router.post(`${base}/:requestId/verify`, bodiless('verify'));
      router.post(`${base}/:requestId/decline`, bodiless('decline'));
      router.post(
        `${base}/:requestId/reject`,
        handle((request, session) => {
          const body = z
            .object({ reason: z.string().trim().min(1).max(200) })
            .strict()
            .parse(request.body);
          return presentations().reject(session, key(request), body.reason);
        }),
      );
    }
  });
}
