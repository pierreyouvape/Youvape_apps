/**
 * Banc du contrôle de nuit journal ↔ stock du site (BMS coupé, 02/12/2026).
 *
 * Sans base ni réseau : `node tests/stockCheck.test.js` (ou `npm test`).
 *
 * Invariants : site = physique − réservé, sinon écart ; un écart inchangé n'est
 * signalé qu'une fois ; le mail dit ce qui est revenu à l'équilibre ; aucune
 * donnée illisible n'est prise pour un écart.
 */

const assert = require('assert');
const rules = require('../src/services/stockCheckRules');

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

// Cas relevés en prod le 03/12/2026 (simulation sur 5 569 produits, 6 écarts).
const ROWS = [
  { productId: 1, sku: '1259866-1259867', name: 'Old Nuts Salt DLUO - 10mg', wc: 2, physical: 0, reserved: 0 },
  { productId: 2, sku: '845722-845729', name: 'Dead Rabbit MTL Rta', wc: 0, physical: 2, reserved: 0 },
  { productId: 3, sku: '443600-443619', name: 'Kit Pod Kiwi 1', wc: 4, physical: 4, reserved: 1 },
  // Juste : 1 commande payée (site 86 = physique 90 − réservé 4).
  { productId: 4, sku: '1249823-1250191', name: 'Dojo Fraise Banane', wc: 86, physical: 90, reserved: 4 },
  // Juste : prélevée (physique et réservé ont baissé ensemble).
  { productId: 5, sku: '1249823-1249838', name: 'Dojo Fraise Glacée', wc: 43, physical: 43, reserved: 0 },
];

console.log('Contrôle journal ↔ stock du site');

test('site = physique − réservé : pas d\'écart, paiement ou prélèvement compris', () => {
  const gaps = rules.compare(ROWS);
  assert.deepStrictEqual(gaps.map(g => g.sku).sort(), ['1259866-1259867', '443600-443619', '845722-845729']);
});

test('écart = site − disponible du journal, le plus gros d\'abord', () => {
  const gaps = rules.compare(ROWS);
  assert.deepStrictEqual(gaps.map(g => [g.sku, g.gap]), [
    ['1259866-1259867', 2], ['845722-845729', -2], ['443600-443619', 1],
  ]);
  assert.strictEqual(gaps[2].available, 3);
});

test('stock site ou physique inconnu : jamais pris pour un écart', () => {
  assert.deepStrictEqual(rules.compare([
    { sku: 'a', wc: null, physical: 5, reserved: 0 },
    { sku: 'b', wc: 5, physical: null, reserved: 0 },
  ]), []);
});

test('premier passage : tout est nouveau', () => {
  const marked = rules.markNew(rules.compare(ROWS), {});
  assert.ok(marked.every(g => g.isNew));
});

test('écart identique la nuit suivante : déjà signalé ; écart qui change : nouveau', () => {
  const marked = rules.markNew(rules.compare(ROWS), { '1259866-1259867': 2, '845722-845729': -1 });
  const byKey = Object.fromEntries(marked.map(g => [g.sku, g.isNew]));
  assert.deepStrictEqual(byKey, { '1259866-1259867': false, '845722-845729': true, '443600-443619': true });
});

test('écart disparu depuis le dernier mail : signalé comme revenu à l\'équilibre', () => {
  const gaps = rules.compare(ROWS);
  assert.deepStrictEqual(rules.resolved(gaps, { '1209632': 1, '1259866-1259867': 2 }), ['1209632']);
});

test('ce qu\'on garde pour la nuit suivante : sku → écart', () => {
  assert.deepStrictEqual(rules.snapshot(rules.compare(ROWS)),
    { '1259866-1259867': 2, '845722-845729': -2, '443600-443619': 1 });
});

test('mail : sujet, signes, nouveaux et revenus à l\'équilibre', () => {
  const marked = rules.markNew(rules.compare(ROWS), { '1259866-1259867': 2 });
  const mail = rules.buildMail(marked, ['1209632'], 'https://app.test');
  assert.strictEqual(mail.subject, 'Stock : 3 écarts entre le journal et le site (2 nouveaux)');
  assert.ok(mail.html.includes('<b>+2</b>') && mail.html.includes('<b>-2</b>'));
  assert.ok(mail.html.includes('déjà signalé') && mail.html.includes('<b>nouveau</b>'));
  assert.ok(mail.text.includes('Revenus à l\'équilibre : 1209632'));
});

test('mail : un nom de produit ne peut pas injecter de HTML', () => {
  const mail = rules.buildMail(rules.markNew(rules.compare([
    { sku: 'x', name: '<script>alert(1)</script>', wc: 1, physical: 0, reserved: 0, wpProductId: 7 },
  ])), [], 'https://app.test');
  assert.ok(!mail.html.includes('<script>'));
  assert.ok(mail.html.includes('/products/7'));
});

test('mail : encadré de l\'inventaire créé, en tête, et produits déjà engagés ailleurs', () => {
  const marked = rules.markNew(rules.compare(ROWS), {});
  const sans = rules.buildMail(marked, [], 'https://app.test');
  assert.ok(!sans.html.includes('Inventaire créé'));
  const avec = rules.buildMail(marked, [], 'https://app.test', {
    inventory: { name: 'Écarts de stock du 05/12/2026', added: 2, busy: [{ sku: '1209632', inventory: 'Inventaire Bases' }] },
  });
  assert.ok(avec.html.startsWith('<div') && avec.html.includes('Inventaire créé : « Écarts de stock du 05/12/2026 »'));
  assert.ok(avec.html.includes('2 produits à compter au PDA') && avec.html.includes('1209632 (Inventaire Bases)'));
  assert.ok(avec.text.startsWith('Inventaire créé'));
  const ko = rules.buildMail(marked, [], 'https://app.test', { inventory: { name: 'x', added: 0, busy: [], error: 'boom' } });
  assert.ok(ko.html.includes('Inventaire NON créé') && ko.html.includes('boom'));
});

test('recalage du journal sur le site après inventaire (cas réels du 04/12/2026)', () => {
  // Old Nuts : site 2, journal 0, compté 0 → site corrigé à 0 ; journal déjà à 0 → rien.
  assert.strictEqual(rules.realignQty(0, 0, 0), 0);
  // Mixed Berries : site 8, journal 7, compté 8 (aucun écart envoyé) → journal +1.
  assert.strictEqual(rules.realignQty(8, 7, 0), 1);
  // Dead Rabbit : site 0, journal 2, compté 0 → journal −2.
  assert.strictEqual(rules.realignQty(0, 2, 0), -2);
  // Réservé compris : site 5 disponibles, journal physique 7 dont 2 réservés → d'accord.
  assert.strictEqual(rules.realignQty(5, 7, 2), 0);
});

if (failures) {
  console.log(`\n${failures} test(s) en échec`);
  process.exit(1);
}
console.log('\nstockCheck : tout passe');
