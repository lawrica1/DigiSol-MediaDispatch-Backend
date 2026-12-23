/**
 * Sandbox provider: deterministic, offline, free. It returns answers in the right shape built from the request, each
 * marked "(sandbox)", so screens and tests work without a model and nobody mistakes the text for real AI output.
 */
import type { AiProvider, GenerateRequest, GenerateResult } from './types.js';

function between(user: string, tag: string): string {
  // nosemgrep -- reviewed: tag is a fixed internal name
  const m = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(user);
  return (m?.[1] ?? '').trim();
}

const words = (s: string) =>
  s
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3);

export class SandboxProvider implements AiProvider {
  readonly id = 'sandbox';
  readonly label = 'Sandbox (sample output)';

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const props = Object.keys((req.schema.properties as Record<string, unknown>) ?? {});
    let json: Record<string, unknown>;
    if (props.includes('variants')) {
      const brief = between(req.user, 'brief');
      const n = Number(/Write (\d+)/.exec(req.user)?.[1] ?? 1);
      const lead = brief
        .split(/[.!?\n]/)[0]!
        .slice(0, 90)
        .trim();
      const angles = [
        'Did you know?',
        'This week only:',
        'Here is why it matters:',
        'Ask us today:',
        'Simple and local:',
      ];
      json = {
        variants: Array.from({ length: n }, (_, i) => ({
          hook: `${angles[i % angles.length]} ${lead}`,
          text: `${angles[i % angles.length]} ${lead}. ${brief.slice(lead.length).trim().slice(0, 160)} (sandbox)`
            .replace(/\s+/g, ' ')
            .trim(),
        })),
      };
    } else if (props.includes('hashtags')) {
      const text = between(req.user, 'text');
      const tags = [
        ...new Set(words(text).map((w) => `#${w[0]!.toUpperCase()}${w.slice(1).toLowerCase()}`)),
      ].slice(0, 5);
      json = {
        caption: `${text} (sandbox)`,
        hashtags: [...tags, '#Cameroon'].slice(0, 6),
        notes: ['Sandbox: key words kept, local tag added.'],
      };
    } else if (props.includes('mentioned')) {
      const q = between(req.user, 'question');
      json = { answer: `Sandbox answer for: ${q}. A real model would name businesses here.`, mentioned: [] };
    } else {
      const text = between(req.user, 'text');
      const to = /into ([A-Za-z ]+?)(?: from|\.)/.exec(req.user)?.[1] ?? 'the target language';
      json = { text: `[${to} · sandbox] ${text}`, notes: ['Sandbox: text not translated.'] };
    }
    const inputTokens = Math.ceil((req.system.length + req.user.length) / 4);
    return {
      json,
      usage: {
        inputTokens,
        outputTokens: Math.ceil(JSON.stringify(json).length / 4),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      model: 'sandbox',
      stopReason: 'end_turn',
    };
  }
}
