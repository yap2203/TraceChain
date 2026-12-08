import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { id } from 'ethers';
import { CompanyRole } from '@tracechain/shared';
import { OrdersService } from './orders.service.js';
import type { OrdersGateway } from './orders.gateway.js';

const actor = '0x1000000000000000000000000000000000000001';
const supplier = '0x2000000000000000000000000000000000000002';
const otherBuyer = '0x3000000000000000000000000000000000000003';
const distributor = '0x4000000000000000000000000000000000000004';
const itemId = id('item-1');
const batchId = id('batch-1');
const ownLocation = id('loc-own');
const foreignLocation = id('loc-foreign');
const positionId = id('pos-1');
const warehouseLoc = id('wh-1');

const locationPayload = (location: string) =>
  JSON.stringify({
    label: 'Plant 1',
    tracechainBinding: {
      version: 1,
      chainId: 11155111,
      contractAddress: '0x0000000000000000000000000000000000000099',
      recordId: location,
      owner:
        location === ownLocation ? actor : location === warehouseLoc ? distributor : otherBuyer,
    },
  });
const locationHash = (location: string) =>
  '0x' + createHash('sha256').update(locationPayload(location)).digest('hex');

describe('Scoped browse mode (OrdersService.state with scope="browse")', () => {
  it('loads catalogue, custody stock and own locations while skipping orders, shipments and directory.list()', async () => {
    const eventsMock = vi.fn(async (contract: string, event: string) => {
      if (contract === 'orders' && event === 'ItemListed') {
        return [{ itemId, batchId, seller: supplier }];
      }
      if (contract === 'orders' && event === 'LocationRegistered') {
        return [
          {
            location: ownLocation,
            company: actor,
            detailsCid: 'cid-own',
            detailsHash: locationHash(ownLocation),
          },
          {
            location: foreignLocation,
            company: otherBuyer,
            detailsCid: 'cid-foreign',
            detailsHash: locationHash(foreignLocation),
          },
        ];
      }
      if (contract === 'delivery' && event === 'WarehouseRegistered') {
        return [{ location: warehouseLoc }];
      }
      if (contract === 'delivery' && event === 'CustodyPositionCreated') {
        return [{ positionId }];
      }
      return [];
    });
    const readMock = vi.fn(async (contract: string, method: string, args: unknown[] = []) => {
      if (contract === 'orders' && method === 'locationDetailsHash')
        return locationHash(String(args[0]));
      if (contract === 'orders' && method === 'locationDetailsCid') return `cid:${args[0]}`;
      if (contract === 'orders' && method === 'ingredientDeliveryPolicy') return 1;
      if (contract === 'delivery' && method === 'custodyPolicy') return 1;
      if (contract === 'delivery' && method === 'reviewPolicy') return 1;
      if (contract === 'delivery' && method === 'fulfilmentPolicy') return 2;
      if (contract === 'custody' && method === 'productDeliveryPolicy') return 1;
      if (contract === 'delivery' && method === 'warehouses')
        return { distributor, name: 'Main Warehouse' };
      if (contract === 'delivery' && method === 'getPosition')
        return {
          position: {
            supplier,
            distributor,
            batchId,
            location: warehouseLoc,
            unit: id('kg').slice(0, 66),
          },
          reserved: 0n,
          available: 25n,
        };
      if (contract === 'ingredients' && method === 'isValidTraceabilitySource') return true;
      if (contract === 'stakeholders' && method === 'isAuthorized') return true;
      if (contract === 'orders' && method === 'getItem')
        return {
          seller: supplier,
          kind: 1,
          unit: '0x6b67000000000000000000000000000000000000000000000000000000000000',
          metadataHash: id('meta'),
          name: 'Cocoa',
          active: true,
        };
      if (contract === 'ingredients' && method === 'getBatch')
        return {
          supplier,
          metadataHash: id('meta'),
          encryptedCid: 'cid',
          credentialId: id('cred'),
          totalQuantity: 100n,
          availableQuantity: 50n,
          unit: '0x6b67000000000000000000000000000000000000000000000000000000000000',
          producedAt: 1700000000n,
          expiresAt: 1900000000n,
          status: 1,
        };
      if (contract === 'delivery' && method === 'getListing') return { active: true };
      if (contract === 'stakeholders' && method === 'getCompanyBranding')
        return { contentHash: '0x' + '0'.repeat(64) };
      return {};
    });
    const gateway: OrdersGateway = {
      chainId: 11155111,
      address: '0x0000000000000000000000000000000000000099',
      display: async (build) => build(),
      read: readMock,
      events: eventsMock,
      prepare: vi.fn(),
      encode: vi.fn(),
    };
    const directory = {
      list: vi.fn(async () => []),
      resolveMany: vi.fn(async (wallets: string[]) =>
        wallets.map((w) => ({
          walletAddress: w,
          companyName: `Name-${w.slice(0, 6)}`,
          role: 'SUPPLIER',
        })),
      ),
    };
    const service = new OrdersService(
      {
        getSession: vi.fn(async (s?: string) => ({
          authenticated: true,
          authorizationReady: true,
          address: s === 'other' ? otherBuyer : actor,
          role: CompanyRole.MANUFACTURER,
        })),
      } as any,
      gateway,
      {
        retrieveAndDecrypt: vi.fn(async (cid: string) =>
          locationPayload(
            cid.startsWith('cid:')
              ? cid.slice(4)
              : cid === 'cid-own'
                ? ownLocation
                : foreignLocation,
          ),
        ),
        decrypt: vi.fn(),
        encryptAndStore: vi.fn(),
      } as any,
      { findPrivate: vi.fn(async () => undefined) } as any,
      undefined,
      undefined,
      directory as any,
    );

    const cold = await service.state('a', 'browse');
    expect(cold.orders).toEqual([]);
    expect(cold.shipments).toEqual([]);
    expect(cold.locations.map((l: any) => l.location)).toEqual([ownLocation]);
    expect(cold.locations[0].label).toBe('Plant 1');
    expect(cold.catalogue).toHaveLength(1);
    expect(cold.catalogue[0].custodyPositions).toHaveLength(1);
    expect(directory.list).not.toHaveBeenCalled();
    expect(eventsMock).not.toHaveBeenCalledWith('orders', 'OrderRequested');
    expect(eventsMock).not.toHaveBeenCalledWith('orders', 'ShipmentDispatched');
    expect(eventsMock).not.toHaveBeenCalledWith('delivery', 'RoadShipmentDispatched');

    const callsAfterCold = readMock.mock.calls.length;
    const warm = await service.state('a', 'browse');
    expect(warm.catalogue).toHaveLength(1);
    expect(readMock).toHaveBeenCalledTimes(callsAfterCold);

    // Different wallet is isolated and gets its own locations.
    const otherRes = await service.state('other', 'browse');
    expect(otherRes.locations.map((l: any) => l.location)).toEqual([foreignLocation]);
  });
});
