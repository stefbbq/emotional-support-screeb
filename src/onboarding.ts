import { BungieClient, exchangeBungieToken, type BungieSecrets } from './bungie.ts';

const stateCookie = '__Host-screeb-signin';
const sessionCookie = '__Host-screeb-setup';
const statePrefix = 'site-';
const stateSeconds = 10 * 60;
const sessionSeconds = 60 * 60;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const bungieCallback = '/auth/bungie/callback';

export interface OnboardingEnv extends BungieSecrets {
  MCP_RESOURCE: string;
  ONBOARDING_SESSION_KEY: string;
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}

async function sessionKey(env: OnboardingEnv) {
  return crypto.subtle.importKey('raw', decode(env.ONBOARDING_SESSION_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(env: OnboardingEnv, purpose: string, value: string, maxAge: number) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = encoder.encode(JSON.stringify({ value, expiresAt: Date.now() + maxAge * 1000 }));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: encoder.encode(`${purpose}:${new URL(env.MCP_RESOURCE).origin}`) }, await sessionKey(env), payload);
  return `${encode(iv)}.${encode(new Uint8Array(ciphertext))}`;
}

async function readCookie(request: Request, env: OnboardingEnv, name: string) {
  const entry = request.headers.get('Cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  if (!entry || !env.ONBOARDING_SESSION_KEY) return undefined;
  try {
    const [iv, ciphertext, extra] = entry.slice(name.length + 1).split('.');
    if (!iv || !ciphertext || extra !== undefined || ciphertext.length > 4096) return undefined;
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv),
      additionalData: encoder.encode(`${name}:${new URL(env.MCP_RESOURCE).origin}`) }, await sessionKey(env), decode(ciphertext));
    const data: { value: string; expiresAt: number } = JSON.parse(decoder.decode(plaintext));
    return data.expiresAt > Date.now() && typeof data.value === 'string' ? data.value : undefined;
  } catch {
    return undefined;
  }
}

function cookie(name: string, value: string, maxAge: number) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

export function readSiteAccount(request: Request, env: OnboardingEnv) {
  return readCookie(request, env, sessionCookie);
}

export function bungieAuthorizeUrl(env: OnboardingEnv, state: string) {
  const url = new URL('https://www.bungie.net/en/oauth/authorize');
  url.search = new URLSearchParams({ client_id: env.BUNGIE_CLIENT_ID, response_type: 'code', state,
    redirect_uri: new URL(bungieCallback, env.MCP_RESOURCE).href }).toString();
  return url.href;
}

export async function beginSiteSignIn(env: OnboardingEnv) {
  const state = `${statePrefix}${crypto.randomUUID()}`;
  const sealed = await seal(env, stateCookie, state, stateSeconds);
  return { url: bungieAuthorizeUrl(env, state), headers: new Headers({ 'Set-Cookie': cookie(stateCookie, sealed, stateSeconds) }) };
}

export function isSiteSignIn(url: URL) {
  return url.searchParams.get('state')?.startsWith(statePrefix) ?? false;
}

export async function finishSiteSignIn(request: Request, url: URL, env: OnboardingEnv) {
  const expected = await readCookie(request, env, stateCookie);
  if (!expected || expected !== url.searchParams.get('state')) return { status: 'expired' } as const;
  const headers = new Headers({ 'Set-Cookie': cookie(stateCookie, '', 0) });
  const code = url.searchParams.get('code');
  if (!code || url.searchParams.has('error')) return { status: 'cancelled', headers } as const;

  const grant = await exchangeBungieToken(env, { grant_type: 'authorization_code', code,
    redirect_uri: new URL(bungieCallback, env.MCP_RESOURCE).href });
  const account = await new BungieClient(env.BUNGIE_API_KEY, grant.accessToken).account().catch(() => undefined);
  const name = account?.bungieNetUser.displayName?.trim().slice(0, 96) || 'Bungie account';
  const sealed = await seal(env, sessionCookie, name, sessionSeconds);
  headers.append('Set-Cookie', cookie(sessionCookie, sealed, sessionSeconds));
  return { status: 'signed-in', headers } as const;
}

export function clearSiteAccount() {
  const headers = new Headers();
  headers.append('Set-Cookie', cookie(sessionCookie, '', 0));
  headers.append('Set-Cookie', cookie(stateCookie, '', 0));
  return headers;
}
