const express = require('express');
const cors = require('cors');
require('dotenv').config({ path: '../.env' });

const authRoutes = require('./routes/auth');
const reviewsRoutes = require('./routes/reviewsRoutes');
const rewardsRoutes = require('./routes/rewardsRoutes');
const emailRoutes = require('./routes/emailRoutes');
const usersRoutes = require('./routes/usersRoutes');
const statsRoutes = require('./routes/statsRoutes');
const customersRoutes = require('./routes/customersRoutes');
const productsRoutes = require('./routes/productsRoutes');
const ordersRoutes = require('./routes/ordersRoutes');
const brandsRoutes = require('./routes/brandsRoutes');
const categoriesRoutes = require('./routes/categoriesRoutes');
const analysisRoutes = require('./routes/analysisRoutes');
const reportsRoutes = require('./routes/reportsRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const pluginLogistiqueRoutes = require('./routes/pluginLogistiqueRoutes');
const shippingRoutes = require('./routes/shippingRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const tariffRoutes = require('./routes/tariffRoutes');
const purchasesRoutes = require('./routes/purchasesRoutes');
const supplierInvoicesRoutes = require('./routes/supplierInvoicesRoutes');
const packingRoutes = require('./routes/packingRoutes');
const laposteRoutes = require('./routes/laposteRoutes');
const shipmentRoutes = require('./routes/shipmentRoutes');
const bordereauRoutes = require('./routes/bordereauRoutes');
const shipmentHistoryRoutes = require('./routes/shipmentHistoryRoutes');
const shipmentStatsRoutes = require('./routes/shipmentStatsRoutes');
const boutiqueStatsRoutes = require('./routes/boutiqueStatsRoutes');
const coffreRoutes = require('./routes/coffreRoutes');
const pickingRoutes = require('./routes/pickingRoutes');
const pdaProductRoutes = require('./routes/pdaProductRoutes');
const inventoryRoutes = require('./routes/inventoryRoutes');
const stockTransferRoutes = require('./routes/stockTransferRoutes');
const customerReturnRoutes = require('./routes/customerReturnRoutes');
const preferencesRoutes = require('./routes/preferencesRoutes');
const financierRoutes = require('./routes/financierRoutes');
const savRoutes = require('./routes/savRoutes');
const clientSavRoutes = require('./routes/clientSavRoutes');
const clientSavPublicRoutes = require('./routes/clientSavPublicRoutes');
const chronopostRoutes = require('./routes/chronopostRoutes');
const colissimoRoutes  = require('./routes/colissimoRoutes');
const lettreSuivieRoutes = require('./routes/lettreSuivieRoutes');
const mondialRelayRoutes = require('./routes/mondialRelayRoutes');
const mollieRoutes = require('./routes/mollieRoutes');
const transporteursRoutes = require('./routes/transporteursRoutes');
const competitorRoutes = require('./routes/competitorRoutes');
const seoRoutes = require('./routes/seoRoutes');
const productWriterRoutes = require('./routes/productWriterRoutes');
const receptionRoutes = require('./routes/receptionRoutes');
const inscritsRoutes = require('./routes/inscritsRoutes');
const relanceCodeRoutes = require('./routes/relanceCodeRoutes');
const promoRoutes = require('./routes/promoRoutes');
const nextoreRoutes = require('./routes/nextoreRoutes');
const processRoutes = require('./routes/processRoutes');
const atbRoutes = require('./routes/atbRoutes');
const tableauRoutes = require('./routes/tableauRoutes');
const tachesRoutes = require('./routes/tachesRoutes');
const employeesRoutes = require('./routes/employeesRoutes');
const storyRoutes = require('./routes/storyRoutes');
const storyCollectRoutes = require('./routes/storyCollectRoutes');
const storyProcessingService = require('./services/storyProcessingService');
const authMiddleware = require('./middleware/authMiddleware');
const { setupCron, setupBmsCron, setupComputedCostCron, setupBmsBarcodeCron, setupBmsShelfLocationCron, setupStockResyncCron, setupSavAutomationsCron, setupProductDbSyncCron, setupBmsTagRetryCron, setupBmsShipmentConfirmCron, setupLogistiqueShipCron, setupReportEmailCron, setupStockValuationSnapshotCron, setupDraftStockReportCron, setupCompetitorMonitorCron, setupSeoCrons, setupBrandMapCron, setupNextoreCrons, setupProductSuppliersLinkCron, setupPickingSyncCron, setupBmsShipmentSyncCron, setupInventoryRefCron, setupReturnsRefundCron, setupRefundLinesCron, setupFinanceReconcileCron, setupOrderReconcileCron, setupOrderDuplicatesCron, setupDishonestOrdersCron, setupTableauRemindersCron, setupShipmentTrackingCron, setupChronopostClaimsCron, setupToShipShadowCron } = require('./services/cronService');
const rewardService = require('./services/rewardService');
const emailService = require('./services/emailService');
const wcSyncService = require('./services/wcSyncService');

const app = express();
const PORT = process.env.BACKEND_PORT || 3000;

// Middlewares
app.use(cors());
app.use(express.json({ limit: '200mb' }));
app.use(express.urlencoded({ limit: '200mb', extended: true }));

// Routes
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Backend is running' });
});

app.use('/api/auth', authRoutes);
app.use('/api/reviews', reviewsRoutes);
app.use('/api/rewards', rewardsRoutes);
app.use('/api/emails', emailRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/stats', authMiddleware, statsRoutes); // Stats & KPIs
app.use('/api/customers', authMiddleware, customersRoutes); // Customers
app.use('/api/products', authMiddleware, productsRoutes); // Products
app.use('/api/orders', authMiddleware, ordersRoutes); // Orders
app.use('/api/brands', authMiddleware, brandsRoutes); // Brands & Sub-brands
app.use('/api/categories', authMiddleware, categoriesRoutes); // Categories & Sub-categories
app.use('/api/analysis', authMiddleware, analysisRoutes); // Analysis & Segmentation
app.use('/api/reports', authMiddleware, reportsRoutes); // Reports
app.use('/api/settings', settingsRoutes); // App settings
// Réglages du plugin youvape-logistique : authMiddleware ici, droit admin dans le routeur.
app.use('/api/plugin-logistique', authMiddleware, pluginLogistiqueRoutes);
app.use('/api/shipping', authMiddleware, shippingRoutes); // Shipping costs management
app.use('/api/payment', authMiddleware, paymentRoutes); // Payment methods configuration
app.use('/api/tariffs', authMiddleware, tariffRoutes); // Tariff zones and rates
app.use('/api/purchases', purchasesRoutes); // Purchase management
// Contrôle des factures fournisseur : authMiddleware ici, droit `purchases` dans le routeur.
app.use('/api/supplier-invoices', authMiddleware, supplierInvoicesRoutes);
app.use('/api/packing', packingRoutes); // Packing / preparation colis
app.use('/api/laposte', laposteRoutes); // La Poste - étiquettes Lettre Suivie
app.use('/api/shipments', shipmentRoutes); // Étiquetage multi-transporteurs (auth + permissions dans le routeur)
app.use('/api/bordereaux', bordereauRoutes); // Bordereaux de dépôt (droit packing, dans le routeur)
app.use('/api/shipment-history', shipmentHistoryRoutes); // Historique d'expédition (droit packing, dans le routeur)
app.use('/api/shipment-stats', shipmentStatsRoutes); // Stats d'expédition (droit stats-expedition, dans le routeur)
app.use('/api/boutique-stats', authMiddleware, boutiqueStatsRoutes); // Stats boutiques (droit stats-boutiques + droit boutique, dans le contrôleur)
app.use('/api/coffre', authMiddleware, coffreRoutes); // Coffre boutiques (droit coffre-boutiques + droit boutique, dans le contrôleur)
app.use('/api/picking', pickingRoutes); // Picking : commandes à préparer et vagues (auth + droit picking dans le routeur)
app.use('/api/inventaire', inventoryRoutes); // Inventaire : PC (droit inventaire) + PDA (droit picking), auth dans le routeur
app.use('/api/transferts', stockTransferRoutes); // Transferts de stock site ↔ boutiques (droit transferts, auth dans le routeur)
app.use('/api/retours', customerReturnRoutes); // Retours client (droit tickets, auth dans le routeur)
app.use('/api/pda-produit', pdaProductRoutes); // PDA Produit : fiche, emplacement, codes-barres, mouvements (auth + droit picking dans le routeur)
app.use('/api/preferences', preferencesRoutes); // User column preferences
app.use('/api/financier', financierRoutes);    // Dashboard financier
app.use('/api/sav', savRoutes);               // Module SAV Zendesk
app.use('/api/client-sav', clientSavRoutes);  // Espace client SAV (plugin WP youvape-sav-client)
// Formulaire public "Nous contacter" (visiteur non connecté) : secret partagé
// seul, création uniquement. Préfixe distinct pour qu'aucune route de lecture
// scopée ne puisse s'y retrouver par erreur de montage.
app.use('/api/client-sav-public', clientSavPublicRoutes);
app.use('/api/chronopost', authMiddleware, chronopostRoutes); // Chronopost invoice analysis
app.use('/api/colissimo',  authMiddleware, colissimoRoutes);  // Colissimo invoice analysis
app.use('/api/lettre-suivie', authMiddleware, lettreSuivieRoutes); // La Poste Lettre Suivie invoice analysis
app.use('/api/mondial-relay', authMiddleware, mondialRelayRoutes); // Mondial Relay invoice analysis
app.use('/api/mollie', authMiddleware, mollieRoutes); // Factures Mollie : contrôle contrat + coûts (droit `mollie`)
app.use('/api/transporteurs', authMiddleware, transporteursRoutes); // Vue consolidée des 4 transporteurs
app.use('/api/competitors', authMiddleware, competitorRoutes); // Veille concurrentielle
app.use('/api/seo', authMiddleware, seoRoutes); // Suivi SEO (Search Console, droit `seo` dans le routeur)
app.use('/api/reception', receptionRoutes); // Réception marchandises (auth + permission dans le routeur)
app.use('/api/inscrits', authMiddleware, inscritsRoutes); // Inscrits sans commande (par jour)
app.use('/api/relance-code', authMiddleware, relanceCodeRoutes); // Relance code promo : clients n'ayant jamais utilisé un code (droit `inscrits`)
app.use('/api/promos', authMiddleware, promoRoutes); // Actions Promos (préparation d'opérations)
app.use('/api/nextore', nextoreRoutes); // Boutiques physiques Nextore (auth + permission dans le routeur)
app.use('/api/process', processRoutes); // Process — procédures internes (auth + permission dans le routeur)
app.use('/api/atb', authMiddleware, atbRoutes); // ATB — Anthony Tool Box (droit `atb` vérifié dans le routeur)
// Flux temps réel Tableau AVANT le montage protégé : EventSource ne pose pas
// d'en-tête Authorization, le flux s'ouvre avec un jeton de flux (?st=), que
// authMiddleware refuse par construction.
const tableauController = require('./controllers/tableauController');
app.get('/api/tableau/stream', tableauController.streamAuth, tableauController.stream);
// Images : lien signé, une balise <img> ne pose pas d'en-tête Authorization
app.get('/api/tableau/media/:filename', tableauController.getMedia);
app.use('/api/tableau', authMiddleware, tableauRoutes); // Tableau — post-its et tâches récurrentes personnels (droit `tableau` dans le routeur)
app.use('/api/taches', authMiddleware, tachesRoutes); // Tâches — tâches d'équipe en étapes, remplace Monday + Make (droit `taches` dans le routeur)
app.use('/api/employees', authMiddleware, employeesRoutes); // Gestion employé (droit `employes` vérifié dans le routeur)
// Statistiques des stories envoyées par le lecteur du site : PUBLIC (sendBeacon,
// sans session), écriture seule, contrôles dans le routeur.
app.use('/api/stories-collect', storyCollectRoutes);
// Module « création de fiche produit » : appelé par l'extension WordPress yv-fiche-redaction,
// secret partagé PRODUCT_WRITER_SECRET (pas de JWT utilisateur), contrôles dans le routeur.
app.use('/api/product-writer', productWriterRoutes);
app.use('/api/stories', authMiddleware, storyRoutes); // Stories : vidéos sur R2, remplace Join Stories (droit `stories` dans le routeur)

// Start server
app.listen(PORT, async () => {
  console.log(`✓ Backend server running on port ${PORT}`);

  // Module fiche produit : reprend les demandes interrompues par un redémarrage.
  require('./services/productWriterService').resumeJobs().catch((e) => console.error('[Fiche produit] reprise', e.message));

  // Initialiser le cron pour la récupération automatique des avis
  await setupCron();

  // Initialiser le cron BMS (sync commandes toutes les 30 min, 9h-19h, lun-ven)
  setupBmsCron();

  // Initialiser le cron PMP FIFO (recalcul computed_cost toutes les 30 min)
  setupComputedCostCron();

  // Initialiser le cron BMS Barcodes (sync codes-barres toutes les heures)
  setupBmsBarcodeCron();

  // Emplacements de rangement (indication pour la reception)
  setupBmsShelfLocationCron();
  require('./services/mollieApiService').setupMollieSyncCron();
  // Initialiser le check re-sync stocks (one-shot programme)
  setupStockResyncCron();

  // Initialiser le cron des automatismes SAV (toutes les heures, 24/7)
  setupSavAutomationsCron();

  // Initialiser le cron de resynchro produits WC/ATUM (statut, stock, suivi de stock) - tous les jours a 3h
  setupProductDbSyncCron();

  // Initialiser le cron des sous-marques (pwb-brand) - toutes les heures
  setupBrandMapCron();

  // Initialiser le cron des liaisons produit-fournisseur depuis BMS - tous les jours a 5h10
  setupProductSuppliersLinkCron();

  // Initialiser le cron de rattrapage des tags BMS SAV (commandes importees apres coup)
  setupBmsTagRetryCron();

  // Initialiser la reprise des confirmations d'expedition BMS (etiquette emise,
  // colis parti, mais BMS jamais prevenu) + la synthese du soir
  setupBmsShipmentConfirmCron();
  setupLogistiqueShipCron();

  // Photo des commandes à préparer pour le Picking (toutes les 2 min, 9h-19h, lun-ven)
  setupPickingSyncCron();
  setupBmsShipmentSyncCron();

  // Inventaire : file des relevés du stock théorique BMS (chaque minute)
  setupInventoryRefCron();
  setupReturnsRefundCron();
  setupRefundLinesCron();
  setupFinanceReconcileCron();
  setupOrderReconcileCron();
  setupOrderDuplicatesCron();
  setupDishonestOrdersCron();
  setupShipmentTrackingCron();
  setupChronopostClaimsCron();
  setupToShipShadowCron();
  require('./services/cronService').setupStockJournalCron(); // Journal des mouvements de stock (fiche produit)

  // Rappels des tâches récurrentes de l'app Tableau (écran + email) - chaque minute
  setupTableauRemindersCron();
  require('./services/tachesStockService').setup(); // Tâches : « Stockage » coché quand le produit a du stock

  // Initialiser le cron d'envoi automatique des rapports par email (journalier/hebdo/mensuel)
  setupReportEmailCron();

  // Initialiser le cron snapshot valeur de stock (achat HT) - tous les jours a 23h55
  setupStockValuationSnapshotCron();

  // Initialiser le cron rapport hebdo des produits en stock non publies - lundi 13h
  setupDraftStockReportCron();

  setupCompetitorMonitorCron();
  setupSeoCrons();

  // Initialiser les crons boutiques Nextore (catalogue */30 8-20h, stock */10 9h30-19h, complet 23h50)
  setupNextoreCrons();

  // Stories : reprend les compressions vidéo interrompues par un redémarrage
  storyProcessingService.start();

  // Recalcul initial PMP FIFO au demarrage (apres 60s)
  setTimeout(async () => {
    try {
      const computedCostModel = require('./models/computedCostModel');
      await computedCostModel.recalculateAll();
    } catch (e) {
      console.error('Erreur recalcul initial PMP FIFO:', e.message, e.stack);
    }
  }, 60000);

  // Lancer le processus de récompense toutes les 5 minutes
  console.log('🎁 Démarrage du système de récompenses automatique (toutes les 5 min)');
  setInterval(async () => {
    await rewardService.processRewards();
  }, 5 * 60 * 1000); // 5 minutes

  // Lancer une première fois au démarrage (après 30 secondes)
  setTimeout(async () => {
    await rewardService.processRewards();
  }, 30000);

  // Lancer le processus d'envoi d'emails toutes les 5 minutes
  console.log('📧 Démarrage du système d\'envoi d\'emails automatique (toutes les 5 min)');
  setInterval(async () => {
    await emailService.processEmails();
  }, 5 * 60 * 1000); // 5 minutes

  // Lancer une première fois au démarrage (après 45 secondes)
  setTimeout(async () => {
    await emailService.processEmails();
  }, 45000);

  // Démarrer le service de sync WooCommerce
  setTimeout(async () => {
    await wcSyncService.start();
  }, 5000);
});