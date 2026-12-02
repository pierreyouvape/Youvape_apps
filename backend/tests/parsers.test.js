/**
 * Banc de non-régression des parseurs de documents fournisseurs.
 *
 * Sans dépendance ni base : `node tests/parsers.test.js` (ou `npm test`).
 * Les fixtures sont le texte BRUT extrait par pdf-parse des vraies factures,
 * figé une fois pour toutes → le test rejoue exactement ce que voit le parseur.
 *
 * Ce banc existe à cause d'un bug silencieux : sur une facture multi-page, le
 * mobilier de saut de page se collait devant le 1er article de la page suivante,
 * qui disparaissait sans le moindre message (Revolute FA020464, 60,00 € HT ;
 * e.tasty FA072725, 54,40 € HT). Toute régression de ce type doit désormais
 * casser ce test.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { findUnparsedRows, findLinesMissedByImport } = require('../src/models/parseAudit');

// Copie de cleanPdfText (pdfImportModel) : le parseur tourne sur le texte nettoyé.
function cleanPdfText(text) {
  return text
    .replace(/[     ﻿]/g, ' ')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/([A-Za-z0-9])-\n([A-Za-z0-9])/g, '$1-$2')
    .replace(/[^\S\n]+/g, ' ');
}

const fixture = (name) =>
  cleanPdfText(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8'));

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

const sumLines = (items) =>
  Math.round(items.reduce((s, i) => s + (Number(i.total_ht) || 0), 0) * 100) / 100;

// ── Cas réels : facture multi-page, article en tête de page 2 ────────────────
const CASES = [
  {
    label: 'Revolute FA020464 (2 pages, REF2665 en tête de page 2)',
    parser: require('../src/parsers/revoluteParser'),
    text: fixture('revolute-FA020464.txt'),
    orderNumber: 'ZSCAPCUPG',
    expectedItems: 22,
    expectedTotal: 1899.60,
    mustContain: 'REF2665',
  },
  {
    label: 'Revolute FA020916 (total de ligne à espace de milliers « 1 020,00 € »)',
    parser: require('../src/parsers/revoluteParser'),
    text: fixture('revolute-FA020916.txt'),
    orderNumber: 'GPKXEAVZX',
    expectedItems: 25,
    expectedTotal: 4186.75,
    mustContain: 'REF0654',
  },
  {
    label: 'CigAccess FA128317 (colonne « Prix de base » à "--")',
    parser: require('../src/parsers/cigaccessParser'),
    text: fixture('cigaccess-FA128317.txt'),
    orderNumber: 'GJONURSRU',
    expectedItems: 9,
    expectedTotal: 388.71,
    mustContain: '012959', // la réf. que l'article perdu s'appropriait
  },
  {
    label: 'CigAccess FA129179/2026 (sans colonne Poids, n° suffixé /2026, réf. coupée par le saut de page)',
    parser: require('../src/parsers/cigaccessParser'),
    text: fixture('cigaccess-FA129179.txt'),
    orderNumber: 'XKVGXPIDD',
    expectedItems: 33,
    expectedTotal: 2023.54,
    // « 013167-3-Blu » en bas de page 2, son « e » en tête de page 3.
    mustContain: '013167-3-Blue',
  },
  {
    label: 'CigAccess FA129523 (n° de facture sans le « # », 26/10/2026)',
    parser: require('../src/parsers/cigaccessParser'),
    text: fixture('cigaccess-FA129523.txt'),
    orderNumber: 'CRBCMEWHN',
    expectedItems: 13,
    expectedTotal: 648.66,
  },
  {
    label: 'Curieux FA072952 (colonne « Prix de base » ajoutée, réfs coupées hors tiret)',
    parser: require('../src/parsers/curieuxParser'),
    text: fixture('curieux-FA072952.txt'),
    orderNumber: 'JGOJKMMKJ',
    expectedItems: 24,
    expectedTotal: 962.71,
    // Curieux arrondit le prix unitaire à l'affichage mais totalise sur la valeur
    // exacte : la somme des lignes imprimées dépasse leur total de 1 centime.
    // Écart réel du document, sous le seuil de réconciliation (0,02 €).
    expectedSum: 962.72,
    mustContain: 'AST-LICO-10-10SDN', // réf. coupée au milieu ("AST-LICO-1" + "0-10SDN")
  },
  {
    label: 'e.tasty FA072725 (2 pages, NAT-VERT-10-6MG en tête de page 2)',
    parser: require('../src/parsers/etastyParser'),
    text: fixture('etasty-FA072725.txt'),
    orderNumber: 'HNIHRDZCR',
    expectedItems: 18,
    expectedTotal: 1365.36,
    mustContain: null, // réf. tronquée par la mise en page, recollée plus tard en BDD
  },
  {
    label: 'e.tasty FA087056 (total de ligne à 4 chiffres : « 1 848,00 € »)',
    parser: require('../src/parsers/etastyParser'),
    text: fixture('etasty-FA087056.txt'),
    orderNumber: 'JLERWQVVS',
    expectedItems: 2,
    expectedTotal: 2181.74,
    mustContain: 'YOY5001020', // perdue en silence avant correction (espace des milliers)
  },
  {
    label: 'e.tasty confirmation UOPZIWQDN (email Gmail, HOMAN05000 à cheval sur 2 pages)',
    parser: require('../src/parsers/etastyParser'),
    text: fixture('etasty-UOPZIWQDN.txt'),
    orderNumber: 'UOPZIWQDN',
    expectedItems: 23,
    expectedTotal: 1817.50,
    mustContain: 'HOMAN05000', // lue "HOMAN0" avant correction
    // 23 lignes pour 3 couples (prix, qté) seulement : le garde-fou arithmétique
    // est aveugle aux lignes identiques par construction. Ce document est protégé
    // par la réconciliation avec « Produits » (voir tests e.tasty plus bas).
    noUniqueRow: true,
  },
  {
    label: 'LIPS FAC/2026/04162 (facture Odoo, totaux en tete de page 2)',
    parser: require('../src/parsers/lipsParser'),
    text: fixture('lips-FAC-2026-04162.txt'),
    orderNumber: 'S04517', // le « Source », soit la commande d'origine, pas le n° de facture
    expectedItems: 16,
    expectedTotal: 443.25,
    mustContain: 'SEV-POLAR-BER-10-10', // 1er article de la page 2, sous le bloc des totaux
    // Le tableau Odoo n'imprime pas la signature « prix € qte total € » du garde-fou
    // arithmetique (le montant seul porte l'euro) : ce document est protege par la
    // reconciliation avec « Montant hors taxes ».
    noUniqueRow: true,
  },
  {
    label: 'Pulp FA165024 (3 pages, tarif barre + ecotaxe, derniere ligne coupee en deux)',
    parser: require('../src/parsers/pulpParser'),
    text: fixture('pulp-FA165024.txt'),
    orderNumber: '168213',
    expectedItems: 33,
    expectedTotal: 2618.90,
    mustContain: '2020101005009', // article a cheval sur les pages 2 et 3
    // Sur une ligne remisee, le gabarit Pulp intercale le tarif BARRE entre le prix
    // net et le couple Qte/Total (« 1,03 € / -30% 1,47 € / 80 82,40 € ») : la
    // signature arithmetique du garde-fou universel ne s'y retrouve pas (80 × 1,47
    // ≠ 82,40). Ces lignes sont couvertes par la reconciliation avec « Total
    // produits HT », testee plus bas ; seules les lignes SANS remise sont visibles
    // par findUnparsedRows (verifie aussi plus bas).
    noUniqueRow: true,
  },
];

console.log('Parseurs — lignes qui disparaissaient en silence');
for (const c of CASES) {
  const parsed = c.parser.parse(c.text);

  test(`${c.label} : ${c.expectedItems} lignes`, () => {
    assert.strictEqual(parsed.items.length, c.expectedItems);
  });

  const expectedSum = c.expectedSum ?? c.expectedTotal;
  test(`${c.label} : somme des lignes = ${expectedSum.toFixed(2)} €`, () => {
    assert.strictEqual(sumLines(parsed.items), expectedSum);
  });

  test(`${c.label} : total imprimé et somme des lignes réconciliés`, () => {
    // Le contrôle de pdfImportModel n'alerte qu'au-delà de 0,02 € : une fixture
    // qui dépasserait ce seuil ferait crier au loup à chaque import.
    assert.ok(Math.abs(parsed.invoiceProductTotalHT - expectedSum) <= 0.02);
  });

  test(`${c.label} : total imprimé lu et cohérent`, () => {
    assert.strictEqual(parsed.invoiceProductTotalHT, c.expectedTotal);
  });

  test(`${c.label} : n° de commande`, () => {
    assert.strictEqual(parsed.orderNumber, c.orderNumber);
  });

  if (c.mustContain) {
    test(`${c.label} : ${c.mustContain} présente`, () => {
      assert.ok(parsed.items.some((i) => i.supplier_sku === c.mustContain));
    });
  }
}

// ── Garde-fou universel : une ligne perdue doit être détectée ────────────────
console.log('Garde-fou findUnparsedRows');
for (const c of CASES) {
  const parsed = c.parser.parse(c.text);

  test(`${c.label} : aucune fausse alerte sur un parsing complet`, () => {
    const orphans = findUnparsedRows(c.text, parsed.items, parsed.discountItems);
    assert.deepStrictEqual(orphans, [], `alertes inattendues : ${JSON.stringify(orphans)}`);
  });

  if (c.noUniqueRow) continue;

  test(`${c.label} : une ligne retirée est détectée`, () => {
    // On retire une ligne dont le couple (prix, quantité) est unique, comme
    // l'était la ligne réellement perdue.
    const keyOf = (i) => `${Number(i.unit_price_net).toFixed(2)}x${i.qty_ordered}`;
    const counts = new Map();
    for (const i of parsed.items) counts.set(keyOf(i), (counts.get(keyOf(i)) || 0) + 1);
    const victim = parsed.items.find((i) => counts.get(keyOf(i)) === 1);
    assert.ok(victim, 'fixture sans ligne au couple (prix, qté) unique');

    const amputated = parsed.items.filter((i) => i !== victim);
    const orphans = findUnparsedRows(c.text, amputated, parsed.discountItems);
    assert.strictEqual(orphans.length, 1, `attendu 1 orpheline, obtenu ${orphans.length}`);
    assert.strictEqual(orphans[0].qty, victim.qty_ordered);
    assert.strictEqual(orphans[0].unit_price, victim.unit_price_net);
  });
}

// ── GFC, facture avec bons utilisés (« Code(s) promo ») ─────────────────────
// Les bons imprimés entre la dernière ligne et « Base HT » se collaient au
// dernier article, qui disparaissait : Tank DotAIO V4 absent de la commande
// 597953, puis « Facturé, non commandé » au contrôle de F2610427525.
console.log('GFC — facture F2610427525 (bons utilisés)');
{
  const gfc = require('../src/parsers/gfcParser');
  const parsed = gfc.parse(fixture('gfc-F2610427525.txt'));

  test('GFC F2610427525 : 11 lignes, dont la dernière (Tank DotAIO V4)', () => {
    assert.strictEqual(parsed.items.length, 11);
    const dotaio = parsed.items.find((i) => i.supplier_sku === 'GFC32486-59778');
    assert.ok(dotaio, 'GFC32486-59778 absente');
    assert.strictEqual(dotaio.qty_ordered, 2);
    assert.strictEqual(dotaio.unit_price_net, 6.00);
  });

  test('GFC F2610427525 : somme des lignes = 332,30 € (257,80 € + 74,50 € de bons)', () => {
    assert.strictEqual(sumLines(parsed.items), 332.30);
  });

  test('GFC F2610427525 : aucun avertissement sur un parsing complet', () => {
    assert.deepStrictEqual(parsed.warnings, []);
  });

  test('GFC : une ligne illisible est signalée, plus jamais jetée en silence', () => {
    const text = fixture('gfc-F2610427525.txt').replace('810167664003 2 6.00 12.00', 'illisible');
    const p = gfc.parse(text);
    assert.strictEqual(p.items.length, 10);
    assert.strictEqual(p.warnings.length, 1);
    assert.ok(p.warnings[0].message.includes('GFC32486-59778'));
  });
}

// ── GFC, proforma P26111102 importée comme commande ──────────────────────────
// Trois lignes perdues : code-barres absent (offre Coton Cloud 9), attribut
// « Valeur : 0.23 ohm » imprimé sous les montants (Coils Bonza Pro), pied
// « Mode de règlement » collé au dernier article de la page 1 (Woodsman).
console.log('GFC — proforma P26111102');
{
  const gfc = require('../src/parsers/gfcParser');
  const parsed = gfc.parse(fixture('gfc-proforma-P26111102.txt'));
  const bySku = (s) => parsed.items.find((i) => i.supplier_sku === s);

  test('GFC P26111102 : 35 lignes, 1 231,95 € HT, aucun avertissement', () => {
    assert.strictEqual(parsed.items.length, 35);
    assert.strictEqual(sumLines(parsed.items), 1231.95);
    assert.deepStrictEqual(parsed.warnings, []);
  });

  test('GFC P26111102 : le n° de proforma tient lieu de n° de commande', () => {
    assert.strictEqual(parsed.orderNumber, 'P26111102');
    assert.strictEqual(parsed.orderDate, '2026-11-05');
  });

  test('GFC P26111102 : les trois lignes perdues sont lues', () => {
    const coton = bySku('GFC35862');
    assert.strictEqual(coton.qty_ordered, 2);
    assert.strictEqual(coton.unit_price_net, 17.50);
    assert.strictEqual(coton.barcode, null);
    const coils = bySku('GFC33907-61796');
    assert.strictEqual(coils.qty_ordered, 10);
    assert.ok(coils.designation.endsWith('Valeur : 0.23 ohm'));
    const woodsman = bySku('GFC36467');
    assert.strictEqual(woodsman.qty_ordered, 12);
    assert.strictEqual(woodsman.designation, 'Woodsman 0mg 50ml - Dilligaf');
  });
}

// ── Cloud Vapor : la page 2 disparaissait ─────────────────────────────────────
// pdf-parse sort « Montant hors taxes » (page 1) AVANT les dernières lignes de
// la page 2 : le parseur coupait au premier total et perdait PRISM, LE CHAMAN,
// SCOUT et la remise de pied de -927,81 €.
console.log('Cloud Vapor — INV/2025/04126 (2 pages)');
{
  const cv = require('../src/parsers/cloudvaporParser').parse(fixture('cloudvapor-INV-2025-04126.txt'));

  test('Cloud Vapor INV/2025/04126 : 16 lignes, page 2 comprise, sans la livraison à 0 €', () => {
    assert.strictEqual(cv.items.length, 16);
    for (const ref of ['PRISM-50ML-00MG', 'LE CHAMAN-50ML-00MG', 'SCOUT-100ML-00MG']) {
      assert.ok(cv.items.some((i) => i.supplier_sku === ref), `${ref} absente`);
    }
    assert.ok(!cv.items.some((i) => i.supplier_sku === 'Delivery_007'));
  });

  test('Cloud Vapor INV/2025/04126 : la remise de 30 % est reportée sur chaque article (net = 2 164,89 €)', () => {
    assert.strictEqual(sumLines(cv.items), 3092.70);
    assert.strictEqual(cv.discountItems.length, 0);
    assert.strictEqual(cv.foldedDiscounts.length, 1);
    assert.ok(cv.items.every((i) => i.discount_percent === 30 && i.document_discount));
    const net = cv.items.reduce((s, i) => s + i.total_ht * (1 - i.discount_percent / 100), 0);
    assert.strictEqual(Math.round(net * 100) / 100, 2164.89);
  });
}

// ── Cloud Vapor : remises « [Remise] » prises pour des articles ───────────────
// Depuis octobre 2026, les remises portent des crochets (« [Remise] Remise /
// Remise progressive (-15%) ») : elles passaient pour des articles de réf.
// « Remise », jamais rapprochés, et la commande partait sans ses -15 % et -1 %.
console.log('Cloud Vapor — INV/2026/02555 (remise progressive + escompte CB)');
{
  const cvParser = require('../src/parsers/cloudvaporParser');
  const cv = cvParser.parse(fixture('cloudvapor-INV-2026-02555.txt'));

  test('Cloud Vapor INV/2026/02555 : 8 articles, aucune « Remise » parmi eux', () => {
    assert.strictEqual(cv.items.length, 8);
    assert.ok(!cv.items.some((i) => /remise/i.test(i.supplier_sku)));
    assert.strictEqual(sumLines(cv.items), 2501.70);
    assert.strictEqual(cv.orderNumber, 'S08644');
  });

  test('Cloud Vapor INV/2026/02555 : -15 % puis -1 % = 15,85 % sur chaque article', () => {
    assert.strictEqual(cv.discountItems.length, 0);
    assert.deepStrictEqual(cv.foldedDiscounts.map((d) => d.unit_price), [-375.26, -21.26]);
    assert.ok(cv.items.every((i) => i.discount_percent === 15.85 && i.document_discount));
    const net = cv.items.reduce((s, i) => s + i.total_ht * (1 - i.discount_percent / 100), 0);
    assert.strictEqual(Math.round(net * 100) / 100, 2105.18);
    const bv50 = cv.items.find((i) => i.supplier_sku === 'BLUE VELVET-50ML-00MG');
    assert.strictEqual(Math.round(bv50.unit_price_net * (1 - bv50.discount_percent / 100) * 10000) / 10000, 4.1234);
  });

  test('Cloud Vapor : une remise qui ne retombe pas sur toute la facture reste une ligne à part', () => {
    const items = [{ total_ht: 100 }, { total_ht: 50 }];
    // 10 % annoncés, mais 10 € seulement (10 % d'une partie des articles)
    assert.strictEqual(cvParser.foldGlobalDiscounts(items, [{ rate: 0.10, unit_price: -10 }]), false);
    // Remise sans pourcentage
    assert.strictEqual(cvParser.foldGlobalDiscounts(items, [{ rate: null, unit_price: -15 }]), false);
    assert.ok(items.every((i) => i.discount_percent === undefined));
  });
}

// ── Cloud Vapor : colonne REM.% + unités offertes + remise sur les 10 ml ─────
// INV/2026/02834 : nouvelle colonne « REM.% » (aucune ligne lue), « 1 acheté =
// 1 offert » en lignes à 0 €, et « Mois sans tabac -10 % sur les 10ml » calculée
// sur les seuls 10 ml, avant l'escompte CB pourtant imprimé avant elle.
console.log('Cloud Vapor — INV/2026/02834 (REM.%, offerts, remise ciblée)');
{
  const cv = require('../src/parsers/cloudvaporParser').parse(fixture('cloudvapor-INV-2026-02834.txt'));

  test('Cloud Vapor INV/2026/02834 : 5 articles, offerts fusionnés dans la ligne payée', () => {
    assert.strictEqual(cv.orderNumber, 'S08936');
    assert.strictEqual(cv.orderDate, '2026-11-25');
    assert.deepStrictEqual(cv.items.map((i) => [i.supplier_sku, i.qty_ordered, i.free_qty]), [
      ['BLUE VELVET-10ML-03MG', 1000, 500],
      ['BLUE VELVET-10ML-12MG', 200, 100],
      ['BLUE VELVET-10ML-06MG', 408, 158],
      ['BLUE VELVET-10ML-18MG', 100, 50],
      ['BLUE VELVET-50ML-00MG', 72, 36],
    ]);
    assert.strictEqual(sumLines(cv.items), 1526.40);
  });

  test('Cloud Vapor INV/2026/02834 : les 3 remises reportées, net = 1 226,37 €', () => {
    assert.strictEqual(cv.discountItems.length, 0);
    assert.strictEqual(cv.foldedDiscounts.length, 3);
    assert.ok(cv.items.every((i) => i.document_discount));
    const net = cv.items.reduce((s, i) => s + Math.round(i.qty_ordered * i.unit_price_net * (1 - i.discount_percent / 100) * 100) / 100, 0);
    assert.strictEqual(Math.round(net * 100) / 100, 1226.37);
    // 10 ml : (1 − 10 % − 10 %) × 0,99, puis moitié offerte → 0,594 € le flacon
    const bv03 = cv.items.find((i) => i.supplier_sku === 'BLUE VELVET-10ML-03MG');
    assert.strictEqual(bv03.discount_percent, 60.4);
  });
}

// ── Contrôle croisé import ↔ parseur de facture ──────────────────────────────
// Le garde-fou qui couvre les gabarits sans « € ». Sur chaque vraie facture :
// aucune alerte quand l'import est complet, et toute ligne retirée est signalée.
console.log('Contrôle croisé import ↔ facture');
{
  const CROSS = [
    ['cigaccess-FA122879.txt', 'cigaccessParser', 'prestashopInvoice'],
    ['cigaccess-FA128317.txt', 'cigaccessParser', 'prestashopInvoice'],
    ['cigaccess-FA129179.txt', 'cigaccessParser', 'prestashopInvoice'],
    ['cigaccess-FA129523.txt', 'cigaccessParser', 'prestashopInvoice'],
    ['cloudvapor-INV-2025-04126.txt', 'cloudvaporParser', 'odooInvoice'],
    ['cloudvapor-INV-2026-02555.txt', 'cloudvaporParser', 'odooInvoice'],
    ['cloudvapor-INV-2026-02834.txt', 'cloudvaporParser', 'odooInvoice'],
    ['curieux-FA063171.txt', 'curieuxParser', 'prestashopInvoice'],
    ['curieux-FA072952.txt', 'curieuxParser', 'prestashopInvoice'],
    ['etasty-FA060440.txt', 'etastyParser', 'prestashopInvoice'],
    ['etasty-FA072725.txt', 'etastyParser', 'prestashopInvoice'],
    ['etasty-FA087056.txt', 'etastyParser', 'prestashopInvoice'],
    ['gfc-F2511358971.txt', 'gfcParser', 'opensiInvoice'],
    ['gfc-F2610427525.txt', 'gfcParser', 'opensiInvoice'],
    ['highbuy-FA018841.txt', 'highbuyParser', 'prestashopInvoice'],
    ['highbuy-FA021579.txt', 'highbuyParser', 'prestashopInvoice'],
    ['joshnoa-V3202636311.txt', 'joshnoaParser', 'odooInvoice'],
    ['lca-F2609412942.txt', 'lcaParser', 'opensiInvoice'],
    ['lca-F2610415472.txt', 'lcaParser', 'opensiInvoice'],
    ['lca-F2610418141.txt', 'lcaParser', 'opensiInvoice'],
    ['lca-F2611423428.txt', 'lcaParser', 'opensiInvoice'],
    ['levest-FAC-2025-11-0470.txt', 'levestParser', 'odooInvoice'],
    ['lips-FAC-2026-04162.txt', 'lipsParser', 'lipsInvoice'],
    ['lips-FAC-2026-04474.txt', 'lipsParser', 'lipsInvoice'],
    ['lvp-F2511243065.txt', 'lvpParser', 'opensiInvoice'],
    ['lvp-F2612296125.txt', 'lvpParser', 'opensiInvoice'],
    ['mgvape-MD035105.txt', 'mgvapeParser', 'prestashopInvoice'],
    ['pulp-FA165024.txt', 'pulpParser', 'prestashopInvoice'],
    ['revolute-FA020464.txt', 'revoluteParser', 'prestashopInvoice'],
    ['revolute-FA020916.txt', 'revoluteParser', 'prestashopInvoice'],
  ];
  for (const [file, importParser, invoiceParser] of CROSS) {
    const text = fixture(file);
    const items = require(`../src/parsers/${importParser}`).parse(text).items;
    const lines = require(`../src/parsers/invoices/${invoiceParser}`).parseInvoice(text).lines;

    test(`${file} : aucune alerte sur un import complet`, () => {
      const missed = findLinesMissedByImport(lines, items);
      assert.deepStrictEqual(missed, [], `alertes inattendues : ${JSON.stringify(missed)}`);
    });

    // curieux-FA072952 : l'import éclate des lignes que la facture regroupe, un
    // retrait y est parfois couvert par la ligne sœur — d'où « au moins une ».
    test(`${file} : une ligne retirée à l'import est signalée`, () => {
      const detected = items.filter((v) => findLinesMissedByImport(lines, items.filter((i) => i !== v)).length > 0);
      if (file === 'curieux-FA072952.txt') assert.ok(detected.length > 0);
      else assert.strictEqual(detected.length, items.length, `${items.length - detected.length} retrait(s) passé(s) inaperçu(s)`);
    });
  }

  test('GFC F2610427525 : avec l\'ancien découpage, le Tank DotAIO V4 aurait été signalé', () => {
    const text = fixture('gfc-F2610427525.txt');
    const items = require('../src/parsers/gfcParser').parse(text).items.filter((i) => i.supplier_sku !== 'GFC32486-59778');
    const lines = require('../src/parsers/invoices/opensiInvoice').parseInvoice(text).lines;
    const missed = findLinesMissedByImport(lines, items);
    assert.strictEqual(missed.length, 1);
    assert.strictEqual(missed[0].total, 12.00);
    assert.strictEqual(missed[0].qty, 2);
  });
}

// ── e.tasty, confirmation de commande (email Gmail) ──────────────────────────
console.log('e.tasty — confirmation de commande');
{
  const etasty = require('../src/parsers/etastyParser');
  const text = fixture('etasty-UOPZIWQDN.txt');
  const parsed = etasty.parse(text);

  // Relevé ligne à ligne sur le PDF, réfs recoupées avec le bon de commande
  // « House of Magic » d'e.tasty (qui imprime les réfs entières).
  const EXPECTED = {
    HOBOI05000: [40, 5.20], HOBOIS01010: [50, 1.35], HOBOIS01020: [50, 1.35],
    HOBOI01006: [30, 1.35], HOBOI01012: [30, 1.35], HOBOI01003: [30, 1.35],
    HODRA01006: [30, 1.35], HODRA01012: [30, 1.35], HODRA01003: [30, 1.35],
    HODRAS01010: [50, 1.35], HODRAS01020: [50, 1.35], HODRA05000: [40, 5.20],
    HOMAN05000: [40, 5.20], HOMANS01010: [50, 1.35], HOMANS01020: [50, 1.35],
    HOMAN01003: [30, 1.35], HOMAN01006: [30, 1.35], HOMAN01012: [30, 1.35],
    HOSER01006: [30, 1.35], HOSER01003: [30, 1.35], HOSERS01010: [50, 1.35],
    HOSERS01020: [50, 1.35], HOSER05000: [40, 5.20],
  };

  test('UOPZIWQDN : chaque réf. avec sa quantité et son prix, rien en trop', () => {
    const got = Object.fromEntries(parsed.items.map((i) => [i.supplier_sku, [i.qty_ordered, i.unit_price_net]]));
    assert.strictEqual(Object.keys(got).length, parsed.items.length, 'réf. en double');
    assert.deepStrictEqual(got, EXPECTED);
  });

  test('UOPZIWQDN : date de commande', () => {
    assert.strictEqual(parsed.orderDate, '2026-09-11');
  });

  test('UOPZIWQDN : goodies à 0,00 € non repris comme produits', () => {
    assert.ok(!parsed.items.some((i) => /HOM-26|ETASTY|Goodies/i.test(i.supplier_sku + i.designation)));
  });

  test('UOPZIWQDN : désignation recollée sur le saut de page', () => {
    const it = parsed.items.find((i) => i.supplier_sku === 'HOMAN05000');
    assert.strictEqual(it.designation, 'MANGPOUFFLE 50ML - Taux de nicotine : 0- Etiquettes : Multilingue');
  });

  test('UOPZIWQDN : 2 remises, total = « Réductions » 652,20 €', () => {
    assert.deepStrictEqual(
      parsed.discountItems.map((d) => [d.product_name, d.unit_price]),
      [
        ['PACK IMP 80 PRDS 50ML - HOUSE OF MAGIC 2026', -345.60],
        ['PACK IMP 1€ 10ML - HOUSE OF MAGIC 2026', -306.60],
      ]
    );
  });

  test('UOPZIWQDN : aucune alerte sur un parsing complet', () => {
    assert.deepStrictEqual(parsed.warnings, []);
  });

  // Mutations du document : chaque défaillance de lecture doit se voir.
  const mutate = (from, to) => {
    assert.ok(text.includes(from), `fixture modifiée ? motif introuvable : ${JSON.stringify(from)}`);
    return etasty.parse(text.replace(from, to));
  };
  const suspectContexts = (p) =>
    (p.warnings.find((w) => w.type === 'suspect_rows')?.rows || []).map((r) => r.context);

  test('UOPZIWQDN : fin de réf. perdue au saut de page → ligne signalée', () => {
    const p = mutate('\n5000 de nicotine', '\nde nicotine');
    assert.ok(suspectContexts(p).some((c) => c.startsWith('HOMAN0 ')), JSON.stringify(p.warnings));
  });

  test('UOPZIWQDN : réf. qui ne colle pas au taux de nicotine → ligne signalée', () => {
    const p = mutate('HODRA0\n1012\n', 'HODRA0\n1013\n');
    assert.ok(suspectContexts(p).some((c) => c.startsWith('HODRA01013 ')), JSON.stringify(p.warnings));
  });

  test('UOPZIWQDN : fin de ligne basculée APRÈS le prix sur la page suivante', () => {
    const p = mutate(
      'HODRA0\n1012\nDragondor 10ml - Taux de\nnicotine : 12- Etiquettes :\nFrançais\n1,35 € 30 40,50 €\n',
      'HODRA0\nDragondor 10ml - Taux de\n1,35 € 30 40,50 €\n\n-- 1 of 6 --\n\n1012 nicotine : 12- Etiquettes :\nFrançais\n'
    );
    const skus = p.items.map((i) => i.supplier_sku);
    assert.ok(skus.includes('HODRA01012') && skus.includes('HODRA01003'), skus.join(' '));
    assert.deepStrictEqual(p.warnings, []);
  });

  test('UOPZIWQDN : remise perdue → écart avec « Réductions » signalé', () => {
    const p = mutate('PACK IMP 1€ 10ML - HOUSE OF MAGIC 2026 -306,60 €', 'PACK IMP 1€ 10ML - HOUSE OF MAGIC 2026');
    assert.ok(p.warnings.some((w) => w.type === 'discount_mismatch'), JSON.stringify(p.warnings));
  });

  test('UOPZIWQDN : ligne produit illisible → écart avec « Produits »', () => {
    const p = mutate('5,20 € 40 208,00 €\nHOMANS', '5,20 € 40 208,00\nHOMANS');
    assert.notStrictEqual(sumLines(p.items), p.invoiceProductTotalHT);
  });

  // Ancien gabarit (BIBAIERBM, juillet 2026) : réf. sur 2 lignes, prix collé à la désignation.
  test('confirmation juillet 2026 : ancien gabarit toujours lu', () => {
    const p = etasty.parse([
      'Numéro de commande : BIBAIERBM',
      'Date de la commande : 23/07/2026 14:33:58',
      'Détail de votre commande :',
      'Référence Produit Prix unitaire Quantité Prix total',
      'INAZU01', '006', 'Azura 10ml - Taux de', 'nicotine : 6- Etiquettes : Français 1,35 € 10 13,50 €',
      'INAZU05', '000', 'AZURA 50ML - Taux de nicotine : 0- Etiquettes :', 'Multilingue', '5,20 € 4 20,80 €',
      'Livraison gratuite', 'Produits 34,30 €',
    ].join('\n'));
    assert.deepStrictEqual(
      p.items.map((i) => [i.supplier_sku, i.qty_ordered, i.unit_price_net]),
      [['INAZU01006', 10, 1.35], ['INAZU05000', 4, 5.20]]
    );
    assert.strictEqual(p.invoiceProductTotalHT, 34.30);
    assert.deepStrictEqual(p.warnings, []);
  });
}

// ── Pulp — gabarit a colonne prix multi-lignes ──────────────────────────────
console.log('Pulp — tarif barre, ecotaxe et saut de page');
{
  const pulp = require('../src/parsers/pulpParser');
  const text = fixture('pulp-FA165024.txt');
  const parsed = pulp.parse(text);
  const item = (sku) => parsed.items.find((i) => i.supplier_sku === sku);

  test('FA165024 : chaque ligne verifie QTE × PRIX NET = TOTAL imprime', () => {
    // Le prix retenu doit etre le prix NET (celui qui est facture), jamais le
    // tarif barre : c'est ce produit en croix qui le prouve, ligne par ligne.
    const wrong = parsed.items.filter(
      (i) => Math.abs(i.qty_ordered * i.unit_price_net - i.total_ht) > 0.005
    );
    assert.deepStrictEqual(wrong.map((i) => i.supplier_sku), []);
  });

  test('FA165024 : ligne remisee — prix net et tarif barre distingues', () => {
    assert.deepStrictEqual(
      [item('2020101005245').unit_price_net, item('2020101005245').unit_price_base],
      [1.03, 1.47]
    );
  });

  test('FA165024 : ligne sans remise — pas de tarif barre invente', () => {
    assert.deepStrictEqual(
      [item('3666528043164').unit_price_net, item('3666528043164').unit_price_base],
      [1.55, null]
    );
  });

  test('FA165024 : ecotaxe hors prix et hors total de ligne', () => {
    // « 0 % 7,70 € / ecotaxe : 0,08 € / 20 154,00 € » : 20 × 7,70 = 154,00 pile.
    assert.deepStrictEqual(
      [item('3666528048053').unit_price_net, item('3666528048053').total_ht],
      [7.70, 154.00]
    );
  });

  test('FA165024 : ecotaxe ET remise sur la meme ligne', () => {
    assert.deepStrictEqual(
      [item('3666528048084').unit_price_net, item('3666528048084').unit_price_base, item('3666528048084').qty_ordered],
      [6.24, 7.70, 25]
    );
  });

  test('FA165024 : article coupe entre 2 pages — designation et tarif barre recolles', () => {
    const it = item('2020101005009');
    assert.strictEqual(
      it.designation,
      'PACK 60 ml - Mozambique - 06 mg / 60 ml - FR/GB/ALL/NL/IT/ESP - PULP - Nicotine : 06 mg (2404120010)'
    );
    assert.strictEqual(it.unit_price_base, 6.60);
  });

  test('FA165024 : facture a l\'unite (invertPackQty)', () => {
    // La colonne Qte compte des pieces et le prix est celui d'UNE piece : la
    // conversion unites <-> packs revient a pdfImportModel, pas au parseur.
    assert.strictEqual(parsed.invertPackQty, true);
  });

  test('FA165024 : une ligne SANS remise perdue est vue par le garde-fou', () => {
    const victim = item('3666528043164'); // 20 × 1,55 = 31,00, tout sur une ligne
    const orphans = findUnparsedRows(text, parsed.items.filter((i) => i !== victim));
    assert.deepStrictEqual(
      orphans.map((o) => [o.qty, o.unit_price, o.total]),
      [[20, 1.55, 31.00]]
    );
  });

  test('FA165024 : une ligne REMISEE perdue est vue par la reconciliation de total', () => {
    const amputated = parsed.items.filter((i) => i.supplier_sku !== '2020101005245');
    assert.ok(Math.abs(parsed.invoiceProductTotalHT - sumLines(amputated)) > 0.02);
  });
}

console.log('Highbuy — colonne « Prix de base » supprimée');
{
  const highbuy = require('../src/parsers/highbuyParser');
  // FA021579 (06/10/2026) : « 20 % 12,00 € 10 120,00 € », plus de prix de base ni de
  // "--" → l'import renvoyait « Aucune ligne produit trouvée dans le PDF ».
  const parsed = highbuy.parse(fixture('highbuy-FA021579.txt'));
  const sum = Math.round(parsed.items.reduce((s, i) => s + i.qty_ordered * i.unit_price_net, 0) * 100) / 100;

  test('Highbuy FA021579 : 13 lignes', () => {
    assert.strictEqual(parsed.items.length, 13);
  });
  test('Highbuy FA021579 : somme des lignes = total produits imprimé (1149,00 €)', () => {
    assert.strictEqual(sum, 1149);
    assert.strictEqual(parsed.invoiceProductTotalHT, 1149);
  });
  test('Highbuy FA021579 : première ligne lue (HB0682, 10 × 12,00 €)', () => {
    const l = parsed.items.find(i => i.supplier_sku === 'HB0682');
    assert.ok(l);
    assert.strictEqual(l.qty_ordered, 10);
    assert.strictEqual(l.unit_price_net, 12);
  });
  test('Highbuy FA021579 : n° et date de commande', () => {
    assert.strictEqual(parsed.orderNumber, 'VMIBNHMXI');
    assert.strictEqual(parsed.orderDate, '2026-10-06');
  });
}

test('un tarif retenu sur une facture fait autorité, dans les deux sens', () => {
  const { convertLine } = require('../src/utils/importLineConversion');

  // e.tasty est en invertPackQty : sans la règle, le prix du document gagnait
  // toujours et « Retenir ce tarif » n'avait aucun effet.
  const promo = convertLine({
    docQty: 50, docPrice: 1.29, refPack: 1, refPrice: 1, refPriceRetained: true,
    bmsPack: 1, conversion: { invertPackQty: true },
  });
  assert.strictEqual(promo.unitPrice, 1);

  // Promotion terminée : le tarif retenu est PLUS CHER que le document, et il
  // s'applique quand même — c'est l'acheteur qui a tranché.
  const apres = convertLine({
    docQty: 50, docPrice: 0.9, refPack: 1, refPrice: 1.29, refPriceRetained: true,
    bmsPack: 1, conversion: { invertPackQty: true },
  });
  assert.strictEqual(apres.unitPrice, 1.29);

  // Sans le drapeau, rien ne change : le document l'emporte comme avant.
  const sansDrapeau = convertLine({
    docQty: 50, docPrice: 1.29, refPack: 1, refPrice: 1,
    bmsPack: 1, conversion: { invertPackQty: true },
  });
  assert.strictEqual(sansDrapeau.unitPrice, 1.29);
});

console.log('LVP — facture OpenSi, désignation coupée par un saut de page');
{
  const lvp = require('../src/parsers/lvpParser');
  // F2612296125 (02/12/2026) : « Cherry Watermelon Freeze) », fin de la
  // désignation du JNR-42K0-CICW, ouvre la page 2. Elle devenait la réf
  // « Cherry » du FNV-ROSE-50, qui ne retrouvait plus son produit.
  const parsed = lvp.parse(fixture('lvp-F2612296125.txt'));
  const bySku = (sku) => parsed.items.find(i => i.supplier_sku === sku);

  test('LVP F2612296125 : 39 lignes, somme = Montant HT imprimé (2418,63 €)', () => {
    assert.strictEqual(parsed.items.length, 39);
    assert.strictEqual(sumLines(parsed.items), 2418.63);
  });
  test('LVP F2612296125 : la 1re ligne de la page 2 garde sa réf', () => {
    assert.ok(!bySku('Cherry'), 'réf « Cherry » encore lue');
    const rose = bySku('FNV-ROSE-50');
    assert.ok(rose);
    assert.strictEqual(rose.qty_ordered, 18);
    assert.strictEqual(rose.designation, 'Rose 50ml - Fake N Vape (Nicotine : 0mg)');
  });
  test('LVP F2612296125 : la fin de désignation revient à son article', () => {
    assert.ok(bySku('JNR-42K0-CICW').designation.endsWith('Cherry Ice + Cherry Watermelon Freeze)'));
  });
  test('LVP F2612296125 : les montants ne restent pas au milieu de la désignation', () => {
    assert.ok(bySku('JNR-42K0-BRFC').designation.endsWith('Blueberry Raspberry Cherry + Fizzy Cherry Cola)'));
  });
  test('LVP F2612296125 : aucune ligne du document laissée de côté', () => {
    assert.deepStrictEqual(findUnparsedRows(fixture('lvp-F2612296125.txt'), parsed.items), []);
  });
}

console.log('LCA — facture OpenSi (Rist. % / PU Net HT)');
{
  const lca = require('../src/parsers/lcaParser');
  // F2610415472 (07/10/2026) : colonnes Rist. % + PU Net HT → l'ancienne regex
  // « qté PU montant » ne lisait rien (« Aucune ligne produit trouvée »).
  const parsed = lca.parse(fixture('lca-F2610415472.txt'));
  const sum = sumLines(parsed.items);

  test('LCA F2610415472 : 12 lignes, somme = Total HT imprimé (2563,06 €)', () => {
    assert.strictEqual(parsed.items.length, 12);
    assert.strictEqual(sum, 2563.06);
    assert.deepStrictEqual(parsed.warnings, []);
  });
  test('LCA F2610415472 : prix net exact (22,54 − 7 %), pas le PU net arrondi', () => {
    const l = parsed.items.find(i => i.supplier_sku === '#REF26598-26600');
    assert.ok(l);
    assert.strictEqual(l.qty_ordered, 10);
    assert.strictEqual(l.unit_price_net, 20.962);
    assert.strictEqual(l.total_ht, 209.62);
    assert.strictEqual(l.designation, 'Box Aegis Solo 5 - Geekvape (Couleur : Black)');
  });
  test('LCA F2610415472 : n° = Réf. Commande (n° LCA de nos commandes), date facture', () => {
    assert.strictEqual(parsed.orderNumber, '354290');
    assert.strictEqual(parsed.orderDate, '2026-10-07');
    assert.strictEqual(parsed.skipPackQty, true);
  });
  test('LCA F2610415472 : aucune ligne du document laissée de côté', () => {
    assert.deepStrictEqual(findUnparsedRows(fixture('lca-F2610415472.txt'), parsed.items), []);
  });

  // F2610418141 (19/10/2026, OpenSi v10.1.0) : en-tête « Lca Distribution » en
  // minuscules et colonnes Quantité | PU HT | Montant HT (sans Rist. % / PU Net).
  // Le test de détection en majuscules l'envoyait vers le format Préparation.
  const minuscules = lca.parse(fixture('lca-F2610418141.txt'));
  test('LCA F2610418141 : en-tête « Lca Distribution » lu comme facture, 3 colonnes', () => {
    assert.strictEqual(minuscules.hasPrice, true);
    assert.deepStrictEqual(minuscules.items, [{
      supplier_sku: '#REF9337-62437',
      designation: 'Filtres Coton pour Kiwi par 20 - Kiwi Vapor (Couleur : White)',
      qty_ordered: 80,
      unit_price_net: 1.5,
      total_ht: 120,
    }]);
    assert.deepStrictEqual(minuscules.warnings, []);
    assert.strictEqual(minuscules.orderNumber, '361704');
    assert.strictEqual(minuscules.orderDate, '2026-10-19');
    assert.deepStrictEqual(findUnparsedRows(fixture('lca-F2610418141.txt'), minuscules.items), []);
  });

  // F2611423428 (11/11/2026) : LCA imprime une colonne « Code barre » devant la
  // quantité (5 nombres, 6 avec la remise). Aucune lecture ne commençait par
  // lui : 0 ligne sur 76.
  const codeBarre = lca.parse(fixture('lca-F2611423428.txt'));
  test('LCA F2611423428 : colonne Code barre, 76 lignes et total juste', () => {
    assert.strictEqual(codeBarre.items.length, 76);
    assert.deepStrictEqual(codeBarre.warnings, []);
    assert.strictEqual(codeBarre.orderNumber, '363742');
    const total = Math.round(codeBarre.items.reduce((s, i) => s + i.total_ht, 0) * 100) / 100;
    assert.strictEqual(total, 4489.87);
    const wenax = codeBarre.items.find((i) => i.supplier_sku === '#REF11862-38930');
    assert.strictEqual(wenax.qty_ordered, 20);
    assert.strictEqual(wenax.total_ht, 99.14);
    const accu = codeBarre.items.find((i) => i.supplier_sku === '#REF511');
    assert.deepStrictEqual([accu.designation, accu.qty_ordered], ['Accu HG2 18650 30A 3000mah', 18]);
    assert.deepStrictEqual(findUnparsedRows(fixture('lca-F2611423428.txt'), codeBarre.items), []);
  });

  // F2611423443 : code-barres « 00002530 », 2530 une fois converti. La ligne
  // Dictator (6 × 5,50) n'était pas lue et prêtait sa réf au Macaron suivant.
  const zeros = lca.parse(fixture('lca-F2611423443.txt'));
  test('LCA F2611423443 : code-barres à zéros de tête, total juste', () => {
    assert.strictEqual(zeros.items.length, 42);
    assert.deepStrictEqual(zeros.warnings, []);
    const dictator = zeros.items.find((i) => i.supplier_sku === '#REF9559-30472');
    assert.deepStrictEqual([dictator.qty_ordered, dictator.total_ht], [6, 33]);
    const macaron = zeros.items.find((i) => i.supplier_sku === '#REF17235-56872');
    assert.deepStrictEqual([macaron.qty_ordered, macaron.unit_price_net, macaron.total_ht], [3, 3.9, 11.7]);
  });

  // F2609412942 : désignations sur deux lignes, 3 pages.
  const multi = lca.parse(fixture('lca-F2609412942.txt'));
  test('LCA F2609412942 : désignations sur deux lignes lues, réf. et quantité justes', () => {
    assert.ok(multi.items.length > 10, `${multi.items.length} lignes`);
    const l = multi.items.find(i => i.supplier_sku === '#REF15320-49707');
    assert.ok(l);
    assert.strictEqual(l.qty_ordered, 240);
    assert.strictEqual(l.unit_price_net, 2.89);
    assert.strictEqual(multi.orderNumber, '356948');
  });

  // Confirmation 360161 : la ligne Lemon Tart 6mg est coupée par le saut de page — nom, qté
  // et prix restent sur la page 2 ("Lemon Tart 10ML - Dinner Lady 2 3,24 €"), la référence
  // passe page 3. Le repli reprenait la qté de l'article précédent (Shisha Pro, 5).
  const conf = lca.parse(fixture('lca-confirmation-360161.txt'));
  test('LCA confirmation 360161 : ligne coupée par le saut de page, qté de sa propre ligne', () => {
    const qty = Object.fromEntries(conf.items.map(i => [i.supplier_sku, i.qty_ordered]));
    assert.strictEqual(conf.items.length, 31);
    assert.strictEqual(qty['#REF5075-13037'], 2);
    assert.strictEqual(qty['#REF5075-13038'], 5);
    assert.strictEqual(qty['#REF25309-25304'], 5);
    assert.strictEqual(qty['#REF16353-53439'], 10);
    assert.strictEqual(qty['#REF25309-25294'], 5);
    assert.strictEqual(conf.items.reduce((a, i) => a + i.qty_ordered, 0), 212);
    const lemon = conf.items.find(i => i.supplier_sku === '#REF5075-13037');
    assert.strictEqual(lemon.designation, 'Lemon Tart 10ML - Dinner Lady');
  });

  // Mail de confirmation 362022 : deux articles ont nom + qté + prix en bas de
  // page et « Référence: » en haut de la suivante (JNR, Gatsby). Lu aussi sur le
  // texte BRUT (repli de l'import), où la qté est précédée d'une tabulation.
  const conf362022 = fs.readFileSync(path.join(__dirname, 'fixtures', 'lca-confirmation-362022.txt'), 'utf-8');
  for (const [mode, texte] of [['nettoyé', fixture('lca-confirmation-362022.txt')], ['brut', conf362022]]) {
    test(`LCA confirmation 362022 (${mode}) : 38 articles, mêmes quantités que la page du site`, () => {
      const c = lca.parse(texte);
      const site = lca.parse(fixture('lca-siteweb-cartes-362022.txt'));
      const qty = (items) => Object.fromEntries(items.map(i => [i.supplier_sku, i.qty_ordered]));
      assert.strictEqual(c.orderNumber, '362022');
      assert.strictEqual(c.orderDate, '2026-10-15');
      assert.strictEqual(c.items.length, 38);
      assert.deepStrictEqual(qty(c.items), qty(site.items));
      assert.strictEqual(c.items.find(i => i.supplier_sku === '#REF18196-60361').designation, 'Liquides Nic salts - 10ml - 20mg - JNR');
      assert.strictEqual(c.items.find(i => i.supplier_sku === '#REF4879-12077').designation, 'Absolute 30ML Concentré - Gatsby');
    });
  }

  // Page commande du site LCA imprimée en vue étroite (362022, 28 pages) :
  // une carte par article, noms et références coupés sur plusieurs lignes.
  const cartes = lca.parse(fixture('lca-siteweb-cartes-362022.txt'));
  test('LCA site vue étroite 362022 : 38 articles, quantités justes, date', () => {
    const qty = Object.fromEntries(cartes.items.map(i => [i.supplier_sku, i.qty_ordered]));
    assert.strictEqual(cartes.items.length, 38);
    assert.deepStrictEqual(cartes.warnings, []);
    assert.strictEqual(cartes.orderDate, '2026-10-15');
    assert.strictEqual(cartes.orderNumber, null); // repris du nom du fichier à l'import
    assert.strictEqual(cartes.skipPackQty, true);
    assert.strictEqual(qty['#REF8430-27739'], 4);    // 1er article, avant le 1er pied de page
    assert.strictEqual(qty['#REF16728-54861'], 40);
    assert.strictEqual(qty['#REF15058-48878'], 10);  // dernier article
    assert.strictEqual(cartes.items.reduce((a, i) => a + i.qty_ordered, 0), 512); // = somme des « CommandéN »
  });
  test('LCA site vue étroite 362022 : noms recollés (mot coupé, tiret, séparateur)', () => {
    const name = (sku) => cartes.items.find(i => i.supplier_sku === sku).designation;
    assert.strictEqual(name('#REF18024-59604'), 'Kit GTX One Pro 40W - Vaporesso');
    assert.strictEqual(name('#REF18102-60035'), 'Cartouches Vinci E par 2 - Voopoo');
    assert.strictEqual(name('#REF4248-10552'), 'Liquideo Tentation-Lolibus 10ML');
    assert.strictEqual(name('#REF4219-10408'), 'Liquideo Evolution-Jolie Blonde 10ML');
    assert.strictEqual(name('#REF25919-25922'), 'Cartouches Q series 3ml par 3 - Geekvape');
    assert.strictEqual(name('#REF16649-54508'), 'Cartouches pré-remplies Fliq par 2 - 20mg - AVM by Vampire Vape');
  });
  // Fragment d'une page : le dernier article est coupé avant sa quantité.
  const fragment = lca.parse(fixture('lca-siteweb-cartes-fragment.txt'));
  test('LCA site vue étroite, fragment : article sans quantité signalé, pas perdu en silence', () => {
    assert.deepStrictEqual(fragment.items.map(i => [i.supplier_sku, i.qty_ordered]), [['#REF9810-31184', 1]]);
    assert.strictEqual(fragment.warnings.length, 1);
    assert.ok(fragment.warnings[0].message.includes('#REF18024-59604'));
  });
}

console.log(failures === 0 ? '\nTous les tests passent.' : `\n${failures} test(s) en échec.`);
process.exit(failures === 0 ? 0 : 1);
