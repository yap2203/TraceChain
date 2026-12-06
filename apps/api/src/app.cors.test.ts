import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from './app.js';
import { env } from './config/env.js';
import { InMemoryNonceRepository, InMemorySessionRepository } from './modules/auth/auth.repository.js';
import { AuthService } from './modules/auth/auth.service.js';

describe('API CORS Server-Timing exposure', () => {
  it('exposes Server-Timing to the configured frontend origin', async () => {
    const authService = new AuthService({
      clock: () => new Date('2026-12-06T12:00:00.000Z'),
      configuration: {
        chainId: 11155111,
        domain: 'localhost:5173',
        nonceTtlMs: 300_000,
        sessionTtlMs: 8 * 60 * 60 * 1_000,
        uri: env.FRONTEND_URL,
      },
      nonceRepository: new InMemoryNonceRepository(),
      sessionRepository: new InMemorySessionRepository(),
    });

    const app = createApp({ authService });
    const response = await request(app)
      .get('/api/health')
      .set('Origin', env.FRONTEND_URL);

    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe(env.FRONTEND_URL);
    expect(response.headers['access-control-expose-headers']).toContain('Server-Timing');
  });
});
