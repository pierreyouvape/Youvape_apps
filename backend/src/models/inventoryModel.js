/**
 * Inventaire — côté PC (/inventaire, droit `inventaire`). Lot 1, validé avec
 * Pierre le 06/10/2026.
 *
 * Un inventaire est partiel (catégories, sous-catégories, marques) ou global
 * (tout le périmètre de la valeur de stock du catalogue, STOCK_VALUE_SCOPE).
 * Sa liste de références est FIGÉE à la création, avec l'emplacement de
 * chacune : on sait à tout moment ce qu'il reste à compter, et « 100 % » veut
 * dire que tout ce périmètre a été vu.
 *
 * Un seul inventaire ouvert à la fois (index unique) : le PDA n'a pas à
 * demander lequel.
 *
 * Le comptage au PDA est dans inventoryPdaModel ; le relevé du stock
 * théorique et la décision de recomptage dans services/inventoryRefService.
 */

const pool = require('../config/database');
const { STOCK_VALUE_SCOPE } = require('./stockValuationModel');
const pdaProductModel = require('./pdaProductModel');
const inventoryPushService = require('../services/inventoryPushService');
const { gapOf } = require('../services/inventoryRules');

const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status });

// Catégorie, sous-catégorie et marque : celles de la déclinaison, sinon du parent.
const DIM = {
  category: `COALESCE(NULLIF(p.category, ''), par.category)`,
  subCategory: `COALESCE(NULLIF(p.sub_category, ''), par.sub_category)`,
  brand: `COALESCE(NULLIF(p.brand, ''), par.brand)`,
  subBrand: `COALESCE(NULLIF(p.sub_brand, ''), par.sub_brand)`,
};

const SCOPE_FROM = `
  FROM products p
  LEFT JOIN products par ON p.product_type = 'variation' AND par.wp_product_id = p.wp_parent_id
 WHERE ${STOCK_VALUE_SCOPE}`;

const uniq = (list) => [...new Set((Array.isArray(list) ? list : []).map(v => String(v)).filter(Boolean))];

/** Couples parent + enfant, dédoublonnés : [{ category, name }] ou [{ brand, name }]. */
const pairs = (list, parentKey) => {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .map(s => ({ [parentKey]: String(s?.[parentKey] || ''), name: String(s?.name || '') }))
    .filter(s => {
      const key = `${s[parentKey]}\u0001${s.name}`;
      if (!s[parentKey] || !s.name || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

/**
 * Une sous-catégorie se désigne par son COUPLE catégorie + nom : cinq noms
 * existent sous plusieurs catégories (« Eliquides Sel de Nicotine » sous DLUO
 * et sous E-liquides). Les sous-marques suivent la même règle.
 */
const cleanFilters = (filters = {}) => ({
  categories: uniq(filters.categories),
  subCategories: pairs(filters.subCategories, 'category'),
  brands: uniq(filters.brands),
  subBrands: pairs(filters.subBrands, 'brand'),
});

/**
 * Filtre SQL d'un inventaire partiel. Dans chaque famille (catégories,
 * marques), un parent coché seul est pris ENTIER ; si des enfants y sont
 * cochés, il se limite à ceux-ci. Les deux familles se croisent (telle marque
 * DANS telle sous-catégorie).
 */
const filterSql = (kind, filters, params) => {
  if (kind === 'global') return '';
  const add = (value) => { params.push(value); return `$${params.length}`; };
  const family = (parents, children, parentKey, parentDim, childDim) => {
    const narrowed = new Set(children.map(c => c[parentKey]));
    const whole = parents.filter(p => !narrowed.has(p));
    const ors = [];
    if (whole.length) ors.push(`${parentDim} = ANY(${add(whole)}::text[])`);
    if (children.length) {
      const pa = add(children.map(c => c[parentKey]));
      const na = add(children.map(c => c.name));
      ors.push(`(${parentDim}, ${childDim}) IN (SELECT * FROM unnest(${pa}::text[], ${na}::text[]))`);
    }
    return ors.length ? `(${ors.join(' OR ')})` : null;
  };
  const parts = [
    family(filters.categories, filters.subCategories, 'category', DIM.category, DIM.subCategory),
    family(filters.brands, filters.subBrands, 'brand', DIM.brand, DIM.subBrand),
  ].filter(Boolean);
  if (!parts.length) throw httpError(400, 'Choisissez au moins une catégorie, sous-catégorie, marque ou sous-marque.');
  return ` AND ${parts.join(' AND ')}`;
};

const checkKind = (kind) => {
  if (!['global', 'partial'].includes(kind)) throw httpError(400, 'Type d\'inventaire inconnu.');
};

/**
 * Catégories et marques du périmètre, avec leurs sous-catégories et
 * sous-marques. Envoyées en COMBINAISONS (catégorie, sous-catégorie, marque,
 * sous-marque → nombre de réfs, ~500 lignes) : l'écran ne propose ainsi que
 * les marques présentes dans les catégories cochées, et les recompte.
 */
const options = async () => {
  const { rows } = await pool.query(
    `SELECT ${DIM.category} AS c, ${DIM.subCategory} AS sc, ${DIM.brand} AS b, ${DIM.subBrand} AS sb,
            count(*)::int AS n
       ${SCOPE_FROM}
      GROUP BY 1, 2, 3, 4`
  );
  const byCat = new Map();
  for (const r of rows) {
    if (!r.c) continue;
    const c = byCat.get(r.c) || { name: r.c, count: 0, subs: new Map() };
    c.count += r.n;
    if (r.sc) c.subs.set(r.sc, (c.subs.get(r.sc) || 0) + r.n);
    byCat.set(r.c, c);
  }
  const sortFr = (a, b) => a.name.localeCompare(b.name, 'fr');
  return {
    categories: [...byCat.values()].sort(sortFr).map(c => ({
      name: c.name,
      count: c.count,
      subCategories: [...c.subs].map(([name, count]) => ({ name, count })).sort(sortFr),
    })),
    combos: rows.filter(r => r.b).map(r => ({ c: r.c, sc: r.sc, b: r.b, sb: r.sb, n: r.n })),
  };
};

// Décision Pierre (23/10/2026) : une référence ne vit que dans UN inventaire
// ouvert — sinon son écart partirait deux fois dans BMS. Celles déjà engagées
// ailleurs sont exclues à la création, et l'aperçu le dit.
const BUSY_SQL = `
  SELECT oi.product_id, ov.name FROM inventory_items oi
    JOIN inventories ov ON ov.id = oi.inventory_id AND ov.status = 'open'`;

/** « X références, Y emplacements » avant de créer (+ celles exclues car déjà engagées). */
const preview = async ({ kind, filters }) => {
  checkKind(kind);
  const params = [];
  const where = filterSql(kind, cleanFilters(filters), params);
  const { rows: [r] } = await pool.query(
    `WITH m AS (SELECT p.id, COALESCE(btrim(p.shelf_location), '') AS loc ${SCOPE_FROM}${where}),
          busy AS (${BUSY_SQL})
     SELECT count(*) FILTER (WHERE b.product_id IS NULL)::int AS refs,
            count(DISTINCT m.loc) FILTER (WHERE b.product_id IS NULL)::int AS locations,
            count(*) FILTER (WHERE b.product_id IS NULL AND m.loc = '')::int AS without_location,
            count(*) FILTER (WHERE b.product_id IS NOT NULL)::int AS excluded,
            COALESCE(array_agg(DISTINCT b.name) FILTER (WHERE b.name IS NOT NULL), '{}') AS excluded_in
       FROM m LEFT JOIN busy b ON b.product_id = m.id`,
    params
  );
  return {
    refs: r.refs, locations: r.locations, withoutLocation: r.without_location,
    excluded: r.excluded, excludedIn: r.excluded_in,
  };
};

const create = async ({ name, kind, filters }, userId) => {
  checkKind(kind);
  const title = String(name || '').trim().slice(0, 120);
  if (!title) throw httpError(400, 'Donnez un nom à l\'inventaire.');
  const clean = cleanFilters(filters);
  const params = [];
  const where = filterSql(kind, clean, params);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [inv] } = await client.query(
      `INSERT INTO inventories (name, kind, filters, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [title, kind, kind === 'global' ? {} : clean, userId]
    );
    const inventoryId = inv.id;

    const shifted = where.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`);
    const { rowCount } = await client.query(
      `INSERT INTO inventory_items (inventory_id, product_id, sku, name, expected_location)
       SELECT $1::int, p.id, p.sku, p.post_title, COALESCE(btrim(p.shelf_location), '')
         ${SCOPE_FROM}${shifted}
          AND NOT EXISTS (SELECT 1 FROM (${BUSY_SQL}) busy WHERE busy.product_id = p.id)`,
      [inventoryId, ...params]
    );
    if (rowCount === 0) throw httpError(400, 'Aucune référence à compter : elles sont toutes déjà dans un inventaire en cours, ou aucune ne correspond.');

    await client.query(
      `INSERT INTO inventory_locations (inventory_id, location)
       SELECT DISTINCT $1::int, expected_location FROM inventory_items WHERE inventory_id = $1::int`,
      [inventoryId]
    );
    await client.query(
      `INSERT INTO inventory_events (inventory_id, user_id, action, qty) VALUES ($1, $2, 'create', $3)`,
      [inventoryId, userId, rowCount]
    );
    await client.query('COMMIT');
    return { id: inventoryId };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

/**
 * Inventaire d'une liste de produits donnée, sans auteur (contrôle de stock de
 * nuit : `filters.source = 'stock_check'`). Même règle qu'à la main : un produit
 * déjà engagé dans un inventaire ouvert n'y entre pas.
 * @returns {Promise<{ id: ?number, added: number, busy: Array<{ productId: number, inventory: string }> }>}
 */
const createForProducts = async ({ name, productIds, filters = {} }) => {
  const ids = [...new Set((productIds || []).map(Number).filter(Number.isInteger))];
  const { rows: busy } = ids.length
    ? await pool.query(`SELECT b.product_id, b.name FROM (${BUSY_SQL}) b WHERE b.product_id = ANY($1::int[])`, [ids])
    : { rows: [] };
  const busyIds = new Set(busy.map(b => b.product_id));
  const free = ids.filter(id => !busyIds.has(id));
  const out = { id: null, added: 0, busy: busy.map(b => ({ productId: b.product_id, inventory: b.name })) };
  if (!free.length) return out;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [inv] } = await client.query(
      `INSERT INTO inventories (name, kind, filters, created_by) VALUES ($1, 'partial', $2, NULL) RETURNING id`,
      [String(name).slice(0, 120), filters]
    );
    const { rowCount } = await client.query(
      `INSERT INTO inventory_items (inventory_id, product_id, sku, name, expected_location)
       SELECT $1::int, p.id, p.sku, p.post_title, COALESCE(btrim(p.shelf_location), '')
         FROM products p
        WHERE p.id = ANY($2::int[])
          AND NOT EXISTS (SELECT 1 FROM (${BUSY_SQL}) busy WHERE busy.product_id = p.id)`,
      [inv.id, free]
    );
    if (rowCount === 0) { await client.query('ROLLBACK'); return out; }
    await client.query(
      `INSERT INTO inventory_locations (inventory_id, location)
       SELECT DISTINCT $1::int, expected_location FROM inventory_items WHERE inventory_id = $1::int`,
      [inv.id]
    );
    await client.query(
      `INSERT INTO inventory_events (inventory_id, user_id, action, qty) VALUES ($1, NULL, 'create', $2)`,
      [inv.id, rowCount]
    );
    await client.query('COMMIT');
    return { ...out, id: inv.id, added: rowCount };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const list = async () => {
  const { rows } = await pool.query(
    `SELECT v.id, v.name, v.kind, v.filters, v.status, v.created_at, v.cancelled_at, u.name AS created_by_name,
            (SELECT count(*)::int FROM inventory_items i WHERE i.inventory_id = v.id) AS total,
            (SELECT count(*)::int FROM inventory_items i WHERE i.inventory_id = v.id
                AND i.status IN ('counted', 'recounted')) AS done,
            (SELECT count(*)::int FROM inventory_spot_passes sp WHERE sp.inventory_id = v.id
                AND sp.status = 'validated') AS passes
       FROM inventories v
       LEFT JOIN users u ON u.id = v.created_by
      ORDER BY (v.status = 'open') DESC, v.created_at DESC`
  );
  return rows.map(r => ({
    id: r.id, name: r.name, kind: r.kind, filters: r.filters, status: r.status,
    createdAt: r.created_at, cancelledAt: r.cancelled_at, createdBy: r.created_by_name,
    total: r.total, done: r.done, passes: r.passes,
  }));
};

/** Tableau de bord : avancement global, par emplacement, par compteur, recomptages. */
const get = async (id) => {
  const { rows: [v] } = await pool.query(
    `SELECT v.*, u.name AS created_by_name FROM inventories v LEFT JOIN users u ON u.id = v.created_by WHERE v.id = $1`,
    [id]
  );
  if (!v) throw httpError(404, 'Inventaire introuvable.');

  const { rows: [s] } = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status = 'counted')::int AS counted,
            count(*) FILTER (WHERE status = 'recounted')::int AS recounted,
            count(*) FILTER (WHERE status = 'recount')::int AS recount,
            count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE ref_needed)::int AS ref_waiting,
            count(*) FILTER (WHERE ref_error IS NOT NULL)::int AS ref_errors,
            count(*) FILTER (WHERE added_by_scan)::int AS added_by_scan
       FROM inventory_items WHERE inventory_id = $1`,
    [id]
  );

  const { rows: locations } = await pool.query(
    `SELECT l.id, l.location, l.status, l.assigned_at, l.closed_at, l.validated_at,
            ua.name AS assigned_name, uc.name AS closed_name,
            (SELECT count(*)::int FROM inventory_items i
              WHERE i.inventory_id = l.inventory_id AND i.expected_location = l.location AND NOT i.added_by_scan) AS expected,
            (SELECT count(*)::int FROM inventory_items i
               JOIN inventory_counts c ON c.location_id = l.id AND c.product_id = i.product_id
              WHERE i.inventory_id = l.inventory_id AND i.expected_location = l.location AND NOT i.added_by_scan) AS counted,
            (SELECT count(*)::int FROM inventory_counts c
               JOIN inventory_items i ON i.inventory_id = c.inventory_id AND i.product_id = c.product_id
              WHERE c.location_id = l.id AND (i.expected_location <> l.location OR i.added_by_scan)) AS found_here
       FROM inventory_locations l
       LEFT JOIN users ua ON ua.id = l.assigned_to
       LEFT JOIN users uc ON uc.id = l.closed_by
      WHERE l.inventory_id = $1`,
    [id]
  );

  const { rows: counters } = await pool.query(
    `SELECT u.id, u.name,
            count(DISTINCT c.location_id) FILTER (WHERE l.status = 'validated')::int AS locations_validated,
            count(DISTINCT c.location_id) FILTER (WHERE l.status IN ('counting', 'closed'))::int AS locations_open,
            count(*)::int AS refs,
            COALESCE(sum(c.qty), 0)::int AS pieces
       FROM inventory_counts c
       JOIN inventory_locations l ON l.id = c.location_id
       JOIN users u ON u.id = c.counted_by
      WHERE c.inventory_id = $1
      GROUP BY u.id, u.name
      ORDER BY refs DESC`,
    [id]
  );

  const { rows: recounts } = await pool.query(
    `SELECT i.id, i.product_id, i.sku, i.name, i.expected_location, i.status,
            ul.name AS locked_name, ur.name AS recount_name, i.recount_at
       FROM inventory_items i
       LEFT JOIN users ul ON ul.id = i.recount_locked_by
       LEFT JOIN users ur ON ur.id = i.recount_by
      WHERE i.inventory_id = $1 AND i.status IN ('recount', 'recounted')
      ORDER BY (i.status = 'recount') DESC, i.name`,
    [id]
  );

  return {
    id: v.id, name: v.name, kind: v.kind, filters: v.filters, status: v.status,
    createdAt: v.created_at, createdBy: v.created_by_name, closedAt: v.closed_at,
    closing: v.status === 'open' ? await closeCheck(id) : null,
    stats: {
      total: s.total, counted: s.counted, recounted: s.recounted, recount: s.recount, pending: s.pending,
      refWaiting: s.ref_waiting, refErrors: s.ref_errors, addedByScan: s.added_by_scan,
    },
    locations: locations.map(l => ({
      id: l.id, location: l.location, status: l.status,
      assignedTo: l.assigned_name, closedBy: l.closed_name,
      assignedAt: l.assigned_at, closedAt: l.closed_at, validatedAt: l.validated_at,
      expected: l.expected, counted: l.counted, foundHere: l.found_here,
    })),
    counters: counters.map(c => ({
      id: c.id, name: c.name, locationsValidated: c.locations_validated, locationsOpen: c.locations_open,
      refs: c.refs, pieces: c.pieces,
    })),
    recounts: recounts.map(r => ({
      id: r.id, productId: r.product_id, sku: r.sku, name: r.name, expectedLocation: r.expected_location,
      status: r.status, lockedBy: r.locked_name, recountBy: r.recount_name, recountAt: r.recount_at,
    })),
  };
};

const log = (inventoryId, userId, action, extra = {}) => pool.query(
  `INSERT INTO inventory_events (inventory_id, location_id, product_id, user_id, action, qty, code)
   VALUES ($1, $2, $3, $4, $5, $6, $7)`,
  [inventoryId, extra.locationId || null, extra.productId || null, userId, action, extra.qty ?? null, extra.code || null]
);

/** « Libérer » un emplacement pris : il redevient libre, ses comptages restent. */
const releaseLocation = async (inventoryId, locationId, userId) => {
  const { rows: [l] } = await pool.query(
    `UPDATE inventory_locations SET status = 'free', assigned_to = NULL, assigned_at = NULL
      WHERE id = $1 AND inventory_id = $2 AND status = 'counting' RETURNING id`,
    [locationId, inventoryId]
  );
  if (!l) throw httpError(400, 'Seul un emplacement en cours de comptage peut être libéré.');
  await log(inventoryId, userId, 'release', { locationId });
};

/** Libère un recomptage pris par quelqu'un (PDA perdu, personne partie). */
const releaseRecount = async (inventoryId, itemId, userId) => {
  const { rows: [i] } = await pool.query(
    `UPDATE inventory_items SET recount_locked_by = NULL
      WHERE id = $1 AND inventory_id = $2 AND status = 'recount' AND recount_locked_by IS NOT NULL
      RETURNING product_id`,
    [itemId, inventoryId]
  );
  if (!i) throw httpError(400, 'Ce recomptage n\'est pris par personne.');
  await log(inventoryId, userId, 'recount_release', { productId: i.product_id });
};

const cancel = async (inventoryId, userId) => {
  const { rows: [v] } = await pool.query(
    `UPDATE inventories SET status = 'cancelled', cancelled_by = $2, cancelled_at = NOW()
      WHERE id = $1 AND status = 'open' RETURNING id`,
    [inventoryId, userId]
  );
  if (!v) throw httpError(400, 'Seul un inventaire en cours peut être annulé.');
  await log(inventoryId, userId, 'cancel');
};

// ── Lot 2 : écarts, envoi à BMS, emplacements, clôture ──────────────────────

/**
 * Les références dont le comptage est DÉFINITIF : comptées dans des
 * emplacements validés (ou recomptées), stock théorique relevé.
 */
const gaps = async (inventoryId) => {
  const { rows } = await pool.query(
    `SELECT i.id, i.product_id, i.sku, i.name, i.expected_location, i.status, i.recount_qty,
            i.ref_physical, i.ref_picked, i.ref_error, i.first_counted, i.first_theoretical,
            i.decision, i.decided_at, ud.name AS decided_name, i.push_status, i.push_qty, i.push_at,
            i.push_error, i.bms_movement_id, i.location_fixed_to,
            COALESCE(p.computed_cost, p.wc_cog_cost, 0)::float AS cost,
            COALESCE(NULLIF(p.brand, ''), pp.brand) AS brand,
            p.shelf_location AS current_location,
            ${inventoryPushService.COUNTED_SQL} AS counted,
            ARRAY(SELECT DISTINCT l.location FROM inventory_counts c JOIN inventory_locations l ON l.id = c.location_id
                   WHERE c.inventory_id = i.inventory_id AND c.product_id = i.product_id AND c.qty > 0) AS found_in
       FROM inventory_items i
       JOIN products p ON p.id = i.product_id
       LEFT JOIN products pp ON p.product_type = 'variation' AND pp.wp_product_id = p.wp_parent_id
       LEFT JOIN users ud ON ud.id = i.decided_by
      WHERE i.inventory_id = $1 AND i.status IN ('counted', 'recounted') AND NOT i.ref_needed
        AND (i.ref_at IS NOT NULL OR i.ref_error IS NOT NULL)
      ORDER BY i.expected_location, i.name`,
    [inventoryId]
  );
  return rows.map(r => {
    const unknown = !!r.ref_error;
    const { counted, theoretical, gap } = gapOf(r);
    // Trouvé ailleurs que là où le produit est rangé (dans BMS, d'après nous).
    const elsewhere = r.found_in.filter(l => l && l !== (r.current_location || '').trim());
    let state = 'conform';
    if (unknown) state = 'unknown';
    else if (r.push_status) state = r.push_status;
    else if (r.decision === 'ignore') state = 'ignored';
    else if (gap !== 0) state = 'todo';
    return {
      id: r.id, productId: r.product_id, sku: r.sku, name: r.name, brand: r.brand,
      expectedLocation: r.expected_location, currentLocation: r.current_location || '',
      foundIn: r.found_in, elsewhere, locationFixedTo: r.location_fixed_to,
      recounted: r.status === 'recounted', firstCounted: r.first_counted, firstTheoretical: r.first_theoretical,
      counted, theoretical: unknown ? null : theoretical, gap: unknown ? null : gap,
      value: unknown ? null : Math.round(gap * r.cost * 100) / 100,
      state, refError: r.ref_error,
      decidedBy: r.decided_name, decidedAt: r.decided_at,
      pushQty: r.push_qty, pushAt: r.push_at, pushError: r.push_error, bmsMovementId: r.bms_movement_id,
    };
  });
};

const assertOpen = async (inventoryId) => {
  const { rows: [v] } = await pool.query('SELECT status FROM inventories WHERE id = $1', [inventoryId]);
  if (!v) throw httpError(404, 'Inventaire introuvable.');
  if (v.status !== 'open') throw httpError(400, 'Cet inventaire n\'est plus en cours.');
};

/** Les lignes choisies qui sont bien « à traiter » (écart non nul, rien de décidé). */
const todoIds = async (inventoryId, itemIds, states = ['todo']) => {
  const wanted = new Set((Array.isArray(itemIds) ? itemIds : []).map(Number));
  return (await gaps(inventoryId)).filter(g => wanted.has(g.id) && states.includes(g.state)).map(g => g.id);
};

/** « Envoyer à BMS » : les écarts partent dans la file. */
const sendGaps = async (inventoryId, itemIds, userId) => {
  await assertOpen(inventoryId);
  const ids = await todoIds(inventoryId, itemIds);
  if (!ids.length) throw httpError(400, 'Aucun écart à envoyer dans cette sélection.');
  await pool.query(
    `UPDATE inventory_items SET decision = 'send', decided_by = $2, decided_at = NOW(),
            push_status = 'queued', push_error = NULL
      WHERE id = ANY($1::int[]) AND push_status IS NULL`,
    [ids, userId]
  );
  await log(inventoryId, userId, 'send', { qty: ids.length });
  inventoryPushService.kick();
  return { queued: ids.length };
};

/** Relance des envois en erreur (après vérification dans BMS si la réponse était incertaine). */
const retryGaps = async (inventoryId, itemIds, userId) => {
  await assertOpen(inventoryId);
  const ids = await todoIds(inventoryId, itemIds, ['error']);
  if (!ids.length) throw httpError(400, 'Aucun envoi en erreur dans cette sélection.');
  await pool.query(
    `UPDATE inventory_items SET push_status = 'queued', push_error = NULL, decided_by = $2, decided_at = NOW()
      WHERE id = ANY($1::int[]) AND push_status = 'error'`,
    [ids, userId]
  );
  await log(inventoryId, userId, 'retry', { qty: ids.length });
  inventoryPushService.kick();
  return { queued: ids.length };
};

/** « Écarter » : l'écart est vu et volontairement laissé de côté (rien ne part). */
const ignoreGaps = async (inventoryId, itemIds, userId) => {
  await assertOpen(inventoryId);
  const ids = await todoIds(inventoryId, itemIds, ['todo', 'error']);
  if (!ids.length) throw httpError(400, 'Aucun écart à écarter dans cette sélection.');
  await pool.query(
    `UPDATE inventory_items SET decision = 'ignore', decided_by = $2, decided_at = NOW(),
            push_status = NULL, push_error = NULL
      WHERE id = ANY($1::int[]) AND push_status IS DISTINCT FROM 'sent' AND push_status IS DISTINCT FROM 'sending'`,
    [ids, userId]
  );
  await log(inventoryId, userId, 'ignore', { qty: ids.length });
  return { ignored: ids.length };
};

/** Revenir sur un « Écarter ». */
const unignoreGaps = async (inventoryId, itemIds, userId) => {
  await assertOpen(inventoryId);
  const ids = await todoIds(inventoryId, itemIds, ['ignored']);
  await pool.query(
    `UPDATE inventory_items SET decision = NULL, decided_by = NULL, decided_at = NULL
      WHERE id = ANY($1::int[]) AND decision = 'ignore'`,
    [ids]
  );
  await log(inventoryId, userId, 'unignore', { qty: ids.length });
  return { restored: ids.length };
};

/**
 * « Faire recompter » depuis le bureau : la référence repart au PDA, même si
 * elle a déjà été recomptée ; le nouveau chiffre fera foi.
 */
const requestRecount = async (inventoryId, itemId, userId) => {
  await assertOpen(inventoryId);
  const g = (await gaps(inventoryId)).find(x => x.id === Number(itemId));
  if (!g) throw httpError(404, 'Référence introuvable ou pas encore définitive.');
  if (['sent', 'sending', 'queued'].includes(g.state)) throw httpError(400, 'Écart déjà enregistré : plus de recomptage possible.');
  await pool.query(
    `UPDATE inventory_items
        SET status = 'recount', first_counted = COALESCE(first_counted, $2), first_theoretical = COALESCE(first_theoretical, $3),
            recount_qty = NULL, recount_by = NULL, recount_at = NULL, recount_locked_by = NULL,
            decision = NULL, decided_by = NULL, decided_at = NULL, push_status = NULL, push_error = NULL
      WHERE id = $1`,
    [g.id, g.counted, g.theoretical]
  );
  await log(inventoryId, userId, 'recount_request', { productId: g.productId });
};

/** « Ranger en X » : l'emplacement du produit change dans BMS (relu avant d'y croire). */
const fixLocation = async (inventoryId, itemId, location, user) => {
  await assertOpen(inventoryId);
  const { rows: [i] } = await pool.query(
    'SELECT product_id FROM inventory_items WHERE id = $1 AND inventory_id = $2', [itemId, inventoryId]
  );
  if (!i) throw httpError(404, 'Référence introuvable.');
  const product = await pdaProductModel.setLocation(i.product_id, location, user);
  await pool.query(
    'UPDATE inventory_items SET location_fixed_to = $2, location_fixed_at = NOW() WHERE id = $1',
    [itemId, product.location]
  );
  await log(inventoryId, user.id, 'location', { productId: i.product_id, code: product.location });
  return { location: product.location };
};

/** Ce qui empêche encore de clôturer (vide = on peut). */
const closeCheck = async (inventoryId) => {
  const { rows: [s] } = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM inventory_locations WHERE inventory_id = $1 AND status <> 'validated') AS locations,
       count(*) FILTER (WHERE status = 'pending')::int AS pending,
       count(*) FILTER (WHERE status = 'recount')::int AS recount,
       count(*) FILTER (WHERE ref_needed)::int AS ref_waiting,
       count(*) FILTER (WHERE push_status IN ('queued', 'sending'))::int AS sending,
       count(*) FILTER (WHERE push_status = 'error')::int AS errors
     FROM inventory_items WHERE inventory_id = $1`,
    [inventoryId]
  );
  const todo = (await gaps(inventoryId)).filter(g => g.state === 'todo').length;
  const reasons = [];
  if (s.locations) reasons.push(`${s.locations} emplacement(s) pas encore validé(s)`);
  if (s.pending) reasons.push(`${s.pending} référence(s) pas encore comptée(s)`);
  if (s.recount) reasons.push(`${s.recount} recomptage(s) à faire`);
  if (s.ref_waiting) reasons.push(`${s.ref_waiting} relevé(s) de stock en attente`);
  if (todo) reasons.push(`${todo} écart(s) à envoyer ou écarter`);
  if (s.sending) reasons.push(`${s.sending} envoi(s) en cours`);
  if (s.errors) reasons.push(`${s.errors} envoi(s) en erreur`);
  return { closable: reasons.length === 0, reasons };
};

const close = async (inventoryId, userId) => {
  await assertOpen(inventoryId);
  const check = await closeCheck(inventoryId);
  if (!check.closable) throw httpError(400, `Impossible de clôturer : ${check.reasons.join(', ')}.`);
  await pool.query(
    `UPDATE inventories SET status = 'closed', closed_at = NOW(), closed_by = $2 WHERE id = $1 AND status = 'open'`,
    [inventoryId, userId]
  );
  await log(inventoryId, userId, 'close_inventory');
  await realignClosed(inventoryId);
};

/**
 * BMS coupé : à la clôture, le journal de chaque référence comptée se cale sur le
 * site — y compris celles SANS écart (rien n'est parti, mais le compté a donné
 * raison au site). Les écarts écartés n'y touchent pas. Ne lève jamais.
 */
const realignClosed = async (inventoryId) => {
  try {
    if (!(await require('../services/bmsCut').isCut())) return;
    const { rows } = await pool.query(
      `SELECT i.id, i.product_id, i.sku, v.name AS inventory_name, u.name AS user_name
         FROM inventory_items i JOIN inventories v ON v.id = i.inventory_id
         LEFT JOIN users u ON u.id = v.closed_by
        WHERE i.inventory_id = $1 AND i.status IN ('counted', 'recounted')
          AND i.decision IS DISTINCT FROM 'ignore' AND i.product_id IS NOT NULL`,
      [inventoryId]
    );
    for (const r of rows) await inventoryPushService.realign(r, null, `Inventaire · ${r.inventory_name}`);
  } catch (error) {
    console.error(`[Inventaire] Journal non calé à la clôture de ${inventoryId} :`, error.message);
  }
};

module.exports = {
  options, preview, create, createForProducts, list, get, releaseLocation, releaseRecount, cancel, log,
  gaps, sendGaps, retryGaps, ignoreGaps, unignoreGaps, requestRecount, fixLocation, close,
};
