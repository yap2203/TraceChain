import { expect } from 'chai';
import { network } from 'hardhat';
const { ethers, networkHelpers } = await network.create();

describe('Company proof shared references', () => {
  async function fixture() {
    const [admin, supplier, manufacturer, retailer, distributor, stranger] =
      await ethers.getSigners();
    const stakeholders = await ethers.deployContract('StakeholderRegistry', [admin.address]);
    const credentials = await ethers.deployContract('CredentialRegistry', [stakeholders]);
    await stakeholders.configureCredentialRegistry(credentials);
    const expiry = (await networkHelpers.time.latest()) + 3600;
    for (const [signer, role] of [
      [supplier, 2],
      [manufacturer, 3],
      [retailer, 5],
      [distributor, 4],
    ] as const) {
      const application = ethers.id('application:' + signer.address),
        hash = ethers.id('vc:' + signer.address);
      await stakeholders
        .connect(signer)
        .submitApplication(
          application,
          ethers.id('profile'),
          'ipfs:encrypted',
          role,
          ethers.ZeroHash,
        );
      await credentials.registerCredential(
        ethers.id('credential:' + signer.address),
        hash,
        'ipfs:vc',
        signer.address,
        1,
        expiry,
      );
      await stakeholders.approveApplication(application, hash, 'ipfs:vc', expiry);
    }
    const proofs = await ethers.deployContract('CompanyProofRegistry', [stakeholders]);
    return {
      admin,
      supplier,
      manufacturer,
      retailer,
      distributor,
      stranger,
      stakeholders,
      proofs,
      expiry,
    };
  }
  it('lets Manufacturer/Retailer presenters publish once and keeps verification separate', async () => {
    const f = await networkHelpers.loadFixture(fixture);
    for (const presenter of [f.manufacturer, f.retailer]) {
      const request = ethers.id(presenter.address),
        challenge = ethers.id('challenge:' + request);
      await f.proofs
        .connect(f.supplier)
        .request(
          request,
          presenter.address,
          challenge,
          f.expiry,
          ethers.id('encrypted request'),
          'ipfs:request',
        );
      await expect(
        f.proofs
          .connect(f.stranger)
          .respond(request, challenge, ethers.id('response'), 'ipfs:response'),
      ).to.revert(ethers);
      await f.proofs
        .connect(presenter)
        .respond(request, challenge, ethers.id('response'), 'ipfs:response');
      await f.proofs
        .connect(presenter)
        .respond(request, challenge, ethers.id('response'), 'ipfs:response');
      expect((await f.proofs.get(request)).status).to.equal(2);
      await expect(
        f.proofs
          .connect(presenter)
          .respond(request, challenge, ethers.id('different response'), 'ipfs:response'),
      ).to.revert(ethers);
      await expect(f.proofs.connect(presenter).review(request, false)).to.revert(ethers);
      await f.proofs.connect(f.supplier).review(request, false);
      expect((await f.proofs.get(request)).status).to.equal(3);
    }
  });
  it('binds delivery verifier/presenter, challenge, expiry and current authorization', async () => {
    const f = await networkHelpers.loadFixture(fixture),
      request = ethers.id('delivery'),
      challenge = ethers.id('fresh');
    await f.proofs
      .connect(f.distributor)
      .request(
        request,
        f.supplier.address,
        challenge,
        f.expiry,
        ethers.id('request'),
        'ipfs:request',
      );
    await expect(
      f.proofs
        .connect(f.supplier)
        .respond(request, ethers.id('wrong challenge'), ethers.id('response'), 'ipfs:response'),
    ).to.revert(ethers);
    await f.stakeholders.suspendStakeholder(f.supplier.address, ethers.id('reason'));
    await expect(
      f.proofs
        .connect(f.supplier)
        .respond(request, challenge, ethers.id('response'), 'ipfs:response'),
    ).to.revert(ethers);
    await f.stakeholders.reactivateStakeholder(f.supplier.address);
    await networkHelpers.time.increaseTo(f.expiry);
    await expect(
      f.proofs
        .connect(f.supplier)
        .respond(request, challenge, ethers.id('response'), 'ipfs:response'),
    ).to.revert(ethers);
  });
  it('supports explicit decline and issuer-source-bound wallet attestation references', async () => {
    const f = await networkHelpers.loadFixture(fixture);
    const hash = ethers.id('vc:' + f.manufacturer.address);
    await f.proofs
      .connect(f.manufacturer)
      .registerBinding(hash, ethers.id('signed attestation'), 'ipfs:binding');
    expect((await f.proofs.bindings(f.manufacturer.address)).sourceHash).to.equal(hash);
    await expect(
      f.proofs
        .connect(f.retailer)
        .registerBinding(hash, ethers.id('signed attestation'), 'ipfs:binding'),
    ).to.revert(ethers);
    const request = ethers.id('decline');
    await f.proofs
      .connect(f.supplier)
      .request(
        request,
        f.manufacturer.address,
        ethers.id('challenge'),
        f.expiry,
        ethers.id('request'),
        'ipfs:request',
      );
    await f.proofs.connect(f.manufacturer).review(request, true);
    expect((await f.proofs.get(request)).status).to.equal(4);
    // A requested proof cannot be rejected before a response exists.
    await expect(f.proofs.connect(f.supplier).reject(request, ethers.id('reason'))).to.revert(
      ethers,
    );
    await expect(
      f.proofs
        .connect(f.manufacturer)
        .respond(request, ethers.id('challenge'), ethers.id('response'), 'ipfs:response'),
    ).to.revert(ethers);
  });
  it('lets only the verifier reject a shared response, with a reason hash', async () => {
    const f = await networkHelpers.loadFixture(fixture);
    const request = ethers.id('reject');
    await f.proofs
      .connect(f.supplier)
      .request(
        request,
        f.manufacturer.address,
        ethers.id('challenge'),
        f.expiry,
        ethers.id('request'),
        'ipfs:request',
      );
    await f.proofs
      .connect(f.manufacturer)
      .respond(request, ethers.id('challenge'), ethers.id('response'), 'ipfs:response');
    await expect(f.proofs.connect(f.manufacturer).reject(request, ethers.id('reason'))).to.revert(
      ethers,
    );
    await expect(f.proofs.connect(f.supplier).reject(request, ethers.ZeroHash)).to.revert(ethers);
    await f.proofs.connect(f.supplier).reject(request, ethers.id('reason'));
    expect((await f.proofs.get(request)).status).to.equal(5);
    await expect(f.proofs.connect(f.supplier).review(request, false)).to.revert(ethers);
  });

  it('carries the product request flow and a company request side by side, unchanged', async () => {
    const f = await networkHelpers.loadFixture(fixture);
    const load = (path: string) => import(new URL(`../../../${path}`, import.meta.url).href);
    const { EthersCompanyProofReferences } = await load(
      'apps/api/src/modules/production-flow/company-proof.gateway.ts',
    );
    const { ProductionFlowService } = await load(
      'apps/api/src/modules/production-flow/production-flow.service.ts',
    );
    const { productRequestStatus } = await load(
      'apps/api/src/modules/product-credentials/product-presentation.request.ts',
    );
    const address = await f.proofs.getAddress();
    const refs = new EthersCompanyProofReferences(
      31337,
      'http://127.0.0.1:1',
      address,
      await f.stakeholders.getAddress(),
    );
    // Real encoding and reads, over the in-process chain; events are queried directly.
    Object.defineProperty(refs, 'contract', { value: f.proofs });
    const keys: string[] = [];
    refs.list = async () => keys;
    const send = async (signer: typeof f.supplier, method: string, args: unknown[]) => {
      const { to, data } = refs.prepare(method, args);
      await (await signer.sendTransaction({ to, data })).wait();
    };
    const contents = new Map<string, string>();
    const sha = (value: string) => ethers.sha256(ethers.toUtf8Bytes(value));
    const open = async (name: string, content: Record<string, unknown>) => {
      const key = ethers.id(name);
      const serialized = JSON.stringify({ ...content, requestId: key });
      contents.set(name, serialized);
      keys.push(key);
      await send(f.supplier, 'request', [
        key,
        f.retailer.address,
        ethers.id('nonce'),
        f.expiry,
        sha(serialized),
        name,
      ]);
      return key;
    };
    const shared = {
      version: 1,
      chainId: 31337,
      registry: address,
      expiresAt: f.expiry,
    };
    const company = await open('company', {
      ...shared,
      orderContext: true,
      requester: f.retailer.address,
      supplier: f.supplier.address,
      identityProof: {
        challenge: 'nonce',
        expiresAt: f.expiry,
        presenterWallet: f.retailer.address,
        audience: f.supplier.address,
      },
    });
    const product = {
      ...shared,
      kind: 'product-credential',
      presenter: f.retailer.address,
      verifier: f.supplier.address,
      productBatchId: ethers.id('batch'),
      ecosystemId: 'acme',
      purpose: 'Fields',
      requiredClaims: ['productName'],
      optionalClaims: [],
      challenge: 'nonce',
    };
    const [accepted, rejected, declined, expired] = [
      await open('accepted', product),
      await open('rejected', product),
      await open('declined', product),
      await open('expired', product),
    ];
    for (const key of [accepted, rejected])
      await send(f.retailer, 'respond', [key, ethers.id('nonce'), ethers.id('vp'), 'ipfs:vp']);
    await send(f.supplier, 'review', [accepted, false]);
    await send(f.supplier, 'reject', [rejected, ethers.id('reason')]);
    await send(f.retailer, 'review', [declined, true]);

    const service = new ProductionFlowService({
      authService: { requireSession: async () => ({ address: f.supplier.address }) },
      contentStore: { retrieveAndDecrypt: async (cid: string) => contents.get(cid) },
      companyReferences: () => refs,
    });
    const listed = await service.listSharedCompanyRequests('session');
    expect(listed.records.map((record: { requestId: string }) => record.requestId)).to.deep.equal([
      company,
    ]);
    expect(listed.products).to.have.length(4);
    expect(listed.unavailable).to.have.length(0);
    await networkHelpers.time.increaseTo(f.expiry);
    await expect(
      f.proofs.connect(f.retailer).respond(expired, ethers.id('nonce'), ethers.id('vp'), 'x'),
    ).to.revert(ethers);
    const statuses = [];
    for (const key of [accepted, rejected, declined, expired])
      statuses.push(productRequestStatus((await refs.get(key))!, f.expiry));
    expect(statuses).to.deep.equal(['VERIFIED', 'REJECTED', 'DECLINED', 'EXPIRED']);
  });
});
