const productModel = require('../models/productModel');
const nextoreModel = require('../models/nextoreModel');
const advancedFilterService = require('../services/advancedFilterService');
const bmsApiModel = require('../models/bmsApiModel');
const needsCalculationModel = require('../models/needsCalculationModel');
const pool = require('../config/database');
const { buildVariationLabel } = require('../utils/variationLabel');

/**
 * Récupère tous les produits
 * GET /api/products
 */
exports.getAll = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;

    const products = await productModel.getAll(limit, offset);
    const total = await productModel.count();

    res.json({
      success: true,
      data: products,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + limit < total
      }
    });
  } catch (error) {
    console.error('Error getting products:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère un produit par ID
 * GET /api/products/:id
 */
exports.getById = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const product = await productModel.getById(productId);

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    res.json({ success: true, data: product });
  } catch (error) {
    console.error('Error getting product:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Recherche simple de produits
 * GET /api/products/search?q=fraise
 */
exports.search = async (req, res) => {
  try {
    const searchTerm = req.query.q || '';
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;

    const products = await productModel.search(searchTerm, limit, offset);

    res.json({ success: true, data: products });
  } catch (error) {
    console.error('Error searching products:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Filtre produits par catégorie
 * GET /api/products/category/:category
 */
exports.getByCategory = async (req, res) => {
  try {
    const category = req.params.category;
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;

    const products = await productModel.getByCategory(category, limit, offset);

    res.json({ success: true, data: products });
  } catch (error) {
    console.error('Error getting products by category:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère toutes les catégories
 * GET /api/products/categories/list
 */
exports.getCategories = async (req, res) => {
  try {
    const categories = await productModel.getCategories();
    res.json({ success: true, data: categories });
  } catch (error) {
    console.error('Error getting categories:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les statistiques de stock
 * GET /api/products/stock-summary
 */
exports.getStockSummary = async (req, res) => {
  try {
    const summary = await productModel.getStockSummary();
    res.json({ success: true, data: summary });
  } catch (error) {
    console.error('Error getting stock summary:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère l'historique des ventes d'un produit
 * GET /api/products/:id/sales-history
 */
exports.getSalesHistory = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const limit = parseInt(req.query.limit) || 50;

    const history = await productModel.getSalesHistory(productId, limit);

    res.json({ success: true, data: history });
  } catch (error) {
    console.error('Error getting sales history:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les clients ayant acheté un produit
 * GET /api/products/:id/customers
 */
exports.getCustomers = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const limit = parseInt(req.query.limit) || 50;

    const customers = await productModel.getCustomers(productId, limit);

    res.json({ success: true, data: customers });
  } catch (error) {
    console.error('Error getting product customers:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les produits liés (achetés ensemble)
 * GET /api/products/:id/related
 */
exports.getRelatedProducts = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const limit = parseInt(req.query.limit) || 10;

    const products = await advancedFilterService.getRelatedProducts(productId, limit);

    res.json({ success: true, data: products });
  } catch (error) {
    console.error('Error getting related products:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Met à jour le coût personnalisé d'un produit
 * PUT /api/products/:id/cost
 * Body: { cost_price_custom: 5.20 }
 */
exports.updateCostPrice = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const { cost_price_custom } = req.body;

    if (cost_price_custom === undefined || cost_price_custom === null) {
      return res.status(400).json({
        success: false,
        error: 'cost_price_custom is required'
      });
    }

    const product = await productModel.updateCostPrice(productId, cost_price_custom);

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    res.json({
      success: true,
      message: 'Cost price updated successfully',
      data: product
    });
  } catch (error) {
    console.error('Error updating cost price:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Toggle exclude_from_reorder
 * PATCH /api/products/:id/exclude-reorder
 */
exports.toggleExcludeReorder = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    // Toggle le produit lui-meme
    const result = await pool.query(
      `UPDATE products SET exclude_from_reorder = NOT COALESCE(exclude_from_reorder, false) WHERE wp_product_id = $1 RETURNING wp_product_id, exclude_from_reorder, product_type`,
      [productId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }
    const product = result.rows[0];
    // Si c'est un variable (parent), toggle aussi toutes ses variations
    if (product.product_type === 'variable') {
      await pool.query(
        `UPDATE products SET exclude_from_reorder = $1 WHERE wp_parent_id = $2`,
        [product.exclude_from_reorder, productId]
      );
    }
    res.json({ success: true, data: product });
  } catch (error) {
    console.error('Error toggling exclude_from_reorder:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Toggle track_stock (équivalent ATUM Control Switch)
 * PATCH /api/products/:id/track-stock
 */
exports.toggleTrackStock = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    // Toggle le produit lui-meme
    const result = await pool.query(
      `UPDATE products SET track_stock = NOT COALESCE(track_stock, true) WHERE wp_product_id = $1 RETURNING wp_product_id, track_stock, product_type`,
      [productId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }
    const product = result.rows[0];
    // Si c'est un variable (parent), toggle aussi toutes ses variations
    if (product.product_type === 'variable') {
      await pool.query(
        `UPDATE products SET track_stock = $1 WHERE wp_parent_id = $2`,
        [product.track_stock, productId]
      );
    }
    res.json({ success: true, data: product });
  } catch (error) {
    console.error('Error toggling track_stock:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les produits pour l'onglet Stats avec pagination et tri
 * GET /api/products/stats-list?limit=50&offset=0&search=&sortBy=qty_sold&sortOrder=DESC
 */
// Construit les options du modèle stats à partir des query params (partagé listing + export)
function buildStatsOpts(query) {
  let filters = [];
  if (query.filters) {
    try { const p = JSON.parse(query.filters); if (Array.isArray(p)) filters = p; } catch { /* ignore */ }
  }
  return {
    searchTerm: query.search || '',
    sortBy: query.sortBy || 'qty_sold',
    sortOrder: query.sortOrder || 'DESC',
    dateFrom: query.dateFrom || null,
    dateTo: query.dateTo || null,
    country: query.country || null,
    filters,
    matchType: query.matchType === 'any' ? 'any' : 'all',
  };
}

/**
 * Vue « Par mois » de l'onglet Stats : même sélection que la liste, déclinée par mois
 * GET /api/products/stats-monthly?search=&filters=&dateFrom=&dateTo=&country=&limit=
 */
exports.getStatsMonthly = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const rows = await productModel.getMonthlyForStats({ ...buildStatsOpts(req.query), limit });
    res.json({ success: true, data: rows });
  } catch (error) {
    console.error('Error getting products stats monthly:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.getStatsListing = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;

    const products = await productModel.getAllForStats({ ...buildStatsOpts(req.query), limit, offset });
    // Le total (après filtres) est renvoyé par la fenêtre COUNT(*) OVER() sur chaque ligne
    const total = products.length > 0 ? parseInt(products[0].total_count) : 0;

    res.json({
      success: true,
      data: products,
      pagination: { total, limit, offset, hasMore: offset + limit < total }
    });
  } catch (error) {
    console.error('Error getting products stats listing:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Liste des pays pour le filtre de l'onglet Stats
 * GET /api/products/stats-countries
 */
exports.getStatsCountries = async (req, res) => {
  try {
    const countries = await productModel.getStatsCountries();
    res.json({ success: true, data: countries });
  } catch (error) {
    console.error('Error getting stats countries:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Valeurs distinctes pour les filtres à liste (marque, catégorie, fournisseur…)
 * GET /api/products/stats-filter-options
 */
exports.getStatsFilterOptions = async (req, res) => {
  try {
    // Contexte optionnel : ?brand= / ?subBrand= / ?category= / ?subCategory=
    // (les pages de détail ne proposent que ce qui existe dans leur périmètre)
    const { brand, subBrand, category, subCategory } = req.query;
    res.json({
      success: true,
      data: await productModel.getStatsFilterOptions({ brand, subBrand, category, subCategory }),
    });
  } catch (error) {
    console.error('Error getting stats filter options:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Segments enregistrés de l'onglet Stats Produits (partagés)
 * GET    /api/products/segments
 * POST   /api/products/segments
 * PUT    /api/products/segments/:id
 * DELETE /api/products/segments/:id
 */
exports.listSegments = async (req, res) => {
  try {
    res.json({ success: true, data: await productModel.listSegments() });
  } catch (error) {
    console.error('Error listing segments:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.createSegment = async (req, res) => {
  try {
    const { name, matchType, filters } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ success: false, error: 'Nom requis' });
    const seg = await productModel.createSegment({
      name: name.trim(), matchType, filters,
      createdBy: req.user && req.user.id ? req.user.id : null,
    });
    res.json({ success: true, data: seg });
  } catch (error) {
    console.error('Error creating segment:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.updateSegment = async (req, res) => {
  try {
    const { name, matchType, filters } = req.body;
    const seg = await productModel.updateSegment(parseInt(req.params.id), { name, matchType, filters });
    if (!seg) return res.status(404).json({ success: false, error: 'Segment introuvable' });
    res.json({ success: true, data: seg });
  } catch (error) {
    console.error('Error updating segment:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.deleteSegment = async (req, res) => {
  try {
    const ok = await productModel.deleteSegment(parseInt(req.params.id));
    if (!ok) return res.status(404).json({ success: false, error: 'Segment introuvable' });
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting segment:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Export CSV/XLSX de la liste stats filtrée (toutes les lignes, pas juste la page)
 * GET /api/products/stats-list/export?format=csv|xlsx&...filtres
 */
exports.getStatsExport = async (req, res) => {
  try {
    const format = (req.query.format || 'csv').toLowerCase();
    const rows = await productModel.getAllForStats({ ...buildStatsOpts(req.query), limit: 100000, offset: 0 });

    const fmtDate = (d) => (d ? new Date(d).toISOString().split('T')[0] : '');
    const HEADERS = ['Nom', 'SKU', 'Type', 'Marque', 'Catégorie', 'Fournisseur', 'Stock', 'Vendu', 'Ventes/j', 'Couv. (j)',
      '1ère vente', 'Dernière vente', 'Prix TTC', 'Coût unit.', 'Valeur stock HT', 'CA TTC', 'CA HT', 'Coût HT', 'Marge HT', '% Marge'];

    const data = rows.map(p => [
      p.post_title || '', p.sku || '', p.product_type || '',
      p.brand || '', p.category || '', p.supplier || '',
      parseInt(p.stock) || 0, parseInt(p.qty_sold) || 0,
      p.velocity != null ? parseFloat(p.velocity) : '',
      p.coverage_days != null ? parseInt(p.coverage_days) : '',
      fmtDate(p.first_sold), fmtDate(p.last_sold),
      p.price != null ? parseFloat(p.price).toFixed(2) : '',
      parseFloat(p.unit_cost || 0).toFixed(2),
      p.stock_value != null ? parseFloat(p.stock_value).toFixed(2) : '',
      parseFloat(p.ca_ttc || 0).toFixed(2), parseFloat(p.ca_ht || 0).toFixed(2),
      parseFloat(p.cost_ht || 0).toFixed(2), parseFloat(p.margin_ht || 0).toFixed(2),
      parseFloat(p.margin_percent || 0).toFixed(1),
    ]);

    if (format === 'xlsx') {
      const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      let xml = `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/></Style></Styles>
<Worksheet ss:Name="Produits"><Table>
<Row>${HEADERS.map(h => `<Cell ss:StyleID="h"><Data ss:Type="String">${esc(h)}</Data></Cell>`).join('')}</Row>`;
      for (const r of data) {
        xml += `<Row>${r.map(v => {
          const isNum = v !== '' && v != null && !isNaN(v) && typeof v !== 'string';
          return `<Cell><Data ss:Type="${isNum ? 'Number' : 'String'}">${esc(v)}</Data></Cell>`;
        }).join('')}</Row>`;
      }
      xml += '</Table></Worksheet></Workbook>';
      res.setHeader('Content-Type', 'application/vnd.ms-excel');
      res.setHeader('Content-Disposition', 'attachment; filename="produits_stats.xls"');
      return res.send(xml);
    }

    const lines = [HEADERS.join(';')];
    for (const r of data) lines.push(r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';'));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="produits_stats.csv"');
    return res.send('﻿' + lines.join('\n'));
  } catch (error) {
    console.error('Error exporting products stats:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les produits pour le catalogue (paramétrage)
 * GET /api/products/catalog
 */
exports.getCatalogList = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;
    const search = req.query.search || '';
    const stockTab = req.query.stockTab || 'all';
    const sortBy = req.query.sortBy || null;
    const sortDir = req.query.sortDir || 'desc';
    const brand = req.query.brand || '';
    const subBrand = req.query.subBrand || '';
    const supplierId = parseInt(req.query.supplierId) || '';
    const category = req.query.category || '';
    const subCategory = req.query.subCategory || '';
    const showHiddenParam = req.query.showHidden; // undefined | 'true' | 'only'
    const trackStockOnly = !showHiddenParam;
    const onlyHidden = showHiddenParam === 'only';

    // Filtre « Statut WC » : voir les produits qui ne sont PAS en ligne, et
    // notamment ceux qui gardent du stock. Vide = pas de filtre.
    const wcStatus = req.query.wcStatus || '';

    // Vue à plat : une ligne par article (simple, pack, déclinaison), sans
    // tête de ligne variable, triée et paginée article par article.
    const flat = req.query.flat === 'true';

    const { parents, variations, flatTotal } = await productModel.getAllForCatalog(limit, offset, search, trackStockOnly, stockTab, sortBy, sortDir, brand, onlyHidden, subBrand, supplierId, category, subCategory, wcStatus, flat);
    const counts = await productModel.countForCatalog(search, trackStockOnly, stockTab, brand, onlyHidden, subBrand, supplierId, category, subCategory, wcStatus);
    const { totalStockValue } = counts;
    const total = flat ? flatTotal : counts.total;
    const totalWithVariations = flat ? flatTotal : counts.totalWithVariations;

    // Stock boutiques (Nextore) rapproché par EAN — MTP (1) et CAST (2)
    try {
      const ids = [...parents.map((p) => p.id), ...variations.map((v) => v.id)];
      const boutiqueStock = await nextoreModel.getBoutiqueStockByWcIds(ids);
      const attach = (row) => {
        const b = boutiqueStock[row.id];
        row.boutique_mtp = b && b[1] != null ? b[1] : null;
        row.boutique_cast = b && b[2] != null ? b[2] : null;
      };
      parents.forEach(attach);
      variations.forEach(attach);
    } catch (e) {
      console.error('Catalog: stock boutiques indisponible:', e.message);
    }

    res.json({
      success: true,
      data: { parents, variations },
      pagination: { total, totalWithVariations, totalStockValue, limit, offset, hasMore: offset + limit < total }
    });
  } catch (error) {
    console.error('Error getting catalog list:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Retourne les marques et sous-marques ayant au moins 1 produit publié
 * GET /api/products/catalog-brands
 */
exports.getCatalogBrands = async (req, res) => {
  try {
    const items = await productModel.getBrandsForCatalog();
    res.json({ success: true, data: items });
  } catch (error) {
    console.error('Error getting catalog brands:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Retourne les fournisseurs ayant au moins 1 produit publie rattache
 * GET /api/products/catalog-suppliers
 */
exports.getCatalogSuppliers = async (req, res) => {
  try {
    const items = await productModel.getSuppliersForCatalog();
    res.json({ success: true, data: items });
  } catch (error) {
    console.error('Error getting catalog suppliers:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Retourne les categories et sous-categories ayant au moins 1 produit publie
 * GET /api/products/catalog-categories
 */
exports.getCatalogCategories = async (req, res) => {
  try {
    const items = await productModel.getCategoriesForCatalog();
    res.json({ success: true, data: items });
  } catch (error) {
    console.error('Error getting catalog categories:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Exporte le catalogue complet en CSV ou XLS
 * GET /api/products/catalog/export?format=csv|xlsx&search=...&supplierId=...
 */
exports.getCatalogExport = async (req, res) => {
  try {
    const search = req.query.search || '';
    const format = (req.query.format || 'csv').toLowerCase();
    const stockTab = req.query.stockTab || 'all';
    const supplierId = parseInt(req.query.supplierId) || '';

    const { parents, variations } = await productModel.getAllForCatalog(99999, 0, search, true, stockTab, null, 'desc', '', false, '', supplierId);

    const variationsByParent = new Map();
    for (const v of variations) {
      if (!variationsByParent.has(v.wp_parent_id)) variationsByParent.set(v.wp_parent_id, []);
      variationsByParent.get(v.wp_parent_id).push(v);
    }

    const rows = [];
    for (const p of parents) {
      if (p.product_type === 'variable') {
        const children = variationsByParent.get(p.wp_product_id) || [];
        for (const v of children) {
          const pr = v.discounted_price != null ? parseFloat(v.discounted_price) : parseFloat(v.price);
          const co = parseFloat(v.cost_price);
          const margin = pr && co ? ((pr - co) / pr * 100).toFixed(1) : '';
          rows.push([
            p.post_title,
            v.post_title.replace(p.post_title + ' - ', '').replace(p.post_title, '') || v.post_title,
            v.sku || '',
            'variation',
            v.price != null ? parseFloat(v.price) : '',
            v.discounted_price != null ? parseFloat(v.discounted_price) : '',
            v.cost_price != null ? parseFloat(v.cost_price) : '',
            margin,
            v.weight != null ? parseFloat(v.weight) : '',
            parseInt(v.stock) || 0,
            parseInt(v.incoming_qty) || 0,
            parseInt(v.sales_30d) || 0,
          ]);
        }
      } else {
        const pr = p.discounted_price != null ? parseFloat(p.discounted_price) : parseFloat(p.price);
        const co = parseFloat(p.cost_price);
        const margin = pr && co ? ((pr - co) / pr * 100).toFixed(1) : '';
        rows.push([
          '',
          p.post_title,
          p.sku || '',
          p.product_type === 'woosb' ? 'pack' : 'simple',
          p.price != null ? parseFloat(p.price) : '',
          p.discounted_price != null ? parseFloat(p.discounted_price) : '',
          p.cost_price != null ? parseFloat(p.cost_price) : '',
          margin,
          p.weight != null ? parseFloat(p.weight) : '',
          parseInt(p.stock) || 0,
          parseInt(p.incoming_qty) || 0,
          parseInt(p.sales_30d) || 0,
        ]);
      }
    }

    const HEADERS = ['Famille', 'Nom', 'SKU', 'Type', 'Prix TTC', 'Tarif Remisé', 'Coût HT', 'Marge %', 'Poids', 'Stock', 'Arrivages', 'Ventes 30j'];

    if (format === 'csv') {
      const lines = [HEADERS.join(';')];
      for (const r of rows) {
        lines.push(r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';'));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="catalogue.csv"');
      return res.send('﻿' + lines.join('\n'));
    }

    if (format === 'xlsx') {
      const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      let xml = `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/></Style></Styles>
<Worksheet ss:Name="Catalogue"><Table>
<Row>${HEADERS.map(h => `<Cell ss:StyleID="h"><Data ss:Type="String">${esc(h)}</Data></Cell>`).join('')}</Row>`;
      for (const r of rows) {
        xml += `<Row>${r.map(v => {
          const isNum = v !== '' && v != null && !isNaN(v) && typeof v !== 'string';
          return `<Cell><Data ss:Type="${isNum ? 'Number' : 'String'}">${esc(v)}</Data></Cell>`;
        }).join('')}</Row>`;
      }
      xml += '</Table></Worksheet></Workbook>';
      res.setHeader('Content-Type', 'application/vnd.ms-excel');
      res.setHeader('Content-Disposition', 'attachment; filename="catalogue.xls"');
      return res.send(xml);
    }

    res.status(400).json({ success: false, error: 'Format inconnu. Utilisez ?format=csv ou ?format=xlsx' });
  } catch (error) {
    console.error('Error exporting catalog:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Recupere les variations d'un produit parent pour le catalogue
 * GET /api/products/:id/catalog-variations
 */
exports.getCatalogVariations = async (req, res) => {
  try {
    const wpProductId = parseInt(req.params.id);
    const result = await pool.query(`
      SELECT p.id, p.wp_product_id, p.post_title, p.sku,
        COALESCE(p.stock, 0) as stock, p.regular_price,
        COALESCE(p.image_url, (SELECT image_url FROM products WHERE wp_product_id = $1)) as image_url
      FROM products p
      WHERE p.wp_parent_id = $1 AND p.product_type = 'variation'
      ORDER BY p.post_title ASC
    `, [wpProductId]);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error getting catalog variations:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les données d'un produit pour la fiche catalogue
 * GET /api/products/:id/catalog
 */
exports.getCatalogDetail = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const product = await productModel.getForCatalogDetail(productId);

    if (!product) {
      return res.status(404).json({ success: false, error: 'Produit non trouvé' });
    }

    res.json({ success: true, data: product });
  } catch (error) {
    console.error('Error getting catalog detail:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les variations d'un produit pour l'onglet Stats
 * GET /api/products/:id/variations-stats
 */
exports.getVariationsStats = async (req, res) => {
  try {
    const productId = req.params.id;
    const dateFrom = req.query.dateFrom || null;
    const dateTo = req.query.dateTo || null;
    const country = req.query.country || null;
    const variations = await productModel.getVariationsForStats(productId, dateFrom, dateTo, country);

    res.json({ success: true, data: variations });
  } catch (error) {
    console.error('Error getting product variations stats:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Récupère les codes-barres d'un produit
 * GET /api/products/:id/barcodes
 */
exports.getProductBarcodes = async (req, res) => {
  try {
    const wpProductId = parseInt(req.params.id);
    const product = await pool.query('SELECT id FROM products WHERE wp_product_id = $1', [wpProductId]);
    if (!product.rows[0]) return res.status(404).json({ success: false, error: 'Produit introuvable' });
    const barcodes = await productModel.getBarcodes(product.rows[0].id);
    res.json({ success: true, data: barcodes });
  } catch (error) {
    console.error('Error getting barcodes:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Recupere les variations d'un produit parent avec leurs codes-barres
 * GET /api/products/:id/variations-barcodes
 */
exports.getVariationsBarcodes = async (req, res) => {
  try {
    const wpProductId = parseInt(req.params.id);
    const parentResult = await pool.query('SELECT post_title FROM products WHERE wp_product_id = $1', [wpProductId]);
    const parentTitle = parentResult.rows[0]?.post_title;

    const variations = await pool.query(`
      SELECT p.id, p.wp_product_id, p.post_title, p.sku, COALESCE(p.stock, 0) as stock, p.product_attributes
      FROM products p
      WHERE p.wp_parent_id = $1 AND p.product_type = 'variation' AND p.wc_deleted_at IS NULL
      ORDER BY p.post_title ASC
    `, [wpProductId]);

    const result = [];
    for (const v of variations.rows) {
      const barcodes = await productModel.getBarcodes(v.id);
      const { product_attributes, ...rest } = v;
      result.push({ ...rest, post_title: buildVariationLabel(v.post_title, parentTitle, product_attributes), barcodes });
    }

    res.json({ success: true, data: result });
  } catch (error) {
    console.error('Error getting variations barcodes:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Recupere les besoins par variation pour un produit parent
 * GET /api/products/:id/variations-needs
 */
exports.getVariationsNeeds = async (req, res) => {
  try {
    const wpProductId = parseInt(req.params.id);
    const parentResult = await pool.query('SELECT post_title FROM products WHERE wp_product_id = $1', [wpProductId]);
    const parentTitle = parentResult.rows[0]?.post_title;

    const variations = await pool.query(`
      SELECT p.id, p.wp_product_id, p.post_title, p.sku, COALESCE(p.stock, 0)::int as stock, p.product_attributes
      FROM products p
      WHERE p.wp_parent_id = $1 AND p.product_type = 'variation' AND p.wc_deleted_at IS NULL
      ORDER BY p.post_title ASC
    `, [wpProductId]);

    // Arrivages en cours par variation (internal id)
    const varIds = variations.rows.map(v => v.id);
    let incomingMap = new Map();
    if (varIds.length > 0) {
      const incomingResult = await pool.query(`
        SELECT poi.product_id, COALESCE(SUM((poi.qty_ordered * COALESCE(poi.units_per_qty, 1) - poi.units_received)), 0)::int as incoming_qty
        FROM purchase_order_items poi
        JOIN purchase_orders po ON poi.purchase_order_id = po.id
        WHERE po.status IN ('sent', 'confirmed', 'shipped', 'partial')
          AND poi.product_id = ANY($1)
        GROUP BY poi.product_id
      `, [varIds]);
      for (const row of incomingResult.rows) {
        incomingMap.set(parseInt(row.product_id), parseInt(row.incoming_qty) || 0);
      }
    }

    // Calculer les besoins par variation
    const result = [];
    for (const v of variations.rows) {
      const needs = await needsCalculationModel.calculateProductNeeds(v.wp_product_id, 1, 1);
      const { product_attributes, ...rest } = v;
      result.push({
        ...rest,
        post_title: buildVariationLabel(v.post_title, parentTitle, product_attributes),
        incoming_qty: incomingMap.get(v.id) || 0,
        ...needs
      });
    }

    res.json({ success: true, data: result });
  } catch (error) {
    console.error('Error getting variations needs:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Ajoute un code-barre à un produit
 * POST /api/products/:id/barcodes
 */
exports.addProductBarcode = async (req, res) => {
  try {
    const wpProductId = parseInt(req.params.id);
    const { barcode, type, quantity } = req.body;

    if (!barcode || !type || !['unit', 'pack'].includes(type)) {
      return res.status(400).json({ success: false, error: 'barcode et type (unit/pack) requis' });
    }

    const product = await pool.query('SELECT id FROM products WHERE wp_product_id = $1', [wpProductId]);
    if (!product.rows[0]) return res.status(404).json({ success: false, error: 'Produit introuvable' });

    const qty = type === 'pack' && quantity ? parseInt(quantity) : null;
    const result = await productModel.addBarcode(product.rows[0].id, barcode.trim(), type, qty, req.user?.id || null);
    res.json({ success: true, data: result });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ success: false, error: 'Ce code-barre existe déjà pour ce produit' });
    }
    console.error('Error adding barcode:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Supprime un code-barre
 * DELETE /api/products/:id/barcodes/:barcodeId
 */
exports.deleteProductBarcode = async (req, res) => {
  try {
    const barcodeId = parseInt(req.params.barcodeId);
    const result = await productModel.deleteBarcode(barcodeId);

    if (!result) {
      return res.status(404).json({ success: false, error: 'Code-barre non trouvé' });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting barcode:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Import CSV de codes-barres unitaires
 * POST /api/products/barcodes/import
 */
/**
 * Récupère le code-barre BMS pour un produit donné
 * POST /api/products/:id/barcodes/fetch-bms
 */
exports.fetchBmsBarcode = async (req, res) => {
  try {
    if (await require('../services/bmsCut').isCut()) {
      return res.status(409).json({ success: false, error: 'BMS est coupé : les codes-barres se saisissent chez nous (réception, PDA, fiche produit).' });
    }
    const productId = parseInt(req.params.id);
    const product = await pool.query('SELECT id, sku FROM products WHERE wp_product_id = $1', [productId]);
    if (!product.rows[0]?.sku) {
      return res.status(404).json({ success: false, error: 'Produit ou SKU introuvable' });
    }

    const { id: internalId, sku } = product.rows[0];

    // Chercher dans le cache BMS ou fetcher
    const bmsProducts = await bmsApiModel.getCatalogProducts();
    const bmsProduct = bmsProducts.find(p => p.sku === sku);

    if (!bmsProduct || !bmsProduct.barcode) {
      return res.json({ success: true, data: null, message: 'Aucun code-barre trouve dans BMS pour ce SKU' });
    }

    // Inserer si pas deja present
    const result = await pool.query(
      'INSERT INTO product_barcodes (product_id, barcode, type) VALUES ($1, $2, $3) ON CONFLICT (product_id, barcode) DO NOTHING RETURNING *',
      [internalId, bmsProduct.barcode, 'unit']
    );

    if (result.rows[0]) {
      res.json({ success: true, data: result.rows[0], message: 'Code-barre importe depuis BMS' });
    } else {
      res.json({ success: true, data: null, message: 'Ce code-barre existe deja' });
    }
  } catch (error) {
    console.error('Error fetching BMS barcode:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Sync tous les codes-barres depuis BMS pour les produits qui n'en ont pas
 * Appelé par le cron
 */
/**
 * Un code-barre de carton est un GTIN-14 : chiffre indicateur de conditionnement
 * (1 à 8) + les 12 premiers chiffres du GTIN-13 de l'unité + nouvelle clé de
 * contrôle. On peut donc reconnaître mécaniquement qu'un code supplémentaire
 * désigne le CARTON du même produit — vérifié sur les données BMS :
 *   unité 3662572948479 -> carton 1(366257294847)6
 * Les codes supplémentaires qui ne suivent pas cette règle (anciens codes
 * recyclés, références alternatives) restent typés « unité ».
 *
 * Le GTIN-14 n'encode PAS la quantité par carton : elle reste à renseigner, une
 * seule fois, par l'opérateur au premier scan.
 */
const isCartonBarcode = (principal, candidate) => {
  const p = String(principal || '').trim();
  const c = String(candidate || '').trim();
  if (p.length !== 13 || c.length !== 14) return false;
  if (!/^[1-8]$/.test(c[0])) return false;        // 0 = même niveau, 9 = quantité variable
  return c.slice(1, 13) === p.slice(0, 12);
};
exports.isCartonBarcode = isCartonBarcode;

/**
 * Filtre d'ingestion : le champ `additionnal_barcodes` de BMS contient de la saisie
 * libre, pas seulement des codes — relevé le 10/09/2026 : « è », « f », une URL,
 * une date (« 08-2029 »), des emplacements (« E 6-2 »), et surtout des EAN précédés
 * d'une frappe parasite (« f3760230726367 », « >3666528044413 »). On n'accepte que :
 *   - un code numérique de 8 à 14 chiffres (EAN-8, UPC-A, EAN-13, GTIN-14) ;
 *   - un code alphanumérique MAJUSCULE de 8 à 20 caractères (Code 128) — c'est le
 *     format des codes « Z » + 11 chiffres imprimés sur les packs Vaporesso/Aspire.
 * Les numéros de lot (« LOT… ») sont écartés : ce ne sont pas des codes produit.
 */
const isPlausibleBarcode = (code) => {
  const c = String(code || '').trim();
  if (/^LOT/i.test(c)) return false;
  return /^[0-9]{8,14}$/.test(c) || /^[A-Z0-9]{8,20}$/.test(c);
};
exports.isPlausibleBarcode = isPlausibleBarcode;

/**
 * Synchronise les codes-barres depuis BMS (cron horaire).
 *
 * Ingère le code principal ET les `additionnal_barcodes` — ces derniers portent
 * les codes de carton, invisibles tant que la synchro lisait la v1.
 *
 * N'ÉCRASE JAMAIS une ligne existante (`ON CONFLICT DO NOTHING`) : un code
 * requalifié à la main par un opérateur, ou une quantité par carton saisie au
 * scan, doit survivre à tous les passages suivants.
 */
/**
 * Codes-barres depuis la fiche WooCommerce (champ « GTIN, UPC, EAN… »,
 * `products.global_unique_id`, ramené par yousync). Remplace la synchro BMS à
 * la coupure : les codes se saisissent surtout en réception chez nous, mais le
 * créateur de fiche en met parfois un sur le site. Ajout seulement, en code
 * unité, jamais un code déjà porté par un AUTRE produit (le packing résoudrait
 * au hasard).
 */
exports.syncBarcodesFromSite = async () => {
  const { rows } = await pool.query(`
    SELECT p.id, trim(p.global_unique_id) AS code
      FROM products p
     WHERE p.post_status <> 'trash'
       AND p.product_type IN ('simple', 'variation')
       AND trim(COALESCE(p.global_unique_id, '')) <> ''
       AND NOT EXISTS (SELECT 1 FROM product_barcodes b WHERE b.barcode = trim(p.global_unique_id))
  `);
  let added = 0;
  let skipped = 0;
  for (const r of rows) {
    if (!isPlausibleBarcode(r.code)) { skipped++; continue; }
    const res = await pool.query(
      `INSERT INTO product_barcodes (product_id, barcode, type)
       SELECT $1, $2::text, 'unit'
        WHERE NOT EXISTS (SELECT 1 FROM product_barcodes WHERE barcode = $2::text)
       ON CONFLICT (product_id, barcode) DO NOTHING`,
      [r.id, r.code]
    );
    added += res.rowCount;
  }
  return { added, skipped, total: rows.length };
};

exports.syncBarcodesFromBMS = async () => {
  await require('../services/bmsCut').assertNotCut('La synchronisation depuis BMS');
  console.log('[BMS Barcode Sync] Debut...');
  try {
    // Tous les produits ayant un SKU : on ne se limite plus à ceux dépourvus de
    // code, puisqu'il s'agit désormais aussi d'ajouter les codes de carton aux
    // produits qui ont déjà leur code unité.
    const localProducts = await pool.query(`
      SELECT id, sku FROM products WHERE sku IS NOT NULL AND sku != ''
    `);
    if (localProducts.rows.length === 0) return { synced: 0, units: 0, cartons: 0, total: 0 };

    const bmsProducts = await bmsApiModel.getCatalogProducts();
    const bmsBySku = new Map();
    for (const bp of bmsProducts) {
      if (bp.sku) bmsBySku.set(bp.sku, bp);
    }
    console.log(`[BMS Barcode Sync] ${bmsBySku.size} produits BMS lus`);

    // Propriétaire actuel de chaque code : un même code-barre ne doit JAMAIS
    // désigner deux produits, sinon le lookup du packing (sans ORDER BY) résout
    // au hasard. Mesuré : 16 codes BMS sont déjà portés par un autre produit —
    // on les laisse de côté plutôt que de créer l'ambiguïté.
    const owners = new Map();
    const knownByProduct = new Map();   // product_id -> Set(codes deja connus)
    const { rows: existingRows } = await pool.query('SELECT product_id, barcode FROM product_barcodes');
    for (const r of existingRows) {
      if (!owners.has(r.barcode)) owners.set(r.barcode, new Set());
      owners.get(r.barcode).add(r.product_id);
      if (!knownByProduct.has(r.product_id)) knownByProduct.set(r.product_id, new Set());
      knownByProduct.get(r.product_id).add(r.barcode);
    }

    let units = 0, cartons = 0, touched = 0, ambigus = 0;
    for (const product of localProducts.rows) {
      const bp = bmsBySku.get(product.sku);
      if (!bp) continue;

      const extras = (Array.isArray(bp.additionnal_barcodes) ? bp.additionnal_barcodes : [])
        .map(e => String(e || '').trim()).filter(Boolean);
      const principal = bp.barcode ? String(bp.barcode).trim() : null;

      // Codes unité de référence : le principal BMS, ses codes supplémentaires et
      // ceux que NOUS connaissons déjà. Comparer au seul principal BMS ratait les
      // 86 produits où BMS garde un code différent du nôtre — FR-K 3mg : BMS a
      // 3662572952896, notre EAN est 3662572947953, et son carton
      // 13662572947950 dérive du nôtre (constaté le 10/09/2026).
      const references = new Set([principal, ...extras, ...(knownByProduct.get(product.id) || [])]
        .filter(c => c && /^[0-9]{13}$/.test(c)));

      const codes = [];
      for (const code of [principal, ...extras]) {
        if (!code || !isPlausibleBarcode(code)) continue;
        const carton = [...references].some(ref => isCartonBarcode(ref, code));
        codes.push({ barcode: code, type: carton ? 'pack' : 'unit' });
      }
      if (codes.length === 0) continue;

      for (const c of codes) {
        const own = owners.get(c.barcode);
        if (own && !own.has(product.id)) { ambigus++; continue; }  // code d'un autre produit
        const res = await pool.query(
          `INSERT INTO product_barcodes (product_id, barcode, type, quantity)
           VALUES ($1, $2, $3, NULL)
           ON CONFLICT (product_id, barcode) DO NOTHING`,
          [product.id, c.barcode, c.type]
        );
        if (res.rowCount > 0) {
          touched++;
          if (c.type === 'pack') cartons++; else units++;
          if (!owners.has(c.barcode)) owners.set(c.barcode, new Set());
          owners.get(c.barcode).add(product.id);
        }
      }
    }

    console.log(`[BMS Barcode Sync] ${touched} codes ajoutes (${units} unite, ${cartons} carton), ${ambigus} ecartes car deja sur un autre produit`);
    return { synced: touched, units, cartons, ambigus, total: localProducts.rows.length };
  } catch (error) {
    console.error('[BMS Barcode Sync] Erreur:', error.message);
    throw error;
  }
};

exports.importBarcodes = async (req, res) => {
  try {
    const { rows } = req.body;

    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ success: false, error: 'rows requis (tableau de {sku, barcode})' });
    }

    const results = await productModel.importBarcodes(rows);
    res.json({ success: true, data: results });
  } catch (error) {
    console.error('Error importing barcodes:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Cache court des emplacements BMS (1 appel API par SKU, pas d'endpoint bulk cote BMS)
const shelfLocationCache = new Map(); // sku -> { locations, expiry }
const SHELF_LOCATION_TTL = 10 * 60 * 1000;

const getShelfLocationsCached = async (sku) => {
  // BMS coupé : l'emplacement ne vit plus que chez nous (products.shelf_location).
  if (await require('../services/bmsCut').isCut()) {
    const { rows: [p] } = await pool.query(
      `SELECT shelf_location, stock FROM products WHERE sku = $1 AND post_status <> 'trash'
        ORDER BY (post_status = 'publish') DESC, id DESC LIMIT 1`,
      [sku]
    );
    return p?.shelf_location
      ? [{ warehouse_id: 270, warehouse: 'Entrepôt', location: String(p.shelf_location).trim(), quantity: Number(p.stock) || 0 }]
      : [];
  }
  const cached = shelfLocationCache.get(sku);
  if (cached && Date.now() < cached.expiry) return cached.locations;

  const locations = await bmsApiModel.getProductShelfLocations(sku);
  shelfLocationCache.set(sku, { locations, expiry: Date.now() + SHELF_LOCATION_TTL });
  return locations;
};

/**
 * Emplacements BMS d'un produit et de ses variations
 * GET /api/products/:id/bms-locations?refresh=1
 */
exports.getBmsLocations = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const { rows } = await pool.query(
      `SELECT wp_product_id, wp_parent_id, sku, post_title, product_type
       FROM products
       WHERE (wp_product_id = $1 OR (wp_parent_id = $1 AND wc_deleted_at IS NULL)) AND sku IS NOT NULL AND sku != ''
       ORDER BY wp_parent_id NULLS FIRST, wp_product_id`,
      [productId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Produit ou SKU introuvable' });
    }

    if (req.query.refresh) {
      rows.forEach(r => shelfLocationCache.delete(r.sku));
    }

    // Un produit variable n'a pas de stock propre dans BMS : on interroge les variations
    const targets = rows.some(r => r.wp_parent_id)
      ? rows.filter(r => r.wp_parent_id)
      : rows;

    // Appels en parallele borne pour ne pas saturer l'API BMS
    const results = [];
    const CONCURRENCY = 5;
    for (let i = 0; i < targets.length; i += CONCURRENCY) {
      const chunk = targets.slice(i, i + CONCURRENCY);
      const chunkResults = await Promise.all(chunk.map(async (row) => {
        try {
          return { ...row, locations: await getShelfLocationsCached(row.sku) };
        } catch (error) {
          console.error(`[BMS Locations] ${row.sku}:`, error.message);
          return { ...row, locations: [], error: error.message };
        }
      }));
      results.push(...chunkResults);
    }

    res.json({
      success: true,
      data: results.map(r => ({
        wp_product_id: r.wp_product_id,
        sku: r.sku,
        post_title: r.post_title,
        locations: r.locations,
        // Emplacement principal : celui de l'entrepot qui porte du stock, sinon le premier
        location: (r.locations.find(l => l.quantity > 0) || r.locations[0] || {}).location || null
      }))
    });
  } catch (error) {
    console.error('Error fetching BMS locations:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Journal des mouvements de stock (onglet « Mouvements de stock »).
 * GET /api/products/:id/stock-journal?variation=<wp_product_id>&limit=100&offset=0
 * Produit variable : sans `variation`, seulement la liste des déclinaisons et
 * leurs trois chiffres du jour (jamais de journal mélangé).
 */
exports.getStockJournal = async (req, res) => {
  try {
    const wpId = parseInt(req.params.id, 10);
    if (!Number.isInteger(wpId)) return res.status(400).json({ success: false, error: 'Produit invalide' });
    const data = await require('../services/stockJournalService').getJournal(wpId, {
      variation: req.query.variation ? parseInt(req.query.variation, 10) : null,
      limit: Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500),
      offset: Math.max(parseInt(req.query.offset, 10) || 0, 0)
    });
    if (!data) return res.status(404).json({ success: false, error: 'Produit introuvable' });
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching stock journal:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Derniers stockages (réceptions fournisseur) d'un produit et de ses variations.
 * GET /api/products/:id/receptions?limit=20
 *
 * Lu dans notre base, sans appel BMS : une ligne par ligne de commande ayant
 * reçu des pièces. Date = `received_date` (heure Paris, date de la dernière
 * réception du journal BMS) ; une commande encore en réception partielle n'en a
 * pas, d'où le repli sur la dernière session de réception validée chez nous
 * (`validated_at`, écrit en UTC par CURRENT_TIMESTAMP : converti). Une commande
 * reçue en plusieurs fois n'apparaît qu'une fois, avec le cumul reçu.
 */
exports.getReceptions = async (req, res) => {
  try {
    const productId = parseInt(req.params.id);
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const { rows } = await pool.query(
      `SELECT poi.id, po.id AS purchase_order_id, po.order_number, po.status,
              po.bms_supplier_reference AS supplier_reference, s.name AS supplier_name,
              p.wp_product_id, p.sku, p.post_title,
              COALESCE(po.received_date, rs.validated_at) AS date,
              COALESCE(NULLIF(poi.units_received, 0),
                       poi.qty_received * GREATEST(COALESCE(poi.units_per_qty, 1), 1)) AS qty,
              poi.unit_price / GREATEST(COALESCE(poi.units_per_qty, 1), 1) AS unit_cost
       FROM purchase_order_items poi
       JOIN purchase_orders po ON po.id = poi.purchase_order_id
       JOIN products p ON p.id = poi.product_id
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN LATERAL (
         SELECT MAX(validated_at) AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Paris' AS validated_at
         FROM reception_sessions
         WHERE purchase_order_id = po.id AND status = 'validated'
       ) rs ON true
       WHERE (p.wp_product_id = $1 OR p.wp_parent_id = $1)
         AND COALESCE(poi.qty_received, 0) > 0
         AND po.status <> 'cancelled'
       ORDER BY COALESCE(po.received_date, rs.validated_at, po.updated_at) DESC, p.wp_product_id
       LIMIT $2`,
      [productId, limit]
    );

    res.json({
      success: true,
      data: rows.map(r => ({
        ...r,
        qty: Number(r.qty),
        unit_cost: r.unit_cost != null ? Number(r.unit_cost) : null,
      })),
    });
  } catch (error) {
    console.error('Error fetching receptions:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Synchronise les emplacements de rangement depuis BMS (cron quotidien).
 *
 * ⚠️ BMS limite le débit et signale le dépassement par un HTTP **400** portant
 * « Too Many Attempts. » — pas un 429. Or bmsApiModel.getProductShelfLocations()
 * traite tout 40x comme « aucun emplacement » : l'utiliser ici ferait écrire NULL
 * sur des produits simplement rejetés. On appelle donc l'API en direct pour
 * distinguer trois cas : réponse valide, SKU inconnu (404, définitif), et échec
 * (on n'écrit RIEN, ni valeur ni horodatage — le produit repassera).
 *
 * Le tri `synced_at NULLS FIRST` fait passer en tete les produits les plus
 * anciennement vus (et les nouveaux, jamais synchronises). Le plafond par passage
 * couvre tout le catalogue publie : un emplacement change dans BMS remonte des la
 * nuit suivante. Les produits rejetes par le quota gardent leur horodatage et
 * repassent donc en tete au passage suivant.
 */
const MAIN_WAREHOUSE = 'entrepot';
const LOCATION_SYNC_CONCURRENCY = 3;
// Plafond de securite (le catalogue publie tourne autour de 5 700 SKU) : il doit rester
// AU-DESSUS du catalogue, sinon un passage n'en rafraichit qu'une fraction et un
// emplacement modifie dans BMS met plusieurs jours a remonter dans /catalog.
const LOCATION_SYNC_MAX_PER_RUN = 9000;
const LOCATION_SYNC_PAUSE_MS = 120;
// BMS ouvre une nouvelle fenêtre de quota au bout d'une minute. Attendre la fenêtre
// suivante plutôt qu'abandonner : sinon un passage ne couvre qu'une centaine de
// produits et la rotation du catalogue prend des mois.
const LOCATION_SYNC_COOLDOWN_MS = 65000;
const LOCATION_SYNC_MAX_COOLDOWNS = 12;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class RateLimitedError extends Error {}

const fetchShelfLocations = async (sku) => {
  let raw;
  try {
    raw = await bmsApiModel.apiCall(`/advanced-stock/product/${encodeURIComponent(sku)}/stocks`);
  } catch (error) {
    if (/Too Many Attempts/i.test(error.message)) throw new RateLimitedError(error.message);
    // SKU inconnu de BMS : 404, ou 400 « Produit avec SKU ... non trouvé ». Réponse
    // définitive — sans ce cas les SKU absents seraient retentés chaque nuit pour rien.
    if (/BMS API error: 404/.test(error.message) || /non trouv/i.test(error.message)) return [];
    throw error;                                              // autre échec : on ne conclut pas
  }
  return Array.isArray(raw) ? raw : [];
};

exports.syncShelfLocationsFromBMS = async () => {
  await require('../services/bmsCut').assertNotCut('La synchronisation depuis BMS');
  console.log('[BMS Shelf Sync] Debut...');
  const { rows: products } = await pool.query(`
    SELECT id, sku FROM products
    WHERE sku IS NOT NULL AND sku <> '' AND post_status = 'publish'
    ORDER BY shelf_location_synced_at ASC NULLS FIRST
    LIMIT $1
  `, [LOCATION_SYNC_MAX_PER_RUN]);
  if (products.length === 0) return { synced: 0, withLocation: 0, skipped: 0, total: 0, rateLimited: false };

  let synced = 0, withLocation = 0, skipped = 0, rateLimited = false, cooldowns = 0;

  for (let i = 0; i < products.length && !rateLimited; i += LOCATION_SYNC_CONCURRENCY) {
    let batchLimited = false;
    const batch = products.slice(i, i + LOCATION_SYNC_CONCURRENCY);
    await Promise.all(batch.map(async (p) => {
      let locations;
      try {
        locations = await fetchShelfLocations(p.sku);
      } catch (error) {
        if (error instanceof RateLimitedError) batchLimited = true;
        skipped++;
        return; // aucune écriture : ni valeur effacée, ni horodatage posé
      }
      const main = locations.find(l =>
        String(l.w_name || '').trim().toLowerCase() === MAIN_WAREHOUSE);
      const value = main && main.wi_shelf_location
        ? String(main.wi_shelf_location).trim()
        : null;
      await pool.query(
        'UPDATE products SET shelf_location = $2, shelf_location_synced_at = NOW() WHERE id = $1',
        [p.id, value]
      );
      synced++;
      if (value) withLocation++;
    }));
    if (batchLimited) {
      if (++cooldowns > LOCATION_SYNC_MAX_COOLDOWNS) {
        rateLimited = true; // quota durablement saturé : on s'arrête proprement
      } else {
        console.log(`[BMS Shelf Sync] Quota BMS atteint apres ${synced} produits — pause ${LOCATION_SYNC_COOLDOWN_MS / 1000}s (${cooldowns}/${LOCATION_SYNC_MAX_COOLDOWNS})`);
        await sleep(LOCATION_SYNC_COOLDOWN_MS);
        i -= LOCATION_SYNC_CONCURRENCY; // le lot rejete est repris apres la pause
      }
      continue;
    }
    await sleep(LOCATION_SYNC_PAUSE_MS);
  }

  if (rateLimited) {
    console.warn(`[BMS Shelf Sync] Limite de debit BMS atteinte — arret propre apres ${synced} produits`);
  }
  console.log(`[BMS Shelf Sync] ${synced} mis a jour (${withLocation} avec emplacement), ${skipped} reportes, ${cooldowns} pauses`);
  return { synced, withLocation, skipped, cooldowns, total: products.length, rateLimited };
};
