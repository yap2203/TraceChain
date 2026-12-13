import type { NextFunction, Request, Response } from 'express';
import { z, ZodError } from 'zod';

import { AuthError } from '../auth/auth.service.js';
import { ingredientBatchRequestSchema } from './ingredient-batch.schema.js';
import { JsonCacheCorruptionError, JsonCacheStorageError } from '../storage/json-cache.js';
import { IngredientBatchApiError, IngredientBatchService } from './ingredient-batch.service.js';

export class IngredientBatchController {
  constructor(
    private readonly service: IngredientBatchService,
    private readonly sessionCookieName: string,
  ) {}

  prepare = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const input = ingredientBatchRequestSchema.parse(request.body);
      response.json(await this.service.prepare(this.session(request), input));
    } catch (error) {
      this.handle(error, response, next);
    }
  };

  list = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const page = request.query.page !== undefined ? Number(request.query.page) : undefined;
      const pageSize =
        request.query.pageSize !== undefined ? Number(request.query.pageSize) : undefined;
      const refresh = request.query.refresh === '1' || request.query.refresh === 'true';
      response.json(
        await this.service.list(this.session(request), {
          ...(Number.isSafeInteger(page) && page! >= 1 ? { page } : {}),
          ...(Number.isSafeInteger(pageSize) && pageSize! >= 1 ? { pageSize } : {}),
          ...(refresh ? { refresh: true } : {}),
        }),
      );
    } catch (error) {
      this.handle(error, response, next);
    }
  };
  get = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const batchId = z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/, 'The batch ID is not valid. Open the batch from your list.')
        .parse(request.params.batchId)
        .toLowerCase();
      response.json(await this.service.get(this.session(request), batchId));
    } catch (error) {
      this.handle(error, response, next);
    }
  };
  uploadDocument = async (request: Request, response: Response, next: NextFunction) => {
    try {
      response.json(
        await this.service.uploadCertificationDocument(this.session(request), request.body),
      );
    } catch (error) {
      this.handle(error, response, next);
    }
  };
  drafts = async (request: Request, response: Response, next: NextFunction) => {
    try {
      response.json(await this.service.drafts(this.session(request)));
    } catch (error) {
      this.handle(error, response, next);
    }
  };
  document = async (request: Request, response: Response, next: NextFunction) => {
    try {
      response.json(
        await this.service.certificationDocument(
          this.session(request),
          String(request.params.batchId),
          String(request.params.documentId),
        ),
      );
    } catch (error) {
      this.handle(error, response, next);
    }
  };

  private session(request: Request) {
    return request.cookies?.[this.sessionCookieName] as string | undefined;
  }

  private handle(error: unknown, response: Response, next: NextFunction) {
    if (error instanceof ZodError) {
      response.status(400).json({
        error: { code: 'INVALID_REQUEST', message: error.issues[0]?.message ?? 'Invalid request.' },
      });
      return;
    }
    if (error instanceof JsonCacheCorruptionError || error instanceof JsonCacheStorageError) {
      response.status(503).json({
        error: {
          code: error.code,
          message:
            error instanceof JsonCacheCorruptionError
              ? 'The ingredient workflow cache is corrupted; its backup is preserved. Contact the administrator before retrying.'
              : 'Ingredient workflow storage is unavailable. Retry later or contact the administrator.',
        },
      });
      return;
    }
    if (error instanceof AuthError || error instanceof IngredientBatchApiError) {
      response.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    next(error);
  }
}
