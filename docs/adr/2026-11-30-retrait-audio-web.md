# 2026-11-30 Retrait de l'audio web

> Remplace [2026-05-19 Stream Bridge](2026-05-19-stream-bridge.md).

## Contexte

Le pont de streaming décrit par l'ADR du 2026-05-19 reposait sur un pont yt-dlp qui vit hors du dépôt, joint par un réseau propre à chaque déploiement. Le serveur téléchargeait l'audio via ce pont, le gardait en cache disque et le servait avec prise en charge des requêtes Range pour le lecteur des pages de morceau.

La décision D-R6 du plan `sortie-dropcliff` (partie 1) retire l'audio de la page web. Le lecteur a déjà quitté `web/` (TRA-873) et les endpoints qui l'alimentaient quittent `src/` (TRA-874). Il restait l'outillage de déploiement, qui installait et préparait des dépendances que plus aucun code n'appelle.

## Décision

L'audio web est retiré dans son ensemble, sans remplacement côté serveur. Les scripts de déploiement n'installent plus rien pour lui et ne le mentionnent plus.

## Conséquences

Sont retirés :

- les endpoints `/stream/` et `/resolve/` ;
- les installations de `yt-dlp` et de `ffmpeg` par `deploy/deploy-server.sh` ;
- le répertoire `stream-cache` (création dans `deploy/deploy-server.sh`) et la variable `STREAM_CACHE_DIR` (`deploy/bootstrap-env.sh`, harnais de contrat mobile de `ios/scripts/check.sh` et `test/ios-check.test.ts`) ;
- le sidecar `cache/youtube/` : l'empreinte de `deploy/sync-genre-cache.sh` ne l'exclut plus, puisqu'il n'existe plus. Le calcul de l'empreinte est inchangé pour le reste, y compris l'exclusion du sidecar `links/`.

`/etc/odyssey-music.env` ne reçoit plus que deux constantes, `ODYSSEY_CACHE_DIR` et `PORT`, en plus des clés d'API.

Un test (`test/scoped-slugs-deploy-flag.test.ts`) échoue si `yt-dlp`, `ffmpeg`, `stream-cache`, `STREAM_CACHE` ou `youtube` réapparaissent dans `deploy/`, `ios/scripts/check.sh` ou `test/ios-check.test.ts`.

Hors de ce changement : les serveurs déjà déployés gardent les binaires `yt-dlp` et `ffmpeg` et le répertoire `/opt/odyssey-music/stream-cache` installés par les déploiements précédents. Les scripts ne les désinstallent pas ; le nettoyage d'un hôte existant est une opération manuelle, hors du périmètre de ce ticket (TRA-875).
