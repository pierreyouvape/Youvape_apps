import { useState, useEffect, useCallback, useRef, useContext } from 'react';
import axios from 'axios';
import { trierParAvancement } from '../../utils/scanOrder';
import { ProductThumb } from '../purchases/ProductSearchBits';
import { AuthContext } from '../../context/AuthContext';
import { beep } from '../pda/pdaScan';
import { API_URL, C, COMPTAGE, authHeaders, messageEchecEnvoi } from './receptionUi';

/**
 * Le comptage d'une réception fournisseur du SITE, sorti de ReceptionApp le
 * 03/12/2026 pour servir AUSSI au PDA (`pda`, PDA › Réception) : même logique,
 * mêmes pop-ups, lignes en cartes sur l'écran étroit (comme la réception boutique).
 */

const PREF_KEY = 'yv.reception.askBarcodeType';

/* ─── PETITS COMPOSANTS ─────────────────────────────────── */
// `large` : version agrandie d'un quart, réservée à l'écran de COMPTAGE — celui
// qu'on lit debout, douchette en main, à un mètre de l'écran. Les listes de bons
// et le détail d'un bon gardent la taille normale.
// `sort` (facultatif) : { dir, onClick } — en-tête cliquable, flèche si la
// colonne trie la liste (`dir` = 'asc' | 'desc'), estompée sinon.
export function Th({ children, align = 'left', width, large, sort }) {
  return <th onClick={sort ? sort.onClick : undefined}
    style={{ padding: large ? '14px 20px' : '12px 16px', textAlign: align, width, fontWeight: 700,
    color: sort && sort.dir ? C.primary : C.greyT,
    fontSize: large ? 14 : 11.5, textTransform: 'uppercase', letterSpacing: 0.3,
    borderBottom: `2px solid ${C.greyB}`, background: C.grey, whiteSpace: 'nowrap',
    cursor: sort ? 'pointer' : undefined, userSelect: sort ? 'none' : undefined }}>
    {children}
    {sort && <span style={{ marginLeft: 4, opacity: sort.dir ? 1 : 0.35 }}>
      {sort.dir === 'asc' ? '▲' : '▼'}
    </span>}
  </th>;
}

// Tri de la liste des bons. Sans tri choisi, l'ordre du serveur (livraison
// prévue la plus proche d'abord). Une valeur absente va toujours en fin de liste.

export function Td({ children, align = 'left', bold, color, style, large }) {
  return <td style={{ padding: large ? '15px 20px' : '12px 16px', textAlign: align, color: color || C.dark,
    fontWeight: bold ? 700 : 400, borderBottom: `1px solid ${C.greyB}`, fontSize: large ? 18 : 14, ...style }}>{children}</td>;
}
export function Btn({ children, onClick, variant = 'primary', disabled, small, large, title, style }) {
  const variants = {
    primary: { background: C.primary, color: '#fff', border: 'none' },
    accent:  { background: C.accent, color: '#fff', border: 'none' },
    ghost:   { background: '#fff', color: C.primary, border: `1px solid ${C.greyB}` },
    danger:  { background: '#fff', color: C.red, border: `1px solid ${C.red}` },
  };
  return (
    <button onClick={onClick} disabled={disabled} title={title} style={{
      ...variants[variant],
      padding: small ? (large ? '6px 14px' : '5px 11px') : (large ? '11px 21px' : '9px 17px'),
      borderRadius: 8, fontWeight: 600,
      fontSize: small ? (large ? 16 : 12.5) : (large ? 17 : 13.5),
      cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
      whiteSpace: 'nowrap', ...style,
    }}>{children}</button>
  );
}
/**
 * Vignette produit. Plus grande qu'ailleurs dans l'app (100 px contre 40) : en
 * réception, la photo sert à identifier physiquement l'article qu'on a en main.
 * D'où aussi `contain` plutôt que `cover` — à cette taille un recadrage masquerait
 * l'étiquette, donc le dosage, qui est souvent le seul écart entre deux références.
 */
export function Thumb({ src, alt, size = 100 }) {
  const base = { width: size, height: size, borderRadius: 8, flexShrink: 0 };
  if (!src) {
    return <div style={{ ...base, background: C.greyB, display: 'inline-flex',
      alignItems: 'center', justifyContent: 'center', color: C.greyM,
      fontSize: Math.round(size / 3) }}>?</div>;
  }
  return <img src={src} alt={alt || ''} loading="lazy"
    style={{ ...base, objectFit: 'contain', border: `1px solid ${C.greyB}`,
      background: '#fff', padding: 3 }} />;
}

/**
 * Emplacement de rangement dans l'entrepôt principal. Stocké en base et rafraîchi
 * chaque nuit depuis BMS : aucun appel réseau ici, la donnée arrive avec le détail.
 */
export function Location({ value, large }) {
  if (value) {
    return <span style={{ display: 'inline-block', padding: large ? '5px 11px' : '4px 9px', borderRadius: 6,
      background: C.grey, border: `1px solid ${C.greyB}`, fontSize: large ? 16 : 13, fontWeight: 700,
      color: C.primary, letterSpacing: 0.4, whiteSpace: 'nowrap' }}>{value}</span>;
  }
  return <span style={{ color: C.greyM, fontSize: large ? 16 : 13 }}>—</span>;
}

export function Badge({ children, color, bg, title }) {
  return <span title={title} style={{ display: 'inline-block', padding: '3px 10px', borderRadius: 999,
    fontSize: 11.5, fontWeight: 700, color, background: bg, whiteSpace: 'nowrap' }}>{children}</span>;
}
export function Modal({ title, children, onClose, width = 560 }) {
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(17,24,39,0.45)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 20 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: C.white, borderRadius: 14, width: '100%',
        maxWidth: width, maxHeight: '86vh', overflowY: 'auto', boxShadow: '0 20px 50px rgba(0,0,0,0.25)' }}>
        <div style={{ padding: '18px 22px', borderBottom: `1px solid ${C.greyB}` }}>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: C.primary }}>{title}</h3>
        </div>
        <div style={{ padding: 22 }}>{children}</div>
      </div>
    </div>
  );
}


/**
 * Le conditionnement d'une ligne, écrit en toutes lettres.
 *
 * « 4 » tout seul ne dit pas si ce sont quatre flacons ou quatre cartons, et
 * l'opérateur qui lit l'écran debout n'a pas à faire la multiplication de tête.
 * On écrit donc les trois nombres : combien de boîtes, de quelle taille, et
 * combien de pièces au total — puisque ce sont les pièces qui entrent en stock.
 */
export function Conditionnement({ packs, packSize, pieces, large }) {
  if (!(packSize > 1)) {
    // L'espace insécable colle le mot au nombre sans les souder : « 2 pièces »
    // se lisait « 2pièces ».
    return (
      <span style={{ fontSize: large ? 14 : 12, color: C.greyT, fontWeight: 500 }}>
        {'\u00a0'}pièce{pieces > 1 ? 's' : ''}
      </span>
    );
  }
  return (
    <div style={{ fontSize: large ? 14 : 12, fontWeight: 600, color: C.accent, marginTop: 3 }}>
      {packs} boîte{packs > 1 ? 's' : ''} de {packSize}
      <span style={{ color: C.greyT, fontWeight: 500 }}> = {pieces} pièce{pieces > 1 ? 's' : ''}</span>
    </div>
  );
}

/**
 * Réglages de l'app. Un seul aujourd'hui : à qui partent les mails d'écart
 * (manquants et surplus). Laissé vide, aucun mail ne part — c'est dit à
 * l'écran, parce qu'un envoi silencieusement désactivé est pire que pas d'envoi.
 */

export function CountingScreen({ token, order, items, onBack, onReload, onFinished, pda = false }) {
  const { user } = useContext(AuthContext);
  const me = user?.id ?? null;

  // ─── À plusieurs (03/12/2026) ───────────────────────────────────────────
  // Chacun a SA PART de chaque ligne et n'écrit que la sienne : deux appareils
  // ne s'écrasent plus, et deux personnes comptent le même produit (il arrive
  // dans plusieurs cartons). Le total affiché = ma part + celles des autres,
  // relues toutes les 15 s. Ma part ne descend jamais sous ce qu'elle a déjà
  // fait entrer au stock (« Envoyer mes lignes »).
  const [mine, setMine] = useState({});          // { [itemId]: mes pièces }
  const mineRef = useRef({});
  const [others, setOthers] = useState({});      // { [itemId]: [{ user_id, user_name, units_counted, units_sent }] }
  const othersRef = useRef({});
  const [myFloor, setMyFloor] = useState({});    // { [itemId]: mes pièces déjà entrées au stock }
  const myFloorRef = useRef({});
  const [pendingMoves, setPendingMoves] = useState([]);
  const [locations, setLocations] = useState({}); // emplacement changé depuis l'écran : { [itemId]: code }

  const [askType, setAskType] = useState(() => localStorage.getItem(PREF_KEY) !== 'off');
  const [scanBuffer, setScanBuffer] = useState('');
  const [scanField, setScanField] = useState('');
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const [typeModal, setTypeModal] = useState(null);    // { item, barcode, packQty }
  const [packQtyModal, setPackQtyModal] = useState(null); // { item, barcode, suggestion }
  const [unknownModal, setUnknownModal] = useState(null); // { barcode }
  const [addScanModal, setAddScanModal] = useState(null); // { barcode, product, qty }
  const [locModal, setLocModal] = useState(null);      // { item, current }
  const [diffModal, setDiffModal] = useState(false);
  const [motifs, setMotifs] = useState({});            // { [itemId]: un des quatre motifs }

  const itemsRef = useRef(items);
  useEffect(() => { itemsRef.current = items; }, [items]);
  // Le parent passe une nouvelle fonction à chaque rendu : par une ref, sans quoi la
  // relecture (et son minuteur de 15 s) serait recréée à chaque scan et ne partirait jamais.
  const onReloadRef = useRef(onReload);
  useEffect(() => { onReloadRef.current = onReload; }, [onReload]);

  const othersSum = (itemId, map = othersRef.current) =>
    (map[itemId] || []).reduce((n, p) => n + (p.units_counted || 0), 0);
  // Le TOTAL de chaque ligne, celui qu'on compare à l'attendu
  const counts = Object.fromEntries(items.map(i => [i.id, (mine[i.id] || 0) + othersSum(i.id, others)]));

  // ─── La session de réception ────────────────────────────────────────────
  // Le comptage vivait ici et nulle part ailleurs : une tablette qui se
  // verrouille au milieu d'une commande de 1 159 articles faisait tout perdre.
  // Il est désormais enregistré à chaque scan et repris à l'ouverture.
  const [session, setSession] = useState(null);
  const [sessionError, setSessionError] = useState(null);
  const [sending, setSending] = useState(false);
  const [addModal, setAddModal] = useState(false);

  const flash = (msg, isError) => {
    if (pda) beep(!isError);
    if (isError) { setError(msg); setMessage(null); setTimeout(() => setError(null), 3500); }
    else { setMessage(msg); setError(null); setTimeout(() => setMessage(null), 2000); }
  };

  // Enregistrement différé : un scan doit rester instantané, la base suit.
  // 600 ms, parce qu'un opérateur enchaîne les bips d'un même carton.
  const enAttente = useRef({});
  const enVol = useRef(0);      // écritures parties, sans réponse
  const ecritures = useRef(0);  // numéro de la dernière modification locale

  /** Range la session du serveur : ma part, celles des autres, mes envois. */
  const appliquerSession = useCallback((s) => {
    const m = {}; const f = {}; const o = {};
    for (const p of s.parts || []) {
      const id = p.purchase_order_item_id;
      if (p.user_id === me) { m[id] = p.units_counted; f[id] = p.units_sent; }
      else (o[id] = o[id] || []).push(p);
    }
    // Une ligne touchée ici et pas encore enregistrée garde la valeur de l'écran
    for (const id of Object.keys(enAttente.current)) m[id] = mineRef.current[id] || 0;
    mineRef.current = m; setMine(m);
    othersRef.current = o; setOthers(o);
    myFloorRef.current = f; setMyFloor(f);
    setPendingMoves(s.pending_moves || []);
  }, [me]);

  useEffect(() => {
    let vivant = true;
    (async () => {
      try {
        const { data } = await axios.post(
          `${API_URL}/reception/orders/${order.id}/session`, {}, authHeaders(token),
        );
        if (!vivant || !data.session) return;
        setSession(data.session);
        appliquerSession(data.session);
        if ((data.session.parts || []).some((p) => p.units_counted > 0)) {
          flash('Comptage repris là où il s\'était arrêté');
        }
      } catch (e) {
        if (vivant) setSessionError(e.response?.data?.error || e.message);
      }
    })();
    return () => { vivant = false; };
  }, [order.id, token]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Relit la session (les autres appareils). Jamais pendant une écriture : une
   * relecture partie avant elle ramènerait le compteur en arrière. `force` :
   * après un refus du serveur, pour reprendre sa valeur.
   */
  const relire = useCallback(async (force = false) => {
    if (!session) return;
    const occupe = () => enVol.current > 0 || Object.keys(enAttente.current).length > 0;
    if (!force && occupe()) return;
    const avant = ecritures.current;
    const { data } = await axios.get(`${API_URL}/reception/orders/${order.id}/session`, authHeaders(token));
    if (!data.session || data.session.id !== session.id) {
      setSessionError('Cette réception a été validée ou abandonnée sur un autre poste. Revenez à la liste.');
      return;
    }
    if (!force && (occupe() || ecritures.current !== avant)) return;
    appliquerSession(data.session);
    // Un article ajouté sur un autre appareil : on recharge la commande
    const connues = new Set(itemsRef.current.map((i) => i.id));
    if ((data.session.counts || []).some((c) => !connues.has(c.purchase_order_item_id))) onReloadRef.current();
  }, [session, order.id, token, appliquerSession]);

  const envoyerComptage = useCallback(async (itemId, pieces, pourQui = null) => {
    if (!session) return;
    enVol.current += 1;
    let refus = false;
    try {
      await axios.put(
        `${API_URL}/reception/sessions/${session.id}/counts/${itemId}`,
        { units: pieces, ...(pourQui ? { user_id: pourQui } : {}) }, authHeaders(token),
      );
    } catch (e) {
      const d = e.response?.data || {};
      if (d.code === 'ALREADY_SENT' || d.code === 'NOT_COUNTING') { flash(d.error, true); refus = true; }
      else setSessionError('Le comptage de cette ligne n\'a pas pu être enregistré — ne fermez pas l\'écran.');
    } finally {
      enVol.current -= 1;
    }
    if (refus) relire(true).catch(() => {});
  }, [session, token, relire]); // eslint-disable-line react-hooks/exhaustive-deps

  // Le différé retient MAINTENANT la valeur en attente, et plus seulement son
  // minuteur : sans elle, impossible de forcer l'envoi avant un rechargement.
  const persistCount = useCallback((itemId, pieces) => {
    if (!session) return;
    ecritures.current += 1;
    const enCours = enAttente.current[itemId];
    if (enCours) clearTimeout(enCours.minuteur);
    enAttente.current[itemId] = {
      unites: pieces,
      minuteur: setTimeout(() => {
        delete enAttente.current[itemId];
        envoyerComptage(itemId, pieces);
      }, 600),
    };
  }, [session, envoyerComptage]);

  /**
   * Envoie SANS ATTENDRE tout comptage encore en différé.
   *
   * À appeler avant tout rechargement de la commande. Le comptage part 600 ms
   * après le bip ; un `onReload()` lancé entre-temps relisait le serveur, où la
   * ligne valait encore zéro, et ÉCRASAIT l'incrément local. Ce qui donnait :
   * on rattache un code-barre inconnu, la pop-up se ferme, et l'article n'est
   * pas compté — il fallait rescanner.
   */
  const viderComptagesEnAttente = useCallback(async () => {
    const enAttenteMaintenant = Object.entries(enAttente.current);
    enAttente.current = {};
    await Promise.all(enAttenteMaintenant.map(([itemId, p]) => {
      clearTimeout(p.minuteur);
      return envoyerComptage(Number(itemId), p.unites);
    }));
  }, [envoyerComptage]);

  const toggleAsk = () => {
    setAskType(prev => {
      const next = !prev;
      localStorage.setItem(PREF_KEY, next ? 'on' : 'off');
      return next;
    });
  };

  // Ligne scannée : la liste défile jusqu'à elle et la surligne 2 s. Défiler
  // plutôt que la remonter en tête : des lignes qui changent de place sous les
  // yeux font perdre ses repères au magasinier.
  const [scanned, setScanned] = useState(null); // { id, n } — n relance l'effet sur un même article
  const marquerScan = useCallback((itemId) => {
    setScanned(prev => ({ id: itemId, n: (prev?.n || 0) + 1 }));
  }, []);
  useEffect(() => {
    if (!scanned) return undefined;
    const raf = requestAnimationFrame(() => {
      document.getElementById(`rx-ligne-${scanned.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    const t = setTimeout(() => setScanned(cur => (cur?.n === scanned.n ? null : cur)), 2000);
    return () => { cancelAnimationFrame(raf); clearTimeout(t); };
  }, [scanned]);

  /** Pose MA part d'une ligne (jamais sous ce qu'elle a déjà fait entrer au stock). */
  const ecrireMaPart = useCallback((itemId, pieces) => {
    const plancher = myFloorRef.current[itemId] || 0;
    const next = Math.max(plancher, pieces);
    if (pieces < plancher) {
      flash(`${plancher} pièce(s) de votre comptage sont déjà entrées au stock : il ne descend pas en dessous`, true);
    }
    mineRef.current = { ...mineRef.current, [itemId]: next };
    setMine(mineRef.current);
    persistCount(itemId, next);
  }, [persistCount]); // eslint-disable-line react-hooks/exhaustive-deps

  const addCount = useCallback((itemId, delta) => {
    ecrireMaPart(itemId, (mineRef.current[itemId] || 0) + delta);
  }, [ecrireMaPart]);

  // La valeur saisie est le TOTAL de la ligne : ma part = total − les autres.
  const setCount = useCallback((itemId, value) => {
    const total = Math.max(0, parseInt(value, 10) || 0);
    ecrireMaPart(itemId, total - othersSum(itemId));
  }, [ecrireMaPart]);  

  /**
   * Compte ce qu'un code-barre représente, EN PIÈCES.
   *
   * LE CODE SCANNÉ FAIT AUTORITÉ, point final. `product_barcodes.quantity` dit
   * combien de pièces vaut ce code : c'est la même règle qu'au picking et au
   * packing, où un bip vaut `quantity` articles et rien d'autre.
   *
   * L'écran a compté en BOÎTES un temps, en exigeant que tout tombe sur un
   * multiple du conditionnement de la ligne. C'était doublement faux : ça
   * contredisait le commentaire juste au-dessus — le fournisseur expédie très
   * bien des cartons de 20 sur une ligne conditionnée par 10 — et ça refusait
   * de compter des marchandises pourtant bien reçues.
   */
  const compterPieces = useCallback((item, pieces) => {
    const n = parseInt(pieces, 10) || 0;
    if (n <= 0) return false;
    addCount(item.id, n);
    return true;
  }, [addCount]);

  /**
   * Code absent de la commande. S'il est connu chez nous, c'est un article
   * livré hors bon : on propose de l'ajouter (décision Pierre, 03/12/2026).
   * Sinon, c'est un code à rattacher à une ligne.
   */
  const codeHorsCommande = useCallback(async (value) => {
    try {
      const { data } = await axios.get(
        `${API_URL}/reception/barcodes/${encodeURIComponent(value)}`, authHeaders(token),
      );
      const p = (data.products || [])[0];
      if (p) {
        const pieces = p.type === 'pack' && p.quantity ? parseInt(p.quantity, 10) : 1;
        // Produit déjà sur le bon (code ajouté depuis l'ouverture de l'écran)
        const ligne = itemsRef.current.find((i) => i.product_id === p.id);
        if (ligne) {
          compterPieces(ligne, pieces);
          marquerScan(ligne.id);
          flash(`${ligne.name} — +${pieces}`);
          return;
        }
        if (pda) beep(false);
        setAddScanModal({ barcode: value, product: p, qty: pieces });
        return;
      }
    } catch { /* recherche impossible : on retombe sur le rattachement */ }
    if (pda) beep(false);
    setUnknownModal({ barcode: value });
  }, [token, compterPieces, marquerScan, pda]); // eslint-disable-line react-hooks/exhaustive-deps

  // Résolution d'un scan, côté client : les codes-barres sont embarqués dans la
  // commande, donc un bip n'entraîne aucun aller-retour réseau.
  const handleScan = useCallback((code) => {
    const value = String(code).trim();
    if (!value) return;
    const list = itemsRef.current;

    let found = null, matched = null;
    for (const it of list) {
      const bc = (it.barcodes || []).find(b => String(b.barcode).trim() === value);
      if (bc) { found = it; matched = bc; break; }
    }

    if (!found) {
      codeHorsCommande(value);
      return;
    }

    // Code de carton dont la quantité n'est pas encore connue : les codes GTIN-14
    // ingérés depuis BMS n'encodent pas le nombre d'unités. On la demande UNE fois,
    // elle est enregistrée, la question ne revient plus.
    if (matched.type === 'pack' && !matched.quantity && askType) {
      setPackQtyModal({ item: found, barcode: value, suggestion: found.pack_qty > 1 ? found.pack_qty : '' });
      return;
    }

    // Un carton dont on connaît le contenu : sa quantité l'emporte sur le
    // conditionnement de la ligne (cf. compterPieces).
    if (matched.type === 'pack' && matched.quantity) {
      const n = parseInt(matched.quantity, 10);
      compterPieces(found, n);
      marquerScan(found.id);
      flash(`${found.name} — +${n} pièce${n > 1 ? 's' : ''}`);
      return;
    }

    // Code « unité » jamais confirmé par une personne, sur un produit acheté au
    // carton OU qui a plusieurs codes : il peut être celui du carton, mal classé
    // à l'import (BMS ne dit pas lequel est lequel). On demande, la réponse est
    // enregistrée et confirmée, la question ne revient plus pour ce code.
    // (Avant le 01/10/2026 : seulement si acheté au carton — presque jamais depuis
    // la bascule en pièces du 30/09 — et la question revenait même après réponse.)
    const multiCodes = (found.barcodes || []).length > 1;
    if (askType && matched.type === 'unit' && !matched.confirmed && (found.ambiguous || multiCodes)) {
      marquerScan(found.id);
      setTypeModal({ item: found, barcode: value, packQty: found.pack_qty });
      return;
    }

    addCount(found.id, 1);
    marquerScan(found.id);
    flash(`${found.name} — +1`);
    // `compterPieces` en dépendance : sans elle, le scan garderait une version
    // figée de la fonction, donc une SESSION figée — et le comptage d'un carton
    // cesserait d'être enregistré en base sans que rien ne le signale.
  }, [addCount, askType, compterPieces, marquerScan, codeHorsCommande]); // eslint-disable-line react-hooks/exhaustive-deps

  const anyModal = !!(typeModal || packQtyModal || unknownModal || diffModal || addModal || addScanModal || locModal);

  // Capture clavier globale (douchette) — ignorée quand on saisit dans un champ
  // ou qu'une pop-up est ouverte.
  useEffect(() => {
    const onKey = (e) => {
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea' || anyModal) return;
      if (e.key === 'Enter') {
        setScanBuffer(buf => { if (buf) handleScan(buf); return ''; });
        e.preventDefault();
      } else if (e.key.length === 1) {
        setScanBuffer(buf => buf + e.key);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleScan, anyModal]);

  // Relecture régulière : ce que comptent les autres appareils apparaît.
  // Jamais pendant une écriture ni une fenêtre ouverte.
  useEffect(() => {
    if (!session || anyModal) return undefined;
    const t = setInterval(() => { relire(false).catch(() => {}); }, 15000);
    return () => clearInterval(t);
  }, [session, anyModal, relire]);

  /**
   * Ajoute un article livré mais absent du bon. `compter` : il vient d'être
   * scanné, il est compté d'office dans ma part.
   */
  const ajouterArticle = async (produit, qte, compter = false) => {
    if (!session) { flash('Aucune session de réception ouverte', true); return false; }
    setSending(true); setSessionError(null);
    try {
      await viderComptagesEnAttente();
      const { data } = await axios.post(
        `${API_URL}/reception/sessions/${session.id}/lines`,
        { product_id: produit.wp_product_id || produit.id, qty: qte, count: compter },
        authHeaders(token),
      );
      setSession(data.session || session);
      onReload();
      flash(`${produit.post_title || produit.name} ajouté à la commande`);
      return true;
    } catch (e) {
      setSessionError(e.response?.data?.error || e.message);
      return false;
    } finally { setSending(false); }
  };

  /**
   * Envoie la réception (entrée en stock du site). IRRÉVERSIBLE : rien ne sait annuler
   * une réception, d'où la confirmation explicite et le message en cas d'échec
   * partiel.
   */
  const envoyer = async () => {
    if (!session) { flash('Aucune session de réception ouverte', true); return; }
    setSending(true);
    try {
      await viderComptagesEnAttente();
      // Les motifs partent AVEC la réception : ils expliquent un manquant, et
      // n'ont de sens que rapportés à ce qui est parti. Le backend les réexige
      // de son côté — l'écran n'est pas le seul gardien.
      const { data } = await axios.post(
        `${API_URL}/reception/sessions/${session.id}/validate`,
        { motifs }, authHeaders(token),
      );
      setDiffModal(false);
      // SURTOUT PAS `onReload()` ICI. Il repasse `loading` à vrai, et cet écran
      // n'est rendu que si `!loading` : il se démontait puis se remontait, son
      // effet de montage rouvrait AUSSITÔT une session de comptage sur la même
      // commande — d'où la session fantôme abandonnée du 30/09 — et le
      // récapitulatif, qui vit dans son état local, partait avec.
      onFinished(data);
    } catch (e) {
      setSessionError(messageEchecEnvoi(e));
      relire(true).catch(() => {});
    } finally { setSending(false); }
  };

  // Avant d'afficher les écarts : mon comptage part, celui des autres est relu.
  const ouvrirValidation = async () => {
    try { await viderComptagesEnAttente(); await relire(true); } catch { /* écarts d'après l'écran */ }
    setDiffModal(true);
  };

  // « Envoyer mes lignes » : mes pièces comptées et pas encore envoyées entrent au
  // stock du site, tout de suite. La validation (manquants) se fait au PC.
  const mesLignes = items.filter((i) => (mine[i.id] || 0) > (myFloor[i.id] || 0));
  const mesPieces = mesLignes.reduce((n, i) => n + (mine[i.id] || 0) - (myFloor[i.id] || 0), 0);
  const mesEnvoisEnAttente = pendingMoves.filter((m) => m.user_id === me);
  const envoyerMesLignes = async () => {
    const n = mesLignes.length;
    if (!window.confirm(
      (n > 0 ? `Faire entrer vos ${n} ligne(s) (${mesPieces} pièce(s)) au stock du site ?\n\n` : 'Renvoyer vos pièces en attente au stock du site ?\n\n')
      + 'Le stock monte tout de suite. Vous pourrez continuer à compter ces produits ; '
      + 'les autres continuent leurs comptages. La validation (manquants) se fait au PC.',
    )) return;
    setSending(true); setSessionError(null);
    try {
      await viderComptagesEnAttente();
      const { data } = await axios.post(
        `${API_URL}/reception/sessions/${session.id}/send-mine`, {}, authHeaders(token),
      );
      if (data.session) appliquerSession(data.session);
      if (data.errors?.length) {
        setSessionError(`${data.pieces} pièce(s) entrées au stock. Pas encore entrées :\n${data.errors.join('\n')}\n\n`
          + 'Votre comptage est gardé : « Envoyer mes lignes » les renverra, sans rien doubler.');
      } else {
        flash(`${data.pieces} pièce(s) entrées au stock du site`);
      }
    } catch (e) {
      setSessionError(messageEchecEnvoi(e));
    } finally { setSending(false); }
  };

  const abandonnerMesComptages = async () => {
    if (!window.confirm(`Abandonner vos comptages (${mesLignes.length} ligne(s), ${mesPieces} pièce(s)) ?\n\n`
      + 'Ils repassent à 0. Ce qui est déjà entré au stock ne bouge pas, les comptages des autres non plus.')) return;
    setSending(true);
    try {
      for (const it of Object.values(enAttente.current)) clearTimeout(it.minuteur);
      enAttente.current = {};
      const { data } = await axios.post(
        `${API_URL}/reception/sessions/${session.id}/abandon-mine`, {}, authHeaders(token),
      );
      if (data.session) appliquerSession(data.session);
      flash('Vos comptages sont abandonnés');
    } catch (e) {
      setSessionError(e.response?.data?.error || e.message);
    } finally { setSending(false); }
  };

  // PC : corriger la part d'un autre (parti, erreur de saisie).
  const corrigerPart = async (item, part) => {
    const v = window.prompt(
      `${item.name}\n\nComptage de ${part.user_name} : ${part.units_counted} pièce(s)`
      + (part.units_sent > 0 ? ` (dont ${part.units_sent} déjà entrées au stock, minimum)` : '')
      + '\n\nNouvelle quantité :', String(part.units_counted),
    );
    if (v === null) return;
    const n = parseInt(v, 10);
    if (!Number.isFinite(n) || n < 0) { flash('Quantité invalide', true); return; }
    await viderComptagesEnAttente();
    await envoyerComptage(item.id, n, part.user_id);
    relire(true).catch(() => {});
  };

  // Enregistre durablement le type d'un code-barre (requalification unité <-> pack)
  const persistBarcode = async (wpProductId, barcode, type, quantity) => {
    try {
      await axios.post(`${API_URL}/products/${wpProductId}/barcodes`,
        { barcode, type, ...(type === 'pack' ? { quantity } : {}) }, authHeaders(token));
      // Le comptage qui vient d'être fait part d'abord : le rechargement relit
      // le serveur et écraserait sinon un incrément encore en différé.
      await viderComptagesEnAttente();
      onReload();
    } catch {
      flash('Le type du code-barre n\'a pas pu être enregistré', true);
    }
  };

  // Le fond d'une ligne porte l'état de son comptage : il prime sur le zébrage, qui
  // ne s'applique donc qu'aux lignes encore vierges. Sinon l'alternance viendrait
  // concurrencer le signal orange/vert/rouge, qui est l'information utile ici.
  // Ce qui reste à recevoir sur la ligne, EN PIÈCES — la seule unité tenue de
  // bout en bout, du code-barre scanné jusqu'au stock. Ce qui restait à
  // l'ouverture de la réception : les pièces déjà entrées par « Envoyer mes
  // lignes » ne le réduisent pas. Un article ajouté à la réception attend ce
  // qu'on en compte (scanné carton après carton).
  const targetOf = (it) => (it.added_at_reception
    ? Math.max(it.qty_remaining, counts[it.id] || 0)
    : it.qty_remaining);

  const rowColors = (it, idx) => {
    const counted = counts[it.id] || 0;
    const target = targetOf(it);
    if (counted === 0) return { background: idx % 2 === 1 ? C.zebra : C.white };
    if (counted > target) return { background: COMPTAGE.surplus };
    if (counted === target) return { background: COMPTAGE.juste };
    return { background: COMPTAGE.partiel };
  };

  const missing = items.filter(i => (counts[i.id] || 0) < targetOf(i));
  const surplus = items.filter(i => (counts[i.id] || 0) > targetOf(i));
  // Les totaux d'en-tête restent en UNITÉS : c'est ce qui entre en stock.
  const totalCounted = items.reduce((s, i) => s + (counts[i.id] || 0), 0);
  const totalExpected = items.reduce((s, i) => s + targetOf(i), 0);
  const allMotifsSet = missing.every(i => motifs[i.id]);
  // Déjà entré au stock pendant cette réception (« Envoyer mes lignes »)
  const dejaEntre = items.reduce((s, i) => s + (myFloor[i.id] || 0)
    + (others[i.id] || []).reduce((n, p) => n + (p.units_sent || 0), 0), 0);
  const aEntrer = Math.max(0, totalCounted - dejaEntre);

  // Ordre d'affichage : ce qui reste à compter en haut, ce qui est bouclé en bas.
  // Sur un bon de cinquante lignes, chercher les incomplètes entre les vertes fait
  // perdre plus de temps que le comptage lui-même ; ici la liste se vide par le
  // haut.
  //
  // Les lignes en SURPLUS ne descendent PAS avec les lignes justes : compter plus
  // que prévu est une anomalie à corriger avant de valider, la reléguer en bas de
  // page reviendrait à la cacher. Elles se rangent juste après les incomplètes.
  const rangAffichage = (it) => {
    const compte = counts[it.id] || 0;
    const cible = targetOf(it);
    if (compte < cible) return 0;   // il en manque : c'est le travail en cours
    if (compte > cible) return 1;   // surplus : anomalie, reste sous les yeux
    return 2;                       // compte juste : rangé en bas
  };

  const itemsAffiches = trierParAvancement(items, rangAffichage);

  // Qui a compté quoi sur une ligne : « vous 8 · Franck 4 »
  const repartition = (it) => {
    const autres = others[it.id] || [];
    if (autres.length === 0) return null;
    return [{ user_id: me, user_name: 'vous', units_counted: mine[it.id] || 0, moi: true }, ...autres]
      .filter((p) => p.units_counted > 0);
  };

  // Emplacement (PDA) : absent → « Ajouter » ; stock à 0 → emplacement théorique + « Modifier »
  const emplacementDe = (it) => locations[it.id] ?? it.shelf_location;

  const pendingBanner = pendingMoves.length > 0 && (
    <div style={{ background: '#FFFBEB', border: `1px solid ${C.orange}`, borderRadius: 12,
      padding: '12px 16px', marginBottom: 14, fontSize: 13.5, color: '#7C2D12' }}>
      <strong>{pendingMoves.length} envoi(s) au stock pas encore confirmé(s)</strong> — « Envoyer mes lignes »
      ou la validation les renvoient, sans rien doubler.
      {pendingMoves.map((m) => (
        <div key={m.id} style={{ marginTop: 4 }}>{m.product_name} ({m.qty}){m.error ? ` : ${m.error}` : ''}</div>
      ))}
    </div>
  );

  const popups = (
    <>
      {/* Pop-up : code typé unité sur un produit acheté au carton */}
      {typeModal && (
        <TypeModal
          data={typeModal}
          onClose={() => setTypeModal(null)}
          onChoose={async (type, qty) => {
            // Même règle qu'au rattachement d'un code inconnu : la quantité du
            // code-barre est un nombre de pièces, et c'est ce qu'on compte.
            compterPieces(typeModal.item, type === 'pack' ? qty : 1);
            await persistBarcode(typeModal.item.wp_product_id, typeModal.barcode, type, qty);
            setTypeModal(null);
          }}
        />
      )}

      {/* Pop-up : quantité d'un carton encore inconnue */}
      {packQtyModal && (
        <PackQtyModal
          data={packQtyModal}
          onClose={() => setPackQtyModal(null)}
          onConfirm={async (qty) => {
            // La quantité que l'opérateur vient de saisir est celle du carton qu'il
            // a en main : elle fait autorité, exactement comme au scan suivant une
            // fois enregistrée.
            compterPieces(packQtyModal.item, qty);
            marquerScan(packQtyModal.item.id);
            await persistBarcode(packQtyModal.item.wp_product_id, packQtyModal.barcode, 'pack', qty);
            flash(`${packQtyModal.item.name} — carton de ${qty} enregistré`);
            setPackQtyModal(null);
          }}
        />
      )}

      {/* Pop-up : code-barre inconnu → choix de la ligne */}
      {unknownModal && (
        <UnknownModal
          barcode={unknownModal.barcode}
          items={items.filter(i => (counts[i.id] || 0) < i.qty_remaining)}
          onClose={() => setUnknownModal(null)}
          onAttach={async (item, type, qty) => {
            // La quantité saisie est le nombre de pièces que vaut ce code, et
            // c'est exactement ce qui est compté — comme au picking et au packing.
            const compte = compterPieces(item, type === 'pack' ? qty : 1);
            if (compte) marquerScan(item.id);
            await persistBarcode(item.wp_product_id, unknownModal.barcode, type, qty);
            if (compte) flash(`${item.name} — code rattaché et compté`);
            setUnknownModal(null);
          }}
        />
      )}

      {/* Pop-up : article scanné, connu chez nous, absent du bon */}
      {addScanModal && (
        <AddScannedModal
          data={addScanModal}
          busy={sending}
          onClose={() => setAddScanModal(null)}
          onAdd={async (qte) => {
            const ok = await ajouterArticle(addScanModal.product, qte, true);
            if (ok) setAddScanModal(null);
          }}
        />
      )}

      {/* Pop-up : ajouter un article absent du bon */}
      {addModal && (
        <AddLineModal
          token={token}
          supplierId={order.supplier_id}
          busy={sending}
          onClose={() => setAddModal(false)}
          onAdd={async (produit, qte) => {
            const ok = await ajouterArticle(produit, qte);
            if (ok) setAddModal(false);
          }}
        />
      )}

      {/* Pop-up : emplacement */}
      {locModal && (
        <LocationModal
          token={token}
          item={locModal.item}
          current={locModal.current}
          onClose={() => setLocModal(null)}
          onSaved={(code) => {
            setLocations((l) => ({ ...l, [locModal.item.id]: code }));
            flash(`Emplacement ${code} enregistré`);
            setLocModal(null);
          }}
        />
      )}
    </>
  );

  // ─── PDA : lignes en cartes (écran étroit, gros boutons) ─────────────────
  // Même logique, mêmes pop-ups. Pas de validation ici : elle se fait au PC.
  if (pda) {
    const gros = { padding: '12px 14px', fontSize: 16, fontWeight: 700, borderRadius: 10, flex: 1 };
    return (
      <div style={{ padding: 10 }}>
        <div style={{ background: C.white, border: `1px solid ${C.greyB}`, borderRadius: 12, padding: 12, marginBottom: 10 }}>
          <Btn variant="ghost" small onClick={async () => {
            if (mesPieces > 0 && !window.confirm(`Vos ${mesPieces} pièce(s) comptée(s) ne sont PAS encore en stock.\n\n`
              + 'Quitter quand même ? Le comptage est gardé, « Envoyer mes lignes au stock » les fera entrer plus tard.')) return;
            await viderComptagesEnAttente(); onBack();
          }}>‹ Commandes</Btn>
          <div style={{ fontSize: 18, fontWeight: 800, color: C.primary, marginTop: 8 }}>{order.order_number}</div>
          <div style={{ fontSize: 13, color: C.greyT }}>
            {order.supplier_name} · {totalCounted} / {totalExpected} pièces comptées
          </div>
          {sessionError && (
            <div style={{ marginTop: 10, color: C.red, fontWeight: 600, fontSize: 14, whiteSpace: 'pre-line' }}>{sessionError}</div>
          )}
          <input value={scanField} inputMode="none" placeholder="Scanner ou saisir un code-barres"
            onChange={(e) => setScanField(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (scanField.trim()) handleScan(scanField);
              setScanField('');
            }}
            style={{ width: '100%', boxSizing: 'border-box', marginTop: 12, padding: 12,
              border: `2px solid ${C.primary}`, borderRadius: 10, fontSize: 16 }} />
          {message && <div style={{ marginTop: 8, color: C.green, fontWeight: 700, fontSize: 15 }}>{message}</div>}
          {error && <div style={{ marginTop: 8, color: C.red, fontWeight: 700, fontSize: 15 }}>{error}</div>}
          {mesPieces > 0 && (
            <div style={{ marginTop: 10, padding: '10px 12px', borderRadius: 10, background: '#FFEDD5',
              border: `2px solid ${C.orange}`, color: '#7C2D12', fontSize: 15, fontWeight: 700 }}>
              {mesPieces} pièce{mesPieces > 1 ? 's' : ''} comptée{mesPieces > 1 ? 's' : ''}, PAS encore en stock.
              <div style={{ fontWeight: 500, fontSize: 13.5, marginTop: 2 }}>
                Appuyez sur « Envoyer mes lignes au stock » pour les faire entrer.
              </div>
            </div>
          )}
          <button onClick={envoyerMesLignes}
            disabled={sending || !session || (mesLignes.length === 0 && mesEnvoisEnAttente.length === 0)}
            style={{ ...gros, width: '100%', marginTop: 10, border: 'none', color: '#fff', background: C.green,
              opacity: sending || (mesLignes.length === 0 && mesEnvoisEnAttente.length === 0) ? 0.5 : 1 }}>
            {sending ? 'Envoi…' : `Envoyer mes lignes au stock (${mesLignes.length})`}
          </button>
          <button onClick={abandonnerMesComptages} disabled={sending || mesLignes.length === 0}
            style={{ ...gros, width: '100%', marginTop: 8, background: '#fff', color: C.red,
              border: `1px solid ${C.red}`, opacity: sending || mesLignes.length === 0 ? 0.5 : 1 }}>
            Abandonner mes comptages
          </button>
          <div style={{ fontSize: 12, color: C.greyT, marginTop: 6 }}>
            La validation de la réception (manquants) se fait au PC, quand tout le monde a fini.
          </div>
        </div>

        {pendingBanner}

        {itemsAffiches.map((it, idx) => {
          const counted = counts[it.id] || 0;
          const cible = targetOf(it);
          const ecart = counted - cible;
          const parts = repartition(it);
          const loc = emplacementDe(it);
          return (
            <div key={it.id} id={`rx-ligne-${it.id}`} style={{
              ...rowColors(it, idx), border: `1px solid ${C.greyB}`, borderRadius: 10, padding: 10, marginBottom: 8,
              boxShadow: scanned?.id === it.id ? `inset 0 0 0 4px ${C.accent}` : 'none', transition: 'box-shadow 0.3s ease',
            }}>
              <div style={{ display: 'flex', gap: 10 }}>
                <Thumb src={it.image_url} alt={it.name} size={64} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 15, lineHeight: 1.3, overflowWrap: 'anywhere' }}>{it.name}</div>
                  <div style={{ fontSize: 13, color: C.greyT }}>
                    {it.supplier_sku || it.sku}{it.added_at_reception ? ' · ajouté à la réception' : ''}
                  </div>
                  {it.product_id && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                      {!loc ? (
                        <Btn small variant="ghost" onClick={() => setLocModal({ item: it, current: null })}>Ajouter emplacement</Btn>
                      ) : Number(it.stock) <= 0 ? (
                        <>
                          <span style={{ fontSize: 12, color: C.greyT }}>Emplacement théorique</span>
                          <Location value={loc} />
                          <Btn small variant="ghost" onClick={() => setLocModal({ item: it, current: loc })}>Modifier</Btn>
                        </>
                      ) : (
                        <Location value={loc} />
                      )}
                    </div>
                  )}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                <div style={{ fontSize: 14 }}>
                  Attendu <strong>{cible}</strong>
                  <Conditionnement
                    packs={it.pack_size > 1 ? it.qty_remaining / it.pack_size : it.qty_remaining}
                    packSize={it.pack_size}
                    pieces={it.qty_remaining}
                  />
                </div>
                <span style={{ flex: 1 }} />
                {/* Couleur du texte TOUJOURS posée : index.css met celle de tous les
                    boutons en blanc (blanc sur blanc au PDA, 04/12/2026). */}
                <button onClick={() => addCount(it.id, -1)} disabled={(mine[it.id] || 0) <= (myFloor[it.id] || 0)}
                  style={{ padding: '8px 14px', fontSize: 20, borderRadius: 8, border: `1px solid ${C.greyB}`, background: '#fff', color: C.dark }}>−</button>
                <button onClick={() => {
                  const v = window.prompt(`${it.name}\n\nQuantité totale comptée sur cette ligne :`, String(counted));
                  if (v !== null) setCount(it.id, v);
                }} style={{ minWidth: 56, padding: '8px 6px', fontSize: 20, fontWeight: 800, borderRadius: 8,
                  border: `1px solid ${C.greyB}`, background: '#fff', color: C.dark }}>{counted}</button>
                <button onClick={() => { addCount(it.id, 1); marquerScan(it.id); }}
                  style={{ padding: '8px 14px', fontSize: 20, borderRadius: 8, border: `1px solid ${C.greyB}`, background: '#fff', color: C.dark }}>+</button>
                {counted > 0 && (
                  <span style={{ minWidth: 36, textAlign: 'right', fontWeight: 800,
                    color: ecart === 0 ? C.green : ecart > 0 ? C.red : C.orange }}>
                    {ecart === 0 ? '✓' : ecart > 0 ? `+${ecart}` : ecart}
                  </span>
                )}
              </div>
              {parts && (
                <div style={{ fontSize: 13, color: C.dark, marginTop: 6 }}>
                  {parts.map((p) => `${p.user_name} ${p.units_counted}`).join(' · ')}
                </div>
              )}
              {(myFloor[it.id] || 0) > 0 && (
                <div style={{ fontSize: 12.5, color: C.green, fontWeight: 600, marginTop: 4 }}>
                  {myFloor[it.id]} de vos pièces déjà entrées au stock
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <Btn variant="ghost" style={{ flex: 1 }} onClick={() => setCount(it.id, 0)}
                  disabled={(mine[it.id] || 0) <= (myFloor[it.id] || 0)}
                  title="Remet VOTRE comptage à zéro (celui des autres ne bouge pas)">Rien</Btn>
                <Btn variant="ghost" style={{ flex: 1 }} onClick={() => setCount(it.id, cible)}
                  disabled={counted === cible}>Tout ({cible})</Btn>
              </div>
            </div>
          );
        })}
        {popups}
      </div>
    );
  }

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1400, margin: '0 auto' }}>
      <Btn variant="ghost" small onClick={onBack} style={{ marginBottom: 16 }}>← Retour</Btn>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start',
        flexWrap: 'wrap', gap: 14, marginBottom: 16 }}>
        <div>
          <h1 style={{ fontSize: 23, fontWeight: 800, color: C.primary, margin: 0 }}>
            Comptage — {order.order_number}
          </h1>
          <p style={{ color: C.greyT, margin: '4px 0 0', fontSize: 13.5 }}>
            {order.supplier_name} · {totalCounted} / {totalExpected} unités comptées
            {dejaEntre > 0 ? ` · ${dejaEntre} déjà entrées au stock` : ''}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5,
            color: C.greyT, cursor: 'pointer', userSelect: 'none' }}>
            <input type="checkbox" checked={askType} onChange={toggleAsk} />
            Demander le type au scan
          </label>
          <Btn variant="ghost" onClick={() => setAddModal(true)} disabled={sending || !session}
            title="Un article livré ne figure pas sur le bon ? Ajoutez-le ici, la ligne est ajoutée à la commande.">
            + Ajouter un article
          </Btn>
          <Btn variant="accent" onClick={ouvrirValidation} disabled={totalCounted === 0}>
            Valider
          </Btn>
        </div>
      </div>

      {sessionError && (
        <div style={{ background: C.redL, border: `1px solid ${C.red}`, borderRadius: 12,
          padding: '14px 18px', marginBottom: 16, fontSize: 13.5, color: '#7F1D1D', whiteSpace: 'pre-line' }}>
          {sessionError}
        </div>
      )}

      {pendingBanner}

      {/* Zone de scan */}
      <div style={{ background: C.primary, color: '#fff', borderRadius: 12, padding: '16px 20px',
        marginBottom: 16, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>
          {scanBuffer ? `Scan : ${scanBuffer}` : 'Scannez un article — ou saisissez les quantités à la main'}
        </div>
        {message && <Badge color={C.green} bg="#fff">{message}</Badge>}
        {error && <Badge color={C.red} bg="#fff">{error}</Badge>}
      </div>

      <div style={{ background: C.white, borderRadius: 12, border: `1px solid ${C.greyB}`, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <Th width={116} large />
                <Th large>Produit</Th>
                <Th large>Emplacement</Th>
                <Th align="right" large>Attendu</Th>
                <Th align="center" width={288} large>Compté</Th>
                <Th align="right" large>Écart</Th>
              </tr>
            </thead>
            <tbody>
              {itemsAffiches.map((it, idx) => {
                const counted = counts[it.id] || 0;
                const ecart = counted - targetOf(it);
                const parts = repartition(it);
                return (
                  <tr
                    key={it.id}
                    id={`rx-ligne-${it.id}`}
                    style={{
                      ...rowColors(it, idx),
                      boxShadow: scanned?.id === it.id ? `inset 0 0 0 4px ${C.accent}` : 'none',
                      transition: 'box-shadow 0.3s ease',
                    }}
                  >
                    <Td large><Thumb src={it.image_url} alt={it.name} /></Td>
                    <Td large>
                      {it.name}
                      <div style={{ fontSize: 14, color: C.greyT, marginTop: 3 }}>
                        {it.supplier_sku || it.sku}
                      </div>
                    </Td>
                    <Td large><Location value={emplacementDe(it)} large /></Td>
                    <Td align="right" bold large>
                      {targetOf(it)}
                      <Conditionnement
                        packs={it.pack_size > 1 ? it.qty_remaining / it.pack_size : it.qty_remaining}
                        packSize={it.pack_size}
                        pieces={it.qty_remaining}
                        large
                      />
                    </Td>
                    <Td align="center" large>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'center' }}>
                        <Btn small large variant="ghost" title="Remet VOTRE comptage à zéro (celui des autres ne bouge pas)"
                          onClick={() => setCount(it.id, 0)}>Rien</Btn>
                        <input type="number" min="0" value={counted}
                          onChange={e => setCount(it.id, e.target.value)}
                          style={{ width: 92, padding: '8px 10px', textAlign: 'center', fontSize: 18,
                            fontWeight: 700, borderRadius: 7, border: `1px solid ${C.greyB}` }} />
                        <Btn small large variant="ghost" title="Tout réceptionner"
                          onClick={() => setCount(it.id, targetOf(it))}>Tout</Btn>
                      </div>
                      {parts && (
                        <div style={{ fontSize: 13, color: C.greyT, marginTop: 6 }}>
                          {parts.map((p, i) => (
                            <span key={p.user_id}>
                              {i > 0 ? ' · ' : ''}
                              {p.moi ? `${p.user_name} ${p.units_counted}` : (
                                <button onClick={() => corrigerPart(it, p)} title="Corriger son comptage"
                                  style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer',
                                    color: C.primary, textDecoration: 'underline', fontSize: 13 }}>
                                  {p.user_name} {p.units_counted}
                                </button>
                              )}
                            </span>
                          ))}
                        </div>
                      )}
                    </Td>
                    <Td align="right" bold large
                      color={ecart === 0 ? C.green : ecart > 0 ? C.red : C.orange}>
                      {ecart === 0 ? '—' : ecart > 0 ? `+${ecart}` : ecart}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {popups}

      {/* Pop-up : écarts */}
      {diffModal && (
        <Modal title={missing.length || surplus.length ? 'Des différences ont été trouvées' : 'Valider la réception'} onClose={() => setDiffModal(false)} width={680}>
          {missing.length === 0 && surplus.length === 0 ? (
            <p style={{ fontSize: 14, color: C.dark, margin: '0 0 18px' }}>
              Aucun écart — la réception correspond exactement à la commande.
            </p>
          ) : (
            <>
              {missing.length > 0 && (
                <div style={{ marginBottom: 20 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between',
                    gap: 12, margin: '0 0 10px' }}>
                    <h4 style={{ fontSize: 13, fontWeight: 800, color: C.orange, margin: 0,
                      textTransform: 'uppercase', letterSpacing: 0.3 }}>
                      Manquants ({missing.length})
                    </h4>
                    {/* Une livraison partielle laisse des dizaines de lignes non livrées :
                        les basculer d'un coup en reliquat évite autant de menus déroulants. */}
                    <Btn small variant="ghost"
                      onClick={() => setMotifs(m => {
                        const next = { ...m };
                        missing.forEach(i => { if (!next[i.id]) next[i.id] = 'reliquat'; });
                        return next;
                      })}>
                      Tout en reliquat
                    </Btn>
                  </div>
                  {missing.map(it => (
                    <div key={it.id} style={{ display: 'flex', alignItems: 'center', gap: 12,
                      padding: '9px 0', borderBottom: `1px solid ${C.greyB}` }}>
                      <div style={{ flex: 1, fontSize: 13.5 }}>
                        {it.name}
                        <span style={{ color: C.greyT }}>
                          {' '}— {counts[it.id] || 0} / {targetOf(it)} pièce(s)
                          {it.pack_size > 1 ? ` (boîtes de ${it.pack_size})` : ''}
                          {' '}— manque {targetOf(it) - (counts[it.id] || 0)}
                        </span>
                      </div>
                      <select value={motifs[it.id] || ''}
                        onChange={e => setMotifs(m => ({ ...m, [it.id]: e.target.value }))}
                        style={{ padding: '6px 10px', borderRadius: 7, fontSize: 13,
                          border: `1px solid ${motifs[it.id] ? C.greyB : C.red}`, background: '#fff' }}>
                        <option value="">Motif…</option>
                        <option value="reliquat">Reliquat</option>
                        <option value="solde">Soldé</option>
                        <option value="manquant">Manquant</option>
                        <option value="erreur_saisie">Erreur de saisie de commande</option>
                      </select>
                    </div>
                  ))}
                </div>
              )}
              {surplus.length > 0 && (
                <div style={{ marginBottom: 20 }}>
                  <h4 style={{ fontSize: 13, fontWeight: 800, color: C.red, margin: '0 0 10px',
                    textTransform: 'uppercase', letterSpacing: 0.3 }}>Surplus</h4>
                  {surplus.map(it => (
                    <div key={it.id} style={{ padding: '9px 0', borderBottom: `1px solid ${C.greyB}`, fontSize: 13.5 }}>
                      {it.name}
                      <span style={{ color: C.greyT }}>
                        {' '}— {counts[it.id]} pièce(s) reçues pour {targetOf(it)} attendues
                        {it.pack_size > 1 ? ` (boîtes de ${it.pack_size})` : ''}
                        {' '}(+{counts[it.id] - targetOf(it)})
                      </span>
                    </div>
                  ))}
                  <div style={{ marginTop: 10, padding: '11px 14px', borderRadius: 9,
                    background: '#FFFBEB', border: `1px solid ${C.orange}`, fontSize: 12.5,
                    color: '#7C2D12', lineHeight: 1.5 }}>
                    <strong>Le surplus n'est pas en stock.</strong> Il sera compté et envoyé, mais
                    rien ne dit qu'il nous est dû sur ce bon de commande — <strong>à vérifier avec
                    un responsable</strong> avant de le considérer acquis.
                  </div>
                </div>
              )}
            </>
          )}

          <div style={{ background: C.redL, border: `1px solid ${C.red}`, borderRadius: 9,
            padding: '11px 14px', fontSize: 12.5, color: '#7F1D1D', marginBottom: 18 }}>
            <strong>{aEntrer} pièce{aEntrer > 1 ? 's' : ''}</strong> vont entrer en stock
            sur le site{dejaEntre > 0 ? ` (${dejaEntre} y sont déjà entrées pendant le comptage)` : ''}.
            Une réception <strong>ne s'annule pas</strong> : aucune route ne le permet,
            il faudrait corriger le stock à la main.
          </div>

          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <Btn variant="ghost" onClick={() => setDiffModal(false)}>Recompter</Btn>
            <Btn
              variant="accent"
              onClick={envoyer}
              disabled={!allMotifsSet || sending || !session}
              title={!allMotifsSet ? 'Renseignez un motif pour chaque manquant' : undefined}
            >
              {sending ? 'Envoi…' : aEntrer > 0 ? `Entrer ${aEntrer} pièce${aEntrer > 1 ? 's' : ''} en stock` : 'Valider la réception'}
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ─── POP-UP : article scanné hors du bon ─────────────────── */
/**
 * Le code scanné est connu chez nous mais son produit n'est pas sur la
 * commande : on propose de l'ajouter et de le compter (décision Pierre,
 * 03/12/2026). Le prix vient de la réf. fournisseur, le contrôle de facture
 * corrigera.
 */
function AddScannedModal({ data, busy, onClose, onAdd }) {
  const [qty, setQty] = useState(data.qty || 1);
  const p = data.product;
  const n = parseInt(qty, 10) || 0;
  return (
    <Modal title="Article absent de la commande" onClose={onClose} width={520}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 14 }}>
        <Thumb src={p.image_url} alt={p.name} size={72} />
        <div>
          <div style={{ fontWeight: 700, fontSize: 15 }}>{p.name}</div>
          <div style={{ fontSize: 13, color: C.greyT }}>{p.sku}</div>
          {p.post_status !== 'publish' && (
            <div style={{ fontSize: 12.5, color: C.orange, fontWeight: 600 }}>Produit non publié sur le site</div>
          )}
        </div>
      </div>
      <p style={{ fontSize: 14, margin: '0 0 12px' }}>
        Ce produit n'est pas sur la commande. L'ajouter à la commande et le compter ?
      </p>
      <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, marginBottom: 18 }}>
        Pièces reçues
        <input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)}
          style={{ width: 90, padding: '8px 10px', fontSize: 17, fontWeight: 700, textAlign: 'center',
            borderRadius: 7, border: `1px solid ${C.greyB}` }} />
      </label>
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <Btn variant="ghost" onClick={onClose}>Annuler</Btn>
        <Btn variant="accent" onClick={() => onAdd(n)} disabled={busy || n <= 0}>
          {busy ? 'Ajout…' : 'Ajouter et compter'}
        </Btn>
      </div>
    </Modal>
  );
}

/* ─── POP-UP : emplacement ────────────────────────────────── */
/**
 * Ajouter ou changer l'emplacement d'un produit depuis la réception (PDA).
 * Même règle que PDA › Produit : un emplacement connu seulement, scanné sur
 * l'étiquette du rayon ou tapé.
 */
function LocationModal({ token, item, current, onClose, onSaved }) {
  const [code, setCode] = useState(current || '');
  const [list, setList] = useState([]);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    axios.get(`${API_URL}/reception/locations`, authHeaders(token))
      .then((r) => setList(r.data.locations || []))
      .catch(() => {});
  }, [token]);
  const save = async () => {
    if (!code.trim() || busy) return;
    setBusy(true); setErr(null);
    try {
      const { data } = await axios.put(
        `${API_URL}/reception/products/${item.product_id}/location`, { location: code }, authHeaders(token),
      );
      onSaved(data.shelf_location || code);
    } catch (e) {
      setErr(e.response?.data?.error || e.message);
    } finally { setBusy(false); }
  };
  return (
    <Modal title={current ? 'Modifier l\'emplacement' : 'Ajouter un emplacement'} onClose={onClose} width={480}>
      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 4 }}>{item.name}</div>
      {current && <div style={{ fontSize: 13, color: C.greyT, marginBottom: 10 }}>Emplacement actuel : {current}</div>}
      <input autoFocus list="rx-emplacements" value={code} placeholder="Scanner l'étiquette ou taper l'emplacement"
        onChange={(e) => setCode(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }}
        style={{ width: '100%', boxSizing: 'border-box', padding: 12, fontSize: 16,
          border: `2px solid ${C.primary}`, borderRadius: 10 }} />
      <datalist id="rx-emplacements">
        {list.map((l) => <option key={l} value={l} />)}
      </datalist>
      {err && <div style={{ color: C.red, fontWeight: 600, fontSize: 13.5, marginTop: 10 }}>{err}</div>}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
        <Btn variant="ghost" onClick={onClose}>Annuler</Btn>
        <Btn variant="accent" onClick={save} disabled={busy || !code.trim()}>{busy ? 'Enregistrement…' : 'Enregistrer'}</Btn>
      </div>
    </Modal>
  );
}

/* ─── POP-UP : ajouter un article absent du bon ───────────── */
/**
 * Le fournisseur a livré quelque chose qui n'est pas sur le bon.
 *
 * La ligne est créée dans BMS ET chez nous, rattachée à la commande — la
 * marchandise garde donc son prix d'achat et son lien au fournisseur, là où un
 * simple ajustement de stock l'en détacherait.
 */
function AddLineModal({ token, supplierId, busy, onClose, onAdd }) {
  const [terme, setTerme] = useState('');
  const [resultats, setResultats] = useState([]);
  const [cherche, setCherche] = useState(false);
  const [choisi, setChoisi] = useState(null);
  const [qte, setQte] = useState(1);

  useEffect(() => {
    if (terme.trim().length < 2) { setResultats([]); return undefined; }
    const t = setTimeout(async () => {
      setCherche(true);
      try {
        const { data } = await axios.get(`${API_URL}/purchases/products/search`, {
          ...authHeaders(token),
          params: { q: terme.trim(), supplier_id: supplierId, all_suppliers: 1, limit: 12 },
        });
        setResultats(data.data || []);
      } catch { setResultats([]); } finally { setCherche(false); }
    }, 350);
    return () => clearTimeout(t);
  }, [terme, supplierId, token]);

  return (
    <Modal title="Ajouter un article à la commande" onClose={onClose} width={620}>
      <p style={{ fontSize: 12.5, color: C.greyT, margin: '0 0 14px' }}>
        La ligne sera ajoutée à cette commande. Les quantités sont
        en <strong>pièces</strong>.
      </p>

      {!choisi ? (
        <>
          <input
            value={terme}
            onChange={(e) => setTerme(e.target.value)}
            placeholder="Nom, SKU, marque…"
            autoFocus
            style={{ width: '100%', padding: '11px 13px', fontSize: 15, borderRadius: 9,
              border: `1px solid ${C.greyB}`, marginBottom: 12 }}
          />
          <div style={{ maxHeight: 280, overflowY: 'auto', border: `1px solid ${C.greyB}`, borderRadius: 9 }}>
            {cherche && <div style={{ padding: 16, color: C.greyT, fontSize: 13.5 }}>Recherche…</div>}
            {!cherche && terme.trim().length >= 2 && resultats.length === 0 && (
              <div style={{ padding: 16, color: C.greyT, fontSize: 13.5 }}>Aucun produit trouvé.</div>
            )}
            {resultats.map((p) => (
              <button key={p.id} type="button" onClick={() => setChoisi(p)}
                style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', textAlign: 'left',
                  padding: '9px 14px', border: 'none', borderBottom: `1px solid ${C.greyB}`,
                  background: 'transparent', color: C.dark, cursor: 'pointer', fontSize: 13.5 }}>
                <ProductThumb src={p.image_url} size={40} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <strong>{p.post_title}</strong>
                  <div style={{ fontSize: 12, color: C.greyT }}>{p.sku} · stock {p.stock}</div>
                </div>
              </button>
            ))}
          </div>
        </>
      ) : (
        <div>
          <div style={{ background: C.grey, borderRadius: 9, padding: '12px 14px', marginBottom: 14,
            display: 'flex', alignItems: 'center', gap: 12 }}>
            <ProductThumb src={choisi.image_url} size={48} />
            <div>
              <strong style={{ fontSize: 14 }}>{choisi.post_title}</strong>
              <div style={{ fontSize: 12.5, color: C.greyT }}>{choisi.sku}</div>
            </div>
          </div>
          <label style={{ display: 'block', fontSize: 12.5, color: C.greyT, marginBottom: 6 }}>
            Quantité reçue, en pièces
          </label>
          <input type="number" min="1" value={qte} autoFocus
            onChange={(e) => setQte(Math.max(1, parseInt(e.target.value, 10) || 1))}
            style={{ width: 140, padding: '11px 13px', fontSize: 17, fontWeight: 700,
              textAlign: 'center', borderRadius: 9, border: `1px solid ${C.greyB}` }} />
        </div>
      )}

      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
        {choisi && <Btn variant="ghost" onClick={() => setChoisi(null)} disabled={busy}>Changer</Btn>}
        <Btn variant="ghost" onClick={onClose} disabled={busy}>Annuler</Btn>
        <Btn variant="accent" onClick={() => onAdd(choisi, qte)} disabled={!choisi || busy}>
          {busy ? 'Ajout…' : 'Ajouter à la commande'}
        </Btn>
      </div>
    </Modal>
  );
}

/* ─── POP-UP : unité ou pack ? ──────────────────────────── */
function TypeModal({ data, onClose, onChoose }) {
  const auCarton = data.packQty > 1;
  const [qty, setQty] = useState(auCarton ? data.packQty : '');
  const qtyPack = parseInt(qty, 10);
  return (
    <Modal title="Ce code-barre est celui de l'unité ou du carton ?" onClose={onClose}>
      <p style={{ fontSize: 14, color: C.dark, margin: '0 0 6px' }}>{data.item.name}</p>
      <p style={{ fontSize: 12.5, color: C.greyT, margin: '0 0 18px' }}>
        Code <strong>{data.barcode}</strong> · {auCarton
          ? `ce produit est acheté par carton de ${data.packQty}.`
          : 'ce produit a plusieurs codes-barres : l\'un d\'eux peut être celui du carton.'}
        {' '}Votre réponse est enregistrée : la question ne sera plus posée pour ce code.
      </p>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <Btn variant="ghost" onClick={() => onChoose('unit', 1)}>Unité (+1)</Btn>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Btn variant="accent" disabled={!(qtyPack >= 2)} onClick={() => onChoose('pack', qtyPack)}>
            Carton de
          </Btn>
          <input type="number" min="2" value={qty} placeholder="qté" onChange={e => setQty(e.target.value)}
            style={{ width: 82, padding: '8px 10px', textAlign: 'center', fontSize: 14, fontWeight: 700,
              borderRadius: 7, border: `1px solid ${C.greyB}` }} />
        </div>
      </div>
    </Modal>
  );
}

/* ─── POP-UP : quantité d'un carton ─────────────────────── */
function PackQtyModal({ data, onClose, onConfirm }) {
  const [qty, setQty] = useState(data.suggestion || '');
  const valide = parseInt(qty) > 0;
  return (
    <Modal title="Vous scannez un carton — quelle quantité contient-il ?" onClose={onClose}>
      <p style={{ fontSize: 14, color: C.dark, margin: '0 0 6px' }}>{data.item.name}</p>
      <p style={{ fontSize: 12.5, color: C.greyT, margin: '0 0 18px' }}>
        Code <strong>{data.barcode}</strong> — reconnu comme un code de carton, mais sa
        contenance n'est pas encore connue. Elle est enregistrée définitivement :
        la question ne sera plus posée pour ce code.
      </p>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <input type="number" min="1" autoFocus value={qty} onChange={e => setQty(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && valide) onConfirm(parseInt(qty)); }}
          placeholder="ex. 10"
          style={{ width: 110, padding: '9px 11px', textAlign: 'center', fontSize: 15, fontWeight: 700,
            borderRadius: 8, border: `1px solid ${C.greyB}` }} />
        <span style={{ fontSize: 13.5, color: C.greyT }}>unités par carton</span>
        <Btn variant="accent" disabled={!valide} onClick={() => onConfirm(parseInt(qty))}
          style={{ marginLeft: 'auto' }}>Enregistrer</Btn>
      </div>
    </Modal>
  );
}

/* ─── POP-UP : code-barre inconnu ───────────────────────── */
function UnknownModal({ barcode, items, onClose, onAttach }) {
  const [selected, setSelected] = useState(null);
  const [type, setType] = useState('unit');
  const [qty, setQty] = useState(1);
  const item = items.find(i => i.id === selected);

  useEffect(() => { if (item && item.pack_qty > 1) setQty(item.pack_qty); }, [item]);

  return (
    <Modal title="Code-barre inconnu" onClose={onClose} width={640}>
      <p style={{ fontSize: 12.5, color: C.greyT, margin: '0 0 12px' }}>
        Le code <strong style={{ color: C.dark }}>{barcode}</strong> n'est associé à aucun article
        de cette commande. Choisissez l'article concerné — le code sera enregistré pour les
        prochaines réceptions.
      </p>

      {/* L'autre cas, et le plus fréquent après une livraison en plus : l'article
          n'est pas SUR le bon. L'API BMS ne sachant pas y ajouter une ligne, le
          seul chemin propre passe par BMS puis par le rechargement. */}
      <div style={{ background: C.accentL, border: `1px solid ${C.accent}`, borderRadius: 9,
        padding: '11px 14px', fontSize: 12.5, color: '#7C4A00', margin: '0 0 16px' }}>
        <strong>L'article n'est pas sur le bon de commande ?</strong> Fermez cette fenêtre et
        utilisez <strong>« Ajouter un article »</strong> : la ligne est ajoutée à la commande
        avec son prix d'achat.
      </div>

      <div style={{ maxHeight: 260, overflowY: 'auto', border: `1px solid ${C.greyB}`,
        borderRadius: 9, marginBottom: 16 }}>
        {items.length === 0 && (
          <div style={{ padding: 20, textAlign: 'center', color: C.greyT, fontSize: 13.5 }}>
            Tous les articles de cette commande sont déjà comptés.
          </div>
        )}
        {items.map(it => (
          <div key={it.id} onClick={() => setSelected(it.id)} style={{
            padding: '10px 14px', cursor: 'pointer', fontSize: 13.5,
            borderBottom: `1px solid ${C.greyB}`,
            background: selected === it.id ? C.accentL : '#fff',
            display: 'flex', alignItems: 'center', gap: 12,
          }}>
            <Thumb src={it.image_url} alt={it.name} size={90} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: selected === it.id ? 700 : 400 }}>{it.name}</div>
              <div style={{ fontSize: 11.5, color: C.greyT }}>
                {it.supplier_sku || it.sku} · reste {it.qty_remaining}
                {it.pack_size > 1 && ` · boîtes de ${it.pack_size}`}
              </div>
            </div>
          </div>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 18 }}>
        <select value={type} onChange={e => setType(e.target.value)}
          style={{ padding: '8px 11px', borderRadius: 7, border: `1px solid ${C.greyB}`, fontSize: 13.5 }}>
          <option value="unit">Code unité</option>
          <option value="pack">Code pack</option>
        </select>
        {type === 'pack' && (
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13.5, color: C.greyT }}>
            Quantité par pack
            <input type="number" min="1" value={qty} onChange={e => setQty(e.target.value)}
              style={{ width: 82, padding: '7px 9px', textAlign: 'center', fontSize: 14, fontWeight: 700,
                borderRadius: 7, border: `1px solid ${C.greyB}` }} />
          </label>
        )}
      </div>

      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <Btn variant="ghost" onClick={onClose}>Annuler</Btn>
        <Btn variant="accent" disabled={!item}
          onClick={() => onAttach(item, type, Math.max(1, parseInt(qty) || 1))}>
          Rattacher
        </Btn>
      </div>
    </Modal>
  );
}

