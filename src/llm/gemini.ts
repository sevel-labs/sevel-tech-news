import { GoogleGenAI } from '@google/genai';
import { log } from '../logger.js';
import { sleep } from '../util/http.js';
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse, type LlmRole } from './types.js';

export interface GeminiOptions {
  apiKey: string;
  models: Record<LlmRole, string>;
  /**
   * Modèles de secours, essayés dans l'ordre quand le modèle principal reste saturé (503) ou limité (429).
   * L'offre gratuite renvoie souvent "high demand" sur les modèles les plus demandés.
   */
  fallbacks?: string[];
  /** Attentes (ms) entre deux essais sur un même modèle, avant de passer au suivant. */
  retryDelaysMs?: number[];
  /** Pour les tests. */
  generate?: (model: string, req: LlmRequest) => Promise<LlmResponse>;
}

function statusOf(err: unknown): number | undefined {
  const e = err as { status?: number; code?: number; message?: string };
  if (typeof e.status === 'number') return e.status;
  if (typeof e.code === 'number') return e.code;
  const m = e.message?.match(/"code"\s*:\s*(\d{3})|\b(429|500|502|503|504)\b/);
  const s = m?.[1] ?? m?.[2];
  return s ? Number(s) : undefined;
}

function isTransient(status: number | undefined): boolean {
  return status === 429 || (status !== undefined && status >= 500);
}

export class GeminiClient implements LlmClient {
  readonly provider = 'gemini';
  private readonly ai: GoogleGenAI | undefined;
  private readonly retryDelays: number[];

  constructor(private readonly opts: GeminiOptions) {
    this.ai = opts.generate ? undefined : new GoogleGenAI({ apiKey: opts.apiKey });
    this.retryDelays = opts.retryDelaysMs ?? [10_000, 20_000];
  }

  modelFor(role: LlmRole): string {
    return this.opts.models[role];
  }

  /** Modèle principal du rôle, puis les modèles de secours (sans doublon). */
  chainFor(role: LlmRole): string[] {
    return [...new Set([this.modelFor(role), ...(this.opts.fallbacks ?? [])])];
  }

  private async generate(model: string, req: LlmRequest): Promise<LlmResponse> {
    if (this.opts.generate) return this.opts.generate(model, req);
    const res = await this.ai!.models.generateContent({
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
      throw new LlmError(`Gemini (${model}) n'a renvoyé aucun texte (raison : ${reason})`);
    }
    return {
      text,
      model,
      usage: {
        inputTokens: res.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const chain = this.chainFor(req.role);
    let lastErr: unknown;
    for (const [i, model] of chain.entries()) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.generate(model, req);
        } catch (err) {
          lastErr = err;
          const status = statusOf(err);
          if (!isTransient(status)) {
            if (err instanceof LlmError) throw err;
            throw new LlmError(`Gemini (${model}) : ${(err as Error).message}`);
          }
          const delay = this.retryDelays[attempt];
          if (delay === undefined) {
            const next = chain[i + 1];
            if (next) log.warn({ label: req.label, from: model, to: next, status }, `Gemini : ${model} indisponible, passage à ${next}`);
            break;
          }
          log.warn({ model, status, attempt, label: req.label }, `Gemini : erreur ${status}, nouvel essai dans ${delay / 1000} s`);
          await sleep(delay);
        }
      }
    }
    throw new LlmError(`Gemini : tous les modèles sont indisponibles (${chain.join(', ')}) : ${(lastErr as Error)?.message ?? ''}`);
  }
}
