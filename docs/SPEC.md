# Sevel Tech News : bot WhatsApp de news tech hebdo

Spécification pour Claude Code. Lis tout avant de commencer, puis avance jalon par jalon (section 13). Quand un point est ambigu, pose la question plutôt que de deviner.

## 1. Contexte et objectif

Sevel Labs est une association tech de l'ENSAI. Sa communauté WhatsApp contient un groupe "Tech News". On veut un bot, nommé "Sevel Tech News", qui chaque semaine :

1. collecte les news tech de la semaine depuis des sources publiques ;
2. sélectionne avec Claude entre 3 et 6 news selon la richesse de la semaine, plus éventuellement un "Repo de la semaine" et un "Paper de la semaine", en tenant compte de ce qui a fait réagir le groupe les semaines précédentes ;
3. les rédige en français avec une vraie personnalité (section 9) et un ton qui ne sonne pas généré par une IA ;
4. envoie le brouillon en DM aux membres du bureau, qui doivent le valider explicitement ;
5. le publie dans le groupe après validation ;
6. lit les réactions emoji sur chaque news publiée, et utilise ce signal ainsi que les corrections du bureau pour améliorer les éditions suivantes.

## 2. Contraintes à respecter

- **WhatsApp non officiel.** L'API officielle de Meta ne permet pas d'écrire dans un groupe de communauté existant. On utilise donc Baileys, qui pilote un compte WhatsApp normal comme appareil lié. C'est contraire aux CGU de WhatsApp et le numéro peut être banni. En conséquence :
  - le bot utilise un numéro dédié (SIM séparée), jamais le numéro perso d'un membre ;
  - on n'utilise que le paquet officiel de WhiskeySockets. Vérifie sur le repo GitHub `WhiskeySockets/Baileys` le nom npm actuel (`baileys` ou `@whiskeysockets/baileys`). Aucun fork tiers : des forks npm malveillants ont déjà volé des sessions. La version est épinglée exactement, sans `^` ni `~` ;
  - le volume reste minimal : une publication par semaine plus les DM au bureau. Le bot ne répond jamais dans le groupe et n'écrit jamais à un non-membre du bureau.
- **Le bot tourne sur un PC perso sous Ubuntu, qui n'est pas allumé en permanence.** Toute la logique doit supporter les extinctions : jobs rattrapés au démarrage, collecte qui comble les trous, réactions récupérées à la reconnexion (section 8).
- **Validation obligatoire.** Rien n'est publié dans le groupe sans un `ok` explicite d'un membre du bureau. Il n'y a pas de publication automatique après un délai.
- **Mode dry-run.** Avec `DRY_RUN=1`, tout ce qui irait dans le groupe est envoyé en DM au bureau à la place. C'est le mode par défaut pendant le développement. Ne le désactive jamais toi-même : demande d'abord.
- **Repo GitHub public.** Aucun secret, numéro de téléphone ou JID réel ne doit être commité. `data/`, `.env` et la session WhatsApp vont dans le `.gitignore`. Le README contient un avertissement clair sur les CGU WhatsApp et le risque de ban.

## 3. Stack

- Node.js 20+ et TypeScript (strict), en ESM.
- Baileys, version épinglée (voir plus haut), avec `useMultiFileAuthState` dans `data/auth/`.
- SQLite via `better-sqlite3` (`data/bot.db`), avec des migrations SQL versionnées.
- `rss-parser` pour les flux RSS, `fetch` natif pour les API JSON (HN Algolia, Hugging Face, GitHub).
- `@mozilla/readability` et `jsdom` pour extraire le texte des articles retenus.
- `@anthropic-ai/sdk`. Modèles configurables : `claude-haiku-5-5` pour le tri et la relecture, `claude-sonnet-5-5` pour la sélection et la rédaction.
- `zod` pour valider la config et toutes les sorties JSON du LLM.
- `luxon` pour les dates, avec `Europe/Paris` partout.
- `pino` pour les logs (fichier dans `data/logs/` avec rotation, plus la console).
- `vitest` pour les tests.

Pas de framework web ni de Docker en V1.

## 4. Arborescence cible

```
sevel-tech-news/
  src/
    index.ts                # boot : config, migrations, lock, WhatsApp, scheduler
    config.ts               # .env + config/*.yaml, validés par zod
    db/
      migrations/001_init.sql
      db.ts
    whatsapp/
      client.ts             # connexion, reconnexion avec backoff, routage des événements
      reactions.ts          # extraction et upsert des réactions
      admin.ts              # parseur et handlers des commandes DM
      send.ts               # envoi avec délais, respect de DRY_RUN
    collect/
      index.ts              # orchestration et fenêtre de rattrapage
      rss.ts
      hn.ts                 # API Algolia de Hacker News
      hf-papers.ts          # Hugging Face Daily Papers
      github.ts             # repos récents qui montent
      normalize.ts          # normalisation d'URL
      fulltext.ts           # Readability, README GitHub, abstract arXiv
    editorial/
      shortlist.ts          # étape 1 : tri (Haiku)
      select.ts             # étape 2 : composition de l'édition (Sonnet)
      write.ts              # étape 3 : rédaction (Sonnet)
      critic.ts             # étape 4 : relecture anti-tics (Haiku)
      lint.ts               # étape 5 : contrôles mécaniques, sans LLM
      hook.ts               # étape 6 : phrase d'accroche (Sonnet)
      taste.ts              # contexte "goût du groupe" à partir des scores
      examples.ts           # assemble les exemples de style (manuels + corrections)
      prompts/              # prompts en fichiers .md, chargés à l'exécution
    feedback/
      scoring.ts
    scheduler.ts
    cli.ts
  config/
    sources.yaml
    tags.yaml               # vocabulaire contrôlé des tags
    reaction_weights.yaml   # poids des emojis, à remplir par le bureau
    examples.md             # exemples écrits à la main par le bureau
  data/                     # gitignoré : db, auth, logs
  .env.example
  README.md
```

## 5. Configuration

`.env` :

```
ANTHROPIC_API_KEY=
MODEL_SHORTLIST=claude-haiku-5-5
MODEL_WRITER=claude-sonnet-5-5
MODEL_CRITIC=claude-haiku-5-5
BUREAU_NUMBERS=33600000000,33611111111   # bureau Sevel Labs, format international sans +
TECH_NEWS_GROUP_JID=                     # obtenu via `npm run cli -- list-groups`
BOT_DISPLAY_NAME=Sevel Tech News
DRY_RUN=1
TIMEZONE=Europe/Paris
DRAFT_DAY=1                              # lundi (ISO)
DRAFT_TIME=08:30
MIN_NEWS=3
MAX_NEWS=6
MAX_OBVIOUS_NEWS=0
```

`config/sources.yaml` liste les sources avec `id`, `type` (`rss`, `hn`, `hf_papers`, `github`), `url`, `priority` (1 à 3), `lang` et `feeds` (`news`, `paper` ou `repo`). Liste de départ, à vérifier une par une (retire chaque source dont le flux est mort et signale-la) :

- **News** : Hacker News via Algolia (stories avec plus de 150 points), The Verge, TechCrunch, Ars Technica, MIT Technology Review (rubrique IA), les blogs Hugging Face, Google DeepMind, OpenAI, Anthropic et Mistral (seulement s'ils ont un flux), Simon Willison, Numerama, Le Monde Pixels.
- **Papers** : Hugging Face Daily Papers (avec les upvotes), plus les papiers arXiv qui passent sur HN.
- **Repos** : l'API de recherche GitHub (repos créés dans les 30 derniers jours, triés par étoiles), les "Show HN" de plus de 100 points, et les liens github.com repérés dans les autres sources.

`config/reaction_weights.yaml` est fourni, déjà rempli par le bureau (`default_weight` plus une table `weights` emoji vers poids, certains poids négatifs). Normalise les emojis de la config comme ceux qui arrivent : retire les modificateurs de teinte de peau (U+1F3FB à U+1F3FF) et le sélecteur de variante U+FE0F, pour que 👍🏽 compte comme 👍 et que ❤️ et ❤ soient le même emoji.

## 6. Modèle de données

```sql
CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE articles (
  id INTEGER PRIMARY KEY,
  url_norm TEXT UNIQUE NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  source_id TEXT NOT NULL,
  feed TEXT NOT NULL,             -- news | paper | repo
  snippet TEXT,
  published_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  hn_points INTEGER,
  hn_url TEXT,                    -- discussion HN si connue
  upvotes INTEGER,                -- HF papers
  stars INTEGER                   -- repos GitHub
);

CREATE TABLE editions (
  id INTEGER PRIMARY KEY,
  iso_week TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL,           -- awaiting_validation | published | cancelled | expired
  hook TEXT,                      -- phrase d'accroche
  created_at TEXT NOT NULL,
  reminded_at TEXT,
  validated_by TEXT,
  published_at TEXT,
  header_msg_id TEXT
);

CREATE TABLE edition_items (
  id INTEGER PRIMARY KEY,
  edition_id INTEGER NOT NULL REFERENCES editions(id),
  position INTEGER NOT NULL,
  section TEXT NOT NULL,          -- news | repo | paper
  slot TEXT NOT NULL,             -- exploit | explore
  angle TEXT NOT NULL,            -- note interne, jamais publiée
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  links TEXT NOT NULL,            -- JSON [{label, url}], 1 à 3 liens
  theme TEXT NOT NULL,
  kind TEXT NOT NULL,
  article_ids TEXT NOT NULL,
  wa_msg_id TEXT,
  published_at TEXT,
  score_final REAL
);

CREATE TABLE reactions (
  wa_msg_id TEXT NOT NULL,
  reactor_jid TEXT NOT NULL,
  emoji TEXT NOT NULL,
  reacted_at TEXT NOT NULL,
  PRIMARY KEY (wa_msg_id, reactor_jid)
);

CREATE TABLE swap_pool (
  edition_id INTEGER NOT NULL,
  section TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE style_examples (
  id INTEGER PRIMARY KEY,
  item_id INTEGER REFERENCES edition_items(id),
  before_title TEXT NOT NULL,
  before_body TEXT NOT NULL,
  after_title TEXT NOT NULL,
  after_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

Le score est calculé à la volée à partir de `reactions` et des poids courants, puis figé dans `score_final` à J+14. Si le bureau change les poids, les scores des news non figées suivent automatiquement.

## 7. Fonctionnement détaillé

### 7.1 Collecte

- Elle tourne au démarrage, puis dès que `now - last_collect_at > 6 h`.
- Elle couvre la fenêtre `[last_collect_at - 2 h, now]`, ou les 7 derniers jours au premier lancement.
- **Rattrapage après extinction.** Les sources interrogeables par date (Algolia HN avec `numericFilters=created_at_i>X`, HF Daily Papers par jour, recherche GitHub avec `created:>date`) récupèrent toute la fenêtre, quelle que soit sa durée. Pour un flux RSS, si la plus ancienne entrée est plus récente que le début de la fenêtre, logge un warning `gap_detected` avec l'id de la source. Pas besoin d'aller plus loin en V1.
- **Normalisation des URL** : host en minuscules, suppression des paramètres `utm_*`, `ref` et `fbclid` et du fragment, suppression du slash final. Dédoublonnage par `url_norm` (upsert). Quand une story HN pointe vers une URL déjà connue, renseigne `hn_points` et `hn_url` sur l'article existant.
- Purge des articles de plus de 60 jours.

### 7.2 Composition de l'édition

**Déclenchement.** Le brouillon est généré quand le créneau `DRAFT_DAY DRAFT_TIME` de la semaine ISO courante est passé, qu'aucune édition n'existe pour cette semaine, que le bot n'est pas en pause et que WhatsApp est connecté. Si le PC était éteint le lundi, le brouillon est donc généré au premier démarrage de la semaine. Lance d'abord une collecte si la dernière date de plus d'une heure.

**Candidats.** Les articles publiés depuis l'édition précédente (10 jours au plus), moins les URL déjà publiées.

**Étape 1, shortlist (Haiku).** Pour chaque flux, le modèle reçoit titre, source, snippet et signaux (points HN, upvotes, étoiles). Il garde 30 news, 8 papers et 8 repos. Critères : intérêt pour des étudiants en stat, data, IA et dev ; nouveauté réelle ; pas de contenu sponsorisé ; pas de rumeur sans source. Au-delà de 300 candidats, préfiltre d'abord par priorité de source et par signaux.

**Étape 2, sélection (Sonnet).** Le modèle reçoit les shortlists, le contexte de goût (7.4), les titres publiés ces 4 dernières semaines pour ne pas reparler d'une même histoire, et ces règles :
- entre `MIN_NEWS` et `MAX_NEWS` news. Le nombre dépend de la semaine : on ne remplit pas pour remplir, une semaine creuse donne 3 news ;
- environ 60 % des news en IA/ML, le reste en dev, hardware, sécurité, business tech ou science ;
- s'il y a au moins 4 news, exactement 1 en slot `explore`, sur un thème ou un type peu présent dans l'historique ;
- les articles qui couvrent la même histoire sont fusionnés en une seule news ;
- pas de news « évidente », que la plupart des lecteurs auront déjà vue ailleurs (au plus `MAX_OBVIOUS_NEWS`, 0 par défaut) ; un aspect peu relayé de la même histoire reste possible ;
- le "Repo de la semaine" et le "Paper de la semaine" ne sont inclus que si un candidat le mérite vraiment. Sinon, la rubrique est sautée et le modèle donne la raison (`skip_reason`, visible dans le DM au bureau). Un repo doit être utilisable ou instructif pour un étudiant ; un paper doit avoir une idée qu'on peut expliquer en 4 phrases.

Il renvoie en JSON les items retenus (section, ids d'articles, slot, theme, kind, et jusqu'à 3 liens étiquetés) ainsi que des candidats de réserve classés par section, stockés dans `swap_pool`.

**Liens.** Il y a 1 à 3 liens par item, choisis parmi : la source principale (annonce officielle de préférence à un article de presse), la discussion HN si elle a plus de 50 commentaires, le repo ou le papier associé. Libellés possibles : `Annonce`, `Article`, `Discussion HN`, `Repo`, `Paper`.

**Étape 3, rédaction (Sonnet).** Récupère d'abord le texte complet : Readability pour les articles (tronqué à environ 8 000 caractères), le README via l'API GitHub pour les repos, l'abstract et l'introduction via arXiv ou HF pour les papers. Si l'extraction échoue, on utilise le snippet. Le persona de "chercheur curieux" a besoin de détails techniques : sans texte source, il n'a rien à dire.

Un seul appel rédige tous les items, avec le prompt de la section 9. Pour chaque item, la sortie JSON contient d'abord `angle` (une note interne qui répond à : quel est le détail technique ou de méthode qui mérite l'attention, et pourquoi un étudiant en data/IA devrait s'en soucier, ou pas), puis `title` et `body`. L'angle est écrit avant le texte pour forcer le modèle à avoir un point de vue avant de rédiger.

**Étape 4, relecture (Haiku, `critic.ts`).** Un appel séparé reçoit les items rédigés et une grille de tics d'écriture IA :
- triplets d'adjectifs ou de groupes nominaux ;
- phrase de conclusion nominale ("Une avancée majeure pour…") ;
- "ce n'est pas X, c'est Y", "non seulement… mais aussi" ;
- clichés de presse tech ;
- enthousiasme sans information ;
- avis non fondé sur le texte source ;
- items construits sur le même moule ;
- registre "jeune" forcé.

Il renvoie les passages problématiques cités mot pour mot, puis une version corrigée de chaque item touché, sans rien changer d'autre. Valide par zod. Si la sortie est invalide, on garde la version de l'étape 3.

**Étape 5, lint (`lint.ts`, sans LLM).**
- Titre de 80 caractères au plus. Corps de 650 caractères au plus pour une news, 550 pour une rubrique.
- Aucun tiret cadratin (—) ni demi-cadratin (–), aucun point d'exclamation, aucun emoji dans le corps.
- Vouvoiement : signale les mots `tu`, `ton`, `ta`, `tes`, `toi` utilisés comme pronoms.
- Liste noire de mots et d'expressions (dans `config/blacklist.txt`, modifiable) : révolutionnaire, game-changer, incontournable, plonger dans, paysage, écosystème, crucial, frapper fort, rebattre les cartes, nouvelle ère, tournant majeur, pavé dans la mare, en somme, il est important de noter, à l'heure où, dans un monde où, de quoi + infinitif en fin de phrase.
- Variété : deux items ne doivent pas commencer par les deux mêmes mots, et pas plus d'un item ne commence par `<Nom propre> annonce|dévoile|lance|publie`.

En cas d'échec, un seul appel de réécriture ciblé, avec la liste des problèmes. S'il reste des tirets cadratins, remplace-les par une virgule. Les autres problèmes restants sont signalés dans le DM au bureau.

**Étape 6, accroche (Sonnet, `hook.ts`).** Elle est générée en dernier, à partir des items finaux. C'est une phrase de 140 caractères au plus, dans la voix du persona, qui cite un fait précis de la semaine. Interdit de commencer par "Cette semaine". Elle passe aussi au lint. Elle est régénérée après un `swap` ou un `drop`, mais pas après un `edit`.

### 7.3 Tags

`config/tags.yaml` contient deux listes. Le LLM doit choisir dedans, et zod le vérifie.
- `theme` : `llm`, `ml_research`, `ai_product`, `ai_policy`, `dev_tools`, `open_source`, `hardware`, `security`, `big_tech_business`, `startups`, `science`, `other`
- `kind` : `launch`, `research`, `benchmark`, `drama`, `funding`, `regulation`, `tutorial_or_essay`, `incident`, `repo`, `paper`

### 7.4 Feedback : réactions et goût du groupe

**Capture.** Toute `reactionMessage` qui cible un `wa_msg_id` présent dans `edition_items` est enregistrée par upsert sur `(wa_msg_id, reactor_jid)`. Un emoji vide signifie que la réaction a été retirée : on supprime la ligne. Les réactions du bot sont ignorées. Celles du bureau comptent comme celles de n'importe quel membre.

**Récupération hors ligne.** À la reconnexion, WhatsApp livre à l'appareil lié les messages en attente. Baileys les émet via `messages.upsert` avec `type: 'append'`, en plus de `'notify'` : le handler doit traiter les deux types. Il faut aussi gérer `messaging-history.set`, dont les messages peuvent porter un champ `reactions`. Logge le nombre de réactions récupérées à chaque reconnexion. Comme le comptage est idempotent, les doublons ne faussent rien.

**Score d'un item.** C'est la somme des poids (`reaction_weights.yaml`) des réactions reçues, avec une réaction par personne. Il peut être négatif. Il est figé dans `score_final` à J+14.

**Score relatif.** C'est le score de l'item moins la moyenne des scores des items de son édition. Ça neutralise les semaines où le groupe est simplement moins actif.

**Score par tag.** Pour chaque valeur de `theme` et de `kind`, c'est la somme des scores relatifs divisée par `n + k`, avec `k = 3`. Cette moyenne est rétrécie vers 0 tant qu'il y a peu de données. On conserve aussi `n`, qui mesure l'exposition.

**Contexte de goût (`taste.ts`)**, envoyé à l'étape 2 et calculé sur les 12 dernières semaines :
- pour les news : les 6 items les mieux reçus et les 3 moins bien reçus (titre, corps, tags, score relatif) ;
- pour les rubriques : les 3 repos et les 3 papers les mieux reçus ;
- le tableau des tags (valeur, n, score lissé) ;
- sans historique : un texte qui l'indique et rappelle d'appliquer les règles de composition.

### 7.5 Exemples de style et apprentissage par les corrections

`examples.ts` assemble les exemples de style transmis à l'étape 3 :
1. tous les exemples de `config/examples.md`, écrits à la main par le bureau ;
2. les 4 paires les plus récentes de `style_examples`, présentées sous la forme "version du bot" puis "version corrigée par le bureau".

Une paire est enregistrée à chaque `edit` ou `title` (avant/après). Une paire dont les deux versions sont presque identiques (distance de Levenshtein inférieure à 10 caractères) n'est pas conservée.

### 7.6 Validation par le bureau (DM)

Le brouillon part en DM à chaque numéro de `BUREAU_NUMBERS`. Il contient l'aperçu exact de ce qui sera publié, avec les items numérotés de 1 à n (rubriques comprises), les angles internes en petit sous chaque item pour que le bureau comprenne les choix, les rubriques sautées avec leur raison, les éventuels avertissements du lint, puis l'aide des commandes.

Les commandes ne sont acceptées que venant d'un numéro du bureau, en DM. Elles ne sont pas sensibles à la casse.

| Commande | Effet |
|---|---|
| `ok` | Publie dans le groupe (ou en DM si `DRY_RUN=1`). Le premier `ok` l'emporte, et les autres membres du bureau sont prévenus. |
| `swap N` | Remplace l'item N par le prochain candidat inutilisé de la même section dans `swap_pool`, le fait passer par les étapes 3 à 5, régénère l'accroche et renvoie le brouillon. |
| `edit N <texte>` | Remplace le corps de l'item N, tel quel, et enregistre la paire de style. |
| `title N <texte>` | Remplace le titre de l'item N et enregistre la paire de style. |
| `hook <texte>` | Remplace l'accroche. |
| `drop N` | Retire l'item N. Il doit rester au moins `MIN_NEWS` news ; les rubriques peuvent toujours être retirées. |
| `preview` | Renvoie le brouillon courant. |
| `cancel` | Annule l'édition de la semaine. |
| `pause` / `resume` | Suspend ou reprend la génération des brouillons. |
| `status` | État du bot : connexion, dernière collecte, statut de l'édition, nombre de candidats, warnings (dont les poids non définis). |
| `help` | Liste les commandes. |

Une commande inconnue reçoit `help` en réponse. Les messages du bureau qui ne sont pas des commandes sont ignorés.

**Relance et expiration.** Après 24 h sans validation, un seul rappel est envoyé. Le dimanche à 23:59, l'édition passe en `expired` sans être publiée.

### 7.7 Publication

L'ordre est : en-tête, news, repo, paper. Les messages sont espacés d'un délai aléatoire de 4 à 8 s.

En-tête :
```
🗞️ Tech News · semaine du 7 décembre
{hook}
```

News :
```
*{title}*
{body}
🔗 {url}
```

Quand il y a plusieurs liens, chacun a sa ligne avec son libellé : `🔗 Annonce : {url}`, `🔗 Discussion HN : {url}`.

Rubriques : même format, avec le titre préfixé par `*Repo de la semaine : …*` ou `*Paper de la semaine : …*`.

Chaque `wa_msg_id` est stocké, puis l'édition passe en `published`. L'aperçu porte sur le premier lien (via `link-preview-js` si Baileys le permet). Si l'aperçu échoue, le message part quand même, sans aperçu. Si la publication s'interrompt au milieu, elle reprend à l'item suivant sans renvoyer ceux déjà publiés : l'état est en base.

## 8. Scheduler et tolérance aux extinctions

Il n'y a pas de cron. Une boucle tourne toutes les 60 s et évalue des conditions "dues" à partir de l'état en base. Chaque job est idempotent :

- `collect` : `now - last_collect_at > 6 h` ;
- `draft` : le créneau de la semaine est passé, aucune édition n'existe pour la semaine ISO courante, le bot n'est pas en pause et WhatsApp est connecté ;
- `remind` : édition en attente depuis plus de 24 h et `reminded_at` vide ;
- `expire` : le dimanche 23:59 est passé et l'édition est toujours en attente ;
- `freeze_scores` : items publiés depuis plus de 14 jours dont `score_final` est vide.

Au démarrage, une première passe s'exécute immédiatement et rattrape tout ce qui a été manqué.

Autres points :
- **Instance unique** : fichier lock dans `data/`. Deux processus sur la même session WhatsApp se déconnectent mutuellement.
- **Reconnexion** : backoff exponentiel plafonné à 5 min. Sur `DisconnectReason.loggedOut`, pas de boucle : log d'erreur explicite et notification bureau via `notify-send` pour demander de rescanner le QR.
- **Service systemd utilisateur** documenté dans le README, avec `Restart=always`. Le README explique aussi `loginctl enable-linger`, qui permet au bot de tourner sans session ouverte.
- Le README explique la mise en place du numéro : le compte du bot est ajouté comme second compte ("Ajouter un compte") dans l'appli WhatsApp du téléphone d'un membre du bureau, puis lié au PC par QR code. Il précise que ce téléphone doit ouvrir WhatsApp au moins une fois tous les 14 jours, sinon les appareils liés sont déconnectés.

## 9. Ton et persona

### Le persona : "le chercheur curieux"

Le bot écrit comme un doctorant ou un ingénieur de recherche passionné qui partage ses trouvailles avec des étudiants plus jeunes. Ce qui l'intéresse, c'est le comment : le détail technique malin, le choix de méthode, ce que l'annonce ne dit pas. Il donne son avis, surtout sur la méthode et la solidité des résultats, et il peut écrire à la première personne ("je", au plus une fois par item). Il vouvoie le groupe. Il ne fait de l'humour que lorsque la news est drôle en elle-même. Il n'imite jamais un registre "jeune".

### Prompt de rédaction (base de `prompts/write.md`)

```
Tu es Sevel Tech News, la voix des news hebdo du groupe WhatsApp "Tech News" de Sevel Labs, une asso tech d'étudiants en stat, data et IA à l'ENSAI. Les lecteurs sont des étudiants à l'aise techniquement, qui lisent sur leur téléphone.

Ta personnalité : un chercheur curieux. Ce qui t'intéresse, c'est le comment. Pour chaque sujet, tu cherches le détail technique ou de méthode qui mérite l'attention, et tu dis franchement ce que tu en penses : ce qui est malin, ce qui est fragile, ce que l'annonce ne dit pas. Tu peux dire "je", au plus une fois par item. Tu vouvoies les lecteurs.

Pour chaque item :
1. D'abord "angle" (note interne, jamais publiée) : quel est le détail qui t'intéresse, et pourquoi un étudiant en data ou en IA devrait s'en soucier, ou pas.
2. "title" : factuel, 80 caractères au plus, il dit ce qui s'est passé. Pas de question, pas de jeu de mots forcé.
3. "body" : un court paragraphe, 3 à 5 phrases, 650 caractères au plus. Commence par le fait concret, avec un chiffre ou un nom précis si la source en donne. Développe ensuite ton angle. Si un résultat est discutable (benchmark maison, annonce sans code, chiffres invérifiables), dis-le. Si la source est maigre, écris moins : 2 phrases solides valent mieux que 5 creuses.
4. Pour un Repo de la semaine : ce que fait le projet, ce qu'il a d'intéressant techniquement, et pour qui il vaut le coup d'être testé.
   Pour un Paper de la semaine : l'idée centrale en mots simples, ce qui est nouveau par rapport à l'existant, et une limite.

Varie la construction d'un item à l'autre : pas deux débuts identiques, pas le même schéma partout.

Interdits : tirets cadratins, emojis, points d'exclamation ; triplets d'adjectifs ; phrase de conclusion nominale ("Une avancée majeure pour…") ; "ce n'est pas X, c'est Y" ; clichés ("frapper fort", "rebattre les cartes", "nouvelle ère", "révolutionnaire", "game-changer", "plonger dans", "paysage", "écosystème", "il est important de noter", "à l'heure où", "dans un monde où") ; enthousiasme sans information ; registre "jeune" forcé.

N'invente rien. Chaque chiffre, nom ou affirmation doit venir du texte source fourni. Un avis doit s'appuyer sur un élément de la source.

Contre-exemple, à ne pas faire :
"Mistral frappe fort avec Devstral 2, un modèle de code open source qui rebat les cartes. Plus léger, plus rapide et plus performant, il s'impose comme une alternative crédible aux géants. Une avancée majeure pour l'IA européenne."

Exemple dans la bonne voix (sujet fictif) :
"Mistral publie Devstral 2 sous Apache 2.0. Le détail intéressant est dans le rapport technique : l'agent a été entraîné sur des traces d'exécution réelles plutôt que sur du code statique, ce qui expliquerait le bond sur SWE-bench. Si vous faites du RL sur des LLM, la section 4 mérite le détour."

Exemples du bureau et corrections récentes (le bureau a toujours raison sur le ton) :
{{EXAMPLES}}

Réponds uniquement avec le JSON demandé.
```

`config/examples.md` est fourni, avec 7 exemples (5 news, 1 repo, 1 paper) sur des sujets réels mais anciens. Son en-tête décrit le format que `examples.ts` doit parser. Dans le prompt, présente-les comme des exemples de ton, jamais comme des news actuelles. Le README rappelle que ces exemples conditionnent le ton plus que tout le reste du prompt, et que le bureau peut les remplacer.

## 10. Identité du bot

La commande `cli login` affiche le QR code, puis définit le nom de profil à `BOT_DISPLAY_NAME` via Baileys, ainsi que la photo de profil si `config/avatar.png` existe. Le README rappelle que le bot doit être admin du groupe si seuls les admins peuvent y poster.

## 11. Tests

Avec vitest, sans réseau ni WhatsApp réel :
- normalisation d'URL et fusion des signaux HN ;
- parseur des commandes (casse, arguments invalides, numéro hors bureau) ;
- upsert des réactions : ajout, changement d'emoji, retrait, doublons hors ligne ;
- scoring : poids, poids négatifs, poids par défaut, score relatif, lissage, gel à J+14 ;
- scheduler avec une horloge injectable : brouillon rattrapé après un week-end éteint, pas de double brouillon, rappel, expiration ;
- lint : chaque règle, vouvoiement compris ;
- `examples.ts` : sélection des paires, filtre des corrections trop proches ;
- validation zod des sorties LLM sur des fixtures JSON malformées.

Les appels Anthropic passent par une interface mockable.

## 12. CLI (`npm run cli -- <commande>`)

- `login` : affiche le QR code, puis règle le nom et la photo de profil.
- `list-groups` : affiche les groupes du compte avec leur JID.
- `collect` : lance une collecte et affiche les statistiques par source.
- `draft --console` : génère un brouillon complet et l'affiche dans le terminal, angles, passages relevés par la relecture et warnings du lint compris. N'envoie rien et n'écrit rien en base.
- `draft` : génère le brouillon de la semaine et l'envoie au bureau (en respectant `DRY_RUN`).
- `scores` : affiche le tableau des tags et le top des items.

## 13. Jalons, dans l'ordre

1. **Squelette** : config, migrations, logs, collecte complète et `cli collect`. Tout est testable sans WhatsApp.
2. **Éditorial** : les étapes 1 à 6 et `cli draft --console`. Montre 2 brouillons réels et attends un retour sur le ton avant de continuer.
3. **WhatsApp** : connexion, `login`, `list-groups`, DM au bureau et commandes, en `DRY_RUN=1`.
4. **Publication, réactions, scoring et exemples de style**, toujours en dry-run. Les réactions se testent dans un groupe de test créé pour l'occasion, jamais dans le vrai groupe.
5. **Scheduler**, rattrapage, service systemd et README complet (installation, liaison du numéro, poids des emojis, exemples de style, exploitation, avertissement CGU).

Arrête-toi et demande avant toute action qui enverrait un message dans le vrai groupe Tech News.

## 14. Hors périmètre V1

Tableau de bord web, suivi des clics, suggestions de news par les membres, plusieurs groupes, résumés vocaux.
