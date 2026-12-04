import { useCallback, useContext, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import axios from 'axios';
import { AuthContext } from '../context/AuthContext';
import PdaLayout from '../components/pda/PdaLayout';
import { CountingScreen } from '../components/reception/ReceptionCounting';
import { API_URL, C, authHeaders } from '../components/reception/receptionUi';

/**
 * PDA › Réception (/pda/reception, 03/12/2026) : recevoir une commande
 * fournisseur du site à la douchette, à plusieurs. Le comptage est celui du PC
 * (`CountingScreen`, en cartes) : chacun compte SA part de chaque ligne, deux
 * personnes peuvent compter le même produit. « Envoyer mes lignes » fait entrer
 * les pièces au stock tout de suite ; la validation (manquants) se fait au PC.
 * Droit `reception`, comme au PC.
 */
export default function PdaReception() {
  const { token, permissions, isSuperAdmin } = useContext(AuthContext);
  const navigate = useNavigate();
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [search, setSearch] = useState('');
  const [orderId, setOrderId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const canWrite = isSuperAdmin || permissions?.reception?.write === true;

  const loadList = useCallback(() => {
    setLoading(true);
    axios.get(`${API_URL}/reception/orders`, authHeaders(token))
      .then((r) => { setOrders(r.data.data || []); setError(null); })
      .catch((e) => setError(e.response?.data?.error || e.message))
      .finally(() => setLoading(false));
  }, [token]);
  useEffect(() => { loadList(); }, [loadList]);

  // Recharger la commande démonte l'écran de comptage, qui rouvre (rejoint) la
  // réception et reprend les comptages : comme au PC.
  const loadDetail = useCallback((id) => {
    setLoadingDetail(true);
    return axios.get(`${API_URL}/reception/orders/${id}`, authHeaders(token))
      .then((r) => setDetail(r.data.data))
      .catch((e) => { setError(e.response?.data?.error || e.message); setOrderId(null); setDetail(null); })
      .finally(() => setLoadingDetail(false));
  }, [token]);

  const open = (id) => { setOrderId(id); setDetail(null); loadDetail(id); };
  const backToList = () => { setOrderId(null); setDetail(null); loadList(); };

  if (permissions && !canWrite) {
    return (
      <PdaLayout title="Réception" onBack={() => navigate('/pda')} backLabel="Accueil">
        <div style={{ padding: 20, color: C.greyT }}>Il faut le droit Réception (écriture) pour recevoir une commande.</div>
      </PdaLayout>
    );
  }

  if (orderId) {
    return (
      <PdaLayout title="Réception" onBack={backToList} backLabel="Commandes">
        {(loadingDetail || !detail) ? (
          <div style={{ padding: 30, textAlign: 'center', color: C.greyT }}>Chargement…</div>
        ) : (
          <CountingScreen
            pda
            token={token}
            order={detail.order}
            items={detail.items}
            onBack={backToList}
            onReload={() => loadDetail(orderId)}
            onFinished={backToList}
          />
        )}
      </PdaLayout>
    );
  }

  const q = search.trim().toLowerCase();
  const shown = orders.filter((o) => !q
    || [o.order_number, o.supplier_name, o.bms_supplier_reference].some((v) => String(v || '').toLowerCase().includes(q)));

  return (
    <PdaLayout title="Réception" onBack={() => navigate('/pda')} backLabel="Accueil">
      <div style={{ padding: 10 }}>
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="N° de commande ou fournisseur"
          style={{ width: '100%', boxSizing: 'border-box', padding: 12, fontSize: 16, borderRadius: 10,
            border: `1px solid ${C.greyB}`, marginBottom: 10 }} />
        {error && <div style={{ color: C.red, fontWeight: 600, marginBottom: 10 }}>{error}</div>}
        {loading ? (
          <div style={{ padding: 30, textAlign: 'center', color: C.greyT }}>Chargement…</div>
        ) : shown.length === 0 ? (
          <div style={{ padding: 30, textAlign: 'center', color: C.greyM }}>Aucune commande à recevoir.</div>
        ) : shown.map((o) => {
          const reste = Math.max(0, (o.qty_expected || 0) - (o.qty_received || 0));
          return (
            <div key={o.id} onClick={() => open(o.id)} style={{ background: C.white, border: `1px solid ${C.greyB}`,
              borderRadius: 12, padding: 14, marginBottom: 10, cursor: 'pointer' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ fontSize: 16 }}>{o.order_number}</strong>
                {o.reception_open && <span style={{ fontSize: 12, fontWeight: 700, color: '#2563eb' }}>réception en cours</span>}
              </div>
              <div style={{ fontSize: 14, color: C.dark, marginTop: 2 }}>{o.supplier_name}</div>
              {o.bms_supplier_reference && <div style={{ fontSize: 13, color: C.greyT }}>{o.bms_supplier_reference}</div>}
              <div style={{ fontSize: 13, color: C.greyT, marginTop: 4 }}>
                {o.nb_lines} ligne(s) · {reste} pièce(s) attendue(s)
                {o.qty_received > 0 ? ` · ${o.qty_received} déjà reçue(s)` : ''}
              </div>
            </div>
          );
        })}
      </div>
    </PdaLayout>
  );
}
