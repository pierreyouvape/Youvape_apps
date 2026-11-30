/**
 * Banc de non-régression de l'étiquetage transporteur.
 *
 * Sans dépendance ni base : `node tests/carriers.test.js` (ou `npm test`).
 *
 * Ce banc existe pour une raison précise. Le lot 0 du chantier expédition a
 * sorti La Poste de son contrôleur pour la mettre derrière un contrat commun,
 * à comportement strictement identique — un refactor invisible, donc
 * indémontrable autrement. La fixture `laposte-reference.json` a été produite
 * par la VERSION D'ORIGINE du code : elle fige ce que le packing envoyait
 * réellement à La Poste avant la bascule. Si le payload change, le test casse.
 *
 * Ce qui est couvert :
 *   - le corps de la requête d'étiquette, cas réalistes compris (entités HTML
 *     laissées par WooCommerce dans les adresses) ;
 *   - le nettoyage des champs d'adresse ;
 *   - la fenêtre d'annulation La Poste (7 jours ET même mois civil) ;
 *   - les messages rendus au packing en cas de panne d'API ;
 *   - le respect du contrat par les adaptateurs enregistrés ;
 *   - Colissimo (lot 2) : code produit service × pays, point de retrait Bpost,
 *     CN23 sur des commandes réelles, réponse multipart — avec des échanges
 *     simulés, aucun appel ne sort.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { PDFDocument } = require('pdf-lib');
const laposte = require('../src/services/carriers/laposteAdapter');
const { sanitizeAddressField } = require('../src/services/carriers/addressFields');
const { buildUserMessage } = require('../src/services/carriers/errors');
const { assertAdapter } = require('../src/services/carriers/contract');
const { getAdapter, listCarrierCodes } = require('../src/services/carriers');

const reference = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'laposte-reference.json'), 'utf-8')
);

let failures = 0;
// Les tests asynchrones doivent être ATTENDUS, sinon une promesse rejetée
// s'échappe du try/catch et le test s'affiche « ok » alors qu'il a échoué.
// Un banc qui ment est pire que pas de banc : on collecte les promesses ici et
// on les attend avant de conclure.
const pending = [];
function test(name, fn) {
  const ok = () => console.log(`  ok   ${name}`);
  const ko = (err) => {
    failures++;
    console.error(`  FAIL ${name}\n       ${err.message}`);
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pending.push(out.then(ok, ko));
    } else {
      ok();
    }
  } catch (err) {
    ko(err);
  }
}

// Le contrat tel que la migration add_shipment_labels.sql le sème dans
// carrier_accounts, à partir des clés laposte_* d'app_config.
const ACCOUNT = {
  carrierCode: 'laposte',
  accountCode: 'lettre_suivie',
  credentials: { token_url: 'https://exemple/token', client_id: 'id', client_secret: 'secret' },
  settings: {
    api_url: 'https://apim-gw-vente.extra.laposte.fr/postage/v1',
    contract_number: 'D-1153498-1',
    cust_acc_number: '2109320',
    cust_invoice: '2109320',
    offer_code: '3125',
    product_code: 'K7',
    visual_format: 'rollA',
    country_code: '250',
    fixed_weight_g: 20,
    sender: {
      email: 'contact@youvape.fr', phone: '0499782453', name: 'SAS EMC',
      address: '580 avenue de l aube rouge', zipcode: '34170', town: 'Castelnau le lez'
    }
  }
};

// ── Payload d'étiquette : identique à la version d'origine ───────────────────
console.log('\nLa Poste — corps de la requête d\'étiquette');

for (const c of reference.payloads) {
  test(`payload inchangé : ${c.label}`, () => {
    const actual = laposte.buildLabelPayload({
      orderNumber: c.orderNumber,
      receiver: c.receiver,
      account: ACCOUNT,
      weightGrams: 20
    });
    // Comparaison sur le JSON sérialisé : l'ORDRE des clés compte aussi, c'est
    // ce que l'API reçoit réellement.
    assert.strictEqual(JSON.stringify(actual, null, 2), JSON.stringify(c.payload, null, 2));
  });
}

test('le poids déclaré vient du contrat, pas du code', () => {
  const p = laposte.buildLabelPayload({
    orderNumber: '1', receiver: reference.payloads[0].receiver, account: ACCOUNT, weightGrams: 37
  });
  assert.strictEqual(p.order.offer.products[0].productOptions.weight, 37);
});

test('réglages absents : repli sur les valeurs historiques', () => {
  const bare = { ...ACCOUNT, settings: {
    contract_number: 'D-1153498-1', cust_acc_number: '2109320', cust_invoice: '2109320'
  } };
  const p = laposte.buildLabelPayload({
    orderNumber: '1', receiver: reference.payloads[0].receiver, account: bare, weightGrams: 20
  });
  assert.strictEqual(p.order.offer.offerCode, '3125');
  assert.strictEqual(p.order.offer.products[0].productCode, 'K7');
  assert.strictEqual(p.order.offer.masterOutputOptions.visualFormatCode, 'rollA');
  assert.strictEqual(p.order.offer.products[0].sender.address.name1, 'SAS EMC');
  assert.strictEqual(p.order.offer.products[0].receiver.address.countryCode, '250');
});

// ── Nettoyage des champs d'adresse ───────────────────────────────────────────
console.log('\nNettoyage des champs d\'adresse');

test(`${reference.sanitize.length} cas de référence inchangés`, () => {
  for (const c of reference.sanitize) {
    assert.strictEqual(sanitizeAddressField(c.in), c.out,
      `entrée ${JSON.stringify(c.in)} : attendu ${JSON.stringify(c.out)}, obtenu ${JSON.stringify(sanitizeAddressField(c.in))}`);
  }
});

test('null et undefined traversent sans conversion', () => {
  assert.strictEqual(sanitizeAddressField(null), null);
  assert.strictEqual(sanitizeAddressField(undefined), undefined);
});

test('les entités nommées en majuscules sont décodées (commande 1257705)', () => {
  // Inconnue, « &RSQUO; » devenait « L et RSQUO ISLE-SUR-LA-SORGUE » chez
  // Colissimo : 3 € HT de « qualité d'annonce » (problème CP / commune).
  assert.strictEqual(sanitizeAddressField('L&RSQUO;ISLE-SUR-LA-SORGUE'), "L'ISLE-SUR-LA-SORGUE");
  assert.strictEqual(sanitizeAddressField('L&rsquo;Isle-sur-la-Sorgue'), "L'Isle-sur-la-Sorgue");
  assert.strictEqual(sanitizeAddressField('Durand &AMP; Fils'), 'Durand & Fils');
  assert.strictEqual(sanitizeAddressField('&Eacute;TAMPES'), 'ÉTAMPES');
  assert.strictEqual(sanitizeAddressField('&EACUTE;TAMPES'), 'ÉTAMPES');
  assert.strictEqual(sanitizeAddressField('&inconnue;'), '&inconnue;');
});

// ── Contrôle code postal / commune (base La Poste) ───────────────────────────
console.log('\nCode postal / commune');

const { checkPostcodeCity } = require('../src/services/carriers/postcodeCheck');
const cpVille = (postcode, city, country = 'FR') => checkPostcodeCity({ postcode, city, country });

test('la commune est reconnue malgré ponctuation, accents et casse', () => {
  for (const v of ['L&rsquo;Isle-sur-la-Sorgue', 'L&RSQUO;ISLE-SUR-LA-SORGUE', "l'isle sur la sorgue", 'Lisle sur la Sorgue']) {
    const r = cpVille('84800', v);
    assert.strictEqual(r.status, 'ok', v);
    assert.strictEqual(r.city, v, 'une ville juste n\'est pas réécrite');
  }
  assert.strictEqual(cpVille('06220', 'Golfe-Juan').status, 'corrige', 'lieu-dit : libellé d\'acheminement');
  assert.strictEqual(cpVille('06220', 'Golfe-Juan').city, 'VALLAURIS');
  assert.strictEqual(cpVille('83120', 'Ste Maxime').status, 'ok');
});

test('fautes de frappe et ajouts autour de la commune : libellé officiel (adresses réelles)', () => {
  const cas = [
    ['30150', 'Roqemaure', 'ROQUEMAURE'],
    ['93110', 'Rosny sous boid ', 'ROSNY SOUS BOIS'],
    ['56000', 'VANNES (56000)', 'VANNES'],
    ['30127', '30127 - BELLEGARDE', 'BELLEGARDE'],
    ['42620', 'FR &#8211; ST MARTIN D ESTREAUX', 'ST MARTIN D ESTREAUX'],
    ['31100', 'Toulouse &#8211; Haute-Garonne (31)', 'TOULOUSE'],
    ['75018', 'Paris 18e Arrondissement', 'PARIS'],
    ['62520', 'Le TOUQUET', 'LE TOUQUET PARIS PLAGE'],
    ['17290', 'Aigrefeuille', 'AIGREFEUILLE D AUNIS'],
    ['13800', '18 Ronde des Gargouilles, Istres, France', 'ISTRES'],
    ['56170', 'Houat', 'ILE D HOUAT']
  ];
  for (const [cp, saisie, attendu] of cas) {
    const r = cpVille(cp, saisie);
    assert.deepStrictEqual([r.status, r.city], ['corrige', attendu], `${cp} ${saisie}`);
  }
});

test('ville d\'un autre code postal : signalée, jamais remplacée', () => {
  // Caudebec-lès-Elbeuf est au 76320 : la remplacer par ELBEUF (76500) aurait
  // envoyé le colis ailleurs.
  const r = cpVille('76500', 'caudebec les elbeuf');
  assert.strictEqual(r.status, 'a_choisir');
  assert.deepStrictEqual(r.otherPostcodes, ['76320']);
  assert.deepStrictEqual(cpVille('34000', 'Castelnau le lez').otherPostcodes, ['34170']);
  assert.strictEqual(cpVille('83000', 'Paris').status, 'a_choisir');
  assert.ok(cpVille('84800', 'Avignon').suggestions.includes('L ISLE SUR LA SORGUE'));
});

test('code postal inconnu, pays étranger, champs vides', () => {
  assert.strictEqual(cpVille('94275', 'Le Kremlin-Bicêtre').status, 'cp_inconnu');
  assert.strictEqual(cpVille('1000', 'Bruxelles', 'BE'), null);
  assert.strictEqual(cpVille('', 'Paris'), null);
  assert.strictEqual(cpVille('84800', '').status, 'a_choisir');
});

test('adresse validée telle quelle : valable pour ce code postal et cette ville seulement', () => {
  const { isConfirmed } = require('../src/services/carriers/postcodeCheck');
  const validee = { postcode: '94275', city: 'Le Kremlin-Bicêtre', by: 1, at: '2026-11-04T11:20:00Z' };
  assert.strictEqual(isConfirmed(validee, { postcode: '94275', city: 'Le Kremlin-Bicêtre' }), true);
  assert.strictEqual(isConfirmed(validee, { postcode: '94 275', city: 'LE KREMLIN BICETRE' }), true, 'même adresse, autre écriture');
  assert.strictEqual(isConfirmed(validee, { postcode: '94270', city: 'Le Kremlin-Bicêtre' }), false, 'code postal changé');
  assert.strictEqual(isConfirmed(validee, { postcode: '94275', city: 'Villejuif' }), false, 'ville changée');
  assert.strictEqual(isConfirmed(null, { postcode: '94275', city: 'Le Kremlin-Bicêtre' }), false);
});

// ── Fenêtre d'annulation ─────────────────────────────────────────────────────
console.log('\nFenêtre d\'annulation La Poste');

const at = (iso) => ({ created_at: iso });

test('étiquette du jour : annulable', () => {
  const r = laposte.cancelWindow(at('2026-09-10T09:00:00'), new Date('2026-09-10T18:00:00'));
  assert.strictEqual(r.cancellable, true);
});

test('6 jours, même mois : annulable', () => {
  const r = laposte.cancelWindow(at('2026-09-04T09:00:00'), new Date('2026-09-10T09:00:00'));
  assert.strictEqual(r.cancellable, true);
});

test('8 jours : hors délai', () => {
  const r = laposte.cancelWindow(at('2026-09-01T09:00:00'), new Date('2026-09-10T09:00:00'));
  assert.strictEqual(r.cancellable, false);
  assert.ok(r.reason.includes('7 jours'));
});

test('3 jours mais mois civil différent : refusé (contrainte de facturation)', () => {
  const r = laposte.cancelWindow(at('2026-08-30T09:00:00'), new Date('2026-09-02T09:00:00'));
  assert.strictEqual(r.cancellable, false);
});

test('même mois, année différente : refusé', () => {
  const r = laposte.cancelWindow(at('2025-09-08T09:00:00'), new Date('2026-09-10T09:00:00'));
  assert.strictEqual(r.cancellable, false);
});

// ── Messages rendus au packing ───────────────────────────────────────────────
console.log('\nMessages d\'erreur pour le packing');

const msg = (error) => buildUserMessage(error, 'La Poste');

test('timeout', () => {
  assert.strictEqual(msg(new Error('Timeout La Poste API')),
    'La Poste ne répond pas (délai dépassé). Réessayez dans quelques instants.');
});

test('503', () => {
  assert.ok(msg(Object.assign(new Error('x'), { statusCode: 503 })).includes('temporairement indisponible (erreur 503)'));
});

test('réponse non-JSON', () => {
  assert.ok(msg(Object.assign(new Error('x'), { statusCode: 500, nonJson: true })).includes('réponse inattendue'));
});

test('401 : jeton expiré', () => {
  assert.strictEqual(msg(Object.assign(new Error('x'), { statusCode: 401 })),
    'Authentification La Poste expirée. Réessayez — le jeton va être renouvelé automatiquement.');
});

test('erreur sans cas connu : pas de message inventé', () => {
  assert.strictEqual(msg(Object.assign(new Error('x'), { statusCode: 400 })), null);
});

// ── Nom du fichier téléchargé (détection AutoPrint) ──────────────────────────
console.log('\nNom de fichier des étiquettes');

test('la lettre suivie garde EXACTEMENT son nom historique', () => {
  // AutoPrint est réglé sur « LS-… » depuis la mise en service : le tiret et
  // les deux majuscules ne sont pas un choix de style. Les changer ferait
  // cesser l'impression automatique des lettres suivies.
  assert.strictEqual(laposte.labelFileName('1259134'), 'LS-1259134.pdf');
});

test('Mondial Relay suit sa propre convention', () => {
  assert.strictEqual(getAdapter('mondial_relay').labelFileName('1259134'), 'mondialrelay_1259134.pdf');
});

test('chaque transporteur a un nom distinct : c\'est ce qui permet le routage', () => {
  const noms = listCarrierCodes().map(c => getAdapter(c).labelFileName('1259134'));
  assert.strictEqual(new Set(noms).size, noms.length, `noms en double : ${noms.join(', ')}`);
  for (const n of noms) assert.ok(n.endsWith('.pdf'), n);
});

test('un adaptateur sans nom de fichier casse au chargement', () => {
  assert.throws(
    () => assertAdapter({ code: 'x', accountCode: 'a', methodCode: 'm', label: 'X', logTag: 'X',
                          bmsShipmentTitle: 't', resolveWeight() {}, createLabel() {},
                          cancelLabel() {}, cancelWindow() {} }),
    /labelFileName/
  );
});

// ── Contrat ──────────────────────────────────────────────────────────────────
console.log('\nContrat transporteur');

test('tous les adaptateurs enregistrés respectent le contrat', () => {
  for (const code of listCarrierCodes()) {
    assertAdapter(getAdapter(code));
  }
});

test('un transporteur inconnu est refusé, pas ignoré', () => {
  assert.throws(() => getAdapter('dhl'), /non pris en charge/);
});

test('une méthode manquante casse au chargement', () => {
  assert.throws(
    () => assertAdapter({ code: 'x', accountCode: 'a', methodCode: 'm', label: 'X', logTag: 'X',
                          bmsShipmentTitle: 't', resolveWeight() {}, createLabel() {}, cancelLabel() {} }),
    /cancelWindow/
  );
});

test('une propriété manquante casse au chargement', () => {
  assert.throws(
    () => assertAdapter({ code: 'x', accountCode: 'a', methodCode: 'm', label: 'X',
                          bmsShipmentTitle: 't', resolveWeight() {}, createLabel() {},
                          cancelLabel() {}, cancelWindow() {} }),
    /logTag/
  );
});

test('le tag de log La Poste reste celui des logs de production', () => {
  assert.strictEqual(laposte.logTag, 'LaPoste');
});

test('le libellé BMS de La Poste est celui attendu par BMS', () => {
  assert.strictEqual(laposte.bmsShipmentTitle, 'La poste - Courrier suivi (port payé)');
});

// ── Mondial Relay ────────────────────────────────────────────────────────────
console.log('\nMondial Relay — corps de la requête');

const mr = require('../src/services/carriers/mondialRelayAdapter');

const MR_ACCOUNT = {
  carrierCode: 'mondial_relay', accountCode: 'sandbox',
  credentials: { login: 'X@business-api.mondialrelay.com', password: 'secret', customer_id: 'TTMRSDBX' },
  settings: {
    api_url: 'https://exemple/api/shipment', output_format: '10x15', output_type: 'PdfUrl',
    culture: 'fr-FR', version_api: '1.0', collection_mode: 'CCC',
    sender: { firstname: 'Youvape', lastname: 'SAS EMC', house_no: '580',
              streetname: 'avenue de l aube rouge', postcode: '34170',
              city: 'Castelnau le lez', country_code: 'FR', email: 'c@y.fr', phone: '0499782453' }
  }
};
const MR_RECEIVER = {
  first_name: 'Marie', last_name: 'Testeuse', address: '12 rue de la Republique',
  postcode: '69003', city: 'Lyon 3e', country: 'FR', phone: '0600000000', email: 't@e.com'
};
const mrXml = (over = {}) => mr.buildLabelPayload({
  orderNumber: over.orderNumber ?? '1258938',
  receiver: { ...MR_RECEIVER, ...(over.receiver || {}) },
  account: MR_ACCOUNT, weightGrams: over.weightGrams ?? 480,
  options: over.options ?? { deliveryMode: '24R', relayPoint: { id: '022112', country: 'FR' } }
});

test('le point relais est préfixé du pays du POINT, pas « FR » en dur', () => {
  const be = mrXml({ options: { deliveryMode: '24R', relayPoint: { id: '041212', country: 'BE' } } });
  assert.ok(be.includes('Location="BE-041212"'), 'préfixe pays perdu');
  const lu = mrXml({ options: { deliveryMode: '24R', relayPoint: { id: '000123', country: 'lu' } } });
  assert.ok(lu.includes('Location="LU-000123"'), 'pays non mis en majuscules');
});

test('les consignes passent en 24R comme les points relais', () => {
  assert.ok(mrXml({ options: { deliveryMode: '24R', relayPoint: { id: '016834', country: 'FR' } } })
    .includes('Mode="24R"'));
});

test('le poids part en grammes', () => {
  assert.ok(mrXml({ weightGrams: 323 }).includes('<Weight Value="323" Unit="gr"/>'));
});

test('le numéro de voie est séparé du nom de rue', () => {
  const x = mrXml();
  assert.ok(x.includes('<HouseNo>12</HouseNo>'), x.match(/<HouseNo>[^<]*/)?.[0]);
  assert.ok(x.includes('<Streetname>rue de la Republique</Streetname>'));
});

test('une adresse sans numéro reste entière dans Streetname', () => {
  const x = mrXml({ receiver: { address: 'Lieu-dit Les Chenes' } });
  assert.ok(x.includes('<HouseNo></HouseNo>'), 'numéro inventé');
  assert.ok(x.includes('<Streetname>Lieu-dit Les Chenes</Streetname>'));
});

test('la ville perd ses chiffres, que l\'API refuse', () => {
  assert.ok(mrXml({ receiver: { city: 'Lyon 3e' } }).includes('<City>Lyon e</City>'));
});

test('Title+Firstname+Lastname est ramené à 32 caractères', () => {
  const x = mrXml({ receiver: { first_name: 'Jean-Baptiste-Emmanuel', last_name: 'De La Tour Du Pin Verclause' } });
  const [, t] = x.match(/<Title>([^<]*)<\/Title>/);
  const [, f] = x.match(/<Firstname>([^<]*)<\/Firstname>/);
  const [, l] = x.match(/<Lastname>([^<]*)<\/Lastname>/);
  assert.ok((t + f + l).length <= 32, `${(t + f + l).length} caractères au lieu de 32 max`);
  assert.ok(f.length > 0, 'le prénom a été entièrement rogné');
});

test('Streetname+HouseNo est ramené à 40 caractères', () => {
  const x = mrXml({ receiver: { address: '1234 avenue du General Charles De Gaulle Prolongee' } });
  const [, st] = x.match(/<Streetname>([^<]*)<\/Streetname>/);
  const [, ho] = x.match(/<HouseNo>([^<]*)<\/HouseNo>/);
  assert.ok((st + ho).length <= 40, `${(st + ho).length} caractères au lieu de 40 max`);
});

test('le numéro de commande est mis en majuscules et filtré', () => {
  assert.ok(mrXml({ orderNumber: 'test-abc/123' }).includes('<OrderNo>TEST-ABC123</OrderNo>'));
});

test('aucune balise ne peut être injectée par une adresse', () => {
  // Double protection : le jeu de caractères retire déjà « < » et « > » des
  // champs d'adresse, l'échappement XML couvre les champs qui n'y sont pas
  // soumis (courriel, téléphone).
  const x = mrXml({ receiver: { last_name: 'Durand', address: '3 rue <test>' } });
  assert.ok(!/<Streetname>[^<]*<test>/.test(x), 'balise injectée dans l\'adresse');
});

test('les champs non filtrés restent échappés en XML', () => {
  // Le courriel n'est pas restreint à un jeu de caractères : c'est l'échappement
  // qui empêche qu'un « & » y casse le document.
  const x = mrXml({ receiver: { email: 'a&b<c>@exemple.fr' } });
  assert.ok(x.includes('a&amp;b&lt;c&gt;@exemple.fr'), 'courriel non échappé');
  assert.ok(!x.includes('<c>@'), 'balise injectée par le courriel');
});

test('le mot de passe est caviardé avant journalisation', () => {
  const r = mr.redact({ contextField: { passwordField: 'secret', loginField: 'moi' }, autre: 1 });
  assert.strictEqual(r.contextField.passwordField, '***');
  assert.strictEqual(r.contextField.loginField, '***');
  assert.strictEqual(r.autre, 1);
});

test('Mondial Relay se déclare non annulable, avec la raison', () => {
  const w = mr.cancelWindow();
  assert.strictEqual(w.cancellable, false);
  assert.ok(/annuler/i.test(w.reason));
});

// ── Point relais manquant ou mal formé ───────────────────────────────────────
console.log('\nContrôle du point relais');

const relais = (rp) => () => mr.assertRelayPoint(rp, '1259200');
const messageDe = (rp) => {
  try { mr.assertRelayPoint(rp, '1259200'); return null; }
  catch (e) { return e.userMessage; }
};

test('aucun point relais : refus expliqué, avec la marche à suivre', () => {
  for (const vide of [null, undefined, {}, { id: '' }, { id: '   ' }]) {
    assert.throws(relais(vide), /aucun point relais/i, JSON.stringify(vide));
  }
  const m = messageDe(null);
  assert.ok(/WooCommerce/.test(m), 'le message ne dit pas quoi faire');
  assert.ok(/1259200/.test(m), 'le message ne dit pas quelle commande');
});

test('un code d\'un autre transporteur est attrapé', () => {
  // Chronopost fait 5 caractères alphanumériques : « 5761X » sur une commande
  // Mondial Relay est un point de retrait qui n'est pas le bon.
  const m = messageDe({ id: '5761X', country: 'FR' });
  assert.ok(/6 chiffres/.test(m), m);
  assert.ok(/5761X/.test(m), 'le message ne montre pas le code fautif');
  assert.ok(/autre transporteur/.test(m), m);
});

test('les formats voisins sont refusés, pas devinés', () => {
  for (const id of ['12345', '1234567', '04198a', '41983', 'ABCDEF', '04 1983', '-041983']) {
    assert.throws(relais({ id, country: 'FR' }), /format attendu/, `« ${id} » aurait dû être refusé`);
  }
});

test('un identifiant valide passe, zéros de tête compris', () => {
  for (const id of ['041983', '000123', '022112']) {
    assert.doesNotThrow(relais({ id, country: 'FR' }), `« ${id} » aurait dû passer`);
  }
});

test('un identifiant numérique est traité comme les autres', () => {
  // Le type ne change rien : seul le format compte. 6 chiffres passent, le
  // reste est refusé sans tentative de complétion — on ne sait pas ce qu'est
  // une valeur hors format, et chaque correction supposée enverrait le colis
  // quelque part sans qu'on puisse dire où.
  assert.doesNotThrow(relais({ id: 410983, country: 'BE' }), 'un nombre à 6 chiffres devrait passer');
  assert.throws(relais({ id: 41983, country: 'BE' }), /format attendu/);
});

test('pays absent ou invalide : refus expliqué', () => {
  for (const country of [null, '', 'FRA', 'F', '12']) {
    assert.throws(relais({ id: '041983', country }), /pays du point relais/i, `pays « ${country} »`);
  }
  const m = messageDe({ id: '041983', country: 'FRA' });
  assert.ok(/FR, BE, LU/.test(m), m);
});

test('les trois pays de nos points relais sont acceptés', () => {
  for (const country of ['FR', 'BE', 'LU', 'be']) {
    assert.doesNotThrow(relais({ id: '041983', country }), `pays ${country}`);
  }
});

test('le refus arrive AVANT tout appel réseau', async () => {
  // createLabel doit échouer sur la validation, sans toucher à l'API.
  await assert.rejects(
    mr.createLabel({ orderNumber: '1259200', receiver: {}, weightGrams: 400,
      account: { credentials: { login: 'l', password: 'p', customer_id: 'c' },
                 settings: { api_url: 'http://127.0.0.1:1/inatteignable' } },
      options: { deliveryMode: '24R', relayPoint: { id: 'XXX' } } }),
    /format attendu/
  );
});

// ── Caractères refusés par les transporteurs ─────────────────────────────────
console.log('\nCaractères spéciaux et invisibles');

const { restrictToCharset } = require('../src/services/carriers/addressFields');
const JEU_NOM = /[A-Za-zÀ-ÖØ-öø-ÿ_'.,\s-]/;

const destinataire = (over = {}) => {
  const x = mrXml({ receiver: over, options: { deliveryMode: '24R',
    relayPoint: { id: '010041', country: over.country || 'FR' } } });
  const bloc = x.match(/<Recipient>[\s\S]*<\/Recipient>/)[0];
  const lire = (t) => bloc.match(new RegExp(`<${t}>([^<]*)<`))[1];
  return { firstname: lire('Firstname'), lastname: lire('Lastname'),
           street: lire('Streetname'), houseNo: lire('HouseNo'), city: lire('City') };
};

test('le caractère invisible U+202A de la commande 1259134 est retiré', () => {
  // Venu d'un clavier arabe, invisible à l'écran, il faisait échouer la clé de
  // sécurité Mondial Relay côté BMS.
  const d = destinataire({ first_name: '\u202aHassan', last_name: 'Alkhadour',
    address: 'BERLARIJ 54', city: 'LIER', postcode: '2500', country: 'BE' });
  assert.strictEqual(d.firstname, 'Hassan');
});

test('les autres invisibles passent aussi à la trappe', () => {
  for (const c of ['\u200b', '\u200e', '\u202e', '\ufeff', '\u00ad', '\u2066']) {
    assert.strictEqual(restrictToCharset(`Du${c}rand`, JEU_NOM), 'Durand',
      `caractère U+${c.codePointAt(0).toString(16)} non retiré`);
  }
});

test('les latines étendues sont ramenées à leur base, pas supprimées', () => {
  // « Gőz » doit devenir « Goz », pas « Gz » : le nom reste lisible et livrable.
  assert.strictEqual(restrictToCharset('Gőz Ğül', JEU_NOM), 'Goz Gül');
  assert.strictEqual(restrictToCharset('Sœur Łucja', JEU_NOM), 'Soeur Lucja');
  // « ř » est refusé donc ramené à « r » ; « á » est admis donc conservé tel quel.
  assert.strictEqual(restrictToCharset('Ivan Dvořák', JEU_NOM), 'Ivan Dvorák');
  assert.strictEqual(restrictToCharset('Mustafa Yıldız', JEU_NOM), 'Mustafa Yildiz');
});

test('ce que Mondial Relay accepte déjà n\'est pas transformé', () => {
  // Le jeu admis va jusqu'à « ÿ » : ß, ü, ø et les accents français en font
  // partie. Les translittérer abîmerait le nom du client sans raison.
  assert.strictEqual(restrictToCharset('Straße', JEU_NOM), 'Straße');
  assert.strictEqual(restrictToCharset('Jørgen Müller', JEU_NOM), 'Jørgen Müller');
});

test('les accents français, eux, sont conservés', () => {
  assert.strictEqual(restrictToCharset("José-Marie D'Argent", JEU_NOM), "José-Marie D'Argent");
});

test('« & » devient « et » au lieu de disparaître', () => {
  assert.strictEqual(restrictToCharset('Durand & Fils', JEU_NOM), 'Durand et Fils');
});

test('la ponctuation refusée devient une espace, sans coller les mots', () => {
  assert.strictEqual(restrictToCharset('Dupont(Fils)', JEU_NOM), 'Dupont Fils');
});

test('un champ obligatoire vidé par le nettoyage fait échouer, avec le champ nommé', () => {
  // Un nom entièrement cyrillique ne laisse rien : mieux vaut refuser que
  // d'imprimer une étiquette sans destinataire.
  assert.throws(
    () => destinataire({ first_name: 'Ivan', last_name: 'Петров',
      address: '12 rue des Lilas', city: 'Lyon', postcode: '69003' }),
    /« nom »/
  );
});

console.log('\nNuméro de voie selon le pays');

test('France : le numéro précède la rue', () => {
  const d = destinataire({ first_name: 'Jean', last_name: 'Test',
    address: '12 rue des Lilas', city: 'Lyon', postcode: '69003', country: 'FR' });
  assert.strictEqual(d.houseNo, '12');
  assert.strictEqual(d.street, 'rue des Lilas');
});

test('Belgique et Luxembourg : le numéro suit la rue', () => {
  for (const [pays, adr, rue, no] of [
    ['BE', 'BERLARIJ 54', 'BERLARIJ', '54'],
    ['LU', 'Rue de Hollerich 22', 'Rue de Hollerich', '22'],
    ['BE', 'Chaussee de Wavre 1234 B', 'Chaussee de Wavre', '1234B']
  ]) {
    const d = destinataire({ first_name: 'Jean', last_name: 'Test',
      address: adr, city: 'Ville', postcode: '2500', country: pays });
    assert.strictEqual(d.street, rue, `${pays} ${adr}`);
    assert.strictEqual(d.houseNo, no, `${pays} ${adr}`);
  }
});

test('« Rue du 8 Mai 1945 » ne se fait pas prendre l\'année pour un numéro', () => {
  const d = destinataire({ first_name: 'Jean', last_name: 'Test',
    address: 'Rue du 8 Mai 1945', city: 'Nimes', postcode: '30000', country: 'FR' });
  assert.strictEqual(d.houseNo, '');
  assert.strictEqual(d.street, 'Rue du 8 Mai 1945');
});

test('« 3 bis » reste un numéro complet', () => {
  const d = destinataire({ first_name: 'Jean', last_name: 'Test',
    address: '3 bis avenue Foch', city: 'Paris', postcode: '75116', country: 'FR' });
  assert.strictEqual(d.houseNo, '3BIS');
});

// ── Retrait magasin ──────────────────────────────────────────────────────────
console.log('\nRetrait magasin (adaptateur interne)');

const interne = require('../src/services/carriers/interneAdapter');

test('ne réclame aucun contrat : il n\'appelle aucune API', () => {
  assert.strictEqual(interne.requiresAccount, false);
});

test('confirme quand même l\'expédition à BMS : le colis sort du stock', () => {
  assert.notStrictEqual(interne.confirmsShipmentInBms, false);
  assert.strictEqual(interne.bmsShipmentTitle, 'Retrait magasin');
});

test('l\'étiquette met le NOM en avant, pas le numéro de commande', async () => {
  // On cherche le colis au nom du client qui se présente au comptoir ; le
  // numéro ne sert qu'à départager deux commandes du même client.
  const { pdfBase64, trackingNumber } = await interne.createLabel({
    orderNumber: '1259103',
    receiver: { first_name: 'Jean-Baptiste', last_name: 'Dupont-Lachapelle' }
  });
  assert.strictEqual(trackingNumber, null, 'un numéro de suivi a été inventé');
  const pdf = await PDFDocument.load(Buffer.from(pdfBase64, 'base64'));
  const [page] = pdf.getPages();
  // 10 × 15 cm en points PDF.
  assert.ok(Math.abs(page.getWidth() - 283.46) < 1, `largeur ${page.getWidth()}`);
  assert.ok(Math.abs(page.getHeight() - 425.2) < 1, `hauteur ${page.getHeight()}`);
});

test('un nom très long rétrécit au lieu de déborder', async () => {
  const { pdfBase64 } = await interne.createLabel({
    orderNumber: '1',
    receiver: { first_name: 'Marie-Christine', last_name: 'Vandenbroucke-Vermeulen' }
  });
  assert.ok(pdfBase64.length > 100);
});

test('ne déclare aucun poids : rien n\'est transporté', async () => {
  assert.strictEqual(await interne.resolveWeight({}), 0);
});

// ── Colissimo ────────────────────────────────────────────────────────────────
console.log('\nColissimo — code produit selon le service et la destination');

const coli = require('../src/services/carriers/colissimoAdapter');
const { customsArticles } = require('../src/services/orderCustomsService');
const { customsDocumentFileName } = require('../src/services/carriers/contract');

const COLI_ACCOUNT = {
  carrierCode: 'colissimo', accountCode: 'production',
  credentials: { contract_number: '906524', password: 'secret' },
  settings: {
    api_url: 'https://ws.colissimo.fr/sls-ws/SlsServiceWSRest/3.1',
    commercial_name: 'EMC',
    sender: { company_name: 'SAS EMC', line2: "580 avenue de l'aube rouge", zip_code: '34170',
              city: 'Castelnau le Lez', country_code: 'FR', email: 'contact@youvape.fr', phone: '04 99 78 24 53' },
    customs: { hs_code: '85437070', origin_country: 'FR', category: '3' }
  }
};
// shipping_phone vide, billing_phone renseigné : c'est la situation de 100 % des
// commandes Bpost.
const COLI_RECEIVER = {
  first_name: 'Marie', last_name: 'Testeuse', address: '12 rue de la République',
  postcode: '69003', city: 'Lyon', country: 'FR', phone: '', billing_phone: '0600000000', email: 't@e.com'
};
const NOW = new Date('2026-09-10T10:00:00Z');
// Point réel, relevé en base (commande « Bpost Relais »).
const BPOST = { id: '315300', city: 'BELOEIL', name: 'BBOX 24/7 PROXY BELOEIL', type: 'PCS',
  address: 'RUE DES VIVIERS AU BOIS 206', country: 'BE', network: 'colissimo', postcode: '7970' };

const coliPayload = (over = {}) => coli.buildLabelPayload({
  orderNumber: over.orderNumber ?? '1259808',
  receiver: { ...COLI_RECEIVER, ...(over.receiver || {}) },
  account: over.account ?? COLI_ACCOUNT,
  weightGrams: over.weightGrams ?? 480,
  options: over.options ?? { deliveryMode: 'domicile', shippingMethod: 'Colissimo Domicile' },
  customs: over.customs ?? null,
  now: over.now ?? NOW
});
const dest = (service, country, relayPoint) => coli.resolveDestination({
  receiver: { country }, options: { deliveryMode: service, relayPoint }, orderNumber: '1'
});
const refusDe = (fn) => {
  try { fn(); return null; } catch (e) { return e.userMessage || e.message; }
};

test('« Colissimo Domicile » vers la France : DOM, sans CN23', () => {
  assert.deepStrictEqual(dest('domicile', 'FR'),
    { service: 'domicile', pays: 'FR', productCode: 'DOM', cn23: false, repli: false });
});

test('la MÊME dénomination vers l\'outre-mer : COM, et CN23 obligatoire', () => {
  for (const pays of ['GF', 'GP', 'MQ', 'RE', 'PF', 'BL', 'MF']) {
    assert.strictEqual(dest('domicile', pays).productCode, 'COM', pays);
    assert.strictEqual(dest('domicile', pays).cn23, true, pays);
  }
});

test('Monaco reste en DOM, sans CN23', () => {
  assert.strictEqual(dest('domicile', 'MC').productCode, 'DOM');
  assert.strictEqual(dest('domicile', 'MC').cn23, false);
});

test('avec signature : DOS en métropole et en Europe, CDS outre-mer', () => {
  assert.strictEqual(dest('signature', 'FR').productCode, 'DOS');
  assert.strictEqual(dest('signature', 'DK').productCode, 'DOS');
  assert.strictEqual(dest('signature', 'MQ').productCode, 'CDS');
});

test('toutes les destinations des 90 derniers jours sont couvertes', () => {
  // Relevé le 08/09/2026, par service.
  const vues = {
    domicile: 'FR GF GP MQ RE PF MC BE',
    signature: 'FR AT CZ DK ES GB HR HU IE LT LV NL PL PT BE LU',
    relais: 'BE'
  };
  for (const [service, pays] of Object.entries(vues)) {
    for (const p of pays.split(' ')) {
      assert.doesNotThrow(() => dest(service, p, service === 'relais' ? { country: p } : undefined), `${service} vers ${p}`);
    }
  }
});

test('la CN23 est exigée exactement pour l\'outre-mer et le Royaume-Uni', () => {
  const nos = 'FR MC BE LU AT CZ DK ES GB HR HU IE LT LV NL PL PT GF GP MQ RE PF'.split(' ');
  assert.deepStrictEqual(nos.filter(p => coli.DESTINATIONS[p].cn23).sort(), ['GB', 'GF', 'GP', 'MQ', 'PF', 'RE']);
});

test('Luxembourg : « sans signature » n\'existe pas, le repli passe en signature', () => {
  // « Bpost, Colissimo International » couvre BE et LU avec un seul réglage.
  const lu = dest('domicile', 'LU');
  assert.strictEqual(lu.productCode, 'DOS');
  assert.strictEqual(lu.service, 'signature', 'le libellé BMS doit dire la vérité');
  assert.strictEqual(lu.repli, true);
  // La Belgique, elle, garde le produit sans signature.
  const be = dest('domicile', 'BE');
  assert.strictEqual(be.productCode, 'DOM');
  assert.strictEqual(be.repli, false);
});

test('le repli ne va jamais dans l\'autre sens, et jamais pour un point de retrait', () => {
  // Une signature demandée n'est pas retirée…
  assert.strictEqual(dest('signature', 'FR').productCode, 'DOS');
  // … et un point de retrait choisi par le client ne devient pas du domicile.
  assert.throws(() => dest('relais', 'GB', { country: 'GB' }), /ne propose pas/);
});

test('un pays sans aucun service reste refusé', () => {
  // L'outre-mer n'a pas de point de retrait : rien vers quoi se replier.
  assert.throws(() => dest('relais', 'RE', { country: 'RE' }), /ne propose pas/);
});

test('un pays hors matrice est refusé, pas deviné', () => {
  for (const pays of ['US', 'XX', '']) {
    assert.throws(() => dest('domicile', pays), /pas pris en charge/, `« ${pays} »`);
  }
});

test('un mode inconnu est refusé, avec la liste des modes', () => {
  assert.ok(/domicile, signature, relais/.test(refusDe(() => dest('24R', 'FR'))));
});

test('en point de retrait, c\'est le pays du POINT qui compte', () => {
  assert.strictEqual(coli.resolveDestination({ receiver: { country: 'FR' },
    options: { deliveryMode: 'relais', relayPoint: { country: 'BE' } }, orderNumber: '1' }).pays, 'BE');
});

console.log('\nColissimo — corps de la requête');

test('le poids part en kilogrammes à deux décimales, 10 g minimum', () => {
  assert.strictEqual(coliPayload({ weightGrams: 480 }).letter.parcel.weight, '0.48');
  assert.strictEqual(coliPayload({ weightGrams: 1234 }).letter.parcel.weight, '1.23');
  assert.strictEqual(coliPayload({ weightGrams: 3 }).letter.parcel.weight, '0.01');
});

test('la date de dépôt est celle de Paris, pas celle du serveur en UTC', () => {
  // 22 h 30 UTC le 09/09 = 0 h 30 à Paris le 10/09 ; une date passée est refusée.
  assert.strictEqual(coli.dateDepot(new Date('2026-09-09T22:30:00Z')), '2026-09-10');
  assert.strictEqual(coli.dateDepot(new Date('2026-01-15T23:30:00Z')), '2026-01-16');
});

test('domicile France : contrat, code produit, référence, aucun point de retrait', () => {
  const p = coliPayload();
  assert.strictEqual(p.contractNumber, '906524');
  assert.strictEqual(p.letter.service.productCode, 'DOM');
  assert.strictEqual(p.letter.service.orderNumber, '1259808');
  assert.strictEqual(p.letter.sender.senderParcelRef, '1259808');
  assert.strictEqual(p.outputFormat.outputPrintingType, 'PDF_10x15_300dpi');
  assert.strictEqual(p.letter.parcel.pickupLocationId, undefined, 'point hors HD : Colissimo refuse');
  assert.strictEqual(p.letter.customsDeclarations, undefined);
  assert.strictEqual(p.letter.service.reseauPostal, undefined);
});

test('le téléphone vient de billing_phone quand shipping_phone est vide', () => {
  assert.strictEqual(coliPayload().letter.addressee.address.phoneNumber, '0600000000');
});

test('Bpost relais : HD, le point, son adresse, le mobile belge au format international', () => {
  const p = coliPayload({
    orderNumber: '1259784',
    receiver: { first_name: 'Hassan', last_name: 'Alkhadour', address: 'Rue du Client 1', postcode: '7970',
      city: 'Beloeil', country: 'BE', billing_phone: '0470 12 34 56' },
    options: { deliveryMode: 'relais', relayPoint: BPOST, shippingMethod: 'Bpost Relais' }
  });
  const a = p.letter.addressee.address;
  assert.strictEqual(p.letter.service.productCode, 'HD');
  assert.strictEqual(p.letter.parcel.pickupLocationId, '315300');
  assert.strictEqual(p.letter.service.commercialName, 'EMC');
  assert.strictEqual(a.companyName, 'BBOX 24/7 PROXY BELOEIL');
  assert.strictEqual(a.line2, 'RUE DES VIVIERS AU BOIS 206');
  assert.strictEqual(a.zipCode, '7970');
  assert.strictEqual(a.countryCode, 'BE');
  assert.strictEqual(a.lastName, 'Alkhadour', 'le colis est remis au CLIENT');
  assert.strictEqual(a.mobileNumber, '+32470123456');
  assert.strictEqual(a.phoneNumber, undefined);
});

test('un mobile français part aussi comme mobile : c\'est lui que Colissimo imprime', () => {
  // Commande 1260104 : mobile envoyé comme fixe seulement → « Téléphone : / ».
  const a = coliPayload({ receiver: { billing_phone: '+33783246892' } }).letter.addressee.address;
  assert.strictEqual(a.mobileNumber, '+33783246892');
  assert.strictEqual(a.phoneNumber, '+33783246892');
});

test('un mobile d\'outre-mer est reconnu, un fixe reste un fixe', () => {
  assert.strictEqual(coliPayload({ receiver: { country: 'RE', postcode: '97400', billing_phone: '0692123456' },
    customs: { articles: [{ name: 'Liquide', sku: 'L', quantity: 1, unitValue: 10, unitWeightKg: 0.1 }], shippingTotal: 7.9 }
  }).letter.addressee.address.mobileNumber, '0692123456');
  // Même mobile écrit avec l'indicatif de la Guadeloupe.
  assert.strictEqual(coliPayload({ receiver: { country: 'GP', postcode: '97110', billing_phone: '+590690123456' },
    customs: { articles: [{ name: 'Liquide', sku: 'L', quantity: 1, unitValue: 10, unitWeightKg: 0.1 }], shippingTotal: 7.9 }
  }).letter.addressee.address.mobileNumber, '+590690123456');
  const fixe = coliPayload({ receiver: { billing_phone: '0499782453' } }).letter.addressee.address;
  assert.strictEqual(fixe.phoneNumber, '0499782453');
  assert.strictEqual(fixe.mobileNumber, undefined);
});

test('un fixe belge à domicile ne part pas en mobile : Colissimo le refuse (30221)', () => {
  // Commande 1268110 : +3215518864 envoyé en mobile → refus, bloquée au packing.
  const fixe = coliPayload({ receiver: { country: 'BE', postcode: '3190', billing_phone: '+3215518864' } })
    .letter.addressee.address;
  assert.strictEqual(fixe.phoneNumber, '+3215518864');
  assert.strictEqual(fixe.mobileNumber, undefined);
  const mobile = coliPayload({ receiver: { country: 'BE', postcode: '3190', billing_phone: '0470 12 34 56' } })
    .letter.addressee.address;
  assert.strictEqual(mobile.mobileNumber, '+32470123456');
});

test('le décalage garde le format de page, et 0 mm ne touche à rien', async () => {
  const { shiftContentDown } = require('../src/services/carriers/labelPdf');
  const d = await PDFDocument.create();
  d.addPage([283.46, 425.2]).drawText('X', { x: 5, y: 415, size: 10 });
  const b64 = Buffer.from(await d.save()).toString('base64');
  assert.strictEqual(await shiftContentDown(b64, 0), b64);
  const decale = await PDFDocument.load(Buffer.from(await shiftContentDown(b64, 8), 'base64'));
  assert.strictEqual(decale.getPageCount(), 1);
  assert.ok(Math.abs(decale.getPage(0).getWidth() - 283.46) < 0.01);
  assert.ok(Math.abs(decale.getPage(0).getHeight() - 425.2) < 0.01);
});

test('toutes les écritures d\'un mobile belge sont ramenées à +324…', () => {
  for (const brut of ['0470123456', '+32470123456', '0032470123456', '0470 12 34 56', '0470.12.34.56']) {
    assert.strictEqual(coli.normaliserTelephone(brut, 'BE'), '+32470123456', brut);
  }
  // Le fixe français de la commande 1250863 part tel quel : Colissimo tranchera.
  assert.strictEqual(coli.normaliserTelephone('+33493549851', 'BE'), '+33493549851');
});

test('point de retrait sans aucun téléphone : refus, avant tout appel', () => {
  const m = refusDe(() => coliPayload({ receiver: { country: 'BE', billing_phone: '' },
    options: { deliveryMode: 'relais', relayPoint: BPOST } }));
  assert.ok(/mobile/.test(m), m);
});

test('réseau partenaire en signature : BE et LU oui, NL non, France sans objet', () => {
  const svc = (country, postcode = '1000') => coliPayload({ receiver: { country, postcode },
    options: { deliveryMode: 'signature' } }).letter.service;
  assert.strictEqual(svc('BE').reseauPostal, 1);
  assert.strictEqual(svc('LU', 'L-1234').reseauPostal, 1);
  assert.strictEqual(svc('NL').reseauPostal, 0);
  assert.strictEqual(svc('FR', '69003').reseauPostal, undefined);
});

test('Luxembourg : le préfixe « L- » est retiré du code postal', () => {
  assert.strictEqual(coliPayload({ receiver: { country: 'LU', postcode: 'L-1234' },
    options: { deliveryMode: 'signature' } }).letter.addressee.address.zipCode, '1234');
});

test('noms en ASCII, adresse en latin-1', () => {
  const a = coliPayload({ receiver: { first_name: 'José', last_name: 'Müller-Łukasz',
    address: "3 rue de l'Église", city: 'Saint-Étienne' } }).letter.addressee.address;
  assert.strictEqual(a.firstName, 'Jose');
  assert.strictEqual(a.lastName, 'Muller-Lukasz');
  assert.strictEqual(a.line2, "3 rue de l'Église");
  assert.strictEqual(a.city, 'Saint-Étienne');
});

test('« ø » est ramené à « o » dans un nom ASCII, pas supprimé', () => {
  // Client danois réel : « Søren » devenait « S ren ».
  assert.strictEqual(coliPayload({ receiver: { first_name: 'Søren', last_name: 'Jørgensen' } })
    .letter.addressee.address.firstName, 'Soren');
});

test('le « N° » d\'une adresse devient « No » au lieu de disparaître', () => {
  const a = coliPayload({ receiver: { address: 'Résidence Les Pins, Bât. B N°12' } }).letter.addressee.address;
  assert.strictEqual(a.line2, 'Résidence Les Pins, Bât. B No12');
});

test('une rue trop longue déborde sur line3, coupée entre deux mots', () => {
  const { line2, line3 } = coli.lignesAdresse('12 avenue du Général Charles de Gaulle Prolongée', 'Bât C', 'FR');
  assert.strictEqual(line2, '12 avenue du Général Charles de');
  assert.strictEqual(line3, 'Gaulle Prolongée Bât C');
});

test('Belgique : le complément remonte en line2, la seule que l\'étiquette imprime', () => {
  assert.deepStrictEqual(coli.lignesAdresse('Rue Haute 5', 'Boîte 3', 'BE'), { line2: 'Rue Haute 5 Boîte 3', line3: '' });
});

test('un destinataire sans nom exploitable est refusé', () => {
  const m = refusDe(() => coliPayload({ receiver: { first_name: '', last_name: 'Петров' } }));
  assert.ok(/prénom et un nom/.test(m), m);
});

console.log('\nColissimo — point de retrait');

const pointRefuse = (rp) => refusDe(() => coli.assertRelayPoint(rp, '1259784'));

test('point absent : refus, avec la marche à suivre', () => {
  for (const vide of [null, undefined, {}, { id: '' }]) {
    assert.ok(/aucun point/.test(pointRefuse(vide)), JSON.stringify(vide));
  }
});

test('un point d\'un autre réseau est refusé, même au bon format', () => {
  // Constaté : une commande « Bpost Relais » du 05/09/2026 porte un point mondial_relay.
  assert.ok(/mondial_relay/.test(pointRefuse({ id: '041983', network: 'mondial_relay', country: 'BE' })));
});

test('un code hors format est refusé, pas corrigé', () => {
  for (const id of ['31530', '3153000', '5761X']) {
    assert.ok(/6 chiffres/.test(pointRefuse({ ...BPOST, id })), id);
  }
});

test('les trois types de point Bpost relevés passent', () => {
  for (const type of ['PCS', 'CMT', 'BDP']) assert.strictEqual(pointRefuse({ ...BPOST, type }), null, type);
});

console.log('\nColissimo — déclaration douanière (CN23)');

// Lignes réelles relevées en base le 10/09/2026 (SKU fictifs).
const CMD_1254235 = [ // Guadeloupe : un pack et ses dix composants à 0 €
  { name: 'Pack 3 Cartouches Pod Oby', qty: 4, line_total: '23.70', product_type: 'simple', sku: 'A', weight_kg: '0.030' },
  { name: 'Pack 10 Boosters YouBoost 50/50', qty: 1, line_total: '6.58', product_type: 'woosb', sku: 'B', weight_kg: '0.200' },
  { name: 'Booster YouBoost 50/50', qty: 10, line_total: '0.00', product_type: 'simple', sku: 'C', weight_kg: '0.010' }
];
const CMD_1240410 = [ // Polynésie : un article offert, sans aucun pack
  { name: 'Philippines Mango 100ml', qty: 2, line_total: '31.69', product_type: 'simple', sku: 'A', weight_kg: '0.140' },
  { name: 'Freezy Pineapple 100ml', qty: 1, line_total: '15.85', product_type: 'simple', sku: 'B', weight_kg: '0.140' },
  { name: 'Grapple Apple 100ml', qty: 1, line_total: '15.85', product_type: 'simple', sku: 'C', weight_kg: '0.140' },
  { name: 'The Green Oil 100ml', qty: 1, line_total: '0.00', product_type: 'simple', sku: 'D', weight_kg: '0.140' },
  { name: 'The White Oil 100ml', qty: 1, line_total: '11.67', product_type: 'simple', sku: 'E', weight_kg: '0.140' },
  { name: 'Booster YouBoost 50/50', qty: 6, line_total: '1.00', product_type: 'simple', sku: 'F', weight_kg: '0.010' },
  { name: 'Accu 18650 P28A - 2800mAh - 35A', qty: 2, line_total: '13.35', product_type: 'simple', sku: 'G', weight_kg: '0.050' }
];

test('1254235 : le pack est déclaré à son prix, ses composants à 0 € ignorés', () => {
  const a = customsArticles(CMD_1254235);
  assert.deepStrictEqual(a.map(x => x.name), ['Pack 3 Cartouches Pod Oby', 'Pack 10 Boosters YouBoost 50/50']);
  assert.strictEqual(a[1].unitValue, 6.58, 'le plugin officiel aurait déclaré 10 × 1 €');
});

test('1240410 : un article offert sans pack figure sur la déclaration', () => {
  const a = customsArticles(CMD_1240410);
  assert.strictEqual(a.length, 7);
  assert.strictEqual(a.find(x => x.name === 'The Green Oil 100ml').unitValue, 1, 'l\'API refuse une valeur nulle');
});

test('la valeur unitaire est calculée en centimes : 31,69 / 2 = 15,85, pas 15,84', () => {
  assert.strictEqual(customsArticles(CMD_1240410)[0].unitValue, 15.85);
  assert.strictEqual(customsArticles(CMD_1254235)[0].unitValue, 5.93);
});

test('angle mort documenté : un offert dans une commande qui a un pack est omis', () => {
  const a = customsArticles([...CMD_1254235, { name: 'Offert', qty: 1, line_total: '0', product_type: 'simple' }]);
  assert.ok(!a.some(x => x.name === 'Offert'));
});

const CUSTOMS_RE = {
  articles: customsArticles([
    { name: 'Cartouche Avata - 0.40 Ω', qty: 2, line_total: '11.80', product_type: 'simple', sku: 'AVATA040', weight_kg: '0.010' },
    { name: 'Liquide Crème Brûlée à la Vanille de Madagascar Édition Spéciale 50ml', qty: 1,
      line_total: '19.90', product_type: 'simple', sku: 'CB50', weight_kg: '0.080' }
  ]),
  shippingTotal: 7.9
};
const payloadRE = (over = {}) => coliPayload({
  orderNumber: '1258878', receiver: { country: 'RE', postcode: '97400', city: 'Saint-Denis', address: '5 rue de Paris' },
  customs: CUSTOMS_RE, ...over
});

test('outre-mer : COM, déclaration jointe, port en centimes', () => {
  const p = payloadRE();
  assert.strictEqual(p.letter.service.productCode, 'COM');
  assert.strictEqual(p.letter.service.totalAmount, 790);
  assert.strictEqual(p.letter.service.transportationAmount, 790);
  const d = p.letter.customsDeclarations;
  assert.strictEqual(d.includeCustomsDeclarations, 1);
  assert.strictEqual(d.contents.category.value, 3);
  assert.strictEqual(d.invoiceNumber, '1258878');
  assert.ok(p.fields.field.some(f => f.key === 'OUTPUT_PRINT_TYPE_CN23' && f.value === 'PDF_A4_300dpi'));
});

test('CN23 : code SH et origine du contrat, les mêmes pour tout le catalogue', () => {
  for (const a of payloadRE().letter.customsDeclarations.contents.article) {
    assert.strictEqual(a.hsCode, '85437070');
    assert.strictEqual(a.originCountry, 'FR');
    assert.strictEqual(a.currency, 'EUR');
  }
});

test('CN23 : l\'oméga d\'un vrai libellé produit devient « ohm »', () => {
  assert.strictEqual(payloadRE().letter.customsDeclarations.contents.article[0].description, 'Cartouche Avata - 0.40 ohm');
});

test('CN23 : désignation sans accent ni symbole, 64 caractères au plus', () => {
  const d = payloadRE().letter.customsDeclarations.contents.article[1].description;
  assert.ok(d.length <= 64, `${d.length} caractères`);
  assert.ok(/^[A-Za-z0-9 '.,\/()%+-]+$/.test(d), d);
  assert.ok(d.startsWith('Liquide Creme Brulee a la Vanille'), d);
});

// Commande 1270401 vers la Suisse : 22 packs à 25 g + 11 g de tare = 561 g.
// Arrondis au plus proche, les articles pesaient 22 × 0,03 = 0,66 kg pour un
// colis de 0,56 kg, et Colissimo refusait (30507).
const CUSTOMS_1270401 = {
  articles: customsArticles([
    { name: 'Pack 2 Cartouches Mint Pod Kiwi - 10mg', qty: 10, line_total: '36.23', product_type: 'variation', sku: '913255-913256', weight_kg: '0.025' },
    { name: 'Pack 2 Cartouches Blueberry Pod Kiwi - 10mg', qty: 4, line_total: '20.70', product_type: 'variation', sku: '913276-913277', weight_kg: '0.025' },
    { name: 'Pack 2 Cartouches Mango Pod Kiwi - 10mg', qty: 8, line_total: '41.40', product_type: 'variation', sku: '913251-913252', weight_kg: '0.025' }
  ]),
  shippingTotal: 17.9
};
const poidsCN23 = (p) => p.letter.customsDeclarations.contents.article
  .reduce((t, a) => t + Math.round(Number(a.weight) * 100) * a.quantity, 0);
const payloadCH = (over = {}) => coliPayload({
  orderNumber: '1270401', receiver: { country: 'CH', postcode: '1200', city: 'Genève', address: '1 rue du Rhône' },
  customs: CUSTOMS_1270401, weightGrams: 561, ...over
});

test('CN23 : les articles ne pèsent jamais plus que le colis (1270401, refus 30507)', () => {
  const p = payloadCH();
  assert.ok(p.letter.customsDeclarations, 'la Suisse exige une CN23');
  assert.strictEqual(p.letter.parcel.weight, '0.56');
  assert.ok(poidsCN23(p) <= 56, `${poidsCN23(p)} centièmes de kg`);
  for (const a of p.letter.customsDeclarations.contents.article) assert.strictEqual(a.weight, '0.02');
});

test('CN23 : l\'arrondi au plus proche est gardé quand il tient dans le colis', () => {
  assert.ok(payloadCH({ weightGrams: 700 }).letter.customsDeclarations.contents.article
    .every(a => a.weight === '0.03'));
  // 0,29 kg : en flottant 0,29 × 100 = 28,999…, l'arrondi inférieur ne doit pas donner 0,28.
  const lourd = { articles: [{ name: 'Accu', sku: 'X', quantity: 3, unitValue: 10, unitWeightKg: 0.29 }], shippingTotal: 7.9 };
  assert.strictEqual(payloadCH({ customs: lourd, weightGrams: 870 }).letter.customsDeclarations.contents.article[0].weight, '0.29');
});

test('CN23 : articles sans poids qui dépassent le colis = refus clair nommant les produits', () => {
  const sansPoids = { articles: [{ name: 'Résistance', sku: 'RES-0', quantity: 30, unitValue: 2, unitWeightKg: 0 }], shippingTotal: 7.9 };
  const msg = refusDe(() => payloadCH({ customs: sansPoids, weightGrams: 200 }));
  assert.ok(/RES-0/.test(msg) && /0\.30 kg/.test(msg), msg);
});

test('CN23 : aucun EORI envoyé tant qu\'il n\'est pas renseigné', () => {
  assert.ok(!payloadRE().fields.field.some(f => f.key === 'EORI'));
  const avec = { ...COLI_ACCOUNT, settings: { ...COLI_ACCOUNT.settings,
    customs: { ...COLI_ACCOUNT.settings.customs, eori_number: 'FR12345678900012' } } };
  assert.ok(payloadRE({ account: avec }).fields.field.some(f => f.key === 'EORI' && f.value === 'FR12345678900012'));
});

test('CN23 : port gratuit refusé en clair, avant l\'appel', () => {
  assert.ok(/port gratuit/.test(refusDe(() => payloadRE({ customs: { ...CUSTOMS_RE, shippingTotal: 0 } }))));
});

test('CN23 : réglage douanier manquant = erreur de configuration nommant le champ', () => {
  const sans = { ...COLI_ACCOUNT, settings: { ...COLI_ACCOUNT.settings, customs: { origin_country: 'FR', category: '3' } } };
  let e = null;
  try { payloadRE({ account: sans }); } catch (x) { e = x; }
  assert.ok(e, 'aucune erreur');
  assert.strictEqual(e.statusCode, 500);
  assert.ok(/customs\.hs_code/.test(e.message), e.message);
});

test('pas de CN23 vers la France, même avec des lignes fournies', () => {
  assert.strictEqual(coliPayload({ customs: CUSTOMS_RE }).letter.customsDeclarations, undefined);
});

test('DDP outre-mer désactivé par défaut : c\'est le client qui paie les droits', () => {
  assert.strictEqual(payloadRE().letter.parcel.ftd, undefined);
});

console.log('\nColissimo — réponse multipart');

const FRONTIERE = 'uuid:7c5b1f0e-3a41-4d1b-9a0c-5d2e8b6f4a11';
const multipart = (parts, frontiere = FRONTIERE) => Buffer.concat([
  Buffer.from('\r\n', 'latin1'),
  ...parts.flatMap(([id, type, contenu]) => [
    Buffer.from(`--${frontiere}\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: binary\r\n`
      + `Content-ID: <${id}>\r\n\r\n`, 'latin1'),
    Buffer.isBuffer(contenu) ? contenu : Buffer.from(contenu, 'utf8'),
    Buffer.from('\r\n', 'latin1')
  ]),
  Buffer.from(`--${frontiere}--\r\n`, 'latin1')
]);
const CT = `multipart/mixed; boundary="${FRONTIERE}"; type="application/json"`;
// Un faux PDF qui contient TOUS les octets et des CRLF : exactement ce qu'une
// conversion en chaîne abîmerait sans rien dire.
const OCTETS = Buffer.concat([Buffer.from('%PDF-1.4\r\n\r\n', 'latin1'),
  Buffer.from([...Array(256).keys()]), Buffer.from('\r\n%%EOF', 'latin1')]);
const infos = (o) => ['jsonInfos', 'application/json', JSON.stringify(o)];
const SUCCES = (extra = []) => multipart([
  infos({ messages: [{ id: '0', type: 'INFOS', messageContent: 'La requête a été traitée avec succès' }],
    labelV31Response: { parcelNumber: '6A07657471207' } }),
  ['label', 'application/octet-stream', OCTETS],
  ...extra
]);

test('les trois parties sont séparées, et les octets de l\'étiquette arrivent intacts', () => {
  const p = coli.parseMultipart(SUCCES([['cn23', 'application/octet-stream', Buffer.from('CN23')]]), CT);
  assert.strictEqual(p.jsonInfos.labelV31Response.parcelNumber, '6A07657471207');
  assert.ok(p.label.equals(OCTETS), 'étiquette corrompue');
  assert.strictEqual(p.cn23.toString(), 'CN23');
});

test('la frontière est retrouvée dans le corps quand l\'en-tête ne la donne pas', () => {
  assert.ok(coli.parseMultipart(SUCCES(), 'multipart/mixed').label.equals(OCTETS));
});

test('une réponse JSON seule est lue comme jsonInfos', () => {
  const p = coli.parseMultipart(Buffer.from('{"messages":[{"id":"30108","messageContent":"x"}]}'), 'application/json');
  assert.strictEqual(p.jsonInfos.messages[0].id, '30108');
});

console.log('\nColissimo — contrat');

test('Colissimo suit sa convention de nom, et la CN23 la sienne', () => {
  assert.strictEqual(coli.labelFileName(1259808), 'colissimo_1259808.pdf');
  assert.strictEqual(customsDocumentFileName(1258878), 'customs_document_1258878.pdf');
});

test('Colissimo se déclare non annulable, avec la raison', () => {
  const w = coli.cancelWindow();
  assert.strictEqual(w.cancellable, false);
  assert.ok(/annuler/i.test(w.reason));
});

test('le mappage propose les trois services, « domicile » par défaut', () => {
  assert.deepStrictEqual(coli.deliveryModes.map(m => m.code), ['domicile', 'signature', 'relais']);
  assert.strictEqual(coli.methodCode, 'domicile');
});

const { decouperEnLots } = require('../src/controllers/bordereauController');
const { depositSlipFileName, supportsDepositSlip } = require('../src/services/carriers/contract');

test('62 colis chez Colissimo font 2 bordereaux : 50 puis 12', () => {
  const colis = Array.from({ length: 62 }, (_, i) => i);
  const lots = decouperEnLots(colis, coli.depositSlip.maxParcels);
  assert.deepStrictEqual(lots.map(l => l.length), [50, 12]);
  // Aucun colis perdu ni compté deux fois : c'est ce qui ferait signer au
  // chauffeur un papier qui ne correspond pas à ce qu'il emporte.
  assert.deepStrictEqual(lots.flat(), colis);
});

test('pile la limite : un seul bordereau, pas deux', () => {
  assert.strictEqual(decouperEnLots(Array.from({ length: 50 }), 50).length, 1);
  assert.strictEqual(decouperEnLots(Array.from({ length: 51 }), 50).length, 2);
  assert.strictEqual(decouperEnLots([], 50).length, 0);
});

test('le bordereau suit sa convention de nom, commune à tous les transporteurs', () => {
  assert.strictEqual(depositSlipFileName('6789012'), 'bordereau_6789012.pdf');
});

test('deux sortes de bordereau, et seuls ceux qui se déposent figurent dans l\'app', () => {
  // Colissimo émet le sien par API ; Mondial Relay n'en émet aucun (WSDL public
  // relevé le 22/09/2026 : 15 opérations, pas une de bordereau) donc l'app
  // produit le récapitulatif. La lettre suivie et le retrait magasin ne se
  // déposent pas : ils n'apparaissent pas, une entrée vide ferait chercher une
  // panne.
  assert.strictEqual(coli.depositSlip.kind, 'carrier');
  assert.strictEqual(getAdapter('mondial_relay').depositSlip.kind, 'local');
  assert.strictEqual(supportsDepositSlip(coli), true);
  assert.strictEqual(supportsDepositSlip(getAdapter('mondial_relay')), true);
  assert.strictEqual(supportsDepositSlip(laposte), false);
  assert.strictEqual(supportsDepositSlip(getAdapter('interne')), false);
});

test('un bordereau transporteur sans méthode pour le produire ne s\'affiche pas', () => {
  // Déclarer la capacité sans la méthode donnerait une entrée à l'écran et une
  // erreur au clic. Un récapitulatif local, lui, n'a besoin d'aucune API.
  assert.strictEqual(supportsDepositSlip({ depositSlip: { kind: 'carrier', maxParcels: 50 } }), false);
  assert.strictEqual(supportsDepositSlip({ depositSlip: { kind: 'local', maxParcels: null } }), true);
});

test('sans limite du transporteur, un seul document quel que soit le nombre', () => {
  // Mondial Relay n'impose rien : le récapitulatif pagine au lieu de se scinder.
  assert.strictEqual(decouperEnLots(Array.from({ length: 300 }), null).length, 1);
  assert.strictEqual(decouperEnLots([], null).length, 0);
});

test('la table de symboles ne touche pas la lettre suivie', () => {
  // La Poste ne passe que par sanitizeAddressField : ses payloads sont figés.
  assert.strictEqual(sanitizeAddressField('Cartouche 0.40 Ω - N° 5'), 'Cartouche 0.40 Ω - N° 5');
});

// ── Échanges simulés ─────────────────────────────────────────────────────────
// axios est remplacé le temps de ces tests : aucun appel ne sort. Ils tournent
// EN SÉRIE, sinon deux tests se disputeraient la même réponse simulée.

const axiosModule = require('axios');
const postReel = axiosModule.post;
let appels = [];
const simuler = (status, corps, contentType = CT) => {
  appels = [];
  axiosModule.post = async (url, body) => {
    appels.push({ url, body: JSON.parse(body) });
    return { status, headers: { 'content-type': contentType }, data: corps };
  };
};
let serie = Promise.resolve();
const testEnSerie = (name, fn) => {
  serie = serie.then(fn).then(
    () => console.log(`  ok   ${name}`),
    (err) => { failures++; console.error(`  FAIL ${name}\n       ${err.message}`); }
  );
  pending.push(serie);
};
const entree = (over = {}) => ({
  orderNumber: '1259808', receiver: COLI_RECEIVER, account: COLI_ACCOUNT, weightGrams: 480,
  options: { deliveryMode: 'domicile', shippingMethod: 'Colissimo Domicile' }, ...over
});

serie = serie.then(() => console.log('\nColissimo — échanges simulés (aucun appel réseau)'));

// Une vraie étiquette 10 × 15 cm, nom collé au bord supérieur comme chez
// Colissimo : l'adaptateur la décale, il lui faut un PDF lisible.
let VRAI_PDF = null;
serie = serie.then(async () => {
  const d = await PDFDocument.create();
  d.addPage([283.46, 425.2]).drawText('SEGURA LAURIE', { x: 5, y: 415, size: 10 });
  VRAI_PDF = Buffer.from(await d.save());
});
const SUCCES_PDF = (extra = []) => multipart([
  infos({ messages: [{ id: '0', type: 'INFOS', messageContent: 'La requête a été traitée avec succès' }],
    labelV31Response: { parcelNumber: '6A07657471207' } }),
  ['label', 'application/octet-stream', VRAI_PDF],
  ...extra
]);

testEnSerie('succès : numéro de colis, étiquette décalée, code produit, libellé BMS du service', async () => {
  simuler(200, SUCCES_PDF());
  const r = await coli.createLabel(entree());
  assert.strictEqual(appels.length, 1);
  assert.ok(appels[0].url.endsWith('/3.1/generateLabel'), appels[0].url);
  assert.strictEqual(r.trackingNumber, '6A07657471207');
  // Décalée de 8 mm par défaut : autre PDF, même format de page.
  const pdf = await PDFDocument.load(Buffer.from(r.pdfBase64, 'base64'));
  assert.ok(!Buffer.from(r.pdfBase64, 'base64').equals(VRAI_PDF), 'étiquette non décalée');
  assert.ok(Math.abs(pdf.getPage(0).getHeight() - 425.2) < 0.01, 'format de page modifié');
  assert.strictEqual(r.cn23Base64, null);
  assert.strictEqual(r.methodCode, 'DOM');
  assert.strictEqual(r.bmsShipmentTitle, 'La Poste : Colissimo - Domicile sans signature');
});

testEnSerie('La Réunion : COM et CN23, mais libellé BMS « sans signature » — il suit le service', async () => {
  simuler(200, SUCCES_PDF([['cn23', 'application/octet-stream', Buffer.from('%PDF cn23')]]));
  const pool = { query: async (sql) => (/order_items/.test(sql)
    ? { rows: CMD_1254235 } : { rows: [{ order_shipping: '7.90' }] }) };
  const r = await coli.createLabel(entree({ orderNumber: '1258878', pool,
    receiver: { ...COLI_RECEIVER, country: 'RE', postcode: '97400', city: 'Saint-Denis' } }));
  assert.strictEqual(r.methodCode, 'COM');
  assert.strictEqual(r.bmsShipmentTitle, 'La Poste : Colissimo - Domicile sans signature');
  assert.strictEqual(Buffer.from(r.cn23Base64, 'base64').toString(), '%PDF cn23');
  // La déclaration envoyée porte le pack, pas ses dix composants.
  assert.deepStrictEqual(appels[0].body.letter.customsDeclarations.contents.article.map(a => a.value), ['5.93', '6.58']);
  assert.strictEqual(appels[0].body.letter.service.totalAmount, 790);
});

testEnSerie('Bpost relais : libellé BMS « Point de retrait »', async () => {
  simuler(200, SUCCES_PDF());
  const r = await coli.createLabel(entree({ receiver: { ...COLI_RECEIVER, country: 'BE', billing_phone: '0470123456' },
    options: { deliveryMode: 'relais', relayPoint: BPOST } }));
  assert.strictEqual(r.methodCode, 'HD');
  assert.strictEqual(r.bmsShipmentTitle, 'La Poste : Colissimo - Point de retrait');
});

testEnSerie('un refus Colissimo remonte au préparateur, avec son code', async () => {
  simuler(400, multipart([infos({ messages: [{ id: '30108', type: 'ERROR',
    messageContent: 'Le code postal du destinataire est invalide' }] })]));
  await assert.rejects(coli.createLabel(entree()), (e) => {
    assert.strictEqual(e.statusCode, 400);
    assert.ok(/code postal du destinataire est invalide/.test(e.userMessage), e.userMessage);
    assert.ok(/30108/.test(e.userMessage));
    return true;
  });
});

testEnSerie('un refus d\'IDENTIFIANTS est marqué, et dit de ne pas réessayer', async () => {
  // 11/09/2026 : 48 tentatives après le premier refus ont bloqué le compte 30 min,
  // BMS et l'espace Colissimo compris. Le drapeau arrête les traitements par lots.
  for (const code of ['30000', '30013']) {
    simuler(400, multipart([infos({ messages: [{ id: code, type: 'ERROR',
      messageContent: 'Identifiant ou mot de passe incorrect' }] })]));
    await assert.rejects(coli.createLabel(entree()), (e) => {
      assert.strictEqual(coli.estRefusIdentifiants(e), true, code);
      assert.strictEqual(e.statusCode, 401, code);
      assert.ok(/NE RÉESSAYEZ PAS/.test(e.userMessage), e.userMessage);
      assert.ok(/responsable/.test(e.userMessage), e.userMessage);
      return true;
    });
  }
});

testEnSerie('un refus métier n\'est PAS un refus d\'identifiants : le lot peut continuer', async () => {
  simuler(400, multipart([infos({ messages: [{ id: '30108', type: 'ERROR',
    messageContent: 'Le code postal du destinataire est invalide' }] })]));
  await assert.rejects(coli.createLabel(entree()), (e) => {
    assert.strictEqual(coli.estRefusIdentifiants(e), false);
    assert.strictEqual(e.statusCode, 400);
    return true;
  });
});

testEnSerie('HTTP 200 avec un message d\'erreur : c\'est un refus, pas un succès', async () => {
  simuler(200, multipart([infos({ messages: [{ id: '30220', type: 'ERROR', messageContent: 'Poids invalide' }] })]));
  await assert.rejects(coli.createLabel(entree()), /30220/);
});

testEnSerie('succès annoncé sans étiquette : erreur 502, rien d\'enregistré', async () => {
  simuler(200, multipart([infos({ messages: [{ id: '0' }], labelV31Response: { parcelNumber: 'X' } })]));
  await assert.rejects(coli.createLabel(entree()), (e) => e.statusCode === 502);
});

testEnSerie('une page HTML d\'erreur : message « indisponible » au packing', async () => {
  simuler(503, Buffer.from('<html>Service Unavailable</html>'), 'text/html');
  await assert.rejects(coli.createLabel(entree()), (e) => {
    assert.strictEqual(e.statusCode, 503);
    assert.ok(/indisponible/.test(buildUserMessage(e, 'Colissimo')));
    return true;
  });
});

testEnSerie('contrat de test : validé par checkGenerateLabel, aucune étiquette produite', async () => {
  simuler(200, multipart([infos({ messages: [{ id: '0', type: 'INFOS' }] })]));
  const contratTest = { ...COLI_ACCOUNT, settings: { ...COLI_ACCOUNT.settings, sandbox: 'true' } };
  await assert.rejects(coli.createLabel(entree({ account: contratTest })), /VALIDE/);
  assert.strictEqual(appels.length, 1);
  assert.ok(appels[0].url.endsWith('/checkGenerateLabel'), appels[0].url);
});

testEnSerie('validateLabel passe par checkGenerateLabel', async () => {
  simuler(200, multipart([infos({ messages: [{ id: '0' }] })]));
  assert.strictEqual((await coli.validateLabel(entree())).valid, true);
  assert.ok(appels[0].url.endsWith('/checkGenerateLabel'));
});

testEnSerie('un format ZPL est refusé AVANT l\'appel : l\'étiquette serait payée puis perdue', async () => {
  simuler(200, SUCCES_PDF());
  const zpl = { ...COLI_ACCOUNT, settings: { ...COLI_ACCOUNT.settings, output_format: 'ZPL_10x15_203dpi' } };
  await assert.rejects(coli.createLabel(entree({ account: zpl })), /PDF/);
  assert.strictEqual(appels.length, 0, 'l\'API a été appelée');
});

testEnSerie('point d\'un autre réseau : refus, et aucun appel à l\'API', async () => {
  simuler(200, SUCCES_PDF());
  await assert.rejects(coli.createLabel(entree({ receiver: { ...COLI_RECEIVER, country: 'BE' },
    options: { deliveryMode: 'relais', relayPoint: { ...BPOST, network: 'mondial_relay' } } })), /mondial_relay/);
  assert.strictEqual(appels.length, 0);
});

testEnSerie('décalage réglé à 0 dans le contrat : étiquette rendue telle quelle', async () => {
  simuler(200, SUCCES_PDF());
  const sansDecalage = { ...COLI_ACCOUNT, settings: { ...COLI_ACCOUNT.settings, label_top_offset_mm: '0' } };
  const r = await coli.createLabel(entree({ account: sansDecalage }));
  assert.ok(Buffer.from(r.pdfBase64, 'base64').equals(VRAI_PDF));
});

testEnSerie('étiquette A4 de Chronopost : ramenée sur 10 × 15, 2 mm de marge sur les côtés', async () => {
  const { fitToLabelPage } = require('../src/services/carriers/labelPdf');
  const a4 = await PDFDocument.create();
  a4.addPage([595, 842]).drawText('ETIQUETTE', { x: 10, y: 800, size: 20 });
  const out = await PDFDocument.load(Buffer.from(await fitToLabelPage(Buffer.from(await a4.save()).toString('base64'), 2), 'base64'));
  const { width, height } = out.getPage(0).getSize();
  assert.ok(Math.abs(width / 72 * 25.4 - 100) < 0.05 && Math.abs(height / 72 * 25.4 - 150) < 0.05);
});

// ── Bordereau de dépôt ───────────────────────────────────────────────────────
// Le papier que le chauffeur signe. Il n'est rendu qu'une fois par Colissimo :
// une erreur ici coûte un dépôt, pas un simple message d'erreur.

serie = serie.then(() => console.log('\nColissimo — bordereau de dépôt (aucun appel réseau)'));

const BORDEREAU = (extra = {}) => multipart([
  infos({
    messages: [{ id: '0', type: 'INFOS' }],
    bordereauHeader: { bordereauNumber: 6789012, publishingDate: '1758542400000', ...extra }
  }),
  ['deliveryPaper', 'application/octet-stream', OCTETS]
]);

testEnSerie('la requête porte les colis et les identifiants, comme le plugin officiel', async () => {
  simuler(200, BORDEREAU());
  await coli.createDepositSlip({ account: COLI_ACCOUNT, trackingNumbers: ['6A07657471207', '6A07657471208'] });
  assert.strictEqual(appels.length, 1);
  assert.ok(appels[0].url.endsWith('/generateBordereauByParcelsNumbers'), appels[0].url);
  assert.deepStrictEqual(
    appels[0].body.generateBordereauParcelNumberList.parcelsNumbers,
    ['6A07657471207', '6A07657471208']
  );
  assert.strictEqual(appels[0].body.contractNumber, COLI_ACCOUNT.credentials.contract_number);
  assert.strictEqual(appels[0].body.password, COLI_ACCOUNT.credentials.password);
});

testEnSerie('le numéro, le PDF et la date de publication sont rendus', async () => {
  simuler(200, BORDEREAU());
  const b = await coli.createDepositSlip({ account: COLI_ACCOUNT, trackingNumbers: ['6A07657471207'] });
  assert.strictEqual(b.number, '6789012');
  assert.strictEqual(b.parcelCount, 1);
  assert.ok(Buffer.from(b.pdfBase64, 'base64').equals(OCTETS), 'bordereau corrompu');
  assert.strictEqual(b.publishedAt.getTime(), 1758542400000);
});

testEnSerie('une date de publication illisible ne fait pas perdre le bordereau', async () => {
  simuler(200, BORDEREAU({ publishingDate: 'jamais' }));
  const b = await coli.createDepositSlip({ account: COLI_ACCOUNT, trackingNumbers: ['6A07657471207'] });
  assert.strictEqual(b.publishedAt, null);
  assert.strictEqual(b.number, '6789012');
});

testEnSerie('un colis en double ne part qu\'une fois : 50 numéros dont 2 jumeaux font 49 colis', async () => {
  simuler(200, BORDEREAU());
  const b = await coli.createDepositSlip({
    account: COLI_ACCOUNT,
    trackingNumbers: ['6A1', ' 6A2 ', '6A1', '', null, '6A3']
  });
  assert.deepStrictEqual(appels[0].body.generateBordereauParcelNumberList.parcelsNumbers, ['6A1', '6A2', '6A3']);
  assert.strictEqual(b.parcelCount, 3);
});

testEnSerie('au-delà de 50 colis, refus AVANT l\'appel : c\'est à l\'appelant de découper', async () => {
  simuler(200, BORDEREAU());
  const trop = Array.from({ length: 51 }, (_, i) => `6A${i}`);
  await assert.rejects(coli.createDepositSlip({ account: COLI_ACCOUNT, trackingNumbers: trop }), /50 colis/);
  assert.strictEqual(appels.length, 0, 'l\'API a été appelée');
});

testEnSerie('aucun colis : refus, sans appel', async () => {
  simuler(200, BORDEREAU());
  await assert.rejects(coli.createDepositSlip({ account: COLI_ACCOUNT, trackingNumbers: [] }), /Aucun numéro/);
  assert.strictEqual(appels.length, 0);
});

testEnSerie('refus d\'identifiants : drapeau authFailure, comme pour l\'étiquette', async () => {
  simuler(400, multipart([infos({ messages: [{ id: '30013', type: 'ERROR',
    messageContent: 'Trop de tentatives' }] })]));
  await assert.rejects(coli.createDepositSlip({ account: COLI_ACCOUNT, trackingNumbers: ['6A1'] }), (e) => {
    assert.strictEqual(e.authFailure, true);
    assert.strictEqual(e.statusCode, 401);
    assert.ok(/NE RÉESSAYEZ PAS/.test(e.userMessage));
    return true;
  });
});

testEnSerie('réponse sans PDF : le message dit que les colis ne sont PAS déposés', async () => {
  simuler(200, multipart([infos({ messages: [{ id: '0' }], bordereauHeader: { bordereauNumber: 1 } })]));
  await assert.rejects(coli.createDepositSlip({ account: COLI_ACCOUNT, trackingNumbers: ['6A1'] }), (e) => {
    assert.strictEqual(e.statusCode, 502);
    assert.ok(/PAS été déposés/.test(e.userMessage));
    return true;
  });
});

serie = serie.then(() => { axiosModule.post = postReel; });

// ── Point relais saisi à la main ─────────────────────────────────────────────
console.log('\nRécapitulatif de remise (transporteurs sans bordereau)');

const { decouperEnPages, buildDepositSlipPdf, lireExpediteur } = require('../src/services/carriers/depositSlipPdf');

test('aucun colis ne se perd entre deux pages', () => {
  // Un colis remis qui ne figure sur aucun papier, c'est exactement ce que le
  // récapitulatif est censé empêcher.
  // 36 à 43 : le cas qui a cassé le banc — tout tenait sur une page, mais la
  // case de signature n'y tenait plus.
  for (const n of [0, 1, 34, 35, 36, 40, 43, 44, 78, 300]) {
    const pages = decouperEnPages(Array.from({ length: n }, (_, i) => i));
    const lignes = pages.flatMap(p => p.lignes);
    assert.strictEqual(lignes.length, n, `${n} colis : ${lignes.length} rendus`);
    assert.deepStrictEqual(lignes, Array.from({ length: n }, (_, i) => i), `${n} colis : ordre changé`);
    assert.ok(pages.length >= 1);
    assert.strictEqual(pages.filter(p => p.derniere).length, 1, 'une seule dernière page');
  }
});

test("l'expéditeur se lit dans les deux formes de contrat", () => {
  // Colissimo range l'adresse autrement que Mondial Relay ; un gabarit par
  // transporteur serait la garantie qu'ils divergent.
  const mr = lireExpediteur({ sender: { lastname: 'SAS EMC', house_no: '580',
    streetname: 'avenue de l aube rouge', postcode: '34170', city: 'Castelnau le lez' } });
  assert.strictEqual(mr.nom, 'SAS EMC');
  assert.deepStrictEqual(mr.lignes, ['580 avenue de l aube rouge', '34170 Castelnau le lez']);

  const cl = lireExpediteur({ sender: { company_name: 'YOUVAPE', line2: '580 AV AUBE ROUGE',
    zip_code: '34170', city: 'CASTELNAU LE LEZ' } });
  assert.strictEqual(cl.nom, 'YOUVAPE');
  assert.deepStrictEqual(cl.lignes, ['580 AV AUBE ROUGE', '34170 CASTELNAU LE LEZ']);

  // Contrat sans expéditeur : le document sort quand même, au nom de la société.
  assert.strictEqual(lireExpediteur({}).nom, 'SAS EMC');
});

const colisFactices = (n) => Array.from({ length: n }, (_, i) => ({
  order_number: 1262500 + i, tracking_number: `19A${10000000 + i}`,
  weight_g: 200 + i, created_at: new Date('2026-09-22T09:00:00Z')
}));

testEnSerie('le récapitulatif est un vrai PDF, paginé, et ne dépend d\'aucune API', async () => {
  // Réponse simulée armée exprès : si le moindre appel partait, il serait ici.
  simuler(200, Buffer.from(''));
  const b64 = await buildDepositSlipPdf({
    carrierLabel: 'Mondial Relay', number: 'MR-20260922-01', accountLabel: 'Prod',
    settings: { sender: { lastname: 'SAS EMC', postcode: '34170', city: 'Castelnau le lez' } },
    parcels: colisFactices(14), now: new Date('2026-09-22T16:51:00Z')
  });
  const pdf = await PDFDocument.load(Buffer.from(b64, 'base64'));
  assert.strictEqual(pdf.getPageCount(), 1);
  assert.strictEqual(appels.length, 0, 'un appel réseau est parti');
});

testEnSerie('80 colis tiennent sur plusieurs pages, sans rien perdre', async () => {
  const b64 = await buildDepositSlipPdf({
    carrierLabel: 'Mondial Relay', number: 'MR-20260922-02', accountLabel: 'Prod',
    settings: {}, parcels: colisFactices(80)
  });
  const pdf = await PDFDocument.load(Buffer.from(b64, 'base64'));
  assert.strictEqual(pdf.getPageCount(), decouperEnPages(colisFactices(80)).length);
  assert.ok(pdf.getPageCount() > 1);
});

console.log('\nPoint relais saisi dans la fiche commande');

const { relayNetworks, expectedNetwork, buildManualRelayPoint } = require('../src/services/carriers/relayPoints');
const saisie = (s) => buildManualRelayPoint(s, {
  orderNumber: '1259888', enteredBy: 'Pierre', enteredById: 1, now: new Date('2026-09-11T08:00:00Z')
});
const refusSaisie = (s) => {
  try { saisie(s); return null; } catch (e) { return e.userMessage; }
};

test('on ne saisit un point que chez un transporteur qui sait le contrôler', () => {
  assert.deepStrictEqual(relayNetworks().map(r => r.code).sort(), ['chronopost', 'colissimo', 'mondial_relay']);
});

test('le cas réel : point Bpost 305025 de la commande 1259888, créée au back-office', () => {
  const p = saisie({ network: 'colissimo', id: ' 305025 ', country: 'be' });
  assert.strictEqual(p.id, '305025');
  assert.strictEqual(p.country, 'BE');
  assert.strictEqual(p.network, 'colissimo');
  assert.strictEqual(p.entered_by, 'Pierre');
  assert.strictEqual(p.entered_at, '2026-09-11T08:00:00.000Z');
});

test('un point accepté à la saisie passe le contrôle du packing', () => {
  assert.doesNotThrow(() => coli.assertRelayPoint(saisie({ network: 'colissimo', id: '305025', country: 'BE' }), '1'));
  assert.doesNotThrow(() => mr.assertRelayPoint(saisie({ network: 'mondial_relay', id: '022112', country: 'FR' }), '1'));
});

test('un point saisi sans adresse donne une étiquette Colissimo à l\'adresse du client', () => {
  const p = coliPayload({ receiver: { country: 'BE', postcode: '7970', billing_phone: '0470123456' },
    options: { deliveryMode: 'relais', relayPoint: saisie({ network: 'colissimo', id: '305025', country: 'BE' }) } });
  assert.strictEqual(p.letter.parcel.pickupLocationId, '305025');
  assert.strictEqual(p.letter.addressee.address.line2, '12 rue de la République');
});

test('un numéro mal formé est refusé à la saisie, pas colis en main', () => {
  assert.ok(/6 chiffres/.test(refusSaisie({ network: 'colissimo', id: '30502', country: 'BE' })));
  assert.ok(/6 chiffres/.test(refusSaisie({ network: 'mondial_relay', id: '5761X', country: 'FR' })));
});

test('réseau, numéro et pays sont contrôlés', () => {
  assert.ok(/Réseau/.test(refusSaisie({ network: 'laposte', id: '305025', country: 'BE' })));
  assert.ok(/obligatoire/.test(refusSaisie({ network: 'colissimo', id: '  ', country: 'BE' })));
  assert.ok(/deux lettres/.test(refusSaisie({ network: 'colissimo', id: '305025', country: 'Belgique' })));
});

test('la fiche sait quels modes exigent un point', () => {
  assert.strictEqual(expectedNetwork('colissimo', 'relais').code, 'colissimo');
  assert.strictEqual(expectedNetwork('colissimo', 'domicile'), null);
  assert.strictEqual(expectedNetwork('mondial_relay', '24R').code, 'mondial_relay');
  assert.strictEqual(expectedNetwork('laposte', null), null);
  assert.strictEqual(expectedNetwork(null, null), null);
  assert.strictEqual(expectedNetwork('inconnu', 'relais'), null);
});

test('le refus du packing mène à la fiche commande', () => {
  assert.ok(/fiche/.test(messageDe(null)), 'Mondial Relay');
  assert.ok(/fiche/.test(pointRefuse(null)), 'Colissimo');
});

// ── Chronopost (lot 3) ───────────────────────────────────────────────────────
console.log('\nChronopost (lot 3)');

const chrono = require('../src/services/carriers/chronopostAdapter');

const CHRONO_ACCOUNT = {
  carrierCode: 'chronopost',
  accountCode: 'principal',
  credentials: { account_number: '34751303', password: 'secret' },
  settings: {
    sender: { name: 'SAS EMC', address: '1 rue de test', zipcode: '34170', city: 'Castelnau-le-Lez', country: 'FR', phone: '0467000000' }
  }
};
// Commande 1262992, relevée le 23/09/2026 : Chrono Relais, point 854AF.
const POINT_854AF = { id: '854AF', city: 'BRON', name: 'PANIER D ORIENT', address: '123 AVENUE PIERRE BROSSOLETTE',
  country: 'FR', network: 'chronopost', service: 'chronopost_relais', postcode: '69500' };
const CHRONO_RECEIVER = {
  name: 'Jean Dupont', first_name: 'Jean', last_name: 'Dupont', company: null,
  address: '12 rue de la République', address_2: 'Bât. B', postcode: '69003', city: 'Lyon', country: 'FR',
  phone: null, billing_phone: '+330625565659', email: 'jean@example.com'
};
// Le 25/09/2026 est un vendredi, le 24 un jeudi (midi à Paris).
const VENDREDI = new Date('2026-09-25T10:00:00Z');
const JEUDI = new Date('2026-09-24T10:00:00Z');

const chronoXml = (over = {}) => chrono.buildLabelPayload({
  orderNumber: '1262992', receiver: CHRONO_RECEIVER, account: CHRONO_ACCOUNT, weightGrams: 480,
  options: { deliveryMode: 'relais', relayPoint: POINT_854AF }, now: JEUDI, ...over
});
const chronoProduit = (mode, pays, relayCountry) => {
  try {
    return chrono.resolveDestination({
      receiver: { country: pays }, orderNumber: '1',
      options: { deliveryMode: mode, relayPoint: relayCountry ? { country: relayCountry } : null }
    }).productCode;
  } catch (e) { return null; }
};

test('code produit : mode × pays, le pays du POINT en relais et en 2Shop', () => {
  assert.strictEqual(chronoProduit('relais', 'FR', 'FR'), '86');
  assert.strictEqual(chronoProduit('domicile', 'FR'), '01');
  assert.strictEqual(chronoProduit('2shop', 'FR', 'FR'), '5X');
  // « 2Shop 2 à 4 jours ouvrés » couvre aussi l'Allemagne et l'Italie.
  assert.strictEqual(chronoProduit('2shop', 'FR', 'DE'), '6B');
  assert.strictEqual(chronoProduit('2shop', 'FR', 'IT'), '6B');
  assert.strictEqual(chronoProduit('express', 'BE'), '17');
  assert.strictEqual(chronoProduit('express', 'AT'), '17');
});

test('refus clairs : Express hors UE (pas de douane), relais hors France, mode inconnu', () => {
  assert.strictEqual(chronoProduit('express', 'CH'), null);
  assert.strictEqual(chronoProduit('express', 'GB'), null);
  assert.strictEqual(chronoProduit('relais', 'FR', 'BE'), null);
  assert.strictEqual(chronoProduit('domicile', 'DE'), null);
  assert.ok(/n'existe pas/.test(refusDe(() => chrono.resolveDestination({ receiver: {}, options: { deliveryMode: 'fret' }, orderNumber: '1' }))));
});

test('samedi : le vendredi par défaut, jamais les autres jours sans l\'interrupteur', () => {
  assert.strictEqual(chrono.livraisonSamedi('86', undefined, VENDREDI), true);
  assert.strictEqual(chrono.livraisonSamedi('01', undefined, VENDREDI), true);
  assert.strictEqual(chrono.livraisonSamedi('86', undefined, JEUDI), false);
});

test('samedi : l\'interrupteur du packing prime, dans les deux sens', () => {
  // Jeudi soir, colis Chronopost qui partent le lendemain : coché à la main.
  assert.strictEqual(chrono.livraisonSamedi('01', true, JEUDI), true);
  // Vendredi, décoché.
  assert.strictEqual(chrono.livraisonSamedi('86', false, VENDREDI), false);
});

test('samedi : jamais pour 2Shop ni Express, même coché', () => {
  for (const p of ['5X', '6B', '17']) assert.strictEqual(chrono.livraisonSamedi(p, true, VENDREDI), false, p);
});

test('le code service de la requête suit l\'interrupteur', () => {
  assert.ok(/<service>6<\/service>/.test(chronoXml({ now: VENDREDI }).xml));
  assert.ok(/<service>0<\/service>/.test(chronoXml({ now: VENDREDI, options: { deliveryMode: 'relais', relayPoint: POINT_854AF, saturdayDelivery: false } }).xml));
  assert.ok(/<service>6<\/service>/.test(chronoXml({ options: { deliveryMode: 'relais', relayPoint: POINT_854AF, saturdayDelivery: true } }).xml));
  assert.ok(/<service>0<\/service>/.test(chronoXml().xml));
});

test('2Shop Europe : service 337 jusqu\'à 3 kg, 338 au-delà', () => {
  const de = { ...POINT_854AF, country: 'DE', id: '0389B', service: 'chronopost_2shop_europe' };
  assert.strictEqual(chronoXml({ options: { deliveryMode: '2shop', relayPoint: de } }).service, '337');
  assert.strictEqual(chronoXml({ weightGrams: 3200, options: { deliveryMode: '2shop', relayPoint: de } }).service, '338');
});

test('le jour se lit en heure de Paris : vendredi 23 h 30 UTC, c\'est déjà samedi', () => {
  assert.strictEqual(chrono.instantParis(new Date('2026-09-25T22:30:00Z')).jour, 6);
  assert.strictEqual(chrono.instantParis(new Date('2026-09-25T21:30:00Z')).jour, 5);
});

test('relais : le point est désigné par recipientRef, à son adresse, son nom en premier', () => {
  const { xml } = chronoXml();
  assert.ok(xml.includes('<recipientRef>854AF</recipientRef>'));
  assert.ok(xml.includes('<shipperRef>1262992</shipperRef>'));
  assert.ok(xml.includes('<recipientName>PANIER D ORIENT</recipientName>'));
  assert.ok(xml.includes('<recipientName2>Jean Dupont</recipientName2>'));
  assert.ok(xml.includes('<recipientAdress1>123 AVENUE PIERRE BROSSOLETTE</recipientAdress1>'));
  assert.ok(xml.includes('<recipientAdress2></recipientAdress2>'));
  assert.ok(xml.includes('<recipientZipCode>69500</recipientZipCode>'));
  assert.ok(xml.includes('<productCode>86</productCode>'));
});

test('domicile : adresse du client, accents retirés, complément gardé', () => {
  const { xml } = chronoXml({ options: { deliveryMode: 'domicile' } });
  assert.ok(xml.includes('<recipientRef>1262992</recipientRef>'));
  assert.ok(xml.includes('<recipientAdress1>12 rue de la Republique</recipientAdress1>'), xml);
  assert.ok(xml.includes('<recipientAdress2>Bat. B</recipientAdress2>'));
  assert.ok(xml.includes('<productCode>01</productCode>'));
});

test('requête : identifiants, poids en kg, ordre du schéma, XML échappé', () => {
  const { xml } = chronoXml({ receiver: { ...CHRONO_RECEIVER, first_name: 'Durand & Fils' } });
  assert.ok(xml.includes('<accountNumber>34751303</accountNumber>'));
  assert.ok(xml.includes('<password>secret</password>'));
  assert.ok(xml.includes('<weight>0.480</weight><weightUnit>KGM</weightUnit>'));
  assert.ok(xml.includes('<numberOfParcel>1</numberOfParcel>'));
  assert.ok(xml.includes('<mode>Z2D</mode>'), 'ZPL 203 dpi par défaut');
  assert.ok(xml.includes('Durand et Fils'));
  // xs:sequence : l'en-tête avant l'expéditeur, le colis avant ses paramètres.
  const ordre = ['headerValue', 'shipperValue', 'customerValue', 'recipientValue', 'refValue', 'skybillValue', 'skybillParamsValue', '<password>', 'numberOfParcel']
    .map(t => xml.indexOf(t));
  assert.deepStrictEqual([...ordre].sort((a, b) => a - b), ordre);
});

test('téléphone : +33 et +330 ramenés au national, étranger en 00', () => {
  assert.deepStrictEqual(chrono.normaliserTelephone('+330625565659', 'FR'), { phone: '0625565659', mobile: '0625565659' });
  assert.deepStrictEqual(chrono.normaliserTelephone('+33781433869', 'FR'), { phone: '0781433869', mobile: '0781433869' });
  assert.deepStrictEqual(chrono.normaliserTelephone('04 67 00 00 00', 'FR'), { phone: '0467000000', mobile: '' });
  assert.deepStrictEqual(chrono.normaliserTelephone('+32477204838', 'BE'), { phone: '0032477204838', mobile: '0032477204838' });
});

test('point relais : réseau, format et pays contrôlés', () => {
  const r = (rp) => refusDe(() => chrono.assertRelayPoint(rp, '1'));
  assert.strictEqual(r(POINT_854AF), null);
  assert.ok(/fiche/.test(r(null)));
  assert.ok(/réseau/.test(r({ ...POINT_854AF, network: 'mondial_relay' })));
  assert.ok(/5 lettres/.test(r({ ...POINT_854AF, id: '022112' })));
  assert.ok(/pays/.test(r({ ...POINT_854AF, country: '' })));
});

test('Chronopost : relais et 2Shop exigent un point, domicile et Express non', () => {
  assert.strictEqual(chrono.requiresRelayPoint('relais'), true);
  assert.strictEqual(chrono.requiresRelayPoint('2shop'), true);
  assert.strictEqual(chrono.requiresRelayPoint('domicile'), false);
  assert.strictEqual(chrono.requiresRelayPoint('express'), false);
  assert.deepStrictEqual(chrono.deliveryModes.map(m => m.code), ['relais', 'domicile', '2shop', 'express']);
});

test('interrupteur samedi : proposé pour Chrono 13 et Chrono Relais seulement', () => {
  assert.strictEqual(chrono.supportsSaturdayDelivery('relais'), true);
  assert.strictEqual(chrono.supportsSaturdayDelivery('domicile'), true);
  assert.strictEqual(chrono.supportsSaturdayDelivery('2shop'), false);
  assert.strictEqual(chrono.supportsSaturdayDelivery('express'), false);
  // Les autres transporteurs ne le déclarent pas : jamais d'interrupteur.
  for (const code of ['laposte', 'mondial_relay', 'colissimo', 'interne']) {
    assert.strictEqual(typeof getAdapter(code).supportsSaturdayDelivery, 'undefined', code);
  }
});

test('Chronopost : nom de fichier, bordereau local, non annulable avec la raison', () => {
  assert.strictEqual(chrono.labelFileName('1262992'), 'chronopost_1262992.pdf');
  assert.strictEqual(chrono.depositSlip.kind, 'local');
  assert.strictEqual(supportsDepositSlip(chrono), true);
  assert.strictEqual(chrono.cancelWindow({}).cancellable, false);
  assert.ok(/espace Chronopost Pro/.test(chrono.cancelWindow({}).reason));
});

// Échanges SOAP simulés, en série derrière ceux de Colissimo.
const soap = (retour, op = 'shippingMultiParcelWithReservationV3Response') =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>`
  + `<ns1:${op} xmlns:ns1="http://cxf.shipping.soap.chronopost.fr/"><return>${retour}</return></ns1:${op}>`
  + `</soap:Body></soap:Envelope>`;
let chronoAppels = [];
const simulerChrono = (...reponses) => {
  chronoAppels = [];
  axiosModule.post = async (url, body) => {
    chronoAppels.push({ url, body });
    const [status, data] = reponses.shift();
    return { status, headers: { 'content-type': 'text/xml' }, data };
  };
};
const chronoEntree = (over = {}) => ({
  orderNumber: '1262992', receiver: CHRONO_RECEIVER, account: CHRONO_ACCOUNT, weightGrams: 480,
  options: { deliveryMode: 'relais', relayPoint: POINT_854AF, saturdayDelivery: true }, ...over
});

// Début et fin d'une vraie étiquette ZPL Chronopost (imprimée par BMS, 03/2026).
const ZPL_CHRONO = '^XA\n^FO10 ,48 ^GB780,655,3 ^FS\n'
  + '^FO190,1160^ARN,20,20^FD0093 600X R583 9766 6061 3349 901F^FS\n'
  + '^LRY^FO585,48^GB100,385,205,^FS^LRN\n^XZ\n';

testEnSerie('Chronopost : réservation puis ZPL, numéro de colis, samedi enregistré, libellé BMS', async () => {
  simulerChrono(
    [200, soap('<errorCode>0</errorCode><reservationNumber>R123</reservationNumber><resultParcelValue><skybillNumber>XS486204123FR</skybillNumber></resultParcelValue>')],
    [200, soap(`<errorCode>0</errorCode><skybill>${Buffer.from(ZPL_CHRONO).toString('base64')}</skybill>`, 'getReservedSkybillWithTypeAndModeResponse')]
  );
  const r = await chrono.createLabel(chronoEntree());
  assert.ok(chronoAppels[1].body.includes('<mode>Z2D</mode>'), 'le PDF est relu dans le mode de création');
  // Le ZPL part tel quel : c'est déjà l'étiquette du rouleau.
  assert.strictEqual(Buffer.from(r.pdfBase64, 'base64').toString(), ZPL_CHRONO);
  assert.strictEqual(chronoAppels.length, 2);
  assert.ok(chronoAppels[0].body.includes('shippingMultiParcelWithReservationV3'));
  assert.ok(chronoAppels[1].body.includes('<reservationNumber>R123</reservationNumber>'));
  assert.strictEqual(r.trackingNumber, 'XS486204123FR');
  assert.strictEqual(r.carrierOrderId, 'R123');
  assert.strictEqual(r.methodCode, '86-SAMEDI');
  assert.strictEqual(r.bmsShipmentTitle, 'Chrono Relais FR - Livraison en point relais en France');
});

testEnSerie('Chronopost en PDF thermique (THE) : ramené sur un vrai 10 × 15', async () => {
  simulerChrono(
    [200, soap('<errorCode>0</errorCode><reservationNumber>R124</reservationNumber><resultParcelValue><skybillNumber>XS2FR</skybillNumber></resultParcelValue>')],
    [200, soap(`<errorCode>0</errorCode><skybill>${VRAI_PDF.toString('base64')}</skybill>`, 'x')]
  );
  const r = await chrono.createLabel(chronoEntree({ account: { ...CHRONO_ACCOUNT, settings: { ...CHRONO_ACCOUNT.settings, output_format: 'THE' } } }));
  const page = (await PDFDocument.load(Buffer.from(r.pdfBase64, 'base64'))).getPage(0);
  assert.ok(Math.abs(page.getWidth() - 283.46) < 0.1 && Math.abs(page.getHeight() - 425.2) < 0.1, 'pas un 10 x 15');
});

testEnSerie('ZPL : le n° de commande est ajouté juste avant ^XZ, le reste intact', async () => {
  const { stampOrderNumber, estZpl } = require('../src/services/carriers/labelPdf');
  const sortie = Buffer.from(await stampOrderNumber(Buffer.from(ZPL_CHRONO).toString('base64'), '1263675'), 'base64').toString();
  assert.ok(sortie.startsWith(ZPL_CHRONO.slice(0, ZPL_CHRONO.lastIndexOf('^XZ'))));
  assert.ok(sortie.includes('^FO30,1162^A0N,22,22^FD#1263675^FS'));
  assert.ok(sortie.trimEnd().endsWith('^XZ'));
  assert.strictEqual(estZpl(Buffer.from(ZPL_CHRONO)), true);
  assert.strictEqual(estZpl(VRAI_PDF), false);
});

testEnSerie('Chronopost : 2Shop France, libellé 2Shop Direct, pas de samedi', async () => {
  simulerChrono(
    [200, soap('<errorCode>0</errorCode><reservationNumber>R9</reservationNumber><resultParcelValue><skybillNumber>XR1FR</skybillNumber></resultParcelValue>')],
    [200, soap(`<errorCode>0</errorCode><skybill>${VRAI_PDF.toString('base64')}</skybill>`, 'x')]
  );
  const r = await chrono.createLabel(chronoEntree({
    options: { deliveryMode: '2shop', relayPoint: { ...POINT_854AF, service: 'chronopost_2shop' }, saturdayDelivery: true }
  }));
  assert.strictEqual(r.methodCode, '5X');
  assert.strictEqual(r.bmsShipmentTitle, 'Chrono 2 Shop Direct - 2Shop Direct');
  assert.ok(chronoAppels[0].body.includes('<service>0</service>'));
});

testEnSerie('Chronopost : refus métier rendu au packing, avec son code', async () => {
  simulerChrono([200, soap('<errorCode>33</errorCode><errorMessage>Code postal et ville incohérents</errorMessage>')]);
  await assert.rejects(chrono.createLabel(chronoEntree()), (e) => {
    assert.strictEqual(e.statusCode, 400);
    assert.ok(!e.authFailure);
    assert.ok(/incohérents \(code 33\)/.test(e.userMessage), e.userMessage);
    return true;
  });
  assert.strictEqual(chronoAppels.length, 1, 'aucun second appel après un refus');
});

testEnSerie('Chronopost : refus d\'identifiants = 401, NE RÉESSAYEZ PAS', async () => {
  simulerChrono([200, soap('<errorCode>3</errorCode><errorMessage>Erreur d\'authentification</errorMessage>')]);
  await assert.rejects(chrono.createLabel(chronoEntree()), (e) => {
    assert.strictEqual(e.statusCode, 401);
    assert.ok(chrono.estRefusIdentifiants(e));
    assert.ok(/NE RÉESSAYEZ PAS/.test(e.userMessage));
    return true;
  });
});

testEnSerie('Chronopost : faute SOAP lue et rendue, pas une page d\'erreur opaque', async () => {
  simulerChrono([500, '<soap:Envelope><soap:Body><soap:Fault><faultcode>soap:Client</faultcode><faultstring>Unmarshalling Error: shipHour</faultstring></soap:Fault></soap:Body></soap:Envelope>']);
  await assert.rejects(chrono.createLabel(chronoEntree()), (e) => {
    assert.strictEqual(e.statusCode, 400);
    assert.ok(/Unmarshalling Error/.test(e.userMessage));
    return true;
  });
});

testEnSerie('Chronopost : colis créé mais PDF perdu — le message donne le numéro et interdit de réessayer', async () => {
  simulerChrono(
    [200, soap('<errorCode>0</errorCode><reservationNumber>R1</reservationNumber><resultParcelValue><skybillNumber>XS1FR</skybillNumber></resultParcelValue>')],
    [503, 'Service Unavailable']
  );
  await assert.rejects(chrono.createLabel(chronoEntree()), (e) => {
    assert.ok(/XS1FR/.test(e.userMessage) && /second colis/.test(e.userMessage), e.userMessage);
    return true;
  });
});

testEnSerie('Chronopost : annulation, et refus rendu avec le message de Chronopost', async () => {
  const label = { tracking_number: 'XS1FR' };
  simulerChrono([200, soap('<errorCode>0</errorCode><statusCode>0</statusCode>', 'cancelSkybillResponse')]);
  const r = await chrono.cancelLabel({ label, account: CHRONO_ACCOUNT });
  assert.strictEqual(r.errorCode, '0');
  assert.ok(chronoAppels[0].url.includes('TrackingServiceWS'));
  assert.ok(chronoAppels[0].body.includes('<skybillNumber>XS1FR</skybillNumber>'));

  // Réponse réelle du 25/09/2026, sur un colis jamais déposé.
  simulerChrono([200, soap("<errorCode>3</errorCode><errorMessage>the parcel isn't candidate to cancel</errorMessage>", 'cancelSkybillResponse')]);
  await assert.rejects(chrono.cancelLabel({ label, account: CHRONO_ACCOUNT }), /code 3 : the parcel isn't candidate to cancel/);
});

testEnSerie('Chronopost : format inconnu refusé avant tout appel', async () => {
  simulerChrono();
  await assert.rejects(
    chrono.createLabel(chronoEntree({ account: { ...CHRONO_ACCOUNT, settings: { ...CHRONO_ACCOUNT.settings, output_format: 'XML' } } })),
    /inconnu/
  );
  assert.strictEqual(chronoAppels.length, 0);
});

serie = serie.then(() => { axiosModule.post = postReel; });

Promise.all(pending).then(() => {
  console.log(failures === 0 ? '\nTous les tests passent.' : `\n${failures} test(s) en échec.`);
  process.exit(failures === 0 ? 0 : 1);
});
