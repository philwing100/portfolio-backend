// T-022: flashcard REST API (routes/flashcards.js) against the in-memory database
// (tests/support/mock-db-flashcards.js): sets, cards, reviews, study sessions, folders, ownership.
const crypto = require('crypto');
const { test, expect } = require('@playwright/test');
const { signAccessToken, resetDb, dbState } = require('./support/helpers');

const USER = { id: 1, email: 'a@example.com' };
const OTHER = { id: 2, email: 'b@example.com' };
const headers = (user = USER) => ({ authorization: `Bearer ${signAccessToken(user)}` });

const utcToday = () => new Date().toISOString().slice(0, 10);
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const sha = (term, definition) => crypto.createHash('sha256').update(`${term}|${definition}`).digest('hex');
/** The due date the server computes for `n` days (local date + n, printed as UTC). */
const serverDueIn = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

/** Small client: api(request, user).get(url) -> { status, body } */
function api(request, user = USER) {
  const call = (method) => async (url, data) => {
    const res = await request[method](`/api/flashcards${url}`, { headers: headers(user), ...(data !== undefined ? { data } : {}) });
    let body = null;
    try { body = await res.json(); } catch { /* no body */ }
    return { status: res.status(), body, data: body && body.data };
  };
  return { get: call('get'), post: call('post'), put: call('put'), patch: call('patch'), del: call('delete') };
}

// Builders (like Anki's NoteAdder / DeckAdder): one line per deck.
async function deck(request, title, cards = [], extra = {}, user = USER) {
  const a = api(request, user);
  const set = (await a.post('/sets', { title, ...extra })).data;
  let rows = [];
  if (cards.length) {
    const res = await a.post(`/sets/${set.set_id}/cards`, cards.map(([term, definition]) => ({ term, definition })));
    rows = Array.isArray(res.data) ? res.data : [res.data];
  }
  return { ...set, cards: rows };
}
async function folder(request, title, parent = null, user = USER) {
  return (await api(request, user).post('/folders', { title, parent_folder_id: parent })).data;
}
/** Put a card into a given SM-2 state (test-only route). */
async function setCardState(request, cardId, fields) {
  const res = await request.post('/__test/flashcards/card-state', { data: { card_id: cardId, ...fields } });
  expect(res.ok()).toBeTruthy();
}
const due = (request, card) => setCardState(request, card.card_id, { repetitions: 2, interval_days: 6, due_date: addDays(utcToday(), -1) });
const notDue = (request, card) => setCardState(request, card.card_id, { repetitions: 1, interval_days: 1, due_date: addDays(utcToday(), 3) });
const terms = (rows) => rows.map((r) => r.term).sort();

test.beforeEach(async ({ request }) => { await resetDb(request); });

test.describe('sets', () => {
  test('create, list with counts, read with cards, rename, delete (cards go too)', async ({ request }) => {
    const a = api(request);
    const created = await a.post('/sets', { title: 'Biology', description: '{"options":{"newPerDay":5}}', tags: ['bio'] });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({ title: 'Biology', tags: ['bio'], folder_id: null, user_id: 1 });
    const id = created.data.set_id;
    await a.post(`/sets/${id}/cards`, [{ term: 'Osmosis', definition: 'Water across a membrane' }, { term: 'ATP', definition: 'Energy currency' }]);

    const list = await a.get('/sets');
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ set_id: id, card_count: 2, due_count: 0 });
    expect(list.body.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });

    const one = await a.get(`/sets/${id}`);
    expect(one.data.title).toBe('Biology');
    expect(terms(one.data.cards)).toEqual(['ATP', 'Osmosis']);

    const renamed = await a.put(`/sets/${id}`, { title: 'Cell biology' });
    expect(renamed.data.title).toBe('Cell biology');

    expect((await a.del(`/sets/${id}`)).status).toBe(200);
    expect((await a.get(`/sets/${id}`)).status).toBe(404);
    const db = await dbState(request);
    expect(db.flashcard_sets).toHaveLength(0);
    expect(db.flashcard_cards).toHaveLength(0);
  });

  test('validation: title required, bad ids are 404, bad folder_id filter is 400', async ({ request }) => {
    const a = api(request);
    expect((await a.post('/sets', {})).status).toBe(400);
    const s = await deck(request, 'Deck');
    expect((await a.put(`/sets/${s.set_id}`, { title: '' })).status).toBe(400);
    expect((await a.get('/sets/not-a-uuid')).status).toBe(404);
    expect((await a.get(`/sets/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await a.put(`/sets/${crypto.randomUUID()}`, { title: 'x' })).status).toBe(404);
    expect((await a.del(`/sets/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await a.get('/sets?folder_id=nope')).status).toBe(400);
  });

  test('pagination and folder filter on the set list', async ({ request }) => {
    const f = await folder(request, 'F');
    for (const t of ['A', 'B', 'C']) await deck(request, t);
    await deck(request, 'In folder', [], { folder_id: f.folder_id });
    const a = api(request);

    const page1 = await a.get('/sets?page=1&limit=2');
    expect(page1.data.map((s) => s.title)).toEqual(['A', 'B']);
    expect(page1.body.pagination).toEqual({ page: 1, limit: 2, total: 4, totalPages: 2 });
    const page2 = await a.get('/sets?page=2&limit=2');
    expect(page2.data.map((s) => s.title)).toEqual(['C', 'In folder']);
    const inFolder = await a.get(`/sets?folder_id=${f.folder_id}`);
    expect(inFolder.data.map((s) => s.title)).toEqual(['In folder']);
    expect(inFolder.body.pagination.total).toBe(1);
  });

  test('bulk create parses the delimiters and skips incomplete lines', async ({ request }) => {
    const a = api(request);
    const res = await a.post('/sets/bulk', { title: 'Animals', content: 'dog\tA domesticated animal\ncat\tA small feline\nno delimiter here\n\t\nfox\t ' });
    expect(res.status).toBe(201);
    expect(res.data.cards.map((c) => [c.term, c.definition])).toEqual([['dog', 'A domesticated animal'], ['cat', 'A small feline']]);
    expect(res.data.cards[0].content_hash).toBe(sha('dog', 'A domesticated animal'));

    const custom = await a.post('/sets/bulk', { title: 'Custom', content: 'a::1;;b::2', termDelimiter: '::', defDelimiter: ';;' });
    expect(custom.data.cards.map((c) => c.term)).toEqual(['a', 'b']);

    expect((await a.post('/sets/bulk', { title: 'Empty', content: 'nothing usable' })).status).toBe(400);
    expect((await a.post('/sets/bulk', { title: 'No content' })).status).toBe(400);
    expect((await a.post('/sets/bulk', { content: 'a\tb' })).status).toBe(400);
  });

  // BUG (T-022): POST/PUT /sets accept any folder_id. create_flashcard_set / update_flashcard_set
  // (supabase/migrations/20260413000000_add_folder_nesting.sql) don't check that the folder belongs
  // to the user, while PATCH /sets/:id/move does (400 "Folder not found or not owned by user").
  // Low impact (single user; the other user doesn't see the set), but the checks are inconsistent.
  test.fixme("a set can't be put into another user's folder", async ({ request }) => {
    const theirs = await folder(request, 'Theirs', null, OTHER);
    const res = await api(request).post('/sets', { title: 'Sneaky', folder_id: theirs.folder_id });
    expect(res.status).toBe(400);
  });
});

test.describe('cards', () => {
  test('add one or many; each starts as a new card with a content hash', async ({ request }) => {
    const s = await deck(request, 'Deck');
    const a = api(request);
    const one = await a.post(`/sets/${s.set_id}/cards`, { term: 'Latency', definition: 'Delay before a response' });
    expect(one.status).toBe(201);
    expect(one.data).toMatchObject({
      term: 'Latency', set_id: s.set_id, content_hash: sha('Latency', 'Delay before a response'),
      ease_factor: '2.50', interval_days: 0, repetitions: 0,
    });

    const many = await a.post(`/sets/${s.set_id}/cards`, [
      { term: 'Jitter', definition: 'Variation in latency' },
      { term: 'No definition' },
      { term: 'Throughput', definition: 'Work per unit of time' },
    ]);
    expect(many.status).toBe(201);
    expect(many.data.map((c) => c.term)).toEqual(['Jitter', 'Throughput']); // incomplete card skipped

    for (const bad of [{}, [], [{ term: 'x' }], { definition: 'y' }]) {
      expect((await a.post(`/sets/${s.set_id}/cards`, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await a.post(`/sets/${crypto.randomUUID()}/cards`, { term: 'a', definition: 'b' })).status).toBe(404);
    expect((await dbState(request)).flashcard_cards).toHaveLength(3);
  });

  test('editing the text resets the schedule; saving the same text keeps it', async ({ request }) => {
    const s = await deck(request, 'Deck', [['Osmosis', 'Water across a membrane']]);
    const card = s.cards[0];
    const a = api(request);
    await a.post(`/cards/${card.card_id}/review`, { grade: 4 });
    await a.post(`/cards/${card.card_id}/review`, { grade: 5 });

    const same = await a.put(`/cards/${card.card_id}`, { term: 'Osmosis', definition: 'Water across a membrane' });
    expect(same.data).toMatchObject({ repetitions: 2, interval_days: 6 });

    const edited = await a.put(`/cards/${card.card_id}`, { term: 'Osmosis', definition: 'Water moving across a semi-permeable membrane' });
    expect(edited.status).toBe(200);
    expect(edited.data).toMatchObject({ repetitions: 0, interval_days: 0, ease_factor: '2.50', due_date: utcToday() });
    expect(edited.data.content_hash).toBe(sha('Osmosis', 'Water moving across a semi-permeable membrane'));

    expect((await a.put(`/cards/${card.card_id}`, { term: 'Osmosis' })).status).toBe(400);
    expect((await a.put('/cards/not-a-uuid', { term: 'a', definition: 'b' })).status).toBe(404);
  });

  test('delete a card', async ({ request }) => {
    const s = await deck(request, 'Deck', [['A', '1'], ['B', '2']]);
    const a = api(request);
    expect((await a.del(`/cards/${s.cards[0].card_id}`)).status).toBe(200);
    expect((await a.del(`/cards/${s.cards[0].card_id}`)).status).toBe(404);
    expect(terms((await a.get(`/sets/${s.set_id}`)).data.cards)).toEqual(['B']);
  });
});

test.describe('review', () => {
  test('invalid grades are rejected and nothing is stored', async ({ request }) => {
    const s = await deck(request, 'Deck', [['A', '1']]);
    const url = `/cards/${s.cards[0].card_id}/review`;
    for (const grade of [undefined, null, -1, 6, 2.5, '4', 'good']) {
      expect((await api(request).post(url, { grade })).status, String(grade)).toBe(400);
    }
    expect((await dbState(request)).flashcard_cards[0].repetitions).toBe(0);
    expect((await api(request).post(`/cards/${crypto.randomUUID()}/review`, { grade: 4 })).status).toBe(404);
  });

  test('stores and returns the SM-2 result: Good, Good, Good = 1, 6, 15 days', async ({ request }) => {
    const s = await deck(request, 'Deck', [['A', '1']]);
    const id = s.cards[0].card_id;
    const expected = [[1, 1], [6, 2], [15, 3]];
    for (const [interval, reps] of expected) {
      const before = serverDueIn(interval);
      const res = await api(request).post(`/cards/${id}/review`, { grade: 4 });
      expect(res.status).toBe(200);
      expect(res.data).toMatchObject({ interval_days: interval, repetitions: reps, ease_factor: 2.5 });
      expect([before, serverDueIn(interval)]).toContain(res.data.due_date);
      const stored = (await dbState(request)).flashcard_cards[0];
      expect(stored).toMatchObject({ interval_days: interval, repetitions: reps, due_date: res.data.due_date });
      expect(stored.last_reviewed).toBeTruthy();
    }
  });

  test('a failed card goes back to the new pile (repetitions 0), not the due list', async ({ request }) => {
    const s = await deck(request, 'Deck', [['A', '1']]);
    const id = s.cards[0].card_id;
    await api(request).post(`/cards/${id}/review`, { grade: 5 });
    const failed = await api(request).post(`/cards/${id}/review`, { grade: 1 });
    expect(failed.data).toMatchObject({ repetitions: 0, interval_days: 1, ease_factor: 2.6 });
    const study = (await api(request).get('/study')).data;
    expect(study.due).toEqual([]);
    expect(terms(study.new)).toEqual(['A']);
  });
});

test.describe('study sessions', () => {
  test('/study: due cards plus new cards; not-due cards and other users\' cards are left out', async ({ request }) => {
    const s = await deck(request, 'Mine', [['Due', '1'], ['Later', '2'], ['New 1', '3'], ['New 2', '4'], ['New 3', '5']]);
    await due(request, s.cards[0]);
    await notDue(request, s.cards[1]);
    const theirs = await deck(request, 'Theirs', [['Their due', 'x'], ['Their new', 'y']], {}, OTHER);
    await due(request, theirs.cards[0]);

    const study = (await api(request).get('/study')).data;
    expect(terms(study.due)).toEqual(['Due']);
    expect(study.due[0]).toMatchObject({ card_type: 'review', set_title: 'Mine', set_id: s.set_id });
    expect(study.new.map((c) => c.term)).toEqual(['New 1', 'New 2', 'New 3']); // oldest first
    expect(study.new.every((c) => c.card_type === 'new')).toBe(true);

    const limited = (await api(request).get('/study?new_limit=2')).data;
    expect(terms(limited.due)).toEqual(['Due']); // the limit is for new cards only
    expect(limited.new.map((c) => c.term)).toEqual(['New 1', 'New 2']);
  });

  test('/study new_limit: default 20, numbers honoured, junk = default', async ({ request }) => {
    await deck(request, 'Big', Array.from({ length: 25 }, (_, i) => [`T${i}`, `D${i}`]));
    const count = async (q) => (await api(request).get(`/study${q}`)).data.new.length;
    const cases = [['', 20], ['?new_limit=3', 3], ['?new_limit=25', 25], ['?new_limit=500', 25], ['?new_limit=abc', 20], ['?new_limit=-4', 0]];
    for (const [q, n] of cases) expect(await count(q), q || '(none)').toBe(n);
  });

  // BUG (T-022): new_limit=0 can't turn new cards off: `parseInt('0') || 20` falls back to the
  // default 20 (routes/flashcards.js /study and /study/folder/:id). Expected: no new cards.
  test.fixme('/study?new_limit=0 returns no new cards', async ({ request }) => {
    await deck(request, 'Deck', [['A', '1'], ['B', '2']]);
    expect((await api(request).get('/study?new_limit=0')).data.new).toEqual([]);
  });

  test('/study?tags= keeps decks with any of the tags', async ({ request }) => {
    await deck(request, 'Bio', [['Cell', '1']], { tags: ['bio', 'science'] });
    await deck(request, 'Net', [['Packet', '2']], { tags: ['net'] });
    await deck(request, 'Untagged', [['Loose', '3']]);
    const study = async (q) => terms((await api(request).get(`/study${q}`)).data.new);
    expect(await study('?tags=bio')).toEqual(['Cell']);
    expect(await study('?tags=net,science')).toEqual(['Cell', 'Packet']);
    expect(await study('?tags=%20,')).toEqual(['Cell', 'Loose', 'Packet']); // blank tags = no filter
    expect(await study('?tags=none')).toEqual([]);
  });

  test('/study/folder/:id covers the folder and every subfolder, nothing else', async ({ request }) => {
    const lang = await folder(request, 'Languages');
    const spanish = await folder(request, 'Spanish', lang.folder_id);
    const verbs = await folder(request, 'Verbs', spanish.folder_id);
    const other = await folder(request, 'Other');
    const a = await deck(request, 'Phrases', [['Hello', 'Hola']], { folder_id: lang.folder_id });
    await deck(request, 'Ser', [['To be', 'Ser']], { folder_id: verbs.folder_id });
    await deck(request, 'Elsewhere', [['Stack', 'LIFO']], { folder_id: other.folder_id });
    await deck(request, 'Root', [['Root card', 'x']]);
    await due(request, a.cards[0]);

    const res = await api(request).get(`/study/folder/${lang.folder_id}`);
    expect(res.status).toBe(200);
    expect(terms(res.data.due)).toEqual(['Hello']);
    expect(terms(res.data.new)).toEqual(['To be']);

    const sub = (await api(request).get(`/study/folder/${spanish.folder_id}?new_limit=5`)).data;
    expect(terms([...sub.due, ...sub.new])).toEqual(['To be']);

    const empty = await folder(request, 'Empty');
    expect((await api(request).get(`/study/folder/${empty.folder_id}`)).data).toEqual({ due: [], new: [] });
  });

  test('/study/folder/:id: unknown, malformed or another user\'s folder is 404', async ({ request }) => {
    const theirs = await folder(request, 'Theirs', null, OTHER);
    await deck(request, 'Their deck', [['Secret', 's']], { folder_id: theirs.folder_id }, OTHER);
    for (const id of [theirs.folder_id, crypto.randomUUID(), 'not-a-uuid']) {
      expect((await api(request).get(`/study/folder/${id}`)).status, id).toBe(404);
    }
  });

  test('/cards/all: every card with its deck title and folder; optional pagination', async ({ request }) => {
    const f = await folder(request, 'F');
    await deck(request, 'A', [['a1', '1'], ['a2', '2']], { folder_id: f.folder_id });
    const b = await deck(request, 'B', [['b1', '3']]);
    await notDue(request, b.cards[0]);
    await deck(request, 'Theirs', [['t1', 'x']], {}, OTHER);

    const all = await api(request).get('/cards/all');
    expect(terms(all.data)).toEqual(['a1', 'a2', 'b1']);
    expect(all.data.find((c) => c.term === 'a1')).toMatchObject({ set_title: 'A', folder_id: f.folder_id });
    expect(all.body.pagination).toBeUndefined();

    const p1 = await api(request).get('/cards/all?page=1&limit=2');
    expect(p1.data).toHaveLength(2);
    expect(p1.body.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 });
    expect((await api(request).get('/cards/all?page=2&limit=2')).data).toHaveLength(1);
  });
});

test.describe('folders', () => {
  test('create (nested), list, tree, one-level view, rename, recolour', async ({ request }) => {
    const a = api(request);
    const top = await folder(request, '  Languages  ');
    expect(top).toMatchObject({ title: 'Languages', color: '#4CAF50', parent_folder_id: null });
    const child = await folder(request, 'Spanish', top.folder_id);
    expect(child.parent_folder_id).toBe(top.folder_id);
    await deck(request, 'Phrases', [['Hello', 'Hola']], { folder_id: child.folder_id });
    await deck(request, 'Loose');

    expect((await a.get('/folders')).data.map((f) => f.title)).toEqual(['Languages', 'Spanish']);

    const tree = (await a.get('/folders/tree')).data;
    expect(tree.folders.map((f) => f.title)).toEqual(['Languages']);
    expect(tree.folders[0].subfolders.map((f) => f.title)).toEqual(['Spanish']);
    expect(tree.folders[0].subfolders[0].sets.map((s) => [s.title, s.card_count])).toEqual([['Phrases', 1]]);
    expect(tree.unorganised_sets.map((s) => s.title)).toEqual(['Loose']);

    const root = (await a.get('/folders/root')).data;
    expect(root.folder).toBeNull();
    expect(root.subfolders.map((f) => f.title)).toEqual(['Languages']);
    expect(root.sets.map((s) => s.title)).toEqual(['Loose']);
    const view = (await a.get(`/folders/${top.folder_id}`)).data;
    expect(view.folder.title).toBe('Languages');
    expect(view.subfolders.map((f) => f.title)).toEqual(['Spanish']);
    expect(view.sets).toEqual([]);

    const renamed = await a.put(`/folders/${top.folder_id}`, { title: 'Langs', color: '#123456' });
    expect(renamed.data).toMatchObject({ title: 'Langs', color: '#123456', parent_folder_id: null });
    const kept = await a.put(`/folders/${top.folder_id}`, { color: '#654321' }); // title kept
    expect(kept.data).toMatchObject({ title: 'Langs', color: '#654321' });

    expect((await a.post('/folders', { title: '   ' })).status).toBe(400);
    expect((await a.put(`/folders/${top.folder_id}`, {})).status).toBe(400);
  });

  test('moving: reparent, back to top level, and cycles are refused', async ({ request }) => {
    const a = api(request);
    const x = await folder(request, 'X');
    const y = await folder(request, 'Y', x.folder_id);
    const z = await folder(request, 'Z', y.folder_id);

    expect((await a.patch(`/folders/${x.folder_id}/move`, { parent_folder_id: z.folder_id })).status).toBe(400); // into own subtree
    expect((await a.patch(`/folders/${x.folder_id}/move`, { parent_folder_id: x.folder_id })).status).toBe(400); // itself
    expect((await a.put(`/folders/${x.folder_id}`, { parent_folder_id: y.folder_id })).status).toBe(400);
    expect((await a.patch(`/folders/${x.folder_id}/move`, {})).status).toBe(400); // key required

    const moved = await a.patch(`/folders/${z.folder_id}/move`, { parent_folder_id: null });
    expect(moved.data).toMatchObject({ title: 'Z', parent_folder_id: null });
    const back = await a.put(`/folders/${z.folder_id}`, { parent_folder_id: x.folder_id });
    expect(back.data.parent_folder_id).toBe(x.folder_id);

    const s = await deck(request, 'Deck');
    expect((await a.patch(`/sets/${s.set_id}/move`, { folder_id: y.folder_id })).data.folder_id).toBe(y.folder_id);
    expect((await a.patch(`/sets/${s.set_id}/move`, { folder_id: null })).data.folder_id).toBeNull();
    expect((await a.patch(`/sets/${s.set_id}/move`, {})).status).toBe(400);
    expect((await a.patch(`/sets/${s.set_id}/move`, { folder_id: 'nope' })).status).toBe(400);
  });

  test('deleting a folder moves its subfolders and decks to the top level', async ({ request }) => {
    const a = api(request);
    const parent = await folder(request, 'Parent');
    const child = await folder(request, 'Child', parent.folder_id);
    const s = await deck(request, 'Deck', [['A', '1']], { folder_id: parent.folder_id });

    expect((await a.del(`/folders/${parent.folder_id}`)).status).toBe(200);
    expect((await a.del(`/folders/${parent.folder_id}`)).status).toBe(404);
    const db = await dbState(request);
    expect(db.flashcard_folders.map((f) => [f.title, f.parent_folder_id])).toEqual([['Child', null]]);
    expect(db.flashcard_sets.find((x) => x.set_id === s.set_id).folder_id).toBeNull();
    expect(db.flashcard_cards).toHaveLength(1); // decks and cards are kept
    expect(child.folder_id).toBeTruthy();
  });
});

test.describe('ownership', () => {
  test("another user's sets, cards and folders are 404 everywhere and stay unchanged", async ({ request }) => {
    const mineFolder = await folder(request, 'Mine');
    const s = await deck(request, 'Mine', [['Secret', 'Answer']], { folder_id: mineFolder.folder_id });
    const card = s.cards[0];
    const before = await dbState(request);
    const o = api(request, OTHER);

    const attempts = [
      ['get', `/sets/${s.set_id}`],
      ['put', `/sets/${s.set_id}`, { title: 'Mine now' }],
      ['del', `/sets/${s.set_id}`],
      ['patch', `/sets/${s.set_id}/move`, { folder_id: null }],
      ['post', `/sets/${s.set_id}/cards`, { term: 'Planted', definition: 'x' }],
      ['put', `/cards/${card.card_id}`, { term: 'Changed', definition: 'x' }],
      ['del', `/cards/${card.card_id}`],
      ['post', `/cards/${card.card_id}/review`, { grade: 5 }],
      ['get', `/folders/${mineFolder.folder_id}`],
      ['put', `/folders/${mineFolder.folder_id}`, { title: 'Mine now' }],
      ['patch', `/folders/${mineFolder.folder_id}/move`, { parent_folder_id: null }],
      ['del', `/folders/${mineFolder.folder_id}`],
      ['get', `/study/folder/${mineFolder.folder_id}`],
    ];
    for (const [method, url, body] of attempts) {
      expect((await o[method](url, body)).status, `${method} ${url}`).toBe(404);
    }
    // Their own folder can't be hung under mine either
    const theirs = await folder(request, 'Theirs', null, OTHER);
    expect((await o.patch(`/folders/${theirs.folder_id}/move`, { parent_folder_id: mineFolder.folder_id })).status).toBe(400);
    expect((await o.post('/folders', { title: 'Child', parent_folder_id: mineFolder.folder_id })).status).toBe(400);

    // Lists for the other user are empty
    expect((await o.get('/sets')).data).toEqual([]);
    expect((await o.get('/cards/all')).data).toEqual([]);
    expect((await o.get('/study')).data).toEqual({ due: [], new: [] });

    const after = await dbState(request);
    const strip = (db) => ({ sets: db.flashcard_sets, cards: db.flashcard_cards, folders: db.flashcard_folders.filter((f) => f.user_id === 1) });
    expect(strip(after)).toEqual(strip(before));
  });

  test('requests without a token are refused', async ({ request }) => {
    for (const url of ['/api/flashcards/sets', '/api/flashcards/study', '/api/flashcards/folders/tree']) {
      expect([401, 403]).toContain((await request.get(url)).status());
    }
  });
});
