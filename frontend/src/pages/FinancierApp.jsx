import { useState, useEffect, useRef, useCallback, useContext } from 'react';
import { AuthContext } from '../context/AuthContext';
import axios from 'axios';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import AppShell from '../components/AppShell';
import { Stats as RapportIcon } from '../components/AppIcons';
import { LinkBox } from '../utils/navHelpers';
import { getCountryLabel, getCountryName } from '../utils/countries';

const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:3000/api/auth').replace('/auth', '');

/* ─── PALETTE ───────────────────────────────────────────── */
const C = {
  orange: '#E28F00', jaune: '#F6C613', rouge: '#DE2020',
  vert: '#4AB866', bleu: '#0071EB', saphir: '#135E84',
  saphirF: '#003A56', grisTL: '#F2F6F8', grisCL: '#E2E2E2',
  grisM: '#8A99A4', gris: '#697485', grisF: '#626E85',
  grisTF: '#2a2e38', blanc: '#FFFFFF', violet: '#9B59B6',
};

/* ─── UTILS ─────────────────────────────────────────────── */
// Séparateur de milliers explicite (espace insécable U+00A0). On n'utilise PAS
// Intl.NumberFormat('fr-FR') car il regroupe avec une espace fine insécable (U+202F)
// mal rendue par certaines polices → chiffres collés (« 1487645 »).
const fmt = (n) => {
  const rounded = Math.round(n || 0);
  const neg = rounded < 0;
  const digits = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return (neg ? '-' : '') + digits;
};
const fmtEur = (n) => fmt(n) + ' €';
const fmtPct = (n) => (n || 0).toFixed(1) + ' %';

function getDateRange(period) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  if (period === 'today') {
    const s = fmt(now);
    return { dateFrom: s, dateTo: s };
  }
  if (period === 'week') {
    const day = now.getDay() || 7;
    const mon = new Date(now); mon.setDate(now.getDate() - day + 1);
    return { dateFrom: fmt(mon), dateTo: fmt(now) };
  }
  if (period === 'month') {
    const first = new Date(now.getFullYear(), now.getMonth(), 1);
    return { dateFrom: fmt(first), dateTo: fmt(now) };
  }
  if (period === 'year') {
    const first = new Date(now.getFullYear(), 0, 1);
    return { dateFrom: fmt(first), dateTo: fmt(now) };
  }
  if (period === 'yesterday') {
    const d = new Date(now); d.setDate(d.getDate() - 1);
    return { dateFrom: fmt(d), dateTo: fmt(d) };
  }
  if (period === 'last_week') {
    const day = now.getDay() || 7;
    const mon = new Date(now); mon.setDate(now.getDate() - day - 6);
    const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
    return { dateFrom: fmt(mon), dateTo: fmt(sun) };
  }
  if (period === 'last_month') {
    const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const last  = new Date(now.getFullYear(), now.getMonth(), 0);
    return { dateFrom: fmt(first), dateTo: fmt(last) };
  }
  if (period === 'last_year') {
    const y = now.getFullYear() - 1;
    return { dateFrom: `${y}-01-01`, dateTo: `${y}-12-31` };
  }
  if (period === 'last_7')   { const d = new Date(now); d.setDate(d.getDate() - 6);  return { dateFrom: fmt(d), dateTo: fmt(now) }; }
  if (period === 'last_30')  { const d = new Date(now); d.setDate(d.getDate() - 29); return { dateFrom: fmt(d), dateTo: fmt(now) }; }
  if (period === 'last_60')  { const d = new Date(now); d.setDate(d.getDate() - 59); return { dateFrom: fmt(d), dateTo: fmt(now) }; }
  if (period === 'last_90')  { const d = new Date(now); d.setDate(d.getDate() - 89); return { dateFrom: fmt(d), dateTo: fmt(now) }; }
  if (period === 'last_365') { const d = new Date(now); d.setDate(d.getDate() - 364); return { dateFrom: fmt(d), dateTo: fmt(now) }; }
  return null;
}

// Retourne la plage de comparaison (période précédente équivalente) pour les 4 tranches prédéfinies.
// Pour "ce mois" au 13 juillet → 1er–13 juin (même nb de jours).
function getComparisonRange(period) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  // Comparaison « pro rata temporis » : on coupe le dernier jour de la période précédente
  // à l'heure actuelle, pour ne pas comparer une journée en cours à une journée complète.
  // Le backend détecte l'horaire dans dateTo et n'ajoute pas « 23:59:59 » dans ce cas.
  const nowTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const fmtNow = (d) => `${fmt(d)} ${nowTime}`;

  if (period === 'today') {
    const d = new Date(now); d.setDate(d.getDate() - 1);
    return { dateFrom: fmt(d), dateTo: fmtNow(d) };
  }
  if (period === 'week') {
    // Même nb de jours, semaine précédente (lun → aujourd'hui -7j)
    const day = now.getDay() || 7;
    const mon = new Date(now); mon.setDate(now.getDate() - day + 1);
    const prevMon = new Date(mon); prevMon.setDate(mon.getDate() - 7);
    const prevEnd = new Date(now); prevEnd.setDate(now.getDate() - 7);
    return { dateFrom: fmt(prevMon), dateTo: fmtNow(prevEnd) };
  }
  if (period === 'month') {
    // 1er du mois précédent → même numéro de jour du mois précédent
    const dayOfMonth = now.getDate();
    const lastDayOfPrevMonth = new Date(now.getFullYear(), now.getMonth(), 0).getDate();
    const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevEnd = new Date(now.getFullYear(), now.getMonth() - 1, Math.min(dayOfMonth, lastDayOfPrevMonth));
    return { dateFrom: fmt(prevStart), dateTo: fmtNow(prevEnd) };
  }
  if (period === 'year') {
    // 1er jan année précédente → même jour/mois année précédente
    const prevYear = now.getFullYear() - 1;
    const prevEnd = new Date(prevYear, now.getMonth(), now.getDate());
    if (prevEnd.getMonth() !== now.getMonth()) prevEnd.setDate(0); // gère 29 fév → 28 fév
    return { dateFrom: `${prevYear}-01-01`, dateTo: fmtNow(prevEnd) };
  }
  return null;
}

/* ─── SPARKLINE ─────────────────────────────────────────── */
function Sparkline({ data, color, width = 80, height = 36 }) {
  if (!data || data.length < 2) return null;
  const min = Math.min(...data), max = Math.max(...data);
  const range = max - min || 1;
  const pts = data.map((v, i) => [
    (i / (data.length - 1)) * width,
    height - ((v - min) / range) * (height - 4) - 2,
  ]);
  const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
  const area = path + ` L${width},${height} L0,${height} Z`;
  const gradId = `sg${color.replace('#', '')}`;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ overflow: 'visible' }}>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.18" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradId})`} />
      <path d={path} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* ─── KPI CARD ───────────────────────────────────────────── */
function KpiCard({ label, value, unit, color, sparkData, href, delta, fmtAbs, onSelect }) {
  const [hovered, setHovered] = useState(false);
  return (
    <div
      onClick={onSelect}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title="Voir l'évolution mensuelle"
      style={{
        background: C.blanc, borderRadius: 14,
        padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 8,
        boxShadow: hovered
          ? '0 4px 18px rgba(0,0,0,0.11), 0 0 0 1px rgba(0,0,0,0.06)'
          : '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)',
        borderTop: `3px solid ${color}`,
        transition: 'box-shadow 0.2s, transform 0.15s',
        transform: hovered ? 'translateY(-2px)' : 'none',
        minWidth: 0,
        textDecoration: 'none',
        cursor: 'pointer',
      }}
    >
      <span style={{ fontSize: 11, fontWeight: 700, color: C.grisM, letterSpacing: '0.06em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: 5 }}>
        {label}
        <span style={{ fontSize: 11, color: hovered ? color : C.grisM, transition: 'color 0.15s' }}>📈</span>
        {href && (
          <a
            href={href} target="_blank" rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title="Voir les commandes (nouvel onglet)"
            style={{ marginLeft: 'auto', fontSize: 12, color: hovered ? color : C.grisM, textDecoration: 'none', transition: 'color 0.15s' }}
          >↗</a>
        )}
      </span>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <span style={{ fontSize: 26, fontWeight: 800, color: hovered ? color : C.grisTF, letterSpacing: '-0.5px', transition: 'color 0.15s' }}>{value}</span>
          {unit && <span style={{ fontSize: 14, fontWeight: 600, color: C.grisM, marginLeft: 4 }}>{unit}</span>}
        </div>
        {sparkData && <Sparkline data={sparkData} color={color} />}
      </div>
      {delta != null && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: delta.pct >= 0 ? C.vert : C.rouge }}>
            {delta.pct >= 0 ? '↑' : '↓'} {Math.abs(delta.pct).toFixed(1)}%
          </span>
          {fmtAbs && (
            <span style={{ fontSize: 12, fontWeight: 600, color: delta.pct >= 0 ? C.vert : C.rouge }}>
              · {fmtAbs(delta.abs)}
            </span>
          )}
          <span style={{ fontSize: 11, color: C.grisM, fontWeight: 500 }}>vs période préc.</span>
        </div>
      )}
    </div>
  );
}

/* ─── METRIC MODAL (évolution mensuelle) ─────────────────── */
const monthLabel = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('fr-FR', { month: 'short', year: '2-digit' });
};

// Graphique linéaire générique : une série de points { month, value } sur 12 mois.
function MonthlyChart({ points, color, unit }) {
  const svgRef = useRef(null);
  const [hover, setHover] = useState(null);
  const W = 1000, H = 300, PL = 64, PR = 20, PT = 20, PB = 40;
  const cW = W - PL - PR, cH = H - PT - PB;

  if (!points || points.length === 0) return (
    <div style={{ height: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.grisM }}>
      Aucune donnée
    </div>
  );

  const values = points.map(p => p.value);
  let lo = Math.min(0, ...values);
  let hi = Math.max(0, ...values);
  if (lo === hi) hi = lo + 1;
  const span = hi - lo;
  hi += span * 0.08;
  if (lo < 0) lo -= span * 0.08;

  const toX = (i) => PL + (i / Math.max(points.length - 1, 1)) * cW;
  const toY = (v) => PT + cH - ((v - lo) / (hi - lo)) * cH;

  const compact = (v) => {
    if (unit === 'pct') return v.toFixed(0) + '%';
    if (Math.abs(v) >= 1000) return Math.round(v / 1000) + 'k';
    return String(Math.round(v));
  };
  const full = (v) => unit === 'pct' ? fmtPct(v) : unit === 'eur' ? fmtEur(v) : fmt(v);

  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.value).toFixed(1)}`).join(' ');
  const area = line + ` L${toX(points.length - 1).toFixed(1)},${PT + cH} L${PL},${PT + cH} Z`;
  const gradId = `mg${color.replace('#', '')}`;

  const handleMove = (e) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const x = (clientX - rect.left) / rect.width * W;
    const idx = Math.round((x - PL) / cW * (points.length - 1));
    if (idx >= 0 && idx < points.length) setHover(idx);
  };

  const zeroY = lo < 0 ? toY(0) : null;

  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        style={{ width: '100%', height: 'auto', display: 'block', userSelect: 'none' }}
        onMouseMove={handleMove}
        onTouchMove={handleMove}
        onMouseLeave={() => setHover(null)}
        onTouchEnd={() => setHover(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.20" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Grille horizontale */}
        {Array.from({ length: 6 }, (_, i) => {
          const y = PT + (i / 5) * cH;
          const val = hi - (i / 5) * (hi - lo);
          return (
            <g key={i}>
              <line x1={PL} y1={y} x2={W - PR} y2={y} stroke={C.grisCL} strokeWidth="1" />
              <text x={PL - 8} y={y + 4} textAnchor="end" fontSize="12" fill={C.grisM} fontFamily="Lato, sans-serif">
                {compact(val)}
              </text>
            </g>
          );
        })}

        {/* Ligne du zéro (si valeurs négatives) */}
        {zeroY != null && (
          <line x1={PL} y1={zeroY} x2={W - PR} y2={zeroY} stroke={C.grisM} strokeWidth="1.2" strokeDasharray="2 3" />
        )}

        {/* Labels X (mois) */}
        {points.map((p, i) => (
          <text key={i} x={toX(i)} y={H - 10} textAnchor="middle" fontSize="12" fill={C.grisM} fontFamily="Lato, sans-serif">
            {monthLabel(p.month)}
          </text>
        ))}

        <path d={area} fill={`url(#${gradId})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />

        {/* Points */}
        {points.map((p, i) => (
          <circle key={i} cx={toX(i)} cy={toY(p.value)} r={hover === i ? 5 : 3} fill={C.blanc} stroke={color} strokeWidth="2" />
        ))}

        {/* Hover */}
        {hover !== null && (
          <line x1={toX(hover)} y1={PT} x2={toX(hover)} y2={PT + cH} stroke={C.grisCL} strokeWidth="1.5" strokeDasharray="4 3" />
        )}
      </svg>

      {hover !== null && (
        <div style={{
          position: 'absolute', top: 8, left: '50%', transform: 'translateX(-50%)',
          background: C.blanc, border: `1px solid ${C.grisCL}`,
          borderRadius: 10, padding: '8px 14px', pointerEvents: 'none',
          boxShadow: '0 4px 16px rgba(0,0,0,0.10)',
          display: 'flex', gap: 12, alignItems: 'center', fontSize: 13, whiteSpace: 'nowrap',
        }}>
          <span style={{ color: C.grisM, fontWeight: 500 }}>{monthLabel(points[hover].month)}</span>
          <span style={{ color, fontWeight: 700 }}>{full(points[hover].value)}</span>
        </div>
      )}
    </div>
  );
}

function MetricModal({ metric, data, loading, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const points = (data || []).map(d => ({ month: d.month, value: metric.getValue(d.kpis) }));
  const values = points.map(p => p.value);
  const last = values.length ? values[values.length - 1] : null;
  const avg = values.length ? values.reduce((s, v) => s + v, 0) / values.length : null;
  const best = values.length ? Math.max(...values) : null;
  const worst = values.length ? Math.min(...values) : null;
  const full = (v) => v == null ? '—' : metric.unit === 'pct' ? fmtPct(v) : metric.unit === 'eur' ? fmtEur(v) : fmt(v);

  const Stat = ({ label, value }) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: 11, fontWeight: 700, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</span>
      <span style={{ fontSize: 18, fontWeight: 800, color: C.grisTF }}>{value}</span>
    </div>
  );

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(20,30,40,0.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
        animation: 'fadeIn 0.15s ease',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: C.blanc, borderRadius: 16, width: 'min(920px, 100%)', maxHeight: '90vh',
          overflowY: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,0.30)', borderTop: `4px solid ${metric.color}`,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', padding: '22px 26px 0' }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 800, color: C.grisTF, fontFamily: "'Tilt Warp', cursive" }}>{metric.label}</div>
            <div style={{ fontSize: 13, color: C.grisM, marginTop: 2 }}>Évolution mois par mois (12 derniers mois)</div>
          </div>
          <button
            onClick={onClose}
            style={{ background: C.grisTL, border: 'none', borderRadius: 8, width: 32, height: 32, fontSize: 18, cursor: 'pointer', color: C.grisF, lineHeight: 1 }}
            title="Fermer (Échap)"
          >×</button>
        </div>

        <div style={{ padding: '18px 26px 26px' }}>
          {loading ? (
            <div style={{ height: 260, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.grisM, animation: 'pulse 1.5s ease-in-out infinite' }}>
              Chargement…
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap', marginBottom: 18 }}>
                <Stat label="Dernier mois" value={full(last)} />
                <Stat label="Moyenne" value={full(avg)} />
                <Stat label="Meilleur mois" value={full(best)} />
                <Stat label="Plus bas" value={full(worst)} />
              </div>
              <MonthlyChart points={points} color={metric.color} unit={metric.unit} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ─── MAIN CHART ─────────────────────────────────────────── */
function MainChart({ series, prevSeries, granularity }) {
  const svgRef = useRef(null);
  const [hover, setHover] = useState(null);
  const W = 1600, H = 240, PL = 72, PR = 16, PT = 16, PB = 40;
  const cW = W - PL - PR, cH = H - PT - PB;

  if (!series || series.length === 0) return (
    <div style={{ height: 80, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.grisM }}>
      Aucune donnée
    </div>
  );

  const allValues = [
    ...series.map(p => p.ca_ht),
    ...(prevSeries || []).map(p => p.ca_ht),
    1,
  ];
  const maxCA = Math.max(...allValues);
  const maxY = Math.ceil(maxCA / 1000) * 1000 || 1000;

  const toX = (i, len) => PL + (i / Math.max(len - 1, 1)) * cW;
  const toY = (v) => PT + cH - (v / maxY) * cH;

  const caPath = series.map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i, series.length).toFixed(1)},${toY(p.ca_ht).toFixed(1)}`).join(' ');
  const caArea = caPath + ` L${toX(series.length - 1, series.length)},${PT + cH} L${PL},${PT + cH} Z`;

  // Courbe période précédente — alignée par index (même position relative sur l'axe X)
  const prevPath = prevSeries && prevSeries.length > 0
    ? prevSeries.map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i, prevSeries.length).toFixed(1)},${toY(p.ca_ht).toFixed(1)}`).join(' ')
    : null;

  const handleMove = useCallback((e) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const x = (clientX - rect.left) / rect.width * W;
    const idx = Math.round((x - PL) / cW * (series.length - 1));
    if (idx >= 0 && idx < series.length) setHover(idx);
  }, [series.length]);

  const formatPeriodLabel = (p) => {
    if (!p) return '';
    const s = typeof p === 'string' ? p : p.toISOString();
    const [datePart, timePart] = s.split('T');
    const [year, month, day] = datePart.split('-').map(Number);
    if (granularity === 'quarter' || granularity === 'hour') {
      const [h, m] = (timePart || '00:00').split(':');
      return `${h}:${m}`;
    }
    if (granularity === 'month') {
      const d = new Date(year, month - 1, day);
      return d.toLocaleDateString('fr-FR', { month: 'short', year: '2-digit' });
    }
    const d = new Date(year, month - 1, day);
    return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  };

  const prevHoverVal = prevSeries && hover !== null ? prevSeries[Math.round(hover / (series.length - 1) * (prevSeries.length - 1))]?.ca_ht : null;

  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        style={{ width: '100%', height: 'auto', display: 'block', userSelect: 'none' }}
        onMouseMove={handleMove}
        onTouchMove={handleMove}
        onMouseLeave={() => setHover(null)}
        onTouchEnd={() => setHover(null)}
      >
        <defs>
          <linearGradient id="caGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={C.saphir} stopOpacity="0.18" />
            <stop offset="100%" stopColor={C.saphir} stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Grille */}
        {Array.from({ length: 6 }, (_, i) => {
          const y = PT + (i / 5) * cH;
          const val = Math.round(maxY * (1 - i / 5));
          return (
            <g key={i}>
              <line x1={PL} y1={y} x2={W - PR} y2={y} stroke={C.grisCL} strokeWidth="1" />
              <text x={PL - 8} y={y + 4} textAnchor="end" fontSize="11" fill={C.grisM} fontFamily="Lato, sans-serif">
                {val >= 1000 ? (val / 1000) + 'k' : val}
              </text>
            </g>
          );
        })}

        {/* Labels X */}
        {series.map((p, i) => {
          const every = Math.ceil(series.length / 8);
          if (i % every !== 0 && i !== series.length - 1) return null;
          return (
            <text key={i} x={toX(i, series.length)} y={H - 8} textAnchor="middle" fontSize="11" fill={C.grisM} fontFamily="Lato, sans-serif">
              {formatPeriodLabel(p.period)}
            </text>
          );
        })}

        {/* Courbe période précédente (derrière) */}
        {prevPath && (
          <path d={prevPath} fill="none" stroke={C.orange} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" strokeDasharray="6 4" opacity="0.7" />
        )}

        {/* Area + courbe période courante */}
        <path d={caArea} fill="url(#caGrad)" />
        <path d={caPath} fill="none" stroke={C.saphir} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />

        {/* Hover */}
        {hover !== null && (
          <g>
            <line x1={toX(hover, series.length)} y1={PT} x2={toX(hover, series.length)} y2={PT + cH} stroke={C.grisCL} strokeWidth="1.5" strokeDasharray="4 3" />
            <circle cx={toX(hover, series.length)} cy={toY(series[hover].ca_ht)} r="5" fill={C.blanc} stroke={C.saphir} strokeWidth="2.5" />
          </g>
        )}
      </svg>

      {hover !== null && (
        <div style={{
          position: 'absolute', top: 8, left: '50%', transform: 'translateX(-50%)',
          background: C.blanc, border: `1px solid ${C.grisCL}`,
          borderRadius: 10, padding: '8px 14px', pointerEvents: 'none',
          boxShadow: '0 4px 16px rgba(0,0,0,0.10)',
          display: 'flex', gap: 16, alignItems: 'center', fontSize: 13,
          whiteSpace: 'nowrap',
        }}>
          <span style={{ color: C.grisM, fontWeight: 500 }}>{formatPeriodLabel(series[hover].period)}</span>
          <span><span style={{ color: C.saphir, fontWeight: 700 }}>CA HT </span><span style={{ fontWeight: 600 }}>{fmtEur(series[hover].ca_ht)}</span></span>
          {prevHoverVal != null && (
            <span><span style={{ color: C.orange, fontWeight: 700 }}>Préc. </span><span style={{ fontWeight: 600 }}>{fmtEur(prevHoverVal)}</span></span>
          )}
        </div>
      )}
    </div>
  );
}

/* ─── COST BAR ───────────────────────────────────────────── */
function CostBar({ label, value, total, color }) {
  const pct = total > 0 ? (value / total * 100) : 0;
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: C.grisF }}>{label}</span>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: C.grisTF }}>{fmtEur(value)}</span>
          <span style={{ fontSize: 12, color: C.grisM, minWidth: 36, textAlign: 'right' }}>{pct.toFixed(1)}%</span>
        </div>
      </div>
      <div style={{ height: 6, background: C.grisTL, borderRadius: 99, overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${Math.min(pct, 100)}%`, background: color, borderRadius: 99, transition: 'width 0.7s cubic-bezier(0.34,1.56,0.64,1)' }} />
      </div>
    </div>
  );
}

/* ─── SIDEBAR ────────────────────────────────────────────── */
/* ─── TABLE TOTAL PAR PAYS ───────────────────────────────── */
function CountryTable({ rows }) {
  if (!rows || rows.length === 0) {
    return <div style={{ fontSize: 13, color: C.grisM, padding: '8px 0' }}>Aucune commande sur la période.</div>;
  }
  const totalTtc = rows.reduce((s, r) => s + (r.ca_ttc_brut || 0), 0);
  const totalHt = rows.reduce((s, r) => s + (r.ca_ht || 0), 0);
  const totalOrders = rows.reduce((s, r) => s + (r.orders_count || 0), 0);
  const totalPanier = totalOrders > 0 ? totalHt / totalOrders : 0;

  const th = { fontSize: 11, fontWeight: 700, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.04em', padding: '0 0 8px', borderBottom: `2px solid ${C.grisCL}` };
  const td = { fontSize: 13, color: C.grisF, fontWeight: 600, padding: '9px 0', borderBottom: `1px solid ${C.grisTL}` };

  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={{ ...th, textAlign: 'left' }}>Pays</th>
            <th style={{ ...th, textAlign: 'right' }}>Commandes</th>
            <th style={{ ...th, textAlign: 'right' }}>CA TTC</th>
            <th style={{ ...th, textAlign: 'right' }}>CA HT</th>
            <th style={{ ...th, textAlign: 'right' }}>Panier&nbsp;moyen&nbsp;HT</th>
            <th style={{ ...th, textAlign: 'right' }}>%&nbsp;CA&nbsp;HT</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const pct = totalHt > 0 ? (r.ca_ht / totalHt * 100) : 0;
            return (
              <tr key={r.country_code}>
                <td style={{ ...td, textAlign: 'left' }}>{r.country_code === '??' ? '🏳️ Inconnu' : getCountryLabel(r.country_code)}</td>
                <td style={{ ...td, textAlign: 'right' }}>{fmt(r.orders_count)}</td>
                <td style={{ ...td, textAlign: 'right' }}>{fmtEur(r.ca_ttc_brut)}</td>
                <td style={{ ...td, textAlign: 'right', fontWeight: 700, color: C.saphir }}>{fmtEur(r.ca_ht)}</td>
                <td style={{ ...td, textAlign: 'right', color: C.grisF }}>{fmtEur(r.panier_moyen_ht)}</td>
                <td style={{ ...td, textAlign: 'right', color: C.grisM }}>{pct.toFixed(1)}%</td>
              </tr>
            );
          })}
          <tr>
            <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'left' }}>Total</td>
            <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmt(totalOrders)}</td>
            <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmtEur(totalTtc)}</td>
            <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.saphir, textAlign: 'right' }}>{fmtEur(totalHt)}</td>
            <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmtEur(totalPanier)}</td>
            <td style={{ ...td, borderBottom: 'none', textAlign: 'right' }}></td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/* ─── DÉCLARATION COMPTABLE ──────────────────────────────── */
// Nom du pays SANS drapeau : la police standard jsPDF ne rend pas les emojis
// (ils apparaissent en caractères parasites dans le PDF).
const countryName = (code) => (code === '??' ? 'Inconnu' : getCountryName(code));

// Construit et télécharge le PDF de la déclaration comptable.
// detailed=true : détail par pays (paysage, 9 colonnes). detailed=false : totaux seuls (portrait).
function exportComptablePDF({ rows, totals, verification, periodLabel, range, detailed = true }) {
  const doc = new jsPDF({ orientation: detailed ? 'landscape' : 'portrait' });
  const pageWidth = doc.internal.pageSize.getWidth();
  let y = 18;

  doc.setFontSize(18);
  doc.setTextColor(19, 94, 132);
  doc.text('Déclaration comptable — YouVape', pageWidth / 2, y, { align: 'center' });
  y += 8;

  doc.setFontSize(10);
  doc.setTextColor(100);
  // Police PDF standard (WinAnsi) : remplacer la flèche → (hors jeu) par un tiret.
  const periodLabelPdf = String(periodLabel).replace(/→/g, '-');
  doc.text(`Période : ${periodLabelPdf}`, pageWidth / 2, y, { align: 'center' });
  y += 5;
  doc.text(`Généré le ${new Date().toLocaleDateString('fr-FR')} à ${new Date().toLocaleTimeString('fr-FR')}`, pageWidth / 2, y, { align: 'center' });
  y += 12;

  // Récapitulatif global en CASCADE : ventes − avoirs = à déclarer.
  // Format attendu par un comptable : l'écart entre le brut et le net est une LIGNE
  // explicite (et non une soustraction à refaire), et le total porte le libellé qui
  // dit sans ambiguïté quelle ligne se reporte sur la déclaration de TVA.
  doc.setFontSize(13);
  doc.setTextColor(0);
  doc.text('Totaux', 14, y);
  y += 4;
  autoTable(doc, {
    startY: y,
    head: [['', 'CA TTC', 'CA HT', 'TVA collectée']],
    body: [
      ['Ventes de la période', fmtEur(totals.ca_ttc_brut), fmtEur(totals.ca_ht_brut), fmtEur(totals.tva_brut)],
      ['Remboursements / avoirs',
        '- ' + fmtEur(totals.remboursements_ttc),
        '- ' + fmtEur(totals.remboursements_ht),
        '- ' + fmtEur(totals.remboursements_tva)],
      ['A declarer', fmtEur(totals.ca_ttc_net), fmtEur(totals.ca_ht_net), fmtEur(totals.tva_net)],
    ],
    theme: 'grid',
    headStyles: { fillColor: [19, 94, 132] },
    columnStyles: { 0: { fontStyle: 'bold' }, 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
    // Ligne 1 = avoirs (rouge), ligne 2 = total à déclarer (fond gris, gras).
    didParseCell: (d) => {
      if (d.section !== 'body') return;
      if (d.row.index === 1 && d.column.index > 0) d.cell.styles.textColor = [178, 34, 34];
      if (d.row.index === 2) {
        d.cell.styles.fontStyle = 'bold';
        d.cell.styles.fillColor = [230, 236, 240];
      }
    },
    margin: { left: 14, right: 14 },
  });
  y = doc.lastAutoTable.finalY + 6;

  // Note de méthode — le comptable doit savoir quelle ligne déclarer, sur quelle
  // période les avoirs sont rattachés, et comment leur TVA a été obtenue.
  doc.setFontSize(8);
  doc.setTextColor(110);
  const notes = [
    "Ligne « A declarer » : base a reporter sur la declaration de TVA. Les avoirs sont rattaches au mois de leur emission,",
    "pas a celui de la commande d'origine (regularisation sur la periode de l'avoir).",
    "TVA des avoirs : montant ventile par WooCommerce lorsqu'il est disponible, sinon reconstitue au taux de TVA reel de la",
    "commande remboursee.",
  ];
  if (!detailed) {
    notes.push("Version simplifiee : la ventilation par pays (territorialite) figure dans la version detaillee.");
  }
  for (const line of notes) {
    doc.text(line, 14, y);
    y += 4;
  }

  // Vérification WooCommerce : le document dit lui-même si le chiffre est confirmé.
  // Police standard (WinAnsi) : pas de « − » ni d'emoji, remplacés.
  const verif = verificationSummary(verification);
  if (verif) {
    y += 3;
    const rgb = verif.level === 'ok' ? [46, 125, 50] : verif.level === 'attente' ? [190, 110, 0] : [178, 34, 34];
    doc.setFontSize(9);
    doc.setTextColor(...rgb);
    const pdfText = (t) => t.replace(/−/g, '-').replace(/\u00A0/g, ' ');
    doc.text(pdfText(`Verification WooCommerce : ${verif.title}`), 14, y);
    y += 4;
    doc.setFontSize(8);
    doc.setTextColor(110);
    for (const line of doc.splitTextToSize(pdfText(verif.detail), pageWidth - 28)) {
      doc.text(line, 14, y);
      y += 4;
    }
  }
  y += 8;

  // Détail par pays (uniquement en mode détaillé)
  if (detailed) {
    doc.setFontSize(13);
    doc.setTextColor(0);
    doc.text('Détail par pays', 14, y);

    autoTable(doc, {
      startY: y + 4,
      head: [['Pays', 'Cmd', 'CA TTC brut', 'CA HT brut', 'TVA brute', 'Rembours.', 'CA TTC net', 'CA HT net', 'TVA nette']],
      body: rows.map((r) => [
        countryName(r.country_code),
        fmt(r.orders_count),
        fmtEur(r.ca_ttc_brut),
        fmtEur(r.ca_ht_brut),
        fmtEur(r.tva_brut),
        r.remboursements_ttc ? '- ' + fmtEur(r.remboursements_ttc) : '-',
        fmtEur(r.ca_ttc_net),
        fmtEur(r.ca_ht_net),
        fmtEur(r.tva_net),
      ]),
      foot: [[
        'Total', fmt(totals.orders_count),
        fmtEur(totals.ca_ttc_brut), fmtEur(totals.ca_ht_brut), fmtEur(totals.tva_brut),
        '- ' + fmtEur(totals.remboursements_ttc),
        fmtEur(totals.ca_ttc_net), fmtEur(totals.ca_ht_net), fmtEur(totals.tva_net),
      ]],
      theme: 'striped',
      headStyles: { fillColor: [19, 94, 132] },
      footStyles: { fillColor: [230, 236, 240], textColor: 20, fontStyle: 'bold' },
      styles: { fontSize: 8, halign: 'right' },
      columnStyles: { 0: { halign: 'left' } },
      margin: { left: 14, right: 14 },
    });
  }

  const pageCount = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(150);
    doc.text(`YouVape — Déclaration comptable — Page ${i}/${pageCount}`, pageWidth / 2, doc.internal.pageSize.getHeight() - 8, { align: 'center' });
  }

  const suffix = range ? `${range.dateFrom}_${range.dateTo}` : new Date().toISOString().slice(0, 10);
  doc.save(`declaration_comptable${detailed ? '' : '_simplifie'}_${suffix}.pdf`);
}

// Construit et télécharge le PDF de la CA3 (formulaire 3310-CA3).
// Portrait : cadre A, cadre B, contrôles, puis détail par territorialité.
function exportCA3PDF({ ca3, periodLabel, range }) {
  const doc = new jsPDF({ orientation: 'portrait' });
  const pageWidth = doc.internal.pageSize.getWidth();
  let y = 18;

  doc.setFontSize(18);
  doc.setTextColor(19, 94, 132);
  doc.text('Declaration de TVA (CA3) — YouVape', pageWidth / 2, y, { align: 'center' });
  y += 8;

  doc.setFontSize(10);
  doc.setTextColor(100);
  const periodLabelPdf = String(periodLabel).replace(/→/g, '-');
  doc.text(`Periode : ${periodLabelPdf}`, pageWidth / 2, y, { align: 'center' });
  y += 5;
  doc.text(`Genere le ${new Date().toLocaleDateString('fr-FR')} a ${new Date().toLocaleTimeString('fr-FR')}`, pageWidth / 2, y, { align: 'center' });
  y += 5;
  doc.setFontSize(9);
  doc.text('Montants nets des avoirs emis sur la periode — TVA collectee uniquement', pageWidth / 2, y, { align: 'center' });
  y += 11;

  // ─── Rapprochement ventes / avoirs / bases declarees ───────────────────
  // La CA3 ne comporte pas de ligne « remboursements » : les cadres A et B sont
  // nets. Ce bloc rend l'ecart verifiable et rapprochable de l'onglet comptable.
  if (ca3.brut && ca3.avoirs) {
    doc.setFontSize(13);
    doc.setTextColor(0);
    doc.text('Des ventes aux bases declarees', 14, y);
    autoTable(doc, {
      startY: y + 4,
      head: [['', 'Base HT', 'TVA']],
      body: [
        ['Ventes de la periode', fmtEur(ca3.brut.ht), fmtEur(ca3.brut.tva)],
        ['Remboursements / avoirs', '- ' + fmtEur(ca3.avoirs.ht), '- ' + fmtEur(ca3.avoirs.tva)],
        ['Reporte sur la declaration', fmtEur(ca3.total_operations), fmtEur(ca3.tva_brute)],
      ],
      theme: 'grid',
      headStyles: { fillColor: [19, 94, 132] },
      columnStyles: { 0: { fontStyle: 'bold' }, 1: { halign: 'right', cellWidth: 40 }, 2: { halign: 'right', cellWidth: 40 } },
      didParseCell: (d) => {
        if (d.section !== 'body') return;
        if (d.row.index === 1 && d.column.index > 0) d.cell.styles.textColor = [178, 34, 34];
        if (d.row.index === 2) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = [230, 236, 240]; }
      },
      margin: { left: 14, right: 14 },
    });
    y = doc.lastAutoTable.finalY + 10;
  }

  // ─── Cadre A ───────────────────────────────────────────────────────────
  if (y > 210) { doc.addPage(); y = 18; }
  doc.setFontSize(13);
  doc.setTextColor(0);
  doc.text('Cadre A — Montant des operations realisees', 14, y);
  autoTable(doc, {
    startY: y + 4,
    head: [['Ligne', 'Operations', 'Base HT']],
    body: ca3.cadreA.map((l) => [l.code, l.libelle, fmtEur(l.base)]),
    foot: [['', 'Total des operations', fmtEur(ca3.total_operations)]],
    theme: 'grid',
    headStyles: { fillColor: [19, 94, 132] },
    footStyles: { fillColor: [230, 236, 240], textColor: 20, fontStyle: 'bold' },
    columnStyles: { 0: { cellWidth: 18, fontStyle: 'bold' }, 2: { halign: 'right', cellWidth: 40 } },
    margin: { left: 14, right: 14 },
  });
  y = doc.lastAutoTable.finalY + 10;

  // ─── Cadre B ───────────────────────────────────────────────────────────
  doc.setFontSize(13);
  doc.text('Cadre B — TVA brute collectee', 14, y);
  autoTable(doc, {
    startY: y + 4,
    head: [['Ligne', 'Operations imposables', 'Base HT', 'TVA due']],
    body: ca3.cadreB.map((l) => [l.code, l.libelle, fmtEur(l.base), fmtEur(l.tva)]),
    foot: [['16', 'Total TVA brute collectee', '', fmtEur(ca3.tva_brute)]],
    theme: 'grid',
    headStyles: { fillColor: [19, 94, 132] },
    footStyles: { fillColor: [230, 236, 240], textColor: 20, fontStyle: 'bold' },
    columnStyles: { 0: { cellWidth: 18, fontStyle: 'bold' }, 2: { halign: 'right', cellWidth: 35 }, 3: { halign: 'right', cellWidth: 35 } },
    margin: { left: 14, right: 14 },
  });
  y = doc.lastAutoTable.finalY + 6;

  if (ca3.monaco && ca3.monaco.ht > 0) {
    doc.setFontSize(9);
    doc.setTextColor(80);
    doc.text(`Ligne 18 — dont operations a destination de Monaco : ${fmtEur(ca3.monaco.ht)} HT / ${fmtEur(ca3.monaco.tva)} de TVA.`, 14, y);
    y += 8;
  }

  // ─── Points a arbitrer ─────────────────────────────────────────────────
  if (ca3.controles && ca3.controles.length) {
    if (y > 215) { doc.addPage(); y = 18; }
    doc.setFontSize(13);
    doc.setTextColor(0);
    doc.text('Points a arbitrer avec le comptable', 14, y);
    autoTable(doc, {
      startY: y + 4,
      head: [['', 'Point', 'Montant HT', 'Detail']],
      body: ca3.controles.map((c) => [
        c.niveau === 'alerte' ? '!' : 'i',
        c.titre,
        c.montant === null || c.montant === undefined ? '-' : fmtEur(c.montant),
        c.message,
      ]),
      theme: 'striped',
      headStyles: { fillColor: [19, 94, 132] },
      styles: { fontSize: 8, cellPadding: 2.5, valign: 'top' },
      columnStyles: {
        0: { cellWidth: 7, halign: 'center', fontStyle: 'bold' },
        1: { cellWidth: 42, fontStyle: 'bold' },
        2: { cellWidth: 24, halign: 'right' },
        3: { cellWidth: 'auto' },
      },
      didParseCell: (d) => {
        if (d.section === 'body' && d.column.index === 0 && d.cell.raw === '!') {
          d.cell.styles.textColor = [178, 34, 34];
        }
      },
      margin: { left: 14, right: 14 },
    });
    y = doc.lastAutoTable.finalY + 10;
  }

  // ─── Detail par territorialite ─────────────────────────────────────────
  if (y > 200) { doc.addPage(); y = 18; }
  doc.setFontSize(13);
  doc.setTextColor(0);
  doc.text('Detail par territorialite', 14, y);
  autoTable(doc, {
    startY: y + 4,
    head: [['Zone de livraison', 'Taux', 'Ligne', 'Cmd', 'HT brut', 'Avoirs HT', 'Avoirs TVA', 'HT net', 'TVA nette']],
    body: ca3.territorialite.map((r) => [
      r.zone_libelle,
      r.taux !== null ? `${r.taux} %` : (r.tva_net !== 0 ? 'Indetermine' : 'Sans TVA'),
      r.ligne_ca3,
      fmt(r.cmd),
      fmtEur(r.ht_brut),
      r.ht_avoirs ? '- ' + fmtEur(r.ht_avoirs) : '-',
      r.tva_avoirs ? '- ' + fmtEur(r.tva_avoirs) : '-',
      fmtEur(r.ht_net),
      fmtEur(r.tva_net),
    ]),
    theme: 'striped',
    headStyles: { fillColor: [19, 94, 132] },
    styles: { fontSize: 7.5 },
    columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' }, 8: { halign: 'right' } },
    margin: { left: 14, right: 14 },
  });
  y = doc.lastAutoTable.finalY + 6;

  doc.setFontSize(8);
  doc.setTextColor(110);
  for (const line of [
    "Territorialite determinee par le pays de LIVRAISON (shipping_country), la TVA suivant le lieu de livraison.",
    "Les avoirs sont rattaches au mois de leur emission, pas a celui de la commande d'origine.",
    "TVA deductible sur achats et immobilisations (lignes 19 a 23) non couverte : elle provient des factures fournisseurs.",
  ]) {
    doc.text(line, 14, y);
    y += 4;
  }

  const pageCount = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(150);
    doc.text(`YouVape — Declaration de TVA (CA3) — Page ${i}/${pageCount}`, pageWidth / 2, doc.internal.pageSize.getHeight() - 8, { align: 'center' });
  }

  const suffix = range ? `${range.dateFrom}_${range.dateTo}` : new Date().toISOString().slice(0, 10);
  doc.save(`ca3_${suffix}.pdf`);
}

// Écart signé en euros, au centime : « +12,40 € », « −184,38 € ».
const fmtEcart = (n) => {
  const v = Math.round((n || 0) * 100) / 100;
  const abs = Math.abs(v).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0');
  return (v > 0 ? '+' : v < 0 ? '−' : '') + abs + ' €';
};
const fmtDateTime = (iso) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString('fr-FR')} à ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
};

// Texte de la vérification, partagé par l'écran et le PDF.
// level : 'ok' (vert), 'attente' (orange : contrôle de nuit pas encore passé), 'ecart' / 'indisponible' (rouge).
function verificationSummary(v) {
  if (!v) return null;
  const nightlyPending = v.nightly && v.nightly.covers === false;
  if (v.status === 'indisponible') {
    return { level: 'indisponible', title: 'Chiffre NON vérifié : WooCommerce n\'a pas répondu',
      detail: 'Recharger la page plus tard. Ne pas déclarer un chiffre non vérifié.' };
  }
  const detail = `WooCommerce : ${fmtEur(v.wc.ht)} HT · ${fmtEur(v.wc.ttc)} TTC · ${fmtEur(v.wc.tva)} de TVA. `
    + `Écart : ${fmtEcart(v.ecart.ht)} HT, ${fmtEcart(v.ecart.ttc)} TTC, ${fmtEcart(v.ecart.tva)} de TVA `
    + `(toléré : ${fmtEur(v.tolerance_ht)} HT, commandes à cheval sur deux mois). Vérifié le ${fmtDateTime(v.checked_at)}.`;
  if (v.status === 'ecart') {
    return { level: 'ecart', title: `Écart de ${fmtEcart(v.ecart.ht)} HT avec WooCommerce : ne pas déclarer ce chiffre`, detail };
  }
  if (nightlyPending) {
    return { level: 'attente', title: 'Concorde avec WooCommerce, mais le contrôle de nuit n\'a pas encore couvert la fin du mois',
      detail: detail + ' Attendre le lendemain avant de déclarer.' };
  }
  return { level: 'ok', title: 'Confirmé par WooCommerce', detail };
}

function VerificationBanner({ verification }) {
  const s = verificationSummary(verification);
  if (!s) return null;
  const palette = {
    ok:           { bg: '#EDF8F0', border: '#BFE5C9', color: C.vert,   icon: '✓' },
    attente:      { bg: '#FFF6E5', border: '#F5D9A3', color: C.orange, icon: '⏳' },
    ecart:        { bg: '#FDF2F2', border: '#F5C6C6', color: C.rouge,  icon: '⚠' },
    indisponible: { bg: '#FDF2F2', border: '#F5C6C6', color: C.rouge,  icon: '⚠' },
  }[s.level];
  return (
    <div style={{ display: 'flex', gap: 12, padding: '14px 18px', borderRadius: 12, marginBottom: 20,
      background: palette.bg, border: `1px solid ${palette.border}` }}>
      <div style={{ fontSize: 18, lineHeight: 1.2, color: palette.color, fontWeight: 800 }}>{palette.icon}</div>
      <div>
        <div style={{ fontSize: 14, fontWeight: 800, color: palette.color }}>{s.title}</div>
        <div style={{ fontSize: 12, color: C.grisF, marginTop: 4, lineHeight: 1.5 }}>{s.detail}</div>
      </div>
    </div>
  );
}

function ComptableView({ data, loading, periodLabel, range, months, selectedMonth, onMonthChange }) {
  const [mode, setMode] = useState('detailed'); // 'detailed' | 'simple' | 'ca3'
  const detailed = mode === 'detailed';
  const isCA3 = mode === 'ca3';
  const th = { fontSize: 11, fontWeight: 700, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.04em', padding: '0 10px 8px', borderBottom: `2px solid ${C.grisCL}`, whiteSpace: 'nowrap' };
  const td = { fontSize: 13, color: C.grisF, fontWeight: 600, padding: '9px 10px', borderBottom: `1px solid ${C.grisTL}`, whiteSpace: 'nowrap' };

  // En-tête : sélecteur de mois + bascule Détaillé/Simplifié (à gauche) + export PDF (à droite).
  const header = (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: 12, marginBottom: 18 }}>
      <div>
        <div style={{ fontSize: 16, fontWeight: 800, color: C.grisTF, fontFamily: "'Tilt Warp', cursive" }}>Déclaration comptable</div>
        <div style={{ fontSize: 12, color: C.grisM, marginTop: 2 }}>
          {isCA3
            ? 'Formulaire 3310-CA3 — cadres A et B, TVA collectée, net des avoirs de la période'
            : 'CA TTC, CA HT et TVA collectée — brut (ventes) et net (après remboursements)'}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Mois</span>
            <select
              value={selectedMonth}
              onChange={(e) => onMonthChange(e.target.value)}
              style={{ border: `1px solid ${C.grisCL}`, borderRadius: 8, padding: '8px 12px', fontSize: 14, fontWeight: 700, fontFamily: 'Lato', color: C.grisTF, background: C.blanc, cursor: 'pointer', minWidth: 180 }}
            >
              {months.map((m) => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', background: C.blanc, borderRadius: 8, border: `1px solid ${C.grisCL}`, padding: 3, gap: 2 }}>
            {[
              { key: 'detailed', label: 'Détaillé' },
              { key: 'simple', label: 'Simplifié' },
              { key: 'ca3', label: 'CA3' },
            ].map((opt) => {
              const active = mode === opt.key;
              return (
                <button
                  key={opt.key}
                  onClick={() => setMode(opt.key)}
                  style={{ background: active ? C.saphir : 'transparent', color: active ? C.blanc : C.grisF, border: 'none', borderRadius: 6, padding: '6px 12px', fontSize: 12, fontWeight: active ? 700 : 500, cursor: 'pointer', fontFamily: 'Lato', transition: 'all 0.18s' }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <button
        onClick={() => {
          if (!data) return;
          if (isCA3) {
            if (data.ca3) exportCA3PDF({ ca3: data.ca3, periodLabel, range });
          } else {
            exportComptablePDF({ rows: data.rows, totals: data.totals, verification: data.verification, periodLabel, range, detailed });
          }
        }}
        disabled={!data || loading || (isCA3 && !data.ca3)}
        style={{ background: (!data || loading) ? C.grisM : C.saphir, color: C.blanc, border: 'none', borderRadius: 9, padding: '10px 18px', fontSize: 13, fontWeight: 700, cursor: (!data || loading) ? 'default' : 'pointer', fontFamily: 'Lato', display: 'inline-flex', alignItems: 'center', gap: 7 }}
      >
        📄 Exporter en PDF
      </button>
    </div>
  );

  if (loading) {
    return (
      <>
        {header}
        <div style={{ background: C.blanc, borderRadius: 14, height: 220, boxShadow: '0 1px 3px rgba(0,0,0,0.07)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.grisM, animation: 'pulse 1.5s ease-in-out infinite' }}>
          Chargement…
        </div>
      </>
    );
  }
  if (!data || !data.rows || data.rows.length === 0) {
    return (
      <>
        {header}
        <div style={{ background: C.blanc, borderRadius: 14, padding: '28px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.07)', color: C.grisM, fontSize: 14 }}>
          Aucune commande sur ce mois.
        </div>
      </>
    );
  }

  const t = data.totals;

  // ─── Vue CA3 : cadre A, cadre B, points à arbitrer, détail territorial ───
  if (isCA3) {
    const ca3 = data.ca3;
    if (!ca3) {
      return (
        <>
          {header}
          <div style={{ background: C.blanc, borderRadius: 14, padding: '28px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.07)', color: C.grisM, fontSize: 14 }}>
            CA3 indisponible pour cette période.
          </div>
        </>
      );
    }
    const card = { background: C.blanc, borderRadius: 14, padding: '20px 24px', marginBottom: 20, boxShadow: '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)' };
    const codeCell = { ...td, textAlign: 'left', fontWeight: 800, color: C.saphir, width: 60 };

    return (
      <>
        {header}
        <VerificationBanner verification={data.verification} />

        {/* Des ventes aux bases déclarées — la CA3 est nette, l'écart doit rester visible */}
        {ca3.brut && ca3.avoirs && (
          <div style={card}>
            <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF, marginBottom: 4 }}>Des ventes aux bases déclarées</div>
            <div style={{ fontSize: 12, color: C.grisM, marginBottom: 14 }}>
              La CA3 n'a pas de ligne « remboursements » : les cadres A et B sont nets. Le détail est ici.
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 460 }}>
                <thead>
                  <tr>
                    <th style={{ ...th, textAlign: 'left' }}></th>
                    <th style={{ ...th, textAlign: 'right' }}>Base HT</th>
                    <th style={{ ...th, textAlign: 'right' }}>TVA</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: 'Ventes de la période', ht: ca3.brut.ht, tva: ca3.brut.tva },
                    { label: 'Remboursements / avoirs', ht: ca3.avoirs.ht, tva: ca3.avoirs.tva, negative: true },
                    { label: 'Reporté sur la déclaration', ht: ca3.total_operations, tva: ca3.tva_brute, total: true },
                  ].map((r) => (
                    <tr key={r.label} style={r.total ? { background: C.grisTL } : undefined}>
                      <td style={{ ...td, textAlign: 'left', borderBottom: r.total ? 'none' : td.borderBottom, fontWeight: r.total ? 800 : 600, color: C.grisTF }}>{r.label}</td>
                      {[r.ht, r.tva].map((v, i) => (
                        <td key={i} style={{
                          ...td, textAlign: 'right', borderBottom: r.total ? 'none' : td.borderBottom,
                          fontSize: r.total ? 16 : 14, fontWeight: r.total ? 800 : 700,
                          color: r.negative ? C.rouge : (i === 0 ? C.saphir : C.grisTF),
                        }}>
                          {r.negative ? (v ? '− ' + fmtEur(v) : '—') : fmtEur(v)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Cadre A — montant des opérations */}
        <div style={card}>
          <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF, marginBottom: 4 }}>Cadre A — Montant des opérations réalisées</div>
          <div style={{ fontSize: 12, color: C.grisM, marginBottom: 14 }}>Bases hors taxes, nettes des avoirs émis sur la période</div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 520 }}>
              <thead>
                <tr>
                  <th style={{ ...th, textAlign: 'left' }}>Ligne</th>
                  <th style={{ ...th, textAlign: 'left' }}>Opérations</th>
                  <th style={{ ...th, textAlign: 'right' }}>Base HT</th>
                </tr>
              </thead>
              <tbody>
                {ca3.cadreA.map((l) => (
                  <tr key={l.code}>
                    <td style={codeCell}>{l.code}</td>
                    <td style={{ ...td, textAlign: 'left' }}>{l.libelle}</td>
                    <td style={{ ...td, textAlign: 'right', fontWeight: 700, color: l.base ? C.saphir : C.grisM }}>{fmtEur(l.base)}</td>
                  </tr>
                ))}
                <tr style={{ background: C.grisTL }}>
                  <td style={{ ...td, borderBottom: 'none' }}></td>
                  <td style={{ ...td, textAlign: 'left', borderBottom: 'none', fontWeight: 800, color: C.grisTF }}>Total des opérations</td>
                  <td style={{ ...td, textAlign: 'right', borderBottom: 'none', fontWeight: 800, fontSize: 16, color: C.saphir }}>{fmtEur(ca3.total_operations)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        {/* Cadre B — TVA brute */}
        <div style={card}>
          <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF, marginBottom: 4 }}>Cadre B — TVA brute collectée</div>
          <div style={{ fontSize: 12, color: C.grisM, marginBottom: 14 }}>Ventilation par taux, reconstituée depuis les lignes de taxe des commandes</div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 520 }}>
              <thead>
                <tr>
                  <th style={{ ...th, textAlign: 'left' }}>Ligne</th>
                  <th style={{ ...th, textAlign: 'left' }}>Opérations imposables</th>
                  <th style={{ ...th, textAlign: 'right' }}>Base HT</th>
                  <th style={{ ...th, textAlign: 'right' }}>TVA due</th>
                </tr>
              </thead>
              <tbody>
                {ca3.cadreB.map((l) => (
                  <tr key={l.code}>
                    <td style={codeCell}>{l.code}</td>
                    <td style={{ ...td, textAlign: 'left' }}>{l.libelle}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{fmtEur(l.base)}</td>
                    <td style={{ ...td, textAlign: 'right', fontWeight: 700, color: C.grisTF }}>{fmtEur(l.tva)}</td>
                  </tr>
                ))}
                <tr style={{ background: C.grisTL }}>
                  <td style={{ ...codeCell, borderBottom: 'none' }}>16</td>
                  <td style={{ ...td, textAlign: 'left', borderBottom: 'none', fontWeight: 800, color: C.grisTF }}>Total TVA brute collectée</td>
                  <td style={{ ...td, borderBottom: 'none' }}></td>
                  <td style={{ ...td, textAlign: 'right', borderBottom: 'none', fontWeight: 800, fontSize: 16, color: C.grisTF }}>{fmtEur(ca3.tva_brute)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          {ca3.monaco && ca3.monaco.ht > 0 && (
            <div style={{ fontSize: 12, color: C.grisM, marginTop: 12 }}>
              <strong style={{ color: C.grisF }}>Ligne 18</strong> — dont opérations à destination de Monaco :
              {' '}{fmtEur(ca3.monaco.ht)} HT / {fmtEur(ca3.monaco.tva)} de TVA.
            </div>
          )}
        </div>

        {/* Points à arbitrer */}
        {ca3.controles && ca3.controles.length > 0 && (
          <div style={card}>
            <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF, marginBottom: 4 }}>Points à arbitrer avec le comptable</div>
            <div style={{ fontSize: 12, color: C.grisM, marginBottom: 14 }}>Ce que la base ne permet pas de trancher seule</div>
            {ca3.controles.map((c, i) => {
              const alerte = c.niveau === 'alerte';
              return (
                <div key={i} style={{
                  display: 'flex', gap: 12, padding: '12px 14px', borderRadius: 10, marginBottom: 8,
                  background: alerte ? '#FDF2F2' : C.grisTL,
                  border: `1px solid ${alerte ? '#F5C6C6' : C.grisCL}`,
                }}>
                  <div style={{ fontSize: 15, lineHeight: 1.3, color: alerte ? C.rouge : C.grisM }}>{alerte ? '⚠' : 'ℹ'}</div>
                  <div style={{ flex: 1 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.grisTF }}>{c.titre}</span>
                      {c.montant !== null && c.montant !== undefined && (
                        <span style={{ fontSize: 14, fontWeight: 800, color: alerte ? C.rouge : C.grisF }}>{fmtEur(c.montant)}</span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: C.grisF, marginTop: 4, lineHeight: 1.5 }}>{c.message}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Détail par territorialité */}
        <div style={card}>
          <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF, marginBottom: 4 }}>Détail par territorialité</div>
          <div style={{ fontSize: 12, color: C.grisM, marginBottom: 14 }}>
            Par pays de <strong>livraison</strong> — la TVA suit le lieu de livraison, pas l'adresse de facturation
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 700 }}>
              <thead>
                <tr>
                  <th style={{ ...th, textAlign: 'left' }}>Zone de livraison</th>
                  <th style={{ ...th, textAlign: 'right' }}>Taux</th>
                  <th style={{ ...th, textAlign: 'center' }}>Ligne</th>
                  <th style={{ ...th, textAlign: 'right' }}>Cmd</th>
                  <th style={{ ...th, textAlign: 'right' }}>HT brut</th>
                  <th style={{ ...th, textAlign: 'right' }}>Avoirs HT</th>
                  <th style={{ ...th, textAlign: 'right' }}>Avoirs TVA</th>
                  <th style={{ ...th, textAlign: 'right' }}>HT net</th>
                  <th style={{ ...th, textAlign: 'right' }}>TVA nette</th>
                </tr>
              </thead>
              <tbody>
                {ca3.territorialite.map((r, i) => (
                  <tr key={i}>
                    <td style={{ ...td, textAlign: 'left' }}>{r.zone_libelle}</td>
                    <td style={{ ...td, textAlign: 'right', color: r.taux === null ? C.grisM : C.grisF }}>
                      {r.taux !== null ? `${r.taux} %` : (r.tva_net !== 0 ? 'Indéterminé' : 'Sans TVA')}
                    </td>
                    <td style={{ ...td, textAlign: 'center', fontWeight: 800, color: C.saphir }}>{r.ligne_ca3}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{fmt(r.cmd)}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{fmtEur(r.ht_brut)}</td>
                    <td style={{ ...td, textAlign: 'right', color: r.ht_avoirs ? C.rouge : C.grisM }}>{r.ht_avoirs ? '− ' + fmtEur(r.ht_avoirs) : '—'}</td>
                    <td style={{ ...td, textAlign: 'right', color: r.tva_avoirs ? C.rouge : C.grisM }}>{r.tva_avoirs ? '− ' + fmtEur(r.tva_avoirs) : '—'}</td>
                    <td style={{ ...td, textAlign: 'right', fontWeight: 700, color: C.saphir }}>{fmtEur(r.ht_net)}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{fmtEur(r.tva_net)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ fontSize: 11, color: C.grisM, marginTop: 14, lineHeight: 1.5 }}>
            TVA déductible sur achats et immobilisations (lignes 19 à 23) non couverte : elle provient des
            factures fournisseurs, hors périmètre de cette application.
          </div>
        </div>
      </>
    );
  }

  // Récap en CASCADE : ventes − avoirs = à déclarer. Même structure que le PDF, pour
  // qu'un comptable lise l'écart brut/net comme une ligne et non comme une soustraction
  // à refaire de tête.
  const cascade = [
    { label: 'Ventes de la période', hint: 'Commandes payées du mois',
      ttc: t.ca_ttc_brut, ht: t.ca_ht_brut, tva: t.tva_brut },
    { label: 'Remboursements / avoirs', hint: 'Rattachés au mois de leur émission', negative: true,
      ttc: t.remboursements_ttc, ht: t.remboursements_ht, tva: t.remboursements_tva },
    { label: 'À déclarer', hint: 'Base à reporter sur la déclaration de TVA', total: true,
      ttc: t.ca_ttc_net, ht: t.ca_ht_net, tva: t.tva_net },
  ];
  const cascadeCell = (row, value, color) => (
    <td style={{
      ...td, textAlign: 'right', borderBottom: row.total ? 'none' : td.borderBottom,
      fontSize: row.total ? 16 : 15, fontWeight: row.total ? 800 : 700,
      color: row.negative ? C.rouge : (color || C.grisTF),
    }}>
      {row.negative ? (value ? '− ' + fmtEur(value) : '—') : fmtEur(value)}
    </td>
  );

  return (
    <>
      {header}
      <VerificationBanner verification={data.verification} />

      {/* Récap en cascade : ventes − avoirs = à déclarer */}
      <div style={{ background: C.blanc, borderRadius: 14, padding: '20px 24px', marginBottom: 20, boxShadow: '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 520 }}>
            <thead>
              <tr>
                <th style={{ ...th, textAlign: 'left' }}></th>
                <th style={{ ...th, textAlign: 'right' }}>CA TTC</th>
                <th style={{ ...th, textAlign: 'right' }}>CA HT</th>
                <th style={{ ...th, textAlign: 'right' }}>TVA collectée</th>
              </tr>
            </thead>
            <tbody>
              {cascade.map((row) => (
                <tr key={row.label} style={row.total ? { background: C.grisTL } : undefined}>
                  <td style={{ ...td, textAlign: 'left', borderBottom: row.total ? 'none' : td.borderBottom }}>
                    <div style={{ fontWeight: row.total ? 800 : 700, color: C.grisTF }}>{row.label}</div>
                    <div style={{ fontSize: 11, fontWeight: 500, color: C.grisM, marginTop: 2 }}>{row.hint}</div>
                  </td>
                  {cascadeCell(row, row.ttc, C.orange)}
                  {cascadeCell(row, row.ht, C.saphir)}
                  {cascadeCell(row, row.tva, C.grisTF)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ fontSize: 11, color: C.grisM, marginTop: 14, lineHeight: 1.5 }}>
          Les avoirs sont rattachés au mois de leur émission, pas à celui de la commande d'origine.
          Leur TVA est celle ventilée par WooCommerce quand elle est disponible, sinon elle est
          reconstituée au taux de TVA réel de la commande remboursée.
        </div>
      </div>

      {/* Détail par pays (masqué en mode simplifié) */}
      {detailed && (
      <div style={{ background: C.blanc, borderRadius: 14, padding: '20px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)' }}>
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF }}>Détail par pays</div>
          <div style={{ fontSize: 12, color: C.grisM, marginTop: 2 }}>Par pays de facturation, du CA le plus élevé au plus faible</div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 820 }}>
            <thead>
              <tr>
                <th style={{ ...th, textAlign: 'left' }}>Pays</th>
                <th style={{ ...th, textAlign: 'right' }}>Cmd</th>
                <th style={{ ...th, textAlign: 'right' }}>CA TTC brut</th>
                <th style={{ ...th, textAlign: 'right' }}>CA HT brut</th>
                <th style={{ ...th, textAlign: 'right' }}>TVA brute</th>
                <th style={{ ...th, textAlign: 'right' }}>Rembours.</th>
                <th style={{ ...th, textAlign: 'right' }}>CA TTC net</th>
                <th style={{ ...th, textAlign: 'right' }}>CA HT net</th>
                <th style={{ ...th, textAlign: 'right' }}>TVA nette</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.country_code}>
                  <td style={{ ...td, textAlign: 'left' }}>{r.country_code === '??' ? '🏳️ Inconnu' : getCountryLabel(r.country_code)}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{fmt(r.orders_count)}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{fmtEur(r.ca_ttc_brut)}</td>
                  <td style={{ ...td, textAlign: 'right', color: C.saphir, fontWeight: 700 }}>{fmtEur(r.ca_ht_brut)}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{fmtEur(r.tva_brut)}</td>
                  <td style={{ ...td, textAlign: 'right', color: r.remboursements_ttc ? C.rouge : C.grisM }}>{r.remboursements_ttc ? '− ' + fmtEur(r.remboursements_ttc) : '—'}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{fmtEur(r.ca_ttc_net)}</td>
                  <td style={{ ...td, textAlign: 'right', color: C.saphir, fontWeight: 700 }}>{fmtEur(r.ca_ht_net)}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{fmtEur(r.tva_net)}</td>
                </tr>
              ))}
              <tr>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'left' }}>Total</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmt(t.orders_count)}</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmtEur(t.ca_ttc_brut)}</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.saphir, textAlign: 'right' }}>{fmtEur(t.ca_ht_brut)}</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmtEur(t.tva_brut)}</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.rouge, textAlign: 'right' }}>{t.remboursements_ttc ? '− ' + fmtEur(t.remboursements_ttc) : '—'}</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmtEur(t.ca_ttc_net)}</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.saphir, textAlign: 'right' }}>{fmtEur(t.ca_ht_net)}</td>
                <td style={{ ...td, borderBottom: 'none', fontWeight: 800, color: C.grisTF, textAlign: 'right' }}>{fmtEur(t.tva_net)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      )}
    </>
  );
}

function Sidebar({ open }) {
  return (
    <aside style={{
      width: open ? 220 : 0, minWidth: open ? 220 : 0,
      overflow: 'hidden', background: C.saphirF,
      height: '100vh', position: 'sticky', top: 0, flexShrink: 0,
      transition: 'width 0.28s cubic-bezier(0.4,0,0.2,1), min-width 0.28s cubic-bezier(0.4,0,0.2,1)',
      display: 'flex', flexDirection: 'column',
    }}>
      <div style={{ padding: '28px 20px 16px', borderBottom: `1px solid rgba(255,255,255,0.08)` }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <YouvapeLogo size={46} light />
        </div>
      </div>
      <nav style={{ padding: '12px 10px', flex: 1 }}>
        <SidebarItem icon="▦" active />
      </nav>
    </aside>
  );
}

function SidebarItem({ icon, active }) {
  const [hovered, setHovered] = useState(false);
  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '9px 12px', borderRadius: 9, marginBottom: 2,
        background: active ? 'rgba(255,255,255,0.10)' : hovered ? 'rgba(255,255,255,0.06)' : 'transparent',
        color: active ? C.blanc : hovered ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.55)',
        fontSize: 16, cursor: 'pointer', transition: 'background 0.15s, color 0.15s',
      }}
    >
      {icon}
    </div>
  );
}

/* ─── LOGO ───────────────────────────────────────────────── */
function YouvapeLogo({ size = 40, light = false }) {
  const stroke = light ? '#fff' : C.bleu;
  const fill = light ? '#fff' : C.saphirF;
  const bg = light ? 'rgba(255,255,255,0.08)' : 'transparent';
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" style={{ flexShrink: 0 }}>
      <circle cx="50" cy="50" r="46" fill={bg} stroke={stroke} strokeWidth="5.5" />
      <text x="50" y="43" textAnchor="middle" fontFamily="'Tilt Warp', cursive" fontWeight="900" fontSize="28" fill={fill} letterSpacing="-0.5">YOU</text>
      <text x="50" y="68" textAnchor="middle" fontFamily="'Tilt Warp', cursive" fontWeight="900" fontSize="28" fill={fill} letterSpacing="-0.5">VAPE</text>
      <path d="M36 78 Q50 86 64 78" fill="none" stroke={stroke} strokeWidth="3.5" strokeLinecap="round" />
    </svg>
  );
}

/* ─── MOIS COMPLETS PASSÉS (déclaration comptable) ───────── */
// Liste des N derniers mois RÉVOLUS (le mois courant, incomplet, est exclu),
// du plus récent au plus ancien. { value: 'YYYY-MM', label: 'Juillet 2026' }.
function pastCompleteMonths(count = 36) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const out = [];
  for (let i = 1; i <= count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const raw = d.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
    out.push({
      value: `${d.getFullYear()}-${pad(d.getMonth() + 1)}`,
      label: raw.charAt(0).toUpperCase() + raw.slice(1),
    });
  }
  return out;
}

// Plage { dateFrom, dateTo } du 1er au dernier jour d'un mois 'YYYY-MM'.
function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number);
  const pad = (n) => String(n).padStart(2, '0');
  const last = new Date(y, m, 0).getDate();
  return { dateFrom: `${y}-${pad(m)}-01`, dateTo: `${y}-${pad(m)}-${pad(last)}` };
}

/* ─── PERIOD SELECTOR ────────────────────────────────────── */
const PERIODS = [
  { key: 'today', label: "Aujourd'hui" },
  { key: 'week', label: 'Cette semaine' },
  { key: 'month', label: 'Ce mois' },
  { key: 'year', label: 'Cette année' },
  { key: 'custom', label: 'Personnalisé' },
];

const CUSTOM_PRESETS = [
  { key: 'yesterday',   label: 'Hier' },
  { key: 'last_week',   label: 'Semaine dernière' },
  { key: 'last_month',  label: 'Mois dernier' },
  { key: 'last_year',   label: 'Année dernière' },
  { key: 'last_7',      label: '7 derniers jours' },
  { key: 'last_30',     label: '30 derniers jours' },
  { key: 'last_60',     label: '60 derniers jours' },
  { key: 'last_90',     label: '90 derniers jours' },
  { key: 'last_365',    label: '365 derniers jours' },
  { key: 'date_range',  label: 'Dates personnalisées…' },
];

/* ─── MAIN APP ───────────────────────────────────────────── */
export default function FinancierApp() {
  const { token, logout } = useContext(AuthContext);
  const [period, setPeriod] = useState('today');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [customPreset, setCustomPreset] = useState('');
  const [showDropdown, setShowDropdown] = useState(false);
  const [showDatePickers, setShowDatePickers] = useState(false);
  const [windowW, setWindowW] = useState(window.innerWidth);
  const dropdownRef = useRef(null);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [prevData, setPrevData] = useState(null);

  // Évolution mensuelle (modal ouvert au clic sur une carte KPI).
  const [selectedMetric, setSelectedMetric] = useState(null);
  const [monthlyData, setMonthlyData] = useState(null);
  const [monthlyLoading, setMonthlyLoading] = useState(false);

  // Onglet actif + données de la déclaration comptable (chargées à la demande).
  const [view, setView] = useState('dashboard');
  const [comptableData, setComptableData] = useState(null);
  const [comptableLoading, setComptableLoading] = useState(false);
  const comptableReqRef = useRef(0);
  // Déclaration comptable : sélection d'un mois complet révolu (défaut = mois dernier).
  const comptableMonths = pastCompleteMonths();
  const [comptableMonth, setComptableMonth] = useState(comptableMonths[0].value);

  // Garde-fou anti-race : chaque fetch reçoit un numéro de séquence ; seule la
  // réponse de la requête la plus récente est appliquée. Sans ça, un changement
  // de période concurrent d'un auto-refresh (ou de clics rapides) pouvait laisser
  // une réponse obsolète écraser `data` — ex. le CA annuel (>1 M€) affiché sous
  // le libellé « Ce mois ».
  const dataReqRef = useRef(0);
  const prevReqRef = useRef(0);

  useEffect(() => {
    const onResize = () => setWindowW(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const onClickOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) setShowDropdown(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, []);

  const fetchComparisonData = useCallback(async (p) => {
    const range = getComparisonRange(p);
    if (!range) { prevReqRef.current++; setPrevData(null); return; }
    const reqId = ++prevReqRef.current;
    try {
      const res = await axios.post(
        `${API_URL}/financier/dashboard`,
        range,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (reqId !== prevReqRef.current) return; // réponse obsolète : une requête plus récente a été lancée
      setPrevData({ kpis: res.data.kpis, series: res.data.series, dateFrom: range.dateFrom, dateTo: range.dateTo });
    } catch {
      if (reqId !== prevReqRef.current) return;
      setPrevData(null);
    }
  }, [token]);

  const fetchData = useCallback(async (p, cFrom, cTo, silent = false) => {
    const reqId = ++dataReqRef.current;
    if (!silent) setLoading(true);
    setError(null);
    try {
      let range = p === 'custom' ? { dateFrom: cFrom, dateTo: cTo } : getDateRange(p);
      if (!range) return;

      const res = await axios.post(
        `${API_URL}/financier/dashboard`,
        range,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (reqId !== dataReqRef.current) return; // réponse obsolète : on n'écrase pas les données d'une requête plus récente
      setData(res.data);
    } catch (err) {
      if (reqId !== dataReqRef.current) return;
      if (err.response?.status === 401) { logout(); return; }
      setError(err.response?.data?.error || err.message);
    } finally {
      if (!silent && reqId === dataReqRef.current) setLoading(false);
    }
  }, [token, logout]);

  const MAIN_PERIODS = ['today', 'week', 'month', 'year'];

  useEffect(() => {
    // Si period=custom sans dates ni preset, ne pas fetcher (évite requête sans filtre)
    if (period === 'custom' && !customPreset && (!customFrom || !customTo)) return;
    if (period === 'custom' && customPreset) {
      fetchData(customPreset, '', '');
      prevReqRef.current++; setPrevData(null); // invalide toute comparaison en vol
    } else {
      fetchData(period, customFrom, customTo);
      if (MAIN_PERIODS.includes(period)) fetchComparisonData(period);
      else { prevReqRef.current++; setPrevData(null); }
    }
  }, [period, fetchData, fetchComparisonData]); // eslint-disable-line react-hooks/exhaustive-deps

  // Refresh automatique toutes les 60s sur les périodes dynamiques (pas date_range ni presets fixes)
  const activePeriod = customPreset || period;
  useEffect(() => {
    const staticPresets = ['yesterday', 'last_week', 'last_month', 'last_year'];
    // Pas de refresh si plage fixe ou si custom sans preset ni dates
    if (staticPresets.includes(activePeriod)) return;
    if (activePeriod === 'custom' && !customPreset && (!customFrom || !customTo)) return;
    const id = setInterval(() => {
      if (customPreset) fetchData(customPreset, '', '', true);
      else if (period !== 'custom') fetchData(period, '', '', true);
      else if (customFrom && customTo) fetchData('custom', customFrom, customTo, true);
    }, 60000);
    return () => clearInterval(id);
  }, [activePeriod, period, customPreset, customFrom, customTo, fetchData]);

  const handleApplyCustom = () => {
    if (customFrom && customTo) fetchData('custom', customFrom, customTo);
  };

  const handlePresetSelect = (key) => {
    setShowDropdown(false);
    if (key === 'date_range') {
      setPeriod('custom');
      setShowDatePickers(true);
      return;
    }
    setPeriod('custom');
    setShowDatePickers(false);
    setCustomPreset(key);
    fetchData(key, '', '');
  };

  // Ouvre le graphique d'évolution mensuelle d'un KPI. La série mensuelle est
  // indépendante de la période sélectionnée (toujours 12 derniers mois) → on ne
  // la charge qu'une fois puis on la réutilise pour toutes les cartes.
  const openMetric = useCallback((kpi) => {
    setSelectedMetric({
      label: kpi.label,
      color: kpi.color,
      unit: kpi.metricUnit,
      getValue: (kpis) => kpis[kpi.metricKey],
    });
    if (monthlyData || monthlyLoading) return;
    setMonthlyLoading(true);
    axios.post(
      `${API_URL}/financier/monthly`,
      { months: 12 },
      { headers: { Authorization: `Bearer ${token}` } }
    )
      .then(res => setMonthlyData(res.data.months || []))
      .catch(() => setMonthlyData([]))
      .finally(() => setMonthlyLoading(false));
  }, [monthlyData, monthlyLoading, token]);

  const fetchComptable = useCallback(async (range) => {
    if (!range) return;
    const reqId = ++comptableReqRef.current;
    setComptableLoading(true);
    try {
      const res = await axios.post(
        `${API_URL}/financier/comptable`,
        range,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (reqId !== comptableReqRef.current) return;
      setComptableData(res.data);
    } catch (err) {
      if (reqId !== comptableReqRef.current) return;
      if (err.response?.status === 401) { logout(); return; }
      setComptableData(null);
    } finally {
      if (reqId === comptableReqRef.current) setComptableLoading(false);
    }
  }, [token, logout]);

  const customLabel = customPreset
    ? (CUSTOM_PRESETS.find(p => p.key === customPreset)?.label || 'Personnalisé')
    : 'Personnalisé';

  // Plage de dates active (identique à celle envoyée au dashboard) → liens /commandes
  const reportRange = (() => {
    if (period === 'custom' && customPreset) return getDateRange(customPreset);
    if (period === 'custom') return (customFrom && customTo) ? { dateFrom: customFrom, dateTo: customTo } : null;
    return getDateRange(period);
  })();

  // Déclaration comptable : plage = mois complet sélectionné (1er → dernier jour).
  const comptableRange = monthRange(comptableMonth);
  const comptableMonthLabel = comptableMonths.find((m) => m.value === comptableMonth)?.label || comptableMonth;

  // Charge les données comptables quand l'onglet est actif et que le mois change.
  useEffect(() => {
    if (view !== 'comptable') return;
    fetchComptable(comptableRange);
  }, [view, comptableMonth, fetchComptable]); // eslint-disable-line react-hooks/exhaustive-deps

  const PAID_STATUSES = 'wc-completed,wc-processing,wc-delivered,wc-awaiting-delivery,wc-shipped,wc-being-delivered';
  const ordersUrl = reportRange
    ? `/commandes?paris=1&dateFrom=${reportRange.dateFrom}&dateTo=${reportRange.dateTo}&status=${PAID_STATUSES}`
    : null;
  const refundsUrl = reportRange
    ? `/commandes?paris=1&refunded=1&dateFrom=${reportRange.dateFrom}&dateTo=${reportRange.dateTo}`
    : null;

  const computeDelta = (current, prev) => {
    if (prevData === null || prev === undefined || prev === null) return undefined;
    if (prev === 0) return null;
    return { pct: ((current - prev) / Math.abs(prev)) * 100, abs: current - prev };
  };

  const signEur = (n) => (n >= 0 ? '+' : '−') + fmtEur(Math.abs(n));
  const signCnt = (n) => (n >= 0 ? '+' : '−') + fmt(Math.abs(n));
  const signPts = (n) => (n >= 0 ? '+' : '') + n.toFixed(1) + ' pts';

  const pk = prevData?.kpis;
  const kpis = data ? [
    { label: 'CA TTC Brut',          metricKey: 'ca_ttc_brut',        metricUnit: 'eur', value: fmtEur(data.kpis.ca_ttc_brut),        color: C.orange, sparkData: data.series.map(s => s.ca_ttc_brut),    delta: computeDelta(data.kpis.ca_ttc_brut,        pk?.ca_ttc_brut),        fmtAbs: signEur },
    { label: 'CA HT Net',            metricKey: 'ca_ht_net',          metricUnit: 'eur', value: fmtEur(data.kpis.ca_ht_net),           color: C.saphir, sparkData: data.series.map(s => s.ca_ht),           delta: computeDelta(data.kpis.ca_ht_net,          pk?.ca_ht_net),          fmtAbs: signEur },
    { label: 'Profit HT',            metricKey: 'profit_ht',          metricUnit: 'eur', value: fmtEur(data.kpis.profit_ht),           color: C.vert,   sparkData: data.series.map(s => s.profit_ht),        delta: computeDelta(data.kpis.profit_ht,          pk?.profit_ht),          fmtAbs: signEur },
    { label: 'Marge',                metricKey: 'marge_ht',           metricUnit: 'pct', value: fmtPct(data.kpis.marge_ht),            color: C.violet, sparkData: null,                                     delta: computeDelta(data.kpis.marge_ht,           pk?.marge_ht),           fmtAbs: signPts },
    { label: 'Nb Commandes',         metricKey: 'orders_count',       metricUnit: 'cnt', value: fmt(data.kpis.orders_count),            color: C.bleu,   sparkData: data.series.map(s => s.orders_count),    delta: computeDelta(data.kpis.orders_count,       pk?.orders_count),       fmtAbs: signCnt, href: ordersUrl },
    { label: 'Panier moyen HT',      metricKey: 'panier_moyen_ht',    metricUnit: 'eur', value: fmtEur(data.kpis.panier_moyen_ht),     color: C.orange, sparkData: null,                                     delta: computeDelta(data.kpis.panier_moyen_ht,    pk?.panier_moyen_ht),    fmtAbs: signEur },
    { label: 'Commandes remboursées',metricKey: 'refunds_count',      metricUnit: 'cnt', value: fmt(data.kpis.refunds_count),           color: C.rouge,  sparkData: null,                                     delta: computeDelta(data.kpis.refunds_count,      pk?.refunds_count),      fmtAbs: signCnt, href: refundsUrl },
    { label: 'Remboursements TTC',   metricKey: 'remboursements_ttc', metricUnit: 'eur', value: fmtEur(data.kpis.remboursements_ttc),  color: C.rouge,  sparkData: null,                                     delta: computeDelta(data.kpis.remboursements_ttc, pk?.remboursements_ttc), fmtAbs: signEur },
    { label: 'Frais de port encaissés HT', metricKey: 'frais_port_client', metricUnit: 'eur', value: fmtEur(data.kpis.frais_port_client), color: C.bleu,  sparkData: null,                                     delta: computeDelta(data.kpis.frais_port_client,  pk?.frais_port_client),  fmtAbs: signEur },
    { label: 'Coût des expéditions HT', metricKey: 'frais_port_reel', metricUnit: 'eur', value: fmtEur(data.kpis.frais_port_reel),     color: C.jaune,  sparkData: data.series.map(s => s.frais_port_reel), delta: computeDelta(data.kpis.frais_port_reel,    pk?.frais_port_reel),    fmtAbs: signEur },
    { label: 'Nouveaux clients',     metricKey: 'nouveaux_clients',   metricUnit: 'cnt', value: fmt(data.kpis.nouveaux_clients),       color: C.violet, sparkData: null,                                     delta: computeDelta(data.kpis.nouveaux_clients,   pk?.nouveaux_clients),   fmtAbs: signCnt },
    { label: 'Nvx clients ayant commandé', metricKey: 'nouveaux_clients_commande', metricUnit: 'cnt', value: fmt(data.kpis.nouveaux_clients_commande), color: C.vert, sparkData: null,                              delta: computeDelta(data.kpis.nouveaux_clients_commande, pk?.nouveaux_clients_commande), fmtAbs: signCnt },
  ] : [];

  const gridCols = windowW >= 900 ? 3 : windowW >= 560 ? 2 : 1;

  return (
    <AppShell currentPath="/financier">
      <style>{`
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.5} }
        @keyframes fadeIn { from{opacity:0} to{opacity:1} }
      `}</style>

      {selectedMetric && (
        <MetricModal
          metric={selectedMetric}
          data={monthlyData}
          loading={monthlyLoading}
          onClose={() => setSelectedMetric(null)}
        />
      )}

      <main className="main-scroll" style={{ flex: 1, minWidth: 0, overflowY: 'auto', height: '100vh', display: 'flex', flexDirection: 'column', fontFamily: 'Lato, sans-serif', color: C.grisTF }}>

        {/* Top bar */}
        <header style={{
          background: C.blanc, borderBottom: `1px solid ${C.grisCL}`,
          padding: '0 24px', height: 58, display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', position: 'sticky', top: 0, zIndex: 30, gap: 12,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{
              width: 30, height: 30, borderRadius: 8, flexShrink: 0,
              background: 'linear-gradient(155deg, #135E84 0%, #003A56 100%)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              boxShadow: '0 4px 12px rgba(19,94,132,0.35)',
            }}>
              <RapportIcon size={18} color="#fff" />
            </div>
            <span style={{ fontSize: 16, fontWeight: 800, color: C.grisTF, fontFamily: "'Tilt Warp', cursive" }}>Rapport</span>
            <span style={{ color: C.grisCL }}>/</span>
            <span style={{ fontSize: 13, color: C.grisF, fontWeight: 600 }}>
              {customPreset
                ? CUSTOM_PRESETS.find(p => p.key === customPreset)?.label
                : PERIODS.find(p => p.key === period)?.label}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <LinkBox
              to="/financier/report-settings"
              display="inline-flex"
              style={{ alignItems: 'center', gap: 6, padding: '7px 13px', borderRadius: 8, border: `1px solid ${C.grisCL}`, background: C.grisTL, color: C.grisF, fontSize: 13, fontWeight: 600 }}
            >
              ✉️ Rapports auto
            </LinkBox>
            <span style={{ fontSize: 12, color: C.grisM, fontWeight: 500 }}>
              {new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
            </span>
          </div>
        </header>

        {/* Main */}
        <main style={{ padding: 24, flex: 1 }}>

          {/* Onglets */}
          <div style={{ display: 'flex', gap: 2, marginBottom: 18, background: C.blanc, borderRadius: 10, border: `1px solid ${C.grisCL}`, padding: 3, width: 'fit-content' }}>
            {[
              { key: 'dashboard', label: '📊 Tableau de bord' },
              { key: 'comptable', label: '🧾 Déclaration comptable' },
            ].map(tab => {
              const isActive = view === tab.key;
              return (
                <button
                  key={tab.key}
                  onClick={() => setView(tab.key)}
                  style={{
                    background: isActive ? C.saphir : 'transparent',
                    color: isActive ? C.blanc : C.grisF,
                    border: 'none', borderRadius: 8, padding: '7px 16px',
                    fontSize: 13, fontWeight: isActive ? 700 : 500, cursor: 'pointer',
                    transition: 'all 0.18s', fontFamily: 'Lato, sans-serif', whiteSpace: 'nowrap',
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* Sélecteur de période (masqué dans l'onglet comptable, qui a son propre sélecteur de mois) */}
          {view === 'dashboard' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 20, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', background: C.blanc, borderRadius: 10, border: `1px solid ${C.grisCL}`, padding: 3, gap: 2 }}>
              {PERIODS.map(p => {
                const isActive = p.key === 'custom'
                  ? period === 'custom' || (period !== 'today' && period !== 'week' && period !== 'month' && period !== 'year')
                  : period === p.key;
                return (
                  <div key={p.key} style={{ position: 'relative' }} ref={p.key === 'custom' ? dropdownRef : null}>
                    <button
                      onClick={() => {
                        if (p.key === 'custom') {
                          setShowDropdown(v => !v);
                        } else {
                          setPeriod(p.key);
                          setCustomPreset('');
                          setShowDropdown(false);
                          setShowDatePickers(false);
                        }
                      }}
                      style={{
                        background: isActive ? C.orange : 'transparent',
                        color: isActive ? C.blanc : C.grisF,
                        border: 'none', borderRadius: 8,
                        padding: '6px 14px', fontSize: 13,
                        fontWeight: isActive ? 700 : 500,
                        cursor: 'pointer', transition: 'all 0.18s', fontFamily: 'Lato, sans-serif',
                        whiteSpace: 'nowrap',
                        display: 'flex', alignItems: 'center', gap: 5,
                      }}
                    >
                      {p.key === 'custom' ? customLabel : p.label}
                      {p.key === 'custom' && <span style={{ fontSize: 10, opacity: 0.8 }}>▾</span>}
                    </button>

                    {p.key === 'custom' && showDropdown && (
                      <div style={{
                        position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 100,
                        background: C.blanc, borderRadius: 12, border: `1px solid ${C.grisCL}`,
                        boxShadow: '0 8px 24px rgba(0,0,0,0.12)', minWidth: 200, overflow: 'hidden',
                      }}>
                        {CUSTOM_PRESETS.map((preset, idx) => (
                          <button
                            key={preset.key}
                            onClick={() => handlePresetSelect(preset.key)}
                            style={{
                              display: 'block', width: '100%', textAlign: 'left',
                              padding: '9px 16px', fontSize: 13, fontFamily: 'Lato, sans-serif',
                              background: customPreset === preset.key ? `${C.orange}15` : 'transparent',
                              color: customPreset === preset.key ? C.orange : C.grisF,
                              fontWeight: customPreset === preset.key ? 700 : 500,
                              border: 'none', cursor: 'pointer',
                              borderTop: idx === CUSTOM_PRESETS.length - 1 ? `1px solid ${C.grisCL}` : 'none',
                              transition: 'background 0.12s',
                            }}
                            onMouseEnter={e => e.currentTarget.style.background = `${C.orange}10`}
                            onMouseLeave={e => e.currentTarget.style.background = customPreset === preset.key ? `${C.orange}15` : 'transparent'}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {showDatePickers && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
                  style={{ border: `1px solid ${C.grisCL}`, borderRadius: 8, padding: '7px 10px', fontSize: 13, fontFamily: 'Lato', color: C.grisTF, background: C.blanc }} />
                <span style={{ color: C.grisM, fontSize: 13 }}>→</span>
                <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
                  style={{ border: `1px solid ${C.grisCL}`, borderRadius: 8, padding: '7px 10px', fontSize: 13, fontFamily: 'Lato', color: C.grisTF, background: C.blanc }} />
                <button onClick={handleApplyCustom}
                  style={{ background: C.saphir, color: C.blanc, border: 'none', borderRadius: 8, padding: '7px 14px', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Lato' }}>
                  Appliquer
                </button>
              </div>
            )}
          </div>
          )}

          {view === 'comptable' && (
            <ComptableView
              data={comptableData}
              loading={comptableLoading}
              periodLabel={comptableMonthLabel}
              range={comptableRange}
              months={comptableMonths}
              selectedMonth={comptableMonth}
              onMonthChange={setComptableMonth}
            />
          )}

          {view === 'dashboard' && (
          <>
          {/* Erreur */}
          {error && (
            <div style={{ background: '#fff0f0', border: `1px solid ${C.rouge}30`, borderRadius: 10, padding: '12px 16px', marginBottom: 20, color: C.rouge, fontSize: 13 }}>
              {error}
            </div>
          )}

          {/* Skeleton / loading */}
          {loading && (
            <div style={{ display: 'grid', gridTemplateColumns: `repeat(${gridCols}, 1fr)`, gap: 14, marginBottom: 24 }}>
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} style={{ background: C.blanc, borderRadius: 14, height: 96, boxShadow: '0 1px 3px rgba(0,0,0,0.07)', borderTop: `3px solid ${C.grisCL}`, animation: 'pulse 1.5s ease-in-out infinite' }} />
              ))}
            </div>
          )}

          {/* KPI Grid */}
          {!loading && data && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: `repeat(${gridCols}, 1fr)`, gap: 14, marginBottom: 24 }}>
                {kpis.map(k => <KpiCard key={k.label} {...k} onSelect={() => openMetric(k)} />)}
              </div>

              {/* Graphique */}
              <div style={{ background: C.blanc, borderRadius: 14, padding: '20px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)', marginBottom: 24 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF }}>Évolution financière</div>
                    <div style={{ fontSize: 12, color: C.grisM, marginTop: 2 }}>CA HT vs Profit HT sur la période</div>
                  </div>
                  <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <div style={{ width: 12, height: 3, borderRadius: 99, background: C.saphir }} />
                      <span style={{ fontSize: 12, color: C.grisM, fontWeight: 600 }}>CA HT (période)</span>
                    </div>
                    {prevData?.series && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <svg width="18" height="4" viewBox="0 0 18 4"><line x1="0" y1="2" x2="18" y2="2" stroke={C.orange} strokeWidth="2.5" strokeDasharray="5 3" /></svg>
                        <div>
                          <span style={{ fontSize: 12, color: C.grisM, fontWeight: 600 }}>CA HT (période préc.)</span>
                          {prevData.dateFrom && (
                            <span style={{ fontSize: 11, color: C.grisM, fontWeight: 400, marginLeft: 4 }}>
                              {new Date(prevData.dateFrom + 'T12:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}
                              {prevData.dateFrom !== prevData.dateTo && ` – ${new Date(prevData.dateTo + 'T12:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}`}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <MainChart series={data.series} prevSeries={prevData?.series} granularity={data.granularity} />
              </div>

              {/* Bas de page : breakdown + récap */}
              <div style={{ display: 'grid', gridTemplateColumns: windowW >= 860 ? '1fr 1fr' : '1fr', gap: 14 }}>

                {/* Décomposition des coûts */}
                <div style={{ background: C.blanc, borderRadius: 14, padding: '20px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)' }}>
                  <div style={{ marginBottom: 18 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF }}>Décomposition des coûts</div>
                    <div style={{ fontSize: 12, color: C.grisM, marginTop: 2 }}>Sur le CA HT net de la période</div>
                  </div>
                  <CostBar label="Coût produits" value={data.kpis.cout_produits} total={data.kpis.ca_ht_net} color={C.saphir} />
                  <CostBar label="Frais de port réels" value={data.kpis.frais_port_reel} total={data.kpis.ca_ht_net} color={C.orange} />
                  <CostBar label="Frais de paiement" value={data.kpis.frais_paiement} total={data.kpis.ca_ht_net} color={C.bleu} />
                  <div style={{ borderTop: `1px solid ${C.grisCL}`, paddingTop: 14, marginTop: 14, display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 13, fontWeight: 700, color: C.grisF }}>Total coûts</span>
                    <span style={{ fontSize: 14, fontWeight: 800, color: C.grisTF }}>
                      {fmtEur(data.kpis.cout_produits + data.kpis.frais_port_reel + data.kpis.frais_paiement)}
                    </span>
                  </div>
                </div>

                {/* Récapitulatif */}
                <div style={{ background: C.blanc, borderRadius: 14, padding: '20px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)' }}>
                  <div style={{ marginBottom: 18 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF }}>Récapitulatif</div>
                    <div style={{ fontSize: 12, color: C.grisM, marginTop: 2 }}>Résumé de la période sélectionnée</div>
                  </div>
                  {[
                    { label: 'CA TTC Brut', value: fmtEur(data.kpis.ca_ttc_brut), color: C.orange },
                    { label: 'Remboursements TTC', value: '− ' + fmtEur(data.kpis.remboursements_ttc), color: C.rouge },
                    { label: 'TVA', value: '− ' + fmtEur(data.kpis.tva), color: C.grisM },
                    { label: 'CA HT Net', value: fmtEur(data.kpis.ca_ht_net), color: C.saphir, bold: true },
                    { label: '— Coût produits', value: '− ' + fmtEur(data.kpis.cout_produits), color: C.grisF },
                    { label: '— Frais port réels', value: '− ' + fmtEur(data.kpis.frais_port_reel), color: C.grisF },
                    { label: '— Frais paiement', value: '− ' + fmtEur(data.kpis.frais_paiement), color: C.grisF },
                  ].map(row => (
                    <div key={row.label} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <span style={{ fontSize: 13, color: C.grisF, fontWeight: row.bold ? 700 : 500 }}>{row.label}</span>
                      <span style={{ fontSize: 13, fontWeight: row.bold ? 800 : 600, color: row.color }}>{row.value}</span>
                    </div>
                  ))}
                  <div style={{ borderTop: `1px solid ${C.grisCL}`, paddingTop: 14, marginTop: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.grisTF }}>Profit HT</span>
                      <span style={{ fontSize: 11, color: C.grisM, marginLeft: 8 }}>marge {fmtPct(data.kpis.marge_ht)}</span>
                    </div>
                    <span style={{ fontSize: 17, fontWeight: 800, color: data.kpis.profit_ht >= 0 ? C.vert : C.rouge }}>
                      {fmtEur(data.kpis.profit_ht)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Total par pays */}
              <div style={{ background: C.blanc, borderRadius: 14, padding: '20px 24px', boxShadow: '0 1px 3px rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.05)', marginTop: 14 }}>
                <div style={{ marginBottom: 18 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: C.grisTF }}>Total par pays</div>
                  <div style={{ fontSize: 12, color: C.grisM, marginTop: 2 }}>CA par pays de facturation, du plus élevé au plus faible</div>
                </div>
                <CountryTable rows={data.byCountry} />
              </div>
            </>
          )}
          </>
          )}
        </main>
      </main>
    </AppShell>
  );
}
