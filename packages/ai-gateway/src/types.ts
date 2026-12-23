export type Effort = 'low' | 'medium' | 'high';

export interface GenerateRequest {
  model: string;
  /** stable brand voice and rules: cached */
  system: string;
  /** the task with the user's text wrapped as data */
  user: string;
  /** JSON Schema the answer must follow */
  schema: Record<string, unknown>;
  maxTokens: number;
  effort: Effort;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface GenerateResult {
  json: unknown;
  usage: Usage;
  model: string;
  /** end_turn, max_tokens, refusal … */
  stopReason: string;
  /** another model answered after the first declined */
  fallbackUsed?: boolean | undefined;
}

export interface AiProvider {
  readonly id: string;
  /** label shown in Provider Keys & Usage */
  readonly label: string;
  generate(req: GenerateRequest): Promise<GenerateResult>;
}

export type AiErrorKind =
  'refused' | 'truncated' | 'bad_output' | 'auth' | 'rate_limited' | 'unavailable' | 'blocked' | 'invalid';

export class AiError extends Error {
  constructor(
    readonly kind: AiErrorKind,
    readonly code: string,
  ) {
    super(`ai: ${kind} (${code})`);
    this.name = 'AiError';
  }
}
