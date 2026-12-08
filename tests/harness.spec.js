// Smoke tests proving the harness runs the real app against the in-memory database.
const { test, expect } = require('@playwright/test');
const { signAccessToken, resetDb, dbState } = require('./support/helpers');

test.beforeEach(async ({ request }) => { await resetDb(request); });

test('protected routes reject requests without a token', async ({ request }) => {
  const res = await request.post('/api/lists', { data: { action: 'getList', params: {} } });
  expect(res.status()).toBe(401);
});

test('lists round-trip through the mock database with a valid token', async ({ request }) => {
  const headers = { authorization: signAccessToken({ id: 7, email: 'a@b.c' }) };
  const lists = [{ title: 'Today', color: '#fff', items: [{ textString: 'hello' }] }];

  const save = await request.post('/api/lists', {
    headers,
    data: { action: 'createList', data: { parent_page: 'dashboard', date: '2026-12-06', lists } },
  });
  expect(save.status()).toBe(201);

  const load = await request.post('/api/lists', {
    headers,
    data: { action: 'getList', params: { parent_page: 'dashboard', date: '2026-12-06' } },
  });
  expect((await load.json()).data.lists).toEqual(lists);
  expect((await dbState(request)).lists).toHaveLength(1);
});
