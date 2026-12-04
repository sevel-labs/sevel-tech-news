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
- `npm run cli -- <commande>` : `collect`, `draft --console`, `import-chat <export.txt>`, `ui-user add|reset|remove|list`, `login`, `list-groups`, `scores`
- `npm run ui` : interface du bureau sur http://127.0.0.1:8787 ; `npm run ui:public` : même chose avec un lien public (tunnel Cloudflare rapide, ou nommé si `CLOUDFLARE_TUNNEL_TOKEN` + `UI_PUBLIC_URL`), connexion obligatoire
- Notifications (`src/notify`) : jamais le contenu de l'édition, seulement un titre et un lien
- Interface : DA Sevel Labs (papier, encre, trois primaires, jamais de jaune en texte), styles dans `assets/app.css`
- `npm start` : lance le bot
