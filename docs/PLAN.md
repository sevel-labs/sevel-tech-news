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
| Interface web du bureau | Demandée par le bureau, alors que la spec (§14) la sortait de la V1. Rendu serveur `node:http`, sans framework, aux couleurs de la DA Sevel Labs (tokens, polices et emblème repris de `sevel-labs/website` et `knowledge-base`). Le serveur n'écoute que sur `127.0.0.1` ; `npm run ui:public` l'expose par un tunnel Cloudflare rapide (adresse `*.trycloudflare.com` qui change à chaque lancement, sans compte). Toutes les pages demandent une connexion : un compte par membre (`cli ui-user`), mot de passe généré et haché (scrypt), sessions de 30 jours en base (jeton haché), 5 échecs par adresse et 10 par compte sur 15 min, cookie HttpOnly/SameSite=Lax/Secure, CSRF par session, Origin et Host contrôlés, CSP stricte. Les membres laissent des avis signés par item ou sur l'édition. La publication passera par WhatsApp (jalon 3). Adresse fixe possible par tunnel nommé (`CLOUDFLARE_TUNNEL_TOKEN` + `UI_PUBLIC_URL`). |
| Avis → consignes de ton | Les avis du bureau des 8 dernières semaines sont résumés par le modèle de relecture en 8 consignes au plus (état `style_guidance`), refait avant chaque brouillon si les avis ont changé, injecté dans la sélection, la rédaction et l'accroche. Une version écrite à la main dans l'interface n'est jamais écrasée automatiquement. Les avis entrent dans le prompt comme des données (JSON). |
| Validation dans l'interface | Table `edition_approvals` : un membre valide une empreinte du contenu (accroche + titre, texte et liens de chaque item). Toute modification rend les validations caduques ; une page ouverte avant une modification ne peut pas valider. `VALIDATIONS_REQUIRED` (1 par défaut). Au jalon 3, la publication pourra exiger cette validation en plus du « ok » en DM. |
| Notifications | ntfy, webhook Discord/Slack, `notify-send`. Jamais le texte de l'édition (un sujet ntfy public est lisible par qui le devine) : titre court et lien. Un canal en échec est journalisé, rien d'autre. |
| News évidentes | Ajout par rapport à la spec. La sélection marque chaque news `obvious` quand la plupart des lecteurs l'auront déjà vue ailleurs (nouvelle version d'un modèle phare, lancement très relayé) ; un article sur un aspect peu relayé de la même histoire ne compte pas. Le code en garde au plus `MAX_OBVIOUS_NEWS` (0 par défaut), écarte les autres avec un avertissement et ne les met pas en réserve. La shortlist les classe après les sujets moins visibles. |
| Bilan mensuel | Page `/bilan` : éditions, items, réactions, travail du bureau, collecte ; texte rédigé par le modèle à partir des seuls chiffres, gardé en état `report_text:AAAA-MM`. |
| Liens déjà partagés à la main | Ajout par rapport à la spec. Table `group_links` (migration 002) : URL normalisée, date du premier partage, origine (`whatsapp`, `import`, `bot`) et titre public de la page. Jamais l'auteur ni le texte du message. Un candidat est écarté si son URL, sa discussion HN ou son repo associé y figure ; les titres des 60 derniers jours sont donnés à la sélection pour éviter la même histoire sous une autre URL ; un contrôle final retire tout item qui citerait un lien partagé. Alimentation : import d'un export de discussion (`cli import-chat` ou l'interface) dès maintenant, puis lecture des messages du groupe par Baileys au jalon 3. |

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
- DM au bureau, parseur et handlers des commandes (sur `edition/service.ts`, déjà utilisé par l'interface web).
- Enregistrement des liens postés dans le groupe (`notify`, `append`, `messaging-history.set`) dans `group_links`, et des liens publiés par le bot (origine `bot`).
- Interface web lancée par `npm start`, bouton Publier branché sur le même chemin que le `ok` en DM.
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
- Groupe WhatsApp de test pour le jalon 4 : à créer par le bureau.
- Passage à `DRY_RUN=0` : jamais sans accord explicite.
