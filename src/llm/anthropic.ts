import Anthropic from '@anthropic-ai/sdk';
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse, type LlmRole } from './types.js';

export interface AnthropicOptions {
  apiKey: string;
  models: Record<LlmRole, string>;
}

/**
 * Modèles qui acceptent le repli serveur en cas de refus (`fallbacks: "default"`).
 * Haiku 5.5 ne le propose pas.
 */
function supportsServerFallback(model: string): boolean {
  return /^claude-(sonnet-5-5|opus-5-5|opus-5|fable-5)/.test(model);
}

export class AnthropicClient implements LlmClient {
  readonly provider = 'anthropic';
  private readonly client: Anthropic;

  constructor(private readonly opts: AnthropicOptions) {
    // Le SDK relance déjà 2 fois les erreurs 429 et 5xx.
    this.client = new Anthropic({ apiKey: opts.apiKey, maxRetries: 3 });
  }

  modelFor(role: LlmRole): string {
    return this.opts.models[role];
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const model = this.modelFor(req.role);
    const fallback = supportsServerFallback(model);
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.client.beta.messages.create({
        model,
        max_tokens: req.maxTokens ?? 16_000,
        system: req.system,
        messages: [{ role: 'user', content: req.prompt }],
        output_config: { format: { type: 'json_schema', schema: req.jsonSchema } },
        ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      });
    } catch (err) {
      throw new LlmError(`Anthropic (${model}) : ${(err as Error).message}`);
    }
    if (res.stop_reason === 'refusal') {
      throw new LlmError(`Anthropic (${model}) a refusé la requête : ${res.stop_details?.explanation ?? 'sans détail'}`);
    }
    if (res.stop_reason === 'max_tokens') {
      throw new LlmError(`Anthropic (${model}) : réponse tronquée (max_tokens atteint)`);
    }
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return {
      text,
      model: res.model,
      usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens },
    };
  }
}
