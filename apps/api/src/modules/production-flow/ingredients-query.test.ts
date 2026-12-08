import { describe, expect, it } from 'vitest';
import { productionIngredientsQuerySchema } from './production-flow.schema.js';

describe('production ingredients query', () => {
  it('accepts the refresh=sync the web client adds after its own write', () => {
    expect(
      productionIngredientsQuerySchema.parse({ purpose: 'production', refresh: 'sync' }),
    ).toEqual({ purpose: 'production', refresh: 'sync' });
  });

  it('still rejects unknown keys', () => {
    expect(() => productionIngredientsQuerySchema.parse({ other: '1' })).toThrow();
  });
});
