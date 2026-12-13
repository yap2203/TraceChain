import { Router } from 'express';
import { z, ZodError } from 'zod';
import {
  catalogueImageSchema,
  orderActionSchema,
  productPresentationSchema,
} from './orders.schema.js';
import { OrdersError, type OrdersService } from './orders.service.js';
import { AuthError } from '../auth/auth.service.js';
import { OrderCredentialError } from '../order-credentials/order-credential.service.js';
import { ProductionFlowApiError } from '../production-flow/production-flow.service.js';
import { DidCommError } from '../didcomm/didcomm.service.js';
import { evidenceRequestSchema } from '../production-flow/production-flow.schema.js';
import { logisticsActionSchema } from './logistics.schema.js';
import { CustodyOfferError } from './custody-offers.js';
import {
  CustodyCredentialVpError,
  createCustodyVpRequestSchema,
  respondCustodyVpSchema,
} from './custody-credential-vp.js';
import { INDEX_HOLD_MS, minBlockGate } from '../blockchain/min-block-gate.js';
import { isTipReadRequest } from '../blockchain/tip-read-routes.js';
import { timeOrderRead } from '../blockchain/read-timing.js';
import { BlockchainTimeWaitError, COMPANY_EVIDENCE_CLAIM_IDS } from '@tracechain/shared';
import { IssuanceJournalError } from '../ssi/issuance.repository.js';
import { ReceiptWorkflowPersistenceError } from '../custody-transfers/custody-transfer.repository.js';
import { ProductionFlowPersistenceError } from '../production-flow/production-flow.repository.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from '../storage/json-cache.js';

const REVALIDATED_PATHS = new Set(['/', '/action-counts', '/custody-offers']);

function safeDiagnosticError(error: unknown, request: any) {
  const err = error && typeof error === 'object' ? (error as Record<string, any>) : undefined;
  const rawMessage =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const summary = rawMessage
    .replace(/https?:\/\/[^\s"'`]+/gi, '[redacted-url]')
    .replace(/0x[0-9a-fA-F]{32,}/g, '[redacted-hex]')
    .slice(0, 160);
  return {
    method: typeof request?.method === 'string' ? request.method : undefined,
    path: typeof request?.path === 'string' ? request.path : undefined,
    action: typeof request?.body?.action === 'string' ? request.body.action : undefined,
    kind: typeof request?.body?.kind === 'string' ? request.body.kind : undefined,
    errorName: error instanceof Error ? error.name : typeof error,
    errorCode:
      typeof err?.code === 'string' || typeof err?.code === 'number' ? err.code : undefined,
    revertName: typeof err?.revert?.name === 'string' ? err.revert.name : undefined,
    summary,
  };
}

/** `1` re-reads live; `sync` waits for the event index and reads only what changed. */
const refreshMode = (value: unknown): boolean | 'sync' =>
  value === 'sync' ? 'sync' : value === '1';

export function createOrdersRouter(resolve: () => OrdersService, cookieName: string) {
  const router = Router();
  // Read-only dashboard lists may be revalidated: the browser still asks every time, and Express
  // answers 304 when the body is unchanged. Everything else, including media, is never stored.
  router.use((request, response, next) => {
    if (request.method === 'GET' && REVALIDATED_PATHS.has(request.path)) {
      response.setHeader('Cache-Control', 'private, no-cache');
      response.vary('Cookie');
    } else response.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.use(
    minBlockGate(() => resolve().indexSource(), { tip: isTipReadRequest, holdMs: INDEX_HOLD_MS }),
  );
  // Costs no chain reads: the client's catch-up watcher probes this behind the gate (X-Index-Block says how far).
  router.get('/index-block', (_request, response) => {
    response.json({ indexedBlock: resolve().indexSource().indexedBlock() ?? null });
  });
  router.use((request, response, next) => {
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS')
      response.on('finish', () => {
        try {
          resolve().invalidateDisplaySnapshots();
        } catch {
          // the action itself already reported its failure
        }
      });
    next();
  });
  const action =
    (
      operation: (
        service: OrdersService,
        session: string | undefined,
        request: any,
      ) => Promise<unknown>,
    ) =>
    async (request: any, response: any, next: any) => {
      try {
        const timed = await timeOrderRead(
          () => operation(resolve(), request.cookies?.[cookieName], request),
          request.method === 'GET',
          `${request.method} ${request.route?.path ?? request.path}`,
        );
        response.append('Server-Timing', timed.header);
        response.json(timed.result);
      } catch (error) {
        if (
          error instanceof IssuanceJournalError ||
          error instanceof ProductionFlowPersistenceError ||
          error instanceof ReceiptWorkflowPersistenceError ||
          error instanceof JsonCacheCorruptionError ||
          error instanceof JsonCacheStorageError
        )
          return next(error);
        if (error instanceof ZodError)
          return response
            .status(400)
            .json({ error: { code: 'INVALID_REQUEST', message: error.issues[0]?.message } });
        if (
          error instanceof OrdersError ||
          error instanceof OrderCredentialError ||
          error instanceof AuthError ||
          error instanceof ProductionFlowApiError ||
          error instanceof DidCommError ||
          error instanceof CustodyOfferError ||
          error instanceof CustodyCredentialVpError ||
          error instanceof BlockchainTimeWaitError
        )
          return response
            .status(error.status)
            .json({ error: { code: error.code, message: error.message } });
        // No RPC URLs, calldata or private documents are reflected to clients/logs.
        const diagnostic = safeDiagnosticError(error, request);
        console.error('[orders-route] 503 ORDER_SERVICE_UNAVAILABLE', diagnostic);
        // Redacted cause for local debugging only.
        if (process.env.NODE_ENV !== 'production')
          response.setHeader('X-Order-Diagnostic', JSON.stringify(diagnostic).slice(0, 400));
        return response.status(503).json({
          error: {
            code: 'ORDER_SERVICE_UNAVAILABLE',
            message:
              'Orders could not be loaded. Retry or ask the API operator to check the order service.',
          },
        });
      }
    };
  router.get(
    '/',
    action((service, session, request) => {
      if (request.query.scope === 'order-detail') {
        return service.state(
          session,
          undefined,
          z
            .string()
            .regex(/^0x[0-9a-fA-F]{64}$/)
            .parse(request.query.orderId),
          ((value) => (value === 'sync' ? 'sync' : value === '1'))(
            z.enum(['1', 'sync']).optional().parse(request.query.refresh),
          ),
        );
      }
      // One shipment through the same builder, so visibility rules are identical to the workspace.
      if (request.query.scope === 'shipment-detail') {
        return service.state(
          session,
          'shipment-workspace',
          undefined,
          refreshMode(request.query.refresh),
          z
            .string()
            .regex(/^0x[0-9a-fA-F]{64}$/)
            .parse(request.query.shipmentId),
        );
      }
      if (request.query.scope === 'order-list') {
        const query = z
          .object({
            page: z.coerce.number().int().min(1).max(100000).default(1),
            pageSize: z.coerce.number().int().min(1).max(50).default(20),
            direction: z.enum(['all', 'sent', 'received']).default('all'),
            search: z.string().trim().max(160).default(''),
            status: z
              .enum([
                'all',
                'attention',
                'evidence',
                'approved',
                'closed',
                'submitted',
                'expired',
                'rejected',
                'completed',
                'in-transit',
                'cancelled',
              ])
              .default('all'),
            sort: z.enum(['newest', 'oldest', 'deadline', 'updated']).default('newest'),
            refresh: z
              .enum(['1', 'sync'])
              .optional()
              .transform((value) => (value === 'sync' ? ('sync' as const) : value === '1')),
          })
          .parse(request.query);
        return service.listOrders(session, query);
      }
      return service.state(
        session,
        z
          .enum([
            'supplier-inventory',
            'shipment-workspace',
            'custody-inventory',
            'catalogue',
            'browse',
          ])
          .optional()
          .parse(request.query.scope),
        undefined,
        // `sync`: wait for the event index to catch up, then read only what changed (post-write polling).
        ((value) => (value === 'sync' ? 'sync' : value === '1'))(
          z.enum(['1', 'sync']).optional().parse(request.query.refresh),
        ),
      );
    }),
  );
  router.get(
    '/action-counts',
    action((service, session, request) =>
      service.actionCounts(
        session,
        refreshMode(z.enum(['1', 'sync']).optional().parse(request.query.refresh)),
        z.coerce.number().int().positive().optional().parse(request.query.minimumBlock),
      ),
    ),
  );
  const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
  router.get(
    '/supplier-inventory/:batchId',
    action((service, session, request) =>
      service.supplierInventoryBatch(session, hash.parse(request.params.batchId)),
    ),
  );
  router.get(
    '/product-batches/:batchId',
    action((service, session, request) =>
      service.productBatch(session, hash.parse(request.params.batchId)),
    ),
  );
  router.get(
    '/credential-panel/custody-position/:positionId',
    action((service, session, request) =>
      service.custodyPositionCredentialPanel(
        session,
        hash.parse(request.params.positionId).toLowerCase(),
      ),
    ),
  );
  router.get(
    '/confirmed/:orderId',
    action((service, session, request) =>
      service.confirmedOrder(
        session,
        hash.parse(request.params.orderId),
        request.query.transactionHash === undefined
          ? undefined
          : hash.parse(request.query.transactionHash),
      ),
    ),
  );
  router.get(
    '/profile',
    action((service, session, request) =>
      service.companyProfile(session, refreshMode(request.query.refresh)),
    ),
  );
  router.get(
    '/profile/locations/:location',
    action((service, session, request) =>
      service.confirmedCompanyLocation(
        session,
        hash.parse(request.params.location),
        request.query.transactionHash === undefined
          ? undefined
          : hash.parse(request.query.transactionHash),
        request.query.warehouseTransaction === undefined
          ? undefined
          : hash.parse(request.query.warehouseTransaction),
      ),
    ),
  );
  router.patch(
    '/profile/locations/:location',
    action((service, session, request) =>
      service.updateLocationLabel(
        session,
        hash.parse(request.params.location),
        z
          .object({
            expectedHash: hash,
            label: z.string().trim().min(1).max(160),
            address: z.string().trim().min(1).max(1000).optional(),
          })
          .strict()
          .parse(request.body).label,
        request.body.address,
        request.body.expectedHash,
      ),
    ),
  );
  router.get(
    '/information-requests',
    action((service, session, request) =>
      service.informationRequests(session, refreshMode(request.query.refresh)),
    ),
  );
  const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
  const vehicleRegistration = z
    .string()
    .trim()
    .toUpperCase()
    .min(2)
    .max(32)
    .regex(/^(?=.*[A-Z0-9])[A-Z0-9 -]+$/);
  router.get(
    '/custody-offers',
    action((service, session, request) => {
      const page = request.query.page !== undefined ? Number(request.query.page) : undefined;
      const pageSize =
        request.query.pageSize !== undefined ? Number(request.query.pageSize) : undefined;
      return service.listCustodyOffers(
        session,
        Number.isSafeInteger(page) || Number.isSafeInteger(pageSize)
          ? {
              ...(Number.isSafeInteger(page) && page! >= 1 ? { page } : {}),
              ...(Number.isSafeInteger(pageSize) && pageSize! >= 1 ? { pageSize } : {}),
              ...(request.query.tab === 'current' || request.query.tab === 'history'
                ? { tab: request.query.tab }
                : {}),
            }
          : undefined,
        refreshMode(request.query.refresh),
      );
    }),
  );
  router.get(
    '/custody-offers/:offerId',
    action((service, session, request) =>
      service.getCustodyOfferForDisplay(
        session,
        hash.parse(request.params.offerId),
        refreshMode(request.query.refresh),
      ),
    ),
  );
  router.post(
    '/custody-offers',
    action((service, session, request) =>
      service.createCustodyOffer(
        session,
        z
          .object({
            operationId: z.string().uuid(),
            kind: z.union([z.literal(1), z.literal(2)]),
            batchId: hash,
            quantity: z.string().regex(/^[1-9]\d{0,38}$/),
            fromLocation: hash,
            toLocation: hash,
            distributor: wallet,
            expiresAt: z.number().int().positive(),
            supplierCredentialId: hash.optional(),
          })
          .strict()
          .parse(request.body),
      ),
    ),
  );
  router.post(
    '/custody-offers/:offerId/action',
    action((service, session, request) =>
      service.actCustodyOffer(
        session,
        hash.parse(request.params.offerId),
        z
          .object({
            action: z.enum(['accept', 'reject', 'schedule', 'cancel']),
            pickupAt: z.number().int().positive().optional(),
            vehicle: vehicleRegistration.optional(),
            expectedAt: z.number().int().positive().optional(),
            distributorCredentialId: hash.optional(),
          })
          .strict()
          .parse(request.body),
      ),
    ),
  );
  router.post(
    '/custody-offers/:offerId/link-shipment',
    action((service, session, request) => {
      const body = z
        .object({
          shipmentId: hash.optional(),
        })
        .strict()
        .parse(request.body ?? {});
      return service.linkCustodyOfferShipment(
        session,
        hash.parse(request.params.offerId),
        body.shipmentId,
      );
    }),
  );
  router.post('/custody-offers/:offerId/prepare', async (request, response, next) => {
    const controller = new AbortController();
    const disconnected = () => {
      if (!response.writableEnded) controller.abort();
    };
    response.once('close', disconnected);
    try {
      await action((service, session, request) => {
        // The sender only confirms: the Distributor arranged vehicle and arrival with the pickup,
        // and the server records the handoff time. Any submitted values are refused.
        z.object({})
          .strict()
          .parse(request.body ?? {});
        return service.prepareCustodyOffer(
          session,
          hash.parse(request.params.offerId),
          controller.signal,
        );
      })(request, response, next);
    } finally {
      response.off('close', disconnected);
    }
  });
  router.get(
    '/branding/me',
    action((service, session, request) =>
      service.myBranding(session, refreshMode(request.query.refresh)),
    ),
  );
  router.get(
    '/organisation',
    action((service, session) => service.organisationProfile(session)),
  );
  router.put(
    '/organisation',
    action((service, session, request) => service.saveOrganisationProfile(session, request.body)),
  );
  router.get('/organisation/logo', async (request, response, next) => {
    try {
      const image = await resolve().organisationLogo(request.cookies?.[cookieName]);
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader('Content-Type', image.mimeType);
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      response.send(image.bytes);
    } catch (error) {
      if (error instanceof OrdersError || error instanceof AuthError)
        response.status(error.status).json({ error: { code: error.code, message: error.message } });
      else
        response.status(503).json({
          error: {
            code: 'MEDIA_UNAVAILABLE',
            message: 'Organisation logo is unavailable. Retry.',
          },
        });
    }
  });
  router.post(
    '/branding/:wallet/logo',
    action((service, session, request) =>
      service.updateCompanyLogo(
        session,
        wallet.parse(request.params.wallet),
        catalogueImageSchema.parse(request.body),
      ),
    ),
  );
  router.post(
    '/catalogue/ingredients/:batchId/image',
    action((service, session, request) =>
      service.updateIngredientImage(
        session,
        hash.parse(request.params.batchId),
        catalogueImageSchema.parse(request.body),
      ),
    ),
  );
  router.post(
    '/catalogue/products/:batchId/image',
    action((service, session, request) =>
      service.updateProductImage(
        session,
        hash.parse(request.params.batchId),
        catalogueImageSchema.parse(request.body),
      ),
    ),
  );
  const media =
    (kind: 'company' | 'ingredient' | 'product') => async (request: any, response: any) => {
      try {
        const reference =
          kind === 'company'
            ? wallet.parse(request.params.wallet)
            : hash.parse(request.params.batchId);
        const timed = await timeOrderRead(
          () => resolve().catalogueMedia(request.cookies?.[cookieName], kind, reference),
          false,
        );
        const result = timed.result;
        response.append('Server-Timing', timed.header);
        // Browser storage is private and must revalidate through current authorization.
        // Only the encrypted gateway envelope is reused without a network request.
        response.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
        response.vary('Cookie');
        response.setHeader('Content-Type', result.mimeType);
        response.setHeader('Content-Disposition', `inline; filename="${result.fileName}"`);
        response.setHeader('ETag', `"${result.contentHash.slice(2)}"`);
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        response.send(result.bytes);
      } catch (error) {
        if (error instanceof ZodError)
          return response.status(400).json({
            error: { code: 'INVALID_REQUEST', message: error.issues[0]?.message },
          });
        if (error instanceof OrdersError)
          return response
            .status(error.status)
            .json({ error: { code: error.code, message: error.message } });
        return response.status(503).json({
          error: { code: 'MEDIA_UNAVAILABLE', message: 'Catalogue media is unavailable.' },
        });
      }
    };
  router.get('/branding/:wallet/logo', media('company'));
  router.post(
    '/catalogue/products/:batchId/presentation',
    action((service, session, request) =>
      service.updateProductPresentation(
        session,
        hash.parse(request.params.batchId),
        productPresentationSchema.parse(request.body),
      ),
    ),
  );
  router.get('/catalogue/ingredients/:batchId/image', media('ingredient'));
  router.get('/catalogue/products/:batchId/image', media('product'));
  router.get(
    '/catalogue/products/:batchId',
    action((service, session, request) =>
      service.productPresentation(session, hash.parse(request.params.batchId)),
    ),
  );
  router.post(
    '/prepare',
    action((service, session, request) =>
      service.prepare(session, orderActionSchema.parse(request.body)),
    ),
  );
  router.get(
    '/recall/:batchId',
    action((service, session, request) =>
      service.recall(session, hash.parse(request.params.batchId)),
    ),
  );
  router.post(
    '/:orderId/evidence/prepare',
    action((service, session, request) =>
      service.prepareEvidence(
        session,
        z
          .string()
          .regex(/^0x[0-9a-fA-F]{64}$/)
          .parse(request.params.orderId),
        evidenceRequestSchema.omit({ productBatchId: true }).parse(request.body),
      ),
    ),
  );
  router.post(
    '/logistics/prepare',
    action((service, session, request) =>
      service.prepareLogistics(session, logisticsActionSchema.parse(request.body)),
    ),
  );
  const vpFilterSchema = z
    .object({
      resourceType: z
        .enum(['CUSTODY_OFFER', 'SHIPMENT', 'CUSTODY_POSITION', 'ORDER', 'CUSTODY_TRANSFER'])
        .optional(),
      resourceId: hash.optional(),
      batchId: hash.optional(),
      credentialKind: z.enum(['COMPANY_ROLE', 'INGREDIENT_BATCH', 'PRODUCT_BATCH']).optional(),
      role: z.enum(['requester', 'holder', 'all']).optional(),
    })
    .optional();
  router.get(
    '/credential-vp',
    action((service, session, request) =>
      service.listCustodyCredentialVp(
        session,
        vpFilterSchema.parse(request.query),
        refreshMode(request.query.refresh),
      ),
    ),
  );
  router.get(
    '/credential-vp/available-claims',
    action((service, session, request) => service.availableCustodyVpClaims(session, request.query)),
  );
  router.get(
    '/credential-vp/available-ingredient-claims',
    action((service, session, request) =>
      service.availableIngredientClaims(session, request.query),
    ),
  );
  router.post(
    '/credential-vp/request',
    action((service, session, request) =>
      service.requestCustodyCredentialVp(session, createCustodyVpRequestSchema.parse(request.body)),
    ),
  );
  // After the `available-*` routes, which `:requestId` would otherwise capture.
  router.get(
    '/credential-vp/:requestId',
    action((service, session, request) =>
      service.getCustodyCredentialVp(
        session,
        hash.parse(request.params.requestId),
        refreshMode(request.query.refresh),
      ),
    ),
  );
  router.get(
    '/credential-vp/:requestId/material',
    action((service, session, request) =>
      service.getCustodyCredentialVpMaterial(session, hash.parse(request.params.requestId)),
    ),
  );
  router.get(
    '/credential-vp/:requestId/documents/:documentId',
    action((service, session, request) =>
      service.getCustodyCredentialVpDocument(
        session,
        hash.parse(request.params.requestId),
        z.string().uuid().parse(request.params.documentId),
      ),
    ),
  );
  router.post(
    '/credential-vp/:requestId/respond',
    action((service, session, request) =>
      service.respondCustodyCredentialVp(
        session,
        hash.parse(request.params.requestId),
        respondCustodyVpSchema.parse(request.body).presentation,
      ),
    ),
  );
  router.post(
    '/credential-vp/:requestId/verify',
    action((service, session, request) =>
      service.verifyCustodyCredentialVp(session, hash.parse(request.params.requestId)),
    ),
  );
  const rejectVpBody = z.object({ reason: z.string().trim().max(500).optional() }).optional();
  router.post(
    '/credential-vp/:requestId/reject',
    action((service, session, request) => {
      const parsed = rejectVpBody.parse(request.body);
      return service.rejectCustodyCredentialVp(
        session,
        hash.parse(request.params.requestId),
        parsed?.reason,
      );
    }),
  );
  const claim = z.enum(COMPANY_EVIDENCE_CLAIM_IDS);
  const identityInput = z.discriminatedUnion('action', [
    z
      .object({
        action: z.literal('request'),
        purpose: z.string().trim().min(1).max(500),
        expiresAt: z.number().int().positive(),
        required: z.boolean(),
        requiredClaims: z.array(claim).max(COMPANY_EVIDENCE_CLAIM_IDS.length),
        optionalClaims: z.array(claim).max(COMPANY_EVIDENCE_CLAIM_IDS.length),
      })
      .strict()
      .superRefine((input, ctx) => {
        if (new Set(input.requiredClaims).size !== input.requiredClaims.length)
          ctx.addIssue({
            code: 'custom',
            path: ['requiredClaims'],
            message: 'Claim identifiers must be unique.',
          });
        if (new Set(input.optionalClaims).size !== input.optionalClaims.length)
          ctx.addIssue({
            code: 'custom',
            path: ['optionalClaims'],
            message: 'Claim identifiers must be unique.',
          });
        if (input.requiredClaims.some((key) => input.optionalClaims.includes(key)))
          ctx.addIssue({
            code: 'custom',
            path: ['optionalClaims'],
            message: 'A claim cannot be both Required and Optional.',
          });
      }),
    z
      .object({ action: z.literal('present'), presentation: z.string().min(100).max(300000) })
      .strict(),
    z.object({ action: z.enum(['finish', 'material', 'verify', 'decline', 'status']) }).strict(),
    z.object({ action: z.literal('reject'), reason: z.string().trim().min(1).max(500) }).strict(),
  ]);
  router.post(
    '/:orderId/delivery/identity',
    action((service, session, request) =>
      service.identity(
        session,
        hash.parse(request.params.orderId),
        identityInput.parse(request.body),
        true,
      ),
    ),
  );
  router.post(
    '/:orderId/identity',
    action((service, session, request) =>
      service.identity(
        session,
        z
          .string()
          .regex(/^0x[0-9a-fA-F]{64}$/)
          .parse(request.params.orderId),
        identityInput.parse(request.body),
      ),
    ),
  );
  return router;
}
