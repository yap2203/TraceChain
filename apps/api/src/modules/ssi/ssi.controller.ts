import type { NextFunction, Request, Response } from 'express';
import { z, ZodError } from 'zod';

import { AuthError } from '../auth/auth.service.js';
import {
  companyRoleIssuanceRequestSchema,
  companyRoleVerificationRequestSchema,
} from './ssi.schema.js';
import { CompanyRoleSsiService, SsiApiError } from './ssi.service.js';

export class SsiController {
  constructor(
    private readonly service: CompanyRoleSsiService,
    private readonly sessionCookieName: string,
  ) {}

  getApplicationCredentialStatus = async (
    request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    try {
      const applicationId = z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/)
        .parse(request.params.applicationId);
      response.json(
        await this.service.applicationCredentialStatus(
          request.cookies?.[this.sessionCookieName],
          applicationId,
        ),
      );
    } catch (error) {
      if (error instanceof ZodError) {
        response
          .status(400)
          .json({ error: { code: 'INVALID_REQUEST', message: 'Invalid application ID.' } });
        return;
      }
      if (error instanceof AuthError || error instanceof SsiApiError) {
        response.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
      }
      next(error);
    }
  };

  verifyCompanyRole = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const input = companyRoleVerificationRequestSchema.parse(request.body);
      const sessionId = request.cookies?.[this.sessionCookieName] as string | undefined;
      response.json(await this.service.verifyCredential(sessionId, input.credential));
    } catch (error) {
      if (error instanceof ZodError) {
        response.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: error.issues[0]?.message ?? 'The credential request is invalid.',
          },
        });
        return;
      }

      if (error instanceof AuthError || error instanceof SsiApiError) {
        response.status(error.status).json({
          error: { code: error.code, message: error.message },
        });
        return;
      }

      next(error);
    }
  };

  getMyCompanyIdentity = async (request: Request, response: Response, next: NextFunction) => {
    await this.handleIdentityRequest(request, response, next, false);
  };

  verifyMyCompanyIdentity = async (request: Request, response: Response, next: NextFunction) => {
    await this.handleIdentityRequest(request, response, next, true);
  };

  prepareAdministratorCredential = async (
    request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    try {
      const sessionId = request.cookies?.[this.sessionCookieName] as string | undefined;
      response.json(await this.service.prepareAdministratorCredentialOnChain(sessionId));
    } catch (error) {
      if (error instanceof AuthError || error instanceof SsiApiError) {
        response.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
      }
      next(error);
    }
  };

  issueCompanyRole = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const input = companyRoleIssuanceRequestSchema.parse(request.body);
      const sessionId = request.cookies?.[this.sessionCookieName] as string | undefined;
      response.json(await this.service.issueCredentialForApplication(sessionId, input));
    } catch (error) {
      if (error instanceof ZodError) {
        response.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: error.issues[0]?.message ?? 'The credential issuance request is invalid.',
          },
        });
        return;
      }
      if (error instanceof AuthError || error instanceof SsiApiError) {
        response.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
      }
      next(error);
    }
  };

  private async handleIdentityRequest(
    request: Request,
    response: Response,
    next: NextFunction,
    verify: boolean,
  ) {
    try {
      const sessionId = request.cookies?.[this.sessionCookieName] as string | undefined;
      response.json(
        verify
          ? await this.service.verifyMyCompanyIdentity(sessionId)
          : await this.service.getMyCompanyIdentity(sessionId),
      );
    } catch (error) {
      if (error instanceof AuthError || error instanceof SsiApiError) {
        response.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
      }
      next(error);
    }
  }
}
