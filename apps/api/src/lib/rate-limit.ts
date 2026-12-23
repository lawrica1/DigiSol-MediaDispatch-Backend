import {
  RateLimiterMemory,
  RateLimiterRedis,
  RateLimiterRes,
  type RateLimiterAbstract,
} from 'rate-limiter-flexible';
import type { Redis } from 'ioredis';
import { AppError } from '@md/core';

export interface LimitRule {
  /** Points per window. */
  points: number;
  /** Window in seconds. */
  duration: number;
}

/** Named limits (per key) backed by Redis in production and by memory in unit tests. */
export class Limiter {
  readonly #limiters = new Map<string, RateLimiterAbstract>();
  constructor(
    private readonly rules: Record<string, LimitRule>,
    private readonly redis?: Redis,
  ) {}

  #get(name: string): RateLimiterAbstract {
    let l = this.#limiters.get(name);
    if (!l) {
      const rule = this.rules[name];
      if (!rule) throw new Error(`unknown rate limit ${name}`);
      const opts = { keyPrefix: `rl:${name}`, points: rule.points, duration: rule.duration };
      l = this.redis
        ? new RateLimiterRedis({ storeClient: this.redis, ...opts })
        : new RateLimiterMemory(opts);
      this.#limiters.set(name, l);
    }
    return l;
  }

  /** Consumes one point; throws AppError('rate_limited') with retry-after seconds in the message when exhausted. */
  async hit(name: string, key: string): Promise<void> {
    try {
      await this.#get(name).consume(key, 1);
    } catch (e) {
      if (e instanceof RateLimiterRes)
        throw new AppError('rate_limited', String(Math.ceil(e.msBeforeNext / 1000)));
      throw e;
    }
  }

  async reset(name: string, key: string): Promise<void> {
    await this.#get(name).delete(key);
  }
}

export const DEFAULT_LIMITS: Record<string, LimitRule> = {
  'auth:ip': { points: 30, duration: 60 },
  'auth:email': { points: 10, duration: 15 * 60 },
  'auth:mail': { points: 3, duration: 15 * 60 },
  'auth:mfa': { points: 5, duration: 5 * 60 },
  'api:user': { points: 600, duration: 60 },
  // 3.6: per API key or personal token
  'api:key': { points: 600, duration: 60 },
  'guest:link': { points: 30, duration: 60 },
  // Creative Studio: heavy work (exports, AI images, video jobs, campaign kits) and uploads, per person
  'studio:job': { points: 60, duration: 60 * 60 },
  'studio:upload': { points: 300, duration: 60 * 60 },
  // Inbox replies per person (platform spam rules punish bursts; WhatsApp quality rating)
  'inbox:reply': { points: 240, duration: 60 * 60 },
  // 3.5: AI requests, SEO crawls and keyword lookups, SMS broadcasts and checkouts, per person
  'ai:request': { points: 120, duration: 60 * 60 },
  'seo:job': { points: 30, duration: 60 * 60 },
  'sms:broadcast': { points: 20, duration: 60 * 60 },
  'billing:checkout': { points: 20, duration: 60 * 60 },
};
