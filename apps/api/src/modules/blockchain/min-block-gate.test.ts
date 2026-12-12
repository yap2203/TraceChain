import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { minBlockGate, type MinBlockSource } from './min-block-gate.js';

function fixture(indexed: number | undefined, sync = vi.fn(async () => undefined)) {
  const handler = vi.fn((_request: express.Request, response: express.Response) => {
    response.json({ ok: true });
  });
  const source: MinBlockSource = { indexedBlock: () => indexed, sync };
  const resolve = vi.fn(() => source);
  const app = express();
  app.use(minBlockGate(resolve));
  app.get('/read', handler);
  app.post('/read', handler);
  return { app, handler, sync, resolve };
}

describe('minBlockGate', () => {
  it('answers 409 INDEX_UPDATING at once, kicks one sync and never reaches the handler when behind', async () => {
    const f = fixture(100);
    const response = await request(f.app)
      .get('/read')
      .set('Cookie', 's=1')
      .set('X-Min-Block', '105');
    expect(response.status).toBe(409);
    expect(response.headers['retry-after']).toBe('3');
    expect(response.body).toEqual({
      code: 'INDEX_UPDATING',
      message: 'Confirmed records are still updating.',
      indexedBlock: 100,
      minimumBlock: 105,
    });
    expect(f.handler).not.toHaveBeenCalled();
    expect(f.sync).toHaveBeenCalledTimes(1);
  });

  it('kicks one sync per behind request, not a loop', async () => {
    const f = fixture(100);
    await request(f.app).get('/read').set('Cookie', 's=1').set('X-Min-Block', '105');
    await request(f.app).get('/read').set('Cookie', 's=1').set('X-Min-Block', '105');
    expect(f.sync).toHaveBeenCalledTimes(2);
  });

  it('passes through when the index reached the block', async () => {
    const f = fixture(105);
    const response = await request(f.app)
      .get('/read')
      .set('Cookie', 's=1')
      .set('X-Min-Block', '105');
    expect(response.status).toBe(200);
    expect(response.headers['x-index-block']).toBe('105');
    expect(f.handler).toHaveBeenCalledTimes(1);
    expect(f.sync).not.toHaveBeenCalled();
  });

  it('is unchanged without the header and never resolves the source', async () => {
    const f = fixture(1);
    expect((await request(f.app).get('/read')).status).toBe(200);
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('ignores the header on non-GET requests', async () => {
    const f = fixture(1);
    expect(
      (await request(f.app).post('/read').set('Cookie', 's=1').set('X-Min-Block', '9')).status,
    ).toBe(200);
  });

  it.each(['', 'abc', '-1', '1.5', '1e3', '0x10', '5, 6', '9007199254740993'])(
    'rejects an invalid header %j with 400',
    async (value) => {
      const f = fixture(1);
      const response = await request(f.app)
        .get('/read')
        .set('Cookie', 's=1')
        .set('X-Min-Block', value);
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_REQUEST');
      expect(f.handler).not.toHaveBeenCalled();
    },
  );

  it('leaves signed-out requests to the route (no cookie, so no 409 and no sync)', async () => {
    const f = fixture(100);
    const response = await request(f.app).get('/read').set('X-Min-Block', '105');
    expect(response.status).toBe(200);
    expect(f.sync).not.toHaveBeenCalled();
  });

  it('serves normally on a cold index (no watermark yet) while still kicking a sync', async () => {
    const f = fixture(undefined);
    const response = await request(f.app)
      .get('/read')
      .set('Cookie', 's=1')
      .set('X-Min-Block', '105');
    expect(response.headers['x-index-block']).toBeUndefined(); // no proof, so the client keeps the block pending
    expect(response.status).toBe(200);
    expect(f.sync).toHaveBeenCalledTimes(1);
  });

  it('still answers 409 when the sync kick fails', async () => {
    const f = fixture(
      100,
      vi.fn(async () => {
        throw new Error('rpc down');
      }),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(
      (await request(f.app).get('/read').set('Cookie', 's=1').set('X-Min-Block', '105')).status,
    ).toBe(409);
  });

  describe('with a hold', () => {
    const held = (indexed: () => number | undefined, holdMs: number) => {
      const handler = vi.fn((_request: express.Request, response: express.Response) => {
        response.json({ ok: true });
      });
      const sync = vi.fn(async () => undefined);
      const app = express();
      app.use(minBlockGate(() => ({ indexedBlock: indexed, sync }), { holdMs }));
      app.get('/read', handler);
      return { app, handler };
    };
    const read = (app: express.Express) =>
      request(app).get('/read').set('Cookie', 's=1').set('X-Min-Block', '105');

    it('serves the read, with proof, when the index catches up inside the hold', async () => {
      const started = Date.now();
      const f = held(() => (Date.now() - started > 400 ? 105 : 100), 3_000);
      const response = await read(f.app);
      expect(response.status).toBe(200);
      expect(response.headers['x-index-block']).toBe('105');
      expect(Date.now() - started).toBeGreaterThanOrEqual(350);
      expect(Date.now() - started).toBeLessThan(2_500);
    });

    it('asks the index to catch up again while it holds, so the index can advance inside the hold', async () => {
      // The index only moves when a sync runs: the gate's own kick, then one more while holding.
      let syncs = 0;
      const sync = vi.fn(async () => {
        syncs += 1;
      });
      const app = express();
      app.use(minBlockGate(() => ({ indexedBlock: () => (syncs >= 2 ? 105 : 100), sync }), { holdMs: 4_000 }));
      app.get('/read', (_request, response) => response.json({ ok: true }));
      const response = await read(app);
      expect(response.status).toBe(200);
      expect(response.headers['x-index-block']).toBe('105');
      expect(response.headers['server-timing']).toMatch(/index-hold;dur=\d+/);
      expect(sync.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('answers 409 after the hold when the index never catches up, asking for a quick retry', async () => {
      const started = Date.now();
      const f = held(() => 100, 600);
      const response = await read(f.app);
      expect(response.status).toBe(409);
      expect(response.headers['retry-after']).toBe('1');
      expect(Date.now() - started).toBeGreaterThanOrEqual(550);
      expect(f.handler).not.toHaveBeenCalled();
    });
  });
});
