/**
 * Journal des mouvements de stock (fiche produit › « Mouvements de stock »).
 *
 *   run() — cron toutes les 5 min, 7 j/7 :
 *     1. syncFromBms() : recopie les nouveaux mouvements du journal BMS
 *        (`filters[id][from]`, 200 par page) ; une expédition fait tomber le
 *        réservé de sa commande au même instant.
 *     2. syncReservations() : le réservé suit notre liste « à expédier »
 *        (toShipShadowService.computeOurs) : commande payée +N, libérée −N.
 *   getJournal() — lecture pour la fiche produit, une déclinaison à la fois.
 *
 * La reprise de l'historique (depuis le 13/10/2025) se fait une fois, par
 * `scripts/importBmsStockMovements.js` : tant qu'elle n'est pas faite, la
 * synchro ne fait rien (elle repartirait du tout début, parasites compris).
 * Règles pures et raisons des choix : stockJournalRules.js.
 */

const pool = require('../config/database');
const bmsApiModel = require('../models/bmsApiModel');
const appConfigModel = require('../models/appConfigModel');
const rules = require('./stockJournalRules');

const RESERVED_SINCE_KEY = 'stock_reserved_since';
// Posée après le dernier passage BMS qui suit la coupure : plus aucun appel ensuite.
const FINAL_BMS_READ_KEY = 'stock_journal_bms_final_read';
const PAGE = 200;
const MAX_PAGES_PER_RUN = 50;
// Relire un peu avant le dernier id connu : deux écritures BMS simultanées
// peuvent être validées dans le désordre. Les doublons sont ignorés.
const OVERLAP_IDS = 300;
// Étiquette faite depuis 24 h sans sortie de stock : le réservé tombe, avec une
// ligne qui le dit (sinon il gonflerait pour toujours).
const STALE_LABEL_HOURS = 24;
// Clé arbitraire, propre au journal de stock (pg_advisory_lock partage un espace).
const LOCK_KEY = 74120601;

const nowParis = async (db = pool) =>
  (await db.query("SELECT to_char(NOW() AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD HH24:MI:SS') AS t")).rows[0].t;

/** SKU → id produit. Préfère une fiche non supprimée, simple ou déclinaison. */
const resolveProducts = async (skus, db = pool) => {
  const list = [...new Set(skus.filter(Boolean))];
  if (!list.length) return new Map();
  const { rows } = await db.query(`
    SELECT DISTINCT ON (sku) sku, id FROM products
     WHERE sku = ANY($1::text[])
     ORDER BY sku, (wc_deleted_at IS NULL) DESC,
              (product_type IN ('simple', 'variation')) DESC, id DESC`, [list]);
  return new Map(rows.map(r => [r.sku, r.id]));
};

/**
 * Écrit des mouvements déjà préparés (rules.prepareBatch). Doublons ignorés.
 * @returns {Promise<object[]>} les lignes réellement insérées
 */
const insertMovements = async (db, kept) => {
  if (!kept.length) return [];
  const ids = await resolveProducts(kept.map(r => r.sku), db);
  const col = (f) => kept.map(f);
  const { rows } = await db.query(`
    INSERT INTO stock_movements
      (bms_id, bms_product_id, product_id, sku, created_at, qty, physical_after, bms_new_qty,
       bms_category, kind, label, order_number, reference, supplier, person, comment, bms_user_id, warehouse_id)
    SELECT * FROM unnest(
      $1::bigint[], $2::int[], $3::int[], $4::text[], $5::timestamp[], $6::int[], $7::int[], $8::int[],
      $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[],
      $17::int[], $18::int[])
    ON CONFLICT (bms_id) DO NOTHING
    RETURNING id, bms_id, product_id, sku, to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at, qty, kind, order_number`, [
    col(r => r.bmsId), col(r => r.bmsProductId), col(r => ids.get(r.sku) ?? null), col(r => r.sku),
    col(r => r.at), col(r => r.qty), col(r => r.physicalAfter), col(r => r.newQty),
    col(r => r.category), col(r => r.kind), col(r => r.label), col(r => r.orderNumber),
    col(r => r.reference), col(r => (r.supplier || '').slice(0, 120) || null), col(r => r.person),
    col(r => r.comment), col(r => r.bmsUserId), col(r => r.warehouseId)
  ]);
  return rows;
};

/** Une expédition sortie du stock fait tomber le réservé de sa commande, au même instant. */
const releaseShipments = async (db, inserted) => {
  let released = 0;
  for (const m of inserted) {
    if (m.kind !== 'expedition' || !m.order_number || !m.sku || m.qty >= 0) continue;
    const { rows: [o] } = await db.query(
      `SELECT COALESCE(SUM(qty_delta), 0)::int AS open FROM stock_reservation_events
        WHERE order_number = $1 AND sku = $2`, [m.order_number, m.sku]);
    const rel = rules.shipmentRelease(o.open, m.qty);
    if (!rel) continue;
    await db.query(
      `INSERT INTO stock_reservation_events (order_number, sku, product_id, qty_delta, kind, event_at, movement_id)
       VALUES ($1, $2, $3, $4, 'expediee', $5, $6)`,
      [m.order_number, m.sku, m.product_id, -rel, m.created_at, m.id]);
    released++;
  }
  return released;
};

/** Mouvements et réservations restés sans produit (SKU créé depuis) : on retente. */
const resolveOrphans = async (db = pool) => {
  for (const table of ['stock_movements', 'stock_reservation_events']) {
    await db.query(`
      UPDATE ${table} t SET product_id = p.id
        FROM (SELECT DISTINCT ON (sku) sku, id FROM products WHERE sku IS NOT NULL AND sku <> ''
               ORDER BY sku, (wc_deleted_at IS NULL) DESC,
                        (product_type IN ('simple', 'variation')) DESC, id DESC) p
       WHERE t.product_id IS NULL AND t.sku = p.sku`);
  }
};

/**
 * Nouveaux mouvements BMS depuis le dernier connu. Après la coupure de BMS
 * (bmsCut), plus rien n'est lu : le journal s'écrit par recordMovement().
 */
const syncFromBms = async () => {
  const { rows: [{ last }] } = await pool.query('SELECT MAX(bms_id) AS last FROM stock_movements');
  if (last == null) return { skipped: 'historique pas encore repris', notImported: true };
  const bmsCut = require('./bmsCut');
  // Après la coupure : UN dernier passage, qui ne garde que les mouvements datés
  // d'avant elle (ceux des dernières minutes, que le cron n'avait pas encore lus).
  let cutParis = null;
  if (await bmsCut.isCut()) {
    if ((await appConfigModel.get(FINAL_BMS_READ_KEY))?.config_value) return { skipped: 'BMS coupé' };
    const { rows: [c] } = await pool.query(
      "SELECT to_char($1::timestamptz AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD HH24:MI:SS') AS t",
      [(await bmsCut.cutAt()).toISOString()]);
    cutParis = c.t;
  }

  let from = Math.max(Number(last) - OVERLAP_IDS, rules.FIRST_REAL_BMS_ID);
  const stats = { read: 0, inserted: 0, released: 0, parasites: 0 };
  for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
    const res = await bmsApiModel.apiCall(`/v2/stock-movements?limit=${PAGE}&sorts[id]=asc&filters[id][from]=${from}`);
    if (!res || !Array.isArray(res.data)) throw new Error('Réponse BMS inattendue (stock-movements)');
    const data = res.data;
    if (!data.length) break;
    stats.read += data.length;
    const prepared = rules.prepareBatch(data);
    const skipped = prepared.skipped;
    const kept = cutParis ? prepared.kept.filter(r => r.at <= cutParis) : prepared.kept;
    stats.parasites += skipped.installation_bms + skipped.regularisation_19_11;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await insertMovements(client, kept);
      stats.inserted += inserted.length;
      stats.released += await releaseShipments(client, inserted);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    const maxId = Math.max(...data.map(m => Number(m.id)));
    if (data.length < PAGE || maxId < from) break;
    from = maxId + 1;
  }
  if (stats.inserted) await resolveOrphans();
  if (cutParis) {
    await appConfigModel.upsert(FINAL_BMS_READ_KEY, new Date().toISOString());
    stats.final = true;
  }
  return stats;
};

/**
 * Par commande → SKU : `allocated` (payée − libérée) et `open` (encore réservé,
 * > 0 seulement). Voir rules.diffReservations.
 */
const loadReservations = async (db) => {
  const { rows } = await db.query(`
    SELECT order_number, sku,
           SUM(qty_delta) FILTER (WHERE kind IN ('payee', 'liberee'))::int AS allocated,
           SUM(qty_delta)::int AS open
      FROM stock_reservation_events GROUP BY 1, 2`);
  const allocated = new Map();
  const open = new Map();
  const put = (m, n, sku, v) => { if (!m.has(n)) m.set(n, new Map()); m.get(n).set(sku, v); };
  for (const r of rows) {
    if (r.allocated) put(allocated, r.order_number, r.sku, r.allocated);
    if (r.open > 0) put(open, r.order_number, r.sku, r.open);
  }
  return { allocated, open };
};

/**
 * Le réservé suit la liste « à expédier ». Premier passage : photo des
 * commandes en cours (datées de leur paiement) et date de début posée.
 */
const syncReservations = async () => {
  const toShip = require('./toShipShadowService');
  const computed = await toShip.computeOurs();
  if (!computed) return { skipped: 'liste « à expédier » éteinte' };
  const { ours, oursInfo } = computed;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const now = await nowParis(client);
    const sinceRow = await client.query('SELECT config_value FROM app_config WHERE config_key = $1', [RESERVED_SINCE_KEY]);
    const first = !sinceRow.rows.length;
    const { allocated, open } = await loadReservations(client);

    // Commandes réservées qui ont quitté la liste : étiquette (on attend la
    // sortie de stock) ou remboursement pas encore lu (on attend la lecture).
    const gone = [...open.keys()].filter(n => !ours.has(n));
    const { rows: st } = gone.length ? await client.query(`
      SELECT n,
             (SELECT MIN(sl.created_at) FROM shipment_labels sl
               WHERE sl.order_number = n AND sl.status = 'active') AS label_at,
             EXISTS (SELECT 1 FROM refunds r
                      WHERE r.wp_order_id::text = n AND r.lines_synced_at IS NULL) AS pending_refund
        FROM unnest($1::text[]) AS n`, [gone]) : { rows: [] };
    const labelled = new Set(st.filter(r => r.label_at).map(r => r.n));
    const pendingRefund = new Set(st.filter(r => r.pending_refund).map(r => r.n));

    const events = rules.diffReservations(allocated, open, ours, { labelled, pendingRefund }).map(e => ({
      ...e,
      // Nouvelle réservation : datée du paiement. Changement en cours de route : maintenant.
      at: e.kind === 'payee' && !allocated.get(e.orderNumber)?.get(e.sku)
        ? (oursInfo.get(e.orderNumber)?.paid_at || now) : now
    }));

    // Étiquette faite depuis 24 h, toujours réservé : la sortie de stock n'est jamais venue.
    const staleLimit = new Date(Date.now() - STALE_LABEL_HOURS * 3600 * 1000);
    for (const r of st) {
      if (!r.label_at || new Date(r.label_at) > staleLimit) continue;
      for (const [sku, qty] of open.get(r.n) || []) {
        events.push({ orderNumber: r.n, sku, delta: -qty, kind: 'expediee_sans_mouvement', at: now });
      }
    }

    if (events.length) {
      const ids = await resolveProducts(events.map(e => e.sku), client);
      await client.query(`
        INSERT INTO stock_reservation_events (order_number, sku, product_id, qty_delta, kind, event_at, initial)
        SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::text[], $6::timestamp[], $7::bool[])`, [
        events.map(e => e.orderNumber), events.map(e => e.sku), events.map(e => ids.get(e.sku) ?? null),
        events.map(e => e.delta), events.map(e => e.kind), events.map(e => e.at), events.map(() => first)
      ]);
    }
    if (first) {
      await client.query(
        `INSERT INTO app_config (config_key, config_value, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (config_key) DO NOTHING`, [RESERVED_SINCE_KEY, now]);
    }
    await client.query('COMMIT');
    const count = (k) => events.filter(e => e.kind === k).length;
    return { first, payee: count('payee'), liberee: count('liberee'), sansMouvement: count('expediee_sans_mouvement') };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
};

/** Le passage du cron. Deux passages ne se chevauchent jamais. */
const run = async () => {
  const lock = await pool.connect();
  try {
    const { rows: [{ ok }] } = await lock.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY]);
    if (!ok) return { skipped: 'passage précédent en cours' };
    try {
      let bms;
      try {
        bms = await syncFromBms();
      } catch (e) {
        // BMS coupé et injoignable pour son dernier passage : on n'insiste pas,
        // le reste du journal (sorties, réservé) doit continuer.
        if (!(await require('./bmsCut').isCut())) throw e;
        console.error('[Journal stock] Dernier passage BMS après la coupure en échec :', e.message);
        await appConfigModel.upsert(FINAL_BMS_READ_KEY, `échec ${new Date().toISOString()} : ${e.message}`.slice(0, 500));
        bms = { skipped: 'BMS coupé, dernier passage en échec' };
      }
      if (bms.notImported) return { bms };
      // Le réservé ne démarre qu'une fois l'historique repris : sa date de
      // début doit tomber après le dernier mouvement repris.
      // Il passe AVANT les prélèvements (03/12/2026) : une commande payée et
      // prélevée entre deux passages (1282043 : payée 18h25, prélevée 18h29)
      // n'avait pas encore de réservé quand son prélèvement était traité, le
      // réservé posé une fraction de seconde après ne tombait plus jamais.
      // Une commande n'entre dans une vague qu'une fois dans la liste « à
      // expédier » : son réservé existe donc toujours au moment du prélèvement.
      // Une commande étiquetée a quitté la liste : le réservé attend sa sortie.
      const reserved = await syncReservations();
      // Puis, dans cet ordre : prélèvements des vagues, remises en rayon, reste
      // sorti à l'étiquette (qui fait tomber le réservé restant).
      const picked = await syncPicking();
      const returned = await syncReturnsToShelf();
      const shipped = await syncShipmentsAfterCut();
      return { bms, picked, returned, shipped, reserved };
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    }
  } finally {
    lock.release();
  }
};

// ── Écriture par l'app (après la coupure de BMS) ────────────────────────────

/**
 * LE point d'entrée unique d'un mouvement physique écrit par l'app : appelé par
 * siteStock.js une fois l'écriture confirmée par le site, et par ce service
 * pour les prélèvements de vague, remises en rayon et sorties à l'étiquette
 * ('expedition' avec orderNumber : le réservé tombe au même instant). À appeler dans un try/catch : un échec du journal ne doit jamais
 * faire échouer l'écriture de stock.
 *
 * @param {object} m
 * @param {string} m.sku
 * @param {number} [m.productId]     - products.id ; sinon résolu par le SKU
 * @param {number} m.qty             - signé, en pièces (+ entrée, − sortie), jamais 0
 * @param {string} m.kind            - une clé de rules.APP_KINDS
 * @param {string} [m.label]         - libellé affiché, défaut selon `kind`
 * @param {string} [m.orderNumber]   - n° de commande WC (obligatoire pour 'expedition')
 * @param {string} [m.reference]     - n° PO / retour / transfert / prélèvement
 * @param {string} [m.supplier]
 * @param {string} [m.person]        - qui (le picker pour une expédition)
 * @param {string} [m.comment]
 * @param {number} [m.waveId]        - vague de picking (prélèvement, remise en rayon)
 * @param {number} [m.physicalAfter] - stock physique après, s'il est connu ; sinon dernier + qty
 * @param {string} [m.at]            - 'YYYY-MM-DD HH:MM:SS' heure de Paris, défaut maintenant
 * @param {object} [db]              - client de transaction, sinon le pool
 * @returns {Promise<{id: number, physicalAfter: ?number, released: number}>}
 */
const recordMovement = async (m, db = pool) => {
  const qty = Math.trunc(Number(m?.qty));
  if (!m?.sku || !Number.isFinite(qty) || qty === 0) throw new Error('recordMovement : sku et qty (≠ 0) obligatoires');
  if (!rules.APP_KINDS[m.kind]) throw new Error(`recordMovement : sorte inconnue « ${m.kind} »`);
  const sku = String(m.sku);
  const productId = m.productId ?? (await resolveProducts([sku], db)).get(sku) ?? null;
  const at = m.at || await nowParis(db);

  const { rows: [last] } = productId
    ? await db.query(`SELECT physical_after FROM stock_movements WHERE product_id = $1 AND physical_after IS NOT NULL
                       ORDER BY created_at DESC, id DESC LIMIT 1`, [productId])
    : { rows: [] };
  const physicalAfter = rules.chainPhysical(last?.physical_after ?? null, qty, m.physicalAfter);

  const { rows: [row] } = await db.query(`
    INSERT INTO stock_movements
      (source, product_id, sku, created_at, qty, physical_after, kind, label,
       order_number, reference, supplier, person, comment, wave_id)
    VALUES ('app', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    RETURNING id, bms_id, product_id, sku, to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at, qty, kind, order_number`, [
    productId, sku, at, qty, physicalAfter, m.kind,
    String(m.label || rules.APP_KINDS[m.kind]).slice(0, 120),
    m.orderNumber ? String(m.orderNumber) : null, m.reference ? String(m.reference).slice(0, 60) : null,
    m.supplier ? String(m.supplier).slice(0, 120) : null, m.person ? String(m.person).slice(0, 120) : null,
    m.comment || null, m.waveId ?? null
  ]);
  const released = await releaseShipments(db, [row]);
  return { id: Number(row.id), physicalAfter, released };
};

// ── Après la coupure : prélèvement par vague, remise en rayon, étiquette ────

const utcToParis = (col) => `to_char(${col} AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD HH24:MI:SS')`;

/** Instant de la coupure en UTC sans fuseau (comme les colonnes now() de la base), ou null. */
const cutUtc = async () => {
  const bmsCut = require('./bmsCut');
  if (!(await bmsCut.isCut())) return null;
  return (await bmsCut.cutAt()).toISOString().replace('T', ' ').replace('Z', '');
};

/**
 * Ce qui est déjà sorti, par commande → SKU : pièces prélevées attribuées (pas
 * remises en rayon) + sorties écrites à l'étiquette.
 */
const loadOut = async (db, orderNumbers) => {
  const out = new Map();
  if (!orderNumbers.length) return out;
  const { rows } = await db.query(`
    SELECT order_number, sku, SUM(q)::int AS q FROM (
      SELECT order_number, sku, qty AS q FROM stock_picking_allocations
       WHERE returned_at IS NULL AND order_number = ANY($1::text[])
      UNION ALL
      SELECT order_number, sku, -qty FROM stock_movements
       WHERE source = 'app' AND kind = 'expedition' AND order_number = ANY($1::text[])
    ) x GROUP BY 1, 2`, [orderNumbers]);
  for (const r of rows) out.set(`${r.order_number}|${r.sku}`, r.q);
  return out;
};

/** Articles attendus (liste « à expédier » : sans pack woosb, remboursé déduit), commande → SKU → qté. */
const loadNeeds = async (orderNumbers) => {
  const toShip = require('./toShipShadowService');
  const { orderLines } = require('./toShipRules');
  const items = await toShip.loadItems(orderNumbers.filter(n => /^[0-9]+$/.test(n)));
  return new Map(orderNumbers.map(n => [n, orderLines(items.get(n))]));
};

/** Le réservé d'une commande tombe (prélèvement) ou revient (remise en rayon). */
const moveReserved = async (db, { orderNumber, sku, productId, qty, kind, at, movementId }) => {
  const { rows: [r] } = await db.query(`
    SELECT COALESCE(SUM(qty_delta), 0)::int AS open,
           COALESCE(-SUM(qty_delta) FILTER (WHERE kind = 'preleve'), 0)::int
             - COALESCE(SUM(qty_delta) FILTER (WHERE kind = 'remise'), 0)::int AS taken
      FROM stock_reservation_events WHERE order_number = $1 AND sku = $2`, [orderNumber, sku]);
  // Prélèvement : au plus ce qui est réservé. Remise : au plus ce que les prélèvements avaient pris.
  const delta = kind === 'preleve' ? -rules.shipmentRelease(r.open, qty) : Math.min(qty, Math.max(0, r.taken));
  if (!delta) return 0;
  await db.query(`
    INSERT INTO stock_reservation_events (order_number, sku, product_id, qty_delta, kind, event_at, movement_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [orderNumber, sku, productId, delta, kind, at, movementId]);
  return delta;
};

/**
 * Prélèvement d'une vague (vagues créées après la coupure) : le physique baisse
 * au scan, une ligne par vague et par SKU ; les pièces sont attribuées aux
 * commandes de la vague (rules.allocatePicked) et leur réservé tombe au même
 * instant. Lu sur picking_wave_lines (scannées + saisies à la main), au plus
 * 5 min après le scan.
 */
const syncPicking = async () => {
  const cut = await cutUtc();
  if (!cut) return { skipped: 'BMS pas coupé' };
  const { rows: lines } = await pool.query(`
    SELECT wl.wave_id, w.wave_number, wl.sku, wl.product_id,
           (wl.qty_scanned + wl.qty_manual) AS picked,
           COALESCE((SELECT SUM(a.qty) FROM stock_picking_allocations a
                       JOIN stock_movements sm ON sm.id = a.movement_id
                      WHERE sm.wave_id = wl.wave_id AND a.sku = wl.sku), 0)::int AS done,
           u.name AS picker, ${utcToParis('COALESCE(wl.done_at, wl.updated_at)')} AS at
      FROM picking_wave_lines wl
      JOIN picking_waves w ON w.id = wl.wave_id
      LEFT JOIN users u ON u.id = COALESCE(wl.done_by, w.picked_by, w.assigned_to)
     WHERE w.created_at >= $1::timestamp AND w.status <> 'cancelled'
       AND wl.sku IS NOT NULL AND (wl.qty_scanned + wl.qty_manual) > 0`, [cut]);
  const todo = lines.filter(l => Number(l.picked) > Number(l.done));
  if (!todo.length) return { lines: 0 };

  const waveIds = [...new Set(todo.map(l => l.wave_id))];
  const { rows: waveOrders } = await pool.query(`
    SELECT wave_id, order_number FROM picking_wave_orders
     WHERE wave_id = ANY($1::int[]) AND removed_at IS NULL ORDER BY wave_id, position`, [waveIds]);
  const needs = await loadNeeds([...new Set(waveOrders.map(o => o.order_number))]);

  let written = 0;
  for (const l of todo) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const orders = waveOrders.filter(o => o.wave_id === l.wave_id).map(o => o.order_number);
      const out = await loadOut(client, orders);
      const alloc = rules.allocatePicked(Number(l.picked) - Number(l.done), orders.map(n => ({
        orderNumber: n, need: needs.get(n)?.get(l.sku) || 0, allocated: out.get(`${n}|${l.sku}`) || 0
      })));
      const total = alloc.reduce((a, b) => a + b.qty, 0);
      // Rien à attribuer : pièces déjà sorties à l'étiquette (vague passée sans scan).
      if (total > 0) {
        const mv = await recordMovement({
          sku: l.sku, productId: l.product_id, qty: -total, kind: 'picking', label: 'Prélèvement',
          reference: l.wave_number, waveId: l.wave_id, person: l.picker, at: l.at
        }, client);
        for (const a of alloc) {
          await client.query(
            'INSERT INTO stock_picking_allocations (movement_id, wave_id, order_number, sku, qty) VALUES ($1, $2, $3, $4, $5)',
            [mv.id, l.wave_id, a.orderNumber, l.sku, a.qty]);
          await moveReserved(client, { orderNumber: a.orderNumber, sku: l.sku, productId: l.product_id,
            qty: a.qty, kind: 'preleve', at: l.at, movementId: mv.id });
        }
        written++;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[Journal stock] Prélèvement vague ${l.wave_number} / ${l.sku} :`, e.message);
    } finally {
      client.release();
    }
  }
  return { lines: written };
};

/**
 * Pièces prélevées pour une commande retirée de sa vague (ou vague annulée),
 * sans étiquette : elles retournent en rayon. Physique +N, réservé rendu.
 */
const syncReturnsToShelf = async () => {
  const cut = await cutUtc();
  if (!cut) return { skipped: 'BMS pas coupé' };
  const { rows } = await pool.query(`
    SELECT a.id, a.order_number, a.sku, a.qty, a.wave_id, w.wave_number, sm.product_id,
           ${utcToParis("COALESCE(wo.removed_at, w.cancelled_at, NOW() AT TIME ZONE 'UTC')")} AS at, u.name AS person
      FROM stock_picking_allocations a
      JOIN stock_movements sm ON sm.id = a.movement_id
      JOIN picking_waves w ON w.id = a.wave_id
      LEFT JOIN picking_wave_orders wo ON wo.wave_id = a.wave_id AND wo.order_number = a.order_number
      LEFT JOIN users u ON u.id = COALESCE(wo.removed_by, w.cancelled_by)
     WHERE a.returned_at IS NULL
       AND (wo.removed_at IS NOT NULL OR wo.order_number IS NULL OR w.status = 'cancelled')
       AND NOT EXISTS (SELECT 1 FROM shipment_labels sl
                        WHERE sl.order_number = a.order_number AND sl.status = 'active')`);
  let n = 0;
  for (const a of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mv = await recordMovement({
        sku: a.sku, productId: a.product_id, qty: a.qty, kind: 'remis_en_rayon', orderNumber: a.order_number,
        reference: a.wave_number, waveId: a.wave_id, person: a.person, at: a.at
      }, client);
      await moveReserved(client, { orderNumber: a.order_number, sku: a.sku, productId: a.product_id,
        qty: a.qty, kind: 'remise', at: a.at, movementId: mv.id });
      await client.query(
        'UPDATE stock_picking_allocations SET returned_at = NOW(), return_movement_id = $2 WHERE id = $1', [a.id, mv.id]);
      await client.query('COMMIT');
      n++;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[Journal stock] Remise en rayon ${a.order_number} / ${a.sku} :`, e.message);
    } finally {
      client.release();
    }
  }
  return { returned: n };
};

/**
 * Étiquette faite après la coupure : ce que le picking n'a pas sorti (vague
 * manuelle sans PDA, commande hors vague, pièce trouvée au packing) sort à
 * l'étiquette, ligne « Expédition ». Une seule fois par commande.
 */
const SHIP_BATCH = 200;
const syncShipmentsAfterCut = async () => {
  const cut = await cutUtc();
  if (!cut) return { skipped: 'BMS pas coupé' };
  const { rows: labels } = await pool.query(`
    SELECT sl.order_number, ${utcToParis('MIN(sl.created_at)')} AS label_at, MIN(u.name) AS packer
      FROM shipment_labels sl
      LEFT JOIN users u ON u.id = sl.packed_by
     WHERE sl.status = 'active' AND sl.created_at >= $1::timestamp
       AND sl.order_number ~ '^[0-9]+$'
       AND NOT EXISTS (SELECT 1 FROM stock_label_exits x WHERE x.order_number = sl.order_number)
     GROUP BY sl.order_number
     ORDER BY MIN(sl.created_at)
     LIMIT $2`, [cut, SHIP_BATCH]);
  if (!labels.length) return { orders: 0 };

  const needs = await loadNeeds(labels.map(l => l.order_number));
  let orders = 0, lines = 0;
  for (const l of labels) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await loadOut(client, [l.order_number]);
      for (const [sku, need] of needs.get(l.order_number) || []) {
        const rest = rules.labelRemainder(need, out.get(`${l.order_number}|${sku}`));
        if (!rest) continue;
        await recordMovement({
          sku, qty: -rest, kind: 'expedition', label: 'Expédition (sans prélèvement scanné)',
          orderNumber: l.order_number, person: l.packer, at: l.label_at
        }, client);
        lines++;
      }
      await client.query('INSERT INTO stock_label_exits (order_number) VALUES ($1) ON CONFLICT DO NOTHING', [l.order_number]);
      await client.query('COMMIT');
      orders++;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[Journal stock] Expédition ${l.order_number} :`, e.message);
    } finally {
      client.release();
    }
  }
  return { orders, lines };
};

// ── Lecture : fiche produit ─────────────────────────────────────────────────

/** Picker, vague et emballeur des expéditions affichées. */
const enrichShipments = async (rows, sku) => {
  const orders = [...new Set(rows.filter(r => r.kind === 'expedition' && r.order_number).map(r => r.order_number))];
  if (!orders.length) return;
  const [{ rows: waves }, { rows: packers }] = await Promise.all([
    pool.query(`
      SELECT DISTINCT ON (wo.order_number) wo.order_number, w.wave_number,
             COALESCE(ul.name, uw.name) AS picker
        FROM picking_wave_orders wo
        JOIN picking_waves w ON w.id = wo.wave_id AND w.status <> 'cancelled'
        LEFT JOIN picking_wave_lines wl ON wl.wave_id = wo.wave_id AND wl.sku = $2
        LEFT JOIN users ul ON ul.id = wl.done_by
        LEFT JOIN users uw ON uw.id = COALESCE(w.picked_by, w.assigned_to)
       WHERE wo.order_number = ANY($1::text[]) AND wo.removed_at IS NULL
       ORDER BY wo.order_number, wo.wave_id DESC`, [orders, sku]),
    pool.query(`
      SELECT DISTINCT ON (sl.order_number) sl.order_number, u.name AS packer
        FROM shipment_labels sl JOIN users u ON u.id = sl.packed_by
       WHERE sl.order_number = ANY($1::text[]) AND sl.status = 'active'
       ORDER BY sl.order_number, sl.created_at DESC`, [orders])
  ]);
  const w = new Map(waves.map(r => [r.order_number, r]));
  const p = new Map(packers.map(r => [r.order_number, r.packer]));
  for (const r of rows) {
    if (r.kind !== 'expedition' || !r.order_number) continue;
    r.wave_number = w.get(r.order_number)?.wave_number || null;
    r.picker = w.get(r.order_number)?.picker || null;
    r.packer = p.get(r.order_number) || null;
  }
};

/**
 * Prélèvement d'une vague : à quelles commandes sont allées les pièces. Les
 * commandes étiquetées remplacent la vague (Pierre, 01/12/2026) ; les autres
 * attendent l'emballage ; celles remises en rayon sont signalées.
 */
const enrichPicking = async (rows) => {
  const ids = rows.filter(r => r.src === 'mv' && r.kind === 'picking').map(r => r.id);
  if (!ids.length) return;
  const { rows: alloc } = await pool.query(`
    SELECT a.movement_id, a.order_number, a.qty, a.returned_at IS NOT NULL AS returned,
           EXISTS (SELECT 1 FROM shipment_labels sl
                    WHERE sl.order_number = a.order_number AND sl.status = 'active') AS packed
      FROM stock_picking_allocations a
     WHERE a.movement_id = ANY($1::bigint[])
     ORDER BY a.id`, [ids]);
  for (const r of rows) {
    if (r.src !== 'mv' || r.kind !== 'picking') continue;
    r.allocations = alloc.filter(a => Number(a.movement_id) === Number(r.id))
      .map(a => ({ order_number: a.order_number, qty: a.qty, packed: a.packed, returned: a.returned }));
  }
};

/** Lien vers nos commandes fournisseur, quand la référence BMS en est une. */
const enrichReceptions = async (rows) => {
  const refs = [...new Set(rows.filter(r => r.kind === 'reception' && r.reference).map(r => r.reference))];
  if (!refs.length) return;
  const { rows: pos } = await pool.query(
    'SELECT DISTINCT ON (order_number) order_number, id FROM purchase_orders WHERE order_number = ANY($1::text[]) ORDER BY order_number, id DESC',
    [refs]);
  const byRef = new Map(pos.map(r => [r.order_number, r.id]));
  for (const r of rows) if (r.kind === 'reception') r.purchase_order_id = byRef.get(r.reference) || null;
};

/**
 * Journal d'un produit (page /products/:wpId).
 * Produit simple : son journal. Produit variable : la liste de ses déclinaisons
 * avec leurs trois chiffres du jour, et le journal de celle choisie seulement
 * (jamais toutes mélangées).
 */
const getJournal = async (wpId, { variation = null, limit = 100, offset = 0 } = {}) => {
  const { rows: [product] } = await pool.query(
    'SELECT id, wp_product_id, product_type, sku, post_title FROM products WHERE wp_product_id = $1', [wpId]);
  if (!product) return null;

  const { rows: items } = await pool.query(`
    SELECT p.id, p.wp_product_id, p.sku, p.post_title, p.post_status, p.track_stock,
           -- Même calcul que le journal : dernier physique BMS + mouvements de l'app.
           CASE WHEN EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id) THEN
             COALESCE((SELECT sm.physical_after FROM stock_movements sm
                        WHERE sm.product_id = p.id AND sm.source = 'bms' AND sm.physical_after IS NOT NULL
                        ORDER BY sm.created_at DESC, sm.id DESC LIMIT 1), 0)
             + (SELECT COALESCE(SUM(sm.qty), 0) FROM stock_movements sm WHERE sm.product_id = p.id AND sm.source = 'app')
           END AS physical,
           (SELECT to_char(MAX(sm.created_at), 'YYYY-MM-DD HH24:MI:SS') FROM stock_movements sm WHERE sm.product_id = p.id) AS last_movement_at,
           (SELECT COALESCE(SUM(e.qty_delta), 0)::int FROM stock_reservation_events e WHERE e.product_id = p.id) AS reserved
      FROM products p
     WHERE ${product.product_type === 'variable' ? 'p.wp_parent_id = $1 AND p.wc_deleted_at IS NULL' : 'p.wp_product_id = $1'}
     ORDER BY p.post_status = 'publish' DESC, p.post_title`, [wpId]);

  const sinceRow = await appConfigModel.get(RESERVED_SINCE_KEY);
  const since = sinceRow?.config_value || null;
  const variations = items.map(v => ({
    wp_product_id: Number(v.wp_product_id),
    sku: v.sku,
    title: v.post_title,
    status: v.post_status,
    physical: v.physical == null ? null : Number(v.physical),
    reserved: since ? Number(v.reserved) : null,
    available: since && v.physical != null ? Number(v.physical) - Number(v.reserved) : null,
    last_movement_at: v.last_movement_at
  }));

  const chosen = product.product_type === 'variable'
    ? items.find(v => Number(v.wp_product_id) === Number(variation))
    : items[0];
  if (!chosen) return { product_type: product.product_type, since, variations, selected: null, rows: [], total: 0 };

  const [{ rows: mv }, { rows: res }] = await Promise.all([
    pool.query(`
      SELECT id, source, to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS at, qty, physical_after, kind, label,
             order_number, reference, supplier, person, comment
        FROM stock_movements WHERE product_id = $1`, [chosen.id]),
    pool.query(`
      SELECT id, to_char(event_at, 'YYYY-MM-DD HH24:MI:SS') AS at, qty_delta, kind, order_number
        FROM stock_reservation_events WHERE product_id = $1`, [chosen.id])
  ]);
  const RES_LABELS = { payee: 'Commande payée', liberee: 'Commande libérée', expediee_sans_mouvement: 'Expédiée sans sortie de stock' };
  const entries = [
    ...mv.map(r => ({ src: 'mv', ...r, physicalAfter: r.physical_after })),
    ...res.map(r => ({
      src: 'res', id: r.id, at: r.at, delta: r.qty_delta, kind: r.kind, order_number: r.order_number,
      // Le disponible bouge à l'inverse du réservé : une commande payée = −N.
      qty: -r.qty_delta, label: RES_LABELS[r.kind] || r.kind
    }))
  ];
  const journal = rules.buildJournal(entries, since);
  const page = journal.slice(offset, offset + limit).map(r => ({
    src: r.src, id: r.id, at: r.at, kind: r.kind, label: r.label, qty: r.qty,
    physical: r.physical, reserved: r.reserved, available: r.available,
    order_number: r.order_number || null, reference: r.reference || null, supplier: r.supplier || null,
    person: r.person || null, comment: r.comment || null
  }));
  await Promise.all([enrichShipments(page, chosen.sku), enrichReceptions(page), enrichPicking(page)]);

  return {
    product_type: product.product_type,
    since,
    variations,
    selected: Number(chosen.wp_product_id),
    rows: page,
    total: journal.length
  };
};

module.exports = {
  run, syncFromBms, syncReservations, recordMovement, getJournal, insertMovements, resolveProducts,
  RESERVED_SINCE_KEY
};
