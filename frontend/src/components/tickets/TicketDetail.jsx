import { useState, useEffect, useRef, useCallback, useContext, createContext, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import StatusBadge from './StatusBadge';
import { useTicketStatuses } from './useTicketStatuses';
import { useTicketPresence } from './useTicketPresence';
import { TICKETS_COLOR, formatTicketId, senderBlockInfo } from './ticketConstants';
import { formatDate, formatDateUTC } from '../../utils/dateUtils';
import { getTrackingUrl } from '../../utils/trackingUtils';
import { getCountryLabel } from '../../utils/countries';
import { AuthContext } from '../../context/AuthContext';
import { useOpenTickets } from '../../context/OpenTicketsContext';
import OrderCard from './OrderCard';
import OrderReturnsBox from '../returns/OrderReturnsBox';
import { buildPlaceholderContext, applyPlaceholders, parseInputTags, applyInputTags, findUnresolvedTags } from './macroPlaceholders';
import MacroInputsModal from './MacroInputsModal';
import RichEditor from './RichEditor';
import { markdownTextToHtml, isHtml, sanitizeHtml, escapeHtml, decodeHtml } from './richText';
import { useIsMobile } from '../../hooks/useIsMobile';
import Drawer from '../Drawer';
import useTicketsAccess from './useTicketsAccess';
import { openSavStream } from './savStream';
import { DishonestTicketBanner } from '../DishonestFlagPanel';

const C = {
  orange: '#E28F00', rouge: '#DE2020',
  vert: '#4AB866', bleu: '#0071EB',
  grisTL: '#F2F6F8', grisCL: '#E2E2E2', grisM: '#8A99A4',
  grisF: '#626E85', grisTF: '#2a2e38', blanc: '#fff',
};

const API = '/api/sav';
// Préférence "fermer le ticket après envoi" (hors mode Play), persistée.
const CLOSE_AFTER_SEND_KEY = 'yv.tickets.afterSendClose';

function shade(hex, amt) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  const adj = c => Math.max(0, Math.min(255, Math.round(c + 255 * amt)));
  return '#' + adj(r).toString(16).padStart(2, '0') + adj(g).toString(16).padStart(2, '0') + adj(b).toString(16).padStart(2, '0');
}

// En-tête d'un tiroir mobile (titre + bouton fermer).
function DrawerHeader({ title, onClose }) {
  return (
    <div style={{
      flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      padding: '14px 16px', borderBottom: `1px solid ${C.grisCL}`, background: C.blanc,
    }}>
      <span style={{ fontSize: 15, fontWeight: 800, color: C.grisTF, fontFamily: "'Tilt Warp', cursive" }}>{title}</span>
      <button
        onClick={onClose}
        aria-label="Fermer"
        style={{
          width: 32, height: 32, borderRadius: 7, border: 'none', cursor: 'pointer',
          background: C.grisTL, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0,
        }}
      >
        <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke={C.grisF} strokeWidth="2.2" strokeLinecap="round">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </div>
  );
}

// Détecte une mention de pièce jointe dans le texte d'un message (façon Gmail :
// "oubli de pièce jointe"). On retire le HTML, on normalise les accents/casse,
// et on cherche les variantes courantes (pièce jointe, ci-joint, joint…).
// « vous trouverez / veuillez trouver » seuls sont trop larges (« vous trouverez
// ici », « ci-dessous »…) : les vrais cas sont déjà couverts par ci-joint / en
// pièce jointe / en annexe.
const ATTACHMENT_HINT_RE = /\b(pieces?\s*jointes?|ci[-\s]?joint(?:e|s|es)?|ci[-\s]?annex|en\s+piece\s*jointe|en\s+annexe|je\s+(?:vous\s+)?joins?|joint(?:e|s|es)?\s+(?:a\s+|au\s+|dans\s+|ce\s+))/i;

function mentionsAttachment(html) {
  if (!html) return false;
  const text = String(html)
    .replace(/<[^>]*>/g, ' ')         // retire les balises
    .normalize('NFD').replace(/[̀-ͯ]/g, ''); // retire les accents
  return ATTACHMENT_HINT_RE.test(text);
}

// ─── Icônes ───────────────────────────────────────────────────────────────────
const Ic = {
  Pencil: ({ size = 13, color = C.grisM }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  ),
  Back: ({ size = 14, color = 'currentColor' }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 12H5" /><path d="M12 19l-7-7 7-7" />
    </svg>
  ),
  Mail: ({ size = 13, color = C.grisM }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" />
    </svg>
  ),
  Chev: ({ size = 11, color = 'currentColor' }) => (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none">
      <path d="M2 4 L6 8 L10 4" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  More: ({ size = 16, color = C.grisM }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
    </svg>
  ),
  History: ({ size = 14, color = C.grisF }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" />
    </svg>
  ),
  External: ({ size = 12, color = C.bleu }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 17L17 7M9 7h8v8" />
    </svg>
  ),
  Copy: ({ size = 12, color = C.grisM }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </svg>
  ),
  Pin: ({ size = 14, color = C.grisF }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 17v5" /><path d="M9 2h6l-1 7 4 4H6l4-4z" />
    </svg>
  ),
  Send: ({ size = 14, color = '#fff' }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M22 2L11 13" /><path d="M22 2L15 22l-4-9-9-4 20-7z" />
    </svg>
  ),
  Attach: ({ size = 14, color = C.grisF }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21.4 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  ),
  Truck: ({ size = 12, color = 'currentColor' }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="1" y="6" width="14" height="11" rx="1" /><path d="M15 9h4l3 4v4h-7z" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="19" r="2" />
    </svg>
  ),
  User: ({ size = 14, color = C.grisF }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
    </svg>
  ),
};

function iconBtn() {
  return {
    width: 32, height: 32, borderRadius: 7,
    background: 'transparent', border: 'none',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    cursor: 'pointer', padding: 0, transition: 'background 0.12s',
  };
}

// ─── Bouton « Copier le lien » ────────────────────────────────────────────────
// Copie une URL partageable du ticket (ex. à coller sur Slack). L'URL pointe
// vers /tickets/:id qui ouvre l'onglet correspondant (cf. TicketDetailPage).
function CopyLinkButton({ ticketId }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    const url = `${window.location.origin}/tickets/${ticketId}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // Fallback si clipboard indisponible (contexte non sécurisé)
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <button
      type="button"
      onClick={copy}
      title="Copier le lien du ticket (à partager sur Slack…)"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 6,
        padding: '6px 11px', borderRadius: 7, flexShrink: 0,
        border: `1px solid ${copied ? C.vert : C.grisCL}`,
        background: copied ? '#EAF7EE' : C.blanc,
        color: copied ? C.vert : C.grisF,
        fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
        whiteSpace: 'nowrap', transition: 'all 0.12s',
      }}
    >
      <Ic.Copy size={13} color={copied ? C.vert : C.grisM} />
      {copied ? 'Lien copié' : 'Copier le lien'}
    </button>
  );
}

// ─── Avatar ───────────────────────────────────────────────────────────────────
function Avatar({ name, size = 34 }) {
  const initials = (name || '?').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
  return (
    <div style={{
      width: size, height: size, borderRadius: '50%',
      background: `linear-gradient(135deg, ${TICKETS_COLOR}, ${shade(TICKETS_COLOR, -0.25)})`,
      color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontSize: Math.max(10, size * 0.38), fontWeight: 800, flexShrink: 0,
      boxShadow: '0 1px 2px rgba(0,0,0,0.18)',
    }}>
      {initials}
    </div>
  );
}

// ─── Lightbox (viewer d'images en popup) ──────────────────────────────────────
// Contexte partagé par tout le thread : chaque image de pièce jointe s'enregistre
// dans une galerie commune et ouvre le viewer plein écran au bon index, avec
// navigation ‹ › entre toutes les images du ticket et téléchargement.
const LightboxContext = createContext(null);

function LightboxProvider({ children }) {
  // Galerie : liste d'images { url, name } enregistrées par les pièces jointes,
  // dans l'ordre du DOM (registre à clés stables pour conserver l'ordre).
  const registry = useRef(new Map()); // key -> { url, name }
  const [, force] = useState(0);
  const [openUrl, setOpenUrl] = useState(null); // url de l'image affichée (ou null)

  const register = useCallback((key, img) => {
    registry.current.set(key, img);
    force(n => n + 1);
    return () => { registry.current.delete(key); force(n => n + 1); };
  }, []);

  const open = useCallback((url) => setOpenUrl(url), []);
  const close = useCallback(() => setOpenUrl(null), []);

  const images = useMemo(() => Array.from(registry.current.values()), [registry.current.size, openUrl]);
  const index = openUrl ? images.findIndex(im => im.url === openUrl) : -1;

  const go = useCallback((delta) => {
    setOpenUrl(cur => {
      const list = Array.from(registry.current.values());
      const i = list.findIndex(im => im.url === cur);
      if (i < 0 || list.length === 0) return cur;
      const next = (i + delta + list.length) % list.length;
      return list[next].url;
    });
  }, []);

  const ctx = useMemo(() => ({ register, open }), [register, open]);

  return (
    <LightboxContext.Provider value={ctx}>
      {children}
      {index >= 0 && (
        <ImageLightbox
          image={images[index]}
          index={index}
          total={images.length}
          onPrev={() => go(-1)}
          onNext={() => go(1)}
          onClose={close}
        />
      )}
    </LightboxContext.Provider>
  );
}

function ImageLightbox({ image, index, total, onPrev, onNext, onClose }) {
  const hasNav = total > 1;

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && hasNav) onPrev();
      else if (e.key === 'ArrowRight' && hasNav) onNext();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [hasNav, onPrev, onNext, onClose]);

  const download = async () => {
    try {
      const res = await fetch(image.url);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = image.name || 'image';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch {
      window.open(image.url, '_blank', 'noopener');
    }
  };

  const navBtn = (onClick, side) => (
    <button type="button" onClick={(e) => { e.stopPropagation(); onClick(); }}
      style={{
        position: 'absolute', [side]: 18, top: '50%', transform: 'translateY(-50%)',
        width: 48, height: 48, borderRadius: '50%', border: 'none', cursor: 'pointer',
        background: 'rgba(255,255,255,0.12)', color: '#fff', backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'background 0.15s',
      }}
      onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.25)'}
      onMouseLeave={e => e.currentTarget.style.background = 'rgba(255,255,255,0.12)'}
    >
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        {side === 'left' ? <path d="M15 18l-6-6 6-6" /> : <path d="M9 18l6-6-6-6" />}
      </svg>
    </button>
  );

  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 9999,
        background: 'rgba(15,18,22,0.88)', backdropFilter: 'blur(2px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}
    >
      {/* Barre du haut : compteur + actions */}
      <div style={{ position: 'absolute', top: 0, left: 0, right: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px' }}>
        <div style={{ color: 'rgba(255,255,255,0.85)', fontSize: 13, fontWeight: 700, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span>{image.name || 'Image'}</span>
          {total > 1 && <span style={{ color: 'rgba(255,255,255,0.55)', fontWeight: 600 }}>{index + 1} / {total}</span>}
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button type="button" onClick={(e) => { e.stopPropagation(); download(); }}
            title="Télécharger"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '8px 14px', borderRadius: 8, border: 'none', cursor: 'pointer', background: 'rgba(255,255,255,0.14)', color: '#fff', fontSize: 12.5, fontWeight: 700, fontFamily: 'Lato, sans-serif' }}
            onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.26)'}
            onMouseLeave={e => e.currentTarget.style.background = 'rgba(255,255,255,0.14)'}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="M7 10l5 5 5-5" /><path d="M12 15V3" />
            </svg>
            Télécharger
          </button>
          <button type="button" onClick={(e) => { e.stopPropagation(); onClose(); }}
            title="Fermer (Échap)"
            style={{ width: 38, height: 38, borderRadius: 8, border: 'none', cursor: 'pointer', background: 'rgba(255,255,255,0.14)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.26)'}
            onMouseLeave={e => e.currentTarget.style.background = 'rgba(255,255,255,0.14)'}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 6L6 18" /><path d="M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      {hasNav && navBtn(onPrev, 'left')}
      {hasNav && navBtn(onNext, 'right')}

      <img
        src={image.url}
        alt={image.name}
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '88vw', maxHeight: '82vh', objectFit: 'contain', borderRadius: 8, boxShadow: '0 8px 40px rgba(0,0,0,0.5)' }}
      />
    </div>,
    document.body
  );
}

// ─── Pièce jointe ─────────────────────────────────────────────────────────────
function AttachmentItem({ att, ticketId }) {
  const isImage = att.mime?.startsWith('image/');
  const rawUrl = att.url || `/api/sav/attachments/${ticketId}/${att.filename}`;
  // Le HEIC (photos iPhone) n'est pas affichable par les navigateurs hors Safari :
  // on demande au backend une version JPEG convertie à la volée pour l'affichage.
  const name = att.original_name || att.filename || '';
  const isHeic = /image\/hei[cf]/i.test(att.mime || '') || /\.hei[cf]$/i.test(name);
  const url = isHeic ? `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}format=jpeg` : rawUrl;
  // Le fichier servi est un JPEG : on aligne le nom affiché/téléchargé.
  const displayName = isHeic ? name.replace(/\.hei[cf]$/i, '.jpg') : (att.original_name || name);
  const sizeKb = att.size ? `${(att.size / 1024).toFixed(0)} Ko` : '';
  const lightbox = useContext(LightboxContext);

  // Enregistre l'image dans la galerie partagée du thread (pour la navigation).
  useEffect(() => {
    if (!isImage || !lightbox) return;
    return lightbox.register(url, { url, name: displayName });
  }, [isImage, lightbox, url, displayName]);

  if (isImage) {
    // Sans provider (cas isolé), fallback sur l'ancien comportement (nouvel onglet).
    if (!lightbox) {
      return (
        <a href={url} target="_blank" rel="noopener noreferrer" style={{ display: 'inline-block', marginRight: 8, marginTop: 6 }}>
          <img src={url} alt={displayName} style={{ height: 80, borderRadius: 6, border: `1px solid ${C.grisCL}`, objectFit: 'cover' }} />
        </a>
      );
    }
    return (
      <button type="button" onClick={() => lightbox.open(url)}
        title="Cliquer pour agrandir"
        style={{ display: 'inline-block', marginRight: 8, marginTop: 6, padding: 0, border: 'none', background: 'transparent', cursor: 'zoom-in' }}
      >
        <img src={url} alt={displayName} style={{ height: 80, borderRadius: 6, border: `1px solid ${C.grisCL}`, objectFit: 'cover', display: 'block' }} />
      </button>
    );
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" style={{
      display: 'inline-flex', alignItems: 'center', gap: 6,
      padding: '4px 10px', marginRight: 6, marginTop: 6,
      background: C.grisTL, border: `1px solid ${C.grisCL}`,
      borderRadius: 6, fontSize: 12, color: TICKETS_COLOR, textDecoration: 'none', fontWeight: 600,
    }}>
      📎 {displayName} {sizeKb && <span style={{ color: C.grisM, fontWeight: 400 }}>({sizeKb})</span>}
    </a>
  );
}

// ─── Rendu texte avec liens markdown ──────────────────────────────────────────
// Rendu d'un body au format markdown-like (ancien format : [texte](url) + sauts
// de ligne bruts). Conservé en fallback pour les messages d'avant l'éditeur riche.
function renderMarkdownBody(text) {
  if (!text) return null;
  text = decodeHtml(text);
  // Découpe sur les liens markdown [texte](url)
  const parts = [];
  const re = /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g;
  let last = 0, match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(
      <a key={match.index} href={match[2]} target="_blank" rel="noopener noreferrer"
        style={{ color: TICKETS_COLOR, fontWeight: 600, textDecoration: 'underline', wordBreak: 'break-all' }}>
        {match[1]}
      </a>
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

// ─── Message style messagerie ─────────────────────────────────────────────────
function Message({ msg, ticketId }) {
  const atts = msg.attachments || [];
  const isPrivate = !!msg.is_private;
  const isAgent = !!msg.is_agent;
  const sendFailed = !!msg.send_failed;
  const mergedFrom = msg.merged_from || null; // message rapatrié d'un ticket fusionné

  // Message système (fusion de tickets, etc.) : séparateur centré, visible.
  if (msg.is_system) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '20px 0 22px' }}>
        <div style={{ flex: 1, height: 2, background: '#C9D4DC', borderRadius: 2 }} />
        <span style={{
          fontSize: 12, fontWeight: 800, color: C.grisF,
          background: '#E3E9EE', border: '1px solid #C9D4DC',
          borderRadius: 20, padding: '5px 14px', whiteSpace: 'nowrap',
          letterSpacing: '0.1px',
        }}>
          🔀 {msg.body?.replace(/^—\s*|\s*—$/g, '') || 'Fusion'}
        </span>
        <div style={{ flex: 1, height: 2, background: '#C9D4DC', borderRadius: 2 }} />
      </div>
    );
  }

  // Couleurs bulle. Un message fusionné (rapatrié d'un autre ticket) prend un
  // fond gris distinctif — sauf s'il a déjà une couleur forte (échec/note privée).
  let bgBubble, borderBubble, boxShadowBubble;
  if (sendFailed) {
    bgBubble = '#FDEAEA'; borderBubble = '#E89A9A';
    boxShadowBubble = '0 1px 4px rgba(183,29,29,0.12)';
  } else if (isPrivate) {
    bgBubble = '#FFFDE7'; borderBubble = '#F6C613';
    boxShadowBubble = '0 1px 4px rgba(246,198,19,0.15)';
  } else if (mergedFrom) {
    bgBubble = '#EDF1F4'; borderBubble = '#D2DBE2';
    boxShadowBubble = '0 1px 3px rgba(0,0,0,0.05)';
  } else if (isAgent) {
    bgBubble = '#EAF2FF'; borderBubble = '#B8D4FF';
    boxShadowBubble = '0 1px 3px rgba(0,0,0,0.06)';
  } else {
    bgBubble = C.blanc; borderBubble = C.grisCL;
    boxShadowBubble = '0 1px 3px rgba(0,0,0,0.04)';
  }

  return (
    <div style={{
      display: 'flex',
      flexDirection: isAgent ? 'row-reverse' : 'row',
      gap: 10,
      marginBottom: 20,
      paddingLeft: isAgent ? 60 : 0,
      paddingRight: isAgent ? 0 : 60,
    }}>
      <Avatar name={msg.from} size={34} />
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: isAgent ? 'flex-end' : 'flex-start' }}>
        {/* Nom + badges + date */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4, flexWrap: 'wrap', flexDirection: isAgent ? 'row-reverse' : 'row' }}>
          <strong style={{ fontSize: 13, color: C.grisF }}>{msg.from}</strong>
          {!isAgent && <Ic.Mail color={C.grisM} size={12} />}
          {isPrivate && (
            <span style={{
              fontSize: 10, fontWeight: 700, color: '#92650A',
              background: '#FFF8E1', border: '1px solid #F6C613',
              borderRadius: 4, padding: '1px 6px',
            }}>Note privée</span>
          )}
          {sendFailed && (
            <span style={{
              fontSize: 10, fontWeight: 700, color: '#B71D1D',
              background: '#FFE5E5', border: '1px solid #E89A9A',
              borderRadius: 4, padding: '1px 6px',
            }}>⚠ Non envoyé</span>
          )}
          {mergedFrom && (
            <span style={{
              fontSize: 10, fontWeight: 700, color: C.grisF,
              background: '#E3E9EE', border: '1px solid #C9D4DC',
              borderRadius: 4, padding: '1px 6px',
            }}>🔀 Fusionné #{mergedFrom}</span>
          )}
          <span style={{ fontSize: 11, color: C.grisM }}>{formatDateUTC(msg.date, { time: true })}</span>
        </div>
        {/* Bulle — nouveau format : HTML (éditeur riche) sanitisé ; ancien
            format markdown-like : rendu via renderMarkdownBody + pre-wrap. */}
        {(() => {
          const bodyIsHtml = isHtml(msg.body);
          return (
            <div
              className={bodyIsHtml ? 'yv-msg-html' : undefined}
              style={{
                background: bgBubble,
                border: `1px solid ${borderBubble}`,
                borderRadius: isAgent ? '14px 4px 14px 14px' : '4px 14px 14px 14px',
                padding: '12px 16px',
                fontSize: 14, color: C.grisTF, lineHeight: 1.55,
                whiteSpace: bodyIsHtml ? 'normal' : 'pre-wrap', wordBreak: 'break-word',
                boxShadow: boxShadowBubble,
                maxWidth: '100%',
              }}
              {...(bodyIsHtml
                ? { dangerouslySetInnerHTML: { __html: sanitizeHtml(msg.body) } }
                : { children: renderMarkdownBody(msg.body) })}
            />
          );
        })()}
        {sendFailed && msg.error && (
          <div style={{
            marginTop: 4, fontSize: 11.5, color: '#B71D1D', fontWeight: 600,
            alignSelf: isAgent ? 'flex-end' : 'flex-start',
          }}>
            Ce message n'a pas été envoyé — {msg.error}
          </div>
        )}
        {/* Pièces jointes */}
        {atts.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', marginTop: 4, justifyContent: isAgent ? 'flex-end' : 'flex-start' }}>
            {atts.map((a, i) => <AttachmentItem key={i} att={a} ticketId={ticketId} />)}
          </div>
        )}
      </div>
    </div>
  );
}

// Styles du HTML rendu dans les bulles de message (liens, listes, paragraphes).
// Injectés une seule fois.
if (typeof document !== 'undefined' && !document.getElementById('yv-msg-html-styles')) {
  const el = document.createElement('style');
  el.id = 'yv-msg-html-styles';
  el.textContent = `
    .yv-msg-html p { margin: 0 0 8px; }
    .yv-msg-html p:last-child { margin-bottom: 0; }
    .yv-msg-html ul, .yv-msg-html ol { margin: 0 0 8px; padding-left: 22px; }
    .yv-msg-html li { margin: 2px 0; }
    .yv-msg-html a { color: ${TICKETS_COLOR}; font-weight: 600; text-decoration: underline; word-break: break-word; }
    .yv-msg-html img { max-width: 100%; max-height: 400px; border-radius: 6px; display: block; margin: 6px 0; }
  `;
  document.head.appendChild(el);
}

// ─── Emojis fréquents ─────────────────────────────────────────────────────────
const EMOJIS = ['😊','👍','🙏','😔','✅','❌','⚠️','📦','🚚','🔄','💡','📞','✉️','🎁','⏳','💰','🔍','📋','👋','😅'];

// ─── Composer ─────────────────────────────────────────────────────────────────
function ReplyComposer({
  ticketId, demandeur, agentName, agent, ticket, currentStatus,
  onReplySent, onSendFailed, onStatusChange,
  playMode = false, afterActionMode = 'next', onChangeAfterActionMode, onAdvance,
  onCloseTicket, onApplyMacroSubject, isMobile = false,
  lockedBy = null, lockedSince = null, onTyping = () => {},
}) {
  const [body, setBody] = useState(() => localStorage.getItem(`yv.tickets.draft.${ticketId}`) || '');
  // Verrou levé volontairement par l'agent : on n'enferme jamais quelqu'un qui
  // sait ce qu'il fait (collègue parti sans envoyer, travail à deux assumé).
  const [lockOverridden, setLockOverridden] = useState(false);
  // Un collègue a répondu pendant la rédaction : on demande confirmation.
  const [conflict, setConflict] = useState(false);
  const [conflictOverride, setConflictOverride] = useState(false);
  const locked = !!lockedBy && !lockOverridden;
  const [fmt, setFmt] = useState({ bold: false, italic: false, underline: false, bulletList: false });
  // Droit lecture seule : la note privée est le SEUL mode, rien ne part au client.
  const { canWrite } = useTicketsAccess();
  const [isPrivateChoice, setIsPrivate] = useState(false);
  const isPrivate = !canWrite || isPrivateChoice;
  const [modeOpen, setModeOpen] = useState(false);
  const [files, setFiles] = useState([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  // Garde-fou "oubli de PJ" : pop-up de confirmation quand le message mentionne
  // une pièce jointe mais qu'aucune n'est attachée.
  const [confirmNoAttachment, setConfirmNoAttachment] = useState(false);
  const [showEmojis, setShowEmojis] = useState(false);
  const [showLinkInput, setShowLinkInput] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkText, setLinkText] = useState('');
  const [editingLink, setEditingLink] = useState(false);
  const [selectedStatus, setSelectedStatus] = useState(currentStatus);
  const [statusOpen, setStatusOpen] = useState(false);
  const [statusMenuPos, setStatusMenuPos] = useState(null); // { left, bottom } en coords écran
  const [afterOpen, setAfterOpen] = useState(false);
  // Comportement après envoi/marquage (hors mode Play) : garder le ticket ouvert
  // (défaut, comportement actuel) ou fermer l'onglet et revenir à la liste.
  // Préférence persistée : c'est une habitude de l'agent, pas un choix par ticket.
  const [closeAfterSend, setCloseAfterSend] = useState(
    () => localStorage.getItem(CLOSE_AFTER_SEND_KEY) === 'true'
  );
  const [closeOpen, setCloseOpen] = useState(false);
  const [macros, setMacros] = useState([]);
  const [macroOpen, setMacroOpen] = useState(false);
  const [applyingMacro, setApplyingMacro] = useState(false);
  // Macro en attente de complétion : { macro, fields } — voir MacroInputsModal
  const [pendingMacro, setPendingMacro] = useState(null);
  // `statuses` sert au rendu, `activeStatuses` au sélecteur : un ticket portant
  // un statut désactivé reste lisible, mais on ne peut plus l'y remettre.
  const { statuses, activeStatuses, statusMap } = useTicketStatuses();
  const fileRef = useRef();
  const modeRef = useRef();
  const editorRef = useRef();
  const emojiRef = useRef();
  const linkRef = useRef();
  const statusRef = useRef();
  const afterRef = useRef();
  const closeRef = useRef();
  const macroRef = useRef();

  // Charger les macros au montage
  useEffect(() => {
    fetch('/api/sav/macros')
      .then(r => r.json())
      .then(d => { if (d.success) setMacros(d.macros || []); })
      .catch(() => {});
  }, []);

  // Fermer dropdown macros si clic extérieur
  useEffect(() => {
    if (!macroOpen) return;
    const handler = (e) => { if (macroRef.current && !macroRef.current.contains(e.target)) setMacroOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [macroOpen]);

  // Application d'une macro, en deux temps :
  //  1. si la macro contient des balises « à saisir » ({{?produit}}, {{?texte:…}}),
  //     on ouvre la pop-up de complétion et on attend les réponses de l'agent ;
  //  2. sinon (ou une fois la pop-up validée) → runMacro applique réellement.
  const applyMacro = async (macro) => {
    setMacroOpen(false);
    setError('');
    const fields = parseInputTags(macro.body, macro.subject);
    if (fields.length > 0) { setPendingMacro({ macro, fields }); return; }
    await runMacro(macro, {});
  };

  // Application effective :
  // - body et sujet : substitue les balises à saisir puis les balises {{...}}
  //   du ticket
  // - remplace body, applique sujet (si défini), présélectionne le statut
  // - télécharge la PJ et l'ajoute aux fichiers du composer
  const runMacro = async (macro, answers) => {
    setApplyingMacro(true);
    setError('');
    try {
      // Construire le contexte de substitution depuis le ticket + agent
      const ctx = buildPlaceholderContext({ ticket, agent, statusMap });

      // Body : remplace (avec balises substituées). Deux formats possibles :
      //  - HTML (macros créées avec l'éditeur riche) → substitution avec échappement
      //    des valeurs puis injection directe.
      //  - texte plain/markdown-like (anciennes macros) → conversion en HTML.
      // setHTML émet onChange → met body à jour.
      if (typeof macro.body === 'string' && macro.body) {
        const esc = isHtml(macro.body) ? escapeHtml : undefined;
        const filled = applyInputTags(macro.body, answers, esc);
        const html = isHtml(macro.body)
          ? applyPlaceholders(filled, ctx, escapeHtml)
          : markdownTextToHtml(applyPlaceholders(filled, ctx));
        editorRef.current?.setHTML(html);
      }
      // Sujet : applique via parent si défini sur la macro (avec balises substituées)
      if (macro.subject && onApplyMacroSubject) {
        onApplyMacroSubject(applyPlaceholders(applyInputTags(macro.subject, answers), ctx));
      }
      // Statut : présélectionne
      if (macro.sav_status) setSelectedStatus(macro.sav_status);
      // PJ : télécharge et ajoute à files (sans écraser ce que l'agent avait déjà)
      if (macro.attachment_url) {
        try {
          const res = await fetch(macro.attachment_url);
          const blob = await res.blob();
          const file = new File(
            [blob],
            macro.attachment_original_name || 'piece-jointe',
            { type: macro.attachment_mime || blob.type || 'application/octet-stream' }
          );
          setFiles(prev => [...prev, file]);
        } catch {
          setError('Pièce jointe de la macro indisponible');
        }
      }
    } finally {
      setApplyingMacro(false);
    }
  };

  // Fermer dropdown "Prochain ticket / Rester" si clic extérieur
  useEffect(() => {
    if (!afterOpen) return;
    const handler = (e) => { if (afterRef.current && !afterRef.current.contains(e.target)) setAfterOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [afterOpen]);

  // Fermer dropdown "Garder ouvert / Fermer le ticket" si clic extérieur
  useEffect(() => {
    if (!closeOpen) return;
    const handler = (e) => { if (closeRef.current && !closeRef.current.contains(e.target)) setCloseOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [closeOpen]);

  // Choix du comportement après envoi : persiste la préférence.
  const chooseCloseMode = (close) => {
    setCloseAfterSend(close);
    localStorage.setItem(CLOSE_AFTER_SEND_KEY, String(close));
    setCloseOpen(false);
  };

  // Resynchroniser le statut sélectionné quand le ticket change
  useEffect(() => { setSelectedStatus(currentStatus); }, [currentStatus, ticketId]);

  // Fermer dropdown statut si clic extérieur (le menu est rendu en portal,
  // donc hors de statusRef → on ignore aussi les clics dans le portal).
  useEffect(() => {
    if (!statusOpen) return;
    const handler = (e) => {
      if (statusRef.current?.contains(e.target)) return;
      if (e.target.closest?.('[data-status-menu]')) return;
      setStatusOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [statusOpen]);

  // Fermer emoji picker si clic extérieur
  useEffect(() => {
    if (!showEmojis) return;
    const handler = (e) => { if (emojiRef.current && !emojiRef.current.contains(e.target)) setShowEmojis(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showEmojis]);

  // Fermer lien input si clic extérieur
  useEffect(() => {
    if (!showLinkInput) return;
    const handler = (e) => { if (linkRef.current && !linkRef.current.contains(e.target)) setShowLinkInput(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showLinkInput]);

  // Insérer un emoji à la position du curseur (via l'éditeur riche)
  const insertEmoji = (emoji) => {
    editorRef.current?.insertText(emoji);
    setShowEmojis(false);
  };

  // Ouvrir le popup lien — si le curseur est dans un lien existant, mode édition
  const openLinkInput = () => {
    const linkInfo = editorRef.current?.getLinkAtCursor?.();
    if (linkInfo) {
      setLinkText(linkInfo.text);
      setLinkUrl(linkInfo.url);
      setEditingLink(true);
    } else {
      const selected = editorRef.current?.getSelectedText?.() || '';
      setLinkText(selected);
      setLinkUrl('');
      setEditingLink(false);
    }
    setShowLinkInput(true);
  };

  // Insérer ou modifier le lien dans l'éditeur riche
  const insertLink = () => {
    if (!linkUrl.trim()) return;
    const url = linkUrl.startsWith('http') ? linkUrl : `https://${linkUrl}`;
    if (editingLink) editorRef.current?.selectLinkAtCursor?.();
    editorRef.current?.setLink({ url, text: linkText.trim() });
    setLinkUrl('');
    setLinkText('');
    setEditingLink(false);
    setShowLinkInput(false);
  };

  useEffect(() => {
    localStorage.setItem(`yv.tickets.draft.${ticketId}`, body);
  }, [body, ticketId]);

  // Fermer le dropdown mode si clic extérieur
  useEffect(() => {
    if (!modeOpen) return;
    const handler = (e) => { if (modeRef.current && !modeRef.current.contains(e.target)) setModeOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [modeOpen]);

  const addFiles = (selected) => {
    const oversized = selected.filter(f => f.size > 25 * 1024 * 1024);
    if (oversized.length) { setError(`Fichier trop lourd (max 25 Mo) : ${oversized.map(f => f.name).join(', ')}`); return; }
    if (files.length + selected.length > 10) { setError('Maximum 10 fichiers'); return; }
    setError('');
    setFiles(prev => [...prev, ...selected]);
  };

  const handleFileChange = (e) => addFiles(Array.from(e.target.files));

  // Image collée (Ctrl+V) dans l'éditeur -> uploadée puis insérée inline dans le message
  const handleImageUpload = async (file) => {
    const fd = new FormData();
    fd.append('image', file);
    const res = await fetch(`${API}/${ticketId}/inline-image`, { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Erreur lors de l\'envoi de l\'image');
    return data.url;
  };

  const removeFile = (i) => setFiles(prev => prev.filter((_, idx) => idx !== i));

  // Étiquette retour jointe depuis le bloc Retours de la commande (OrderReturnsBox).
  useEffect(() => {
    const onAttach = (e) => {
      if (String(e.detail?.ticketId) !== String(ticketId) || !e.detail?.file) return;
      setFiles(prev => [...prev, e.detail.file]);
    };
    window.addEventListener('sav:attach-file', onAttach);
    return () => window.removeEventListener('sav:attach-file', onAttach);
  }, [ticketId]);

  // Vrai si l'éditeur contient du texte réel (Tiptap garde un <p></p> vide qui
  // ne doit pas compter comme du contenu). Fallback sur body si l'éditeur n'est
  // pas encore monté.
  const editorHasText = () => {
    const ref = editorRef.current;
    if (ref) return !ref.isEmpty();
    return !!body && body.replace(/<[^>]*>/g, '').trim().length > 0;
  };

  // Hors mode Play : si l'agent a choisi "Fermer le ticket", on referme l'onglet
  // (retour à la liste) après une action réussie. Le mode Play garde sa propre
  // logique d'avancement (onAdvance) et n'est pas concerné.
  const maybeCloseAfterSend = () => {
    if (!playMode && closeAfterSend && onCloseTicket) onCloseTicket();
  };

  // Point d'entrée du bouton "Envoyer". Garde-fou "oubli de PJ" façon Gmail :
  // si le message (réponse publique) mentionne une pièce jointe sans qu'aucune
  // ne soit attachée, on demande confirmation avant d'envoyer.
  const handleSend = async () => {
    const hasMessage = editorHasText();
    // Garde-fou : une balise restée en clair partirait telle quelle chez le client.
    if (hasMessage) {
      const leftovers = findUnresolvedTags(body);
      if (leftovers.length > 0) {
        setError(`Balise non remplie dans le message : ${leftovers.join(', ')} — complétez-la ou supprimez-la avant d'envoyer.`);
        return;
      }
    }
    if (hasMessage && files.length === 0 && !isPrivate && mentionsAttachment(body)) {
      setConfirmNoAttachment(true);
      return;
    }
    await proceedSend();
  };

  // Envoi : si message/PJ -> POST reply, puis si OK et statut a changé -> PUT status.
  // Si pas de message ni PJ -> juste changer le statut (si différent).
  const proceedSend = async () => {
    setConfirmNoAttachment(false);
    const hasContent = editorHasText() || files.length > 0;
    const statusChanged = selectedStatus && selectedStatus !== currentStatus;

    if (!hasContent && !statusChanged) return;

    setSending(true); setError('');

    // Cas 1 : pas de message, juste un changement de statut
    if (!hasContent && statusChanged) {
      try {
        await onStatusChange(selectedStatus);
        // Mode Play + "Prochain ticket disponible" -> on avance
        if (playMode && afterActionMode === 'next' && onAdvance) onAdvance();
        else maybeCloseAfterSend();
      } catch (e) {
        setError(e.message || 'Erreur changement statut');
      } finally {
        setSending(false);
      }
      return;
    }

    // Cas 2 : envoi du message (+ éventuel changement de statut ensuite)
    try {
      const fd = new FormData();
      fd.append('body', body);
      fd.append('agent_name', agentName || 'SAV Youvape');
      fd.append('is_private', isPrivate ? 'true' : 'false');
      // Nombre de messages que l'agent avait sous les yeux : le serveur refuse
      // l'envoi si le fil a bougé entre-temps (voir `expected_message_count`).
      // Une note interne n'est pas concernée : elle ne part pas au client, donc
      // deux notes simultanées ne se contredisent pas.
      if (!isPrivate && !conflictOverride && Array.isArray(ticket?.messages)) {
        fd.append('expected_message_count', String(ticket.messages.length));
      }
      files.forEach(f => fd.append('attachments', f));
      const res = await fetch(`${API}/${ticketId}/reply`, { method: 'POST', body: fd });
      const data = await res.json();
      if (res.status === 409 && data.conflict) {
        // Quelqu'un a répondu pendant la rédaction. On NE perd pas le brouillon :
        // l'agent relit le fil rafraîchi et décide s'il envoie quand même.
        setConflict(true);
        return;
      }
      if (!data.success) throw new Error(data.error || 'Erreur envoi');

      // Le message est enregistré (envoyé OU stocké avec send_failed côté backend)
      // → on vide le composer et on rafraîchit le fil dans tous les cas.
      setBody(''); setFiles([]);
      localStorage.removeItem(`yv.tickets.draft.${ticketId}`);
      onReplySent(data.ticket);

      if (data.send_failed) {
        // Envoi mail KO mais message conservé (badge "⚠ Non envoyé" dans le fil).
        // On n'applique PAS le changement de statut et on ne passe pas au suivant.
        setError(data.warning || "Le message a été enregistré mais l'email n'a pas pu être envoyé.");
        return;
      }

      // Si statut a changé → l'appliquer maintenant
      if (statusChanged) {
        try { await onStatusChange(selectedStatus); } catch { /* erreur silencieuse, le reply a réussi */ }
      }
      // Mode Play + "Prochain ticket disponible" -> on avance
      if (playMode && afterActionMode === 'next' && onAdvance) onAdvance();
      else maybeCloseAfterSend();
    } catch (e) {
      // Échec réseau / serveur (le backend n'a rien stocké) : on remonte un
      // message local "Non envoyé" pour ne pas perdre le texte de l'agent.
      onSendFailed?.({
        from: agentName || 'SAV Youvape',
        body,
        is_agent: true,
        is_private: isPrivate,
        date: new Date().toISOString(),
        attachments: [],
        send_failed: true,
        error: e.message,
      });
      setError(e.message);
    } finally {
      setSending(false);
    }
  };

  // body contient du HTML (ex. <p></p> vide) → on teste le texte réel.
  const bodyNotEmpty = !!body && body.replace(/<[^>]*>/g, '').trim().length > 0;
  const hasContent = bodyNotEmpty || files.length > 0;
  const statusChanged = selectedStatus && selectedStatus !== currentStatus;
  // Le verrou empêche réellement l'envoi, pas seulement l'affichage d'un
  // bandeau : sans ça, l'agent averti pourrait tout de même cliquer par réflexe.
  const canSend = (hasContent || statusChanged) && !locked;
  const currentStatusLabel = statusMap[selectedStatus]?.label || selectedStatus || '—';
  const sendBtnLabel = !hasContent && statusChanged
    ? `Marquer ${currentStatusLabel}`
    : `Envoyer comme ${currentStatusLabel}`;

  // Couleurs selon le mode
  const borderColor = bodyNotEmpty
    ? (isPrivate ? '#F6C613' : TICKETS_COLOR)
    : C.grisCL;
  const bgColor = isPrivate ? '#FFFDE7' : '#FCFEFF';
  const headerBg = isPrivate ? '#FFF8E1' : C.blanc;

  return (
    <div style={{
      background: C.blanc, borderTop: `1px solid ${C.grisCL}`,
      padding: isMobile ? '10px 12px 12px' : '14px 28px 16px',
      display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden',
    }}>
      <div style={{
        border: `1px solid ${borderColor}`,
        borderRadius: 12, background: bgColor, transition: 'all 0.2s',
        display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden',
      }}>
        {/* Header composer */}
        <div style={{
          padding: '10px 14px', borderBottom: `1px solid ${isPrivate ? '#F6C61340' : C.grisCL}`,
          display: 'flex', alignItems: 'center', gap: 12, fontSize: 13, color: C.grisF, flexWrap: 'wrap',
          background: headerBg, borderRadius: '12px 12px 0 0', transition: 'background 0.2s',
        }}>
          {/* Dropdown mode (absent en lecture seule : note privée imposée) */}
          {!canWrite ? (
            <span
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: '#92650A' }}
              title="Votre accès au SAV permet les notes internes, pas les réponses au client"
            >
              🔒 Note privée
            </span>
          ) : (
          <div style={{ position: 'relative' }} ref={modeRef}>
            <button
              onClick={() => setModeOpen(o => !o)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                fontWeight: 700, color: isPrivate ? '#92650A' : C.grisTF,
                background: 'none', border: 'none', cursor: 'pointer',
                fontFamily: 'Lato, sans-serif', fontSize: 13, padding: 0,
              }}
            >
              <Ic.Back size={11} color={isPrivate ? '#92650A' : C.grisTF} />
              {isPrivate ? '🔒 Note privée' : 'Réponse publique'}
              <Ic.Chev color={C.grisM} />
            </button>
            {modeOpen && (
              <div style={{
                position: 'absolute', top: '100%', left: 0, zIndex: 100,
                background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                boxShadow: '0 4px 16px rgba(0,0,0,0.1)', marginTop: 6,
                minWidth: 200, overflow: 'hidden',
              }}>
                <button
                  onClick={() => { setIsPrivate(false); setModeOpen(false); }}
                  style={{
                    width: '100%', textAlign: 'left', padding: '10px 14px',
                    background: !isPrivate ? `${TICKETS_COLOR}12` : 'transparent',
                    border: 'none', cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    fontSize: 13, fontWeight: !isPrivate ? 700 : 400, color: C.grisTF,
                    display: 'flex', alignItems: 'center', gap: 8,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                  onMouseLeave={e => e.currentTarget.style.background = !isPrivate ? `${TICKETS_COLOR}12` : 'transparent'}
                >
                  <span style={{ fontSize: 15 }}>✉️</span>
                  <div>
                    <div>Réponse publique</div>
                    <div style={{ fontSize: 11, color: C.grisM, fontWeight: 400 }}>Envoyée au client par email</div>
                  </div>
                </button>
                <button
                  onClick={() => { setIsPrivate(true); setModeOpen(false); }}
                  style={{
                    width: '100%', textAlign: 'left', padding: '10px 14px',
                    background: isPrivate ? '#FFF8E1' : 'transparent',
                    border: 'none', cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    fontSize: 13, fontWeight: isPrivate ? 700 : 400, color: C.grisTF,
                    display: 'flex', alignItems: 'center', gap: 8,
                    borderTop: `1px solid ${C.grisCL}`,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = '#FFF8E1'}
                  onMouseLeave={e => e.currentTarget.style.background = isPrivate ? '#FFF8E1' : 'transparent'}
                >
                  <span style={{ fontSize: 15 }}>🔒</span>
                  <div>
                    <div>Note privée</div>
                    <div style={{ fontSize: 11, color: C.grisM, fontWeight: 400 }}>Visible uniquement par l'équipe</div>
                  </div>
                </button>
              </div>
            )}
          </div>
          )}

          {!isPrivate && (
            <>
              <span>À</span>
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '3px 8px 3px 10px', background: C.blanc, border: `1px solid ${C.grisCL}`,
                borderRadius: 99, fontSize: 12, fontWeight: 600, color: C.grisF,
              }}>
                <Avatar name={demandeur} size={16} />{demandeur}
              </span>
            </>
          )}
          <div style={{ flex: 1 }} />
          {!isPrivate && (
            <a href="#" onClick={e => e.preventDefault()} style={{ color: C.bleu, textDecoration: 'none', fontWeight: 700, fontSize: 12.5 }}>CC</a>
          )}
        </div>

        {/* Collision effective : un message est arrivé pendant la rédaction.
            Le brouillon est intact, l'agent relit le fil (déjà rafraîchi en
            temps réel) et tranche lui-même. */}
        {conflict && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, margin: '0 14px 8px',
            padding: '9px 12px', borderRadius: 8,
            background: '#FEF2F2', border: '1px solid #FCA5A5', color: '#B3261E',
            fontSize: 12.5, fontWeight: 600,
          }}>
            <span style={{ fontSize: 15 }}>⚠️</span>
            <span style={{ flex: 1 }}>
              Un message est arrivé pendant que vous rédigiez. Relisez le fil avant d'envoyer.
            </span>
            <button
              onClick={() => { setConflict(false); setConflictOverride(true); }}
              style={{
                padding: '4px 10px', borderRadius: 6, border: '1px solid #FCA5A5',
                background: '#fff', color: '#B3261E', fontSize: 12, fontWeight: 700,
                cursor: 'pointer', fontFamily: 'Lato, sans-serif', whiteSpace: 'nowrap',
              }}
            >Envoyer quand même</button>
          </div>
        )}

        {/* Un collègue rédige : on avertit et on bloque l'envoi, sans jamais
            enfermer — le bouton lève le verrou pour qui sait ce qu'il fait. */}
        {locked && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, margin: '0 14px 8px',
            padding: '9px 12px', borderRadius: 8,
            background: '#FFF7ED', border: '1px solid #FDBA74', color: '#9A3412',
            fontSize: 12.5, fontWeight: 600,
          }}>
            <span style={{ fontSize: 15 }}>✍️</span>
            <span style={{ flex: 1 }}>
              <strong>{lockedBy}</strong> a une réponse en cours sur ce ticket
              {lockedSince ? ` (depuis ${draftAge(lockedSince)})` : ''}.
            </span>
            <button
              onClick={() => setLockOverridden(true)}
              style={{
                padding: '4px 10px', borderRadius: 6, border: '1px solid #FDBA74',
                background: '#fff', color: '#9A3412', fontSize: 12, fontWeight: 700,
                cursor: 'pointer', fontFamily: 'Lato, sans-serif', whiteSpace: 'nowrap',
              }}
            >Répondre quand même</button>
          </div>
        )}

        {/* Éditeur riche (Tiptap) — flex pour remplir l'espace, scroll interne */}
        <RichEditor
          editorRef={editorRef}
          value={body}
          onChange={(v) => {
            setBody(v);
            // Présence de texte, pas acte de frappe : un brouillon laissé de côté
            // continue de protéger le ticket (voir useTicketPresence.setTyping).
            onTyping(!!v && v.replace(/<[^>]*>/g, '').trim().length > 0);
          }}
          onStateChange={setFmt}
          onImageUpload={handleImageUpload}
          placeholder={isPrivate ? 'Ajouter une note interne…' : 'Tapez votre réponse…'}
        />

        {/* Fichiers en attente */}
        {files.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '0 14px 8px' }}>
            {files.map((f, i) => (
              <div key={i} style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '3px 10px', background: C.grisTL, border: `1px solid ${C.grisCL}`,
                borderRadius: 6, fontSize: 12, color: C.grisF,
              }}>
                📎 {f.name} <span style={{ color: C.grisM }}>({(f.size / 1024).toFixed(0)} Ko)</span>
                <button onClick={() => removeFile(i)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: C.grisM, padding: 0, fontSize: 14, lineHeight: 1 }}>×</button>
              </div>
            ))}
          </div>
        )}

        {/* Toolbar */}
        <div style={{ padding: '8px 14px', display: 'flex', alignItems: 'center', gap: 8, borderTop: `1px solid ${C.grisCL}`, position: 'relative' }}>
          {/* Formatage texte */}
          <button
            style={{ ...iconBtn(), background: fmt.bold ? `${TICKETS_COLOR}1A` : 'transparent', fontWeight: 800, fontSize: 15, color: fmt.bold ? TICKETS_COLOR : C.grisF }}
            title="Gras (Ctrl/Cmd+B)"
            onMouseDown={e => { e.preventDefault(); editorRef.current?.toggleBold(); }}
          >G</button>
          <button
            style={{ ...iconBtn(), background: fmt.italic ? `${TICKETS_COLOR}1A` : 'transparent', fontStyle: 'italic', fontSize: 15, color: fmt.italic ? TICKETS_COLOR : C.grisF }}
            title="Italique (Ctrl/Cmd+I)"
            onMouseDown={e => { e.preventDefault(); editorRef.current?.toggleItalic(); }}
          >I</button>
          <button
            style={{ ...iconBtn(), background: fmt.underline ? `${TICKETS_COLOR}1A` : 'transparent', textDecoration: 'underline', fontSize: 15, color: fmt.underline ? TICKETS_COLOR : C.grisF }}
            title="Souligné (Ctrl/Cmd+U)"
            onMouseDown={e => { e.preventDefault(); editorRef.current?.toggleUnderline(); }}
          >S</button>
          <button
            style={{ ...iconBtn(), background: fmt.bulletList ? `${TICKETS_COLOR}1A` : 'transparent', fontSize: 15, color: fmt.bulletList ? TICKETS_COLOR : C.grisF }}
            title="Liste à puces"
            onMouseDown={e => { e.preventDefault(); editorRef.current?.toggleBulletList(); }}
          >☰</button>

          <span style={{ width: 1, height: 18, background: C.grisCL, margin: '0 2px' }} />

          <button style={iconBtn()} title="Joindre un fichier" onClick={() => fileRef.current.click()}>
            <Ic.Attach />
          </button>
          <input ref={fileRef} type="file" multiple style={{ display: 'none' }} onChange={handleFileChange} />

          {/* Bouton lien */}
          <div style={{ position: 'relative' }} ref={linkRef}>
            <button
              style={{ ...iconBtn(), background: showLinkInput ? C.grisTL : 'transparent' }}
              title="Insérer un lien"
              onClick={() => showLinkInput ? setShowLinkInput(false) : openLinkInput()}
            >
              <span style={{ fontSize: 13, color: showLinkInput ? TICKETS_COLOR : C.grisF }}>🔗</span>
            </button>
            {showLinkInput && (
              <div style={{
                position: 'absolute', bottom: '100%', left: 0, zIndex: 200,
                background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 10,
                boxShadow: '0 4px 20px rgba(0,0,0,0.12)', padding: '12px 14px',
                marginBottom: 6, minWidth: 300,
              }}>
                <div style={{ fontSize: 11.5, fontWeight: 800, color: C.grisF, marginBottom: 10, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  {editingLink ? 'Modifier le lien' : 'Insérer un lien'}
                </div>
                {/* Champ texte affiché */}
                <div style={{ marginBottom: 8 }}>
                  <label style={{ fontSize: 11, fontWeight: 700, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.04em', display: 'block', marginBottom: 4 }}>
                    Texte affiché
                  </label>
                  <input
                    type="text"
                    value={linkText}
                    onChange={e => setLinkText(e.target.value)}
                    placeholder="ex. Suivre ma commande"
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); insertLink(); } if (e.key === 'Escape') setShowLinkInput(false); }}
                    style={{
                      width: '100%', padding: '7px 10px', border: `1px solid ${C.grisCL}`,
                      borderRadius: 6, fontSize: 13, fontFamily: 'Lato, sans-serif',
                      outline: 'none', color: C.grisTF, boxSizing: 'border-box',
                    }}
                    onFocus={e => e.target.style.borderColor = TICKETS_COLOR}
                    onBlur={e => e.target.style.borderColor = C.grisCL}
                  />
                </div>
                {/* Champ URL */}
                <div style={{ marginBottom: 10 }}>
                  <label style={{ fontSize: 11, fontWeight: 700, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.04em', display: 'block', marginBottom: 4 }}>
                    URL
                  </label>
                  <input
                    autoFocus
                    type="text"
                    value={linkUrl}
                    onChange={e => setLinkUrl(e.target.value)}
                    placeholder="https://..."
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); insertLink(); } if (e.key === 'Escape') setShowLinkInput(false); }}
                    style={{
                      width: '100%', padding: '7px 10px', border: `1px solid ${C.grisCL}`,
                      borderRadius: 6, fontSize: 13, fontFamily: 'Lato, sans-serif',
                      outline: 'none', color: C.grisTF, boxSizing: 'border-box',
                    }}
                    onFocus={e => e.target.style.borderColor = TICKETS_COLOR}
                    onBlur={e => e.target.style.borderColor = C.grisCL}
                  />
                </div>
                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                  <button
                    onClick={() => setShowLinkInput(false)}
                    style={{
                      padding: '7px 12px', background: 'transparent', color: C.grisF,
                      border: `1px solid ${C.grisCL}`, borderRadius: 6, fontSize: 12.5, fontWeight: 600,
                      cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    }}
                  >Annuler</button>
                  <button
                    onClick={insertLink}
                    style={{
                      padding: '7px 14px', background: TICKETS_COLOR, color: '#fff',
                      border: 'none', borderRadius: 6, fontSize: 12.5, fontWeight: 700,
                      cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    }}
                  >{editingLink ? 'Modifier' : 'Insérer'}</button>
                </div>
              </div>
            )}
          </div>

          {/* Bouton emoji */}
          <div style={{ position: 'relative' }} ref={emojiRef}>
            <button
              style={{ ...iconBtn(), background: showEmojis ? C.grisTL : 'transparent' }}
              title="Emoji"
              onClick={() => setShowEmojis(o => !o)}
            >
              <span style={{ fontSize: 14 }}>😀</span>
            </button>
            {showEmojis && (
              <div style={{
                position: 'absolute', bottom: '100%', left: 0, zIndex: 200,
                background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 10,
                boxShadow: '0 4px 20px rgba(0,0,0,0.12)', padding: '10px',
                marginBottom: 6,
              }}>
                <div style={{
                  display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)',
                  gap: 4,
                }}>
                  {EMOJIS.map(emoji => (
                    <button
                      key={emoji}
                      onClick={() => insertEmoji(emoji)}
                      style={{
                        width: 36, height: 36, background: 'transparent',
                        border: 'none', borderRadius: 6, cursor: 'pointer',
                        fontSize: 20, display: 'flex', alignItems: 'center', justifyContent: 'center',
                        transition: 'background 0.1s',
                      }}
                      onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                      onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div style={{ flex: 1 }} />
          <span style={{ width: 9, height: 9, borderRadius: '50%', background: C.vert, boxShadow: '0 0 0 3px rgba(74,184,102,0.18)' }} />
        </div>
      </div>

      {error && <div style={{ marginTop: 8, fontSize: 12.5, color: '#B71D1D' }}>{error}</div>}

      {/* Footer */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, flexWrap: 'wrap', flexShrink: 0 }}>
        {/* Bouton Macros + dropdown (une macro peut changer statut et sujet :
            réservé au plein accès) */}
        {canWrite && (
        <div style={{ position: 'relative' }} ref={macroRef}>
          <button
            onClick={() => setMacroOpen(o => !o)}
            disabled={applyingMacro}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              background: macroOpen ? C.grisTL : C.blanc, color: C.grisF, border: `1px solid ${C.grisCL}`,
              borderRadius: 8, padding: '8px 12px', fontSize: 12.5, fontWeight: 700,
              cursor: applyingMacro ? 'wait' : 'pointer', fontFamily: 'Lato, sans-serif',
            }}
            title={macros.length === 0 ? 'Aucune macro — créez-en dans Paramètres' : 'Appliquer une macro'}
          >
            ⚡ {applyingMacro ? 'Application…' : 'Appliquer une macro'} <Ic.Chev color={C.grisM} />
          </button>
          {macroOpen && (
            <div style={{
              position: 'absolute', bottom: '100%', left: 0, marginBottom: 6, zIndex: 200,
              background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 10,
              boxShadow: '0 -6px 24px rgba(0,0,0,0.12)', overflow: 'hidden',
              minWidth: 320, maxWidth: 420, maxHeight: 380, overflowY: 'auto',
            }}>
              {macros.length === 0 ? (
                <div style={{ padding: 14, fontSize: 12.5, color: C.grisM, textAlign: 'center' }}>
                  Aucune macro disponible.<br />
                  <span style={{ fontSize: 11.5 }}>Créez-en dans Paramètres → Macros</span>
                </div>
              ) : macros.map(m => {
                const statusObj = m.sav_status ? statusMap[m.sav_status] : null;
                return (
                  <button
                    key={m.id}
                    onClick={() => applyMacro(m)}
                    style={{
                      width: '100%', textAlign: 'left', padding: '10px 14px',
                      background: 'transparent', border: 'none', cursor: 'pointer',
                      fontFamily: 'Lato, sans-serif', display: 'block',
                      borderBottom: `1px solid ${C.grisCL}50`,
                    }}
                    onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                    onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 2 }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.grisTF }}>{m.name}</span>
                      {m.attachment_filename && (
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: C.grisM }}>📎</span>
                      )}
                      {statusObj && (
                        <span style={{ fontSize: 10.5, fontWeight: 700, background: statusObj.bg, color: statusObj.color, padding: '1px 6px', borderRadius: 99 }}>
                          → {statusObj.label}
                        </span>
                      )}
                    </div>
                    {m.description && (
                      <div style={{ fontSize: 11.5, color: C.grisF, lineHeight: 1.3 }}>{m.description}</div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        )}
        <div style={{ flex: 1 }} />

        {/* Dropdown "Prochain ticket / Rester sur le ticket" — visible uniquement en mode Play */}
        {playMode && (
          <div style={{ position: 'relative' }} ref={afterRef}>
            <button
              onClick={() => setAfterOpen(o => !o)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 5,
                background: 'transparent', border: 'none', cursor: 'pointer',
                fontSize: 12.5, color: C.grisF, fontWeight: 700,
                fontFamily: 'Lato, sans-serif', padding: '4px 6px',
              }}
              title="Comportement après envoi"
            >
              {afterActionMode === 'stay' ? 'Rester sur le ticket' : 'Prochain ticket'}
              <span style={{ display: 'inline-flex', transform: afterOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.18s' }}>
                <Ic.Chev color={C.grisM} />
              </span>
            </button>
            {afterOpen && (
              <div style={{
                position: 'absolute', bottom: '100%', right: 0, marginBottom: 6, zIndex: 200,
                background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 10,
                boxShadow: '0 -6px 24px rgba(0,0,0,0.12)', overflow: 'hidden', minWidth: 260,
              }}>
                <button
                  onClick={() => { onChangeAfterActionMode?.('next'); setAfterOpen(false); }}
                  style={{
                    width: '100%', textAlign: 'left', padding: '10px 14px',
                    background: afterActionMode === 'next' ? `${TICKETS_COLOR}10` : 'transparent',
                    border: 'none', cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    fontSize: 13, color: C.grisTF, fontWeight: afterActionMode === 'next' ? 700 : 500,
                    display: 'flex', alignItems: 'center', gap: 8,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                  onMouseLeave={e => e.currentTarget.style.background = afterActionMode === 'next' ? `${TICKETS_COLOR}10` : 'transparent'}
                >
                  <span style={{ width: 14, color: TICKETS_COLOR, fontWeight: 800 }}>
                    {afterActionMode === 'next' ? '✓' : ''}
                  </span>
                  <div>
                    <div>Prochain ticket disponible</div>
                    <div style={{ fontSize: 11, color: C.grisM, fontWeight: 400 }}>
                      Après envoi, passer au ticket suivant
                    </div>
                  </div>
                </button>
                <button
                  onClick={() => { onChangeAfterActionMode?.('stay'); setAfterOpen(false); }}
                  style={{
                    width: '100%', textAlign: 'left', padding: '10px 14px',
                    background: afterActionMode === 'stay' ? `${TICKETS_COLOR}10` : 'transparent',
                    border: 'none', cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    fontSize: 13, color: C.grisTF, fontWeight: afterActionMode === 'stay' ? 700 : 500,
                    display: 'flex', alignItems: 'center', gap: 8,
                    borderTop: `1px solid ${C.grisCL}`,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                  onMouseLeave={e => e.currentTarget.style.background = afterActionMode === 'stay' ? `${TICKETS_COLOR}10` : 'transparent'}
                >
                  <span style={{ width: 14, color: TICKETS_COLOR, fontWeight: 800 }}>
                    {afterActionMode === 'stay' ? '✓' : ''}
                  </span>
                  <div>
                    <div>Rester sur le ticket</div>
                    <div style={{ fontSize: 11, color: C.grisM, fontWeight: 400 }}>
                      Après envoi, ne pas changer de ticket
                    </div>
                  </div>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Ignorer : visible uniquement en mode Play, skip toujours vers le suivant */}
        {playMode && (
          <button
            onClick={() => onAdvance?.()}
            style={{
              background: C.blanc, color: C.grisF, border: `1px solid ${C.grisCL}`,
              borderRadius: 8, padding: '8px 16px', fontSize: 13, fontWeight: 700,
              cursor: 'pointer', fontFamily: 'Lato, sans-serif',
            }}
            title="Passer au ticket suivant sans envoyer ni changer le statut"
          >
            Ignorer
          </button>
        )}

        {/* Sélecteur "Garder ouvert / Fermer le ticket" — hors mode Play, à gauche
            du split-button. Détermine si l'onglet se ferme après envoi/marquage. */}
        {!playMode && onCloseTicket && (
          <div style={{ position: 'relative' }} ref={closeRef}>
            <button
              onClick={() => setCloseOpen(o => !o)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 5,
                background: 'transparent', border: 'none', cursor: 'pointer',
                fontSize: 12.5, color: C.grisF, fontWeight: 700,
                fontFamily: 'Lato, sans-serif', padding: '4px 6px',
              }}
              title="Comportement après envoi"
            >
              {closeAfterSend ? 'Fermer le ticket' : 'Garder le ticket ouvert'}
              <span style={{ display: 'inline-flex', transform: closeOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.18s' }}>
                <Ic.Chev color={C.grisM} />
              </span>
            </button>
            {closeOpen && (
              <div style={{
                position: 'absolute', bottom: '100%', left: 0, marginBottom: 6, zIndex: 200,
                background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 10,
                boxShadow: '0 -6px 24px rgba(0,0,0,0.12)', overflow: 'hidden', minWidth: 280,
              }}>
                <button
                  onClick={() => chooseCloseMode(false)}
                  style={{
                    width: '100%', textAlign: 'left', padding: '10px 14px',
                    background: !closeAfterSend ? `${TICKETS_COLOR}10` : 'transparent',
                    border: 'none', cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    fontSize: 13, color: C.grisTF, fontWeight: !closeAfterSend ? 700 : 500,
                    display: 'flex', alignItems: 'center', gap: 8,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                  onMouseLeave={e => e.currentTarget.style.background = !closeAfterSend ? `${TICKETS_COLOR}10` : 'transparent'}
                >
                  <span style={{ width: 14, color: TICKETS_COLOR, fontWeight: 800 }}>
                    {!closeAfterSend ? '✓' : ''}
                  </span>
                  <div>
                    <div>Garder le ticket ouvert</div>
                    <div style={{ fontSize: 11, color: C.grisM, fontWeight: 400 }}>
                      Après envoi, rester sur le ticket
                    </div>
                  </div>
                </button>
                <button
                  onClick={() => chooseCloseMode(true)}
                  style={{
                    width: '100%', textAlign: 'left', padding: '10px 14px',
                    background: closeAfterSend ? `${TICKETS_COLOR}10` : 'transparent',
                    border: 'none', cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                    fontSize: 13, color: C.grisTF, fontWeight: closeAfterSend ? 700 : 500,
                    display: 'flex', alignItems: 'center', gap: 8,
                    borderTop: `1px solid ${C.grisCL}`,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                  onMouseLeave={e => e.currentTarget.style.background = closeAfterSend ? `${TICKETS_COLOR}10` : 'transparent'}
                >
                  <span style={{ width: 14, color: TICKETS_COLOR, fontWeight: 800 }}>
                    {closeAfterSend ? '✓' : ''}
                  </span>
                  <div>
                    <div>Fermer le ticket</div>
                    <div style={{ fontSize: 11, color: C.grisM, fontWeight: 400 }}>
                      Après envoi, fermer l'onglet et revenir à la liste
                    </div>
                  </div>
                </button>
              </div>
            )}
          </div>
        )}

        {/* ── Split-button : Envoyer comme [Statut] ▾ ─────────────────────── */}
        <div style={{ position: 'relative', display: 'inline-flex' }} ref={statusRef}>
          {/* Partie gauche : envoi */}
          <button
            onClick={handleSend}
            disabled={sending || !canSend}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 7,
              background: (sending || !canSend) ? C.grisM : `linear-gradient(155deg, ${TICKETS_COLOR}, ${shade(TICKETS_COLOR, -0.2)})`,
              color: '#fff', border: 'none', borderRadius: canWrite ? '8px 0 0 8px' : 8, padding: '8px 16px',
              fontSize: 13, fontWeight: 700, cursor: (sending || !canSend) ? 'not-allowed' : 'pointer',
              fontFamily: 'Lato, sans-serif',
              boxShadow: (sending || !canSend) ? 'none' : `0 4px 12px ${TICKETS_COLOR}40, 0 1px 0 rgba(255,255,255,0.4) inset`,
              borderRight: '1px solid rgba(255,255,255,0.25)',
            }}
          >
            <Ic.Send /> {sending ? 'Envoi…' : !canWrite ? 'Ajouter la note' : (
              <span>
                {hasContent ? 'Envoyer comme ' : 'Marquer '}
                <strong style={{ fontWeight: 800 }}>{currentStatusLabel}</strong>
              </span>
            )}
          </button>
          {/* Partie droite : flèche dropdown (le statut est réservé au plein accès) */}
          {canWrite && (
          <button
            onClick={() => {
              setStatusOpen(o => {
                const next = !o;
                if (next && statusRef.current) {
                  const r = statusRef.current.getBoundingClientRect();
                  // Ancrage : aligné à droite du split-button, ouvre vers le haut.
                  // L'espace dispo au-dessus du bouton = r.top ; on garde 16px de marge haute.
                  setStatusMenuPos({
                    right: window.innerWidth - r.right,
                    bottom: window.innerHeight - r.top + 6,
                    maxHeight: Math.max(160, r.top - 16),
                  });
                }
                return next;
              });
            }}
            disabled={sending}
            style={{
              background: sending ? C.grisM : `linear-gradient(155deg, ${TICKETS_COLOR}, ${shade(TICKETS_COLOR, -0.2)})`,
              color: '#fff', border: 'none', borderRadius: '0 8px 8px 0',
              padding: '8px 10px', cursor: sending ? 'not-allowed' : 'pointer',
              display: 'inline-flex', alignItems: 'center',
              boxShadow: sending ? 'none' : `0 4px 12px ${TICKETS_COLOR}40, 0 1px 0 rgba(255,255,255,0.4) inset`,
            }}
            title="Changer le statut"
          >
            <span style={{ display: 'inline-flex', transform: statusOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.18s' }}>
              <Ic.Chev color="#fff" size={12} />
            </span>
          </button>
          )}

          {/* Dropdown statuts (ouvre vers le HAUT) — rendu en portal pour ne pas
              être rogné par les conteneurs overflow:hidden du composer. */}
          {statusOpen && statusMenuPos && createPortal(
            <div
              data-status-menu
              style={{
                position: 'fixed', right: statusMenuPos.right, bottom: statusMenuPos.bottom, zIndex: 3000,
                background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 10,
                boxShadow: '0 -6px 24px rgba(0,0,0,0.18)', overflow: 'hidden',
                minWidth: 280, maxHeight: statusMenuPos.maxHeight, overflowY: 'auto',
              }}
            >
              {activeStatuses.length === 0 && (
                <div style={{ padding: 14, fontSize: 12.5, color: C.grisM, textAlign: 'center' }}>Aucun statut disponible</div>
              )}
              {activeStatuses.map(s => {
                const isSelected = s.value === selectedStatus;
                return (
                  <button
                    key={s.value}
                    onClick={() => { setSelectedStatus(s.value); setStatusOpen(false); }}
                    style={{
                      width: '100%', textAlign: 'left',
                      padding: '10px 14px', background: isSelected ? `${TICKETS_COLOR}10` : 'transparent',
                      border: 'none', cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                      fontSize: 13.5, color: C.grisTF, fontWeight: isSelected ? 700 : 500,
                      display: 'flex', alignItems: 'center', gap: 10,
                    }}
                    onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                    onMouseLeave={e => e.currentTarget.style.background = isSelected ? `${TICKETS_COLOR}10` : 'transparent'}
                  >
                    <span style={{
                      width: 12, height: 12, borderRadius: 3, flexShrink: 0,
                      background: s.bg_color || '#F0F0F0', border: `1px solid ${s.text_color || C.grisCL}40`,
                    }} />
                    {s.label}
                  </button>
                );
              })}
            </div>,
            document.body
          )}
        </div>
      </div>

      {/* Confirmation : mention de PJ sans pièce jointe attachée (façon Gmail) */}
      {pendingMacro && (
        <MacroInputsModal
          macroName={pendingMacro.macro.name}
          fields={pendingMacro.fields}
          products={(ticket.order_items || []).map(it => it.order_item_name || it.name)}
          onCancel={() => setPendingMacro(null)}
          onSubmit={(answers) => {
            const { macro } = pendingMacro;
            setPendingMacro(null);
            runMacro(macro, answers);
          }}
        />
      )}

      {confirmNoAttachment && createPortal(
        <div
          onClick={() => setConfirmNoAttachment(false)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(20,24,33,0.45)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100,
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: C.blanc, borderRadius: 14, width: 'min(420px, 92vw)',
              boxShadow: '0 18px 50px rgba(0,0,0,0.3)', fontFamily: 'Lato, sans-serif', padding: 22,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span style={{ fontSize: 20 }}>📎</span>
              <strong style={{ fontSize: 15, color: C.grisTF, fontFamily: "'Tilt Warp', cursive" }}>
                Pièce jointe manquante ?
              </strong>
            </div>
            <p style={{ fontSize: 13, color: C.grisF, lineHeight: 1.5, margin: '0 0 16px' }}>
              Votre message mentionne une pièce jointe, mais aucune n'est attachée.
              Êtes-vous sûr de vouloir envoyer le message sans pièce jointe ?
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                onClick={() => { setConfirmNoAttachment(false); fileRef.current?.click(); }}
                style={{
                  background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                  padding: '8px 16px', fontSize: 13, fontWeight: 700, color: C.grisF,
                  cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                }}
              >Ajouter une PJ</button>
              <button
                onClick={proceedSend}
                style={{
                  background: `linear-gradient(155deg, ${TICKETS_COLOR}, ${shade(TICKETS_COLOR, -0.2)})`,
                  border: 'none', borderRadius: 8, padding: '8px 16px',
                  fontSize: 13, fontWeight: 800, color: '#fff',
                  cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                }}
              >Envoyer quand même</button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

// ─── Styles field-input ───────────────────────────────────────────────────────
const fieldInputBase = {
  width: '100%', border: `1px solid ${C.grisCL}`, background: '#fff',
  borderRadius: 8, padding: '9px 12px', fontSize: 13.5,
  fontFamily: 'Lato, sans-serif', color: C.grisTF, outline: 'none',
  transition: 'border-color 0.15s, box-shadow 0.15s', boxSizing: 'border-box',
};

function Field({ label, hint, hintAction, children }) {
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 5 }}>
        <label style={{ fontSize: 11.5, fontWeight: 700, color: C.grisF, letterSpacing: '0.02em', textTransform: 'uppercase' }}>
          {label}
        </label>
        {hint && (
          <a href="#" onClick={e => { e.preventDefault(); hintAction?.(); }}
            style={{ fontSize: 11.5, color: C.bleu, fontWeight: 600, textDecoration: 'none' }}>
            {hint}
          </a>
        )}
      </div>
      {children}
    </div>
  );
}

function FieldInput({ value, onChange, placeholder, type = 'text', suffix }) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const active = focused || hovered;
  return (
    <div style={{ position: 'relative' }}>
      <input
        type={type} value={value || ''} onChange={onChange}
        placeholder={placeholder || '—'}
        style={{
          ...fieldInputBase,
          borderColor: active ? C.orange : C.grisCL,
          boxShadow: focused ? '0 0 0 3px rgba(226,143,0,0.16)' : 'none',
          paddingRight: suffix ? 36 : 12,
        }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      />
      {suffix && (
        <span style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', display: 'flex', alignItems: 'center' }}>
          {suffix}
        </span>
      )}
    </div>
  );
}

function FieldDivider() {
  return <div style={{ height: 1, background: C.grisCL, margin: '6px 0 18px' }} />;
}

// ─── Panneau GAUCHE ───────────────────────────────────────────────────────────
function TicketFieldsPanel({ ticket, onFieldChange, users, mobile = false }) {
  const navigate = useNavigate();
  const { canWrite } = useTicketsAccess();
  // Lecture seule : seul le n° de commande se modifie (lier / délier).
  const set = (k, v) => { if (canWrite || k === 'order_id') onFieldChange(k, v); };

  const customerName = ticket.customer_name || '';
  const parts = customerName.trim().split(' ');
  const prenom = parts[0] || '';
  const nom = parts.slice(1).join(' ') || '';

  // Motif de la demande (slug GF type "un_conseil_avant_de_passer_commande") :
  // humanisé pour l'affichage (remplace _/- par espaces, majuscule initiale).
  const requestReason = ticket.request_reason
    ? ticket.request_reason
        .replace(/[_-]+/g, ' ')
        .trim()
        .replace(/^./, c => c.toUpperCase())
    : '';

  const trackingNum = ticket.order_tracking || ticket.order_tracking_from_order || '';
  // Lien de suivi selon le transporteur de la commande liée ; à défaut (transporteur
  // inconnu), on retombe sur La Poste pour conserver l'ancien comportement.
  const trackingCarrier = ticket.order_carrier || ticket.order_shipping_method || '';
  // Pays de livraison : utile pour Mondial Relay (relais BE/LU), FR par défaut.
  const trackingCountry = ticket.order_shipping_country || ticket.order_billing_country || 'FR';
  const trackingUrl = trackingNum
    ? (getTrackingUrl(trackingCarrier, trackingNum, trackingCountry)
       || `https://www.laposte.fr/outils/suivre-vos-envois?code=${encodeURIComponent(trackingNum)}`)
    : null;

  const [assignOpen, setAssignOpen] = useState(false);
  const assignRef = useRef();

  // Fermer dropdown assigné si clic extérieur
  useEffect(() => {
    if (!assignOpen) return;
    const handler = (e) => { if (assignRef.current && !assignRef.current.contains(e.target)) setAssignOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [assignOpen]);

  const assignedUser = users.find(u => u.id === ticket.assigned_to_id) || null;

  return (
    <aside style={mobile ? {
      width: '100%', flex: 1, minHeight: 0,
      background: C.blanc, overflowY: 'auto', padding: '16px 16px',
    } : {
      width: 300, minWidth: 300, flexShrink: 0,
      background: C.blanc, borderRight: `1px solid ${C.grisCL}`,
      height: '100%', overflowY: 'auto', padding: '20px 20px',
    }}>
      {/* Lecture seule : un fieldset désactivé verrouille d'un coup tous les
          champs et boutons (assignation…), sans toucher à la note en dessous. */}
      <fieldset disabled={!canWrite} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {/* Demandeur */}
      <Field label="Demandeur">
        <div style={{ ...fieldInputBase, display: 'flex', alignItems: 'center', gap: 9, cursor: 'default' }}>
          <Avatar name={ticket.customer_name} size={22} />
          <span style={{ flex: 1, fontWeight: 600, fontSize: 13.5, color: C.grisTF }}>
            {ticket.customer_name || '—'}
          </span>
        </div>
      </Field>

      {/* Assigné — dropdown utilisateurs */}
      <Field label="Assigné" hint={assignedUser ? null : "me l'affecter"} hintAction={() => {
        // Affecter à l'utilisateur courant (on prend le 1er pour l'instant)
        if (users.length > 0) set('assigned_to_id', users[0].id);
      }}>
        <div style={{ position: 'relative' }} ref={assignRef}>
          <div
            onClick={() => setAssignOpen(o => !o)}
            style={{
              ...fieldInputBase,
              display: 'flex', alignItems: 'center', gap: 9, cursor: 'pointer',
              borderColor: assignOpen ? C.orange : C.grisCL,
            }}
          >
            {assignedUser ? (
              <>
                <Avatar name={assignedUser.name} size={22} />
                <span style={{ flex: 1, fontWeight: 600, fontSize: 13.5, color: C.grisTF }}>{assignedUser.name}</span>
              </>
            ) : (
              <>
                <span style={{
                  width: 22, height: 22, borderRadius: '50%', background: C.grisTL,
                  border: `1px dashed ${C.grisCL}`, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                }}>
                  <Ic.User size={12} color={C.grisM} />
                </span>
                <span style={{ flex: 1, fontSize: 13.5, color: C.grisM }}>Non assigné</span>
              </>
            )}
            <Ic.Chev color={C.grisM} />
          </div>
          {assignOpen && (
            <div style={{
              position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 100,
              background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 8,
              boxShadow: '0 4px 16px rgba(0,0,0,0.1)', marginTop: 4, overflow: 'hidden',
            }}>
              <div
                onClick={() => { set('assigned_to_id', null); setAssignOpen(false); }}
                style={{ padding: '9px 14px', fontSize: 13.5, color: C.grisM, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 9 }}
                onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <span style={{ width: 22, height: 22, borderRadius: '50%', background: C.grisTL, border: `1px dashed ${C.grisCL}`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Ic.User size={12} color={C.grisM} />
                </span>
                Non assigné
              </div>
              {users.map(u => (
                <div
                  key={u.id}
                  onClick={() => { set('assigned_to_id', u.id); setAssignOpen(false); }}
                  style={{
                    padding: '9px 14px', fontSize: 13.5, color: C.grisTF, cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 9,
                    background: ticket.assigned_to_id === u.id ? `${TICKETS_COLOR}12` : 'transparent',
                    fontWeight: ticket.assigned_to_id === u.id ? 700 : 400,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = C.grisTL}
                  onMouseLeave={e => e.currentTarget.style.background = ticket.assigned_to_id === u.id ? `${TICKETS_COLOR}12` : 'transparent'}
                >
                  <Avatar name={u.name} size={22} />
                  {u.name}
                </div>
              ))}
            </div>
          )}
        </div>
      </Field>

      <FieldDivider />

      {/* Prénom */}
      <Field label="Prénom">
        <FieldInput
          value={prenom}
          onChange={e => set('customer_name', `${e.target.value} ${nom}`.trim())}
        />
      </Field>

      {/* Nom */}
      <Field label="Nom du client">
        <FieldInput
          value={nom}
          onChange={e => set('customer_name', `${prenom} ${e.target.value}`.trim())}
        />
      </Field>

      {/* Email */}
      <Field label="Email" hint="copier" hintAction={() => navigator.clipboard?.writeText(ticket.customer_email || '')}>
        <FieldInput type="email" value={ticket.customer_email} onChange={e => set('customer_email', e.target.value)} />
      </Field>

      <FieldDivider />

      {/* Motif de la demande (lecture seule, depuis le formulaire) */}
      {requestReason && (
        <Field label="Motif de la demande">
          <div style={{
            ...fieldInputBase,
            display: 'flex', alignItems: 'center',
            background: C.grisTL, color: C.grisTF,
            cursor: 'default', userSelect: 'text',
          }}>
            {requestReason}
          </div>
        </Field>
      )}

      </fieldset>

      {/* N° commande — hors du fieldset : lier une commande est permis en lecture seule */}
      <Field
        label="N° de commande"
        hint={ticket.order_id ? 'voir' : null}
        hintAction={() => ticket.order_id && window.open(`/orders/${ticket.order_id}`, '_blank', 'noopener')}
      >
        <FieldInput
          value={ticket.order_id}
          onChange={e => set('order_id', e.target.value)}
          placeholder="ex. 1222924"
          suffix={ticket.order_id
            ? <a href={`/orders/${ticket.order_id}`} target="_blank" rel="noopener noreferrer" onClick={e => { e.stopPropagation(); }} style={{ display: 'flex' }}><Ic.External color={C.bleu} /></a>
            : null}
        />
      </Field>

      <fieldset disabled={!canWrite} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {/* N° suivi */}
      <Field
        label="N° de suivi"
        hint={trackingNum ? 'suivre' : null}
        hintAction={() => trackingUrl && window.open(trackingUrl, '_blank')}
      >
        <FieldInput
          value={trackingNum}
          onChange={e => set('order_tracking', e.target.value)}
          placeholder="—"
          suffix={trackingNum
            ? <a href={trackingUrl} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} style={{ display: 'flex' }}><Ic.Truck size={12} color={TICKETS_COLOR} /></a>
            : null}
        />
      </Field>

      </fieldset>

      {/* Note du ticket — conclusions, décisions, contexte de traitement.
          Jamais visible par le client : elle ne part dans aucun email et
          n'apparaît pas dans l'espace « Mes demandes ». */}
      <Field label="Note du ticket">
        <NoteField ticketId={ticket.id} initialNotes={ticket.notes} />
      </Field>
    </aside>
  );
}

// ─── Panneau CENTRE ───────────────────────────────────────────────────────────
const COMPOSER_HEIGHT_KEY = 'yv.tickets.composerHeight';
const COMPOSER_MIN_HEIGHT = 180;
const COMPOSER_DEFAULT_HEIGHT = 280;

/**
 * Sujet du ticket, modifiable au clic (droit écriture). Il devient l'objet de
 * nos réponses au client ; le fil tient par le « [SAV #id] » de l'objet, pas
 * par le reste : le changer ne casse pas la conversation.
 */
function SubjectTitle({ subject, onChange, isMobile }) {
  const { canWrite } = useTicketsAccess();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(subject || '');

  const titleStyle = {
    fontSize: isMobile ? 16 : 19, fontWeight: 800, color: C.grisTF,
    fontFamily: "'Tilt Warp', cursive", letterSpacing: '-0.2px', lineHeight: 1.25, margin: 0,
  };

  const start = () => { setDraft(subject || ''); setEditing(true); };
  const save = () => {
    const next = draft.trim().slice(0, 200);
    setEditing(false);
    if (next && next !== subject) onChange(next);
  };

  if (editing) {
    return (
      <input
        autoFocus value={draft} maxLength={200}
        onChange={e => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); save(); }
          if (e.key === 'Escape') setEditing(false);
        }}
        style={{
          ...titleStyle, width: '100%', minWidth: isMobile ? 0 : 420, boxSizing: 'border-box',
          border: `1px solid ${TICKETS_COLOR}`, borderRadius: 6, padding: '2px 6px', background: C.blanc, outline: 'none',
        }}
      />
    );
  }
  if (!canWrite || !onChange) return <h1 style={titleStyle}>{subject}</h1>;
  return (
    <h1 onClick={start} title="Modifier le sujet" style={{ ...titleStyle, cursor: 'text', display: 'flex', alignItems: 'center', gap: 8 }}>
      {subject || '(sans objet)'} <Ic.Pencil />
    </h1>
  );
}

function ConversationPanel({ ticket, onReplySent, onStatusChange, playMode, afterActionMode, onChangeAfterActionMode, onAdvance, onCloseTicket, onApplyMacroSubject, isMobile = false }) {
  const { user } = useContext(AuthContext);
  // Présence : qui d'autre est sur ce ticket, et qui y écrit.
  const { others, typingOthers, setTyping } = useTicketPresence(ticket?.id, user);
  // Verrou : on bloque seulement pendant qu'un collègue RÉDIGE, pas sur simple
  // consultation — deux agents peuvent légitimement lire le même dossier.
  const lockedBy = typingOthers.length > 0 ? typingOthers[0].user_name : null;
  const lockedSince = typingOthers.length > 0 ? typingOthers[0].typing_since : null;
  const bottomRef = useRef();
  const sectionRef = useRef();
  const messages = ticket.messages || [];
  const [failedMessages, setFailedMessages] = useState([]); // messages locaux non envoyés

  // Hauteur du composer (persistée localStorage)
  const [composerHeight, setComposerHeight] = useState(() => {
    const raw = parseInt(localStorage.getItem(COMPOSER_HEIGHT_KEY), 10);
    return Number.isFinite(raw) && raw > 0 ? raw : COMPOSER_DEFAULT_HEIGHT;
  });
  useEffect(() => {
    localStorage.setItem(COMPOSER_HEIGHT_KEY, String(composerHeight));
  }, [composerHeight]);

  // Drag de la poignée
  const dragStateRef = useRef(null);
  const [dragging, setDragging] = useState(false);

  const handleDragStart = (e) => {
    e.preventDefault();
    const sectionHeight = sectionRef.current?.getBoundingClientRect().height || window.innerHeight;
    dragStateRef.current = {
      startY: e.clientY,
      startHeight: composerHeight,
      maxHeight: Math.max(COMPOSER_MIN_HEIGHT, sectionHeight - 120), // garde au moins 120px pour le thread
    };
    setDragging(true);
  };

  useEffect(() => {
    if (!dragging) return;
    const handleMove = (e) => {
      const st = dragStateRef.current;
      if (!st) return;
      // drag vers le haut (deltaY négatif) -> composer plus grand
      const delta = st.startY - e.clientY;
      const next = Math.min(st.maxHeight, Math.max(COMPOSER_MIN_HEIGHT, st.startHeight + delta));
      setComposerHeight(next);
    };
    const handleUp = () => { dragStateRef.current = null; setDragging(false); };
    document.addEventListener('mousemove', handleMove);
    document.addEventListener('mouseup', handleUp);
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.removeEventListener('mousemove', handleMove);
      document.removeEventListener('mouseup', handleUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [dragging]);

  // Vider les messages échoués quand on change de ticket
  useEffect(() => { setFailedMessages([]); }, [ticket.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, failedMessages.length]);

  const source = ticket.source === 'gravity_form' ? 'formulaire' : 'e-mail';

  const handleSendFailed = (msg) => {
    setFailedMessages(prev => [...prev, msg]);
  };

  return (
    <section ref={sectionRef} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', background: C.grisTL, overflow: 'hidden' }}>
      {/* En-tête sujet */}
      <div style={{
        padding: isMobile ? '12px 16px 10px' : '20px 28px 16px', background: C.blanc,
        borderBottom: `1px solid ${C.grisCL}`,
        display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16,
      }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <SubjectTitle key={ticket.id} subject={ticket.subject} onChange={onApplyMacroSubject} isMobile={isMobile} />
          <div style={{ fontSize: 12.5, color: C.grisM, marginTop: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
            Via <Ic.Mail size={12} /> {source} · ouvert le{' '}
            <strong style={{ color: C.grisF }}>{formatDateUTC(ticket.created_at)}</strong>
          </div>
        </div>
        <CopyLinkButton ticketId={ticket.id} />
      </div>

      {/* Thread */}
      <LightboxProvider>
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: isMobile ? '14px 14px 12px' : '20px 28px 16px' }}>
          {ticket.description && (
            <Message
              msg={{ from: ticket.customer_name || ticket.customer_email, body: ticket.description, is_agent: false, date: ticket.created_at, attachments: ticket.description_attachments || [] }}
              ticketId={ticket.id}
            />
          )}
          {messages.map((msg, i) => <Message key={i} msg={msg} ticketId={ticket.id} />)}
          {failedMessages.map((msg, i) => <Message key={`failed-${i}`} msg={msg} ticketId={ticket.id} />)}
          <div ref={bottomRef} />
        </div>
      </LightboxProvider>

      {/* Poignée d'agrandissement (drag vers le haut = composer plus grand).
          Sans objet au tactile → masquée sur mobile. */}
      {!isMobile && (
        <div
          onMouseDown={handleDragStart}
          style={{
            height: 7, flexShrink: 0, cursor: 'ns-resize',
            background: dragging ? `${TICKETS_COLOR}30` : C.grisCL,
            borderTop: `1px solid ${C.grisCL}`,
            borderBottom: `1px solid ${C.grisCL}`,
            position: 'relative',
            transition: 'background 0.12s',
          }}
          onMouseEnter={e => { if (!dragging) e.currentTarget.style.background = `${TICKETS_COLOR}40`; }}
          onMouseLeave={e => { if (!dragging) e.currentTarget.style.background = C.grisCL; }}
          title="Glisser pour redimensionner le composer"
        >
          {/* 3 petits points pour signaler la poignée */}
          <div style={{
            position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
            display: 'flex', gap: 3, pointerEvents: 'none',
          }}>
            <span style={{ width: 3, height: 3, borderRadius: '50%', background: C.grisM }} />
            <span style={{ width: 3, height: 3, borderRadius: '50%', background: C.grisM }} />
            <span style={{ width: 3, height: 3, borderRadius: '50%', background: C.grisM }} />
          </div>
        </div>
      )}

      {/* Composer — hauteur fixe pilotée par la poignée (desktop) ; sur mobile,
          hauteur fixe raisonnable (la poignée tactile n'a pas de sens). */}
      <div style={{ height: isMobile ? 'min(52vh, 340px)' : composerHeight, flexShrink: 0, display: 'flex', flexDirection: 'column', minHeight: 0, borderTop: isMobile ? `1px solid ${C.grisCL}` : 'none' }}>
        <ReplyComposer
          ticketId={ticket.id}
          demandeur={ticket.customer_name || ticket.customer_email}
          agentName={user?.name || 'SAV Youvape'}
          agent={user}
          ticket={ticket}
          currentStatus={ticket.sav_status}
          onReplySent={onReplySent}
          onSendFailed={handleSendFailed}
          onStatusChange={onStatusChange}
          playMode={playMode}
          afterActionMode={afterActionMode}
          onChangeAfterActionMode={onChangeAfterActionMode}
          onAdvance={onAdvance}
          onCloseTicket={onCloseTicket}
          onApplyMacroSubject={onApplyMacroSubject}
          isMobile={isMobile}
          lockedBy={lockedBy}
          lockedSince={lockedSince}
          onTyping={setTyping}
        />
      </div>
    </section>
  );
}

// ─── Note interne ─────────────────────────────────────────────────────────────
// Orange assombri : l'accent orange du champ (#E28F00) tombe à 2,6:1 sur blanc,
// illisible en corps de texte ; cette variante passe le seuil AA.
const NOTE_ORANGE_TEXTE = shade(C.orange, -0.2);

function NoteField({ ticketId, initialNotes }) {
  const [notes, setNotes] = useState(initialNotes || '');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const timerRef = useRef();

  const handleSave = async () => {
    setSaving(true);
    try {
      await fetch(`${API}/${ticketId}/notes`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes }),
      });
      setSaved(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setSaved(false), 2000);
    } finally { setSaving(false); }
  };

  // Une note écrite se lit en gras et à la couleur du champ, le champ vide garde
  // le gris du placeholder : d'un coup d'œil dans le panneau, l'agent distingue
  // une vraie consigne de traitement du simple texte d'aide.
  // L'orange est assombri pour le texte — à sa valeur d'accent il passe sous le
  // seuil de contraste lisible sur fond blanc.
  const hasNote = notes.trim().length > 0;

  return (
    <>
      <textarea
        value={notes}
        onChange={e => setNotes(e.target.value)}
        placeholder="Conclusions, décisions, contexte… Visible uniquement par l'équipe."
        rows={6}
        style={{
          ...fieldInputBase,
          resize: 'vertical',
          lineHeight: 1.45,
          color: hasNote ? NOTE_ORANGE_TEXTE : C.grisTF,
          fontWeight: hasNote ? 700 : 400,
        }}
        onMouseEnter={e => e.target.style.borderColor = C.orange}
        onMouseLeave={e => { if (document.activeElement !== e.target) e.target.style.borderColor = C.grisCL; }}
        onFocus={e => { e.target.style.borderColor = C.orange; e.target.style.boxShadow = '0 0 0 3px rgba(226,143,0,0.16)'; }}
        onBlur={e => { e.target.style.borderColor = C.grisCL; e.target.style.boxShadow = 'none'; }}
      />
      <button
        onClick={handleSave} disabled={saving}
        style={{
          marginTop: 8, width: '100%', padding: '7px 0',
          background: saved ? C.vert : (saving ? C.grisM : C.orange),
          color: '#fff', border: 'none', borderRadius: 6,
          fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Lato, sans-serif',
        }}
      >
        {saving ? 'Sauvegarde…' : saved ? '✓ Sauvegardé' : 'Sauvegarder'}
      </button>
    </>
  );
}

/**
 * Ancienneté d'un brouillon en cours, en clair.
 *
 * Un brouillon de 30 s et un de 3 h n'appellent pas la même réaction : le
 * premier veut dire « attends deux minutes », le second « il a probablement
 * oublié, prends la main ». Sans cette information, un bandeau permanent
 * finirait par être ignoré.
 */
function draftAge(since) {
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  if (s < 60) return 'moins d\'une minute';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} j`;
}

// ─── Note portée par la fiche client ──────────────────────────────────────────
// À distinguer de NoteField (panneau gauche), qui porte la note du TICKET :
// celle-ci vit sur `customers` et reste visible depuis toutes les demandes du
// même client. Le code couleur diffère volontairement des deux côtés.
function CustomerNoteField({ customerId, initialNote }) {
  const [note, setNote] = useState(initialNote || '');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const timerRef = useRef();

  // La note suit le client : sans client rattaché, il n'y a rien à quoi
  // l'accrocher (demande d'un invité, email non reconnu).
  if (!customerId) {
    return (
      <div style={{ fontSize: 12, color: C.grisM, lineHeight: 1.45 }}>
        Aucun client rattaché à cette demande : renseignez l'email du demandeur
        pour pouvoir lui associer une note.
      </div>
    );
  }

  const handleSave = async () => {
    setSaving(true);
    try {
      await fetch(`${API}/customers/${customerId}/note`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note }),
      });
      setSaved(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setSaved(false), 2000);
    } finally { setSaving(false); }
  };

  // Même règle que la note du ticket (cf. NoteField), au bleu du champ : une
  // note écrite ressort en gras et en couleur, le champ vide reste gris.
  const hasNote = note.trim().length > 0;

  return (
    <>
      <textarea
        value={note}
        onChange={e => setNote(e.target.value)}
        placeholder="Ce qu'il faut savoir sur ce client en permanence…"
        rows={3}
        maxLength={5000}
        style={{
          ...fieldInputBase,
          resize: 'vertical',
          lineHeight: 1.45,
          color: hasNote ? C.bleu : C.grisTF,
          fontWeight: hasNote ? 700 : 400,
        }}
        onFocus={e => { e.target.style.borderColor = C.bleu; e.target.style.boxShadow = '0 0 0 3px rgba(0,113,235,0.16)'; }}
        onBlur={e => { e.target.style.borderColor = C.grisCL; e.target.style.boxShadow = 'none'; }}
      />
      <div style={{ fontSize: 11, color: C.grisM, marginTop: 5, lineHeight: 1.35 }}>
        Visible sur toutes les demandes de ce client.
      </div>
      <button
        onClick={handleSave} disabled={saving}
        style={{
          marginTop: 8, width: '100%', padding: '7px 0',
          background: saved ? C.vert : (saving ? C.grisM : C.bleu),
          color: '#fff', border: 'none', borderRadius: 6,
          fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Lato, sans-serif',
        }}
      >
        {saving ? 'Sauvegarde…' : saved ? '✓ Sauvegardé' : 'Sauvegarder'}
      </button>
    </>
  );
}

// ─── Modale de fusion de tickets ──────────────────────────────────────────────
// Façon Zendesk : on fusionne le ticket courant (source) DANS un ticket cible.
// La cible peut être choisie parmi les doublons détectés ou par recherche libre.
function MergeModal({ ticket, onClose, onMerged }) {
  const candidates = Array.isArray(ticket.duplicate_candidates) ? ticket.duplicate_candidates : [];
  // On garde l'objet ticket cible sélectionné (pas juste l'id) pour pouvoir
  // comparer le demandeur (email/nom) à celui du ticket source.
  const [target, setTarget] = useState(candidates[0] || null);
  const [searchResults, setSearchResults] = useState([]);
  const [query, setQuery] = useState('');
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState('');
  const [confirmDiff, setConfirmDiff] = useState(false); // alerte demandeurs différents
  const searchTimer = useRef();

  // Recherche de tickets cible par ID / email / nom / sujet (debounce 350ms)
  useEffect(() => {
    clearTimeout(searchTimer.current);
    if (!query.trim()) { setSearchResults([]); return; }
    searchTimer.current = setTimeout(async () => {
      try {
        const res = await fetch(`${API}?search=${encodeURIComponent(query.trim())}&limit=8`);
        const data = await res.json();
        if (data.success) {
          // Exclure le ticket source et les tickets déjà fusionnés
          setSearchResults((data.tickets || []).filter(t => t.id !== ticket.id && !t.merged_into_id));
        }
      } catch { /* silencieux */ }
    }, 350);
    return () => clearTimeout(searchTimer.current);
  }, [query, ticket.id]);

  const targetNum = target?.id ?? NaN;
  const canMerge = !Number.isNaN(targetNum) && targetNum !== ticket.id && !merging;

  // Demandeurs différents ? Compare l'email si dispo des deux côtés (cas le plus
  // fiable), sinon retombe sur le nom. Les doublons détectés n'ont pas d'email
  // → on compare alors sur le nom.
  const sameRequester = (() => {
    if (!target) return true;
    const srcEmail = (ticket.customer_email || '').trim().toLowerCase();
    const tgtEmail = (target.customer_email || '').trim().toLowerCase();
    if (srcEmail && tgtEmail) return srcEmail === tgtEmail;
    const srcName = (ticket.customer_name || '').trim().toLowerCase();
    const tgtName = (target.customer_name || '').trim().toLowerCase();
    if (srcName && tgtName) return srcName === tgtName;
    return true; // pas assez d'info pour affirmer une différence → pas d'alerte
  })();

  const doMerge = async () => {
    if (!canMerge) return;
    // Garde-fou : demandeurs différents → demander confirmation avant de fusionner
    if (!sameRequester && !confirmDiff) {
      setConfirmDiff(true);
      return;
    }
    setMerging(true);
    setError('');
    try {
      const res = await fetch(`${API}/${ticket.id}/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_id: targetNum }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Erreur de fusion');
      onMerged(data.ticket);
    } catch (e) {
      setError(e.message);
      setMerging(false);
    }
  };

  const Pick = ({ t }) => {
    const selected = t.id === targetNum;
    return (
      <button
        onClick={() => { setTarget(t); setError(''); setConfirmDiff(false); }}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
          background: selected ? '#EAF2FF' : C.blanc,
          border: `1px solid ${selected ? C.bleu : C.grisCL}`,
          borderRadius: 8, padding: '8px 11px', cursor: 'pointer',
          fontFamily: 'Lato, sans-serif', marginBottom: 6,
        }}
      >
        <span style={{ fontSize: 12.5, fontWeight: 800, color: selected ? C.bleu : C.grisF }}>{formatTicketId(t.id)}</span>
        <span style={{ fontSize: 12, color: C.grisF, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {t.subject || '—'}
        </span>
        {t.customer_name && (
          <span style={{ fontSize: 11, color: C.grisM, whiteSpace: 'nowrap' }}>{t.customer_name}</span>
        )}
        {selected && <span style={{ fontSize: 13, color: C.bleu }}>✓</span>}
      </button>
    );
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(20,24,33,0.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: C.blanc, borderRadius: 14, width: 'min(520px, 92vw)',
          maxHeight: '86vh', overflow: 'auto', boxShadow: '0 18px 50px rgba(0,0,0,0.3)',
          fontFamily: 'Lato, sans-serif', padding: 22,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
          <strong style={{ fontSize: 16, color: C.grisTF, fontFamily: "'Tilt Warp', cursive" }}>
            Fusionner le ticket {formatTicketId(ticket.id)}
          </strong>
          <button
            onClick={onClose}
            style={{ background: 'transparent', border: 'none', cursor: 'pointer', fontSize: 20, color: C.grisM, lineHeight: 1 }}
          >×</button>
        </div>
        <p style={{ fontSize: 12.5, color: C.grisF, lineHeight: 1.5, margin: '6px 0 16px' }}>
          Les messages et pièces jointes de ce ticket seront déplacés dans le ticket cible.
          Ce ticket sera <strong>fermé</strong> et renverra vers la cible. Action irréversible.
        </p>

        {candidates.length > 0 && (
          <>
            <div style={{ fontSize: 10.5, fontWeight: 800, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
              Doublons détectés
            </div>
            {candidates.map(c => <Pick key={c.id} t={c} />)}
          </>
        )}

        <div style={{ fontSize: 10.5, fontWeight: 800, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.06em', margin: '14px 0 8px' }}>
          Rechercher un autre ticket
        </div>
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="ID, nom, email ou sujet…"
          style={{
            width: '100%', boxSizing: 'border-box', padding: '9px 12px',
            border: `1px solid ${C.grisCL}`, borderRadius: 8, fontSize: 13,
            fontFamily: 'Lato, sans-serif', marginBottom: 8, outline: 'none',
          }}
        />
        {searchResults.map(t => <Pick key={t.id} t={t} />)}

        {error && (
          <div style={{ fontSize: 12.5, color: '#B71D1D', fontWeight: 600, margin: '8px 0' }}>{error}</div>
        )}

        {/* Confirmation : demandeurs différents */}
        {confirmDiff ? (
          <div style={{
            marginTop: 16, background: '#FFF7ED', border: '1px solid #FDBA74',
            borderRadius: 10, padding: '14px 16px',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 6 }}>
              <span style={{ fontSize: 16 }}>⚠</span>
              <strong style={{ fontSize: 13, color: '#9A3412', fontWeight: 800 }}>Demandeurs différents</strong>
            </div>
            <div style={{ fontSize: 12.5, color: '#7C2D12', lineHeight: 1.5, marginBottom: 12 }}>
              Vous fusionnez des tickets de <strong>demandeurs différents</strong>
              {' '}(<strong>{ticket.customer_name || ticket.customer_email || '—'}</strong>
              {' → '}
              <strong>{target?.customer_name || target?.customer_email || `#${targetNum}`}</strong>).
              Êtes-vous sûr ?
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                onClick={() => setConfirmDiff(false)}
                disabled={merging}
                style={{
                  background: C.blanc, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                  padding: '8px 16px', fontSize: 13, fontWeight: 700, color: C.grisF,
                  cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                }}
              >Non</button>
              <button
                onClick={doMerge}
                disabled={merging}
                style={{
                  background: '#EA580C', border: 'none', borderRadius: 8,
                  padding: '8px 16px', fontSize: 13, fontWeight: 800, color: '#fff',
                  cursor: merging ? 'wait' : 'pointer', fontFamily: 'Lato, sans-serif',
                }}
              >{merging ? 'Fusion…' : `Oui, fusionner dans #${targetNum}`}</button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
            <button
              onClick={onClose}
              style={{
                background: C.grisTL, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                padding: '9px 16px', fontSize: 13, fontWeight: 700, color: C.grisF,
                cursor: 'pointer', fontFamily: 'Lato, sans-serif',
              }}
            >Annuler</button>
            <button
              onClick={doMerge}
              disabled={!canMerge}
              style={{
                background: canMerge ? C.bleu : C.grisCL, border: 'none', borderRadius: 8,
                padding: '9px 18px', fontSize: 13, fontWeight: 800, color: '#fff',
                cursor: canMerge ? 'pointer' : 'not-allowed', fontFamily: 'Lato, sans-serif',
              }}
            >
              {merging ? 'Fusion…' : targetNum ? `Fusionner dans #${targetNum}` : 'Choisir une cible'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Carte ticket client (dépliable) ─────────────────────────────────────────
// Affiche un ticket du client dans le volet droit. Replié par défaut ; déplié
// révèle le sujet complet + un lien pour ouvrir le ticket.
function TicketHistoryCard({ t, onOpen }) {
  const [open, setOpen] = useState(false);
  const { statusMap } = useTicketStatuses();
  const s = statusMap[t.sav_status] || { label: t.sav_status || '—', bg: '#F0F0F0', color: '#626E85' };
  const msgCount = parseInt(t.message_count) || 0;

  return (
    <div style={{
      background: C.blanc, border: `1px solid ${C.grisCL}`,
      borderRadius: 10, marginBottom: 8,
      boxShadow: '0 1px 2px rgba(0,0,0,0.03)', overflow: 'hidden',
    }}>
      <div
        onClick={() => setOpen(o => !o)}
        onMouseEnter={e => { if (!open) e.currentTarget.style.background = '#FAFCFD'; }}
        onMouseLeave={e => { if (!open) e.currentTarget.style.background = 'transparent'; }}
        style={{
          padding: '11px 14px', display: 'flex', alignItems: 'center', gap: 10,
          cursor: 'pointer', background: open ? '#F6FAFC' : 'transparent', transition: 'background 0.12s',
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <button
              onClick={e => { e.stopPropagation(); onOpen(t); }}
              style={{
                background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                fontFamily: 'Lato, sans-serif',
                fontSize: 13.5, fontWeight: 800, color: TICKETS_COLOR,
              }}
            >{formatTicketId(t.id)}</button>
            <span style={{ fontSize: 11.5, color: C.grisM, fontWeight: 600 }}>{formatDateUTC(t.created_at)}</span>
            <div style={{ flex: 1 }} />
            <span style={{
              display: 'inline-block', background: s.bg, color: s.color,
              padding: '2px 9px', borderRadius: 6, fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap',
            }}>{s.label}</span>
          </div>
          <div style={{
            fontSize: 12.5, color: C.grisF, fontWeight: 600,
            overflow: 'hidden', textOverflow: 'ellipsis',
            whiteSpace: open ? 'normal' : 'nowrap',
          }}>
            {t.subject || '(sans objet)'}
          </div>
        </div>
        <span style={{
          display: 'inline-flex', transition: 'transform 0.18s',
          transform: open ? 'rotate(180deg)' : 'none',
        }}>
          <svg width={11} height={11} viewBox="0 0 12 12" fill="none">
            <path d="M2 4 L6 8 L10 4" stroke={C.grisM} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </div>

      {open && (
        <div style={{ padding: '10px 14px 12px', borderTop: `1px solid ${C.grisCL}`, background: '#FAFCFD' }}>
          <div style={{ display: 'flex', gap: 16, marginBottom: 10, fontSize: 11.5, color: C.grisM }}>
            {t.order_id && (
              <span>Commande <strong style={{ color: C.grisF }}>#{t.order_id}</strong></span>
            )}
            <span>{msgCount} message{msgCount > 1 ? 's' : ''}</span>
            <span>Maj {formatDateUTC(t.updated_at)}</span>
          </div>
          <button
            onClick={() => onOpen(t)}
            style={{
              width: '100%', display: 'block', textAlign: 'center',
              background: C.blanc, color: TICKETS_COLOR,
              border: `1px solid ${TICKETS_COLOR}40`, borderRadius: 7,
              padding: '7px 12px', fontSize: 12.5, fontWeight: 700,
              cursor: 'pointer', fontFamily: 'Lato, sans-serif',
            }}
          >Ouvrir le ticket</button>
        </div>
      )}
    </div>
  );
}

// ─── Panneau DROIT ────────────────────────────────────────────────────────────
/**
 * Classement d'un ticket en spam, avec ajout facultatif de l'expéditeur à la
 * liste de blocage. C'est ce second geste qui donne sa portée au bouton : sans
 * lui, on range un ticket ; avec lui, la prochaine demande du même expéditeur
 * est classée d'office et ne déclenche aucun accusé de réception.
 */
function SpamModal({ ticket, onClose, onDone }) {
  const { token } = useContext(AuthContext);
  const [block, setBlock] = useState('none'); // 'none' | 'email' | 'domain'
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const { email, domain, domainBlockable } = senderBlockInfo(ticket.customer_email);

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const body = block === 'none' ? {} : {
        block: {
          type:  block,
          value: block === 'email' ? email : domain,
          reason: `Signalé depuis le ticket ${formatTicketId(ticket.id)}`,
        },
      };
      const res = await fetch(`${API}/${ticket.id}/spam`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Erreur');
      // Le motif a pu être refusé (déjà présent) sans que le classement échoue :
      // on le dit, mais on n'annule rien.
      onDone(data.ticket, data.block_error);
    } catch (e) {
      setError(e.message || 'Erreur');
      setBusy(false);
    }
  };

  const optionStyle = (val) => ({
    display: 'flex', alignItems: 'flex-start', gap: 9,
    padding: '9px 11px', borderRadius: 8,
    border: `1px solid ${block === val ? C.rouge : C.grisCL}`,
    background: block === val ? '#FEF2F2' : C.blanc,
    cursor: 'pointer', textAlign: 'left', width: '100%',
    fontFamily: 'Lato, sans-serif',
  });

  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 3000,
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: C.blanc, borderRadius: 14, padding: '22px 24px',
          width: 'min(94vw, 460px)', boxShadow: '0 20px 50px rgba(0,0,0,0.28)',
          fontFamily: 'Lato, sans-serif',
        }}
      >
        <h3 style={{ margin: 0, fontSize: 16.5, fontWeight: 800, color: C.grisTF, fontFamily: "'Tilt Warp', cursive" }}>
          Classer {formatTicketId(ticket.id)} en spam
        </h3>
        <p style={{ margin: '10px 0 16px', fontSize: 13, color: C.grisF, lineHeight: 1.55 }}>
          Le ticket sort de toutes les vues et rejoint la vue <strong>Spam</strong>. Rien n'est
          supprimé, rien n'est envoyé à l'expéditeur, et le classement se retire d'un clic.
        </p>

        <div style={{ fontSize: 12, fontWeight: 800, color: C.grisF, marginBottom: 8 }}>
          Bloquer aussi l'expéditeur ?
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          <button onClick={() => setBlock('none')} style={optionStyle('none')}>
            <span style={{ fontSize: 13, fontWeight: 700, color: C.grisTF }}>Non, ce ticket seulement</span>
          </button>

          <button onClick={() => setBlock('email')} style={optionStyle('email')} disabled={!email}>
            <span>
              <span style={{ fontSize: 13, fontWeight: 700, color: C.grisTF }}>Bloquer cette adresse</span>
              <span style={{ display: 'block', fontSize: 12, color: C.grisM, marginTop: 2, wordBreak: 'break-all' }}>
                {email || 'aucune adresse sur ce ticket'}
              </span>
            </span>
          </button>

          <button
            onClick={() => domainBlockable && setBlock('domain')}
            style={{ ...optionStyle('domain'), cursor: domainBlockable ? 'pointer' : 'not-allowed', opacity: domainBlockable ? 1 : 0.55 }}
            disabled={!domainBlockable}
          >
            <span>
              <span style={{ fontSize: 13, fontWeight: 700, color: C.grisTF }}>Bloquer tout le domaine</span>
              <span style={{ display: 'block', fontSize: 12, color: C.grisM, marginTop: 2, wordBreak: 'break-all' }}>
                {domain
                  ? (domainBlockable
                      ? `@${domain} — toutes les adresses de ce domaine`
                      : `@${domain} est une messagerie grand public : impossible à bloquer sans écarter de vrais clients`)
                  : 'aucun domaine sur ce ticket'}
              </span>
            </span>
          </button>
        </div>

        <div style={{ fontSize: 11.5, color: C.grisM, marginTop: 12, lineHeight: 1.5 }}>
          Un expéditeur bloqué peut toujours écrire : sa demande arrive directement dans la vue
          Spam, sans accusé de réception ni notification.
        </div>

        {error && (
          <div style={{ marginTop: 12, fontSize: 12.5, color: C.rouge, fontWeight: 700 }}>{error}</div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
          <button
            onClick={onClose}
            disabled={busy}
            style={{
              background: C.grisTL, border: `1px solid ${C.grisCL}`, borderRadius: 8,
              padding: '8px 16px', fontSize: 13, fontWeight: 700, color: C.grisF,
              cursor: busy ? 'not-allowed' : 'pointer', fontFamily: 'Lato, sans-serif',
            }}
          >Annuler</button>
          <button
            onClick={submit}
            disabled={busy}
            style={{
              background: C.rouge, border: 'none', borderRadius: 8,
              padding: '8px 16px', fontSize: 13, fontWeight: 800, color: '#fff',
              cursor: busy ? 'not-allowed' : 'pointer', fontFamily: 'Lato, sans-serif',
            }}
          >{busy ? 'Classement…' : 'Classer en spam'}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}

function CustomerPanel({ ticket, onAssignOrder, onUnassignOrder, onMerge, mobile = false }) {
  const navigate = useNavigate();
  const tabsCtx = useOpenTickets();

  const firstName = ticket.customer_first_name || (ticket.customer_name || '').split(' ')[0] || '';
  const lastName = ticket.customer_last_name || (ticket.customer_name || '').split(' ').slice(1).join(' ') || '';
  const email = ticket.customer_email_db || ticket.customer_email || '';
  const since = ticket.customer_since ? formatDate(ticket.customer_since) : '—';
  const ordersCount = ticket.customer_orders_count ?? 0;
  const totalSpent = ticket.customer_total_spent ? parseFloat(ticket.customer_total_spent).toFixed(2) : '0.00';
  const totalProfit = parseFloat(ticket.customer_total_profit) || 0;
  const marginPercent = parseFloat(ticket.customer_margin_percent) || 0;
  const country = ticket.customer_country ? getCountryLabel(ticket.customer_country) : '—';

  const SectionLabel = ({ children, right }) => (
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 8, padding: '0 4px' }}>
      <span style={{ fontSize: 10.5, fontWeight: 800, color: C.grisM, textTransform: 'uppercase', letterSpacing: '0.08em' }}>{children}</span>
      {right && <span style={{ fontSize: 11, color: C.grisM, fontWeight: 600 }}>{right}</span>}
    </div>
  );

  const Meta = ({ label, value }) => (
    <div>
      <div style={{ fontSize: 10.5, color: C.grisM, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 3 }}>{label}</div>
      <div style={{ fontSize: 13, color: C.grisTF, fontWeight: 600 }}>{value}</div>
    </div>
  );

  const currentOrder = ticket.order_id ? {
    wp_order_id: ticket.order_id,
    post_date: ticket.order_date,
    post_status: ticket.order_status,
    order_total: ticket.order_total,
    // Le suivi saisi sur le ticket prime ; sinon celui de la commande (comme
    // le champ « N° de suivi » du panneau de gauche) — 209 tickets sur 238
    // n'en portaient aucun et n'affichaient pas l'état du colis.
    tracking_number: ticket.order_tracking || ticket.order_tracking_from_order,
    shipping_carrier: ticket.order_carrier,
    shipping_method: ticket.order_shipping_method,
    shipping_country: ticket.order_shipping_country,
    items: ticket.order_items || [],
  } : null;

  const pastOrders = (ticket.customer_orders_history || []).map(o => ({
    ...o,
    items: o.items || [],
  }));

  const customerTickets = ticket.customer_tickets || [];
  const openTicketHistory = (t) => {
    if (tabsCtx) tabsCtx.openTicket(t);
    else navigate(`/tickets/${t.id}`);
  };

  return (
    <aside style={mobile ? {
      width: '100%', flex: 1, minHeight: 0,
      background: C.grisTL, overflowY: 'auto', padding: '16px 14px',
    } : {
      width: 360, minWidth: 360, flexShrink: 0,
      background: C.grisTL, borderLeft: `1px solid ${C.grisCL}`,
      height: '100%', overflowY: 'auto', padding: '20px 18px',
    }}>
      {/* Fiche client */}
      <div style={{
        background: C.blanc, borderRadius: 12, border: `1px solid ${C.grisCL}`,
        padding: '18px 18px 16px', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
          <Avatar name={`${firstName} ${lastName}`} size={48} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: C.grisTF, fontFamily: "'Tilt Warp', cursive", letterSpacing: '-0.2px' }}>
              {firstName} {lastName}
            </div>
            <a href={`mailto:${email}`} onClick={e => e.preventDefault()}
              style={{ fontSize: 12.5, color: C.bleu, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 2 }}>
              <Ic.Mail size={11} color={C.bleu} />{email || '—'}
            </a>
          </div>
        </div>
        <DishonestTicketBanner alert={ticket.dishonest} />
        <div style={{
          display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px 14px',
          paddingTop: 14, borderTop: `1px solid ${C.grisCL}`,
        }}>
          <Meta label="Client depuis" value={since} />
          <Meta label="Pays" value={country} />
          <Meta label="Commandes validées" value={
            <span>
              <strong style={{ fontSize: 17, color: TICKETS_COLOR, fontWeight: 800 }}>{ordersCount}</strong>
              {' '}<span style={{ fontSize: 11, color: C.grisM }}>total</span>
            </span>
          } />
          <Meta label="CA généré" value={
            <span>
              <strong style={{ fontSize: 14, color: C.grisTF, fontWeight: 800 }}>{totalSpent}</strong> €
            </span>
          } />
          <Meta label="Marge générée" value={
            <span>
              <strong style={{ fontSize: 14, color: totalProfit < 0 ? '#C0392B' : C.grisTF, fontWeight: 800 }}>{totalProfit.toFixed(2)}</strong> €
              {' '}<span style={{ fontSize: 11, color: C.grisM }}>({marginPercent.toFixed(1)} %)</span>
            </span>
          } />
        </div>
        {ticket.customer_wp_id && (
          /* Nouvel onglet : on garde le ticket ouvert (cmd+clic fonctionne aussi) */
          <a
            href={`/customers/${ticket.customer_wp_id}`}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: 'block', textAlign: 'center', marginTop: 12,
              padding: '6px 0', background: 'none', border: `1px solid ${C.grisCL}`,
              borderRadius: 6, fontSize: 12.5, color: TICKETS_COLOR, fontWeight: 600,
              textDecoration: 'none',
            }}
          >Voir fiche client →</a>
        )}
      </div>

      {/* Note client — suit le client d'une demande à l'autre. La note du
          TICKET, elle, est dans le panneau gauche avec les champs du ticket. */}
      <div style={{ marginTop: 14 }}>
        <SectionLabel>Note client</SectionLabel>
        <div style={{ background: C.blanc, borderRadius: 10, border: `1px solid ${C.grisCL}`, padding: '14px 14px 12px' }}>
          <CustomerNoteField customerId={ticket.customer_id} initialNote={ticket.customer_note} />
        </div>
      </div>

      {/* Tickets du client (dépliables) */}
      {customerTickets.length > 0 && (
        <div style={{ marginTop: 18 }}>
          <SectionLabel right={`${customerTickets.length} ticket${customerTickets.length > 1 ? 's' : ''}`}>
            Tickets du client
          </SectionLabel>
          {customerTickets.map(t => (
            <TicketHistoryCard key={t.id} t={t} onOpen={openTicketHistory} />
          ))}
        </div>
      )}

      {/* Bannière doublon potentiel */}
      {ticket.has_duplicate_warning && Array.isArray(ticket.duplicate_candidates) && ticket.duplicate_candidates.length > 0 && (
        <div style={{
          marginTop: 14,
          background: '#FEF2F2',
          border: '1px solid #FECACA',
          borderRadius: 10,
          padding: '12px 14px',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <span style={{ fontSize: 16 }}>⚠</span>
            <strong style={{ fontSize: 12.5, color: '#B71D1D', fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5 }}>
              Doublon potentiel
            </strong>
          </div>
          <div style={{ fontSize: 12.5, color: '#7F1D1D', marginBottom: 8, lineHeight: 1.4 }}>
            Ce client a {ticket.duplicate_candidates.length} autre{ticket.duplicate_candidates.length > 1 ? 's' : ''} ticket{ticket.duplicate_candidates.length > 1 ? 's' : ''} récent{ticket.duplicate_candidates.length > 1 ? 's' : ''} ouvert{ticket.duplicate_candidates.length > 1 ? 's' : ''}{ticket.order_id ? ' sur la même commande' : ''}.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {ticket.duplicate_candidates.map(dup => (
              <button
                key={dup.id}
                onClick={() => {
                  if (tabsCtx) tabsCtx.openTicket(dup);
                  else navigate(`/tickets/${dup.id}`);
                }}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  background: C.blanc, border: '1px solid #FECACA',
                  borderRadius: 7, padding: '6px 10px',
                  cursor: 'pointer', textAlign: 'left',
                  fontFamily: 'Lato, sans-serif', width: '100%',
                }}
                onMouseEnter={e => e.currentTarget.style.background = '#FEF2F2'}
                onMouseLeave={e => e.currentTarget.style.background = C.blanc}
              >
                <span style={{ fontSize: 12, fontWeight: 800, color: '#B71D1D' }}>{formatTicketId(dup.id)}</span>
                <span style={{ fontSize: 11.5, color: C.grisF, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {dup.subject || '—'}
                </span>
                <span style={{ fontSize: 10.5, color: C.grisM }}>
                  {dup.created_at ? formatDateUTC(dup.created_at) : ''}
                </span>
              </button>
            ))}
          </div>
          {!ticket.merged_into_id && onMerge && (
            <button
              onClick={onMerge}
              style={{
                marginTop: 10, width: '100%',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                background: '#B71D1D', border: 'none', borderRadius: 8,
                padding: '8px 12px', fontSize: 12.5, fontWeight: 800, color: '#fff',
                cursor: 'pointer', fontFamily: 'Lato, sans-serif',
              }}
            >🔀 Fusionner ce ticket…</button>
          )}
        </div>
      )}

      {/* Bandeau : ce ticket a été fusionné dans un autre */}
      {ticket.merged_into_id && (
        <button
          onClick={() => {
            const dest = { id: ticket.merged_into_id };
            if (tabsCtx) tabsCtx.openTicket(dest);
            else navigate(`/tickets/${ticket.merged_into_id}`);
          }}
          style={{
            marginTop: 14, width: '100%', textAlign: 'left',
            display: 'flex', alignItems: 'center', gap: 8,
            background: '#EAF2FF', border: `1px solid ${C.bleu}`,
            borderRadius: 10, padding: '12px 14px', cursor: 'pointer',
            fontFamily: 'Lato, sans-serif',
          }}
        >
          <span style={{ fontSize: 16 }}>🔀</span>
          <span style={{ flex: 1, fontSize: 12.5, color: C.grisF, fontWeight: 600 }}>
            Ce ticket a été fusionné dans le ticket <strong style={{ color: C.bleu }}>#{ticket.merged_into_id}</strong>.
          </span>
          <Ic.External color={C.bleu} />
        </button>
      )}

      {/* Commande concernée */}
      {currentOrder && (
        <div style={{ marginTop: 14 }}>
          <SectionLabel>Commande concernée</SectionLabel>
          <OrderCard
            order={currentOrder}
            highlighted
            onUnassign={onUnassignOrder}
            concernedProducts={ticket.concerned_products}
          />
          <OrderReturnsBox
            wpOrderId={ticket.order_id}
            ticketId={ticket.id}
            concernedProducts={ticket.concerned_products}
            style={{ marginTop: 8 }}
          />
        </div>
      )}

      {/* Historique commandes */}
      {pastOrders.length > 0 && (
        <div style={{ marginTop: 18 }}>
          <SectionLabel right={`${pastOrders.length} commandes`}>Historique</SectionLabel>
          {pastOrders.map(o => (
            <OrderCard
              key={o.wp_order_id}
              order={o}
              canAssign={!ticket.order_id}
              onAssign={onAssignOrder}
            />
          ))}
        </div>
      )}
    </aside>
  );
}

// ─── Composant principal ──────────────────────────────────────────────────────
export default function TicketDetail({ ticketId }) {
  const { canWrite } = useTicketsAccess();
  const navigate = useNavigate();
  const { user, token } = useContext(AuthContext);
  const tabsCtx = useOpenTickets(); // peut être null si rendu hors provider
  const [ticket, setTicket] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [users, setUsers] = useState([]);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [spamOpen, setSpamOpen] = useState(false);
  const [spamNotice, setSpamNotice] = useState('');
  const saveTimerRef = useRef();

  // Mobile : les panneaux Champs / Client deviennent des tiroirs glissants.
  const isMobile = useIsMobile();
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [customerOpen, setCustomerOpen] = useState(false);

  const fetchTicket = useCallback(async () => {
    try {
      const res = await fetch(`${API}/${ticketId}`);
      const data = await res.json();
      if (data.success) setTicket(data.ticket);
      else setError('Ticket introuvable');
    } catch { setError('Erreur de chargement'); }
    finally { setLoading(false); }
  }, [ticketId]);

  // Rafraîchissement silencieux des données enrichies (fiche client, commandes,
  // historique, tickets du client) sans repasser par l'écran de chargement.
  // On préserve les champs éditables localement pour ne pas écraser une saisie
  // en cours, et on ne rafraîchit pas si un autosave est encore en attente.
  const refetchTicket = useCallback(async () => {
    if (saveTimerRef.current) return; // saisie non encore persistée
    try {
      const res = await fetch(`${API}/${ticketId}`);
      const data = await res.json();
      if (!data.success) return;
      setTicket(prev => {
        if (!prev) return data.ticket;
        // Conserver les champs éditables saisis localement
        return {
          ...data.ticket,
          order_id: prev.order_id,
          order_tracking: prev.order_tracking,
          customer_name: prev.customer_name,
          customer_email: prev.customer_email,
        };
      });
    } catch { /* silencieux */ }
  }, [ticketId]);

  // Refetch quand l'onglet/la fenêtre reprend le focus (nouvelle commande passée,
  // statut de livraison changé, nouveau ticket client… pendant que l'onglet était ouvert).
  useEffect(() => {
    if (!ticketId) return;
    const onVisible = () => { if (document.visibilityState === 'visible') refetchTicket(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refetchTicket);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refetchTicket);
    };
  }, [ticketId, refetchTicket]);

  // Temps réel : le fil se met à jour dès qu'un collègue répond, sans attendre
  // que la fenêtre reprenne le focus. Le rafraîchissement au focus ci-dessus
  // se déclenchait précisément quand l'agent ne regardait PAS son ticket —
  // pendant qu'il le lisait, son fil restait figé, d'où les réponses croisées.
  useEffect(() => {
    if (!ticketId) return;
    const es = openSavStream('/api/sav/stream');
    es.addEventListener('change', (e) => {
      try {
        const data = JSON.parse(e.data);
        const ids = data.ticket_ids || [];
        // On ne recharge que pour SON ticket : le flux est global.
        if (ids.map(String).includes(String(ticketId))) refetchTicket();
      } catch { /* payload illisible : ignoré */ }
    });
    return () => es.close();
  }, [ticketId, refetchTicket]);

  // Sync les méta dans la barre d'onglets quand le ticket change (titre, statut)
  useEffect(() => {
    if (!ticket || !tabsCtx) return;
    tabsCtx.updateTicketMeta(ticket.id, {
      subject: ticket.subject,
      customer_name: ticket.customer_name,
      sav_status: ticket.sav_status,
    });
  }, [ticket?.id, ticket?.subject, ticket?.customer_name, ticket?.sav_status]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bouton retour : vers liste si dans onglets, sinon navigate
  const handleBack = useCallback(() => {
    if (tabsCtx) tabsCtx.setActiveTab('list');
    else navigate('/tickets');
  }, [tabsCtx, navigate]);

  // Charger la liste des agents (utilisateurs de l'app)
  useEffect(() => {
    if (!token) return;
    fetch('/api/users/agents', { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json())
      .then(d => { if (d.success && d.users) setUsers(d.users); })
      .catch(() => {});
  }, [token]);

  useEffect(() => { fetchTicket(); }, [fetchTicket]);

  // Autosave PATCH avec debounce 600ms
  const handleFieldChange = useCallback((key, value) => {
    setTicket(t => ({ ...t, [key]: value }));
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(async () => {
      try {
        await fetch(`${API}/${ticketId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [key]: value }),
        });
      } catch { /* silencieux */ }
      finally { saveTimerRef.current = null; } // saisie persistée → refetch de nouveau autorisé
    }, 600);
  }, [ticketId]);

  const handleStatusChange = useCallback(async (newStatus) => {
    const res = await fetch(`${API}/${ticketId}/status`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sav_status: newStatus }),
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Erreur changement statut');
    // Conserver les champs enrichis (order_items, customer_*) qui ne reviennent pas du endpoint /status
    setTicket(t => ({ ...t, ...data.ticket }));
    // Notifier la liste (en arrière-plan) pour qu'elle se mette à jour tout de
    // suite : le ticket sort de la vue s'il ne correspond plus au filtre.
    tabsCtx?.notifyListChanged?.();
    return data.ticket;
  }, [ticketId, tabsCtx]);

  // Lier/délier une commande au ticket : PATCH puis refetch pour récupérer
  // les enrichissements (order_items, order_status, order_total, etc.)
  const handleAssignOrder = useCallback(async (wpOrderId) => {
    try {
      await fetch(`${API}/${ticketId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: String(wpOrderId) }),
      });
      await fetchTicket();
    } catch { /* silencieux */ }
  }, [ticketId, fetchTicket]);

  const handleUnassignOrder = useCallback(async () => {
    try {
      await fetch(`${API}/${ticketId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: null }),
      });
      await fetchTicket();
    } catch { /* silencieux */ }
  }, [ticketId, fetchTicket]);

  // Classement spam confirmé depuis la modale.
  const handleSpammed = useCallback((updated, blockError) => {
    setSpamOpen(false);
    if (updated) setTicket(t => ({ ...t, ...updated }));
    setSpamNotice(blockError ? `Ticket classé en spam — motif de blocage non ajouté : ${blockError}` : '');
    tabsCtx?.notifyListChanged?.();
  }, [tabsCtx]);

  // Déclassement : le ticket revient dans les vues normales, et la règle de
  // blocage qui visait cet expéditeur est retirée côté backend (sans quoi la
  // demande suivante retomberait aussitôt en spam).
  const handleUnspam = useCallback(async () => {
    try {
      const res = await fetch(`${API}/${ticketId}/spam`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Erreur');
      setTicket(t => ({ ...t, ...data.ticket }));
      const n = (data.removed_rules || []).length;
      setSpamNotice(n > 0
        ? `Ticket déclassé — ${n} motif${n > 1 ? 's' : ''} de blocage retiré${n > 1 ? 's' : ''}.`
        : '');
      tabsCtx?.notifyListChanged?.();
    } catch (e) {
      setSpamNotice(e.message || 'Erreur au déclassement');
    }
  }, [ticketId, token, tabsCtx]);

  // Fusion réussie : le ticket courant (source) est désormais fermé.
  // On bascule vers le ticket cible. Dans la barre d'onglets, on ferme
  // l'onglet source et on ouvre la cible ; sinon on navigue.
  const handleMerged = useCallback((targetTicket) => {
    setMergeOpen(false);
    if (!targetTicket) { fetchTicket(); return; }
    if (tabsCtx) {
      tabsCtx.openTicket(targetTicket);
      tabsCtx.closeTicket?.(ticketId);
    } else {
      navigate(`/tickets/${targetTicket.id}`);
    }
  }, [tabsCtx, ticketId, navigate, fetchTicket]);

  if (loading) return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.grisM, fontSize: 14 }}>
      Chargement…
    </div>
  );

  if (error || !ticket) return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#B71D1D', fontSize: 14 }}>
      {error || 'Ticket introuvable'}
    </div>
  );

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', height: '100%' }}>

      {/* ── Top bar ──────────────────────────────────────────────────────────── */}
      <header style={{
        background: C.blanc, borderBottom: `1px solid ${C.grisCL}`,
        padding: isMobile ? '0 12px' : '0 24px', minHeight: 58, display: 'flex', alignItems: 'center',
        justifyContent: 'space-between', flexShrink: 0, zIndex: 30, gap: 10,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 10 : 14, minWidth: 0 }}>
          <button
            onClick={handleBack}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 7,
              background: `linear-gradient(155deg, ${TICKETS_COLOR}, ${shade(TICKETS_COLOR, -0.2)})`,
              color: '#fff', border: 'none', borderRadius: 8, padding: '7px 13px',
              fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Lato, sans-serif', flexShrink: 0,
              boxShadow: `0 2px 6px ${TICKETS_COLOR}40, 0 1px 0 rgba(255,255,255,0.35) inset`,
            }}
          ><Ic.Back />{!isMobile && ' Liste'}</button>

          {/* Fil d'ariane + copie d'ID : masqués sur mobile pour gagner de la place */}
          {!isMobile && (
            <span style={{ fontSize: 13, color: C.grisM, fontWeight: 600, whiteSpace: 'nowrap' }}>Tickets / À traiter /</span>
          )}
          <strong style={{ fontSize: 14.5, color: C.grisTF, fontFamily: "'Tilt Warp', cursive", whiteSpace: 'nowrap' }}>
            {formatTicketId(ticket.id)}
          </strong>
          {!isMobile && (
            <button
              onClick={() => navigator.clipboard?.writeText(formatTicketId(ticket.id))}
              style={{ background: 'transparent', border: 'none', cursor: 'pointer', padding: 4, display: 'flex', alignItems: 'center' }}
              title="Copier l'ID"
            ><Ic.Copy color={C.grisM} /></button>
          )}
          <StatusBadge status={ticket.sav_status} />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {/* Mobile : accès aux panneaux Champs (Infos) et Client via tiroirs */}
          {isMobile ? (
            <>
              <button
                onClick={() => setFieldsOpen(true)}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5,
                  background: C.grisTL, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                  padding: '8px 11px', fontSize: 12.5, fontWeight: 700, color: C.grisF,
                  cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                }}
                title="Champs du ticket"
              >Infos</button>
              <button
                onClick={() => setCustomerOpen(true)}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5,
                  background: C.grisTL, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                  padding: '8px 11px', fontSize: 12.5, fontWeight: 700, color: C.grisF,
                  cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                }}
                title="Fiche client"
              >Client</button>
              {!ticket.is_spam && canWrite && (
                <button
                  onClick={() => setSpamOpen(true)}
                  style={{
                    background: C.grisTL, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                    padding: '8px 10px', fontSize: 13, cursor: 'pointer',
                    fontFamily: 'Lato, sans-serif', lineHeight: 1,
                  }}
                  title="Classer en spam"
                  aria-label="Classer en spam"
                >🚫</button>
              )}
            </>
          ) : (
            <>
              {!ticket.merged_into_id && canWrite && (
                <button
                  onClick={() => setMergeOpen(true)}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 6,
                    background: C.grisTL, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                    padding: '7px 13px', fontSize: 13, fontWeight: 700, color: C.grisF,
                    cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                  }}
                  title="Fusionner ce ticket dans un autre"
                >🔀 Fusionner</button>
              )}
              {!ticket.is_spam && canWrite && (
                <button
                  onClick={() => setSpamOpen(true)}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 6,
                    background: C.grisTL, border: `1px solid ${C.grisCL}`, borderRadius: 8,
                    padding: '7px 13px', fontSize: 13, fontWeight: 700, color: C.grisF,
                    cursor: 'pointer', fontFamily: 'Lato, sans-serif',
                  }}
                  title="Classer ce ticket en spam, et bloquer l'expéditeur au besoin"
                >🚫 Spam</button>
              )}
            </>
          )}
        </div>
      </header>

      {/* Bandeau : ticket classé spam (visible aussi sur mobile, où la barre du
          haut n'a pas la place d'un bouton de plus) */}
      {ticket.is_spam && (
        <div style={{
          background: '#FEF2F2', borderBottom: '1px solid #FECACA',
          padding: '9px 16px', display: 'flex', alignItems: 'center', gap: 10,
          flexShrink: 0, fontFamily: 'Lato, sans-serif',
        }}>
          <span style={{ fontSize: 15 }}>🚫</span>
          <span style={{ flex: 1, fontSize: 12.5, color: '#B71D1D', fontWeight: 600, minWidth: 0 }}>
            Ticket classé en spam — hors des vues, aucun accusé de réception n'a été envoyé.
          </span>
          {canWrite && (
          <button
            onClick={handleUnspam}
            style={{
              background: C.blanc, border: '1px solid #FECACA', borderRadius: 8,
              padding: '6px 12px', fontSize: 12.5, fontWeight: 800, color: '#B71D1D',
              cursor: 'pointer', fontFamily: 'Lato, sans-serif', flexShrink: 0,
            }}
          >↩ Ce n'est pas du spam</button>
          )}
        </div>
      )}

      {spamNotice && (
        <div style={{
          background: '#FFFBEB', borderBottom: '1px solid #FDE68A',
          padding: '8px 16px', display: 'flex', alignItems: 'center', gap: 10,
          flexShrink: 0, fontSize: 12.5, color: '#92400E', fontFamily: 'Lato, sans-serif',
        }}>
          <span style={{ flex: 1 }}>{spamNotice}</span>
          <button
            onClick={() => setSpamNotice('')}
            style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#92400E', fontWeight: 800, fontSize: 14 }}
            aria-label="Masquer"
          >×</button>
        </div>
      )}

      {/* ── Colonnes ─────────────────────────────────────────────────────────────
          Desktop : 3 colonnes côte à côte.
          Mobile : conversation seule en plein écran, Champs/Client en tiroirs. */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0, overflow: 'hidden' }}>
        {!isMobile && (
          <TicketFieldsPanel ticket={ticket} onFieldChange={handleFieldChange} users={users} />
        )}
        <ConversationPanel
          ticket={ticket}
          onReplySent={(updatedTicket) => setTicket(t => ({ ...t, ...updatedTicket }))}
          onStatusChange={handleStatusChange}
          playMode={!!tabsCtx?.isPlayActive && tabsCtx?.playTicketId === ticket.id}
          afterActionMode={tabsCtx?.afterActionMode || 'next'}
          onChangeAfterActionMode={tabsCtx?.setAfterActionMode}
          onAdvance={tabsCtx?.advancePlay}
          onCloseTicket={tabsCtx?.closeTicket ? () => tabsCtx.closeTicket(ticket.id) : null}
          onApplyMacroSubject={(subject) => handleFieldChange('subject', subject)}
          isMobile={isMobile}
        />
        {!isMobile && (
          <CustomerPanel
            ticket={ticket}
            onAssignOrder={handleAssignOrder}
            onUnassignOrder={handleUnassignOrder}
            onMerge={canWrite ? () => setMergeOpen(true) : undefined}
          />
        )}
      </div>

      {/* Tiroirs mobiles : Champs (gauche) et Client (droite) */}
      {isMobile && (
        <>
          <Drawer open={fieldsOpen} onClose={() => setFieldsOpen(false)} side="left" width="min(90vw, 380px)" zIndex={1600}>
            <DrawerHeader title="Champs du ticket" onClose={() => setFieldsOpen(false)} />
            <TicketFieldsPanel ticket={ticket} onFieldChange={handleFieldChange} users={users} mobile />
          </Drawer>
          <Drawer open={customerOpen} onClose={() => setCustomerOpen(false)} side="right" width="min(92vw, 400px)" zIndex={1600}>
            <DrawerHeader title="Fiche client" onClose={() => setCustomerOpen(false)} />
            <CustomerPanel
              ticket={ticket}
              onAssignOrder={handleAssignOrder}
              onUnassignOrder={handleUnassignOrder}
              onMerge={canWrite ? () => setMergeOpen(true) : undefined}
              mobile
            />
          </Drawer>
        </>
      )}

      {mergeOpen && (
        <MergeModal
          ticket={ticket}
          onClose={() => setMergeOpen(false)}
          onMerged={handleMerged}
        />
      )}

      {spamOpen && (
        <SpamModal
          ticket={ticket}
          onClose={() => setSpamOpen(false)}
          onDone={handleSpammed}
        />
      )}
    </div>
  );
}
