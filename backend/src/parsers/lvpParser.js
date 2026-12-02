/**
 * Parseur PDF/CSV pour LVP Distribution
 *
 * CONVENTION DE QUANTITE (les 4 formats) : LVP compte en ARTICLES de son catalogue,
 * jamais en unites de stock. Quand un article est un conditionnement (sachet de 10
 * flacons, boite de 100 boosters…), product_suppliers.pack_qty vaut N et le prix
 * affiche est celui de l'ARTICLE ENTIER (13,00 € le sachet de 10 flacons, pas le
 * flacon). Les 4 formats renvoient donc pdfIsPackBased : pdfImportModel convertit
 * (qty × pack_qty unites, prix ÷ pack_qty). Les traiter comme des unites divisait le
 * montant BMS par pack_qty (ou bloquait sur le garde-fou de divisibilite : commande
 * YBEXURCXN du 12/08/2026, MXL-DL-100-BK qty 2 / pack 10).
 * trustPdfPrice : le prix du document fait foi face a un supplier_price BDD parfois
 * incoherent (comportement historique des formats boutique, conserve).
 *
 * Gere 4 formats :
 * - "Facture" : facture OpenSi multi-pages avec colonnes Référence | Désignation | Quantité | PU HT | Montant HT
 * - "Confirmation" : confirmation de commande site web lvp-distribution.fr (ancien format)
 *   Colonnes : Produit | Quantité | Prix unitaire HT | Prix total HT | TVA | Prix total TTC
 *   Chaque item : désignation (1-2 lignes) + "Référence: REF" + QTE PRIX_HT€ TOTAL_HT€ TVA€ TTC€
 * - "Email" : email de confirmation PrestaShop exporté en PDF (nouveau format)
 *   En-tête : "Commande : XXXXXX passée le DD/MM/YYYY"
 *   Colonnes : Référence | Produit | Prix unitaire | Quantité | Prix total
 * - "Export CSV" : export CSV de commande du site lvp-distribution.fr
 *   En-tête : "Référence de la commande;XXXXXX;;;" + "Total produits" HT;X XXX.XX euros;
 *   Colonnes : Référence article;Désignation;Prix unitaire HT;Quantité;Total HT
 *   Cellules entourées de guillemets, date FR ou ISO, colonnes vides en fin de ligne
 */

module.exports = {
  parse: (text) => {
    // Export CSV : "Référence de la commande;TWFEDPZUH;;;"
    // (les cellules peuvent être entourées de guillemets : "Référence de la commande";...)
    if (/"?Référence de la commande"?\s*;/.test(text)) {
      return parseCsvOrder(text);
    }
    // Email PrestaShop : "Commande : 272122 passée le 01/06/2026"
    if (/Commande\s*:\s*\d+\s+pass[ée]e\s+le\s+\d{2}\/\d{2}\/\d{4}/.test(text)) {
      return parseEmailOrder(text);
    }
    if (text.includes('Commande n°') && text.includes('Référence:')) {
      return parseConfirmation(text);
    }
    return parseFacture(text);
  }
};

/**
 * Format "Export CSV" du site lvp-distribution.fr
 * En-tête : "Référence de la commande;TWFEDPZUH;;;" et "Date de la commande;DD/MM/YYYY HH:MM;;;"
 * Tableau : Référence article;Désignation;Prix unitaire HT;Quantité;Total HT
 */
function parseCsvOrder(text) {
  // Retire les guillemets entourant une cellule : "abc" → abc
  const unquote = (s) => (s || '').trim().replace(/^"(.*)"$/s, '$1').trim();

  const orderMatch = text.match(/"?Référence de la commande"?\s*;\s*([^\n;]+)/);
  const orderNumber = orderMatch ? unquote(orderMatch[1]) : null;

  // Date : format FR "DD/MM/YYYY" ou format ISO "YYYY-MM-DD" (avec heure optionnelle)
  let orderDate = null;
  const dateFrMatch = text.match(/"?Date de la commande"?\s*;\s*"?(\d{2})\/(\d{2})\/(\d{4})/);
  const dateIsoMatch = text.match(/"?Date de la commande"?\s*;\s*"?(\d{4})-(\d{2})-(\d{2})/);
  if (dateFrMatch) {
    orderDate = `${dateFrMatch[3]}-${dateFrMatch[2]}-${dateFrMatch[1]}`;
  } else if (dateIsoMatch) {
    orderDate = `${dateIsoMatch[1]}-${dateIsoMatch[2]}-${dateIsoMatch[3]}`;
  }

  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  const headerIdx = lines.findIndex(l =>
    /^"?Référence article"?\s*;\s*"?Désignation"?\s*;\s*"?Prix unitaire HT"?\s*;\s*"?Quantité"?\s*;\s*"?Total HT"?/.test(l)
  );

  const items = [];
  const discountItems = [];

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const cols = lines[i].split(';').map(unquote);
    if (cols.length < 5) continue;

    const [ref, designation, unitPrice, qty, totalHt] = cols;
    if (!ref) continue;

    const qtyNum = parseInt(qty, 10);
    const unitPriceNum = parseFloat(unitPrice.replace(',', '.'));
    if (!qtyNum || isNaN(unitPriceNum)) continue;

    const totalNum = parseAmount(totalHt);

    // Ligne de remise : pas de référence produit, désignation contenant "remise"
    if (/remise/i.test(designation)) {
      discountItems.push({ item_type: 'discount', product_name: 'Remise', unit_price: -Math.abs(totalNum), qty_ordered: 1 });
      continue;
    }

    items.push({
      supplier_sku: ref,
      designation,
      qty_ordered: qtyNum,
      unit_price_net: unitPriceNum,
      // Colonne « Total HT » du CSV, lue indépendamment du prix unitaire : sert au
      // contrôle ligne à ligne de l'écran d'import et, additionnée, au garde-fou de
      // réconciliation à l'envoi BMS. Le CSV arrondit le prix unitaire (ex. 3.30 × 50
      // = 165.00 alors que la ligne vaut 164.98) : c'est ce total qui fait foi.
      total_ht: Number.isFinite(totalNum) && totalNum > 0 ? totalNum : null,
    });
  }

  // Total HT produits de l'entête : «"Total produits" HT;1 303.56 euros;»
  // (milliers séparés par une espace éventuellement insécable, décimale . ou ,)
  const totalMatch = text.match(/"?Total produits"?\s*HT\s*;\s*"?([\d\s\u00A0\u202F.,]+)/);
  const invoiceProductTotalHT = totalMatch && parseAmount(totalMatch[1]) > 0
    ? parseAmount(totalMatch[1])
    : null;

  return { orderNumber, orderDate, items, discountItems, hasPrice: true, pdfIsPackBased: true, trustPdfPrice: true, invoiceProductTotalHT };
}

/** Montant CSV → nombre : «1 303,56» / «1 303.56 euros» → 1303.56 (NaN si illisible) */
function parseAmount(raw) {
  return parseFloat(String(raw || '').replace(/[\s\u00A0\u202F]/g, '').replace(',', '.'));
}

/**
 * Format "Email de confirmation" PrestaShop exporté en PDF
 * En-tête : "Commande : 272122 passée le 01/06/2026 10:05:05"
 * Colonnes : Référence | Produit | Prix unitaire | Quantité | Prix total
 * Les refs peuvent être word-wrappées avec tirets CSS dans la colonne étroite
 */
function parseEmailOrder(text) {
  const orderMatch = text.match(/Commande\s*:\s*(\d+)\s+pass[ée]e\s+le\s+(\d{2})\/(\d{2})\/(\d{4})/);
  const orderNumber = orderMatch ? orderMatch[1] : null;
  const orderDate = orderMatch ? `${orderMatch[4]}-${orderMatch[3]}-${orderMatch[2]}` : null;

  // Isoler la zone tableau (entre headers colonnes et section totaux)
  const tableHeaderIdx = text.search(/Référence\s+Produit/);
  const tableEndIdx = text.search(/\nProduits\s+[\d,]+\s*€|\nR[ée]ductions?\s+[\d,]+\s*€|\nRSPV/);

  const rawTable = text.substring(
    tableHeaderIdx >= 0 ? tableHeaderIdx : 0,
    tableEndIdx > 0 ? tableEndIdx : text.length
  );

  // Supprimer la ligne de headers colonnes
  const cleanTable = rawTable
    .replace(/Référence\s+Produit\s+Prix\s+unitaire\s+Quantité\s+Prix\s+total[^\n]*/g, '')
    .trim();

  const items = [];

  // Chaque ligne item se termine par : prixUnit€  qté  total€
  // Validation mathématique pour éviter les faux positifs
  const rowPattern = /([\d,]+)\s*€\s+(\d+)\s+([\d,]+)\s*€/g;
  const validMatches = [];
  let m;
  while ((m = rowPattern.exec(cleanTable)) !== null) {
    const unitPrice = parseFloat(m[1].replace(',', '.'));
    const qty = parseInt(m[2]);
    const total = parseFloat(m[3].replace(',', '.'));
    // Vérifie l'équation prix×qté = total (tolérance arrondi)
    if (qty > 0 && Math.abs(unitPrice * qty - total) < 0.05) {
      validMatches.push({ index: m.index, end: m.index + m[0].length, unitPrice, qty });
    }
  }

  for (let i = 0; i < validMatches.length; i++) {
    const start = i > 0 ? validMatches[i - 1].end : 0;
    // Texte brut avant le bloc prix/qté/total (ref + description)
    const rowText = cleanTable.substring(start, validMatches[i].index)
      .replace(/\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!rowText) continue;

    const { unitPrice, qty } = validMatches[i];
    const { supplierSku, designation } = extractRefAndDesignation(rowText);
    if (!supplierSku) continue;

    items.push({
      supplier_sku: supplierSku,
      designation: designation.trim(),
      qty_ordered: qty,
      unit_price_net: unitPrice,
    });
  }

  // Remise code promo : "RSPV20 -28,61 €"
  const discountCodeMatch = text.match(/[A-Z][A-Z0-9]{3,}\s+-([\d,]+)\s*€/);
  const globalDiscount = discountCodeMatch ? parseFloat(discountCodeMatch[1].replace(',', '.')) : 0;
  const discountItems = globalDiscount > 0
    ? [{ item_type: 'discount', product_name: 'Remise', unit_price: -globalDiscount, qty_ordered: 1 }]
    : [];

  return { orderNumber, orderDate, items, discountItems, hasPrice: true, pdfIsPackBased: true, trustPdfPrice: true };
}

/**
 * Format "Confirmation de commande" (site web lvp-distribution.fr)
 */
function parseConfirmation(text) {
  // Numero de commande : "Commande n°265057 du 06/04/2026"
  const orderMatch = text.match(/Commande n°(\d+)\s+du\s+(\d{2})\/(\d{2})\/(\d{4})/);
  const orderNumber = orderMatch ? orderMatch[1] : null;
  const orderDate = orderMatch ? `${orderMatch[4]}-${orderMatch[3]}-${orderMatch[2]}` : null;

  // Remise globale : "Remise 75,27 €"
  const discountMatch = text.match(/Remise\s+([\d,]+)\s*€/);
  const globalDiscount = discountMatch ? parseFloat(discountMatch[1].replace(',', '.')) : 0;

  const items = [];

  // Nettoyer footers/headers de pages
  const cleaned = text
    .replace(/\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}[^\n]*/g, '')
    .replace(/https?:\/\/[^\n]*/g, '')
    .replace(/Sous-total[\s\S]*?(?=\n\S)/g, '\n')
    .replace(/Remise[^\n]*/g, '')
    .replace(/Frais de livraison[^\n]*/g, '')
    .replace(/Taxes[^\n]*/g, '')
    .replace(/^Total\b[^\n]*/gm, '');

  // Nouveau format (2026) : colonnes remise% | prix_HT | prix_TTC | qté | total_HT | total_TTC
  // Ex: "20% 10,80 € 12,96 € 2 21,60 € 25,92 €"
  // La ref peut être sur la même ligne ou sur la ligne précédente
  //
  // Ancien format : Référence: REF QTE PRIX_HT€ TOTAL_HT€ TVA€ TTC€
  // On détecte le format selon la présence d'un pattern "remise%"

  const isNewFormat = /\d+%\s+[\d,]+\s*€\s+[\d,]+\s*€\s+\d+\s+[\d,]+\s*€/.test(cleaned);

  // Regex nouveau format : remise% prixHT prixTTC qté totalHT totalTTC
  const newFormatNumRegex = /(\d+)%\s+([\d,]+)\s*€\s+[\d,]+\s*€\s+(\d+)\s+([\d,]+)\s*€/;
  // Regex ancien format : qté prixHT€ (premier match)
  const oldFormatNumRegex = /(\d+)\s+([\d,]+)\s*€/;

  const refRegex = /Référence:\s*([^\n]+)/g;
  let match;
  const refMatches = [];
  while ((match = refRegex.exec(cleaned)) !== null) {
    const fullLine = match[1].trim();
    // Tenter d'extraire les chiffres inline (sur la même ligne que la ref)
    const numInLine = isNewFormat
      ? fullLine.match(/^([\w\s.-]+?)\s+\d+%\s+([\d,]+)\s*€\s+[\d,]+\s*€\s+(\d+)\s+([\d,]+)\s*€/)
      : fullLine.match(/^([\w\s.-]+?)\s+(\d+)\s+([\d,]+)\s*€/);

    if (numInLine) {
      const sku = numInLine[1].trim();
      const qty = isNewFormat ? parseInt(numInLine[3]) : parseInt(numInLine[2]);
      const unitPrice = isNewFormat ? parseFloat(numInLine[2].replace(',', '.')) : parseFloat(numInLine[3].replace(',', '.'));
      refMatches.push({ sku, qty, unitPrice, index: match.index, endIndex: match.index + match[0].length, inlineData: true });
    } else {
      // Ref seule sur la ligne, chiffres sur la ligne suivante
      refMatches.push({ sku: fullLine, qty: null, unitPrice: null, index: match.index, endIndex: match.index + match[0].length, inlineData: false });
    }
  }

  for (let i = 0; i < refMatches.length; i++) {
    const ref = refMatches[i];
    const nextRefStart = i + 1 < refMatches.length ? refMatches[i + 1].index : cleaned.length;

    // Désignation : lignes entre la fin de la ref précédente et la ref courante
    const prevEnd = i > 0 ? refMatches[i - 1].endIndex : 0;
    const beforeRef = cleaned.substring(prevEnd, ref.index);
    const headerWords = ['Produit', 'Quantité', 'Prix', 'unitaire', 'total', 'HT', 'TVA', 'TTC'];
    const beforeLines = beforeRef.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    const desigLines = beforeLines.filter(l => !headerWords.some(w => l === w));
    const designation = desigLines.slice(-2).join(' ').trim();

    let qty = ref.qty;
    let unitPrice = ref.unitPrice;

    if (!ref.inlineData) {
      if (isNewFormat) {
        // Nouveau format : les données sont APRÈS la ref (sur la ligne suivante ou après)
        const afterRef = cleaned.substring(ref.endIndex, nextRefStart);
        const numMatch = afterRef.match(newFormatNumRegex);
        if (!numMatch) continue;
        // groups: 1=remise%, 2=prixHT, 3=qté, 4=totalHT
        qty = parseInt(numMatch[3]);
        unitPrice = parseFloat(numMatch[2].replace(',', '.'));
      } else {
        // Ancien format : les données sont APRÈS la ref
        const afterRef = cleaned.substring(ref.endIndex, nextRefStart);
        const numMatch = afterRef.match(oldFormatNumRegex);
        if (!numMatch) continue;
        qty = parseInt(numMatch[1]);
        unitPrice = parseFloat(numMatch[2].replace(',', '.'));
      }
    }

    if (!qty) continue;

    items.push({
      supplier_sku: ref.sku,
      designation,
      qty_ordered: qty,
      unit_price_net: unitPrice,
    });
  }

  const discountItems = globalDiscount > 0
    ? [{ item_type: 'discount', product_name: 'Remise', unit_price: -globalDiscount, qty_ordered: 1 }]
    : [];

  return { orderNumber, orderDate, items, discountItems, hasPrice: true, pdfIsPackBased: true, trustPdfPrice: true };
}

/**
 * Format "Facture" OpenSi
 */
function parseFacture(text) {
    // Extraire le numero de commande : "Réf. Commande : 263387"
    const orderMatch = text.match(/Réf\.\s*Commande\s*:\s*(\S+)/);
    const orderNumber = orderMatch ? orderMatch[1] : null;

    // Extraire la date : "Date : 24/03/2026"
    const dateMatch = text.match(/Date\s*:\s*(\d{2})\/(\d{2})\/(\d{4})/);
    const orderDate = dateMatch ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}` : null;

    const items = [];

    // Split par header de colonnes (chaque page en a un)
    // Variantes : avec/sans "Code TVA", avec/sans "Rist. %"
    const sections = text.split(/Référence\s+Désignation\s+(?:Code\s+TVA\s+)?Quantité\s+PU HT(?:\s+Rist\.\s*%)?\s+Montant HT/);

    for (let s = 1; s < sections.length; s++) {
      const section = sections[s];

      // Couper au vrai sous-total (avec deux-points) ou fin de page
      const endIdx = section.search(/Sous-total HT\s*:|Code\(s\) promo|Base HT\s+Taux|LVP DISTRIBUTION - S/);
      const content = endIdx > 0 ? section.substring(0, endIdx) : section;

      const lines = content.split('\n').map(l => l.trim()).filter(l => l.length > 0);

      // Filtrer les lignes de report : "Sous-total HT 1 339.26" (sans deux-points)
      const filteredLines = lines.filter(l => !/^Sous-total HT\s+[\d\s,.]+$/.test(l));

      // === Approche : trouver toutes les lignes qui contiennent des prix ===
      // Chaque ligne de prix marque la FIN d'un bloc item.
      // Tout ce qui est entre deux lignes de prix est : trailing du bloc precedent + debut du bloc suivant.

      // Etape 1 : identifier les indices des lignes de prix
      const priceLineIndices = [];
      for (let i = 0; i < filteredLines.length; i++) {
        // Variantes : "qty puHT montantHT", "qty puHT rist% montantHT", "codeTVA qty puHT montantHT"
        if (/\d+\s+\d+\.\d{2}(?:\s+\d+\.\d{2})?\s+\d+\.\d{2}\s*$/.test(filteredLines[i])) {
          priceLineIndices.push(i);
        }
      }

      // Etape 2 : pour chaque ligne de prix, determiner le debut du bloc
      // La cle : entre deux lignes de prix consecutives, il y a potentiellement :
      //   - des lignes trailing du bloc precedent (variante : "Gunmetal", "Silver", etc.)
      //   - des lignes du debut du bloc suivant (ref + designation)
      // On doit trouver le point de coupure.
      //
      // Strategie : on commence du debut. Le premier bloc va de la ligne 0 a la premiere ligne de prix.
      // Ensuite, les lignes entre deux lignes de prix successives sont attribuees :
      //   - trailing = lignes qui ne contiennent que des mots courts (variante/couleur)
      //   - debut du bloc suivant = premiere ligne qui ressemble a une ref
      //
      // Heuristique plus simple : les trailing lines sont celles qui ne contiennent pas
      // de mots-cles de debut de ref. On regarde si la ligne est "courte et sans ref pattern".

      // Haut de page : la designation du dernier article de la page precedente peut
      // continuer ici. Facture F2612296125 : « Cherry Watermelon Freeze) » ouvrait la
      // page 2 et devenait la ref « Cherry » de l'article suivant (FNV-ROSE-50).
      let pageStartIdx = 0;
      if (s > 1 && items.length > 0 && priceLineIndices.length > 0) {
        const previous = items[items.length - 1];
        while (pageStartIdx < priceLineIndices[0] && isTrailingLine(filteredLines[pageStartIdx])) {
          previous.designation = `${previous.designation} ${filteredLines[pageStartIdx]}`.trim();
          pageStartIdx++;
        }
      }

      for (let p = 0; p < priceLineIndices.length; p++) {
        const priceIdx = priceLineIndices[p];

        // Trouver le debut de ce bloc
        let startIdx;
        if (p === 0) {
          startIdx = pageStartIdx;
        } else {
          // Le debut est juste apres les trailing lines du bloc precedent
          // On cherche depuis la ligne apres le prix precedent
          const prevPriceIdx = priceLineIndices[p - 1];
          startIdx = prevPriceIdx + 1;

          // Avancer startIdx pour sauter les trailing lines
          // Un trailing line est court et ne ressemble pas a une ref
          while (startIdx < priceIdx) {
            const line = filteredLines[startIdx];
            const isTrailing = isTrailingLine(line);
            if (!isTrailing) break;
            startIdx++;
          }
        }

        // Collecter les lignes du bloc : de startIdx a priceIdx inclus
        // Plus les trailing lines apres priceIdx
        const blockLines = filteredLines.slice(startIdx, priceIdx + 1);

        // Ajouter les trailing lines apres le prix (si c'est le dernier bloc, ou jusqu'au debut du bloc suivant)
        let trailEnd = priceIdx + 1;
        const nextPriceIdx = p + 1 < priceLineIndices.length ? priceLineIndices[p + 1] : filteredLines.length;
        while (trailEnd < nextPriceIdx && isTrailingLine(filteredLines[trailEnd])) {
          blockLines.push(filteredLines[trailEnd]);
          trailEnd++;
        }

        const blockText = blockLines.join(' ').replace(/\s+/g, ' ').trim()
          // Normaliser les refs word-wrappees avec tiret : "S30467- TJCSFS..." ou "S28969 - TJCSFS..." → "S30467-TJCSFS..."
          .replace(/([A-Z0-9])\s*-\s+([A-Z0-9])/g, '$1-$2');

        // Extraire les prix (dernier match dans le bloc texte)
        // Variantes : "qty puHT montantHT", "qty puHT rist% montantHT", "codeTVA qty puHT montantHT"
        let qty = null, puHt = null, montantHt = null, rist = 0;
        let matched = false;
        let numStart = -1, numLength = 0;

        // Chercher tous les groupes de nombres entier + XX.XX + XX.XX en fin de bloc
        // On teste les combinaisons possibles en prenant le dernier match valide
        const numRegex = /(?:(\d+)\s+)?(\d+)\s+(\d+\.\d{2})(?:\s+(\d+\.\d{2}))?\s+(\d+\.\d{2})/g;
        let m;
        while ((m = numRegex.exec(blockText)) !== null) {
          // m[1] = codeTVA optionnel, m[2] = qty, m[3] = puHT, m[4] = rist optionnel, m[5] = montantHT
          const q = parseInt(m[2]);
          const pu = parseFloat(m[3]);
          const r = m[4] ? parseFloat(m[4]) : 0;
          const mt = parseFloat(m[5]);
          if (Math.abs(q * pu * (1 - r / 100) - mt) <= 0.02 && q > 0) {
            qty = q; puHt = pu; rist = r; montantHt = mt;
            matched = true;
            numStart = m.index; numLength = m[0].length;
          }
        }
        if (!matched) continue;

        // Texte = bloc sans les nombres de fin (codeTVA? qty puHT rist? montantHT)
        // Si des trailing lines suivent les montants, on les retire au milieu du bloc :
        // sinon « Blueberry 5 7.70 38.50 Raspberry Cherry… » restait dans la designation.
        const numSuffix = blockText.match(/(?:\d+\s+)?\d+\s+\d+\.\d{2}(?:\s+\d+\.\d{2})?\s+\d+\.\d{2}\s*$/);
        const fullText = numSuffix
          ? blockText.substring(0, blockText.lastIndexOf(numSuffix[0])).trim()
          : `${blockText.substring(0, numStart)} ${blockText.substring(numStart + numLength)}`.replace(/\s+/g, ' ').trim();

        if (!fullText) continue;

        // Extraire ref et designation
        const { supplierSku, designation } = extractRefAndDesignation(fullText);

        if (qty > 0 && supplierSku) {
          items.push({
            supplier_sku: supplierSku,
            designation: designation.trim(),
            qty_ordered: qty,
            unit_price_net: puHt,       // prix brut HT (avant remise)
            discount_percent: rist,     // remise en % (0 si pas de remise)
            total_ht: montantHt,
          });
        }
      }
    }

    // Remise globale : "Remise : 122.86 €"
    const discountMatch = text.match(/Remise\s*:\s*([\d.,]+)\s*€/);
    const globalDiscount = discountMatch ? parseFloat(discountMatch[1].replace(',', '.')) : 0;
    const discountItems = globalDiscount > 0
      ? [{ item_type: 'discount', product_name: 'Remise', unit_price: -globalDiscount, qty_ordered: 1 }]
      : [];

    // pdfIsPackBased : la facture OpenSi donne la quantité en packs et le prix du pack,
    // stockés tels quels (sans conversion ÷/× pack_qty).
    return { orderNumber, orderDate, items, discountItems, hasPrice: true, pdfIsPackBased: true };
}

/**
 * Determine si une ligne est un "trailing" (fin de designation du bloc precedent)
 * Les trailing lines sont des variantes courtes : "Gunmetal", "Silver", "Apple Green",
 * "5ml", "Black DTL", "Mesh 0.3ohm V2", "Résistance 1.6ohm Europe", etc.
 *
 * Criteres : la ligne est courte ET ne contient pas de pattern de ref structuree
 */
function isTrailingLine(line) {
  // Si la ligne contient des prix, ce n'est pas un trailing
  if (/\d+\s+\d+\.\d{2}\s+\d+\.\d{2}\s*$/.test(line)) return false;

  // Si la ligne est courte (< 40 chars) et ne ressemble pas a une ref structuree, c'est un trailing
  if (line.length > 50) return false;

  // Debut de ref word-wrappee se terminant par un tiret : "S30467-" ou "S28969 -"
  if (/^[A-Z0-9][A-Z0-9\s-]*-$/.test(line.trim())) return false;

  // Continuation de ref word-wrappee : tout en majuscules + chiffres, long (ex: "TJCSFSDENSWE100FRRB")
  if (/^[A-Z][A-Z0-9]{5,}$/.test(line) && /\d/.test(line)) return false;

  // Pattern de ref structuree (avec tirets, au moins 3 segments)
  if (/^[\w][\w-]*(?:-[\w]+){2,}/.test(line)) return false;

  // Pattern de ref avec espaces qui commence par 2+ lettres maj puis un mot
  if (/^[A-Z]{2,}[\w-]*\s+\w/.test(line) && line.length > 15) return false;

  // "5 resistances 1.6ohm" — ref speciale
  if (/^\d+\s+resistances/.test(line)) return false;

  // Sinon c'est probablement un trailing
  return true;
}

/**
 * Separe la reference fournisseur de la designation dans le texte combine
 */
function extractRefAndDesignation(fullText) {
  // Strategie 1 : refs structurees avec tirets (ex: "FR10-TRIB-PG06-01", "VP-XROS5M-CBB")
  // Absorbe aussi les segments word-wrappés collés sans tiret
  // ex: "S30467-TJCSFS DENSWE 100FRRB Sakura Dream..." → sku="S30467-TJCSFSDENSWE100FRRB"
  const refWithDashes = fullText.match(/^([\w][\w-]*(?:-[\w]+)+)\s+(.+)$/);
  if (refWithDashes) {
    let sku = refWithDashes[1];
    let rest = refWithDashes[2];
    // Absorber les segments tout en majuscules/chiffres (≥2 chars) : suite de la ref word-wrappée
    let cont;
    while ((cont = rest.match(/^([A-Z0-9]{2,})\s+(.+)$/))) {
      sku += cont[1];
      rest = cont[2];
    }
    return { supplierSku: sku, designation: rest };
  }

  // Strategie 1b : refs avec tiret entouré d'espaces (ex: "S28968 - TJCSFRBSWE100FRRB")
  // Format LVP facture OpenSi : ref interne + " - " + ref fournisseur, séparées sur deux lignes
  // puis rejointes par un espace → "S28968 - TJCSFRBSWE100FRRB Désignation..."
  const refWithSpacedDash = fullText.match(/^(\S+\s+-\s+\S+)\s+(.+)$/);
  if (refWithSpacedDash) {
    return { supplierSku: refWithSpacedDash[1], designation: refWithSpacedDash[2] };
  }

  // Strategie 2 : refs avec espaces — trouver ou commence la vraie designation
  // On cherche les mots-cles de debut de designation. Si le premier match coupe la ref
  // a moins de 4 chars, on essaie le match suivant (ex: "VP Box Arm S Green Box Armour...")
  const descKeywords = /\b(PG |Kit |Box |Cartouches |Résistances |Pyrex |Le Pod |Additif |Puff |Pochette |Red |Samourai |Jaune |Sunset |Gold |Silver |Crypt |Kraken |Spirit |Beginning )/g;
  let descMatch;
  let bestDescStart = -1;
  while ((descMatch = descKeywords.exec(fullText)) !== null) {
    const pos = descMatch.index;
    // La ref doit avoir au moins 4 chars
    if (pos >= 4) {
      bestDescStart = pos;
      break;
    }
  }
  if (bestDescStart > 0) {
    return {
      supplierSku: fullText.substring(0, bestDescStart).trim(),
      designation: fullText.substring(bestDescStart).trim(),
    };
  }

  // Strategie 3 : ref de type "VX motminuscule motminuscule... Designation capitale"
  // Pour les refs LVP à espaces avec préfixe 2+ majuscules suivi de mots minuscules/chiffres
  // et dont la désignation commence par une majuscule.
  // Ex: "VP cartouche veco go 0,8 Cartouche Veco Go 4ml/5ml"
  //      ^^^^^^^^^^^^^^^^^^^^^^^^^^^  ^^^^^^^^^^^^^^^^^^^^^^^
  //      ref (prefix maj + mots min)  désignation (commence par maj)
  const lcToUcTransition = fullText.match(/^([A-Z]{2,}[^\s]*(?:\s+[a-z0-9][^\s]*)+)\s+([A-Z].+)$/);
  if (lcToUcTransition) {
    return { supplierSku: lcToUcTransition[1], designation: lcToUcTransition[2] };
  }

  // Fallback : le premier mot est la ref
  const parts = fullText.split(/\s+/);
  return {
    supplierSku: parts[0],
    designation: parts.slice(1).join(' '),
  };
}
