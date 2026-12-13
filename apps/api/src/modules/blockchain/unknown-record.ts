import { id } from 'ethers';

const INVALID_INPUT = id('InvalidInput()').slice(0, 10);
const APPLICATION_NOT_FOUND = id('ApplicationNotFound(bytes32)').slice(0, 10);

/** The registries revert these for an unknown ID. Any other failed read, empty data included, is an outage. */
export function isUnknownRecord(error: unknown) {
  const failure = error as { data?: string; info?: { error?: { data?: string } } };
  const data = failure?.data ?? failure?.info?.error?.data;
  return data === INVALID_INPUT || Boolean(data?.startsWith(APPLICATION_NOT_FOUND));
}
