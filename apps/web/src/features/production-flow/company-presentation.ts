import type { CompanyIdentityProofMaterial } from './production-flow.api';
import { createWalletPresentation } from './wallet-presentation';
import { submitProductionTransaction } from './production-flow.transaction';
import { WALLET_REPLACEMENT_REQUIRED } from './legacy-credential';

/** Called only by an explicit sharing approval, after preview. */
export async function signCompanyPresentation(
  material: CompanyIdentityProofMaterial,
  claims: string[],
) {
  if (!material.walletContext || !material.sdJwt) throw new Error(WALLET_REPLACEMENT_REQUIRED);
  const presentation = await createWalletPresentation(
    material.sdJwt,
    claims,
    material.walletContext,
  );
  if (material.bindingTransaction)
    await submitProductionTransaction(material.bindingTransaction, material.walletContext.holder);
  return presentation;
}
