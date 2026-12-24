import 'dotenv/config';
import { z } from 'zod';

const csv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

/** Transit requests the AWS API can answer for us; see upstream/transitApi.ts. */
export const FORWARDABLE = [
  'arrivals:rail',
  'arrivals:bus',
  'arrivals:metra',
  'divvy',
  'layers:transit-lines',
  'layers:transit-stations',
  'layers:bus-routes',
  'layers:bus-stops',
  'layers:metra-lines',
  'layers:metra-stations',
] as const;
export type Forwardable = (typeof FORWARDABLE)[number];

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  CORS_ORIGINS: z.string().default('').transform(csv),

  DATABASE_URL: z.string().url(),
  DATABASE_URL_DIRECT: z.string().url().optional(),

  JWT_SECRET: z.string().min(32),
  JWT_ISSUER: z.string().default('wm-chicago-maps'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().default(90),
  APPLE_BUNDLE_ID: z.string().default('com.wmchicagomaps'),
  GOOGLE_CLIENT_IDS: z.string().default('').transform(csv),

  PHOTON_URL: z.string().url().default('http://chicago-photon.flycast'),
  VALHALLA_URL: z.string().url().default('http://chicago-valhalla.flycast'),

  // Commuter Assistant's transit API on AWS. Unset means nothing is forwarded.
  TRANSIT_API_URL: z.string().url().optional(),
  TRANSIT_API_KEY: z.string().min(1).optional(),
  // Only what AWS serves today; extend as it grows, no code change needed.
  TRANSIT_API_FORWARD: z.string().default('arrivals:bus,layers:bus-stops').transform(csv).pipe(z.array(z.enum(FORWARDABLE))),

  SOCRATA_APP_TOKEN: z.string().optional(),
  CTA_TRAIN_KEY: z.string().optional(),
  CTA_BUS_KEY: z.string().optional(),
  METRA_API_KEY: z.string().optional(),
  TICKETMASTER_KEY: z.string().optional(),
  BANDSINTOWN_APP_ID: z.string().optional(),
  OVERPASS_URL: z.string().url().default('https://overpass-api.de/api/interpreter'),

  SENTRY_DSN: z.string().optional(),
}).superRefine((env, ctx) => {
  if (env.TRANSIT_API_URL && !env.TRANSIT_API_KEY) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['TRANSIT_API_KEY'], message: 'Required when TRANSIT_API_URL is set' });
  }
});

export type Env = z.infer<typeof Env>;

/** Parsed once at boot. A missing or malformed variable fails the process immediately. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment:\n${issues}`);
  }
  return parsed.data;
}
