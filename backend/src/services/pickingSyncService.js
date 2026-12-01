/**
 * Picking — photo des commandes à expédier, lue dans BMS.
 *
 * Pourquoi BMS et pas le statut WooCommerce : WC est en retard sur BMS, de
 * quelques minutes à jamais (les Bpost expédiées dans BMS restent
 * `wc-processing`, ex. 1263515). Et « processing » côté BMS ne suffit pas non
 * plus : une commande déjà expédiée y reste un moment (14 sur 42 le 28/09/2026),
 * seules comptent les lignes avec `qty_to_ship > 0`.
 *
 * Lecture seule : rien n'est écrit dans BMS.
 *
 * La photo est écrasée à chaque actualisation (cron 2 min + bouton + ouverture
 * de la page si elle est trop vieille). Deux actualisations simultanées n'en
 * font qu'une.
 */

const pool = require('../config/database');
const bmsApiModel = require('../models/bmsApiModel');
const { importMissingBmsOrders } = require('./wcOrderImportService');

const PAGE = 100;
const SYNC_KEY = 'picking_last_sync_at';
// Statuts BMS photographiés : `processing` est listé ; `holded` (en attente
// dans BMS) ne l'est pas, mais sa réservation pèse sur le stock physique.
const BMS_STATUSES = ['processing', 'holded'];

/** Toutes les pages d'un endpoint v2 `{data, meta:{total}}`. */
const fetchAll = async (path) => {
  const sep = path.includes('?') ? '&' : '?';
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const res = await bmsApiModel.apiCall(`${path}${sep}limit=${PAGE}&offset=${offset}`);
    const data = res?.data || [];
    rows.push(...data);
    const total = Number(res?.meta?.total);
    if (data.length < PAGE || (Number.isFinite(total) && rows.length >= total)) break;
  }
  return rows;
};

/**
 * Commande BMS → ligne de photo, ou null si plus rien n'est à expédier.
 * Les packs woosb arrivent en `virtual`, toujours à 0 à expédier : seuls leurs
 * composants restent. Un même SKU sur deux lignes (pack + unité) est cumulé.
 */
const toSnapshot = (order, bmsWaves) => {
  const lines = new Map();
  for (const item of order.items || []) {
    if (item.type === 'virtual') continue;
    const toShip = Number(item.qty_to_ship) || 0;
    if (toShip <= 0 || !item.sku) continue;
    const prev = lines.get(item.sku) || { sku: item.sku, name: item.name, toShip: 0, reserved: 0 };
    prev.toShip += toShip;
    prev.reserved += Math.min(Number(item.qty_reserved) || 0, toShip);
    lines.set(item.sku, prev);
  }
  if (lines.size === 0) return null;

  const ship = order.shipping_address || {};
  return {
    orderNumber: String(order.reference),
    bmsOrderId: order.id,
    status: order.status,
    createdAt: order.created_at,
    bmsWaveId: bmsWaves.get(String(order.reference)) ?? null,
    shippingMethod: order.shipping?.description || null,
    shipName: [ship.firstname, ship.lastname].filter(Boolean).join(' ').trim() || null,
    shipCountry: ship.country_id || null,
    lines: [...lines.values()]
  };
};

const writeSnapshot = async (snapshots) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM picking_bms_orders');

    if (snapshots.length > 0) {
      await client.query(
        `INSERT INTO picking_bms_orders
           (order_number, bms_order_id, bms_status, bms_created_at, bms_wave_id,
            shipping_method, ship_name, ship_country)
         SELECT o.n, o.id, o.st, (o.created::timestamptz AT TIME ZONE 'Europe/Paris'), o.wave,
                o.method, o.name, o.country
         FROM unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::int[],
                     $6::text[], $7::text[], $8::text[])
           AS o(n, id, st, created, wave, method, name, country)`,
        [
          snapshots.map(s => s.orderNumber),
          snapshots.map(s => s.bmsOrderId),
          snapshots.map(s => s.status),
          snapshots.map(s => s.createdAt),
          snapshots.map(s => s.bmsWaveId),
          snapshots.map(s => s.shippingMethod),
          snapshots.map(s => s.shipName),
          snapshots.map(s => s.shipCountry)
        ]
      );

      const lines = snapshots.flatMap(s => s.lines.map(l => ({ ...l, orderNumber: s.orderNumber })));
      await client.query(
        `INSERT INTO picking_bms_lines (order_number, sku, product_name, qty_to_ship, qty_reserved)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::int[])`,
        [
          lines.map(l => l.orderNumber),
          lines.map(l => l.sku),
          lines.map(l => l.name),
          lines.map(l => l.toShip),
          lines.map(l => l.reserved)
        ]
      );
    }

    await client.query(
      `INSERT INTO app_config (config_key, config_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = NOW()`,
      [SYNC_KEY, new Date().toISOString()]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

/**
 * BMS coupé (02/12/2026) : la « photo » est remplie par NOTRE règle à expédier
 * (toShipShadowService.computeOurs, comparée à BMS sans écart durable du 24/11
 * au 01/12/2026). Mêmes tables, donc tout le Picking (vues, vagues, réservé,
 * clôture) continue sans changer. Tout article à expédier est réservé : le site
 * l'a déjà retiré du disponible au paiement.
 */
const doRefreshWithoutBms = async () => {
  const r = await require('./toShipShadowService').computeOurs();
  if (!r) throw new Error('Règle « à expédier » éteinte (app_config.picking_shadow_since absente) : le Picking n\'a plus de liste.');
  const numbers = [...r.ours.keys()];
  const skus = [...new Set([...r.ours.values()].flatMap(m => [...m.keys()]))];
  const [{ rows: orders }, { rows: products }] = await Promise.all([
    pool.query(
      `SELECT wp_order_id::text AS n,
              trim(concat_ws(' ', COALESCE(NULLIF(shipping_first_name, ''), billing_first_name),
                                  COALESCE(NULLIF(shipping_last_name, ''), billing_last_name))) AS name,
              COALESCE(NULLIF(shipping_country, ''), billing_country) AS country
         FROM orders WHERE wp_order_id::text = ANY($1::text[])`,
      [numbers]
    ),
    pool.query(
      `SELECT DISTINCT ON (sku) sku, post_title FROM products
        WHERE sku = ANY($1::text[]) AND post_status <> 'trash'
        ORDER BY sku, (post_status = 'publish') DESC, id DESC`,
      [skus]
    ),
  ]);
  const orderBy = new Map(orders.map(o => [o.n, o]));
  const nameBy = new Map(products.map(p => [p.sku, p.post_title]));
  const snapshots = numbers.map((n) => {
    const info = r.oursInfo.get(n) || {};
    const o = orderBy.get(n) || {};
    return {
      orderNumber: n,
      bmsOrderId: null,
      status: 'processing',
      createdAt: null, // le Picking date par paid_date / post_date de la commande
      bmsWaveId: null,
      shippingMethod: info.shipping_method || null,
      shipName: o.name || null,
      shipCountry: o.country || null,
      lines: [...r.ours.get(n).entries()].map(([sku, qty]) => ({
        sku, name: nameBy.get(sku) || sku, toShip: Number(qty) || 0, reserved: Number(qty) || 0,
      })),
    };
  }).filter(s => s.lines.some(l => l.toShip > 0));

  // Une commande dont un remboursement attend la lecture de ses lignes sort de
  // notre règle quelques minutes (refundLinesService, */10). Sortie de la photo,
  // elle passerait pour EXPÉDIÉE (pickingModel.SHIPPED_SQL) et sa vague se
  // clôturerait : on garde ses lignes précédentes jusqu'à la lecture.
  const kept = new Set(snapshots.map(s => s.orderNumber));
  const { rows: waiting } = await pool.query(
    `SELECT b.order_number, b.shipping_method, b.ship_name, b.ship_country
       FROM picking_bms_orders b
       JOIN orders o ON o.wp_order_id::text = b.order_number
      WHERE NOT (b.order_number = ANY($1::text[]))
        AND EXISTS (SELECT 1 FROM refunds r WHERE r.wp_order_id = o.wp_order_id AND r.lines_synced_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM shipment_labels sl WHERE sl.order_number = b.order_number AND sl.status = 'active')`,
    [[...kept]]
  );
  if (waiting.length) {
    const { rows: lines } = await pool.query(
      'SELECT order_number, sku, product_name, qty_to_ship, qty_reserved FROM picking_bms_lines WHERE order_number = ANY($1::text[])',
      [waiting.map(w => w.order_number)]
    );
    for (const w of waiting) {
      snapshots.push({
        orderNumber: w.order_number, bmsOrderId: null, status: 'processing', createdAt: null, bmsWaveId: null,
        shippingMethod: w.shipping_method, shipName: w.ship_name, shipCountry: w.ship_country,
        lines: lines.filter(l => l.order_number === w.order_number)
          .map(l => ({ sku: l.sku, name: l.product_name, toShip: l.qty_to_ship, reserved: l.qty_reserved })),
      });
    }
  }
  await writeSnapshot(snapshots);

  const closed = await require('../models/pickingModel').closeShippedWaves();
  if (closed.length) console.log(`[Picking] Vague(s) clôturée(s) : ${closed.join(', ')}`);
  return { orders: snapshots.length, closedWaves: closed, recoveredOrders: [], syncedAt: new Date(), source: 'app' };
};

const doRefresh = async () => {
  if (await require('./bmsCut').isCut()) return doRefreshWithoutBms();
  const waves = await fetchAll('/v2/in-progress?filters[status]=new');
  const bmsWaves = new Map(waves.map(w => [String(w.reference), w.batch_id]));

  const orders = [];
  for (const status of BMS_STATUSES) {
    orders.push(...await fetchAll(`/v2/sales/orders?filters[status]=${status}`));
  }

  const snapshots = orders.map(o => toSnapshot(o, bmsWaves)).filter(Boolean);
  await writeSnapshot(snapshots);

  // Sortie de BMS, lot 1 : notre règle « à expédier » comparée à cette photo.
  // Sans attendre, et jamais d'échec qui remonte (toShipShadowService).
  require('./toShipShadowService').compareWithPhoto();

  // Une commande que BMS donne à expédier mais que yousync a perdue resterait
  // « Pas encore synchronisée » pour toujours : on la relit dans WooCommerce.
  const recovered = await importMissingBmsOrders().catch(err => {
    console.error('[Picking] Rattrapage des commandes absentes échoué :', err.message);
    return [];
  });

  // Le relevé dit ce qui reste à expédier : les vagues entièrement parties se
  // clôturent (lot 4). Chargé ici pour éviter une dépendance circulaire.
  const closed = await require('../models/pickingModel').closeShippedWaves();
  if (closed.length) console.log(`[Picking] Vague(s) clôturée(s) : ${closed.join(', ')}`);

  return { orders: snapshots.length, closedWaves: closed, recoveredOrders: recovered, syncedAt: new Date() };
};

let running = null;

/** Actualise la photo. Un appel pendant une actualisation en cours l'attend. */
const refresh = () => {
  if (!running) {
    running = doRefresh().finally(() => { running = null; });
  }
  return running;
};

/** @returns {Promise<?Date>} heure de la dernière photo */
const lastSyncAt = async () => {
  const { rows } = await pool.query('SELECT config_value FROM app_config WHERE config_key = $1', [SYNC_KEY]);
  return rows[0] ? new Date(rows[0].config_value) : null;
};

/** Actualise si la photo a plus de `maxAgeMs` (soirs et week-ends, hors cron). */
const ensureFresh = async (maxAgeMs = 2 * 60 * 1000) => {
  const last = await lastSyncAt();
  if (!last || Date.now() - last.getTime() > maxAgeMs) await refresh();
};

module.exports = { refresh, ensureFresh, lastSyncAt, toSnapshot };
