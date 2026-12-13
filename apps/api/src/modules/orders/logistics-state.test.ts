import { describe, expect, it, vi } from 'vitest';
import { encodeBytes32String, id, ZeroHash } from 'ethers';
import { readLogistics } from './logistics-state.js';
import type { OrdersGateway } from './orders.gateway.js';
const supplier = '0x1000000000000000000000000000000000000001',
  distributor = '0x2000000000000000000000000000000000000002',
  manufacturer = '0x3000000000000000000000000000000000000003';
const batchId = id('ingredient'),
  location = id('warehouse'),
  positionId = id('position');
function gateway() {
  return {
    chainId: 31337,
    address: supplier,
    prepare: vi.fn(),
    events: vi.fn(
      async (_contract: string, event: string) =>
        ({
          WarehouseRegistered: [{ location }],
          CustodyPositionCreated: [{ positionId }],
          RoadShipmentDispatched: [
            { shipmentId: id('first-leg') },
            { shipmentId: id('second-leg') },
          ],
          TransferCreated: [],
          ProductCreated: [],
        })[event] ?? [],
    ),
    read: vi.fn(async (_contract: string, method: string, args: unknown[] = []) => {
      if (method === 'warehouses') return { distributor, name: 'Actual warehouse' };
      if (method === 'getPosition')
        return {
          position: {
            batchId,
            supplier,
            distributor,
            location,
            unit: encodeBytes32String('litre'),
            quantity: '70',
          },
          reserved: '30',
          available: '40',
        };
      if (method === 'isAuthorized' || method === 'isValidTraceabilitySource') return true;
      if (method === 'getRoadShipment')
        return {
          batchId,
          positionId,
          shipmentId: args[0],
          sender: args[0] === id('first-leg') ? supplier : distributor,
          recipient: args[0] === id('first-leg') ? distributor : manufacturer,
          quantity: '100',
          received: args[0] === id('first-leg') ? '70' : '0',
          unit: encodeBytes32String('litre'),
          status: '2',
          vehicle: 'VAB 1234',
        };
      throw new Error(`Unexpected ${method}`);
    }),
  } satisfies OrdersGateway;
}
describe('on-chain warehouse views', () => {
  it('keeps Supplier custody quantities in the inventory scope without shipment/product reads', async () => {
    const f = gateway();
    const result = await readLogistics(f, supplier, false, false, false, true);
    expect(result.positions).toEqual([
      expect.objectContaining({
        quantity: '70',
        reserved: '30',
        available: '40',
        warehouseName: 'Actual warehouse',
      }),
    ]);
    expect(f.events.mock.calls.map(([, event]) => event)).toEqual([
      'WarehouseRegistered',
      'CustodyPositionCreated',
    ]);
    expect(
      f.read.mock.calls.some(([, method]) =>
        ['getRoadShipment', 'getProduct', 'getTransfer'].includes(method),
      ),
    ).toBe(false);
  });
  it('excludes another Supplier custody position from the inventory scope', async () => {
    const f = gateway();
    const result = await readLogistics(f, manufacturer, false, false, false, true);
    expect(result.positions).toEqual([]);
  });
  it.each([
    { initialized: false, expectedAvailable: '123' },
    { initialized: true, expectedAvailable: '0' },
  ])(
    'reports $expectedAvailable available for a zeroed Manufacturer inventory when initialized=$initialized',
    async ({ initialized, expectedAvailable }) => {
      const f = gateway(),
        events = f.events.getMockImplementation()!,
        read = f.read.getMockImplementation()!;
      const product = id('fresh-product');
      f.events.mockImplementation(async (contract, event) => {
        if (event === 'ProductCreated') return [{ batchId: product, manufacturer }];
        if (event === 'InventoryInitialized')
          return initialized ? [{ productBatchId: product, manufacturer, quantity: '123' }] : [];
        return events(contract, event);
      });
      f.read.mockImplementation(async (contract, method, args) => {
        if (method === 'getProduct')
          return {
            manufacturer,
            producedAt: 1_800_000_000,
            totalQuantity: '123',
            unit: encodeBytes32String('units'),
          };
        if (method === 'getInventory')
          return { available: '0', reserved: '0', damaged: '0', rejected: '0' };
        if (method === 'locationTracked') return false;
        if (method === 'productionLocation') return location;
        return read(contract, method, args);
      });

      expect((await readLogistics(f, manufacturer)).productStock[0]).toMatchObject({
        available: expectedAvailable,
        initialized,
        productionLocation: location,
        quantity: expectedAvailable,
        tracked: false,
      });
    },
  );

  it('keeps reserved/in-transit products out of available physical warehouse quantity', async () => {
    const f = gateway(),
      events = f.events.getMockImplementation()!,
      read = f.read.getMockImplementation()!;
    const product = id('product');
    f.events.mockImplementation(async (contract, event) =>
      event === 'TransferCreated'
        ? [{ transferId: id('product-transfer'), productBatchId: product }]
        : events(contract, event),
    );
    f.read.mockImplementation(async (contract, method, args) => {
      if (method === 'getTransfer')
        return {
          productBatchId: product,
          sender: distributor,
          recipient: manufacturer,
          status: 1,
          quantity: '20',
          usable: '0',
        };
      if (method === 'getProduct')
        return { manufacturer: supplier, unit: encodeBytes32String('each'), totalQuantity: '100' };
      if (method === 'getInventory') return { available: '50', reserved: '20' };
      if (method === 'locationTracked') return true;
      if (method === 'locationStock') return '50';
      if (['dispatchLocation', 'receivingLocation', 'productionLocation'].includes(method))
        return location;
      if (method === 'vehicleRegistration') return 'VAB 1234';
      if (method === 'dispatchConfirmedBy') return distributor;
      if (method === 'reportedDispatchAt') return '1000';
      return read(contract, method, args);
    });
    expect((await readLogistics(f, distributor)).productStock[0]).toMatchObject({
      quantity: '50',
      available: '50',
      reserved: '20',
    });
    f.read.mockClear();
    const focused = await readLogistics(f, distributor, false, false, false, false, 'inventory');
    expect(focused.productStock[0]).toMatchObject({
      available: '50',
      quantity: '50',
      reserved: '20',
    });
    expect(
      f.read.mock.calls.some(([, method]) =>
        [
          'vehicleRegistration',
          'dispatchConfirmedBy',
          'reportedDispatchAt',
          'getRoadShipment',
        ].includes(method),
      ),
    ).toBe(false);
  });
  it('keeps original units and separates physical, reserved and orderable stock', async () => {
    const state = await readLogistics(gateway(), manufacturer);
    expect(state.positions[0]).toMatchObject({
      quantity: '70',
      reserved: '30',
      available: '40',
      unit: 'litre',
      warehouseName: 'Actual warehouse',
      supplier,
    });
  });
  it('reads one shipment with the same participant rules', async () => {
    const one = async (actor: string) =>
      (
        await readLogistics(
          gateway(),
          actor,
          false,
          false,
          false,
          false,
          'shipments',
          undefined,
          false,
          id('second-leg'),
        )
      ).shipments.map((entry) => entry.shipmentId);
    expect(await one(manufacturer)).toEqual([id('second-leg')]);
    expect(await one('0x4000000000000000000000000000000000000004')).toEqual([]);
  });
  it('restricts shipment details to participants, while exposing only public custody availability to buyers', async () => {
    expect(
      (await readLogistics(gateway(), manufacturer)).shipments.map((entry) => entry.shipmentId),
    ).toEqual([id('second-leg')]);
    expect((await readLogistics(gateway(), supplier)).shipments).toHaveLength(2);
    expect(
      (await readLogistics(gateway(), '0x4000000000000000000000000000000000000004')).shipments,
    ).toHaveLength(0);
  });
  it('disables ordering when the Distributor is no longer authorized', async () => {
    const f = gateway(),
      previous = f.read.getMockImplementation()!;
    f.read.mockImplementation((contract, method, args) =>
      method === 'isAuthorized' ? Promise.resolve(false) : previous(contract, method, args),
    );
    expect((await readLogistics(f, manufacturer)).positions[0].orderable).toBe(false);
  });

  it('deduplicates repeated source/distributor checks and disables ordering on invalid traceability source', async () => {
    const f = gateway();
    const events = f.events.getMockImplementation()!;
    const read = f.read.getMockImplementation()!;
    const pos2 = id('position-2');
    f.events.mockImplementation(async (contract, event) =>
      event === 'CustodyPositionCreated'
        ? [{ positionId }, { positionId: pos2 }]
        : events(contract, event),
    );
    f.read.mockImplementation(async (contract, method, args) => {
      if (method === 'isValidTraceabilitySource') return false;
      return read(contract, method, args);
    });
    const res = await readLogistics(f, manufacturer, false, false, false, false, 'browse');
    expect(res.positions).toHaveLength(2);
    expect(res.positions.every((p) => p.orderable === false)).toBe(true);
    expect(f.read.mock.calls.filter(([, m]) => m === 'isValidTraceabilitySource')).toHaveLength(1);
    expect(f.read.mock.calls.filter(([, m]) => m === 'isAuthorized')).toHaveLength(1);
  });

  it('deduplicates transferIds and locationStock keys across status 1/2/3/4 transfers and pre-filters non-warehouse recipients in browse view', async () => {
    const f = gateway();
    const events = f.events.getMockImplementation()!;
    const read = f.read.getMockImplementation()!;
    const distB = '0x4000000000000000000000000000000000000004';
    const nonWarehouse = '0x5000000000000000000000000000000000000005';
    const locB = id('warehouse-b');
    const prodA = id('product-a');
    const prodB = id('product-b');
    f.events.mockImplementation(async (contract, event) => {
      if (event === 'WarehouseRegistered') return [{ location }, { location: locB }];
      if (event === 'TransferCreated')
        return [
          { transferId: id('t-pending'), recipient: distributor },
          { transferId: id('t-recv-1'), recipient: distributor },
          { transferId: id('t-recv-1'), recipient: distributor }, // duplicate event
          { transferId: id('t-recv-2'), recipient: distributor }, // same batch+dist+loc
          { transferId: id('t-rejected'), recipient: distributor },
          { transferId: id('t-cancelled'), recipient: distributor },
          { transferId: id('t-other-loc'), recipient: distB },
          { transferId: id('t-retailer'), recipient: nonWarehouse }, // filtered before getTransfer
        ];
      return events(contract, event);
    });
    f.read.mockImplementation(async (contract, method, args) => {
      if (method === 'warehouses') {
        return args?.[0] === locB
          ? { distributor: distB, name: 'Warehouse B' }
          : { distributor, name: 'Warehouse A' };
      }
      if (method === 'getTransfer') {
        const tid = args?.[0];
        if (tid === id('t-pending'))
          return { productBatchId: prodA, sender: supplier, recipient: distributor, status: 1 };
        if (tid === id('t-rejected'))
          return { productBatchId: prodA, sender: supplier, recipient: distributor, status: 3 };
        if (tid === id('t-cancelled'))
          return { productBatchId: prodA, sender: supplier, recipient: distributor, status: 4 };
        if (tid === id('t-other-loc'))
          return { productBatchId: prodB, sender: supplier, recipient: distB, status: 2 };
        return { productBatchId: prodA, sender: supplier, recipient: distributor, status: 2 };
      }
      if (method === 'receivingLocation') return args?.[0] === id('t-other-loc') ? locB : location;
      if (method === 'locationStock') return args?.[0] === prodB ? '15' : '42';
      return read(contract, method, args);
    });

    const result = await readLogistics(f, manufacturer, false, false, false, false, 'browse');
    expect(result.productPositions).toEqual([
      {
        positionId: expect.stringMatching(/^0x[0-9a-fA-F]{64}$/),
        batchId: prodA,
        distributor,
        location,
        warehouseName: 'Warehouse A',
        available: '42',
      },
      {
        positionId: expect.stringMatching(/^0x[0-9a-fA-F]{64}$/),
        batchId: prodB,
        distributor: distB,
        location: locB,
        warehouseName: 'Warehouse B',
        available: '15',
      },
    ]);
    // t-retailer skipped before getTransfer; duplicate t-recv-1 deduplicated -> 6 getTransfer calls.
    expect(f.read.mock.calls.filter(([, m]) => m === 'getTransfer')).toHaveLength(6);
    // Only status===2 transfers (t-recv-1, t-recv-2, t-other-loc) call receivingLocation.
    expect(f.read.mock.calls.filter(([, m]) => m === 'receivingLocation')).toHaveLength(3);
    // t-recv-1 and t-recv-2 share (prodA, distributor, location) -> 2 locationStock calls total.
    expect(f.read.mock.calls.filter(([, m]) => m === 'locationStock')).toHaveLength(2);
  });

  it('propagates RPC failures instead of turning them into zero stock or missing records', async () => {
    const f = gateway();
    const events = f.events.getMockImplementation()!;
    const read = f.read.getMockImplementation()!;
    f.events.mockImplementation(async (contract, event) =>
      event === 'TransferCreated'
        ? [{ transferId: id('t-fail'), recipient: distributor }]
        : events(contract, event),
    );
    f.read.mockImplementation(async (contract, method, args) => {
      if (method === 'getTransfer')
        return { productBatchId: id('p'), sender: supplier, recipient: distributor, status: 2 };
      if (method === 'receivingLocation') return location;
      if (method === 'locationStock') throw new Error('RPC timeout');
      return read(contract, method, args);
    });
    await expect(
      readLogistics(f, manufacturer, false, false, false, false, 'browse'),
    ).rejects.toThrow('RPC timeout');
  });

  it('skips validity, authorization, and locationStock reads in shipments view while keeping carrier visibility', async () => {
    const f = gateway();
    const events = f.events.getMockImplementation()!;
    const read = f.read.getMockImplementation()!;
    const carrier = '0x00000000000000000000000000000000000000aa';
    const other = '0x00000000000000000000000000000000000000bb';
    f.events.mockImplementation(async (contract, event) => {
      if (event === 'CustodyPositionCreated') return [{ positionId: id('pos-1') }];
      if (event === 'TransferCreated')
        return [
          { transferId: id('t-direct'), recipient: distributor },
          { transferId: id('t-carrier'), recipient: other },
        ];
      return events(contract, event);
    });
    f.read.mockImplementation(async (contract, method, args) => {
      if (method === 'getPosition')
        return {
          position: { batchId: id('ing-1'), supplier, distributor, location, unit: id('kg') },
          reserved: '0',
          available: '10',
        };
      if (method === 'getTransfer')
        return args?.[0] === id('t-direct')
          ? { productBatchId: id('p1'), sender: supplier, recipient: distributor, status: 2 }
          : { productBatchId: id('p2'), sender: supplier, recipient: other, status: 1 };
      if (method === 'productDeliveryCarrier')
        return args?.[0] === id('t-carrier')
          ? carrier
          : '0x0000000000000000000000000000000000000000';
      if (
        [
          'vehicleRegistration',
          'dispatchLocation',
          'receivingLocation',
          'dispatchConfirmedBy',
        ].includes(method)
      )
        return '';
      if (method === 'reportedDispatchAt') return '100';
      return read(contract, method, args);
    });

    const res = await readLogistics(f, carrier, false, false, true, false, 'shipments');
    expect(res.productPositions).toEqual([]);
    expect(res.shipments.map((s) => s.shipmentId)).toEqual([id('t-carrier')]);
    expect(f.read.mock.calls.filter(([, m]) => m === 'isValidTraceabilitySource')).toHaveLength(0);
    expect(f.read.mock.calls.filter(([, m]) => m === 'isAuthorized')).toHaveLength(0);
    expect(f.read.mock.calls.filter(([, m]) => m === 'locationStock')).toHaveLength(0);
  });
});

describe('product delivery from Distributor stock', () => {
  it('shows the order Manufacturer its delivery, but not an unlinked resale of its batch', async () => {
    const retailer = '0x4000000000000000000000000000000000000004';
    const linked = id('linked-transfer'),
      resale = id('resale-transfer'),
      orderId = id('product-order');
    const f = gateway(),
      read = f.read.getMockImplementation()!;
    f.events.mockImplementation(async (_contract, event) =>
      event === 'TransferCreated'
        ? [{ transferId: linked }, { transferId: resale }]
        : event === 'ProductCreated'
          ? [{ batchId: id('product'), manufacturer }]
          : [],
    );
    f.read.mockImplementation(async (contract, method, args = []) => {
      if (method === 'getTransfer')
        return {
          productBatchId: id('product'),
          sender: distributor,
          recipient: retailer,
          status: '1',
          quantity: '5',
        };
      if (method === 'transferOrder') return args[0] === linked ? orderId : ZeroHash;
      if (method === 'getOrder') return { seller: manufacturer };
      if (method === 'productDeliveryCarrier') return distributor;
      if (
        [
          'vehicleRegistration',
          'receivingLocation',
          'dispatchConfirmedBy',
          'reportedDispatchAt',
        ].includes(method)
      )
        return '';
      if (method === 'dispatchLocation') return id('distributor-shelf');
      if (method === 'getInventory') return { available: '0', reserved: '0' };
      if (method === 'locationTracked') return true;
      if (method === 'productionLocation') return id('factory');
      if (method === 'locationStock') return '0';
      if (method === 'getProduct')
        return { manufacturer, unit: encodeBytes32String('each'), producedAt: '1' };
      return read(contract, method, args);
    });
    const shipmentIds = async (productSeller: boolean) =>
      (
        await readLogistics(
          f,
          manufacturer,
          false,
          false,
          true,
          false,
          'shipments',
          undefined,
          productSeller,
        )
      ).shipments.map((entry) => entry.shipmentId);
    expect(await shipmentIds(true)).toEqual([linked]);
    expect(await shipmentIds(false)).toEqual([]);
    const workspace = await readLogistics(
      f,
      manufacturer,
      false,
      false,
      true,
      false,
      'workspace',
      undefined,
      true,
    );
    expect(workspace.productStock).toHaveLength(1);
    expect(JSON.stringify(workspace.productStock)).not.toContain(id('distributor-shelf'));
  });
});
