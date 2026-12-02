/**
 * Retours client — règles pures (sans base ni BMS), testées par tests/returns.test.js.
 *
 * Cadrage validé avec Pierre le 09/10/2026 : un retour porte sur des lignes de
 * commande ; à la validation, chaque pièce reçoit une destination (remise en
 * stock, SAV fournisseur, ou rien) choisie par l'opérateur SAV.
 */

const REASONS = {
  defaut: 'Défaut',
  erreur_expedition: "Erreur d'expédition",
  retractation: 'Rétractation',
  non_recupere: 'Commande non récupérée',
  erreur_adressage: "Erreur d'adressage",
  retour_transporteur: 'Retour transporteur par erreur',
  // Déclaré par son propre bouton (declareLost), jamais par « Créer un retour ».
  colis_perdu: 'Colis perdu',
};

const LOST_REASON = 'colis_perdu';

/** Colis revenu seul (transporteur, non réclamé) : créé sans ticket, il en prend un. */
const ORDER_TICKET_REASONS = ['retour_transporteur', 'non_recupere'];

const OUTCOMES = {
  renvoi: 'Renvoi',
  reexpedition: 'Réparé / même produit renvoyé',
  points: 'Points fidélité',
  remboursement: 'Remboursement',
  aucune: 'Aucune',
};

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Code imprimé sur l'étiquette retour (`R56-1267197`, cf. createLabel), stocké
 * nulle part. Séparateur libre : selon son réglage clavier, la douchette change
 * le « - » (« § » sur Mac). Au moins 6 chiffres de commande : « R2D2 » reste du texte.
 */
const parseReturnCode = (term) => {
  const match = /^R(\d+)\D(\d{6,})$/i.exec(String(term ?? '').trim());
  return match ? { returnId: match[1], wpOrderId: match[2] } : null;
};

/** Prix payé TTC d'une pièce de la ligne (remises comprises). */
const unitPaid = (line) => {
  const qty = Number(line.qty) || 0;
  if (!qty) return 0;
  return round2((Number(line.line_total || 0) + Number(line.line_tax || 0)) / qty);
};

/**
 * Rattache les composants d'un pack woosb à leur pack.
 *
 * WooCommerce écrit le pack (avec le prix), puis chacun de ses composants à
 * 0 €, juste derrière. Un composant se reconnaît donc à sa position, à son prix
 * nul et à son produit (ou sa déclinaison) listé dans `woosb_ids` du pack.
 *
 * @param {Array<{order_item_id, product_id, variation_id, line_total, product_type, woosb_ids}>} lines
 *   triées par order_item_id
 * @returns {Map<order_item_id, order_item_id du pack>}
 */
const bundleParents = (lines) => {
  const parents = new Map();
  let current = null;
  for (const l of lines) {
    if (l.product_type === 'woosb') {
      const ids = (Array.isArray(l.woosb_ids) ? l.woosb_ids : []).map(c => String(c.id));
      current = { id: l.order_item_id, ids: new Set(ids) };
      continue;
    }
    const free = Number(l.line_total || 0) === 0;
    const listed = current && (current.ids.has(String(l.product_id)) || current.ids.has(String(l.variation_id)));
    if (current && free && listed) parents.set(l.order_item_id, current.id);
    else current = null;
  }
  return parents;
};

/**
 * Lignes à créer pour une sélection. Cocher un pack emporte ses composants au
 * prorata (2 packs sur 3 → les 2/3 de chaque composant) : c'est sur eux que
 * se fait la remise en stock. Un composant peut aussi être retourné seul.
 *
 * @param {Array} lines  lignes de la commande, avec `returnable` (quantité encore retournable)
 * @param {Array<{orderItemId, qty}>} selection
 * @returns {Array<{line, qty, bundleOf: ?order_item_id}>}
 */
const expandSelection = (lines, selection) => {
  const byId = new Map(lines.map(l => [String(l.order_item_id), l]));
  const parents = bundleParents(lines);
  const chosen = new Map();

  for (const s of selection || []) {
    const qty = Number(s.qty);
    if (!qty) continue;
    const line = byId.get(String(s.orderItemId));
    if (!line) throw httpError(400, `Ligne ${s.orderItemId} absente de la commande.`);
    if (!Number.isInteger(qty) || qty < 0) throw httpError(400, `Quantité invalide pour « ${line.name} ».`);
    chosen.set(String(line.order_item_id), qty);
  }

  const out = [];
  for (const line of lines) {
    const key = String(line.order_item_id);
    if (line.product_type === 'woosb') {
      const qty = chosen.get(key);
      if (!qty) continue;
      if (qty > line.returnable) throw httpError(400, `« ${line.name} » : ${line.returnable} au plus.`);
      out.push({ line, qty, bundleOf: null });
      for (const comp of lines.filter(c => parents.get(c.order_item_id) === line.order_item_id)) {
        const compQty = Math.min(comp.returnable, Math.round((comp.qty * qty) / line.qty));
        if (compQty > 0) out.push({ line: comp, qty: compQty, bundleOf: line.order_item_id });
      }
      continue;
    }
    const parent = parents.get(line.order_item_id);
    // Composant d'un pack coché : déjà pris avec lui.
    if (parent && chosen.get(String(parent))) continue;
    const qty = chosen.get(key);
    if (!qty) continue;
    if (qty > line.returnable) throw httpError(400, `« ${line.name} » : ${line.returnable} au plus.`);
    out.push({ line, qty, bundleOf: null });
  }

  if (!out.length) throw httpError(400, 'Aucun article sélectionné.');
  return out;
};

/**
 * Contrôle la destination des pièces d'une ligne à la validation.
 * Toutes les pièces doivent en avoir une ; sans retour exigé, rien ne
 * revient : ni remise en stock, ni SAV fournisseur (la pièce est chez le client).
 */
const checkDestination = (line, d, returnRequired) => {
  const restock = Number(d?.restock) || 0;
  const supplier = Number(d?.supplier) || 0;
  const noRestock = Number(d?.noRestock) || 0;
  const name = line.name || line.sku;
  for (const n of [restock, supplier, noRestock]) {
    if (!Number.isInteger(n) || n < 0) throw httpError(400, `« ${name} » : quantité invalide.`);
  }
  if (restock + supplier + noRestock !== line.qty) {
    throw httpError(400, `« ${name} » : ${line.qty} pièce(s) à répartir, ${restock + supplier + noRestock} réparties.`);
  }
  if (restock && !returnRequired) throw httpError(400, `« ${name} » : pas de retour exigé, rien à remettre en stock.`);
  if (restock && !line.sku) throw httpError(400, `« ${name} » : produit sans SKU, il ne peut pas être remis en stock.`);
  // Le client garde la pièce : on n'a rien à renvoyer au fournisseur.
  if (supplier && !returnRequired) throw httpError(400, `« ${name} » : le client garde le produit, rien à envoyer au SAV fournisseur.`);
  if (supplier && !d.supplierId) throw httpError(400, `« ${name} » : choisir le fournisseur.`);
  if (supplier && !d.purchaseOrderId) throw httpError(400, `« ${name} » : choisir la commande fournisseur.`);
  if (supplier && !String(d.problem || '').trim()) throw httpError(400, `« ${name} » : décrire le problème.`);
  if (supplier && !line.product_id) throw httpError(400, `« ${name} » : produit inconnu du catalogue.`);
  return { restock, supplier, noRestock };
};

/**
 * Statut d'un retour, déduit de ce qui a été fait. La validation (colis reçu)
 * et l'issue client sont indépendantes : on peut renvoyer avant d'avoir reçu.
 * Le retour n'est « traité » qu'une fois les deux faites.
 */
const returnStatus = ({ cancelled_at, received_at, treated_at }) => {
  if (cancelled_at) return 'annule';
  if (received_at && treated_at) return 'traite';
  if (received_at) return 'recu';
  return 'attente';
};

/**
 * Fournisseur le plus probable d'une pièce : celui du dernier lot reçu AVANT
 * le paiement de la commande client (le stock part dans l'ordre d'arrivée).
 * À défaut, le dernier lot reçu tout court.
 *
 * @param {Array<{supplier_id, last_received}>} receipts  un lot reçu par ligne
 * @param {string|Date} paidAt
 */
const suggestSupplier = (receipts, paidAt) => {
  if (!receipts?.length) return null;
  const t = (d) => (d ? new Date(d).getTime() : 0);
  const sorted = [...receipts].sort((a, b) => t(b.last_received) - t(a.last_received));
  const before = paidAt ? sorted.find(r => t(r.last_received) <= t(paidAt)) : null;
  return (before || sorted[0]).supplier_id;
};

// ── Commande fournisseur d'une pièce SAV (Pierre, 15/10/2026) ──────────────

/**
 * Pièces encore retournables sur une commande fournisseur : les pièces de ce
 * produit REÇUES sur la commande, moins celles déjà en SAV sur elle (tous
 * statuts, site et boutique). On ne retourne pas 5 pièces sous le numéro
 * d'une commande qui n'en a apporté que 3.
 *
 * @param {{received, returned}} lot
 */
const lotRemaining = (lot) => Math.max(0, (Number(lot.received) || 0) - (Number(lot.returned) || 0));

/** Refuse une quantité que la commande ne couvre pas. */
const checkLot = (lot, qty, name) => {
  const n = Number(qty);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `« ${name} » : quantité invalide.`);
  if (!lot) throw httpError(400, `« ${name} » : ce produit n'a jamais été reçu sur cette commande fournisseur.`);
  const left = lotRemaining(lot);
  if (n > left) {
    throw httpError(400, `« ${name} » : la commande ${lot.order_number} en a apporté ${Number(lot.received)}, `
      + `${Number(lot.returned)} déjà en SAV — ${left} retournable(s) au plus.`);
  }
};

// ── Erreurs de commande (Pierre, 23/11/2026) ───────────────────────────────
// Produits NEUFS renvoyés au fournisseur sans être passés par un client.

const ORDER_ERROR_KINDS = {
  commande_erreur: 'Commandé par erreur',
  non_commande: 'Reçu sans être commandé',
};

/**
 * Plafond d'une erreur de commande du SITE, sur la commande fournisseur choisie.
 * Commandé par erreur : le produit a forcément été reçu sur cette commande, même
 * plafond qu'un SAV. Reçu sans être commandé : la réception a pu l'ajouter à la
 * commande (même plafond), ou il a été mis de côté sans y entrer — alors rien à
 * compter, la commande dit seulement d'où il vient.
 */
const checkOrderErrorLot = (kind, lot, qty, name) => {
  if (!ORDER_ERROR_KINDS[kind]) throw httpError(400, "Choisir le type d'erreur.");
  if (!lot && kind === 'non_commande') {
    const n = Number(qty);
    if (!Number.isInteger(n) || n <= 0) throw httpError(400, `« ${name} » : quantité invalide.`);
    return;
  }
  checkLot(lot, qty, name);
};

/** Motif d'une pièce SAV fournisseur, tel que l'export le donne au fournisseur. */
const supplierItemReason = (i) => {
  if (i.source === 'erreur') return `Erreur de commande — ${ORDER_ERROR_KINDS[i.reason] || i.reason} (produit NEUF)`;
  if (i.source === 'boutique') return 'SAV boutique';
  return REASONS[i.reason] || i.reason;
};

/**
 * Commande fournisseur proposée pour `qty` pièces chez un fournisseur : la
 * dernière reçue AVANT le paiement du client qui peut encore les couvrir,
 * sinon la plus récente qui le peut.
 *
 * @param {Array<{purchase_order_id, supplier_id, received_at, received, returned}>} lots
 */
const suggestLot = (lots, supplierId, qty, paidAt) => {
  const t = (d) => (d ? new Date(d).getTime() : 0);
  const fits = (lots || [])
    .filter(l => Number(l.supplier_id) === Number(supplierId) && lotRemaining(l) >= qty)
    .sort((a, b) => t(b.received_at) - t(a.received_at));
  if (!fits.length) return null;
  const before = paidAt ? fits.find(l => t(l.received_at) <= t(paidAt)) : null;
  return (before || fits[0]).purchase_order_id;
};

// ── Lot 2 : issue client ────────────────────────────────────────────────────

/** 100 points = 1 € (décision Pierre du 09/10/2026). */
const POINTS_PER_EURO = 100;

/**
 * Points proposés : le prix payé des pièces retournées, frais de port en option.
 * Un pack porte son prix, ses composants sont à 0 : sommer toutes les lignes
 * ne compte donc rien deux fois.
 */
const suggestPoints = (lines, { shippingPaid = 0, withShipping = false } = {}) =>
  pointsBreakdown(lines, { shippingPaid, withShipping }).points;

/**
 * Détail de l'avoir en points : prix payé des pièces retournées, + port en
 * option, − un montant à déduire (frais de l'étiquette retour fournie…).
 * C'est le serveur qui fait ce calcul (Pierre, 14/10/2026).
 */
const pointsBreakdown = (lines, { shippingPaid = 0, withShipping = false, deductEuros = 0 } = {}) => {
  const paid = round2(lines.reduce((n, l) => n + (Number(l.qty) || 0) * (Number(l.unit_paid) || 0), 0));
  const shipping = withShipping ? round2(Number(shippingPaid) || 0) : 0;
  const deduct = round2(Number(deductEuros) || 0);
  const euros = round2(paid + shipping - deduct);
  return { paid, shipping, deduct, euros, points: Math.round(euros * POINTS_PER_EURO) };
};

/** « 17,91 € + 4,90 € de port − 4,90 € déduits » */
const fr = (n) => `${n.toFixed(2).replace('.', ',')} €`;
const breakdownText = (b) => [fr(b.paid), b.shipping ? `+ ${fr(b.shipping)} de port` : null, b.deduct ? `− ${fr(b.deduct)} déduits` : null]
  .filter(Boolean).join(' ');

/**
 * Méthode d'expédition d'un renvoi au client (commande de renvoi ou produit
 * réparé). On reprend celle d'origine, sauf Chronopost : le relais part en
 * 2Shop, le domicile en Colissimo (décision Pierre du 09/10/2026).
 *
 * Le point relais d'origine est toujours repris : Chronopost Relais et 2Shop
 * sont le MÊME réseau de points (`relay_point.network` = 'chronopost' pour les
 * deux, confirmé par Pierre le 14/10/2026), et un envoi à domicile n'en a pas.
 *
 * Colis perdu : la commande repart telle qu'elle était, Chronopost compris
 * (Pierre, 16/10/2026).
 *
 * @returns {{method: string}}
 */
const REPLACEMENT_METHOD = {
  'Chronopost Relais 24h': '2Shop',
  'Chronopost Domicile 24h': 'Colissimo Domicile',
  'Chronopost Express': 'Colissimo Domicile',
};
const replacementShipping = (denomination, reason = null) => ({
  method: reason === LOST_REASON ? denomination : (REPLACEMENT_METHOD[denomination] || denomination),
});

/**
 * Réseau de points relais d'une méthode d'expédition (ligne active de
 * `shipping_method_carrier_map`), `null` pour un envoi sans point. Un point
 * relais ne se reprend que sur le même réseau : choisir à la main une autre
 * méthode (Pierre, 20/10/2026) ne doit pas envoyer un point Mondial Relay à
 * Chronopost.
 */
const relayNetwork = (m) => {
  if (!m) return null;
  if (m.carrier_code === 'mondial_relay') return 'mondial_relay';
  if (m.carrier_code === 'chronopost' && ['relais', '2shop'].includes(m.delivery_mode)) return 'chronopost';
  if (m.carrier_code === 'colissimo' && m.delivery_mode === 'relais') return 'colissimo';
  return null;
};

/**
 * Remboursement WooCommerce à rattacher à un retour : le premier de la
 * commande, fait après la création du retour, que personne n'a encore pris.
 * WooCommerce date en heure de Paris : `createdAt` doit donc être l'heure de
 * Paris de la création du retour (l'appelant la convertit), pas l'UTC.
 */
const pickRefund = (refunds, takenIds, createdAt) => {
  const t = new Date(createdAt).getTime();
  return [...(refunds || [])]
    .filter(r => !takenIds.has(Number(r.wp_refund_id)))
    .filter(r => r.refund_date && new Date(r.refund_date).getTime() >= t)
    .sort((a, b) => new Date(a.refund_date) - new Date(b.refund_date))[0] || null;
};

module.exports = {
  POINTS_PER_EURO,
  suggestPoints,
  pointsBreakdown,
  breakdownText,
  replacementShipping,
  relayNetwork,
  pickRefund,
  REASONS,
  LOST_REASON,
  ORDER_TICKET_REASONS,
  OUTCOMES,
  parseReturnCode,
  unitPaid,
  bundleParents,
  expandSelection,
  checkDestination,
  returnStatus,
  suggestSupplier,
  lotRemaining,
  checkLot,
  suggestLot,
  ORDER_ERROR_KINDS,
  checkOrderErrorLot,
  supplierItemReason,
};
