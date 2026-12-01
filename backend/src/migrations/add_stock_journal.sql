-- ============================================================================
-- Journal des mouvements de stock (fiche produit › « Mouvements de stock »)
-- 01/12/2026 — sortie de BMS
-- ============================================================================
-- Deux tables, lues ensemble par la fiche produit, une déclinaison à la fois :
--
-- stock_movements : les mouvements PHYSIQUES (expédition, réception, retour,
--   inventaire, PDA, prélèvement, transfert…). Tant que BMS tourne, recopiés de
--   son journal (`/v2/stock-movements`) toutes les 5 min, sans les mouvements
--   parasites (installation de BMS les 08-09/10/2025, régularisation du 19/11/2026).
--   Après la coupure de BMS (app_config.bms_cut_at), écrits par l'app
--   (source = 'app', stockJournalService.recordMovement).
--   physical_after = stock physique après le mouvement. = bms_new_qty, corrigé
--   des parasites écartés (sans eux, la chaîne garderait leur trou).
--
-- stock_reservation_events : le RÉSERVÉ, par commande et par SKU.
--   payee   +N  la commande entre dans la liste « à expédier » (date = paiement)
--   liberee −N  elle en sort sans étiquette (annulée, remboursée…)
--   expediee −N son expédition est sortie du stock (même instant que le mouvement)
--   expediee_sans_mouvement −N étiquette faite depuis 24 h, aucune sortie de stock
--   Réservé d'un produit à un instant = somme des qty_delta jusqu'à cet instant.
--   Disponible = physique − réservé. Suivi depuis app_config.stock_reserved_since
--   (posée au premier passage) : avant, colonnes vides.
--
-- À appliquer AVANT le code :
--   docker exec -i youvape_postgres psql -U youvape -d youvape_db \
--     < backend/src/migrations/add_stock_journal.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS stock_movements (
  id              BIGSERIAL PRIMARY KEY,
  source          VARCHAR(10) NOT NULL DEFAULT 'bms' CHECK (source IN ('bms', 'app')),
  bms_id          BIGINT UNIQUE,                   -- NULL pour un mouvement écrit par l'app
  bms_product_id  INTEGER,
  product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
  sku             VARCHAR(100),
  created_at      TIMESTAMP NOT NULL,              -- heure de Paris, comme orders
  qty             INTEGER NOT NULL CHECK (qty <> 0), -- signé : + entrée, − sortie
  physical_after  INTEGER,
  bms_new_qty     INTEGER,
  bms_category    VARCHAR(30),
  kind            VARCHAR(30) NOT NULL,
  label           VARCHAR(120) NOT NULL,
  wave_id         INTEGER,                         -- prélèvement d'une vague (après la coupure)
  order_number    VARCHAR(20),
  reference       VARCHAR(60),
  supplier        VARCHAR(120),
  person          VARCHAR(120),
  comment         TEXT,
  bms_user_id     INTEGER,
  warehouse_id    INTEGER,
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_movements_product
  ON stock_movements (product_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_sku ON stock_movements (sku);
CREATE INDEX IF NOT EXISTS idx_stock_movements_order
  ON stock_movements (order_number) WHERE order_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_movements_unresolved
  ON stock_movements (sku) WHERE product_id IS NULL;

CREATE TABLE IF NOT EXISTS stock_reservation_events (
  id            BIGSERIAL PRIMARY KEY,
  order_number  VARCHAR(20) NOT NULL,
  sku           VARCHAR(100) NOT NULL,
  product_id    INTEGER REFERENCES products(id) ON DELETE SET NULL,
  qty_delta     INTEGER NOT NULL CHECK (qty_delta <> 0),
  kind          VARCHAR(30) NOT NULL
                CHECK (kind IN ('payee', 'liberee', 'expediee', 'expediee_sans_mouvement', 'preleve', 'remise')),
  event_at      TIMESTAMP NOT NULL,                -- heure de Paris
  movement_id   BIGINT REFERENCES stock_movements(id) ON DELETE SET NULL,
  initial       BOOLEAN NOT NULL DEFAULT FALSE,    -- photo du premier passage
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_reservation_events_product
  ON stock_reservation_events (product_id, event_at);
CREATE INDEX IF NOT EXISTS idx_stock_reservation_events_order
  ON stock_reservation_events (order_number, sku);
CREATE INDEX IF NOT EXISTS idx_stock_movements_wave
  ON stock_movements (wave_id, sku) WHERE wave_id IS NOT NULL;

-- Après la coupure : les pièces prélevées d'une vague, attribuées aux commandes
-- de la vague (dans l'ordre de la vague, au plus ce que chacune attend).
-- Le physique baisse au prélèvement ; le réservé de la commande tombe au même
-- instant (évènement 'preleve'). Au packing, rien ne bouge : la ligne de la
-- vague affiche les commandes étiquetées. Commande retirée de la vague / vague
-- annulée sans étiquette : « Remis en rayon » (returned_at), réservé rendu ('remise').
CREATE TABLE IF NOT EXISTS stock_picking_allocations (
  id                 BIGSERIAL PRIMARY KEY,
  movement_id        BIGINT NOT NULL REFERENCES stock_movements(id) ON DELETE CASCADE,
  wave_id            INTEGER NOT NULL,
  order_number       VARCHAR(20) NOT NULL,
  sku                VARCHAR(100) NOT NULL,
  qty                INTEGER NOT NULL CHECK (qty > 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  returned_at        TIMESTAMPTZ,
  return_movement_id BIGINT REFERENCES stock_movements(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_picking_alloc_order
  ON stock_picking_allocations (order_number, sku) WHERE returned_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_stock_picking_alloc_movement ON stock_picking_allocations (movement_id);

-- Commandes étiquetées après la coupure déjà traitées (sortie du reste à
-- l'étiquette : ce que le picking n'a pas prélevé, vague manuelle sans PDA…).
CREATE TABLE IF NOT EXISTS stock_label_exits (
  order_number  VARCHAR(20) PRIMARY KEY,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
