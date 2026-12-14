import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDatasetIds, readDatasetIds } from '../../src/lib/dataset-filter';
import { _resetFlagsCache } from '../../src/lib/db/feature-flags';

test('dataset scope accepts the previous single ID and rejects malformed explicit selections', () => {
  assert.deepEqual(readDatasetIds(new URLSearchParams('datasetId=A')), ['A']);
  assert.deepEqual(readDatasetIds(new URLSearchParams('datasetIds=A&datasetIds=B&datasetIds=A')), ['A', 'B']);
  assert.equal(readDatasetIds(new URLSearchParams('datasetIds=')), null);
  assert.equal(readDatasetIds(new URLSearchParams('datasetId=A&datasetId=B')), null);
  for (const value of [[], ['A', ''], ['A', 3], 'A', null]) {
    assert.equal(parseDatasetIds(undefined, value), null);
  }
  assert.equal(parseDatasetIds('A', ['B']), null);
  assert.equal(parseDatasetIds(undefined, undefined), undefined);
});

test('two datasets share one ordered pool across pages and divide it between two Sales', async t => {
  const previousModules = process.env.PG_ENABLED_MODULES;
  const previousUrl = process.env.DATABASE_URL;
  const previousPrisma = globalThis.__prisma;
  process.env.PG_ENABLED_MODULES = 'crm';
  process.env.DATABASE_URL = 'postgresql://fixture.invalid/crm';
  _resetFlagsCache();
  t.after(() => {
    if (previousModules === undefined) delete process.env.PG_ENABLED_MODULES;
    else process.env.PG_ENABLED_MODULES = previousModules;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    _resetFlagsCache();
    globalThis.__prisma = previousPrisma;
  });

  const customerIds = Array.from({ length: 32 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`);
  const memberships = { A: customerIds.slice(0, 16), B: customerIds.slice(10, 30), C: customerIds.slice(30) };
  const dbFixture = {
    campaignMembership: { async findMany() { return []; } },
    privateGroupCustomer: { async findMany() { return []; } },
    customerDatasetMembership: {
      async findMany({ where }: { where: { dataset_id: string | { in: string[] } } }) {
        const scope = typeof where.dataset_id === 'string' ? [where.dataset_id] : where.dataset_id.in;
        return scope.flatMap(id => (memberships[id as keyof typeof memberships] ?? []).map(customer_id => ({ customer_id })));
      },
    },
    khachHang: {
      async findMany({ where }: { where: { nguon?: string } }) {
        return customerIds.filter(id => !where.nguon || (where.nguon === 'Marketing' && id !== 'C01')).map(id_khach_hang => ({ id_khach_hang }));
      },
    },
  };
  globalThis.__prisma = dbFixture as unknown as typeof globalThis.__prisma;
  const { planDistribution, previewCustomerRangeCampaignStatus, resolveCustomerIdsByFilter, resolveCustomerIdsByRange } = await import('../../src/lib/crm-funnel/campaign');

  const scope = { datasetIds: ['A', 'B'], nguon: 'Marketing' };
  const submitIds = await resolveCustomerIdsByFilter(scope);
  assert.deepEqual(submitIds, customerIds.slice(1, 30));
  const pageTwoScope = { ...scope, from: 21, to: 29 };
  assert.deepEqual(await previewCustomerRangeCampaignStatus(pageTwoScope), {
    data: { count: 9, inCampaign: 0, inPrivateGroup: 0, notInCampaign: 9 },
  });
  assert.deepEqual(await resolveCustomerIdsByRange(pageTwoScope), { customerIds: submitIds.slice(20) });
  assert.equal((await resolveCustomerIdsByFilter({ datasetId: 'A' })).length, 16);
  assert.deepEqual(await resolveCustomerIdsByFilter({ datasetIds: ['unknown'] }), []);

  const northSale = { id_nhan_vien: 'S1', ho_ten: 'Sale Bắc', phong_KD: 'Phòng Bắc' };
  const southSale = { id_nhan_vien: 'S2', ho_ten: 'Sale Nam', phong_KD: 'Phòng Nam' };
  const plan = planDistribution({ customerIds: submitIds, telesales: [northSale, southSale], mode: 'round_robin' });
  assert.equal(plan.length, 29);
  assert.equal(plan.filter(row => row.telesale_id === 'S1').length, 15);
  assert.equal(plan.filter(row => row.telesale_id === 'S2').length, 14);
});
