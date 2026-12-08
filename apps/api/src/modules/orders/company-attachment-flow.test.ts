import { id, ZeroHash } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service.js';

const wallet = (digit: string) => `0x${digit.repeat(40)}`;
const supplier = wallet('1');
const distributor = wallet('2');

describe('company credential attachment across process records', () => {
  it('carries an order or position attachment reference into the shipment', async () => {
    const attached = new Map([
      [`order:${supplier}`, id('supplier-vc')],
      [`position:${distributor}`, id('distributor-vc')],
    ]);
    const service = {
      optionalRead: async (_c: string, _m: string, [source, who]: string[]) =>
        attached.get(`${source}:${who}`) ?? ZeroHash,
    };
    const resolver = async (who: string, roleLabel: string, credentialId: string) => ({
      wallet: who,
      roleLabel,
      credentialId,
      attached: credentialId !== ZeroHash,
      status: null,
    });
    const result = await (OrdersService.prototype as any).attachedCompanyCredentials.call(
      service,
      'shipment',
      [supplier, distributor].map((who) => ({
        wallet: who,
        roleLabel: 'Company',
        carryFrom: ['order', 'position'],
      })),
      resolver,
    );
    expect(result.map((entry: { credentialId: string }) => entry.credentialId)).toEqual([
      id('supplier-vc'),
      id('distributor-vc'),
    ]);
  });

  it("prefers the record's own transfer reference over a carried one", async () => {
    const service = {
      optionalRead: async (_c: string, _m: string, [source]: string[]) =>
        source === 'order' ? id('old-vc') : ZeroHash,
    };
    const [result] = await (OrdersService.prototype as any).attachedCompanyCredentials.call(
      service,
      'transfer',
      [
        {
          wallet: supplier,
          roleLabel: 'Company',
          carryFrom: ['order'],
          ownCredentialId: id('new'),
        },
      ],
      async (_w: string, _r: string, credentialId: string) => ({ credentialId }),
    );
    expect(result.credentialId).toBe(id('new'));
  });

  it('offers a product Distributor only a verified inbound transfer to attach on', async () => {
    const { readLogistics } = await import('./logistics-state.js');
    const warehouseLoc = id('wh-loc');
    const otherId = id('other-transfer');
    const inboundId = id('inbound-transfer');
    const transfers: Record<string, unknown> = {
      [otherId]: {
        status: 2,
        sender: supplier,
        recipient: supplier,
        productBatchId: 'batch',
        recipientCredentialId: ZeroHash,
      },
      [inboundId]: {
        status: 2,
        sender: supplier,
        recipient: distributor,
        productBatchId: 'batch',
        recipientCredentialId: id('vc'),
      },
    };
    const logistics = await readLogistics(
      {
        chainId: 31337,
        address: '0x0000000000000000000000000000000000000000',
        events: async (_c: string, e: string) =>
          e === 'WarehouseRegistered'
            ? [{ location: warehouseLoc }]
            : e === 'TransferCreated'
              ? [{ transferId: otherId }, { transferId: inboundId }]
              : [],
        read: async (c: string, m: string, [key]: string[]) => {
          if (c === 'delivery' && m === 'warehouses') return { distributor };
          if (c === 'custody' && m === 'getTransfer') return transfers[key!];
          if (c === 'custody' && m === 'receivingLocation') return warehouseLoc;
          if (c === 'custody' && m === 'locationStock') return '0';
          return ZeroHash;
        },
      } as any,
      distributor,
    );
    expect(logistics.inboundProductTransfers).toEqual([
      {
        transferId: inboundId,
        batchId: 'batch',
        distributor,
        toLocation: warehouseLoc,
        credentialId: id('vc'),
      },
    ]);
  });

  it('refuses a request for a credential that is not attached, and allows an attached one', async () => {
    const createRequest = vi.fn(async () => 'created');
    const request = (attached: boolean) =>
      OrdersService.prototype.requestCustodyCredentialVp.call(
        {
          requireCustodyCredentialVp: () => ({ createRequest }),
          credentialPanelFor: async () => ({
            items: [{ credentialKind: 'COMPANY_ROLE', holderWallet: supplier, attached }],
          }),
        } as unknown as OrdersService,
        'session',
        { credentialKind: 'COMPANY_ROLE', holderWallet: supplier } as never,
      );
    await expect(request(false)).rejects.toMatchObject({ code: 'CREDENTIAL_NOT_ATTACHED' });
    expect(createRequest).not.toHaveBeenCalled();
    await expect(request(true)).resolves.toBe('created');
  });
});
