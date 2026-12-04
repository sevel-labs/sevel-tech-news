/** Rôle d'un appel : détermine le modèle utilisé (tri, rédaction, relecture). */
export type LlmRole = 'shortlist' | 'writer' | 'critic';

export interface LlmRequest {
  role: LlmRole;
  system: string;
  prompt: string;
  /** JSON Schema de la réponse attendue (sous-ensemble simple : objets, tableaux, enums). */
  jsonSchema: Record<string, unknown>;
  maxTokens?: number;
  /** Étiquette pour les logs (ex. "shortlist:news"). */
  label?: string;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmResponse {
  text: string;
  model: string;
  usage?: LlmUsage;
}

/** Interface commune aux fournisseurs, mockée dans les tests. */
export interface LlmClient {
  readonly provider: string;
  modelFor(role: LlmRole): string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export class LlmError extends Error {}
