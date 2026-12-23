import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, redisConnection } from './config.js';

const base = {
  DATABASE_URL: 'postgresql://md_app:x@db/md',
  DATABASE_SYSTEM_URL: 'postgresql://md_system:x@db/md',
  MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
};
/** live payment, SMS, AI and SEO settings (production refuses sandbox modes) */
const liveGrowth = {
  PAYMENTS_MODE: 'live',
  CAMPAY_ENV: 'live',
  CAMPAY_USERNAME: 'u',
  CAMPAY_PASSWORD: 'p',
  CAMPAY_WEBHOOK_KEY: 'k',
  SMS_MODE: 'live',
  TWILIO_ACCOUNT_SID: 'AC1',
  TWILIO_AUTH_TOKEN: 't',
  TWILIO_FROM: 'DigiSol',
  AI_MODE: 'live',
  ANTHROPIC_API_KEY: 'k',
  SEO_MODE: 'live',
};

describe('worker configuration', () => {
  it('applies safe defaults', () => {
    const c = loadWorkerConfig(base);
    expect(c.CONNECTORS_MODE).toBe('live');
    expect(c.PUBLISH_CONCURRENCY).toBe(8);
  });
  it('refuses a missing or short master key', () => {
    expect(() => loadWorkerConfig({ ...base, MASTER_KEY: 'c2hvcnQ=' })).toThrow(/MASTER_KEY/);
    expect(() => loadWorkerConfig({ MASTER_KEY: base.MASTER_KEY })).toThrow(/DATABASE_URL/);
  });
  it('in production refuses sandbox mode, a missing SMTP server and plain-http media', () => {
    const prod = {
      ...base,
      ...liveGrowth,
      NODE_ENV: 'production',
      SMTP_URL: 'smtps://u:p@mail.example:465',
      MEDIA_PUBLIC_BASE_URL: 'https://media.example/',
      S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      S3_ACCESS_KEY_ID: 'prod-key',
      S3_SECRET_ACCESS_KEY: 'prod-secret',
      C2PA_CERT_PEM: '-----BEGIN CERTIFICATE-----',
      C2PA_KEY_PEM: '-----BEGIN PRIVATE KEY-----',
    };
    expect(loadWorkerConfig(prod).NODE_ENV).toBe('production');
    expect(() => loadWorkerConfig({ ...prod, CONNECTORS_MODE: 'sandbox' })).toThrow(/sandbox/);
    expect(() => loadWorkerConfig({ ...prod, SMTP_URL: undefined })).toThrow(/SMTP/);
    expect(() => loadWorkerConfig({ ...prod, PAYMENTS_MODE: 'sandbox' })).toThrow(/PAYMENTS_MODE=sandbox/);
    expect(() => loadWorkerConfig({ ...prod, CAMPAY_ENV: 'demo' })).toThrow(/CAMPAY_ENV=demo/);
    expect(() => loadWorkerConfig({ ...prod, MEDIA_PUBLIC_BASE_URL: 'http://media.example/' })).toThrow(
      /https/,
    );
  });
  it('in production refuses development storage keys, plain-http storage and missing Content Credentials', () => {
    const prod = {
      ...base,
      ...liveGrowth,
      NODE_ENV: 'production',
      SMTP_URL: 'smtps://u:p@mail.example:465',
      MEDIA_PUBLIC_BASE_URL: 'https://media.example/',
      S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      S3_ACCESS_KEY_ID: 'prod-key',
      S3_SECRET_ACCESS_KEY: 'prod-secret',
      C2PA_CERT_PEM: 'c',
      C2PA_KEY_PEM: 'k',
    };
    expect(() =>
      loadWorkerConfig({ ...prod, S3_ACCESS_KEY_ID: undefined, S3_SECRET_ACCESS_KEY: undefined }),
    ).toThrow(/development keys/);
    expect(() => loadWorkerConfig({ ...prod, S3_ENDPOINT: 'http://r2.example' })).toThrow(/S3_ENDPOINT/);
    expect(() => loadWorkerConfig({ ...prod, C2PA_KEY_PEM: undefined })).toThrow(/C2PA/);
    expect(() => loadWorkerConfig({ ...base, C2PA_CERT_PEM: 'c' })).toThrow(/go together/);
    expect(loadWorkerConfig(base).S3_BUCKET).toBe('md-media');
  });
  it('turns a Redis URL into BullMQ connection options', () => {
    expect(redisConnection('rediss://user:p%40ss@cache.example:6380/2')).toEqual({
      host: 'cache.example',
      port: 6380,
      password: 'p@ss',
      username: 'user',
      db: 2,
      tls: {},
      maxRetriesPerRequest: null,
    });
    expect(redisConnection('redis://localhost')).toMatchObject({ host: 'localhost', port: 6379, db: 0 });
  });
});
