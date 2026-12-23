/**
 * Provider settings for payments, SMS, AI and SEO, shared by the API and the worker (both extend their own schema
 * with GROWTH_SHAPE). Each family has a mode: "sandbox" uses in-process stand-ins that speak the real wire formats and
 * move no money and send nothing; "live" uses the real providers and needs their credentials. Sandbox modes are
 * refused in production, and a live mode with a missing credential refuses to start.
 */
import { z } from 'zod';
import {
  CampayAdapter,
  FapshiAdapter,
  PaymentRouter,
  SANDBOX_HOSTS,
  SANDBOX_WEBHOOK,
  StripeAdapter,
  sandboxFetch,
  type PaymentAdapter,
  type Provider,
  type SandboxStore,
} from '@md/payments';
import {
  AfricasTalkingSms,
  SMS_SANDBOX_HOSTS,
  SmsGateway,
  TwilioSms,
  smsSandboxFetch,
  type SmsProvider,
} from '@md/sms';
import {
  AiGateway,
  ClaudeProvider,
  CLAUDE_DEFAULT_MODEL,
  SandboxProvider,
  type AiProvider,
} from '@md/ai-gateway';
import { DataForSeo, SandboxKeywords, UnconfiguredKeywords, type KeywordSource } from '@md/seo';

const opt = z.string().min(1).optional();
const bool = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

export const GROWTH_SHAPE = {
  // Payments
  PAYMENTS_MODE: z.enum(['live', 'sandbox']).default('sandbox'),
  CAMPAY_ENV: z.enum(['demo', 'live']).default('demo'),
  CAMPAY_USERNAME: opt,
  CAMPAY_PASSWORD: opt,
  CAMPAY_WEBHOOK_KEY: opt,
  FAPSHI_ENV: z.enum(['sandbox', 'live']).default('sandbox'),
  FAPSHI_API_USER: opt,
  FAPSHI_API_KEY: opt,
  FAPSHI_WEBHOOK_SECRET: opt,
  FAPSHI_DIRECT_PAY: bool,
  STRIPE_ENABLED: bool,
  STRIPE_SECRET_KEY: opt,
  STRIPE_WEBHOOK_SECRET: opt,
  /** VAT in percent (Cameroon standard rate 19.25 incl. the communal surcharge; confirm with the accountant) */
  BILLING_TAX_RATE: z.coerce.number().min(0).max(50).default(0),
  BILLING_SELLER_NAME: z.string().default('DigiSol Group'),
  BILLING_SELLER_ADDRESS: z.string().default('Bokwaongo, Buea, Cameroon'),
  BILLING_SELLER_EMAIL: z.string().optional(),
  /** taxpayer number (NIU) and trade register (RCCM): printed only when set; never invented */
  BILLING_SELLER_NIU: opt,
  BILLING_SELLER_RCCM: opt,
  INVOICE_PREFIX: z
    .string()
    .regex(/^[A-Z]{2,6}$/)
    .default('DS'),
  // SMS
  SMS_MODE: z.enum(['live', 'sandbox']).default('sandbox'),
  SMS_PRIMARY: z.enum(['africastalking', 'twilio']).default('africastalking'),
  TWILIO_ACCOUNT_SID: opt,
  TWILIO_API_KEY_SID: opt,
  TWILIO_API_KEY_SECRET: opt,
  TWILIO_AUTH_TOKEN: opt,
  TWILIO_MESSAGING_SERVICE_SID: opt,
  TWILIO_FROM: opt,
  AT_ENV: z.enum(['sandbox', 'live']).default('sandbox'),
  AT_USERNAME: opt,
  AT_API_KEY: opt,
  AT_FROM: opt,
  /** secret path segment for Africa's Talking callbacks (they are not signed) */
  SMS_WEBHOOK_TOKEN: z.string().min(24).optional(),
  // AI
  AI_MODE: z.enum(['live', 'sandbox']).default('sandbox'),
  ANTHROPIC_API_KEY: opt,
  AI_MODEL: z.string().default(CLAUDE_DEFAULT_MODEL),
  // SEO
  SEO_MODE: z.enum(['live', 'sandbox']).default('sandbox'),
  DATAFORSEO_LOGIN: opt,
  DATAFORSEO_PASSWORD: opt,
  GOOGLE_PAGESPEED_KEY: opt,
  /** browser key, restricted by HTTP referrer in Google Cloud: sent to the web app for the Maps JavaScript API */
  GOOGLE_MAPS_BROWSER_KEY: opt,
  /** server key for the Geocoding API */
  GOOGLE_GEOCODING_KEY: opt,
};

const Schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  ...GROWTH_SHAPE,
});
export type GrowthConfig = z.infer<typeof Schema>;

/** Production and completeness rules; call after parsing. Throws with a message naming the setting. */
export function checkGrowthConfig(c: GrowthConfig): void {
  const prod = c.NODE_ENV === 'production';
  for (const k of ['PAYMENTS_MODE', 'SMS_MODE', 'AI_MODE', 'SEO_MODE'] as const)
    if (prod && c[k] === 'sandbox') throw new Error(`${k}=sandbox is not allowed in production`);
  const need = (cond: boolean, keys: (keyof GrowthConfig)[], why: string) => {
    if (!cond) return;
    const missing = keys.filter((k) => !c[k]);
    if (missing.length) throw new Error(`${missing.join(', ')} required when ${why}`);
  };
  if (c.PAYMENTS_MODE === 'live') {
    const campay = !!(c.CAMPAY_USERNAME || c.CAMPAY_PASSWORD);
    const fapshi = !!(c.FAPSHI_API_USER || c.FAPSHI_API_KEY);
    if (!campay && !fapshi) throw new Error('PAYMENTS_MODE=live needs Campay or Fapshi credentials');
    need(campay, ['CAMPAY_USERNAME', 'CAMPAY_PASSWORD', 'CAMPAY_WEBHOOK_KEY'], 'Campay is configured');
    need(fapshi, ['FAPSHI_API_USER', 'FAPSHI_API_KEY', 'FAPSHI_WEBHOOK_SECRET'], 'Fapshi is configured');
    need(c.STRIPE_ENABLED, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'], 'STRIPE_ENABLED=true');
    if (prod && c.CAMPAY_ENV === 'demo' && campay)
      throw new Error('CAMPAY_ENV=demo is not allowed in production');
    if (prod && c.FAPSHI_ENV === 'sandbox' && fapshi)
      throw new Error('FAPSHI_ENV=sandbox is not allowed in production');
    if (prod && c.STRIPE_ENABLED && c.STRIPE_SECRET_KEY?.startsWith('sk_test_'))
      throw new Error('a Stripe test key is not allowed in production');
  }
  if (c.SMS_MODE === 'live') {
    const twilio = !!(c.TWILIO_ACCOUNT_SID || c.TWILIO_AUTH_TOKEN);
    const at = !!(c.AT_USERNAME || c.AT_API_KEY);
    if (!twilio && !at) throw new Error("SMS_MODE=live needs Twilio or Africa's Talking credentials");
    need(twilio, ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'], 'Twilio is configured');
    if (twilio && !c.TWILIO_MESSAGING_SERVICE_SID && !c.TWILIO_FROM)
      throw new Error('TWILIO_MESSAGING_SERVICE_SID or TWILIO_FROM required when Twilio is configured');
    need(at, ['AT_USERNAME', 'AT_API_KEY', 'SMS_WEBHOOK_TOKEN'], "Africa's Talking is configured");
    if (prod && at && c.AT_ENV === 'sandbox') throw new Error('AT_ENV=sandbox is not allowed in production');
  }
  need(c.AI_MODE === 'live', ['ANTHROPIC_API_KEY'], 'AI_MODE=live');
}

export function parseGrowthConfig(env: NodeJS.ProcessEnv): GrowthConfig {
  const c = Schema.parse(env);
  checkGrowthConfig(c);
  return c;
}

export interface Providers {
  payments: PaymentRouter;
  adapters: Partial<Record<Provider, PaymentAdapter>>;
  sms: SmsGateway;
  smsProviders: SmsProvider[];
  ai: AiGateway;
  aiProvider: AiProvider;
  keywords: KeywordSource;
  sandbox: { payments: boolean; sms: boolean; ai: boolean; seo: boolean };
}

export interface ProviderDeps {
  /** where sandbox payment records live (Redis in the app; shared by API and worker) */
  store: SandboxStore;
  /** the app's sandbox checkout page */
  checkoutBase: string;
  now?: () => number;
}

/** Builds the provider clients for the configured modes. */
export function buildProviders(c: GrowthConfig, d: ProviderDeps): Providers {
  const now = d.now ?? Date.now;
  const sbxPay = c.PAYMENTS_MODE === 'sandbox';
  const adapters: Partial<Record<Provider, PaymentAdapter>> = {};
  if (sbxPay) {
    const f = sandboxFetch(d.store, d.checkoutBase, now);
    adapters.campay = new CampayAdapter({
      env: 'live',
      username: 'sandbox',
      password: 'sandbox',
      webhookKey: SANDBOX_WEBHOOK.campayKey,
      fetch: f,
      baseUrl: SANDBOX_HOSTS.campay,
      now,
    });
    adapters.fapshi = new FapshiAdapter({
      env: 'sandbox',
      apiUser: 'sandbox',
      apiKey: 'sandbox',
      webhookSecret: SANDBOX_WEBHOOK.fapshiSecret,
      directPay: true,
      fetch: f,
      baseUrl: SANDBOX_HOSTS.fapshi,
      now,
    });
    adapters.stripe = new StripeAdapter({
      secretKey: 'sk_test_sandbox',
      webhookSecret: SANDBOX_WEBHOOK.stripeSecret,
      fetch: f,
      host: SANDBOX_HOSTS.stripe,
      protocol: 'https',
      now,
    });
  } else {
    if (c.CAMPAY_USERNAME && c.CAMPAY_PASSWORD && c.CAMPAY_WEBHOOK_KEY)
      adapters.campay = new CampayAdapter({
        env: c.CAMPAY_ENV,
        username: c.CAMPAY_USERNAME,
        password: c.CAMPAY_PASSWORD,
        webhookKey: c.CAMPAY_WEBHOOK_KEY,
        now,
      });
    if (c.FAPSHI_API_USER && c.FAPSHI_API_KEY && c.FAPSHI_WEBHOOK_SECRET)
      adapters.fapshi = new FapshiAdapter({
        env: c.FAPSHI_ENV,
        apiUser: c.FAPSHI_API_USER,
        apiKey: c.FAPSHI_API_KEY,
        webhookSecret: c.FAPSHI_WEBHOOK_SECRET,
        directPay: c.FAPSHI_DIRECT_PAY,
        now,
      });
    if (c.STRIPE_ENABLED && c.STRIPE_SECRET_KEY && c.STRIPE_WEBHOOK_SECRET)
      adapters.stripe = new StripeAdapter({
        secretKey: c.STRIPE_SECRET_KEY,
        webhookSecret: c.STRIPE_WEBHOOK_SECRET,
        now,
      });
  }
  const payments = new PaymentRouter(adapters, { stripeEnabled: sbxPay || c.STRIPE_ENABLED });

  const sbxSms = c.SMS_MODE === 'sandbox';
  const smsFetch = sbxSms ? smsSandboxFetch() : undefined;
  const byId: Record<string, SmsProvider | undefined> = {};
  if (sbxSms || (c.TWILIO_ACCOUNT_SID && c.TWILIO_AUTH_TOKEN))
    byId.twilio = new TwilioSms({
      accountSid: c.TWILIO_ACCOUNT_SID ?? 'ACsandbox',
      keySid: c.TWILIO_API_KEY_SID ?? c.TWILIO_ACCOUNT_SID ?? 'ACsandbox',
      keySecret: c.TWILIO_API_KEY_SECRET ?? c.TWILIO_AUTH_TOKEN ?? 'sandbox',
      authToken: c.TWILIO_AUTH_TOKEN ?? 'sandbox-twilio-token',
      messagingServiceSid: c.TWILIO_MESSAGING_SERVICE_SID,
      from: c.TWILIO_FROM ?? (sbxSms ? 'MboaSandbox' : undefined),
      ...(smsFetch ? { fetch: smsFetch, baseUrl: SMS_SANDBOX_HOSTS.twilio } : {}),
    });
  if (sbxSms || (c.AT_USERNAME && c.AT_API_KEY))
    byId.africastalking = new AfricasTalkingSms({
      env: sbxSms ? 'sandbox' : c.AT_ENV,
      username: c.AT_USERNAME ?? 'sandbox',
      apiKey: c.AT_API_KEY ?? 'sandbox',
      from: c.AT_FROM,
      ...(smsFetch ? { fetch: smsFetch, baseUrl: SMS_SANDBOX_HOSTS.africastalking } : {}),
    });
  const order = c.SMS_PRIMARY === 'twilio' ? ['twilio', 'africastalking'] : ['africastalking', 'twilio'];
  const smsProviders = order.map((id) => byId[id]).filter((p): p is SmsProvider => !!p);

  const aiProvider: AiProvider =
    c.AI_MODE === 'live' && c.ANTHROPIC_API_KEY
      ? new ClaudeProvider({ apiKey: c.ANTHROPIC_API_KEY, model: c.AI_MODEL })
      : new SandboxProvider();
  // Site audits work without an account; keyword volumes and rank checks need DataForSEO. In live mode without it
  // they are refused rather than filled with sample numbers.
  const keywords: KeywordSource =
    c.SEO_MODE !== 'live'
      ? new SandboxKeywords()
      : c.DATAFORSEO_LOGIN && c.DATAFORSEO_PASSWORD
        ? new DataForSeo({ login: c.DATAFORSEO_LOGIN, password: c.DATAFORSEO_PASSWORD })
        : new UnconfiguredKeywords();
  return {
    payments,
    adapters,
    sms: new SmsGateway(smsProviders),
    smsProviders,
    ai: new AiGateway(aiProvider, c.AI_MODEL, now),
    aiProvider,
    keywords,
    sandbox: {
      payments: sbxPay,
      sms: sbxSms,
      ai: aiProvider.id === 'sandbox',
      seo: keywords.id === 'sandbox',
    },
  };
}
