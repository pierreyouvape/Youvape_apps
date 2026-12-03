/**
 * Contrôle de nuit journal ↔ stock du site (cron 4h30, après la synchro produits
 * de 3h qui remet `products.stock` au niveau du site). Règles : stockCheckRules.js.
 *
 * Ne corrige RIEN : il signale par mail (contact@, SMTP) les produits dont le
 * stock du site ne vaut pas « physique − réservé » du journal. Un écart déjà
 * signalé n'est pas renvoyé tant qu'il ne change pas ; le mail dit aussi ceux qui
 * sont revenus à l'équilibre.
 *
 * Contre les fausses alertes : le journal est mis à jour juste avant, puis
 * chaque produit en écart est RELU EN DIRECT sur le site et dans le journal ;
 * seul l'écart qui tient encore est retenu.
 *
 * Simulation sans mail ni trace : run({ mail: false, save: false }).
 */

const pool = require('../config/database');
const appConfigModel = require('../models/appConfigModel');
const rules = require('./stockCheckRules');

const GAPS_KEY = 'stock_check_gaps';
const LAST_RUN_KEY = 'stock_check_last_run';
const APP_URL = process.env.APP_BASE_URL || 'https://apps.youvape.fr';
const MAX_LIVE_READS = 200;

/**
 * Journal + stock du site (copie locale) par produit. Même calcul que la fiche
 * produit (stockJournalService.getJournal) : dernier physique BMS + mouvements
 * de l'app, réservé = somme des évènements de réservation.
 */
const loadRows = async (productIds = null) => {
  const { rows } = await pool.query(`
    SELECT p.id AS product_id, p.sku, p.post_title AS name, p.wp_product_id, p.wp_parent_id,
           p.stock::int AS wc,
           COALESCE((SELECT sm.physical_after FROM stock_movements sm
                      WHERE sm.product_id = p.id AND sm.source = 'bms' AND sm.physical_after IS NOT NULL
                      ORDER BY sm.created_at DESC, sm.id DESC LIMIT 1), 0)
           + (SELECT COALESCE(SUM(sm.qty), 0) FROM stock_movements sm
               WHERE sm.product_id = p.id AND sm.source = 'app') AS physical,
           (SELECT COALESCE(SUM(e.qty_delta), 0)::int FROM stock_reservation_events e
             WHERE e.product_id = p.id) AS reserved,
           (SELECT to_char(MAX(sm.created_at), 'DD/MM/YYYY HH24:MI') FROM stock_movements sm
             WHERE sm.product_id = p.id) AS last_movement_at
      FROM products p
     WHERE p.product_type IN ('simple', 'variation')
       AND p.manage_stock
       AND p.post_status <> 'trash'
       AND p.wc_deleted_at IS NULL
       AND p.wp_product_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id)
       ${productIds ? 'AND p.id = ANY($1::int[])' : ''}`,
    productIds ? [productIds] : []);
  return rows.map(r => ({
    productId: r.product_id,
    sku: r.sku,
    name: r.name,
    wpProductId: r.wp_product_id,
    wpParentId: r.wp_parent_id,
    wc: r.wc,
    physical: r.physical == null ? null : Number(r.physical),
    reserved: Number(r.reserved) || 0,
    lastMovementAt: r.last_movement_at,
  }));
};

/**
 * Relit en direct les produits en écart : stock du site par l'API, journal par
 * la base. Garde ceux dont l'écart tient encore. Un produit illisible sur le
 * site reste signalé tel quel (mieux vaut une alerte de trop qu'un trou).
 */
const confirmLive = async (gaps) => {
  const readProductStock = require('./logistiqueService').readProductStock;
  const fresh = new Map((await loadRows(gaps.map(g => g.productId))).map(r => [r.productId, r]));
  const out = [];
  let unreadable = 0;
  for (const g of gaps) {
    const row = fresh.get(g.productId) || g;
    let wc = row.wc;
    try {
      const live = await readProductStock(g.wpProductId);
      if (live != null) wc = live;
    } catch (error) {
      unreadable++;
      console.error(`[Contrôle stock] ${g.sku} illisible sur le site :`, error.message);
    }
    const [still] = rules.compare([{ ...row, wc }]);
    if (still) out.push(still);
  }
  return { gaps: rules.compare(out), unreadable };
};

let running = false;

/** Un passage. Ne lève jamais. */
const run = async ({ mail = true, save = true } = {}) => {
  if (running) return { skipped: 'déjà en cours' };
  running = true;
  try {
    if (!(await require('./bmsCut').isCut())) return { skipped: 'BMS pas coupé' };

    // Journal à jour d'abord : prélèvements, sorties à l'étiquette, réservé.
    try {
      await require('./stockJournalService').run();
    } catch (error) {
      console.error('[Contrôle stock] Journal non mis à jour avant le contrôle :', error.message);
    }

    const rows = await loadRows();
    let gaps = rules.compare(rows);
    const candidates = gaps.length;
    let unreadable = 0;
    if (gaps.length <= MAX_LIVE_READS) {
      ({ gaps, unreadable } = await confirmLive(gaps));
    }

    const prevRow = await appConfigModel.get(GAPS_KEY);
    let previous = {};
    try { previous = prevRow?.config_value ? JSON.parse(prevRow.config_value) : {}; } catch { previous = {}; }
    const marked = rules.markNew(gaps, previous);
    const fixed = rules.resolved(gaps, previous);
    const fresh = marked.filter(g => g.isNew).length;

    let mailed = 'rien de nouveau';
    if (mail && (fresh > 0 || fixed.length > 0)) {
      const { sendMail } = require('./alertService');
      const { CONTACT_EMAIL } = require('../models/pickingPackingModel');
      const result = await sendMail({ to: CONTACT_EMAIL, smtpOnly: true, ...rules.buildMail(marked, fixed, APP_URL) });
      mailed = result.success ? 'envoyé' : `échec : ${result.error}`;
    }

    const summary = {
      at: new Date().toISOString(), products: rows.length, candidates, gaps: gaps.length,
      new: fresh, fixed: fixed.length, unreadable, mailed,
      pieces: gaps.reduce((s, g) => s + Math.abs(g.gap), 0),
    };
    // Le mail parti (ou rien à dire) : on retient l'état. Un mail en échec
    // repart la nuit suivante, l'état précédent étant gardé.
    if (save && !mailed.startsWith('échec')) await appConfigModel.upsert(GAPS_KEY, JSON.stringify(rules.snapshot(gaps)));
    if (save) await appConfigModel.upsert(LAST_RUN_KEY, JSON.stringify(summary));
    console.log('[Contrôle stock]', JSON.stringify(summary));
    return { ...summary, list: marked };
  } catch (error) {
    console.error('[Contrôle stock] Erreur :', error.message);
    return { error: error.message };
  } finally {
    running = false;
  }
};

module.exports = { run, loadRows, GAPS_KEY, LAST_RUN_KEY };
