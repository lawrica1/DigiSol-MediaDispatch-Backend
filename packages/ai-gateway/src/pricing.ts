/** Token prices (USD per million tokens, first-party API list prices on 2026-11-03) for cost accounting. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes cost 1.25 × input */
  cacheWrite: number;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  sandbox: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** Cost in micro-USD (millionths of a dollar), rounded up so small calls never show as free. */
export function costMicros(
  model: string,
  u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
): number {
  const p = MODEL_PRICES[model];
  if (!p) return 0;
  // price per MTok × tokens / 1e6 USD = price × tokens micro-USD
  return Math.ceil(
    p.input * u.inputTokens +
      p.output * u.outputTokens +
      p.cacheRead * u.cacheReadTokens +
      p.cacheWrite * u.cacheWriteTokens,
  );
}
