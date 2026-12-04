const pool = require('../config/database');
const supplierRefModel = require('../models/supplierRefModel');
const sessionModel = require('../models/receptionSessionModel');
const lifecycleModel = require('../models/orderLifecycleModel');


// Commandes considérées « en attente de réception » : envoyée au fournisseur,
// confirmée, ou partiellement reçue. On exclut 'draft' (pas encore partie) et
// les statuts terminaux.
const PENDING_STATUSES = ['sent', 'confirmed', 'partial'];

const { RECEPTION_INCOMPLETE, RECEPTION_TERMINEE } = require('../utils/receptionScope');

/**
 * Toutes les quantités exposées par cette app sont en UNITÉS DE STOCK — celles
 * que l'opérateur compte réellement en scannant. Une ligne de commande n'est pas
 * forcément comptée dans cette unité : chez les fournisseurs « à l'unité » (LCA,
 * Highbuy, Levest, MG Vape) qty_ordered est un nombre de PACKS, et units_per_qty
 * porte le facteur (cf. migration add_units_per_qty_purchase_order_items.sql).
 * D'où la multiplication systématique ci-dessous.
 */
const QTY_EXPECTED = 'poi.qty_ordered * COALESCE(poi.units_per_qty, 1)';
const QTY_RECEIVED = 'poi.units_received';

/**
 * GET /api/reception/orders
 * Liste des commandes en attente de réception.
 * Query : supplier_id, search (n° de commande)
 */
exports.getPendingOrders = async (req, res) => {
  try {
    const { supplier_id, search } = req.query;
    const params = [PENDING_STATUSES];
    // Une réception ouverte garde sa commande dans la liste, même si « Envoyer mes
    // lignes » a déjà tout fait entrer : il reste la validation (manquants) au PC.
    const conds = [
      `(((po.status = ANY($1) OR (${RECEPTION_INCOMPLETE})) AND NOT (${RECEPTION_TERMINEE}))
        OR EXISTS (SELECT 1 FROM reception_sessions ro WHERE ro.purchase_order_id = po.id AND ro.status = 'counting'))`,
    ];

    if (supplier_id) {
      params.push(parseInt(supplier_id));
      conds.push(`po.supplier_id = $${params.length}`);
    }
    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      conds.push(`(po.order_number ILIKE $${params.length} OR po.bms_reference ILIKE $${params.length})`);
    }

    const result = await pool.query(`
      SELECT
        po.id, po.order_number, po.bms_po_id, po.status,
        po.order_date, po.expected_date,
        -- La réf libre de BMS (« Précommande JNr 50ml ») et le montant : sans
        -- eux, l'écran n'aligne que des numéros, et rien ne dit si le camion
        -- qu'on attend pèse 60 € ou 7 000 €.
        po.bms_supplier_reference, po.total_amount,
        s.id AS supplier_id, s.name AS supplier_name,
        COUNT(poi.id)::int                                  AS nb_lines,
        COALESCE(SUM(${QTY_EXPECTED}), 0)::int              AS qty_expected,
        COALESCE(SUM(${QTY_RECEIVED}), 0)::int              AS qty_received,
        EXISTS (SELECT 1 FROM reception_sessions ro
                 WHERE ro.purchase_order_id = po.id AND ro.status = 'counting') AS reception_open
      FROM purchase_orders po
      JOIN suppliers s ON s.id = po.supplier_id
      LEFT JOIN purchase_order_items poi ON poi.purchase_order_id = po.id
      WHERE ${conds.join(' AND ')}
      GROUP BY po.id, s.id, s.name
      ORDER BY po.expected_date NULLS LAST, po.order_date DESC
    `, params);

    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error getPendingOrders:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * GET /api/reception/suppliers
 * Fournisseurs ayant au moins une commande à réceptionner (pour le filtre).
 */
exports.getSuppliersWithPending = async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT s.id, s.name, COUNT(DISTINCT po.id)::int AS nb_orders
      FROM suppliers s
      JOIN purchase_orders po ON po.supplier_id = s.id
      WHERE po.status = ANY($1) OR (${RECEPTION_INCOMPLETE})
      GROUP BY s.id, s.name
      ORDER BY s.name
    `, [PENDING_STATUSES]);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error getSuppliersWithPending:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * GET /api/reception/orders/:id
 * Détail d'une commande + ses lignes, codes-barres inclus.
 *
 * Les codes-barres sont embarqués volontairement : le comptage se fait à la
 * douchette, donc la résolution d'un scan doit être instantanée et hors ligne
 * plutôt qu'un aller-retour réseau par bip.
 */
exports.getOrderDetail = async (req, res) => {
  try {
    const orderId = parseInt(req.params.id);
    if (!Number.isFinite(orderId)) {
      return res.status(400).json({ success: false, error: 'Identifiant invalide' });
    }

    const orderResult = await pool.query(`
      SELECT po.id, po.order_number, po.bms_po_id, po.bms_reference, po.status,
             po.order_date, po.expected_date, po.notes,
             s.id AS supplier_id, s.name AS supplier_name, s.code AS supplier_code
      FROM purchase_orders po
      JOIN suppliers s ON s.id = po.supplier_id
      WHERE po.id = $1
    `, [orderId]);

    if (orderResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Commande introuvable' });
    }
    const order = orderResult.rows[0];

    const itemsResult = await pool.query(`
      SELECT
        poi.id, poi.product_id, poi.supplier_sku, poi.product_name,
        poi.units_per_qty, poi.qty_ordered,
        ${QTY_EXPECTED}::int AS qty_expected,
        ${QTY_RECEIVED}::int AS qty_received,
        p.wp_product_id, p.sku, p.post_title, p.image_url, p.stock, p.shelf_location,
        -- Conditionnement de la RÉF commandée (un produit peut avoir une réf à l'unité
        -- et une réf pack de 50 : le carton reçu est celui de la réf), sinon celui
        -- de l'association BMS.
        COALESCE(sr.pack_qty, ps.pack_qty, 1) AS pack_qty,
        -- Réception ouverte : pièces déjà entrées par « Envoyer mes lignes » (elles
        -- sont dans le reçu, mais l'attendu de CETTE réception reste celui de son
        -- ouverture) et article ajouté pendant la réception.
        COALESCE(rc.units_sent, 0)::int AS qty_sent_session,
        COALESCE(rc.added_at_reception, false) AS added_at_reception
      FROM purchase_order_items poi
      LEFT JOIN products p ON p.id = poi.product_id
      LEFT JOIN product_suppliers ps
             ON ps.product_id = poi.product_id AND ps.supplier_id = $2
      LEFT JOIN supplier_refs sr
             ON sr.supplier_id = $2
            AND sr.product_id = poi.product_id
            AND ${supplierRefModel.normalizedSql('sr.supplier_sku')} = ${supplierRefModel.normalizedSql('poi.supplier_sku')}
      LEFT JOIN reception_sessions ro ON ro.purchase_order_id = poi.purchase_order_id AND ro.status = 'counting'
      LEFT JOIN reception_counts rc ON rc.session_id = ro.id AND rc.purchase_order_item_id = poi.id
      WHERE poi.purchase_order_id = $1
      ORDER BY COALESCE(p.post_title, poi.product_name)
    `, [orderId, order.supplier_id]);

    // Codes-barres de tous les produits de la commande, en une requête
    const productIds = itemsResult.rows.map(r => r.product_id).filter(Boolean);
    const barcodesByProduct = new Map();
    if (productIds.length > 0) {
      const bc = await pool.query(
        'SELECT product_id, barcode, type, quantity, confirmed_at IS NOT NULL AS confirmed FROM product_barcodes WHERE product_id = ANY($1)',
        [productIds]
      );
      for (const row of bc.rows) {
        if (!barcodesByProduct.has(row.product_id)) barcodesByProduct.set(row.product_id, []);
        barcodesByProduct.get(row.product_id).push({
          barcode: row.barcode,
          type: row.type,
          quantity: row.quantity,
          confirmed: row.confirmed,
        });
      }
    }

    const items = itemsResult.rows.map(row => {
      const barcodes = barcodesByProduct.get(row.product_id) || [];
      const packQty = parseInt(row.pack_qty) || 1;
      const unitsPerQty = parseInt(row.units_per_qty) || 1;
      const packSize = unitsPerQty > 1
        ? unitsPerQty
        : (packQty > 1 && row.qty_expected % packQty === 0 ? packQty : 1);
      // Ambiguïté : le produit est acheté au carton mais tous ses codes connus sont
      // typés « unité ». Le code scanné peut donc être celui du carton — c'est le
      // seul cas où l'opérateur doit trancher (et sa réponse est enregistrée).
      const ambiguous = packQty > 1
        && barcodes.length > 0
        && barcodes.every(b => b.type === 'unit');

      return {
        id: row.id,
        product_id: row.product_id,
        wp_product_id: row.wp_product_id,
        sku: row.sku,
        supplier_sku: row.supplier_sku,
        name: row.post_title || row.product_name,
        image_url: row.image_url,
        stock: row.stock,
        shelf_location: row.shelf_location,
        qty_expected: row.qty_expected,
        qty_received: row.qty_received,
        qty_remaining: Math.max(0, (row.qty_expected || 0) - ((row.qty_received || 0) - row.qty_sent_session)),
        qty_sent_session: row.qty_sent_session,
        added_at_reception: row.added_at_reception,
        // Décomposition exposée telle quelle pour que l'écran puisse la vérifier :
        // qty_ordered (packs ou unités selon le fournisseur) × units_per_qty = total.
        qty_ordered: parseInt(row.qty_ordered) || 0,
        units_per_qty: unitsPerQty,
        pack_qty: packQty,
        // ── Comptage à la boîte ──────────────────────────────────────────────
        // Un produit conditionné arrive en cartons scellés : l'opérateur reçoit
        // une boîte entière ou rien, jamais 5 flacons sur 10. L'unité de comptage
        // est donc la BOÎTE, et les unités n'en sont que la conséquence.
        // `pack_size` vaut units_per_qty quand la ligne est déjà comptée en packs,
        // sinon le conditionnement catalogue — à condition que le total soit un
        // multiple exact, sans quoi on retombe sur un comptage à l'unité.
        pack_size: packSize,
        qty_expected_packs: packSize > 1 ? (row.qty_expected / packSize) : row.qty_expected,
        qty_received_packs: packSize > 1 ? (row.qty_received / packSize) : row.qty_received,
        barcodes,
        ambiguous,
      };
    });

    res.json({ success: true, data: { order, items } });
  } catch (error) {
    console.error('Error getOrderDetail:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};



/* ─── La réception elle-même : compter, puis envoyer ──────────────────────── */

/**
 * GET /api/reception/orders/:id/session
 * La session en cours, s'il y en a une. Sans effet de bord : ouvrir une session
 * interroge BMS, on ne le fait pas juste parce qu'un écran s'affiche.
 */
exports.getSession = async (req, res) => {
  try {
    const session = await sessionModel.getOpenSession(parseInt(req.params.id, 10));
    res.json({ session });
  } catch (e) {
    console.error('[reception] session :', e.message);
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  }
};

/** POST /api/reception/orders/:id/session — ouvre, ou rend celle déjà ouverte. */
exports.openSession = async (req, res) => {
  try {
    const session = await sessionModel.openSession(
      parseInt(req.params.id, 10),
      req.user && req.user.id,
    );
    res.status(201).json({ session });
  } catch (e) {
    console.error('[reception] ouverture :', e.message);
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  }
};

/**
 * PUT /api/reception/sessions/:sessionId/counts/:itemId  { units }
 * Appelé à chaque scan : c'est ce qui rend le comptage reprenable.
 */
exports.setCount = async (req, res) => {
  try {
    // Chacun écrit SA part ; le PC peut corriger celle d'un autre (`user_id`).
    const forUser = parseInt(req.body.user_id, 10);
    const ligne = await sessionModel.setCount(
      parseInt(req.params.sessionId, 10),
      parseInt(req.params.itemId, 10),
      req.body.units,
      Number.isFinite(forUser) ? forUser : (req.user && req.user.id),
    );
    res.json(ligne);
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message || 'Erreur serveur', code: e.code });
  }
};

/** Relit la session d'une réception (relecture régulière des écrans). */
const sessionDe = async (sessionId) => {
  const { rows } = await pool.query('SELECT purchase_order_id FROM reception_sessions WHERE id = $1', [sessionId]);
  return rows[0] ? sessionModel.getOpenSession(rows[0].purchase_order_id) : null;
};

/**
 * POST /api/reception/sessions/:sessionId/send-mine
 * Mes pièces comptées et pas encore envoyées entrent au stock du site, tout de
 * suite. La réception reste ouverte (validation au PC).
 */
exports.sendMine = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.sessionId, 10);
    const envoi = await sessionModel.envoyerParts(sessionId, { userId: req.user.id, actorId: req.user.id });
    res.json({ ...envoi, session: await sessionDe(sessionId) });
  } catch (e) {
    console.error('[reception] envoyer mes lignes :', e.message);
    res.status(e.statusCode || 400).json({ error: e.message || 'Erreur serveur', code: e.code });
  }
};

/** POST /api/reception/sessions/:sessionId/abandon-mine — mes parts non envoyées à 0. */
exports.abandonMine = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.sessionId, 10);
    const r = await sessionModel.abandonMine(sessionId, req.user.id);
    res.json({ ...r, session: await sessionDe(sessionId) });
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message || 'Erreur serveur', code: e.code });
  }
};

/**
 * GET /api/reception/barcodes/:code
 * Le produit qui porte ce code chez nous — pour proposer d'ajouter à la commande
 * un article scanné qui n'y est pas.
 */
exports.lookupBarcode = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.wp_product_id, p.sku, p.post_title AS name, p.image_url, p.shelf_location,
              p.stock, p.post_status, pb.type, pb.quantity
         FROM product_barcodes pb
         JOIN products p ON p.id = pb.product_id
        WHERE pb.barcode = $1
        ORDER BY (p.post_status = 'publish') DESC, p.id DESC`,
      [String(req.params.code || '').trim()],
    );
    res.json({ products: rows });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  }
};

/** GET /api/reception/locations — les emplacements connus (comme PDA › Produit). */
exports.getLocations = async (req, res) => {
  try {
    res.json({ locations: await require('../models/pdaProductModel').listLocations() });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  }
};

/** PUT /api/reception/products/:productId/location  { location } — même règle que PDA › Produit. */
exports.setLocation = async (req, res) => {
  try {
    const p = await require('../models/pdaProductModel').setLocation(
      parseInt(req.params.productId, 10), req.body && req.body.location, req.user,
    );
    res.json({ shelf_location: p.location });
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message || 'Erreur serveur' });
  }
};

/**
 * POST /api/reception/sessions/:sessionId/validate
 * Envoie la réception à BMS. IRRÉVERSIBLE : aucune route BMS ne sait l'annuler.
 */
exports.validateSession = async (req, res) => {
  try {
    const resultat = await sessionModel.validateSession(
      parseInt(req.params.sessionId, 10),
      req.user && req.user.id,
      req.body && req.body.motifs,
    );
    // Les factures déjà enregistrées de cette commande ont été contrôlées
    // contre ce qui était COMMANDÉ. Une pièce soldée ou manquante à la
    // réception change ce qu'elles doivent porter : on les rejoue. Cigaccess
    // FA129681, contrôlée le 03/11, Grosse Fraise reçue à 9 sur 10 le 04/11 :
    // la ligne restait « ok » et rien ne disait qu'un avoir était dû.
    // Un échec ici ne défait pas la réception, déjà partie dans BMS.
    try {
      const orderId = resultat && resultat.purchaseOrderId;
      if (orderId) {
        const { recontrolerFacturesDe } = require('./supplierInvoicesController');
        resultat.recontroles = await recontrolerFacturesDe(Number(orderId));
      }
    } catch (e) {
      console.error('[reception] recontrôle des factures :', e.message);
    }
    res.json(resultat);
  } catch (e) {
    console.error('[reception] validation :', e.message);
    res.status(400).json({ error: e.message || 'Erreur serveur' });
  }
};

/**
 * GET /api/reception/settings
 * Les réglages de l'app : pour l'instant, à qui partent les mails d'écart.
 */
exports.getSettings = async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT config_value FROM app_config WHERE config_key = 'reception_email_to'",
    );
    res.json({ email_to: (rows[0] || {}).config_value || '' });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  }
};

/** PUT /api/reception/settings — destinataires séparés par des virgules. */
exports.updateSettings = async (req, res) => {
  try {
    const brut = String((req.body && req.body.email_to) || '').trim();
    const adresses = brut.split(/[,;\s]+/).map((a) => a.trim()).filter(Boolean);
    const invalide = adresses.find((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
    if (invalide) return res.status(400).json({ error: `Adresse invalide : ${invalide}` });

    await pool.query(
      `INSERT INTO app_config (config_key, config_value, updated_at)
       VALUES ('reception_email_to', $1, CURRENT_TIMESTAMP)
       ON CONFLICT (config_key) DO UPDATE
          SET config_value = EXCLUDED.config_value, updated_at = CURRENT_TIMESTAMP`,
      [adresses.join(', ')],
    );
    res.json({ email_to: adresses.join(', ') });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  }
};

/** POST /api/reception/sessions/:sessionId/abandon */
exports.abandonSession = async (req, res) => {
  try {
    const ok = await sessionModel.abandonSession(parseInt(req.params.sessionId, 10));
    res.json({ abandoned: ok });
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message || 'Erreur serveur' });
  }
};

/**
 * GET /api/reception/orders/:id/lifecycle
 * Ce qu'on a commandé, reçu, facturé, payé — de quoi répondre à « la facture
 * est-elle arrivée ? » sans changer d'application.
 */
exports.getLifecycle = async (req, res) => {
  try {
    const fil = await lifecycleModel.getLifecycle(parseInt(req.params.id, 10));
    if (!fil) return res.status(404).json({ error: 'Commande introuvable' });
    res.json(fil);
  } catch (e) {
    console.error('[reception] fil de vie :', e.message);
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  }
};

/**
 * POST /api/reception/sessions/:sessionId/refresh
 * Recharge les lignes depuis BMS — le chemin pour recevoir un article qu'on
 * vient d'ajouter au bon de commande dans BMS.
 */
exports.refreshSession = async (req, res) => {
  try {
    const bilan = await sessionModel.refreshFromBms(parseInt(req.params.sessionId, 10));
    const session = await sessionModel.getOpenSession(
      (await pool.query('SELECT purchase_order_id FROM reception_sessions WHERE id = $1',
        [parseInt(req.params.sessionId, 10)])).rows[0].purchase_order_id,
    );
    res.json({ ...bilan, session });
  } catch (e) {
    console.error('[reception] rechargement :', e.message);
    res.status(400).json({ error: e.message || 'Erreur serveur' });
  }
};

/**
 * POST /api/reception/sessions/:sessionId/lines  { product_id, qty, unit_price }
 * Ajoute un article livré mais absent du bon — dans BMS puis chez nous.
 */
exports.addLine = async (req, res) => {
  try {
    const session = await sessionModel.addLine(parseInt(req.params.sessionId, 10), {
      productId: parseInt(req.body.product_id, 10),
      qty: req.body.qty,
      unitPrice: req.body.unit_price,
      // Ajouté depuis un scan : compté d'office dans la part de qui l'a scanné.
      countFor: req.body.count ? req.user.id : null,
    });
    res.status(201).json({ session });
  } catch (e) {
    console.error('[reception] ajout de ligne :', e.message);
    res.status(400).json({ error: e.message || 'Erreur serveur' });
  }
};
