const pool = require('../config/database');
const { computeOrderWeight, getPackagingWeight } = require('../services/orderWeightService');
const shippingMethodMapModel = require('../models/shippingMethodMapModel');
const { expectedNetwork, relayNetworks } = require('../services/carriers/relayPoints');
const { getAdapter } = require('../services/carriers');
const { variantText } = require('../utils/variationLabel');
const { REFUNDED_QTY_SQL } = require('../services/refundLinesService');
const { withPackRefunds } = require('../services/pickingPdf');
const { partialAlertsForOrder } = require('../services/returnPartialService');

// Rechercher une commande par numéro WC pour le packing
const searchOrder = async (req, res) => {
  try {
    const { orderNumber } = req.params;

    // Chercher la commande
    const orderResult = await pool.query(`
      SELECT
        o.wp_order_id,
        o.post_status,
        o.post_date,
        o.shipping_method,
        o.shipping_first_name,
        o.shipping_last_name,
        o.shipping_company,
        o.shipping_address_1,
        o.shipping_address_2,
        o.shipping_city,
        o.shipping_postcode,
        o.shipping_country,
        o.shipping_phone,
        o.billing_phone,
        o.billing_email,
        o.order_total,
        o.relay_point,
        -- Lu sans nommer la colonne, pour que le packing continue de tourner si
        -- la migration du point saisi n'est pas passée. Le NULLIF écarte la
        -- valeur JSON nulle que rend une colonne présente mais vide.
        NULLIF(to_jsonb(o) -> 'relay_point_manual', 'null'::jsonb) AS relay_point_manual
      FROM orders o
      WHERE o.wp_order_id = $1
    `, [orderNumber]);

    if (orderResult.rows.length === 0) {
      return res.status(404).json({ error: 'Commande introuvable' });
    }

    const order = orderResult.rows[0];

    // Trace de l'ouverture au poste (`?scan=1`), pour les Stats d'expédition.
    // L'expédition manuelle lit la même route sans ce drapeau : ce n'est pas un
    // scan. Sans attendre et sans jamais bloquer le packing.
    if (req.query.scan === '1') {
      pool.query('INSERT INTO packing_scans (order_number, user_id) VALUES ($1, $2)',
        [String(orderNumber), req.user?.id || null])
        .catch(err => console.warn('[Packing] Trace du scan non enregistrée :', err.message));
    }

    // Chercher les articles de la commande
    const itemsResult = await pool.query(`
      SELECT
        oi.id,
        oi.order_item_name,
        oi.product_id,
        oi.variation_id,
        oi.qty,
        p.sku,
        p.post_title,
        COALESCE(p.image_url, p_parent.image_url) as image_url,
        p.weight,
        p.product_type,
        p.product_attributes,
        oi.line_total,
        p.woosb_ids,
        ${REFUNDED_QTY_SQL} AS refunded
      FROM order_items oi
      LEFT JOIN products p ON p.wp_product_id = COALESCE(NULLIF(oi.variation_id, 0), oi.product_id)
      LEFT JOIN products p_parent ON p.wp_parent_id = p_parent.wp_product_id
      WHERE oi.wp_order_id = $1
      AND oi.order_item_type = 'line_item'
      ORDER BY oi.id
    `, [orderNumber]);

    // Les lots (produits `woosb` : « Lot 10 Boosters YouBoost », « Lot Gros
    // Nuages »…) ne s'emballent pas. WooCommerce écrit deux sortes de lignes
    // pour un lot : le lot lui-même, au prix payé, et une ligne par composant à
    // 0 €. Ce sont les composants qu'on met dans le carton ; faire scanner le lot
    // en plus revenait à demander un article qui n'existe pas physiquement.
    //
    // Garde-fou : on ne retire le lot QUE si la commande porte des lignes à 0 €.
    // Sans elles, ses articles n'apparaîtraient nulle part et la commande
    // partirait incomplète sans que personne s'en aperçoive. Le cas ne s'est pas
    // présenté sur 90 jours (1 975 lignes de lot, toutes accompagnées de leurs
    // composants) — c'est la même règle que services/orderWeightService, qui ne
    // compte le poids d'un lot que si ses composants sont absents.
    const aDesComposants = itemsResult.rows.some(r =>
      r.product_type !== 'woosb' && Number(r.line_total) === 0);
    const estLotMasque = (r) => r.product_type === 'woosb' && aDesComposants;

    // Articles remboursés dans WooCommerce avant l'expédition (refund_items) :
    // ils ne partent pas, que BMS les ait annulés ou non. La quantité à scanner
    // est diminuée d'autant ; une ligne remboursée en entier sort de la liste et
    // est rendue à part, pour que le préparateur sache pourquoi elle manque.
    // WC ne rembourse que la ligne d'un pack : ses composants suivent
    // (même règle que le picking).
    const rows = withPackRefunds(itemsResult.rows.map(r => ({
      ...r, type: r.product_type, name: r.order_item_name
    })));
    // Commande remboursée ou annulée en entier : TOUS ses articles sont à
    // ranger, même si les lignes du remboursement ne sont pas encore lues
    // (`refund_items` arrive quelques minutes après le statut).
    const closedLabel = require('./shipmentController').CLOSED_ORDER_STATUSES[order.post_status] || null;
    const refundedQty = (r) => (closedLabel ? (r.qty || 0) : Math.min(r.refunded || 0, r.qty || 0));
    // Identifiant WooCommerce du produit : c'est lui que renvoie le scan d'un
    // code-barres, pour reconnaître un article remboursé posé sur la table.
    const wpId = (r) => (r.variation_id && r.variation_id !== 0 ? r.variation_id : r.product_id);
    const refundedItems = rows
      .filter(r => refundedQty(r) > 0 && !estLotMasque(r))
      .map(r => ({
        id: r.id,
        name: r.order_item_name || r.post_title,
        variant: r.product_type === 'variation' ? variantText(r.product_attributes) : null,
        sku: r.sku,
        image_url: r.image_url,
        wp_product_id: wpId(r),
        qty: refundedQty(r)
      }));

    // Rendus à part : le lot figure sur la commande, le préparateur doit savoir
    // pourquoi il ne le retrouve pas dans la liste. Un lot remboursé n'y est
    // plus : ses articles sont dans les remboursés.
    const hiddenPacks = rows
      .filter(estLotMasque)
      .map(r => ({ name: r.order_item_name || r.post_title, qty: (r.qty || 0) - refundedQty(r) }))
      .filter(p => p.qty > 0);

    // Pour chaque article, chercher les barcodes associés
    const items = [];
    for (const row of rows.filter(r => !estLotMasque(r))) {
      const rq = refundedQty(row);
      const item = rq > 0 ? { ...row, qty: Math.max(0, (row.qty || 0) - rq) } : row;
      if (rq > 0 && item.qty === 0) continue;
      const productWpId = item.variation_id && item.variation_id !== 0 ? item.variation_id : item.product_id;

      const barcodesResult = await pool.query(`
        SELECT pb.barcode, pb.type, pb.quantity
        FROM product_barcodes pb
        JOIN products p ON p.id = pb.product_id
        WHERE p.wp_product_id = $1
      `, [productWpId]);

      items.push({
        id: item.id,
        name: item.order_item_name || item.post_title,
        variant: item.product_type === 'variation' ? variantText(item.product_attributes) : null,
        sku: item.sku,
        qty: item.qty,
        weight: item.weight ? parseFloat(item.weight) : null,
        image_url: item.image_url,
        product_id: item.product_id,
        variation_id: item.variation_id,
        barcodes: barcodesResult.rows
      });
    }

    // Commande de renvoi SAV dont un article n'est revenu qu'en PARTIE : la
    // consigne s'affiche sur la ligne, et l'étiquette attend une confirmation.
    // Une panne de cette lecture ne doit pas bloquer le packing.
    let savPartial = [];
    try {
      savPartial = await partialAlertsForOrder(orderNumber);
      for (const item of items) {
        const alert = savPartial.find(a => a.sku && a.sku === item.sku);
        if (alert) item.sav_partial = alert;
      }
    } catch (partialError) {
      console.error('Erreur retours partiels packing:', partialError.message);
    }

    // Poids expédié : c'est ce chiffre qui sera déclaré au transporteur pour tous
    // les colis. La lettre suivie garde son poids forfaitaire de 20 g (cf.
    // laposteController), elle n'est pas concernée.
    const [totalWeight, packagingWeight, carrier] = await Promise.all([
      computeOrderWeight(pool, orderNumber),
      getPackagingWeight(pool),
      // Le transporteur est résolu DÈS LE SCAN, pas au moment d'imprimer :
      // l'écran doit afficher sa couleur et son nom pendant que la personne
      // prépare le colis, et refuser tout de suite un mode de livraison
      // inconnu plutôt que la laisser tout scanner pour rien.
      shippingMethodMapModel.resolve(order.shipping_method)
    ]);

    // Point relais : le préparateur doit pouvoir le corriger sans quitter le
    // packing — un client au téléphone demande parfois un autre point, et le
    // colis est déjà sur la table. Même règle que le reste : un échec de cette
    // lecture ne doit pas empêcher de préparer la commande.
    let relayOptions = { expected: null, networks: [] };
    try {
      relayOptions = {
        expected: carrier?.status === 'mapped'
          ? expectedNetwork(carrier.carrierCode, carrier.deliveryMode)
          : null,
        networks: relayNetworks()
      };
    } catch (relayError) {
      console.error('Erreur options point relais packing:', relayError.message);
    }

    // Livraison le samedi : c'est le transporteur qui sait quels modes s'y
    // prêtent (Chronopost : Chrono 13 et Chrono Relais). Le packing n'affiche
    // l'interrupteur que pour ces commandes.
    let saturdayEligible = false;
    if (carrier?.status === 'mapped') {
      try {
        const adapter = getAdapter(carrier.carrierCode);
        saturdayEligible = typeof adapter.supportsSaturdayDelivery === 'function'
          && adapter.supportsSaturdayDelivery(carrier.deliveryMode);
      } catch (e) { /* transporteur inconnu du registre : pas de samedi */ }
    }

    res.json({
      sav_partial: savPartial,
      hidden_packs: hiddenPacks,
      refunded_items: refundedItems,
      // Rien à expédier : commande remboursée / annulée, ou chaque article
      // remboursé. Le packing grise tout et dit de ranger.
      order_closed: closedLabel
        || (items.length === 0 && refundedItems.length > 0 ? 'remboursée' : null),
      // status : 'mapped' (on sait étiqueter), 'no_label' (rien à imprimer,
      // volontairement) ou 'unknown' (personne ne l'a mappé : on bloque).
      carrier: carrier ? { ...carrier, saturdayEligible } : carrier,
      weight: {
        // Grammes, tare comprise. Le détail permet au préparateur de comprendre
        // l'écart avec la somme des poids produits affichés ligne à ligne.
        total_g: totalWeight,
        packaging_g: packagingWeight
      },
      order: {
        wp_order_id: order.wp_order_id,
        status: order.post_status,
        date: order.post_date,
        shipping_method: order.shipping_method,
        // Le point effectivement utilisé pour l'étiquette : celui saisi à la
        // main prime sur celui de WooCommerce (cf. shipmentController).
        relay_point: order.relay_point_manual || order.relay_point || null,
        relay_point_manual: order.relay_point_manual || null,
        relay_point_options: relayOptions,
        shipping: {
          first_name: order.shipping_first_name,
          last_name: order.shipping_last_name,
          company: order.shipping_company,
          address: order.shipping_address_1,
          address_2: order.shipping_address_2,
          city: order.shipping_city,
          postcode: order.shipping_postcode,
          country: order.shipping_country,
          phone: order.shipping_phone
        },
        // Le téléphone de livraison est souvent vide (toutes les commandes
        // Bpost) : celui de facturation sert de repli, comme à l'étiquetage.
        billing_phone: order.billing_phone,
        email: order.billing_email,
        total: order.order_total
      },
      items
    });
  } catch (error) {
    console.error('Erreur searchOrder packing:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
};

// Lookup un barcode pour le packing
const lookupBarcode = async (req, res) => {
  try {
    const { barcode } = req.params;

    const result = await pool.query(`
      SELECT
        pb.barcode, pb.type, pb.quantity,
        p.wp_product_id, p.wp_parent_id, p.sku, p.post_title
      FROM product_barcodes pb
      JOIN products p ON p.id = pb.product_id
      WHERE pb.barcode = $1
    `, [barcode]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Code-barres inconnu' });
    }

    const row = result.rows[0];
    res.json({
      barcode: row.barcode,
      type: row.type,
      quantity: row.quantity || 1,
      // Un code de carton ingéré depuis BMS arrive SANS quantité : le GTIN-14 ne
      // l'encode pas. Le front doit pouvoir la demander une fois plutôt que de
      // compter 1 en silence (ce que ferait le `|| 1` ci-dessus).
      quantity_known: row.quantity != null,
      wp_product_id: row.wp_product_id,
      wp_parent_id: row.wp_parent_id,
      sku: row.sku,
      name: row.post_title
    });
  } catch (error) {
    console.error('Erreur lookupBarcode packing:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
};

// Mettre à jour l'adresse de livraison d'une commande (correction par le préparateur
// avant génération de l'étiquette). N'écrit que dans la base locale, qui est lue au
// moment de la génération de l'étiquette La Poste.
const updateShipping = async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const {
      first_name, last_name, company,
      address, address_2, city, postcode, country, phone
    } = req.body || {};

    // Champs minimaux requis pour une étiquette exploitable
    if (!address || !city || !postcode) {
      return res.status(400).json({ error: 'Adresse, ville et code postal sont obligatoires' });
    }

    const result = await pool.query(`
      UPDATE orders SET
        shipping_first_name = $1,
        shipping_last_name = $2,
        shipping_company = $3,
        shipping_address_1 = $4,
        shipping_address_2 = $5,
        shipping_city = $6,
        shipping_postcode = $7,
        shipping_country = COALESCE(NULLIF($8, ''), shipping_country),
        shipping_phone = $9
      WHERE wp_order_id = $10
      RETURNING
        shipping_first_name, shipping_last_name, shipping_company,
        shipping_address_1, shipping_address_2,
        shipping_city, shipping_postcode, shipping_country, shipping_phone
    `, [
      (first_name || '').trim(),
      (last_name || '').trim(),
      (company || '').trim() || null,
      address.trim(),
      (address_2 || '').trim() || null,
      city.trim(),
      postcode.trim(),
      (country || '').trim(),
      (phone || '').trim() || null,
      orderNumber
    ]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Commande introuvable' });
    }

    const row = result.rows[0];
    res.json({
      shipping: {
        first_name: row.shipping_first_name,
        last_name: row.shipping_last_name,
        company: row.shipping_company,
        address: row.shipping_address_1,
        address_2: row.shipping_address_2,
        city: row.shipping_city,
        postcode: row.shipping_postcode,
        country: row.shipping_country,
        phone: row.shipping_phone
      }
    });
  } catch (error) {
    console.error('Erreur updateShipping packing:', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
};

module.exports = {
  searchOrder,
  lookupBarcode,
  updateShipping
};
