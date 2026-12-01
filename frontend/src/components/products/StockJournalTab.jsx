import { useEffect, useState } from 'react';
import axios from 'axios';
import { LinkBox } from '../../utils/navHelpers';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000/api';
const PAGE = 100;

// « 2026-11-26 12:34:00 » (heure de Paris, déjà) → « 26/11/26 12:34 ». Jamais new Date().
const fmtAt = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || ''));
  return m ? `${m[3]}/${m[2]}/${m[1].slice(2)} ${m[4]}:${m[5]}` : '-';
};
const num = (v) => (v == null ? '—' : new Intl.NumberFormat('fr-FR').format(v));
const signed = (v) => (v > 0 ? `+${v}` : String(v));

const C = { blue: '#135E84', grey: '#6b7280', line: '#f3f4f6', green: '#166534', red: '#b91c1c', amber: '#92400e' };
const th = { padding: '8px 10px', textAlign: 'left', color: C.grey, fontWeight: 600, whiteSpace: 'nowrap' };
const td = { padding: '7px 10px', verticalAlign: 'top' };
const right = { textAlign: 'right' };
const cardStyle = {
  backgroundColor: '#fff', borderRadius: '12px', boxShadow: '0 2px 8px rgba(0,0,0,0.05)',
  padding: '25px', marginBottom: '30px'
};

const orderLink = (n) => (
  <LinkBox to={`/orders/${n}`} display="inline" style={{ color: C.blue, textDecoration: 'underline' }}>{n}</LinkBox>
);

/** Détail d'une ligne : commande, PO, vague, emballeur… */
const Detail = ({ r }) => {
  const parts = [];
  if (r.kind === 'picking') {
    // Vague d'abord ; chaque commande emballée vient la remplacer.
    const allocs = r.allocations || [];
    const packed = allocs.filter(a => a.packed && !a.returned);
    const waiting = allocs.filter(a => !a.packed && !a.returned);
    const back = allocs.filter(a => a.returned);
    parts.push(`Vague ${r.reference || '?'}`);
    if (packed.length) {
      parts.push(<span key="p">→ {packed.map((a, i) => (
        <span key={a.order_number}>{i > 0 && ', '}{orderLink(a.order_number)}{a.qty > 1 ? ` ×${a.qty}` : ''}</span>
      ))}</span>);
    }
    if (waiting.length) parts.push(<span key="w" style={{ color: C.grey }}>à emballer : {waiting.map(a => a.order_number).join(', ')}</span>);
    if (back.length) parts.push(<span key="b" style={{ color: C.amber }}>remis en rayon : {back.map(a => a.order_number).join(', ')}</span>);
  } else if (r.kind === 'remis_en_rayon') {
    if (r.reference) parts.push(`Vague ${r.reference}`);
    if (r.order_number) parts.push(<span key="o">Commande {orderLink(r.order_number)}</span>);
  } else if (r.kind === 'reception') {
    parts.push(r.purchase_order_id
      ? <LinkBox key="po" to={`/purchases/commandes?order=${r.purchase_order_id}`} display="inline" style={{ color: C.blue, textDecoration: 'underline' }}>PO {r.reference}</LinkBox>
      : (r.reference ? `PO ${r.reference}` : 'Réception'));
    if (r.supplier) parts.push(r.supplier);
  } else if (r.kind === 'retour') {
    if (r.reference) parts.push(`Retour n°${r.reference}`);
    if (r.order_number) parts.push(<span key="o">cmd {orderLink(r.order_number)}</span>);
  } else if (r.kind === 'prelevement' || r.kind === 'transfert') {
    parts.push(r.comment || (r.reference ? `n°${r.reference}` : ''));
  } else if (r.order_number) {
    parts.push(<span key="o">Commande {orderLink(r.order_number)}</span>);
    if (r.wave_number) parts.push(`vague ${r.wave_number}`);
    if (r.packer) parts.push(`emballé par ${r.packer}`);
  } else if (r.comment) {
    parts.push(r.comment);
  }
  const shown = parts.filter(Boolean);
  return shown.map((p, i) => <span key={i}>{i > 0 && <span style={{ color: C.grey }}> · </span>}{p}</span>);
};

/**
 * Onglet « Mouvements de stock » de la fiche produit. Une déclinaison à la
 * fois : sur un produit variable, on la choisit d'abord.
 *   Physique : ce qui est dans l'entrepôt (baisse au prélèvement / à l'expédition).
 *   Réservé  : commandes payées pas encore prélevées.
 *   Disponible = physique − réservé : ce qui se vend.
 */
export default function StockJournalTab({ productId }) {
  const [variation, setVariation] = useState(null);
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState(null);
  const [physicalOnly, setPhysicalOnly] = useState(false);

  const load = async (offset = 0) => {
    if (offset === 0) setLoading(true); else setMore(true);
    setError(null);
    try {
      const res = await axios.get(`${API_URL}/products/${productId}/stock-journal`, {
        params: { ...(variation ? { variation } : {}), limit: PAGE, offset }
      });
      const d = res.data.data;
      setData(d);
      setRows(prev => (offset === 0 ? d.rows : [...prev, ...d.rows]));
    } catch (e) {
      setError(e.response?.data?.error || 'Impossible de charger le journal.');
    } finally {
      setLoading(false);
      setMore(false);
    }
  };

  useEffect(() => { load(0); }, [productId, variation]); // eslint-disable-line react-hooks/exhaustive-deps

  const isVariable = data?.product_type === 'variable';
  const selected = data?.variations?.find(v => v.wp_product_id === data?.selected) || null;
  const shownRows = physicalOnly ? rows.filter(r => r.src === 'mv') : rows;
  const sinceLabel = data?.since ? fmtAt(data.since) : null;

  return (
    <div style={cardStyle}>
      <h2 style={{ marginTop: 0, color: '#333', fontSize: '18px' }}>Mouvements de stock</h2>
      <p style={{ marginTop: 0, color: C.grey, fontSize: '12px', lineHeight: 1.5 }}>
        <b>Physique</b> : ce qui est dans l'entrepôt, il baisse quand l'article est prélevé.
        {' '}<b>Réservé</b> : commandes payées pas encore prélevées.
        {' '}<b>Disponible</b> : physique − réservé, ce qui se vend.
        {sinceLabel
          ? <> Réservé et disponible suivis depuis le {sinceLabel}.</>
          : <> Réservé et disponible : pas encore suivis.</>}
        {' '}Historique depuis le 13/10/2025 (mise en service de BMS).
      </p>
      {error && <p style={{ color: C.amber, fontSize: '13px' }}>{error}</p>}

      {loading && !data ? (
        <p style={{ color: C.grey, fontSize: '13px' }}>Chargement…</p>
      ) : data && (
        <>
          {isVariable && (
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: '#374151', marginBottom: 6 }}>
                Choisir une déclinaison
              </div>
              <div style={{ maxHeight: 280, overflowY: 'auto', border: '1px solid #e5e7eb', borderRadius: 8 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead style={{ position: 'sticky', top: 0, background: '#f9fafb' }}>
                    <tr>
                      <th style={th}>Déclinaison</th>
                      <th style={th}>SKU</th>
                      <th style={{ ...th, ...right }}>Physique</th>
                      <th style={{ ...th, ...right }}>Réservé</th>
                      <th style={{ ...th, ...right }}>Disponible</th>
                      <th style={th}>Dernier mouvement</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.variations.map(v => {
                      const on = v.wp_product_id === data.selected;
                      return (
                        <tr key={v.wp_product_id} onClick={() => setVariation(v.wp_product_id)}
                            style={{ borderTop: `1px solid ${C.line}`, cursor: 'pointer', background: on ? '#e0f2fe' : undefined }}>
                          <td style={{ ...td, fontWeight: on ? 600 : 400 }}>
                            {v.title}
                            {v.status !== 'publish' && <span style={{ marginLeft: 6, fontSize: 11, color: C.grey }}>({v.status})</span>}
                          </td>
                          <td style={{ ...td, fontFamily: 'monospace', color: C.grey }}>{v.sku}</td>
                          <td style={{ ...td, ...right }}>{num(v.physical)}</td>
                          <td style={{ ...td, ...right }}>{num(v.reserved)}</td>
                          <td style={{ ...td, ...right, fontWeight: 600 }}>{num(v.available)}</td>
                          <td style={{ ...td, color: C.grey }}>{v.last_movement_at ? fmtAt(v.last_movement_at) : '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {!selected ? (
            <p style={{ color: C.grey, fontSize: 13 }}>
              {isVariable ? 'Cliquez sur une déclinaison pour voir son journal.' : 'Aucun mouvement.'}
            </p>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
                {[['Physique', selected.physical], ['Réservé', selected.reserved], ['Disponible', selected.available]].map(([k, v]) => (
                  <div key={k} style={{ padding: '8px 14px', border: '1px solid #e5e7eb', borderRadius: 8, minWidth: 90 }}>
                    <div style={{ fontSize: 11, color: C.grey }}>{k}</div>
                    <div style={{ fontSize: 18, fontWeight: 700, color: '#111' }}>{num(v)}</div>
                  </div>
                ))}
                <label style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: C.grey, cursor: 'pointer' }}>
                  <input type="checkbox" checked={physicalOnly} onChange={e => setPhysicalOnly(e.target.checked)} />
                  Mouvements physiques seulement
                </label>
              </div>

              {shownRows.length === 0 ? (
                <p style={{ color: C.grey, fontSize: 13 }}>Aucun mouvement enregistré.</p>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid #e5e7eb' }}>
                        <th style={th}>Date</th>
                        <th style={th}>Mouvement</th>
                        <th style={{ ...th, ...right }}>Qté</th>
                        <th style={{ ...th, ...right }}>Physique</th>
                        <th style={{ ...th, ...right }}>Réservé</th>
                        <th style={{ ...th, ...right }}>Disponible</th>
                        <th style={th}>Personne</th>
                        <th style={th}>Détail</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shownRows.map(r => {
                        const res = r.src === 'res';
                        const warn = r.kind === 'expediee_sans_mouvement' || r.kind === 'forcage';
                        return (
                          <tr key={`${r.src}-${r.id}`} style={{ borderBottom: `1px solid ${C.line}`, background: res ? '#fafafa' : undefined }}>
                            <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmtAt(r.at)}</td>
                            <td style={{ ...td, color: warn ? C.amber : res ? C.grey : '#111', fontStyle: res ? 'italic' : 'normal' }}>{r.label}</td>
                            <td style={{ ...td, ...right, fontWeight: 600, color: r.qty > 0 ? C.green : C.red }}>{signed(r.qty)}</td>
                            <td style={{ ...td, ...right }}>{num(r.physical)}</td>
                            <td style={{ ...td, ...right }}>{num(r.reserved)}</td>
                            <td style={{ ...td, ...right, fontWeight: 600 }}>{num(r.available)}</td>
                            <td style={td}>{r.picker || r.person || '—'}</td>
                            <td style={td}><Detail r={r} /></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {rows.length < (data.total || 0) && (
                <button type="button" onClick={() => load(rows.length)} disabled={more}
                        style={{ marginTop: 12, padding: '7px 14px', borderRadius: 6, border: '1px solid #d1d5db', background: '#fff', cursor: 'pointer' }}>
                  {more ? 'Chargement…' : `Voir plus (${rows.length} / ${data.total})`}
                </button>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
