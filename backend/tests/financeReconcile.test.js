/**
 * Contrôle financier base ↔ WooCommerce : `node tests/financeReconcile.test.js` (ou `npm test`).
 *
 * Reprend les écarts réels trouvés le 01/12/2026.
 */

const assert = require('assert');
const { findOrderGaps, findRefundGaps } = require('../src/services/financeReconcileService');

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
};

const wc = (order_id, total_sales, net_total, status = 'delivered') => ({ order_id, status, total_sales, net_total });
const db = (wp_order_id, order_total, port, tva, post_status = 'wc-delivered') =>
  ({ wp_order_id: String(wp_order_id), post_status, order_total: String(order_total), port: String(port), tva: String(tva) });

console.log('Contrôle financier');

test('commande absente de la base (1207546, 18/02/2026)', () => {
  assert.deepStrictEqual(findOrderGaps([wc(1207546, 32.94, 27.45)], []), [{ id: 1207546, reason: 'absente' }]);
});

test('lignes produit incomplètes : TVA trop basse (1202656, janv. 2026)', () => {
  // 32,14 € TTC chez WC, 26,78 € HT ; la base n'avait que 9,90 € de produits (TVA 1,65 €).
  const gaps = findOrderGaps([wc(1202656, 32.14, 26.78)], [db(1202656, 32.14, 0, 1.65)]);
  assert.deepStrictEqual(gaps, [{ id: 1202656, reason: 'tva', wc: 5.36, db: 1.65 }]);
});

test('TVA du port comprise : port HT retiré du calcul (1202736)', () => {
  // 123,94 TTC, 101,70 HT hors port, port 1,58 HT → TVA 20,66.
  assert.deepStrictEqual(findOrderGaps([wc(1202736, 123.94, 101.7)], [db(1202736, 123.94, 1.58, 20.66)]), []);
});

test('arrondi de 2 centimes toléré', () => {
  assert.deepStrictEqual(findOrderGaps([wc(1, 50, 41.65)], [db(1, 50, 0, 8.33)]), []);
});

test('statut différent → réimport', () => {
  assert.deepStrictEqual(findOrderGaps([wc(2, 10, 8.33, 'refunded')], [db(2, 10, 0, 1.67)]), [{ id: 2, reason: 'statut' }]);
});

test('total différent → réimport', () => {
  assert.deepStrictEqual(findOrderGaps([wc(3, 20, 16.67)], [db(3, 15, 0, 2.5)]), [{ id: 3, reason: 'total', wc: 20, db: 15 }]);
});

test('lignes de remboursement de WC Analytics (négatives) ignorées', () => {
  assert.deepStrictEqual(findOrderGaps([wc(99, -12.5, -10.42)], []), []);
});

test('commande à 0 € : présence et statut contrôlés, pas la TVA', () => {
  assert.deepStrictEqual(findOrderGaps([wc(4, 0, 0)], [db(4, 0, 0, 0)]), []);
  assert.deepStrictEqual(findOrderGaps([wc(5, 0, 0)], []), [{ id: 5, reason: 'absente' }]);
});

test('remboursement absent ou au montant différent', () => {
  const gaps = findRefundGaps(
    [{ id: 10, parent_id: 100, amount: '12.50' }, { id: 11, parent_id: 101, amount: '5.00' }, { id: 12, parent_id: 102, amount: '7' }],
    [{ wp_refund_id: '11', refund_amount: '5.00' }, { wp_refund_id: '12', refund_amount: '6' }]
  );
  assert.deepStrictEqual(gaps, [
    { orderId: 100, refundId: 10, reason: 'absent' },
    { orderId: 102, refundId: 12, reason: 'montant' },
  ]);
});

if (failed) { console.error(`\n${failed} test(s) en échec`); process.exit(1); }
console.log('\nTous les tests passent.');
process.exit(0);
