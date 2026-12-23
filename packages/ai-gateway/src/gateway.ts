import { brandSystemPrompt, type BrandVoice } from './brand.js';
import { CAPABILITIES, PLATFORM_LIMITS, type CapabilitySpec } from './capabilities.js';
import { costMicros } from './pricing.js';
import { blocked, checkInput, checkOutput, type Issue } from './safety.js';
import { AiError, type AiProvider, type Usage } from './types.js';

export interface RunResult<T = unknown> {
  status: 'ok' | 'blocked';
  output: T | null;
  issues: Issue[];
  /** per output string (e.g. per variant), same order as the spec's outputs() */
  outputIssues: Issue[][];
  usage: Usage;
  costMicros: number;
  credits: number;
  provider: string;
  model: string;
  latencyMs: number;
  fallbackUsed: boolean;
}

export interface RunContext {
  brand: BrandVoice;
  /** the organisation brought its own key: no credits are charged */
  byoKey?: boolean | undefined;
  model?: string | undefined;
  platform?: string | undefined;
}

export class AiGateway {
  constructor(
    readonly provider: AiProvider,
    readonly defaultModel: string,
    readonly now: () => number = Date.now,
  ) {}

  /** Credits a request will cost (shown before running; charged only on success). */
  quote<I>(spec: CapabilitySpec<I>, input: I, byoKey = false): number {
    return byoKey ? 0 : spec.credits(input);
  }

  async run<I>(spec: CapabilitySpec<I>, input: I, ctx: RunContext): Promise<RunResult> {
    const inIssues = checkInput(spec.inputText(input), spec.maxInputChars);
    if (blocked(inIssues))
      throw Object.assign(new AiError('blocked', inIssues.find((i) => i.severity === 'block')!.code), {
        issues: inIssues,
      });
    const started = this.now();
    const model = ctx.model ?? this.defaultModel;
    const res = await this.provider.generate({
      model,
      system: brandSystemPrompt(ctx.brand),
      user: spec.user(input),
      schema: spec.schema,
      maxTokens: spec.maxTokens,
      effort: spec.effort,
    });
    const texts = spec.outputs(res.json);
    const limit = ctx.platform ? PLATFORM_LIMITS[ctx.platform] : undefined;
    const outputIssues = texts.map((t) =>
      checkOutput(t, {
        bannedTerms: ctx.brand.bannedTerms,
        maxChars: limit,
        sourceText: `${spec.inputText(input)}\n${(ctx.brand.facts ?? []).join('\n')}`,
      }),
    );
    const anyBlock = outputIssues.some(blocked);
    return {
      status: anyBlock ? 'blocked' : 'ok',
      output: res.json,
      issues: inIssues,
      outputIssues,
      usage: res.usage,
      costMicros: costMicros(res.model, res.usage),
      credits: anyBlock ? 0 : this.quote(spec, input, ctx.byoKey),
      provider: this.provider.id,
      model: res.model,
      latencyMs: this.now() - started,
      fallbackUsed: res.fallbackUsed ?? false,
    };
  }
}

export { CAPABILITIES };
