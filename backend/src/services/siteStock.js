/**
 * Stock du SITE (EMC) — point unique pour en retirer (ou y remettre) des pièces,
 * et pour le lire.
 *
 * Tant que BMS tourne, le stock du site fait foi dans BMS : on y crée un
 * mouvement (jamais une quantité absolue, pour ne pas écraser une vente web
 * passée entre-temps).
 *
 * BMS coupé (`bmsCut`, 02/12/2026), c'est le stock WooCommerce qui fait foi :
 *   - écriture = `stock/adjust` du plugin youvape-logistique, en DELTA, avec un
 *     identifiant de mouvement STABLE fourni par l'appelant (`movementId`) :
 *     renvoyé après une réponse perdue, le plugin répond « already » et
 *     n'écrit jamais deux fois ;
 *   - le stock WC est le DISPONIBLE (WooCommerce le baisse lui-même au paiement) ;
 *     le PHYSIQUE = disponible + réservé (articles des commandes payées pas
 *     encore expédiées, notre règle « à expédier ») ;
 *   - chaque écriture confirmée est inscrite au journal de stock
 *     (stockJournalService.recordMovement), sans jamais faire échouer l'écriture.
 *
 * Renvoie { ref, stockAfter? } (n° du mouvement, peut être null). Lève en cas
 * d'échec ; `uncertain: true` quand le mouvement a pu passer malgré l'erreur.
 */

const pool = require('../config/database');
const bmsApiModel = require('../models/bmsApiModel');
const pdaProductModel = require('../models/pdaProductModel');
const bmsCut = require('./bmsCut');

// ── Sans BMS : WooCommerce par le plugin ────────────────────────────────────

/** Codes du plugin qui disent « rien n'a été fait, on peut renvoyer » (§8 de la note du plugin). */
const NOTHING_DONE = ['STOCK_UPDATE_FAILED', 'EXCEPTION', 'STOCK_CHANGES_DISABLED', 'INVALID_LINE'];
/** Codes qui laissent l'état inconnu : on ne renvoie pas seul, un humain vérifie. */
const UNKNOWN_STATE = ['MOVEMENT_PENDING', 'DB_ERROR'];

const MOVEMENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** Produit du site par SKU : id WooCommerce à envoyer au plugin, id chez nous. */
const productBySku = async (sku, db = pool) => {
  const { rows } = await db.query(
    `SELECT id, wp_product_id, product_type, stock, manage_stock, post_status
       FROM products
      WHERE sku = $1 AND post_status <> 'trash'
      ORDER BY (post_status = 'publish') DESC, id DESC
      LIMIT 1`,
    [String(sku)]
  );
  return rows[0] || null;
};

/**
 * Réservé par nos commandes « à expédier », par SKU. Fourni par le journal de
 * stock (toShipShadowService.computeOurs, notre règle sans la photo BMS).
 * @param {string[]} skus
 * @returns {Promise<Map<string, number>>}
 */
const reservedBySku = async (skus) => {
  const out = new Map(skus.map(s => [String(s), 0]));
  // { ours: Map<commande, Map<sku, qté>>, oursInfo } ; null si la règle est éteinte
  // (app_config.picking_shadow_since absente) : sans elle, pas de réservé fiable.
  const r = await require('./toShipShadowService').computeOurs();
  if (!r || !(r.ours instanceof Map)) {
    throw new Error('Réservé illisible : la liste « à expédier » est éteinte (picking_shadow_since).');
  }
  for (const lines of r.ours.values()) {
    for (const [sku, qty] of lines) {
      const key = String(sku);
      if (out.has(key)) out.set(key, out.get(key) + (Number(qty) || 0));
    }
  }
  return out;
};

/** Stock du site d'un produit, sans BMS : { available, physical, reserved }. */
const readFromSite = async (sku) => {
  const p = await productBySku(sku);
  if (!p) throw new Error(`SKU ${sku} inconnu du site.`);
  const available = Number(p.stock) || 0;
  const reserved = (await reservedBySku([sku])).get(String(sku)) || 0;
  return { available, physical: available + reserved, reserved };
};

/**
 * Un mouvement envoyé au plugin. `qty` > 0, le sens par `direction`.
 * @returns {Promise<{ ref: string, stockAfter: ?number }>}
 */
const moveOnSite = async ({ sku, qty, comment, direction, movementId, journal }) => {
  const n = Math.round(Number(qty));
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Quantité invalide (${qty}).`);
  if (!movementId || !MOVEMENT_ID_RE.test(String(movementId))) {
    // Sans identifiant stable, un renvoi après une réponse perdue doublerait le mouvement.
    throw new Error(`Identifiant de mouvement absent ou invalide (${movementId}) : rien n'est envoyé.`);
  }
  const p = await productBySku(sku);
  if (!p || !p.wp_product_id) throw new Error(`SKU ${sku} inconnu du site : rien n'est envoyé.`);

  const delta = direction === 'out' ? -n : n;
  const logistiqueService = require('./logistiqueService');
  let result;
  try {
    [result] = await logistiqueService.postBatch('/stock/adjust', 'movements', [{
      movement_id: String(movementId),
      product_id: Number(p.wp_product_id),
      delta,
      reason: String(comment || '').slice(0, 190),
    }]);
  } catch (error) {
    if (error.code === 'PLUGIN_ABSENT' || error.statusCode === 503) throw error;
    // Délai dépassé ou réponse perdue : le plugin a pu écrire. Renvoyer avec le
    // MÊME identifiant est sans risque (il répondra « already »).
    throw Object.assign(
      new Error(`Réponse du site incertaine (${error.message}) : le mouvement ${movementId} a pu passer. `
        + 'Réessayer est sans risque, le site ne l\'écrira pas deux fois.'),
      { uncertain: true }
    );
  }

  if (result?.result === 'applied' || result?.result === 'already') {
    const stockAfter = Number.isFinite(Number(result.stock_after)) ? Number(result.stock_after) : null;
    if (stockAfter !== null) {
      // Miroir local tout de suite : yousync le confirmera à son passage.
      pool.query('UPDATE products SET stock = $2 WHERE id = $1', [p.id, stockAfter])
        .catch((e) => console.error('[Stock site] Miroir local non mis à jour :', e.message));
    }
    if (result.result === 'applied' && journal) {
      try {
        await require('./stockJournalService').recordMovement({
          sku: String(sku),
          productId: p.id,
          qty: delta,
          comment: comment || null,
          ...journal,
        });
      } catch (error) {
        console.error(`[Stock site] Journal non écrit pour ${movementId} :`, error.message);
      }
    }
    return { ref: String(movementId), stockAfter };
  }

  const code = result?.code || (result?.result === 'not_processed' ? 'TIME_BUDGET' : 'REPONSE_INATTENDUE');
  const message = `${code} : ${result?.message || 'réponse du plugin illisible pour ce mouvement'}`;
  if (UNKNOWN_STATE.includes(code)) {
    throw Object.assign(new Error(`État inconnu sur le site, VÉRIFIEZ le stock avant de réessayer : ${message}`), { uncertain: true });
  }
  if (result?.result === 'not_processed' || NOTHING_DONE.includes(code)) {
    throw new Error(`Rien n'a été fait sur le site, à réessayer : ${message}`);
  }
  throw new Error(`Refusé par le site : ${message}`);
};

// ── Avec BMS (avant la coupure) ─────────────────────────────────────────────

const moveInBms = async ({ sku, qty, comment, direction }) => {
  const comments = String(comment).slice(0, 100);
  const bmsProductId = await pdaProductModel.findBmsProductId(sku);
  const warehouse = direction === 'out'
    ? { from_warehouse_id: pdaProductModel.BMS_WAREHOUSE_ID }
    : { to_warehouse_id: pdaProductModel.BMS_WAREHOUSE_ID };
  let created;
  try {
    created = await bmsApiModel.apiCall('/v2/stock-movements', 'POST', {
      product_id: bmsProductId,
      ...warehouse,
      qty,
      category: 'miscellaneous',
      comments,
    });
  } catch (error) {
    if (/BMS API error: 4\d\d/.test(error.message) || /Too Many Attempts/i.test(error.message)) throw error;
    throw Object.assign(
      new Error(`Réponse BMS incertaine, VÉRIFIEZ le mouvement dans BMS avant de réessayer : ${error.message}`),
      { uncertain: true }
    );
  }
  const ref = await pdaProductModel.findMovementId(created, bmsProductId, comments, qty);
  return { ref: ref == null ? null : String(ref) };
};

// ── Points d'entrée ─────────────────────────────────────────────────────────

/**
 * @param {object} args
 * @param {string} args.sku
 * @param {number} args.qty - pièces, > 0
 * @param {string} args.comment - motif lisible (journal du site / de BMS)
 * @param {'in'|'out'} args.direction
 * @param {string} [args.movementId] - identifiant STABLE du mouvement, obligatoire sans BMS
 * @param {object} [args.journal] - { kind, label, reference, orderNumber, supplier, person } pour le journal
 * @param {boolean} [args.checkPhysical=true] - une sortie au-delà du physique est refusée
 */
const move = async ({ sku, qty, comment, direction, movementId, journal, checkPhysical = true }) => {
  if (!sku) throw new Error('Produit sans SKU : inconnu du stock du site.');
  const cut = await bmsCut.isCut();
  if (direction === 'out' && checkPhysical) {
    const stock = cut ? await readFromSite(sku) : await pdaProductModel.readBmsStock(sku);
    if (qty > stock.physical) {
      throw new Error(`Stock physique du site (${stock.physical}) inférieur à la sortie (${qty}) : à vérifier.`);
    }
  }
  return cut
    ? moveOnSite({ sku, qty, comment, direction, movementId, journal })
    : moveInBms({ sku, qty, comment, direction });
};

const removeFromSite = (args) => move({ ...args, direction: 'out' });

/** Entrée de pièces au stock du site (annulation d'un prélèvement, réception, retour…). */
const returnToSite = (args) => move({ ...args, direction: 'in' });

/**
 * Stock du site d'un produit, en direct : { available, physical, reserved }.
 * `available` = ce qui n'est pas déjà réservé par une commande internet en cours.
 */
const readSiteStock = async (sku) => {
  if (await bmsCut.isCut()) return readFromSite(sku);
  const s = await pdaProductModel.readBmsStock(sku);
  return { available: Number(s.available) || 0, physical: Number(s.physical) || 0, reserved: Number(s.reserved) || 0 };
};

module.exports = { removeFromSite, returnToSite, readSiteStock, reservedBySku, productBySku, move };
