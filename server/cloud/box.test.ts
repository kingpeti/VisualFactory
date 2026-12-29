import { expect, it, vi } from 'vitest';
import { upstashBoxes } from './box.ts';

let status = 'running';
vi.mock('@upstash/box', async (original) => ({ ...(await original<object>()), Box: { get: async () => ({ getStatus: async () => ({ status }) }) } }));

it('says there is no such Box for one that Upstash still lists as deleted', async () => {
  const api = upstashBoxes('some-key');
  expect(await api.get('box-1')).toMatchObject({ id: 'box-1', status: 'running' });
  status = 'deleted';
  expect(await api.get('box-1')).toBeNull();
});
