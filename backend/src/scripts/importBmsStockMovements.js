/**
 * Reprise de l'historique des mouvements de stock BMS dans `stock_movements`.
 * Une seule fois, avant que le cron du journal ne prenne le relais.
 *
 *   node src/scripts/importBmsStockMovements.js --file /tmp/bms_movements.ndjson          (simulation)
 *   node src/scripts/importBmsStockMovements.js --file /tmp/bms_movements.ndjson --apply
 *
 * Le fichier : une ligne JSON par mouvement, tel que `GET /v2/stock-movements`
 * le renvoie (téléchargé par `filters[id][from]`, 200 par page).
 *
 * Écarte les parasites (stockJournalRules.parasiteReason) et corrige le
 * physique des mouvements suivants du trou qu'ils laissent. Contrôles affichés :
 *   - chaîne du physique : physique précédent + qté = physique, par produit ;
 *   - écart restant après les parasites (doit être nul : la régularisation du
 *     19/11 a été remise en stock le 20/11) ;
 *   - SKU sans produit chez nous.
 * Sans --apply, rien n'est écrit.
 */

const fs = require('fs');
const pool = require('../config/database');
const rules = require('../services/stockJournalRules');
const { insertMovements } = require('../services/stockJournalService');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
};

const main = async () => {
  const file = arg('--file');
  const apply = process.argv.includes('--apply');
  if (!file) throw new Error('--file <ndjson> obligatoire');

  const byId = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    byId.set(Number(m.id), m);
  }
  const all = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
  console.log(`Fichier : ${all.length} mouvements, id ${all[0]?.id} → ${all.at(-1)?.id}`);

  const offsets = new Map();
  const { kept, skipped } = rules.prepareBatch(all, offsets);
  console.log(`Gardés : ${kept.length} — écartés : installation BMS ${skipped.installation_bms}, régularisation 19/11 ${skipped.regularisation_19_11}`);

  const leftover = [...offsets.entries()].filter(([, v]) => v !== 0);
  console.log(`Produits dont les parasites ne s'annulent pas : ${leftover.length}`);
  leftover.slice(0, 20).forEach(([pid, v]) => console.log(`   produit BMS ${pid} : écart ${v}`));

  // Chaîne du physique, par produit.
  const lastByProduct = new Map();
  let breaks = 0;
  for (const r of kept) {
    const prev = lastByProduct.get(r.bmsProductId);
    if (prev != null && r.physicalAfter != null && prev + r.qty !== r.physicalAfter) {
      breaks++;
      if (breaks <= 10) console.log(`   rupture ${r.sku} ${r.at} : ${prev} ${r.qty > 0 ? '+' : ''}${r.qty} → ${r.physicalAfter} (${r.comment})`);
    }
    if (r.physicalAfter != null) lastByProduct.set(r.bmsProductId, r.physicalAfter);
  }
  console.log(`Ruptures de chaîne : ${breaks} sur ${kept.length}`);

  const kinds = {};
  for (const r of kept) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
  console.log('Par sorte :', JSON.stringify(kinds));

  const skus = [...new Set(kept.map(r => r.sku).filter(Boolean))];
  const { rows: known } = await pool.query('SELECT DISTINCT sku FROM products WHERE sku = ANY($1::text[])', [skus]);
  const knownSet = new Set(known.map(r => r.sku));
  const unknown = skus.filter(s => !knownSet.has(s));
  const unknownMoves = kept.filter(r => !knownSet.has(r.sku)).length;
  console.log(`SKU : ${skus.length}, inconnus chez nous : ${unknown.length} (${unknownMoves} mouvements) ex. ${unknown.slice(0, 10).join(', ')}`);

  try {
    const { rows: [{ n }] } = await pool.query('SELECT COUNT(*)::int AS n FROM stock_movements');
    console.log(`Déjà en base : ${n}`);
  } catch (e) {
    console.log(`Table stock_movements absente (migration add_stock_journal.sql pas encore passée) : ${e.message}`);
  }

  if (!apply) {
    console.log('\nSimulation : rien n\'est écrit. Relancer avec --apply.');
    return;
  }
  const client = await pool.connect();
  let inserted = 0;
  try {
    await client.query('BEGIN');
    for (let i = 0; i < kept.length; i += 2000) {
      inserted += (await insertMovements(client, kept.slice(i, i + 2000))).length;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  console.log(`\nÉcrit : ${inserted} mouvements (doublons ignorés : ${kept.length - inserted}).`);
};

main()
  .then(() => pool.end())
  .catch(async (e) => { console.error('ERREUR', e.message); await pool.end().catch(() => {}); process.exit(1); });
