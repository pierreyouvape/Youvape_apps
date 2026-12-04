-- Réception du site à plusieurs (PDA + PC), 03/12/2026.
--
-- 1. Une PART par (réception, ligne, personne). Chacun n'écrit que la sienne, en
--    valeur absolue : deux appareils ne s'écrasent plus jamais, et deux personnes
--    peuvent compter le même produit (il arrive dans plusieurs cartons).
--    reception_counts.units_counted reste le TOTAL de la ligne (somme des parts),
--    tenu à jour dans la même transaction.
--    units_sent = pièces de la part déjà prises dans un mouvement d'entrée en
--    stock (envoyé ou en cours) : la part ne descend jamais en dessous.
--
-- 2. Les MOUVEMENTS d'entrée au stock du site (« Envoyer mes lignes », puis la
--    validation pour le reste). Posé en `sending` AVANT l'appel au site, avec un
--    identifiant stable (rcpt-mv-<id>) : un renvoi après une coupure répond
--    « already » côté site, rien n'entre deux fois. purchase_order_items.units_received
--    n'avance qu'au passage en `sent`.
--    Pas de clé étrangère sur la ligne : la trace d'une entrée en stock ne doit
--    pas disparaître avec une ligne de commande.

CREATE TABLE IF NOT EXISTS reception_count_parts (
  session_id             INTEGER NOT NULL REFERENCES reception_sessions(id) ON DELETE CASCADE,
  purchase_order_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
  user_id                INTEGER NOT NULL REFERENCES users(id),
  units_counted          INTEGER NOT NULL DEFAULT 0 CHECK (units_counted >= 0),
  units_sent             INTEGER NOT NULL DEFAULT 0 CHECK (units_sent >= 0),
  updated_at             TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (session_id, purchase_order_item_id, user_id),
  CONSTRAINT reception_count_parts_sent_le_counted CHECK (units_sent <= units_counted)
);

CREATE TABLE IF NOT EXISTS reception_stock_moves (
  id                     SERIAL PRIMARY KEY,
  session_id             INTEGER NOT NULL REFERENCES reception_sessions(id),
  purchase_order_item_id INTEGER NOT NULL,
  user_id                INTEGER REFERENCES users(id),   -- à qui est la part
  sent_by                INTEGER REFERENCES users(id),   -- qui a lancé l'envoi
  sku                    VARCHAR(100),
  product_name           TEXT,
  qty                    INTEGER NOT NULL CHECK (qty > 0),
  status                 VARCHAR(10) NOT NULL DEFAULT 'sending'
                         CHECK (status IN ('sending', 'sent', 'error')),
  error                  TEXT,
  stock_after            INTEGER,
  created_at             TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  sent_at                TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_reception_stock_moves_session ON reception_stock_moves (session_id, status);

-- Reprise : le comptage des réceptions ouvertes devient la part de qui les a ouvertes.
INSERT INTO reception_count_parts (session_id, purchase_order_item_id, user_id, units_counted)
SELECT c.session_id, c.purchase_order_item_id, s.started_by, c.units_counted
  FROM reception_counts c
  JOIN reception_sessions s ON s.id = c.session_id
 WHERE s.status = 'counting' AND c.units_counted > 0 AND s.started_by IS NOT NULL
ON CONFLICT DO NOTHING;
