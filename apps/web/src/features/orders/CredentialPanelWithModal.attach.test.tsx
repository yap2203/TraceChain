// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { CredentialAttachmentPanel } from './OptionalCompanyVcSection';

afterEach(cleanup);

it.each([
  ['REVOKED', 1],
  ['EXPIRED', 1],
  ['ACTIVE', 0],
] as const)('offers a replacement attach for a %s reference: %i', (credentialStatus, count) => {
  render(
    <CredentialAttachmentPanel
      actor="0xabc"
      items={[
        {
          id: 'company',
          credentialType: 'COMPANY_ROLE',
          wallet: '0xabc',
          attached: true,
          credentialStatus,
          canAttach: true,
        },
      ]}
      onAttachCompanyRole={() => {}}
    />,
  );
  expect(screen.queryAllByRole('switch')).toHaveLength(count);
});
