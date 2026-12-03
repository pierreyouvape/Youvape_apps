/**
 * Factures et avoirs fournisseur : enregistrement, relecture, règlements.
 *
 * Deux choses s'écrivent ici et nulle part ailleurs :
 *
 * • L'ANALYSE GELÉE. Les quantités et prix ATTENDUS sont recopiés dans
 *   `supplier_document_lines` au moment du contrôle. La commande BMS bouge dès
 *   qu'on la corrige — sur S311485, la ligne litigieuse était déjà passée de 8
 *   à 7 avant qu'on la regarde — et une preuve qui s'efface quand on corrige ne
 *   prouve rien. Relire un document, c'est relire ce qui a été constaté, pas
 *   rejouer la comparaison.
 *
 * • LES RÈGLEMENTS, qui ne se déduisent jamais du document. Un relevé Amex
 *   solde plusieurs factures et un avoir d'un coup ; une facture se règle en
 *   deux fois. Le reste à payer se calcule (vue `supplier_document_balances`),
 *   il ne se stocke pas.
 */

const pool = require('../config/database');
const supplierRefModel = require('./supplierRefModel');
const bmsApiModel = require('./bmsApiModel');
const supplierVoucherModel = require('./supplierVoucherModel');
const { piecesSoldeesSql } = require('./orderLifecycleModel');

const VALID_STATUSES = ['to_check', 'checked', 'disputed', 'archived'];
const VALID_METHODS = ['cb', 'amex', 'virement', 'prelevement', 'avoir', 'especes', 'cheque', 'autre'];

/** Ce document est-il déjà enregistré pour ce fournisseur ? */
async function findExisting(supplierId, number, db = pool) {
  if (!supplierId || !number) return null;
  const { rows } = await db.query(
    `SELECT id, number, doc_type, doc_date, total_ttc, status, created_at
       FROM supplier_documents WHERE supplier_id = $1 AND number = $2`,
    [supplierId, number],
  );
  return rows[0] || null;
}

/**
 * Enregistre un document et son analyse, en une transaction.
 * Renvoie `{ duplicate: true, existing }` si ce numéro est déjà arrivé de ce
 * fournisseur : c'est le garde-fou contre le double dépôt, donc le double
 * paiement.
 */
/**
 * L'ÉCART DE TARIF D'UNE LIGNE, EN SQL — la même règle que l'écran de contrôle,
 * écrite une seule fois pour que la liste et le détail ne se contredisent plus.
 *
 * On retient le RÉSIDU après remise de pied, SAUF quand la facture ne compte pas
 * dans la même unité que la commande : un rapport de quantités ENTIER (un carton
 * de 5 contre 5 pièces) veut dire que le résidu compare un prix de carton à un
 * prix de pièce. C'est alors l'écart RÉEL de la ligne qui fait foi.
 *
 * Sans ça, la liste annonçait « tarif +21,46 € » sur V3/2026/37644 pendant que
 * la facture ouverte, elle, affichait +3,46 € — le vrai montant (02/10/2026).
 */
const ecartTarifSql = (a) => `
  CASE WHEN ${a}.net_gap IS NOT NULL
        AND ${a}.qty > 0 AND ${a}.expected_qty > 0 AND ${a}.qty <> ${a}.expected_qty
        AND round(GREATEST(${a}.qty, ${a}.expected_qty) / LEAST(${a}.qty, ${a}.expected_qty)) >= 2
        AND abs(GREATEST(${a}.qty, ${a}.expected_qty) / LEAST(${a}.qty, ${a}.expected_qty)
                - round(GREATEST(${a}.qty, ${a}.expected_qty) / LEAST(${a}.qty, ${a}.expected_qty))) < 0.01
       THEN ${a}.net_gap
       ELSE COALESCE(${a}.residual_gap_price, ${a}.gap_price, 0)
  END`;
const ECART_TARIF_SQL = ecartTarifSql('l');

/**
 * CE QU'UN AVOIR A DÉJÀ RENDU SUR UNE LIGNE DE FACTURE (alias `l` et `d`).
 *
 * La facture JoshNoa V3/2026/37644 surfacture de 3,46 € un concentré ; l'avoir
 * RV3/2026/02877 (« Extourne de : V3/2026/37644 ») rend ces 3,46 €. Le
 * re-contrôle ne confronte la facture qu'à la commande : l'écart revenait donc
 * à chaque clic, alors qu'il n'y avait plus rien à réclamer (05/10/2026).
 *
 * Un avoir compte pour une facture quand il la désigne (« Extourne de »), ou, à
 * défaut de désignation, quand il porte sur la même commande. Et seulement sur
 * la MÊME référence : un avoir sur un article n'éteint pas l'écart d'un autre.
 */
const AVOIR_DESIGNE_SQL = `
  c.doc_type = 'credit_note'
  AND c.supplier_id = d.supplier_id
  AND c.id <> d.id
  AND (c.analysis->>'correctsInvoice' = d.number
       OR (COALESCE(c.analysis->>'correctsInvoice', '') = ''
           AND EXISTS (SELECT 1 FROM supplier_document_orders co
                         JOIN supplier_document_orders dor ON dor.purchase_order_id = co.purchase_order_id
                        WHERE co.document_id = c.id AND dor.document_id = d.id)))`;

const AVOIR_SQL = `
  SELECT COALESCE(-SUM(cl.line_total_ht), 0) AS montant,
         string_agg(DISTINCT c.number, ', ') AS numeros
    FROM supplier_documents c
    JOIN supplier_document_lines cl ON cl.document_id = c.id
   WHERE ${AVOIR_DESIGNE_SQL}
     AND cl.supplier_sku = l.supplier_sku`;

/**
 * L'AVOIR SANS RÉFÉRENCE ARTICLE (alias `d`).
 *
 * JoshNoa rend parfois l'écart d'un bloc : l'avoir RV3/2026/02918 n'a qu'une
 * ligne « ERREUR DE FACTURATION » de 4,95 €, sans référence, pour les deux
 * bases Mix&Go surfacturées de V3/2026/38291 (3,70 + 1,25 €). Rien à rapprocher
 * article par article : l'écart restait affiché alors qu'il était rendu
 * (09/10/2026). Un tel avoir ne s'impute à aucune ligne en particulier — il
 * éteint les écarts de la facture seulement s'il les couvre TOUS.
 */
const AVOIR_GLOBAL_SQL = `
  SELECT COALESCE(-SUM(cl.line_total_ht), 0) AS montant,
         string_agg(DISTINCT c.number, ', ') AS numeros
    FROM supplier_documents c
    JOIN supplier_document_lines cl ON cl.document_id = c.id
   WHERE ${AVOIR_DESIGNE_SQL}
     AND cl.supplier_sku IS NULL
     AND COALESCE(cl.kind, '') <> 'shipping'`;

/**
 * Tout ce que la facture `d` a encore à réclamer, ligne par ligne — ou
 * seulement sur les lignes que `filtre` retient (alias `l2`).
 */
const ecartReclamableSql = (filtre = '') => `
  SELECT COALESCE(SUM(GREATEST(
           CASE WHEN l2.verdict IN ('price', 'qty_price') THEN ${ecartTarifSql('l2')}
                ELSE COALESCE(l2.net_gap, l2.gap, 0) END, 0)), 0)
    FROM supplier_document_lines l2
   WHERE l2.document_id = d.id
     AND l2.verdict IS NOT NULL
     AND l2.verdict NOT IN ('ok', 'free', 'discount', 'voucher', 'rounding', 'packaging', 'closed', 'not_received', 'other_invoice', 'shipping', 'credit')
     AND l2.material ${filtre}`;
const ECART_RECLAMABLE_SQL = ecartReclamableSql();

/**
 * LE BON DE RÉDUCTION PROMIS (alias `l` et `d`).
 *
 * GFC, LVP et CigAccess rendent parfois un écart de tarif sous forme de bon à
 * valoir sur la commande suivante, sans avoir : LVP F2610289037, 6,25 € HT pour
 * des Dojo facturés 4,95 € et 3,05 € au lieu de 4,60 € et 2,90 €. Le bon est
 * saisi sur la facture fautive ; il éteint les écarts qu'il vise dès qu'il les
 * couvre, comme un avoir — qu'il ait déjà été déduit d'une commande ou non.
 *
 * Un bon qui nomme ses références n'éteint que leurs écarts ; un bon sans
 * référence, seulement s'il couvre tout ce que les bons nominatifs laissent à
 * réclamer (cf. RESTE_APRES_BONS_NOMINATIFS_SQL).
 */
/**
 * Ce qui reste à réclamer une fois retirées les lignes qu'un bon NOMINATIF
 * couvre déjà. C'est à ce reste — et non au réclamable entier — qu'un bon sans
 * référence doit suffire. GFC F2610426675 : un bon de 40,65 € pour six écarts de
 * tarif (34,14 €), un second de 40,62 € sans référence pour l'An RTA facturé
 * sans être livré (33,85 €). Comparé aux 67,99 € de toute la facture, le second
 * n'éteignait rien, et la pièce restait « à réclamer » alors qu'elle l'était.
 */
const RESTE_APRES_BONS_NOMINATIFS_SQL = ecartReclamableSql(`
     AND NOT EXISTS (
       SELECT 1 FROM supplier_vouchers v2
        WHERE v2.source_document_id = d.id
          AND cardinality(v2.covered_refs) > 0
          AND l2.supplier_sku = ANY (v2.covered_refs)
          AND v2.amount_ht + 0.10 >= (
            SELECT COALESCE(SUM(GREATEST(
                     CASE WHEN l3.verdict IN ('price', 'qty_price') THEN ${ecartTarifSql('l3')}
                          ELSE COALESCE(l3.net_gap, l3.gap, 0) END, 0)), 0)
              FROM supplier_document_lines l3
             WHERE l3.document_id = d.id
               AND l3.material
               AND l3.verdict IS NOT NULL
               AND l3.verdict NOT IN ('ok', 'free', 'discount', 'voucher', 'rounding', 'packaging', 'closed', 'not_received', 'other_invoice', 'shipping', 'credit')
               AND l3.supplier_sku = ANY (v2.covered_refs)))`);

const BON_SQL = `(
  ((SELECT COALESCE(SUM(v.amount_ht), 0) FROM supplier_vouchers v
     WHERE v.source_document_id = d.id AND cardinality(v.covered_refs) = 0) > 0
   AND (SELECT COALESCE(SUM(v.amount_ht), 0) FROM supplier_vouchers v
         WHERE v.source_document_id = d.id AND cardinality(v.covered_refs) = 0) + 0.10
       >= (${RESTE_APRES_BONS_NOMINATIFS_SQL}))
  OR EXISTS (SELECT 1 FROM supplier_vouchers v
              WHERE v.source_document_id = d.id
                AND cardinality(v.covered_refs) > 0
                AND l.supplier_sku = ANY (v.covered_refs)
                AND v.amount_ht + 0.10 >= (${ecartReclamableSql('AND l2.supplier_sku = ANY (v.covered_refs)')})))`;

/** La ligne n'appelle plus de geste : l'avoir couvre son écart, au garde-fou d'arrondi près. */
const COMPENSEE_SQL = `((
  l.supplier_sku IS NOT NULL
  AND (SELECT montant FROM (${AVOIR_SQL}) av) > 0
  AND (SELECT montant FROM (${AVOIR_SQL}) av) + 0.10 >=
      CASE WHEN l.verdict IN ('price', 'qty_price') THEN ${ECART_TARIF_SQL} ELSE COALESCE(l.net_gap, l.gap, 0) END)
  OR (
  (SELECT montant FROM (${AVOIR_GLOBAL_SQL}) ag) > 0
  AND (SELECT montant FROM (${AVOIR_GLOBAL_SQL}) ag) + 0.10 >= (${ECART_RECLAMABLE_SQL}))
  OR ${BON_SQL})`;

/**
 * Gèle les lignes d'un document. Partagé par l'enregistrement et le re-contrôle,
 * pour que les deux ne divergent jamais.
 */
async function insertLines(client, documentId, lines) {
  let lineNo = 0;
  for (const l of lines || []) {
    lineNo += 1;
    await client.query(
      `INSERT INTO supplier_document_lines (
         document_id, line_no, supplier_sku, label, kind, qty, line_total_ht,
         product_id, expected_qty, expected_unit_price, verdict, material,
         gap_qty, gap_price, gap, effective_unit_cost,
         discount_share, net_gap, residual_gap_price, kit_note
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        documentId,
        lineNo,
        l.ref || null,
        l.label || null,
        ['product', 'shipping', 'discount', 'voucher', 'other'].includes(l.verdict) ? l.verdict : (l.kind || 'product'),
        // La part de CE document quand la ligne est partagée avec une autre
        // facture de la commande (cf. invoiceCompare, otherDocument).
        l.ownQty != null ? l.ownQty : (l.qtyInvoiced != null ? l.qtyInvoiced : l.qty),
        l.ownTotal != null ? l.ownTotal : (l.invoicedTotal != null ? l.invoicedTotal : l.lineTotalHt),
        l.productId || null,
        l.qtyOrdered != null ? l.qtyOrdered : null,
        l.expectedUnitPrice != null ? l.expectedUnitPrice : null,
        l.verdict || null,
        l.material || false,
        l.gapQty || 0,
        l.gapPrice || 0,
        l.gap || 0,
        l.effectiveUnitCost != null ? l.effectiveUnitCost : null,
        // L'écart réel de la ligne, remise de pied comprise, et ce qui reste
        // réclamable après imputation : sans eux, la facture archivée ne sait
        // plus distinguer un dépassement d'une remise encaissée au pied.
        l.discountShare || 0,
        l.netGap != null ? l.netGap : (l.gap || 0),
        l.residualGapPrice != null ? l.residualGapPrice : (l.gapPrice || 0),
        // Ce que la ligne doit à un pack découpé (cf. invoiceKits) : sans ça, la
        // facture rouverte montre un parfum que le PDF n'imprime nulle part.
        l.kitNote || null,
      ],
    );
  }
}

async function createDocument({ supplier, invoice, order, comparison, filePath, originalName, matchedBy, userId, vouchersUsed = [], status = 'to_check' }, db = pool) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      'SELECT id, number, doc_date, total_ttc, status FROM supplier_documents WHERE supplier_id = $1 AND number = $2',
      [supplier.id, invoice.number],
    );
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      return { duplicate: true, existing: existing.rows[0] };
    }

    const docRes = await client.query(
      `INSERT INTO supplier_documents (
         supplier_id, doc_type, number, doc_date, due_date, currency,
         total_ht, total_tva, total_ttc, stated_payment_method, order_ref_on_doc,
         status, file_path, analysis, created_by
       ) VALUES ($1,$2,$3,$4,$5,'EUR',$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        supplier.id,
        invoice.docType || (invoice.isProforma ? 'proforma' : 'invoice'),
        invoice.number,
        invoice.date,
        invoice.dueDate,
        invoice.totalHt,
        invoice.totalTva,
        invoice.totalTtc,
        // Libellé indicatif (VARCHAR(40)) : un libellé long, comme le
        // « Paiement 100% Sécurisé par … » d'e.tasty, bloquait tout le dépôt.
        invoice.statedPaymentMethod ? String(invoice.statedPaymentMethod).slice(0, 40) : null,
        invoice.orderRefOnDoc,
        status,
        filePath,
        comparison
          ? JSON.stringify({
              totals: comparison.totals,
              summary: comparison.summary,
              warnings: invoice.warnings || [],
              originalName,
              correctsInvoice: invoice.correctsInvoice || null,
              statedPayments: invoice.payments || [],
            })
          // `manual` : saisie à la main, sans PDF lu — rien à recontrôler.
          // La facture corrigée est gardée même sans commande : c'est elle qui
          // rattachera l'avoir quand la facture d'origine sera déposée.
          : JSON.stringify({
              warnings: invoice.warnings || [],
              originalName,
              ...(invoice.correctsInvoice ? { correctsInvoice: invoice.correctsInvoice } : {}),
              ...(invoice.manual ? { manual: true } : {}),
            }),
        userId || null,
      ],
    );
    const document = docRes.rows[0];

    // Les lignes, avec l'état de la commande FIGÉ à cet instant.
    const lines = comparison ? comparison.lines : (invoice.lines || []).map((l) => ({ ...l, verdict: null }));
    await insertLines(client, document.id, lines);

    if (order && order.id) {
      await client.query(
        `INSERT INTO supplier_document_orders (document_id, purchase_order_id, matched_by)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [document.id, order.id, matchedBy || 'reference'],
      );
    }

    // Les bons à valoir déduits de cette facture : ils ne le sont plus.
    if (vouchersUsed.length > 0) {
      await supplierVoucherModel.markConsumed(document.id, vouchersUsed.map((v) => v.id), client);
    }

    await client.query('COMMIT');
    return { duplicate: false, document };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Liste filtrable : fournisseur, état du contrôle, état du paiement, période. */
/**
 * Le ou les numéros de commande d'un document (alias `d`) : la référence BMS
 * des commandes rapprochées, sinon celle imprimée sur le document.
 */
const ORDER_REFS_SQL = `COALESCE(
  (SELECT string_agg(DISTINCT COALESCE(po.bms_reference, po.order_number), ', ')
     FROM supplier_document_orders o
     JOIN purchase_orders po ON po.id = o.purchase_order_id
    WHERE o.document_id = d.id),
  d.order_ref_on_doc)`;

async function listDocuments({ supplierId, status, paymentStatus, from, to, docType, search, limit = 100, offset = 0 } = {}, db = pool) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };

  if (supplierId) add('d.supplier_id = ?', supplierId);
  if (status) add('d.status = ?', status);
  if (docType) add('d.doc_type = ?', docType);
  if (from) add('d.doc_date >= ?', from);
  if (to) add('d.doc_date <= ?', to);
  if (paymentStatus) add('b.payment_status = ?', paymentStatus);
  // Recherche libre : le numéro de document ou le nom du fournisseur, c'est
  // par l'un ou l'autre qu'on cherche une facture qu'on a en main.
  if (search) {
    params.push(`%${String(search).trim()}%`);
    where.push(`(d.number ILIKE $${params.length} OR s.name ILIKE $${params.length}
                 OR d.order_ref_on_doc ILIKE $${params.length})`);
  }

  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT d.*, s.name AS supplier_name,
            b.paid_amount, b.remaining_amount, b.payment_status, b.effective_due_date,
            -- Ce qui APPELLE UN GESTE, pas tout ce qui n'est pas « ok ».
            --
            -- Comptés à tort jusqu'au 29/09/2026 : les lignes offertes (geste
            -- commercial, rien à faire), les remises de pied (retirées du
            -- tableau à la demande, elles n'auraient pas dû rester au décompte),
            -- les conditionnements et les arrondis. La facture e.tasty
            -- FA082519/2026, parfaitement conforme, annonçait « 18 différences » :
            -- ses 16 lignes offertes et ses 2 promotions.
            --
            -- La colonne material écarte au passage tout écart sous le seuil
            -- de 0,10 € : c'est le garde-fou d'arrondi, appliqué par le moteur.
            (SELECT count(*) FROM supplier_document_lines l
              WHERE l.document_id = d.id
                AND l.verdict IS NOT NULL
                AND l.verdict NOT IN ('ok', 'free', 'discount', 'voucher', 'rounding', 'packaging', 'closed', 'not_received', 'other_invoice', 'shipping', 'credit')
                AND l.material
                AND NOT ${COMPENSEE_SQL}) AS difference_count,
            -- Où en est la mise en stock de la ou des commandes rapprochées :
            -- 0 % tant que rien n'est arrivé, 100 % quand tout est rangé. Même
            -- lecture que le fil de vie (orderLifecycleModel), au pack près :
            -- une commande peut compter en packs, le stock compte en pièces.
            (SELECT COALESCE(SUM(poi.qty_ordered * COALESCE(poi.units_per_qty, 1)), 0)::int
               FROM supplier_document_orders o
               JOIN purchase_order_items poi ON poi.purchase_order_id = o.purchase_order_id
              WHERE o.document_id = d.id) AS units_ordered,
            (SELECT COALESCE(SUM(poi.units_received), 0)::int
               FROM supplier_document_orders o
               JOIN purchase_order_items poi ON poi.purchase_order_id = o.purchase_order_id
              WHERE o.document_id = d.id) AS units_received,
            -- Pièces soldées à la réception (cf. orderLifecycleModel) : plus
            -- attendues, elles ne doivent pas faire croire à un manque.
            --
            -- SAUF celles que la facture nous fait payer quand même : elles
            -- manquent ET sont dues, c'est un avoir à obtenir. Cigaccess
            -- FA129681 : 10 Grosse Fraise facturées, 9 reçues, la 10e notée
            -- « manquant » et la commande terminée — l'écran disait 100 %.
            -- Une fois l'avoir reçu (ligne compensée), plus rien n'est dû.
            GREATEST(
              (SELECT COALESCE(SUM(${piecesSoldeesSql('poi', 'po')}), 0)
                 FROM supplier_document_orders o
                 JOIN purchase_orders po ON po.id = o.purchase_order_id
                 JOIN purchase_order_items poi ON poi.purchase_order_id = o.purchase_order_id
                WHERE o.document_id = d.id)
              - (SELECT COALESCE(SUM(GREATEST(l.qty - l.expected_qty, 0)), 0)
                   FROM supplier_document_lines l
                  WHERE l.document_id = d.id
                    AND l.verdict IN ('qty', 'qty_price')
                    AND l.expected_qty IS NOT NULL
                    AND l.material
                    AND NOT ${COMPENSEE_SQL}),
              0)::int AS units_closed,
            -- Le tarif facturé est-il celui de la commande ? Une alerte, jamais
            -- un blocage : une facture au tarif différent se contrôle et se
            -- règle, elle demande seulement qu'on le sache avant de payer.
            --
            -- On ne retient que le RÉSIDU, comme le « réclamable » de l'écran de
            -- contrôle : ce qu'une remise de pied explique déjà a été accordé.
            (SELECT count(*)::int FROM supplier_document_lines l
              WHERE l.document_id = d.id
                AND l.verdict IN ('price', 'qty_price')
                AND l.material
                AND abs(${ECART_TARIF_SQL}) >= 0.10
                AND NOT ${COMPENSEE_SQL}) AS price_diff_count,
            (SELECT COALESCE(SUM(${ECART_TARIF_SQL}), 0)
               FROM supplier_document_lines l
              WHERE l.document_id = d.id
                AND l.verdict IN ('price', 'qty_price')
                AND l.material
                AND abs(${ECART_TARIF_SQL}) >= 0.10
                AND NOT ${COMPENSEE_SQL}) AS price_gap,
            -- Les trois dates que l'acheteur suit : quand il a commandé, quand
            -- le fournisseur a facturé, quand l'argent est parti.
            (SELECT min(po.order_date) FROM supplier_document_orders o
               JOIN purchase_orders po ON po.id = o.purchase_order_id
              WHERE o.document_id = d.id) AS order_date,
            ${ORDER_REFS_SQL} AS order_refs,
            (SELECT max(p.paid_at) FROM supplier_payment_allocations a
               JOIN supplier_payments p ON p.id = a.payment_id
              WHERE a.document_id = d.id) AS paid_at,
            -- Note du document et notes des règlements qui lui sont imputés
            -- (« payé par Castelnau » se saisit en référence du règlement) :
            -- lisibles depuis la liste, sans ouvrir le document.
            NULLIF(concat_ws(' · ', NULLIF(btrim(d.notes), ''),
              (SELECT string_agg(DISTINCT n, ' · ')
                 FROM supplier_payment_allocations a
                 JOIN supplier_payments p ON p.id = a.payment_id,
                      LATERAL unnest(ARRAY[NULLIF(btrim(p.reference), ''), NULLIF(btrim(p.notes), '')]) AS n
                WHERE a.document_id = d.id AND n IS NOT NULL)), '') AS note
       FROM supplier_documents d
       JOIN suppliers s ON s.id = d.supplier_id
       LEFT JOIN supplier_document_balances b ON b.document_id = d.id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY d.doc_date DESC, d.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return rows;
}

/** Document complet : lignes gelées, commandes liées, règlements imputés. */
async function getDocument(id, db = pool) {
  const { rows } = await db.query(
    `SELECT d.*, s.name AS supplier_name, s.email AS supplier_email, s.contact_name,
            b.paid_amount, b.remaining_amount, b.payment_status, b.effective_due_date
       FROM supplier_documents d
       JOIN suppliers s ON s.id = d.supplier_id
       LEFT JOIN supplier_document_balances b ON b.document_id = d.id
      WHERE d.id = $1`,
    [id],
  );
  const document = rows[0];
  if (!document) return null;

  const [lines, orders, payments, vouchers] = await Promise.all([
    db.query(
      `SELECT l.*, av.montant AS credited_amount,
              COALESCE(av.numeros, ag.numeros) AS credited_by,
              (l.verdict IS NOT NULL
               AND l.verdict NOT IN ('ok', 'free', 'discount', 'voucher', 'rounding', 'packaging', 'closed', 'not_received', 'other_invoice', 'shipping', 'credit')
               AND ${COMPENSEE_SQL}) AS compensee,
              -- Rendu par un bon promis plutôt que par un avoir : l'écran le dit.
              (av.numeros IS NULL AND ag.numeros IS NULL AND ${BON_SQL}) AS par_bon
         FROM supplier_document_lines l
         JOIN supplier_documents d ON d.id = l.document_id
         LEFT JOIN LATERAL (${AVOIR_SQL}) av ON true
         LEFT JOIN LATERAL (${AVOIR_GLOBAL_SQL}) ag ON true
        WHERE l.document_id = $1
        ORDER BY l.line_no`,
      [id],
    ),
    db.query(
      `SELECT po.id, po.bms_po_id, po.bms_reference, po.order_number, po.order_date, po.total_amount, o.matched_by
         FROM supplier_document_orders o
         JOIN purchase_orders po ON po.id = o.purchase_order_id
        WHERE o.document_id = $1`,
      [id],
    ),
    db.query(
      `SELECT p.id, p.method, p.paid_at, p.amount AS payment_amount, p.reference, a.amount AS allocated,
              -- Un règlement groupé : le corriger ici le corrige pour toutes
              -- ses factures, et l'écran doit le dire avant.
              (SELECT count(*) FROM supplier_payment_allocations a2 WHERE a2.payment_id = p.id)::int AS document_count
         FROM supplier_payment_allocations a
         JOIN supplier_payments p ON p.id = a.payment_id
        WHERE a.document_id = $1
        ORDER BY p.paid_at`,
      [id],
    ),
    // Les bons nés de cette facture, et ceux qu'elle a consommés.
    supplierVoucherModel.listForDocument(id, db),
  ]);

  // Une ligne compensée par un avoir — ou par un bon promis — garde son constat
  // d'origine, mais ne demande plus rien : on la présente comme telle.
  const lignes = lines.rows.map(({ compensee, par_bon: parBon, ...l }) => (compensee
    ? { ...l, original_verdict: l.verdict, verdict: parBon ? 'voucher_credited' : 'credited', material: false }
    : l));

  return { ...document, lines: lignes, orders: orders.rows, payments: payments.rows, vouchers };
}

async function updateStatus(id, status, db = pool) {
  if (!VALID_STATUSES.includes(status)) throw new Error(`Statut inconnu : ${status}`);
  const { rows } = await db.query(
    'UPDATE supplier_documents SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
    [id, status],
  );
  return rows[0] || null;
}

/**
 * Enregistre un règlement et ce qu'il solde, en une transaction.
 * `allocations` : [{ documentId, amount }] — montants SIGNÉS, négatifs pour un
 * avoir venant en déduction du règlement.
 */
async function createPayment({ supplierId, method, paidAt, amount, reference, notes, allocations = [], userId }, db = pool) {
  if (!VALID_METHODS.includes(method)) throw new Error(`Moyen de paiement inconnu : ${method}`);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO supplier_payments (supplier_id, method, paid_at, amount, reference, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [supplierId, method, paidAt, amount, reference || null, notes || null, userId || null],
    );
    const payment = rows[0];

    for (const a of allocations) {
      await client.query(
        `INSERT INTO supplier_payment_allocations (payment_id, document_id, amount)
         VALUES ($1,$2,$3)
         ON CONFLICT (payment_id, document_id) DO UPDATE SET amount = EXCLUDED.amount`,
        [payment.id, a.documentId, a.amount],
      );
    }

    await client.query('COMMIT');
    return payment;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Supprime un règlement, et avec lui ce qu'il soldait.
 *
 * Rien d'autre à défaire : les imputations partent en CASCADE, et le solde d'une
 * facture n'est pas une colonne mais une vue (`supplier_document_balances`) —
 * les factures que ce règlement couvrait redeviennent dues à la lecture
 * suivante, sans écriture ni rattrapage.
 *
 * On rend la liste de ce qu'il couvrait AVANT de le supprimer, pour que l'écran
 * puisse le dire. « Ce règlement soldait trois factures » n'est pas une
 * information qu'on découvre après coup.
 */
async function deletePayment(id, db = pool) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: documents } = await client.query(
      `SELECT d.id, d.number, d.doc_type, a.amount
         FROM supplier_payment_allocations a
         JOIN supplier_documents d ON d.id = a.document_id
        WHERE a.payment_id = $1
        ORDER BY d.doc_date, d.id`,
      [id],
    );
    const { rows } = await client.query(
      'DELETE FROM supplier_payments WHERE id = $1 RETURNING *',
      [id],
    );
    await client.query('COMMIT');
    return rows[0] ? { ...rows[0], documents } : null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Corrige un règlement saisi de travers : sa date, son moyen, sa référence.
 *
 * Il fallait le supprimer et le ressaisir, ou passer par la base (Etasty
 * #FA086156/2026 : Amex daté du jour de la facture au lieu du 19/11/2026).
 *
 * Le MONTANT ne se corrige pas ici : il est réparti entre les factures qu'il
 * solde, et le changer seul laisserait un « non imputé » ou une facture
 * sur-réglée. Un montant faux se défait (suppression) et se ressaisit.
 */
async function updatePayment(id, { method, paidAt, reference }, db = pool) {
  if (method !== undefined && !VALID_METHODS.includes(method)) throw new Error(`Moyen de paiement inconnu : ${method}`);
  if (paidAt !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(paidAt))) throw new Error(`Date invalide : ${paidAt}`);
  const { rows } = await db.query(
    `UPDATE supplier_payments
        SET method     = COALESCE($2, method),
            paid_at    = COALESCE($3::date, paid_at),
            reference  = CASE WHEN $4::boolean THEN NULLIF(btrim($5), '') ELSE reference END,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
    [id, method ?? null, paidAt ?? null, reference !== undefined, reference ?? null],
  );
  return rows[0] || null;
}

/**
 * Redate en masse les règlements imputés à des documents (case cochée sur des
 * factures déjà payées, liste Factures). Seule la date bouge : moyen,
 * référence et montant restent. Un règlement groupé porte une seule date —
 * il se redate donc pour TOUTES ses factures, y compris celles qui n'étaient
 * pas cochées ; on les renvoie pour que l'écran le dise.
 */
async function redatePaymentsOfDocuments(documentIds, paidAt, db = pool) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paidAt))) throw new Error(`Date invalide : ${paidAt}`);
  const ids = [...new Set((documentIds || []).map((x) => parseInt(x, 10)).filter(Number.isInteger))];
  if (ids.length === 0) throw new Error('Aucun document sélectionné');
  const { rows } = await db.query(
    `WITH cibles AS (
       SELECT DISTINCT a.payment_id FROM supplier_payment_allocations a
        WHERE a.document_id = ANY($1::int[])
     ), maj AS (
       UPDATE supplier_payments p
          SET paid_at = $2::date, updated_at = CURRENT_TIMESTAMP
        WHERE p.id IN (SELECT payment_id FROM cibles)
        RETURNING p.id
     )
     SELECT (SELECT count(*) FROM maj)::int AS payments,
            (SELECT count(DISTINCT a.document_id) FROM supplier_payment_allocations a
              WHERE a.payment_id IN (SELECT id FROM maj))::int AS documents,
            (SELECT COALESCE(array_agg(DISTINCT d.number), '{}') FROM supplier_payment_allocations a
               JOIN supplier_documents d ON d.id = a.document_id
              WHERE a.payment_id IN (SELECT id FROM maj)
                AND NOT (a.document_id = ANY($1::int[]))) AS also_redated`,
    [ids, paidAt],
  );
  return rows[0];
}

/** Règlements d'un fournisseur, avec ce que chacun solde. */
async function listPayments({ supplierId, method, from, to, limit = 100 } = {}, db = pool) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (supplierId) add('p.supplier_id = ?', supplierId);
  if (method) add('p.method = ?', method);
  if (from) add('p.paid_at >= ?', from);
  if (to) add('p.paid_at <= ?', to);
  params.push(limit);

  const { rows } = await db.query(
    `SELECT p.*, s.name AS supplier_name,
            COALESCE(SUM(a.amount), 0) AS allocated_amount,
            p.amount - COALESCE(SUM(a.amount), 0) AS unallocated_amount,
            count(a.document_id) AS document_count,
            -- Les numéros eux-mêmes, pas seulement leur nombre : « 1 document »
            -- ne dit pas lequel, et c'est justement ce qu'on cherche en relisant
            -- un relevé Amex qui solde six factures.
            string_agg(d.number, ', ' ORDER BY d.doc_date) AS document_numbers,
            -- Et les commandes qu'elles concernent : c'est souvent par elles
            -- qu'on remonte d'un relevé bancaire à un achat.
            (SELECT string_agg(DISTINCT ref, ', ')
               FROM supplier_payment_allocations a2
               JOIN supplier_documents d ON d.id = a2.document_id
               CROSS JOIN LATERAL (SELECT ${ORDER_REFS_SQL} AS ref) r
              WHERE a2.payment_id = p.id) AS order_refs,
            -- Un règlement qui ne solde que des avoirs n'est pas un paiement :
            -- c'est un avoir qu'on consomme. L'écran doit pouvoir le dire.
            count(*) FILTER (WHERE d.doc_type = 'credit_note') AS credit_note_count,
            -- LA TVA QUE CE RÈGLEMENT A PAYÉE : celle des factures qu'il solde,
            -- au PRORATA de ce qu'il en solde. Un acompte sur une facture ne
            -- paie pas toute sa TVA, et un règlement groupé en paie plusieurs.
            -- Les avoirs viennent en déduction d'eux-mêmes : montant imputé et
            -- TVA sont négatifs tous les deux.
            COALESCE(round(SUM(
              CASE WHEN d.total_tva IS NULL OR d.total_ttc IS NULL OR d.total_ttc = 0 THEN 0
                   ELSE a.amount / d.total_ttc * d.total_tva END
            ), 2), 0) AS vat_amount,
            -- Ce qu'on ne sait pas, dit à voix haute : une facture sans total de
            -- TVA lisible ferait silencieusement baisser le total ci-dessus.
            count(*) FILTER (WHERE a.document_id IS NOT NULL AND d.total_tva IS NULL) AS vat_unknown_count
       FROM supplier_payments p
       JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN supplier_payment_allocations a ON a.payment_id = p.id
       LEFT JOIN supplier_documents d ON d.id = a.document_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      GROUP BY p.id, s.name
      ORDER BY p.paid_at DESC, p.id DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/** Documents restant à régler : ce qu'on doit, et depuis quand. */
async function listUnpaid({ supplierId } = {}, db = pool) {
  const params = [];
  let filter = '';
  if (supplierId) { params.push(supplierId); filter = ` AND d.supplier_id = $${params.length}`; }
  const { rows } = await db.query(
    `SELECT b.*, s.name AS supplier_name, d.doc_type, d.status,
            ${ORDER_REFS_SQL} AS order_refs,
            (CURRENT_DATE - b.effective_due_date) AS days_overdue,
            -- La TVA que porte ce qui RESTE dû. Sur une facture intacte c'est
            -- toute sa TVA ; sur une facture réglée à moitié, la moitié. NULL
            -- quand le document ne porte pas de total de TVA lisible : l'écran
            -- doit pouvoir écrire « — » plutôt qu'un zéro qui ferait nombre.
            CASE WHEN d.total_tva IS NULL OR d.total_ttc IS NULL OR d.total_ttc = 0 THEN NULL
                 ELSE round(b.remaining_amount / d.total_ttc * d.total_tva, 2)
            END AS vat_remaining
       FROM supplier_document_balances b
       JOIN supplier_documents d ON d.id = b.document_id
       JOIN suppliers s ON s.id = d.supplier_id
      -- Une proforma n'est pas une dette : la facture définitive la remplace.
      -- Comptée ici, la commande GFC serait due deux fois.
      WHERE b.payment_status IN ('unpaid', 'partial')
        AND d.doc_type <> 'proforma'${filter}
      ORDER BY b.effective_due_date NULLS LAST, b.document_id`,
    params,
  );
  return rows;
}

async function deleteDocument(id, db = pool) {
  const { rows } = await db.query(
    'DELETE FROM supplier_documents WHERE id = $1 RETURNING file_path',
    [id],
  );
  return rows[0] || null;
}

/**
 * Commandes candidates au rapprochement manuel d'un fournisseur.
 *
 * Nécessaire parce que la référence imprimée ne mène pas toujours à la commande :
 * la facture GFC F2601377295 porte « 548638 », le numéro interne du fournisseur,
 * quand la commande BMS 107811 est enregistrée chez nous sous « ZWMEFWKYY ».
 * Aucun rapprochement automatique n'est possible — il faut pouvoir la désigner.
 *
 * `q` accepte la référence, le numéro de commande, l'identifiant BMS, et jusqu'à
 * l'URL BMS collée telle quelle : c'est ce que l'acheteur a sous la main quand il
 * regarde la commande dans BMS.
 */
async function listCandidateOrders(supplierId, q, limit = 40) {
  const params = [supplierId];
  let filtre = '';

  const terme = (q || '').trim();
  if (terme) {
    // « …/po_id/107811/key/… » ou « 107811 » : on retient le nombre du lien.
    const lien = terme.match(/po_id\/(\d+)/);
    const bmsId = lien ? Number(lien[1]) : (/^\d+$/.test(terme) ? Number(terme) : null);

    params.push(`%${terme}%`);
    filtre = ` AND (po.bms_reference ILIKE $${params.length} OR po.order_number ILIKE $${params.length}`;
    if (bmsId) {
      params.push(bmsId);
      filtre += ` OR po.bms_po_id = $${params.length}`;
    }
    filtre += ')';
  }

  params.push(limit);
  const { rows } = await pool.query(
    `SELECT po.id, po.bms_po_id, po.bms_reference, po.order_number, po.order_date,
            po.total_amount, po.status
       FROM purchase_orders po
      WHERE po.supplier_id = $1${filtre}
      ORDER BY po.order_date DESC NULLS LAST
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/**
 * Écrire les tarifs relevés sur une facture dans `supplier_refs.pack_price`.
 *
 * C'est la règle du meilleur prix payé : à l'import, `convertLine` retient le
 * moins cher entre le prix du document et celui de la base. Inscrire ici le prix
 * réellement payé — promotions comprises — fait que les commandes suivantes le
 * reprendront, et une facture ultérieure révélera tout changement de tarif.
 *
 * DEUX PRIX DIFFÉRENTS PORTENT LE MÊME NOM. Le prix relevé sur la facture est
 * celui d'un pack de `packQty` pièces au sens BMS ; `pack_price` est celui d'un
 * pack de `supplier_refs.pack_qty` pièces. Quand les deux conditionnements
 * diffèrent, on convertit — et si la conversion ne tombe pas juste, on N'ÉCRIT
 * PAS : confondre prix de pack et prix unitaire a déjà coûté deux bugs (LCA
 * Mozambique enregistré à 1,34 € au lieu de 13,40 €).
 */
async function alignTariffs(supplierId, tariffs, db = pool) {
  const applied = [];
  const skipped = [];

  for (const t of tariffs || []) {
    // La réf. de la commande, à défaut celle imprimée sur la facture, à défaut
    // l'UNIQUE réf. de ce produit chez ce fournisseur. Une ligne ajoutée après
    // coup dans BMS porte notre SKU en guise de réf. (F2610418125 :
    // « 1268574-1268582 » pour « #REF17851-58992 ») : chercher le SKU seul
    // parmi les réfs LCA écartait le tarif, et rien n'était écrit.
    const productId = Number.isInteger(Number(t.productId)) && Number(t.productId) > 0 ? Number(t.productId) : null;
    let ref = await supplierRefModel.findBySku(supplierId, t.ref, db);
    if (!ref && t.invoiceRef) ref = await supplierRefModel.findBySku(supplierId, t.invoiceRef, db);
    if (!ref && productId) {
      const { rows: duProduit } = await db.query(
        'SELECT * FROM supplier_refs WHERE supplier_id = $1 AND product_id = $2',
        [supplierId, productId],
      );
      if (duProduit.length === 1) [ref] = duProduit;
      else if (duProduit.length > 1) {
        skipped.push({ ref: t.ref, reason: 'plusieurs réfs pour ce produit chez ce fournisseur : laquelle ?' });
        continue;
      }
    }
    if (!ref) {
      skipped.push({ ref: t.ref, reason: 'référence inconnue de ce fournisseur' });
      continue;
    }

    const bmsPack = Number(t.packQty) || 1;
    const refPack = Number(ref.pack_qty) || 1;
    // Une partie de la ligne OFFERTE (LCA F2612427545 : 30 lots offerts pour 30
    // payés) : la commande prend le coût moyen (`realPrice`), la réf. le prix
    // des pièces payées (`refPrice`), celui que la prochaine commande paiera.
    const prixRef = Number(t.refPrice) > 0 ? Number(t.refPrice) : Number(t.realPrice);
    const prixPack = (prixRef || 0) * (refPack / bmsPack);

    // Un article OFFERT (verdict « offered ») coûte 0 € sur CE lot, pas pour
    // toujours : le tarif de la réf. reste celui que la prochaine commande
    // reprendra. Seule la ligne de commande passe à 0 € (cf. applyTariffs).
    // Même chose pour un article payé dans un PACK du fournisseur (JoshNoa
    // « OCT - Pack Offre Gourmand », cf. invoiceKits) : 3,725 € la pièce dans
    // l'offre, 4,90 € seul — inscrire l'offre comme tarif ferait ressortir un
    // écart sur la prochaine commande à l'unité.
    const ceLotSeulement = t.orderLineOnly === true || t.orderLineOnly === 'true';
    if (Number(t.realPrice) === 0 || ceLotSeulement) {
      applied.push({
        ref: ref.supplier_sku,
        requested: t,
        packQty: ref.pack_qty,
        packPrice: ref.pack_price == null ? null : Number(ref.pack_price),
        previous: ref.pack_price == null ? null : Number(ref.pack_price),
        offered: Number(t.realPrice) === 0 || undefined,
        orderLineOnly: ceLotSeulement || undefined,
      });
      continue;
    }

    if (!Number.isFinite(prixPack) || prixPack <= 0) {
      skipped.push({ ref: t.ref, reason: 'prix inexploitable' });
      continue;
    }
    // QUATRE DÉCIMALES, et c'est tout l'enjeu (cf. widen_price_precision.sql).
    // Un 10 ml facturé 1,4500 € remisé à 15 % coûte 1,2325 €. Arrondi à 1,23, il
    // repartait à 1,23 sur la commande suivante, et le contrôle de la facture
    // d'après retrouvait 0,0025 € d'écart : « Arrondi de remise », à vie, sur
    // chaque ligne. Le message ne décrivait pas une erreur du fournisseur mais
    // la précision de notre propre colonne.
    //
    // Il n'y a rien à garder de plus fin : BMS s'arrête lui aussi au
    // dix-millième sur ses lignes de commande.
    const arrondi = Math.round(prixPack * 10000) / 10000;

    const { rows } = await db.query(
      `UPDATE supplier_refs
          SET pack_price = $3,
              price_retained_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
        WHERE supplier_id = $1 AND id = $2
        RETURNING supplier_sku, pack_qty, pack_price`,
      [supplierId, ref.id, arrondi],
    );
    applied.push({
      ref: rows[0].supplier_sku,
      // Le tarif tel que demandé : c'est par lui que `applyTariffs` retrouve
      // la ligne de commande quand la réf. en base n'est pas celle de la ligne.
      requested: t,
      packQty: rows[0].pack_qty,
      packPrice: Number(rows[0].pack_price),
      previous: ref.pack_price == null ? null : Number(ref.pack_price),
    });
  }

  return { applied, skipped };
}

/**
 * Retenir un tarif ET corriger la commande qu'il vient de payer.
 *
 * `alignTariffs` ne regarde que l'avenir : `supplier_refs.pack_price` sert au
 * préremplissage de la PROCHAINE commande. Le lot qu'on vient de payer, lui,
 * reste valorisé au prix commandé — et c'est celui-là que lit le FIFO
 * (`computedCostModel` : `unit_price / units_per_qty`). Sur LIPS FAC/2026/04474,
 * la commande entrait en stock à 223,52 € pour 217,84 € réellement payés :
 * 2,6 % de coût de revient en trop sur 134 pièces, propagés au PMP, à la valeur
 * de stock et à la marge de chaque vente de ces pièces.
 *
 * DEUX PIÈGES DANS L'ÉCRITURE DE `unit_price` :
 *
 * 1. C'est le prix de L'UNITÉ DE LIGNE, pas de la pièce. Chez un fournisseur
 *    compté en packs (`units_per_qty` > 1 : 285 lignes en base au 30/09/2026),
 *    le FIFO divise par `units_per_qty`. Le prix relevé porte, lui, sur un pack
 *    de `packQty` au sens BMS. C'est la CONVERSION qui protège, pas un contrôle
 *    d'arrondi : confondre prix de pack et prix unitaire a déjà coûté deux bugs
 *    (LCA Mozambique enregistré à 1,34 € au lieu de 13,40 €).
 *
 *    `unit_price` porte quatre décimales depuis `widen_price_precision.sql` : un
 *    prix remisé ne tombe pas au centime, et l'arrondir relançait un faux écart
 *    de tarif à chaque facture suivante.
 *
 * 2. `discount_percent` est appliqué PAR-DESSUS par le FIFO. Le prix réellement
 *    payé contient déjà toutes les remises, celle de pied comprise : le laisser
 *    en place la compterait deux fois. On le remet donc à zéro dans le même
 *    UPDATE. Aucune ligne ne le porte aujourd'hui — raison de plus pour ne pas
 *    laisser la bombe amorcée.
 *
 * Le nouveau coût n'apparaît qu'au recalcul suivant de `computed_cost` (cron
 * quotidien + démarrage du serveur) : c'est lui qui rejoue le FIFO complet.
 *
 * Corriger une commande DÉJÀ REÇUE réécrit une valeur de stock historique. C'est
 * assumé — le prix payé est le prix payé, même six mois après — mais l'écran
 * prévient avant, et la réponse porte `alreadyReceived` pour qu'il le puisse.
 */
/**
 * La réf. du fournisseur manque chez nous, mais la commande sait de quel
 * produit il s'agit : on la crée avant d'appliquer le tarif.
 *
 * LCA F2612427732 : « #REF24367-24374 » (Gorilla X 43K 0 mg Mixed Berries,
 * notre 1223026-1223034) figurait sur la commande, reliée au produit, mais
 * jamais dans supplier_refs. « Tout appliquer » passait les neuf autres lignes
 * et répondait « référence inconnue de ce fournisseur » pour celle-ci.
 *
 * Jamais quand la réf. est notre propre SKU (ligne ajoutée après coup dans BMS) :
 * ce n'est pas une réf. fournisseur, `alignTariffs` la retrouve par le produit.
 */
async function creerRefsManquantes(supplierId, orderId, tariffs, db = pool) {
  for (const t of tariffs || []) {
    const ref = String(t.invoiceRef || t.ref || '').trim();
    if (!ref) continue;
    if (await supplierRefModel.findBySku(supplierId, ref, db)) continue;
    if (t.ref && t.ref !== ref && await supplierRefModel.findBySku(supplierId, t.ref, db)) continue;

    const { rows } = await db.query(
      `SELECT DISTINCT poi.product_id, p.sku
         FROM purchase_order_items poi
         JOIN products p ON p.id = poi.product_id
        WHERE poi.purchase_order_id = $1
          AND poi.product_id IS NOT NULL
          AND (LOWER(TRIM(poi.supplier_sku)) = LOWER(TRIM($2))
               OR LOWER(TRIM(poi.supplier_sku)) = LOWER(TRIM($3)))`,
      [orderId, ref, t.ref || ref],
    );
    if (rows.length !== 1) continue;
    const { product_id: productId, sku } = rows[0];
    if (sku && String(sku).trim().toLowerCase() === ref.toLowerCase()) continue;

    // Ce produit a déjà une réf. chez ce fournisseur : `alignTariffs` la trouve.
    const { rows: deja } = await db.query(
      'SELECT 1 FROM supplier_refs WHERE supplier_id = $1 AND product_id = $2 LIMIT 1',
      [supplierId, productId],
    );
    if (deja.length > 0) continue;

    await supplierRefModel.save({
      supplierId, productId, supplierSku: ref, packQty: Number(t.packQty) || 1,
    }, db);
    if (!(Number(t.productId) > 0)) t.productId = productId;
  }
}

async function applyTariffs(supplierId, orderId, tariffs, db = pool) {
  const { rows: commandes } = await db.query(
    `SELECT po.id, po.bms_po_id, po.bms_reference, po.order_number,
            COALESCE(SUM(i.units_received), 0) AS units_received
       FROM purchase_orders po
       LEFT JOIN purchase_order_items i ON i.purchase_order_id = po.id
      WHERE po.id = $1 AND po.supplier_id = $2
      GROUP BY po.id`,
    [orderId, supplierId],
  );
  const commande = commandes[0];
  if (!commande) {
    const e = new Error('Commande introuvable pour ce fournisseur');
    e.status = 404;
    throw e;
  }

  await creerRefsManquantes(supplierId, orderId, tariffs, db);
  const { applied, skipped } = await alignTariffs(supplierId, tariffs, db);
  // `alignTariffs` renvoie la référence TELLE QU'ELLE EST EN BASE, pas telle que
  // la facture l'écrit. On rapproche donc comme `supplierRefModel` : minuscules,
  // espaces réduits. Sans ça, une réf écrite « SVA ARASUP » sur le document et
  // « SVA  ARASUP » en base repartait sans corriger la commande, en silence.
  const cleDe = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const retenus = new Map(applied.map((a) => [cleDe(a.ref), a]));
  for (const a of applied) if (a.requested) retenus.set(cleDe(a.requested.ref), a);

  for (const t of tariffs || []) {
    const cle = cleDe(t.ref);
    const retenu = retenus.get(cle);
    // Un tarif que `alignTariffs` a refusé n'a rien à faire dans la commande :
    // il a été refusé pour une raison de conditionnement, qui vaut ici aussi.
    if (!retenu) continue;

    const { rows: lignes } = await db.query(
      `SELECT id, unit_price, units_per_qty, discount_percent
         FROM purchase_order_items
        WHERE purchase_order_id = $1
          AND (LOWER(TRIM(supplier_sku)) = LOWER(TRIM($2))
               OR ($3::int IS NOT NULL AND product_id = $3::int))`,
      [orderId, t.ref,
        Number.isInteger(Number(t.productId)) && Number(t.productId) > 0 ? Number(t.productId) : null],
    );
    if (lignes.length === 0) {
      retenu.orderLine = { skipped: 'ligne absente de la commande' };
      continue;
    }

    for (const ligne of lignes) {
      const bmsPack = Number(t.packQty) || 1;
      const lignePack = Number(ligne.units_per_qty) || 1;
      const prixLigne = (Number(t.realPrice) || 0) * (lignePack / bmsPack);
      const arrondi = Math.round(prixLigne * 10000) / 10000;

      // 0 € est un prix légitime ici : l'article a été offert.
      if (!Number.isFinite(arrondi) || arrondi < 0) {
        retenu.orderLine = { skipped: 'prix inexploitable' };
        continue;
      }

      const { rows } = await db.query(
        `UPDATE purchase_order_items
            SET unit_price = $2, discount_percent = 0, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
        RETURNING unit_price`,
        [ligne.id, arrondi],
      );
      retenu.orderLine = {
        previous: ligne.unit_price == null ? null : Number(ligne.unit_price),
        price: Number(rows[0].unit_price),
      };
    }
  }

  await pushPricesToBms(commande.bms_po_id, applied);

  return {
    applied,
    skipped,
    order: {
      id: commande.id,
      reference: commande.bms_reference || commande.order_number,
      alreadyReceived: Number(commande.units_received) > 0,
    },
  };
}

/**
 * Reporter les prix retenus sur les lignes de la commande CHEZ BMS.
 *
 * Sans ce pas, le travail ne se voyait pas. L'écran de contrôle ne lit pas notre
 * `purchase_order_items` pour la colonne « Tarif BMS » ni pour « Commande HT » :
 * il interroge `/supplier/purchase-orders/{id}` À L'INSTANT (parti pris assumé,
 * cf. supplierInvoiceService). Tant que BMS gardait 1,23 € là où la facture dit
 * 1,2325 €, l'écart restait affiché et la ligne revenait à la facture suivante —
 * quand bien même on venait d'« appliquer » partout.
 *
 * L'unité tombe juste sans conversion : `expectedUnitPrice` du comparateur EST le
 * `price` de la ligne BMS, et `realPrice` lui est directement comparable. Quatre
 * décimales, que BMS stocke déjà (« 1.2300 »).
 *
 * `qty` et `qty_pack` sont renvoyés inchangés : le PUT accepte les trois, et les
 * omettre laisserait l'API décider à notre place d'une quantité.
 *
 * UN ÉCHEC ICI NE PERD RIEN. Les écritures locales sont faites ; on le signale
 * ligne par ligne pour que l'écran dise « appliqué chez nous, pas chez BMS »
 * plutôt qu'un succès qui n'en est pas un.
 */
async function pushPricesToBms(bmsPoId, applied) {
  const aReporter = applied.filter((a) => a.orderLine && a.orderLine.price != null);
  if (!bmsPoId || aReporter.length === 0) return;
  // BMS coupé : le prix vit chez nous seulement (purchase_order_items, déjà écrit).
  if (await require('../services/bmsCut').isCut()) return;

  const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();

  let lignes;
  try {
    lignes = await bmsApiModel.getPurchaseOrderItems(bmsPoId);
  } catch (e) {
    for (const a of aReporter) a.bmsLine = { skipped: `lignes BMS illisibles : ${e.message}` };
    return;
  }

  for (const a of aReporter) {
    const cles = [a.ref, a.requested && a.requested.ref, a.requested && a.requested.invoiceRef]
      .filter(Boolean).map(norm);
    const ligne = lignes.find((l) => cles.includes(norm(l.supplier_sku)) || cles.includes(norm(l.sku)));
    if (!ligne) {
      a.bmsLine = { skipped: 'ligne absente de la commande BMS' };
      continue;
    }

    const prix = Math.round(a.orderLine.price * 10000) / 10000;
    try {
      await bmsApiModel.apiCall(
        `/v2/purchase-orders/${bmsPoId}/items/${ligne.id}`, 'PUT',
        { qty: Number(ligne.qty), qty_pack: Number(ligne.qty_pack) || 1, price: prix },
      );
      a.bmsLine = { previous: Number(ligne.price), price: prix };
    } catch (e) {
      a.bmsLine = { skipped: `BMS a refusé l'écriture : ${e.message}` };
    }
  }
}

/**
 * Rejouer l'analyse d'un document rangé, contre l'état ACTUEL de BMS.
 *
 * L'analyse est gelée à l'enregistrement, exprès : la commande BMS bouge dès
 * qu'on la corrige, et une preuve qui s'efface au moment où on la corrige ne
 * prouve rien. Mais une fois la correction faite, l'écart n'a plus lieu d'être
 * affiché — d'où ce geste EXPLICITE, qui remplace les constats figés.
 *
 * Volontairement manuel, jamais un cron : réécrire chaque nuit les constats de
 * toutes les factures effacerait en silence des écarts non encore traités, et
 * rejouerait des appels BMS (quota ~350 req/min) pour une immense majorité de
 * documents qui n'ont pas bougé.
 */
async function replaceLines(documentId, comparison, db = pool, vouchersUsed = null) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM supplier_document_lines WHERE document_id = $1', [documentId]);
    await insertLines(client, documentId, comparison ? comparison.lines : []);
    // Un code saisi depuis le dépôt peut faire reconnaître un bon, ou en défaire
    // un rapproché au montant : ce que le document consomme suit la relecture.
    if (vouchersUsed) {
      await supplierVoucherModel.markConsumed(documentId, vouchersUsed.map((v) => v.id), client);
    }
    await client.query(
      // Fusionner, pas remplacer : `analysis` porte aussi ce que le re-contrôle
      // ne recalcule pas (« Extourne de », règlements imprimés, nom du fichier).
      // L'écraser par le seul résumé faisait perdre à un avoir re-contrôlé la
      // facture qu'il corrige.
      `UPDATE supplier_documents
          SET analysis = COALESCE(analysis, '{}'::jsonb) || $2::jsonb, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [documentId, JSON.stringify(comparison ? { totals: comparison.totals, summary: comparison.summary } : {})],
    );
    await client.query('COMMIT');
    return true;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Rattacher après coup un document à une commande (avoir dont la facture
 * d'origine vient d'être déposée, ou retrouvée au re-contrôle). Mémorise aussi
 * la facture corrigée, qu'un avoir enregistré avant sa lecture n'avait pas.
 */
async function linkOrder(documentId, orderId, matchedBy, correctsInvoice = null, db = pool) {
  if (orderId) await db.query(
    `INSERT INTO supplier_document_orders (document_id, purchase_order_id, matched_by)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [documentId, orderId, matchedBy],
  );
  if (correctsInvoice) {
    await db.query(
      `UPDATE supplier_documents
          SET analysis = COALESCE(analysis, '{}'::jsonb) || jsonb_build_object('correctsInvoice', $2::text),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [documentId, correctsInvoice],
    );
  }
}

/**
 * Les avoirs enregistrés SANS commande qui citent cette facture comme origine.
 * Les avoirs d'avant la lecture de « Facture d'origine » n'ont pas le champ :
 * ils se rattachent au re-contrôle.
 */
async function listOrphanCreditNotesFor(supplierId, invoiceNumber, db = pool) {
  const { rows } = await db.query(
    `SELECT d.id FROM supplier_documents d
      WHERE d.supplier_id = $1
        AND d.doc_type = 'credit_note'
        AND d.analysis->>'correctsInvoice' = $2
        AND NOT EXISTS (SELECT 1 FROM supplier_document_orders o WHERE o.document_id = d.id)`,
    [supplierId, invoiceNumber],
  );
  return rows.map((r) => r.id);
}

/** Les documents enregistrés rattachés à une commande (pour les recontrôler). */
async function listDocumentIdsForOrder(orderId, db = pool) {
  const { rows } = await db.query(
    'SELECT DISTINCT document_id FROM supplier_document_orders WHERE purchase_order_id = $1',
    [orderId],
  );
  return rows.map((r) => r.document_id);
}

/**
 * Les fichiers d'une sélection de documents, pour l'archive ZIP : juste ce qu'il
 * faut pour nommer chaque fichier, sans les lignes que charge `getDocument`.
 */
async function listFilesForArchive(ids, db = pool) {
  const { rows } = await db.query(
    `SELECT d.id, d.number, d.doc_type, d.doc_date, d.file_path, s.name AS supplier_name
       FROM supplier_documents d
       JOIN suppliers s ON s.id = d.supplier_id
      WHERE d.id = ANY($1::int[])
      ORDER BY s.name, d.doc_date DESC NULLS LAST, d.id DESC`,
    [ids],
  );
  return rows;
}

module.exports = {
  linkOrder,
  listOrphanCreditNotesFor,
  listFilesForArchive,
  replaceLines,
  listDocumentIdsForOrder,
  // `alignTariffs` n'est plus exportée : elle n'a plus qu'un appelant, juste
  // en dessous. Le geste offert à l'écran est `applyTariffs`.
  applyTariffs,
  listCandidateOrders,
  findExisting,
  createDocument,
  listDocuments,
  getDocument,
  updateStatus,
  createPayment,
  updatePayment,
  redatePaymentsOfDocuments,
  deletePayment,
  listPayments,
  listUnpaid,
  deleteDocument,
  VALID_STATUSES,
  VALID_METHODS,
};
