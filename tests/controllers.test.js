import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma, seedUsers, cleanup, createLead, addDocument, addApprovedDocument, TEST_PASSWORD, userId } from './helpers.mjs';

// ── HTTP harness: run the real app on an ephemeral port, talk to it over fetch ──
let server;
let base;

const request = async (method, path, { token, body } = {}) => {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON / empty body */
  }
  return { status: res.status, body: json };
};

const login = async (role) => {
  const r = await request('POST', '/api/auth/login', {
    body: { email: `${role.toLowerCase()}@test.local`, password: TEST_PASSWORD },
  });
  return r.body?.token;
};

const tokens = {};

before(async () => {
  await seedUsers();
  await cleanup();
  await prisma.pincode.deleteMany({});
  await prisma.pincode.createMany({
    data: [
      { pincode: '400001', officeName: 'Bazargate SO', district: 'MUMBAI', state: 'MAHARASHTRA' },
      { pincode: '110001', officeName: 'Connaught Place', district: 'NEW DELHI', state: 'DELHI' },
    ],
  });

  server = app.listen(0);
  await new Promise((res) => server.once('listening', res));
  base = `http://127.0.0.1:${server.address().port}`;

  tokens.admin = await login('ADMIN');
  tokens.sales = await login('SALES_USER');
  tokens.feasibility = await login('FEASIBILITY_USER');
  tokens.nocL2 = await login('NOC_L2_USER');
  tokens.nocL3 = await login('NOC_L3_USER');
  tokens.software = await login('SOFTWARE_USER');
  tokens.viewer = await login('VIEWER');
});

beforeEach(cleanup);

after(async () => {
  await cleanup();
  await prisma.pincode.deleteMany({});
  await new Promise((res) => server.close(res));
  await prisma.$disconnect();
});

// ── Health ───────────────────────────────────────────────────────────────────
test('GET /api/health → 200 ok', async () => {
  const r = await request('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ok');
});

// ── Auth ───────────────────────────────────────────────────────────────────
test('login with valid credentials → 200 + token + role', async () => {
  const r = await request('POST', '/api/auth/login', {
    body: { email: 'sales_user@test.local', password: TEST_PASSWORD },
  });
  assert.equal(r.status, 200);
  assert.ok(r.body.token, 'returns a token');
  assert.equal(r.body.user.role, 'SALES_USER');
});

test('login with wrong password → 401', async () => {
  const r = await request('POST', '/api/auth/login', {
    body: { email: 'sales_user@test.local', password: 'wrong' },
  });
  assert.equal(r.status, 401);
});

test('login with unknown email → 401', async () => {
  const r = await request('POST', '/api/auth/login', {
    body: { email: 'nobody@test.local', password: TEST_PASSWORD },
  });
  assert.equal(r.status, 401);
});

test('login with a non-string email → 400 (not a 500 crash)', async () => {
  const r = await request('POST', '/api/auth/login', { body: { email: 12345, password: 'x' } });
  assert.equal(r.status, 400);
});

test('reject with a non-string reason → 400 (not a 500 crash)', async () => {
  const lead = await createLead({ status: 'PENDING_APPROVAL' });
  const r = await request('POST', `/api/leads/${lead.id}/reject`, {
    token: tokens.admin,
    body: { reason: { note: 'bad' } },
  });
  assert.equal(r.status, 400);
});

test('login missing credentials → 400', async () => {
  const r = await request('POST', '/api/auth/login', { body: { email: 'x@test.local' } });
  assert.equal(r.status, 400);
});

test('login as a deactivated user → 401', async () => {
  const password = await bcrypt.hash(TEST_PASSWORD, 10);
  await prisma.user.upsert({
    where: { email: 'deactivated@test.local' },
    update: { isActive: false, password },
    create: { name: 'Deactivated', email: 'deactivated@test.local', password, role: 'SALES_USER', isActive: false },
  });
  const r = await request('POST', '/api/auth/login', {
    body: { email: 'deactivated@test.local', password: TEST_PASSWORD },
  });
  assert.equal(r.status, 401);
});

test('GET /api/auth/me with a token → 200 + current user', async () => {
  const r = await request('GET', '/api/auth/me', { token: tokens.sales });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.email, 'sales_user@test.local');
});

test('GET /api/auth/me without a token → 401', async () => {
  const r = await request('GET', '/api/auth/me');
  assert.equal(r.status, 401);
});

test('GET /api/auth/me with a garbage token → 401', async () => {
  const r = await request('GET', '/api/auth/me', { token: 'not.a.jwt' });
  assert.equal(r.status, 401);
});

// ── Role gating (requireRole) ────────────────────────────────────────────────
test('GET /api/users allowed for admin, forbidden for sales', async () => {
  const ok = await request('GET', '/api/users', { token: tokens.admin });
  assert.equal(ok.status, 200);

  const forbidden = await request('GET', '/api/users', { token: tokens.sales });
  assert.equal(forbidden.status, 403);
});

test('queue endpoints are gated to their owning role', async () => {
  const ok = await request('GET', '/api/leads/nocl2/queue', { token: tokens.nocL2 });
  assert.equal(ok.status, 200);

  const forbidden = await request('GET', '/api/leads/nocl2/queue', { token: tokens.sales });
  assert.equal(forbidden.status, 403);
});

test('protected endpoint without a token → 401', async () => {
  const r = await request('GET', '/api/leads/nocl2/queue');
  assert.equal(r.status, 401);
});

// ── Lead controller ──────────────────────────────────────────────────────────
const validLead = () => ({
  category: 'ISP',
  organizationName: 'Acme Telecom',
  email: 'ops@acme.test',
  contactPersonName: 'Ravi Kumar',
  phone: '9876543210',
  whatsappNumber: '9876543210',
  requirementDetails: { bandwidthMix: ['ILL'], bandwidthSpecs: { ILL: { value: 100, unit: 'MB' } } },
});

test('POST /api/leads (sales, valid) → 201 with a generated lead number', async () => {
  const r = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(r.status, 201);
  assert.match(r.body.data.leadNumber, /^OPC-\d{4}$/);
  assert.equal(r.body.data.status, 'NEW');
});

test('POST + PUT /api/leads stores the optional full address', async () => {
  const bare = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(bare.status, 201);
  assert.equal(bare.body.data.fullAddress, null);

  const updated = await request('PUT', `/api/leads/${bare.body.data.id}`, {
    token: tokens.sales,
    body: { ...validLead(), fullAddress: '4th Floor, Tower B, Andheri East, Mumbai 400069' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.fullAddress, '4th Floor, Tower B, Andheri East, Mumbai 400069');
});

test('POST /api/leads/bulk imports the full address column', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [{ ...validLead(), _sheet: 'ISP', _row: 2, fullAddress: 'Plot 7, MIDC, Pune' }] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, 1);
  const list = await request('GET', '/api/leads', { token: tokens.admin });
  assert.equal(list.body.items.find((l) => l.email === 'ops@acme.test').fullAddress, 'Plot 7, MIDC, Pune');
});

test('GET /api/leads search matches area, pincode and mobile', async () => {
  const me = userId('SALES_USER');
  await createLead({ assignedSalesId: me, organizationName: 'Zeta', area: 'Hinjewadi', pincode: '411057', phone: '9998887770', email: 'zeta@x.test' });
  await createLead({ assignedSalesId: me, organizationName: 'Other', area: 'Baner', pincode: '411045', phone: '9111111111', email: 'other@x.test' });

  const byArea = await request('GET', '/api/leads?search=Hinjewadi', { token: tokens.sales });
  assert.deepEqual(byArea.body.items.map((i) => i.organizationName), ['Zeta']);
  const byPin = await request('GET', '/api/leads?search=411057', { token: tokens.sales });
  assert.deepEqual(byPin.body.items.map((i) => i.organizationName), ['Zeta']);
  const byMobile = await request('GET', '/api/leads?search=9998887770', { token: tokens.sales });
  assert.deepEqual(byMobile.body.items.map((i) => i.organizationName), ['Zeta']);
});

test('GET /api/leads filters by created date range (inclusive)', async () => {
  const me = userId('SALES_USER');
  await createLead({ assignedSalesId: me, organizationName: 'Old', email: 'old@x.test', phone: '9000000001', createdAt: new Date('2020-01-01T00:00:00Z') });
  await createLead({ assignedSalesId: me, organizationName: 'Mid', email: 'mid@x.test', phone: '9000000002', createdAt: new Date('2026-06-15T10:00:00Z') });
  await createLead({ assignedSalesId: me, organizationName: 'End', email: 'end@x.test', phone: '9000000003', createdAt: new Date('2026-06-30T18:00:00Z') });
  await createLead({ assignedSalesId: me, organizationName: 'New', email: 'new@x.test', phone: '9000000004', createdAt: new Date('2026-08-14T00:00:00Z') });

  const r = await request('GET', '/api/leads?dateFrom=2026-06-01&dateTo=2026-06-30', { token: tokens.sales });
  assert.deepEqual(r.body.items.map((i) => i.organizationName).sort(), ['End', 'Mid']);
});

test('POST + PUT /api/leads persists the new area (area-name) field', async () => {
  const create = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), area: 'Andheri West' },
  });
  assert.equal(create.status, 201);
  assert.equal(create.body.data.area, 'Andheri West');

  const updated = await request('PUT', `/api/leads/${create.body.data.id}`, {
    token: tokens.sales,
    body: { ...validLead(), area: 'Bandra East' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.area, 'Bandra East');
});

test('POST /api/leads forbidden for a non-sales role → 403', async () => {
  const r = await request('POST', '/api/leads', { token: tokens.feasibility, body: validLead() });
  assert.equal(r.status, 403);
});

test('POST /api/leads with an invalid body → 400 with errors', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { category: 'ISP', organizationName: '', email: 'not-an-email' },
  });
  assert.equal(r.status, 400);
  assert.ok(Array.isArray(r.body.errors) && r.body.errors.length > 0);
});

test('POST /api/leads rejects a phone that is not exactly 10 digits → 400', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), phone: '+91 98765 43210' },
  });
  assert.equal(r.status, 400);
  assert.ok(Array.isArray(r.body.errors) && r.body.errors.length > 0);
});

test('POST /api/leads rejects a missing mobile number → 400', async () => {
  const { phone, ...noPhone } = validLead();
  const r = await request('POST', '/api/leads', { token: tokens.sales, body: noPhone });
  assert.equal(r.status, 400);
});

test('POST /api/leads blocks only a full identity match; same mobile alone is allowed', async () => {
  const first = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(first.status, 201);

  // Same mobile, different email → ALLOWED (same number is fine).
  const sameMobile = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), email: 'other@acme.test' },
  });
  assert.equal(sameMobile.status, 201, 'same mobile with a different email is allowed');

  // Same email, different contact person → ALLOWED (not a full match).
  const diffContact = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), contactPersonName: 'Someone Else', phone: '9876500000', whatsappNumber: '9876500000' },
  });
  assert.equal(diffContact.status, 201, 'differing contact person is not a duplicate');

  // Identical org + contact + email + mobile (email case-insensitive) → 400.
  const fullDup = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), email: 'OPS@ACME.TEST' },
  });
  assert.equal(fullDup.status, 400);
  assert.ok(fullDup.body.errors.some((e) => e.path === 'email'), 'reports the duplicate');

  // A REJECTED lead doesn't block re-creation of the same identity.
  await prisma.lead.updateMany({ where: { email: 'ops@acme.test' }, data: { status: 'REJECTED' } });
  const again = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(again.status, 201);
});

test('two concurrent creates of the same contact → exactly one wins (no TOCTOU dup)', async () => {
  const [a, b] = await Promise.all([
    request('POST', '/api/leads', { token: tokens.sales, body: validLead() }),
    request('POST', '/api/leads', { token: tokens.sales, body: validLead() }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 400], 'one created, one blocked');
  assert.equal(await prisma.lead.count({ where: { email: 'ops@acme.test', status: { not: 'REJECTED' } } }), 1);
});

test('PUT /api/leads/:id blocks updating into another lead\'s full identity (self excluded)', async () => {
  const a = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(a.status, 201);
  const bBody = { ...validLead(), contactPersonName: 'Bob Singh', email: 'b@acme.test', phone: '9876500001', whatsappNumber: '9876500001' };
  const b = await request('POST', '/api/leads', { token: tokens.sales, body: bBody });
  assert.equal(b.status, 201);

  // b takes a's email only → still ALLOWED (contact + mobile differ).
  const partial = await request('PUT', `/api/leads/${b.body.data.id}`, {
    token: tokens.sales,
    body: { ...bBody, email: 'ops@acme.test' },
  });
  assert.equal(partial.status, 200, 'a partial match is not a duplicate');

  // b becomes a's full identity (org + contact + email + mobile) → 400.
  const clash = await request('PUT', `/api/leads/${b.body.data.id}`, {
    token: tokens.sales,
    body: { ...validLead() },
  });
  assert.equal(clash.status, 400);

  // b keeping its own contact details is not a self-duplicate.
  const ok = await request('PUT', `/api/leads/${b.body.data.id}`, { token: tokens.sales, body: bBody });
  assert.equal(ok.status, 200);
});

// ── Rejected documents can't satisfy the docs-verify gate ─────────────────────
test('rejecting a document clears its approval and blocks completeDocs until re-approved', async () => {
  const lead = await createLead({ status: 'DOCS_UPLOADED' });
  const doc = await addApprovedDocument(lead.id); // salesApprovedAt set

  // Reject it — should also clear salesApprovedAt and bounce the lead to APPROVED.
  const rej = await request('PATCH', `/api/leads/${lead.id}/documents/${doc.id}/verification`, {
    token: tokens.software,
    body: { status: 'REJECTED', note: 'wrong file' },
  });
  assert.equal(rej.status, 200);
  const after = await prisma.leadDocument.findUnique({
    where: { id: doc.id },
    select: { salesApprovedAt: true, verificationStatus: true },
  });
  assert.equal(after.salesApprovedAt, null, 'approval cleared on reject');
  assert.equal(after.verificationStatus, 'REJECTED');

  // Put the lead back to DOCS_UPLOADED with the doc still REJECTED; the gate must block.
  await prisma.lead.update({ where: { id: lead.id }, data: { status: 'DOCS_UPLOADED' } });
  const blocked = await request('POST', `/api/leads/${lead.id}/complete-docs`, { token: tokens.software });
  assert.equal(blocked.status, 400, 'completeDocs blocked while a rejected doc is present');
});

// ── Vendor list authorization ─────────────────────────────────────────────────
test('GET /api/vendors is restricted to admin/sales; other roles get 403 (no bank-detail leak)', async () => {
  await prisma.vendor.create({
    data: {
      type: 'COMMISSION', name: 'Acme Fiber', commissionPercentage: 12.5,
      gst: 'GST123', pan: 'PAN123', bankDetails: { accountNumber: '9999', ifsc: 'HDFC0001' },
    },
  });
  // Software (a non-manage role) must NOT be able to read the full vendor list.
  const forbidden = await request('GET', '/api/vendors', { token: tokens.software });
  assert.equal(forbidden.status, 403);
  const l2 = await request('GET', '/api/vendors', { token: tokens.nocL2 });
  assert.equal(l2.status, 403);
  // Sales + admin still can (management surface).
  const sales = await request('GET', '/api/vendors', { token: tokens.sales });
  assert.equal(sales.status, 200);
  assert.ok(sales.body.items.some((v) => v.bankDetails?.accountNumber === '9999'));
});

// ── Admin documents browser ──────────────────────────────────────────────────
test('GET /api/documents groups documents under their lead (one row per lead)', async () => {
  const lead = await createLead();
  await addDocument(lead.id, 'PAN');
  await addDocument(lead.id, 'GST');
  const r = await request('GET', '/api/documents', { token: tokens.admin });
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 1, 'pagination counts leads, not documents');
  const row = r.body.items[0];
  assert.equal(row.id, lead.id);
  assert.equal(row.documents.length, 2);
  // Type filter narrows both the docs shown and the leads listed.
  const filtered = await request('GET', '/api/documents?type=PAN', { token: tokens.admin });
  assert.equal(filtered.body.items[0].documents.length, 1);
  const none = await request('GET', '/api/documents?type=AGREEMENT', { token: tokens.admin });
  assert.equal(none.body.items.length, 0);
});

// ── Duplicate-lead approval flow ─────────────────────────────────────────────
test('duplicate approval: request → admin approves → one duplicate creation allowed', async () => {
  const first = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(first.status, 201);

  // The duplicate 400 tells the form there is no request yet.
  const blocked = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.duplicate?.approvalStatus, 'NONE');

  // No duplicate exists for a random identity → request refused.
  const pointless = await request('POST', '/api/leads/duplicate-approvals', {
    token: tokens.sales,
    body: { email: 'nobody@nowhere.test', phone: '9111111111' },
  });
  assert.equal(pointless.status, 400);

  // Real request → 201; a second identical request while pending → 409.
  const reqBody = { email: 'ops@acme.test', phone: '9876543210', organizationName: 'Acme Telecom', reason: 'second outlet' };
  const created = await request('POST', '/api/leads/duplicate-approvals', { token: tokens.sales, body: reqBody });
  assert.equal(created.status, 201);
  const dupReq = await request('POST', '/api/leads/duplicate-approvals', { token: tokens.sales, body: reqBody });
  assert.equal(dupReq.status, 409);

  // The duplicate 400 now reports PENDING; creation still blocked.
  const stillBlocked = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(stillBlocked.status, 400);
  assert.equal(stillBlocked.body.duplicate?.approvalStatus, 'PENDING');

  // Admin lists and approves (sales cannot).
  const forbidden = await request('GET', '/api/leads/duplicate-approvals?status=PENDING', { token: tokens.sales });
  assert.equal(forbidden.status, 403);
  const list = await request('GET', '/api/leads/duplicate-approvals?status=PENDING', { token: tokens.admin });
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  const approvalId = list.body.items[0].id;
  const approve = await request('POST', `/api/leads/duplicate-approvals/${approvalId}/approve`, { token: tokens.admin });
  assert.equal(approve.status, 200);

  // The requester can now create the duplicate — once.
  const allowed = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(allowed.status, 201);
  const spent = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(spent.status, 400, 'approval is consumed by one creation');
});

test('duplicate approval: rejection keeps creation blocked and reports REJECTED', async () => {
  await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const created = await request('POST', '/api/leads/duplicate-approvals', {
    token: tokens.sales,
    body: { email: 'ops@acme.test', phone: '9876543210' },
  });
  assert.equal(created.status, 201);
  const rejectNoReason = await request('POST', `/api/leads/duplicate-approvals/${created.body.data.id}/reject`, {
    token: tokens.admin,
    body: {},
  });
  assert.equal(rejectNoReason.status, 400);
  const reject = await request('POST', `/api/leads/duplicate-approvals/${created.body.data.id}/reject`, {
    token: tokens.admin,
    body: { reason: 'same location, no need' },
  });
  assert.equal(reject.status, 200);

  const blocked = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.duplicate?.approvalStatus, 'REJECTED');
});

test('lead deletion: sales may delete their own NEW leads; admin any; others blocked', async () => {
  // Sales deletes their own NEW lead.
  const own = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const del = await request('DELETE', `/api/leads/${own.body.data.id}`, { token: tokens.sales });
  assert.equal(del.status, 200);
  assert.equal(await prisma.lead.count({ where: { id: own.body.data.id } }), 0, 'row gone');

  // Sales cannot delete once the lead entered the pipeline.
  const moving = await createLead({ status: 'FEASIBILITY_PENDING' });
  const blocked = await request('DELETE', `/api/leads/${moving.id}`, { token: tokens.sales });
  assert.equal(blocked.status, 400);

  // Sales cannot delete another owner's lead (404, never revealing existence).
  const foreign = await createLead({ assignedSalesId: userId('ADMIN'), createdById: userId('ADMIN') });
  const notMine = await request('DELETE', `/api/leads/${foreign.id}`, { token: tokens.sales });
  assert.equal(notMine.status, 404);

  // Admin deletes any lead at any stage (documents cascade).
  await addDocument(moving.id);
  const adminDel = await request('DELETE', `/api/leads/${moving.id}`, { token: tokens.admin });
  assert.equal(adminDel.status, 200);
  assert.equal(await prisma.lead.count({ where: { id: moving.id } }), 0);
});

test('admin can pick the lead owner; sales cannot assign others; invalid target → 400', async () => {
  // Admin assigns the lead to the sales user.
  const assigned = await request('POST', '/api/leads', {
    token: tokens.admin,
    body: { ...validLead(), assignedSalesId: userId('SALES_USER') },
  });
  assert.equal(assigned.status, 201);
  assert.equal(assigned.body.data.assignedSalesId, userId('SALES_USER'));
  // ...and the sales user sees it in their owner-scoped list.
  const mine = await request('GET', '/api/leads', { token: tokens.sales });
  assert.ok(mine.body.items.some((l) => l.id === assigned.body.data.id), 'owner sees the lead');

  // Admin without the field owns it themselves.
  const own = await request('POST', '/api/leads', {
    token: tokens.admin,
    body: { ...validLead(), email: 'own@acme.test', phone: '9876500003', whatsappNumber: '9876500003' },
  });
  assert.equal(own.status, 201);
  assert.equal(own.body.data.assignedSalesId, userId('ADMIN'));

  // A non-sales target → 400.
  const badTarget = await request('POST', '/api/leads', {
    token: tokens.admin,
    body: { ...validLead(), email: 'bad@acme.test', phone: '9876500004', whatsappNumber: '9876500004', assignedSalesId: userId('STORE_USER') },
  });
  assert.equal(badTarget.status, 400);

  // Sales users can't assign someone else — the field is ignored.
  const salesTry = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), email: 's@acme.test', phone: '9876500005', whatsappNumber: '9876500005', assignedSalesId: userId('ADMIN') },
  });
  assert.equal(salesTry.status, 201);
  assert.equal(salesTry.body.data.assignedSalesId, userId('SALES_USER'));
});

test('admin duplicate create: warned first, allowed with allowDuplicate; sales cannot use the flag', async () => {
  await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });

  // Admin without the flag → 400 flagged as admin-overridable.
  const warned = await request('POST', '/api/leads', { token: tokens.admin, body: validLead() });
  assert.equal(warned.status, 400);
  assert.equal(warned.body.duplicate?.approvalStatus, 'ADMIN_OVERRIDE');

  // Admin with the flag → created.
  const forced = await request('POST', '/api/leads', {
    token: tokens.admin,
    body: { ...validLead(), allowDuplicate: true },
  });
  assert.equal(forced.status, 201);

  // Sales sending the flag → still blocked (the flag is admin-only).
  const salesForced = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), allowDuplicate: true },
  });
  assert.equal(salesForced.status, 400);
});

test("duplicate approval: another user's approval doesn't unlock creation", async () => {
  await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  // Admin requests + approves for themselves; the sales user still can't use it.
  const created = await request('POST', '/api/leads/duplicate-approvals', {
    token: tokens.admin,
    body: { email: 'ops@acme.test', phone: '9876543210' },
  });
  assert.equal(created.status, 201);
  await request('POST', `/api/leads/duplicate-approvals/${created.body.data.id}/approve`, { token: tokens.admin });
  const blocked = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  assert.equal(blocked.status, 400, 'approval is bound to its requester');
});

test('GET /api/leads (sales) returns a paginated envelope', async () => {
  await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const r = await request('GET', '/api/leads', { token: tokens.sales });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.items));
  assert.ok(r.body.pagination && typeof r.body.pagination.total === 'number');
});

// ── IP / IRINN details (docs stage → shown to NOC) ───────────────────────────
test('PATCH /api/leads/:id/ip-details saves multiple typed IP entries', async () => {
  const created = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const id = created.body.data.id;
  const r = await request('PATCH', `/api/leads/${id}/ip-details`, {
    token: tokens.sales,
    body: {
      entries: [
        // Multiple IPs per entry; a bare string is accepted and wrapped.
        { type: 'ISP', irinnEmail: 'noc@irinn.test', ipv4: ['203.0.113.0/24', '203.0.114.0/24'], ipv6: '2001:db8::/48' },
        { type: 'GAZON', ipv4: ['198.51.100.0/24', ' ', ''] }, // blanks dropped
      ],
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.ipDetails.entries.length, 2);
  assert.equal(r.body.data.ipDetails.entries[0].irinnEmail, 'noc@irinn.test');

  const fetched = await request('GET', `/api/leads/${id}`, { token: tokens.sales });
  assert.deepEqual(fetched.body.data.ipDetails.entries[0].ipv4, ['203.0.113.0/24', '203.0.114.0/24']);
  assert.deepEqual(fetched.body.data.ipDetails.entries[0].ipv6, ['2001:db8::/48']);
  assert.equal(fetched.body.data.ipDetails.entries[1].type, 'GAZON');
  assert.deepEqual(fetched.body.data.ipDetails.entries[1].ipv4, ['198.51.100.0/24']);
});

test('ip-details: a Gazon entry never stores an IRINN email, and blank entries are dropped', async () => {
  const created = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const r = await request('PATCH', `/api/leads/${created.body.data.id}/ip-details`, {
    token: tokens.sales,
    body: {
      entries: [
        { type: 'GAZON', irinnEmail: 'noc@irinn.test', ipv4: '198.51.100.0/24' }, // email must be stripped
        { type: 'ISP', irinnEmail: '', ipv4: '', ipv6: '' }, // all blank → dropped
      ],
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.ipDetails.entries.length, 1);
  assert.equal(r.body.data.ipDetails.entries[0].irinnEmail, undefined);
});

test('PATCH /api/leads/:id/ip-details rejects an invalid IRINN email → 400', async () => {
  const created = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const r = await request('PATCH', `/api/leads/${created.body.data.id}/ip-details`, {
    token: tokens.sales,
    body: { entries: [{ type: 'ISP', irinnEmail: 'not-an-email' }] },
  });
  assert.equal(r.status, 400);
});

test('PATCH /api/leads/:id/ip-details rejects an unknown entry type → 400', async () => {
  const created = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const r = await request('PATCH', `/api/leads/${created.body.data.id}/ip-details`, {
    token: tokens.sales,
    body: { entries: [{ type: 'OTHER', ipv4: '10.0.0.1' }] },
  });
  assert.equal(r.status, 400);
});

test('ip-details: legacy flat body still saves as a single ISP entry', async () => {
  const created = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  const r = await request('PATCH', `/api/leads/${created.body.data.id}/ip-details`, {
    token: tokens.sales,
    body: { irinnEmail: 'noc@irinn.test', ipv4: '203.0.113.0/24' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.ipDetails.entries.length, 1);
  assert.equal(r.body.data.ipDetails.entries[0].type, 'ISP');
  assert.deepEqual(r.body.data.ipDetails.entries[0].ipv4, ['203.0.113.0/24']);
});

test('PATCH /api/leads/:id/ip-details is scoped — another sales owner gets 404', async () => {
  const created = await request('POST', '/api/leads', { token: tokens.sales, body: validLead() });
  // feasibility user has no sales ownership; a different sales user would 404 too.
  const r = await request('PATCH', `/api/leads/${created.body.data.id}/ip-details`, {
    token: tokens.feasibility,
    body: { entries: [{ type: 'GAZON', ipv4: '10.0.0.0/24' }] },
  });
  assert.equal(r.status, 403); // requireRole('SALES_USER') blocks feasibility before ownership
});

// ── Pincode controller ───────────────────────────────────────────────────────
test('GET /api/pincodes?q= searches by pincode prefix', async () => {
  const r = await request('GET', '/api/pincodes?q=4000', { token: tokens.sales });
  assert.equal(r.status, 200);
  assert.ok(r.body.items.some((p) => p.pincode === '400001'));
});

test('GET /api/pincodes with no query → empty list (never dumps the table)', async () => {
  const r = await request('GET', '/api/pincodes', { token: tokens.sales });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items, []);
});

test('GET /api/pincodes without a token → 401', async () => {
  const r = await request('GET', '/api/pincodes?q=4000');
  assert.equal(r.status, 401);
});

// ── Sidebar counts ────────────────────────────────────────────────────────────
test('GET /api/leads/sidebar-counts reflects leads per pipeline status', async () => {
  await createLead({ status: 'FEASIBILITY_PENDING' });
  await createLead({ status: 'FEASIBILITY_PENDING' });
  await createLead({ status: 'PENDING_APPROVAL' });

  const r = await request('GET', '/api/leads/sidebar-counts', { token: tokens.sales });
  assert.equal(r.status, 200);
  assert.equal(r.body.counts.feasibilityPending, 2);
  assert.equal(r.body.counts.pendingApproval, 1);
  assert.equal(r.body.counts.dispatchPending, 0);
});

test('l3ToL2Pending badge for an L2 user counts only handoffs assigned to them', async () => {
  await createLead({ status: 'L3_TO_L2_HANDOFF' }); // unassigned (or another L2's)
  await createLead({ status: 'L3_TO_L2_HANDOFF', l3ToL2AssignedToId: userId('NOC_L2_USER') });

  // The L2 queue lists only their assigned handoffs — the badge must match it.
  const l2 = await request('GET', '/api/leads/sidebar-counts', { token: tokens.nocL2 });
  assert.equal(l2.status, 200);
  assert.equal(l2.body.counts.l3ToL2Pending, 1, 'L2 badge matches the assigned-only queue');

  const admin = await request('GET', '/api/leads/sidebar-counts', { token: tokens.admin });
  assert.equal(admin.body.counts.l3ToL2Pending, 2, 'admins still see the stage total');
});

test('poApprovalPending counts POs awaiting admin approval (admins only)', async () => {
  await prisma.storePurchaseOrder.create({
    data: { poNumber: `PO-T-${Date.now()}-1`, createdById: userId('STORE_USER'), status: 'PENDING_ADMIN' },
  });
  await prisma.storePurchaseOrder.create({
    data: { poNumber: `PO-T-${Date.now()}-2`, createdById: userId('STORE_USER'), status: 'APPROVED' },
  });

  const admin = await request('GET', '/api/leads/sidebar-counts', { token: tokens.admin });
  assert.equal(admin.status, 200);
  assert.equal(admin.body.counts.poApprovalPending, 1);

  // The PO Approvals tab is admin-only — others skip the extra count query.
  const sales = await request('GET', '/api/leads/sidebar-counts', { token: tokens.sales });
  assert.equal(sales.body.counts.poApprovalPending, undefined);
});

// The stage-11 docs-verification work-view was removed (2026-07-03) — docs are
// verified once, at stage 5b below. The per-doc verification endpoint remains.

// ── Docs-verify work-view (stage 5b — SOFTWARE verifies what sales uploaded) ──
test('docs-verify queue lists leads sent for verification, not upload-stage leads', async () => {
  const sentForVerify = await createLead({ status: 'DOCS_UPLOADED' });
  await addDocument(sentForVerify.id);
  const stillUploading = await createLead({ status: 'APPROVED' }); // upload stage
  await addDocument(stillUploading.id);

  const r = await request('GET', '/api/leads/docs-verify/queue', { token: tokens.software });
  assert.equal(r.status, 200);
  const ids = r.body.items.map((l) => l.id);
  assert.ok(ids.includes(sentForVerify.id), 'lead sent for verification is listed');
  assert.ok(!ids.includes(stillUploading.id), 'lead still at the upload stage is not listed');
});

test('docs-verify queue shows software EVERY owner\'s leads', async () => {
  const otherSales = await prisma.user.upsert({
    where: { email: 'sales-other@test.local' },
    update: { isActive: true },
    create: { name: 'Other Sales', email: 'sales-other@test.local', password: 'x', role: 'SALES_USER' },
  });
  const lead = await createLead({ status: 'DOCS_UPLOADED', assignedSalesId: otherSales.id });
  await addDocument(lead.id);

  const r = await request('GET', '/api/leads/docs-verify/queue', { token: tokens.software });
  assert.equal(r.status, 200);
  assert.ok(r.body.items.some((l) => l.id === lead.id), 'software verifies regardless of sales owner');
});

test('docs-verify queue is forbidden for sales — verification is software\'s job', async () => {
  const r = await request('GET', '/api/leads/docs-verify/queue', { token: tokens.sales });
  assert.equal(r.status, 403);
});

test('docsVerifyPending counts leads sent for verification', async () => {
  await createLead({ status: 'DOCS_UPLOADED' });
  await createLead({ status: 'APPROVED' }); // upload stage → counts toward docsPending, not verify

  const r = await request('GET', '/api/leads/sidebar-counts', { token: tokens.software });
  assert.equal(r.status, 200);
  assert.equal(r.body.counts.docsVerifyPending, 1);
});

test('software approves an uploaded doc at the verify stage; sales cannot', async () => {
  const lead = await createLead({ status: 'DOCS_UPLOADED' });
  const doc = await addDocument(lead.id);

  const denied = await request('PATCH', `/api/leads/${lead.id}/documents/${doc.id}/sales-approve`, {
    token: tokens.sales,
    body: { approved: true },
  });
  assert.equal(denied.status, 403);

  const ok = await request('PATCH', `/api/leads/${lead.id}/documents/${doc.id}/sales-approve`, {
    token: tokens.software,
    body: { approved: true },
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.data.salesApprovedAt, 'approval stamped');
});

test('doc approval is rejected while the lead is still at the upload stage', async () => {
  const lead = await createLead({ status: 'APPROVED' }); // not yet sent for verification
  const doc = await addDocument(lead.id);
  // Software can't even see upload-stage leads (object-level 404); admins,
  // who can see everything, get the explicit wrong-stage conflict.
  const asSoftware = await request('PATCH', `/api/leads/${lead.id}/documents/${doc.id}/sales-approve`, {
    token: tokens.software,
    body: { approved: true },
  });
  assert.equal(asSoftware.status, 404);
  const asAdmin = await request('PATCH', `/api/leads/${lead.id}/documents/${doc.id}/sales-approve`, {
    token: tokens.admin,
    body: { approved: true },
  });
  assert.equal(asAdmin.status, 409);
});

// ── Role-scoped lead visibility — each role sees only its relevant fields ─────
const fullLead = (overrides = {}) =>
  createLead({
    contactPersonName: 'Meera K',
    phone: '9822011111',
    email: 'ops@viz.test',
    latitude: 18.52,
    longitude: 73.85,
    category: 'JV',
    requirementDetails: {
      userCount: 900,
      percentageSplit: 60,
      bankDetails: { accountName: 'X', accountNumber: '1', ifsc: 'HDFC0000001', bankName: 'HDFC' },
      scopeOfWork: 'rollout',
    },
    pricing: { ratePerMonth: 90000 },
    ipDetails: { entries: [{ type: 'ISP', ipv4: ['203.0.113.0/24'] }] },
    nocL2Config: { configType: 'PORT' },
    ipAllocation: { subnet: '10.1.1.0/24' },
    portalUsername: 'viz-co',
    portalPassword: 'super-secret',
    aggregatorType: 'BNG',
    ...overrides,
  });

test('feasibility queue rows hide pricing, bank details, portal creds, NOC configs', async () => {
  await fullLead({ status: 'FEASIBILITY_PENDING' });
  const r = await request('GET', '/api/leads/feasibility/queue', { token: tokens.feasibility });
  assert.equal(r.status, 200);
  const l = r.body.items[0];
  assert.equal(l.pricing, undefined);
  assert.equal(l.portalPassword, undefined);
  assert.equal(l.nocL2Config, undefined);
  assert.equal(l.ipAllocation, undefined);
  assert.equal(l.ipDetails, undefined);
  assert.equal(l.requirementDetails.bankDetails, undefined, 'bank details are sales/admin only');
  assert.equal(l.requirementDetails.percentageSplit, undefined, 'commercial split hidden');
  assert.equal(l.requirementDetails.userCount, 900, 'sizing stays visible');
  assert.equal(l.latitude, 18.52, 'location stays visible');
  assert.equal(l.contactPersonName, 'Meera K', 'contact stays visible');
});

test('POST /:id/feasibility stores an optional estimated delivery date', async () => {
  const lead = await createLead({ status: 'FEASIBILITY_PENDING' });
  const r = await request('POST', `/api/leads/${lead.id}/feasibility`, {
    token: tokens.feasibility,
    body: {
      feasible: true,
      vendors: [{ kind: 'OWN', fiberMeters: 500 }],
      estimatedDeliveryAt: '2026-08-01',
    },
  });
  assert.equal(r.status, 200);
  const stored = await prisma.lead.findUnique({ where: { id: lead.id }, select: { estimatedDeliveryAt: true } });
  assert.ok(stored.estimatedDeliveryAt, 'date persisted');

  const bad = await request('POST', `/api/leads/${lead.id}/feasibility`, {
    token: tokens.feasibility,
    body: { feasible: true, vendors: [{ kind: 'OWN', fiberMeters: 500 }], estimatedDeliveryAt: 'not-a-date' },
  });
  assert.equal(bad.status, 400);
});

// ── Fiber routes: Primary/Secondary/Tertiary/Fourth, editable at any stage ──
test('POST /:id/feasibility accepts routes (Primary + backups)', async () => {
  const lead = await createLead({ status: 'FEASIBILITY_PENDING' });
  const r = await request('POST', `/api/leads/${lead.id}/feasibility`, {
    token: tokens.feasibility,
    body: {
      feasible: true,
      routes: { PRIMARY: [{ kind: 'OWN', fiberMeters: 400 }], SECONDARY: [{ kind: 'OWN', fiberMeters: 700 }] },
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.feasibilityVendors[0].fiberMeters, 400);
  assert.equal(r.body.data.feasibilityBackupRoutes.SECONDARY[0].fiberMeters, 700);
});

test('POST /:id/feasibility with routes but no Primary is a 400', async () => {
  const lead = await createLead({ status: 'FEASIBILITY_PENDING' });
  const r = await request('POST', `/api/leads/${lead.id}/feasibility`, {
    token: tokens.feasibility,
    body: { feasible: true, routes: { PRIMARY: [], SECONDARY: [{ kind: 'OWN', fiberMeters: 1 }] } },
  });
  assert.equal(r.status, 400);
});

test('PUT /:id/fiber-routes: feasibility edits a later-stage lead; NOC cannot', async () => {
  const lead = await fullLead({
    status: 'NOC_L3_PENDING',
    feasibilityReviewedAt: new Date(),
    feasibilityVendors: [{ kind: 'OWN', fiberMeters: 100 }],
  });
  const body = { routes: { PRIMARY: [{ kind: 'OWN', fiberMeters: 120 }], FOURTH: [{ kind: 'OWN', fiberMeters: 50 }] } };
  const ok = await request('PUT', `/api/leads/${lead.id}/fiber-routes`, { token: tokens.feasibility, body });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.status, 'NOC_L3_PENDING');
  assert.equal(ok.body.data.feasibilityBackupRoutes.FOURTH[0].fiberMeters, 50);
  assert.equal(ok.body.data.pricing, undefined, 'response is stripped for the feasibility role');

  const noc = await request('PUT', `/api/leads/${lead.id}/fiber-routes`, { token: tokens.nocL3, body });
  assert.equal(noc.status, 403);

  const bad = await request('PUT', `/api/leads/${lead.id}/fiber-routes`, {
    token: tokens.feasibility,
    body: { routes: { PRIMARY: [] } },
  });
  assert.equal(bad.status, 400);
});

test('GET /feasibility/reviewed lists every lead past feasibility, any stage, stripped', async () => {
  await fullLead({ status: 'COMPLETED', feasibilityReviewedAt: new Date(), organizationName: 'Done Co' });
  await fullLead({ status: 'PRICING_PENDING', feasibilityReviewedAt: new Date(), organizationName: 'Pricing Co' });
  await fullLead({ status: 'FEASIBILITY_PENDING', organizationName: 'Pending Co' });
  await fullLead({ status: 'NEW', organizationName: 'New Co' });
  const r = await request('GET', '/api/leads/feasibility/reviewed', { token: tokens.feasibility });
  assert.equal(r.status, 200);
  const names = r.body.items.map((l) => l.organizationName).sort();
  assert.deepEqual(names, ['Done Co', 'Pricing Co']);
  assert.equal(r.body.pagination.total, 2);
  assert.equal(r.body.items[0].pricing, undefined);

  const search = await request('GET', '/api/leads/feasibility/reviewed?search=done', { token: tokens.feasibility });
  assert.deepEqual(search.body.items.map((l) => l.organizationName), ['Done Co']);

  const noc = await request('GET', '/api/leads/feasibility/reviewed', { token: tokens.nocL2 });
  assert.equal(noc.status, 403);
});

// ── NOC details: NOC L3 + admin edit recorded NOC data at any stage ─────────
test('PUT /:id/noc-details: NOC L3 edits a completed lead; sales/NOC L2 cannot; bad input 400', async () => {
  const lead = await fullLead({
    status: 'COMPLETED',
    nocL2Config: { configType: 'SWITCH' },
    ipDetails: { entries: [{ type: 'GAZON', ipv4: ['203.0.113.0/29'] }] },
  });
  const ok = await request('PUT', `/api/leads/${lead.id}/noc-details`, {
    token: tokens.nocL3,
    body: { nocL2: { configType: 'PORT', notes: 'port 7' } },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.nocL2Config.configType, 'PORT');
  assert.equal(ok.body.data.pricing, undefined, 'response stripped for NOC L3');

  for (const token of [tokens.sales, tokens.nocL2]) {
    const r = await request('PUT', `/api/leads/${lead.id}/noc-details`, { token, body: { nocL2: { configType: 'PORT' } } });
    assert.equal(r.status, 403);
  }
  const bad = await request('PUT', `/api/leads/${lead.id}/noc-details`, {
    token: tokens.nocL3,
    body: { ipDetails: { entries: [{ type: 'ISP', irinnEmail: 'not-an-email' }] } },
  });
  assert.equal(bad.status, 400);
  const badType = await request('PUT', `/api/leads/${lead.id}/noc-details`, {
    token: tokens.nocL3,
    body: { nocL2: { configType: 'ROUTER' } },
  });
  assert.equal(badType.status, 400);
});

test('GET /nocl3/records lists leads with any recorded NOC data, any stage', async () => {
  await createLead({ status: 'COMPLETED', organizationName: 'L2 Co', nocL2Config: { configType: 'SWITCH' } });
  await createLead({ status: 'SOFTWARE_PENDING', organizationName: 'Agg Co', aggregatorType: 'BNG' });
  await createLead({ status: 'DOCS_UPLOADED', organizationName: 'Ip Co', ipDetails: { entries: [{ type: 'GAZON' }] } });
  await createLead({ status: 'PRICING_PENDING', organizationName: 'None Co' });
  const r = await request('GET', '/api/leads/nocl3/records', { token: tokens.nocL3 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items.map((l) => l.organizationName).sort(), ['Agg Co', 'Ip Co', 'L2 Co']);
  const search = await request('GET', '/api/leads/nocl3/records?search=agg', { token: tokens.nocL3 });
  assert.deepEqual(search.body.items.map((l) => l.organizationName), ['Agg Co']);
  const noc2 = await request('GET', '/api/leads/nocl3/records', { token: tokens.nocL2 });
  assert.equal(noc2.status, 403);
});

test('store queue rows are minimal — no contact, pricing, or requirement details', async () => {
  await fullLead({ status: 'AWAITING_DISPATCH' });
  const store = await login('STORE_USER');
  const r = await request('GET', '/api/leads/store/queue', { token: store });
  const l = r.body.items[0];
  assert.equal(l.contactPersonName, undefined);
  assert.equal(l.phone, undefined);
  assert.equal(l.pricing, undefined);
  assert.equal(l.requirementDetails, undefined);
  assert.equal(l.portalPassword, undefined);
  assert.equal(l.organizationName.length > 0, true);
  assert.equal(l.city !== undefined, true, 'dispatch destination stays visible');
});

test('NOC L2 queue rows keep network data + portal creds but hide money', async () => {
  await fullLead({ status: 'NOC_L2_PENDING' });
  const r = await request('GET', '/api/leads/nocl2/queue', { token: tokens.nocL2 });
  const l = r.body.items[0];
  assert.deepEqual(l.ipDetails.entries[0].ipv4, ['203.0.113.0/24'], 'network details visible');
  assert.equal(l.nocL2Config.configType, 'PORT');
  assert.equal(l.ipAllocation.subnet, '10.1.1.0/24');
  // Software/portal details are now visible to NOC (they configure after provisioning).
  assert.equal(l.portalUsername, 'viz-co', 'portal username visible to NOC L2');
  assert.equal(l.portalPassword, 'super-secret', 'portal password visible to NOC L2');
  // Money stays hidden.
  assert.equal(l.pricing, undefined);
  assert.equal(l.requirementDetails.bankDetails, undefined);
});

test('software docs-verify rows keep docs, portal creds and RATES but hide bank details, sizing, NOC configs', async () => {
  const lead = await fullLead({ status: 'DOCS_UPLOADED' });
  await addDocument(lead.id);
  const r = await request('GET', '/api/leads/docs-verify/queue', { token: tokens.software });
  const l = r.body.items[0];
  assert.equal(l.documents.length, 1, 'documents visible to software');
  assert.equal(l.portalUsername, 'viz-co');
  assert.equal(l.portalPassword, 'super-secret', 'software manages portal creds');
  // Rates are visible to sales, software and admin only.
  assert.equal(l.pricing.ratePerMonth, 90000, 'stage-3 pricing visible to software');
  assert.equal(l.requirementDetails?.percentageSplit, 60, 'rate keys visible to software');
  assert.equal(l.nocL2Config, undefined);
  assert.equal(l.requirementDetails?.bankDetails, undefined, 'bank details still hidden');
  assert.equal(l.requirementDetails?.userCount, undefined, 'sizing not software-relevant');
});


test('sales owner keeps commercial data but not internal NOC configs', async () => {
  const lead = await fullLead({ status: 'PRICING_PENDING' });
  const r = await request('GET', `/api/leads/${lead.id}`, { token: tokens.sales });
  const l = r.body.data;
  assert.equal(l.pricing.ratePerMonth, 90000);
  assert.equal(l.requirementDetails.bankDetails.bankName, 'HDFC');
  assert.equal(l.portalUsername, 'viz-co', 'sales needs portal for handover');
  assert.equal(l.nocL2Config, undefined, 'internal NOC config hidden from sales');
  assert.equal(l.ipAllocation, undefined);
});

test('admin sees everything untouched', async () => {
  const lead = await fullLead({ status: 'PRICING_PENDING' });
  const r = await request('GET', `/api/leads/${lead.id}`, { token: tokens.admin });
  const l = r.body.data;
  assert.equal(l.pricing.ratePerMonth, 90000);
  assert.equal(l.nocL2Config.configType, 'PORT');
  assert.equal(l.portalPassword, 'super-secret');
});

test('lead documents listing is no longer open to delivery/store roles', async () => {
  const lead = await fullLead({ status: 'DELIVERY_REQ_PENDING' });
  const delivery = await login('DELIVERY_USER');
  const r = await request('GET', `/api/leads/${lead.id}/documents`, { token: delivery });
  assert.equal(r.status, 403);
});

test('stage roles see only their stages in a lead notes timeline', async () => {
  const lead = await fullLead({ status: 'FEASIBILITY_PENDING' });
  await prisma.leadNote.createMany({
    data: [
      { leadId: lead.id, stage: 'FEASIBILITY', body: 'feas note' },
      { leadId: lead.id, stage: 'PRICING', body: 'price talk' },
      { leadId: lead.id, stage: 'LEAD', body: 'created' },
    ],
  });
  const r = await request('GET', `/api/leads/${lead.id}/notes`, { token: tokens.feasibility });
  const stages = r.body.items.map((n) => n.stage).sort();
  assert.deepEqual(stages, ['FEASIBILITY', 'LEAD'], 'pricing note hidden from feasibility');

  const asSales = await request('GET', `/api/leads/${lead.id}/notes`, { token: tokens.sales });
  assert.equal(asSales.body.items.length, 3, 'sales owner sees the full timeline');
});

// ── Admin full lead record ───────────────────────────────────────────────────
test('GET /api/leads/:id/record is admin-only and returns documents + notes', async () => {
  const lead = await createLead();
  await addDocument(lead.id, 'PAN');
  const r = await request('GET', `/api/leads/${lead.id}/record`, { token: tokens.admin });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.documents.length, 1);
  assert.ok(Array.isArray(r.body.data.noteEntries));
  for (const token of [tokens.sales, tokens.viewer, tokens.software]) {
    assert.equal((await request('GET', `/api/leads/${lead.id}/record`, { token })).status, 403);
  }
});

test('PATCH /api/leads/:id/record/:section saves with a reason and returns field errors', async () => {
  const lead = await createLead();
  const ok = await request('PATCH', `/api/leads/${lead.id}/record/approval`, {
    token: tokens.admin, body: { data: { approvalNotes: 'Approved on call' }, reason: 'Recording verbal approval' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.approvalNotes, 'Approved on call');
  const noReason = await request('PATCH', `/api/leads/${lead.id}/record/approval`, {
    token: tokens.admin, body: { data: { approvalNotes: 'x' } },
  });
  assert.equal(noReason.status, 400);
  const bad = await request('PATCH', `/api/leads/${lead.id}/record/lead`, {
    token: tokens.admin, body: { data: { ...validLead(), email: 'nope' }, reason: 'fix email' },
  });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.errors.some((e) => e.path === 'email'));
  const forbidden = await request('PATCH', `/api/leads/${lead.id}/record/approval`, {
    token: tokens.sales, body: { data: { approvalNotes: 'x' }, reason: 'because' },
  });
  assert.equal(forbidden.status, 403);
});

test('closed-lead documents: only an admin with a reason may delete them', async () => {
  const lead = await createLead({ status: 'COMPLETED' });
  const doc = await addDocument(lead.id, 'PAN', { storageKey: `test/missing-${Date.now()}.pdf` });
  const url = `/api/leads/${lead.id}/documents/${doc.id}`;
  assert.equal((await request('DELETE', url, { token: tokens.sales })).status, 409);
  assert.equal((await request('DELETE', url, { token: tokens.admin })).status, 400, 'reason required');
  const r = await request('DELETE', url, { token: tokens.admin, body: { reason: 'Uploaded to the wrong lead' } });
  assert.equal(r.status, 200);
  const ev = await prisma.statusChangeLog.findFirst({ where: { entityId: lead.id, action: 'DOC_DELETED' } });
  assert.equal(ev.reason, 'Uploaded to the wrong lead');
});

// ── VIEWER (read-only) ───────────────────────────────────────────────────────
test('viewer lists every lead, not just their own', async () => {
  await createLead({ organizationName: 'Owned By Sales', email: 'v1@x.test' });
  await createLead({ organizationName: 'Owned By Admin', email: 'v2@x.test', assignedSalesId: userId('ADMIN') });
  const r = await request('GET', '/api/leads', { token: tokens.viewer });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items.map((l) => l.organizationName).sort(), ['Owned By Admin', 'Owned By Sales']);
});

test('viewer opens any lead but never sees price, rates, bank details or the portal password', async () => {
  const lead = await createLead({
    category: 'JV',
    phone: '9876543210',
    city: 'Pune',
    pricing: { ratePerMonth: 50000 },
    approvalNotes: 'Approved at 48k',
    portalUsername: 'acme',
    portalPassword: 'secret',
    requirementDetails: { userCount: 100, percentageSplit: 40, bankDetails: { accountNumber: '123' } },
  });
  const r = await request('GET', `/api/leads/${lead.id}`, { token: tokens.viewer });
  assert.equal(r.status, 200);
  const d = r.body.data;
  assert.equal(d.phone, '9876543210');
  assert.equal(d.city, 'Pune');
  assert.equal(d.portalUsername, 'acme');
  assert.equal(d.requirementDetails.userCount, 100);
  for (const hidden of ['pricing', 'approvalNotes', 'portalPassword']) {
    assert.ok(!(hidden in d), `${hidden} hidden`);
  }
  assert.ok(!('percentageSplit' in d.requirementDetails), 'revenue split hidden');
  assert.ok(!('bankDetails' in d.requirementDetails), 'bank details hidden');
});

test('viewer cannot create, edit, delete or move a lead', async () => {
  const lead = await createLead();
  const attempts = [
    ['POST', '/api/leads', validLead()],
    ['PUT', `/api/leads/${lead.id}`, validLead()],
    ['DELETE', `/api/leads/${lead.id}`, undefined],
    ['POST', `/api/leads/${lead.id}/submit-feasibility`, {}],
    ['POST', '/api/leads/bulk', { rows: [] }],
  ];
  for (const [method, path, body] of attempts) {
    const r = await request(method, path, { token: tokens.viewer, body });
    assert.equal(r.status, 403, `${method} ${path}`);
  }
  assert.equal((await prisma.lead.findUnique({ where: { id: lead.id } })).status, 'NEW');
});

test('viewer reads documents and notes, minus pricing/approval notes', async () => {
  const lead = await createLead({ status: 'NOC_L2_PENDING' });
  await addDocument(lead.id, 'PAN');
  await prisma.leadNote.createMany({
    data: [
      { leadId: lead.id, stage: 'LEAD', body: 'created' },
      { leadId: lead.id, stage: 'PRICING', body: 'quoted 50k' },
      { leadId: lead.id, stage: 'APPROVAL', body: 'approved at 48k' },
      { leadId: lead.id, stage: 'NOC_L2', body: 'switch configured' },
    ],
  });
  const docs = await request('GET', `/api/leads/${lead.id}/documents`, { token: tokens.viewer });
  assert.equal(docs.status, 200);
  assert.equal(docs.body.items.length, 1);

  const notes = await request('GET', `/api/leads/${lead.id}/notes`, { token: tokens.viewer });
  assert.deepEqual(notes.body.items.map((n) => n.stage).sort(), ['LEAD', 'NOC_L2']);

  const upload = await request('DELETE', `/api/leads/${lead.id}/documents/${docs.body.items[0].id}`, { token: tokens.viewer });
  assert.equal(upload.status, 403, 'cannot delete a document');
});

test('VIEWER paired with SALES still cannot act on another owner\'s lead', async () => {
  const other = await createLead({ assignedSalesId: userId('ADMIN'), email: 'other-owner@x.test' });
  const me = await prisma.user.findUnique({ where: { id: userId('SALES_USER') } });
  await prisma.user.update({ where: { id: me.id }, data: { accesses: ['SALES_USER', 'VIEWER'] } });
  try {
    const token = await login('SALES_USER');
    const view = await request('GET', `/api/leads/${other.id}`, { token });
    assert.equal(view.status, 200, 'can view it');
    const act = await request('POST', `/api/leads/${other.id}/submit-feasibility`, { token, body: {} });
    assert.equal(act.status, 404, 'cannot act on it');
    const edit = await request('PUT', `/api/leads/${other.id}`, { token, body: validLead() });
    assert.equal(edit.status, 404, 'cannot edit it');
  } finally {
    await prisma.user.update({ where: { id: me.id }, data: { accesses: ['SALES_USER'] } });
  }
});

test('ISP lead accepts the MIX_BANDWIDTH type with a spec', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: {
      ...validLead(),
      requirementDetails: {
        bandwidthMix: ['MIX_BANDWIDTH'],
        bandwidthSpecs: { MIX_BANDWIDTH: { value: 500, unit: 'MB' } },
      },
    },
  });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.data.requirementDetails.bandwidthMix, ['MIX_BANDWIDTH']);
});

test("PUT /api/leads/:id is owner-scoped — another sales user's lead → 404", async () => {
  const otherSales = await prisma.user.upsert({
    where: { email: 'sales-other@test.local' },
    update: { isActive: true },
    create: { name: 'Other Sales', email: 'sales-other@test.local', password: 'x', role: 'SALES_USER' },
  });
  const notMine = await createLead({ assignedSalesId: otherSales.id });
  const r = await request('PUT', `/api/leads/${notMine.id}`, {
    token: tokens.sales,
    body: { ...validLead(), organizationName: 'Hijacked Name' },
  });
  assert.equal(r.status, 404, 'existence is hidden from non-owners');
  const after = await prisma.lead.findUnique({ where: { id: notMine.id }, select: { organizationName: true } });
  assert.notEqual(after.organizationName, 'Hijacked Name');

  // The owner (and admins) can still update.
  const mine = await createLead({});
  const ok = await request('PUT', `/api/leads/${mine.id}`, {
    token: tokens.sales,
    body: { ...validLead(), organizationName: 'Renamed by owner' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.organizationName, 'Renamed by owner');
});

// Regression: BGP passed the state machine but the controller's Zod enum
// (validation/stage5.js) still rejected it — test the full HTTP path.
test('POST /:id/aggregator accepts BGP for an ISP lead end-to-end', async () => {
  const lead = await createLead({ status: 'AGGREGATOR_CONFIRM_PENDING' }); // ISP default
  const r = await request('POST', `/api/leads/${lead.id}/aggregator`, {
    token: tokens.sales,
    body: { aggregatorType: 'BGP', remark: 'BGP session' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.aggregatorType, 'BGP');
});

// ── ISP pricing: one price per bandwidth requirement, total = sum ─────────────
test('ISP pricing takes per-requirement components and totals them server-side', async () => {
  const lead = await createLead({
    status: 'PRICING_PENDING',
    requirementDetails: {
      bandwidthMix: ['PEERING', 'ILL'],
      bandwidthSpecs: { PEERING: { value: 10, unit: 'GB' }, ILL: { value: 1, unit: 'GB' } },
    },
  });
  const r = await request('POST', `/api/leads/${lead.id}/pricing`, {
    token: tokens.sales,
    body: { pricing: { components: { PEERING: 120000, ILL: '55000' }, notes: 'combo deal' } },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.pricing.ratePerMonth, 175000, 'rate = sum of components');
  assert.equal(r.body.data.pricing.finalPrice, 175000);
  assert.deepEqual(r.body.data.pricing.components, { PEERING: 120000, ILL: 55000 });
});

test('ISP pricing rejects a missing component price → 400 naming the requirement', async () => {
  const lead = await createLead({
    status: 'PRICING_PENDING',
    requirementDetails: {
      bandwidthMix: ['PEERING', 'ILL'],
      bandwidthSpecs: { PEERING: { value: 10, unit: 'GB' }, ILL: { value: 1, unit: 'GB' } },
    },
  });
  const r = await request('POST', `/api/leads/${lead.id}/pricing`, {
    token: tokens.sales,
    body: { pricing: { components: { PEERING: 120000 } } },
  });
  assert.equal(r.status, 400);
  assert.ok(JSON.stringify(r.body.errors).includes('ILL'), 'names the unpriced requirement');
});

test('non-ISP pricing keeps the single rate + discount shape', async () => {
  const lead = await createLead({
    status: 'PRICING_PENDING',
    category: 'PIN_RATE',
    requirementDetails: { estimatedUserCount: 100, ratePerUser: 40 },
  });
  const r = await request('POST', `/api/leads/${lead.id}/pricing`, {
    token: tokens.sales,
    body: { pricing: { ratePerMonth: 10000, discountPercentage: 10 } },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.pricing.finalPrice, 9000);
});

// NOC L3 can close the handoff too (with a note) — not just the assigned L2.
test('POST /:id/l3-to-l2 allows the NOC L3 user to mark the handoff completed', async () => {
  const nocL3 = await login('NOC_L3_USER');
  const lead = await createLead({ status: 'L3_TO_L2_HANDOFF' });
  const r = await request('POST', `/api/leads/${lead.id}/l3-to-l2`, {
    token: nocL3,
    body: {
      notes: 'Verified with L2 on call — closing from L3 side',
      software: { opm: true, dude: true, cacti: true, logifyMail: true },
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.status, 'CLIENT_HANDOVER_PENDING');
});

// ── Aggregator options (stage-10 picker) ─────────────────────────────────────
test('GET /api/leads/aggregator-options returns builtins + custom master rows', async () => {
  await prisma.aggregatorType.create({ data: { name: 'OLT', createdById: userId('SALES_USER') } });
  const r = await request('GET', '/api/leads/aggregator-options', { token: tokens.sales });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.builtins, ['BNG', 'BIRAS', 'MIKROTIK', 'BGP']);
  assert.deepEqual(r.body.custom, ['OLT']);

  const unauth = await request('GET', '/api/leads/aggregator-options');
  assert.equal(unauth.status, 401);
});

// ── POST /api/leads/:id/send-back ─────────────────────────────────────────────
test('POST /api/leads/:id/send-back (NOC L2) → 200 and the lead returns to delivery', async () => {
  const lead = await createLead({ status: 'NOC_L2_PENDING' });
  const r = await request('POST', `/api/leads/${lead.id}/send-back`, {
    token: tokens.nocL2,
    body: { reason: 'Fiber not terminated' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.status, 'DISPATCHED');
});

test('POST /api/leads/:id/send-back without a reason → 400', async () => {
  const lead = await createLead({ status: 'NOC_L2_PENDING' });
  const r = await request('POST', `/api/leads/${lead.id}/send-back`, {
    token: tokens.nocL2,
    body: {},
  });
  assert.equal(r.status, 400);
});

test('POST /api/leads/:id/send-back is forbidden for a non-NOC role → 403', async () => {
  const lead = await createLead({ status: 'NOC_L2_PENDING' });
  const r = await request('POST', `/api/leads/${lead.id}/send-back`, {
    token: tokens.sales,
    body: { reason: 'not mine' },
  });
  assert.equal(r.status, 403);
});

test('POST /api/leads/:id/send-back (NOC L3) → 200 and the lead returns to software', async () => {
  const lead = await createLead({ status: 'NOC_L3_PENDING', category: 'PIN_RATE' });
  const r = await request('POST', `/api/leads/${lead.id}/send-back`, {
    token: tokens.nocL3,
    body: { reason: 'Portal username wrong' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.status, 'SOFTWARE_PENDING');
});

// ── Multi-access staff: one login, several stage accesses ────────────────────
import bcryptForAccess from 'bcryptjs';

const makeStaff = async (accesses) => {
  const password = await bcryptForAccess.hash(TEST_PASSWORD, 10);
  const email = `multi-${accesses.join('-').toLowerCase()}@test.local`;
  await prisma.user.upsert({
    where: { email },
    update: { password, role: accesses[0], accesses, isActive: true },
    create: { name: 'Multi', email, password, role: accesses[0], accesses },
  });
  const r = await request('POST', '/api/auth/login', { body: { email, password: TEST_PASSWORD } });
  return r.body?.token;
};

test('a Sales+Feasibility staff user passes both gated queues', async () => {
  const token = await makeStaff(['SALES_USER', 'FEASIBILITY_USER']);
  const sales = await request('GET', '/api/leads/pricing/queue', { token });
  const feas = await request('GET', '/api/leads/feasibility/queue', { token });
  assert.equal(sales.status, 200);
  assert.equal(feas.status, 200);
});

test('a Sales+Feasibility staff user is blocked from a NOC L2 queue → 403', async () => {
  const token = await makeStaff(['SALES_USER', 'FEASIBILITY_USER']);
  const noc = await request('GET', '/api/leads/nocl2/queue', { token });
  assert.equal(noc.status, 403);
});

test('sidebar counts scope sales-owned queues to the user but show all of their other stages', async () => {
  const token = await makeStaff(['SALES_USER', 'FEASIBILITY_USER']);
  // A feasibility-pending lead owned by someone else — visible via feasibility access.
  await createLead({ status: 'FEASIBILITY_PENDING', assignedSalesId: userId('SALES_USER') });
  // A pricing lead owned by another sales user — must NOT count for this user.
  await createLead({ status: 'PRICING_PENDING', assignedSalesId: userId('SALES_USER') });
  const r = await request('GET', '/api/leads/sidebar-counts', { token });
  assert.equal(r.status, 200);
  assert.ok(r.body.counts.feasibilityPending >= 1, 'sees all feasibility-pending');
  assert.equal(r.body.counts.pricingPending, 0, 'sees only own sales-owned leads');
});

// ── User create/update with accesses ─────────────────────────────────────────
test('creating a staff user with several accesses stores them and sets role=accesses[0]', async () => {
  const r = await request('POST', '/api/users', {
    token: tokens.admin,
    body: { name: 'Multi Staff', email: `staff-${Date.now()}@test.local`, password: 'secret1',
            role: 'SALES_USER', accesses: ['SALES_USER', 'FEASIBILITY_USER'] },
  });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.data.accesses, ['SALES_USER', 'FEASIBILITY_USER']);
  assert.equal(r.body.data.role, 'SALES_USER');
});

test('creating a staff user with an empty accesses array → 400', async () => {
  const r = await request('POST', '/api/users', {
    token: tokens.admin,
    body: { name: 'No Access', email: `noacc-${Date.now()}@test.local`, password: 'secret1',
            role: 'SALES_USER', accesses: [] },
  });
  assert.equal(r.status, 400);
});

test('creating an admin ignores any submitted accesses and stores []', async () => {
  const r = await request('POST', '/api/users', {
    token: tokens.admin,
    body: { name: 'An Admin', email: `adm-${Date.now()}@test.local`, password: 'secret1',
            role: 'ADMIN', accesses: ['SALES_USER'] },
  });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.data.accesses, []);
  assert.equal(r.body.data.role, 'ADMIN');
});

test('editing a staff user rewrites the access set and keeps role=accesses[0]', async () => {
  const created = await request('POST', '/api/users', {
    token: tokens.admin,
    body: { name: 'Editable', email: `edit-${Date.now()}@test.local`, password: 'secret1',
            role: 'SALES_USER', accesses: ['SALES_USER'] },
  });
  const id = created.body.data.id;
  const r = await request('PUT', `/api/users/${id}`, {
    token: tokens.admin,
    body: { accesses: ['FEASIBILITY_USER', 'STORE_USER'] },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.accesses, ['FEASIBILITY_USER', 'STORE_USER']);
  assert.equal(r.body.data.role, 'FEASIBILITY_USER');
});

test('creating a staff user with only a role (no accesses) falls back to [role]', async () => {
  const r = await request('POST', '/api/users', {
    token: tokens.admin,
    body: { name: 'Legacy', email: `legacy-${Date.now()}@test.local`, password: 'secret1', role: 'STORE_USER' },
  });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.data.accesses, ['STORE_USER']);
});

// ── POST /api/auth/change-password (self-service) ────────────────────────────
const freshUser = async (accesses = ['SALES_USER']) => {
  const password = await bcryptForAccess.hash(TEST_PASSWORD, 10);
  const email = `chpw-${Date.now()}-${Math.round(process.hrtime()[1])}@test.local`;
  await prisma.user.create({
    data: { name: 'ChPw', email, password, role: accesses[0], accesses },
  });
  const r = await request('POST', '/api/auth/login', { body: { email, password: TEST_PASSWORD } });
  return { token: r.body.token, email };
};

test('change-password with the correct current password → 200 and the new password logs in', async () => {
  const { token, email } = await freshUser();
  const r = await request('POST', '/api/auth/change-password', {
    token,
    body: { currentPassword: TEST_PASSWORD, newPassword: 'brandNew1' },
  });
  assert.equal(r.status, 200);
  // The new password works…
  const good = await request('POST', '/api/auth/login', { body: { email, password: 'brandNew1' } });
  assert.equal(good.status, 200);
  // …and the old one no longer does.
  const bad = await request('POST', '/api/auth/login', { body: { email, password: TEST_PASSWORD } });
  assert.equal(bad.status, 401);
});

test('change-password with a wrong current password → 400', async () => {
  const { token } = await freshUser();
  const r = await request('POST', '/api/auth/change-password', {
    token,
    body: { currentPassword: 'not-my-password', newPassword: 'brandNew1' },
  });
  assert.equal(r.status, 400);
});

test('change-password rejects a too-short new password → 400', async () => {
  const { token } = await freshUser();
  const r = await request('POST', '/api/auth/change-password', {
    token,
    body: { currentPassword: TEST_PASSWORD, newPassword: 'x' },
  });
  assert.equal(r.status, 400);
});

test('change-password rejects a new password identical to the current one → 400', async () => {
  const { token } = await freshUser();
  const r = await request('POST', '/api/auth/change-password', {
    token,
    body: { currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD },
  });
  assert.equal(r.status, 400);
});

test('change-password without a token → 401', async () => {
  const r = await request('POST', '/api/auth/change-password', {
    body: { currentPassword: TEST_PASSWORD, newPassword: 'brandNew1' },
  });
  assert.equal(r.status, 401);
});

// ── POST /api/pop-locations/bulk (Excel import) ──────────────────────────────
test('bulk POP import creates the valid rows and returns a created count', async () => {
  const r = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'POP Andheri', latitude: 19.11, longitude: 72.86 },
      { name: 'POP Bandra', latitude: 19.05, longitude: 72.84 },
    ] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, 2);
  assert.equal(r.body.skipped, 0);
  assert.equal(r.body.errors.length, 0);
  const list = await request('GET', '/api/pop-locations', { token: tokens.feasibility, });
  assert.ok(list.body.items.some((p) => p.name === 'POP Andheri'));
});

test('bulk POP import skips names that already exist and reports the count', async () => {
  await request('POST', '/api/pop-locations', {
    token: tokens.feasibility,
    body: { name: 'POP Existing', latitude: 19.0, longitude: 72.0, popType: '10G' },
  });
  const r = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'POP Existing', latitude: 19.0, longitude: 72.0 },
      { name: 'POP Fresh', latitude: 18.9, longitude: 72.8 },
    ] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.skipped, 1);
});

test('bulk POP import de-duplicates repeated names within the same file', async () => {
  const r = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'POP Dup', latitude: 19.0, longitude: 72.0 },
      { name: 'POP Dup', latitude: 19.0, longitude: 72.0 },
    ] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.skipped, 1);
});

test('bulk POP import reports rows with invalid coordinates as errors', async () => {
  const r = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'POP Good', latitude: 19.0, longitude: 72.0 },
      { name: 'POP Bad', latitude: 999, longitude: 72.0 },
      { name: '', latitude: 19.0, longitude: 72.0 },
    ] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.errors.length, 2);
  assert.equal(r.body.errors[0].row, 2); // 1-based, matches the spreadsheet row
});

test('bulk POP import is forbidden for a role without POP-create rights → 403', async () => {
  const r = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.nocL2,
    body: { rows: [{ name: 'POP X', latitude: 19, longitude: 72 }] },
  });
  assert.equal(r.status, 403);
});

const popBody = { name: 'POP Typed', latitude: 19.1, longitude: 72.9, popType: '100G' };

test('POST /api/pop-locations stores either a POP type or a junction type', async () => {
  const pop = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: popBody });
  assert.equal(pop.status, 201);
  assert.equal(pop.body.data.popType, '100G');
  assert.equal(pop.body.data.junctionType, null);

  const { popType, ...base } = popBody;
  const junction = await request('POST', '/api/pop-locations', {
    token: tokens.feasibility,
    body: { ...base, name: 'Junction Typed', junctionType: '4w FTA' },
  });
  assert.equal(junction.status, 201);
  assert.equal(junction.body.data.popType, null);
  assert.equal(junction.body.data.junctionType, '4w FTA');
});

test('junctions get JN- IDs, and switching a location type moves it to the other series', async () => {
  await prisma.counter.deleteMany({ where: { key: { in: ['POP', 'JN'] } } });
  const { popType, ...base } = popBody;
  const jn = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: { ...base, name: 'Junction A', junctionType: 'JC 48F' } });
  assert.equal(jn.body.data.popCode, 'JN-001');
  const bulk = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'Bulk POP', latitude: 19, longitude: 72, popType: '10G' },
      { name: 'Bulk JN', latitude: 19, longitude: 72, junctionType: 'JC 96F' },
    ] },
  });
  assert.equal(bulk.body.created, 2);
  const list = await request('GET', '/api/pop-locations', { token: tokens.feasibility });
  const codes = Object.fromEntries(list.body.items.map((p) => [p.name, p.popCode]));
  assert.equal(codes['Bulk POP'], 'POP-001');
  assert.equal(codes['Bulk JN'], 'JN-002');

  const switched = await request('PUT', `/api/pop-locations/${jn.body.data.id}`, {
    token: tokens.admin, body: { ...base, name: 'Junction A', popType: '1G' },
  });
  assert.equal(switched.body.data.popCode, 'POP-002', 'junction → POP takes the next POP ID');
  const same = await request('PUT', `/api/pop-locations/${jn.body.data.id}`, {
    token: tokens.admin, body: { ...base, name: 'Junction A renamed', popType: '10G' },
  });
  assert.equal(same.body.data.popCode, 'POP-002', 'an edit within the same series keeps the ID');
});

test('admins can set a POP ID by hand; format, duplicates and role are enforced', async () => {
  await prisma.counter.deleteMany({ where: { key: { in: ['POP', 'JN'] } } });
  const a = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: { ...popBody, name: 'Manual A' } });
  const b = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: { ...popBody, name: 'Manual B' } });
  const url = `/api/pop-locations/${a.body.data.id}`;
  const put = (token, popCode) => request('PUT', url, { token, body: { ...popBody, name: 'Manual A', popCode } });

  assert.equal((await put(tokens.feasibility, 'POP-050')).status, 403, 'feasibility cannot change IDs');
  assert.equal((await put(tokens.admin, 'JN-050')).status, 400, 'a POP needs a POP- ID');
  assert.equal((await put(tokens.admin, 'POP-5')).status, 400, 'at least 3 digits');
  assert.equal((await put(tokens.admin, b.body.data.popCode)).status, 409, 'duplicate rejected');

  const ok = await put(tokens.admin, ' pop-050 ');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.popCode, 'POP-050');
  const next = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: { ...popBody, name: 'After manual' } });
  assert.equal(next.body.data.popCode, 'POP-051', 'the counter skips past a hand-picked ID');
  const unchanged = await request('PUT', url, { token: tokens.feasibility, body: { ...popBody, name: 'Manual A', popCode: 'POP-050' } });
  assert.equal(unchanged.status, 200, 'sending the current ID back is not a change');

  // IDs are never reused: Manual A's old ID (POP-001) is retired for good.
  const reuse = await request('PUT', `/api/pop-locations/${b.body.data.id}`, {
    token: tokens.admin, body: { ...popBody, name: 'Manual B', popCode: 'POP-001' },
  });
  assert.equal(reuse.status, 409);
  assert.match(reuse.body.message, /never reused/);
});

test('bulk add refuses rows that carry an ID; bulk update edits rows matched by ID', async () => {
  await prisma.counter.deleteMany({ where: { key: { in: ['POP', 'JN'] } } });
  const add = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'Site A', latitude: 19, longitude: 72, popType: '10G' },
      { name: 'Site B', latitude: 19, longitude: 72, junctionType: 'JC 48F' },
      { name: 'Site C', latitude: 19, longitude: 72, popType: '1G' },
      { popCode: 'POP-001', name: 'Sneaky', latitude: 19, longitude: 72 },
    ] },
  });
  assert.equal(add.body.created, 3);
  assert.equal(add.body.errors.length, 1);
  assert.match(add.body.errors[0].reason, /Update existing/);

  const up = await request('POST', '/api/pop-locations/bulk-update', {
    token: tokens.feasibility,
    body: { rows: [
      { popCode: 'pop-001', name: 'Site A renamed', latitude: 18.5, longitude: 73.8, popType: '100G' }, // 1 changed
      { popCode: 'JN-001', name: 'Site B', latitude: 19, longitude: 72, junctionType: 'JC 48F' }, // 2 unchanged
      { popCode: 'POP-002', name: 'Site C', latitude: 19, longitude: 72, junctionType: '4w FTA' }, // 3 becomes a junction
      { popCode: 'POP-999', name: 'Ghost', latitude: 1, longitude: 1 }, // 4 unknown ID
      { name: 'No ID', latitude: 1, longitude: 1 }, // 5 missing ID
      { popCode: 'JN-001', name: 'Dup', latitude: 1, longitude: 1 }, // 6 repeated ID
      { popCode: 'POP-003', name: 'x', latitude: 999, longitude: 1 }, // 7 bad latitude
    ] },
  });
  assert.equal(up.status, 200);
  assert.equal(up.body.updated, 2);
  assert.equal(up.body.unchanged, 1);
  assert.deepEqual(up.body.recoded, [{ row: 3, name: 'Site C', from: 'POP-002', to: 'JN-002' }]);
  assert.deepEqual(up.body.errors.map((e) => e.row), [4, 5, 6, 7]);

  const list = await request('GET', '/api/pop-locations', { token: tokens.feasibility });
  const a = list.body.items.find((p) => p.popCode === 'POP-001');
  assert.equal(a.name, 'Site A renamed');
  assert.equal(a.latitude, 18.5);
  assert.equal(a.popType, '100G');

  const clash = await request('POST', '/api/pop-locations/bulk-update', {
    token: tokens.feasibility,
    body: { rows: [{ popCode: 'POP-001', name: 'site b', latitude: 1, longitude: 1 }] },
  });
  assert.match(clash.body.errors[0].reason, /already used by JN-001/);
  const forbidden = await request('POST', '/api/pop-locations/bulk-update', { token: tokens.sales, body: { rows: [] } });
  assert.equal(forbidden.status, 403);
});

test('bulk update changes only the columns a row carries; blanks and missing columns keep values', async () => {
  await prisma.counter.deleteMany({ where: { key: { in: ['POP', 'JN'] } } });
  await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'Alpha', latitude: 19, longitude: 72, popType: '10G' }, // POP-001
      { name: 'Beta', latitude: 18, longitude: 73, junctionType: 'JC 48F' }, // JN-001
      { name: 'Gamma', latitude: 17, longitude: 74, popType: '1G' }, // POP-002
    ] },
  });
  const up = await request('POST', '/api/pop-locations/bulk-update', {
    token: tokens.feasibility,
    body: { rows: [
      { row: 2, popCode: 'POP-001', name: 'Alpha renamed' }, // name only
      { row: 3, popCode: 'JN-001', type: 'jc 96f', latitude: '' }, // type only; blank latitude kept
      { row: 4, popCode: 'POP-002', kind: 'Junction', type: '4w FTA' }, // switch kind with its type
      { row: 5, popCode: 'POP-001', name: 'dup' }, // repeated ID
    ] },
  });
  assert.equal(up.status, 200);
  assert.equal(up.body.updated, 3);
  assert.deepEqual(up.body.recoded, [{ row: 4, name: 'Gamma', from: 'POP-002', to: 'JN-002' }]);
  assert.deepEqual(up.body.errors.map((e) => e.row), [5], 'errors carry the spreadsheet row');

  const list = (await request('GET', '/api/pop-locations', { token: tokens.feasibility })).body.items;
  const byCode = Object.fromEntries(list.map((p) => [p.popCode, p]));
  assert.deepEqual(
    { name: byCode['POP-001'].name, lat: byCode['POP-001'].latitude, type: byCode['POP-001'].popType },
    { name: 'Alpha renamed', lat: 19, type: '10G' },
    'only the name changed',
  );
  assert.equal(byCode['JN-001'].junctionType, 'JC 96F');
  assert.equal(byCode['JN-001'].latitude, 18, 'blank cell keeps the value');
  assert.equal(byCode['JN-002'].junctionType, '4w FTA');
  assert.equal(byCode['JN-002'].popType, null);

  // One bad row per request (a repeated ID would be rejected for that instead).
  const reasons = [];
  for (const row of [
    { popCode: 'POP-001', type: '5G' }, // not an allowed type
    { popCode: 'POP-001', kind: 'Junction' }, // switching kind without a type
    { popCode: 'JN-001', kind: 'POP', type: 'JC 48F' }, // type contradicts kind
    { popCode: 'JN-001', kind: 'Tower' }, // unknown kind
    { popCode: 'JN-001', popType: '10G', junctionType: 'JC 48F' }, // both type columns
  ]) {
    const bad = await request('POST', '/api/pop-locations/bulk-update', { token: tokens.feasibility, body: { rows: [row] } });
    assert.equal(bad.body.updated, 0);
    reasons.push(bad.body.errors[0]?.reason);
  }
  assert.match(reasons[0], /isn't allowed.*POP types: 1G.*Junction types: 2w Compass/);
  assert.match(reasons[1], /needs its Type/);
  assert.match(reasons[2], /junction type, but the row says POP/);
  assert.match(reasons[3], /must be POP or Junction/);
  assert.match(reasons[4], /not both/);
});

test('new POPs get sequential POP IDs (single create and bulk import) and are searchable by ID', async () => {
  await prisma.counter.deleteMany({ where: { key: { in: ['POP', 'JN'] } } });
  const one = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: { ...popBody, name: 'POP Coded' } });
  assert.match(one.body.data.popCode, /^POP-\d{3,}$/);
  const bulk = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [{ name: 'Bulk 1', latitude: 19, longitude: 72 }, { name: 'Bulk 2', latitude: 19, longitude: 72 }] },
  });
  assert.equal(bulk.body.created, 2);
  const list = await request('GET', '/api/pop-locations', { token: tokens.feasibility });
  const codes = Object.fromEntries(list.body.items.map((p) => [p.name, p.popCode]));
  const n = (c) => Number(c.split('-')[1]);
  assert.equal(n(codes['Bulk 1']), n(codes['POP Coded']) + 1);
  assert.equal(n(codes['Bulk 2']), n(codes['POP Coded']) + 2);
  const found = await request('GET', `/api/pop-locations?q=${codes['Bulk 2']}`, { token: tokens.feasibility });
  assert.deepEqual(found.body.items.map((p) => p.name), ['Bulk 2']);
});

test('POST /api/pop-locations rejects no type, both types, or an unknown type → 400', async () => {
  const { popType, ...noPopType } = popBody;
  const missing = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: noPopType });
  assert.equal(missing.status, 400);
  const both = await request('POST', '/api/pop-locations', {
    token: tokens.feasibility,
    body: { ...popBody, junctionType: 'JC 48F' },
  });
  assert.equal(both.status, 400);
  const unknown = await request('POST', '/api/pop-locations', {
    token: tokens.feasibility,
    body: { ...noPopType, junctionType: 'JC 12F' },
  });
  assert.equal(unknown.status, 400);
});

test('bulk POP import accepts blank types, normalises case, and reports unknown types', async () => {
  const r = await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: [
      { name: 'POP Legacy', latitude: 19, longitude: 72 },
      { name: 'POP Lower', latitude: 19, longitude: 72, popType: '10g' },
      { name: 'Junction Lower', latitude: 19, longitude: 72, junctionType: 'jc 96f' },
      { name: 'POP Wrong', latitude: 19, longitude: 72, popType: '5G' },
      { name: 'POP Both', latitude: 19, longitude: 72, popType: '10G', junctionType: 'JC 48F' },
    ] },
  });
  assert.equal(r.body.created, 3);
  assert.equal(r.body.errors.length, 2);
  assert.equal(r.body.errors[0].row, 4);
  assert.equal(r.body.errors[1].row, 5);
  const list = await request('GET', '/api/pop-locations', { token: tokens.feasibility });
  assert.equal(list.body.items.find((p) => p.name === 'POP Lower').popType, '10G');
  assert.equal(list.body.items.find((p) => p.name === 'Junction Lower').junctionType, 'JC 96F');
  assert.equal(list.body.items.find((p) => p.name === 'POP Legacy').popType, null);
});

test('PUT /api/pop-locations/:id edits every field', async () => {
  const created = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: popBody });
  const r = await request('PUT', `/api/pop-locations/${created.body.data.id}`, {
    token: tokens.admin,
    body: { name: 'POP Renamed', latitude: 18, longitude: 73, popType: null, junctionType: 'JC 96F' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.name, 'POP Renamed');
  assert.equal(r.body.data.latitude, 18);
  assert.equal(r.body.data.popType, null); // switching to Junction clears the POP type
  assert.equal(r.body.data.junctionType, 'JC 96F');
});

test('PUT /api/pop-locations/:id guards name clashes, unknown ids, and roles', async () => {
  const a = await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: popBody });
  await request('POST', '/api/pop-locations', { token: tokens.feasibility, body: { ...popBody, name: 'POP Other' } });
  const url = `/api/pop-locations/${a.body.data.id}`;

  const clash = await request('PUT', url, { token: tokens.admin, body: { ...popBody, name: 'pop other' } });
  assert.equal(clash.status, 409);
  const same = await request('PUT', url, { token: tokens.admin, body: popBody }); // keeping its own name is fine
  assert.equal(same.status, 200);
  const missing = await request('PUT', '/api/pop-locations/nope', { token: tokens.admin, body: popBody });
  assert.equal(missing.status, 404);
  const forbidden = await request('PUT', url, { token: tokens.nocL2, body: popBody });
  assert.equal(forbidden.status, 403);
});

test('GET /api/pop-locations?page= returns a paginated envelope', async () => {
  await request('POST', '/api/pop-locations/bulk', {
    token: tokens.feasibility,
    body: { rows: Array.from({ length: 5 }, (_, i) => ({ name: `PG POP ${i}`, latitude: 19 + i / 100, longitude: 72 })) },
  });
  const r = await request('GET', '/api/pop-locations?page=1&limit=2', { token: tokens.feasibility });
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 2);
  assert.equal(r.body.pagination.total, 5);
  assert.equal(r.body.pagination.totalPages, 3);
});

// ── POST /api/leads/bulk (admin Excel import) ────────────────────────────────
const pinRow = (over = {}) => ({
  _sheet: 'Pin Rate', _row: 2,
  category: 'PIN_RATE',
  organizationName: 'Bulk Org',
  email: 'bulk1@acme.test',
  contactPersonName: 'Bulk Contact',
  whatsappNumber: '9990000001',
  phone: '9990000002',
  requirementDetails: { estimatedUserCount: 100, ratePerUser: 40 },
  ...over,
});

test('bulk lead import accepts a body over the old 100kb default (hundreds of rows)', async () => {
  const rows = Array.from({ length: 400 }, (_, i) =>
    pinRow({
      _row: i + 2,
      organizationName: `Big Org ${i}`,
      email: `big${i}@acme.test`,
      whatsappNumber: String(9100000000 + i),
      phone: String(9200000000 + i),
      fullAddress: `Plot ${i}, Some Long Industrial Estate Road, Near The Main Junction, Pune 411001`,
      notes: 'Imported from the weekly new-entries sheet; follow up after site survey.',
    }),
  );
  assert.ok(JSON.stringify({ rows }).length > 150 * 1024, 'payload is well over 100kb');
  const r = await request('POST', '/api/leads/bulk', { token: tokens.admin, body: { rows } });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, 400);
  assert.equal(r.body.errors.length, 0);
});

test('an oversized JSON body → 413 with a readable message', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ notes: 'x'.repeat(11 * 1024 * 1024) })] },
  });
  assert.equal(r.status, 413);
  assert.match(r.body.message, /too large/i);
});

test('bulk lead import creates valid rows at NEW status owned by the admin', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [
      pinRow({ email: 'bl-a@acme.test', whatsappNumber: '9991110001', phone: '9991110002' }),
      pinRow({ email: 'bl-b@acme.test', whatsappNumber: '9991110003', phone: '9991110004', organizationName: 'Bulk Org B' }),
    ] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, 2);
  assert.equal(r.body.errors.length, 0);
  const created = await prisma.lead.findFirst({ where: { email: 'bl-a@acme.test' } });
  assert.equal(created.status, 'NEW');
  assert.equal(created.createdById, userId('ADMIN'));
  assert.equal(created.assignedSalesId, userId('ADMIN'));
});

test('bulk lead import skips a row identical to an existing lead (org+contact+email+mobile)', async () => {
  await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'dupe@acme.test', whatsappNumber: '9992220001', phone: '9992220002' })] },
  });
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [
      pinRow({ email: 'dupe@acme.test', whatsappNumber: '9992220001', phone: '9992220002' }), // identical → skipped
      pinRow({ email: 'fresh@acme.test', whatsappNumber: '9992220007', phone: '9992220008' }),
    ] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.skipped, 1);
});

test('bulk lead import skips an identical row within the same file', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [
      pinRow({ email: 'same@acme.test', whatsappNumber: '9993330001', phone: '9993330002' }),
      pinRow({ email: 'same@acme.test', whatsappNumber: '9993330001', phone: '9993330002' }), // identical → skipped
    ] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.skipped, 1);
});

test('bulk lead import allows the same mobile when org/contact/email differ', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [
      pinRow({ email: 'a@acme.test', phone: '9995550001', whatsappNumber: '9995550001' }),
      pinRow({ email: 'b@acme.test', phone: '9995550001', whatsappNumber: '9995550001', contactPersonName: 'Other Person' }),
    ] },
  });
  assert.equal(r.body.created, 2, 'same mobile is fine when the rest differs');
  assert.equal(r.body.skipped, 0);
});

test('bulk lead import reports an invalid row with its sheet and row number', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [
      pinRow({ email: 'ok@acme.test', whatsappNumber: '9994440001', phone: '9994440002' }),
      pinRow({ _sheet: 'Pin Rate', _row: 7, organizationName: '', email: 'bad@acme.test', whatsappNumber: '9994440003', phone: '9994440004' }),
    ] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.errors.length, 1);
  assert.equal(r.body.errors[0].sheet, 'Pin Rate');
  assert.equal(r.body.errors[0].row, 7);
  // The reason names the offending field, not just "Required".
  assert.match(r.body.errors[0].reason, /Organization name/i);
});

test('bulk lead import is forbidden for a non-admin → 403', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.sales,
    body: { rows: [pinRow()] },
  });
  assert.equal(r.status, 403);
});

// ── PATCH /api/leads/:id/assign (admin reassign owner) ───────────────────────
test('admin reassigns a lead to a sales user at a non-sales stage', async () => {
  const lead = await createLead({ status: 'NOC_L2_PENDING', assignedSalesId: userId('ADMIN') });
  const r = await request('PATCH', `/api/leads/${lead.id}/assign`, {
    token: tokens.admin,
    body: { assignedSalesId: userId('SALES_USER') },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.assignedSalesId, userId('SALES_USER'));
  const after = await prisma.lead.findUnique({ where: { id: lead.id }, select: { assignedSalesId: true, status: true } });
  assert.equal(after.assignedSalesId, userId('SALES_USER'));
  assert.equal(after.status, 'NOC_L2_PENDING'); // stage unchanged
});

test('reassign notifies the new owner', async () => {
  const lead = await createLead({ status: 'PRICING_PENDING', assignedSalesId: userId('ADMIN') });
  await request('PATCH', `/api/leads/${lead.id}/assign`, {
    token: tokens.admin,
    body: { assignedSalesId: userId('SALES_USER') },
  });
  const notif = await prisma.notification.findFirst({
    where: { userId: userId('SALES_USER'), leadId: lead.id },
  });
  assert.ok(notif, 'new owner received a notification');
});

test('reassign rejects a target without sales access → 400', async () => {
  const lead = await createLead({ status: 'NEW', assignedSalesId: userId('ADMIN') });
  const r = await request('PATCH', `/api/leads/${lead.id}/assign`, {
    token: tokens.admin,
    body: { assignedSalesId: userId('NOC_L2_USER') },
  });
  assert.equal(r.status, 400);
});

test('reassign is forbidden for a non-admin → 403', async () => {
  const lead = await createLead({ status: 'NEW', assignedSalesId: userId('SALES_USER') });
  const r = await request('PATCH', `/api/leads/${lead.id}/assign`, {
    token: tokens.sales,
    body: { assignedSalesId: userId('SALES_USER') },
  });
  assert.equal(r.status, 403);
});

test('reassign to the current owner is a no-op 200', async () => {
  const lead = await createLead({ status: 'NEW', assignedSalesId: userId('SALES_USER') });
  const r = await request('PATCH', `/api/leads/${lead.id}/assign`, {
    token: tokens.admin,
    body: { assignedSalesId: userId('SALES_USER') },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.assignedSalesId, userId('SALES_USER'));
});

// ── Bulk import: Owner of Lead resolution by name ────────────────────────────
const makeSalesUser = async (name, email) => {
  const password = await bcryptForAccess.hash(TEST_PASSWORD, 10);
  return prisma.user.create({
    data: { name, email, password, role: 'SALES_USER', accesses: ['SALES_USER'] },
  });
};

test('bulk import assigns a lead to the sales user named in Owner of Lead', async () => {
  // Unique name per run — test users aren't cleaned between runs, and a repeated
  // name would (correctly) read as ambiguous.
  const name = `Priya ${Date.now()}`;
  const owner = await makeSalesUser(name, `priya-${Date.now()}@test.local`);
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'own-a@acme.test', whatsappNumber: '9995550001', phone: '9995550002', _ownerName: name })] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.ownerUnmatched, 0);
  const lead = await prisma.lead.findFirst({ where: { email: 'own-a@acme.test' } });
  assert.equal(lead.assignedSalesId, owner.id);
});

test('bulk import matches the owner name case-insensitively', async () => {
  const name = `Rahul ${Date.now()}`;
  const owner = await makeSalesUser(name, `rahul-${Date.now()}@test.local`);
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'own-ci@acme.test', whatsappNumber: '9995550011', phone: '9995550012', _ownerName: `  ${name.toLowerCase()} ` })] },
  });
  const lead = await prisma.lead.findFirst({ where: { email: 'own-ci@acme.test' } });
  assert.equal(lead.assignedSalesId, owner.id);
});

test('a provided owner name that matches no sales user leaves the lead with the admin and is counted', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'own-none@acme.test', whatsappNumber: '9995550021', phone: '9995550022', _ownerName: 'Nobody Here' })] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.ownerUnmatched, 1);
  const lead = await prisma.lead.findFirst({ where: { email: 'own-none@acme.test' } });
  assert.equal(lead.assignedSalesId, userId('ADMIN'));
});

test('a blank owner name is not counted as unmatched (defaults to the admin)', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'own-blank@acme.test', whatsappNumber: '9995550031', phone: '9995550032', _ownerName: '' })] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.ownerUnmatched, 0);
});

test('an owner name shared by two sales users is ambiguous and left unassigned', async () => {
  const stamp = Date.now();
  await makeSalesUser('Sam Twin', `sam1-${stamp}@test.local`);
  await makeSalesUser('Sam Twin', `sam2-${stamp}@test.local`);
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'own-amb@acme.test', whatsappNumber: '9995550041', phone: '9995550042', _ownerName: 'Sam Twin' })] },
  });
  assert.equal(r.body.ownerUnmatched, 1);
  const lead = await prisma.lead.findFirst({ where: { email: 'own-amb@acme.test' } });
  assert.equal(lead.assignedSalesId, userId('ADMIN'));
});

// ── Bulk import: itemized duplicate reasons ──────────────────────────────────
test('bulk import reports an in-file identical repeat with sheet/row', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [
      pinRow({ _sheet: 'Pin Rate', _row: 2, email: 'rep@acme.test', whatsappNumber: '9996660001', phone: '9996660002' }),
      pinRow({ _sheet: 'JV', _row: 2, email: 'rep@acme.test', whatsappNumber: '9996660001', phone: '9996660002' }), // identical
    ] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.skipped, 1);
  assert.equal(r.body.duplicates.length, 1);
  assert.deepEqual(
    { sheet: r.body.duplicates[0].sheet, row: r.body.duplicates[0].row },
    { sheet: 'JV', row: 2 },
  );
  assert.match(r.body.duplicates[0].reason, /identical/i);
  assert.match(r.body.duplicates[0].reason, /repeated/i);
});

test('bulk import reports an existing-lead identical duplicate with the lead number', async () => {
  await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'first@acme.test', whatsappNumber: '9997770001', phone: '9997770002' })] },
  });
  const existing = await prisma.lead.findFirst({ where: { email: 'first@acme.test' }, select: { leadNumber: true } });
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ _sheet: 'ISP', _row: 5, email: 'first@acme.test', whatsappNumber: '9997770001', phone: '9997770002' })] }, // identical to existing
  });
  assert.equal(r.body.created, 0);
  assert.equal(r.body.duplicates.length, 1);
  assert.match(r.body.duplicates[0].reason, /identical/i);
  assert.match(r.body.duplicates[0].reason, new RegExp(existing.leadNumber));
});

// ── ISP leads carry no distributor ───────────────────────────────────────────
test('creating an ISP lead stores no distributor (null)', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { ...validLead(), email: `isp-nd-${Date.now()}@acme.test`, phone: '9990001111', whatsappNumber: '9990001111' },
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.data.distributorId, null);
});

test('creating a non-ISP lead still gets the default distributor', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: {
      category: 'PIN_RATE',
      organizationName: 'Pin Co',
      email: `pin-nd-${Date.now()}@acme.test`,
      phone: '9990002222',
      whatsappNumber: '9990002222',
      requirementDetails: { estimatedUserCount: 100, ratePerUser: 40 },
    },
  });
  assert.equal(r.status, 201);
  assert.ok(r.body.data.distributorId, 'non-ISP lead has a distributor');
});

test('bulk-imported ISP leads carry no distributor', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [{
      _sheet: 'ISP', _row: 2, category: 'ISP',
      organizationName: 'ISP Bulk', email: `ispbulk-${Date.now()}@acme.test`,
      whatsappNumber: '9990003333', phone: '9990003334',
      requirementDetails: { bandwidthMix: ['ILL'], bandwidthSpecs: { ILL: { value: 100, unit: 'MB' } } },
    }] },
  });
  assert.equal(r.body.created, 1);
  const lead = await prisma.lead.findFirst({ where: { organizationName: 'ISP Bulk' }, select: { distributorId: true } });
  assert.equal(lead.distributorId, null);
});

// ── Bulk import: Distributor column resolution ───────────────────────────────
// Distributor.name isn't unique, so the map mirrors owner resolution: unknown OR
// ambiguous names fall back to the GAZON default and are counted, never failed.
const makeDistributor = (name) => prisma.distributor.create({ data: { name } });
const defaultDistributorId = async () =>
  (await prisma.distributor.findFirst({ where: { isDefault: true }, select: { id: true } })).id;

test('bulk import files a lead under the distributor named in the Distributor column', async () => {
  // Unique name per run — distributors aren't cleaned between runs, and a
  // repeated name would (correctly) read as ambiguous.
  const name = `Nagpur Networks ${Date.now()}`;
  const dist = await makeDistributor(name);
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'dist-a@acme.test', whatsappNumber: '9994440001', phone: '9994440002', _distributorName: name })] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.distributorUnmatched, 0);
  const lead = await prisma.lead.findFirst({ where: { email: 'dist-a@acme.test' }, select: { distributorId: true } });
  assert.equal(lead.distributorId, dist.id);
});

test('bulk import matches the distributor name case-insensitively and trimmed', async () => {
  const name = `Pune Uplink ${Date.now()}`;
  const dist = await makeDistributor(name);
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'dist-ci@acme.test', whatsappNumber: '9994440011', phone: '9994440012', _distributorName: `  ${name.toUpperCase()} ` })] },
  });
  assert.equal(r.body.distributorUnmatched, 0);
  const lead = await prisma.lead.findFirst({ where: { email: 'dist-ci@acme.test' }, select: { distributorId: true } });
  assert.equal(lead.distributorId, dist.id);
});

test('a distributor name matching nothing falls back to GAZON and is counted', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'dist-none@acme.test', whatsappNumber: '9994440021', phone: '9994440022', _distributorName: 'No Such Distributor' })] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.distributorUnmatched, 1);
  const lead = await prisma.lead.findFirst({ where: { email: 'dist-none@acme.test' }, select: { distributorId: true } });
  assert.equal(lead.distributorId, await defaultDistributorId());
});

test('a blank distributor cell is not counted as unmatched (defaults to GAZON)', async () => {
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'dist-blank@acme.test', whatsappNumber: '9994440031', phone: '9994440032', _distributorName: '' })] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.distributorUnmatched, 0);
  const lead = await prisma.lead.findFirst({ where: { email: 'dist-blank@acme.test' }, select: { distributorId: true } });
  assert.equal(lead.distributorId, await defaultDistributorId());
});

test('a distributor name shared by two distributors is ambiguous → GAZON, counted', async () => {
  const name = `Twin Distributors ${Date.now()}`;
  await makeDistributor(name);
  await makeDistributor(name);
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [pinRow({ email: 'dist-amb@acme.test', whatsappNumber: '9994440041', phone: '9994440042', _distributorName: name })] },
  });
  assert.equal(r.body.distributorUnmatched, 1);
  const lead = await prisma.lead.findFirst({ where: { email: 'dist-amb@acme.test' }, select: { distributorId: true } });
  assert.equal(lead.distributorId, await defaultDistributorId());
});

test('an ISP row ignores the Distributor column entirely and is not counted', async () => {
  const name = `Ignored For ISP ${Date.now()}`;
  await makeDistributor(name);
  const email = `isp-dist-${Date.now()}@acme.test`;
  const r = await request('POST', '/api/leads/bulk', {
    token: tokens.admin,
    body: { rows: [{
      _sheet: 'ISP', _row: 2, category: 'ISP', _distributorName: name,
      organizationName: 'ISP Ignores Distributor', email,
      whatsappNumber: '9994440051', phone: '9994440052',
      requirementDetails: { bandwidthMix: ['ILL'], bandwidthSpecs: { ILL: { value: 100, unit: 'MB' } } },
    }] },
  });
  assert.equal(r.body.created, 1);
  assert.equal(r.body.distributorUnmatched, 0);
  const lead = await prisma.lead.findFirst({ where: { email }, select: { distributorId: true } });
  assert.equal(lead.distributorId, null);
});

// ── Refresh-token sessions ───────────────────────────────────────────────────
test('login returns an access token and a refresh token', async () => {
  const r = await request('POST', '/api/auth/login', {
    body: { email: 'sales_user@test.local', password: TEST_PASSWORD },
  });
  assert.equal(r.status, 200);
  assert.ok(r.body.token, 'access token');
  assert.ok(r.body.refreshToken, 'refresh token');
});

test('refresh with a valid token returns a new access token and rotates the refresh token', async () => {
  const login = await request('POST', '/api/auth/login', {
    body: { email: 'sales_user@test.local', password: TEST_PASSWORD },
  });
  const r = await request('POST', '/api/auth/refresh', { body: { refreshToken: login.body.refreshToken } });
  assert.equal(r.status, 200);
  assert.ok(r.body.token, 'new access token');
  assert.ok(r.body.refreshToken, 'rotated refresh token');
  assert.notEqual(r.body.refreshToken, login.body.refreshToken, 'refresh token is rotated');
  // The old (used) refresh token can no longer be used.
  const reuse = await request('POST', '/api/auth/refresh', { body: { refreshToken: login.body.refreshToken } });
  assert.equal(reuse.status, 401);
});

test('refresh with an unknown token → 401', async () => {
  const r = await request('POST', '/api/auth/refresh', { body: { refreshToken: 'not-a-real-token' } });
  assert.equal(r.status, 401);
});

test('refresh without a token → 400', async () => {
  const r = await request('POST', '/api/auth/refresh', { body: {} });
  assert.equal(r.status, 400);
});

test('logout revokes the refresh token so it can no longer refresh', async () => {
  const login = await request('POST', '/api/auth/login', {
    body: { email: 'sales_user@test.local', password: TEST_PASSWORD },
  });
  await request('POST', '/api/auth/logout', { token: login.body.token, body: { refreshToken: login.body.refreshToken } });
  const r = await request('POST', '/api/auth/refresh', { body: { refreshToken: login.body.refreshToken } });
  assert.equal(r.status, 401);
});

test('refresh for a deactivated user → 401 and the token is revoked', async () => {
  const password = await bcryptForAccess.hash(TEST_PASSWORD, 10);
  const email = `deact-${Date.now()}@test.local`;
  const u = await prisma.user.create({ data: { name: 'Deact', email, password, role: 'SALES_USER', accesses: ['SALES_USER'] } });
  const login = await request('POST', '/api/auth/login', { body: { email, password: TEST_PASSWORD } });
  await prisma.user.update({ where: { id: u.id }, data: { isActive: false } });
  const r = await request('POST', '/api/auth/refresh', { body: { refreshToken: login.body.refreshToken } });
  assert.equal(r.status, 401);
});

// ── Dual-role: lead-create "createDistributor" toggle ────────────────────────
const pinLeadBody = (over = {}) => ({
  category: 'PIN_RATE',
  organizationName: 'Toggle Co',
  email: 'toggle@acme.test',
  whatsappNumber: '9876543210',
  phone: '9811111111',
  requirementDetails: { estimatedUserCount: 100, ratePerUser: 40 },
  ...over,
});

test('lead create with createDistributor:true also creates a linked distributor', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: pinLeadBody({ email: 'dr-a@acme.test', whatsappNumber: '9995551001', phone: '9995551002', createDistributor: true }),
  });
  assert.equal(r.status, 201);
  const dist = await prisma.distributor.findFirst({ where: { email: 'dr-a@acme.test' } });
  assert.ok(dist, 'distributor created from the lead');
  assert.equal(r.body.data.distributorId, dist.id, 'lead linked to the new distributor');
});

test('lead create without the toggle creates no distributor for the business', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: pinLeadBody({ email: 'dr-off@acme.test', whatsappNumber: '9995551011', phone: '9995551012' }),
  });
  assert.equal(r.status, 201);
  const dist = await prisma.distributor.findFirst({ where: { email: 'dr-off@acme.test' } });
  assert.equal(dist, null, 'no distributor created when the toggle is off');
});

test('an ISP lead with createDistributor:true carries the distributor link (dual-role exception)', async () => {
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: { category: 'ISP', organizationName: 'ISP Dual', email: 'ispdual@acme.test',
      whatsappNumber: '9995551021', phone: '9995551022',
      requirementDetails: { bandwidthMix: ['ILL'], bandwidthSpecs: { ILL: { value: 100, unit: 'MB' } } },
      createDistributor: true },
  });
  assert.equal(r.status, 201);
  assert.ok(r.body.data.distributorId, 'ISP dual-role lead carries a distributor');
  const dist = await prisma.distributor.findFirst({ where: { email: 'ispdual@acme.test' } });
  assert.equal(r.body.data.distributorId, dist.id);
});

test('lead create with the toggle reuses an existing distributor for the same business', async () => {
  const existing = await prisma.distributor.create({
    data: { name: 'Existing Head', email: 'reuse@acme.test', phone: '9995551032' },
  });
  const r = await request('POST', '/api/leads', {
    token: tokens.sales,
    body: pinLeadBody({ organizationName: 'Existing Head', email: 'reuse@acme.test', whatsappNumber: '9995551031', phone: '9995551032', createDistributor: true }),
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.data.distributorId, existing.id, 'reused the existing distributor');
  const count = await prisma.distributor.count({ where: { email: 'reuse@acme.test' } });
  assert.equal(count, 1, 'no duplicate distributor');
});

// ── L3→L2 handoff completion now requires the monitoring software ────────────
test('POST /:id/l3-to-l2 rejects an incomplete monitoring set → 400', async () => {
  const lead = await createLead({ status: 'L3_TO_L2_HANDOFF' });
  const r = await request('POST', `/api/leads/${lead.id}/l3-to-l2`, {
    token: tokens.nocL2,
    body: { software: { opm: true, dude: false, cacti: true } },
  });
  assert.equal(r.status, 400);
});

test('POST /:id/l3-to-l2 with all monitoring entries completes the handoff → client handover', async () => {
  const lead = await createLead({ status: 'L3_TO_L2_HANDOFF', nocL2Config: { configType: 'PORT' } });
  const r = await request('POST', `/api/leads/${lead.id}/l3-to-l2`, {
    token: tokens.nocL2,
    body: { software: { opm: true, dude: true, cacti: true, logifyMail: true }, notes: 'handed off' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.status, 'CLIENT_HANDOVER_PENDING');
  assert.equal(r.body.data.nocL2Config.software.opm, true);
  assert.equal(r.body.data.nocL2Config.configType, 'PORT', 'stage-9 config type preserved');
});

test('POST /:id/l3-to-l2 now also requires Logify Mail', async () => {
  const lead = await createLead({ status: 'L3_TO_L2_HANDOFF', nocL2Config: { configType: 'SWITCH' } });
  const r = await request('POST', `/api/leads/${lead.id}/l3-to-l2`, {
    token: tokens.nocL2,
    body: { software: { opm: true, dude: true, cacti: true } }, // logifyMail missing
  });
  assert.equal(r.status, 400);
});

test('POST /:id/noc-l3 accepts MIKROTIK snat/dynamic pools sent as arrays (multi-pool)', async () => {
  const nocL3 = await login('NOC_L3_USER');
  const lead = await createLead({
    status: 'NOC_L3_PENDING', category: 'PIN_RATE', requirementDetails: {},
    aggregatorSelections: [{ type: 'MIKROTIK', quantity: 1 }],
    aggregatorTypes: ['MIKROTIK'], aggregatorType: 'MIKROTIK',
  });
  const r = await request('POST', `/api/leads/${lead.id}/noc-l3`, {
    token: nocL3,
    body: {
      MIKROTIK: [{
        mikrotikIdentity: 'mk-core-01', mikrotikIp: '10.0.0.2', mikrotikGateway: '10.0.0.1',
        snatPool: ['100.64.0.0/22', '100.64.4.0/22'], dynamicPool: ['10.10.0.0/16'],
        subnetMask: '10.0.0.0/29', vlan: '100',
      }],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.ipAllocation.MIKROTIK[0].snatPool, ['100.64.0.0/22', '100.64.4.0/22']);
});

test('POST /:id/noc-l3 requires the subnet mask (SM) and persists the CIDR', async () => {
  const nocL3 = await login('NOC_L3_USER');
  const mk = () => createLead({
    status: 'NOC_L3_PENDING', category: 'PIN_RATE', requirementDetails: {},
    aggregatorSelections: [{ type: 'MIKROTIK', quantity: 1 }],
    aggregatorTypes: ['MIKROTIK'], aggregatorType: 'MIKROTIK',
  });
  const base = {
    mikrotikIdentity: 'mk-1', mikrotikIp: '10.0.0.2', mikrotikGateway: '10.0.0.1',
    snatPool: ['100.64.0.0/22'], dynamicPool: ['10.10.0.0/16'], vlan: '100',
  };

  const leadA = await mk();
  const missing = await request('POST', `/api/leads/${leadA.id}/noc-l3`, { token: nocL3, body: { MIKROTIK: [{ ...base }] } });
  assert.notEqual(missing.status, 200, 'subnet mask is required');

  const leadB = await mk();
  const ok = await request('POST', `/api/leads/${leadB.id}/noc-l3`, {
    token: nocL3, body: { MIKROTIK: [{ ...base, subnetMask: '10.0.0.0/29' }] },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.ipAllocation.MIKROTIK[0].subnetMask, '10.0.0.0/29');
});

test('GET /api/leads?assignedSalesId= lets an admin filter by lead owner', async () => {
  const owner = await prisma.user.findFirst({ where: { email: 'sales_user@test.local' } });
  await createLead({ organizationName: 'Owned Co', email: `owned-${Date.now()}@x.test`, assignedSalesId: owner.id });
  await createLead({ organizationName: 'Other Co', email: `other-${Date.now()}@x.test`, assignedSalesId: userId('ADMIN') });
  const r = await request('GET', `/api/leads?assignedSalesId=${owner.id}`, { token: tokens.admin });
  assert.equal(r.status, 200);
  assert.ok(r.body.items.length >= 1);
  assert.ok(r.body.items.every((l) => l.assignedSalesId === owner.id), 'only that owner’s leads');
});
