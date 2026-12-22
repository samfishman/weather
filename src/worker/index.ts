// Cloudflare Worker: serves the dashboard (static assets) and /api/forecast, which builds the data bundle
// from Open-Meteo and caches it. Responses from the Single Runs API never change for a given run, so they
// are cached for a day. A bundle is fresh for 15 minutes; older copies are kept for a day and served when a
// rebuild fails (Open-Meteo throttles bursts from the shared Workers IPs). `part=main` answers without waiting
// for the model runs: with a fresh complete bundle if there is one, else with a new main forecast and the runs from
// an older bundle. A build that takes too long answers with the runs it has. Only complete bundles are cached.

import { RUNS_DEADLINE_MS, UpstreamError, buildBundle, fetchJsonVia, runComplete, withRuns, type FetchJson } from '../shared/bundle';
import { MAX_ELEVATION, MIN_ELEVATION } from '../shared/openmeteo';
import type { BlendMode, Bundle } from '../shared/types';

interface Env {
  ASSETS: Fetcher;
  CACHE?: KVNamespace;
}

const BUNDLE_TTL = 15 * 60;
const STALE_TTL = 24 * 60 * 60;
const RUN_TTL = 24 * 60 * 60;
const META_TTL = 5 * 60;
/** The main forecast is built twice on a first visit (part=main, then the full bundle); this saves the second fetch. */
const FORECAST_TTL = 5 * 60;
/** Responses kept in memory. A run is about 1 MB once parsed, and an isolate has 128 MB. */
const MEMORY_ENTRIES = 48;

// Per-isolate memory cache in front of KV.
const memory = new Map<string, { expires: number; value: unknown }>();

function memGet<T>(key: string): T | undefined {
  const hit = memory.get(key);
  if (hit && hit.expires > Date.now()) return hit.value as T;
  memory.delete(key);
  return undefined;
}

function memSet(key: string, value: unknown, ttl: number) {
  memory.delete(key);
  memory.set(key, { expires: Date.now() + ttl * 1000, value });
  // Oldest first: a Map keeps insertion order.
  while (memory.size > MEMORY_ENTRIES) memory.delete(memory.keys().next().value!);
}

async function sha(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/** FetchJson with caching for responses that are safe to reuse. */
function cachedFetchJson(env: Env, ctx: ExecutionContext): FetchJson {
  const base = fetchJsonVia(fetch);
  return async (url) => {
    const isRun = url.startsWith('https://single-runs-api.');
    const isMeta = url.includes('/static/meta.json');
    const ttl = isRun ? RUN_TTL : isMeta ? META_TTL : FORECAST_TTL;
    const key = `u2:${await sha(url)}`; // u2: u: entries may hold partly published runs
    const mem = memGet(key);
    if (mem !== undefined) return mem;
    if (isRun && env.CACHE) {
      const kv = await env.CACHE.get(key, 'json');
      if (kv) {
        memSet(key, kv, ttl);
        return kv;
      }
    }
    const value = await base(url);
    if (isRun && !runComplete(value)) {
      // A run that is still being published can come back partly empty; keep it only briefly.
      memSet(key, value, META_TTL);
      return value;
    }
    memSet(key, value, ttl);
    if (isRun && env.CACHE) ctx.waitUntil(env.CACHE.put(key, JSON.stringify(value), { expirationTtl: ttl }));
    return value;
  };
}

/** A numeric query parameter, or null when it's missing or not a number. */
function numberParam(params: URLSearchParams, name: string): number | null {
  const text = params.get(name)?.trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
  });
}

async function handleForecast(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const lat = numberParam(params, 'lat') ?? NaN;
  const lon = numberParam(params, 'lon') ?? NaN;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return json({ error: 'lat and lon are required' }, 400);
  }
  const b = params.get('blend');
  const blendMode: BlendMode = b === 'median' || b === 'best_match' ? b : 'auto';
  const elevation = numberParam(params, 'elev');
  if (elevation != null && (elevation < MIN_ELEVATION || elevation > MAX_ELEVATION)) return json({ error: 'elev is out of range' }, 400);
  // Round to ~1 km so nearby requests share a cache entry.
  const rlat = Math.round(lat * 100) / 100;
  const rlon = Math.round(lon * 100) / 100;
  // A chosen elevation changes the forecast, so it is part of the key.
  const elevKey = elevation == null ? 'terrain' : String(Math.round(elevation));
  const key = `b:v8:${rlat},${rlon}:${elevKey}:${blendMode}`;

  const headers = (cache: string, maxAge = BUNDLE_TTL) => ({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': `public, max-age=${Math.max(0, Math.round(maxAge))}`,
    'x-cache': cache,
  });
  const now = Date.now();
  // The browser may keep a cached bundle only until the Worker itself would replace it.
  const freshFor = (t: number) => BUNDLE_TTL - (now - t) / 1000;
  const mem = memGet<{ body: string; t: number }>(key);
  if (mem && freshFor(mem.t) > 0) return new Response(mem.body, { headers: headers('memory', freshFor(mem.t)) });
  let stale = mem;
  if (!stale && env.CACHE) {
    const kv = await env.CACHE.getWithMetadata<{ t: number }>(key);
    if (kv.value && kv.metadata?.t) {
      stale = { body: kv.value, t: kv.metadata.t };
      memSet(key, stale, STALE_TTL);
      if (freshFor(stale.t) > 0) return new Response(stale.body, { headers: headers('kv', freshFor(stale.t)) });
    }
  }

  try {
    const mainOnly = params.get('part') === 'main';
    let bundle = await buildBundle(rlat, rlon, {
      fetchJson: cachedFetchJson(env, ctx),
      blendMode,
      elevation,
      mainOnly,
      deadlineMs: RUNS_DEADLINE_MS,
      onBackground: (rest) => ctx.waitUntil(rest),
    });
    if (mainOnly && stale) bundle = withRuns(bundle, JSON.parse(stale.body) as Bundle);
    const body = JSON.stringify(bundle);
    if (bundle.runsStatus !== 'complete') return new Response(body, { headers: { ...headers('miss'), 'cache-control': 'no-store' } });
    memSet(key, { body, t: now }, STALE_TTL);
    if (env.CACHE) ctx.waitUntil(env.CACHE.put(key, body, { expirationTtl: STALE_TTL, metadata: { t: now } }));
    return new Response(body, { headers: headers('miss') });
  } catch (e) {
    // Open-Meteo busy: serve the last good forecast if there is one, so the page never comes up empty.
    if (stale) return new Response(stale.body, { headers: { ...headers('stale', 60), 'x-stale-age': String(Math.round((now - stale.t) / 1000)) } });
    // Otherwise the browser falls back to calling Open-Meteo itself.
    const status = e instanceof UpstreamError ? e.status : 0;
    return json({ error: e instanceof Error ? e.message : String(e), upstreamStatus: status }, status === 429 ? 503 : 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/forecast') return handleForecast(request, env, ctx);
    if (pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
