import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('./prompts/', import.meta.url));

export type PromptName = 'shortlist' | 'select' | 'write' | 'critic' | 'rewrite' | 'hook';

/** Charge `prompts/<name>.md` à l'exécution et remplace les `{{VAR}}`. */
export function loadPrompt(name: PromptName, vars: Record<string, string | number> = {}): string {
  const raw = readFileSync(`${DIR}${name}.md`, 'utf8');
  return raw.replace(/\{\{(\w+)\}\}/g, (m, key: string) => {
    if (!(key in vars)) throw new Error(`prompt ${name} : variable {{${key}}} non fournie`);
    return String(vars[key]);
  });
}
