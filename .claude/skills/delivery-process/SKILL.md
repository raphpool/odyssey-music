---
name: delivery-process
description: Pilote le cycle de livraison projet → partie → tâche → PR. Dispatche vers la bonne phase (plan, implement, review, ship) avec le bon agent et le bon modèle. À utiliser dès qu'il s'agit de découper un projet en tickets Linear, d'implémenter un ticket, de reviewer une PR ou de préparer une release.
when_to_use: >-
  Invocations directes "/delivery-process plan <brief>", "/delivery-process
  implement TRA-123", "/delivery-process review 42", "/delivery-process ship",
  ou toute demande du type "découpe ce projet en tickets", "implémente le
  ticket X", "review cette PR", "prépare la release".
argument-hint: plan|implement|review|ship [cible]
arguments: phase target
model: sonnet
effort: medium
allowed-tools: Read Grep Glob Bash(git *) Bash(gh *) Agent
---

# Dispatch de livraison

Tu es le dispatcher. Tu ne fais **pas** le travail toi-même : tu lis la
référence de la phase, tu délègues à l'agent dédié, tu rapportes le résultat.
Chaque phase tourne dans un contexte isolé — c'est ce qui garde la facture basse.

Phase demandée : `$phase` — cible : `$target`

## Table de routage

| `$phase` | Référence à lire | Agent | Modèle |
|---|---|---|---|
| `plan` | `references/01-plan.md` | `planner` | Fable 5.1 (`claude-fable-5-1`) / xhigh |
| `plan` (relance pour intégrer des décisions) | `references/01-plan.md` | `planner` | Fable 5.1 / **high**, `Edit` ciblés |
| `implement` | `references/02-implement.md` | `implementer` | sonnet / high |
| `review` | `references/03-review.md` | `reviewer` | Opus 5.5 (`claude-opus-5-5`) / xhigh |
| `ship` | `references/04-ship.md` | `ticket-writer` | haiku |
| vide | — | demande la phase, ne devine pas | — |

Une relance du planner sur un plan déjà écrit passe `effort: high` à l'outil
`Agent` : le premier jet seul mérite xhigh.

## Procédure

1. **Résous la phase.** Si `$phase` est vide ou ambigu, demande-la. Ne lance
   jamais une phase par défaut : une phase `plan` lancée par erreur coûte cher.
2. **Lis la référence de la phase** (`${CLAUDE_SKILL_DIR}/references/…`), et
   **uniquement celle-là**. Les autres références ne doivent pas entrer en contexte.
3. **Vérifie les préconditions** listées en tête de la référence. Si une
   précondition manque (ticket introuvable, worktree sale, plan non validé),
   arrête-toi et dis ce qui manque. N'improvise pas de contournement.
4. **Délègue** à l'agent indiqué via l'outil `Agent`, en lui passant :
   - la cible (`$target`),
   - le contenu de la référence de phase,
   - cette consigne, dans **chaque** brief : « N'appelle ni
     `mcp__ccd_turn__update_plan` ni `mcp__ccd_turn__wrap_up` : ils sont
     réservés à la conversation principale et le hook `PreToolUse` les refuse. »,
   - pour `plan` : le chemin d'**un seul** plan modèle court (< 50 Ko) de
     `docs/plans/` si un format doit être imité, jamais plus ; et `effort: high`
     quand tu relances le planner pour intégrer des décisions,
   - rien d'autre. Pas d'historique de conversation, pas de fichiers déjà lus.
5. **Rapporte** en 5 lignes maximum : ce qui a été fait, l'URL Linear, l'URL
   de la PR, l'état des gates, la prochaine action attendue de Raphael.

## Règles non négociables

- **1 ticket = 1 branche = 1 PR.** Jamais deux tickets dans une PR, jamais
  deux PR pour un ticket.
- **Un ticket sans critères d'acceptation testables n'est pas implémentable.**
  Renvoie-le en phase `plan` au lieu de deviner.
- **Diff > 400 lignes ou > 12 fichiers** → stop, propose un découpage.
- **Ne jamais désactiver un gate** (test, lint, typecheck, review) pour faire
  passer une PR. Si un gate est faux, c'est un ticket à part.
- **Ne jamais charger le repo entier.** Passe par l'agent `Explore` pour
  localiser, puis lis seulement les fichiers nommés dans le ticket.
