import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { network } from 'hardhat';

async function findArtifacts(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await findArtifacts(full)));
    } else if (entry.name.endsWith('.json') && !entry.name.endsWith('.dbg.json')) {
      results.push(full);
    }
  }
  return results;
}

async function main() {
  const artifactsRoot = join(process.cwd(), 'artifacts', 'contracts');
  const files = await findArtifacts(artifactsRoot);
  console.log('=== COMPILED ARTIFACT BYTECODE SIZES ===');
  console.log(
    'Contract | RuntimeBytes | MarginEIP170(24576) | InitcodeBytes | MarginEIP3860(49152)',
  );
  for (const file of files.sort()) {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const runtimeHex: string = raw.deployedBytecode || '0x';
    const initHex: string = raw.bytecode || '0x';
    const runtimeBytes = runtimeHex.length > 2 ? (runtimeHex.length - 2) / 2 : 0;
    const initBytes = initHex.length > 2 ? (initHex.length - 2) / 2 : 0;
    if (runtimeBytes === 0 && initBytes === 0) continue;
    const rel = relative(artifactsRoot, file);
    console.log(
      `${raw.contractName} (${rel}) | ${runtimeBytes} | ${24576 - runtimeBytes} | ${initBytes} | ${49152 - initBytes}`,
    );
  }

  const { ethers } = await network.create();
  const [admin] = await ethers.getSigners();

  async function deploy(name: string, ...args: unknown[]) {
    const factory = await ethers.getContractFactory(name, admin);
    const contract = await factory.deploy(...args);
    const tx = contract.deploymentTransaction();
    const receipt = tx ? await tx.wait() : null;
    const gas = receipt?.gasUsed ?? 0n;
    const addr = await contract.getAddress();
    const code = await ethers.provider.getCode(addr);
    const deployedBytes = code.length > 2 ? (code.length - 2) / 2 : 0;
    console.log(`DEPLOY ${name}: address=${addr} gas=${gas} onchainRuntimeBytes=${deployedBytes}`);
    return { contract, gas, addr };
  }

  console.log('\n=== ISOLATED LOCAL DEPLOYMENT ===');
  let totalDeployGas = 0n;
  const stakeholders = await deploy('StakeholderRegistry', admin.address);
  totalDeployGas += stakeholders.gas;
  const credentials = await deploy('CredentialRegistry', stakeholders.addr);
  totalDeployGas += credentials.gas;
  const companyProofs = await deploy('CompanyProofRegistry', stakeholders.addr);
  totalDeployGas += companyProofs.gas;

  const cfgCredTx = await (stakeholders.contract as any).configureCredentialRegistry(
    credentials.addr,
  );
  const cfgCredRec = await cfgCredTx.wait();
  totalDeployGas += cfgCredRec.gasUsed;
  console.log(`CALL StakeholderRegistry.configureCredentialRegistry gas=${cfgCredRec.gasUsed}`);

  const evidence = await deploy('EvidenceRegistry', stakeholders.addr, credentials.addr);
  totalDeployGas += evidence.gas;
  const ingredients = await deploy('IngredientRegistry', stakeholders.addr, credentials.addr);
  totalDeployGas += ingredients.gas;

  const cfgIngTx = await (evidence.contract as any).configureIngredientRegistry(ingredients.addr);
  const cfgIngRec = await cfgIngTx.wait();
  totalDeployGas += cfgIngRec.gasUsed;
  console.log(`CALL EvidenceRegistry.configureIngredientRegistry gas=${cfgIngRec.gasUsed}`);

  const products = await deploy(
    'ProductRegistry',
    stakeholders.addr,
    ingredients.addr,
    evidence.addr,
  );
  totalDeployGas += products.gas;

  const cfgProdTx = await (ingredients.contract as any).configureProductRegistry(products.addr);
  const cfgProdRec = await cfgProdTx.wait();
  totalDeployGas += cfgProdRec.gasUsed;
  console.log(`CALL IngredientRegistry.configureProductRegistry gas=${cfgProdRec.gasUsed}`);

  const custody = await deploy('CustodyTransfer', stakeholders.addr, products.addr);
  totalDeployGas += custody.gas;

  const orders = await deploy(
    'SupplyChainOrders',
    stakeholders.addr,
    ingredients.addr,
    products.addr,
    evidence.addr,
    custody.addr,
  );
  totalDeployGas += orders.gas;

  const cfgOrdersIngTx = await (ingredients.contract as any).configureSupplyOrders(orders.addr);
  const cfgOrdersIngRec = await cfgOrdersIngTx.wait();
  totalDeployGas += cfgOrdersIngRec.gasUsed;
  console.log(`CALL IngredientRegistry.configureSupplyOrders gas=${cfgOrdersIngRec.gasUsed}`);

  const cfgOrdersCustTx = await (custody.contract as any).configureSupplyOrders(orders.addr);
  const cfgOrdersCustRec = await cfgOrdersCustTx.wait();
  totalDeployGas += cfgOrdersCustRec.gasUsed;
  console.log(`CALL CustodyTransfer.configureSupplyOrders gas=${cfgOrdersCustRec.gasUsed}`);

  const ordersAny = orders.contract as any;
  const custodyAny = custody.contract as any;
  const ingDelAddr = await ordersAny.ingredientDelivery();
  const prodDelAddr = await custodyAny.productDelivery();
  for (const [label, cAddr] of [
    ['IngredientDelivery (child of SupplyChainOrders)', ingDelAddr],
    ['ProductDelivery (child of CustodyTransfer)', prodDelAddr],
  ]) {
    const code = await ethers.provider.getCode(cAddr);
    const bytes = code.length > 2 ? (code.length - 2) / 2 : 0;
    console.log(`CHILD ${label}: address=${cAddr} onchainRuntimeBytes=${bytes}`);
  }

  const custodyOfferRegistry = await deploy(
    'CustodyOfferRegistry',
    stakeholders.addr,
    ingredients.addr,
    products.addr,
    orders.addr,
    ingDelAddr,
    custody.addr,
  );
  totalDeployGas += custodyOfferRegistry.gas;

  console.log(`\nTOTAL SUITE DEPLOY + WIRING GAS: ${totalDeployGas}`);
  console.log(`supplierManagementPolicy=${await ordersAny.supplierManagementPolicy()}`);
  console.log(
    `companyBrandingPolicy=${await (stakeholders.contract as any).companyBrandingPolicy()}`,
  );
  console.log(`locationMetadataPolicy=${await ordersAny.locationMetadataPolicy()}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
