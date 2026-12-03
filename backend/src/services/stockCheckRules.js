/**
 * Contrôle de nuit : le journal de stock et le stock du site disent-ils la même chose ?
 * (BMS coupé le 02/12/2026.) Fonctions pures, testées : tests/stockCheck.test.js.
 *
 * L'égalité attendue, produit par produit :
 *
 *     stock WooCommerce = physique du journal − réservé du journal
 *
 *   - au paiement, WooCommerce baisse et le réservé monte d'autant ;
 *   - au prélèvement, physique et réservé baissent ensemble ;
 *   - réception, PDA, inventaire, retour, prélèvement Castelnau : le site et le
 *     journal bougent ensemble (siteStock.moveOnSite écrit l'un puis l'autre).
 *
 * Un écart veut donc dire que le stock a bougé HORS de l'app : stock modifié à
 * la main dans l'admin WooCommerce, remboursement « Restocker » d'une commande
 * déjà partie, annulation d'une vieille commande hors liste, ou un bug chez nous.
 * On ne sait pas lequel des deux a raison : on signale, on ne corrige jamais.
 */

/**
 * @param {{productId, sku, name, wpProductId, wpParentId, wc, physical, reserved, lastMovementAt}[]} rows
 * @returns {object[]} les produits en écart, le plus gros écart d'abord
 */
const compare = (rows) => rows
  .filter(r => r.wc != null && r.physical != null)
  .map(r => {
    const wc = Number(r.wc);
    const physical = Number(r.physical);
    const reserved = Number(r.reserved) || 0;
    const available = physical - reserved;
    return { ...r, wc, physical, reserved, available, gap: wc - available };
  })
  .filter(r => r.gap !== 0)
  .sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap) || String(a.sku).localeCompare(String(b.sku)));

/**
 * Marque ce qui est nouveau depuis le dernier mail : un produit absent la
 * dernière fois, ou dont l'écart a changé. Un écart identique d'une nuit à
 * l'autre n'est signalé qu'une fois.
 * @param {object[]} gaps
 * @param {Object<string, number>} previous - { sku: écart } du dernier mail
 */
const markNew = (gaps, previous = {}) => gaps.map(g => ({
  ...g,
  isNew: !Object.prototype.hasOwnProperty.call(previous, g.sku) || Number(previous[g.sku]) !== g.gap,
}));

/** Les écarts signalés la dernière fois qui ont disparu (corrigés depuis). */
const resolved = (gaps, previous = {}) => {
  const now = new Set(gaps.map(g => g.sku));
  return Object.keys(previous).filter(sku => !now.has(sku)).sort();
};

/** Ce qu'on garde pour la nuit suivante. */
const snapshot = (gaps) => Object.fromEntries(gaps.map(g => [g.sku, g.gap]));

const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const signed = (n) => (n > 0 ? `+${n}` : String(n));

const TABLE = 'border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px';
const TH = 'text-align:left;padding:4px 8px;border-bottom:2px solid #ccc';
const TD = 'padding:4px 8px;border-bottom:1px solid #eee;vertical-align:top';
const TDR = `${TD};text-align:right`;

/**
 * @param {object[]} gaps - marqués par markNew
 * @param {string[]} fixed - SKU corrigés depuis le dernier mail
 * @param {string} appUrl
 */
const buildMail = (gaps, fixed, appUrl) => {
  const fresh = gaps.filter(g => g.isNew).length;
  const subject = `Stock : ${gaps.length} écart${gaps.length > 1 ? 's' : ''} entre le journal et le site`
    + (fresh ? ` (${fresh} nouveau${fresh > 1 ? 'x' : ''})` : '');
  const html = [
    '<p>Produits dont le stock du site ne correspond pas au journal de stock de l\'app '
    + '(disponible = physique − réservé). Le stock a bougé <b>en dehors de l\'app</b> : '
    + 'modification à la main dans WooCommerce, remboursement « Restocker » d\'une commande déjà partie, '
    + 'ou erreur chez nous. Rien n\'est corrigé automatiquement : recompter au PDA.</p>',
    '<p style="font-size:12px;color:#666">Écart positif : le site affiche plus que le journal '
    + '(le site risque de vendre des pièces absentes). Négatif : le site affiche moins.</p>',
    `<table style="${TABLE}"><tr><th style="${TH}">Produit</th><th style="${TH}">SKU</th>`
    + `<th style="${TH}">Site</th><th style="${TH}">Journal dispo</th><th style="${TH}">Écart</th>`
    + `<th style="${TH}">Physique / réservé</th><th style="${TH}">Dernier mouvement</th><th style="${TH}"></th></tr>`,
  ];
  const text = [];
  for (const g of gaps) {
    const page = g.wpParentId || g.wpProductId;
    const name = page ? `<a href="${appUrl}/products/${escapeHtml(page)}">${escapeHtml(g.name)}</a>` : escapeHtml(g.name);
    html.push(`<tr><td style="${TD}">${name}</td><td style="${TD}">${escapeHtml(g.sku)}</td>`
      + `<td style="${TDR}">${g.wc}</td><td style="${TDR}">${g.available}</td>`
      + `<td style="${TDR}"><b>${signed(g.gap)}</b></td>`
      + `<td style="${TDR}">${g.physical} / ${g.reserved}</td>`
      + `<td style="${TD}">${escapeHtml(g.lastMovementAt || '—')}</td>`
      + `<td style="${TD}">${g.isNew ? '<b>nouveau</b>' : 'déjà signalé'}</td></tr>`);
    text.push(`- ${g.sku} ${g.name} : site ${g.wc}, journal ${g.available} (${signed(g.gap)})${g.isNew ? ' — nouveau' : ''}`);
  }
  html.push('</table>');
  if (fixed.length) {
    html.push(`<p>Revenus à l'équilibre depuis le dernier mail : ${fixed.map(escapeHtml).join(', ')}.</p>`);
    text.push(`\nRevenus à l'équilibre : ${fixed.join(', ')}`);
  }
  return { subject, html: html.join('\n'), text: text.join('\n') };
};

module.exports = { compare, markNew, resolved, snapshot, buildMail };
