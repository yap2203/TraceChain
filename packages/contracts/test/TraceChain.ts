import { expect } from 'chai';
import type { BaseContract, ContractRunner } from 'ethers';
import { network } from 'hardhat';

const { ethers, networkHelpers } = await network.create();

function asSigner<T extends BaseContract>(contract: T, signer: ContractRunner): T {
  return contract.connect(signer) as unknown as T;
}

describe('TraceChain integration', function () {
  async function deployFixture() {
    const [admin, supplier, manufacturer, distributor, retailer, stranger, newCompany] =
      await ethers.getSigners();
    const stakeholders = await ethers.deployContract('StakeholderRegistry', [admin.address]);
    const credentials = await ethers.deployContract('CredentialRegistry', [stakeholders]);
    await stakeholders.configureCredentialRegistry(credentials);
    const evidence = await ethers.deployContract('EvidenceRegistry', [stakeholders, credentials]);
    const ingredients = await ethers.deployContract('IngredientRegistry', [
      stakeholders,
      credentials,
    ]);
    await evidence.getFunction('configureIngredientRegistry')(ingredients);
    const products = await ethers.deployContract('ProductRegistry', [
      stakeholders,
      ingredients,
      evidence,
    ]);
    await ingredients.configureProductRegistry(products);
    const custody = await ethers.deployContract('CustodyTransfer', [stakeholders, products]);
    return {
      admin,
      supplier,
      manufacturer,
      newCompany,
      distributor,
      retailer,
      stranger,
      stakeholders,
      credentials,
      evidence,
      ingredients,
      products,
      custody,
    };
  }

  async function onboard(
    system: Awaited<ReturnType<typeof deployFixture>>,
    signer: Awaited<ReturnType<typeof ethers.getSigners>>[number],
    role: number,
  ) {
    const applicationId = ethers.id(`application:${signer.address}`);
    const credentialHash = ethers.id(`company-credential:${signer.address}`);
    const credentialId = ethers.id(`company-credential-id:${signer.address}`);
    const expiry = BigInt((await networkHelpers.time.latest()) + 86_400);
    await asSigner(system.stakeholders, signer).submitApplication(
      applicationId,
      ethers.id('profile'),
      'encrypted-profile-cid',
      role,
      ethers.ZeroHash,
    );
    await system.stakeholders.approveApplication(
      applicationId,
      credentialHash,
      'encrypted-credential-cid',
      expiry,
    );
    await system.credentials.registerCredential(
      credentialId,
      credentialHash,
      'encrypted-credential-cid',
      signer.address,
      1,
      expiry,
    );
    expect(await system.stakeholders.roleOf(signer.address)).to.equal(BigInt(role));
  }

  async function ingredientFixture() {
    const system = await deployFixture();
    await onboard(system, system.supplier, 2);
    await onboard(system, system.manufacturer, 3);
    await onboard(system, system.distributor, 4);

    const now = await networkHelpers.time.latest();
    const ingredientCredentialId = ethers.id('traceability-ingredient-credential');
    await asSigner(system.credentials, system.supplier).registerCredential(
      ingredientCredentialId,
      ethers.id('traceability-ingredient-jwt'),
      'encrypted-ingredient-cid',
      system.supplier.address,
      2,
      now + 86_400,
    );
    const ingredientId = ethers.id('TRACEABILITY-INGREDIENT');
    await asSigner(system.ingredients, system.supplier).registerBatch(
      ingredientId,
      ethers.id('traceability-ingredient-metadata'),
      'encrypted-ingredient-cid',
      ingredientCredentialId,
      50,
      ethers.id('kg'),
      now,
      now + 3_600,
    );
    const requestId = ethers.id('TRACEABILITY-REQUEST');
    await asSigner(system.evidence, system.manufacturer).requestEvidence(
      requestId,
      system.supplier.address,
      ingredientId,
      ethers.id('traceability-claims'),
      ethers.id('traceability-challenge'),
      'encrypted-request-cid',
      now + 3_600,
    );
    await asSigner(system.evidence, system.supplier).respond(
      requestId,
      ethers.id('traceability-presentation'),
      'encrypted-presentation-cid',
      now + 1_800,
    );
    await asSigner(system.evidence, system.manufacturer).accept(requestId, ingredientCredentialId);

    return { ...system, ingredientCredentialId, ingredientId, now };
  }

  async function fullyConsumedProductFixture() {
    const system = await ingredientFixture();
    const productId = ethers.id('FULLY-CONSUMED-INGREDIENT-PRODUCT');
    await asSigner(system.products, system.manufacturer).createProduct(
      productId,
      ethers.id('fully-consumed-product-metadata'),
      'public-product-cid',
      50,
      ethers.id('units'),
      system.now,
      system.now + 86_400,
      [system.ingredientId],
      [50],
    );
    const productCredentialId = ethers.id('FULLY-CONSUMED-PRODUCT-CRED');
    await asSigner(system.credentials, system.manufacturer).registerCredential(
      productCredentialId,
      ethers.id('fully-consumed-product-cred-hash'),
      'encrypted-product-credential-cid',
      system.manufacturer.address,
      4,
      system.now + 86_400,
    );
    await asSigner(system.products, system.manufacturer).registerProductCredential(
      productId,
      productCredentialId,
    );
    return { ...system, productId, productCredentialId };
  }

  it('denies role access until application approval and credential registration', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await expect(
      asSigner(system.stakeholders, system.stranger).suspendStakeholder(
        system.supplier.address,
        ethers.id('x'),
      ),
    ).to.be.revertedWithCustomError(system.stakeholders, 'Unauthorized');
    await onboard(system, system.supplier, 2);
    await system.stakeholders.suspendStakeholder(system.supplier.address, ethers.id('review'));
    expect(await system.stakeholders.roleOf(system.supplier.address)).to.equal(0n);
    await system.stakeholders.reactivateStakeholder(system.supplier.address);
    expect(await system.stakeholders.roleOf(system.supplier.address)).to.equal(2n);
  });
  it('stores new whole gram/millilitre quantities and preserves legacy litre units without conversion', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await onboard(system, system.supplier, 2);
    const now = await networkHelpers.time.latest();
    for (const [unit, quantity] of [
      ['g', 1250n],
      ['mL', 1250n],
      ['litre', 500n],
    ] as const) {
      const credentialId = ethers.id('unit-credential:' + unit),
        batchId = ethers.id('unit-batch:' + unit);
      await asSigner(system.credentials, system.supplier).registerCredential(
        credentialId,
        ethers.id('unit-hash:' + unit),
        'encrypted-cid',
        system.supplier.address,
        2,
        now + 3600,
      );
      await asSigner(system.ingredients, system.supplier).registerBatch(
        batchId,
        ethers.id('metadata:' + unit),
        'encrypted-cid',
        credentialId,
        quantity,
        ethers.encodeBytes32String(unit),
        now,
        now + 3600,
      );
      const batch = await system.ingredients.getBatch(batchId);
      expect(batch.totalQuantity).to.equal(quantity);
      expect(ethers.decodeBytes32String(batch.unit)).to.equal(unit);
    }
  });

  it('keeps company access separate from credential status and prevents revoked-record reactivation', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await onboard(system, system.supplier, 2);
    const credentialId = ethers.id(`company-credential-id:${system.supplier.address}`);
    const permission = ethers.id('REGISTER_INGREDIENT');
    await system.stakeholders.suspendStakeholder(system.supplier.address, ethers.id('review'));
    expect(await system.credentials.effectiveStatus(credentialId)).to.equal(1n);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
    await system.stakeholders.reactivateStakeholder(system.supplier.address);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      true,
    );
    await system.credentials.suspendCredential(credentialId, ethers.id('incorrect credential'));
    expect((await system.stakeholders.getStakeholder(system.supplier.address)).status).to.equal(1n);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
    await system.credentials.reactivateCredential(credentialId);
    await system.stakeholders.revokeStakeholder(system.supplier.address, ethers.id('revoke'));
    expect(await system.credentials.effectiveStatus(credentialId)).to.equal(1n);
    expect((await system.stakeholders.getStakeholder(system.supplier.address)).role).to.equal(0n);
    await expect(
      system.stakeholders.reactivateStakeholder(system.supplier.address),
    ).to.be.revertedWithCustomError(system.stakeholders, 'InvalidState');
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
  });

  it('lets the administrator change operational role permissions on-chain', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await onboard(system, system.supplier, 2);
    const permission = ethers.id('REGISTER_INGREDIENT');
    expect(await system.stakeholders.roleHasPermission(2, permission)).to.equal(true);
    await expect(
      asSigner(system.stakeholders, system.supplier).setRolePermission(2, permission, false),
    ).to.be.revertedWithCustomError(system.stakeholders, 'Unauthorized');
    await system.stakeholders.setRolePermission(2, permission, false);
    expect(await system.stakeholders.roleHasPermission(2, permission)).to.equal(false);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
  });

  it('applies individual allow/deny/inherit without changing another company or the role defaults', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await onboard(system, system.supplier, 2);
    await onboard(system, system.newCompany, 2);
    const permission = ethers.id('REGISTER_INGREDIENT');
    await expect(
      asSigner(system.stakeholders, system.supplier).setPersonalPermission(
        system.newCompany.address,
        permission,
        2,
      ),
    ).to.be.revertedWithCustomError(system.stakeholders, 'Unauthorized');
    await expect(system.stakeholders.setPersonalPermission(system.supplier.address, permission, 2))
      .to.emit(system.stakeholders, 'PersonalPermissionChanged')
      .withArgs(system.supplier.address, 2, permission, 2);
    expect(
      await system.stakeholders.getPersonalPermission(system.supplier.address, permission),
    ).to.equal(2n);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
    expect(await system.stakeholders.hasPermission(system.newCompany.address, permission)).to.equal(
      true,
    );
    expect(await system.stakeholders.roleHasPermission(2, permission)).to.equal(true);
    await system.stakeholders.setRolePermission(2, permission, false);
    await system.stakeholders.setPersonalPermission(system.supplier.address, permission, 1);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      true,
    );
    expect(await system.stakeholders.hasPermission(system.newCompany.address, permission)).to.equal(
      false,
    );
    await system.stakeholders.setPersonalPermission(system.supplier.address, permission, 0);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
    await system.stakeholders.setRolePermission(2, permission, true);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      true,
    );
  });

  it('never lets individual grants bypass credential lifecycle, unknown wallets or administrator protection', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await onboard(system, system.supplier, 2);
    const permission = ethers.id('REGISTER_INGREDIENT');
    for (const account of [system.admin.address, system.stranger.address]) {
      await expect(
        system.stakeholders.setPersonalPermission(account, permission, 1),
      ).to.be.revertedWithCustomError(system.stakeholders, 'InvalidInput');
    }
    await expect(
      system.stakeholders.setPersonalPermission(system.supplier.address, permission, 3),
    ).to.be.revertedWithCustomError(system.stakeholders, 'InvalidInput');
    await system.stakeholders.setPersonalPermission(system.supplier.address, permission, 1);
    await system.stakeholders.suspendStakeholder(system.supplier.address, ethers.id('review'));
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
    await system.stakeholders.reactivateStakeholder(system.supplier.address);
    const credentialId = ethers.id(`company-credential-id:${system.supplier.address}`);
    await system.credentials.suspendCredential(credentialId, ethers.id('review'));
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
    await system.credentials.reactivateCredential(credentialId);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      true,
    );
    await networkHelpers.time.increase(86_401);
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
    await system.stakeholders.revokeStakeholder(system.supplier.address, ethers.id('revoke'));
    expect(await system.stakeholders.hasPermission(system.supplier.address, permission)).to.equal(
      false,
    );
  });

  it('refuses a batch backed by a credential another company issued to the caller', async function () {
    const system = await networkHelpers.loadFixture(ingredientFixture);
    await system.stakeholders.setPersonalPermission(
      system.manufacturer.address,
      ethers.id('REGISTER_INGREDIENT'),
      1,
    );
    const now = await networkHelpers.time.latest();
    // The shape of a per-order Ingredient Credential: type 2, Supplier issuer, Manufacturer subject.
    const credentialId = ethers.id('per-order-ingredient-credential');
    await asSigner(system.credentials, system.supplier).registerCredential(
      credentialId,
      ethers.id('per-order-ingredient-jwt'),
      'cid',
      system.manufacturer.address,
      2,
      now + 3_600,
    );
    await expect(
      asSigner(system.ingredients, system.manufacturer).registerBatch(
        ethers.id('borrowed-credential-batch'),
        ethers.id('metadata'),
        'cid',
        credentialId,
        10,
        ethers.id('kg'),
        now,
        now + 3_600,
      ),
    ).to.be.revertedWithCustomError(system.ingredients, 'InvalidInput');
  });

  it('enforces personal denial on the real ingredient write contract and resets exceptions after a role change', async function () {
    const system = await networkHelpers.loadFixture(ingredientFixture);
    const permission = ethers.id('REGISTER_INGREDIENT');
    await system.stakeholders.setPersonalPermission(system.supplier.address, permission, 2);
    await expect(
      asSigner(system.ingredients, system.supplier).registerBatch(
        ethers.id('denied-batch'),
        ethers.id('metadata'),
        'cid',
        ethers.id('traceability-ingredient-credential'),
        10,
        ethers.id('kg'),
        await networkHelpers.time.latest(),
        (await networkHelpers.time.latest()) + 3600,
      ),
    ).to.be.revertedWithCustomError(system.ingredients, 'Unauthorized');
    const requestId = ethers.id('personal-permission-role-change');
    await asSigner(system.stakeholders, system.supplier).submitRoleChange(
      requestId,
      3,
      ethers.id('evidence'),
      'cid',
    );
    await system.stakeholders.approveRoleChange(
      requestId,
      ethers.id('replacement'),
      'cid',
      (await networkHelpers.time.latest()) + 3600,
    );
    expect(
      await system.stakeholders.getPersonalPermission(system.supplier.address, permission),
    ).to.equal(0n);
  });

  it('preserves historical Company Role credentials across administrator transfer', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await onboard(system, system.supplier, 2);
    const existingCredentialId = ethers.id(`company-credential-id:${system.supplier.address}`);
    const expiry = BigInt((await networkHelpers.time.latest()) + 86_400);

    await system.stakeholders.beginAdministratorTransfer(system.stranger.address);
    await asSigner(system.stakeholders, system.stranger).acceptAdministratorTransfer();

    expect(await system.credentials.isCredentialValid(existingCredentialId)).to.equal(true);
    expect(await system.stakeholders.roleOf(system.supplier.address)).to.equal(2n);
    expect(await system.stakeholders.roleOf(system.admin.address)).to.equal(0n);
    expect(await system.stakeholders.roleOf(system.stranger.address)).to.equal(1n);

    await expect(
      system.credentials.registerCredential(
        ethers.id('former-admin-new-credential'),
        ethers.id('former-admin-new-hash'),
        'encrypted-former-admin-cid',
        system.newCompany.address,
        1,
        expiry,
      ),
    ).to.be.revertedWithCustomError(system.credentials, 'Unauthorized');

    const newCredentialId = ethers.id('new-admin-company-role-credential');
    await asSigner(system.credentials, system.stranger).registerCredential(
      newCredentialId,
      ethers.id('new-admin-company-role-hash'),
      'encrypted-new-admin-cid',
      system.newCompany.address,
      1,
      expiry,
    );
    expect((await system.credentials.getCredential(newCredentialId)).issuer).to.equal(
      system.stranger.address,
    );

    await asSigner(system.credentials, system.stranger).suspendCredential(
      existingCredentialId,
      ethers.id('new-admin-review'),
    );
    expect(await system.credentials.isCredentialValid(existingCredentialId)).to.equal(false);
    await asSigner(system.credentials, system.stranger).reactivateCredential(existingCredentialId);
    expect(await system.credentials.isCredentialValid(existingCredentialId)).to.equal(true);
    await asSigner(system.credentials, system.stranger).revokeCredential(
      existingCredentialId,
      ethers.id('new-admin-revocation'),
    );
    expect(await system.credentials.isCredentialValid(existingCredentialId)).to.equal(false);
  });

  it('keeps a product transferable after consuming the final ingredient unit', async function () {
    const system = await networkHelpers.loadFixture(fullyConsumedProductFixture);

    expect((await system.ingredients.getBatch(system.ingredientId)).availableQuantity).to.equal(0n);
    expect(await system.ingredients.isUsable(system.ingredientId)).to.equal(false);
    expect(
      await system.ingredients.getFunction('isValidTraceabilitySource')(system.ingredientId),
    ).to.equal(true);
    expect(await system.products.isTransferable(system.productId)).to.equal(true);

    const transferId = ethers.id('FULLY-CONSUMED-INGREDIENT-TRANSFER');
    await asSigner(system.custody, system.manufacturer).createTransfer(
      transferId,
      system.productId,
      system.distributor.address,
      20,
      system.now + 3_600,
      ethers.id('fully-consumed-shipment'),
      'encrypted-shipment-cid',
    );
    expect((await system.custody.getTransfer(transferId)).status).to.equal(1n);
    expect(
      (await system.custody.getInventory(system.productId, system.manufacturer.address)).reserved,
    ).to.equal(20n);
  });

  it('rejects product creation when an ingredient quantity is insufficient', async function () {
    const system = await networkHelpers.loadFixture(ingredientFixture);

    await expect(
      asSigner(system.products, system.manufacturer).createProduct(
        ethers.id('INSUFFICIENT-INGREDIENT-PRODUCT'),
        ethers.id('insufficient-product-metadata'),
        'public-product-cid',
        51,
        ethers.id('units'),
        system.now,
        system.now + 86_400,
        [system.ingredientId],
        [51],
      ),
    ).to.be.revertedWithCustomError(system.ingredients, 'InvalidState');
    expect((await system.ingredients.getBatch(system.ingredientId)).availableQuantity).to.equal(
      50n,
    );
  });

  for (const [label, status] of [
    ['suspended', 2],
    ['recalled', 3],
  ] as const) {
    it(`prevents transfer when a linked ingredient is ${label}`, async function () {
      const system = await networkHelpers.loadFixture(fullyConsumedProductFixture);

      await asSigner(system.ingredients, system.supplier).setStatus(
        system.ingredientId,
        status,
        ethers.id(`${label}-ingredient`),
        `encrypted-${label}`,
      );

      expect(
        await system.ingredients.getFunction('isValidTraceabilitySource')(system.ingredientId),
      ).to.equal(false);
      expect(await system.products.isTransferable(system.productId)).to.equal(false);
    });
  }

  it('prevents transfer when a linked ingredient has expired', async function () {
    const system = await networkHelpers.loadFixture(fullyConsumedProductFixture);

    await networkHelpers.time.increaseTo(system.now + 3_601);

    expect(
      await system.ingredients.getFunction('isValidTraceabilitySource')(system.ingredientId),
    ).to.equal(false);
    expect(await system.products.isTransferable(system.productId)).to.equal(false);
  });

  it('prevents transfer when a linked Ingredient Credential is invalid', async function () {
    const system = await networkHelpers.loadFixture(fullyConsumedProductFixture);

    await asSigner(system.credentials, system.supplier).suspendCredential(
      system.ingredientCredentialId,
      ethers.id('ingredient-credential-review'),
    );

    expect(
      await system.ingredients.getFunction('isValidTraceabilitySource')(system.ingredientId),
    ).to.equal(false);
    expect(await system.products.isTransferable(system.productId)).to.equal(false);
  });

  it('rejects a valid but unrelated Ingredient Credential during evidence acceptance', async function () {
    const system = await networkHelpers.loadFixture(ingredientFixture);
    const unrelatedCredentialId = ethers.id('unrelated-ingredient-credential');
    await asSigner(system.credentials, system.supplier).registerCredential(
      unrelatedCredentialId,
      ethers.id('unrelated-ingredient-jwt'),
      'encrypted-unrelated-ingredient-cid',
      system.supplier.address,
      2,
      system.now + 86_400,
    );
    const requestId = ethers.id('UNRELATED-CREDENTIAL-REQUEST');
    await asSigner(system.evidence, system.manufacturer).requestEvidence(
      requestId,
      system.supplier.address,
      system.ingredientId,
      ethers.id('claims'),
      ethers.id('unrelated-challenge'),
      'encrypted-request-cid',
      system.now + 3_600,
    );
    await asSigner(system.evidence, system.supplier).respond(
      requestId,
      ethers.id('presentation'),
      'encrypted-presentation-cid',
      system.now + 1_800,
    );

    await expect(
      asSigner(system.evidence, system.manufacturer).accept(requestId, unrelatedCredentialId),
    ).to.be.revertedWithCustomError(system.evidence, 'InvalidState');
  });

  it('prevents a consumed presentation challenge from being reused', async function () {
    const system = await networkHelpers.loadFixture(ingredientFixture);
    const original = await system.evidence.getRequest(ethers.id('TRACEABILITY-REQUEST'));
    const requestId = ethers.id('REUSED-CHALLENGE-REQUEST');
    await asSigner(system.evidence, system.manufacturer).requestEvidence(
      requestId,
      system.supplier.address,
      system.ingredientId,
      ethers.id('second-claims'),
      original.challengeHash,
      'encrypted-second-request-cid',
      system.now + 3_600,
    );
    await expect(
      asSigner(system.evidence, system.supplier).respond(
        requestId,
        ethers.id('reused-presentation'),
        'encrypted-reused-presentation-cid',
        system.now + 1_800,
      ),
    ).to.be.revertedWithCustomError(system.evidence, 'InvalidState');
  });

  it('records Retailer evidence satisfaction without granting Manufacturer consumption rights', async function () {
    const system = await networkHelpers.loadFixture(ingredientFixture);
    await onboard(system, system.retailer, 5);
    const requestId = ethers.id('RETAILER-EVIDENCE-REQUEST');
    await asSigner(system.evidence, system.retailer).requestEvidence(
      requestId,
      system.supplier.address,
      system.ingredientId,
      ethers.id('retailer-claims'),
      ethers.id('retailer-challenge'),
      'encrypted-retailer-request-cid',
      system.now + 3_600,
    );
    await asSigner(system.evidence, system.supplier).respond(
      requestId,
      ethers.id('retailer-presentation'),
      'encrypted-retailer-presentation-cid',
      system.now + 1_800,
    );
    await asSigner(system.evidence, system.retailer).accept(
      requestId,
      system.ingredientCredentialId,
    );
    expect(
      await system.evidence.acceptedForManufacturer(system.ingredientId, system.retailer),
    ).to.equal(false);
    expect((await system.evidence.getRequest(requestId)).status).to.equal(3n);
    await expect(
      asSigner(system.evidence, system.retailer).accept(requestId, system.ingredientCredentialId),
    ).to.be.revertedWithCustomError(system.evidence, 'InvalidState');
  });

  it('reserves split inventory and settles receipt quantities exactly once', async function () {
    const system = await networkHelpers.loadFixture(deployFixture);
    await onboard(system, system.supplier, 2);
    await onboard(system, system.manufacturer, 3);
    await onboard(system, system.distributor, 4);

    const now = await networkHelpers.time.latest();
    const ingredientCredentialId = ethers.id('ingredient-credential');
    await asSigner(system.credentials, system.supplier).registerCredential(
      ingredientCredentialId,
      ethers.id('ingredient-jwt'),
      'encrypted-ingredient-cid',
      system.supplier.address,
      2,
      now + 86_400,
    );
    const ingredientId = ethers.id('ING-001');
    await asSigner(system.ingredients, system.supplier).registerBatch(
      ingredientId,
      ethers.id('ingredient-metadata'),
      'encrypted-ingredient-cid',
      ingredientCredentialId,
      100,
      ethers.id('kg'),
      now,
      now + 86_400,
    );
    const requestId = ethers.id('REQ-001');
    await asSigner(system.evidence, system.manufacturer).requestEvidence(
      requestId,
      system.supplier.address,
      ingredientId,
      ethers.id('claims'),
      ethers.id('challenge'),
      'encrypted-request-cid',
      now + 3_600,
    );
    await asSigner(system.evidence, system.supplier).respond(
      requestId,
      ethers.id('presentation'),
      'encrypted-presentation-cid',
      now + 1_800,
    );
    await asSigner(system.evidence, system.manufacturer).accept(requestId, ingredientCredentialId);
    const productId = ethers.id('PROD-001');
    await asSigner(system.products, system.manufacturer).createProduct(
      productId,
      ethers.id('product-metadata'),
      'public-product-cid',
      50,
      ethers.id('units'),
      now,
      now + 86_400,
      [ingredientId],
      [50],
    );
    const prodCredId = ethers.id('PROD-001-CRED');
    await asSigner(system.credentials, system.manufacturer).registerCredential(
      prodCredId,
      ethers.id('prod-001-cred-hash'),
      'encrypted-prod-001-cid',
      system.manufacturer.address,
      4,
      now + 86_400,
    );
    await asSigner(system.products, system.manufacturer).registerProductCredential(
      productId,
      prodCredId,
    );
    const transferId = ethers.id('TRANSFER-001');
    await asSigner(system.custody, system.manufacturer).createTransfer(
      transferId,
      productId,
      system.distributor.address,
      20,
      now + 3_600,
      ethers.id('shipment'),
      'encrypted-shipment-cid',
    );
    expect(
      (await system.custody.getInventory(productId, system.manufacturer.address)).reserved,
    ).to.equal(20n);
    await asSigner(system.custody, system.distributor).confirmReceipt(
      transferId,
      20,
      2,
      1,
      ethers.id('receipt'),
      'encrypted-receipt-cid',
    );
    const receiverInventory = await system.custody.getInventory(
      productId,
      system.distributor.address,
    );
    expect(receiverInventory.available).to.equal(17n);
    expect(receiverInventory.damaged).to.equal(2n);
    expect(receiverInventory.rejected).to.equal(1n);
    await expect(
      asSigner(system.custody, system.distributor).confirmReceipt(
        transferId,
        20,
        0,
        0,
        ethers.id('duplicate'),
        '',
      ),
    ).to.be.revertedWithCustomError(system.custody, 'InvalidState');
  });

  describe('Product credentials', function () {
    async function productCredentialFixture() {
      const system = await deployFixture();
      await onboard(system, system.supplier, 2);
      await onboard(system, system.manufacturer, 3);
      await onboard(system, system.newCompany, 3);
      const expiry = (await networkHelpers.time.latest()) + 86_400;
      const register = (signer: typeof system.manufacturer, label: string, type: number) =>
        asSigner(system.credentials, signer).registerCredential(
          ethers.id(label),
          ethers.id(`hash:${label}`),
          'encrypted-cid',
          system.retailer.address,
          type,
          expiry,
        );
      return { ...system, register };
    }
    const permission = ethers.id('ISSUE_PRODUCT_CREDENTIAL');

    it('advertises Product credential support to the API', async function () {
      const { credentials } = await networkHelpers.loadFixture(productCredentialFixture);
      expect(await credentials.productCredentialPolicy()).to.equal(1n);
    });

    it('accepts each credential type only from the permitted issuer role', async function () {
      const system = await networkHelpers.loadFixture(productCredentialFixture);
      const { credentials, supplier, manufacturer, stranger, register } = system;
      await register(manufacturer, 'product', 4);
      expect(await credentials.isCredentialValid(ethers.id('product'))).to.equal(true);
      expect(await credentials.credentialTypeOf(ethers.id('product'))).to.equal(4n);
      await register(supplier, 'evidence', 3);
      expect(await credentials.isCredentialValid(ethers.id('evidence'))).to.equal(true);
      for (const [signer, type] of [
        [supplier, 4],
        [stranger, 4],
        [manufacturer, 2],
        [manufacturer, 3],
      ] as const)
        await expect(register(signer, 'refused', type)).to.be.revertedWithCustomError(
          credentials,
          'Unauthorized',
        );
    });

    it('blocks a denied or suspended Manufacturer and invalidates its credential on suspension', async function () {
      const system = await networkHelpers.loadFixture(productCredentialFixture);
      const { credentials, stakeholders, manufacturer, register } = system;
      await register(manufacturer, 'product', 4);
      await stakeholders.setPersonalPermission(manufacturer.address, permission, 2);
      await expect(register(manufacturer, 'denied', 4)).to.be.revertedWithCustomError(
        credentials,
        'Unauthorized',
      );
      await stakeholders.setPersonalPermission(manufacturer.address, permission, 0);
      await stakeholders.suspendStakeholder(manufacturer.address, ethers.id('review'));
      await expect(register(manufacturer, 'suspended', 4)).to.be.revertedWithCustomError(
        credentials,
        'Unauthorized',
      );
      expect(await credentials.isCredentialValid(ethers.id('product'))).to.equal(false);
    });

    it('lets only the permitted issuer manage its Product credential', async function () {
      const system = await networkHelpers.loadFixture(productCredentialFixture);
      const { credentials, stakeholders, manufacturer, newCompany, register } = system;
      await register(manufacturer, 'product', 4);
      const revoke = (signer: typeof manufacturer) =>
        asSigner(credentials, signer).revokeCredential(ethers.id('product'), ethers.id('reason'));
      await expect(revoke(newCompany)).to.be.revertedWithCustomError(credentials, 'InvalidState');
      // The ingredient permission must not stand in for the product permission.
      await stakeholders.setPersonalPermission(
        manufacturer.address,
        ethers.id('ISSUE_INGREDIENT_CREDENTIAL'),
        1,
      );
      await stakeholders.setPersonalPermission(manufacturer.address, permission, 2);
      await expect(revoke(manufacturer)).to.be.revertedWithCustomError(credentials, 'InvalidState');
      await stakeholders.setPersonalPermission(manufacturer.address, permission, 0);
      await revoke(manufacturer);
      expect(await credentials.isCredentialValid(ethers.id('product'))).to.equal(false);
    });

    it('refuses a wallet that holds the permission without the Manufacturer role', async function () {
      const system = await networkHelpers.loadFixture(productCredentialFixture);
      const { credentials, stakeholders, admin, supplier, register } = system;
      await stakeholders.setPersonalPermission(supplier.address, permission, 1);
      for (const signer of [admin, supplier])
        await expect(register(signer, 'refused', 4)).to.be.revertedWithCustomError(
          credentials,
          'Unauthorized',
        );
    });

    it('keeps an administrator suspension and revocation out of the issuer control', async function () {
      const system = await networkHelpers.loadFixture(productCredentialFixture);
      const { credentials, manufacturer, register } = system;
      await register(manufacturer, 'product', 4);
      const id = ethers.id('product');
      await credentials.suspendCredential(id, ethers.id('review'));
      expect(await credentials.isCredentialValid(id)).to.equal(false);
      await expect(
        asSigner(credentials, manufacturer).reactivateCredential(id),
      ).to.be.revertedWithCustomError(credentials, 'InvalidState');
      await credentials.revokeCredential(id, ethers.id('reason'));
      expect((await credentials.getCredential(id)).status).to.equal(3n);
    });

    it('keeps the issuer from revoking past an administrator suspension and records who revoked', async function () {
      const system = await networkHelpers.loadFixture(productCredentialFixture);
      const { credentials, stakeholders, manufacturer, supplier, register } = system;
      const reason = ethers.id('reason');
      // Product (type 4) and Ingredient (type 2) share the rule.
      await stakeholders.setPersonalPermission(
        supplier.address,
        ethers.id('ISSUE_INGREDIENT_CREDENTIAL'),
        1,
      );
      for (const [issuer, name, type] of [
        [manufacturer, 'product', 4],
        [supplier, 'ingredient', 2],
      ] as const) {
        await register(issuer, name, type);
        const id = ethers.id(name);
        await credentials.suspendCredential(id, reason);
        await expect(
          asSigner(credentials, issuer).revokeCredential(id, reason),
        ).to.be.revertedWithCustomError(credentials, 'InvalidState');
        await credentials.revokeCredential(id, reason);
        expect(await credentials.administratorRevoked(id)).to.equal(true);
      }
      await register(manufacturer, 'own', 4);
      const own = ethers.id('own');
      await asSigner(credentials, manufacturer).suspendCredential(own, reason);
      await asSigner(credentials, manufacturer).revokeCredential(own, reason);
      expect(await credentials.administratorRevoked(own)).to.equal(false);
      await register(manufacturer, 'direct', 4);
      await credentials.revokeCredential(ethers.id('direct'), reason);
      expect(await credentials.administratorRevoked(ethers.id('direct'))).to.equal(true);
    });

    it('reads a Product credential as invalid after its issuer is suspended or changes role', async function () {
      const system = await networkHelpers.loadFixture(productCredentialFixture);
      const { credentials, stakeholders, manufacturer, register } = system;
      await register(manufacturer, 'product', 4);
      const id = ethers.id('product');
      await stakeholders.suspendStakeholder(manufacturer.address, ethers.id('review'));
      expect(await credentials.isCredentialValid(id)).to.equal(false);
      await stakeholders.reactivateStakeholder(manufacturer.address);
      expect(await credentials.isCredentialValid(id)).to.equal(true);
      const requestId = ethers.id('manufacturer-role-change');
      await asSigner(stakeholders, manufacturer).submitRoleChange(
        requestId,
        4,
        ethers.id('evidence'),
        'cid',
      );
      await stakeholders.approveRoleChange(
        requestId,
        ethers.id('replacement'),
        'cid',
        (await networkHelpers.time.latest()) + 3600,
      );
      expect(await credentials.isCredentialValid(id)).to.equal(false);
    });
  });
});
