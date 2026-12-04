/** Constantes de l'app Réception (site), partagées par le PC et le PDA. */

export const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:3000/api/auth').replace('/auth', '');

/* ─── PALETTE (alignée Rapport / SAV) ───────────────────── */
export const C = {
  primary: '#135E84', accent: '#E28F00', accentL: '#FDF3E2',
  green: '#16A34A', greenL: '#DCFCE7', red: '#DC2626', redL: '#FEE2E2',
  orange: '#EA580C', orangeL: '#FFEDD5',
  grey: '#F9FAFB', greyB: '#E5E7EB', greyT: '#6B7280', greyM: '#8A99A4',
  dark: '#111827', white: '#FFFFFF',
  zebra: '#F4F7F9', // alternance des lignes — assez marqué pour suivre une ligne
};                  // sur toute sa largeur, assez discret pour ne pas concurrencer
                    // les fonds de statut du comptage.

// Fonds de ligne du comptage, VOLONTAIREMENT plus saturés que les teintes pâles
// de la palette ci-dessus : l'opérateur lit l'état d'une ligne d'un coup d'œil,
// à un mètre, parfois debout. Les teintes pâles ne se distinguaient pas assez
// les unes des autres. Le badge « Partielle » garde la sienne (`orangeL`) : il
// est petit et lu de près.
//
// Ce sont les couleurs demandées (#1DDB55, #DBB01D, #DB311D) ramenées à 55 % sur
// fond blanc. Le rouge PLEIN tombe à 3,8 de contraste avec le texte, sous le
// seuil de lisibilité de 4,5 ; à 55 % il remonte à 8,0 tout en restant franc.
// Les badges de statut, eux, gardent leurs teintes pâles : ils sont petits et
// lus de près.
export const COMPTAGE = {
  juste:   '#83EBA2',  // compte exact
  partiel: '#EBD483',  // il en manque
  surplus: '#EB8E83',  // compté plus que prévu
};

export const authHeaders = (token) => ({ headers: { Authorization: `Bearer ${token}` } });

/**
 * Message d'un envoi au stock qui n'a pas abouti. « Request failed with status
 * code 502 » ne disait pas que rien n'était passé (04/12/2026, envoi tombé pendant
 * un redémarrage du serveur). Renvoyer ne double jamais rien : chaque pièce part
 * avec un identifiant stable.
 */
export function messageEchecEnvoi(e) {
  const status = e?.response?.status;
  if (status === 502 || status === 503 || status === 504) {
    return 'Serveur momentanément indisponible : RIEN n\'est entré en stock. Réessayez dans quelques secondes.';
  }
  if (!e?.response) {
    return 'Pas de réponse du serveur. Réessayez : rien n\'entrera deux fois.';
  }
  return e.response.data?.error || e.message;
}
