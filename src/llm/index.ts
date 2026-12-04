import { z } from 'zod';
import type { Config } from '../config.js';
import { log } from '../logger.js';
import { AnthropicClient } from './anthropic.js';
import { GeminiClient } from './gemini.js';
import { LlmError, type LlmClient, type LlmRequest } from './types.js';

export * from './types.js';

export function createLlm(config: Config): LlmClient {
  const e = config.env;
  if (e.LLM_PROVIDER === 'anthropic') {
    if (!e.ANTHROPIC_API_KEY) throw new LlmError('ANTHROPIC_API_KEY manquante dans .env (LLM_PROVIDER=anthropic)');
    return new AnthropicClient({
      apiKey: e.ANTHROPIC_API_KEY,
      models: { shortlist: e.MODEL_SHORTLIST, writer: e.MODEL_WRITER, critic: e.MODEL_CRITIC },
    });
  }
  if (!e.GEMINI_API_KEY) {
    throw new LlmError('GEMINI_API_KEY manquante dans .env (clé gratuite sur https://aistudio.google.com/apikey)');
  }
  return new GeminiClient({
    apiKey: e.GEMINI_API_KEY,
    models: { shortlist: e.GEMINI_MODEL_SHORTLIST, writer: e.GEMINI_MODEL_WRITER, critic: e.GEMINI_MODEL_CRITIC },
    fallbacks: e.GEMINI_FALLBACK_MODELS,
  });
}

/** JSON Schema simple dérivé d'un schéma zod, accepté par Gemini comme par Anthropic. */
export function toLlmSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: 'draft-7', io: 'output', unrepresentable: 'any' }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

/** Extrait le JSON d'une réponse (tolère un bloc ```json … ``` ou du texte autour). */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf('}'), candidate.lastIndexOf(']'));
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new LlmError('réponse sans JSON exploitable');
  }
}

export class LlmOutputError extends LlmError {
  constructor(
    message: string,
    public readonly raw: string,
  ) {
    super(message);
  }
}

/**
 * Appelle le LLM et valide sa réponse JSON avec zod. En cas de sortie invalide, relance une fois
 * en lui montrant l'erreur ; si c'est encore invalide, lève LlmOutputError.
 */
export async function llmJson<T>(
  llm: LlmClient,
  req: Omit<LlmRequest, 'jsonSchema'>,
  schema: z.ZodType<T>,
): Promise<T> {
  const jsonSchema = toLlmSchema(schema);
  let prompt = req.prompt;
  let lastRaw = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = Date.now();
    const res = await llm.complete({ ...req, prompt, jsonSchema });
    lastRaw = res.text;
    log.info(
      { label: req.label, model: res.model, ms: Date.now() - started, in: res.usage?.inputTokens, out: res.usage?.outputTokens },
      'appel LLM',
    );
    let problem: string;
    try {
      const parsed = schema.safeParse(extractJson(res.text));
      if (parsed.success) return parsed.data;
      problem = z.prettifyError(parsed.error);
    } catch (err) {
      problem = (err as Error).message;
    }
    log.warn({ label: req.label, attempt, problem }, 'sortie LLM invalide');
    prompt = `${req.prompt}\n\nTa réponse précédente était invalide :\n${problem}\nRéponds de nouveau, uniquement avec un JSON conforme au schéma.`;
  }
  throw new LlmOutputError(`sortie LLM invalide après 2 essais (${req.label ?? req.role})`, lastRaw);
}
