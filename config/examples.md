# Exemples de style : Sevel Tech News

Ces exemples servent uniquement à fixer le ton. Ce sont de vrais sujets, mais anciens : ils ne doivent jamais être traités comme des news de la semaine. Le bureau peut les remplacer ou en ajouter au fil de l'eau.

Format lu par `src/editorial/examples.ts` : les exemples sont séparés par une ligne `---`. Chaque exemple commence par `section:` (news, repo ou paper), puis `titre:`, puis une ligne vide, le corps, une ligne vide, et une ligne `liens:` (libellé et URL séparés par ` | `, liens séparés par ` ; `).

---
section: news
titre: DeepSeek publie R1, un modèle de raisonnement sous licence MIT

Regardez surtout R1-Zero, la variante entraînée par apprentissage par renforcement pur, sans fine-tuning supervisé au départ. Les longues chaînes de raisonnement y apparaissent d'elles-mêmes, avec des retours en arrière que personne ne lui a montrés. L'algorithme, GRPO, se passe de modèle critique : il compare plusieurs réponses à la même question entre elles, ce qui réduit nettement le coût. Des versions distillées dans des Qwen et des Llama sont aussi publiées, à partir de 1,5B, assez petites pour tourner sur un laptop.

liens: Paper | https://arxiv.org/abs/2501.12948 ; Repo | https://github.com/deepseek-ai/DeepSeek-R1
---
section: news
titre: Une backdoor découverte dans xz, à cause de 500 ms de trop

Andres Freund, ingénieur chez Microsoft, trouvait que ses connexions SSH sur Debian unstable prenaient environ 500 ms de trop et consommaient trop de CPU. En creusant, il a trouvé du code malveillant dans liblzma, la bibliothèque de compression de xz, qui visait sshd. Le payload était caché dans des fichiers de test, et le script qui l'activait n'existait que dans les archives de release, pas dans le dépôt git. Le contributeur responsable avait passé deux ans à gagner la confiance du mainteneur. Je retiens surtout que tout a tenu à une mesure de latence faite par curiosité.

liens: Article | https://www.openwall.com/lists/oss-security/2024/03/29/4
---
section: news
titre: Une mise à jour CrowdStrike plante 8,5 millions de PC Windows

Le 19 juillet, un fichier de configuration envoyé au capteur Falcon a provoqué une lecture mémoire hors limites dans son driver noyau, donc un écran bleu au démarrage. Aéroports, hôpitaux et banques ont dû réparer les machines une par une, en mode sans échec. Le rapport post-incident vaut la lecture : le modèle de règles attendait 21 champs, le code du capteur n'en fournissait que 20, et aucun test ne couvrait ce cas. Pour ceux qui font du MLOps, la leçon s'applique telle quelle : un fichier de config se déploie progressivement, comme du code.

liens: Article | https://www.crowdstrike.com/blog/falcon-update-for-windows-hosts-technical-details/
---
section: news
titre: L'AI Act européen entre en vigueur

Le règlement s'applique depuis le 1er août 2024, par étapes : les interdictions au bout de 6 mois, les obligations des modèles à usage général au bout de 12, l'essentiel du reste à 24. Le seuil qui m'intéresse est technique : un modèle est présumé à risque systémique au-delà de 10^25 FLOP d'entraînement. Le critère a le mérite d'être vérifiable, mais il vieillit mal, puisque la distillation produit des modèles très capables avec beaucoup moins de calcul. Si vous fine-tunez un modèle open source pour une entreprise, regardez quelles obligations retombent sur vous.

liens: Article | https://commission.europa.eu/news/ai-act-enters-force-2024-08-01_en
---
section: news
titre: Raspberry Pi entre en bourse à Londres

Raspberry Pi Ltd, la filiale commerciale de la fondation, est cotée à la Bourse de Londres depuis juin 2024. L'annonce ne dit rien de l'effet sur les prix ni sur le programme éducatif, et c'est ce qu'il faudra surveiller sur les prochaines cartes.

liens: Article | https://www.raspberrypi.com/news/
---
section: repo
titre: uv, un gestionnaire de paquets Python écrit en Rust

uv remplace pip, pip-tools et virtualenv par un seul outil, et annonce des installations 10 à 100 fois plus rapides que pip. L'astuce tient surtout au cache global : les paquets déjà téléchargés sont liés dans chaque environnement au lieu d'être recopiés, si bien que créer un venv devient quasi instantané. Il gère aussi les versions de Python et les fichiers de lock. Si vous jonglez entre plusieurs projets de cours aux dépendances différentes, essayez-le sur le prochain.

liens: Repo | https://github.com/astral-sh/uv
---
section: paper
titre: BitNet b1.58 : des LLM dont les poids valent -1, 0 ou 1

L'idée est d'entraîner le modèle dès le départ avec des poids ternaires, au lieu de quantifier après coup un modèle en 16 bits. Avec trois valeurs possibles, les multiplications matricielles se réduisent à des additions et des soustractions, d'où des gains attendus en mémoire, en énergie et en latence. Les auteurs annoncent des performances comparables à un LLaMA de même taille à partir de 3B paramètres. Limite : les gains de vitesse supposent du matériel ou des kernels adaptés, et les résultats portent sur des modèles encore petits.

liens: Paper | https://arxiv.org/abs/2402.17764
