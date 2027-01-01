// rhenium.accurova.com: the studio page (static assets, web/dist) plus Google sign-in and the project
// copies kept in your account, so the same projects show up on every device you sign in on.
//
//   POST /auth/google               {credential: <GIS ID token>} -> session cookie (Route B, brand google-login.md)
//   GET  /auth/logout               clears it
//   GET  /auth/me                   {configured, user: {email, name} | null}
//   GET  /cloud/projects            [{name, kind, size, updated_at, device}] for the signed-in account
//   GET  /cloud/projects/:name      the project's bundle (JSON text, stored as sent) + X-Updated-At
//   PUT  /cloud/projects/:name?kind=&device=&base=<updated_at seen last>   body: bundle; 409 if someone else
//                                   saved since <base> (send base=force to overwrite)
//   DELETE /cloud/projects/:name
//
// Only the small project files go here (edit, transcript, notes, a list of the media file names and sizes): footage,
// renders and the editing itself stay on each device, in studio.py. Bundles are stored as text and never parsed here,
// so a 40-minute transcript costs no CPU.
//
// Data: schema accurova_vanadium (thebooleanjulian-db) via the HYPERDRIVE binding. Config: GOOGLE_CLIENT_ID
// (var, shared fleet client, not secret) + SESSION_SECRET (secret). No client secret: GIS ID-token flow.
// Without them, /auth/me says configured:false and the page hides sign-in. Rows keyed by Google sub.
import { withDb } from 'thebooleanjulian-bot-core/db';

const COOKIE = 'rhenium';
const MAX_AGE = 30 * 24 * 3600;
const MAX_BUNDLE = 4 * 1024 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const KINDS = new Set(['interview', 'presentation', 'reel']);

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Sign-in shows only when it can work end to end: Google client, cookie key and the database binding.
const configured = (env) => Boolean(env.GOOGLE_CLIENT_ID && env.SESSION_SECRET && (env.HYPERDRIVE || env.SQL));

// ── cookies (AES-GCM sealed, same scheme as rothko-cal) ──────────────────────────────────────────────────────
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function key(env) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.SESSION_SECRET));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(env, data, maxAge) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify({ d: data, exp: Date.now() + maxAge * 1000 }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(env), plain));
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv); out.set(sealed, 12);
  return b64url(out);
}

async function unseal(env, request, name) {
  const raw = (request.headers.get('Cookie') || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  if (!raw || !env.SESSION_SECRET) return null;
  try {
    const bytes = unb64url(raw.slice(name.length + 1));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await key(env), bytes.slice(12));
    const { d, exp } = JSON.parse(new TextDecoder().decode(plain));
    return exp > Date.now() ? d : null;
  } catch {
    return null; // tampered or rotated secret: signed out
  }
}

const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
const clear = (name) => `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

// ── responses ────────────────────────────────────────────────────────────────────────────────────────────────
function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
}

function redirect(location, ...cookies) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers });
}

// ── Google sign-in, Route B GIS ID token (thebooleanjulian-brand/docs/patterns/google-login.md §4) ──────────
// Page loads GIS, POSTs the ID token here; we verify RS256 against Google JWKS, iss/aud/exp/email_verified,
// then seal {sub,email,name} into the session cookie. No client secret, no callback URI per host.
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
let jwksCache = { keys: null, exp: 0 };

async function googleKeys(env) {
  if (env.GOOGLE_JWKS) return env.GOOGLE_JWKS.keys; // tests inject a local JWKS; never set in production
  if (jwksCache.keys && jwksCache.exp > Date.now()) return jwksCache.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new HttpError(502, 'Could not reach Google to verify sign-in');
  const { keys } = await res.json();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') || '')?.[1] || 3600);
  jwksCache = { keys, exp: Date.now() + maxAge * 1000 };
  return keys;
}

const b64urlJson = (part) => JSON.parse(new TextDecoder().decode(unb64url(part)));

export async function verifyGoogleIdToken(env, idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new HttpError(401, 'Bad sign-in token');
  let header, claims;
  try { header = b64urlJson(parts[0]); claims = b64urlJson(parts[1]); } catch { throw new HttpError(401, 'Bad sign-in token'); }
  if (header.alg !== 'RS256' || !header.kid) throw new HttpError(401, 'Bad sign-in token');
  const jwk = (await googleKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk) throw new HttpError(401, 'Unknown sign-in key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64url(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  const issOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
  if (!ok || !issOk || claims.aud !== env.GOOGLE_CLIENT_ID || !claims.sub ||
      !(claims.exp * 1000 > Date.now()) || claims.email_verified !== true) {
    throw new HttpError(401, 'Sign-in token refused');
  }
  return { sub: String(claims.sub), email: claims.email || '', name: claims.name || '' };
}

async function googleSignIn(request, env) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) throw new HttpError(403, 'Cross-site request refused');
  const body = await request.json().catch(() => ({}));
  const user = await verifyGoogleIdToken(env, body.credential);
  return json({ ok: true, user: { email: user.email, name: user.name } }, 200,
    { 'Set-Cookie': cookie(COOKIE, await seal(env, user, MAX_AGE), MAX_AGE) });
}

// ── projects ─────────────────────────────────────────────────────────────────────────────────────────────────
// Every /cloud query runs in one transaction with app.user_sub set txn-locally, so the RLS policy
// (own_projects: user_sub = current_setting('app.user_sub', true)) isolates rows even if a WHERE is missed.
// set_config(..., true) is transaction-local: Hyperdrive pooling cannot leak it to the next request.
const withUserDb = (env, ctx, user, fn) => withDb(env, ctx, (sql) => sql.begin(async (tx) => {
  await tx`select set_config('app.user_sub', ${user.sub}, true)`;
  return fn(tx);
}));

async function projects(request, env, ctx, user, name) {
  if (request.method !== 'GET') {
    // Writes only from this site's own page: a cross-site form can't send JSON with this Origin.
    if (request.headers.get('Origin') !== new URL(request.url).origin) throw new HttpError(403, 'Cross-site request refused');
  }
  if (name === null) {
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const rows = await withUserDb(env, ctx, user, (sql) => sql`
      select name, kind, size, updated_at, device from accurova_vanadium.projects where user_sub = ${user.sub} order by updated_at desc`);
    return json({ projects: rows.map((r) => ({ ...r, updated_at: new Date(r.updated_at).toISOString() })) });
  }
  if (!NAME_RE.test(name)) throw new HttpError(400, 'Bad project name');

  if (request.method === 'GET') {
    const rows = await withUserDb(env, ctx, user, (sql) => sql`
      select bundle, updated_at from accurova_vanadium.projects where user_sub = ${user.sub} and name = ${name}`);
    if (!rows.length) throw new HttpError(404, 'Not in your account');
    return new Response(rows[0].bundle, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Updated-At': new Date(rows[0].updated_at).toISOString() } });
  }

  if (request.method === 'DELETE') {
    await withUserDb(env, ctx, user, (sql) => sql`delete from accurova_vanadium.projects where user_sub = ${user.sub} and name = ${name}`);
    return json({ ok: true });
  }

  if (request.method === 'PUT') {
    const q = new URL(request.url).searchParams;
    const kind = q.get('kind') || '';
    if (!KINDS.has(kind)) throw new HttpError(400, 'Bad kind');
    const device = (q.get('device') || '').slice(0, 60);
    const base = q.get('base') || '';
    const bundle = await request.text();
    const size = new TextEncoder().encode(bundle).length;
    if (size > MAX_BUNDLE) throw new HttpError(413, 'Project too large to keep in your account (over 4 MB)');
    if (!bundle.startsWith('{')) throw new HttpError(400, 'Bundle must be JSON');
    return withUserDb(env, ctx, user, async (sql) => {
      const [cur] = await sql`select updated_at from accurova_vanadium.projects where user_sub = ${user.sub} and name = ${name}`;
      const curAt = cur ? new Date(cur.updated_at).toISOString() : '';
      if (cur && base !== 'force' && base !== curAt) {
        throw Object.assign(new HttpError(409, 'Changed on another device since this one last synced'), { updated_at: curAt });
      }
      if (!cur && base && base !== 'force') throw Object.assign(new HttpError(409, 'Removed from your account on another device'), { updated_at: '' });
      const [row] = await sql`
        insert into accurova_vanadium.projects (user_sub, name, kind, bundle, size, device, updated_at)
        values (${user.sub}, ${name}, ${kind}, ${bundle}, ${size}, ${device}, now())
        on conflict (user_sub, name) do update
          set kind = excluded.kind, bundle = excluded.bundle, size = excluded.size, device = excluded.device, updated_at = now()
        returning updated_at`;
      return json({ ok: true, updated_at: new Date(row.updated_at).toISOString() });
    });
  }
  throw new HttpError(405, 'Method not allowed');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/auth/me') {
        if (!configured(env)) return json({ configured: false, user: null });
        const u = await unseal(env, request, COOKIE);
        return json({ configured: true, client_id: env.GOOGLE_CLIENT_ID, user: u ? { email: u.email, name: u.name } : null });
      }
      if (path.startsWith('/auth/') || path.startsWith('/cloud/')) {
        if (!configured(env)) throw new HttpError(503, 'Sign-in is not set up on this site yet');
      }
      if (path === '/auth/google') {
        if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed');
        return await googleSignIn(request, env);
      }
      if (path === '/auth/logout') return redirect(`${url.origin}/`, clear(COOKIE));
      if (path === '/cloud/projects' || path.startsWith('/cloud/projects/')) {
        const user = await unseal(env, request, COOKIE);
        if (!user) throw new HttpError(401, 'Sign in to sync projects');
        const name = path === '/cloud/projects' ? null : decodeURIComponent(path.slice('/cloud/projects/'.length));
        return await projects(request, env, ctx, user, name);
      }
      if (path.startsWith('/auth/') || path.startsWith('/cloud/')) throw new HttpError(404, 'Not found');
      return env.ASSETS.fetch(request);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, ...(err.updated_at !== undefined ? { updated_at: err.updated_at } : {}) }, err.status);
      console.error('request failed:', String(err.message).replace(/postgres(ql)?:\/\/\S+/g, '<conn>'));
      return json({ error: 'Server error' }, 500);
    }
  }
};
