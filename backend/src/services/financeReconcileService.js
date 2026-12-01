/**
 * Contrôle nocturne base ↔ WooCommerce des chiffres financiers (30 derniers jours).
 *
 * Pourquoi : le 01/12/2026, le CA de l'onglet Financier ne correspondait pas à
 * celui de WooCommerce. Trois trous de synchro, jamais signalés :
 *   - 1 044 commandes du 23 au 31/07/2025 et 76 du 16 au 18/02/2026 absentes ;
 *   - 78 remboursements de nov. 2025 à févr. 2026 absents ;
 *   - 1 553 commandes présentes mais aux lignes produit incomplètes (TVA
 *     sous-estimée, CA HT surestimé de 1 000 à 1 650 €/mois d'août 2025 à janv. 2026).
 *
 * `orderReconcileService` couvre les commandes ABSENTES ou au statut/date en
 * retard, sur 5 jours au plus. Il ne voit ni une commande présente mais
 * incomplète, ni un remboursement perdu sur une commande déjà à jour. Ce
 * contrôle-ci compare, commande par commande, ce que WooCommerce Analytics a
 * compté (total TTC, TVA, statut) et la liste des remboursements à notre base.
 *
 * Écart trouvé → réimport par les écrivains habituels (`wcOrderImportService`,
 * `refundLinesService.syncOrder`), alerte, et trace dans app_config.
 *
 * Source : `wc-analytics/reports/orders` (une requête légère par page, pas de
 * chargement de commande côté site) et `wc/v3/refunds`.
 */

const pool = require('../config/database');
const appConfigModel = require('../models/appConfigModel');
const { sendAlert } = require('./alertService');
const refundLinesService = require('./refundLinesService');
const wcOrderImportService = require('./wcOrderImportService');

const DAYS = 30;
const PER_PAGE = 100;
const MAX_PAGES = 200;
const PAGE_PAUSE_MS = 500;
const IMPORT_PAUSE_MS = 300;
// Au-delà, on répare par lots d'une nuit à l'autre : un trou énorme est d'abord
// une panne à comprendre, pas à réimporter à l'aveugle en pleine nuit.
const MAX_REPAIRS_PER_RUN = 400;
// Écart toléré (arrondis WooCommerce sur la TVA du port).
const TOLERANCE = 0.02;

const LAST_RUN_KEY = 'finance_reconcile_last';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (n) => Math.round(n * 100) / 100;
const parisDay = (date) => date.toLocaleString('sv-SE', { timeZone: 'Europe/Paris' }).slice(0, 10);

/**
 * Commandes en écart entre WooCommerce Analytics et notre base.
 *
 * @param {{order_id, status, total_sales, net_total}[]} wcOrders lignes Analytics
 *        (les remboursements y figurent en lignes négatives : ignorés ici)
 * @param {{wp_order_id, post_status, order_total, port, tva}[]} dbOrders
 * @returns {{id: number, reason: 'absente'|'statut'|'total'|'tva', wc?: number, db?: number}[]}
 */
const findOrderGaps = (wcOrders, dbOrders) => {
  const known = new Map(dbOrders.map((o) => [Number(o.wp_order_id), o]));
  const gaps = [];
  for (const o of wcOrders) {
    const total = Number(o.total_sales);
    if (!(total >= 0)) continue; // ligne de remboursement
    const id = Number(o.order_id);
    const local = known.get(id);
    if (!local) { gaps.push({ id, reason: 'absente' }); continue; }
    if (o.status && local.post_status !== `wc-${o.status}`) { gaps.push({ id, reason: 'statut' }); continue; }
    if (Math.abs(total - Number(local.order_total)) > TOLERANCE) {
      gaps.push({ id, reason: 'total', wc: total, db: Number(local.order_total) });
      continue;
    }
    if (total > 0) {
      // TVA chez WC = TTC − HT net (produits + frais) − port HT.
      const wcTax = round2(total - Number(o.net_total) - Number(local.port || 0));
      if (Math.abs(wcTax - Number(local.tva)) > TOLERANCE) {
        gaps.push({ id, reason: 'tva', wc: wcTax, db: round2(Number(local.tva)) });
      }
    }
  }
  return gaps;
};

/**
 * Remboursements WooCommerce absents de notre base, ou au montant différent.
 * @returns {{orderId: number, refundId: number, reason: 'absent'|'montant'}[]}
 */
const findRefundGaps = (wcRefunds, dbRefunds) => {
  const known = new Map(dbRefunds.map((r) => [Number(r.wp_refund_id), Number(r.refund_amount)]));
  const gaps = [];
  for (const r of wcRefunds) {
    const amount = Math.abs(Number(r.amount) || 0);
    const local = known.get(Number(r.id));
    if (local === undefined) gaps.push({ orderId: Number(r.parent_id), refundId: Number(r.id), reason: 'absent' });
    else if (Math.abs(local - amount) > TOLERANCE) gaps.push({ orderId: Number(r.parent_id), refundId: Number(r.id), reason: 'montant' });
  }
  return gaps;
};

const listPages = async (path, namespace, params) => {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = await wcOrderImportService.wcRequest('get', path, null, namespace,
      { params: { ...params, per_page: PER_PAGE, page }, timeout: 90000 });
    if (!Array.isArray(rows)) throw new Error(`Réponse inattendue de ${namespace}${path}`);
    all.push(...rows);
    if (rows.length < PER_PAGE) return all;
    await sleep(PAGE_PAUSE_MS);
  }
  throw new Error(`${namespace}${path} : plus de ${MAX_PAGES} pages, contrôle abandonné`);
};

const dbOrdersFor = async (ids) => {
  if (ids.length === 0) return [];
  const { orderVatCTE } = require('../controllers/financierController');
  const { rows } = await pool.query(`
    WITH ${orderVatCTE('SELECT unnest($1::bigint[])')}
    SELECT o.wp_order_id, o.post_status, o.order_total, COALESCE(o.order_shipping, 0) AS port,
           COALESCE(t.tva, 0) AS tva
      FROM orders o
      LEFT JOIN tva_reelle t ON t.wp_order_id = o.wp_order_id
     WHERE o.wp_order_id = ANY($1::bigint[])`, [ids]);
  return rows;
};

let running = false;

/**
 * Une passe de contrôle. Ne lève jamais : un échec ne doit pas gêner le cron.
 * @param {{days?: number, repair?: boolean}} options repair=false : constat seul
 */
const run = async ({ days = DAYS, repair = true } = {}) => {
  if (running) return null;
  running = true;
  try {
    const now = new Date();
    const from = parisDay(new Date(now.getTime() - days * 86400000));
    // Jusqu'à hier soir : la journée en cours bouge encore.
    const to = parisDay(new Date(now.getTime() - 86400000));

    const wcOrders = await listPages('/reports/orders', 'wc-analytics', {
      after: `${from}T00:00:00`, before: `${to}T23:59:59`,
      _fields: 'order_id,status,total_sales,net_total',
    });
    const wcRefunds = await listPages('/refunds', 'wc/v3', {
      after: `${from}T00:00:00`, before: `${to}T23:59:59`,
      _fields: 'id,parent_id,amount',
    });

    const orderIds = [...new Set(wcOrders.filter((o) => Number(o.total_sales) >= 0).map((o) => Number(o.order_id)))];
    const orderGaps = findOrderGaps(wcOrders, await dbOrdersFor(orderIds));

    const { rows: dbRefunds } = await pool.query(
      'SELECT wp_refund_id, refund_amount FROM refunds WHERE wp_refund_id = ANY($1::bigint[])',
      [wcRefunds.map((r) => Number(r.id))]
    );
    const refundGaps = findRefundGaps(wcRefunds, dbRefunds);

    // Une commande réimportée relit aussi ses remboursements : pas de double passe.
    const orderGapIds = new Set(orderGaps.map((g) => g.id));
    const refundOrders = [...new Set(refundGaps.map((g) => g.orderId))].filter((id) => !orderGapIds.has(id));

    const repaired = [];
    const errors = [];
    if (repair) {
      const work = [
        ...orderGaps.map((g) => ({ id: g.id, kind: 'commande' })),
        ...refundOrders.map((id) => ({ id, kind: 'remboursement' })),
      ].slice(0, MAX_REPAIRS_PER_RUN);
      for (const w of work) {
        try {
          if (w.kind === 'commande') {
            const result = await wcOrderImportService.importOrder(w.id);
            if (!result.imported) continue;
          }
          await refundLinesService.syncOrder(w.id, { withRefunds: true });
          repaired.push(w.id);
        } catch (err) {
          errors.push({ id: w.id, error: err.response?.status ? `HTTP ${err.response.status}` : err.message });
        }
        await sleep(IMPORT_PAUSE_MS);
      }
    }

    const byReason = orderGaps.reduce((acc, g) => ({ ...acc, [g.reason]: (acc[g.reason] || 0) + 1 }), {});
    const trace = {
      at: now.toISOString(),
      from, to,
      orders_checked: orderIds.length,
      refunds_checked: wcRefunds.length,
      order_gaps: byReason,
      refund_gaps: refundGaps.length,
      repaired: repaired.length,
      errors,
    };
    await appConfigModel.upsert(LAST_RUN_KEY, JSON.stringify(trace));

    const total = orderGaps.length + refundOrders.length;
    if (total > 0) {
      const lines = [
        `Controle financier ${from} -> ${to} : ${orderIds.length} commandes et ${wcRefunds.length} remboursements compares a WooCommerce.`,
      ];
      if (orderGaps.length) {
        lines.push(`Commandes en ecart : ${Object.entries(byReason).map(([k, v]) => `${v} ${k}`).join(', ')}.`);
        lines.push(orderGaps.slice(0, 20).map((g) => `- #${g.id} (${g.reason}${g.wc !== undefined ? ` : WC ${g.wc} / base ${g.db}` : ''})`).join('\n'));
      }
      if (refundGaps.length) lines.push(`Remboursements absents ou differents : ${refundGaps.length}.`);
      lines.push(repair ? `Reimportees : ${repaired.length}.` : 'Constat seul, rien reimporte.');
      if (errors.length) lines.push(`Echecs : ${errors.map((e) => `#${e.id} ${e.error}`).join(', ')}.`);
      if (total > MAX_REPAIRS_PER_RUN) lines.push(`Au plus ${MAX_REPAIRS_PER_RUN} reparations par nuit : la suite la nuit prochaine.`);
      console.warn(`[Controle financier] ${total} ecart(s), ${repaired.length} reimporte(s)`);
      sendAlert(`Financier : ${total} ecart(s) avec WooCommerce`, lines.join('\n\n')).catch(() => {});
    } else {
      console.log(`[Controle financier] ${from} -> ${to} : aucun ecart (${orderIds.length} commandes, ${wcRefunds.length} remboursements)`);
    }
    return trace;
  } catch (err) {
    console.error('[Controle financier] Passe interrompue :', err.response?.status ? `HTTP ${err.response.status}` : err.message);
    sendAlert('Financier : controle WooCommerce interrompu', `La passe nocturne a echoue : ${err.message}`).catch(() => {});
    return null;
  } finally {
    running = false;
  }
};

// Écart HT au-delà duquel une période n'est pas confirmée. Mesuré le 01/12/2026 :
// de janv. 2025 à nov. 2026, une fois les trous comblés, l'écart mensuel reste sous
// 200 € — commandes à cheval sur deux mois, datées différemment des deux côtés.
const VERIFY_TOLERANCE_HT = 200;

/**
 * Confronte les totaux de la déclaration comptable à WooCommerce Analytics, en direct.
 * WC : TTC net = total_sales (ventes − remboursements), TVA = taxes, HT = TTC − TVA.
 *
 * Dit aussi si le contrôle de nuit a couvert la fin de la période (`nightly.covers`) :
 * tant qu'il n'est pas passé, une commande perdue par la synchro n'a pas encore été
 * réimportée, et la comparaison le montrerait en écart.
 *
 * Ne lève jamais : WC injoignable = statut 'indisponible', la déclaration s'affiche quand même.
 */
const verifyPeriod = async ({ dateFrom, dateTo }, totals) => {
  const checkedAt = new Date().toISOString();
  let nightly = null;
  try {
    const row = await appConfigModel.get(LAST_RUN_KEY);
    const last = row?.config_value ? JSON.parse(row.config_value) : null;
    if (last) nightly = { at: last.at, to: last.to, covers: !!(last.to && dateTo && last.to >= dateTo.slice(0, 10)) };
  } catch { /* trace illisible : sans effet sur la comparaison */ }

  try {
    const data = await wcOrderImportService.wcRequest('get', '/reports/revenue/stats', null, 'wc-analytics', {
      params: { after: `${dateFrom}T00:00:00`, before: `${dateTo.slice(0, 10)}T23:59:59`, interval: 'year' },
      timeout: 60000,
    });
    const t = data && data.totals;
    if (!t || t.total_sales === undefined || t.taxes === undefined) throw new Error('réponse inattendue');
    const wc = { ttc: round2(Number(t.total_sales)), tva: round2(Number(t.taxes)) };
    wc.ht = round2(wc.ttc - wc.tva);
    const ecart = {
      ttc: round2(totals.ca_ttc_net - wc.ttc),
      ht: round2(totals.ca_ht_net - wc.ht),
      tva: round2(totals.tva_net - wc.tva),
    };
    return {
      status: Math.abs(ecart.ht) <= VERIFY_TOLERANCE_HT ? 'ok' : 'ecart',
      tolerance_ht: VERIFY_TOLERANCE_HT,
      wc, ecart, checked_at: checkedAt, nightly,
    };
  } catch (err) {
    return { status: 'indisponible', error: err.response?.status ? `HTTP ${err.response.status}` : err.message, checked_at: checkedAt, nightly };
  }
};

module.exports = { run, verifyPeriod, findOrderGaps, findRefundGaps, LAST_RUN_KEY, VERIFY_TOLERANCE_HT };
