/**
 * Claude provider (default). Official Anthropic SDK; the brand voice system prompt is marked for prompt caching;
 * answers come back as JSON through structured outputs. Server-side fallbacks are on, so a declined request is retried
 * on the fallback model inside the same call.
 */
import Anthropic from '@anthropic-ai/sdk';
import { AiError, type AiProvider, type GenerateRequest, type GenerateResult } from './types.js';

export const CLAUDE_DEFAULT_MODEL = 'claude-opus-5-5';

export interface ClaudeConfig {
  apiKey: string;
  model?: string | undefined;
  fetch?: typeof fetch;
  baseURL?: string | undefined;
  maxRetries?: number | undefined;
}

export class ClaudeProvider implements AiProvider {
  readonly id = 'claude';
  readonly label = 'Claude (Anthropic)';
  readonly model: string;
  readonly #client: Anthropic;

  constructor(c: ClaudeConfig) {
    this.model = c.model ?? CLAUDE_DEFAULT_MODEL;
    this.#client = new Anthropic({
      apiKey: c.apiKey,
      maxRetries: c.maxRetries ?? 2,
      timeout: 120_000,
      ...(c.fetch ? { fetch: c.fetch } : {}),
      ...(c.baseURL ? { baseURL: c.baseURL } : {}),
    });
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    let msg: Anthropic.Beta.BetaMessage;
    try {
      msg = await this.#client.beta.messages.create({
        model: req.model || this.model,
        max_tokens: req.maxTokens,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: req.user }],
        output_config: { effort: req.effort, format: { type: 'json_schema', schema: req.schema } },
      });
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
        throw new AiError('auth', 'credentials_refused');
      if (e instanceof Anthropic.RateLimitError) throw new AiError('rate_limited', 'rate_limited');
      if (e instanceof Anthropic.BadRequestError) throw new AiError('invalid', 'bad_request');
      if (e instanceof Anthropic.APIError || e instanceof Anthropic.APIConnectionError)
        throw new AiError('unavailable', 'provider_error');
      throw e;
    }
    const usage = {
      inputTokens: msg.usage.input_tokens ?? 0,
      outputTokens: msg.usage.output_tokens ?? 0,
      cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: msg.usage.cache_creation_input_tokens ?? 0,
    };
    const fallbackUsed = msg.content.some((b) => b.type === 'fallback');
    if (msg.stop_reason === 'refusal')
      throw Object.assign(new AiError('refused', msg.stop_details?.category ?? 'refusal'), {
        usage,
        model: msg.model,
      });
    if (msg.stop_reason === 'max_tokens')
      throw Object.assign(new AiError('truncated', 'max_tokens'), { usage, model: msg.model });
    const text = msg.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw Object.assign(new AiError('bad_output', 'not_json'), { usage, model: msg.model });
    }
    return { json, usage, model: msg.model, stopReason: msg.stop_reason ?? 'end_turn', fallbackUsed };
  }
}
