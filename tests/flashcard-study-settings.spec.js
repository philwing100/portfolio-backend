// T-017: per-deck study settings (flashcard_sets.study_settings, e.g. prompt_side).
const { test, expect } = require('@playwright/test');
const { signAccessToken, resetDb, dbState } = require('./support/helpers');

const USER = { id: 1, email: 'a@example.com' };
const OTHER = { id: 2, email: 'b@example.com' };
const headers = (user = USER) => ({ authorization: `Bearer ${signAccessToken(user)}` });

async function createSet(request, body, user = USER) {
  const res = await request.post('/api/flashcards/sets', { headers: headers(user), data: { title: 'Deck', ...body } });
  return { res, set: res.ok() ? (await res.json()).data : null };
}
async function addCard(request, setId, term, definition) {
  const res = await request.post(`/api/flashcards/sets/${setId}/cards`, { headers: headers(), data: { term, definition } });
  expect(res.ok()).toBeTruthy();
}

test.beforeEach(async ({ request }) => { await resetDb(request); });

test('a new deck has no study settings unless given; prompt_side is stored', async ({ request }) => {
  const { set: plain } = await createSet(request, {});
  expect(plain.study_settings).toEqual({});

  const { res, set } = await createSet(request, { study_settings: { prompt_side: 'definition' } });
  expect(res.status()).toBe(201);
  expect(set.study_settings).toEqual({ prompt_side: 'definition' });

  const got = await (await request.get(`/api/flashcards/sets/${set.set_id}`, { headers: headers() })).json();
  expect(got.data.study_settings).toEqual({ prompt_side: 'definition' });
});

test('bad study_settings are rejected with 400 and nothing is created', async ({ request }) => {
  for (const study_settings of [{ prompt_side: 'front' }, { prompt_side: 3 }, { speech_rate: 2 }, 'definition', [], null]) {
    const { res } = await createSet(request, { study_settings });
    expect(res.status(), JSON.stringify(study_settings)).toBe(400);
  }
  expect((await dbState(request)).flashcard_sets).toHaveLength(0);
});

test('PUT merges study_settings: omitted = unchanged, null = back to default, unknown stored keys kept', async ({ request }) => {
  const { set } = await createSet(request, {});
  const put = (data) => request.put(`/api/flashcards/sets/${set.set_id}`, { headers: headers(), data: { title: 'Deck 2', ...data } });

  let res = await put({ study_settings: { prompt_side: 'definition' } });
  expect((await res.json()).data.study_settings).toEqual({ prompt_side: 'definition' });

  res = await put({}); // other fields only
  const body = (await res.json()).data;
  expect(body.title).toBe('Deck 2');
  expect(body.study_settings).toEqual({ prompt_side: 'definition' });

  // a key from some later version survives updates of other keys
  await request.post('/__test/flashcards/raw-study-settings', { data: { set_id: set.set_id, study_settings: { prompt_side: 'definition', future_key: 'x' } } });
  res = await put({ study_settings: { prompt_side: null } });
  expect((await res.json()).data.study_settings).toEqual({ future_key: 'x' });

  res = await put({ study_settings: { prompt_side: 'sideways' } });
  expect(res.status()).toBe(400);
});

test("another user's deck: PUT is 404 and its settings are untouched", async ({ request }) => {
  const { set } = await createSet(request, { study_settings: { prompt_side: 'term' } });
  const res = await request.put(`/api/flashcards/sets/${set.set_id}`, {
    headers: headers(OTHER), data: { title: 'Mine now', study_settings: { prompt_side: 'definition' } },
  });
  expect(res.status()).toBe(404);
  expect((await dbState(request)).flashcard_sets[0].study_settings).toEqual({ prompt_side: 'term' });
});

test('deck lists carry each deck\'s study_settings', async ({ request }) => {
  const { set: a } = await createSet(request, { title: 'A', study_settings: { prompt_side: 'definition' } });
  const { set: b } = await createSet(request, { title: 'B' });

  const list = (await (await request.get('/api/flashcards/sets', { headers: headers() })).json()).data;
  expect(Object.fromEntries(list.map((s) => [s.set_id, s.study_settings]))).toEqual({ [a.set_id]: { prompt_side: 'definition' }, [b.set_id]: {} });

  const root = (await (await request.get('/api/flashcards/folders/root', { headers: headers() })).json()).data;
  expect(root.sets.find((s) => s.set_id === a.set_id).study_settings).toEqual({ prompt_side: 'definition' });
  expect(root.sets.find((s) => s.set_id === b.set_id).study_settings).toEqual({});
});

test('mixed-deck card lists carry each card\'s deck settings as set_study_settings', async ({ request }) => {
  const folder = (await (await request.post('/api/flashcards/folders', { headers: headers(), data: { title: 'F' } })).json()).data;
  const { set: a } = await createSet(request, { title: 'A', folder_id: folder.folder_id, study_settings: { prompt_side: 'definition' } });
  const { set: b } = await createSet(request, { title: 'B', folder_id: folder.folder_id });
  await addCard(request, a.set_id, 'Osmosis', 'Water moving across a membrane');
  await addCard(request, b.set_id, 'Latency', 'Delay before a response');

  const bySide = (rows) => Object.fromEntries(rows.map((r) => [r.term, r.set_study_settings]));
  const expected = { Osmosis: { prompt_side: 'definition' }, Latency: {} };

  const all = (await (await request.get('/api/flashcards/cards/all', { headers: headers() })).json()).data;
  expect(bySide(all)).toEqual(expected);

  const study = (await (await request.get('/api/flashcards/study', { headers: headers() })).json()).data;
  expect(bySide([...study.due, ...study.new])).toEqual(expected);

  const inFolder = (await (await request.get(`/api/flashcards/study/folder/${folder.folder_id}`, { headers: headers() })).json()).data;
  expect(bySide([...inFolder.due, ...inFolder.new])).toEqual(expected);
});

test('before the migration is applied, decks still load and save (settings are just missing)', async ({ request }) => {
  const { set } = await createSet(request, {});
  await addCard(request, set.set_id, 'Catalyst', 'Speeds up a reaction');
  await request.post('/__test/flashcards/missing-migration', { data: { on: true } });

  const list = await request.get('/api/flashcards/sets', { headers: headers() });
  expect(list.status()).toBe(200);
  expect((await list.json()).data[0].study_settings).toBeUndefined();
  expect((await request.get('/api/flashcards/folders/root', { headers: headers() })).status()).toBe(200);
  expect((await request.get('/api/flashcards/cards/all', { headers: headers() })).status()).toBe(200);

  const put = await request.put(`/api/flashcards/sets/${set.set_id}`, {
    headers: headers(), data: { title: 'Renamed', study_settings: { prompt_side: 'definition' } },
  });
  expect(put.status()).toBe(200);
  expect((await put.json()).data.title).toBe('Renamed');
  const created = await createSet(request, { title: 'New', study_settings: { prompt_side: 'term' } });
  expect(created.res.status()).toBe(201);
});
