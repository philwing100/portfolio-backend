// T-018: pre-rendered card audio (routes/cardAudio.js, mock tables in support/mock-db-card-audio.js).
const { test, expect } = require('@playwright/test');
const { resetDb, signAccessToken } = require('./support/helpers');

const ALICE = signAccessToken({ id: 1, email: 'alice@example.com' });
const BOB = signAccessToken({ id: 2, email: 'bob@example.com' });
const auth = (token) => ({ authorization: token });

/** A small valid-looking Ogg Opus body ("OggS" + padding). */
const ogg = (size = 2000, fill = 1) => Buffer.concat([Buffer.from('OggS'), Buffer.alloc(size - 4, fill)]);
/** An MP3-looking body (ID3 tag). */
const mp3 = (size = 1500) => Buffer.concat([Buffer.from('ID3'), Buffer.alloc(size - 3, 2)]);

async function seedDeck(request, cards, userId = 1) {
  const res = await request.post('/__test/card-audio/deck', { data: { user_id: userId, cards } });
  expect(res.ok()).toBeTruthy();
  return res.json();
}

const status = async (request, setId, token = ALICE, voice) => {
  const res = await request.get(`/api/card-audio/sets/${setId}${voice ? `?voice=${voice}` : ''}`, { headers: auth(token) });
  return { status: res.status(), body: await res.json() };
};

const upload = async (request, { cardId, side = 'term', voice = 'af_heart', hash, body = ogg(), type = 'audio/ogg', token = ALICE }) => {
  const q = hash === undefined ? '' : `?content_hash=${hash}`;
  const res = await request.put(`/api/card-audio/cards/${cardId}/${side}/${voice}${q}`, {
    headers: { ...auth(token), 'content-type': type }, data: body,
  });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status(), body: json };
};

const CARDS = [
  { term: 'Mitochondria', definition: 'The organelle that produces most of the cell\'s ATP.' },
  { term: 'Idempotent', definition: 'Same effect whether applied once or many times.' },
];

test.beforeEach(async ({ request }) => { await resetDb(request); });

test('status lists every card side as missing for a fresh deck', async ({ request }) => {
  const deck = await seedDeck(request, CARDS);
  const { status: code, body } = await status(request, deck.set_id);
  expect(code).toBe(200);
  expect(body.data.voice).toBe('af_heart');
  expect(body.data.cards).toHaveLength(2);
  expect(body.data.cards[0]).toMatchObject({ card_id: deck.cards[0].card_id, term: 'Mitochondria', content_hash: deck.cards[0].content_hash, clips: {} });
  expect(body.data.summary).toMatchObject({ cards: 2, clips_total: 4, clips_missing: 4, clips_current: 0, clips_outdated: 0, bytes: 0 });
  expect(body.data.usage).toEqual({ clips: 0, bytes: 0 });
});

test('upload, list and fetch a clip; re-upload replaces it', async ({ request }) => {
  const deck = await seedDeck(request, CARDS);
  const [c1] = deck.cards;
  const up = await upload(request, { cardId: c1.card_id, side: 'term', hash: c1.content_hash, body: ogg(3000) });
  expect(up.status).toBe(201);
  expect(up.body.data).toMatchObject({ card_id: c1.card_id, side: 'term', voice: 'af_heart', mime: 'audio/ogg', bytes: 3000 });
  expect((await upload(request, { cardId: c1.card_id, side: 'definition', hash: c1.content_hash, body: mp3(1500), type: 'audio/mpeg' })).status).toBe(201);

  const { body } = await status(request, deck.set_id);
  expect(body.data.cards[0].clips.term).toMatchObject({ content_hash: c1.content_hash, mime: 'audio/ogg', bytes: 3000, current: true });
  expect(body.data.cards[0].clips.definition).toMatchObject({ mime: 'audio/mpeg', bytes: 1500, current: true });
  expect(body.data.summary).toMatchObject({ clips_current: 2, clips_missing: 2, bytes: 4500 });
  expect(body.data.usage).toEqual({ clips: 2, bytes: 4500 });

  const get = await request.get(`/api/card-audio/cards/${c1.card_id}/term/af_heart`, { headers: auth(ALICE) });
  expect(get.status()).toBe(200);
  expect(get.headers()['content-type']).toBe('audio/ogg');
  expect(get.headers()['x-content-hash']).toBe(c1.content_hash);
  expect(get.headers()['x-clip-current']).toBe('1');
  expect(get.headers()['cache-control']).toContain('no-cache');
  const bytes = await get.body();
  expect(bytes.length).toBe(3000);
  expect(bytes.toString('latin1', 0, 4)).toBe('OggS');

  // Conditional GET and the hash-pinned (immutable) URL.
  const etag = get.headers().etag;
  const again = await request.get(`/api/card-audio/cards/${c1.card_id}/term/af_heart`, { headers: { ...auth(ALICE), 'if-none-match': etag } });
  expect(again.status()).toBe(304);
  const pinned = await request.get(`/api/card-audio/cards/${c1.card_id}/term/af_heart?content_hash=${c1.content_hash}`, { headers: auth(ALICE) });
  expect(pinned.headers()['cache-control']).toContain('immutable');

  // Re-upload replaces the row (one clip per card/side/voice).
  expect((await upload(request, { cardId: c1.card_id, side: 'term', hash: c1.content_hash, body: ogg(2500, 9) })).status).toBe(201);
  const clips = await (await request.get('/__test/card-audio/clips')).json();
  expect(clips.filter((c) => c.card_id === c1.card_id && c.side === 'term')).toHaveLength(1);
  expect((await status(request, deck.set_id)).body.data.usage).toEqual({ clips: 2, bytes: 4000 });
});

test('voices are separate: another voice sees its own clips only', async ({ request }) => {
  const deck = await seedDeck(request, CARDS);
  const [c1] = deck.cards;
  await upload(request, { cardId: c1.card_id, hash: c1.content_hash });
  expect((await status(request, deck.set_id, ALICE, 'af_heart')).body.data.summary.clips_current).toBe(1);
  const other = await status(request, deck.set_id, ALICE, 'bm_george');
  expect(other.body.data.voice).toBe('bm_george');
  expect(other.body.data.summary).toMatchObject({ clips_current: 0, clips_missing: 4 });
  expect((await request.get(`/api/card-audio/cards/${c1.card_id}/term/bm_george`, { headers: auth(ALICE) })).status()).toBe(404);
});

test('editing a card makes its clips outdated (stale upload refused) and deleting it removes them', async ({ request }) => {
  const deck = await seedDeck(request, CARDS);
  const [c1, c2] = deck.cards;
  for (const c of deck.cards) {
    for (const side of ['term', 'definition']) {
      expect((await upload(request, { cardId: c.card_id, side, hash: c.content_hash })).status).toBe(201);
    }
  }
  expect((await status(request, deck.set_id)).body.data.summary).toMatchObject({ clips_current: 4, clips_missing: 0 });

  // Edit card 1: the trigger prunes its old clips, so the next prepare re-renders both sides.
  const edited = await (await request.post('/__test/card-audio/edit-card', {
    data: { card_id: c1.card_id, term: 'Mitochondrion', definition: CARDS[0].definition },
  })).json();
  let s = (await status(request, deck.set_id)).body.data;
  expect(s.cards[0].content_hash).toBe(edited.content_hash);
  expect(s.cards[0].clips).toEqual({});
  expect(s.summary).toMatchObject({ clips_current: 2, clips_missing: 2 });

  // A clip rendered from the old text is refused.
  const stale = await upload(request, { cardId: c1.card_id, hash: c1.content_hash });
  expect(stale.status).toBe(409);
  expect(stale.body.error).toBe('stale');
  expect((await upload(request, { cardId: c1.card_id, hash: edited.content_hash })).status).toBe(201);

  // Delete card 2: its clips go with it (cascade).
  await request.post('/__test/card-audio/delete-card', { data: { card_id: c2.card_id } });
  s = (await status(request, deck.set_id)).body.data;
  expect(s.cards.map((c) => c.card_id)).toEqual([c1.card_id]);
  const clips = await (await request.get('/__test/card-audio/clips')).json();
  expect(clips.some((c) => c.card_id === c2.card_id)).toBe(false);
  expect((await request.get(`/api/card-audio/cards/${c2.card_id}/term/af_heart`, { headers: auth(ALICE) })).status()).toBe(404);
});

test('outdated clips are reported (current=false) when they were not pruned', async ({ request }) => {
  // Staleness is also checked at read time, e.g. for clips the prune trigger never saw.
  const deck = await seedDeck(request, CARDS);
  const [c1] = deck.cards;
  await upload(request, { cardId: c1.card_id, side: 'term', hash: c1.content_hash });
  await upload(request, { cardId: c1.card_id, side: 'definition', hash: c1.content_hash });
  await request.post('/__test/card-audio/edit-card', { data: { card_id: c1.card_id, term: 'X', definition: 'Y', prune: false } });
  const s = (await status(request, deck.set_id)).body.data;
  expect(s.cards[0].clips.term).toMatchObject({ content_hash: c1.content_hash, current: false });
  expect(s.summary).toMatchObject({ clips_outdated: 2, clips_current: 0, clips_missing: 2 });
  const get = await request.get(`/api/card-audio/cards/${c1.card_id}/term/af_heart`, { headers: auth(ALICE) });
  expect(get.status()).toBe(200);
  expect(get.headers()['x-clip-current']).toBe('0');
});

test('only the owner can list, upload, fetch or delete clips', async ({ request }) => {
  const deck = await seedDeck(request, CARDS, 1);
  const [c1] = deck.cards;
  await upload(request, { cardId: c1.card_id, hash: c1.content_hash });

  expect((await status(request, deck.set_id, BOB)).status).toBe(404);
  expect((await upload(request, { cardId: c1.card_id, side: 'definition', hash: c1.content_hash, token: BOB })).status).toBe(404);
  expect((await request.get(`/api/card-audio/cards/${c1.card_id}/term/af_heart`, { headers: auth(BOB) })).status()).toBe(404);
  expect((await request.delete(`/api/card-audio/sets/${deck.set_id}`, { headers: auth(BOB) })).status()).toBe(404);
  expect((await request.get(`/api/card-audio/cards/${c1.card_id}/term/af_heart`)).status()).toBe(401);
  expect((await (await request.get('/api/card-audio/usage', { headers: auth(BOB) })).json()).data).toEqual({ clips: 0, bytes: 0 });

  // Owner still has it; owner can delete the deck's clips.
  expect((await request.get(`/api/card-audio/cards/${c1.card_id}/term/af_heart`, { headers: auth(ALICE) })).status()).toBe(200);
  const del = await request.delete(`/api/card-audio/sets/${deck.set_id}`, { headers: auth(ALICE) });
  expect((await del.json()).data.deleted).toBe(1);
  expect((await status(request, deck.set_id)).body.data.summary.clips_missing).toBe(4);
});

test('upload validation: side, voice, hash, type, size and content', async ({ request }) => {
  const deck = await seedDeck(request, CARDS);
  const [c1] = deck.cards;
  const h = c1.content_hash;
  expect((await upload(request, { cardId: c1.card_id, side: 'back', hash: h })).status).toBe(400);
  expect((await upload(request, { cardId: c1.card_id, voice: 'Heart!', hash: h })).status).toBe(400);
  expect((await upload(request, { cardId: c1.card_id })).status).toBe(400); // no content_hash
  expect((await upload(request, { cardId: c1.card_id, hash: 'abc' })).status).toBe(400);
  expect((await upload(request, { cardId: c1.card_id, hash: h, type: 'audio/wav' })).status).toBe(415);
  expect((await upload(request, { cardId: c1.card_id, hash: h, type: 'application/json', body: { a: 1 } })).status).toBe(415);
  expect((await upload(request, { cardId: c1.card_id, hash: h, body: Buffer.alloc(1000, 0) })).status).toBe(400); // not Ogg
  expect((await upload(request, { cardId: c1.card_id, hash: h, body: ogg(4000), type: 'audio/mpeg' })).status).toBe(400); // mismatch
  const big = await upload(request, { cardId: c1.card_id, hash: h, body: ogg(200 * 1024 + 1) });
  expect(big.status).toBe(413);
  expect((await upload(request, { cardId: c1.card_id, hash: h, body: ogg(200 * 1024) })).status).toBe(201); // limit is inclusive
  expect((await upload(request, { cardId: 'not-a-uuid', hash: h })).status).toBe(404);
  expect((await upload(request, { cardId: '00000000-0000-4000-8000-000000000000', hash: h })).status).toBe(404);
  expect((await request.get(`/api/card-audio/sets/${deck.set_id}?voice=x`, { headers: auth(ALICE) })).status()).toBe(400);
  expect((await request.get('/api/card-audio/sets/not-a-uuid', { headers: auth(ALICE) })).status()).toBe(404);
  // Codec parameters on the content type are fine.
  expect((await upload(request, { cardId: c1.card_id, side: 'definition', hash: h, type: 'audio/ogg; codecs=opus' })).status).toBe(201);
});

test('JSON routes keep working next to the raw upload route', async ({ request }) => {
  // The raw parser is scoped to the upload route; the app-wide express.json is unchanged.
  const res = await request.post('/api/lists', {
    headers: auth(ALICE), data: { action: 'createList', data: JSON.stringify({ parent_page: 'dashboard', date: '2026-12-06', lists: [] }) },
  });
  expect(res.ok()).toBeTruthy();
});

// ── T-022: gaps ────────────────────────────────────────────────────────────
test('deleting one voice keeps the other voices\' clips', async ({ request }) => {
  const deck = await seedDeck(request, CARDS);
  const [c1, c2] = deck.cards;
  await upload(request, { cardId: c1.card_id, hash: c1.content_hash, voice: 'af_heart', body: ogg(1000) });
  await upload(request, { cardId: c2.card_id, hash: c2.content_hash, voice: 'af_heart', body: ogg(1000) });
  await upload(request, { cardId: c1.card_id, hash: c1.content_hash, voice: 'bm_george', body: ogg(3000) });

  expect((await request.delete(`/api/card-audio/sets/${deck.set_id}?voice=Not-A-Voice`, { headers: auth(ALICE) })).status()).toBe(400);
  const del = await request.delete(`/api/card-audio/sets/${deck.set_id}?voice=af_heart`, { headers: auth(ALICE) });
  expect((await del.json()).data.deleted).toBe(2);

  expect((await status(request, deck.set_id, ALICE, 'af_heart')).body.data.summary.clips_current).toBe(0);
  expect((await status(request, deck.set_id, ALICE, 'bm_george')).body.data.summary.clips_current).toBe(1);
  const usage = await (await request.get('/api/card-audio/usage', { headers: auth(ALICE) })).json();
  expect(usage.data).toEqual({ clips: 1, bytes: 3000 });
});

test('a clip URL is immutable only when content_hash names the stored rendering', async ({ request }) => {
  const deck = await seedDeck(request, CARDS);
  const [c1] = deck.cards;
  await upload(request, { cardId: c1.card_id, hash: c1.content_hash });
  const edited = await (await request.post('/__test/card-audio/edit-card', {
    data: { card_id: c1.card_id, term: 'Mitochondrion', definition: CARDS[0].definition, prune: false },
  })).json();
  const url = `/api/card-audio/cards/${c1.card_id}/term/af_heart`;

  const byNewHash = await request.get(`${url}?content_hash=${edited.content_hash}`, { headers: auth(ALICE) });
  expect(byNewHash.status()).toBe(200); // the old clip is still served, marked outdated
  expect(byNewHash.headers()['x-clip-current']).toBe('0');
  expect(byNewHash.headers()['cache-control']).toContain('no-cache');

  const byOldHash = await request.get(`${url}?content_hash=${c1.content_hash.toUpperCase()}`, { headers: auth(ALICE) });
  expect(byOldHash.headers()['cache-control']).toContain('immutable');
  expect(byOldHash.headers()['x-content-hash']).toBe(c1.content_hash);
});
