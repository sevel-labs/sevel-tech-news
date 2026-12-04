import type { LlmClient, LlmRequest, LlmResponse, LlmRole } from '../src/llm/types.js';

type Handler = (req: LlmRequest, call: number) => unknown;

/** LLM factice : répond selon l'étiquette de l'appel (shortlist:news, select, write…). */
export class MockLlm implements LlmClient {
  readonly provider = 'mock';
  readonly calls: LlmRequest[] = [];
  private counts = new Map<string, number>();

  constructor(private readonly handlers: Record<string, Handler>) {}

  modelFor(role: LlmRole): string {
    return `mock-${role}`;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(req);
    const label = req.label ?? req.role;
    const n = this.counts.get(label) ?? 0;
    this.counts.set(label, n + 1);
    const key = Object.keys(this.handlers).find((k) => label === k || label.startsWith(`${k}:`));
    if (!key) throw new Error(`MockLlm : pas de réponse prévue pour "${label}"`);
    const out = this.handlers[key]!(req, n);
    return { text: typeof out === 'string' ? out : JSON.stringify(out), model: this.modelFor(req.role) };
  }

  count(label: string): number {
    return this.counts.get(label) ?? 0;
  }
}
