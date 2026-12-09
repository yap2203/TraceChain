import { withDisplayReadScope } from '../blockchain/display-read-cache.js';
import type { NextFunction, Request, Response } from 'express';

import { AuthError } from '../auth/auth.service.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from '../storage/json-cache.js';
import { ReceiptWorkflowPersistenceError } from './custody-transfer.repository.js';
import { CustodyTransferApiError, CustodyTransferService } from './custody-transfer.service.js';

export class CustodyTransferController {
  constructor(
    private readonly service: CustodyTransferService,
    private readonly sessionCookieName: string,
  ) {}

  resolveQr = async (request: Request, response: Response, next: NextFunction) => {
    await this.respond(request, response, next, () =>
      this.service.resolveQr(this.session(request), request.body),
    );
  };

  getTransfer = async (request: Request, response: Response, next: NextFunction) => {
    await this.respond(request, response, next, () =>
      this.service.getTransfer(this.session(request), request.params),
    );
  };

  prepareReceiptConfirmation = async (request: Request, response: Response, next: NextFunction) => {
    await this.respond(request, response, next, () =>
      this.service.prepareReceiptConfirmation(this.session(request), request.body),
    );
  };

  prepareRejection = async (request: Request, response: Response, next: NextFunction) => {
    await this.respond(request, response, next, () =>
      this.service.prepareRejection(this.session(request), request.body),
    );
  };

  listDiscrepancies = async (request: Request, response: Response, next: NextFunction) => {
    await this.respond(request, response, next, () =>
      request.query.refresh === '1' || request.query.refresh === 'sync'
        ? withDisplayReadScope(
            () => this.service.listDiscrepancies(this.session(request)),
            request.query.refresh === 'sync' ? 'sync' : true,
          )
        : this.service.listDiscrepancies(this.session(request)),
    );
  };

  prepareDiscrepancyResolution = async (
    request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    await this.respond(request, response, next, () =>
      this.service.prepareDiscrepancyResolution(this.session(request), request.body),
    );
  };

  prepareAttachCredential = async (request: Request, response: Response, next: NextFunction) => {
    await this.respond(request, response, next, () =>
      this.service.prepareAttachCredential(this.session(request), request.body),
    );
  };

  getPrivateEvidence = async (request: Request, response: Response, next: NextFunction) => {
    await this.respond(request, response, next, () =>
      this.service.getPrivateEvidence(this.session(request), request.params),
    );
  };

  private session(request: Request) {
    return request.cookies?.[this.sessionCookieName] as string | undefined;
  }

  private async respond(
    _request: Request,
    response: Response,
    next: NextFunction,
    operation: () => Promise<unknown>,
  ) {
    try {
      response.json(await operation());
    } catch (error) {
      if (
        error instanceof ReceiptWorkflowPersistenceError ||
        error instanceof JsonCacheCorruptionError ||
        error instanceof JsonCacheStorageError
      ) {
        response.status(503).json({
          error: { code: error.code, message: error.message },
        });
        return;
      }
      if (error instanceof AuthError || error instanceof CustodyTransferApiError) {
        response.status(error.status).json({
          error: { code: error.code, message: error.message },
        });
        return;
      }

      next(error);
    }
  }
}
