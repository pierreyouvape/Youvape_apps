-- Colis retiré du bordereau de dépôt (30/11/2026).
--
-- Une commande annulée après son étiquette : le colis ne part pas, mais
-- l'étiquette ne s'annule pas toujours (Mondial Relay n'a pas d'API
-- d'annulation). Sans ce marqueur, elle partait sur le prochain bordereau et le
-- chauffeur signait pour un colis absent (commande 1280996).
--
-- Réversible : « Remettre dans le bordereau » vide les trois colonnes.
-- À appliquer AVANT le code : bordereauModel.listPending lit la colonne.

ALTER TABLE shipment_labels
  ADD COLUMN IF NOT EXISTS deposit_excluded_at     TIMESTAMP,
  ADD COLUMN IF NOT EXISTS deposit_excluded_by     INTEGER REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS deposit_excluded_reason TEXT;
