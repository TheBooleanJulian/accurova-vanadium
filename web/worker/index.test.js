// node --test   (from web/worker)
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from './index.js';

const ORIGIN = 'https://rhenium.accurova.com';
const b64url = (s) => Buffer.from(s).toString('base64url');

// In-memory stand-in for accurova_vanadium.projects, answering the Worker's few queries by their text.
let rows, appUserSub = null; // simulates RLS: a query sees only rows where user_sub = app.user_sub
function fakeSql(strings, ...v) {
  const q = strings.join('?').replace(/\s+/g, ' ').trim();
  if (q.startsWith('select set_config')) { appUserSub = v[0]; return Promise.resolve([{ set_config: v[0] }]); }
  const visible = (r) => r.user_sub === appUserSub;
  const key = (sub, name) => `${sub}|${name}`;
  if (q.startsWith('select name, kind, size, updated_at, device')) return Promise.resolve([...rows.values()].filter((r) => r.user_sub === v[0] && visible(r)));
  if (q.startsWith('select bundle, updated_at')) return Promise.resolve(rows.has(key(v[0], v[1])) && visible(rows.get(key(v[0], v[1]))) ? [rows.get(key(v[0], v[1]))] : []);
  if (q.startsWith('select updated_at')) return Promise.resolve(rows.has(key(v[0], v[1])) && visible(rows.get(key(v[0], v[1]))) ? [rows.get(key(v[0], v[1]))] : []);
  if (q.startsWith('delete')) { const r = rows.get(key(v[0], v[1])); if (r && visible(r)) rows.delete(key(v[0], v[1])); return Promise.resolve([]); }
  if (q.startsWith('insert')) {
    const [user_sub, name, kind, bundle, size, device] = v;
    const prev = rows.get(key(user_sub, name));
    const updated_at = new Date(Math.max(Date.now(), prev ? prev.updated_at.getTime() + 1 : 0));
    if (user_sub !== appUserSub) throw new Error('new row violates row-level security policy');
    rows.set(key(user_sub, name), { user_sub, name, kind, bundle, size, device, updated_at });
    return Promise.resolve([{ updated_at }]);
  }
  throw new Error('unexpected query: ' + q);
}

fakeSql.begin = async (fn) => { const prev = appUserSub; try { return await fn(fakeSql); } finally { appUserSub = prev; } };
const env = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', SESSION_SECRET: 'test-secret', SQL: fakeSql,
  ASSETS: { fetch: () => new Response('<!doctype html>page', { headers: { 'Content-Type': 'text/html' } }) } };
const ctx = { waitUntil() {} };
beforeEach(() => { rows = new Map(); appUserSub = null; });

const call = (path, init = {}, e = env) => worker.fetch(new Request(ORIGIN + path, init), e, ctx);
const cookieOf = (res, name) => res.headers.getSetCookie().find((c) => c.startsWith(name + '=')).split(';')[0];

// Local RSA key standing in for Google: env.GOOGLE_JWKS injects its public half, no network.
const keyPair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
env.GOOGLE_JWKS = { keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] };

async function idToken(claims = {}, kid = 'test-key') {
  const head = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: 'https://accounts.google.com', aud: env.GOOGLE_CLIENT_ID, sub: '1001',
    email: 'julian@example.com', email_verified: true, name: 'Julian', exp: Math.floor(Date.now() / 1000) + 3600, ...claims }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(head + '.' + body));
  return `${head}.${body}.${Buffer.from(sig).toString('base64url')}`;
}

async function signIn(sub = '1001', email = 'julian@example.com') {
  const credential = await idToken({ sub, email });
  const back = await call('/auth/google', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }) });
  return { back, cookie: cookieOf(back, 'rhenium') };
}

test('GIS sign-in round trip: ID token -> session cookie, /auth/me exposes client_id only', async () => {
  const { back, cookie } = await signIn();
  assert.equal(back.status, 200);
  assert.match(back.headers.getSetCookie().join('\n'), /rhenium=.*HttpOnly; Secure; SameSite=Lax/);
  const me = await (await call('/auth/me', { headers: { Cookie: cookie } })).json();
  assert.deepEqual(me, { configured: true, client_id: env.GOOGLE_CLIENT_ID, user: { email: 'julian@example.com', name: 'Julian' } });
});

test('GIS refuses forged, wrong-aud, wrong-iss, expired, unverified and cross-site tokens', async () => {
  const post = (credential, origin = ORIGIN) => call('/auth/google', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ credential }) });
  assert.equal((await post('h.' + b64url(JSON.stringify({ sub: '1' })) + '.AAAA')).status, 401); // forged signature
  assert.equal((await post(await idToken({ aud: 'other-app' }))).status, 401);
  assert.equal((await post(await idToken({ iss: 'https://evil.example' }))).status, 401);
  assert.equal((await post(await idToken({ exp: Math.floor(Date.now() / 1000) - 10 }))).status, 401);
  assert.equal((await post(await idToken({ email_verified: false }))).status, 401);
  assert.equal((await post(await idToken({}, 'unknown-kid'))).status, 401);
  assert.equal((await post(await idToken(), 'https://evil.example')).status, 403);
  assert.equal((await call('/auth/google')).status, 405);
});

test('not configured: page still served, sign-in hidden, cloud routes 503', async () => {
  const bare = { ASSETS: env.ASSETS };
  assert.deepEqual(await (await call('/auth/me', {}, bare)).json(), { configured: false, user: null });
  const noDb = { ...env, SQL: undefined };           // Google secrets set before the database: still hidden
  assert.deepEqual(await (await call('/auth/me', {}, noDb)).json(), { configured: false, user: null });
  assert.equal((await call('/cloud/projects', {}, bare)).status, 503);
  assert.equal(await (await call('/', {}, bare)).text(), '<!doctype html>page');
});

test('projects need a session; a forged cookie is signed out', async () => {
  assert.equal((await call('/cloud/projects')).status, 401);
  assert.equal((await call('/cloud/projects', { headers: { Cookie: 'rhenium=AAAA' } })).status, 401);
});

test('save, list, fetch, conflict, force, delete; accounts are separate', async () => {
  const { cookie } = await signIn('1001');
  const put = (name, body, base = '', c = cookie, origin = ORIGIN) => call(`/cloud/projects/${name}?kind=interview&device=PC&base=${encodeURIComponent(base)}`,
    { method: 'PUT', body, headers: { Cookie: c, Origin: origin, 'Content-Type': 'application/json' } });

  const first = await (await put('talk', '{"v":1,"preset":"a"}')).json();
  assert.ok(first.updated_at);
  const list = await (await call('/cloud/projects', { headers: { Cookie: cookie } })).json();
  assert.deepEqual(list.projects.map((p) => [p.name, p.kind, p.device]), [['talk', 'interview', 'PC']]);
  const got = await call('/cloud/projects/talk', { headers: { Cookie: cookie } });
  assert.equal(await got.text(), '{"v":1,"preset":"a"}');
  assert.equal(got.headers.get('X-Updated-At'), first.updated_at);

  const second = await (await put('talk', '{"v":1,"preset":"b"}', first.updated_at)).json();
  const stale = await put('talk', '{"v":1,"preset":"c"}', first.updated_at);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).updated_at, second.updated_at);
  assert.equal((await put('talk', '{"v":1,"preset":"c"}', 'force')).status, 200);

  const other = (await signIn('2002', 'client@example.com')).cookie;
  assert.equal((await call('/cloud/projects/talk', { headers: { Cookie: other } })).status, 404);
  assert.deepEqual((await (await call('/cloud/projects', { headers: { Cookie: other } })).json()).projects, []);

  assert.equal((await put('talk', '{}', 'force', other)).status, 200); // B saving own 'talk' must not touch A's row
  assert.equal(await (await call('/cloud/projects/talk', { headers: { Cookie: cookie } })).text(), '{"v":1,"preset":"c"}');
  const delOther = await call('/cloud/projects/talk', { method: 'DELETE', headers: { Cookie: other, Origin: ORIGIN } });
  assert.equal(delOther.status, 200);
  assert.equal((await call('/cloud/projects/talk', { headers: { Cookie: cookie } })).status, 200); // A's row survives B's delete
  assert.equal((await put('talk', '{}', 'force', cookie, 'https://evil.example')).status, 403);
  const del = await call('/cloud/projects/talk', { method: 'DELETE', headers: { Cookie: cookie, Origin: ORIGIN } });
  assert.equal(del.status, 200);
  assert.equal((await call('/cloud/projects/talk', { headers: { Cookie: cookie } })).status, 404);
});

test('rejects bad names, kinds, non-JSON and oversize bundles', async () => {
  const { cookie } = await signIn();
  const h = { Cookie: cookie, Origin: ORIGIN };
  assert.equal((await call('/cloud/projects/..%2Fx?kind=interview', { method: 'PUT', body: '{}', headers: h })).status, 400);
  assert.equal((await call('/cloud/projects/ok?kind=movie', { method: 'PUT', body: '{}', headers: h })).status, 400);
  assert.equal((await call('/cloud/projects/ok?kind=reel', { method: 'PUT', body: 'hello', headers: h })).status, 400);
  assert.equal((await call('/cloud/projects/ok?kind=reel', { method: 'PUT', body: '{' + 'x'.repeat(4 * 1024 * 1024) + '}', headers: h })).status, 413);
});
