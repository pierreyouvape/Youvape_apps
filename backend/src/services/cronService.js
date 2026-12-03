const cron = require('node-cron');
const appConfigModel = require('../models/appConfigModel');
const reviewsLog = require('../models/reviewsLog');
const reviewsModel = require('../models/reviewsModel');
const axios = require('axios');
const { sendAlert } = require('./alertService');
// BMS coupé (app_config.bms_cut_at) : les crons qui le lisent ou l'écrivent ne font plus rien.
const bmsCut = require('./bmsCut');

let currentCronJob = null;

// Fonction pour récupérer les avis automatiquement
const fetchReviewsAuto = async () => {
  try {
    console.log('🔄 Récupération automatique des avis...');

    // Vérifier si le cron est activé
    const cronEnabledConfig = await appConfigModel.get('cron_enabled');
    if (cronEnabledConfig && cronEnabledConfig.config_value === 'false') {
      console.log('⏸️ Récupération automatique désactivée');
      return;
    }

    // Récupérer la configuration
    const apiKeyConfig = await appConfigModel.get('api_key');
    const reviewTypeConfig = await appConfigModel.get('review_type');
    const limitConfig = await appConfigModel.get('limit');
    const productIdConfig = await appConfigModel.get('product_id');
    const cutoffDateConfig = await appConfigModel.get('cutoff_date');

    if (!apiKeyConfig || !reviewTypeConfig || !limitConfig) {
      console.log('⚠️ Configuration incomplète, récupération automatique annulée');
      return;
    }

    const api_key = apiKeyConfig.config_value;
    const review_type = reviewTypeConfig.config_value;
    const limit = parseInt(limitConfig.config_value);
    const product_id = productIdConfig?.config_value || null;
    const cutoffDate = cutoffDateConfig?.config_value || null;

    // Préparer les paramètres de la requête
    const params = {
      api_key,
      review_type,
      limit,
      page: 1
    };

    if (product_id) {
      params.product_id = product_id;
    }

    let responseStatus = null;
    let responseData = null;
    let errorMessage = null;
    let insertedCount = 0;

    try {
      // Appel à l'API externe
      const apiResponse = await axios.get('https://api.guaranteed-reviews.com/private/v3/reviews', {
        params,
        timeout: 30000
      });

      responseStatus = apiResponse.status;
      responseData = apiResponse.data;

      // Parser et insérer les avis
      if (responseData && responseData.reviews && Array.isArray(responseData.reviews)) {
        for (const review of responseData.reviews) {
          try {
            // Convertir la date au format ISO pour PostgreSQL
            let reviewDate = null;
            if (review.date_time) {
              // Format reçu: "2025-10-01 11:26:51"
              reviewDate = review.date_time.replace(' ', 'T');
            }

            // Filtrer par date de coupure si configurée
            if (cutoffDate && reviewDate) {
              const reviewTimestamp = new Date(reviewDate).getTime();
              const cutoffTimestamp = new Date(cutoffDate).getTime();

              if (reviewTimestamp < cutoffTimestamp) {
                console.log(`⏭️ Avis ${review.id} ignoré (antérieur à ${cutoffDate})`);
                continue; // Passer à l'avis suivant
              }
            }

            // Déterminer le type d'avis
            const isProductReview = review.product && review.product !== 'no';
            const reviewType = isProductReview ? 'product' : 'site';

            // Construire le nom complet du client
            const firstName = review.reviewer_name || '';
            const lastName = review.reviewer_lastname || '';
            const fullName = `${firstName} ${lastName}`.trim() || null;

            const inserted = await reviewsModel.create({
              review_id: review.id || `${Date.now()}-${Math.random()}`,
              review_type: reviewType,
              rating: parseInt(review.review_rating) || 0,
              comment: review.review_text || null,
              customer_name: fullName,
              customer_email: review.reviewer_email || null,
              product_id: isProductReview ? review.product : null,
              review_date: reviewDate,
              review_status: parseInt(review.review_status) || 0,
              order_id: review.order || null
            });
            if (inserted) {
              insertedCount++;
            }
          } catch (insertError) {
            console.log(`Erreur lors de l'insertion de l'avis ${review.id}:`, insertError.message);
          }
        }
      }

      // Enregistrer le log
      await reviewsLog.create({
        api_key_used: api_key,
        review_type,
        limit_value: limit,
        product_id: product_id || null,
        page: 1,
        response_status: responseStatus,
        response_data: responseData,
        error_message: null
      });

      console.log(`✅ ${insertedCount} nouveaux avis insérés (${responseData?.reviews?.length || 0} récupérés)`);

    } catch (apiError) {
      responseStatus = apiError.response?.status || 500;
      responseData = apiError.response?.data || null;
      errorMessage = apiError.message;

      // Enregistrer le log d'erreur
      await reviewsLog.create({
        api_key_used: api_key,
        review_type,
        limit_value: limit,
        product_id: product_id || null,
        page: 1,
        response_status: responseStatus,
        response_data: responseData,
        error_message: errorMessage
      });

      console.error('❌ Erreur lors de la récupération automatique:', errorMessage);
      sendAlert(
        `Cron Reviews: echec API avis`,
        `La recuperation automatique des avis a echoue.\n\nStatus: ${responseStatus}\nErreur: ${errorMessage}`
      );
    }

  } catch (error) {
    console.error('❌ Erreur dans fetchReviewsAuto:', error);
    sendAlert(
      `Cron Reviews: erreur fatale`,
      `Erreur inattendue dans fetchReviewsAuto.\n\nErreur: ${error.message}`
    );
  }
};

// Fonction pour configurer le cron
const setupCron = async () => {
  try {
    // Arrêter le cron existant s'il y en a un
    if (currentCronJob) {
      currentCronJob.stop();
      currentCronJob = null;
    }

    // Récupérer l'intervalle configuré
    const intervalConfig = await appConfigModel.get('interval');

    if (!intervalConfig) {
      console.log('⏸️ Aucun intervalle configuré, cron non démarré');
      return;
    }

    const interval = intervalConfig.config_value;

    // Déterminer l'expression cron basée sur l'intervalle
    let cronExpression = null;

    switch (interval) {
      case 'once_daily':
        cronExpression = '0 0 * * *'; // Tous les jours à 00:00
        break;
      case 'twice_daily':
        cronExpression = '0 0,12 * * *'; // Tous les jours à 00:00 et 12:00
        break;
      case '4_times':
        cronExpression = '0 */6 * * *'; // Toutes les 6 heures
        break;
      case '8_times':
        cronExpression = '0 */3 * * *'; // Toutes les 3 heures
        break;
      case '10_times':
        cronExpression = '24 */2 * * *'; // Toutes les 2h24 (approximatif)
        break;
      case '12_times':
        cronExpression = '0 */2 * * *'; // Toutes les 2 heures
        break;
      default:
        console.log('⚠️ Intervalle non reconnu:', interval);
        return;
    }

    // Créer le nouveau cron job
    currentCronJob = cron.schedule(cronExpression, fetchReviewsAuto, {
      timezone: "Europe/Paris"
    });

    console.log(`✅ Cron configuré avec l'intervalle: ${interval} (${cronExpression})`);

  } catch (error) {
    console.error('❌ Erreur lors de la configuration du cron:', error);
  }
};

// Fonction pour redémarrer le cron (appelée après une mise à jour de config)
const restartCron = async () => {
  console.log('🔄 Redémarrage du cron...');
  await setupCron();
};

// ==================== BMS PURCHASE ORDERS SYNC ====================

const purchaseOrderModel = require('../models/purchaseOrderModel');

let bmsCronJob = null;

const syncBmsOrders = async () => {
  if (await bmsCut.isCut()) return;
  try {
    console.log('🔄 Sync automatique commandes BMS...');
    const result = await purchaseOrderModel.syncFromBMS();
    // `preserved` : commandes en cours de réception, dont les lignes n'ont pas été
    // remplacées pour ne pas emporter le comptage. Dit seulement quand ça arrive.
    const preservees = result.preserved > 0
      ? `, ${result.preserved} en réception (lignes conservées)` : '';
    const prixGardes = result.localPricesKept > 0
      ? `, ${result.localPricesKept} prix VPS gardé(s) contre BMS` : '';
    console.log(`✅ BMS sync: ${result.created} créée(s), ${result.updated} mise(s) à jour, ${result.skipped} ignorée(s)${preservees}${prixGardes}`);
  } catch (error) {
    console.error('❌ Erreur sync BMS auto:', error.message);
    sendAlert(
      `Cron BMS: echec sync commandes`,
      `La synchronisation automatique des commandes BMS a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupBmsCron = () => {
  if (bmsCronJob) {
    bmsCronJob.stop();
    bmsCronJob = null;
  }

  // Toutes les 30 min de 9h30 à 19h30, lundi-vendredi (9h00 evite car BMS indisponible)
  bmsCronJob = cron.schedule('30 9-19 * * 1-5', syncBmsOrders, {
    timezone: 'Europe/Paris'
  });

  console.log('✅ Cron BMS configuré: toutes les heures à :30, 9h30-19h30, lun-ven');
};

// ==================== COMPUTED COST (PMP FIFO) ====================

const computedCostModel = require('../models/computedCostModel');

let computedCostCronJob = null;

const recalculateComputedCost = async () => {
  try {
    console.log('Recalcul PMP FIFO (computed_cost)...');
    const result = await computedCostModel.recalculateAll();
    console.log(`PMP FIFO: ${result.updatedCount} produits mis a jour en ${result.elapsed}ms`);
  } catch (error) {
    console.error('Erreur recalcul PMP FIFO:', error.message);
    sendAlert(
      `Cron PMP FIFO: echec recalcul`,
      `Le recalcul automatique du PMP FIFO (computed_cost) a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupComputedCostCron = () => {
  if (computedCostCronJob) {
    computedCostCronJob.stop();
    computedCostCronJob = null;
  }

  // Toutes les 30 min (decale de 5 min apres BMS sync), 9h-19h, lun-ven
  computedCostCronJob = cron.schedule('5,35 9-19 * * 1-5', recalculateComputedCost, {
    timezone: 'Europe/Paris'
  });

  console.log('Cron PMP FIFO configure: toutes les 30 min (offset 5min), 9h-19h, lun-ven');
};

// ==================== STOCK RESYNC (ONE-SHOT) ====================

const { runStockResync } = require('./stockResyncService');

let stockResyncCronJob = null;

/**
 * Verifie toutes les minutes si c'est l'heure de lancer le re-sync stocks.
 * Se desactive automatiquement apres execution.
 */
const checkStockResync = async () => {
  try {
    const config = await appConfigModel.get('stock_resync_scheduled_at');
    if (!config || !config.config_value) return;

    const scheduledAt = new Date(config.config_value);
    const now = new Date();

    if (now >= scheduledAt) {
      console.log('[StockResync] Heure atteinte, lancement du re-sync...');

      // Arreter le check pour ne pas relancer
      if (stockResyncCronJob) {
        stockResyncCronJob.stop();
        stockResyncCronJob = null;
      }

      // Lancer en async (ne pas bloquer le cron)
      runStockResync().catch(err => {
        console.error('[StockResync] Erreur non catchee:', err.message);
      });
    }
  } catch (error) {
    console.error('[StockResync] Erreur check:', error.message);
  }
};

const setupStockResyncCron = () => {
  if (stockResyncCronJob) {
    stockResyncCronJob.stop();
    stockResyncCronJob = null;
  }

  // Check toutes les minutes
  stockResyncCronJob = cron.schedule('* * * * *', checkStockResync, {
    timezone: 'Europe/Paris'
  });

  console.log('Cron StockResync configure: check toutes les minutes');
};

// ==================== BMS BARCODES SYNC ====================

const productsController = require('../controllers/productsController');

let bmsBarcodeCronJob = null;

const syncBmsBarcodes = async () => {
  if (await bmsCut.isCut()) {
    // BMS coupé : les codes viennent de la fiche WooCommerce (EAN).
    try {
      const r = await productsController.syncBarcodesFromSite();
      if (r.added) console.log(`Codes-barres du site : ${r.added} ajouté(s) sur ${r.total} EAN non connus`);
    } catch (error) {
      console.error('Erreur codes-barres du site:', error.message);
    }
    return;
  }
  try {
    const result = await productsController.syncBarcodesFromBMS();
    if (result.synced > 0) {
      console.log(`BMS Barcodes: ${result.synced}/${result.total} codes-barres importes`);
    }
  } catch (error) {
    console.error('Erreur sync BMS barcodes:', error.message);
    sendAlert(
      `Cron BMS Barcodes: echec sync`,
      `La synchronisation automatique des codes-barres BMS a echoue.\n\nErreur: ${error.message}`
    );
  }
};

let bmsShelfLocationCronJob = null;

const syncBmsShelfLocations = async () => {
  if (await bmsCut.isCut()) return;
  try {
    const result = await productsController.syncShelfLocationsFromBMS();
    console.log(`BMS Emplacements: ${result.withLocation}/${result.synced} produits avec emplacement`);
  } catch (error) {
    console.error('Erreur sync BMS emplacements:', error.message);
    sendAlert(
      `Cron BMS Emplacements: echec sync`,
      `La synchronisation des emplacements de rangement a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupBmsShelfLocationCron = () => {
  if (bmsShelfLocationCronJob) {
    bmsShelfLocationCronJob.stop();
    bmsShelfLocationCronJob = null;
  }

  // Une fois par nuit, tout le catalogue publie : ~5 700 appels BMS (un par SKU) a
  // ~335 req/min, soit ~17 min, plus d'eventuelles pauses de quota de 65 s. Les
  // emplacements bougent rarement, un rafraichissement quotidien suffit largement.
  bmsShelfLocationCronJob = cron.schedule('20 4 * * *', syncBmsShelfLocations, {
    timezone: 'Europe/Paris'
  });

  console.log('Cron BMS emplacements configure: tous les jours a 4h20 (Europe/Paris)');
};

const setupBmsBarcodeCron = () => {
  if (bmsBarcodeCronJob) {
    bmsBarcodeCronJob.stop();
    bmsBarcodeCronJob = null;
  }

  // Toutes les heures a :15, 9h-19h, lun-ven
  bmsBarcodeCronJob = cron.schedule('15 9-19 * * 1-5', syncBmsBarcodes, {
    timezone: 'Europe/Paris'
  });

  console.log('Cron BMS Barcodes configure: toutes les heures a :15, 9h-19h, lun-ven');
};

// ─── Automatismes SAV ──────────────────────────────────────────────────────
// Évalue les règles de changement de statut basées sur des conditions temporelles
// (statut depuis X, sans réponse client depuis X, etc.)

const { runAll: runAllAutomations } = require('./automationRunner');

let savAutomationsCronJob = null;

const runSavAutomations = async () => {
  try {
    const summary = await runAllAutomations();
    const affected = summary.reduce((acc, s) => acc + (s.count || 0), 0);
    if (affected > 0) {
      console.log(`Cron SAV Automations: ${affected} ticket(s) modifie(s) sur ${summary.length} regle(s)`);
    }
  } catch (error) {
    console.error('Erreur cron SAV automations:', error.message);
  }
};

const setupSavAutomationsCron = () => {
  if (savAutomationsCronJob) {
    savAutomationsCronJob.stop();
    savAutomationsCronJob = null;
  }
  // Toutes les heures pile, 24/7 (les delais sont en heures/jours)
  savAutomationsCronJob = cron.schedule('0 * * * *', runSavAutomations, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron SAV Automations configure: toutes les heures (24/7, Europe/Paris)');
};

// ==================== PRODUCT DB SYNC (WC/ATUM) ====================

const { runProductDbSync } = require('./productDbSyncService');

let productDbSyncCronJob = null;

const runProductDbSyncJob = async () => {
  try {
    const result = await runProductDbSync();
    console.log(`[ProductDbSync] ${result.totalRows} produits verifies, ${result.statusUpdated} statuts/stocks mis a jour, ${result.variableUpdated} parents variables, ${result.ghosts.length} fiches fantomes neutralisees, ${result.deleted} fiches sorties du catalogue (supprimees dans WC), ${result.restored} revenues, ${result.errors.length} erreurs, en ${result.elapsed}ms`);
    if (result.ghosts.length > 0) {
      const units = result.ghosts.reduce((s, g) => s + Number(g.old_stock || 0), 0);
      sendAlert(
        `Product DB Sync: ${result.ghosts.length} fiche(s) fantome(s) neutralisee(s)`,
        `Ces produits avaient du stock en base alors qu'ils n'existent plus dans WooCommerce.\n` +
        `Leur stock a ete remis a 0 (outofstock, hors catalogue). La ligne est conservee ` +
        `(elle peut etre referencee par des commandes d'achat).\n\n` +
        `${result.ghosts.length} fiche(s), ${units} unite(s) fantomes:\n\n` +
        result.ghosts.map(g => `- [${g.sku || 'sans SKU'}] ${g.post_title} (${g.product_type}, ${g.post_status}) — ${g.old_stock} u. — wp_id ${g.wp_product_id}`).join('\n')
      );
    }
    if (result.errors.length > 0) {
      sendAlert(
        `Cron Product DB Sync: ${result.errors.length} erreur(s)`,
        `La resynchronisation nocturne produits a rencontre des erreurs sur certains produits:\n\n` +
        result.errors.map(e => `- wp_product_id ${e.wp_product_id}: ${e.error}`).join('\n')
      );
    }
  } catch (error) {
    console.error('Erreur cron Product DB Sync:', error.message);
    sendAlert(
      `Cron Product DB Sync: echec`,
      `La resynchronisation nocturne produits (statut/stock/suivi ATUM) a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupProductDbSyncCron = () => {
  if (productDbSyncCronJob) {
    productDbSyncCronJob.stop();
    productDbSyncCronJob = null;
  }
  // Tous les jours a 3h du matin
  productDbSyncCronJob = cron.schedule('0 3 * * *', runProductDbSyncJob, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron Product DB Sync configure: tous les jours a 3h (Europe/Paris)');
};

// ==================== BMS ORDER TAG RETRY (SAV) ====================
// Rattrapage des tickets SAV dont le tag BMS « Ticket » n'a pas pu être posé
// (commande pas encore importée dans BMS au moment où le client a écrit).

const { retryPendingTags } = require('./bmsOrderTagService');

let bmsTagRetryCronJob = null;

const runBmsTagRetry = async () => {
  if (await bmsCut.isCut()) return;
  try {
    await retryPendingTags();
  } catch (error) {
    console.error('Erreur cron BMS tag retry:', error.message);
  }
};

const setupBmsTagRetryCron = () => {
  if (bmsTagRetryCronJob) {
    bmsTagRetryCronJob.stop();
    bmsTagRetryCronJob = null;
  }
  // Toutes les 15 min, 9h-19h, lun-ven (reactivite : tag pose des que BMS importe la commande)
  bmsTagRetryCronJob = cron.schedule('*/15 9-19 * * 1-5', runBmsTagRetry, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron BMS tag retry configure: toutes les 15 min, 9h-19h, lun-ven');
};

// ==================== SUIVI DES COLIS → SITE (plugin youvape-logistique) ====================

const logistiqueShipService = require('./logistiqueShipService');
const logistiqueDeliveredService = require('./logistiqueDeliveredService');

let logistiqueShipCronJob = null;

const runLogistiqueShip = async () => {
  try {
    await logistiqueShipService.runDue();
  } catch (error) {
    console.error('Erreur cron envoi du suivi au site :', error.message);
  }
  // Passage en Livrée, APRÈS l'envoi du suivi. Avant la coupure de BMS : liste d'essai seule
  // (`logistique_delivered_push_orders`), interrupteur allumé le temps de l'envoi. BMS coupé :
  // toutes les commandes livrées depuis la coupure, interrupteur laissé tel quel.
  try {
    await logistiqueDeliveredService.runDue();
  } catch (error) {
    console.error('Erreur cron passage en Livrée :', error.message);
  }
};

// Toutes les 5 min, 7h-21h : l'envoi est éteint tant qu'il n'est pas allumé dans les
// réglages (Paramètres WooCommerce), et ne part que pour les étiquettes émises depuis.
const setupLogistiqueShipCron = () => {
  if (logistiqueShipCronJob) logistiqueShipCronJob.stop();
  logistiqueShipCronJob = cron.schedule('*/5 7-21 * * *', runLogistiqueShip, { timezone: 'Europe/Paris' });
  console.log('Cron envoi du suivi au site configure: toutes les 5 min, 7h-21h (Europe/Paris)');
};

// ==================== CONFIRMATION D'EXPEDITION BMS ====================

const bmsShipmentConfirmService = require('./bmsShipmentConfirmService');

let bmsShipmentRetryCronJob = null;
let bmsShipmentDigestCronJob = null;

const runBmsShipmentRetry = async () => {
  if (await bmsCut.isCut()) return;
  try {
    await bmsShipmentConfirmService.retryPendingConfirmations();
  } catch (error) {
    console.error('Erreur cron reprise confirmation expedition BMS:', error.message);
  }
};

const runBmsShipmentDigest = async () => {
  if (await bmsCut.isCut()) return;
  try {
    await bmsShipmentConfirmService.reportStuckConfirmations();
  } catch (error) {
    console.error('Erreur cron synthese expeditions non confirmees:', error.message);
  }
};

const setupBmsShipmentConfirmCron = () => {
  [bmsShipmentRetryCronJob, bmsShipmentDigestCronJob].forEach((j) => { if (j) j.stop(); });

  // Reprise toutes les 15 min pendant les heures de packing. Inutile la nuit :
  // aucune etiquette n'est emise, et la reprise ne peut rien sur une commande
  // que BMS n'a pas encore importee.
  bmsShipmentRetryCronJob = cron.schedule('*/15 8-20 * * 1-6', runBmsShipmentRetry, {
    timezone: 'Europe/Paris'
  });

  // UNE synthese en fin de journee, au lieu d'un mail par echec : c'est
  // precisement le mail-par-echec qui a laisse passer la commande 1262418.
  bmsShipmentDigestCronJob = cron.schedule('45 18 * * *', runBmsShipmentDigest, {
    timezone: 'Europe/Paris'
  });

  console.log('Cron confirmation expedition BMS configure: reprise */15 8h-20h lun-sam, synthese 18h45 (Europe/Paris)');
};

// ─── Cron envoi automatique de rapports par email ───────────────────────────
let reportEmailDailyJob = null;
let reportEmailWeeklyJob = null;
let reportEmailMonthlyJob = null;

const runReportEmail = async (freq) => {
  try {
    const reportEmailService = require('./reportEmailService');
    await reportEmailService.sendReport(freq);
  } catch (error) {
    console.error(`Erreur cron rapport email (${freq}):`, error.message);
  }
};

const setupReportEmailCron = () => {
  [reportEmailDailyJob, reportEmailWeeklyJob, reportEmailMonthlyJob].forEach((j) => { if (j) j.stop(); });

  // Journalier : tous les jours à 6h (couvre la journée d'hier)
  reportEmailDailyJob = cron.schedule('0 6 * * *', () => runReportEmail('daily'), { timezone: 'Europe/Paris' });
  // Hebdomadaire : lundi 6h (couvre la semaine écoulée)
  reportEmailWeeklyJob = cron.schedule('0 6 * * 1', () => runReportEmail('weekly'), { timezone: 'Europe/Paris' });
  // Mensuel : 1er du mois 6h (couvre le mois précédent)
  reportEmailMonthlyJob = cron.schedule('0 6 1 * *', () => runReportEmail('monthly'), { timezone: 'Europe/Paris' });

  console.log('Cron rapports email configure: journalier 6h, hebdo lundi 6h, mensuel 1er 6h (Europe/Paris)');
};

// ==================== SNAPSHOT VALEUR DE STOCK (achat HT) ====================

const stockValuationModel = require('../models/stockValuationModel');

let stockValuationSnapshotJob = null;

const runStockValuationSnapshot = async () => {
  try {
    const point = await stockValuationModel.snapshotToday();
    console.log(`Snapshot valeur de stock: ${point.total_value_ht} EUR HT (${point.products_count} produits, ${point.total_units} unites)`);

    // Garde-fou : le rapport doit toujours donner le meme chiffre que le catalogue.
    // Toute divergence signale une regression (perimetre, units_per_qty, statuts de vente).
    const check = await stockValuationModel.checkAlignmentWithCatalog();
    if (!check.aligned) {
      console.error(`Valeur de stock desalignee du catalogue: rapport ${check.report} vs catalogue ${check.catalog} (ecart ${check.delta})`);
      sendAlert(
        'Valeur de stock: rapport desaligne du catalogue',
        `Le rapport /stats/reports et le catalogue ne donnent plus la meme valeur de stock HT.\n\n` +
        `Rapport   : ${check.report} EUR HT\n` +
        `Catalogue : ${check.catalog} EUR HT\n` +
        `Ecart     : ${check.delta} EUR\n\n` +
        `A verifier dans stockValuationModel : perimetre (STOCK_VALUE_SCOPE), units_per_qty sur les lots, ` +
        `liste blanche des 6 statuts payes.`
      );
    }
  } catch (error) {
    console.error('Erreur snapshot valeur de stock:', error.message);
    sendAlert(
      'Cron snapshot valeur de stock: echec',
      `L'enregistrement quotidien de la valeur de stock a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupStockValuationSnapshotCron = () => {
  if (stockValuationSnapshotJob) {
    stockValuationSnapshotJob.stop();
    stockValuationSnapshotJob = null;
  }
  // Tous les jours a 23h55 (Europe/Paris) : capture la valeur de fin de journee.
  stockValuationSnapshotJob = cron.schedule('55 23 * * *', runStockValuationSnapshot, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron snapshot valeur de stock configure: tous les jours a 23h55 (Europe/Paris)');
};

// ==================== RAPPORT HEBDO STOCK NON PUBLIÉ ====================

const { sendWeeklyDraftStockReport } = require('./stockDraftReportService');

let draftStockReportJob = null;

const runDraftStockReport = async () => {
  try {
    await sendWeeklyDraftStockReport();
  } catch (error) {
    console.error('Erreur rapport hebdo stock non publie:', error.message);
    sendAlert(
      'Cron rapport stock non publie: echec',
      `L'envoi du rapport hebdomadaire des produits en stock non publies a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupDraftStockReportCron = () => {
  if (draftStockReportJob) {
    draftStockReportJob.stop();
    draftStockReportJob = null;
  }
  // Tous les lundis a 13h (Europe/Paris)
  draftStockReportJob = cron.schedule('0 13 * * 1', runDraftStockReport, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron rapport stock non publie configure: lundi 13h (Europe/Paris)');
};


// ==================== VEILLE CONCURRENTIELLE ====================

const { runMonitor: runCompetitorMonitor } = require("./competitorMonitorService");

let competitorMonitorJob = null;

const runCompetitorMonitorJob = async () => {
  try {
    const r = await runCompetitorMonitor();
    if (!r.skipped) {
      console.log(`Veille concurrentielle: ${r.ok}/${r.total} OK, ${r.changes?.length || 0} changement(s), ${r.errors?.length || 0} erreur(s)`);
    }
  } catch (error) {
    console.error("Erreur cron veille concurrentielle:", error.message);
    sendAlert(
      "Cron veille concurrentielle: echec",
      `Le releve quotidien des prix concurrents a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupCompetitorMonitorCron = () => {
  if (competitorMonitorJob) {
    competitorMonitorJob.stop();
    competitorMonitorJob = null;
  }
  // Tous les jours a 8h00 (Europe/Paris)
  competitorMonitorJob = cron.schedule("0 8 * * *", runCompetitorMonitorJob, {
    timezone: "Europe/Paris"
  });
  console.log("Cron veille concurrentielle configure: tous les jours a 8h (Europe/Paris)");
};


// ==================== SUIVI SEO (Google Search Console) ====================
// Chaque nuit, recopie les 6 derniers jours (Google consolide ses chiffres
// sous 2 à 3 jours) ; le lundi, envoie le point hebdomadaire par groupe de
// requêtes. Sans clé de compte de service, rien ne tourne (et rien n'alerte).

const gscService = require("./gscService");
const seoAdvisorService = require("./seoAdvisorService");

let seoSyncJob = null;
let seoReportJob = null;

const runSeoSync = async () => {
  if (!gscService.isConfigured()) return;
  try {
    const r = await gscService.syncRecent();
    console.log(`Suivi SEO: ${r.daysDone} jour(s) synchronise(s), ${r.rowsSaved} ligne(s) (${r.dateFrom} -> ${r.dateTo})`);
    // Les recommandations se recalculent sur les donnees du jour.
    const a = await seoAdvisorService.computeRecommendations();
    console.log(`Suivi SEO: ${a.recs} recommandation(s), ${a.audited} page(s) relevee(s)`);
  } catch (error) {
    console.error("Erreur cron suivi SEO:", error.message);
    sendAlert(
      "Cron suivi SEO: echec",
      `La synchronisation Google Search Console a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const runSeoWeeklyReport = async () => {
  if (!gscService.isConfigured()) return;
  try {
    const r = await gscService.sendWeeklyReport();
    console.log("Rapport SEO hebdomadaire:", JSON.stringify(r));
  } catch (error) {
    console.error("Erreur rapport SEO hebdomadaire:", error.message);
  }
};

const setupSeoCrons = () => {
  if (seoSyncJob) { seoSyncJob.stop(); seoSyncJob = null; }
  if (seoReportJob) { seoReportJob.stop(); seoReportJob = null; }
  gscService.ensureTables()
    .then(() => seoAdvisorService.ensureTables())
    .then(() => require("./seoPilotService").ensureTables())
    .catch((error) => console.error("Erreur init tables suivi SEO:", error.message));
  // Tous les jours a 6h20 (Europe/Paris)
  seoSyncJob = cron.schedule("20 6 * * *", runSeoSync, { timezone: "Europe/Paris" });
  // Le lundi a 9h, apres la synchro de la nuit
  seoReportJob = cron.schedule("0 9 * * 1", runSeoWeeklyReport, { timezone: "Europe/Paris" });
  console.log(`Cron suivi SEO configure: synchro 6h20, rapport lundi 9h (${gscService.isConfigured() ? "cle presente" : "cle absente, inactif"})`);
};


// ==================== SOUS-MARQUES (pwb-brand) ====================
// yousync v1.4.0 renvoie sub_brand vide quand un produit porte le terme
// pwb-brand parent ET son enfant. Le correctif plugin (v1.4.1) est efface a
// chaque deploiement Deployer du site, la correction vit donc cote backend :
// on reconstruit la correspondance depuis WordPress et on realigne products.

const { refreshBrandMap, ensureTable: ensureBrandMapTables } = require("./brandMapService");
const { ensureTable: ensureProductAttributeTable } = require("./productAttributeService");

let brandMapCronJob = null;

// Catégories : yousync garde la 1re par nom et ne suit pas les renommages (categoryMapService).
const { refreshCategoryMap, ensureTable: ensureCategoryMapTable } = require("./categoryMapService");
let categoryMapCronJob = null;

const runCategoryMapJob = async () => {
  try {
    const r = await refreshCategoryMap();
    if (r.updated > 0 || r.variations > 0) {
      console.log(`Catégories: ${r.mapped} produit(s) lus sur ${r.products}, ${r.updated} réaligné(s), ${r.variations} déclinaison(s)`);
    }
  } catch (error) {
    console.error("Erreur cron catégories:", error.message);
  }
};

const runBrandMapJob = async () => {
  try {
    const r = await refreshBrandMap();
    if (r.filled > 0 || r.cleared > 0) {
      console.log(`Sous-marques: ${r.mapped} produit(s) mappe(s) sur ${r.products}, ${r.filled} corrige(s), ${r.cleared} vide(s)`);
    }
  } catch (error) {
    console.error("Erreur cron sous-marques:", error.message);
  }
};

const setupBrandMapCron = () => {
  if (brandMapCronJob) {
    brandMapCronJob.stop();
    brandMapCronJob = null;
  }
  // Toutes les heures a la 10e minute : delai max avant qu'une sous-marque
  // nouvellement affectee dans WordPress apparaisse dans l'app.
  brandMapCronJob = cron.schedule("10 * * * *", runBrandMapJob, {
    timezone: "Europe/Paris"
  });
  // Catégories (categoryMapService) : même cadence, décalée pour ne pas charger le site en même temps.
  if (categoryMapCronJob) categoryMapCronJob.stop();
  categoryMapCronJob = cron.schedule("40 * * * *", runCategoryMapJob, {
    timezone: "Europe/Paris"
  });
  console.log("Cron sous-marques configure: toutes les heures (Europe/Paris)");
  // Remplit wp_product_brands des le demarrage : sans elle, le filtre marque
  // du catalogue ignore les produits rattaches a plusieurs marques.
  ensureBrandMapTables()
    .then(runBrandMapJob)
    .catch((error) => console.error("Erreur init sous-marques:", error.message));

  ensureCategoryMapTable()
    .then(runCategoryMapJob)
    .catch((error) => console.error("Erreur init catégories:", error.message));

  // Les filtres par attribut lisent wp_product_attributes : la table doit exister
  // des le demarrage, meme si elle n'est remplie qu'a la resynchro produits de 3h.
  ensureProductAttributeTable()
    .catch((error) => console.error("Erreur init attributs produits:", error.message));
};


// ==================== BOUTIQUES NEXTORE (catalogue + stock) ====================
// Nextore ne fournit pas d'historique de stock : on l'alimente nous-memes via un
// journal des changements (nextore_stock_history). Deux crons decouples :
//  - Catalogue (6 Mo, change peu)      : toutes les 30 min, 8h-20h
//  - Stock (leger, alimente l'historique) : toutes les 10 min pendant l'ouverture 9h30-19h
//  - Passage complet de securite chaque nuit a 23h50

const nextoreModel = require('../models/nextoreModel');

let nextoreCatalogJob = null;
let nextoreStockJobs = [];
let nextoreSalesJob = null;
let nextorePurchasesJob = null;
let nextorePendingJob = null;
let nextoreNightlyJob = null;

const runNextoreCatalog = async () => {
  try {
    const r = await nextoreModel.syncCatalog();
    console.log(`Nextore catalogue: ${r.products} produits (${r.durationMs} ms)`);
  } catch (error) {
    console.error('Erreur cron Nextore catalogue:', error.message);
    sendAlert('Cron boutiques Nextore (catalogue): echec',
      `La synchro du catalogue des boutiques a echoue.\n\nErreur: ${error.message}`);
  }
};

const runNextoreStock = async () => {
  try {
    const r = await nextoreModel.syncStock();
    console.log(`Nextore stock: MTP ${r.changes[1]} chg / CAST ${r.changes[2]} chg (${r.durationMs} ms)`);
  } catch (error) {
    console.error('Erreur cron Nextore stock:', error.message);
  }
};

const runNextoreSales = async () => {
  try {
    const r = await nextoreModel.syncRecentSales(3);
    console.log(`Nextore ventes: ${r.inserted} lignes reimportees (${r.range[0]} -> ${r.range[1]})`);
  } catch (error) {
    console.error('Erreur cron Nextore ventes:', error.message);
    sendAlert('Cron boutiques Nextore (ventes): echec',
      `La synchro quotidienne des ventes des boutiques a echoue.\n\nErreur: ${error.message}`);
  }
};

const runNextorePurchases = async () => {
  try {
    const r = await nextoreModel.syncRecentPurchases(90);
    const p = await nextoreModel.syncPendingPurchases();
    console.log(`Nextore achats: ${r.inserted} lignes recues reimportees (${r.range[0]} -> ${r.range[1]}), ${p.inserted} en attente`);
  } catch (error) {
    console.error('Erreur cron Nextore achats:', error.message);
    sendAlert('Cron boutiques Nextore (achats): echec',
      `La synchro quotidienne des achats des boutiques a echoue.\n\nErreur: ${error.message}`);
  }
};

// Achats en attente (« En commande » des Besoins) : suit les commandes passees
// et receptionnees dans Nextore au fil de la journee
const runNextorePending = async () => {
  try {
    await nextoreModel.syncPendingPurchases();
  } catch (error) {
    console.error('Erreur cron Nextore achats en attente:', error.message);
  }
};

const runNextoreNightly = async () => {
  try {
    const r = await nextoreModel.syncAll();
    console.log(`Nextore complet (nuit): ${r.products} produits, stock MTP=${r.stock[1]} CAST=${r.stock[2]} (${r.durationMs} ms)`);
  } catch (error) {
    console.error('Erreur cron Nextore complet:', error.message);
    sendAlert('Cron boutiques Nextore (complet): echec',
      `La synchro complete nocturne des boutiques a echoue.\n\nErreur: ${error.message}`);
  }
};

// Prélèvements boutique (EMC → EMC2) : sortie du stock du site + entrée Nextore.
const prelevementPushService = require('./prelevementPushService');
const nextoreCatalogSyncService = require('./nextoreCatalogSyncService');
let prelevementJob = null;
const transferPushService = require('./transferPushService');
let transferJob = null;
let catalogSyncJob = null;

const setupNextoreCrons = () => {
  prelevementJob?.stop();
  catalogSyncJob?.stop();
  // Catalogue caisse : produits du site → Nextore, à :20 de 8h à 20h, juste
  // avant la synchro catalogue de :30 qui relit les fiches. Éteint tant que
  // app_config.nextore_autocreate_since n'existe pas.
  catalogSyncJob = cron.schedule('20 8-20 * * *', async () => {
    try {
      const r = await nextoreCatalogSyncService.run();
      if (!r.disabled && !r.skipped) {
        console.log(`Catalogue caisse : ${r.created} créé(s), ${r.barcodes} code(s)-barres, ${r.prices} prix, ${r.reviews} à vérifier${r.errors.length ? `, ${r.errors.length} erreur(s)` : ''}`);
        if (r.errors.length) sendAlert('Catalogue caisse : erreurs', r.errors.slice(0, 30).join('\n'));
      }
    } catch (error) {
      console.error('Erreur cron catalogue caisse:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  prelevementJob = cron.schedule('* 7-21 * * *', () => {
    prelevementPushService.processQueue().catch((error) => console.error('Erreur cron prélèvements boutique:', error.message));
  }, { timezone: 'Europe/Paris' });
  // Transferts de stock site ↔ boutiques : sorties de stock en file (même rythme).
  transferJob?.stop();
  transferJob = cron.schedule('* 7-21 * * *', () => {
    transferPushService.processQueue().catch((error) => console.error('Erreur cron transferts de stock:', error.message));
  }, { timezone: 'Europe/Paris' });
  nextoreCatalogJob?.stop();
  nextoreStockJobs.forEach((j) => j.stop());
  nextoreSalesJob?.stop();
  nextorePurchasesJob?.stop();
  nextorePendingJob?.stop();
  nextoreNightlyJob?.stop();

  const tz = { timezone: 'Europe/Paris' };
  // Catalogue : toutes les 30 min, 8h-20h
  nextoreCatalogJob = cron.schedule('*/30 8-20 * * *', runNextoreCatalog, tz);
  // Stock : toutes les 10 min pendant l'ouverture 9h30 -> 19h00
  nextoreStockJobs = [
    cron.schedule('30,40,50 9 * * *', runNextoreStock, tz),  // 9h30, 9h40, 9h50
    cron.schedule('*/10 10-18 * * *', runNextoreStock, tz),  // 10h00 -> 18h50
    cron.schedule('0 19 * * *',       runNextoreStock, tz),  // 19h00
  ];
  // Ventes : chaque soir a 23h40, reimporte les 3 derniers jours (retours/edits)
  nextoreSalesJob = cron.schedule('40 23 * * *', runNextoreSales, tz);
  // Achats reçus (90 j) : fournisseur d'un produit = celui de son dernier achat
  nextorePurchasesJob = cron.schedule('45 23 * * *', runNextorePurchases, tz);
  nextorePendingJob = cron.schedule('15,45 8-20 * * *', runNextorePending, tz);
  // Passage complet de securite chaque nuit
  nextoreNightlyJob = cron.schedule('50 23 * * *', runNextoreNightly, tz);

  console.log('Crons boutiques Nextore configures: catalogue */30 8-20h, stock */10 9h30-19h, ventes 23h40, achats 23h45 (en attente */30 8-20h), complet 23h50 (Europe/Paris)');
};


// ==================== LIAISONS PRODUIT <-> FOURNISSEUR (BMS) ====================
// La table product_suppliers n'etait alimentee que par les imports de factures et la
// saisie de refs : les liaisons creees dans BMS n'arrivaient jamais, et le filtre
// fournisseur de /purchases (onglet Besoins) ignorait donc des produits a commander
// (1406 liaisons manquantes au 28/09/2026). Rattrapage quotidien, en INSERT SEUL :
// aucune liaison existante n'est modifiee (pack_qty, prix, is_primary preserves),
// et les paires retirees a la main (product_supplier_exclusions) ne sont jamais
// recreees : BMS garde ses associations a vie, une suppression manuelle etait
// donc annulee au passage suivant.

const supplierModel = require('../models/supplierModel');

let productSuppliersLinkCronJob = null;

const runProductSuppliersLink = async () => {
  if (await bmsCut.isCut()) return;
  try {
    const r = await supplierModel.syncProductSuppliersFromBMS();
    const bySupplier = r.details.reduce((acc, d) => {
      acc[d.supplier] = (acc[d.supplier] || 0) + 1;
      return acc;
    }, {});
    const resume = Object.entries(bySupplier).map(([n, c]) => `${n} +${c}`).join(', ') || 'aucune nouvelle liaison';
    console.log(`Liaisons produit-fournisseur BMS: ${r.linked} creee(s) sur ${r.suppliersProcessed} fournisseur(s) — ${resume} (${r.excluded} ignoree(s) car retiree(s) a la main, ${r.skuNotFound} sku BMS sans produit publie en local)`);

    if (r.failedSuppliers.length > 0) {
      sendAlert(
        `Cron liaisons produit-fournisseur: ${r.failedSuppliers.length} fournisseur(s) non lu(s)`,
        `L'API BMS n'a pas repondu pour ces fournisseurs : leurs nouvelles liaisons ` +
        `n'ont pas ete importees et les produits concernes resteront absents du filtre ` +
        `fournisseur de /purchases jusqu'au prochain passage.\n\n` +
        r.failedSuppliers.map(f => `- ${f.supplier}: ${f.error}`).join('\n')
      );
    }
  } catch (error) {
    console.error('Erreur cron liaisons produit-fournisseur:', error.message);
    sendAlert(
      'Cron liaisons produit-fournisseur: echec',
      `L'import quotidien des liaisons produit-fournisseur depuis BMS a echoue.\n\nErreur: ${error.message}`
    );
  }
};

const setupProductSuppliersLinkCron = () => {
  if (productSuppliersLinkCronJob) {
    productSuppliersLinkCronJob.stop();
    productSuppliersLinkCronJob = null;
  }
  // Tous les jours a 5h10 : apres la resynchro produits (3h, qui fixe les statuts
  // publish sur lesquels le matching par SKU s'appuie) et apres les emplacements
  // BMS (4h20, ~17 min), pour ne pas cumuler les quotas de l'API BMS.
  productSuppliersLinkCronJob = cron.schedule('10 5 * * *', runProductSuppliersLink, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron liaisons produit-fournisseur BMS configure: tous les jours a 5h10 (Europe/Paris)');
};


// ==================== PICKING ====================

const pickingSyncService = require('./pickingSyncService');

let pickingSyncCronJob = null;

const runPickingSync = async () => {
  try {
    await pickingSyncService.refresh();
  } catch (error) {
    console.error('Erreur cron picking (photo BMS):', error.message);
  }
};

const setupPickingSyncCron = () => {
  if (pickingSyncCronJob) {
    pickingSyncCronJob.stop();
    pickingSyncCronJob = null;
  }
  // Toutes les 2 min, tous les jours, à toute heure (Pierre, 02/12/2026 : week-end compris).
  // Les heures ouvrées (9h-19h lun-ven) ménageaient l'API BMS ; BMS coupé, la liste vient de
  // notre règle, calculée en base, sans appel extérieur. La page ouverte actualise aussi elle-même.
  // 2 min et pas 5 (30/09/2026) : aux heures où les commandes tombent, l'écart se voyait.
  pickingSyncCronJob = cron.schedule('*/2 * * * *', runPickingSync, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron picking configure: liste à expédier toutes les 2 min, tous les jours');
};


// ==================== COLIS EMBALLÉS DANS BMS ====================

const bmsShipmentSyncService = require('./bmsShipmentSyncService');

let bmsShipmentSyncCronJob = null;

const runBmsShipmentSync = async () => {
  if (await bmsCut.isCut()) return;
  try {
    await bmsShipmentSyncService.syncRecent();
  } catch (error) {
    console.error('Erreur cron colis BMS (stats expédition):', error.message);
  }
};

const setupBmsShipmentSyncCron = () => {
  if (bmsShipmentSyncCronJob) {
    bmsShipmentSyncCronJob.stop();
    bmsShipmentSyncCronJob = null;
  }
  // Décalé de 2 min sur la photo du picking. Le passage reprend là où le
  // précédent s'est arrêté : un colis emballé hors de ces heures arrive au suivant.
  bmsShipmentSyncCronJob = cron.schedule('2-57/5 9-19 * * 1-5', runBmsShipmentSync, {
    timezone: 'Europe/Paris'
  });
  console.log('Cron colis BMS configure: toutes les 5 min, 9h-19h, lun-ven');
};


// ==================== INVENTAIRE ====================

const inventoryRefService = require('./inventoryRefService');
const inventoryPushService = require('./inventoryPushService');
const inventorySpotService = require('./inventorySpotService');

let inventoryRefCronJob = null;

const setupInventoryRefCron = () => {
  if (inventoryRefCronJob) {
    inventoryRefCronJob.stop();
    inventoryRefCronJob = null;
  }
  // Chaque minute, 7h-21h, tous les jours (un inventaire peut se faire un samedi) :
  // reprend les relevés que le quota BMS a repoussés. Rien à faire hors inventaire.
  inventoryRefCronJob = cron.schedule('* 7-21 * * *', async () => {
    await inventoryRefService.processPending().catch(error => console.error('Erreur cron inventaire (relevés BMS):', error.message));
    // Puis les écarts validés au bureau, envoyés à BMS (lot 2).
    await inventoryPushService.processQueue().catch(error => console.error('Erreur cron inventaire (envois BMS):', error.message));
    // Inventaire par emplacement : relevés, envois et mails « passés à 0 / trouvés ».
    await inventorySpotService.processAll().catch(error => console.error('Erreur cron inventaire par emplacement:', error.message));
  }, { timezone: 'Europe/Paris' });
  console.log('Cron inventaire configure: relevés et envois BMS chaque minute, 7h-21h');
};

// ==================== RETOURS CLIENT ====================

let returnsRefundCronJob = null;

const setupReturnsRefundCron = () => {
  if (returnsRefundCronJob) {
    returnsRefundCronJob.stop();
    returnsRefundCronJob = null;
  }
  // Toutes les 30 min : un retour « remboursement » prend le remboursement
  // WooCommerce fait après lui (remboursement manuel dans WC, décision Pierre).
  returnsRefundCronJob = cron.schedule('*/30 * * * *', async () => {
    try {
      const n = await require('../models/customerReturnModel').matchRefunds();
      if (n) console.log(`[Retours] ${n} remboursement(s) rapproché(s)`);
    } catch (error) {
      console.error('Erreur cron retours (remboursements):', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron retours configure: rapprochement des remboursements toutes les 30 min');
};


// ==================== LIGNES DES REMBOURSEMENTS ====================

let refundLinesCronJob = null;

const setupRefundLinesCron = () => {
  if (refundLinesCronJob) {
    refundLinesCronJob.stop();
    refundLinesCronJob = null;
  }
  // Toutes les 10 min : reprend les remboursements dont les articles n'ont pas
  // pu être lus chez WC à leur arrivée (sans eux, picking et packing préparent
  // un article remboursé). Rien à faire la plupart du temps.
  refundLinesCronJob = cron.schedule('*/10 * * * *', async () => {
    try {
      const n = await require('./refundLinesService').syncPending();
      if (n) console.log(`[Remboursements] Lignes reprises pour ${n} commande(s)`);
    } catch (error) {
      console.error('Erreur cron remboursements (lignes WC):', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron remboursements configure: reprise des lignes WC toutes les 10 min');
};


// ==================== RATTRAPAGE DES COMMANDES (YOUSYNC) ====================

let orderReconcileFrequentJob = null;
let orderReconcileDailyJob = null;

const setupOrderReconcileCron = () => {
  if (orderReconcileFrequentJob) {
    orderReconcileFrequentJob.stop();
    orderReconcileFrequentJob = null;
  }
  if (orderReconcileDailyJob) {
    orderReconcileDailyJob.stop();
    orderReconcileDailyJob = null;
  }
  // Compare le site et notre base, sans dépendre de BMS. La passe fréquente couvre
  // quelques heures, la nuit reprend quelques jours (une panne plus longue).
  orderReconcileFrequentJob = cron.schedule('*/15 * * * *', () => require('./orderReconcileService').runFrequent(), {
    timezone: 'Europe/Paris'
  });
  orderReconcileDailyJob = cron.schedule('40 4 * * *', () => require('./orderReconcileService').runDaily(), {
    timezone: 'Europe/Paris'
  });
  console.log('Cron rattrapage commandes configure: toutes les 15 min + 4h40');
};


// ==================== CONTRÔLE FINANCIER BASE ↔ WOOCOMMERCE ====================

let financeReconcileJob = null;

const setupFinanceReconcileCron = () => {
  if (financeReconcileJob) {
    financeReconcileJob.stop();
    financeReconcileJob = null;
  }
  // Chaque nuit, après le rattrapage des commandes de 4h40 : 30 jours comparés
  // commande par commande (total, TVA, statut) et remboursement par remboursement.
  financeReconcileJob = cron.schedule('20 5 * * *', () => require('./financeReconcileService').run(), {
    timezone: 'Europe/Paris'
  });
  console.log('Cron controle financier configure: 5h20 (30 jours)');
};


// ==================== DOUBLONS DE COMMANDES CLIENTS ====================

let orderDuplicatesCronJob = null;

const setupOrderDuplicatesCron = () => {
  if (orderDuplicatesCronJob) {
    orderDuplicatesCronJob.stop();
    orderDuplicatesCronJob = null;
  }
  // Toutes les 5 min, 7 j/7 : un client qui repaie sa commande sans le savoir
  // ouvre un ticket SAV, et la seconde commande sort des règles de vague.
  orderDuplicatesCronJob = cron.schedule('*/5 * * * *', async () => {
    try {
      await require('./orderDuplicateService').run();
    } catch (error) {
      console.error('Erreur cron doublons de commandes:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron doublons de commandes configure: detection toutes les 5 min');
};


// ==================== CLIENTS AYANT ÉTÉ MALHONNÊTES ====================

let dishonestOrdersCronJob = null;

const setupDishonestOrdersCron = () => {
  if (dishonestOrdersCronJob) {
    dishonestOrdersCronJob.stop();
    dishonestOrdersCronJob = null;
  }
  // Toutes les 5 min, 7 j/7 : une commande d'un client signalé ouvre un ticket
  // SAV. Son exclusion des règles de vague, elle, ne dépend pas de ce cron.
  dishonestOrdersCronJob = cron.schedule('*/5 * * * *', async () => {
    try {
      await require('./dishonestOrderService').run();
    } catch (error) {
      console.error('Erreur cron clients signalés:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron clients signalés configure: detection toutes les 5 min');
};


// ==================== TABLEAU : RAPPELS DES TÂCHES RÉCURRENTES ====================

let tableauRemindersCronJob = null;
let tableauMediaSweepJob = null;

const setupTableauRemindersCron = () => {
  if (tableauRemindersCronJob) {
    tableauRemindersCronJob.stop();
    tableauRemindersCronJob = null;
  }
  // Chaque minute, 7 j/7 : un rappel se programme à la minute près.
  // Prévient les navigateurs ouverts (rappel à l'écran) et envoie les rappels email.
  tableauRemindersCronJob = cron.schedule('* * * * *', async () => {
    try {
      const tableauModel = require('../models/tableauModel');
      await tableauModel.pushDueReminders();
      await tableauModel.sendEmailReminders(require('./alertService').sendMail);
      await tableauModel.sendNoteEmailReminders(require('./alertService').sendMail);
    } catch (error) {
      console.error('Erreur cron rappels Tableau:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron rappels Tableau configure: chaque minute');

  // Images que plus aucun post-it n'utilise (retirées du texte, copies refusées…)
  if (tableauMediaSweepJob) tableauMediaSweepJob.stop();
  tableauMediaSweepJob = cron.schedule('20 4 * * *', async () => {
    try {
      const removed = await require('../models/tableauModel').sweepMedia();
      if (removed) console.log(`Tableau : ${removed} image(s) orpheline(s) supprimée(s)`);
    } catch (error) {
      console.error('Erreur cron nettoyage images Tableau:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
};


// ==================== SUIVI DES COLIS (API TRANSPORTEURS) ====================

let chronopostClaimsCronJob = null;
let shipmentTrackingCronJob = null;

const setupShipmentTrackingCron = () => {
  if (shipmentTrackingCronJob) {
    shipmentTrackingCronJob.stop();
    shipmentTrackingCronJob = null;
  }
  // Toutes les 30 min, 7 j/7 : chaque colis porte sa date de prochain passage
  // (selon son état), le cron ne prend que ceux qui sont dus.
  shipmentTrackingCronJob = cron.schedule('7,37 * * * *', async () => {
    try {
      await require('./shipmentTrackingService').runDue();
    } catch (error) {
      console.error('Erreur cron suivi des colis:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron suivi des colis configure: toutes les 30 min');
};

const setupChronopostClaimsCron = () => {
  if (chronopostClaimsCronJob) {
    chronopostClaimsCronJob.stop();
    chronopostClaimsCronJob = null;
  }
  // 16 h, lundi → samedi : colis Chrono 13 / Relais / Express pas livrés le
  // jour dû → fichier d'import Chronopost par mail + note privée SAV.
  chronopostClaimsCronJob = cron.schedule('0 16 * * 1-6', async () => {
    try {
      await require('./chronopostClaimService').run();
    } catch (error) {
      console.error('Erreur cron réclamations Chronopost:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron réclamations Chronopost configure: 16h lun-sam');
};

// ==================== À EXPÉDIER : SIMULATION À CÔTÉ DE BMS ====================

let toShipShadowMailJob = null;

const setupToShipShadowCron = () => {
  if (toShipShadowMailJob) {
    toShipShadowMailJob.stop();
    toShipShadowMailJob = null;
  }
  // Mails écarts / à vérifier : premier passage à 8h, lun-sam. Un passage
  // réussi par jour ; les heures suivantes ne servent qu'à réessayer un échec.
  toShipShadowMailJob = cron.schedule('0 8-20 * * 1-6', async () => {
    try {
      await require('./toShipShadowService').runMails();
    } catch (error) {
      console.error('Erreur cron mails à expédier (simulation):', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron mails à expédier (simulation) configure: 8h lun-sam, reprise horaire jusqu a 20h');
};

// ==================== JOURNAL DES MOUVEMENTS DE STOCK ====================

let stockJournalCronJob = null;
let stockCheckCronJob = null;

const setupStockJournalCron = () => {
  if (stockJournalCronJob) {
    stockJournalCronJob.stop();
    stockJournalCronJob = null;
  }
  // Toutes les 5 min, 7 j/7 : recopie du journal BMS (jusqu'à la coupure) puis
  // réservé qui suit la liste « à expédier ». Ne fait rien tant que
  // l'historique n'est pas repris (scripts/importBmsStockMovements.js).
  stockJournalCronJob = cron.schedule('1-56/5 * * * *', async () => {
    try {
      const r = await require('./stockJournalService').run();
      if (r?.bms?.inserted || r?.shipped?.orders || r?.reserved?.payee || r?.reserved?.liberee || r?.reserved?.sansMouvement) {
        console.log('[Journal stock]', JSON.stringify(r));
      }
    } catch (error) {
      console.error('Erreur cron journal de stock:', error.message);
    }
  }, { timezone: 'Europe/Paris' });
  console.log('Cron journal de stock configure: toutes les 5 min');

  // Contrôle de nuit journal ↔ stock du site (BMS coupé) : 4h30, après la
  // synchro produits de 3h qui remet notre copie du stock au niveau du site.
  // Signale par mail, ne corrige rien (stockCheckService).
  if (stockCheckCronJob) stockCheckCronJob.stop();
  stockCheckCronJob = cron.schedule('30 4 * * *', async () => {
    await require('./stockCheckService').run();
  }, { timezone: 'Europe/Paris' });
  console.log('Cron contrôle journal ↔ stock du site configure: 4h30');
};

module.exports = {
  setupCron,
  restartCron,
  setupStockJournalCron,
  fetchReviewsAuto,
  setupBmsCron,
  setupComputedCostCron,
  setupBmsBarcodeCron,
  setupBmsShelfLocationCron,
  setupStockResyncCron,
  setupSavAutomationsCron,
  setupProductDbSyncCron,
  setupBmsTagRetryCron,
  setupBmsShipmentConfirmCron,
  setupLogistiqueShipCron,
  setupReportEmailCron,
  setupStockValuationSnapshotCron,
  setupDraftStockReportCron,
  setupCompetitorMonitorCron,
  setupSeoCrons,
  runSeoSync,
  setupBrandMapCron,
  setupNextoreCrons,
  setupProductSuppliersLinkCron,
  setupPickingSyncCron,
  setupBmsShipmentSyncCron,
  setupInventoryRefCron,
  setupReturnsRefundCron,
  setupRefundLinesCron,
  setupFinanceReconcileCron,
  setupOrderReconcileCron,
  setupOrderDuplicatesCron,
  setupDishonestOrdersCron,
  setupTableauRemindersCron,
  setupShipmentTrackingCron,
  setupChronopostClaimsCron,
  setupToShipShadowCron,
  runProductDbSyncJob,
  runProductSuppliersLink,
  runBrandMapJob,
  runNextoreCatalog,
  runNextoreStock,
  runNextoreSales,
  runNextorePurchases,
  runNextoreNightly,
};
