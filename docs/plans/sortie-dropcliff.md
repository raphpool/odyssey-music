# Sortir Track1 de l'infrastructure Dropcliff

Plan de la phase `plan` du process de livraison, écrit le 2026-11-30 sur le brief de Raphael : « posséder toute
la stack de A à Z (domaine, serveur, routage, secrets, données), sans dépendre du serveur ni du dépôt
dropcliffs d'un ami ». Les six décisions ont été tranchées par Raphael le 2026-11-30 (section suivante) ; le
plan est figé et ses tickets sont créés : projet Linear [P-TRA-19](https://linear.app/workspaceperso/project/sortir-track1-de-linfrastructure-dropcliff-67a1802e1efc), un jalon par partie. TRA-816 et TRA-817 existent
déjà : ils sont référencés, pas dupliqués.

**Révision du 2026-12-01.** Quatre faits vérifiés ce jour-là renversent une partie du plan : personne n'a accès
à l'ancien serveur (pas même la CI), son API publique rend les nœuds complets, les états serveur se reconstruisent
sans lui, et les runners Hetzner sont en ligne, pas éteints. La copie d'états serveur à serveur, le rapatriement
par SSH, la redirection 308 et la rotation de l'ancienne clé CI disparaissent ; le rapatriement passe par l'API
publique (D8, Partie 3) et le retrait des runners est avancé en Partie 1. Les fiches supprimées sont listées
dans le découpage.

## Problème

La prod d'Odyssey / Track1 tourne sur un droplet DigitalOcean (`root@46.101.167.241`, « dropcliffs ») partagé
avec les projets d'un ami, derrière un domaine (`dropcliffs.com`) et une configuration nginx que nous ne
possédons pas : la route `/api/odyssey/` vit dans `projects/dropcliffs/deploy/nginx.conf`, hors de notre dépôt,
et un déploiement de ce dépôt l'a déjà effacée le 2026-05-14. Notre `deploy/deploy-server.sh` ne peut que
vérifier qu'elle existe (`grep "location /api/odyssey" /etc/nginx/sites-enabled/dropcliffs`, l.207).

Trois états vivent sur cette machine : `/etc/odyssey-music.env` (clés Gemini, Tavily, Firecrawl, APNs ;
écrit une fois par `deploy/bootstrap-env.sh`), `/var/lib/track1-mobile` (registre des générations et abonnés
push) et les nœuds matérialisés à la demande dans `/opt/odyssey-music/cache` (environ 209 au 2026-11-23, objet
de TRA-816). **Personne n'a accès à cette machine** (fait du 2026-12-01) : le serveur est à l'ami, Raphael n'a
jamais eu de clé, et le secret GitHub `DEPLOY_SSH_KEY` n'existe plus (seul `CLAUDE_CODE_OAUTH_TOKEN` reste ;
dernier déploiement réussi le 2026-10-24 à 20:18Z, tous les suivants échouent à « Set up SSH » sur une clé
vide). Raphael ne demandera pas d'accès à l'ami. Aucun des trois états n'exige pourtant cet accès : les clés
d'API sont dans le `.env` local de Raphael, il crée une nouvelle clé APNs, `/var/lib/track1-mobile` n'a rien à
migrer (générations gardées 24 h, l'app native n'enregistre aucun jeton push), et les nœuds se lisent par l'API
publique (`GET /api/odyssey/node/<slug>`, D8).

L'adresse de la prod est écrite en dur à une douzaine d'endroits : cinq scripts (`deploy/deploy-server.sh`,
`deploy/bootstrap-env.sh`, `deploy/pull-cache.sh`, `deploy/sync-genre-cache.sh`, `scripts/deploy-web.sh`),
trois workflows (`deploy.yml`, `sync-genre-cache.yml`, `pull-cache.yml`), `src/config.ts` (user-agent
MusicBrainz), `scripts/verify-e2e.sh`, les docs, et les identifiants d'app `com.dropcliffs.track1*` dans
`ios/` et `src/env.ts`.

Deux faits supplémentaires, trouvés pendant la cartographie, pèsent sur le plan :

- **Aucun chemin de déploiement ne fonctionne aujourd'hui.** Les workflows `deploy`, `pull-cache`,
  `sync-genre-cache` et `top-up-genres` ciblaient `runs-on: [self-hosted, linux]`. *Correction du 2026-12-01* :
  les huit runners Hetzner `odyssey-linux-1..8` sont **en ligne** (seul le runner Mac est hors ligne), et
  `deploy.yml` tournait à chaque push sur `main` (runner-7, runner-8) ; ce qui échoue depuis le 2026-10-24,
  c'est l'étape « Set up SSH », sur une clé vide. Les commentaires des workflows qui disent ces runners « off
  since 2026-10-24 » sont faux. Sans clé nulle part, personne ne peut déployer ni rapatrier le cache par SSH :
  c'est ce qui bloque TRA-816. Raphael a tranché : plus jamais de runner auto-hébergé, le dépôt est public
  (D-R5) ; TRA-870 (#769) a passé les quatre workflows sur `ubuntu-latest` et gelé `deploy.yml` derrière
  `vars.DEPLOY_ENABLED`. Des runners en ligne, enregistrés sur un dépôt public, restent une surface d'attaque
  (une PR de fork peut réécrire `runs-on` dans sa propre copie du workflow) : leur retrait est avancé en
  Partie 1 (1.10, 1.11).
- **Le serveur dépend d'un pont yt-dlp qui n'est pas dans notre dépôt.** `src/stream.ts:37` appelle
  `http://127.0.0.1:18889/download/:videoId` (`YTDLP_BRIDGE_URL`, `src/config.ts:34`) ; l'ADR
  `docs/adr/2026-05-19-stream-bridge.md` parle d'un pont « deployment-specific ». `deploy-server.sh` installe
  les binaires yt-dlp et ffmpeg (l.120-130) mais rien ne lance ce pont. Seule la page web s'en sert
  (`web/index.html:2766-2770`) ; l'app iOS, non. Raphael a tranché : l'écoute audio web est retirée (D-R6).

## Décisions prises par Raphael (2026-11-30)

- **D-R1 — Domaine : `ciree.studio`, déjà possédé, DNS et registrar chez GoDaddy.** Hôte unique
  `track1.ciree.studio` ; mêmes chemins `/api/odyssey/` et `/labs/odyssey/` (D2). Écarté : un domaine dédié
  (8 à 15 €/an, un registrar de plus pour rien).
- **D-R2 — Hébergeur : Hetzner Cloud, dans un projet séparé de celui des runners.** Type partagé x86
  ~2 vCPU / 4 Go / 40 Go (CX22 ou son successeur), Ubuntu 24.04 LTS, sauvegardes automatiques (+20 %),
  ≈ 5,5 €/mois. Écarté : DigitalOcean au nom de Raphael (≈ 6 $/mois, un compte de plus), Scaleway.
- **D-R3 — Identifiants de bundle renommés maintenant : `studio.ciree.track1`,
  `studio.ciree.track1.development`, `studio.ciree.track1.preview`.** Partie 6. Écarté : garder
  `com.dropcliffs.*` (gratuit aujourd'hui, mais l'identifiant d'une app publiée ne change jamais).
- **D-R4 — Le compte DigitalOcean est à l'ami, et personne n'a accès au serveur (révisé le 2026-12-01).**
  Ni Raphael (jamais eu de clé) ni la CI (`DEPLOY_SSH_KEY` supprimé) ; Raphael ne demandera pas d'accès. Rien
  ne sort de l'ancien serveur autrement que par son API publique en lecture (D8). Les anciennes tâches 3.2 à
  3.5 (`migrate-state`), 4.4 (input `legacy` de `pull-cache.yml`), 5.3 (rapatriement SSH) et 5.6 (rotation
  de l'ancienne clé) sont supprimées. Écarté : demander un accès à l'ami (dépendance que Raphael refuse).
- **D-R5 — Plus jamais de runner auto-hébergé : le dépôt est public, tous les workflows tournent sur les
  runners hébergés GitHub.** Les quatre workflows Node encore en `[self-hosted, linux]` (`deploy.yml`,
  `pull-cache.yml`, `sync-genre-cache.yml`, `top-up-genres.yml`) passent sur `ubuntu-latest` (TRA-870, #769).
  Les workflows iOS (`ios-ci.yml`, `ios-testflight.yml`) sont **déjà** sur l'image
  hébergée `macos-26` (TRA-705, TRA-787), avec Xcode épinglé `26.4.1 (17E202)` : rien à changer, seulement un
  risque à suivre (R7). `deploy/ci-runner/` et la machine des runners Hetzner sont retirés (1.10, 1.11) dès que
  TRA-870 est mergé : les runners sont en ligne (fait du 2026-12-01). Écarté : garder les runners Hetzner
  (coût fixe, maintenance, machine à nous exposée par un dépôt public).
- **D-R6 — L'écoute audio de la page web est abandonnée.** Pas de pont yt-dlp à nous : le lecteur web,
  `/stream/`, `/resolve/`, le résolveur YouTube, `YTDLP_BRIDGE_URL`, l'installation yt-dlp/ffmpeg et le
  `stream-cache` sont retirés proprement (1.6, 1.7, 1.8), l'ADR du pont est clos par un ADR de retrait.
  Écarté : reproduire un pont minimal (≈ 4 pts, YouTube refuse souvent les IP de centres de données).

## Non-buts

- Redessiner les URL (`/api/odyssey/`, `/labs/odyssey/`), le port `18792`, l'utilisateur `root`, les chemins
  `/opt/odyssey-music`, `/var/lib/track1-mobile`, `/etc/odyssey-music.env`, le défaut `API_BASE` de
  `web/index.html:505`. La migration est un changement d'hôte, rien d'autre (D2).
- Durcir le serveur (utilisateur de service non root, fail2ban, WAF, supervision externe) : projet séparé.
- Toucher au client Expo gelé `mobile/` (`mobile/.env.example`, `mobile/test/config.test.ts` gardent
  `dropcliffs.com`), aux preuves historiques (`scripts/migrations/*.identities.json`, `scripts/proofs/`,
  `.reviews/`), ni aux anciens plans de `docs/plans/`.
- Changer la version de Node, d'Ubuntu, de nginx ou d'Xcode ; ajouter un CDN.
- Reconstruire un pont yt-dlp ou une autre source audio pour la page web (D-R6).
- Publier sur l'App Store, changer le compte Apple Developer (déjà à Raphael).
- Modifier quoi que ce soit dans le dépôt dropcliffs. Toute demande à l'ami est une action de Raphael, écrite
  comme telle (5.1).
- Traduire ou enrichir les nœuds rapatriés (TRA-817, plan contenu-fr).

## Cartographie (acquis vérifiés le 2026-11-30 sur `origin/main` d64d2986)

- Les cinq scripts déclarent chacun `SERVER="${SERVER:-root@46.101.167.241}"` (`deploy-server.sh:13`,
  `bootstrap-env.sh:17`, `pull-cache.sh:30`, `sync-genre-cache.sh:77`, `scripts/deploy-web.sh:22`) ; aucun ne
  charge de clé, tous passent par l'`ssh-agent` de l'appelant ; les tests les exécutent avec de faux `ssh`,
  `rsync`, `curl` en tête du `PATH` et posent `SERVER`/`SERVER_*` eux-mêmes.
- Les trois workflows SSH partagent mot pour mot une étape « ssh-agent + known_hosts » (`DEPLOY_SSH_KEY`,
  `ssh-keyscan -H 46.101.167.241`), groupe `concurrency: deploy-prod` ; `test/sync-genre-cache-workflow.test.ts`
  et `test/pull-cache-workflow.test.ts` les lisent comme du texte (aucun parseur YAML dans `package.json`) et
  interdisent toute valeur `SERVER*` dérivée d'un input.
- Runners : `self-hosted` n'apparaît que dans `deploy.yml:28`, `pull-cache.yml:36`, `sync-genre-cache.yml:31`,
  `top-up-genres.yml:60` ; `ios-ci.yml:63` et `ios-testflight.yml:28` sont sur `macos-26` ;
  `test/native-ci-triggers.test.ts` l.116-126 range chaque workflow dans une table `HOSTED` / `SELF_HOSTED` /
  `MACOS` et l.150 exige le `[self-hosted, linux]` des quatre ; `enable-workflows.yml:32` réactive six
  workflows de PR et le test l.218 épingle cette liste. Xcode est épinglé par `ios/.xcode-version`
  (`Xcode 26.4.1 (17E202)`), runtime iOS 26.4 et `iPhone 17 Pro` exigés par `ios/scripts/check.sh` l.33, 70,
  717-723. `deploy/ci-runner/` (cloud-init et `setup-runners.sh` des runners Hetzner) n'est référencé nulle part.
- `deploy-server.sh` écrit l'unité `odyssey-server.service` dans un heredoc quoté `<<'UNIT'` (l.141-171 :
  `WorkingDirectory=/opt/odyssey-music`, `EnvironmentFile=/etc/odyssey-music.env`,
  `Environment=MOBILE_STATE_DIR=/var/lib/track1-mobile`, `ExecStart=…/node_modules/.bin/tsx src/server.ts`,
  `User=root`), extrait et exécuté par `test/scoped-slugs-deploy-flag.test.ts`.
- Le code ne connaît pas `/api/odyssey` : nginx retire le préfixe ; les routes mobiles sont sous `/mobile/v1`
  (`src/mobile/router.ts:47`), `/health` et `/version` à la racine (`src/server.ts:278, 287`). `PORT` vaut 18791
  par défaut (`src/config.ts:24`) et 18792 en prod par `/etc/odyssey-music.env` (`bootstrap-env.sh:47`).
- Audio web : `src/stream.ts` (importé seulement par `src/server.ts:68`), `src/youtube.ts` (importé par
  `server.ts:73-78` et `test/youtube.test.ts`), routes `/resolve/` l.399-410 et `/stream/` l.411-416,
  `handleResolve` l.505-546, `streamConfig` (`src/config.ts:31-35`) ; lecteur `web/index.html` l.89-103,
  1939-1969, 2084-2174, 2706-2809, `web/styles.css` l.599-610, 637-686, 930-939, `web/design.html` l.102, 479,
  668-722 ; tests : `test/youtube.test.ts`, `test/mobile/compatibility.test.ts` (l.153-158, 237-264), lignes
  `STREAM_CACHE_DIR` inertes dans quatre tests serveur et `test/ios-check.test.ts:1814` ; aucun test ne charge
  le lecteur. `test/streaming-links.test.ts` et `test/ios-preview-streaming.test.ts` portent sur les extraits
  Apple, pas sur `/stream/`.
- `bootstrap-env.sh` écrase le fichier env avec trois clés et trois constantes (l.41-47) : rejoué, il perdrait
  les variables APNs et `MOBILE_*` documentées dans `docs/track1-builds.md:215-250`. Il passe les secrets sur la
  ligne de commande distante (l.34).
- L'URL de l'API entre dans l'app iOS par la variable d'Environment GitHub `TRACK1_API_BASE_URL`
  (`ios-testflight.yml:100`), passée en réglage de build à `xcodebuild archive` (`ios/scripts/testflight.sh:63`),
  validée par `ios/scripts/release-common.sh:21-38` (https, pas de `.example`, finit par `/mobile/v1`) et lue
  depuis `Info.plist` (`Track1APIBaseURL`, `AppConfiguration.swift:18`). Rien à changer dans le code iOS pour
  changer d'URL.
- Identifiants de bundle : `ios/Configurations/{Development,Preview,Production}.xcconfig:3`,
  `ios/Track1.xcodeproj/project.pbxproj:380-385` (cibles de test), `ios/scripts/testflight.sh:17`,
  `ios/scripts/archive.sh:16`, `ios/scripts/check.sh:635`, `src/env.ts:44` (égalité stricte des topics APNs).
  L'app native n'enregistre aucun jeton push (aucun `registerForRemoteNotifications` dans `ios/`).
- Format des plans et des tickets : `docs/plans/track1-contenu-fr.md` (branche `claude/plan-contenu-fr`),
  `.claude/skills/delivery-process/references/ticket-template.md` et `tiers.md`. `deploy/`, `.github/` et
  `scripts/deploy-*` sont des `sensitivePath` : tier/3 automatique, PR ≤ 200 lignes.

Acquis ajoutés le 2026-12-01 (sur `origin/main` 59498967) :

- `GET https://dropcliffs.com/api/odyssey/node/<slug encodé>` rend `{ source, node }` (testé sur
  `track:idioteque--radiohead` : HTTP 200, mêmes champs qu'un nœud du dépôt, sauf `_metrics`, facultatif — 1 293
  des 1 600 nœuds du dépôt n'en ont pas — et `l10n`, retiré par `withoutL10n`). La route ne lit que le cache :
  404 `not cached` sinon, jamais de matérialisation (`src/server.ts` l.307-325) ; elle appelle
  `imageService.warm` (effet de bord côté ami : mise en file des pochettes manquantes, comme pour tout visiteur).
- `GET https://dropcliffs.com/api/odyssey/data.json` rend la projection `GraphProjection` (`src/graph.ts`
  l.63-80) : `nodes[].id` est le slug de chaque nœud en cache, et les genres orphelins écartés de `nodes` sont
  listés dans `quarantine[].id` (l.129-142). C'est par elle que les 209 nœuds absents du dépôt ont été comptés le
  2026-11-23.
- `scripts/ci/pull-cache-validate.ts` (TRA-493) classe un dossier `nodes/<type>/<body>.json` contre
  `cache/nodes/` (`new`, `changed`, `same`, `superseded`, `tombstoned`), valide chaque `new` comme donnée non
  fiable (taille ≤ `MAX_NODE_BYTES`, JSON, `nodePayloadSchema`, chemin ↔ slug, aucun champ que le schéma
  retirerait, URL nues), puis `auditNodes` ; il n'écrit que `new.txt`, `changed.txt`, `superseded.txt`,
  `tombstoned.txt` sous `--out-dir`, et exporte `main(argv)`. `deploy/pull-cache.sh` l.71-87 copie ensuite les
  seuls `new`, sans jamais écraser.
- Le format disque d'un nœud est `JSON.stringify(node, null, 2)` suivi d'un saut de ligne (`jsonText`,
  `src/cache.ts:829`, non exporté).
- `deploy/target.env` est sur `main` depuis a702ed88 (TRA-868) ; `git show a702ed88:deploy/target.env` rendra
  toujours l'ancienne cible, même après la bascule (4.1).
- `deploy.yml` est gelé par `if: vars.DEPLOY_ENABLED == 'true'` (l.34, #769) ; ses commentaires l.28-30 et
  l.35-36, comme ceux de `pull-cache.yml:36`, `sync-genre-cache.yml:31`, `top-up-genres.yml:60`, disent les
  runners « off since 2026-10-24 » et attribuent l'échec du 2026-11-30 à l'absence de runner : faux (F4 du
  2026-12-01, voir Problème).

## Décisions d'archi

### D1 — Une seule adresse : `deploy/target.env`, committé

Un fichier `deploy/target.env` de trois lignes `KEY=value` (`ODYSSEY_SSH_TARGET`, `ODYSSEY_PUBLIC_ORIGIN`,
`ODYSSEY_WEB_ROOT`) est la seule place qui nomme la prod. Les scripts le chargent par `deploy/target.sh`, les
workflows le lisent dans une étape commune, les tests y lisent les valeurs attendues. Toute autre cible passe
par `ODYSSEY_TARGET_FILE=<autre fichier>` (le nouveau serveur avant la bascule : `deploy/target.next.env`,
committé, donc tracé). Révision du 2026-12-01 : plus de `deploy/target.legacy.env`. Après la bascule, l'ancienne
cible ne sert plus qu'au dernier passage public (5.1), qui la lit dans l'historique
(`git show a702ed88:deploy/target.env` vers un fichier temporaire) : tracée sans rester dans l'arbre. Les
variables `SERVER` et `SERVER_*` que les tests posent gardent la priorité. Changer de serveur = une PR de trois
lignes (4.1).
*Rejeté* : des variables GitHub (`vars.*`) — non versionnées, illisibles par les tests et par un poste local ;
une variable d'environnement par poste — pas de source unique, chaque agent devinerait.

### D2 — Même topologie d'URL et de chemins sur `track1.ciree.studio`

Le nouvel hôte sert `/api/odyssey/*` (nginx retire le préfixe, comme aujourd'hui) et `/labs/odyssey/` ; le
service garde `/opt/odyssey-music`, `/etc/odyssey-music.env`, `/var/lib/track1-mobile`, `root`, `18792`. La
migration devient un pur changement d'hôte : les scripts, tests, docs, `web/index.html` et les anciens builds
ne changent que par la valeur de `deploy/target.env`. (Une redirection par préfixe de `dropcliffs.com` resterait
possible ; elle n'est plus demandée depuis le 2026-12-01 : l'app n'est que sur TestFlight, les testeurs
installent la nouvelle build.)
*Rejeté* : redessiner les URL maintenant — double le diff (chemins + hôte), interdit la redirection par préfixe,
et n'apporte rien au but du projet. Un projet « URL propres » reste possible ensuite, sur un serveur à nous.

### D3 — Provisionnement en deux couches, certificats par `certonly --webroot`

Couche OS : `deploy/server/cloud-init.yaml` (paquets, Node, ufw 22/80/443, swap, `ssh_pwauth: false`), collé à
la création du serveur, sur le modèle de `deploy/ci-runner/cloud-init.yaml` (lui-même retiré en 1.10, après 2.1).
Couche service : `deploy/provision-server.sh`, idempotent, exécuté depuis un poste qui a la clé : dossiers
d'état, clés autorisées, nginx rendu depuis `deploy/nginx/*.conf.tmpl` par `envsubst` sur trois variables,
certificat Let's Encrypt par `certbot certonly --webroot` puis rendu du site final. `deploy-server.sh` garde son
rôle (unité systemd, `npm install`, health) et ne touche jamais à nginx ni aux certificats.
*Rejeté* : Ansible/Terraform — nouvel outil pour une machine ; `certbot --nginx` — réécrit notre fichier de
site, incompatible avec un template rejoué ; Caddy — remplacerait nginx que l'équipe connaît et dont les tests
décrivent la sémantique ; tout dans `deploy-server.sh` — chaque déploiement CI toucherait nginx et les
certificats.

### D4 — Clés : liste committée, nouvelle clé CI générée par Raphael à la création du serveur (révisé le 2026-12-01)

`deploy/server/authorized_keys` (clés publiques, donc committables) est appliqué à `/root/.ssh/authorized_keys`
par `provision-server.sh`, avec un garde : le script refuse d'écrire si aucune clé du fichier n'est chargée dans
l'agent local (anti-verrouillage). Le fichier porte deux clés, posées en 2.6 dans la même PR : celle de Raphael
(aussi fournie par la console Hetzner à la création) et une **nouvelle** clé CI, paire ed25519 générée par
Raphael, dont la moitié privée devient le secret `DEPLOY_SSH_KEY`, recréé. L'ancienne clé CI n'existe plus
(secret supprimé) : rien n'est réutilisé, rien n'est à faire tourner à la coupure.
*Rejeté* : réutiliser l'ancienne clé CI — elle n'existe plus ; une action séparée pour la clé CI après la
provision — une PR et une provision de plus pour le même fichier ; l'édition manuelle d'`authorized_keys` —
aucune trace, verrouillage possible.

### D5 — Les états se reconstruisent sur le nouveau serveur ; rien ne se copie de l'ancien (révisé le 2026-12-01)

`/etc/odyssey-music.env` est écrit par `deploy/bootstrap-env.sh` (rendu sûr et complet en 2.4) depuis le `.env`
local de Raphael, qui porte les clés Gemini, Tavily, Firecrawl et les variables de la liste blanche. La clé APNs
est **nouvelle** : Raphael la crée dans son compte Apple Developer, copie le `.p8` par `scp` au chemin nommé par
`APNS_PRIVATE_KEY_PATH` (runbook 2.5) ; cohérent avec la Partie 6, qui change de toute façon les topics.
`/var/lib/track1-mobile` démarre vide (0700, créé par `provision-server.sh`) : les générations ne vivent que
24 h et l'app native n'enregistre aucun jeton push. Les caches d'images et de liens sont dérivés et se
régénèrent.
*Rejeté* : copier les états serveur à serveur (`migrate-state.sh`, premier jet de ce plan) — exige un accès à
l'ancien serveur que personne n'a (D-R4) ; demander la copie à l'ami — secrets manipulés à la main, et
dépendance refusée par Raphael.

### D6 — Les nœuds ne transitent que par le dépôt

Les nœuds de l'ancienne prod arrivent par l'API publique (D8) : `scripts/pull-public-nodes.ts` (3.1) → PR de
TRA-816 (3.2) → `cache/` committé → premier déploiement (`deploy-server.sh` l.81-82 copie `cache/` sur un
serveur vide) ; le dernier passage (5.1) part vers le nouveau serveur par `sync-genre-cache --apply`. Sur le
nouveau serveur, les JIT reviennent par le canal existant `pull-cache` (SSH, nouvelle clé CI).
*Rejeté* : copier le cache ancien → nouveau sans passer par le dépôt — impossible sans accès (D-R4), et
contournerait `scripts/ci/pull-cache-validate.ts` et le canal d'union.

### D7 — Runners hébergés GitHub uniquement ; `deploy.yml` dégelé seulement après la bascule

Les quatre workflows Node sont passés sur `ubuntu-latest` en une seule PR (1.3, #769) avec les tables de
`test/native-ci-triggers.test.ts`, et `enable-workflows.yml` réactive `pull-cache`, `sync-genre-cache`,
`top-up-genres`. `deploy.yml` n'avait jamais été désactivé (il tournait à chaque push sur runner-7 et runner-8 et
échouait à « Set up SSH ») : #769 le gèle par `if: vars.DEPLOY_ENABLED == 'true'`, et il le reste jusqu'à 4.4.
Dégelé avant, il viserait l'ancien serveur, sans clé ni accès (R10). Les runners Hetzner, en ligne, sont retirés
dès que plus rien ne les cible (1.10, 1.11). Les workflows iOS ne bougent pas : ils sont déjà sur `macos-26`.
*Rejeté* : dégeler `deploy.yml` tout de suite — il échouerait à chaque push ; garder `sync-genre-cache` en
auto-hébergé pour le débit MusicBrainz — contredit D-R5, le risque est suivi (R8) ; attendre la fin du projet
pour retirer les runners — machine en ligne exposée à un dépôt public pendant des semaines.

### D8 — Rien ne sort de l'ancien serveur autrement que par son API publique en lecture (2026-12-01)

Aucune lecture SSH de l'ancien serveur, ni par le Mac ni par la CI. Les nœuds se lisent par
`GET <origine>/api/odyssey/data.json` (liste des slugs : `nodes[].id` et `quarantine[].id`) puis
`GET <origine>/api/odyssey/node/<slug encodé>` ; tout le reste (env, APNs, état mobile, caches dérivés) se
reconstruit (D5). L'origine vient d'un fichier cible validé (`ODYSSEY_PUBLIC_ORIGIN`, D1) ; toute réponse est une
donnée non fiable (`CLAUDE.md`) : hôte vérifié, redirections refusées, taille bornée, schéma validé.
Pertes acceptées : `_metrics` (facultatif) et `l10n` (retraduit par TRA-817) ne sont pas rendus par l'API.
*Rejeté* : demander un accès SSH à l'ami — dépendance que Raphael refuse ; demander à l'ami une archive du
cache — même dépendance, et des fichiers hors de tout contrôle de provenance.

### D9 — Le rapatriement public réutilise la validation de `pull-cache` (2026-12-01)

`scripts/pull-public-nodes.ts` ne fait que la partie réseau : il télécharge les nœuds absents du dépôt dans un
dossier temporaire au format `nodes/<type>/<body>.json`, puis appelle `main` de
`scripts/ci/pull-cache-validate.ts` sur ce dossier, exactement comme `deploy/pull-cache.sh` après son `rsync`,
et ne copie avec `--apply` que les slugs de `new.txt`, sans jamais écraser un fichier. Classification,
validation Zod, audit, redirections et tombstones restent ceux d'aujourd'hui.
*Rejeté* : un mode `--from-public` dans `deploy/pull-cache.sh` — bash tier/3, `fetch` non mockable dans un
sous-processus, et un second mode réseau dans un script dont l'en-tête promet un seul `rsync` ; écrire par le
chemin de matérialisation de `src/cache.ts` — il porte la logique des écritures JIT (arêtes inverses,
`pending-reverses.json`) et ne connaît ni l'audit ni les tombstones ;
une validation propre au script — deux validateurs qui divergeraient.

## Découpage

`[P]` = parallélisable dans sa vague ; 1 pt ≈ 1,5 h ; chaque tâche < 300 lignes de diff écrit (200 pour un
tier/3), tests compris, les suppressions non comptées. `deploy/`, `.github/` et `scripts/deploy-*` s'escaladent
en tier/3 automatiquement (`scripts/ci/review-gate-policy.ts`). « Action de Raphael » = pas de PR de code, ou
une PR de quelques lignes qu'il ouvre lui-même ; ces tâches sont des tickets Linear assignés à Raphael.

### Partie 1 — Une seule adresse et retrait du mort (refactor, prod inchangée)

Livrable seul : la prod est la même, `deploy/target.env` est la seule place qui la nomme, tous les workflows
tournent sur des runners hébergés, plus aucun runner auto-hébergé n'est enregistré ni allumé, le code serveur ne
connaît plus les identifiants de bundle, et l'audio web (déjà hors service, le pont ne tournant nulle part de
connu) a disparu du code.

Sessions parallèles : **1.1, 1.3, 1.4, 1.5, 1.6, 1.7 n'ont aucun fichier en commun** et partent ensemble.
1.2 attend 1.1 et 1.3 (mêmes workflows et mêmes tests) ; 1.8 attend 1.1 (mêmes scripts `deploy/`). Ajout du
2026-12-01 : le retrait des runners (1.9, 1.10, 1.11) est avancé ici depuis la Partie 5, parce qu'ils sont en
ligne sur un dépôt public ; il ne dépend que de 1.3 (mergé par #769) et, pour 1.10, de 2.1.

- [ ] TRA-868 1.1 [P] Déclarer la cible de déploiement dans `deploy/target.env` et la faire lire par les six scripts — tier/3, 3 pts
- [ ] TRA-869 1.2 Lire `deploy/target.env` dans les trois workflows SSH — tier/3, 2 pts (après 1.1 et 1.3)
- [ ] TRA-870 1.3 [P] Passer les quatre workflows Node sur `ubuntu-latest` et réactiver `pull-cache`, `sync-genre-cache`, `top-up-genres` — tier/3, 2 pts (ne débloque plus TRA-816 : voir 3.2)
- [ ] TRA-871 1.4 [P] Retirer les identifiants de bundle en dur de `src/env.ts` — tier/2, 1 pt
- [ ] TRA-872 1.5 [P] Docs : désigner `deploy/target.env` comme seule adresse de la prod — tier/1, 1 pt
- [ ] TRA-873 1.6 [P] Retirer le lecteur audio de la page web (`web/index.html`, `web/styles.css`, `web/design.html`) — tier/2, 2 pts
- [ ] TRA-874 1.7 [P] Retirer `/stream/`, `/resolve/` et le résolveur YouTube du serveur — tier/2, 3 pts
- [ ] TRA-875 1.8 Retirer yt-dlp, ffmpeg et `stream-cache` des scripts de déploiement, clore l'ADR du pont — tier/3, 1 pt (après 1.1)
- [ ] TRA-905 1.9 Retirer les derniers commentaires `self-hosted` des workflows (`ai-review.yml`, `review-gate.yml`, `mobile-ci.yml`) **et** corriger les commentaires faux introduits par #769 : `deploy.yml` l.28-30 (l'échec du 2026-11-30 tient à la clé vide, pas à l'absence de runner) et l.35-36 (runners en ligne, pas « off since 2026-10-24 »), même phrase dans `pull-cache.yml:36`, `sync-genre-cache.yml:31`, `top-up-genres.yml:60` — tier/3, 1 pt (après 1.3 ; mêmes fichiers que 1.2 à d'autres lignes : merger l'un après l'autre). Pas de fiche : ticket créé par une session, cette ligne complète sa portée.
- [ ] TRA-898 1.10 [P] Retirer `deploy/ci-runner/` — tier/3, 1 pt (après 1.3 et 2.1)
- [ ] TRA-899 1.11 Action de Raphael : supprimer la machine des runners Hetzner et désinscrire les runners dans GitHub — 1 h (après 1.3 ; urgent : machine en ligne)

### Partie 2 — Un serveur reproductible (code sans effet sur la prod, puis création)

Livrable seul : un serveur vierge devient un serveur Odyssey complet (TLS, nginx, dossiers) avec trois scripts
du dépôt ; la prod courante n'est pas touchée tant que `deploy/target.env` ne change pas.

- [ ] TRA-876 2.1 [P] Écrire `deploy/server/cloud-init.yaml` — tier/3, 2 pts
- [ ] TRA-877 2.2 [P] Écrire les templates nginx `deploy/nginx/odyssey-bootstrap.conf.tmpl` et `odyssey.conf.tmpl` — tier/3, 1 pt
- [ ] TRA-878 2.3 Écrire `deploy/provision-server.sh` et `deploy/server/authorized_keys` — tier/3, 3 pts (après 1.1, 2.2)
- [ ] TRA-879 2.4 Rendre `deploy/bootstrap-env.sh` non destructif et complet — tier/3, 2 pts (après 1.1, 1.8)
- [ ] TRA-880 2.5 Écrire le runbook `docs/server.md` — tier/1, 2 pts (après 2.3, 2.4, 3.1)
- [ ] TRA-881 2.6 Action de Raphael : DNS `track1.ciree.studio` chez GoDaddy, serveur Hetzner, nouvelle clé CI, provision — 2 h 30 (après 2.1, 2.3)

### Partie 3 — Rapatrier sans accès à l'ancien serveur, puis mettre le nouveau en service

Réécrite le 2026-12-01 (D8, D9). Livrable seul, en deux temps : après 3.2, le dépôt contient tous les nœuds de
l'ancienne prod, lus par son API publique, sans aucun accès SSH et sans le nouveau serveur ; après 3.3, le
nouveau serveur sert l'API et la page sur `track1.ciree.studio` avec ces nœuds, des secrets reconstruits et un
état mobile vide. L'ancien continue de servir les builds existants, sans nous.

- [ ] TRA-? 3.1 [P] Écrire `scripts/pull-public-nodes.ts` : rapatrier les nœuds de prod par l'API publique — tier/2, 3 pts (aucune dépendance : `deploy/target.env` est sur `main`)
- [ ] TRA-816 3.2 (existant, In Progress, réécrit en tâche données) Ramener dans le dépôt les nœuds créés en prod, par l'API publique — tier/2, 1 pt (après 3.1) ; TRA-817 en dépend et reste hors de ce plan
- [ ] TRA-886 3.3 Action de Raphael : amorcer les secrets et premier déploiement sur le nouveau serveur — 2 h (après 2.4, 2.6, 3.2, 1.7, 1.8)

Supprimées le 2026-12-01, sans objet faute d'accès à l'ancien serveur (D-R4, D5) : TRA-882 (ex-3.2,
`migrate-state.sh` inventaire), TRA-883 (ex-3.3, `--apply`), TRA-884 (ex-3.4, `migrate-state.yml`) ; TRA-885
(ex-3.5) est absorbée par 2.6, qui pose la nouvelle clé CI dans la même PR et la même provision (D4).

### Partie 4 — Bascule du dépôt et de l'app

Livrable seul : le dépôt et la build TestFlight courante parlent au nouveau serveur ; l'ancien reste debout
pour les anciens builds.

- [ ] TRA-887 4.1 Basculer `deploy/target.env` sur le nouveau serveur — tier/3, 1 pt (après 3.3)
- [ ] TRA-888 4.2 [P] Pointer le user-agent MusicBrainz sur `track1.ciree.studio` — tier/2, 1 pt (après 2.6)
- [ ] TRA-889 4.3 Action de Raphael : `TRACK1_API_BASE_URL` sur le nouveau domaine, build TestFlight, vérification sur iPhone — 1 h (après 4.1)
- [ ] TRA-891 4.4 Dégeler `deploy.yml` — tier/3, 1 pt (après 4.1, un jour où Raphael regarde le run)

Supprimée le 2026-12-01 : TRA-890 (ex-4.4, input `legacy` de `pull-cache.yml`) — plus de lecture SSH de
l'ancien serveur ; le dernier passage (5.1) lit l'API publique.

### Partie 5 — Dernier passage public et fin chez l'ami

Réécrite le 2026-12-01. Livrable seul : les nœuds matérialisés sur l'ancien serveur jusqu'au dernier passage sont
dans le dépôt et sur le nouveau serveur, le dépôt ne nomme plus l'ancien serveur, l'ADR consigne la sortie. Plus
de redirection 308 ni de fenêtre de recouvrement : l'app n'est que sur TestFlight et les testeurs installent la
nouvelle build (4.3, 6.3) ; l'ami coupe et nettoie à son rythme, et rien de notre côté n'en dépend.

- [ ] TRA-? 5.1 Dernier passage du rapatriement public, puis union vers le nouveau serveur — tier/2, 1 pt (après 3.2, 4.1, 4.3)
- [ ] TRA-892 5.2 Action facultative de Raphael : prévenir l'ami que Track1 quitte son serveur — 30 min (après 5.1)
- [ ] TRA-895 5.3 Action facultative de Raphael : laisser l'ami couper et nettoyer à son rythme — 15 min (après 5.2 ; ne bloque rien)
- [ ] TRA-896 5.4 Écrire l'ADR de sortie et verrouiller l'absence de l'ancien serveur dans le dépôt — tier/3, 1 pt (après 5.1)

Supprimées le 2026-12-01 : TRA-893 (ex-5.2, fenêtre de recouvrement — sans redirection à préparer ni état à
synchroniser, elle ne protège plus rien de nôtre ; la durée de vie des anciens builds dépend de l'ami, pas de
nous), TRA-894 (ex-5.3, dernier rapatriement SSH — remplacé par 5.1), TRA-897 (ex-5.6, rotation de la clé CI —
l'ancienne clé n'existe plus, la nouvelle naît en 2.6). TRA-898 et TRA-899 (ex-5.7, 5.8) passent en Partie 1
(1.10, 1.11).

### Partie 6 — Identité de l'app

Livrable seul, indépendant du serveur ; à faire avant d'inviter des testeurs externes.

- [ ] TRA-900 6.1 Action de Raphael : App IDs `studio.ciree.track1*`, app App Store Connect, profil et secrets — 2 h
- [ ] TRA-901 6.2 Renommer les identifiants de bundle dans `ios/`, les scripts, les tests et les docs — tier/2, 2 pts (après 6.1)
- [ ] TRA-902 6.3 Action de Raphael : topics APNs sur le nouveau serveur, nouvelle build TestFlight, testeurs réinvités — 1 h (après 1.4, 6.2, 4.1)

### Ordre d'attaque

État au 2026-12-01 : 1.1, 1.5, 1.6 Done ; 1.3 (#769), 1.4, 1.7 en PR ; 1.8, 2.1, 2.2 en cours.

1. Vague A, tout de suite : 1.2 (après 1.1, 1.3), 1.9 (après 1.3, puis 1.2 ou avant, jamais en même temps),
   3.1, 2.3 (après 2.2), 2.4 (après 1.8). Raphael : 1.11 (urgent), début de 2.6 (DNS, serveur Hetzner avec le
   cloud-init de 2.1 dès qu'il est mergé), 6.1.
2. Vague B : 1.10 (après 2.1), 3.2 (après 3.1), 2.5 (après 2.3, 2.4, 3.1), 6.2 (après 6.1). Raphael : fin de 2.6
   (clés, provision).
3. Vague C, Raphael : 3.3 (après 2.4, 2.6, 3.2, 1.7, 1.8).
4. Vague D : 4.1, 4.2 (après 3.3). Raphael : 4.3, 6.3. Puis 4.4 seul.
5. Vague E : 5.1 (après 4.3), puis 5.4 ; Raphael, s'il le veut : 5.2, puis 5.3 au rythme de l'ami.

Total : 21 tâches de code (36 pts), 2 tâches données (3.2, 5.1) et 8 actions de Raphael (≈ 10 h, dont 1 h
facultative). Chemin critique : 2.3 → 2.6 → 3.3 → 4.1 → 4.3 → 5.1 ; en parallèle 3.1 → 3.2 → 3.3. Voisinage :
TRA-817 (plan contenu-fr) dépend de TRA-816 ; `pull-cache` et `sync-genre-cache` gardent leurs commandes, ils ne
visent l'ancien serveur que jusqu'à 4.1 et échouent d'ici là à l'étape SSH, faute de clé qu'il accepte
(sans effet).

## Risques

- **R1 — L'ancien serveur disparaît ou perd la route avant la fin** (redéploiement dropcliffs comme le
  2026-05-14, droplet éteint par l'ami). Garde-fou : 3.1 et 3.2 n'attendent rien d'autre et passent en vague A
  et B ; ce sont les seules lectures de l'ancien serveur avec 5.1, et il n'y a rien d'autre à lui prendre (D5).
  Perte maximale = les JIT écrits après le dernier passage réussi.
- **R2 — retiré le 2026-12-01.** Il portait sur la fuite d'un secret dans le journal de `migrate-state` ; plus
  aucun secret ne transite par la CI pour ce projet.
- **R3 — Verrouillage SSH** (`authorized_keys` réécrit sans la clé de Raphael). Garde-fou : `provision-server.sh`
  exige qu'au moins une clé du fichier committé soit dans `ssh-add -L` ; console Hetzner en secours.
- **R4 — Limite Let's Encrypt** (5 certificats par semaine pour le même nom) si le provisionnement est rejoué
  mal. Garde-fou : `certonly` sauté quand le certificat existe, drapeau `--tls-staging` pour les répétitions,
  `certbot renew --dry-run` dans les critères de 2.6.
- **R5 — Les anciens builds TestFlight cassent quand l'ami coupe.** Accepté (2026-12-01) : l'app n'est que sur
  TestFlight ; la build 4.3 est poussée aux testeurs de l'app actuelle, la Partie 6 les réinvite sur la nouvelle
  app ; aucune redirection 308 n'est demandée, la date de coupure appartient à l'ami.
- **R6 — Divergence du cache tant que l'ancien serveur répond** (des JIT écrits par d'anciens builds après 3.2).
  Garde-fou : D6 ; le dernier passage public (5.1) passe par `pull-cache-validate.ts`, ne copie que les `new`
  (un nœud `changed` est listé, jamais copié), puis l'union part vers le nouveau serveur par `sync-genre-cache`
  avec `apply`. Ce qui est écrit après 5.1 est perdu, accepté.
- **R7 — Image hébergée `macos-26`.** Les workflows iOS exigent exactement `Xcode 26.4.1 (17E202)`, le runtime
  iOS 26.4 et `iPhone 17 Pro` ; l'image hébergée peut changer de Xcode sans préavis (déjà arrivé, TRA-787), les
  files d'attente macOS sont longues et un dépôt public n'a que les runners standard (minutes gratuites, pas de
  runner large). Garde-fou : le pin est dans `ios/.xcode-version` et l'étape « Select Xcode » liste les Xcode
  installés quand il manque ; rien à changer dans ce plan, le risque est noté pour la prochaine casse.
- **R8 — MusicBrainz depuis les IP GitHub** (`sync-genre-cache`, `top-up-genres` sur `ubuntu-latest`) :
  limite d'une requête par seconde et par IP, adresses partagées. Garde-fou : `MB_MAX_ATTEMPTS=6` déjà posé au
  niveau du job ; si les 503 se multiplient, c'est un ticket à part (file MB, pas un runner).
- **R9 — `bootstrap-env.sh` écrase le fichier env** (bogue latent, l.41). Garde-fou : 2.4 avant toute
  utilisation, c'est-à-dire avant 3.3, où il devient le seul chemin d'écriture du fichier env (D5).
- **R10 — Premier déploiement continu après des semaines sans déploiement réussi.** `deploy.yml` n'a pas
  réussi depuis le 2026-10-24 (échecs à « Set up SSH ») : le premier run vert déploiera tout `main`.
  Garde-fou : D7, `deploy.yml` reste gelé par `vars.DEPLOY_ENABLED` (#769) jusqu'à 4.4, après 4.1, pour que ce
  premier run vise le nouveau serveur, déjà déployé à la main en 3.3 avec le même `main`.
- **R11 — Un usage caché de `/stream/` ou `/resolve/`.** Garde-fou : la cartographie n'en trouve aucun hors
  `web/index.html` et `test/mobile/compatibility.test.ts` ; 1.7 ajoute un test qui vérifie que les deux routes
  répondent 404 et que `cache/youtube/` n'est plus écrit.
- **R12 — L'API publique omet un champ ou un nœud** (2026-12-01). Champs : `_metrics` et `l10n` manquent,
  c'est connu et accepté (D8) ; tout autre écart est attrapé par la validation existante (`nodePayloadSchema`,
  aucun champ que le schéma retirerait, audit), un seul nœud invalide bloque le lot. Nœuds : la liste vient de
  `nodes[].id` **et** `quarantine[].id` de `data.json` ; une réponse non 200, une redirection, un corps trop gros
  ou dont le `node.slug` diffère du slug demandé est **refusée et listée** avec sa raison ; le rapport vérifie
  que chaque slug listé tombe dans exactement une case (déjà dans le dépôt, `new`, `superseded`, `tombstoned`,
  refusé) et que la somme égale le nombre de slugs de `data.json` ; 3.2 compare le nombre de `new` aux 209
  comptés le 2026-11-23 et explique l'écart dans la PR.
- **R13 — Runners auto-hébergés en ligne sur un dépôt public** (2026-12-01). Une PR de fork exécute sa propre
  version des workflows, `runs-on` compris : tant que les runners `odyssey-linux-*` sont enregistrés et allumés,
  la machine `204.168.164.223` est exposée. Garde-fou : 1.11 en vague A, avant tout le reste de Raphael.

## Critères de sortie

- `grep -rn -E "dropcliffs|46\.101\.167\.241" deploy/ scripts/*.sh .github/workflows src/ ios/ docs/track1-*.md
  docs/server.md` ne rend rien (vrai dès 4.1 et 4.2, verrouillé par le test de 5.4). Les non-buts (`mobile/`,
  preuves historiques, anciens plans) ne sont pas comptés.
- `grep -rn self-hosted .github/workflows` ne rend rien ; `deploy/ci-runner/` n'existe plus ; la machine
  `204.168.164.223` est supprimée chez Hetzner et aucun runner, ni Linux ni Mac, n'apparaît dans les réglages
  GitHub du dépôt.
- `grep -rn -E "/stream/|/resolve/|YTDLP|stream-cache|yt-dlp" src/ web/ deploy/ ios/scripts test/ README.md`
  ne rend rien ; `GET /api/odyssey/stream/x` et `/api/odyssey/resolve/x` répondent 404.
- `https://track1.ciree.studio/api/odyssey/health` répond `ok:true`, `/api/odyssey/version` rend le SHA de
  `main`, `/labs/odyssey/` charge la page et sa recherche, `/api/odyssey/mobile/v1/catalog` répond 200 ; le
  certificat est émis par Let's Encrypt et `certbot renew --dry-run` passe.
- La build TestFlight courante embarque `Track1APIBaseURL = https://track1.ciree.studio/api/odyssey/mobile/v1`
  (vérifié par `ios/scripts/testflight.sh:76-79`) sous l'identifiant `studio.ciree.track1`, et le journal nginx
  du nouveau serveur montre son trafic.
- Le nombre de nœuds de `/api/odyssey/data.json` sur le nouveau serveur est supérieur ou égal à celui de
  l'ancien le jour du dernier passage (5.1), si l'ancien répond encore ; `/etc/odyssey-music.env` du nouveau
  porte les trois clés requises et les variables APNs de la nouvelle clé ; `/var/lib/track1-mobile` existe en
  0700.
- Une PR de trois lignes sur `deploy/target.env` suffit à changer de serveur (prouvé par 4.1).
- Un serveur vierge se reconstruit en suivant `docs/server.md` avec `cloud-init.yaml`, `provision-server.sh`,
  `bootstrap-env.sh`, `deploy-server.sh`, `deploy-web.sh` (prouvé par 2.6 et 3.3).
- Aucune tâche du projet n'a exigé d'accès à l'ancien serveur ni d'action de l'ami ; `DEPLOY_SSH_KEY` est la
  clé générée par Raphael en 2.6, dont la moitié publique est dans `deploy/server/authorized_keys`. Prévenir
  l'ami (5.2) et constater sa coupure (5.3) sont facultatifs et ne conditionnent pas la sortie.
- `grep -rn com.dropcliffs ios/ src/ test/ docs/` ne rend rien hors `test/mobile/apns-sender.test.ts`, et un
  push de test arrive sur la nouvelle app.

## Tickets proposés (format `ticket-template.md`, à créer après validation)

Les tâches « Action de Raphael » suivent le même gabarit, avec un contrat réduit aux commandes à lancer et des
critères vérifiables par lui ; elles n'ont pas de PR de code, ou une PR de quelques lignes qu'il ouvre lui-même.

### TRA-868 (1.1) — Déclarer la cible de déploiement dans `deploy/target.env` et la faire lire par les six scripts

```markdown
## Contexte
Cinq scripts écrivent `SERVER="${SERVER:-root@46.101.167.241}"` et quatre d'entre eux écrivent aussi des URL
`https://dropcliffs.com/...` ou le chemin `/opt/dropcliffs/labs/odyssey`. Changer de serveur demande aujourd'hui
onze modifications coordonnées. Ce ticket crée la seule source d'adresse du projet et y branche les scripts.
Aucun comportement ne change : les valeurs sont celles de la prod actuelle. Plan :
docs/plans/sortie-dropcliff.md#partie-1 (décision D1).

## Portée
Fichiers à créer :
- `deploy/target.env` — trois lignes `KEY=value`, commentaire d'en-tête daté qui dit que c'est la seule adresse
- `deploy/target.sh` — fonctions `load_deploy_target` et `deploy_target_value`
- `test/deploy-target.test.ts`
Fichiers à modifier :
- `deploy/deploy-server.sh` — l.13 (`SERVER`), l.207 (grep nginx), l.231 (fumée)
- `deploy/bootstrap-env.sh` — l.17
- `deploy/pull-cache.sh` — l.30
- `deploy/sync-genre-cache.sh` — l.77, l.100-101 (`SERVER_HEALTH_URL`, `SERVER_VERSION_URL`)
- `scripts/deploy-web.sh` — l.22-23 (`SERVER`, `TARGET`), l.117 (fumée)
- `scripts/verify-e2e.sh` — l.29 (`MOBILE_API_URL`)
- `test/pull-cache-script.test.ts` — l.159 : l'hôte attendu se lit dans `deploy/target.env`
Hors-scope explicite :
- Les workflows `.github/workflows/*` (ticket 1.2).
- Le contenu des heredocs quotés `<<'REMOTE'` et `<<'UNIT'` de `deploy-server.sh`, hors la ligne 207 : les
  chemins serveur ne changent pas (D2).
- `src/`, `ios/`, `mobile/`, `docs/` (ticket 1.5), `deploy/ci-runner/`.

## Contrat
    # deploy/target.env — the only file that names the production host. Plain KEY=value, no quotes, no expansion.
    ODYSSEY_SSH_TARGET=root@46.101.167.241
    ODYSSEY_PUBLIC_ORIGIN=https://dropcliffs.com
    ODYSSEY_WEB_ROOT=/opt/dropcliffs/labs/odyssey

    # deploy/target.sh — sourced by every deploy script once REPO_ROOT is known
    load_deploy_target            # reads ${ODYSSEY_TARGET_FILE:-$REPO_ROOT/deploy/target.env}
                                  # exit 2, naming the file and the key, if a key is missing or malformed
                                  # then: SERVER="${SERVER:-$ODYSSEY_SSH_TARGET}"
                                  #       PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-$ODYSSEY_PUBLIC_ORIGIN}"
                                  #       WEB_ROOT="${TARGET:-$ODYSSEY_WEB_ROOT}"   (deploy-web.sh keeps TARGET)
    deploy_target_value FILE KEY  # prints the validated value of KEY in FILE, exit 2 otherwise (used by 3.2)

Règles de format, les mêmes pour le fichier et pour l'étape des workflows (1.2) : seules les lignes
`^[A-Z_]+=[^[:space:]]+$`, les commentaires `#` et les lignes vides sont acceptés ; `ODYSSEY_SSH_TARGET` suit
`^[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+$` ; `ODYSSEY_PUBLIC_ORIGIN` suit `^https://[a-z0-9.-]+$` (ni chemin ni barre
finale) ; `ODYSSEY_WEB_ROOT` est un chemin absolu. Le fichier est validé ligne à ligne avant d'être sourcé.
Dérivés : `deploy-server.sh` l.231 → `$PUBLIC_ORIGIN/api/odyssey/health` ; `sync-genre-cache.sh` l.100-101 →
`$PUBLIC_ORIGIN/api/odyssey/health` et `/version` ; `deploy-web.sh` l.117 → `$PUBLIC_ORIGIN/labs/odyssey/` ;
`verify-e2e.sh` l.29 → `$PUBLIC_ORIGIN/api/odyssey/mobile/v1`. `deploy-server.sh` l.207 devient un grep
récursif sur `/etc/nginx/sites-enabled/` (le fichier s'appelle `dropcliffs` sur l'ancien serveur, `odyssey`
sur le nouveau ; le contrôle garde son sens sur les deux).

## Critères d'acceptation
- [ ] `deploy/target.env` contient exactement les trois clés, aux valeurs actuelles de la prod.
- [ ] Aucun des six scripts ne contient plus `46.101.167.241`, `dropcliffs.com` ni `/opt/dropcliffs`
      (assertion de `test/deploy-target.test.ts`).
- [ ] `ODYSSEY_TARGET_FILE=<fichier temporaire>` change l'hôte de `deploy/pull-cache.sh` : le faux `rsync` du
      test existant voit le nouvel hôte dans sa source.
- [ ] Un fichier cible auquel manque une clé, ou dont une valeur est mal formée, fait sortir le script en code 2
      avant tout appel `ssh`/`rsync`, avec le nom de la clé dans le message.
- [ ] `SERVER=...` posé par l'appelant garde la priorité : `test/genre-cache-sync.test.ts` et
      `test/migration-channel-*.test.ts` passent sans modification.
- [ ] `test/scoped-slugs-deploy-flag.test.ts` passe sans modification.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/deploy-target.test.ts` — format du fichier committé ; `load_deploy_target` sur un fichier
  valide, un fichier sans clé, une valeur avec espace, une origine avec chemin ; priorité de `SERVER` ;
  `deploy_target_value` ; absence de littéraux dans les six scripts.
- intégration : `test/pull-cache-script.test.ts` adapté (hôte lu dans le fichier).

## Tier de risque
tier/3 — `deploy/` et `scripts/deploy-*` sont des `sensitivePath`. Diff ≤ 200 lignes : si le test déborde,
scinder l'assertion d'absence de littéraux dans un second fichier de test, pas le code.

## Notes d'implémentation
- `pull-cache.sh:31` et `sync-genre-cache.sh:78` calculent déjà `REPO_ROOT` ; `deploy-server.sh` et
  `scripts/deploy-web.sh` aussi. Sourcer `deploy/target.sh` juste après.
- Les tests exécutent les scripts avec de faux `ssh`/`rsync`/`curl` en tête du `PATH` et posent `SERVER` ou
  `SERVER_*_REMOTE` : ne pas casser cette priorité.
- Pas de `eval`, pas de `source` d'un fichier non validé. Commentaires en anglais, datés, qui disent pourquoi
  (convention de `src/` et de `deploy/`).
```

### TRA-869 (1.2) — Lire `deploy/target.env` dans les trois workflows SSH

```markdown
## Contexte
`deploy.yml`, `sync-genre-cache.yml` et `pull-cache.yml` écrivent l'IP de la prod dans `ssh-keyscan -H
46.101.167.241` ; `deploy.yml` et `sync-genre-cache.yml` écrivent des URL `https://dropcliffs.com/...` dans leurs
fumées. Après 1.1, ces valeurs ont une source unique ; ce ticket la fait lire par les workflows. Aucun
comportement ne change. Plan : docs/plans/sortie-dropcliff.md#partie-1 (décision D1).

## Portée
Fichiers à modifier :
- `.github/workflows/deploy.yml` — l.64 (keyscan), l.83-86 (fumées)
- `.github/workflows/sync-genre-cache.yml` — l.80 (keyscan), l.182 (curl data.json)
- `.github/workflows/pull-cache.yml` — l.80 (keyscan)
- `test/sync-genre-cache-workflow.test.ts` — assertion « verifies the server's data.json taxonomy after a real
  apply » (URL) ; nouvelle assertion : l'étape de lecture est reprise mot pour mot dans les trois workflows
- `test/pull-cache-workflow.test.ts` — même nouvelle assertion
- `test/deploy-target.test.ts` — l'absence de littéraux couvre aussi les trois workflows
Hors-scope explicite :
- `runs-on` des workflows (tickets 1.3 et 4.4).
- `ios-testflight.yml`, `top-up-genres.yml`, `ci.yml`, `enable-workflows.yml`.
- L'étape « ssh-agent + known_hosts » elle-même, hors la ligne `ssh-keyscan`.

## Contrat
Une étape nommée `Read deployment target`, identique dans les trois workflows, placée avant l'étape SSH : elle
lit `deploy/target.env` avec la règle de format de 1.1 (regex, pas `source`), échoue si une des trois clés
manque, et ajoute à `$GITHUB_ENV` les trois clés plus `ODYSSEY_SSH_HOST` (la partie après `@`). Ensuite :
`ssh-keyscan -H "$ODYSSEY_SSH_HOST"` et les fumées en `"$ODYSSEY_PUBLIC_ORIGIN/api/odyssey/health"`,
`/api/odyssey/version`, `/labs/odyssey/`, `/api/odyssey/data.json`. Aucune valeur ne vient d'un
`${{ inputs.* }}`.

## Critères d'acceptation
- [ ] Les trois workflows ne contiennent plus `46.101.167.241` ni `dropcliffs.com`.
- [ ] L'étape `Read deployment target` est textuellement identique dans les trois workflows (test, sur le modèle
      de « reuses the deploy job's ssh-agent + known_hosts wrapper step verbatim »).
- [ ] L'étape SSH reste identique mot pour mot dans les trois workflows (test existant).
- [ ] Le bloc shell de l'étape, extrait du YAML et exécuté par `bash` dans le test avec un `GITHUB_ENV`
      temporaire, produit les quatre lignes attendues sur le fichier committé et sort en erreur sur un fichier
      sans `ODYSSEY_PUBLIC_ORIGIN`.
- [ ] Les assertions existantes « never derives a SERVER* value from a workflow input » restent vraies.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : les assertions ci-dessus dans les deux fichiers de test de workflow (texte + exécution du bloc
  shell, comme le `it.each` de `sync-genre-cache-workflow.test.ts` le fait pour `MIGRATION_ARGS`).
- intégration : aucune.

## Tier de risque
tier/3 — `.github/`. Diff ≤ 200 lignes.

## Notes d'implémentation
- Aucun parseur YAML dans le dépôt : les tests découpent les étapes sur `\n      - ` et travaillent au regex.
  Garder l'indentation exacte des trois fichiers.
- Les scripts appelés par les workflows chargent eux-mêmes `deploy/target.env` (1.1) : l'étape ne sert qu'au
  `ssh-keyscan` et aux fumées. Ne pas poser `SERVER` dans l'environnement du job.
```

### TRA-870 (1.3) — Passer les quatre workflows Node sur `ubuntu-latest` et réactiver `pull-cache`, `sync-genre-cache`, `top-up-genres`

```markdown
## Contexte
`deploy.yml:28`, `pull-cache.yml:36`, `sync-genre-cache.yml:31` et `top-up-genres.yml:60` ciblent
`runs-on: [self-hosted, linux]`. *Correction du 2026-12-01* : ces runners Hetzner sont en ligne (le Mac seul est
hors ligne) ; ce qui fait échouer chaque run depuis le 2026-10-24, c'est l'étape « Set up SSH », sur un secret
`DEPLOY_SSH_KEY` supprimé. Raphael a décidé qu'aucun runner auto-hébergé ne reviendra (dépôt public, D-R5). Ce
ticket les passe sur `ubuntu-latest` et réactive trois d'entre eux ; `deploy.yml` reste gelé jusqu'à 4.4 (D7,
risque R10). Plan : docs/plans/sortie-dropcliff.md#partie-1.

## Portée
Fichiers à modifier :
- `.github/workflows/deploy.yml` — l.28 ; `pull-cache.yml` — l.36 ; `sync-genre-cache.yml` — l.31 ;
  `top-up-genres.yml` — l.60 : `runs-on: ubuntu-latest`, commentaire daté (modèle : `ci.yml` l.38-39, TRA-703)
- `.github/workflows/ci.yml` — l.35-39 et l.43-45 : commentaires sur les runners éteints et sur le compte macOS
  de Raphael, réécrits au passé en une ligne datée ; mêmes commentaires TRA-243 périmés dans `claude.yml`,
  `review-gate.yml`, `ai-review.yml`
- `.github/workflows/enable-workflows.yml` — l.3-9 (commentaire) et l.32 : ajouter `pull-cache.yml`,
  `sync-genre-cache.yml`, `top-up-genres.yml` ; **pas** `deploy.yml`
- `test/native-ci-triggers.test.ts` — l.116-126 : supprimer la table `SELF_HOSTED`, ranger les quatre
  workflows dans `HOSTED` ; l.150 : supprimer le test « keeps the other workflows on the self-hosted Linux
  runners » ; l.218-232 : la liste réactivée passe de six à neuf et exclut toujours `ios-testflight.yml` et
  `deploy.yml`
- `test/pull-cache-workflow.test.ts` — assertion « runners Linux »
- `test/top-up-genres-workflow.test.ts`, `test/sync-genre-cache-workflow.test.ts` — si une assertion porte sur
  `runs-on`
Hors-scope explicite :
- `ios-ci.yml` et `ios-testflight.yml` : déjà sur `macos-26`, intouchés.
- Les étapes d'isolation de `HOME` : inoffensives sur un runner hébergé, on les garde.
- Les hôtes et URL (1.2) ; le contenu des scripts appelés.

## Contrat
`runs-on: ubuntu-latest` dans les quatre jobs ; `enable-workflows.yml` énumère neuf workflows ; `deploy.yml`
reste absent de cette liste et aucun autre mécanisme ne le réactive (livré par #769 sous la forme
`if: vars.DEPLOY_ENABLED == 'true'`, `deploy.yml` n'ayant jamais été désactivé dans l'onglet Actions). Aucun
`self-hosted` ne subsiste dans `.github/workflows/`, commentaires compris (les restes : 1.9).

## Critères d'acceptation
- [ ] `grep -rn self-hosted .github/workflows` ne rend rien (assertion ajoutée à
      `test/native-ci-triggers.test.ts`).
- [ ] `test/native-ci-triggers.test.ts` : chaque workflow est dans exactement une table (`HOSTED` ou `MACOS`),
      les hôtes tournent sur `ubuntu-latest` dans chaque job, la liste réactivée est exactement les neuf
      attendus.
- [ ] Après merge, `enable-workflows` a tourné (push sur `main`) et un `workflow_dispatch` de `pull-cache` sans
      `apply` démarre sur `ubuntu-latest`. Révisé le 2026-12-01 : son échec à « Set up SSH » est attendu
      (secret supprimé) et ne bloque rien ; TRA-816 passe par l'API publique (3.2).
- [ ] `deploy.yml` ne déploie pas après le merge : le job est sauté par le gel `vars.DEPLOY_ENABLED`.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : les fichiers de test de workflow cités, en texte.
- intégration : le `workflow_dispatch` de `pull-cache`, lancé par Raphael, lien du run dans la PR.

## Tier de risque
tier/3 — `.github/`. Diff écrit ≤ 200 lignes (quatre `runs-on`, commentaires, une liste, des tables de test).

## Notes d'implémentation
- Un dépôt public a des minutes gratuites illimitées sur les runners standard : pas de quota à surveiller,
  mais `sync-genre-cache` dure jusqu'à 120 min (R8).
- Si `enable-workflows.yml` ne réactive pas un workflow désactivé à la main, Raphael le fait dans l'onglet
  Actions (« Enable workflow ») et le note dans la PR.
```
### TRA-871 (1.4) — Retirer les identifiants de bundle en dur de `src/env.ts`

```markdown
## Contexte
`src/env.ts:44` n'accepte que `APNS_TOPIC_PRODUCTION === "com.dropcliffs.track1"` et
`APNS_TOPIC_PREVIEW === "com.dropcliffs.track1.preview"`. Le serveur connaît donc l'identité de l'app, et la
renommer (D-R3) exigerait un déploiement coordonné. Ce ticket remplace l'égalité par une règle de forme qui
garde le garde-fou d'origine (valeurs inversées ou mal tapées). Les valeurs actuelles restent acceptées : aucun
comportement ne change en prod. Plan : docs/plans/sortie-dropcliff.md#partie-1.

## Portée
Fichiers à modifier :
- `src/env.ts` — l.28-32 (lecture), l.44 (validation)
- `test/env.test.ts` — nouveaux cas sur `readApnsPushConfiguration`
Hors-scope explicite :
- `test/mobile/apns-sender.test.ts` : ses topics littéraux restent valides, ne pas y toucher.
- `ios/`, `deploy/`, les valeurs de `/etc/odyssey-music.env`.

## Contrat
`readApnsPushConfiguration` garde sa signature et son comportement tout-ou-rien. Validation des topics :
`APNS_TOPIC_PRODUCTION` suit `^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$` et fait au plus 155 caractères ;
`APNS_TOPIC_PREVIEW` vaut exactement `${APNS_TOPIC_PRODUCTION}.preview`. Toute autre valeur lève l'erreur
existante, dont le message nomme la variable fautive.

## Critères d'acceptation
- [ ] Les valeurs actuelles (`com.dropcliffs.track1`, `com.dropcliffs.track1.preview`) sont acceptées.
- [ ] Un couple `fr.exemple.track1` / `fr.exemple.track1.preview` est accepté.
- [ ] Les deux valeurs inversées sont refusées ; un preview qui n'est pas `production + ".preview"` est refusé ;
      une production sans point est refusée ; le message nomme la variable.
- [ ] Le groupe partiel (une des cinq variables APNs vide) lève toujours l'erreur existante.
- [ ] Un commentaire daté explique pourquoi l'identifiant quitte le code (renommage de l'app sans déploiement
      serveur).
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : les cinq critères ci-dessus dans `test/env.test.ts`.
- intégration : aucune.

## Tier de risque
tier/2 — logique de validation locale, sans effet de bord.

## Notes d'implémentation
- `exactOptionalPropertyTypes` est actif. Pas de `any`. Commentaires en anglais.
- Ne pas déplacer la validation dans `src/config.ts` : `loadEnv()` est appelé au boot (`src/server.ts:84`) et
  `test/env.test.ts` la couvre là.
```

### TRA-872 (1.5) — Docs : désigner `deploy/target.env` comme seule adresse de la prod

```markdown
## Contexte
`docs/track1-api.md` et `docs/track1-testflight.md` donnent des commandes et des règles avec `dropcliffs.com`
en dur ; `docs/track1-builds.md` explique l'exploitation sans dire d'où vient l'hôte SSH. Après 1.1, la réponse
est `deploy/target.env`. Ce ticket aligne les docs sans changer le fond. Plan :
docs/plans/sortie-dropcliff.md#partie-1.

## Portée
Fichiers à modifier :
- `docs/track1-api.md` — l.440, l.465, l.472 : `MOBILE_API_URL` et l'URL `/version` deviennent
  `<ODYSSEY_PUBLIC_ORIGIN>/api/odyssey/...`, avec une phrase qui renvoie à `deploy/target.env`
- `docs/track1-builds.md` — section « Rappels et transport historique » (l.215-250) : une phrase sur l'origine
  de l'hôte SSH (`deploy/target.env`, surcharges `SERVER` et `ODYSSEY_TARGET_FILE`)
- `docs/track1-testflight.md` — l.194-200 (section 3.3) : la valeur de `TRACK1_API_BASE_URL` est
  `<ODYSSEY_PUBLIC_ORIGIN>/api/odyssey/mobile/v1`, origine lue dans `deploy/target.env`
Hors-scope explicite :
- Les identifiants `com.dropcliffs.track1*` cités dans ces docs (Partie 6).
- `docs/plans/*`, `docs/adr/*`, `mobile/`, `README.md`.

## Contrat
Aucun. Les trois docs ne citent plus d'hôte ni de domaine de prod ; elles citent le fichier qui le porte.

## Critères d'acceptation
- [ ] `grep -n -E "dropcliffs\.com|46\.101" docs/track1-api.md docs/track1-builds.md docs/track1-testflight.md`
      ne rend rien.
- [ ] Chacune des trois docs contient la chaîne `deploy/target.env`.
- [ ] Les commandes citées restent copiables : la variable à remplacer est entre chevrons.

## Tests attendus
- unitaire : aucun (doc).
- intégration : aucune.

## Tier de risque
tier/1 — documentation.

## Notes d'implémentation
- Français dans les docs, identifiants de code en anglais. Ne pas réécrire les sections au-delà des lignes
  citées.
```

### TRA-873 (1.6) — Retirer le lecteur audio de la page web

```markdown
## Contexte
La page web joue des extraits par `/resolve/` puis `/stream/`, servis par un pont yt-dlp qui ne tourne nulle
part de connu : le lecteur échoue déjà. Raphael a décidé d'abandonner l'écoute audio web (D-R6). Ce ticket
retire le lecteur du front, et seulement du front ; le serveur suit en 1.7. Comportement utilisateur : les
boutons « play » disparaissent, tout le reste est inchangé. Plan : docs/plans/sortie-dropcliff.md#partie-1.

## Portée
Fichiers à modifier :
- `web/index.html` — l.89-103 (bloc `#player` et `<audio id="player-audio">`), l.1939-1941 et l.1955
  (`playBtnHtml` de la reco, `#reco-play`), l.1968-1969 (câblage), l.2084-2088 et l.2121 (`#track-play-btn`),
  l.2167-2174 (câblage et état « resume »), l.2706-2809 (singleton `Player`)
- `web/styles.css` — l.599-610 (`.play-btn`), l.637-686 (`#player`, `.player-*`, `body.player-open .wrap`,
  media query), l.930-939 : retirer le seul sélecteur `.reco-play`, garder `.reco-cta`
- `web/design.html` — l.102 (nav `#player`), l.479 et l.668-675 (`.play-btn`), l.692-722 (section « Sticky
  player »)
Hors-scope explicite :
- `src/` (1.7), `deploy/` (1.8), `web/data.json` (généré), tout autre élément de la fiche ou de la reco.
- Le défaut `API_BASE` (`web/index.html:505`) et les appels `/image/`, `/search`, `/node/`, `/materialize`,
  `/links/`.

## Contrat
Aucune API. Après ce ticket, `web/index.html` ne contient plus `audio`, `Player`, `/resolve/`, `/stream/`,
`play-btn`, `reco-play`, `player-` ; `web/styles.css` et `web/design.html` non plus.

## Critères d'acceptation
- [ ] `grep -n -E "audio|Player\b|/resolve/|/stream/|play-btn|reco-play|player-" web/index.html web/styles.css
      web/design.html` ne rend rien (assertion dans un nouveau `test/web-no-player.test.ts`).
- [ ] La page, servie en local avec un `data.json` régénéré (voir `scripts/build-graph-json.ts`), charge, la
      recherche répond, une fiche track et la reco du jour s'affichent sans bouton play, à 320 px et en desktop
      (captures dans la PR).
- [ ] Aucune erreur dans la console du navigateur au chargement et à l'ouverture d'une fiche.
- [ ] `npm run check` est vert (Biome sur le JS inline inclus si configuré).

## Tests attendus
- unitaire : `test/web-no-player.test.ts` — absence des motifs ci-dessus dans les trois fichiers.
- intégration : contrôle navigateur manuel décrit dans les critères.

## Tier de risque
tier/2 — composant d'interface sans état serveur ; suppression pure.

## Notes d'implémentation
- `body.player-open .wrap` (`styles.css:681`) réservait de la place au lecteur : retirer aussi la classe
  `player-open` partout où le JS la pose.
- Ne pas toucher au bloc `reco-cta` ni aux styles partagés ; supprimer, ne pas réécrire.
```

### TRA-874 (1.7) — Retirer `/stream/`, `/resolve/` et le résolveur YouTube du serveur

```markdown
## Contexte
Sans lecteur (1.6), les routes `/stream/` et `/resolve/`, le module `src/stream.ts` (pont yt-dlp), le résolveur
`src/youtube.ts` et son sidecar `cache/youtube/` ne servent plus à rien ; `streamConfig` (`src/config.ts:31-35`)
non plus. Ce ticket les retire du serveur et de la configuration, avec leurs tests. Les extraits Apple
(`preview`, TRA-851 à 855) et `src/streaming-links.ts` ne sont pas concernés. Plan :
docs/plans/sortie-dropcliff.md#partie-1 (D-R6).

## Portée
Fichiers à supprimer :
- `src/stream.ts`, `src/youtube.ts`, `test/youtube.test.ts` (le test de `normalizeTokens`, l.2 et suivantes,
  est déplacé dans un nouveau `test/text-match.test.ts` qui importe `src/text-match.ts`)
Fichiers à modifier :
- `src/server.ts` — l.36 (`streamConfig` dans l'import de `config.js`), l.68 (`handleStream`), l.73-78 (import
  de `./youtube.js`), l.82 (`STREAM_CACHE_DIR`), l.399-416 (routes `/resolve/` et `/stream/`), l.505-546
  (`handleResolve`) ; `env` (l.84) et `decodeSlugParam` restent
- `src/config.ts` — l.31-35 (`streamConfig`)
- `src/text-match.ts` l.4 et l.9, `src/streaming-links.ts:7`, `src/images/image-sidecar.ts:8` — commentaires
  qui citent YouTube
- `test/mobile/compatibility.test.ts` — l.12 (`videoId`), l.153-158, l.237, l.242-253, l.264
- `test/web-links-route.test.ts:110`, `test/server-image-contract.test.ts:118`,
  `test/web-l10n-projection.test.ts:104`, `test/server-slug-traversal.test.ts:113` — lignes `STREAM_CACHE_DIR`
  devenues inertes
- `README.md` — l.26, l.54, l.55
- `.gitignore` — l.25 (`cache/youtube/`) ; `CLAUDE.md` — l.37 : la phrase sur les sidecars ne cite plus
  `cache/youtube/`
Hors-scope explicite :
- `deploy/`, `ios/scripts/check.sh`, `test/ios-check.test.ts` (1.8) ; `web/` (1.6).
- `src/tools/tavily.ts:36` (rang de youtube.com dans le pipeline : à garder) ; `src/streaming-links.ts`,
  `test/streaming-links.test.ts`, `test/ios-preview-streaming.test.ts` (extraits Apple).
- `test/review-gate-policy.test.ts:465, 496` : `cache/youtube/` y est un chemin de fixture de politique, à
  garder.

## Contrat
`src/server.ts` ne connaît plus `/stream/` ni `/resolve/` : les deux chemins tombent dans le 404 par défaut.
`src/config.ts` n'exporte plus `streamConfig` ; les variables `STREAM_CACHE_DIR`, `STREAM_CACHE_MAX_BYTES`,
`YTDLP_BRIDGE_URL` ne sont plus lues. Aucune autre export de `config.ts` ne change.

## Critères d'acceptation
- [ ] `GET /stream/abc` et `GET /resolve/track:x` répondent 404 sur un serveur de test ; aucun fichier n'est
      créé sous `<cacheDir>/youtube/` ni `<cacheDir>/../stream-cache` après ces appels (nouveau cas dans
      `test/mobile/compatibility.test.ts` ou `test/server-slug-traversal.test.ts`).
- [ ] `grep -rn -E "stream\.js|youtube\.js|streamConfig|STREAM_CACHE|YTDLP|/stream/|/resolve/" src/ test/
      README.md` ne rend rien.
- [ ] Le test de `normalizeTokens` existe toujours et passe depuis `src/text-match.ts`.
- [ ] Les extraits Apple passent inchangés : `test/streaming-links.test.ts`, `test/ios-preview-streaming.test.ts`.
- [ ] `npm run check` est vert ; `npx tsc --noEmit` ne signale aucun import mort.

## Tests attendus
- unitaire : le cas 404 + absence d'écriture ; `test/text-match.test.ts`.
- intégration : aucune.

## Tier de risque
tier/2 — suppression de deux routes publiques que seul le lecteur web appelait ; aucun client mobile ne les
connaît.

## Notes d'implémentation
- Vérifier avec `grep -rn "youtube" src/` qu'il ne reste que `tavily.ts:36` et des commentaires réécrits.
- `CLAUDE.md` et `.gitignore` : une ligne chacun, rien d'autre.
- Diff écrit < 100 lignes ; les suppressions ne comptent pas.
```

### TRA-875 (1.8) — Retirer yt-dlp, ffmpeg et `stream-cache` des scripts de déploiement, clore l'ADR du pont

```markdown
## Contexte
`deploy-server.sh` installe yt-dlp et ffmpeg « required by the /stream endpoint » (l.120-130) et crée
`/opt/odyssey-music/stream-cache` (l.132) ; `bootstrap-env.sh:46` écrit `STREAM_CACHE_DIR` ; le harnais de
contrat mobile pose la même variable (`ios/scripts/check.sh:487`, `test/ios-check.test.ts:1814`). Après 1.7,
tout cela est mort. Ce ticket le retire et clôt l'ADR du pont par un ADR de retrait. Plan :
docs/plans/sortie-dropcliff.md#partie-1 (D-R6).

## Portée
Fichiers à modifier :
- `deploy/deploy-server.sh` — l.120-132 (yt-dlp, ffmpeg, `mkdir stream-cache`)
- `deploy/bootstrap-env.sh` — l.46
- `deploy/pull-cache.sh:12` (commentaire sur le sidecar `youtube/`), `deploy/sync-genre-cache.sh:308, 311`
  (exclusion `-not -path …/youtube/*` dans l'empreinte) : retirer la mention, garder le calcul
- `ios/scripts/check.sh` — l.487 ; `test/ios-check.test.ts` — l.1814 (les deux ensemble, ils se répondent)
Fichiers à créer :
- `docs/adr/2026-11-30-retrait-audio-web.md` — contexte (pont hors dépôt, D-R6), décision, conséquences
  (`/stream/`, `/resolve/`, yt-dlp, ffmpeg, `stream-cache`, `cache/youtube/` retirés), remplace
  `docs/adr/2026-05-19-stream-bridge.md`, qui reçoit en tête une ligne « Remplacé par … »
Hors-scope explicite :
- `src/`, `web/`, `README.md` (1.6, 1.7) ; les lignes `SERVER` des scripts (1.1) ; l'unité systemd.

## Contrat
`deploy-server.sh` ne contient plus `yt-dlp`, `ffmpeg` ni `stream-cache` ; `bootstrap-env.sh` écrit deux
constantes (`ODYSSEY_CACHE_DIR`, `PORT`) et plus `STREAM_CACHE_DIR` ; `check.sh` et `ios-check.test.ts` ne
posent plus `STREAM_CACHE_DIR`. Le sidecar `youtube/` n'est plus exclu de l'empreinte de
`sync-genre-cache.sh` : il n'existe plus.

## Critères d'acceptation
- [ ] `grep -rn -E "yt-dlp|ffmpeg|stream-cache|STREAM_CACHE|youtube" deploy/ ios/scripts/check.sh
      test/ios-check.test.ts` ne rend rien (assertion ajoutée à `test/scoped-slugs-deploy-flag.test.ts` ou à
      un nouveau test court).
- [ ] `test/scoped-slugs-deploy-flag.test.ts`, `test/genre-cache-sync.test.ts`, `test/ios-check.test.ts`
      passent.
- [ ] L'ADR de retrait existe, en français, et l'ADR du pont renvoie vers lui.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : l'assertion d'absence ; les suites existantes citées.
- intégration : aucune (3.3 déploie sans yt-dlp).

## Tier de risque
tier/3 — `deploy/`.

## Notes d'implémentation
- Attendre le merge de 1.1 : mêmes fichiers `deploy/*.sh`, hunks différents, rebase trivial mais à faire.
- Si `sync-genre-cache.sh` l.308/311 sont couverts par un test d'empreinte (`genre-cache-sync.test.ts`),
  adapter la fixture, pas le calcul.
```
### TRA-876 (2.1) — Écrire `deploy/server/cloud-init.yaml`

```markdown
## Contexte
Le nouveau serveur doit être reproductible depuis notre dépôt (brief, étape 3). La couche OS (paquets, Node,
pare-feu, swap, SSH par clé seulement) se décrit en cloud-init, collé dans le champ « user data » à la création
du serveur Hetzner, comme `deploy/ci-runner/cloud-init.yaml` le fait pour les runners. Ce fichier ne touche à
aucun serveur existant. Plan : docs/plans/sortie-dropcliff.md#partie-2 (décision D3).

## Portée
Fichiers à créer :
- `deploy/server/cloud-init.yaml`
- `test/server-cloud-init.test.ts`
Hors-scope explicite :
- nginx, certificats, dossiers d'état, clés autorisées : `provision-server.sh` (2.3).
- Tout secret, toute clé publique : la clé de Raphael est fournie par la console Hetzner, la nouvelle clé CI
  par le fichier de 2.3, rempli en 2.6.
- `deploy/ci-runner/cloud-init.yaml` : inchangé.

## Contrat
Image Ubuntu 24.04 LTS. Le fichier déclare : `package_update: true`, `package_upgrade: true` ; `packages` :
`nginx`, `certbot`, `rsync`, `git`, `curl`, `jq`, `ufw`, `unattended-upgrades`, `gettext-base`
(`envsubst`), `ca-certificates`, `nodejs` ; le dépôt apt NodeSource déclaré par `apt.sources` (URL
`https://deb.nodesource.com/node_<major>.x`, suite `nodistro`, composant `main`, clé
`https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key`) pour la majeure de Node que
`.github/workflows/ci.yml` utilise (20 aujourd'hui) — jamais de `curl | bash` ; `ssh_pwauth: false` ;
`timezone: Etc/UTC` ; `runcmd` : ufw `default deny incoming`, `default allow outgoing`, `allow 22/tcp`,
`allow 80/tcp`, `allow 443/tcp`, `--force enable` ; swap de 2 Gio sur le modèle de
`deploy/ci-runner/cloud-init.yaml` ; `systemctl enable --now nginx`. Aucune autre ligne.

## Critères d'acceptation
- [ ] Le fichier commence par `#cloud-config` ; sa structure est vérifiée au regex par le test, comme les tests
      de workflow : aucun parseur YAML n'entre dans `package.json`.
- [ ] Les paquets listés ci-dessus sont tous présents ; `nodejs` vient du dépôt NodeSource dont la majeure est
      lue dans `ci.yml` par le test.
- [ ] Les règles ufw sont exactement 22, 80, 443 en TCP, rien d'autre.
- [ ] `ssh_pwauth: false` ; aucune clé privée (`BEGIN OPENSSH PRIVATE KEY`), aucun mot de passe, aucun
      `dropcliffs`, aucune IP dans le fichier.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/server-cloud-init.test.ts` — les quatre critères ci-dessus, en texte.
- intégration : aucune en CI ; la preuve réelle est 2.6 (`cloud-init status --wait` rend `done`).

## Tier de risque
tier/3 — `deploy/`.

## Notes d'implémentation
- Reprendre la forme de `deploy/ci-runner/cloud-init.yaml` (`package_update`, `ssh_pwauth`, `runcmd` ufw,
  swapfile) ; ce fichier est retiré en 1.10, après ce ticket.
- Hetzner injecte la clé SSH choisie à la création dans `/root/.ssh/authorized_keys` : ne rien déclarer sous
  `users:`.
```

### TRA-877 (2.2) — Écrire les templates nginx `deploy/nginx/odyssey-bootstrap.conf.tmpl` et `odyssey.conf.tmpl`

```markdown
## Contexte
La route `/api/odyssey/` appartient aujourd'hui au dépôt dropcliffs. Sur le nouveau serveur, le site nginx vient
de notre dépôt, rendu par `envsubst` depuis deux templates : un site HTTP minimal pour obtenir le premier
certificat, puis le site complet. Ce ticket n'écrit que les templates et leur test ; 2.3 les rend et les pose.
Plan : docs/plans/sortie-dropcliff.md#partie-2 (décisions D2, D3).

## Portée
Fichiers à créer :
- `deploy/nginx/odyssey-bootstrap.conf.tmpl`
- `deploy/nginx/odyssey.conf.tmpl`
- `test/nginx-template.test.ts`
Hors-scope explicite :
- `deploy/provision-server.sh` (2.3), `deploy/deploy-server.sh`.
- En-têtes de cache, compression, HTTP/3, limitation de débit : parité avec les défauts nginx, rien de plus.

## Contrat
Trois variables, et seulement trois, sous la forme `${ODYSSEY_DOMAIN}`, `${ODYSSEY_WEB_ROOT}`,
`${ODYSSEY_API_PORT}` (rendu par `envsubst '${ODYSSEY_DOMAIN} ${ODYSSEY_WEB_ROOT} ${ODYSSEY_API_PORT}'`, pour
laisser `$host` et `$request_uri` à nginx).
Bootstrap : un `server` sur 80, `server_name ${ODYSSEY_DOMAIN}`, `location ^~ /.well-known/acme-challenge/`
servi depuis `root /var/www/letsencrypt`, tout le reste `return 404`.
Final : `server` 80 avec la même `location` ACME et `return 301 https://$host$request_uri` ; `server` 443
`ssl` + `http2`, `ssl_certificate /etc/letsencrypt/live/${ODYSSEY_DOMAIN}/fullchain.pem`, `ssl_certificate_key
.../privkey.pem`, `ssl_protocols TLSv1.2 TLSv1.3`, `server_tokens off` ; `location = /` → `return 302
/labs/odyssey/` ; `location /labs/odyssey/` → `alias ${ODYSSEY_WEB_ROOT}/` et `index index.html` ;
`location /api/odyssey/` → `proxy_pass http://127.0.0.1:${ODYSSEY_API_PORT}/` (barre finale : le préfixe est
retiré, comme aujourd'hui), `proxy_http_version 1.1`, en-têtes `Host`, `X-Real-IP`, `X-Forwarded-For`,
`X-Forwarded-Proto`, `proxy_read_timeout 180s` (`POST /materialize` attend Gemini), `client_max_body_size 1m`.

## Critères d'acceptation
- [ ] Les seules occurrences de `${` dans les deux templates sont les trois variables du contrat.
- [ ] Après substitution des trois variables (faite par le test en JavaScript), il ne reste aucun `${`.
- [ ] `proxy_pass` finit par `/` ; `alias` finit par `/` ; `location /api/odyssey/` et `location /labs/odyssey/`
      sont présents dans le site final, absents du bootstrap.
- [ ] Le site final redirige 80 → 443 et `/` → `/labs/odyssey/` ; `ssl_protocols` n'autorise que TLS 1.2 et 1.3.
- [ ] Aucun `dropcliffs`, aucune IP, aucun port autre que 80, 443 et `${ODYSSEY_API_PORT}`.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/nginx-template.test.ts` — les cinq critères, en texte.
- intégration : aucune en CI (`nginx -t` est fait par 2.3 sur le serveur).

## Tier de risque
tier/3 — `deploy/`.

## Notes d'implémentation
- Ne pas utiliser `try_files` avec `alias` (piège nginx connu) : `index` suffit, la page n'a que `index.html`,
  `styles.css`, `data.json` et `.deployed-sha`.
- Le port 18792 n'est pas écrit dans le template : 2.3 le passe en `ODYSSEY_API_PORT`, aligné sur
  `bootstrap-env.sh:47` et `deploy-server.sh:216`.
```

### TRA-878 (2.3) — Écrire `deploy/provision-server.sh` et `deploy/server/authorized_keys`

```markdown
## Contexte
Entre le cloud-init (2.1) et `deploy-server.sh` (unité, code), il manque la couche service : dossiers d'état,
clés SSH autorisées, nginx, certificat Let's Encrypt. Ce script la pose, est rejouable sans effet, et s'exécute
depuis un poste qui a la clé du serveur. Avant la bascule, on le lance avec
`ODYSSEY_TARGET_FILE=deploy/target.next.env` : il ne vise jamais la prod courante par accident. Plan :
docs/plans/sortie-dropcliff.md#partie-2 (décisions D3, D4).

## Portée
Fichiers à créer :
- `deploy/provision-server.sh`
- `deploy/server/authorized_keys` — vide hormis un commentaire d'en-tête qui annonce les deux entrées attendues
  (Raphael y ajoute en 2.6 sa clé et la nouvelle clé CI `odyssey-ci-deploy`, D4 révisé le 2026-12-01)
- `test/provision-server.test.ts`
Hors-scope explicite :
- `deploy/deploy-server.sh`, `deploy/bootstrap-env.sh` (2.4), les templates (2.2), `cloud-init.yaml` (2.1).
- Sauvegardes, supervision, durcissement.

## Contrat
    bash deploy/provision-server.sh [--tls-staging]
    # env: ODYSSEY_TARGET_FILE (default deploy/target.env), SERVER (override), TLS_EMAIL (first certificate only)
    # exit 2 before any ssh when: a target key is missing; TLS_EMAIL is missing and no certificate exists yet;
    #   no key of deploy/server/authorized_keys appears in `ssh-add -L` (lock-out guard)
Charge la cible par `deploy/target.sh` (1.1) ; `ODYSSEY_DOMAIN` = `PUBLIC_ORIGIN` sans `https://` ;
`ODYSSEY_API_PORT=18792`. Partie distante (heredoc quoté, valeurs passées en variables d'environnement sur la
commande `ssh`, aucune n'est secrète), dans cet ordre : `cloud-init status --wait` si la commande existe ;
`install -d -m 0755 /opt/odyssey-music "$WEB_ROOT" /var/www/letsencrypt` et `install -d -m 0700
/var/lib/track1-mobile` ; écriture de `/root/.ssh/authorized_keys` (mode 600) depuis le fichier committé ;
rendu du template bootstrap vers `/etc/nginx/sites-available/odyssey`, lien dans `sites-enabled`, suppression du
lien `default`, `nginx -t` puis `systemctl reload nginx` ; si
`/etc/letsencrypt/live/$ODYSSEY_DOMAIN/fullchain.pem` manque : `certbot certonly --webroot -w
/var/www/letsencrypt -d "$ODYSSEY_DOMAIN" -m "$TLS_EMAIL" --agree-tos --non-interactive --deploy-hook
"systemctl reload nginx"` (+ `--staging` avec `--tls-staging`) ; rendu du template final, `nginx -t`,
`systemctl reload nginx`, `systemctl enable nginx`. Si un `nginx -t` échoue, le fichier de site précédent est
restauré et le script sort en erreur. Fumée locale : `curl -sS -o /dev/null -w '%{http_code}'
"https://$ODYSSEY_DOMAIN/"` doit rendre `302`.

## Critères d'acceptation
- [ ] Sans clé commune entre `deploy/server/authorized_keys` et `ssh-add -L`, le script sort en 2 avant tout
      `ssh`, avec un message qui dit pourquoi.
- [ ] Avec deux clés dans le fichier dont une seule est chargée dans l'agent (cas réel : la clé CI n'est jamais
      dans l'agent de Raphael), le garde passe et les deux clés sont écrites.
- [ ] Le bloc distant, extrait du script par le test et exécuté par `bash` avec de faux `nginx`, `certbot`,
      `systemctl`, `cloud-init` et un préfixe de système de fichiers injecté, produit : les quatre dossiers aux
      bons modes, `authorized_keys` en 600 au contenu du fichier committé, le site bootstrap rendu avant l'appel
      `certbot certonly --webroot`, le site final rendu après, `nginx -t` avant chaque `reload`.
- [ ] Rejoué avec un certificat déjà présent, le bloc n'appelle pas `certbot`.
- [ ] `--tls-staging` ajoute `--staging` à `certbot` et rien d'autre.
- [ ] Un `nginx -t` en échec restaure le site précédent et fait sortir en erreur ; aucun `reload` n'est appelé.
- [ ] Le script ne contient aucun `certbot --nginx`, aucun `dropcliffs`, aucune IP.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/provision-server.test.ts` — garde anti-verrouillage (faux `ssh-add`), exécution du bloc
  distant avec faux binaires et préfixe injecté (modèle : `PROC_ROOT`/`UNIT_FILE` dans
  `test/scoped-slugs-deploy-flag.test.ts`), idempotence, `--tls-staging`, échec de `nginx -t`.
- intégration : 2.6 sur le vrai serveur.

## Tier de risque
tier/3 — `deploy/`. Diff ≤ 200 lignes : si nécessaire, livrer le garde local et le bloc distant en deux PR
empilées (garde d'abord), chacune avec ses tests.

## Notes d'implémentation
- Points d'injection pour les tests, comme `deploy-server.sh:183-184` : un préfixe de chemin (`FS_ROOT`) et le
  `PATH` pour les faux binaires ; aucun autre code de test dans le script.
- `envsubst` vient de `gettext-base` (cloud-init 2.1). Appeler avec la liste explicite des trois variables.
- `--deploy-hook` est mémorisé dans la configuration de renouvellement : le `certbot.timer` du paquet recharge
  nginx tout seul ensuite.
```

### TRA-879 (2.4) — Rendre `deploy/bootstrap-env.sh` non destructif et complet

```markdown
## Contexte
`deploy/bootstrap-env.sh` écrit `/etc/odyssey-music.env` en entier (l.41-47) avec trois clés et trois
constantes : rejoué sur la prod, il effacerait `MOBILE_*`, `APNS_*`, `EXPO_ACCESS_TOKEN` documentés dans
`docs/track1-builds.md:215-250`. Il passe aussi les secrets sur la ligne de commande distante (l.34), visibles
dans `ps`. C'est pourtant le seul chemin pour créer le fichier du nouveau serveur : l'ancien n'est lisible par
personne (D5, révisé le 2026-12-01), et 3.3 l'utilise. Ce ticket le rend sûr et complet. Plan :
docs/plans/sortie-dropcliff.md#partie-2 (risque R9).

## Portée
Fichiers à modifier :
- `deploy/bootstrap-env.sh` — tout le script hors l'en-tête
Fichiers à créer :
- `test/bootstrap-env.test.ts`
Hors-scope explicite :
- `deploy/deploy-server.sh` (ses contrôles APNs l.106-118 restent la vérification de cohérence).
- Le transfert du fichier `.p8` : documenté dans `docs/server.md` (2.5) comme une commande `scp` manuelle.
- `test/scoped-slugs-deploy-flag.test.ts` : doit passer sans modification.

## Contrat
    bash deploy/bootstrap-env.sh [--force]
    # env: ODYSSEY_TARGET_FILE, SERVER (as in 1.1); reads $REPO_ROOT/.env
    # exit 2 when GEMINI_API_KEY, TAVILY_API_KEY or FIRECRAWL_API_KEY is missing from .env
    # exit 3 when the remote file exists and --force is absent
Contenu généré, dans cet ordre : les trois clés requises ; les constantes
`ODYSSEY_CACHE_DIR=/opt/odyssey-music/cache`, `PORT=18792` (plus de `STREAM_CACHE_DIR` après 1.8) ;
puis, seulement si elles sont présentes et non vides dans `.env`, les variables de la liste blanche :
`MOBILE_PUSH_ENABLED`, `MOBILE_APNS_PUSH_ENABLED`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY_PATH`,
`APNS_TOPIC_PREVIEW`, `APNS_TOPIC_PRODUCTION`, `EXPO_ACCESS_TOKEN`, `ODYSSEY_ON_DEMAND_IMAGES`,
`ODYSSEY_PREVIEWS`, `MB_USER_AGENT`. Rien d'autre, et plus de `STREAM_CACHE_DIR`. Le contenu est transmis sur l'entrée standard d'une seule
commande `ssh "$SERVER" 'umask 077; cat > /etc/odyssey-music.env.tmp && mv -f /etc/odyssey-music.env.tmp
/etc/odyssey-music.env'` ; aucune valeur sur la ligne de commande, aucune sur la sortie standard. Redémarrage du
service seulement s'il est actif (comportement actuel l.52-54).

## Critères d'acceptation
- [ ] Sans `--force`, un fichier distant existant (le faux `ssh` répond au `test -s`) arrête le script en 3
      avant toute écriture.
- [ ] Avec `--force`, ou sans fichier distant, le faux `ssh` reçoit sur son entrée standard exactement les
      lignes attendues : trois clés, deux constantes, puis les variables de la liste blanche présentes dans le
      `.env` du test, dans cet ordre, et aucune variable hors liste même si `.env` en contient.
- [ ] Les arguments du faux `ssh` ne contiennent aucune valeur de `.env`.
- [ ] Le fichier distant est créé en 600 par `umask 077` puis renommé atomiquement.
- [ ] Le service n'est redémarré que si `systemctl is-active` répond vrai.
- [ ] `test/scoped-slugs-deploy-flag.test.ts` passe sans modification.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/bootstrap-env.test.ts` — les cinq premiers critères, avec un faux `ssh` qui enregistre ses
  arguments et son entrée standard (modèle : `test/pull-cache-script.test.ts`).
- intégration : aucune.

## Tier de risque
tier/3 — `deploy/`, secrets.

## Notes d'implémentation
- La liste blanche est une constante du script, commentée : elle reflète les clés que `src/env.ts`,
  `src/config.ts`, `src/server.ts:196` et `src/flags.ts` lisent. Ne pas lire `.env` par `source` : parser
  `KEY=value` avec la même règle que 1.1.
- La vérification de cohérence APNs reste dans `deploy-server.sh` : ne pas la dupliquer ici.
```

### TRA-880 (2.5) — Écrire le runbook `docs/server.md`

```markdown
## Contexte
Il n'existe aucun runbook du serveur : l'exploitation est dispersée entre `docs/track1-builds.md`,
`docs/track1-api.md` et les commentaires des scripts. Un serveur à nous exige qu'on puisse le reconstruire et
le dépanner sans mémoire orale. Plan : docs/plans/sortie-dropcliff.md#partie-2 (critère de sortie
« reconstruction »).

## Portée
Fichiers à créer :
- `docs/server.md`
- `test/docs-server-runbook.test.ts`
Fichiers à modifier :
- `docs/track1-builds.md` — un lien vers `docs/server.md` en tête de la section « Rappels et transport
  historique »
Hors-scope explicite :
- Réécrire `docs/track1-builds.md` ou `docs/track1-api.md`.
- Toute procédure sur le dépôt dropcliffs.

## Contrat
Sections, dans cet ordre : topologie (domaine, nginx et ses deux `location`, service `odyssey-server`,
port 18792, chemins des trois états) ; créer un serveur (Hetzner, type, image, cloud-init de
`deploy/server/cloud-init.yaml`, clé via la console, sauvegardes) ; fichiers cible (`deploy/target.env`,
`ODYSSEY_TARGET_FILE`, `target.next.env`, ancienne cible relue par `git show <sha>:deploy/target.env`) ;
provisionner (`provision-server.sh`, `TLS_EMAIL`, `--tls-staging`, `deploy/server/authorized_keys` et ses deux
clés) ; amorcer les secrets (`bootstrap-env.sh` depuis le `.env` local, création d'une clé APNs, `scp` du
`.p8`) ; déployer (`deploy-server.sh`, `scripts/deploy-web.sh`, fumées) ; états et sauvegardes (ce qui est
régénérable, ce qui ne l'est pas, Hetzner backups, `/opt/odyssey-music-backups`) ; migrer d'un serveur à
l'autre (ordre des parties 2 à 5 de ce plan ; nœuds rapatriés par `scripts/pull-public-nodes.ts` quand
l'ancien serveur n'est pas accessible) ; rotation des clés (générer une paire, fichier committé, provision,
puis secret `DEPLOY_SSH_KEY`) ; diagnostic (`journalctl -u odyssey-server`,
`nginx -t`, `certbot renew --dry-run`, `/health`, `/version`) ; retour arrière (snapshot Hetzner,
re-déploiement d'un SHA).

## Critères d'acceptation
- [ ] Toutes les sections du contrat sont présentes, dans l'ordre.
- [ ] Chaque chemin `deploy/*.sh`, `deploy/server/*`, `deploy/nginx/*`, `scripts/*.sh` cité existe dans le
      dépôt (test).
- [ ] Aucun hôte, domaine ni IP de prod n'est écrit : le doc renvoie à `deploy/target.env`.
- [ ] `docs/track1-builds.md` pointe vers le runbook.

## Tests attendus
- unitaire : `test/docs-server-runbook.test.ts` — existence des chemins cités, ordre des titres, absence de
  littéraux.
- intégration : aucune.

## Tier de risque
tier/1 — documentation (le test est un ajout de test).

## Notes d'implémentation
- Écrire après 2.3, 2.4 et 3.1 pour citer les vraies options. Français ; identifiants en anglais.
```

### TRA-881 (2.6) — Action de Raphael : DNS, serveur Hetzner, nouvelle clé CI, provision

```markdown
## Contexte
Première action qui crée quelque chose hors du dépôt. Elle applique D-R1, D-R2 et D4 (révisé le 2026-12-01 :
l'ancienne clé CI n'existe plus, une nouvelle paire naît ici), et consomme 2.1 et 2.3. Elle ne touche pas à la
prod actuelle. Elle absorbe l'ancienne 3.5 (TRA-885). Plan : docs/plans/sortie-dropcliff.md#partie-2.
**Action de Raphael** : exige son compte GoDaddy, son compte Hetzner, les droits d'administration GitHub et un
poste avec `ssh-agent`.

## Portée
Fichiers à créer (PR de quelques lignes, ouverte par Raphael, tier/3 par le chemin) :
- `deploy/target.next.env` — `ODYSSEY_SSH_TARGET=root@<IP>`, `ODYSSEY_PUBLIC_ORIGIN=https://track1.ciree.studio`,
  `ODYSSEY_WEB_ROOT=/var/www/odyssey/labs/odyssey`
- `deploy/server/authorized_keys` — sa clé publique (commentaire = son nom) et la nouvelle clé publique CI
  (commentaire `odyssey-ci-deploy <date>`)
Hors-scope explicite :
- `deploy/target.env` (bascule 4.1).
- Les workflows : aucun ne vise le nouveau serveur avant 4.1 ; d'ici là ils échouent à l'étape SSH contre
  l'ancien, sans effet.

## Contrat
1. GoDaddy : vérifier que la zone `ciree.studio` a la 2FA et le renouvellement automatique ; rien à acheter.
2. Hetzner Cloud : nouveau projet (distinct des runners), serveur du type décidé en D-R2, Ubuntu 24.04, « user
   data » = contenu de `deploy/server/cloud-init.yaml` sur `main`, clé SSH = la sienne, sauvegardes activées.
   Noter l'IPv4 (et l'IPv6).
3. GoDaddy → DNS de `ciree.studio` : enregistrement A `track1` (et AAAA) vers le serveur, TTL 600 s (le
   minimum GoDaddy). Attendre `dig +short track1.ciree.studio`.
4. Clé CI : `ssh-keygen -t ed25519 -N '' -C odyssey-ci-deploy -f <chemin hors dépôt>` (sans phrase de passe :
   clé de CI). La moitié publique va dans `deploy/server/authorized_keys`.
5. PR avec les deux fichiers ci-dessus ; merge.
6. Depuis `main` à jour : `ssh root@<IP> cloud-init status` rend `done` ; puis
   `ODYSSEY_TARGET_FILE=deploy/target.next.env TLS_EMAIL=<email> bash deploy/provision-server.sh --tls-staging`,
   puis la même commande sans `--tls-staging` (elle applique aussi les deux clés).
7. GitHub → Settings → Secrets and variables → Actions → nouveau secret `DEPLOY_SSH_KEY` ← la moitié privée.
   Puis supprimer le fichier privé du poste, ou le ranger dans le gestionnaire de mots de passe.

## Critères d'acceptation
- [ ] `curl -sS -o /dev/null -w '%{http_code}' https://track1.ciree.studio/` rend `302` ; `curl -sSI https://track1.ciree.studio/`
      montre un certificat Let's Encrypt (pas « staging »).
- [ ] `ssh root@<IP> 'certbot renew --dry-run'` passe.
- [ ] `ssh root@<IP> 'ufw status'` liste 22, 80, 443 uniquement ; `node --version` rend la majeure de `ci.yml`.
- [ ] `ssh root@<IP> 'ls -ld /opt/odyssey-music /var/www/odyssey/labs/odyssey /var/lib/track1-mobile'` montre
      les trois dossiers, le dernier en 0700.
- [ ] Rejouer `provision-server.sh` ne change rien et sort en 0.
- [ ] `ssh root@<IP> 'ssh-keygen -lf /root/.ssh/authorized_keys'` liste exactement deux clés : celle de Raphael
      et `odyssey-ci-deploy`.
- [ ] `gh secret list` montre `DEPLOY_SSH_KEY` mis à jour ce jour-là ; aucune clé privée dans le dépôt ni dans
      le ticket.
- [ ] Le ticket Linear note : type de serveur, région, IP, date, empreinte de la clé CI ; aucun secret.

## Tests attendus
- aucun en CI ; preuves ci-dessus collées dans le ticket (sorties des commandes).

## Tier de risque
tier/3 — action sur une infrastructure de prod ; la PR touche `deploy/`.

## Notes d'implémentation
- Un échec de `certbot` avec `--tls-staging` ne consomme pas le quota Let's Encrypt (R4) : répéter jusqu'au
  `302`, puis seulement passer en production.
- Si la console Hetzner ne propose pas Ubuntu 24.04, prendre la LTS la plus proche et le noter dans le ticket.
```

### TRA-? (3.1) — Écrire `scripts/pull-public-nodes.ts` : rapatrier les nœuds de prod par l'API publique

```markdown
## Contexte
Environ 209 nœuds n'existent que dans le cache de l'ancienne prod (compte du 2026-11-23). Personne n'a d'accès
SSH à cette machine (D-R4), mais son API publique rend chaque nœud en cache complet :
`GET <origine>/api/odyssey/data.json` liste les slugs, `GET <origine>/api/odyssey/node/<slug encodé>` rend
`{ source, node }`, sans jamais matérialiser (404 `not cached` sinon, `src/server.ts` l.307-325). Ce ticket
écrit le script qui télécharge les nœuds absents du dépôt et les fait passer par la validation existante de
`pull-cache` (`scripts/ci/pull-cache-validate.ts`) avant toute écriture. TRA-816 (3.2) et le dernier passage
(5.1) l'exécutent. Plan : docs/plans/sortie-dropcliff.md#partie-3 (décisions D8, D9 ; risque R12).

## Portée
Fichiers à créer :
- `scripts/pull-public-nodes.ts`
- `test/pull-public-nodes.test.ts`
Hors-scope explicite :
- `scripts/ci/pull-cache-validate.ts` : réutilisé tel quel (`main`, `nodePath`, `MAX_NODE_BYTES` sont déjà
  exportés), jamais modifié.
- `deploy/pull-cache.sh`, les workflows, `src/` (pas d'export de `jsonText`), `package.json`.
- Tout fichier de `cache/` : le script n'est pas exécuté en `--apply` dans cette PR (c'est 3.2).

## Contrat
    npx tsx scripts/pull-public-nodes.ts [--apply] [--out-dir <dir>] [--limit <n>] [--delay-ms <ms>]
    # env: ODYSSEY_TARGET_FILE (default deploy/target.env), REPO_CACHE_DIR (default cache)
    # exit 0  validation passed (refused slugs are listed, they do not fail the run)
    #      1  the validator failed, or a copy met an existing file: nothing (more) is copied
    #      2  usage error, bad target file, data.json unreadable or invalid -- before any node request

    export type TargetResult = { ok: true; origin: string } | { ok: false; error: string };
    export function readPublicOrigin(targetFile: string): TargetResult;
    export interface RefusedSlug { slug: string; reason: string }
    export interface PullPublicReport {
      listed: number; inRepo: number; notFetched: number;          // notFetched: cut by --limit
      refused: RefusedSlug[];
      new: string[]; changed: string[]; superseded: string[]; tombstoned: string[];
      validation: "passed" | "failed"; copied: string[];
    }
    export interface PullPublicDeps { fetch: typeof fetch; sleep(ms: number): Promise<void> }
    export async function pullPublicNodes(opts: {
      origin: string; repoCacheDir: string; outDir: string; apply: boolean;
      limit?: number; delayMs: number; timeoutMs: number;
    }, deps: PullPublicDeps): Promise<PullPublicReport>;
    export async function main(argv: readonly string[]): Promise<number>;

Règles :
1. **Origine** : seulement `ODYSSEY_PUBLIC_ORIGIN` du fichier cible, lu avec la règle de format de 1.1 (lignes
   `^[A-Z_]+=[^[:space:]]+$`, `#`, vides ; origine `^https://[a-z0-9.-]+$`, ni chemin ni barre finale). Aucune
   autre source : ni argument, ni variable d'environnement d'origine.
2. **Requêtes** : uniquement `<origine>/api/odyssey/data.json` et
   `<origine>/api/odyssey/node/<encodeURIComponent(slug)>` ; `redirect: "error"` ; après chaque réponse,
   `new URL(response.url).origin` doit égaler l'origine ; `AbortSignal.timeout(timeoutMs)` (15 000 ms) ; une
   requête à la fois, `delayMs` (300 ms par défaut) entre deux ; une seule nouvelle tentative, après 2 s, sur
   erreur réseau ou 5xx, aucune sur 4xx ; en-tête `User-Agent: odyssey-music pull-public-nodes`.
3. **Liste** : `data.json` ≤ 64 Mio, validé par un schéma Zod minimal (`nodes: { id: string }[]`,
   `quarantine?: { id: string }[]`, le reste ignoré) ; slugs = union dédoublonnée de `nodes[].id` et
   `quarantine[].id` ; un id qui échoue `isValidSlug` (`src/slug.ts`) est refusé (`invalid slug`) et jamais mis
   dans une URL.
4. **Sélection** : un slug dont `cache/nodes/` a déjà le fichier (`nodePath`) n'est jamais demandé ; `--limit`
   borne le nombre de slugs absents demandés (essais).
5. **Réponse d'un nœud** : statut 200, sinon refusé (`not cached` pour 404, `http <code>` sinon) ; corps
   ≤ `MAX_NODE_BYTES`, JSON, enveloppe Zod `{ source: string, node: { slug: string } }` (le reste du nœud
   passe tel quel) et `node.slug === slug`, sinon refusé avec la raison. Accepté : écrit dans
   `<outDir>/pulled/nodes/<type>/<body>.json` au format disque du dépôt, `JSON.stringify(node, null, 2)` suivi
   d'un saut de ligne (`jsonText`, `src/cache.ts:829`).
6. **Validation** : `main([<outDir>/pulled, repoCacheDir, "--out-dir", outDir])` de
   `scripts/ci/pull-cache-validate.ts`, puis lecture de `new.txt`, `changed.txt`, `superseded.txt`,
   `tombstoned.txt`. `changed` est vide par construction (seuls les absents sont demandés) ; il est affiché pour
   rester lisible à côté de `pull-cache`.
7. **Écriture** : sans `--apply`, rien hors de `outDir`. Avec `--apply` et une validation passée, chaque slug de
   `new.txt` est copié de `<outDir>/pulled` vers `repoCacheDir/nodes/...` par `writeFile` avec `flag: "wx"`
   (un fichier apparu entre-temps est une erreur, jamais écrasé), mode 644. Validation échouée : aucune copie.
8. **Rapport** : sur la sortie standard et dans `<outDir>/report.json` ; il vérifie et affiche
   `listed = inRepo + new + superseded + tombstoned + refused + notFetched`, et liste chaque refus avec sa
   raison. Jamais le contenu d'un nœud dans le journal : slugs et raisons seulement.

## Critères d'acceptation
- [ ] Sans `--apply`, aucun fichier n'est créé ni modifié hors de `outDir` (empreinte du cache temporaire
      identique avant et après).
- [ ] Avec `--apply`, seuls les slugs de `new.txt` sont écrits, octet pour octet `JSON.stringify(node, null, 2)`
      + `\n` ; un fichier déjà présent à la destination n'est pas écrasé et le script sort en 1.
- [ ] Un slug déjà présent dans le cache du dépôt n'est jamais demandé (journal du `fetch` injecté).
- [ ] Une réponse redirigée, ou dont `response.url` a une autre origine, est refusée ; `--origin ...` ou toute
      option inconnue sort en 2 ; un fichier cible sans `ODYSSEY_PUBLIC_ORIGIN`, ou avec `http://` ou un chemin,
      sort en 2 avant tout `fetch`.
- [ ] 404, 500 (après une seule nouvelle tentative), délai dépassé, corps trop gros, corps non JSON, enveloppe
      sans `node`, `node.slug` différent du slug demandé : chacun est refusé avec sa raison, les autres slugs
      continuent.
- [ ] Un nœud qui échoue la validation (`nodePayloadSchema`, champ que le schéma retirerait) fait échouer le
      lot : sortie 1, rien de copié, même avec `--apply`.
- [ ] Un id de `quarantine` absent du dépôt est demandé comme les autres.
- [ ] L'égalité du rapport tient dans chaque test ; `report.json` existe ; `sleep` est appelé avec `delayMs`
      entre deux requêtes et aucune requête n'est concurrente.
- [ ] Un nœud committé quelconque de `cache/nodes/`, relu puis réécrit par la fonction de sérialisation du
      script, donne les mêmes octets.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/pull-public-nodes.test.ts` — `fetch` et `sleep` injectés (frontière externe), vrais dossiers
  temporaires, vrai `pull-cache-validate.ts` (on ne mocke pas ce qu'on possède) ; réponses construites à partir
  d'un nœud committé.
- intégration : 3.2, sur la vraie origine, en aperçu puis en `--apply`.

## Tier de risque
tier/2 — script hors `deploy/` et `.github/` ; il n'écrit dans `cache/` qu'avec `--apply`, par la validation
existante, et sans jamais écraser. Diff ≤ 300 lignes, tests compris.

## Notes d'implémentation
- Aucune dépendance nouvelle : `fetch` global de Node 20, `zod` déjà là. Exporter les fonctions nommées, pas
  d'export par défaut ; le point d'entrée suit le modèle `pathToFileURL(process.argv[1])` de
  `pull-cache-validate.ts`.
- Chaque `GET /node/<slug>` déclenche `imageService.warm` côté ami (mise en file des pochettes manquantes),
  comme toute visite : accepté, le délai entre requêtes reste poli.
- Pour viser une cible qui n'est plus dans `deploy/target.env` (dernier passage 5.1, après 4.1) :
  `git show a702ed88:deploy/target.env > <tmp>/old-target.env` puis `ODYSSEY_TARGET_FILE=<tmp>/old-target.env`.
  Le script ne connaît aucun hôte en dur.
- Commentaires en anglais, datés, qui disent pourquoi (l'API publique comme seule source, 2026-12-01).
```

### TRA-816 (3.2) — Ramener dans le dépôt les nœuds créés en prod, par l'API publique

```markdown
## Contexte
Ticket existant (projet P-TRA-11, In Progress, bloqué). Sa fiche précédente lançait `bash deploy/pull-cache.sh`,
qui lit l'ancien serveur par SSH : personne n'a cet accès (D-R4, fait du 2026-12-01). Il devient une tâche de
données : exécuter `scripts/pull-public-nodes.ts` (3.1) contre l'API publique de l'ancienne prod et ouvrir la
PR des nœuds ajoutés. Il ne demande ni `ssh-agent` ni Raphael. TRA-817 (traduction des nœuds rapatriés) en
dépend. Plan : docs/plans/sortie-dropcliff.md#partie-3 (D6, D8 ; risque R12).

## Portée
Fichiers créés par la PR : `cache/nodes/<type>/<body>.json`, ajouts uniquement.
Hors-scope explicite :
- Toute modification ou suppression d'un fichier existant de `cache/` ; aucune édition de nœud à la main.
- Tout code ; `l10n` (TRA-817) ; `_metrics` (facultatif, absent de l'API).

## Contrat
1. `git checkout main && git pull` ; 3.1 est mergé. Avant 4.1, `deploy/target.env` nomme l'ancienne prod :
   aucune variable à poser. Après 4.1 : `ODYSSEY_TARGET_FILE` vers `git show a702ed88:deploy/target.env`
   (note de 3.1).
2. Aperçu : `npx tsx scripts/pull-public-nodes.ts --out-dir <scratch>` ; relire le rapport (décomptes, refus).
3. `npx tsx scripts/pull-public-nodes.ts --apply --out-dir <scratch>`.
4. `npm run check` et `npm run audit:cache`.
5. Branche, commit conventionnel `chore(cache): …` avec `Refs TRA-816`, PR avec le rapport.

## Critères d'acceptation
- [ ] `cache/nodes/track/idioteque--radiohead.json` existe.
- [ ] Le diff de la PR ne contient que des ajouts sous `cache/nodes/` (`git diff --name-status main...` ne
      montre que des `A`, tous sous `cache/nodes/`).
- [ ] `npm run check` et `npm run audit:cache` sont verts.
- [ ] Le corps de la PR donne les décomptes `listed`, `inRepo`, `new`, `changed`, `superseded`, `tombstoned`,
      refusés, l'égalité du rapport, l'écart avec les 209 nœuds comptés le 2026-11-23 expliqué, et chaque slug
      refusé avec sa raison.

## Tests attendus
- aucun nouveau test : les contrôles ci-dessus, et `report.json` joint à la PR (ou collé).

## Tier de risque
tier/2 — données du cache : ajouts seulement, validés par `pull-cache-validate.ts` et l'audit.

## Notes d'implémentation
- Si la validation échoue sur un nœud, le lot entier est bloqué (règle de `pull-cache`) : ne pas corriger le
  fichier (interdit par `CLAUDE.md`), s'arrêter, rapporter le slug et le message, ouvrir un ticket de suite.
- Un refus `not cached` sur un slug listé par `data.json` signale un cache qui a bougé entre les deux requêtes :
  relancer une fois l'aperçu avant de conclure.
```

### TRA-886 (3.3) — Action de Raphael : amorcer les secrets et premier déploiement sur le nouveau serveur

```markdown
## Contexte
Le nouveau serveur a son nginx, son certificat et ses deux clés (2.6). Il lui manque le fichier env, la clé
APNs, le code, l'unité systemd et le cache. Rien ne vient de l'ancien serveur (D5, révisé le 2026-12-01) : le
fichier env est écrit par `bootstrap-env.sh` (2.4) depuis le `.env` local de Raphael, la clé APNs est neuve,
`/var/lib/track1-mobile` démarre vide (créé en 0700 par la provision), le cache est celui du dépôt après
TRA-816 (3.2). `deploy-server.sh` copie `cache/` quand `/opt/odyssey-music/cache/nodes` manque (l.81-82) : il
faut donc 3.2, 1.7 et 1.8 mergés et `main` à jour. Plan : docs/plans/sortie-dropcliff.md#partie-3 (D5, D6).
**Action de Raphael** : exige un poste avec `ssh-agent` et le `.env` local, son compte Apple Developer, `main`
à jour et propre (gardes l.34-43).

## Portée
Aucun fichier du dépôt (le `.env` local n'est pas versionné). Hors-scope explicite : `deploy/target.env` (4.1),
les topics `studio.ciree.*` (6.3).

## Contrat
1. Apple Developer → Certificates, Identifiers & Profiles → Keys : nouvelle clé avec le service APNs ;
   télécharger le `.p8` (une seule fois possible) ; noter Key ID et Team ID.
2. `.env` local : `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY_PATH` (chemin serveur documenté dans
   `docs/server.md`, 2.5), les topics actuels `APNS_TOPIC_PRODUCTION` / `APNS_TOPIC_PREVIEW` (changés en 6.3), et
   les `MOBILE_*` voulus ; les trois clés Gemini, Tavily, Firecrawl y sont déjà.
3. `scp` du `.p8` vers `APNS_PRIVATE_KEY_PATH` sur le nouveau serveur, puis `chmod 600`.
4. `ODYSSEY_TARGET_FILE=deploy/target.next.env bash deploy/bootstrap-env.sh` (aucun fichier distant : pas de
   `--force`).
5. `git checkout main && git pull` ; vérifier que la PR de TRA-816 est mergée.
6. `ODYSSEY_TARGET_FILE=deploy/target.next.env bash deploy/deploy-server.sh`.
7. `ODYSSEY_TARGET_FILE=deploy/target.next.env bash scripts/deploy-web.sh`.
8. Fumées : `curl -fsS https://track1.ciree.studio/api/odyssey/health`, `/api/odyssey/version`,
   `/api/odyssey/mobile/v1/catalog`, `/labs/odyssey/` ; ouvrir la page dans un navigateur, chercher un artiste.

## Critères d'acceptation
- [ ] `ssh root@track1.ciree.studio 'stat -c %a /etc/odyssey-music.env; grep -o "^[A-Z_]*=" /etc/odyssey-music.env'`
      : mode 600, les trois clés requises, les deux constantes, les variables APNs (noms seulement dans le
      ticket, jamais les valeurs).
- [ ] Le `.p8` existe au chemin nommé par `APNS_PRIVATE_KEY_PATH`, en 600 ; `/var/lib/track1-mobile` est en 0700.
- [ ] `/api/odyssey/health` rend `ok:true` ; `/api/odyssey/version` rend `git rev-parse HEAD` de `main`.
- [ ] `/api/odyssey/mobile/v1/catalog` répond 200 ; `/labs/odyssey/` affiche la page et la recherche répond.
- [ ] `curl -s https://track1.ciree.studio/api/odyssey/data.json | jq '(.nodes | length) + (.quarantine // [] | length)'`
      égale le nombre de fichiers de `cache/nodes/` sur `main` (à un nœud près si une matérialisation a eu
      lieu entre-temps).
- [ ] `ssh root@track1.ciree.studio 'systemctl is-active odyssey-server.service; journalctl -u odyssey-server -n 30'` :
      actif, aucune erreur APNs ni « registry unavailable ».
- [ ] Le script a confirmé la route nginx (grep récursif de 1.1) et le `/health` local.

## Tests attendus
- aucun en CI ; sorties des fumées dans le ticket.

## Tier de risque
tier/3 — mise en service d'une prod, secrets.

## Notes d'implémentation
- `deploy-server.sh` l.87 rapatrie le cache serveur dans le dépôt local avec `--ignore-existing` : sur un
  serveur neuf, rien ne revient ; vérifier `git status` propre après.
- Après 1.7 et 1.8, `/stream/` et `/resolve/` n'existent plus et yt-dlp n'est pas installé : ne pas les
  chercher dans les fumées.
- L'ancienne clé APNs reste chez l'ami ; elle ne nous sert plus. L'app native n'enregistre aucun jeton push :
  un store vide ne perd rien.
```

### TRA-887 (4.1) — Basculer `deploy/target.env` sur le nouveau serveur, garder l'ancien dans `deploy/target.legacy.env`

```markdown
## Contexte
Le nouveau serveur sert tout (3.6). Ce ticket fait du nouveau serveur la cible par défaut du dépôt : trois
lignes changent, et l'ancien serveur reste nommé dans un fichier distinct pour le dernier rapatriement (5.3).
C'est la preuve de D1 : changer de serveur est une PR de trois lignes. Plan :
docs/plans/sortie-dropcliff.md#partie-4.

## Portée
Fichiers à modifier :
- `deploy/target.env` — les valeurs de `deploy/target.next.env`
- `test/deploy-target.test.ts` — accepte un fichier `deploy/target.legacy.env` facultatif au même format et
  vérifie qu'il nomme un hôte différent de `target.env`
Fichiers à créer :
- `deploy/target.legacy.env` — les anciennes valeurs (`root@46.101.167.241`, `https://dropcliffs.com`,
  `/opt/dropcliffs/labs/odyssey`), commentaire d'en-tête : « ancien serveur, supprimé à la coupure (5.5) »
Fichiers à supprimer :
- `deploy/target.next.env`
Hors-scope explicite :
- Les workflows (4.4, 4.5), `src/config.ts` (4.2), les docs.

## Contrat
Après merge, `bash deploy/pull-cache.sh`, `bash deploy/deploy-server.sh`, `bash scripts/deploy-web.sh` et
`bash deploy/sync-genre-cache.sh` visent le nouveau serveur sans argument ; `ODYSSEY_TARGET_FILE=deploy/target.legacy.env`
vise l'ancien.

## Critères d'acceptation
- [ ] `deploy/target.env` nomme le nouveau serveur ; `deploy/target.legacy.env` nomme l'ancien ;
      `deploy/target.next.env` n'existe plus ; `test/deploy-target.test.ts` vérifie les trois faits.
- [ ] L'assertion d'absence de littéraux de `test/deploy-target.test.ts` tolère `deploy/target.legacy.env` et
      rien d'autre.
- [ ] Après merge, Raphael lance `bash deploy/deploy-server.sh` depuis `main` sans variable : la fumée finale du
      script vise `https://track1.ciree.studio/api/odyssey/health` et passe (lien du terminal dans la PR).
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/deploy-target.test.ts` adapté.
- intégration : le déploiement manuel ci-dessus.

## Tier de risque
tier/3 — `deploy/` ; c'est la bascule de prod du dépôt. Relecture humaine du diff (trois lignes).

## Notes d'implémentation
- Ne pas merger avant que 3.6 ait prouvé le nouveau serveur ; ne pas merger en même temps que 4.5 (R10).
```

### TRA-888 (4.2) — Pointer le user-agent MusicBrainz sur le nouveau domaine

```markdown
## Contexte
`src/config.ts:41` déclare `odyssey-music/0.1 ( https://dropcliffs.com/labs/odyssey )` comme user-agent par
défaut vers MusicBrainz, qui exige une URL de contact. Après 2.6, le domaine à nous existe. Ce ticket change la
constante et son test. Plan : docs/plans/sortie-dropcliff.md#partie-4.

## Portée
Fichiers à modifier :
- `src/config.ts` — l.41
- `test/musicbrainz-user-agent.test.ts` — l.11
Hors-scope explicite :
- La variable `MB_USER_AGENT` (surcharge existante, inchangée) ; `src/musicbrainz.ts`, `src/similar-artists.ts`.

## Contrat
Valeur par défaut : `odyssey-music/0.1 ( https://track1.ciree.studio/labs/odyssey )`. Le format
`<produit>/<version> ( <url> )` ne change pas.

## Critères d'acceptation
- [ ] Le défaut contient le nouveau domaine et plus `dropcliffs`.
- [ ] `MB_USER_AGENT` vide ou blanc retombe toujours sur le défaut (test existant).
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/musicbrainz-user-agent.test.ts`.
- intégration : aucune.

## Tier de risque
tier/2 — constante applicative.

## Notes d'implémentation
- Le domaine apparaît ici et dans `deploy/target.env` : accepté (D1), un user-agent n'est pas une adresse de
  déploiement. Ne pas lire `deploy/` depuis `src/`.
```

### TRA-889 (4.3) — Action de Raphael : `TRACK1_API_BASE_URL` sur le nouveau domaine, build TestFlight, vérification sur iPhone

```markdown
## Contexte
L'app iOS lit l'URL de l'API dans la variable d'Environment GitHub `TRACK1_API_BASE_URL` au moment de
l'archive (`ios/scripts/testflight.sh:63`) ; aucune ligne de code iOS ne change. Ce ticket produit la première
build qui parle au nouveau serveur. Plan : docs/plans/sortie-dropcliff.md#partie-4.
**Action de Raphael** : droits d'administration du dépôt GitHub et un iPhone avec TestFlight.

## Portée
Aucun fichier du dépôt. Hors-scope explicite : les identifiants de bundle (Partie 6).

## Contrat
1. GitHub → Settings → Environments → `testflight` → variable `TRACK1_API_BASE_URL` =
   `https://track1.ciree.studio/api/odyssey/mobile/v1`.
2. Lancer `ios-testflight` (`workflow_dispatch`, depuis `main`).
3. Installer la build depuis TestFlight ; ouvrir le catalogue, une fiche, un extrait, la recherche.

## Critères d'acceptation
- [ ] Le journal du job montre la vérification `plutil -extract Track1APIBaseURL` avec la nouvelle URL
      (`testflight.sh:76-79`).
- [ ] `ssh root@track1.ciree.studio 'tail -n 200 /var/log/nginx/access.log | grep /api/odyssey/mobile/v1'` montre les
      requêtes de l'iPhone pendant le test.
- [ ] Catalogue, fiche, extrait et recherche fonctionnent sur l'iPhone ; le numéro de build est noté dans le
      ticket.

## Tests attendus
- aucun en CI ; captures et numéro de build dans le ticket.

## Tier de risque
tier/3 — réglage de prod de l'app distribuée.

## Notes d'implémentation
- Le runner `ios` est unique : ne pas lancer deux `ios-testflight` à la fois.
- Cette build sera remplacée par celle de 6.3 (nouveaux identifiants) ; la faire quand même, elle valide le
  serveur.
```

### TRA-890 (4.4) — Ajouter l'input booléen `legacy` à `pull-cache.yml`

```markdown
## Contexte
Après 4.1, `pull-cache.yml` vise le nouveau serveur. Le dernier rapatriement (5.3) doit lire l'ancien, nommé
par `deploy/target.legacy.env`. Les tests interdisent toute valeur d'hôte dérivée d'un input texte ; un booléen
qui choisit entre deux fichiers committés respecte la règle. Plan : docs/plans/sortie-dropcliff.md#partie-4.

## Portée
Fichiers à modifier :
- `.github/workflows/pull-cache.yml` — input `legacy` (booléen, défaut `false`) ; l'étape `Read deployment
  target` lit `deploy/target.legacy.env` quand `legacy` est vrai ; `ODYSSEY_TARGET_FILE` posé en conséquence
  pour l'étape `bash deploy/pull-cache.sh`
- `test/pull-cache-workflow.test.ts` — nouveaux cas
- `test/sync-genre-cache-workflow.test.ts` — l'assertion d'identité de l'étape `Read deployment target` (1.2)
  tolère la variante de `pull-cache.yml` ou se limite aux deux autres workflows (choisir et commenter)
Hors-scope explicite :
- `deploy/pull-cache.sh`, `scripts/ci/pull-cache-pr.sh`, `deploy.yml`, `sync-genre-cache.yml`.

## Contrat
`inputs.legacy` booléen ; `ODYSSEY_TARGET_FILE` vaut `deploy/target.legacy.env` ou `deploy/target.env`, choisi
par un `if` shell sur une variable d'environnement, jamais par interpolation d'un input dans un `run:`. La PR
créée par `scripts/ci/pull-cache-pr.sh` reste identique.

## Critères d'acceptation
- [ ] L'input est booléen ; aucun `${{ inputs.legacy }}` dans un corps `run:` ; l'assertion « aucune input ne
      pilote le transfert » est précisée pour tolérer ce choix entre deux fichiers committés et rien d'autre.
- [ ] Le bloc shell, exécuté par le test, choisit le bon fichier pour `true` et `false`.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/pull-cache-workflow.test.ts`.
- intégration : 5.3.

## Tier de risque
tier/3 — `.github/`.

## Notes d'implémentation
- Supprimé en 5.5 avec `deploy/target.legacy.env`.
```

### TRA-891 (4.5) — Réactiver `deploy.yml`

```markdown
## Contexte
`deploy.yml` tourne déjà sur `ubuntu-latest` (1.3) mais est resté désactivé : son premier run depuis le
2026-10-24 déploie tout `main`, et il ne devait viser que le nouveau serveur, déjà déployé à la main avec le
même `main` (3.6) et désormais cible par défaut (4.1). Ce ticket le réactive. Plan :
docs/plans/sortie-dropcliff.md#partie-4 (D7, risque R10).

## Portée
Fichiers à modifier :
- `.github/workflows/enable-workflows.yml` — l.32 : ajouter `deploy.yml` ; commentaire mis à jour
- `test/native-ci-triggers.test.ts` — la liste réactivée passe à dix et n'exclut plus que `ios-testflight.yml`
Hors-scope explicite :
- `deploy.yml` lui-même, `sync-genre-cache.yml`, `top-up-genres.yml`.

## Contrat
`enable-workflows.yml` énumère `deploy.yml` ; `paths-ignore`, `concurrency` et les étapes de `deploy.yml` sont
inchangés (`test/main-push-paths.test.ts` les épingle).

## Critères d'acceptation
- [ ] Le run `deploy` déclenché par le merge de cette PR est vert et
      `https://track1.ciree.studio/api/odyssey/version` rend le SHA du merge.
- [ ] `test/native-ci-triggers.test.ts`, `test/main-push-paths.test.ts` passent.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : les fichiers cités.
- intégration : le run de déploiement du merge, lien dans la PR.

## Tier de risque
tier/3 — `.github/`, déploiement de prod.

## Notes d'implémentation
- Merger seul, un jour où Raphael peut regarder le run ; ne pas enchaîner avec un autre merge sur `main`.
- Si `enable-workflows` ne suffit pas, Raphael clique « Enable workflow » dans l'onglet Actions.
```

### TRA-892 (5.1) — Action de Raphael : prévenir l'ami et lui demander la redirection 308 à la date de coupure

```markdown
## Contexte
L'ancien serveur doit rester tel quel pendant le recouvrement, puis rediriger, puis être nettoyé. Rien de cela
n'est dans notre dépôt : c'est une demande à l'ami, formulée une fois, avec les trois moments. Plan :
docs/plans/sortie-dropcliff.md#partie-5 (décision D2, risque R5).
**Action de Raphael** : message à l'ami, à envoyer dès que 4.1 est mergé.

## Portée
Aucun fichier du dépôt.

## Contrat
Le message tient en trois points :
1. Maintenant : rien à changer ; `dropcliffs.com/api/odyssey/` et `/labs/odyssey/` doivent rester en place
   jusqu'à une date de coupure convenue (au plus tôt trois semaines après la build 4.3).
2. À la coupure : remplacer les deux `location` par `return 308 https://track1.ciree.studio$request_uri;` pendant 90
   jours, puis supprimer ; arrêter et désactiver `odyssey-server.service` ; supprimer `/opt/odyssey-music`,
   `/opt/odyssey-music-backups`, `/var/lib/track1-mobile`, `/etc/odyssey-music.env`, le fichier `.p8` et la
   clé CI de `/root/.ssh/authorized_keys` (empreinte fournie) ; le pont yt-dlp sur le port 18889 s'il ne
   servait qu'à nous.
3. Une question : qui a généré `DEPLOY_SSH_KEY` (pour la rotation 5.6).

## Critères d'acceptation
- [ ] Le message est envoyé ; sa date et le canal sont dans le ticket.
- [ ] La réponse (date de coupure acceptée, 308 oui/non, réponse à la question) est dans le ticket ; un
      refus de la 308 est noté comme tel (R5 assumé).

## Tests attendus
- aucun.

## Tier de risque
tier/3 — coordination sur la prod.

## Notes d'implémentation
- 308 plutôt que 301 : les anciens builds font des `POST` sur `/mobile/v1` ; 308 conserve la méthode.
```

### TRA-893 (5.2) — Action de Raphael : fenêtre de recouvrement, trois semaines minimum

```markdown
## Contexte
Les anciens builds TestFlight appellent `dropcliffs.com` ; TestFlight pousse la build 4.3 mais pas
instantanément. Les deux serveurs tournent en parallèle le temps que les testeurs passent. Plan :
docs/plans/sortie-dropcliff.md#partie-5 (risque R5).
**Action de Raphael** : un contrôle par semaine.

## Portée
Aucun fichier du dépôt.

## Contrat
Chaque semaine : App Store Connect → TestFlight → testeurs → version installée ; `ssh root@track1.ciree.studio 'grep -c
/api/odyssey/mobile/v1 /var/log/nginx/access.log'` pour voir le trafic mobile arriver. Fin de fenêtre : tous
les testeurs actifs sont sur la build 4.3 (ou 6.3) ou plus récente, ou quatre semaines se sont écoulées.

## Critères d'acceptation
- [ ] Le ticket contient une ligne par semaine : date, testeurs sur l'ancienne build, trafic mobile sur le
      nouveau serveur.
- [ ] La date de fin de fenêtre est fixée et communiquée à l'ami (5.1).

## Tests attendus
- aucun.

## Tier de risque
tier/2 — observation.

## Notes d'implémentation
- Les JIT créés par les anciens builds vont sur l'ancien serveur : c'est pour cela que 5.3 existe (R6).
```

### TRA-894 (5.3) — Action de Raphael : dernier rapatriement depuis l'ancien serveur et union vers le nouveau

```markdown
## Contexte
Pendant le recouvrement, les anciens builds ont pu matérialiser des nœuds sur l'ancien serveur. Avant la
coupure, ils reviennent dans le dépôt par le canal validé, puis l'union part vers le nouveau serveur par le
canal des migrations. Plan : docs/plans/sortie-dropcliff.md#partie-5 (décision D6, risque R6).
**Action de Raphael** : la CI (4.4) ou son Mac (D-R4) pour l'ancien serveur ; son Mac pour le nouveau.

## Portée
Fichiers modifiés par la PR que `pull-cache` ouvre : `cache/nodes/*` uniquement.

## Contrat
1. `curl -s https://dropcliffs.com/api/odyssey/data.json | jq '.nodes | length'` et la même commande sur le
   nouveau : noter les deux nombres.
2. `pull-cache` avec `legacy = true` et `apply = true` (ou `ODYSSEY_TARGET_FILE=deploy/target.legacy.env bash
   deploy/pull-cache.sh --apply` en local) ; relire la PR brouillon ouverte ; la passer en revue, merger.
3. `git pull` puis `bash deploy/sync-genre-cache.sh --apply` (vise le nouveau serveur par `deploy/target.env`).
4. Recompter les nœuds du nouveau serveur.

## Critères d'acceptation
- [ ] Le nombre de nœuds du nouveau serveur après l'étape 3 est supérieur ou égal à celui de l'ancien à
      l'étape 1.
- [ ] La PR de `pull-cache` ne contient que des nœuds nouveaux ou tombstonés (`pull-cache-validate.ts` refuse
      un nœud changé) ; les quatre nombres sont dans le ticket.
- [ ] `sync-genre-cache.sh --apply` finit par ses fumées `/health` et `/version` vertes sur le nouveau serveur.

## Tests attendus
- aucun en CI ; nombres et liens de PR dans le ticket.

## Tier de risque
tier/3 — écriture sur la prod.

## Notes d'implémentation
- `sync-genre-cache.sh` arrête puis relance `odyssey-server.service` sur la cible et garde une sauvegarde dans
  `/opt/odyssey-music-backups` : c'est le canal attendu, pas un `rsync` direct.
```

### TRA-895 (5.4) — Action de Raphael : coupure chez l'ami et vérification de la redirection

```markdown
## Contexte
Dernier contact de notre système avec l'ancien serveur. L'ami applique ce que 5.1 a demandé ; Raphael vérifie
depuis l'extérieur. Plan : docs/plans/sortie-dropcliff.md#partie-5.
**Action de Raphael** : coordination avec l'ami, à la date fixée en 5.2 et après 5.3.

## Portée
Aucun fichier du dépôt.

## Contrat
1. Confirmer à l'ami que 5.3 est fait et qu'il peut couper.
2. Après sa confirmation : `curl -sI https://dropcliffs.com/api/odyssey/health` et `curl -sI
   https://dropcliffs.com/labs/odyssey/`.
3. Si un appareil a encore une ancienne build : l'ouvrir, vérifier que le catalogue charge (via la 308).

## Critères d'acceptation
- [ ] Les deux `curl` rendent `308` avec un `Location` vers `https://track1.ciree.studio/...` (ou, si l'ami a refusé la
      redirection, un code 404/502 noté dans le ticket avec la date).
- [ ] L'ami confirme l'arrêt du service et la suppression des chemins listés en 5.1 ; sa confirmation est dans
      le ticket.
- [ ] `ssh root@track1.ciree.studio 'tail -n 50 /var/log/nginx/access.log'` montre toujours du trafic normal après la
      coupure.

## Tests attendus
- aucun.

## Tier de risque
tier/3 — coupure de prod.

## Notes d'implémentation
- Ne rien supprimer côté dépôt avant 5.5 : `deploy/target.legacy.env` sert encore à relire ce qui a été coupé.
```

### TRA-896 (5.5) — Nettoyer le dépôt : `target.legacy.env`, input `legacy`, ADR de sortie

```markdown
## Contexte
L'ancien serveur n'existe plus pour nous. Le dépôt retire ce qui le nommait encore et consigne la décision dans
un ADR. Plan : docs/plans/sortie-dropcliff.md#partie-5.

## Portée
Fichiers à supprimer :
- `deploy/target.legacy.env`
Fichiers à modifier :
- `.github/workflows/pull-cache.yml` — retirer l'input `legacy` et la branche de l'étape (4.4)
- `test/pull-cache-workflow.test.ts`, `test/deploy-target.test.ts` — retirer la tolérance au fichier legacy
- `docs/server.md` — section « migrer d'un serveur à l'autre » : le fichier legacy devient un exemple, plus un
  fichier présent
Fichiers à créer :
- `docs/adr/<date>-sortie-dropcliff.md` — contexte, décision (D1 à D6 en résumé), conséquences, liens vers ce
  plan et les tickets
Hors-scope explicite :
- `docs/plans/sortie-dropcliff.md` (reste tel quel, avec ses cases cochées).

## Contrat
Aucun nouveau contrat ; après merge, `grep -rn -E "dropcliffs|46\.101\.167\.241" deploy/ scripts/*.sh
.github/workflows src/ ios/ docs/track1-*.md docs/server.md` ne rend rien.

## Critères d'acceptation
- [ ] La commande `grep` ci-dessus ne rend rien (assertion ajoutée à `test/deploy-target.test.ts`, hors
      `docs/adr/`, `docs/plans/`, `mobile/`, `scripts/migrations/`, `scripts/proofs/`).
- [ ] `pull-cache.yml` n'a plus que l'input `apply` ; ses tests passent.
- [ ] L'ADR existe, en français, avec la date de la coupure.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : `test/deploy-target.test.ts`, `test/pull-cache-workflow.test.ts`.
- intégration : aucune.

## Tier de risque
tier/3 — `deploy/`, `.github/`.

## Notes d'implémentation
- `test/mobile/apns-sender.test.ts` garde ses topics littéraux `com.dropcliffs.*` : exclure ce fichier du
  `grep` et le dire dans l'ADR.
```

### TRA-897 (5.6) — Action de Raphael : rotation de la clé CI

```markdown
## Contexte
`DEPLOY_SSH_KEY` a une provenance inconnue (peut-être générée par l'ami) et sa moitié publique a vécu sur une
machine qui n'est plus la nôtre. Maintenant que l'ancien serveur est coupé, la clé est remplacée par une paire
que Raphael génère. Plan : docs/plans/sortie-dropcliff.md#partie-5 (décision D4).
**Action de Raphael** : poste avec `ssh-agent`, droits d'administration GitHub.

## Portée
Fichiers à modifier (PR de deux lignes ouverte par Raphael) :
- `deploy/server/authorized_keys` — ajouter la nouvelle clé publique CI (commentaire `odyssey-ci-deploy
  <date>`), retirer l'ancienne (`legacy`)

## Contrat
1. `ssh-keygen -t ed25519 -C odyssey-ci-deploy -f <chemin hors dépôt>` sans phrase de passe (clé de CI).
2. PR sur `deploy/server/authorized_keys` ; merge ; `bash deploy/provision-server.sh` (applique le fichier).
3. GitHub → Settings → Secrets → `DEPLOY_SSH_KEY` ← nouvelle clé privée.
4. Lancer `deploy` et `pull-cache` (sans `apply`) en `workflow_dispatch`.
5. Supprimer la clé privée du poste, ou la ranger dans le gestionnaire de mots de passe.

## Critères d'acceptation
- [ ] `ssh root@track1.ciree.studio 'cat /root/.ssh/authorized_keys'` contient la clé de Raphael et la nouvelle clé CI,
      et plus l'ancienne (comparer l'empreinte notée en 3.5).
- [ ] Les deux runs de l'étape 4 sont verts.
- [ ] La date de rotation est dans le ticket.

## Tests attendus
- aucun en CI ; liens des runs dans le ticket.

## Tier de risque
tier/3 — secrets de prod.

## Notes d'implémentation
- Ordre impératif : fichier committé et provision d'abord, secret ensuite, sinon la CI se retrouve sans accès
  entre les deux.
```

### TRA-898 (5.7) — Retirer `deploy/ci-runner/`

```markdown
## Contexte
`deploy/ci-runner/cloud-init.yaml` et `deploy/ci-runner/setup-runners.sh` décrivent les runners Linux
auto-hébergés sur Hetzner (TRA-650), éteints depuis le 2026-10-24 et abandonnés pour toujours (D-R5). Rien ne
les référence hors de ce plan. Ce ticket les supprime. Plan : docs/plans/sortie-dropcliff.md#partie-5.

## Portée
Fichiers à supprimer :
- `deploy/ci-runner/cloud-init.yaml`, `deploy/ci-runner/setup-runners.sh`
Fichiers à modifier :
- `docs/server.md` — si une phrase renvoie à `deploy/ci-runner/` comme modèle, la remplacer par
  `deploy/server/cloud-init.yaml`
Hors-scope explicite :
- `deploy/server/cloud-init.yaml` (2.1), qui s'en est inspiré et reste.
- Les workflows (1.3 a déjà retiré `self-hosted`).

## Contrat
Aucun. `grep -rn ci-runner` sur le dépôt (hors `docs/plans/`) ne rend rien.

## Critères d'acceptation
- [ ] Le dossier `deploy/ci-runner/` n'existe plus ; `grep -rn ci-runner --exclude-dir=docs/plans .` ne rend
      rien (assertion ajoutée à `test/docs-server-runbook.test.ts`).
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : l'assertion d'absence.
- intégration : aucune.

## Tier de risque
tier/3 — `deploy/`.

## Notes d'implémentation
- Attendre que 2.1 soit mergé : son auteur s'inspire du fichier supprimé ici.
```

### TRA-899 (5.8) — Action de Raphael : supprimer la machine des runners Hetzner et désinscrire les runners dans GitHub

```markdown
## Contexte
La machine Hetzner des huit runners Linux (`204.168.164.223`, clé `~/.ssh/odyssey-ci`) coûte chaque mois et
reste enregistrée dans le dépôt GitHub comme runners hors ligne. Plus aucun workflow ne la cible après 1.3.
Plan : docs/plans/sortie-dropcliff.md#partie-5 (D-R5).
**Action de Raphael** : console Hetzner (projet des runners) et réglages GitHub du dépôt.

## Portée
Aucun fichier du dépôt.

## Contrat
1. GitHub → Settings → Actions → Runners : supprimer les huit runners `odyssey-linux-N` (hors ligne).
2. Hetzner Cloud → projet des runners : supprimer le serveur `204.168.164.223` et ses sauvegardes ; ne pas
   toucher au projet du serveur Odyssey (2.6).
3. Supprimer la clé `~/.ssh/odyssey-ci` du Mac (ou l'archiver dans le gestionnaire de mots de passe).

## Critères d'acceptation
- [ ] La page Runners du dépôt est vide ; la facture Hetzner du mois suivant ne contient plus la machine.
- [ ] La date et la capture (sans identifiants) sont dans le ticket.

## Tests attendus
- aucun.

## Tier de risque
tier/3 — suppression d'infrastructure.

## Notes d'implémentation
- Faire après 1.3 (plus aucun workflow ne cite `self-hosted`) ; indépendant de tout le reste du plan.
```
### TRA-900 (6.1) — Action de Raphael : App IDs, app App Store Connect, profil et secrets pour les nouveaux identifiants

```markdown
## Contexte
Renommer les identifiants de bundle (D-R3) commence côté Apple : sans App ID ni profil, 6.2 ne peut pas
être archivé. Le compte Apple Developer est à Raphael. Plan : docs/plans/sortie-dropcliff.md#partie-6.
**Action de Raphael** : compte Apple Developer, droits d'administration GitHub.

## Portée
Aucun fichier du dépôt (les secrets et variables sont dans l'Environment GitHub `testflight`).

## Contrat
1. developer.apple.com → Identifiers : trois App IDs explicites `studio.ciree.track1`, `.development`,
   `.preview`, capacité Push Notifications sur les trois.
2. App Store Connect : nouvelle app Track1 sur `studio.ciree.track1`.
3. Profils : un profil de distribution App Store pour `studio.ciree.track1` ; en base64 dans le secret
   `IOS_APPSTORE_PROFILE_BASE64` ; son nom dans la variable `TRACK1_APPSTORE_PROFILE_NAME`.
4. La clé APNs `.p8` existante est une clé d'équipe : rien à changer.

## Critères d'acceptation
- [ ] Les trois App IDs existent avec Push Notifications ; l'app App Store Connect existe ; captures dans le
      ticket (sans identifiants de compte).
- [ ] Le secret et la variable de l'Environment `testflight` sont mis à jour (date dans le ticket) ; les quatre
      autres secrets et deux variables listés par `test/ios-testflight-workflow.test.ts` sont inchangés.

## Tests attendus
- aucun.

## Tier de risque
tier/3 — identité de l'app, secrets.

## Notes d'implémentation
- Les cibles de test (`.tests`, `.uitests`) n'ont pas besoin d'App ID : elles tournent sur simulateur.
```

### TRA-901 (6.2) — Renommer les identifiants de bundle dans `ios/`, les scripts, les tests et les docs

```markdown
## Contexte
Les identifiants `com.dropcliffs.track1*` sont écrits dans trois xcconfig, le `project.pbxproj` (cibles de
test), trois scripts, trois tests et deux docs. Ce ticket les remplace par `studio.ciree.track1*` (D-R3), et rien
d'autre : un seul type de changement. Plan : docs/plans/sortie-dropcliff.md#partie-6 (décision D-R3).

## Portée
Fichiers à modifier :
- `ios/Configurations/Development.xcconfig`, `Preview.xcconfig`, `Production.xcconfig` — l.3
- `ios/Track1.xcodeproj/project.pbxproj` — l.380-385 (identifiants des cibles `.tests` et `.uitests`)
- `ios/scripts/testflight.sh` — l.17 ; `ios/scripts/archive.sh` — l.16 ; `ios/scripts/check.sh` — l.635
- `test/ios-testflight.test.ts` — l.42, l.101 ; `test/ios-archive.test.ts` — l.101, l.241-242 ;
  `test/ios-check.test.ts` — l.1142-1153
- `docs/track1-testflight.md` — l.44, 52, 89, 353, 390, 403 ; `docs/track1-builds.md` — l.197-199
Hors-scope explicite :
- `src/env.ts` (1.4 l'a rendu indépendant), `test/mobile/apns-sender.test.ts` (littéraux de test, valides).
- Tout autre réglage de `project.pbxproj` ; `mobile/`.

## Contrat
`PRODUCT_BUNDLE_IDENTIFIER = studio.ciree.track1` (Production), `studio.ciree.track1.development`,
`studio.ciree.track1.preview` ; cibles de test `<même id>.tests` et `.uitests` ; `testflight.sh:17` =
`studio.ciree.track1`, `archive.sh:16` = `studio.ciree.track1.preview`, `check.sh:635` = préfixe `studio.ciree.track1.`.

## Critères d'acceptation
- [ ] `grep -rn "com.dropcliffs" ios/ test/ docs/track1-testflight.md docs/track1-builds.md` ne rend que
      `test/mobile/apns-sender.test.ts`.
- [ ] `test/ios-testflight.test.ts` (« signs the app target only… », qui lit les xcconfig et le pbxproj)
      vérifie que les six identifiants partagent `studio.ciree.track1`.
- [ ] `ios-check` est vert sur le runner Mac (compilation et tests unitaires) ; `test/ios-archive.test.ts`
      « keeps hosts out of the repository » passe.
- [ ] `npm run check` est vert.

## Tests attendus
- unitaire : les trois tests iOS cités, adaptés.
- intégration : `ios-check` en CI.

## Tier de risque
tier/2 — identité de l'app ; Raphael relit le diff (une dizaine de lignes).

## Notes d'implémentation
- Un seul runner `ios` : ouvrir la PR en brouillon, la passer prête quand le runner est libre.
- Ne pas toucher à `TRACK1_API_BASE_URL` ni aux domaines `track1.example` des xcconfig.
```

### TRA-902 (6.3) — Action de Raphael : topics APNs sur le nouveau serveur, nouvelle build TestFlight, testeurs réinvités

```markdown
## Contexte
Avec 1.4, le serveur accepte n'importe quel couple de topics bien formé ; avec 6.2, l'app porte les nouveaux
identifiants. Il reste à aligner le fichier env du nouveau serveur et à publier la build sur la nouvelle app
TestFlight. Plan : docs/plans/sortie-dropcliff.md#partie-6.
**Action de Raphael** : `ssh-agent`, App Store Connect, droits GitHub.

## Portée
Aucun fichier du dépôt.

## Contrat
1. `ssh root@track1.ciree.studio` : dans `/etc/odyssey-music.env`, `APNS_TOPIC_PRODUCTION=studio.ciree.track1` et
   `APNS_TOPIC_PREVIEW=studio.ciree.track1.preview` ; `systemctl restart odyssey-server.service` ; `journalctl -u
   odyssey-server -n 50`.
2. Lancer `ios-testflight` depuis `main` (6.2 mergé).
3. App Store Connect → nouvelle app → TestFlight : inviter les testeurs ; installer ; ouvrir l'app.

## Critères d'acceptation
- [ ] Le journal ne montre aucune erreur de configuration APNs ; `/api/odyssey/health` répond.
- [ ] Le job `ios-testflight` est vert et sa vérification `codesign` montre `studio.ciree.track1`.
- [ ] Les testeurs sont invités sur la nouvelle app ; l'ancienne app TestFlight est marquée obsolète dans le
      ticket (pas supprimée tant que 5.4 n'est pas fait).

## Tests attendus
- aucun en CI.

## Tier de risque
tier/3 — réglage de prod.

## Notes d'implémentation
- Les entrées du store APNs copiées en 3.5 portent l'ancien topic : l'app native n'enregistre rien aujourd'hui,
  elles sont inertes ; les laisser.
```

