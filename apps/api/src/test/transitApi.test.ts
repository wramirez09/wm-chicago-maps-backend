import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../env.js';
import { invalidate } from '../lib/cache.js';
import { buildServer } from '../server.js';

/** A stand-in for the AWS API on localhost, so headers, status codes and ETags are real. */
type Reply = { status: number; body: unknown; etag?: string; delayMs?: number };
let next: Reply;
let seen: { url: string; key: unknown }[] = [];
let aws: Server;
let app: Awaited<ReturnType<typeof buildServer>>;

const base = { DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', JWT_SECRET: 'x'.repeat(40), NODE_ENV: 'test', LOG_LEVEL: 'fatal' };
const arrivals = {
  stop: '1184', mode: 'bus', fetchedAt: '2026-12-24T18:00:00.000Z',
  arrivals: [{ route: '22', destination: 'Howard', arrivesAt: '2026-12-24T18:05:00.000Z', minutes: 5, live: true, delayed: false }],
};
const stops = {
  type: 'FeatureCollection',
  features: [{ type: 'Feature', id: '1184', geometry: { type: 'Point', coordinates: [-87.65, 41.94] }, properties: { name: 'Clark & Belmont', stopId: '1184', routes: '22, 36' } }],
};
const get = (url: string, headers = {}) => app.inject({ method: 'GET', url, headers });
const BUS = '/v1/transit/arrivals?stop=1184&mode=bus';

beforeAll(async () => {
  aws = createServer(async (req, res) => {
    seen.push({ url: req.url ?? '', key: req.headers['x-api-key'] });
    if (next.delayMs) await new Promise((r) => setTimeout(r, next.delayMs));
    res.writeHead(next.status, { 'content-type': 'application/json', ...(next.etag ? { etag: next.etag } : {}) });
    res.end(JSON.stringify(next.body));
  });
  await new Promise<void>((r) => aws.listen(0, '127.0.0.1', r));
  const port = (aws.address() as AddressInfo).port;
  app = await buildServer(loadEnv({ ...base, TRANSIT_API_URL: `http://127.0.0.1:${port}/`, TRANSIT_API_KEY: 'k' }));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await new Promise((r) => aws.close(r));
});
beforeEach(() => {
  seen = [];
  invalidate('aws:');
});

describe('transit forwarding', () => {
  it('forwards bus arrivals with the key and returns the body unchanged', async () => {
    next = { status: 200, body: arrivals };
    const res = await get(BUS);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(arrivals);
    expect(seen).toEqual([{ url: '/v1/transit/arrivals?stop=1184&mode=bus', key: 'k' }]);
    await get(BUS);
    expect(seen).toHaveLength(1);
  });

  it('serves a forwarded layer without the database, and revalidates by ETag', async () => {
    next = { status: 200, body: stops, etag: '"v1"' };
    const res = await get('/v1/layers/bus-stops');
    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).toBe('"v1"');
    expect(res.json()).toEqual(stops);
    expect((await get('/v1/layers/bus-stops', { 'if-none-match': '"v1"' })).statusCode).toBe(304);
    expect(seen).toHaveLength(1);
  });

  it('waits out a cold layer request that is slower than the arrivals timeout', async () => {
    next = { status: 200, body: stops, delayMs: 4500 };
    expect((await get('/v1/layers/bus-stops')).statusCode).toBe(200);
    expect(seen).toHaveLength(1);
  }, 10_000);

  it('answers what is not listed here instead of forwarding it', async () => {
    next = { status: 200, body: arrivals };
    await get('/v1/transit/arrivals?stop=41320&mode=rail');
    expect((await get('/v1/transit/arrivals?stop=X&mode=metra')).statusCode).toBe(400);
    await get('/v1/layers/transit-lines');
    expect(seen).toEqual([]);
  });

  it.each([400, 404])('passes on a %i the transit API wrote', async (status) => {
    next = { status, body: { statusCode: status, error: 'x', message: 'No bus stop 1184.' } };
    const res = await get(BUS);
    expect(res.statusCode).toBe(status);
    expect(res.json().message).toBe('No bus stop 1184.');
  });

  it.each([
    ['a missing route', 404, { message: 'Not Found' }],
    ['a rejected key', 401, { message: 'Unauthorized' }],
    ['a forbidden key', 403, { message: 'Forbidden' }],
    ['throttling', 429, { message: 'Too Many Requests' }],
    ['an outage', 503, { statusCode: 503, error: 'x', message: 'down' }],
    ['a changed shape', 200, { ...arrivals, arrivals: [{ route: 22 }] }],
  ])('returns 502 for %s', async (_name, status, body) => {
    next = { status, body };
    const res = await get(BUS);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ statusCode: 502, error: 'Bad Gateway', message: 'transit-api unavailable' });
  });
});

describe('transit env', () => {
  it('forwards nothing by default, and needs a key and known names', () => {
    expect(loadEnv(base).TRANSIT_API_URL).toBeUndefined();
    expect(() => loadEnv({ ...base, TRANSIT_API_URL: 'https://x.test' })).toThrow(/TRANSIT_API_KEY/);
    expect(() => loadEnv({ ...base, TRANSIT_API_FORWARD: 'arrivals:buss' })).toThrow(/TRANSIT_API_FORWARD/);
  });
});
