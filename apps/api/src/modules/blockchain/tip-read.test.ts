import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { cachedDisplayRead, withDisplayReadScope } from './display-read-cache.js';
import { minBlockGate } from './min-block-gate.js';
import { currentConfirmedReadBlock, pinsConfirmedReads, timeOrderRead } from './read-timing.js';
import { isTipReadRequest } from './tip-read-routes.js';
import { DisplaySnapshots } from '../orders/display-snapshots.js';

function app(indexed: number) {
  const seen: Array<{ pinned: boolean; block?: number }> = [];
  const server = express();
  server.use(
    minBlockGate(() => ({ indexedBlock: () => indexed, sync: async () => undefined }), {
      tip: (req) => req.path === '/record',
    }),
  );
  const handler = async (_req: express.Request, res: express.Response) => {
    await timeOrderRead(async () => {
      seen.push({ pinned: pinsConfirmedReads(), block: currentConfirmedReadBlock() });
    });
    res.json({ ok: true });
  };
  server.get('/record', handler);
  server.get('/list', handler);
  return { server, seen };
}
const get = (server: express.Express, path: string, block: number) =>
  request(server).get(path).set('Cookie', 's=1').set('X-Min-Block', String(block));

describe('tip reads', () => {
  it('serves a per-record read at the receipt block, labelled tip, while the index is behind', async () => {
    const { server, seen } = app(100);
    const response = await get(server, '/record', 105);
    expect(response.status).toBe(200);
    expect(response.headers['x-read-source']).toBe('tip');
    expect(response.headers['x-read-block']).toBe('105');
    expect(response.headers['x-index-block']).toBeUndefined(); // never proof that the index caught up
    expect(seen).toEqual([{ pinned: true, block: 105 }]);
  });

  it('keeps lists waiting (409) because only the index can add a new member', async () => {
    const { server, seen } = app(100);
    expect((await get(server, '/list', 105)).status).toBe(409);
    expect(seen).toEqual([]);
  });

  it('refuses a tip read for a block implausibly far ahead of the index', async () => {
    const { server } = app(100);
    expect((await get(server, '/record', 100 + 65)).status).toBe(409);
  });

  it('serves the normal confirmed read, with proof, once the index reached the block', async () => {
    const { server, seen } = app(105);
    const response = await get(server, '/record', 105);
    expect(response.headers['x-read-source']).toBeUndefined();
    expect(response.headers['x-index-block']).toBe('105');
    expect(seen[0]?.block).toBeUndefined();
  });

  it('never reads or fills a display cache, the read-model snapshot or the contract-read cache', async () => {
    const { server } = app(100);
    let loads = 0;
    server.get('/cache', async (_req, res) => {
      const value = await withDisplayReadScope(() => cachedDisplayRead('k', async () => ++loads));
      res.json({ value });
    });
    const snapshots = new DisplaySnapshots<number>();
    let snapshotLoads = 0;
    server.get('/snap', async (_req, res) => {
      const { value } = await snapshots.get('k', async () => ++snapshotLoads);
      res.json({ value });
    });
    // Neither path is a tip route in this fixture, so call the helpers inside a tip scope directly.
    const { runTipRead } = await import('./read-timing.js');
    await runTipRead(105, async () => {
      expect(await withDisplayReadScope(() => cachedDisplayRead('k', async () => ++loads))).toBe(1);
      expect(await withDisplayReadScope(() => cachedDisplayRead('k', async () => ++loads))).toBe(2);
      expect((await snapshots.get('k', async () => ++snapshotLoads)).value).toBe(1);
      expect((await snapshots.get('k', async () => ++snapshotLoads)).value).toBe(2);
    });
    // Outside a tip read nothing the tip reads produced is served: the next normal read loads fresh.
    expect((await snapshots.get('k', async () => ++snapshotLoads)).value).toBe(3);
    expect(await withDisplayReadScope(() => cachedDisplayRead('k', async () => ++loads))).toBe(3);
    vi.restoreAllMocks();
  });
});

describe('isTipReadRequest', () => {
  const get = (originalUrl: string) => isTipReadRequest({ method: 'GET', originalUrl });
  it('excludes lists however Express would still route them', () => {
    for (const path of [
      '/api/orders/credential-vp/Available-claims',
      '/api/orders/credential-vp/AVAILABLE-ingredient-claims/',
      '/API/Orders/Credential-VP/Available-Claims?resourceId=0x1',
      '/api/custody-transfers/Discrepancies',
      '/api/custody-transfers/discrepancies/',
      '/api/custody-transfers/%44iscrepancies',
      '/api/orders/credential-vp/%61vailable-claims',
      '/api/orders/credential-vp/available-claims/%2e%2e/0x1',
      '/api/orders/credential-vp/available-claims/../0x1',
      '/api/orders?scope=order-list&scope=order-detail',
      '/api/orders?scope=Order-Detail',
    ])
      expect(get(path), path).toBe(false);
    // The same routing serves a record under any casing.
    expect(get('/API/Orders/Credential-VP/0xAbC')).toBe(true);
  });

  it('allows single-record reads only', () => {
    expect(get('/api/orders/custody-offers/0xabc')).toBe(true);
    expect(get('/api/orders?scope=order-detail&orderId=1')).toBe(true);
    expect(get('/api/orders?scope=shipment-detail&shipmentId=1')).toBe(true);
    expect(get('/api/orders?scope=shipment-workspace')).toBe(false);
    expect(get(`/api/orders?${'&'.repeat(1000)}scope=order-detail`)).toBe(false);
    expect(get('/api/orders/confirmed/0x1')).toBe(true);
    expect(get('/api/custody-transfers/0x1')).toBe(true);
    expect(get('/api/production-flow/evidence-requests/0x1')).toBe(true);
    expect(get('/api/orders/custody-offers')).toBe(false);
    expect(get('/api/orders?scope=order-list')).toBe(false);
    expect(get('/api/orders/credential-vp/available-claims')).toBe(false);
    expect(get('/api/orders/credential-vp/0x1')).toBe(true);
    expect(get('/api/orders/supplier-inventory/0x1')).toBe(true);
    expect(get('/api/orders/product-batches/0x1')).toBe(true);
    expect(get('/api/orders/organisation')).toBe(true);
    expect(get('/api/orders/organisation/logo')).toBe(false);
    const product = `/api/orders/catalogue/products/0x${'Ab'.repeat(32)}`;
    expect(get(product)).toBe(true);
    expect(get(`/api/orders/Credential-Panel/custody-position/0x${'ab'.repeat(32)}`)).toBe(true);
    expect(get(`${product}/image`)).toBe(false);
    expect(get(`/api/orders/profile/locations/0x${'ab'.repeat(32)}`)).toBe(true);
    expect(get(`/api/blockchain/applications/0x${'ab'.repeat(32)}`)).toBe(false);
    const batch = `/api/ingredient-batches/0x${'aB'.repeat(32)}`;
    expect(get(batch)).toBe(true);
    expect(get(`${batch}/documents/1`)).toBe(false);
    expect(get('/api/ingredient-batches')).toBe(false);
    expect(get('/api/ingredient-batches/Workflows')).toBe(false);
    expect(get(`/api/blockchain/credentials/0x${'ab'.repeat(32)}`)).toBe(false);
    expect(get('/api/orders?scope=supplier-inventory')).toBe(false);
    expect(get('/api/custody-transfers/discrepancies')).toBe(false);
    expect(
      isTipReadRequest({ method: 'POST', originalUrl: '/api/orders/custody-offers/0x1' }),
    ).toBe(false);
  });
});
