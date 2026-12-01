/**
 * Factures Mollie : lecture du PDF et contrôle contre le contrat.
 *
 * Sans base : `node tests/mollieInvoice.test.js`. Fixtures = texte brut
 * pdf-parse des factures de sept. et oct. 2026, toutes deux conformes.
 * Les commandes sont passées à la main (le contrôle ne lit alors pas la base).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseMollieInvoice } = require('../src/parsers/mollieInvoiceParser');
const { auditInvoice, classifyLine, coverageOf, allocateInvoiceToOrders } = require('../src/services/mollieAuditService');

const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', `mollie-${n}.txt`), 'utf8');
const r2 = (n) => Math.round(n * 100) / 100;
const clone = (o) => JSON.parse(JSON.stringify(o));

// Commandes d'octobre telles qu'en base, résumées.
const ORDERS_OCT = [
  { title: 'Carte Bancaire', country: 'FR', n: 2050, volume: 102443.08, estimated: 0, method: 'cards', zone: 'FR' },
  { title: 'Carte Bancaire', country: 'BE', n: 282, volume: 19450.21, estimated: 0, method: 'cards', zone: 'EEA' },
  { title: 'Bancontact', country: 'BE', n: 1016, volume: 60507.11, estimated: 0, method: 'bancontact', zone: 'EEA' },
  { title: 'En 3 ou 4x sans frais', country: 'BE', n: 45, volume: 4635.19, estimated: 0, method: 'alma', zone: 'EEA' },
  { title: 'En 3 ou 4x sans frais', country: 'FR', n: 55, volume: 4878.32, estimated: 0, method: 'alma', zone: 'FR' },
  { title: 'Virement saisie automatique', country: 'FR', n: 33, volume: 1184.61, estimated: 0, method: 'paybybank', zone: 'FR' },
];

(async () => {
  // 1. Lecture : en-tête, 30 lignes de détail, somme = total HT.
  const oct = parseMollieInvoice(fixture('MOL-NL-R2026.0001543251'));
  assert.strictEqual(oct.invoiceNumber, 'MOL-NL-R2026.0001543251');
  assert.strictEqual(oct.invoiceDate, '2026-10-31');
  assert.strictEqual(oct.periodStart, '2026-10-01');
  assert.strictEqual(oct.periodEnd, '2026-10-31');
  assert.strictEqual(oct.totalHT, 2719.25);
  assert.strictEqual(oct.prepaid, -2736.61);
  assert.strictEqual(oct.credited, 17.36);
  assert.strictEqual(oct.lines.length, 30);
  assert.strictEqual(oct.summary.length, 9);
  assert.deepStrictEqual(oct.warnings, []);
  assert.strictEqual(r2(oct.lines.reduce((s, l) => s + l.amount, 0)), 2719.25);
  const bc = oct.lines.find((l) => l.label === 'Bancontact (frais fixes)');
  assert.deepStrictEqual([bc.base, bc.rate, bc.rateUnit, bc.amount], [1016, 0.228, 'fixed', 231.64]);

  const sep = parseMollieInvoice(fixture('MOL-NL-R2026.0001371033'));
  assert.strictEqual(sep.totalHT, 2593.4);
  assert.strictEqual(r2(sep.lines.reduce((s, l) => s + l.amount, 0)), 2593.4);

  // 2. Chaque ligne réelle est reconnue.
  for (const l of [...oct.lines, ...sep.lines]) assert.ok(classifyLine(l.label), `ligne non classée : ${l.label}`);

  // 3. Facture réelle : conforme, rapprochement juste.
  const a = await auditInvoice(oct, ORDERS_OCT);
  assert.deepStrictEqual(a.checks.map((c) => c.level), ['ok'], JSON.stringify(a.checks));
  assert.strictEqual(a.totals.overcharge, 0);
  assert.strictEqual(r2(Object.values(a.byCountry).reduce((s, v) => s + v, 0)), 2719.25);
  assert.strictEqual(a.reconciliation.find((r) => r.key === 'alma_be').diffVolume, 0);

  // 4. Hausse Bancontact non prévue : anomalie chiffrée.
  const up = clone(oct);
  const v = up.lines.find((l) => l.label === 'Bancontact (frais variables)');
  v.rate = 1.4; v.unrounded = v.base * 0.014; v.amount = Math.floor(v.unrounded * 100) / 100;
  up.totalHT = r2(up.lines.reduce((s, l) => s + l.amount, 0));
  const b = await auditInvoice(up, ORDERS_OCT);
  const err = b.checks.find((c) => c.title === 'Taux supérieur au contrat');
  assert.ok(err && err.level === 'error');
  assert.strictEqual(err.amount, r2(60488.08 * 0.0007));

  // 5. Pay by Bank à 0,80 % après le 01/12/2026 : le tarif annoncé est opposable.
  const dec = { ...clone(oct), periodStart: '2026-12-01', periodEnd: '2026-12-31' };
  const c = await auditInvoice(dec, []);
  const pbb = c.checks.find((x) => x.title === 'Taux supérieur au tarif annoncé par Mollie');
  assert.ok(pbb && pbb.level === 'error');
  assert.strictEqual(pbb.amount, r2(1184.61 * 0.0035));

  // 6. Ligne inconnue : signalée, jamais ignorée.
  const unk = clone(oct);
  unk.lines.push({ label: 'Klarna (frais fixes)', base: 2, rate: 0.5, rateUnit: 'fixed', unrounded: 1, amount: 1 });
  const d = await auditInvoice(unk, ORDERS_OCT);
  assert.ok(d.checks.some((x) => x.title === 'Ligne inconnue du contrat'));
  assert.ok(d.checks.some((x) => x.title === 'Détail ≠ total facturé'));

  // 7. Frais des commandes : la facture se répartit au centime sur les commandes,
  //    chaque ligne seulement sur son moyen et sa zone.
  const rows = [];
  let id = 1;
  for (const o of ORDERS_OCT) {
    const n = Math.min(o.n, 40);
    for (let i = 0; i < n; i++) rows.push({ id: String(id++), title: o.title, country: o.country, volume: r2(o.volume / o.n), n: 1, method: o.method, zone: o.zone });
  }
  const alloc = allocateInvoiceToOrders(oct, rows, '2026-11-02');
  assert.deepStrictEqual(alloc.unallocated, []);
  assert.strictEqual(alloc.allocated, 2719.25);
  assert.strictEqual(r2(Object.values(alloc.costs).reduce((s, v) => s + v, 0)), 2719.25);
  assert.ok(Object.values(alloc.costs).every((v) => Math.round(v * 100) === v * 100 || Math.abs(Math.round(v * 100) - v * 100) < 1e-6), 'coût au centime');
  const almaBE = rows.filter((r) => r.method === 'alma' && r.country === 'BE').reduce((s, r) => s + alloc.costs[r.id], 0);
  // Alma Belgique = ses deux lignes (214,59 €) + sa part des remboursements Alma (0,50 € sans pays),
  // jamais rien des lignes Alma France.
  assert.ok(almaBE >= 214.59 && almaBE <= 215.09, `Alma BE ${almaBE}`);
  // Tarif recalé : Pay by Bank suit la baisse annoncée au 01/12/2026.
  assert.ok(Math.abs(allocateInvoiceToOrders(oct, rows, '2026-12-05').rates['paybybank|ALL'].pct - 0.45) < 0.01);

  // 8. Toutes les factures réelles (2025 en français, néerlandais, anglais) : lues,
  //    somme des lignes = total à un arrondi près, aucune ligne inconnue.
  const all = fs.readdirSync(path.join(__dirname, 'fixtures')).filter((f) => /^mollie-MOL/.test(f));
  for (const f of all) {
    const inv = parseMollieInvoice(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
    assert.ok(Math.abs(r2(inv.lines.reduce((s, l) => s + l.amount, 0)) - inv.totalHT) <= 0.02, f);
    for (const l of inv.lines) assert.ok(classifyLine(l.label), `${f} : ligne non classée « ${l.label} »`);
  }

  // 9. Avoir : lu comme tel, rattaché à sa facture, cohérent.
  const cn = parseMollieInvoice(fixture('MOL-NL-C2025.0000092966'));
  assert.strictEqual(cn.docType, 'credit');
  assert.strictEqual(cn.appliesTo, 'MOL-NL-R2025.0001383331');
  assert.strictEqual(cn.invoiceDate, '2025-11-13');
  assert.strictEqual(cn.totalHT, -20);
  assert.strictEqual(cn.credited, 20);
  const cna = await auditInvoice({ ...cn, periodStart: '2025-10-01', periodEnd: '2025-10-31' });
  assert.ok(!cna.checks.some((c) => c.level === 'error' || c.level === 'warn'), JSON.stringify(cna.checks));
  //    … et la facture qu'il corrige porte bien un minimum de 20 € signalé.
  const oct25 = parseMollieInvoice(fixture('MOL-NL-R2025.0001383331'));
  const oa = await auditInvoice(oct25, []);
  assert.ok(oa.checks.some((c) => c.title === 'Minimum de facturation' && c.amount === 20));

  // 10. Contrat appliqué en retard (fév. 2026 à l'ancien tarif) : surfacturation chiffrée,
  //     puis reconnue comme remboursée par l'avoir de la facture de juin 2026.
  const feb = parseMollieInvoice(fixture('MOL-NL-R2026.0000175906'));
  const jun = parseMollieInvoice(fixture('MOL-NL-R2026.0000808398'));
  const creditLine = jun.lines.find((l) => /incorrect pricing/.test(l.label));
  assert.strictEqual(creditLine.amount, -654.13);
  assert.deepStrictEqual(coverageOf(creditLine.label), { from: '2026-01-30', to: '2026-05-20' });
  const fa = await auditInvoice(feb, []);
  assert.ok(fa.totals.overcharge > 100 && fa.totals.coveredBy.length === 0);
  const credits = [{ docNumber: jun.invoiceNumber, label: creditLine.label, amount: creditLine.amount, from: '2026-01-30', to: '2026-05-20', appliesTo: null }];
  const fc = await auditInvoice(feb, [], { credits });
  assert.deepStrictEqual(fc.totals.coveredBy, [jun.invoiceNumber]);
  assert.ok(fc.checks.some((c) => c.title === 'Surfacturation remboursée par Mollie'));

  // 11. Hausse de +2,79 % des frais fixes au 01/01/2027 (mail du 30/11/2026) :
  //     nouveau tarif accepté exact ou arrondi au millième, 3DS ancien ou augmenté ;
  //     au-delà de la hausse annoncée, anomalie.
  const jan27 = (round, threeds) => {
    const inv = clone(oct);
    inv.periodStart = '2027-01-01'; inv.periodEnd = '2027-01-31';
    inv.lines = inv.lines.map((l) => {
      if (/Payer par Banque \(frais variables/.test(l.label)) {
        const unrounded = l.base * 0.45 / 100; // Pay by Bank à 0,45 % depuis le 01/12/2026
        return { ...l, rate: 0.45, unrounded, amount: Math.trunc(unrounded * 100 + 1e-9) / 100 };
      }
      if (l.rateUnit !== 'fixed') return l;
      let rate = /3DS/.test(l.label) ? threeds : l.rate * 1.0279;
      rate = round ? Math.round(rate * 1000) / 1000 : Math.round(rate * 1e6) / 1e6;
      const unrounded = l.base * rate;
      return { ...l, rate, unrounded, amount: Math.trunc(unrounded * 100 + 1e-9) / 100 };
    });
    inv.totalHT = r2(inv.lines.reduce((t, l) => t + l.amount, 0));
    inv.summary = []; inv.prepaid = null;
    return inv;
  };
  for (const [round, threeds] of [[false, 0.04], [true, 0.04], [false, 0.041116], [true, 0.041]]) {
    const a27 = await auditInvoice(jan27(round, threeds), []);
    const bad = a27.checks.filter((c) => c.level === 'error');
    assert.deepStrictEqual(bad, [], `arrondi=${round} 3DS=${threeds} : ${JSON.stringify(bad)}`);
  }
  const over = jan27(false, 0.04);
  const bcFix = over.lines.find((l) => l.label === 'Bancontact (frais fixes)');
  bcFix.rate = 0.25; bcFix.unrounded = bcFix.base * 0.25; bcFix.amount = r2(bcFix.unrounded);
  over.totalHT = r2(over.lines.reduce((t, l) => t + l.amount, 0));
  const ao = await auditInvoice(over, []);
  assert.ok(ao.checks.some((c) => c.title === 'Taux supérieur au contrat' && /2,79/.test(c.detail)), JSON.stringify(ao.checks.map((c) => c.title)));

  console.log('✓ mollieInvoice : 11 scénarios OK');
})().catch((e) => { console.error(e); process.exit(1); });
