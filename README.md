# Sevel Tech News

Bot WhatsApp qui prépare chaque semaine une sélection de news tech pour le groupe "Tech News" de [Sevel Labs](https://github.com/sevel-labs), l'association tech de l'ENSAI. Il collecte les news, en sélectionne 3 à 6 avec un LLM, les rédige en français, les fait valider par le bureau en DM, puis les publie dans le groupe et apprend des réactions.

> ⚠️ **Avertissement : usage non officiel de WhatsApp.** Ce bot utilise [Baileys](https://github.com/WhiskeySockets/Baileys), qui pilote un compte WhatsApp normal comme appareil lié. C'est contraire aux conditions d'utilisation de WhatsApp, et le numéro utilisé peut être banni à tout moment. Utilisez un numéro dédié (SIM séparée), jamais votre numéro personnel. Le bot limite volontairement son volume : une publication par semaine plus quelques DM au bureau.

🚧 En cours de développement. Spécification : [docs/SPEC.md](docs/SPEC.md), avancement : [docs/PLAN.md](docs/PLAN.md).

## Démarrage rapide (développement)

```bash
npm install
cp .env.example .env   # puis remplir
npm test
npm run cli -- collect
```

Pendant la phase de test, tout est gratuit : le LLM par défaut est Gemini via l'offre gratuite de Google AI Studio (`LLM_PROVIDER=gemini`, clé sur https://aistudio.google.com/apikey). Claude (`LLM_PROVIDER=anthropic`) demande des crédits API prépayés, à prendre une fois le bot validé.

## Interface du bureau

Un compte par membre du bureau (le mot de passe est généré et affiché une seule fois) :

```bash
npm run cli -- ui-user add <nom>
```

Puis, au choix :

```bash
npm run ui          # sur cette machine : http://127.0.0.1:8787
npm run ui:public   # lien public https://….trycloudflare.com pour le reste du bureau
```

`ui:public` demande [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/). Sans configuration, le lien change à chaque lancement et ne marche que tant que la commande tourne (et que la machine est allumée). Pour une adresse fixe (par exemple `https://technews.sevel-labs.com`), créez un tunnel nommé dans Cloudflare et renseignez `CLOUDFLARE_TUNNEL_TOKEN` et `UI_PUBLIC_URL` dans `.env` : voir le guide d'administration. Toutes les pages demandent une connexion.

On y trouve :

- le tableau de bord (sources, collecte, pause, notifications) ;
- l'édition de la semaine : titres, textes, accroche, remplacer ou retirer un item, aperçu WhatsApp, avis du bureau par item, et validation (`VALIDATIONS_REQUIRED` membres, 1 par défaut ; toute correction remet les validations à zéro) ;
- Ton : les avis du bureau résumés en consignes que le bot suit pour choisir, rédiger et écrire l'accroche (modifiables à la main) ;
- Bilan : les chiffres du mois et un court texte récapitulatif à relire avant de le partager ;
- l'historique, les articles collectés et les liens déjà partagés dans le groupe.

L'interface n'envoie rien sur WhatsApp. Elle peut prévenir le bureau (brouillon prêt ou en échec, nouvel avis, édition validée) par [ntfy](https://ntfy.sh), par un webhook Discord ou Slack, ou sur le bureau de la machine : variables `NOTIFY_*` de `.env.example`. Les notifications ne contiennent qu'un titre court et le lien vers l'interface.

Guides PDF : [installation et administration](docs/guides/guide-administration.pdf) et [prise en main pour le bureau](docs/guides/guide-bureau.pdf).

Pour que le bot ne repropose pas un lien déjà posté à la main dans le groupe, importez l'historique : dans WhatsApp, groupe Tech News › Exporter la discussion › Sans médias, puis « Liens du groupe » dans l'interface (ou `npm run cli -- import-chat export.txt`). Seuls les liens et leurs dates sont conservés.

La documentation complète (liaison du numéro, service systemd, poids des emojis, exemples de style) arrive avec le jalon 5.
