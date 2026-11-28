import { CompanyRole, encodeProductQrPayload } from '@tracechain/shared';
import type { AuthService } from '../auth/auth.service.js';
import type { StakeholderDirectory } from '../stakeholder-directory/stakeholder-directory.service.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { ProductTraceabilityController } from './product-traceability.controller.js';
import { createProductTraceabilityRouter } from './product-traceability.routes.js';

import type { ProductTraceabilityGateway } from './product-traceability.gateway.js';
import { ProductTraceabilityService } from './product-traceability.service.js';

const PRODUCT = `0x${'11'.repeat(32)}` as `0x${string}`;
const INGREDIENT = `0x${'22'.repeat(32)}`;
const CREDENTIAL = `0x${'33'.repeat(32)}`;
const REGISTRY = '0x1000000000000000000000000000000000000001';
const MANUFACTURER = '0x3000000000000000000000000000000000000003';
const DISTRIBUTOR = '0x4000000000000000000000000000000000000004';
const RETAILER = '0x5000000000000000000000000000000000000005';
const SUPPLIER = '0x2000000000000000000000000000000000000002';
const NOW = new Date('2026-11-07T00:00:00.000Z');

describe('product traceability service', () => {
  let gateway: ProductTraceabilityGateway;
  let service: ProductTraceabilityService;
  let authenticated = false;
  let viewerAddress = RETAILER;
  let viewerRole = CompanyRole.RETAILER;
  let ingredientReference: ReturnType<typeof vi.fn>;
  let productMetadata: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    authenticated = false;
    viewerAddress = RETAILER;
    viewerRole = CompanyRole.RETAILER;
    ingredientReference = vi.fn().mockResolvedValue('COCOA-2026-001');
    productMetadata = vi.fn().mockResolvedValue({
      category: 'Confectionery',
      currency: 'MYR',
      description: 'Manufacturer-provided product presentation.',
      name: 'Dark Chocolate Bar',
      price: '12.00',
      productionLocationName: 'Shah Alam Chocolate Plant',
      reference: 'CHOCOLATE-2026-050',
      unit: 'each',
    });
    gateway = {
      getProduct: vi.fn().mockResolvedValue({
        expiresAt: 1_900_000_000,
        manufacturer: MANUFACTURER,
        producedAt: 1_790_000_000,
        status: 1,
      }),
      getIngredientLinks: vi.fn().mockResolvedValue([INGREDIENT]),
      getIngredient: vi.fn().mockResolvedValue({
        credentialId: CREDENTIAL,
        expiresAt: 1_900_000_000,
        status: 1,
        supplier: SUPPLIER,
      }),
      getCredential: vi.fn().mockResolvedValue({
        credentialType: 2,
        expiresAt: 1_900_000_000,
        issuer: SUPPLIER,
        status: 1,
        subject: SUPPLIER,
      }),
      listTransfers: vi.fn().mockResolvedValue([
        {
          dispatchedAt: 1_790_100_000,
          dispatchTransactionHash: `0x${'aa'.repeat(32)}`,
          productBatchId: PRODUCT,
          quantity: '40',
          receivedAt: 1_790_200_000,
          receiptTransactionHash: `0x${'ab'.repeat(32)}`,
          recipient: DISTRIBUTOR,
          sender: MANUFACTURER,
          status: 2,
          transferId: `0x${'44'.repeat(32)}`,
        },
        {
          dispatchedAt: 1_790_300_000,
          dispatchTransactionHash: `0x${'ba'.repeat(32)}`,
          productBatchId: PRODUCT,
          quantity: '40',
          receivedAt: 1_790_400_000,
          receiptTransactionHash: `0x${'bb'.repeat(32)}`,
          recipient: RETAILER,
          sender: DISTRIBUTOR,
          status: 2,
          transferId: `0x${'55'.repeat(32)}`,
        },
      ]),
    };
    service = new ProductTraceabilityService({
      authService: {
        getSession: vi.fn().mockImplementation(async () =>
          authenticated
            ? {
                address: viewerAddress,
                authenticated: true,
                authorizationReady: true,
                authorizationStatus: 'AUTHORIZED',
                credentialVerified: false,
                expiresAt: '2027-01-01T00:00:00.000Z',
                locallyVerified: false,
                message: 'Authorized',
                onChainStatusChecked: true,
                role: viewerRole,
              }
            : { authenticated: false },
        ),
      } as unknown as AuthService,
      clock: () => NOW,
      configuration: () => ({
        chainId: 31_337,
        productRegistryAddress: REGISTRY,
        publicAppUrl: 'https://tracechain.example',
        privateValue: 'not-public-test-sentinel',
      }),
      gateway,
      metadata: {
        ingredientReference,
        product: productMetadata,
      },
      stakeholderDirectory: directory(),
    });
  });

  it('publishes only the authoritative public QR configuration without authentication or RPC reads', async () => {
    const app = express().use(
      '/api/product-traceability',
      createProductTraceabilityRouter(new ProductTraceabilityController(service, 'session')),
    );
    const response = await request(app).get('/api/product-traceability/configuration').expect(200);
    expect(response.body).toEqual({
      chainId: 31_337,
      productRegistryAddress: REGISTRY,
      publicAppUrl: 'https://tracechain.example',
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(response.body)).not.toContain('not-public-test-sentinel');
    expect(gateway.getProduct).not.toHaveBeenCalled();
    expect(gateway.listTransfers).not.toHaveBeenCalled();
    const payload = encodeProductQrPayload({ ...response.body, batchId: PRODUCT, version: 1 });
    expect(await service.resolve(undefined, { qrPayload: payload })).toMatchObject({
      accessLevel: 'PUBLIC',
    });
  });

  it('returns a safe configuration error without exposing backend exception details', async () => {
    vi.spyOn(service, 'getConfiguration').mockImplementation(() => {
      throw new Error('not-public-test-sentinel');
    });
    const app = express().use(
      '/api/product-traceability',
      createProductTraceabilityRouter(new ProductTraceabilityController(service, 'session')),
    );
    const response = await request(app).get('/api/product-traceability/configuration').expect(503);
    expect(response.body.error.code).toBe('PRODUCT_QR_CONFIGURATION_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain('not-public-test-sentinel');
  });

  it('resolves a public product, ingredients, names, chronology, and current custodian safely', async () => {
    const result = await service.resolve(undefined, { qrPayload: qr() });
    expect(result).toMatchObject({
      accessLevel: 'PUBLIC',
      currentCustodianName: 'FreshMart Retail Sdn. Bhd.',
      product: {
        category: 'Confectionery',
        description: 'Manufacturer-provided product presentation.',
        manufacturerName: 'CocoaCraft Manufacturing Sdn. Bhd.',
        name: 'Dark Chocolate Bar',
        price: '12.00',
        productionLocationName: 'Shah Alam Chocolate Plant',
        reference: 'CHOCOLATE-2026-050',
        status: 'ACTIVE',
      },
      credentialSummary: { active: 1, total: 1, verified: true },
      ingredients: [
        {
          supplierName: 'ABC Ingredients Sdn. Bhd.',
          verified: true,
        },
      ],
    });
    expect(result.timeline.map((event) => event.type)).toEqual([
      'PRODUCT_CREATED',
      'TRANSFER_DISPATCHED',
      'TRANSFER_RECEIVED',
      'TRANSFER_DISPATCHED',
      'TRANSFER_RECEIVED',
    ]);
    expect(result.timeline.map((event) => event.timestamp)).toEqual([
      1_790_000_000, 1_790_100_000, 1_790_200_000, 1_790_300_000, 1_790_400_000,
    ]);
    expect(result.timeline.map((event) => event.organizationName)).toEqual([
      'CocoaCraft Manufacturing Sdn. Bhd.',
      'CocoaCraft Manufacturing Sdn. Bhd.',
      'Swift Distribution Sdn. Bhd.',
      'Swift Distribution Sdn. Bhd.',
      'FreshMart Retail Sdn. Bhd.',
    ]);
    expect(result).not.toHaveProperty('technical');
    expect(JSON.stringify(result)).not.toContain(CREDENTIAL);
    expect(result.ingredients[0]?.reference).toMatch(/^Ingredient 0x/);
    expect(ingredientReference).not.toHaveBeenCalled();
  });

  it('uses readable fallbacks without exposing the product hash when metadata is unavailable', async () => {
    productMetadata.mockResolvedValueOnce(undefined);
    const result = await service.resolve(undefined, { qrPayload: qr() });
    expect(result.product).toMatchObject({
      name: 'Registered product',
      reference: 'Batch reference unavailable',
    });
    expect(JSON.stringify(result)).not.toContain(PRODUCT);
  });

  it('returns additional technical details to an authorized custody participant', async () => {
    authenticated = true;
    const result = await service.resolve('session', { qrPayload: qr() });
    expect(result.accessLevel).toBe('AUTHORIZED');
    expect(result.technical).toMatchObject({
      batchId: PRODUCT,
      currentCustodianWallet: RETAILER,
      manufacturerWallet: MANUFACTURER,
    });
    expect(result.ingredients[0]).toHaveProperty('technical.credentialId', CREDENTIAL);
    expect(result.ingredients[0]).toHaveProperty('reference', 'COCOA-2026-001');
    expect(ingredientReference).toHaveBeenCalledOnce();
  });

  it('keeps an unrelated Manufacturer on the public projection even when signed in', async () => {
    authenticated = true;
    viewerAddress = '0x7000000000000000000000000000000000000007';
    viewerRole = CompanyRole.MANUFACTURER;
    const result = await service.resolve('other-company', { qrPayload: qr() });
    expect(result.accessLevel).toBe('PUBLIC');
    expect(result).not.toHaveProperty('technical');
    expect(result.ingredients[0]).not.toHaveProperty('technical');
    expect(ingredientReference).not.toHaveBeenCalled();
    expect(result.product.name).toBe('Dark Chocolate Bar');
  });

  it.each([CompanyRole.MANUFACTURER, CompanyRole.SYSTEM_ADMIN])(
    'preserves owner and administrator inspection: %s',
    async (role) => {
      authenticated = true;
      viewerRole = role;
      viewerAddress = role === CompanyRole.MANUFACTURER ? MANUFACTURER : REGISTRY;
      expect((await service.resolve('session', { qrPayload: qr() })).accessLevel).toBe(
        'AUTHORIZED',
      );
    },
  );

  it.each([
    ['QR_CHAIN_MISMATCH', { chainId: 1, productRegistryAddress: REGISTRY }],
    [
      'QR_REGISTRY_MISMATCH',
      { chainId: 31_337, productRegistryAddress: '0x9000000000000000000000000000000000000009' },
    ],
  ])('rejects wrong configured references with %s', async (code, override) => {
    await expect(service.resolve(undefined, { qrPayload: qr(override) })).rejects.toMatchObject({
      code,
      status: 400,
    });
  });

  it('rejects an unknown product', async () => {
    vi.mocked(gateway.getProduct).mockResolvedValue(null);
    await expect(service.resolve(undefined, { qrPayload: qr() })).rejects.toMatchObject({
      code: 'PRODUCT_NOT_FOUND',
      status: 404,
    });
  });

  it.each([
    [2, 1_900_000_000, 'SUSPENDED'],
    [3, 1_900_000_000, 'RECALLED'],
    [1, 1_700_000_000, 'EXPIRED'],
  ])('reports non-active product lifecycle states', async (status, expiresAt, expected) => {
    vi.mocked(gateway.getProduct).mockResolvedValue({
      expiresAt,
      manufacturer: MANUFACTURER,
      producedAt: 1_690_000_000,
      status,
    });
    await expect(service.resolve(undefined, { qrPayload: qr() })).resolves.toHaveProperty(
      'product.status',
      expected,
    );
  });

  it('is read-only and exposes no transaction preparation capability', async () => {
    await service.resolve(undefined, { qrPayload: qr() });
    expect(Object.keys(gateway).every((key) => !/confirm|prepare|write/i.test(key))).toBe(true);
  });

  it('shows only safe custody lifecycle events and filters private receipt evidence', async () => {
    vi.mocked(gateway.listTransfers).mockResolvedValue([
      {
        dispatchedAt: 1_790_100_000,
        dispatchTransactionHash: `0x${'aa'.repeat(32)}`,
        lifecycleEvents: [
          { timestamp: 1_790_150_000, type: 'DISCREPANCY_REPORTED' },
          { status: 1, timestamp: 1_790_160_000, type: 'STATUS_CHANGED' },
          { status: 4, timestamp: 1_790_170_000, type: 'STATUS_CHANGED' },
        ],
        productBatchId: PRODUCT,
        quantity: '35',
        recipient: DISTRIBUTOR,
        sender: MANUFACTURER,
        status: 4,
        transferId: `0x${'44'.repeat(32)}`,
      },
    ]);

    const result = await service.resolve(undefined, { qrPayload: qr() });
    const serialized = JSON.stringify(result);

    expect(result.timeline.map((event) => event.type)).toEqual([
      'PRODUCT_CREATED',
      'TRANSFER_DISPATCHED',
      'DISCREPANCY_REPORTED',
      'DISCREPANCY_RESOLVED',
      'TRANSFER_CANCELLED',
    ]);
    expect(
      result.timeline.slice(2).every((event) => event.action.startsWith('Recorded custody event')),
    ).toBe(true);
    expect(serialized).not.toContain('evidenceCid');
    expect(serialized).not.toContain('receiptHash');
    expect(serialized).not.toContain('privateDetails');
    expect(serialized).not.toContain('Counted at receiving bay');
    expect(serialized).not.toContain('actualArrival');
  });
});

function qr(override: Partial<{ chainId: number; productRegistryAddress: string }> = {}) {
  return encodeProductQrPayload({
    batchId: PRODUCT,
    chainId: override.chainId ?? 31_337,
    productRegistryAddress: override.productRegistryAddress ?? REGISTRY,
    publicAppUrl: 'https://tracechain.example',
    version: 1,
  });
}

function directory() {
  const records = new Map([
    [SUPPLIER.toLowerCase(), ['ABC Ingredients Sdn. Bhd.', CompanyRole.SUPPLIER]],
    [MANUFACTURER.toLowerCase(), ['CocoaCraft Manufacturing Sdn. Bhd.', CompanyRole.MANUFACTURER]],
    [DISTRIBUTOR.toLowerCase(), ['Swift Distribution Sdn. Bhd.', CompanyRole.DISTRIBUTOR]],
    [RETAILER.toLowerCase(), ['FreshMart Retail Sdn. Bhd.', CompanyRole.RETAILER]],
  ] as const);
  return {
    list: vi.fn(),
    resolve: vi.fn(),
    resolveMany: vi.fn().mockImplementation(async (wallets: string[]) =>
      [...new Set(wallets.map((wallet) => wallet.toLowerCase()))].flatMap((wallet) => {
        const record = records.get(wallet);
        return record
          ? [
              {
                active: true as const,
                companyName: record[0],
                role: record[1],
                walletAddress: wallets.find((candidate) => candidate.toLowerCase() === wallet)!,
              },
            ]
          : [];
      }),
    ),
  } as unknown as StakeholderDirectory;
}
