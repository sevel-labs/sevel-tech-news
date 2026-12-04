import { GoogleGenAI } from '@google/genai';
import { log } from '../logger.js';
import { sleep } from '../util/http.js';
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse, type LlmRole } from './types.js';

export interface GeminiOptions {
  apiKey: string;
  models: Record<LlmRole, string>;
  /** Attentes successives (ms) après une erreur 429/503 : l'offre gratuite limite le débit par minute. */
  retryDelaysMs?: number[];
}

function statusOf(err: unknown): number | undefined {
  const e = err as { status?: number; code?: number; message?: string };
  if (typeof e.status === 'number') return e.status;
  if (typeof e.code === 'number') return e.code;
  const m = e.message?.match(/\b(429|500|502|503|504)\b/);
  return m ? Number(m[1]) : undefined;
}

export class GeminiClient implements LlmClient {
  readonly provider = 'gemini';
  private readonly ai: GoogleGenAI;
  private readonly retryDelays: number[];

  constructor(private readonly opts: GeminiOptions) {
    this.ai = new GoogleGenAI({ apiKey: opts.apiKey });
    this.retryDelays = opts.retryDelaysMs ?? [15_000, 30_000, 60_000];
  }

  modelFor(role: LlmRole): string {
    return this.opts.models[role];
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const model = this.modelFor(req.role);
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.ai.models.generateContent({
          model,
          contents: req.prompt,
          config: {
            systemInstruction: req.system,
            responseMimeType: 'application/json',
            responseJsonSchema: req.jsonSchema,
            maxOutputTokens: req.maxTokens ?? 16_000,
          },
        });
        const text = res.text;
        if (!text) {
          const reason = res.candidates?.[0]?.finishReason ?? 'inconnue';
          throw new LlmError(`Gemini n'a renvoyé aucun texte (raison : ${reason})`);
        }
        return {
          text,
          model,
          usage: {
            inputTokens: res.usageMetadata?.promptTokenCount ?? 0,
            outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0,
          },
        };
      } catch (err) {
        const status = statusOf(err);
        const delay = this.retryDelays[attempt];
        if (delay !== undefined && status !== undefined && (status === 429 || status >= 500)) {
          log.warn({ model, status, attempt, label: req.label }, `Gemini : erreur ${status}, nouvel essai dans ${delay / 1000} s`);
          await sleep(delay);
          continue;
        }
        if (err instanceof LlmError) throw err;
        throw new LlmError(`Gemini (${model}) : ${(err as Error).message}`);
      }
    }
  }
}
