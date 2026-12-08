import './load-env.js';
import { z } from 'zod';

const isLocalOrigin = (value: string) => {
  const url = new URL(value);
  return (
    url.protocol !== 'https:' ||
    /^(localhost|.*\.localhost|127\..*|0\.0\.0\.0|\[::1\])$/i.test(url.hostname)
  );
};

const environmentSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    FRONTEND_URL: z
      .string()
      .url()
      .transform((value) => value.replace(/\/$/, ''))
      .default('http://localhost:5173'),
    VITE_PUBLIC_APP_URL: z
      .string()
      .url()
      .transform((value) => value.replace(/\/$/, ''))
      .default('http://localhost:5173'),
    SIWE_DOMAIN: z.string().min(1).default('localhost:5173'),
    SIWE_URI: z
      .string()
      .url()
      .transform((value) => value.replace(/\/$/, ''))
      .default('http://localhost:5173'),
    CHAIN_ID: z.coerce.number().int().positive().default(11155111),
    AUTH_COOKIE_NAME: z.string().min(1).default('tracechain_session'),
    AUTH_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(28_800),
  })
  // Development may use localhost; a real deployment needs the public HTTPS origin so phone QR links open.
  .superRefine((value, context) => {
    if (value.NODE_ENV !== 'production') return;
    for (const key of ['FRONTEND_URL', 'VITE_PUBLIC_APP_URL', 'SIWE_URI'] as const)
      if (isLocalOrigin(value[key]))
        context.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} must be the public HTTPS frontend origin when NODE_ENV is production.`,
        });
  });

export const env = environmentSchema.parse(process.env);
