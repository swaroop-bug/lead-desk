import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('1. digest includes late-night IST leads regardless of server TZ', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-12-23T03:30:00.000Z') }); // 09:00 IST
  // Lead created at 2026-12-22 23:30 IST = 2026-12-22 18:00:00.000Z
  t.db
    .prepare("INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)")
    .run('Late Lead', 'late@mail.example', 'Hi', '2026-12-22T18:00:00.000Z');
  // Lead created at 2026-12-22 01:00 IST = 2026-12-21 19:30:00.000Z
  t.db
    .prepare("INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)")
    .run('Early Lead', 'early@mail.example', 'Hi', '2026-12-21T19:30:00.000Z');

  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.count, 2);
  await t.close();
});

test('2. stats leadsToday persists across app instances', async () => {
  const now = new Date('2026-12-23T06:00:00.000Z');
  const t1 = await startTestServer({ clock: () => now });
  await t1.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'Hi' },
  });
  // Simulate a second Lambda instance sharing the same database
  const { createApp } = await import('../server/app.js');
  const app2 = createApp({ db: t1.db, clock: () => now });
  const server2 = app2.listen(0);
  const port2 = server2.address().port;
  const res = await fetch(`http://localhost:${port2}/api/stats`);
  const body = await res.json();
  assert.equal(body.leadsToday, 1);
  server2.close();
  await t1.close();
});

test('3. listing leads uses a single query (no N+1)', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  for (let i = 0; i < 5; i++) {
    await t.request('/api/leads', {
      method: 'POST',
      body: { name: `Lead ${i}`, email: `l${i}@mail.example`, message: 'Hi' },
    });
  }
  const origPrepare = t.db.prepare.bind(t.db);
  let queryCount = 0;
  t.db.prepare = (sql) => {
    queryCount += 1;
    return origPrepare(sql);
  };
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 5);
  // 1 query for currentUser + 1 query for leads list = 2
  assert.ok(queryCount <= 2, `Expected <= 2 queries, got ${queryCount}`);
  await t.close();
});

test('4. sales manager only sees sales team leads, not accounts', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Sales Lead', email: 's@mail.example', message: 'Hi', team: 'sales' },
  });
  const accountsRes = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Hi', team: 'accounts' },
  });
  const res = await t.request('/api/leads', { userId: 2 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].name, 'Sales Lead');

  const detailRes = await t.request(`/api/leads/${accountsRes.body.id}`, { userId: 2 });
  assert.equal(detailRes.status, 404);
  await t.close();
});

test('5. notes created before migration 003 have content backfilled', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const leadRes = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'Hi' },
  });
  // Simulate a pre-003 note where body was set and content was NULL
  t.db
    .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, NULL)')
    .run(leadRes.body.id, 1, 'Legacy note');
  // Re-run backfill SQL from 004_backfill_notes_content.sql
  t.db.exec('UPDATE notes SET content = body WHERE content IS NULL;');
  const detail = await t.request(`/api/leads/${leadRes.body.id}`, { userId: 1 });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.notes.length, 1);
  assert.equal(detail.body.notes[0].text, 'Legacy note');
  await t.close();
});

test('6. duplicate submission_id does not create duplicate lead or email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Double Tap',
    email: 'dt@mail.example',
    message: 'Hi',
    submission_id: 'sub-123',
  };
  const r1 = await t.request('/api/leads', { method: 'POST', body: payload });
  const r2 = await t.request('/api/leads', { method: 'POST', body: payload });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 200);
  assert.equal(r1.body.id, r2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});
