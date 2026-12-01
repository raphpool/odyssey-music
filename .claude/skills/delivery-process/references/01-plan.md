# Phase 1 — Planning

**Agent :** `planner` (Fable 5.1, effort xhigh pour le premier jet, high pour une
mise à jour) · **Fréquence :** 1 fois par *partie*, jamais par tâche ·
**Sortie :** un fichier de plan + des tickets Linear autoportants.

## Préconditions
- Un brief existe (objectif produit, contrainte, deadline). Sinon : demande-le.
- Le repo est accessible en lecture.
- Le dispatcher a désigné **au plus un** plan modèle court (< 50 Ko) dans
  `docs/plans/` pour le format. Sans modèle désigné, le gabarit ci-dessous suffit.

## Étapes

### 1. Cartographier avant d'écrire
Lance l'agent `Explore` (pas toi) avec une question précise : « où vivent
les X, quelles conventions, quels tests existants sur Y ». Tu récupères une
note d'archi de 20 lignes max. Tu n'ouvres aucun fichier toi-même à ce stade,
sauf le plan modèle désigné par le dispatcher. Les plans de plus de 50 Ko
(`track1-mobile-linear.md`, `track1-native-ios-linear.md`, `graph-integrity.md`…)
ne sont jamais lus : ils coûtent plus de contexte que le plan à écrire.

### 2. Écrire le plan par partie
Dans `docs/plans/<slug>.md`, en français, dans cet ordre :

```markdown
# <Projet>
## Problème
## Non-buts            # ce qu'on ne fait PAS dans ce projet
## Décisions d'archi   # 3 à 6 décisions, chacune avec son alternative rejetée
## Découpage
### Partie 1 — <nom>   # une partie = un incrément livrable et testable
- [ ] TRA-? <tâche>
## Risques             # ce qui peut casser en prod, et le garde-fou
## Critères de sortie  # comment on sait que le projet est fini
## Fiches
### Partie 1 — <nom>   # une fiche par tâche, au format ticket-template.md
```

Le fichier s'écrit **par partie**, jamais d'un seul bloc, sur la branche de
plan (celle du brief, sinon `claude/plan-<slug>` depuis `origin/main`) :
1. L'en-tête, Problème, Non-buts, Décisions, Découpage, Risques et Critères de
   sortie → **un commit** `docs(plans): <slug> — squelette` et un push.
2. Puis la section de fiches de la partie 1 → **un commit** et un push ; puis
   la partie 2, et ainsi de suite. Raphael voit le plan avancer et peut réagir
   aux décisions avant que les 30 fiches ne soient écrites.

Règles de découpage :
- Une **partie** = un incrément qui peut être mergé et déployé sans casser
  l'existant. Si une partie n'est pas déployable seule, elle est mal découpée.
- Une **tâche** = ~1 à 4 h d'implémentation, < 300 lignes de diff attendues,
  un seul type de changement (pas « migration + UI + API » dans un ticket).
- Ordonne les tâches par dépendance. Marque explicitement les tâches
  parallélisables : ce sont elles qui tourneront en worktrees simultanés.

### 3. Gate humain — obligatoire
Présente le plan à Raphael et **arrête-toi**. Aucun ticket n'est créé avant
validation explicite. C'est le seul point du process où on paie un aller-retour
humain, et c'est le moins cher de tous.

Quand Raphael renvoie des décisions, le dispatcher relance le planner en
effort `high`. La mise à jour se fait par `Edit` ciblés sur les sections
touchées (une décision, une fiche, une ligne du découpage), **jamais** par
réécriture complète du fichier, puis un commit et un push.

### 4. Créer dans Linear
Après validation seulement, via le MCP Linear :
- 1 **Project** Linear = le projet, avec le lien vers `docs/plans/<slug>.md`
- 1 **Project Milestone** = une partie
- 1 **Issue** = une tâche, rattachée à son milestone

Chaque issue est écrite selon `ticket-template.md` et doit être **autoportante** :
un agent qui ne lit que ce ticket doit pouvoir implémenter sans poser de question.
Le test : relis le ticket en te demandant « qu'est-ce qui manque pour coder ça
sans ouvrir le plan ». Ce qui manque, ajoute-le.

Labels obligatoires sur chaque issue : `tier/1`, `tier/2` ou `tier/3`
(voir `tiers.md`), et l'estimate en points.

### 5. Rendre
Retourne : URL du projet Linear, liste des tickets créés avec leur tier,
et l'ordre d'attaque recommandé.

## Économie de tokens
- Un seul run de planning par partie. Ne re-planifie pas à chaque ticket.
- Le plan est le seul document long du process. Tout le reste (tickets, PR)
  y renvoie par lien au lieu de le recopier.
- N'écris jamais de code en phase de planning, même « pour illustrer ».
  Une signature de fonction ou un contrat de type suffit.
- Ne lis jamais un plan existant de plus de 50 Ko, ne réécris jamais un plan
  en entier : un `Edit` ciblé coûte quelques centaines de tokens, une
  réécriture en coûte 30 000 et 15 minutes.
