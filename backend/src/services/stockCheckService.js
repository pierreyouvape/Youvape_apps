/**
 * Contrôle de nuit journal ↔ stock du site (cron 4h30, après la synchro produits
 * de 3h qui remet `products.stock` au niveau du site). Règles : stockCheckRules.js.
 *
 * Ne corrige RIEN lui-même : il signale par mail (contact@, SMTP) les produits dont le
 * stock du site ne vaut pas « physique − réservé » du journal. Un écart déjà
 * signalé n'est pas renvoyé tant qu'il ne change pas ; le mail dit aussi ceux qui
 * sont revenus à l'équilibre.
 *
 * Contre les fausses alertes : le journal est mis à jour juste avant, puis
 * chaque produit en écart est RELU EN DIRECT sur le site et dans le journal ;
 * seul l'écart qui tient encore est retenu.
 *
 * Il ouvre aussi un inventaire « Écarts de stock du … » avec ces produits (sauf
 * ceux déjà dans un inventaire ouvert) : on les compte au PDA, et la validation
 * des écarts corrige le site comme tout inventaire, journal calé dessus.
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
/** Marque des inventaires ouverts par ce contrôle (`inventories.filters.source`). */
const INVENTORY_SOURCE = 'stock_check';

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

/**
 * Après un comptage (inventaire, ajustement du PDA Produit), le JOURNAL se cale sur le site.
 *
 * L'inventaire juge son écart contre le stock du site (c'est lui qu'il corrige).
 * Inscrire ce même écart au journal ne marche que si journal et site étaient
 * d'accord : sinon le journal reste décalé d'autant, dans l'autre sens, et le
 * contrôle de la nuit le resignale (Old Nuts : site 2, journal 0, compté 0 →
 * site 0 mais journal −2). Le compté fait foi pour les deux : la ligne du
 * journal vaut donc « site − journal », comparés en disponible comme le contrôle.
 *
 * @param {object} m
 * @param {number} m.productId
 * @param {?number} [m.siteStock] - stock du site connu (réponse du plugin) ; sinon notre copie
 * @param {string} [m.kind]       - sorte de la ligne du journal ('inventaire', 'pda')
 * @param {string} m.label
 * @param {?string} [m.person]
 * @param {?string} [m.comment]
 * @returns {Promise<number>} la quantité inscrite au journal (0 = déjà d'accord)
 */
// Le réservé du journal suit les commandes payées par le cron du journal (5 min) :
// on le met à jour avant de caler, au plus une fois par minute.
let journalFreshAt = 0;
const freshJournal = async () => {
  if (Date.now() - journalFreshAt < 60000) return;
  journalFreshAt = Date.now();
  await require('./stockJournalService').run();
};

const realignJournal = async ({ productId, siteStock = null, kind = 'inventaire', label, person = null, comment = null }) => {
  await freshJournal();
  const [row] = await loadRows([productId]);
  if (!row) return 0;
  const site = siteStock != null && Number.isFinite(Number(siteStock)) ? Number(siteStock) : row.wc;
  if (site == null || row.physical == null) return 0;
  const qty = rules.realignQty(site, row.physical, row.reserved);
  if (!qty) return 0;
  await require('./stockJournalService').recordMovement({
    sku: row.sku, productId, qty, kind, label, person, comment,
  });
  return qty;
};

/**
 * Inventaire « Écarts de stock du JJ/MM/AAAA » avec les produits en écart qui ne
 * sont pas déjà dans un inventaire ouvert. Ne lève jamais : sans inventaire, le
 * mail part quand même.
 * @returns {Promise<?{ name: string, added: number, busy: Array<{ sku: string, inventory: string }>, error?: string }>}
 */
const openInventory = async (gaps) => {
  const day = new Date().toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric' });
  const name = `Écarts de stock du ${day}`;
  try {
    const res = await require('../models/inventoryModel').createForProducts({
      name, productIds: gaps.map(g => g.productId), filters: { source: INVENTORY_SOURCE },
    });
    const skuOf = new Map(gaps.map(g => [g.productId, g.sku]));
    return { name, added: res.added, busy: res.busy.map(b => ({ sku: skuOf.get(b.productId), inventory: b.inventory })) };
  } catch (error) {
    console.error('[Contrôle stock] Inventaire non créé :', error.message);
    return { name, added: 0, busy: [], error: error.message };
  }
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

    // Les produits en écart vont dans un inventaire : compter au PDA puis valider
    // envoie la différence au site (et cale le journal). Pas en simulation.
    let inventory = null;
    if (save && gaps.length) inventory = await openInventory(gaps);

    let mailed = 'rien de nouveau';
    if (mail && (fresh > 0 || fixed.length > 0 || inventory?.added > 0 || inventory?.error)) {
      const { sendMail } = require('./alertService');
      const { CONTACT_EMAIL } = require('../models/pickingPackingModel');
      const result = await sendMail({ to: CONTACT_EMAIL, smtpOnly: true, ...rules.buildMail(marked, fixed, APP_URL, { inventory }) });
      mailed = result.success ? 'envoyé' : `échec : ${result.error}`;
    }

    const summary = {
      at: new Date().toISOString(), products: rows.length, candidates, gaps: gaps.length,
      new: fresh, fixed: fixed.length, unreadable, mailed,
      inventory: inventory ? { name: inventory.name, added: inventory.added, busy: inventory.busy.length, error: inventory.error } : null,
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

module.exports = { run, loadRows, realignJournal, GAPS_KEY, LAST_RUN_KEY };
