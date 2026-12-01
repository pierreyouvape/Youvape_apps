/**
 * Coupure de BMS — l'interrupteur unique (prévue le 02/12/2026).
 *
 * `app_config.bms_cut_at` = instant ISO de la coupure. Absent, vide ou dans le
 * futur : BMS tourne comme avant, rien ne change. Atteint : plus AUCUN appel à
 * BMS, chaque circuit prend son chemin « sans BMS » :
 *   - Picking : la liste vient de notre règle (toShipRules), plus de la photo BMS ;
 *   - Packing : plus de confirmation à BMS, le statut et le mail partent par
 *     `order/ship` du plugin youvape-logistique ;
 *   - stock : toute entrée / sortie passe par `stock/adjust` du plugin
 *     (siteStock.js), le physique se lit = stock du site + réservé ;
 *   - emplacements : écrits chez nous (`products.shelf_location`) ;
 *   - crons BMS : ne font plus rien.
 *
 * Revenir en arrière = vider la clé. ⚠️ Rebrancher l'intégration côté BMS lui
 * fait réimporter les commandes modifiées entre-temps (incident du 19/11/2026).
 */

const appConfigModel = require('../models/appConfigModel');

const KEY = 'bms_cut_at';
const TTL_MS = 30 * 1000;
let cache = { at: 0, value: null };

/** Instant de la coupure (Date), ou null si BMS n'est pas coupé / clé illisible. */
const cutAt = async () => {
  if (Date.now() - cache.at < TTL_MS) return cache.value;
  let value = null;
  try {
    const row = await appConfigModel.get(KEY);
    const d = row?.config_value ? new Date(row.config_value) : null;
    value = d && !Number.isNaN(d.getTime()) ? d : null;
  } catch (error) {
    // Base injoignable : on garde la dernière valeur connue plutôt que de basculer.
    console.error('[BMS coupé] Lecture de l\'interrupteur impossible :', error.message);
    return cache.value;
  }
  cache = { at: Date.now(), value };
  return value;
};

/** BMS est-il coupé, maintenant ? */
const isCut = async () => {
  const d = await cutAt();
  return d !== null && d.getTime() <= Date.now();
};

/** Lève si BMS est coupé : pour les gestes qui n'ont plus de sens sans lui. */
const assertNotCut = async (what = 'Cette action') => {
  if (await isCut()) {
    throw Object.assign(new Error(`${what} passait par BMS, qui est coupé depuis la bascule.`), { statusCode: 409, code: 'BMS_CUT' });
  }
};

/** Pour les tests et après un changement de l'interrupteur depuis l'app. */
const resetCache = () => { cache = { at: 0, value: null }; };

module.exports = { KEY, cutAt, isCut, assertNotCut, resetCache };
