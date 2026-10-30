import type { ProductCore } from '@/platform/database/product-core';
import type { ContainerMarker } from './storage';
import { attestSyntheticAccount, verifySyntheticAccount } from './condition';

let mockMarker: ContainerMarker;
let mockPrincipal = 'synthetic-principal';
let mockEnabled = false;
const mockQuery = jest.fn();
jest.mock('@/platform/backend', () => ({
  backendUrl: 'http://127.0.0.1:4490',
  backendSession: {
    getSnapshot: () => ({ session: { principal: mockPrincipal } }),
    connection: async () => ({ session: { principal: mockPrincipal }, client: { query: mockQuery }, isCurrent: () => true }),
  },
  hashText: async (text: string) => `test-digest:${text}`,
}));
jest.mock('../../../snapback/generated/api', () => ({ api: { changes: {} } }));
jest.mock('@/core/domain/queries', () => ({ getSyncSummary: async () => ({ ok: true, value: { enabled: mockEnabled } }) }));
jest.mock('./storage', () => ({ readMarker: async () => mockMarker, saveMarker: (marker: ContainerMarker) => { mockMarker = marker; } }));
const core = {} as ProductCore;

beforeEach(() => {
  mockMarker = { fixture: 'test', deviceId: 'synthetic-device', addedChecks: 0, state: 'ready' };
  mockPrincipal = 'synthetic-principal';
  mockEnabled = false;
  mockQuery.mockReset().mockResolvedValue({ complete: true, data: [] });
});

it('requires explicit new-account attestation and verifies the remote stream again before first enable', async () => {
  await expect(verifySyntheticAccount(core, true)).rejects.toThrow('attestation');
  await attestSyntheticAccount(core);
  await verifySyntheticAccount(core, true);
  expect(mockMarker.accountProof?.kind).toBe('operator-attested-new-synthetic-account');
  expect(mockMarker.accountProof?.remoteCount).toBe(0);
  expect(mockQuery).toHaveBeenCalledTimes(2);
});

it('refuses nonempty, incomplete, or denied remote streams', async () => {
  for (const result of [{ complete: true, data: [{}] }, { complete: false, data: [] }, { denied: { code: 'denied' } }]) {
    mockQuery.mockResolvedValueOnce(result);
    await expect(attestSyntheticAccount(core)).rejects.toThrow('empty');
    expect(mockMarker.accountProof).toBeUndefined();
  }
});

it('refuses account switches and attestation after sync has already been enabled', async () => {
  await attestSyntheticAccount(core);
  mockPrincipal = 'another-principal';
  await expect(verifySyntheticAccount(core, true)).rejects.toThrow('attestation');
  mockEnabled = true;
  await expect(attestSyntheticAccount(core)).rejects.toThrow('before first enable');
});
