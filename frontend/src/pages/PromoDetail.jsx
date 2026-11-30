import { useState, useEffect, useCallback, useMemo, Fragment } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import axios from 'axios';
import AppShell from '../components/AppShell';
import { Promos as PromosIcon } from '../components/AppIcons';
import { STATUSES, statusInfo, toYmd } from './PromosApp';
import PromoAnalysis from '../components/promos/PromoAnalysis';
import PromoProductPicker from '../components/promos/PromoProductPicker';
import CopyButton from '../components/CopyButton';

const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:3000/api/auth').replace('/auth', '');

const C = {
  promo: '#DB2777', promoF: '#9D174D',
  vert: '#4AB866', rouge: '#DE2020', orange: '#E28F00', bleu: '#0071EB',
  grisTL: '#F2F6F8', grisCL: '#E2E2E2', grisM: '#8A99A4', grisTF: '#2a2e38', blanc: '#FFFFFF',
};

const eur = (v, d = 2) => (v === null || v === undefined || v === '' ? '—'
  : new Intl.NumberFormat('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }).format(v) + ' €');
const pct = (v, d = 1) => (v === null || v === undefined ? '—'
  : new Intl.NumberFormat('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }).format(v) + ' %');
const int = (v) => new Intl.NumberFormat('fr-FR').format(parseInt(v, 10) || 0);

/** Couleur d'une marge : rouge sous 0, orange sous 15 %, vert au-delà. */
/**
 * Libellé retenu pour la marque et la catégorie : le niveau le PLUS PRÉCIS
 * disponible. La sous-marque suffit à identifier le produit (« Ultimate » dit
 * tout, « Arômes et Liquides › Ultimate » n'ajoute rien) ; on retombe sur le
 * niveau parent uniquement quand le sous-niveau est absent.
 */
const effBrand = (it) => it?.sub_brand || it?.brand || null;
const effCategory = (it) => it?.sub_category || it?.category || null;
/** Texte normalisé pour la recherche : minuscules, sans accents. */
const norm = (v) => (v || '').toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Vrai si tous les mots de la recherche figurent dans le nom, le SKU, la marque ou l'id du produit. */
const matchesSearch = (it, words) => {
  if (words.length === 0) return true;
  const hay = norm([it.display_name, it.parent_title, it.sku, it.brand, it.sub_brand,
    it.wp_product_id, it.wp_parent_id].filter(Boolean).join(' '));
  return words.every((w) => hay.includes(w));
};
/** Clé de règle WDR : taux entier ('10', '20'…) ou 'none' sans remise en place. */
const wdrKey = (it) => (it?.wdr_percent ? String(it.wdr_percent) : 'none');

/**
 * Groupe d'appartenance d'une ligne, par ordre de priorité :
 *  1. le produit parent, pour les déclinaisons d'un même produit ;
 *  2. à défaut la marque effective — sans quoi une gamme d'e-liquides, faite de
 *     produits simples sans parent commun, s'étale en autant de lignes isolées ;
 *  3. sinon le produit lui-même (groupe d'un seul élément, rendu à plat).
 */
/**
 * Fiche produit de l'app. Pour une déclinaison on ouvre la fiche du PARENT :
 * c'est elle qui porte les statistiques (les lignes de commande d'une variation
 * sont rattachées à `variation_id`, la fiche d'une variation afficherait 0).
 */
const productHref = (it) => `/products/${it.wp_parent_id || it.wp_product_id}`;

const groupOf = (it, parentCounts) => {
  // Le parent ne fait groupe que s'il apporte au moins deux lignes : une
  // déclinaison retenue seule (un seul dosage d'un e-liquide, par exemple)
  // rejoint sa marque plutôt que de rester isolée entre deux groupes.
  if (it.wp_parent_id && parentCounts.get(String(it.wp_parent_id)) > 1) {
    return { key: `p:${it.wp_parent_id}`, name: it.parent_title || it.display_name, kind: 'variations' };
  }
  const brand = effBrand(it);
  if (brand) return { key: `b:${brand}`, name: brand, kind: 'brand' };
  return { key: `s:${it.wp_product_id}`, name: it.display_name, kind: 'single' };
};

/** Résumé d'une fourchette de valeurs : une seule valeur si toutes identiques. */
const rangeText = (r, fmt) => {
  if (!r) return '—';
  return r.uniform ? fmt(r.min) : `${fmt(r.min)} – ${fmt(r.max)}`;
};

const marginColor = (p) => (p === null || p === undefined ? C.grisM : p < 0 ? C.rouge : p < 15 ? C.orange : C.vert);

/**
 * Retour visuel de l'enregistrement automatique. L'app n'a volontairement pas de
 * bouton « Enregistrer » : sans ce témoin, le badge de statut « Brouillon » se lit
 * à tort comme « non enregistré ».
 */
function SaveIndicator({ state, at }) {
  if (state === 'idle') {
    return (
      <span style={{ fontSize: 11, color: C.grisM, whiteSpace: 'nowrap' }}>
        Enregistrement automatique
      </span>
    );
  }
  const saving = state === 'saving';
  const hhmm = at ? `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}` : '';
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap',
      fontSize: 11, fontWeight: 700, color: saving ? C.grisM : C.vert,
      background: saving ? C.grisTL : '#ECFDF3', border: `1px solid ${saving ? C.grisCL : '#B7E4C7'}`,
      borderRadius: 20, padding: '4px 11px',
    }}>
      {saving ? 'Enregistrement…' : `✓ Enregistré${hhmm ? ` à ${hhmm}` : ''}`}
    </span>
  );
}

function StatCard({ label, value, sub, accent }) {
  return (
    <div style={{ flex: 1, minWidth: 150, background: C.blanc, borderRadius: 14, border: `1px solid ${C.grisCL}`, padding: '14px 16px' }}>
      <div style={{ fontSize: 11, color: C.grisM, fontWeight: 700, marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.3 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 800, color: accent || C.grisTF, lineHeight: 1.1 }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: C.grisM, marginTop: 4 }}>{sub}</div>}
    </div>
  );
}

const PromoDetail = () => {
  const { id } = useParams();
  const navigate = useNavigate();

  const [operation, setOperation] = useState(null);
  const [items, setItems] = useState([]);
  const [totals, setTotals] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('prep');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [bulkPct, setBulkPct] = useState('');
  // Tout est enregistré à la volée : cet état sert uniquement à le montrer.
  const [saveState, setSaveState] = useState('idle'); // idle | saving | saved
  const [savedAt, setSavedAt] = useState(null);
  const [brandFilter, setBrandFilter] = useState('');   // 'brand:X' | 'sub_brand:X'
  const [wdrFilter, setWdrFilter] = useState('');       // '' | 'none' | '10' | '20'…
  const [catFilter, setCatFilter] = useState('');       // 'category:X' | 'sub_category:X'
  const [search, setSearch] = useState('');             // recherche libre : nom, SKU, marque, id
  const [sort, setSort] = useState({ key: null, dir: 'asc' }); // null = ordre d'ajout
  const [grouped, setGrouped] = useState(true);
  const [openGroups, setOpenGroups] = useState({}); // { [group_key]: true }
  const [drafts, setDrafts] = useState({}); // saisies en cours : { [itemId]: { discount, promo } }

  /**
   * Enveloppe d'enregistrement : l'app n'a pas de bouton « Enregistrer », chaque
   * saisie part immédiatement en base. Sans retour visuel, l'utilisateur croit
   * que rien n'est sauvegardé (le badge « Brouillon » est un statut de workflow,
   * pas un état d'enregistrement).
   */
  const autosave = useCallback(async (fn) => {
    setSaveState('saving');
    try {
      await fn();
      setSavedAt(new Date());
      setSaveState('saved');
    } catch (err) {
      setSaveState('idle');
      throw err;
    }
  }, []);

  const fetchOperation = useCallback(async () => {
    try {
      const res = await axios.get(`${API_URL}/promos/${id}`);
      setOperation(res.data.data.operation);
      setItems(res.data.data.items || []);
      setTotals(res.data.data.totals || null);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Erreur de chargement');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { fetchOperation(); }, [fetchOperation]);

  const saveOperation = async (patch) => {
    setOperation((o) => ({ ...o, ...patch }));
    try {
      await autosave(() => axios.put(`${API_URL}/promos/${id}`, patch));
      // Le taux de TVA et la base de remise changent tous les calculs de marge.
      if ('vat_rate' in patch || 'base_price_mode' in patch) fetchOperation();
    } catch (err) {
      alert(err.response?.data?.error || 'Erreur à l\'enregistrement');
      fetchOperation();
    }
  };

  const saveItem = async (itemId, patch) => {
    try {
      await autosave(() => axios.put(`${API_URL}/promos/${id}/items/${itemId}`, patch));
      setDrafts((d) => { const n = { ...d }; delete n[itemId]; return n; });
      fetchOperation();
    } catch (err) {
      alert(err.response?.data?.error || 'Erreur à l\'enregistrement');
    }
  };

  const removeItem = async (itemId) => {
    try {
      await autosave(() => axios.delete(`${API_URL}/promos/${id}/items/${itemId}`));
      fetchOperation();
    } catch (err) {
      alert(err.response?.data?.error || 'Erreur à la suppression');
    }
  };

  const applyBulk = async () => {
    const v = parseFloat(String(bulkPct).replace(',', '.'));
    if (!Number.isFinite(v)) return;
    if (!window.confirm(`Appliquer −${v} % à l'ensemble des ${items.length} produit(s) ? Les prix promo saisis à la main seront écrasés.`)) return;
    try {
      await autosave(() => axios.put(`${API_URL}/promos/${id}/items/bulk-discount`, { discount_percent: v }));
      setBulkPct('');
      fetchOperation();
    } catch (err) {
      alert(err.response?.data?.error || 'Erreur');
    }
  };

  const addProducts = async (wpIds) => {
    if (wpIds.length === 0) return;
    try {
      await autosave(() => axios.post(`${API_URL}/promos/${id}/items`, { wp_product_ids: wpIds }));
      fetchOperation();
    } catch (err) {
      alert(err.response?.data?.error || 'Erreur à l\'ajout');
    }
  };

  const exportCsv = async () => {
    try {
      const res = await axios.get(`${API_URL}/promos/${id}/export`, { responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `promo-${(operation?.name || 'operation').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      alert('Erreur à l\'export');
    }
  };

  /**
   * Options des menus, déduites des produits réellement présents dans
   * l'opération : impossible de choisir un critère qui ne renverrait rien.
   * Liste à plat sur la valeur effective (sous-marque, sinon marque), pour
   * coller à ce qui est affiché sous chaque produit.
   */
  const distinctOptions = (fn) => [...new Set(items.map(fn).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'fr'));

  const brandOptions = useMemo(() => distinctOptions(effBrand), [items]);
  const catOptions = useMemo(() => distinctOptions(effCategory), [items]);

  /**
   * Répartition par catégorie (filtre marque appliqué, pas le filtre catégorie :
   * on garde toutes les pastilles pour pouvoir passer de l'une à l'autre).
   * `products` = lignes de l'opé (déclinaisons), `parents` = produits distincts.
   */
  const catBreakdown = useMemo(() => {
    const map = new Map();
    for (const it of items) {
      if (brandFilter && effBrand(it) !== brandFilter) continue;
      const k = effCategory(it) || 'Sans catégorie';
      if (!map.has(k)) map.set(k, { name: k, products: 0, parents: new Set(), stock: 0 });
      const c = map.get(k);
      c.products += 1;
      c.parents.add(String(it.wp_parent_id || it.wp_product_id));
      c.stock += parseInt(it.stock, 10) || 0;
    }
    return [...map.values()]
      .map((c) => ({ ...c, parents: c.parents.size }))
      .sort((a, b) => b.products - a.products || a.name.localeCompare(b.name, 'fr'));
  }, [items, brandFilter]);

  /**
   * Répartition par règle WDR en place, puis par remise de l'opé exprimée sur
   * le tarif remisé : une ligne = une règle à créer dans WDR. Filtres marque et
   * catégorie appliqués, pas le filtre WDR (pour passer d'une règle à l'autre).
   */
  const wdrBreakdown = useMemo(() => {
    const map = new Map();
    for (const it of items) {
      if (brandFilter && effBrand(it) !== brandFilter) continue;
      if (catFilter && effCategory(it) !== catFilter) continue;
      const k = wdrKey(it);
      if (!map.has(k)) map.set(k, { key: k, rate: it.wdr_percent, products: 0, discounts: new Map() });
      const w = map.get(k);
      w.products += 1;
      const d = it.discount_on_discounted_percent;
      const dk = d === null || d === undefined ? '—' : `−${pct(Math.round(d * 10) / 10)}`;
      w.discounts.set(dk, (w.discounts.get(dk) || 0) + 1);
    }
    return [...map.values()]
      .map((w) => ({ ...w, discounts: [...w.discounts.entries()].sort((a, b) => b[1] - a[1]) }))
      .sort((a, b) => b.products - a.products);
  }, [items, brandFilter, catFilter]);

  /** Valeur triable d'une colonne : nombre, ou texte normalisé. */
  const sortValue = (it, key) => {
    const numeric = ['stock', 'incoming_qty', 'sales_30d', 'cost_price', 'price', 'discounted_price', 'current_price_ttc',
      'current_margin_pct', 'discount_percent', 'live_discount_percent', 'promo_price_ttc', 'total_discount_percent',
      'promo_margin_pct', 'margin_delta_eur', 'promo_margin_eur', 'current_margin_eur',
      'wdr_percent', 'discount_on_discounted_percent'];
    if (numeric.includes(key)) {
      const n = parseFloat(it[key]);
      return Number.isFinite(n) ? n : null;
    }
    return (it[key] || '').toString().toLowerCase();
  };

  const toggleSort = (key) => setSort((s) => {
    if (s.key !== key) return { key, dir: 'asc' };
    if (s.dir === 'asc') return { key, dir: 'desc' };
    return { key: null, dir: 'asc' }; // 3e clic : retour à l'ordre d'ajout
  });

  const searchWords = useMemo(() => norm(search).split(/\s+/).filter(Boolean), [search]);
  // Pendant une recherche, les groupes trouvés s'ouvrent d'office (sauf repli
  // explicite) pour montrer directement la déclinaison concernée.
  const isGroupOpen = (key) => (key in openGroups ? !!openGroups[key] : searchWords.length > 0);

  const visibleItems = useMemo(() => {
    let rows = items.filter((i) =>
      matchesSearch(i, searchWords) &&
      (!brandFilter || effBrand(i) === brandFilter) &&
      (!catFilter || effCategory(i) === catFilter) &&
      (!wdrFilter || wdrKey(i) === wdrFilter));

    if (sort.key) {
      const mul = sort.dir === 'asc' ? 1 : -1;
      rows = [...rows].sort((a, b) => {
        const va = sortValue(a, sort.key);
        const vb = sortValue(b, sort.key);
        // Valeurs absentes toujours en bas, quel que soit le sens du tri.
        if (va === null && vb === null) return 0;
        if (va === null) return 1;
        if (vb === null) return -1;
        if (typeof va === 'number') return (va - vb) * mul;
        return va.localeCompare(vb, 'fr') * mul;
      });
    }
    return rows;
  }, [items, brandFilter, catFilter, wdrFilter, sort, searchWords]);

  /**
   * Regroupe les lignes visibles (voir `groupOf`). Les colonnes additives
   * (stock, ventes) sont sommées ; les colonnes de prix et de marge sont
   * résumées en fourchette min–max, une moyenne masquerait les écarts (deux
   * déclinaisons d'un même kit peuvent avoir des prix d'achat très différents).
   */
  const groups = useMemo(() => {
    const parentCounts = new Map();
    for (const it of visibleItems) {
      if (!it.wp_parent_id) continue;
      const k = String(it.wp_parent_id);
      parentCounts.set(k, (parentCounts.get(k) || 0) + 1);
    }

    const map = new Map();
    for (const it of visibleItems) {
      const g = groupOf(it, parentCounts);
      if (!map.has(g.key)) map.set(g.key, { ...g, items: [] });
      map.get(g.key).items.push(it);
    }
    const sum = (arr, k) => arr.reduce((t, x) => t + (parseFloat(x[k]) || 0), 0);
    const range = (arr, k) => {
      const vals = arr.map((x) => parseFloat(x[k])).filter((v) => Number.isFinite(v));
      if (vals.length === 0) return null;
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      return { min, max, uniform: Math.abs(max - min) < 0.005 };
    };
    return [...map.values()].map((g) => ({
      ...g,
      count: g.items.length,
      stock: sum(g.items, 'stock'),
      sales_30d: sum(g.items, 'sales_30d'),
      incoming_qty: sum(g.items, 'incoming_qty'),
      cost_price: range(g.items, 'cost_price'),
      price: range(g.items, 'price'),
      discounted_price: range(g.items, 'discounted_price'),
      current_price_ttc: range(g.items, 'current_price_ttc'),
      current_margin_pct: range(g.items, 'current_margin_pct'),
      discount_percent: range(g.items, 'discount_percent'),
      live_discount_percent: range(g.items, 'live_discount_percent'),
      promo_price_ttc: range(g.items, 'promo_price_ttc'),
      total_discount_percent: range(g.items, 'total_discount_percent'),
      wdr_percent: range(g.items, 'wdr_percent'),
      discount_on_discounted_percent: range(g.items, 'discount_on_discounted_percent'),
      promo_margin_pct: range(g.items, 'promo_margin_pct'),
      current_margin_eur: range(g.items, 'current_margin_eur'),
      promo_margin_eur: range(g.items, 'promo_margin_eur'),
      below_cost: g.items.filter((x) => x.below_cost).length,
    }));
  }, [visibleItems]);

  /** Applique une remise à toutes les déclinaisons d'un groupe. */
  const applyGroupDiscount = async (group, value) => {
    const v = parseFloat(String(value).replace(',', '.'));
    if (!Number.isFinite(v)) return;
    try {
      await autosave(() => axios.put(`${API_URL}/promos/${id}/items/bulk-discount`, {
        discount_percent: v,
        item_ids: group.items.map((x) => x.id),
      }));
      fetchOperation();
    } catch (err) {
      alert(err.response?.data?.error || 'Erreur');
    }
  };

  const inputStyle = {
    padding: '7px 9px', border: `1px solid ${C.grisCL}`, borderRadius: 8,
    fontSize: 13, color: C.grisTF, outline: 'none', background: C.blanc,
  };
  const th = { padding: '9px 10px', textAlign: 'left', fontSize: 11, fontWeight: 700, color: C.grisM, borderBottom: `2px solid ${C.grisCL}`, whiteSpace: 'nowrap', position: 'sticky', top: 0, background: C.blanc, zIndex: 2 };
  const thR = { ...th, textAlign: 'right' };
  const td = { padding: '9px 10px', fontSize: 13, color: C.grisTF, borderBottom: `1px solid ${C.grisCL}` };
  const tdR = { ...td, textAlign: 'right', fontFamily: 'monospace' };

  /** Rendu d'une ligne produit (partagé entre vue à plat et vue groupée). */
  const renderItemRow = (it, nested = false) => {
                      const draft = drafts[it.id] || {};
                      // numeric pg -> '30.00' : on affiche '30' pour rester lisible à la saisie.
                      const discountVal = draft.discount !== undefined
                        ? draft.discount
                        : String(parseFloat(it.discount_percent ?? 0));
                      const promoVal = draft.promo !== undefined ? draft.promo
                        : String(it.promo_price ?? it.promo_price_ttc ?? '');
                      return (
                        <tr key={it.id} style={{ background: it.below_cost ? '#FFF5F5' : undefined }}>
                          <td style={{
                            ...td, minWidth: 280,
                            ...(nested ? { paddingLeft: 30, borderLeft: `3px solid ${C.grisCL}` } : null),
                          }}>
                            <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 2 }}>
                              <a
                                href={productHref(it)}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="Ouvrir la fiche produit dans un nouvel onglet"
                                style={{ color: C.grisTF, textDecoration: 'none' }}
                                onMouseEnter={(e) => { e.currentTarget.style.textDecoration = 'underline'; }}
                                onMouseLeave={(e) => { e.currentTarget.style.textDecoration = 'none'; }}
                              >
                                {it.display_name}
                              </a>
                              <CopyButton text={it.display_name} size={12} />
                            </div>
                            <div style={{ fontSize: 11, color: C.grisM, fontFamily: 'monospace', display: 'flex', alignItems: 'center', gap: 2 }}>
                              <span>{it.sku}</span>
                              <CopyButton text={it.sku || ''} size={11} />
                            </div>
                            {effBrand(it) && (
                              <div style={{ fontSize: 11, color: C.promoF }}>{effBrand(it)}</div>
                            )}
                            {effCategory(it) && (
                              <div style={{ fontSize: 11, color: C.grisM }}>{effCategory(it)}</div>
                            )}
                          </td>
                          <td style={{ ...tdR, color: it.stock <= 0 ? C.rouge : C.grisTF }}>{int(it.stock)}</td>
                          <td style={{ ...tdR, color: it.incoming_qty > 0 ? C.bleu : C.grisM }}>
                            {it.incoming_qty > 0 ? `+${int(it.incoming_qty)}` : '—'}
                          </td>
                          <td style={tdR}>{int(it.sales_30d)}</td>
                          <td style={tdR}>{eur(it.cost_price)}</td>
                          <td style={tdR}>{eur(it.price)}</td>
                          <td style={{
                            ...tdR,
                            color: it.discounted_price ? C.orange : C.grisM,
                            // La base réellement utilisée pour la remise est soulignée.
                            fontWeight: operation.base_price_mode === 'discounted' && it.discounted_price ? 700 : 400,
                          }}>
                            {it.promo_live
                              ? eur(it.current_price_ttc)
                              : (it.discounted_price ? eur(it.discounted_price) : '—')}
                          </td>
                          <td style={{ ...tdR, color: it.wdr_percent ? C.orange : C.grisM, fontWeight: 700 }}>
                            {it.wdr_percent ? `−${it.wdr_percent} %` : '—'}
                          </td>
                          <td style={{ ...tdR, color: marginColor(it.current_margin_pct) }}>
                            {eur(it.current_margin_eur)}<br />
                            <span style={{ fontSize: 11 }}>{pct(it.current_margin_pct)}</span>
                          </td>
                          {it.promo_live ? (
                            <>
                              <td style={{ ...tdR, background: '#FDF2F8' }}
                                title={`Remise constatée en ligne sur ${eur(it.base_price)} (tarif avant l'opé)`}>
                                {it.live_discount_percent === null ? '—' : `−${pct(it.live_discount_percent)}`}
                              </td>
                              <td style={{ ...tdR, background: '#FDF2F8', fontWeight: 700, color: C.promoF }}
                                title="Opé en cours : tarif réellement en ligne (la remise est déjà dans le tarif remisé)">
                                {eur(it.promo_price_ttc)}
                              </td>
                            </>
                          ) : (<>
                          <td style={{ ...tdR, background: '#FDF2F8' }}>
                            <input
                              value={discountVal}
                              inputMode="decimal"
                              onChange={(e) => setDrafts((d) => ({ ...d, [it.id]: { discount: e.target.value } }))}
                              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                              onBlur={(e) => {
                                const v = parseFloat(String(e.target.value).replace(',', '.'));
                                const next = Number.isFinite(v) ? v : 0;
                                if (next === parseFloat(it.discount_percent) && it.promo_price === null) {
                                  setDrafts((d) => { const n = { ...d }; delete n[it.id]; return n; });
                                  return;
                                }
                                saveItem(it.id, { discount_percent: next });
                              }}
                              style={{ ...inputStyle, width: 62, textAlign: 'right', fontFamily: 'monospace' }}
                            />
                          </td>
                          <td style={{ ...tdR, background: '#FDF2F8' }}>
                            <input
                              value={promoVal}
                              inputMode="decimal"
                              title="Saisir un prix ici force ce tarif (prioritaire sur le pourcentage)"
                              onChange={(e) => setDrafts((d) => ({ ...d, [it.id]: { promo: e.target.value } }))}
                              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                              onBlur={(e) => {
                                if (draft.promo === undefined) return;
                                const raw = String(e.target.value).trim();
                                const v = parseFloat(raw.replace(',', '.'));
                                saveItem(it.id, { promo_price: raw === '' || !Number.isFinite(v) ? null : v });
                              }}
                              style={{ ...inputStyle, width: 80, textAlign: 'right', fontFamily: 'monospace', fontWeight: 700, color: C.promoF }}
                            />
                          </td>
                          </>)}
                          <td style={{ ...tdR, background: '#FDF2F8', fontWeight: 700 }}>
                            {it.discount_on_discounted_percent === null ? '—' : `−${pct(it.discount_on_discounted_percent)}`}
                          </td>
                          <td style={{ ...tdR, background: '#FDF2F8', color: C.promoF, fontWeight: 700 }}
                            title={it.undiscounted_price !== it.price
                              ? `Prix sans remise ${it.undiscounted_price} € (le prix de vente est déjà soldé)`
                              : undefined}>
                            {it.total_discount_percent === null ? '—' : `−${pct(it.total_discount_percent)}`}
                            {it.undiscounted_price !== it.price && (
                              <div style={{ fontSize: 11, fontWeight: 600, color: C.grisM }}>
                                sur {eur(it.undiscounted_price)}
                              </div>
                            )}
                          </td>
                          <td style={{ ...tdR, background: '#FDF2F8', color: marginColor(it.promo_margin_pct), fontWeight: 700 }}>
                            {eur(it.promo_margin_eur)}<br />
                            <span style={{ fontSize: 11 }}>{pct(it.promo_margin_pct)}</span>
                          </td>
                          <td style={td}>
                            <button onClick={() => removeItem(it.id)} title="Retirer de l'opération"
                              style={{ border: 'none', background: 'none', color: C.grisM, cursor: 'pointer', fontSize: 16, lineHeight: 1 }}>
                              ×
                            </button>
                          </td>
                        </tr>
                      );
                    };

  /** En-tête cliquable : 1er clic asc, 2e desc, 3e retour à l'ordre d'ajout. */
  const SortTh = ({ column, label, align = 'right', title, promo = false, children }) => {
    const active = sort.key === column;
    const base = align === 'right' ? thR : th;
    return (
      <th
        onClick={() => toggleSort(column)}
        title={title || 'Trier'}
        style={{
          ...base,
          ...(promo ? { background: '#FDF2F8' } : null),
          cursor: 'pointer', userSelect: 'none',
          color: active ? C.promo : C.grisM,
        }}
      >
        {label}{active ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
        {children}
      </th>
    );
  };

  if (loading) {
    return (
      <AppShell currentPath="/promos">
        <main style={{ flex: 1, padding: 40, background: C.grisTL, height: '100vh' }}>
          <div style={{ color: C.grisM }}>Chargement…</div>
        </main>
      </AppShell>
    );
  }

  if (error || !operation) {
    return (
      <AppShell currentPath="/promos">
        <main style={{ flex: 1, padding: 40, background: C.grisTL, height: '100vh' }}>
          <div style={{ padding: 14, borderRadius: 10, background: '#FEE', color: C.rouge, fontSize: 13 }}>{error || 'Opération introuvable'}</div>
          <button onClick={() => navigate('/promos')} style={{ marginTop: 16, padding: '8px 14px', borderRadius: 8, border: `1px solid ${C.grisCL}`, background: C.blanc, color: C.grisTF, cursor: 'pointer' }}>
            ← Retour
          </button>
        </main>
      </AppShell>
    );
  }

  const st = statusInfo(operation.status);
  // Opé en cours : le tarif remisé contient déjà la remise, rien n'est re-remisé (calcul côté serveur).
  const live = operation.status === 'running';

  return (
    <AppShell currentPath="/promos">
      <main className="main-scroll" style={{ flex: 1, minWidth: 0, overflowY: 'auto', height: '100vh', background: C.grisTL }}>
        {/* En-tête */}
        <section style={{ padding: '20px 40px 0', background: C.blanc, borderBottom: `1px solid ${C.grisCL}` }}>
          <button onClick={() => navigate('/promos')}
            style={{ background: 'none', border: 'none', color: C.grisM, fontSize: 12, cursor: 'pointer', padding: 0, marginBottom: 12 }}>
            ← Toutes les opérations
          </button>

          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            <div style={{ width: 46, height: 46, borderRadius: 12, background: C.promo, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 24 }}>
              <PromosIcon />
            </div>
            <input
              value={operation.name}
              onChange={(e) => setOperation({ ...operation, name: e.target.value })}
              onBlur={(e) => saveOperation({ name: e.target.value.trim() || 'Sans nom' })}
              style={{ fontSize: 22, fontWeight: 800, color: C.grisTF, fontFamily: "'Tilt Warp', cursive", border: 'none', outline: 'none', background: 'transparent', minWidth: 260, flex: 1 }}
            />
            <SaveIndicator state={saveState} at={savedAt} />
            <span title="Statut d'avancement de l'opération — sans rapport avec l'enregistrement, qui est automatique"
              style={{ padding: '4px 12px', borderRadius: 20, fontSize: 11, fontWeight: 700, color: '#fff', background: st.color }}>
              {st.label}
            </span>
          </div>

          {/* Réglages de l'opération */}
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-end', padding: '16px 0 18px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: C.grisM }}>Statut</label>
              <select value={operation.status} onChange={(e) => saveOperation({ status: e.target.value })} style={inputStyle}>
                {STATUSES.map((s) => <option key={s.code} value={s.code}>{s.label}</option>)}
              </select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: C.grisM }}>Début</label>
              <input type="date" value={toYmd(operation.start_date)} onChange={(e) => saveOperation({ start_date: e.target.value || null })} style={inputStyle} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: C.grisM }}>Fin</label>
              <input type="date" value={toYmd(operation.end_date)} onChange={(e) => saveOperation({ end_date: e.target.value || null })} style={inputStyle} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: C.grisM }} title="Base sur laquelle s'applique le pourcentage de remise saisi">
                Remise appliquée sur
              </label>
              <select value={operation.base_price_mode} onChange={(e) => saveOperation({ base_price_mode: e.target.value })} style={inputStyle}>
                <option value="discounted">Tarif remisé (sinon prix de vente)</option>
                <option value="price">Prix de vente public</option>
              </select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: C.grisM }}>TVA</label>
              <select value={String(parseFloat(operation.vat_rate))} onChange={(e) => saveOperation({ vat_rate: parseFloat(e.target.value) })} style={{ ...inputStyle, width: 90 }}>
                <option value="20">20 %</option>
                <option value="5.5">5,5 %</option>
                <option value="0">0 %</option>
              </select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 220 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: C.grisM }}>Description</label>
              <input value={operation.description || ''}
                onChange={(e) => setOperation({ ...operation, description: e.target.value })}
                onBlur={(e) => saveOperation({ description: e.target.value })} style={inputStyle} />
            </div>
          </div>

          {/* Onglets */}
          <div style={{ display: 'flex', gap: 4 }}>
            {[{ k: 'prep', label: 'Préparation' }, { k: 'analysis', label: 'Analyse des ventes' }].map((t) => (
              <button key={t.k} onClick={() => setTab(t.k)}
                style={{
                  padding: '10px 18px', border: 'none', background: 'none', cursor: 'pointer',
                  fontSize: 13, fontWeight: 700, color: tab === t.k ? C.promo : C.grisM,
                  borderBottom: `3px solid ${tab === t.k ? C.promo : 'transparent'}`, marginBottom: -1,
                }}>
                {t.label}
              </button>
            ))}
          </div>
        </section>

        {tab === 'prep' ? (
          <section style={{ padding: '20px 40px 60px' }}>
            {/* KPIs */}
            {totals && (
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 18 }}>
                <StatCard label="Produits" value={int(totals.items_count)} sub={`${int(totals.sales_30d)} u. vendues sur 30 j`} />
                <StatCard label="Remise moyenne" value={totals.avg_discount ? `−${pct(totals.avg_discount)}` : '—'} accent={C.promo} />
                <StatCard label="Stock concerné" value={int(totals.stock)} sub={`valeur ${eur(totals.stock_value_ht, 0)} HT`} />
                <StatCard label="Marge si tout est vendu" value={eur(totals.stock_margin_promo, 0)}
                  sub={`sans promo : ${eur(totals.stock_margin_current, 0)}`}
                  accent={C.grisTF} />
                <StatCard label="Coût de la remise" value={eur(totals.stock_margin_delta, 0)}
                  sub="marge sacrifiée sur le stock actuel" accent={totals.stock_margin_delta < 0 ? C.rouge : C.vert} />
                {totals.below_cost > 0 && (
                  <StatCard label="À perte" value={int(totals.below_cost)} sub="produits sous le prix de revient" accent={C.rouge} />
                )}
              </div>
            )}

            {/* Répartition par règle WDR (clic = filtre) */}
            {wdrBreakdown.length > 0 && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
                <span style={{ fontSize: 11, fontWeight: 700, color: C.grisM, textTransform: 'uppercase' }}>Règles WDR</span>
                {wdrBreakdown.map((w) => {
                  const active = wdrFilter === w.key;
                  return (
                    <button key={w.key} onClick={() => setWdrFilter(active ? '' : w.key)}
                      title={`Remise de l'opé sur le tarif remisé : ${w.discounts.map(([d, n]) => `${d} × ${n}`).join(', ')}`}
                      style={{
                        display: 'flex', alignItems: 'baseline', gap: 6, padding: '6px 12px', borderRadius: 999,
                        border: `1px solid ${active ? C.promo : C.grisCL}`, background: active ? '#FDF2F8' : C.blanc,
                        color: C.grisTF, fontSize: 12, cursor: 'pointer',
                      }}>
                      <span style={{ fontWeight: 700, color: w.key === 'none' ? C.grisM : C.orange }}>
                        {w.key === 'none' ? 'Sans remise WDR' : `WDR −${w.rate} %`}
                      </span>
                      <span style={{ fontWeight: 800, color: C.promo }}>{int(w.products)}</span>
                      <span style={{ color: C.grisM }}>
                        → {w.discounts.slice(0, 3).map(([d, n]) => (w.discounts.length > 1 ? `${d} (${n})` : d)).join(' · ')}
                        {w.discounts.length > 3 ? ' …' : ''}
                      </span>
                    </button>
                  );
                })}
                {wdrFilter && (
                  <button onClick={() => setWdrFilter('')}
                    style={{ padding: '6px 10px', borderRadius: 999, border: `1px solid ${C.grisCL}`, background: C.blanc, color: C.grisM, fontSize: 12, cursor: 'pointer' }}>
                    Toutes les règles
                  </button>
                )}
              </div>
            )}

            {/* Répartition par catégorie (clic = filtre) */}
            {catBreakdown.length > 0 && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
                <button onClick={() => setCatFilter('')}
                  style={{
                    display: 'flex', alignItems: 'baseline', gap: 6, padding: '6px 12px', borderRadius: 999,
                    border: `1px solid ${!catFilter ? C.promo : C.grisCL}`, background: !catFilter ? '#FDF2F8' : C.blanc,
                    color: C.grisTF, fontSize: 12, cursor: 'pointer',
                  }}>
                  <span style={{ fontWeight: 600 }}>Toutes</span>
                  <span style={{ fontWeight: 800, color: C.promo }}>
                    {int(catBreakdown.reduce((t, c) => t + c.products, 0))}
                  </span>
                </button>
                {catBreakdown.map((c) => {
                  const value = c.name === 'Sans catégorie' ? null : c.name;
                  const active = value && catFilter === value;
                  return (
                    <button key={c.name}
                      onClick={() => value && setCatFilter(active ? '' : value)}
                      title={`${c.products} produit${c.products > 1 ? 's' : ''} (déclinaisons) · ${c.parents} produit${c.parents > 1 ? 's' : ''} parent${c.parents > 1 ? 's' : ''} · stock ${int(c.stock)}`}
                      style={{
                        display: 'flex', alignItems: 'baseline', gap: 6, padding: '6px 12px', borderRadius: 999,
                        border: `1px solid ${active ? C.promo : C.grisCL}`, background: active ? '#FDF2F8' : C.blanc,
                        color: C.grisTF, fontSize: 12, cursor: value ? 'pointer' : 'default',
                      }}>
                      <span style={{ fontWeight: 600 }}>{c.name}</span>
                      <span style={{ fontWeight: 800, color: C.promo }}>{int(c.products)}</span>
                      {c.parents !== c.products && (
                        <span style={{ color: C.grisM }}>({int(c.parents)} parent{c.parents > 1 ? 's' : ''})</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Barre d'actions */}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
              <button onClick={() => setPickerOpen(true)}
                style={{ padding: '9px 16px', borderRadius: 8, border: 'none', background: C.promo, color: '#fff', fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>
                + Ajouter des produits
              </button>
              <div style={{ position: 'relative' }}>
                <input value={search} onChange={(e) => setSearch(e.target.value)}
                  placeholder="Rechercher un produit (nom, SKU, marque)…"
                  title="Vérifier si un produit fait partie de cette opération"
                  style={{ ...inputStyle, width: 280, paddingRight: search ? 26 : 9 }} />
                {search && (
                  <button onClick={() => setSearch('')} title="Effacer la recherche"
                    style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', border: 'none', background: 'none', color: C.grisM, cursor: 'pointer', fontSize: 14, padding: 0 }}>
                    ×
                  </button>
                )}
              </div>
              <select value={brandFilter} onChange={(e) => setBrandFilter(e.target.value)}
                style={{ ...inputStyle, maxWidth: 230 }}>
                <option value="">Toutes les marques</option>
                {brandOptions.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
              <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)}
                style={{ ...inputStyle, maxWidth: 260 }}>
                <option value="">Toutes les catégories</option>
                {catOptions.map((o) => {
                  const c = catBreakdown.find((x) => x.name === o);
                  return <option key={o} value={o}>{o}{c ? ` (${c.products})` : ''}</option>;
                })}
              </select>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: C.grisTF, cursor: 'pointer' }}
                title="Regrouper les déclinaisons sous leur produit parent">
                <input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} />
                Grouper
              </label>
              {grouped && groups.some((g) => g.count > 1) && (
                <button
                  onClick={() => {
                    const anyClosed = groups.some((g) => g.count > 1 && !isGroupOpen(g.key));
                    setOpenGroups(Object.fromEntries(groups.map((g) => [g.key, anyClosed])));
                  }}
                  style={{ padding: '8px 12px', borderRadius: 8, border: `1px solid ${C.grisCL}`, background: C.blanc, color: C.grisTF, fontSize: 12, cursor: 'pointer' }}>
                  {groups.some((g) => g.count > 1 && !isGroupOpen(g.key)) ? 'Tout déplier' : 'Tout replier'}
                </button>
              )}
              {(search || brandFilter || catFilter || wdrFilter || sort.key) && (
                <button onClick={() => { setSearch(''); setBrandFilter(''); setCatFilter(''); setWdrFilter(''); setSort({ key: null, dir: 'asc' }); }}
                  style={{ padding: '8px 12px', borderRadius: 8, border: `1px solid ${C.grisCL}`, background: C.blanc, color: C.grisM, fontSize: 12, cursor: 'pointer' }}>
                  Réinitialiser
                </button>
              )}
              <span style={{ fontSize: 12, color: C.grisM }}>
                {visibleItems.length !== items.length
                  ? `${visibleItems.length} / ${items.length} produits`
                  : `${items.length} produits`}
                {grouped && groups.length !== visibleItems.length && ` · ${groups.length} produits parents`}
              </span>
              <div style={{ flex: 1 }} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input value={bulkPct} onChange={(e) => setBulkPct(e.target.value)} placeholder="%" inputMode="decimal"
                  style={{ ...inputStyle, width: 70, textAlign: 'right' }} />
                <button onClick={applyBulk} disabled={!bulkPct}
                  style={{ padding: '8px 14px', borderRadius: 8, border: `1px solid ${C.grisCL}`, background: C.blanc, color: C.grisTF, fontSize: 13, cursor: 'pointer', opacity: bulkPct ? 1 : 0.5 }}>
                  Appliquer à tous
                </button>
              </div>
              <button onClick={exportCsv}
                style={{ padding: '8px 14px', borderRadius: 8, border: `1px solid ${C.grisCL}`, background: C.blanc, color: C.grisTF, fontSize: 13, cursor: 'pointer' }}>
                Export CSV
              </button>
            </div>

            {items.length === 0 ? (
              <div style={{ background: C.blanc, border: `1px dashed ${C.grisCL}`, borderRadius: 14, padding: 40, textAlign: 'center', color: C.grisM }}>
                Aucun produit dans cette opération. Cliquez sur « Ajouter des produits » pour composer votre sélection.
              </div>
            ) : searchWords.length > 0 && visibleItems.length === 0 ? (
              <div style={{ background: '#FEF2F2', border: `1px solid #FECACA`, borderRadius: 14, padding: 28, textAlign: 'center', color: C.rouge, fontSize: 14 }}>
                <strong>« {search.trim()} »</strong> n'est pas concerné par cette opération
                {(brandFilter || catFilter || wdrFilter) && (
                  <div style={{ fontSize: 12, color: C.grisM, marginTop: 6 }}>
                    (avec les filtres actifs — <button onClick={() => { setBrandFilter(''); setCatFilter(''); setWdrFilter(''); }}
                      style={{ border: 'none', background: 'none', color: C.bleu, cursor: 'pointer', padding: 0, fontSize: 12, textDecoration: 'underline' }}>retirer les filtres</button>)
                  </div>
                )}
              </div>
            ) : (
              <div style={{ background: C.blanc, borderRadius: 14, border: `1px solid ${C.grisCL}`, overflow: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      <SortTh column="display_name" label="Produit" align="left" title="Trier par nom de produit" />
                      <SortTh column="stock" label="Stock" />
                      <SortTh column="incoming_qty" label="En arrivage"
                        title="Unités commandées aux fournisseurs et pas encore reçues (commandes envoyées, confirmées, expédiées ou partielles)" />
                      <SortTh column="sales_30d" label="Ventes 30 j" title="Unités vendues sur les 30 derniers jours" />
                      <SortTh column="cost_price" label="Prix achat HT" title="Prix d'achat HT (PMP FIFO, sinon coût WooCommerce)" />
                      <SortTh column="price" label="Prix vente TTC" />
                      {live ? (
                        <SortTh column="current_price_ttc" label="Tarif remisé AVANT opé"
                          title="Tarif remisé (sinon prix de vente) relevé à l'ajout du produit, avant le début de l'opération" />
                      ) : (
                        <SortTh column="discounted_price" label="Tarif remisé actuel" title="Tarif remisé actuellement actif (Woo Discount Rules)" />
                      )}
                      <SortTh column="wdr_percent" label="Règle WDR"
                        title="Remise WDR en place : écart entre le tarif remisé et le prix de vente (−10 % matériel, −20 % e-liquides…)" />
                      <SortTh column="current_margin_pct" label={live ? 'Marge avant opé' : 'Marge actuelle'}
                        title={live
                          ? "Marge au tarif d'avant l'opération (photo prise à l'ajout du produit), tri sur le %"
                          : 'Marge au tarif actuellement appliqué (tri sur le %)'} />
                      <SortTh column={live ? 'live_discount_percent' : 'discount_percent'} label="Remise %" promo
                        title={live
                          ? "Opé en cours : remise constatée entre le tarif d'avant l'opé et le tarif en ligne (le tarif remisé contient déjà la remise)"
                          : operation.base_price_mode === 'discounted'
                          ? 'Pourcentage appliqué au tarif remisé (ou au prix de vente si aucune remise en cours)'
                          : 'Pourcentage appliqué au prix de vente public, en ignorant la remise en cours'}>
                        <div style={{ fontSize: 10, fontWeight: 600, color: C.promoF, textTransform: 'none' }}>
                          sur {live ? 'tarif avant opé' : operation.base_price_mode === 'discounted' ? 'tarif remisé' : 'prix public'}
                        </div>
                      </SortTh>
                      <SortTh column="promo_price_ttc" label={live ? 'Tarif remisé PENDANT opé' : 'Prix promo TTC'} promo
                        title={live
                          ? 'Tarif réellement en ligne depuis le début de l\'opération (remise de l\'opé incluse)'
                          : 'Prix promo simulé : base × (1 − remise %), ou prix saisi à la main'} />
                      <SortTh column="discount_on_discounted_percent" label="Remise / tarif remisé" promo
                        title="Remise de l'opé exprimée sur le tarif remisé actuel (sinon le prix de vente) : le pourcentage à saisir dans WDR" />
                      <SortTh column="total_discount_percent" label="Remise totale" promo
                        title="Écart total entre le prix sans remise (prix barré s'il existe, sinon prix de vente) et le prix promo TTC" />
                      <SortTh column="promo_margin_pct" label="Marge promo" promo title="Marge au tarif promo (tri sur le %)" />
                      <th style={th}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {grouped
                      ? groups.map((g) => {
                          // Un produit non décliné ne mérite pas d'en-tête de groupe.
                          if (g.count === 1) return renderItemRow(g.items[0]);
                          const open = isGroupOpen(g.key);
                          return (
                            <Fragment key={g.key}>
                              <tr
                                onClick={() => setOpenGroups((o) => ({ ...o, [g.key]: !open }))}
                                style={{ background: '#F8FAFC', cursor: 'pointer', borderTop: `2px solid ${C.grisCL}` }}
                              >
                                <td style={{ ...td, fontWeight: 700 }}>
                                  <span style={{ display: 'inline-block', width: 16, color: C.promo }}>{open ? '▾' : '▸'}</span>
                                  {g.kind === 'variations' ? (
                                    <a
                                      href={productHref(g.items[0])}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      onClick={(e) => e.stopPropagation()}
                                      title="Ouvrir la fiche produit dans un nouvel onglet"
                                      style={{ color: C.grisTF, textDecoration: 'none' }}
                                      onMouseEnter={(e) => { e.currentTarget.style.textDecoration = 'underline'; }}
                                      onMouseLeave={(e) => { e.currentTarget.style.textDecoration = 'none'; }}
                                    >
                                      {g.name}
                                    </a>
                                  ) : g.name}
                                  <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, color: C.grisM }}>
                                    {g.count} {g.kind === 'variations' ? 'déclinaisons' : 'produits'}
                                  </span>
                                  {g.below_cost > 0 && (
                                    <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, color: C.rouge }}>
                                      {g.below_cost} à perte
                                    </span>
                                  )}
                                </td>
                                <td style={{ ...tdR, fontWeight: 700 }}>{int(g.stock)}</td>
                                <td style={{ ...tdR, fontWeight: 700, color: g.incoming_qty > 0 ? C.bleu : C.grisM }}>
                                  {g.incoming_qty > 0 ? `+${int(g.incoming_qty)}` : '—'}
                                </td>
                                <td style={{ ...tdR, fontWeight: 700 }}>{int(g.sales_30d)}</td>
                                <td style={tdR}>{rangeText(g.cost_price, eur)}</td>
                                <td style={tdR}>{rangeText(g.price, eur)}</td>
                                <td style={{ ...tdR, color: C.orange }}>{rangeText(live ? g.current_price_ttc : g.discounted_price, eur)}</td>
                                <td style={{ ...tdR, color: C.orange, fontWeight: 700 }}>{rangeText(g.wdr_percent, (v) => `−${v} %`)}</td>
                                <td style={tdR}>
                                  {rangeText(g.current_margin_eur, eur)}<br />
                                  <span style={{ fontSize: 11 }}>{rangeText(g.current_margin_pct, (v) => pct(v))}</span>
                                </td>
                                {live ? (
                                  <td style={{ ...tdR, background: '#FDF2F8' }}>
                                    {rangeText(g.live_discount_percent, (v) => `−${pct(v)}`)}
                                  </td>
                                ) : (
                                <td style={{ ...tdR, background: '#FDF2F8' }} onClick={(e) => e.stopPropagation()}>
                                  <input
                                    defaultValue={g.discount_percent?.uniform ? String(g.discount_percent.min) : ''}
                                    placeholder={g.discount_percent?.uniform ? '' : 'mixte'}
                                    inputMode="decimal"
                                    title="Appliquer cette remise à tous les produits du groupe"
                                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                    onBlur={(e) => {
                                      const raw = String(e.target.value).trim();
                                      if (raw === '') return;
                                      const v = parseFloat(raw.replace(',', '.'));
                                      if (g.discount_percent?.uniform && v === g.discount_percent.min) return;
                                      applyGroupDiscount(g, v);
                                    }}
                                    style={{ ...inputStyle, width: 62, textAlign: 'right', fontFamily: 'monospace', fontWeight: 700 }}
                                  />
                                </td>
                                )}
                                <td style={{ ...tdR, background: '#FDF2F8', fontWeight: 700 }}>{rangeText(g.promo_price_ttc, eur)}</td>
                                <td style={{ ...tdR, background: '#FDF2F8', fontWeight: 700 }}>
                                  {rangeText(g.discount_on_discounted_percent, (v) => `−${pct(v)}`)}
                                </td>
                                <td style={{ ...tdR, background: '#FDF2F8', color: C.promoF, fontWeight: 700 }}>
                                  {rangeText(g.total_discount_percent, (v) => `−${pct(v)}`)}
                                </td>
                                <td style={{ ...tdR, background: '#FDF2F8', fontWeight: 700 }} title="Marge promo HT par unité (fourchette des déclinaisons)">
                                  {rangeText(g.promo_margin_eur, eur)}<br />
                                  <span style={{ fontSize: 11 }}>{rangeText(g.promo_margin_pct, (v) => pct(v))}</span>
                                </td>
                                <td style={td} />
                              </tr>
                              {open && g.items.map((it) => renderItemRow(it, true))}
                            </Fragment>
                          );
                        })
                      : visibleItems.map(renderItemRow)}
                  </tbody>
                </table>
              </div>
            )}

            <p style={{ fontSize: 11, color: C.grisM, marginTop: 12, maxWidth: 900 }}>
              Marges calculées hors taxes : le prix de vente TTC est ramené en HT au taux choisi, puis comparé au prix
              d'achat HT (PMP FIFO, sinon coût WooCommerce). Les frais de port et les frais de paiement ne sont pas déduits.
              Cette opération est une simulation : aucun prix n'est envoyé vers le site.
            </p>
          </section>
        ) : (
          <PromoAnalysis operationId={id} operation={operation} />
        )}

        {pickerOpen && (
          <PromoProductPicker
            operationId={id}
            onClose={() => setPickerOpen(false)}
            onAdd={async (ids) => { await addProducts(ids); }}
          />
        )}
      </main>
    </AppShell>
  );
};

export default PromoDetail;
