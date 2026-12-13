import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ details: vi.fn() }));
vi.mock('../../../production-flow/production-flow.api', () => ({
  getEvidenceDetails: mocks.details,
}));

import { readChangedEvidence, withChangedEvidence } from './changed-evidence';

const row = (requestId: string, status: number) => ({
  accepted: false,
  dueAt: 1,
  ingredientBatchId: 'batch',
  presentationExpiresAt: 0,
  requestId,
  requester: 'requester',
  status,
  supplier: 'supplier',
  updatedAt: 0,
});

afterEach(() => vi.useRealTimers());

describe('changed evidence request', () => {
  it('retries past a stale read and keeps an older list answer from moving the row back', async () => {
    vi.useFakeTimers();
    mocks.details
      .mockResolvedValueOnce({ status: 2 })
      .mockResolvedValue({ status: 3, dueAt: 1, presentationExpiresAt: 5 });
    const read = readChangedEvidence(row('a', 2));
    await vi.advanceTimersByTimeAsync(2000);
    expect(await read).toBe(true);
    expect(withChangedEvidence([row('a', 2)])[0]!.status).toBe(3);
    // A list that is further along wins over what was remembered.
    expect(withChangedEvidence([row('a', 6)])[0]!.status).toBe(6);
  });

  it('adds a new request that an older list does not contain yet', async () => {
    mocks.details.mockResolvedValue({ status: 1, dueAt: 9, presentationExpiresAt: 0 });
    expect(await readChangedEvidence(row('b', 0))).toBe(true);
    expect(withChangedEvidence([], true).find((entry) => entry.requestId === 'b')?.status).toBe(1);
    // Other lists of the same wallet (e.g. received requests) do not get it.
    expect(withChangedEvidence([])).toEqual([]);
  });

  it('reports a read failure as not yet visible instead of a failed transaction', async () => {
    mocks.details.mockRejectedValue(Object.assign(new Error('denied'), { status: 403 }));
    expect(await readChangedEvidence(row('c', 1))).toBe(false);
  });
});
