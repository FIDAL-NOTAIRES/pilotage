-- PILOTAGE — table unique (29/12/2026).
-- Le serveur crée cette table de lui-même à son premier appel. Ce script ne sert que si cette création automatique
-- est refusée : il se joue alors UNE FOIS dans l'éditeur SQL de Neon, sur la même base que SUIVI.
-- Une ligne par sujet (sa fiche entière : textes, étape, contacts, échéance, annotations, date de revue) et une ligne
-- « _plan » (les cadres et leur ordre, le point de situation, le calendrier). Aucun de ces textes n'est dans le dépôt.

CREATE TABLE IF NOT EXISTS pilotage_sujet (
  id      text PRIMARY KEY,                      -- identifiant du sujet (minuscules, sans accents, tirets), ou « _plan »
  donnees jsonb NOT NULL DEFAULT '{}'::jsonb,
  maj_le  timestamptz NOT NULL DEFAULT now()
);
