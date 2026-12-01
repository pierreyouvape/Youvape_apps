const express = require('express');
const router = express.Router();
const productsController = require('../controllers/productsController');
const productStatsController = require('../controllers/productStatsController');
const authMiddleware = require('../middleware/authMiddleware');

// Liste et recherche
router.get('/', productsController.getAll);
router.get('/search', productsController.search);
router.get('/categories/list', productsController.getCategories);
router.get('/stock-summary', productsController.getStockSummary);
router.get('/category/:category', productsController.getByCategory);
router.get('/stats-list', productsController.getStatsListing);
router.get('/stats-monthly', productsController.getStatsMonthly);
router.get('/stats-list/export', productsController.getStatsExport);
router.get('/stats-countries', productsController.getStatsCountries);
router.get('/stats-filter-options', productsController.getStatsFilterOptions);

// Segments enregistrés (CRUD authentifié, avant la route /:id)
router.get('/segments', productsController.listSegments);
router.post('/segments', authMiddleware, productsController.createSegment);
router.put('/segments/:id', authMiddleware, productsController.updateSegment);
router.delete('/segments/:id', authMiddleware, productsController.deleteSegment);
router.get('/catalog', productsController.getCatalogList);
router.get('/catalog/export', productsController.getCatalogExport);
router.get('/catalog-brands', productsController.getCatalogBrands);
router.get('/catalog-suppliers', productsController.getCatalogSuppliers);
router.get('/catalog-categories', productsController.getCatalogCategories);
router.post('/barcodes/import', productsController.importBarcodes);

// Détails produit
router.get('/:id', productsController.getById);
router.get('/:id/catalog', productsController.getCatalogDetail);
router.get('/:id/catalog-variations', productsController.getCatalogVariations);
router.get('/:id/sales-history', productsController.getSalesHistory);
router.get('/:id/bms-locations', productsController.getBmsLocations);
router.get('/:id/receptions', productsController.getReceptions);
router.get('/:id/stock-journal', productsController.getStockJournal);
router.get('/:id/customers', productsController.getCustomers);
router.get('/:id/related', productsController.getRelatedProducts);

// Stats produit avancées
router.get('/:id/family', productStatsController.getFamily);
router.get('/:id/stats/kpis', productStatsController.getKPIs);
router.get('/:id/stats/variant', productStatsController.getVariantStats);
router.get('/:id/stats/all-variants', productStatsController.getAllVariantsStats);
router.get('/:id/stats/evolution', productStatsController.getSalesEvolution);
router.get('/:id/stats/variants-by-period', productStatsController.getVariantsStatsByPeriod);
router.get('/:id/stats/frequently-bought-with', productStatsController.getFrequentlyBoughtWith);
router.get('/:id/stats/by-country', productStatsController.getSalesByCountry);
router.get('/:id/stats/top-customers', productStatsController.getTopCustomers);
router.get('/:id/stats/recent-orders', productStatsController.getRecentOrders);
router.get('/:id/stats/by-day-of-week', productStatsController.getSalesByDayOfWeek);
router.get('/:id/stats/by-hour', productStatsController.getSalesByHour);
router.get('/:id/variations-stats', productsController.getVariationsStats);
router.get('/:id/variations-needs', productsController.getVariationsNeeds);

// Codes-barres
router.get('/:id/barcodes', productsController.getProductBarcodes);
router.get('/:id/variations-barcodes', productsController.getVariationsBarcodes);
router.post('/:id/barcodes/fetch-bms', productsController.fetchBmsBarcode);
router.post('/:id/barcodes', productsController.addProductBarcode);
router.delete('/:id/barcodes/:barcodeId', productsController.deleteProductBarcode);

// Édition
router.put('/:id/cost', productsController.updateCostPrice);
router.patch('/:id/exclude-reorder', productsController.toggleExcludeReorder);
router.patch('/:id/track-stock', productsController.toggleTrackStock);

module.exports = router;
