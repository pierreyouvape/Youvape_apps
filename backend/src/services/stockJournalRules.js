/**
 * Journal des mouvements de stock — règles pures, sans base (`tests/stockJournal.test.js`).
 *
 * Tant que BMS tourne, le journal PHYSIQUE est la copie du sien
 * (`GET /v2/stock-movements`, relu le 01/12/2026) :
 *   - `qty` toujours positif, le sens est donné par l'entrepôt : `from_warehouse_id`
 *     = sortie, `to_warehouse_id` = entrée ;
 *   - `new_qty` = stock PHYSIQUE après le mouvement, chaîne exacte ;
 *   - `category` = entier, dans l'ordre de l'énumération du Swagger ;
 *   - `created_at` en heure de Paris avec son décalage (« …+01:00 ») ;
 *   - `user_id` sans API pour le nom : 523 = le compte de l'app (le nom est dans
 *     le motif, « Prélèvement boutique n°1047 · Celyne »), les autres déduits
 *     des expéditions BMS (`bms_shipments.packer_name`).
 *
 * Le RÉSERVÉ n'existe pas dans l'historique BMS : on le suit nous-mêmes à partir
 * de la liste « à expédier » (toShipRules), voir diffReservations().
 */

const CATEGORIES = Object.freeze({
  1: 'shipment', 2: 'purchase_order', 3: 'credit_memo', 4: 'adjustment', 5: 'defective',
  6: 'product_return', 7: 'miscellaneous', 8: 'transfer', 9: 'system'
});

// Compte BMS de l'app : toutes ses écritures depuis le 03/11/2026.
const APP_BMS_USER = 523;

// Utilisateurs BMS d'avant l'app (déduits des expéditions, 01/12/2026). 561 :
// l'application mobile BMS de déstockage du PDA (Pierre), pas une personne.
const BMS_USERS = Object.freeze({
  543: 'Franck',
  544: 'Elena',
  562: 'Céline',
  561: 'Appli PDA BMS'
});

/**
 * À son installation (08-09/10/2025), BMS a rejoué les vieilles commandes :
 * « Force stock to ship » +N puis « Shipment » −N, ~97 000 mouvements à net zéro.
 * Le vrai départ est l'import du stock, « Qté mise à jour via import », le
 * 13/10/2025 17:49 (id 15310996, 3 518 produits ; un complément le 15/10). Avant :
 * 49 479 paires forçage + expédition, rien d'autre (vérifié le 01/12/2026).
 * Tout mouvement d'id inférieur est écarté.
 */
const FIRST_REAL_BMS_ID = 15310996;

/**
 * Régularisation du 19/11/2026 (2 113 commandes passées en « Livrée ») : BMS a
 * importé les vieilles commandes, créé des expéditions vides et SORTI le stock
 * (« Shipment #… (Order #…) » et « Force stock to ship order #… »), remis le
 * lendemain par « Annulation expeditions BMS des commandes regularisees du 19/11 ».
 * Fenêtre relevée dans le journal : les expéditions de l'app s'écrivent
 * « Expédition #… (Commande #…) », jamais « Shipment ».
 */
const INCIDENT_19_11 = Object.freeze({ from: '2026-11-19 22:00:00', to: '2026-11-20 23:59:59' });
const INCIDENT_RESTOCK_RE = /^Annulation expeditions BMS des commandes regularisees du 19\/11/i;
const BMS_NATIVE_RE = /^(Shipment #|Force stock to ship order)/i;

/** « 2026-11-30T18:50:15.000000+01:00 » → « 2026-11-30 18:50:15 » (heure de Paris). */
const parisTime = (value) => {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(String(value || ''));
  return m ? `${m[1]} ${m[2]}` : null;
};

/** +qty si le mouvement entre dans un entrepôt, −qty s'il en sort. */
const signedQty = (m) => {
  const q = Math.abs(Number(m.qty) || 0);
  return Number(m.from_warehouse_id) > 0 ? -q : q;
};

/**
 * Mouvement à ne PAS charger, et pourquoi.
 * @returns {null|'installation_bms'|'regularisation_19_11'}
 */
const parasiteReason = (m) => {
  if (Number(m.id) < FIRST_REAL_BMS_ID) return 'installation_bms';
  const at = parisTime(m.created_at);
  const c = String(m.comments || '').trim();
  if (INCIDENT_RESTOCK_RE.test(c)) return 'regularisation_19_11';
  if (at && at >= INCIDENT_19_11.from && at <= INCIDENT_19_11.to && BMS_NATIVE_RE.test(c)) {
    return 'regularisation_19_11';
  }
  return null;
};

const segments = (comment) => String(comment || '').split(' · ').map(s => s.trim()).filter(Boolean);

/** Un nom de personne : des lettres, pas de chiffre (« cmd 1273709 » n'en est pas un). */
const looksLikeName = (s) => !!s && s.length <= 60 && !/\d/.test(s) && /\p{L}/u.test(s);

/**
 * Qui a fait le mouvement. L'app écrit le nom dans le motif, après « · » :
 *   PDA · <nom> · <raison> · <note>         (pdaProductModel)
 *   Retour n°X · cmd Y · <nom>               (customerReturnModel)
 *   Inventaire[ emplacement] · <lieu> · <nom> (inventaire)
 *   Prélèvement boutique n°X · <nom>, Transfert n°X vers Y · <nom> (siteStock)
 * Les autres comptes BMS : leur nom connu. Le système (0, null) : personne.
 */
const personOf = (m) => {
  const user = m.user_id == null ? null : Number(m.user_id);
  const seg = segments(m.comments);
  if (seg.length >= 2) {
    if (/^PDA$/i.test(seg[0])) return looksLikeName(seg[1]) ? seg[1] : null;
    const last = seg[seg.length - 1];
    if (looksLikeName(last)) return last;
  }
  if (user && BMS_USERS[user]) return BMS_USERS[user];
  return null;
};

/** Raison écrite par le PDA (« PDA · Franck · Ajustement entrée · … »). */
const pdaReason = (comment) => {
  const seg = segments(comment);
  return /^PDA$/i.test(seg[0] || '') && seg[2] && !/\d{3,}/.test(seg[2]) ? seg[2] : null;
};

/**
 * Le mouvement BMS, lu pour le journal.
 * @returns {{bmsId, bmsProductId, sku, at, qty, newQty, category, kind, label,
 *            orderNumber, reference, supplier, person, comment, bmsUserId, warehouseId}}
 */
const classify = (m) => {
  const comment = String(m.comments || '').trim();
  const category = CATEGORIES[Number(m.category)] || String(m.category ?? '');
  const base = {
    bmsId: Number(m.id),
    bmsProductId: m.product_id == null ? null : Number(m.product_id),
    sku: m.sku ? String(m.sku) : null,
    at: parisTime(m.created_at),
    qty: signedQty(m),
    newQty: m.new_qty == null ? null : Number(m.new_qty),
    category,
    orderNumber: null,
    reference: null,
    supplier: null,
    person: personOf(m),
    comment: comment || null,
    bmsUserId: m.user_id == null ? null : Number(m.user_id),
    warehouseId: Number(m.from_warehouse_id) > 0 ? Number(m.from_warehouse_id) : (Number(m.to_warehouse_id) || null)
  };
  const order = /(?:Commande|Order|order|cmd) #?\s?(\d{5,})/.exec(comment);

  if (category === 'shipment') {
    return { ...base, kind: 'expedition', label: 'Expédition', orderNumber: order?.[1] || null };
  }
  if (category === 'purchase_order') {
    const po = /PO#\s*(\S+)(?:\s*\(supplier\s+(.+?)\))?\s*$/i.exec(comment);
    return { ...base, kind: 'reception', label: 'Réception', reference: po?.[1] || null, supplier: po?.[2] || null };
  }
  if (category === 'product_return' || /^Retour n°/i.test(comment)) {
    const ret = /^Retour n°\s*(\d+)/i.exec(comment);
    return { ...base, kind: 'retour', label: 'Retour client', reference: ret?.[1] || null, orderNumber: order?.[1] || null };
  }
  if (/^Prélèvement boutique/i.test(comment)) {
    const n = /n°\s*(\d+)/.exec(comment);
    return { ...base, kind: 'prelevement', label: 'Prélèvement boutique', reference: n?.[1] || null };
  }
  if (category === 'transfer' || /^Transfert n°/i.test(comment)) {
    const n = /n°\s*(\d+)/.exec(comment);
    return { ...base, kind: 'transfert', label: 'Transfert', reference: n?.[1] || null };
  }
  if (/^Inventaire/i.test(comment)) {
    return { ...base, kind: 'inventaire', label: 'Inventaire' };
  }
  if (/^PDA( ·|$)/i.test(comment)) {
    const reason = pdaReason(comment);
    return { ...base, kind: 'pda', label: reason ? `PDA · ${reason}` : 'PDA' };
  }
  if (/^Qté mise à jour via import/i.test(comment)) {
    return { ...base, kind: 'stock_initial', label: 'Import de stock BMS' };
  }
  if (BMS_NATIVE_RE.test(comment) && category === 'adjustment') {
    return { ...base, kind: 'forcage', label: 'Forçage BMS (stock manquant)', orderNumber: order?.[1] || null };
  }
  if (category === 'defective') return { ...base, kind: 'defectueux', label: 'Défectueux' };
  if (category === 'adjustment') return { ...base, kind: 'ajustement', label: 'Ajustement' };
  return { ...base, kind: 'divers', label: 'Divers' };
};

/**
 * Charge une suite de mouvements BMS (ordre des id) : écarte les parasites et
 * corrige le physique de ceux qui restent du trou que les parasites y laissent.
 * `offsets` (Map bmsProductId → écart en cours) est mis à jour, pour enchaîner
 * plusieurs lots.
 * @returns {{kept: object[], skipped: {installation_bms: number, regularisation_19_11: number}}}
 */
const prepareBatch = (movements, offsets = new Map()) => {
  const kept = [];
  const skipped = { installation_bms: 0, regularisation_19_11: 0 };
  for (const m of [...movements].sort((a, b) => Number(a.id) - Number(b.id))) {
    const reason = parasiteReason(m);
    const pid = Number(m.product_id);
    if (reason) {
      skipped[reason]++;
      // Les mouvements d'installation précèdent l'import du stock, qui repart de
      // zéro : ils ne laissent aucun écart à reporter.
      if (reason !== 'installation_bms') offsets.set(pid, (offsets.get(pid) || 0) + signedQty(m));
      continue;
    }
    const row = classify(m);
    if (row.qty === 0 || !row.at) continue;
    const off = offsets.get(pid) || 0;
    row.physicalAfter = row.newQty == null ? null : row.newQty - off;
    kept.push(row);
  }
  return { kept, skipped };
};

// ── Réservé ─────────────────────────────────────────────────────────────────

/**
 * Ce qu'il faut écrire pour que le réservé suive la liste « à expédier ».
 *
 * Deux sommes par commande et SKU :
 *   allocated = payée − libérée : ce que la liste a demandé de réserver ;
 *   open      = allocated − expédiée : ce qui est ENCORE réservé.
 * La liste se compare à `allocated`, jamais à `open` : une commande prélevée
 * (physique sorti, réservé tombé) reste dans la liste jusqu'à son étiquette,
 * et ne doit pas être réservée une seconde fois.
 *
 * @param {Map<string, Map<string, number>>} allocated
 * @param {Map<string, Map<string, number>>} open  - seulement les > 0
 * @param {Map<string, Map<string, number>>} ours  - liste « à expédier » (toShipRules.orderLines)
 * @param {{labelled: Set<string>, pendingRefund: Set<string>}} state
 *   labelled : commandes avec une étiquette active (le réservé tombera avec le
 *   mouvement d'expédition) ; pendingRefund : remboursement pas encore lu (on attend).
 * @returns {{orderNumber, sku, delta, kind: 'payee'|'liberee'}[]}
 */
const diffReservations = (allocated, open, ours, { labelled = new Set(), pendingRefund = new Set() } = {}) => {
  const out = [];
  for (const [n, lines] of ours) {
    for (const [sku, qty] of lines) {
      const cur = allocated.get(n)?.get(sku) || 0;
      if (qty > cur) {
        out.push({ orderNumber: n, sku, delta: qty - cur, kind: 'payee' });
      } else if (qty < cur) {
        // On ne libère jamais plus que ce qui reste réservé (le reste est déjà sorti).
        const free = Math.min(cur - qty, open.get(n)?.get(sku) || 0);
        if (free > 0) out.push({ orderNumber: n, sku, delta: -free, kind: 'liberee' });
      }
    }
  }
  for (const [n, lines] of open) {
    if (labelled.has(n) || pendingRefund.has(n)) continue;
    for (const [sku, cur] of lines) {
      if (cur <= 0 || ours.get(n)?.has(sku)) continue;
      out.push({ orderNumber: n, sku, delta: -cur, kind: 'liberee' });
    }
  }
  return out;
};

// Mouvements écrits par l'app (recordMovement) : sortes admises et libellé par défaut.
const APP_KINDS = Object.freeze({
  picking: 'Prélèvement',
  expedition: 'Expédition',
  reception: 'Réception',
  retour: 'Retour client',
  inventaire: 'Inventaire',
  pda: 'PDA',
  prelevement: 'Prélèvement boutique',
  transfert: 'Transfert',
  ajustement: 'Ajustement',
  defectueux: 'Défectueux',
  remis_en_rayon: 'Remis en rayon'
});

/** Physique après un mouvement de l'app : celui donné, sinon la chaîne (dernier + qty). */
const chainPhysical = (lastPhysical, qty, given) => {
  if (given != null && Number.isFinite(Number(given))) return Number(given);
  if (lastPhysical == null) return null;
  return Number(lastPhysical) + Number(qty);
};

/**
 * Pièces prélevées d'une vague → commandes de la vague. Le scan ne dit pas pour
 * quelle commande est la pièce : on sert les commandes dans l'ordre de la vague,
 * chacune au plus ce qu'elle attend encore. Le surplus éventuel reste sans commande.
 * @param {number} picked - pièces prélevées à attribuer
 * @param {{orderNumber: string, need: number, allocated: number}[]} orders - dans l'ordre de la vague
 * @returns {{orderNumber: string, qty: number}[]}
 */
const allocatePicked = (picked, orders) => {
  let left = Math.max(0, Number(picked) || 0);
  const out = [];
  for (const o of orders) {
    if (left <= 0) break;
    const room = Math.max(0, (Number(o.need) || 0) - (Number(o.allocated) || 0));
    const q = Math.min(room, left);
    if (q > 0) {
      out.push({ orderNumber: String(o.orderNumber), qty: q });
      left -= q;
    }
  }
  return out;
};

/** Ce qui reste à sortir à l'étiquette : attendu − déjà prélevé pour la commande. */
const labelRemainder = (need, allocated) => Math.max(0, (Number(need) || 0) - (Number(allocated) || 0));

/** Part du réservé qu'une expédition fait tomber : jamais plus que ce qui est réservé. */
const shipmentRelease = (openQty, shippedQty) =>
  Math.max(0, Math.min(Number(openQty) || 0, Math.abs(Number(shippedQty) || 0)));

/**
 * Lignes du journal d'un produit, avec physique / réservé / disponible.
 * Entrée : mouvements et évènements de réservation mêlés, tous ceux du produit.
 *   mouvement   : {src: 'mv', at, id, qty, physicalAfter, ...}
 *   réservation : {src: 'res', at, id, delta, kind, ...}
 * Le réservé à un instant = somme des delta jusque-là ; à heure égale, la
 * réservation passe avant le mouvement (l'expédition fait tomber le réservé sur
 * sa propre ligne). Avant `since`, réservé et disponible restent vides.
 * Les « expediee » ne s'affichent pas : elles sont portées par leur mouvement.
 * @returns {object[]} du plus récent au plus ancien
 */
const HIDDEN_RES_KINDS = new Set(['expediee', 'preleve', 'remise']);

const buildJournal = (entries, since) => {
  const sorted = [...entries].sort((a, b) =>
    (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
    || ((a.src === 'res' ? 0 : 1) - (b.src === 'res' ? 0 : 1))
    || (Number(a.id) - Number(b.id)));
  let physical = null;
  let reserved = 0;
  const rows = [];
  for (const e of sorted) {
    if (e.src === 'mv') {
      // Mouvement de l'app (après la coupure) : physique = le précédent + qty,
      // dans l'ordre des dates. Un prélèvement relu 5 min après son scan
      // s'insère ainsi à sa place, quel que soit l'ordre d'écriture.
      if (e.source === 'app') physical = (physical ?? 0) + (Number(e.qty) || 0);
      else if (e.physicalAfter != null) physical = e.physicalAfter;
    } else {
      reserved += Number(e.delta) || 0;
    }
    // Portés par leur mouvement (expédition, prélèvement, remise en rayon) : pas de ligne à part.
    if (e.src === 'res' && HIDDEN_RES_KINDS.has(e.kind)) continue;
    const tracked = !!since && e.at >= since;
    rows.push({
      ...e,
      physical,
      reserved: tracked ? reserved : null,
      available: tracked && physical != null ? physical - reserved : null
    });
  }
  return rows.reverse();
};

module.exports = {
  CATEGORIES, APP_BMS_USER, BMS_USERS, FIRST_REAL_BMS_ID, INCIDENT_19_11,
  APP_KINDS, parisTime, signedQty, parasiteReason, personOf, classify, prepareBatch,
  diffReservations, chainPhysical, allocatePicked, labelRemainder, shipmentRelease, buildJournal
};
