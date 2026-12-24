import {
  Arrivals,
  BusRouteCollection,
  BusStopCollection,
  DivvyStations,
  ErrorResponse,
  type LayerKey,
  MetraLineCollection,
  MetraStationCollection,
  TransitLineCollection,
  TransitStationCollection,
} from '@wm/shared';
import type { z } from 'zod';
import type { Env, Forwardable } from '../env.js';
import { HttpError } from '../lib/errors.js';
import { fetchJsonWithEtag, UpstreamError } from '../lib/http.js';

/**
 * Commuter Assistant's transit API on AWS (wramirez09/commuter-assistant). It
 * serves the same paths and shapes as this API, so a forwarded request keeps its
 * path. TRANSIT_API_FORWARD picks which requests go there.
 */
const SERVICE = 'transit-api';

const LAYERS = {
  'transit-lines': TransitLineCollection,
  'transit-stations': TransitStationCollection,
  'bus-routes': BusRouteCollection,
  'bus-stops': BusStopCollection,
  'metra-lines': MetraLineCollection,
  'metra-stations': MetraStationCollection,
} as const satisfies Partial<Record<LayerKey, z.ZodTypeAny>>;
type TransitLayer = keyof typeof LAYERS;

export const forwards = (env: Env, what: Forwardable): boolean => Boolean(env.TRANSIT_API_URL) && env.TRANSIT_API_FORWARD.includes(what);

/**
 * Both budgets stay under the app's 10 s request timeout, so it gets our error
 * rather than its own. A cold layer request reads the stop index from S3 before it
 * answers and can take about 4 s, so it gets one long attempt instead of two short ones.
 */
const ARRIVALS_BUDGET = { timeoutMs: 4000, retries: 1 };
const LAYER_BUDGET = { timeoutMs: 8000, retries: 0 };
type Budget = typeof ARRIVALS_BUDGET;

/** True when `key` is a transit layer that AWS answers. */
export const isTransitLayer = (env: Env, key: LayerKey): key is TransitLayer => key in LAYERS && forwards(env, `layers:${key as TransitLayer}`);

export async function forwardedArrivals(env: Env, stop: string, mode: z.infer<typeof Arrivals>['mode']) {
  return (await get(env, `/v1/transit/arrivals?${new URLSearchParams({ stop, mode })}`, Arrivals, ARRIVALS_BUDGET)).data;
}

export async function forwardedDivvy(env: Env) {
  return (await get(env, '/v1/transit/divvy', DivvyStations, ARRIVALS_BUDGET)).data;
}

export const forwardedLayer = (env: Env, key: TransitLayer) => get<z.ZodTypeAny>(env, `/v1/layers/${key}`, LAYERS[key], LAYER_BUDGET);

async function get<S extends z.ZodTypeAny>(env: Env, path: string, schema: S, budget: Budget): Promise<{ data: z.output<S>; etag: string | null }> {
  const res = await fetchJsonWithEtag<unknown>(`${env.TRANSIT_API_URL!.replace(/\/+$/, '')}${path}`, {
    service: SERVICE,
    ...budget,
    headers: { 'x-api-key': env.TRANSIT_API_KEY! },
  }).catch((err: unknown) => {
    throw clientError(err) ?? err;
  });
  const parsed = schema.safeParse(res.data);
  if (!parsed.success) throw new UpstreamError(SERVICE, null, `unexpected response shape: ${parsed.error.issues[0]?.path.join('.')}`);
  return { data: parsed.data, etag: res.etag };
}

/**
 * A 400 or 404 the transit API wrote itself ("No bus stop 99999.") is the
 * caller's to see. Everything else stays an UpstreamError, so a 502: a 401 or 403
 * is about our key, and the app would read a 401 as its own session expiring;
 * API Gateway's bare 404 means the route is not deployed, not that a stop is unknown.
 */
function clientError(err: unknown): HttpError | null {
  if (!(err instanceof UpstreamError) || (err.status !== 400 && err.status !== 404)) return null;
  try {
    const body = ErrorResponse.safeParse(JSON.parse(err.body ?? ''));
    return body.success ? new HttpError(err.status, body.data.message) : null;
  } catch {
    return null;
  }
}
