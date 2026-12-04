import { useState, useEffect, useContext, useCallback, useRef } from 'react';
import axios from 'axios';
import { formatDateUTC } from '../utils/dateUtils';
import { AuthContext } from '../context/AuthContext';
import AppShell from '../components/AppShell';
import { C, authHeaders } from '../components/reception/receptionUi';
import {
  Th, Td, Btn, Thumb, Location, Badge, Modal, Conditionnement, CountingScreen,
} from '../components/reception/ReceptionCounting';

const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:3000/api/auth').replace('/auth', '');


const fmtDate = (s) => {
  if (!s) return '—';
  // Les dates sont stockées en heure locale Paris : pas de new Date() sur la chaîne
  // brute, on découpe (cf. utils/dateUtils du reste de l'app).
  const [y, m, d] = String(s).slice(0, 10).split('-');
  return d && m && y ? `${d}/${m}/${y}` : '—';
};

// Le montant HT de la commande. Arrondi à l'euro : on le lit pour situer un
// ordre de grandeur — 60 € ou 7 000 € de marchandise à recevoir — pas pour
// compter, et les centimes ne feraient qu'allonger la colonne.
const fmtEur = (v) => {
  const n = parseFloat(v);
  if (!Number.isFinite(n) || n === 0) return '—';
  return `${Math.round(n).toLocaleString('fr-FR')} €`;
};

const ORDER_SORTS = {
  order_number: o => o.order_number,
  supplier_name: o => o.supplier_name,
  qty_expected: o => o.qty_expected,
  qty_received: o => o.qty_received,
  total_amount: o => (o.total_amount == null ? null : Number(o.total_amount)),
  order_date: o => (o.order_date ? new Date(o.order_date).getTime() : null),
  expected_date: o => {
    const d = o.expected_date || o.order_date;
    return d ? new Date(d).getTime() : null;
  },
};
function sortOrders(list, key, dir) {
  const get = ORDER_SORTS[key];
  if (!get) return list;
  const sens = dir === 'asc' ? 1 : -1;
  return [...list].sort((a, b) => {
    const va = get(a), vb = get(b);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    if (typeof va === 'string') return sens * va.localeCompare(vb, 'fr', { numeric: true });
    return sens * (va - vb);
  });
}
const STATUS_LABEL = {
  sent:      { label: 'Envoyée',   color: '#1D4ED8', bg: '#DBEAFE' },
  // « Attendue » et non « Confirmée » : le statut traduit l'état `expected` de BMS,
  // pas un accusé de réception du fournisseur. Même libellé que l'app d'achat.
  confirmed: { label: 'Attendue', color: C.primary, bg: '#E0F2FE' },
  partial:   { label: 'Partielle', color: C.orange,  bg: C.orangeL },
};

/* ─── ÉCRAN 1 — LISTE ───────────────────────────────────── */
function SettingsModal({ token, onClose }) {
  const [emailTo, setEmailTo] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    axios.get(`${API_URL}/reception/settings`, authHeaders(token))
      .then(r => setEmailTo(r.data.email_to || ''))
      .catch(e => setErr(e.response?.data?.error || e.message))
      .finally(() => setLoading(false));
  }, [token]);

  const enregistrer = async () => {
    setSaving(true); setErr(null); setSaved(false);
    try {
      const { data } = await axios.put(`${API_URL}/reception/settings`,
        { email_to: emailTo }, authHeaders(token));
      setEmailTo(data.email_to || '');
      setSaved(true);
    } catch (e) {
      setErr(e.response?.data?.error || e.message);
    } finally { setSaving(false); }
  };

  return (
    <Modal title="Réglages de la réception" onClose={onClose} width={560}>
      <label style={{ display: 'block', fontSize: 13.5, fontWeight: 600, color: C.dark, marginBottom: 6 }}>
        Destinataires des mails d'écart
      </label>
      <input value={emailTo} onChange={e => { setEmailTo(e.target.value); setSaved(false); }}
        disabled={loading} placeholder="achats@youvape.fr, responsable@youvape.fr"
        style={{ width: '100%', padding: '9px 12px', borderRadius: 8,
          border: `1px solid ${err ? C.red : C.greyB}`, fontSize: 13.5, boxSizing: 'border-box' }} />
      <p style={{ fontSize: 12.5, color: C.greyT, margin: '8px 0 0', lineHeight: 1.5 }}>
        Séparés par des virgules. Reçoivent les articles manquants avec leur motif, et
        l'alerte quand un surplus a été compté.
        {!loading && emailTo.trim() === ''
          && <strong style={{ color: C.red, display: 'block', marginTop: 6 }}>
               Vide : aucun mail ne partira.
             </strong>}
      </p>
      {err && <p style={{ color: C.red, fontSize: 13, marginTop: 10 }}>{err}</p>}
      {saved && <p style={{ color: C.green, fontSize: 13, marginTop: 10 }}>Enregistré.</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 20 }}>
        <Btn variant="ghost" onClick={onClose}>Fermer</Btn>
        <Btn onClick={enregistrer} disabled={loading || saving}>
          {saving ? 'Enregistrement…' : 'Enregistrer'}
        </Btn>
      </div>
    </Modal>
  );
}

function OrdersList({ token, onOpen }) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [orders, setOrders] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [supplierId, setSupplierId] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [sortKey, setSortKey] = useState(null);
  const [sortDir, setSortDir] = useState('desc');

  // Premier clic : les dates et les nombres du plus récent / plus grand, le
  // texte de A à Z. Clic suivant sur la même colonne : sens inverse.
  const sortBy = (key) => ({
    dir: sortKey === key ? sortDir : null,
    onClick: () => {
      if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
      else {
        setSortKey(key);
        setSortDir(['order_number', 'supplier_name'].includes(key) ? 'asc' : 'desc');
      }
    },
  });
  const shown = sortOrders(orders, sortKey, sortDir);

  useEffect(() => {
    axios.get(`${API_URL}/reception/suppliers`, authHeaders(token))
      .then(r => setSuppliers(r.data.data || [])).catch(() => {});
  }, [token]);

  useEffect(() => {
    setLoading(true);
    const p = new URLSearchParams();
    if (supplierId) p.set('supplier_id', supplierId);
    if (search.trim()) p.set('search', search.trim());
    const t = setTimeout(() => {
      axios.get(`${API_URL}/reception/orders?${p}`, authHeaders(token))
        .then(r => setOrders(r.data.data || []))
        .catch(() => setOrders([]))
        .finally(() => setLoading(false));
    }, search ? 300 : 0);
    return () => clearTimeout(t);
  }, [token, supplierId, search]);

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1400, margin: '0 auto' }}>
      <div style={{ marginBottom: 20, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 800, color: C.primary, margin: 0 }}>Réception</h1>
          <p style={{ color: C.greyT, margin: '4px 0 0', fontSize: 13.5 }}>
            Commandes fournisseur en attente de réception.
          </p>
        </div>
        <Btn variant="ghost" small onClick={() => setSettingsOpen(true)}>Réglages</Btn>
      </div>

      {settingsOpen && <SettingsModal token={token} onClose={() => setSettingsOpen(false)} />}

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 18 }}>
        <select value={supplierId} onChange={e => setSupplierId(e.target.value)}
          style={{ padding: '9px 12px', borderRadius: 8, border: `1px solid ${C.greyB}`,
            fontSize: 13.5, color: C.dark, background: '#fff', minWidth: 220 }}>
          <option value="">Tous les fournisseurs</option>
          {suppliers.map(s => (
            <option key={s.id} value={s.id}>{s.name} ({s.nb_orders})</option>
          ))}
        </select>
        <input value={search} onChange={e => setSearch(e.target.value)}
          placeholder="Rechercher un n° de commande…"
          style={{ padding: '9px 12px', borderRadius: 8, border: `1px solid ${C.greyB}`,
            fontSize: 13.5, minWidth: 260, flex: 1, maxWidth: 380 }} />
      </div>

      <div style={{ background: C.white, borderRadius: 12, border: `1px solid ${C.greyB}`, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <Th sort={sortBy('order_number')}>N° de commande</Th>
                {/* La réf libre de BMS, juste après le numéro comme là-bas :
                    c'est elle qui dit « Précommande JNr 50ml » là où le numéro
                    ne dit rien. */}
                <Th>Réf fournisseur</Th>
                <Th sort={sortBy('supplier_name')}>Fournisseur</Th>
                <Th>Statut</Th>
                <Th align="right">Lignes</Th>
                <Th align="right" sort={sortBy('qty_expected')}>Attendu</Th>
                <Th align="right" sort={sortBy('qty_received')}>Reçu</Th>
                {/* Le montant donne l'ordre de grandeur de ce qui arrive. « TTC »
                    est écrit : un montant sans son régime se lit de travers. */}
                <Th align="right" sort={sortBy('total_amount')}>Montant TTC</Th>
                <Th sort={sortBy('order_date')}>Date commande</Th>
                <Th sort={sortBy('expected_date')}>Livraison prévue</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr><Td align="center" style={{ padding: 40, color: C.greyT }}>Chargement…</Td></tr>
              )}
              {!loading && orders.length === 0 && (
                <tr><td colSpan={11} style={{ padding: 40, textAlign: 'center', color: C.greyT, fontSize: 14 }}>
                  Aucune commande en attente de réception.
                </td></tr>
              )}
              {!loading && shown.map((o, idx) => {
                const st = STATUS_LABEL[o.status] || { label: o.status, color: C.greyT, bg: C.grey };
                return (
                  <tr key={o.id} onClick={() => onOpen(o.id)}
                    style={{ cursor: 'pointer', background: idx % 2 === 1 ? C.zebra : C.white }}>
                    <Td bold color={C.primary}>{o.order_number}</Td>
                    <Td color={o.bms_supplier_reference ? C.dark : C.greyM}>
                      {o.bms_supplier_reference || '—'}
                    </Td>
                    <Td>{o.supplier_name}</Td>
                    <Td>
                      <Badge color={st.color} bg={st.bg}>{st.label}</Badge>
                    </Td>
                    <Td align="right">{o.nb_lines}</Td>
                    <Td align="right" bold>{o.qty_expected}</Td>
                    <Td align="right" color={o.qty_received > 0 ? C.orange : C.greyM}>{o.qty_received}</Td>
                    <Td align="right">
                      {fmtEur(o.total_amount)}{o.total_amount > 0 && !o.bms_po_id ? ' HT' : ''}
                    </Td>
                    <Td>{fmtDate(o.order_date)}</Td>
                    <Td>{fmtDate(o.expected_date || o.order_date)}</Td>
                    <Td align="right"><Btn small variant="ghost">Ouvrir</Btn></Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/* ─── ÉCRAN 2 — DÉTAIL ──────────────────────────────────── */
function OrderDetail({ token, order, items, onBack, onStart }) {
  // Le lien inverse de celui des factures : ici on veut savoir si la facture est
  // déjà arrivée, et si quelqu'un a commencé à compter avant nous.
  const [fil, setFil] = useState(null);
  useEffect(() => {
    let vivant = true;
    axios.get(`${API_URL}/reception/orders/${order.id}/lifecycle`, authHeaders(token))
      .then((r) => { if (vivant) setFil(r.data); })
      .catch(() => {});
    return () => { vivant = false; };
  }, [order.id, token]);

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1400, margin: '0 auto' }}>
      <Btn variant="ghost" small onClick={onBack} style={{ marginBottom: 16 }}>← Retour</Btn>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start',
        flexWrap: 'wrap', gap: 14, marginBottom: 20 }}>
        <div>
          <h1 style={{ fontSize: 23, fontWeight: 800, color: C.primary, margin: 0 }}>
            {order.order_number}
          </h1>
          <p style={{ color: C.greyT, margin: '4px 0 0', fontSize: 13.5 }}>
            {order.supplier_name} · {items.length} ligne{items.length > 1 ? 's' : ''} ·
            {' '}livraison prévue le {fmtDate(order.expected_date || order.order_date)}
          </p>
        </div>
        {/* Un comptage déjà ouvert se REPREND par ce même bouton (l'ouverture rend
            la session en cours, comptage compris) : il doit le dire, sinon on croit
            en ouvrir un second. */}
        <Btn variant="accent" onClick={onStart}>
          {!fil?.summary.openSession ? 'Réceptionner'
            : fil.summary.openSession.units_counted > 0 ? 'Ouvrir pour valider' : 'Reprendre le comptage'}
        </Btn>
      </div>

      <div style={{ background: C.white, borderRadius: 12, border: `1px solid ${C.greyB}`, overflow: 'hidden' }}>
              {fil && (fil.summary.openSession || fil.documents.length > 0) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
          {fil.summary.openSession && (
            <div style={{ background: C.accentL, border: `1px solid ${C.accent}`, borderRadius: 10,
              padding: '12px 16px', fontSize: 13.5, color: '#7C4A00',
              display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 240 }}>
                Un comptage est <strong>déjà en cours</strong> sur cette commande, commencé le
                {' '}{formatDateUTC(fil.summary.openSession.started_at)} : on le reprend là où il en est,
                rien n'est perdu.
                {fil.summary.openSession.units_counted > 0 && (
                  <>
                    {' '}<strong>{fil.summary.openSession.units_counted} pièce{fil.summary.openSession.units_counted > 1 ? 's' : ''} comptée{fil.summary.openSession.units_counted > 1 ? 's' : ''}</strong>,
                    {' '}dont <strong>{fil.summary.openSession.units_in_stock || 0} déjà en stock</strong>.
                  </>
                )}
              </span>
              <Btn variant="accent" onClick={onStart}>
                {fil.summary.openSession.units_counted > 0
                  ? `Ouvrir pour valider (${fil.summary.openSession.units_counted} comptée${fil.summary.openSession.units_counted > 1 ? 's' : ''}, ${fil.summary.openSession.units_in_stock || 0} en stock)`
                  : 'Reprendre le comptage'}
              </Btn>
            </div>
          )}
          {fil.documents.length > 0 && (
            <div style={{ background: C.greenL, border: `1px solid ${C.green}`, borderRadius: 10,
              padding: '12px 16px', fontSize: 13.5, color: '#14532D' }}>
              Facture déjà rangée :{' '}
              <strong>{fil.documents.map((d) => d.number).join(', ')}</strong>
              {fil.summary.settled ? ' — réglée.' : ' — pas encore réglée.'}
            </div>
          )}
        </div>
      )}

      <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <Th width={116} />
                <Th>Produit</Th>
                <Th>Réf. fournisseur</Th>
                <Th>Emplacement</Th>
                <Th align="right">Boîtes</Th>
                <Th align="right">Par boîte</Th>
                <Th align="right">Total unités</Th>
                <Th align="right">Déjà reçu</Th>
                <Th align="right">Reste</Th>
              </tr>
            </thead>
            <tbody>
              {items.map((it, idx) => (
                <tr key={it.id} style={{ background: idx % 2 === 1 ? C.zebra : C.white }}>
                  <Td><Thumb src={it.image_url} alt={it.name} /></Td>
                  <Td>
                    {it.name}
                  </Td>
                  <Td color={C.greyT}>{it.supplier_sku || it.sku || '—'}</Td>
                  <Td><Location value={it.shelf_location} /></Td>
                  <Td align="right">
                    {it.qty_expected_packs}
                    <Conditionnement
                      packs={it.qty_expected_packs}
                      packSize={it.pack_size}
                      pieces={it.qty_expected}
                    />
                  </Td>
                  <Td align="right" color={it.pack_size > 1 ? C.accent : C.greyM}>
                    {it.pack_size > 1 ? `× ${it.pack_size}` : '—'}
                  </Td>
                  <Td align="right" bold>{it.qty_expected}</Td>
                  <Td align="right" color={it.qty_received > 0 ? C.orange : C.greyM}>{it.qty_received}</Td>
                  <Td align="right" bold color={it.qty_remaining > 0 ? C.dark : C.green}>{it.qty_remaining}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/* ─── ÉCRAN 3 — COMPTAGE ────────────────────────────────── */
/**
 * L'écran de fin d'une réception.
 *
 * Une réception ne se rejoue pas : aucune route BMS ne sait l'annuler. Ce
 * récapitulatif est donc la seule trace immédiate de ce qui est parti, et il
 * doit survivre au rechargement de la commande — c'est pourquoi il vit ici, au
 * niveau de l'app, et non dans l'écran de comptage qui, lui, se démonte.
 */
function RecapScreen({ order, result, onList, onOrder }) {
  const pieces = (result.sent || []).reduce((n, l) => n + l.units, 0);
  const bloc = (titre, couleur, fond, contenu) => (
    <div style={{ marginTop: 14, padding: '12px 16px', borderRadius: 10,
      background: fond, border: `1px solid ${couleur}` }}>
      <div style={{ fontWeight: 700, color: couleur, marginBottom: 6, fontSize: 14 }}>{titre}</div>
      {contenu}
    </div>
  );

  return (
    <div style={{ padding: '24px 32px', maxWidth: 900, margin: '0 auto' }}>
      <h1 style={{ fontSize: 24, fontWeight: 800, color: C.primary, margin: 0 }}>
        Réception terminée
      </h1>
      <p style={{ color: C.greyT, margin: '4px 0 18px', fontSize: 13.5 }}>
        Commande {order.order_number}{order.supplier_name ? ` — ${order.supplier_name}` : ''}
      </p>

      <div style={{ background: C.greenL, border: `1px solid ${C.green}`, borderRadius: 12,
        padding: '18px 22px', fontSize: 16, color: '#14532D' }}>
        <strong>{pieces} pièce{pieces > 1 ? 's' : ''}</strong> enregistrée{pieces > 1 ? 's' : ''} en
        stock, sur {(result.sent || []).length} ligne{(result.sent || []).length > 1 ? 's' : ''}.
        {result.orderCompleted && (
          <div style={{ marginTop: 6, fontSize: 14 }}>
            Plus rien n'est attendu sur cette commande : elle passe en <strong>Terminée</strong>.
          </div>
        )}
      </div>

      {result.notSent?.length > 0 && bloc(
        'Une partie du comptage n\'est pas entrée en stock', C.red, C.redL,
        <>
          <div style={{ fontSize: 13.5, color: '#7F1D1D' }}>
            Ces pièces sont physiquement chez nous et <strong>ne sont pas en stock</strong>.
            À trancher avec un responsable.
          </div>
          <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 13.5 }}>
            {result.notSent.map((n, i) => (
              <li key={i}>
                {n.ref || n.product} — {n.envoyees} sur {n.comptees} comptées,
                <strong> {n.refusees} refusée{n.refusees > 1 ? 's' : ''}</strong>
              </li>
            ))}
          </ul>
        </>,
      )}

      {result.missing?.length > 0 && bloc(
        `${result.missing.length} article(s) manquant(s)`, C.orange, '#FFFBEB',
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13.5 }}>
          {result.missing.map((m, i) => (
            <li key={i}>
              {m.ref || m.product} — {m.units} sur {m.expected} attendues
              {m.motif ? ` · ${MOTIF_RECAP[m.motif] || m.motif}` : ''}
            </li>
          ))}
        </ul>,
      )}

      {result.over?.length > 0 && bloc(
        `${result.over.length} article(s) reçu(s) en trop`, C.red, C.redL,
        <>
          <ul style={{ margin: '0 0 8px', paddingLeft: 18, fontSize: 13.5 }}>
            {result.over.map((o, i) => (
              <li key={i}>{o.ref || o.product} — {o.units} pour {o.expected} attendues (+{o.ecart})</li>
            ))}
          </ul>
          <div style={{ fontSize: 13.5, color: '#7F1D1D' }}>
            <strong>Le surplus n'est pas en stock</strong> tant qu'un responsable n'a pas tranché.
          </div>
        </>,
      )}

      <p style={{ marginTop: 18, fontSize: 13, color: C.greyT }}>
        Un mail récapitulatif est parti si un écart a été constaté. Le détail reste
        consultable depuis Commandes fournisseurs.
      </p>

      <div style={{ display: 'flex', gap: 10, marginTop: 22 }}>
        <Btn onClick={onList}>Retour aux réceptions</Btn>
        <Btn variant="ghost" onClick={onOrder}>Revoir la commande</Btn>
      </div>
    </div>
  );
}

const MOTIF_RECAP = {
  reliquat: 'Reliquat',
  solde: 'Soldé (remboursé)',
  manquant: 'Manquant à réclamer',
  erreur_saisie: 'Erreur de saisie (nous)',
};

/* ─── APP ───────────────────────────────────────────────── */
export default function ReceptionApp() {
  const { token, permissions } = useContext(AuthContext);
  const [view, setView] = useState('list');       // list | detail | counting
  const [orderId, setOrderId] = useState(null);
  // `?order=123` ouvre directement la commande : c'est par là qu'on arrive
  // depuis l'écran des achats, sans avoir à la retrouver dans la liste.
  const [ouvertureDemandee] = useState(() => {
    const p = new URLSearchParams(window.location.search).get('order');
    return p ? parseInt(p, 10) : null;
  });
  const [detail, setDetail] = useState(null);
  const [fin, setFin] = useState(null);   // récapitulatif d'une réception validée
  const [loading, setLoading] = useState(false);

  const canRead = permissions?.reception?.read === true;

  const loadDetail = useCallback((id) => {
    setLoading(true);
    return axios.get(`${API_URL}/reception/orders/${id}`, authHeaders(token))
      .then(r => setDetail(r.data.data))
      .catch(() => setDetail(null))
      .finally(() => setLoading(false));
  }, [token]);


  const openOrder = useCallback((id) => { setOrderId(id); setView('detail'); loadDetail(id); }, [loadDetail]);

  const dejaOuverte = useRef(false);
  useEffect(() => {
    if (ouvertureDemandee && !dejaOuverte.current) {
      dejaOuverte.current = true;
      openOrder(ouvertureDemandee);
    }
  }, [ouvertureDemandee, openOrder]);

  if (permissions && !canRead) {
    return (
      <AppShell currentPath="/reception">
        <div style={{ padding: '40px 32px', color: C.greyT }}>
          Vous n'avez pas accès à l'application Réception. Contactez un administrateur.
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell currentPath="/reception">
      {view === 'list' && <OrdersList token={token} onOpen={openOrder} />}

      {view !== 'list' && loading && (
        <div style={{ padding: 40, color: C.greyT }}>Chargement…</div>
      )}

      {view === 'detail' && !loading && detail && (
        <OrderDetail
          token={token}
          order={detail.order}
          items={detail.items}
          onBack={() => { setView('list'); setDetail(null); }}
          onStart={() => setView('counting')}
        />
      )}

      {view === 'counting' && !loading && detail && (
        <CountingScreen
          token={token}
          order={detail.order}
          items={detail.items}
          onBack={() => setView('detail')}
          onReload={() => loadDetail(orderId)}
          onFinished={(resultat) => { setFin(resultat); setView('done'); }}
        />
      )}

      {/* Le récapitulatif vit ICI, pas dans l'écran de comptage : il doit
          survivre au rechargement de la commande, qui démonte celui-ci. */}
      {view === 'done' && fin && detail && (
        <RecapScreen
          order={detail.order}
          result={fin}
          onList={() => { setFin(null); setDetail(null); setView('list'); }}
          onOrder={() => { setFin(null); setView('detail'); loadDetail(orderId); }}
        />
      )}
    </AppShell>
  );
}
