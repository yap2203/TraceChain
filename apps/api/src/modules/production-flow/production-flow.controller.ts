import { withDisplayReadScope } from '../blockchain/display-read-cache.js';
import type { NextFunction, Request, Response } from 'express';
import { ZodError, z } from 'zod';

import { AuthError } from '../auth/auth.service.js';
import { OrderCredentialError } from '../order-credentials/order-credential.service.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from '../storage/json-cache.js';
import { ProductionFlowPersistenceError } from './production-flow.repository.js';
import {
  distributorTransferRequestSchema,
  companyIdentityPresentationSchema,
  companyProofRequestSchema,
  evidenceCloseSchema,
  evidencePresentationSchema,
  evidenceRequestSchema,
  productRequestSchema,
  productionIngredientsQuerySchema,
  requestIdSchema,
  transferRequestSchema,
} from './production-flow.schema.js';
import { ProductionFlowApiError, ProductionFlowService } from './production-flow.service.js';

export class ProductionFlowController {
  prepareCompanyWalletBinding = this.action((request) =>
    this.service.prepareCompanyWalletBinding(this.session(request)),
  );
  certificationDocument = this.action((request) =>
    this.service.certificationDocument(
      this.session(request),
      String(request.params.requestId),
      String(request.params.documentId),
    ),
  );
  constructor(
    private readonly service: ProductionFlowService,
    private readonly sessionCookieName: string,
  ) {}

  listIngredients = this.action((request) => {
    const query = productionIngredientsQuerySchema.parse(request.query);
    return this.service.listIngredients(this.session(request), query.location, query.purpose);
  });
  listEvidence = this.action((request) => {
    const pageRaw = request.query.page ? Number(request.query.page) : undefined;
    const pageSizeRaw = request.query.pageSize ? Number(request.query.pageSize) : undefined;
    const hasPagination =
      (pageRaw !== undefined && Number.isFinite(pageRaw)) ||
      (pageSizeRaw !== undefined && Number.isFinite(pageSizeRaw));
    return this.service.listEvidence(
      this.session(request),
      hasPagination
        ? {
            ...(pageRaw !== undefined && Number.isFinite(pageRaw) ? { page: pageRaw } : {}),
            ...(pageSizeRaw !== undefined && Number.isFinite(pageSizeRaw)
              ? { pageSize: pageSizeRaw }
              : {}),
          }
        : undefined,
    );
  });
  listRetailerEvidenceOptions = this.action((request) =>
    this.service.listRetailerEvidenceOptions(this.session(request)),
  );
  getEvidenceDetails = this.action((request) =>
    this.service.getEvidenceDetails(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  reviewEvidence = this.action((request) =>
    this.service.reviewEvidence(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  listDistributors = this.action((request) => this.service.listDistributors(this.session(request)));
  listDistributorInventory = this.action((request) =>
    this.service.listDistributorInventory(this.session(request)),
  );
  listRetailers = this.action((request) => this.service.listRetailers(this.session(request)));
  prepareEvidenceRequest = this.action((request) =>
    this.service.prepareEvidenceRequest(
      this.session(request),
      evidenceRequestSchema.parse({
        ...request.body,
        policy: request.body?.policy ?? { policyVersion: 2, template: 'custom' },
      }),
    ),
  );
  prepareEvidenceResponse = this.action((request) =>
    this.service.prepareEvidenceResponse(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
      evidencePresentationSchema.parse(request.body),
    ),
  );
  requestCompanyIdentityProof = this.action((request) =>
    this.service.requestCompanyIdentityProof(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
      companyProofRequestSchema.parse(request.body ?? {}),
    ),
  );
  getCompanyIdentityProofMaterial = this.action((request) =>
    this.service.getCompanyIdentityProofMaterial(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  presentCompanyIdentityProof = this.action((request) =>
    this.service.presentCompanyIdentityProof(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
      companyIdentityPresentationSchema.parse(request.body).presentation,
    ),
  );
  verifyCompanyIdentityProof = this.action((request) =>
    this.service.verifyCompanyIdentityProof(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  declineCompanyIdentityProof = this.action((request) =>
    this.service.declineCompanyIdentityProof(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  rejectCompanyIdentityProof = this.action((request) =>
    this.service.rejectCompanyIdentityProof(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
      z
        .object({ reason: z.string().trim().min(1).max(500) })
        .strict()
        .parse(request.body).reason,
    ),
  );
  getCompanyIdentityProofStatus = this.action((request) =>
    this.service.getCompanyIdentityProofStatus(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  prepareEvidenceAcceptance = this.action((request) =>
    this.service.prepareEvidenceAcceptance(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  verifyEvidence = this.action((request) =>
    this.service.verifyEvidence(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
    ),
  );
  prepareEvidenceClose = this.action((request) =>
    this.service.prepareEvidenceClose(
      this.session(request),
      requestIdSchema.parse(request.params).requestId,
      evidenceCloseSchema.parse(request.body),
    ),
  );
  prepareProduct = this.action((request) =>
    this.service.prepareProduct(this.session(request), productRequestSchema.parse(request.body)),
  );

  private session(request: Request) {
    return request.cookies?.[this.sessionCookieName] as string | undefined;
  }

  private action(operation: (request: Request) => Promise<unknown>) {
    return async (request: Request, response: Response, next: NextFunction) => {
      try {
        // `?refresh=1` (live) or `sync` (event index caught up, unchanged records cached) follows the
        // client's own write; without it the display cache serves.
        const refresh = request.query.refresh;
        response.json(
          request.method === 'GET' && (refresh === '1' || refresh === 'sync')
            ? await withDisplayReadScope(
                () => operation(request),
                refresh === 'sync' ? 'sync' : true,
              )
            : await operation(request),
        );
      } catch (error) {
        if (error instanceof ZodError) {
          response.status(400).json({
            error: {
              code: 'INVALID_REQUEST',
              message: error.issues[0]?.message ?? 'Invalid request.',
            },
          });
          return;
        }
        if (
          error instanceof ProductionFlowPersistenceError ||
          error instanceof JsonCacheCorruptionError ||
          error instanceof JsonCacheStorageError
        ) {
          response.status(503).json({
            error: { code: error.code, message: error.message },
          });
          return;
        }
        if (
          error instanceof AuthError ||
          error instanceof ProductionFlowApiError ||
          error instanceof OrderCredentialError
        ) {
          response.status(error.status).json({
            error: { code: error.code, message: error.message },
          });
          return;
        }
        next(error);
      }
    };
  }
}
