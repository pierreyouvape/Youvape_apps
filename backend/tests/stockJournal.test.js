/**
 * Banc du journal des mouvements de stock (fiche produit › « Mouvements de stock »).
 *
 * Sans base : `node tests/stockJournal.test.js` (ou `npm test`).
 *
 * Ce qui est couvert, sur des mouvements BMS réels (relevés le 01/12/2026) :
 *   - lecture d'un mouvement : sens, motif, commande, PO, personne ;
 *   - parasites : installation de BMS (08-09/10/2025) et régularisation du
 *     19/11/2026, avec la correction du physique pendant le trou ;
 *   - réservé : payée, prélevée puis encore dans la liste, annulée, étiquetée,
 *     remboursement partiel ;
 *   - le tableau validé par Pierre le 27/11 (physique / réservé / disponible).
 */

const assert = require('assert');
const rules = require('../src/services/stockJournalRules');

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL ${name}\n       ${err.message}`);
  }
}

const OUT = { from_warehouse_id: 270, to_warehouse_id: 0 };
const IN = { from_warehouse_id: 0, to_warehouse_id: 270 };
const ID = rules.FIRST_REAL_BMS_ID + 1000;
const mv = (o) => ({ id: ID, product_id: 3972909, sku: '11653', user_id: 523, ...o });

// ── Lecture d'un mouvement ──

test('expédition de l\'app : sortie, n° de commande, pas de personne dans le motif', () => {
  const r = rules.classify(mv({ ...OUT, qty: 28, category: 1, new_qty: 46,
    comments: 'Expédition #128000080391 (Commande #1281234)', created_at: '2026-11-30T18:43:29.000000+01:00' }));
  assert.strictEqual(r.kind, 'expedition');
  assert.strictEqual(r.qty, -28);
  assert.strictEqual(r.orderNumber, '1281234');
  assert.strictEqual(r.at, '2026-11-30 18:43:29');
  assert.strictEqual(r.person, null);
});

test('expédition BMS d\'avant l\'app : « Shipment … (Order #…) », personne = utilisateur BMS', () => {
  const r = rules.classify(mv({ ...OUT, qty: 1, category: 1, user_id: 562,
    comments: 'Shipment #128000025012 (Order #1176142)', created_at: '2025-10-14T14:02:00.000000+02:00' }));
  assert.strictEqual(r.kind, 'expedition');
  assert.strictEqual(r.orderNumber, '1176142');
  assert.strictEqual(r.person, 'Céline');
});

test('prélèvement boutique : nom après le « · », n° du prélèvement', () => {
  const r = rules.classify(mv({ ...OUT, qty: 20, category: 7, comments: 'Prélèvement boutique n°1047 · Celyne' }));
  assert.strictEqual(r.kind, 'prelevement');
  assert.strictEqual(r.reference, '1047');
  assert.strictEqual(r.person, 'Celyne');
});

test('réception : PO et fournisseur', () => {
  const a = rules.classify(mv({ ...IN, qty: 10, category: 2, user_id: 0, comments: 'PO#298761 (supplier LCA)' }));
  assert.deepStrictEqual([a.kind, a.qty, a.reference, a.supplier, a.person], ['reception', 10, '298761', 'LCA', null]);
  const b = rules.classify(mv({ ...IN, qty: 5, category: 2, user_id: 0, comments: 'PO#S323578 (supplier Joshnoa)' }));
  assert.deepStrictEqual([b.reference, b.supplier], ['S323578', 'Joshnoa']);
  const c = rules.classify(mv({ ...IN, qty: 5, category: 2, user_id: 0, comments: 'PO#243783 (supplier Levest - Roykin)' }));
  assert.strictEqual(c.supplier, 'Levest - Roykin');
});

test('retour : n° du retour, commande, personne', () => {
  const r = rules.classify(mv({ ...IN, qty: 1, category: 6, comments: 'Retour n°127 · cmd 1273709 · Franck' }));
  assert.deepStrictEqual([r.kind, r.reference, r.orderNumber, r.person], ['retour', '127', '1273709', 'Franck']);
});

test('PDA : raison dans le libellé, personne en 2e position', () => {
  const r = rules.classify(mv({ ...IN, qty: 3, category: 4, comments: 'PDA · Franck · Ajustement entrée · carton oublié' }));
  assert.deepStrictEqual([r.kind, r.label, r.person], ['pda', 'PDA · Ajustement entrée', 'Franck']);
});

test('inventaire par emplacement : personne en dernier, emplacement ignoré', () => {
  const r = rules.classify(mv({ ...OUT, qty: 2, category: 4, comments: 'Inventaire emplacement · A 3-5 · Elena' }));
  assert.deepStrictEqual([r.kind, r.person], ['inventaire', 'Elena']);
});

test('import du stock BMS, appli mobile BMS, utilisateurs connus', () => {
  assert.strictEqual(rules.classify(mv({ ...IN, qty: 20, category: 4, user_id: 0, comments: 'Qté mise à jour via import' })).kind, 'stock_initial');
  const app = rules.classify(mv({ ...OUT, qty: 1, category: 4, user_id: 543, comments: 'Mobile application' }));
  assert.deepStrictEqual([app.kind, app.person], ['ajustement', 'Franck']);
  assert.strictEqual(rules.classify(mv({ ...OUT, qty: 1, category: 4, user_id: 561, comments: 'Vb' })).person, 'Appli PDA BMS');
  assert.strictEqual(rules.classify(mv({ ...OUT, qty: 1, category: 4, user_id: 544, comments: 'dluo' })).person, 'Elena');
});

test('forçage BMS hors incident : gardé, libellé « Forçage »', () => {
  const r = rules.classify(mv({ ...IN, qty: 2, category: 4, user_id: null, comments: 'Force stock to ship order #1264000',
    created_at: '2026-09-02T10:00:00.000000+02:00' }));
  assert.strictEqual(r.kind, 'forcage');
  assert.strictEqual(rules.parasiteReason(mv({ ...IN, qty: 2, category: 4, comments: 'Force stock to ship order #1264000',
    created_at: '2026-09-02T10:00:00.000000+02:00' })), null);
});

// ── Parasites ──

test('installation de BMS : tout ce qui précède l\'import du stock est écarté', () => {
  assert.strictEqual(rules.parasiteReason({ id: rules.FIRST_REAL_BMS_ID - 1, comments: 'Shipment #128000010882 (Order #1149803)' }), 'installation_bms');
  assert.strictEqual(rules.parasiteReason({ id: rules.FIRST_REAL_BMS_ID, comments: 'Qté mise à jour via import' }), null);
});

test('régularisation du 19/11 : expéditions BMS, forçages et remise en stock écartés', () => {
  const at = '2026-11-19T22:36:00.000000+01:00';
  assert.strictEqual(rules.parasiteReason(mv({ comments: 'Shipment #128000078584 (Order #950954)', created_at: at })), 'regularisation_19_11');
  assert.strictEqual(rules.parasiteReason(mv({ comments: 'Force stock to ship order #950954', created_at: at })), 'regularisation_19_11');
  assert.strictEqual(rules.parasiteReason(mv({ comments: 'Annulation expeditions BMS des commandes regularisees du 19/11',
    created_at: '2026-11-20T10:04:00.000000+01:00' })), 'regularisation_19_11');
  // Une vraie expédition de l'app dans la même fenêtre reste.
  assert.strictEqual(rules.parasiteReason(mv({ comments: 'Expédition #128000078700 (Commande #1278100)',
    created_at: '2026-11-20T09:00:00.000000+01:00' })), null);
});

test('le physique est corrigé pendant le trou laissé par les parasites (3972909)', () => {
  const seq = [
    mv({ id: ID + 1, ...OUT, qty: 6, category: 1, new_qty: 26, comments: 'Expédition #128000077653 (Commande #1277244)', created_at: '2026-11-16T11:36:00.000000+01:00' }),
    mv({ id: ID + 2, ...OUT, qty: 1, category: 1, new_qty: 25, user_id: null, comments: 'Shipment #128000078584 (Order #950954)', created_at: '2026-11-19T22:36:00.000000+01:00' }),
    mv({ id: ID + 3, ...OUT, qty: 1, category: 1, new_qty: 24, user_id: null, comments: 'Shipment #128000078656 (Order #970559)', created_at: '2026-11-19T22:38:00.000000+01:00' }),
    // vraie expédition pendant le trou : BMS dit 23, la réalité 25
    mv({ id: ID + 4, ...OUT, qty: 1, category: 1, new_qty: 23, comments: 'Expédition #128000078700 (Commande #1278100)', created_at: '2026-11-20T09:00:00.000000+01:00' }),
    mv({ id: ID + 5, ...IN, qty: 2, category: 7, new_qty: 25, comments: 'Annulation expeditions BMS des commandes regularisees du 19/11', created_at: '2026-11-20T10:04:00.000000+01:00' }),
    mv({ id: ID + 6, ...OUT, qty: 2, category: 1, new_qty: 23, comments: 'Expédition #128000079481 (Commande #1279603)', created_at: '2026-11-25T12:41:00.000000+01:00' })
  ];
  const offsets = new Map();
  const { kept, skipped } = rules.prepareBatch(seq, offsets);
  assert.deepStrictEqual(skipped, { installation_bms: 0, regularisation_19_11: 3 });
  assert.deepStrictEqual(kept.map(r => r.physicalAfter), [26, 25, 23]);
  assert.strictEqual(offsets.get(3972909), 0, 'la remise en stock annule le trou');
});

// ── Réservé ──

const M = (obj) => new Map(Object.entries(obj).map(([k, v]) => [k, new Map(Object.entries(v))]));

test('commande payée : réservée', () => {
  const ev = rules.diffReservations(M({}), M({}), M({ 1279913: { 11653: 1 } }));
  assert.deepStrictEqual(ev, [{ orderNumber: '1279913', sku: '11653', delta: 1, kind: 'payee' }]);
});

test('commande prélevée, encore dans la liste (pas d\'étiquette) : pas réservée une 2e fois', () => {
  const ev = rules.diffReservations(M({ 1279913: { 11653: 1 } }), M({}), M({ 1279913: { 11653: 1 } }));
  assert.deepStrictEqual(ev, []);
});

test('commande annulée avant le prélèvement : libérée', () => {
  const ev = rules.diffReservations(M({ 1279913: { 11653: 2 } }), M({ 1279913: { 11653: 2 } }), M({}));
  assert.deepStrictEqual(ev, [{ orderNumber: '1279913', sku: '11653', delta: -2, kind: 'liberee' }]);
});

test('commande étiquetée ou remboursement non lu : on attend', () => {
  const alloc = M({ 1: { a: 1 }, 2: { a: 1 } });
  const ev = rules.diffReservations(alloc, alloc, M({}), { labelled: new Set(['1']), pendingRefund: new Set(['2']) });
  assert.deepStrictEqual(ev, []);
});

test('remboursement partiel : la part remboursée est libérée, jamais plus que le réservé', () => {
  assert.deepStrictEqual(rules.diffReservations(M({ 9: { a: 3 } }), M({ 9: { a: 3 } }), M({ 9: { a: 2 } })),
    [{ orderNumber: '9', sku: 'a', delta: -1, kind: 'liberee' }]);
  // déjà prélevée : rien à libérer
  assert.deepStrictEqual(rules.diffReservations(M({ 9: { a: 3 } }), M({}), M({ 9: { a: 2 } })), []);
});

test('expédition : fait tomber au plus le réservé', () => {
  assert.strictEqual(rules.shipmentRelease(2, -1), 1);
  assert.strictEqual(rules.shipmentRelease(1, -3), 1);
  assert.strictEqual(rules.shipmentRelease(0, -3), 0);
});

test('mouvement de l\'app : physique donné, sinon à la chaîne', () => {
  assert.strictEqual(rules.chainPhysical(25, -1, undefined), 24);
  assert.strictEqual(rules.chainPhysical(25, -1, 30), 30);
  assert.strictEqual(rules.chainPhysical(null, 5, undefined), null);
});

// ── Le tableau du 27/11 ──

test('physique / réservé / disponible : le tableau validé par Pierre', () => {
  const entries = [
    { src: 'mv', id: 1, at: '2026-11-03 12:05:00', qty: 10, physicalAfter: 25, kind: 'reception' },
    { src: 'mv', id: 2, at: '2026-11-20 15:04:00', qty: 1, physicalAfter: 26, kind: 'retour' },
    { src: 'res', id: 1, at: '2026-11-26 09:12:00', delta: 1, kind: 'payee' },
    { src: 'res', id: 2, at: '2026-11-26 10:40:00', delta: 2, kind: 'payee' },
    { src: 'mv', id: 3, at: '2026-11-26 12:34:00', qty: -1, physicalAfter: 25, kind: 'expedition' },
    { src: 'res', id: 3, at: '2026-11-26 12:34:00', delta: -1, kind: 'expediee' }
  ];
  const rows = rules.buildJournal(entries, '2026-11-01 00:00:00');
  assert.deepStrictEqual(rows.map(r => [r.kind, r.physical, r.reserved, r.available]), [
    ['expedition', 25, 2, 23],
    ['payee', 26, 3, 23],
    ['payee', 26, 1, 25],
    ['retour', 26, 0, 26],
    ['reception', 25, 0, 25]
  ]);
});

// ── Après la coupure : prélèvement par vague (Pierre, 01/12/2026) ──

test('pièces prélevées attribuées dans l\'ordre de la vague, au plus ce que chaque commande attend', () => {
  const orders = [
    { orderNumber: '1279913', need: 1, allocated: 0 },
    { orderNumber: '1279920', need: 2, allocated: 0 },
    { orderNumber: '1279930', need: 1, allocated: 0 }
  ];
  assert.deepStrictEqual(rules.allocatePicked(3, orders),
    [{ orderNumber: '1279913', qty: 1 }, { orderNumber: '1279920', qty: 2 }]);
  // une pièce manquante : la dernière commande reste réservée
  assert.deepStrictEqual(rules.allocatePicked(2, orders),
    [{ orderNumber: '1279913', qty: 1 }, { orderNumber: '1279920', qty: 1 }]);
  // déjà sorti (scan précédent ou étiquette) : pas deux fois
  assert.deepStrictEqual(rules.allocatePicked(5, [{ orderNumber: 'a', need: 2, allocated: 2 }, { orderNumber: 'b', need: 1, allocated: 0 }]),
    [{ orderNumber: 'b', qty: 1 }]);
});

test('à l\'étiquette, seul le reste non prélevé sort', () => {
  assert.strictEqual(rules.labelRemainder(3, 3), 0);
  assert.strictEqual(rules.labelRemainder(3, 1), 2);
  assert.strictEqual(rules.labelRemainder(2, undefined), 2);
});

test('prélèvement de vague : physique et réservé baissent ensemble, disponible inchangé', () => {
  const entries = [
    { src: 'mv', id: 1, at: '2026-12-02 08:00:00', qty: 26, physicalAfter: 26, kind: 'reception' },
    { src: 'res', id: 1, at: '2026-12-02 09:12:00', delta: 1, kind: 'payee' },
    { src: 'res', id: 2, at: '2026-12-02 10:40:00', delta: 2, kind: 'payee' },
    { src: 'mv', id: 2, at: '2026-12-02 12:34:00', qty: -3, physicalAfter: 23, kind: 'picking' },
    { src: 'res', id: 3, at: '2026-12-02 12:34:00', delta: -1, kind: 'preleve' },
    { src: 'res', id: 4, at: '2026-12-02 12:34:00', delta: -2, kind: 'preleve' },
    // commande retirée de la vague : la pièce revient, le réservé aussi
    { src: 'mv', id: 3, at: '2026-12-02 15:00:00', qty: 1, physicalAfter: 24, kind: 'remis_en_rayon' },
    { src: 'res', id: 5, at: '2026-12-02 15:00:00', delta: 1, kind: 'remise' }
  ];
  const rows = rules.buildJournal(entries, '2026-12-02 00:00:00');
  assert.deepStrictEqual(rows.map(r => [r.kind, r.physical, r.reserved, r.available]), [
    ['remis_en_rayon', 24, 1, 23],
    ['picking', 23, 0, 23],
    ['payee', 26, 3, 23],
    ['payee', 26, 1, 25],
    ['reception', 26, 0, 26]
  ]);
});

test('après la coupure : physique à la suite du dernier chiffre BMS, dans l\'ordre des dates', () => {
  // Le prélèvement de 10:00 est écrit APRÈS la réception de 10:02 (relu 5 min plus tard) :
  // son physique stocké est faux, le journal le recalcule à sa place.
  const rows = rules.buildJournal([
    { src: 'mv', source: 'bms', id: 1, at: '2026-12-01 18:00:00', qty: -1, physicalAfter: 20, kind: 'expedition' },
    { src: 'mv', source: 'app', id: 3, at: '2026-12-02 10:00:00', qty: -3, physicalAfter: 22, kind: 'picking' },
    { src: 'mv', source: 'app', id: 2, at: '2026-12-02 10:02:00', qty: 5, physicalAfter: 25, kind: 'reception' }
  ], null);
  assert.deepStrictEqual(rows.map(r => [r.kind, r.physical]), [['reception', 22], ['picking', 17], ['expedition', 20]]);
});

test('avant le début du suivi du réservé : colonnes vides', () => {
  const rows = rules.buildJournal([
    { src: 'mv', id: 1, at: '2026-11-03 12:05:00', qty: 10, physicalAfter: 25, kind: 'reception' },
    { src: 'mv', id: 2, at: '2026-12-02 08:00:00', qty: -1, physicalAfter: 24, kind: 'expedition' }
  ], '2026-12-01 10:00:00');
  assert.deepStrictEqual(rows.map(r => [r.physical, r.reserved, r.available]), [[24, 0, 24], [25, null, null]]);
});

if (failures) {
  console.error(`\n${failures} échec(s)`);
  process.exit(1);
}
console.log('\nTout est bon.');
