import { id } from 'ethers';

const INVALID_INPUT = id('InvalidInput()').slice(0, 10);

/** The registries revert this for an unknown ID. Any other failed read, empty data included, is an outage. */
export function isUnknownRecord(error: unknown) {
  const failure = error as { data?: string; info?: { error?: { data?: string } } };
  return (failure?.data ?? failure?.info?.error?.data) === INVALID_INPUT;
}
