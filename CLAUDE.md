# Sevel Tech News

Bot WhatsApp de news tech hebdo pour Sevel Labs. Spec complète : `docs/SPEC.md`. Plan et décisions : `docs/PLAN.md`.

## Règles

- Repo public : aucun secret, numéro de téléphone ni JID réel dans le code, les tests ou les commits. `data/` et `.env` sont gitignorés.
- `DRY_RUN=1` par défaut. Ne jamais le désactiver, et ne jamais envoyer de message dans le vrai groupe Tech News sans accord explicite.
- Baileys : seulement le paquet `baileys` officiel, version épinglée exactement. Aucun fork.
- Dépendances épinglées exactement (`.npmrc` : `save-exact=true`).
- TypeScript strict, ESM (imports relatifs avec l'extension `.js`), dates avec luxon en `Europe/Paris`, horloge injectable (`Clock`).
- Toute sortie LLM est validée par zod. Les appels LLM passent par l'interface `LlmClient` (mockée dans les tests).

## Commandes

- `npm test` : vitest (sans réseau ni WhatsApp)
- `npm run typecheck`
- `npm run cli -- <commande>` : `collect`, `draft --console`, `import-chat <export.txt>`, `login`, `list-groups`, `scores`
- `npm run ui` : interface du bureau sur http://127.0.0.1:8787 (locale uniquement)
- `npm start` : lance le bot
