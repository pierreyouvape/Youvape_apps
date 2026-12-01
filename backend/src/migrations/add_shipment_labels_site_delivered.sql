-- Passage en « Livrée » par l'app après la coupure de BMS (02/12/2026,
-- logistiqueDeliveredService) : chaque étiquette n'est tranchée qu'une fois.
--   site_delivered_status : NULL = pas encore envoyée, 'sent' = Livrée (ou déjà Livrée),
--                           'error' = refus du site, alerte envoyée, jamais renvoyée seule.
ALTER TABLE shipment_labels
  ADD COLUMN IF NOT EXISTS site_delivered_status VARCHAR(16),
  ADD COLUMN IF NOT EXISTS site_delivered_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS site_delivered_error  TEXT;
