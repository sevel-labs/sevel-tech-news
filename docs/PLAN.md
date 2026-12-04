# Plan d'implémentation

Référence : [SPEC.md](SPEC.md). On avance jalon par jalon, dans l'ordre de la section 13.

## Décisions prises (4 décembre 2026)

| Sujet | Décision |
|---|---|
| Repo | `sevel-labs/sevel-tech-news`, public dès le départ |
| Arborescence | Code à la racine du repo, spec dans `docs/` |
| Baileys | Paquet officiel `baileys` (vérifié dans le `package.json` de `WhiskeySockets/Baileys`), épinglé à `7.0.1` |
| Versions | Toutes les dépendances sont épinglées exactement (`.npmrc` : `save-exact=true`) |
| LLM | Deux fournisseurs, choisis par `LLM_PROVIDER`. Pour la phase de test, tout doit être gratuit : `gemini` est le défaut (offre gratuite AI Studio : `gemini-4-hydrogen` pour la rédaction, `gemini-3.5-flash-lite` pour le tri et la relecture). On passera à `anthropic` (modèles de la spec, environ 1 à 2 $ par mois) une fois le bureau convaincu. Une interface `LlmClient` commune, mockée dans les tests. |
| Sources | Anthropic n'a pas de flux RSS (retiré). Mistral : `mistral.ai/rss.xml`. Le Monde Pixels est désactivé : son flux est réservé à un usage personnel et non collectif. |
| Signaux | Le schéma ajoute `articles.hn_comments` (règle "Discussion HN si plus de 50 commentaires") et `articles.meta` (JSON). HN est réinterrogé sur au moins 48 h et HF sur au moins 3 jours, parce que points et upvotes montent après la publication. |
| Aperçus de liens | Pas de `link-preview-js` (failles SSRF sans correctif). L'aperçu est construit à partir des balises og:* déjà récupérées par `fulltext.ts`. |

## Principes transverses

- **Horloge injectable** (`Clock`) partout où il y a une date : scheduler, collecte, scoring, expiration. Indispensable pour les tests de la section 11.
- **Interface LLM** : `complete({ model, system, prompt, maxTokens })` qui renvoie du texte, puis une fonction `llmJson(schema)` qui extrait le JSON, valide avec zod et relance une fois en cas d'échec.
- **WhatsApp derrière une interface** (`WaGateway` : `sendText`, `sendToBureau`, `isConnected`), pour tester `admin.ts`, `send.ts` et la publication sans Baileys.
- **Idempotence** : chaque job lit l'état en base et peut être relancé sans effet de bord.
- **Aucune donnée réelle dans le repo** : numéros et JID seulement dans `.env` ou `data/`.

## Jalons

### 1. Squelette et collecte
- `config.ts` : `.env` + `config/*.yaml` validés par zod ; normalisation des emojis.
- `db/` : runner de migrations versionnées (`schema_migrations`), `001_init.sql`.
- Logs pino : console + fichier rotatif dans `data/logs/`.
- Collecteurs : RSS, HN Algolia, HF Daily Papers, GitHub search ; normalisation d'URL ; fusion HN ; détection de trous RSS ; purge à 60 jours.
- Vérification de chaque source RSS, et retrait des flux morts (signalés dans le README).
- `cli collect`, avec les statistiques par source.
- Tests : normalisation d'URL, fusion HN, fenêtre de collecte.

### 2. Éditorial (pause : 2 brouillons réels à montrer)
- Couche LLM (Anthropic + Gemini), prompts en `.md`.
- shortlist → select → fulltext → write → critic → lint → hook.
- `taste.ts`, `examples.ts` (parseur de `config/examples.md`).
- `cli draft --console`.
- Tests : lint (chaque règle), examples, validation zod sur fixtures malformées.

### 3. WhatsApp (en DRY_RUN=1)
- `client.ts` (backoff, loggedOut → notify-send), `login`, `list-groups`.
- DM au bureau, parseur et handlers des commandes.
- Tests : parseur de commandes.

### 4. Publication, réactions, scoring (dry-run, groupe de test)
- `send.ts` (délais de 4 à 8 s, reprise après interruption), réactions (`notify`, `append`, `messaging-history.set`), scoring, paires de style.
- `cli scores`.
- Tests : upsert des réactions, scoring.

### 5. Scheduler et exploitation
- Boucle de 60 s, jobs `collect`, `draft`, `remind`, `expire`, `freeze_scores` ; lock d'instance unique.
- Service systemd utilisateur, README complet.
- Tests : scheduler avec horloge injectée.

## Points à trancher plus tard

- Limites de débit de l'offre gratuite Gemini : elles ne sont visibles que dans AI Studio. Le client LLM relancera sur les erreurs 429.
- Repos candidats : la recherche GitHub date un repo à sa création (jusqu'à 30 jours). Au jalon 2, la fenêtre des candidats "repo" devra en tenir compte (10 jours pour les news, 30 pour les repos).
- Groupe WhatsApp de test pour le jalon 4 : à créer par le bureau.
- Passage à `DRY_RUN=0` : jamais sans accord explicite.
