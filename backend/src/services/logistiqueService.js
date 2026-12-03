/**
 * Client du plugin WordPress `youvape-logistique` (dossier du même nom à la
 * racine du dépôt) : ce qui remplacera les écritures de BMS dans WooCommerce.
 *
 * Pour l'instant, seuls ses RÉGLAGES sont lus et modifiés, depuis les
 * Paramètres généraux (onglet WooCommerce). Ils vivent dans WordPress (une option du plugin), rien
 * n'est gardé chez nous. Les clés WooCommerce ne quittent jamais le backend.
 *
 * Le site visé a sa propre connexion, dans `app_config` et modifiable depuis le
 * même écran : pointer vers la préprod ne touche ni aux points fidélité
 * (`rewards_config`) ni à la synchro.
 *
 * Plugin absent ou inactif (404 `rest_no_route`) : c'est le cas normal jusqu'à
 * la bascule hors BMS, on le dit (`installed: false`) sans en faire une erreur.
 *
 * ⚠️ Comme pour WPLoyalty, on ne juge jamais un appel sur son seul statut
 * HTTP : un 200 dont le corps n'a pas la forme attendue (page de maintenance,
 * pare-feu…) est une erreur.
 */

const axios = require('axios');
const appConfigModel = require('../models/appConfigModel');

const PLUGIN_NAMESPACE = 'wc-youvape-logistique/v1';
// Jamais dans EXPOSED_SETTINGS : cette entrée porte des secrets.
const CONNECTION_KEY = 'logistique_connection';

/*
 * Statuts « à expédier » : une décision de l'APP, pas du plugin. Les commandes
 * arrivent par yousync, et c'est nous qui décidons lesquelles partent. Réglé
 * dans le même onglet que les statuts posés par le plugin, mais gardé ici.
 * Ne pilote rien tant que la liste du Picking vient de BMS.
 */
const TO_SHIP_KEY = 'wc_to_ship_statuses';
const DEFAULT_TO_SHIP = ['processing'];
// Mêmes statuts interdits que le plugin : jamais une commande non payée ou annulée.
const FORBIDDEN_STATUSES = ['refunded', 'cancelled', 'failed', 'pending', 'checkout-draft', 'trash', 'draft', 'auto-draft'];

// Les réglages que l'app a le droit de modifier : ceux de l'expédition.
const EDITABLE_SETTINGS = [
  'status_changes_enabled', 'stock_changes_enabled', 'ship_status', 'pickup_status', 'delivered_status',
  'meta_keys',
  'batch_max', 'time_budget',
];

/*
 * Envoi du suivi des colis au site (route order/ship) : un interrupteur de
 * l'APP, pas du plugin. `since` = moment de l'allumage : seules les étiquettes
 * émises après partent, jamais le passé. Coupé tout seul quand l'adresse du
 * site change : les étiquettes de la prod ne partent jamais vers une copie.
 */
const SHIP_PUSH_KEY = 'logistique_ship_push';
const SHIP_PUSH_OFF = { enabled: false, since: null, by: null };

// Une écriture répond APRÈS time_budget (27 s mesurées pour 20 s) : le délai des
// lectures (15 s) ferait raccrocher pendant que le plugin écrit encore.
const WRITE_TIMEOUT_MS = 90000;

const serviceError = (message, statusCode = 502) => Object.assign(new Error(message), { statusCode });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const readConnection = async () => {
  const row = await appConfigModel.get(CONNECTION_KEY);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.config_value);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

/** Ce que l'écran a le droit de voir : jamais une clé ni un mot de passe. */
const publicConnection = (cfg) => ({
  configured: !!(cfg?.url && cfg.consumer_key && cfg.consumer_secret),
  url: cfg?.url || '',
  host: cfg?.url ? new URL(cfg.url).host : null,
  consumer_key_set: !!cfg?.consumer_key,
  consumer_secret_set: !!cfg?.consumer_secret,
  htaccess_user: cfg?.htaccess_user || '',
  htaccess_password_set: !!cfg?.htaccess_password,
});

const cleanUrl = (value) => {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    return null;
  }
  // https seulement : les clés voyagent dans l'adresse, et le certificat est toujours vérifié.
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
};

/**
 * Applique une saisie sur la connexion enregistrée. Un champ secret vide veut
 * dire « ne pas y toucher », SAUF si l'adresse change : il faut alors tout
 * ressaisir, pour que les clés d'un site ne partent jamais vers un autre.
 * @returns {{ connection: object } | { errors: string[] }}
 */
const mergeConnection = (current, input) => {
  const errors = [];
  const url = cleanUrl(input?.url);
  if (!url) errors.push('Adresse du site invalide : https://… sans identifiant ni paramètre.');

  const sameSite = !!current?.url && url === current.url;
  const kept = (field) => String(input?.[field] ?? '').trim() || (sameSite ? current[field] : '') || '';
  const consumer_key = kept('consumer_key');
  const consumer_secret = kept('consumer_secret');
  const htaccess_user = String(input?.htaccess_user ?? '').trim();
  const htaccess_password = htaccess_user ? kept('htaccess_password') : '';

  if (url && current?.url && !sameSite && !(input?.consumer_key && input?.consumer_secret)) {
    errors.push('L\'adresse change : ressaisir la clé et le secret de ce site.');
  } else if (!consumer_key || !consumer_secret) {
    errors.push('La clé et le secret WooCommerce sont obligatoires.');
  }
  if (consumer_key && !consumer_key.startsWith('ck_')) errors.push('La clé WooCommerce commence par ck_.');
  if (consumer_secret && !consumer_secret.startsWith('cs_')) errors.push('Le secret WooCommerce commence par cs_.');
  if (htaccess_user && !htaccess_password) errors.push('Mot de passe du site manquant pour cet identifiant.');

  if (errors.length) return { errors };
  return { connection: { url, consumer_key, consumer_secret, htaccess_user, htaccess_password } };
};

const getConnection = async () => publicConnection(await readConnection());

/** Statuts « à expédier » saisis : sans « wc- », sans doublon, jamais un statut interdit. */
const cleanToShipStatuses = (input) => {
  if (!Array.isArray(input) || input.length === 0 || input.length > 20) {
    return { errors: ['Choisir entre 1 et 20 statuts « à expédier ».'] };
  }
  const errors = [];
  const statuses = [];
  for (const raw of input) {
    const slug = String(raw ?? '').trim().toLowerCase().replace(/^wc-/, '');
    if (!/^[a-z0-9_-]{1,40}$/.test(slug)) errors.push(`Statut invalide : « ${raw} ».`);
    else if (FORBIDDEN_STATUSES.includes(slug)) errors.push(`Le statut « ${slug} » ne peut pas être « à expédier ».`);
    else if (!statuses.includes(slug)) statuses.push(slug);
  }
  return errors.length ? { errors } : { statuses };
};

const getToShipStatuses = async () => {
  const row = await appConfigModel.get(TO_SHIP_KEY);
  if (!row) return DEFAULT_TO_SHIP;
  try {
    const cleaned = cleanToShipStatuses(JSON.parse(row.config_value));
    return cleaned.statuses || DEFAULT_TO_SHIP;
  } catch {
    return DEFAULT_TO_SHIP;
  }
};

/** @returns {{ errors: string[] } | { statuses: string[] }} */
const saveToShipStatuses = async (input) => {
  const cleaned = cleanToShipStatuses(input);
  if (cleaned.errors) return cleaned;
  await appConfigModel.upsert(TO_SHIP_KEY, JSON.stringify(cleaned.statuses));
  return cleaned;
};

/** @returns {{ errors: string[] } | { connection: object }} la vue publique, sans secret */
const saveConnection = async (input) => {
  const current = await readConnection();
  const merged = mergeConnection(current, input);
  if (merged.errors) return merged;
  await appConfigModel.upsert(CONNECTION_KEY, JSON.stringify(merged.connection));
  // Autre site visé : l'envoi du suivi s'arrête, il faudra le rallumer en connaissance de cause.
  let shipPushStopped = false;
  if (current?.url !== merged.connection.url && (await getShipPush()).enabled) {
    await appConfigModel.upsert(SHIP_PUSH_KEY, JSON.stringify(SHIP_PUSH_OFF));
    shipPushStopped = true;
  }
  return { connection: publicConnection(merged.connection), shipPushStopped };
};

/** @returns {Promise<{enabled: boolean, since: ?string, by: ?string}>} */
const getShipPush = async () => {
  const row = await appConfigModel.get(SHIP_PUSH_KEY);
  if (!row) return { ...SHIP_PUSH_OFF };
  try {
    const v = JSON.parse(row.config_value);
    if (!isObject(v) || v.enabled !== true || !v.since || Number.isNaN(Date.parse(v.since))) return { ...SHIP_PUSH_OFF };
    return { enabled: true, since: v.since, by: v.by || null };
  } catch {
    return { ...SHIP_PUSH_OFF };
  }
};

/** Allumer fixe le départ à maintenant ; rallumer après une coupure repart de maintenant. */
const saveShipPush = async (enabled, by) => {
  if (typeof enabled !== 'boolean') return { errors: ['enabled vaut true ou false.'] };
  const current = await getShipPush();
  if (enabled && current.enabled) return { shipPush: current };
  const next = enabled ? { enabled: true, since: new Date().toISOString(), by: by || null } : { ...SHIP_PUSH_OFF };
  await appConfigModel.upsert(SHIP_PUSH_KEY, JSON.stringify(next));
  return { shipPush: next };
};

/** Le site visé et ses clés : le seul endroit qui les lit pour appeler le plugin. */
const connection = async () => {
  const cfg = await readConnection();
  if (!publicConnection(cfg).configured) throw serviceError('Connexion au site non renseignée.', 503);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.htaccess_user && cfg.htaccess_password) {
    headers.Authorization = `Basic ${Buffer.from(`${cfg.htaccess_user}:${cfg.htaccess_password}`).toString('base64')}`;
  }
  return {
    baseUrl: cfg.url,
    options: {
      params: { consumer_key: cfg.consumer_key, consumer_secret: cfg.consumer_secret },
      headers,
      timeout: 15000,
    },
  };
};

const isNoRoute = (error) => error?.response?.status === 404 && error.response.data?.code === 'rest_no_route';

// Une erreur du site, dite lisiblement. Ne renvoie jamais l'URL appelée : elle porte les clés.
const siteError = (error) => {
  const status = error?.response?.status;
  const data = error?.response?.data;
  if (status === 401 || status === 403) {
    return serviceError('Clés WooCommerce refusées par le site (il faut un compte ayant le droit manage_woocommerce).');
  }
  if (status === 503 && isObject(data) && data.message) return serviceError(`Plugin : ${data.message}`);
  if (status) return serviceError(`Le site a répondu HTTP ${status}${isObject(data) && data.message ? ` : ${data.message}` : ''}.`);
  return serviceError(`Site injoignable (${error.code || error.message}).`);
};

const request = async (method, path, body) => {
  const { baseUrl, options } = await connection();
  const { data } = await axios({ method, url: `${baseUrl}/wp-json/${PLUGIN_NAMESPACE}${path}`, data: body, ...options });
  return data;
};

/**
 * Lecture du stock d'un produit ou d'une déclinaison sur le site (wc/v3), avec
 * la connexion du plugin. Contrôle de nuit journal ↔ site (stockCheckService).
 * @returns {Promise<?number>} stock_quantity, null si le site ne gère pas le stock
 */
const readProductStock = async (wpProductId) => {
  const { baseUrl, options } = await connection();
  const { data } = await axios.get(`${baseUrl}/wp-json/wc/v3/products/${Number(wpProductId)}`, options);
  // Un 200 n'est pas une preuve (page HTML du pare-feu) : on veut la fiche.
  if (!isObject(data) || Number(data.id) !== Number(wpProductId)) {
    throw serviceError(`Réponse inattendue du site pour le produit ${wpProductId}.`);
  }
  if (!data.manage_stock || data.stock_quantity == null) return null;
  return Number(data.stock_quantity);
};

/** @returns {{ installed: false } | { installed: true, status: object }} */
const getStatus = async () => {
  try {
    const data = await request('get', '/status');
    if (!isObject(data) || typeof data.version !== 'string' || typeof data.tables_ready !== 'boolean') {
      throw serviceError('Réponse inattendue du site pour l\'état du plugin.');
    }
    return { installed: true, status: data };
  } catch (error) {
    if (isNoRoute(error)) return { installed: false };
    if (error.statusCode) throw error;
    throw siteError(error);
  }
};

// WordPress encode un tableau PHP vide en liste JSON `[]` : on le ramène à un objet.
const asMap = (v) => (isObject(v) ? v : {});

const checkSettings = (settings) => {
  if (!isObject(settings) || !EDITABLE_SETTINGS.every(k => k in settings)) {
    throw serviceError('Réponse inattendue du site pour les réglages du plugin.');
  }
  return settings;
};

/**
 * @returns {{ installed: false } | { installed: true, settings, defaults,
 *   forbidden_statuses: string[], registered_statuses: Object<string,string> }}
 */
const getSettings = async () => {
  try {
    const data = await request('get', '/settings');
    if (!isObject(data) || !Array.isArray(data.forbidden_statuses)) {
      throw serviceError('Réponse inattendue du site pour les réglages du plugin.');
    }
    return {
      installed: true,
      settings: checkSettings(data.settings),
      defaults: checkSettings(data.defaults),
      forbidden_statuses: data.forbidden_statuses,
      registered_statuses: asMap(data.registered_statuses),
    };
  } catch (error) {
    if (isNoRoute(error)) return { installed: false };
    if (error.statusCode) throw error;
    throw siteError(error);
  }
};

/**
 * Mise à jour PARTIELLE : seules les clés envoyées changent. Le plugin refuse
 * tout le lot à la première valeur invalide.
 * @returns {{ installed: false }
 *   | { installed: true, refused: true, errors: string[] }
 *   | { installed: true, refused: false, settings, warnings: string[] }}
 */
const updateSettings = async (patch) => {
  try {
    const data = await request('post', '/settings', patch);
    if (!isObject(data) || !Array.isArray(data.warnings)) {
      throw serviceError('Réponse inattendue du site après l\'enregistrement : vérifier les réglages en rechargeant.');
    }
    return { installed: true, refused: false, settings: checkSettings(data.settings), warnings: data.warnings };
  } catch (error) {
    if (isNoRoute(error)) return { installed: false };
    const data = error?.response?.data;
    if (error?.response?.status === 400 && data?.code === 'INVALID_SETTINGS') {
      const errors = Array.isArray(data.data?.errors) && data.data.errors.length ? data.data.errors : [data.message];
      return { installed: true, refused: true, errors };
    }
    if (error.statusCode) throw error;
    throw siteError(error);
  }
};

/**
 * Envoi d'un lot à une route d'écriture (`order/ship`…). Une ligne de résultat
 * par ligne envoyée, dans l'ordre : sinon la réponse n'est pas celle du plugin
 * (page de pare-feu, version inattendue) et rien n'est tenu pour fait.
 *
 * @returns {Promise<object[]>} results[], rangés par `index`
 * @throws {Error & {statusCode, code?}} code 'PLUGIN_ABSENT' si la route n'existe pas
 */
const postBatch = async (path, key, lines) => {
  const { baseUrl, options } = await connection();
  let data;
  try {
    ({ data } = await axios({
      method: 'post', url: `${baseUrl}/wp-json/${PLUGIN_NAMESPACE}${path}`, data: { [key]: lines },
      ...options, timeout: WRITE_TIMEOUT_MS,
    }));
  } catch (error) {
    if (isNoRoute(error)) throw Object.assign(serviceError('Plugin non installé ou pas encore activé sur le site.'), { code: 'PLUGIN_ABSENT' });
    throw siteError(error);
  }
  const results = isObject(data) && Array.isArray(data.results) ? data.results : null;
  if (!results || results.length !== lines.length || results.some(r => !isObject(r) || !Number.isInteger(r.index))) {
    throw serviceError('Réponse inattendue du site pour un envoi au plugin.');
  }
  return [...results].sort((a, b) => a.index - b.index);
};

module.exports = {
  getStatus, getSettings, updateSettings, getConnection, saveConnection, mergeConnection,
  getShipPush, saveShipPush, postBatch, readProductStock,
  getToShipStatuses, saveToShipStatuses, cleanToShipStatuses,
  EDITABLE_SETTINGS, PLUGIN_NAMESPACE, DEFAULT_TO_SHIP, FORBIDDEN_STATUSES,
};
