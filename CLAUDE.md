# CLAUDE.md — Youvape Apps

## Règles absolues

### Interrogation de la base de données
**Toujours interroger la BDD directement sur le VPS via SSH, jamais en local.**

Pattern SSH à utiliser :
```bash
ssh youvape "docker exec youvape_postgres psql -U youvape -d youvape_db -c \"SELECT ...;\""
```

Pour les requêtes longues ou multi-lignes :
```bash
ssh youvape "docker exec -i youvape_postgres psql -U youvape -d youvape_db" <<'SQL'
SELECT ...
FROM ...
WHERE ...;
SQL
```

### Avant tout UPDATE / DELETE / INSERT / DROP
Montrer la requête exacte à l'utilisateur et attendre sa confirmation explicite.

### Livrable pour un tiers (agence, fournisseur…) : AUCUNE info interne
Tout ce qui sort de chez nous — zip de plugin pour l'agence, fichier envoyé à un prestataire —
ne contient **que ce qui est nécessaire pour l'installer ou le faire tourner**. Jamais :
- noms de serveurs, IP, alias ou commandes SSH, chemins exacts, outil de déploiement ;
- où sont stockées les clés / secrets (table, fichier, variable), même sans les valeurs ;
- comment fonctionne l'authentification, ni d'exemple d'appel avec ses paramètres d'accès.

Les notes internes (`AVANT-DE-MODIFIER.md`, README de chantier…) restent **dans ce dépôt
seulement** : exclues de tout zip (`-x '*.md'`). **Avant d'envoyer une archive, lister son
contenu (`unzip -l`) et relire chaque fichier.**
Incident du 16/10/2026 : le zip `youvape-loyalty` est parti à l'agence avec sa note interne
(SSH vers la prod en clair, chemin + Deployer, emplacement des clés WooCommerce, auth Woo).
C'est l'agence qui l'a relevé.

### Statuts WooCommerce valides pour le CA

Le shop utilise des **statuts personnalisés** en plus des statuts natifs WC.

**Statuts à inclure pour le CA** (commandes payées) :
- `wc-completed` — Terminée
- `wc-delivered` — Livrée (statut custom)
- `wc-processing` — En cours
- `wc-awaiting-delivery` — Retrait boutique (statut custom)
- `wc-shipped` — Expédiée (statut custom)
- `wc-being-delivered` — affiché « Préparation en cours » sur le site (statut custom)

**Statuts à exclure** :
- `wc-cancelled` — Annulée
- `wc-pending` — En attente de paiement
- `wc-failed` — Échouée
- `wc-checkout-draft` — Brouillon (panier abandonné)
- `wc-refunded` — Remboursée (déduire le `refund_amount` depuis la table `refunds`)
  ⚠️ **Sauf dans le Financier** (CA net = ventes − avoirs) : là, `wc-refunded` est COMPTÉE dans les ventes, sinon
  la commande est retirée deux fois (cf. « Exception Financier », 01/12/2026).

**Ne jamais filtrer uniquement sur `wc-completed` + `wc-processing`** — `wc-delivered` représente typiquement ~1 000 €/jour de CA invisible sinon.

### Date de référence pour les requêtes financières

Toujours utiliser `COALESCE(paid_date, post_date)` et non `post_date` seul.
`paid_date` = date de paiement réelle (confirmée par Mollie/WC).
`post_date` = date de création de la commande (peut différer du paiement).

```sql
WHERE COALESCE(o.paid_date, o.post_date) >= 'YYYY-MM-DD 00:00:00'
  AND COALESCE(o.paid_date, o.post_date) <  'YYYY-MM-DD 00:00:00'
```

**Idem pour les remboursements** : filtrer sur `refund_date`, pas sur la date de la commande parente.

---

### Dates
WooCommerce stocke en heure Paris locale (CET/CEST), pas UTC.

### Calcul de la TVA (formule exacte Metorik)

La TVA totale d'une commande = TVA produits + TVA livraison :
```sql
SUM(CASE WHEN oi.order_item_type = 'line_item' THEN oi.line_tax ELSE 0 END)   -- TVA produits
+ SUM(CASE WHEN oi.order_item_type = 'tax'       THEN oi.line_tax ELSE 0 END)  -- TVA livraison
```

**Ne jamais utiliser uniquement les `line_item` — ça oublie la TVA sur le transport.**

CA HT (formule exacte app) :
```
taxRatio    = tva / ca_ttc_brut
tvaAjustee  = tva - (remboursements × taxRatio)
caHTNet     = (ca_ttc_brut - remboursements) - tvaAjustee
```
La TVA est ajustée proportionnellement sur les remboursements (un remboursement réduit aussi la TVA collectée).

### Coûts commandes
`order_total_cost` dans `orders` est toujours NULL — pour le coût d'une commande :
```sql
SUM(oi.qty * COALESCE(p.computed_cost, p.wc_cog_cost, 0))
```
via jointure `order_items` → `products`.

### Valeur de stock HT
Le **catalogue fait référence** : `productModel.countForCatalog` → `totalStockValue`, affiché en haut
de `/catalog`. Toute autre page qui affiche une valeur de stock (rapport `/stats/reports`, snapshots,
exports) doit donner **exactement le même chiffre à la date du jour**.

- **Coût unitaire** : toujours `COALESCE(p.computed_cost, p.wc_cog_cost, 0)`. Jamais un `unit_price`
  de bon de commande brut : il est exprimé **au pack** pour les fournisseurs facturés au pack
  (`units_per_qty`, cf. bug du 2026-08-11).
- **Périmètre** (`stockValuationModel.STOCK_VALUE_SCOPE`) : produits `publish`, `simple` suivis en
  stock (`track_stock = true`) + déclinaisons publiées d'un parent `variable` retenu. Packs `woosb`
  exclus (leur coût est déjà porté par les composants), parents `variable` exclus (le stock est sur
  les déclinaisons).
- Le stock non publié ou non suivi est **hors périmètre** — c'est l'objet du rapport hebdo
  `stockDraftReportService`, pas de la valeur d'inventaire.
- **Contrôle** : `node src/scripts/checkStockValuation.js` (le cron de 23h55 le fait chaque nuit et
  alerte par mail en cas d'écart).

### Références fournisseur (`supplier_refs`, depuis le 11/09/2026)

- Un produit (simple ou déclinaison) peut avoir **plusieurs réfs chez un même fournisseur** :
  unité, pack de 50, pack de 100, promo 4+1… chacune avec son `pack_qty` et son `pack_price`
  (prix HT **du pack**).
- Une réf d'un fournisseur désigne **un seul produit** (index unique sur la réf normalisée).
  La remapper sur un autre produit la **déplace**, après confirmation à l'écran (409 `REF_TAKEN`).
- `product_suppliers` reste le **lien** produit × fournisseur (principal, pack et prix de
  l'association BMS) : `UNIQUE(product_id, supplier_id)` est conservé exprès, ~15 requêtes
  joignent sur ce couple. **Ne jamais lire `product_suppliers.supplier_sku`** (colonne figée).
- Jamais de réf sur un parent variable, jamais recopiée d'une déclinaison à l'autre : on ne
  commande jamais un parent.
- Les besoins portent sur le **produit**, pas sur une réf.

### Contrôle de facture : l'écart d'une ligne est son écart RÉEL (01/10/2026)

Trois chiffres par ligne, et il ne faut jamais les confondre (`utils/invoiceCompare.js`) :

| Champ | Ce qu'il compare | Où il sert |
|---|---|---|
| `gap` | montant **brut** de la facture − montant de la commande | explication secondaire |
| `discountShare` | part de la **remise de pied** imputée à la ligne | `effectiveUnitCost`, donc le tarif |
| `netGap` | `gap − discountShare` : ce que la ligne a **vraiment** coûté en trop | **la colonne « Écart total »** |

- **`netGap` est additif** : la somme de la colonne vaut l'`Écart` affiché en haut de l'écran.
  La remise est donc répartie **au centime** (le reliquat d'arrondi va à la plus grosse ligne),
  et la remise qu'on n'a pas su imputer garde sa propre ligne dans le tableau.
- **Appliquer un tarif fait tomber `netGap` à zéro** — l'écran rejoue l'analyse après chaque
  application, sans quoi il affichait encore un écart déjà corrigé.
- ⚠️ **Un fournisseur peut facturer au BRUT une commande portée au NET.** LVP facture le XROS
  6,17 € et retire ses −20 % (`RSPV20`) au pied ; la commande, elle, porte 4,94 €. La ligne
  affichait « Écart total +12,30 € » à côté d'un « Écart unitaire −0,0044 € » : deux chiffres
  justes, illisibles ensemble (F2610287890).
- **Une remise CIBLÉE n'explique QUE ses lignes**, à hauteur de ce qu'elle leur a versé. Seule
  une remise **globale** (ou de périmètre illisible) se concentre au prorata sur les
  dépassements — prudence assumée côté Cosmer / GFC. Mélanger les deux régimes prenait à Pierre
  pour donner à Paul : 3,48 € de « résiduel » sur des XROS payés au prix commandé (qui partaient
  tels quels au commercial) et 1,43 € « expliqués par la remise » sur un Dojo que RSPV20 exclut.
- Le message de réclamation ne reprend que le **résidu** après imputation, jamais le brut.
- ⚠️ **Un fournisseur peut facturer AU CARTON ce que la commande compte en PIÈCES, avec une
  hausse de tarif par-dessus.** Le rapport des quantités est entier (`packFactor`) mais le
  montant ne retombe pas : ce n'est ni un manquant ni « Quantité et tarif ». Ces lignes
  (`unitMismatch`) se lisent **à la pièce**, la seule unité commune — `gapQty = 0`, tout
  l'écart en tarif. JoshNoa V3/2026/37644 : 1 × 25,96 € pour un carton de 5 contre 5 pièces
  à 4,50 € donnait « 21,46 € réclamables + 18,00 € de manquants » pour **3,46 €** de trop.
  Le message au commercial dit en clair ce qu'il a converti, et **aucun bouton de tarif** ne
  s'affiche : on ne sait pas à quelle unité le `pack_qty` de la réf se rapporte.
- Le message se copie depuis l'écran de contrôle **et** depuis la facture rouverte
  (`DocumentPanel`) : une facture se contrôle un jour et s'écrit le lendemain.
- **Un PACK du fournisseur se contrôle par ses composants** (27/10/2026). JoshNoa facture
  « OCT - Pack Offre Gourmand » (`josh00045997`, 15 × 14,90 €) quand la commande porte ses
  quatre parfums à 4,90 € : sans découpage, 1 « non commandé » + 4 « non facturé ». Le pack se
  déclare dans `supplier_ref_kits` (bouton « C'est un pack… » sur la ligne « Facturé, non
  commandé »), et `utils/invoiceKits` le remplace AVANT le rapprochement par ses composants,
  montant réparti au prorata du prix commandé, au centime. Ces lignes portent `fromKit` /
  `kitNote` (`supplier_document_lines.kit_note`) et leur tarif est **`orderLineOnly`** : on
  corrige la ligne de commande (FIFO), **jamais `supplier_refs.pack_price`** — le prix de
  l'offre n'est pas celui de l'article vendu seul.
  **L'import PDF d'une commande découpe aussi le pack** (`pdfImportModel.explodeKitItems`,
  10/11/2026, LIPS `BADBUNNIZ-PACK-GOLDXL-00`) : la commande porte les réfs des composants,
  celles que le contrôle de facture comparera.
- **Une réf. en partie OFFERTE** (02/12/2026, LCA F2612427545 : `#REF28258` 30 lots « OFFERT » + 30 lots payés
  3,8977 €, contre UNE ligne de commande de 60 sous notre SKU) : toutes les lignes de facture d'une même réf.
  partagent la clé d'appariement (`invoiceMatching`), sinon seule la 1re trouvait la commande. La ligne porte
  `freeQty` / `paidQty` ; « Appliquer » met la **commande au coût moyen** (`realPrice`, 1,9488 €, FIFO) et la
  **réf. au prix des pièces payées** (`refPrice`, 3,8977 €), celui de la prochaine commande hors offre.

### Commandes d'achat : la sémantique BMS (vérifiée le 29/09/2026)

Trois allers-retours en production ont établi ceci. Rien n'en est devinable à la lecture
du code de BMS, et chaque écart a coûté de l'argent faux sur une commande réelle.

**BMS ne connaît plus que des PIÈCES, depuis le 30/09/2026.** Il refusait le
conditionnement qu'on lui envoyait à la création — il appliquait toujours celui du
catalogue et divisait la `qty` postée par lui. On a supprimé la division à sa source :
les **804 associations produit × fournisseur sont passées à `pack_qty = 1`**. Le
conditionnement vit désormais chez nous (`product_suppliers.pack_qty` pour le catalogue,
`supplier_refs.pack_qty` par référence), et ne voyage plus jusqu'à BMS.

Règle unique de `buildBmsItems`, pour tous les fournisseurs et tous les chemins
(création manuelle, import PDF, besoins) :

```
qty   = le nombre de PIÈCES
price = le prix d'UNE PIÈCE, sur QUATRE décimales
```

Quatre décimales : arrondir au centime perd de l'argent sur un lot de 200.
⚠️ **Remettre `price` au prix du lot multiplierait chaque montant par le conditionnement**
— 174 € au lieu de 17,40 €, mesuré en août. Les valeurs d'origine (conditionnement ET prix) des 804 associations sont
dans `bms_supplier_items_packqty_backup_20260930` (clé = l'id BMS de l'association) si la
bascule devait être défaite. `product_suppliers_packqty_backup_20260930` ne couvre que les
752 associations que nous mirrorons localement — 52 existent chez BMS seulement.

**Le `price` des associations BMS n'a PAS été divisé, et ne doit pas l'être en masse.**
Le champ n'est pas homogène : au 30/09/2026, sur les 804, **663 portaient le prix DU LOT**,
**43 le prix À LA PIÈCE** et 91 n'avaient aucun coût de référence chez nous. Deux
associations LCA voisines le montrent — `9736-9850` à 7,50 € (le lot de 5) et `9736-9852`
à 1,50 € (la pièce), pour le même coût unitaire de 1,50 €. Une division par `pack_qty`
corromprait donc les 43 déjà justes et jouerait à pile ou face sur les 91 autres.
Ce prix **n'entre dans aucun de nos chiffres** (nos commandes portent leur propre prix,
le FIFO lit `purchase_order_items.unit_price`) : il ne compte que pour qui créerait une
commande depuis l'interface BMS. Le jour où on voudra l'assainir, ce sera au cas par cas
depuis `supplier_refs.pack_price`, jamais par une règle unique.

⚠️ **Ne pas confondre avec le `price` des LIGNES DE COMMANDE BMS, qui lui compte.**
Deux champs, deux rôles, et les confondre a coûté un aller-retour le 30/09/2026 :

| Champ | Où | Rôle |
|---|---|---|
| `price` de l'**association** | `/supplier/products` | N'entre dans aucun de nos chiffres (ci-dessus) |
| `price` de la **ligne de commande** | `/supplier/purchase-orders/{id}` | **Référence du contrôle de facture** |

**Depuis le 19/10/2026 (`f507a5e`), le VPS fait foi pour les prix d'achat, plus BMS.**
Le contrôle de facture lit notre `purchase_order_items` (`supplierInvoiceService.loadOrderLines`),
et `syncFromBMS` **garde le prix à la pièce et la remise** de chaque ligne déjà connue
(seule une ligne nouvelle, ajoutée dans BMS, prend le prix BMS ; compteur `localPricesKept`).
Avant, la synchro horaire remettait le prix BMS par-dessus une correction faite dans l'écran
de commande (LCA 361181 : pods Argus à 8,22 € au lieu de 4,11 €, facture annoncée −387,19 €
pour −17,29 €). **Un prix se corrige sur le VPS ; corrigé seulement dans BMS, il ne remonte
plus.** `supplierDocumentModel.applyTariffs` écrit toujours aux trois endroits
(`supplier_refs.pack_price`, `purchase_order_items.unit_price`, ligne BMS) tant que BMS existe.

⚠️ **Les QUANTITÉS, elles, viennent encore de BMS** à chaque remplacement de lignes, relues
avec les conditionnements d'aujourd'hui : sur de vieux bons, la relecture peut différer (LCA
301672 : 20 pièces reçues relues 2). Ne jamais lancer de resynchro massive sans l'avoir
rejouée sur une copie de la base ; pour réparer une colonne, préférer un script ciblé
(ex. `scripts/backfillOrphanPoLines.js`).

⚠️ **`/v2/purchase-orders/{id}/items` pagine à DIX sans le dire.** Seul `meta.total`
trahit le reste. Toujours passer par `bmsApiModel.getPurchaseOrderItems`, qui pagine —
un appel nu laissait la moitié d'une commande de vingt références en lots, donc autant
de compteurs de réception faux, en silence.

**Conséquence de la bascule** : BMS n'est plus une source de conditionnement. Une
association *nouvellement* créée par `syncProductSuppliersFromBMS` hérite désormais de
`pack_qty = 1` — le conditionnement réel doit venir de chez nous (`supplier_refs`, import
de facture ou saisie). Les associations existantes sont intactes : cette synchro est un
INSERT seul (`ON CONFLICT DO NOTHING`), elle n'a jamais écrasé une liaison en place.

**Après création, les lignes sont remises en pièces.** `PUT /v2/purchase-orders/{id}/items/{itemId}`
accepte `qty`, `qty_pack` et `price` (absent du Swagger, la v1 ne le sait pas) :
`normalizeBmsLines` repasse chaque ligne en `qty_pack: 1`, prix ramené à la pièce sur
**4 décimales** (arrondir au centime perd de l'argent sur un lot de 200). Avec ce
conditionnement, pièces et lots se confondent — stock, compteur de réception, pourcentage
reçu et valorisation tombent tous juste d'un coup. Un échec de normalisation ne fait pas
échouer l'envoi : la commande existe, simplement présentée en lots.

**La réception se compte et s'envoie en PIÈCES, jamais en packs.**
`POST /v2/purchase-orders/{id}/receive` ajoute au stock le nombre envoyé, littéralement,
mais le compare au `qty` de la ligne. `items[].id` est l'identifiant de **la ligne chez
BMS**, ni le SKU ni le produit — relevé à l'ouverture de la session, sans lui rien ne part.
**BMS n'a aucun garde-fou** (il accepte une réception de 5 sur une ligne commandée à 1) :
les trois contrôles sont entièrement de notre côté, dans `receptionSessionModel`.

**On ne se fie jamais au statut BMS pour dire qu'une commande est reçue.** Il solde une
ligne dès que son `qty_received` atteint son `qty` — comparaison packs contre pièces. C'est
NOTRE décompte, en pièces de bout en bout, qui décide (`RECEPTION_INCOMPLETE`).

**`POST /v2/purchase-orders/{id}/items` sait ajouter une ligne** à un bon existant (v2
seulement). Toujours en pièces avec `qty_pack: 1`. Préférer ce chemin à un ajustement de
stock : la marchandise garde son prix d'achat et son lien au fournisseur.

- **BMS désigne un produit par `product_id`, JAMAIS par son SKU.** Envoyer `sku` est refusé
  sans appel : `400 {"errors":{"sku":["The field 'sku' is read-only."]}}`. Le SKU d'une
  ligne n'est que le reflet du produit. L'ordre des champs du payload n'y change rien
  (vérifié le 30/09/2026 sur bon ouvert ET terminé).
- **Nous ne stockons pas ce `product_id`** : le lire avec `/supplier/products?sku=…`, qui
  renvoie les associations fournisseur × produit. N'importe laquelle donne le même
  `product_id` — il désigne le produit, pas l'association.
  ⚠️ **Un produit rattaché à AUCUN fournisseur n'y figure pas** (fiche tout juste créée
  dans BMS : LCA 360161, 07/10/2026). `/v2/products` ignore `sku` mais filtre sur
  `filters[external_id]=` : `<id sur 8>_00000000` (simple) ou
  `<parent sur 8>_<variation sur 8>` — repli dans `trouverProduitBms`, SKU revérifié.
- **Le bon peut être TERMINÉ.** BMS accepte une ligne neuve sur un bon `complete`, sans le
  rouvrir (vérifié le 30/09/2026 sur le bon 121413). C'est le cas qui compte : on s'aperçoit
  d'un article oublié après avoir soldé la commande. On y accède par « Réceptionner » depuis
  la commande — la liste des réceptions ne montre que les bons en attente.
- **`DELETE /v2/purchase-orders/{id}/items/{itemId}`** existe et fonctionne (utile pour
  défaire un essai).

**Ne jamais remplacer les lignes d'une commande en cours de réception.**
`reception_counts.purchase_order_item_id` est `ON DELETE CASCADE` : un `DELETE` sur
`purchase_order_items` emporte le comptage **en silence**. `syncFromBMS` saute donc le
remplacement des lignes quand une session est en `counting` (et le compte dans
`preserved`) ; la réception reprend ce que BMS a de neuf par « Recharger depuis BMS »,
qui ajoute et rapproche sans jamais supprimer.

**Non-régression** : `cd backend && npm test` → `tests/bmsPayload.test.js` rejoue les quatre
cas réels et pose l'invariant qui les aurait tous attrapés — *l'argent envoyé doit toujours
égaler l'argent commandé*. **À lancer après toute modif du payload BMS.**

### Le catalogue d'un fournisseur se prouve (recherche produits des achats)

`GET /api/purchases/products/search` répond « ce produit est-il à ce fournisseur ? » —
et **la présence d'une ligne `product_suppliers` ne le prouve pas**.
`supplierModel.syncProductSuppliersFromBMS` recopie les associations **déclarées par BMS**,
souvent sans prix : ce que le fournisseur *pourrait* fournir, pas ce qu'on lui a acheté.
534 produits sur 2688 étaient dans ce cas pour LCA seul.

**Trois preuves, une seule suffit** — c'est la définition de `catalogueExpr` :
1. une **référence** chez ce fournisseur (`supplier_refs`) ;
2. une ligne de commande **déjà passée** chez lui (`purchase_order_items` → `purchase_orders`) ;
3. un lien `product_suppliers` **tarifé** (`supplier_price IS NOT NULL`).

Réfs et historique portent sur le **produit exact** (jamais un parent variable, on ne
commande pas un parent) ; le lien tarifé garde le repli sur le parent, car c'est là que
`product_suppliers` stocke les associations des variables.

- **`all_suppliers=1`** ouvre la recherche à tout le catalogue, sans rien perdre de
  l'enrichissement (réfs, conditionnements, dernier tarif retenu). Nécessaire : un produit
  fraîchement créé n'est rattaché à personne, et on doit pouvoir commander ailleurs un
  article vu moins cher. Dans `CreateOrderPage`, c'est la case « Chercher dans tout le
  catalogue » — **fermée par défaut**.
- **`in_supplier_catalogue`** est renvoyé sur chaque ligne dès qu'un `supplier_id` est
  donné, et les produits du fournisseur sont **triés en premier**. Proposer un produit
  jamais commandé là est légitime ; le proposer **sans le dire** ne l'est pas — l'écran le
  marque « jamais commandé ici ».
- **Produits PUBLIÉS seulement, volontairement** (décision Pierre, 18/11/2026) : un produit privé ou
  en brouillon ne se commande pas. Ouvert par erreur le 18/11 au matin, refermé le jour même : ne pas rouvrir.
- **Ne jamais « réparer » ça en supprimant les liens vides** : la donnée BMS est juste,
  c'est la prendre pour une preuve d'achat qui était faux.

### Points WPLoyalty : plugin `youvape-loyalty` (15/10/2026)

Les avoirs des Retours (crédit et annulation) et les récompenses d'avis (depuis le 20/10/2026)
passent par `services/loyaltyService.js` → plugin **`youvape-loyalty/`** (racine du dépôt), routes
`/wp-json/wc-youvape-loyalty/v1/points/add|reduce`. Il enregistre le crédit sous NOTRE type
(« Avoir retour SAV », « Avis partagé ») avec le motif et le n° de commande (colonne ORDER NO).
L'API WPLoyalty d'origine range tout sous « REST API » et ignore tout motif.

- **Lire `youvape-loyalty/AVANT-DE-MODIFIER.md`** : déployé par l'agence comme yousync.
- Garder le préfixe **`wc-`** du namespace : WooCommerce n'authentifie ses clés que sur `wc/…` et `wc-…`.
- Plugin absent (404 `rest_no_route`) → repli automatique sur l'API WPLoyalty, sans motif.
- En prod depuis le 20/10/2026 (release agence 202). ⚠️ Un plugin déployé par fichiers arrive
  **inactif** : l'activer dans l'admin WordPress, sinon tout part en repli sans motif.
- Avis : `type: 'avis'`, motif « Avis site » / « Avis produit », `order_id` = `reviews.order_id`.
  « Tester la connexion » (Récompense Avis) ne crédite plus aucun point : il lit `GET status`.
- ⚠️ **L'API WPLoyalty répond HTTP 200 avec `success: false` quand elle échoue.** Ne jamais
  juger un appel sur son seul statut HTTP (avant le 15/10, un retrait refusé passait pour fait).
- Un retrait est plafonné au solde : la réponse donne `points` réellement retirés.

**Avoir frais de port** (fiche `/orders/:id`, Totaux — 05/11/2026) : port TTC × 100 points, type
`avoir`, motif « Avoir frais de port commande N°… », droit `tickets` écriture,
`orderShippingCreditModel`. **Une seule fois par commande** (`order_shipping_credits.UNIQUE`) et
jamais en plus d'un retour « + port » (`customer_returns.loyalty_shipping`, bloqué dans les deux
sens) ni d'un port remboursé dans WC (`refund_items.item_type = 'shipping'`). Note privée sur le
ticket SAV le plus récent de la commande, s'il existe.

### Plugin `youvape-logistique` : ses réglages depuis l'app (27/10/2026, révisé le 30/10)

Le plugin (racine du dépôt, 0.6.0 commité le 13/11/2026, **installation en prod le 16/11**, interrupteurs coupés) gère tous
les statuts d'expédition et remplace `vikings-update-order-status-automatically` : notre backend
suivra les colis et posera « Livrée » par `order/status`. Il garde ses réglages dans WordPress.
L'app les lit et les modifie depuis les paramètres généraux : **`/settings`, onglet « Paramètres
WooCommerce »** (section `components/settings/PluginLogistiqueSection.jsx`).

- Client : `services/logistiqueService.js`. **Connexion propre au plugin**, modifiable au même endroit :
  adresse, clés WooCommerce, mot de passe du site, dans `app_config.logistique_connection` (jamais
  dans `EXPOSED_SETTINGS`, jamais renvoyée au navigateur). Pas `rewards_config` : viser la préprod
  aurait changé les points fidélité. **Changer l'adresse oblige à ressaisir les clés**, pour que
  celles d'un site ne partent jamais vers un autre. À remettre sur la prod avant la bascule.
- Routes : `GET /api/plugin-logistique` et `POST …/settings`, **`checkAdmin`** sur les deux (ces
  réglages décident quels statuts changent sans mail). Pas sous `/api/picking` : `checkPermission`
  n'a pas de passe-droit admin, un admin sans le droit picking prendrait un 403.
- **Statuts, dans les deux sens, au même endroit de l'écran** (0.4.0, 02/11) : « à expédier » est une
  décision de l'APP (`app_config.wc_to_ship_statuses`, route `PUT …/to-ship-statuses`), pas du plugin ;
  le plugin ne pose que trois statuts (expédiée, retrait boutique, livrée) et ne refuse que les reculs
  et les interdits. L'app envoie une étape (`pickup`, `step`), plus de nom de statut. « À expédier »
  ne pilote rien tant que la liste du Picking vient de BMS.
- **Deux interrupteurs, section « Action sur WooCommerce »** de l'écran (coupés par défaut, détenus par le
  plugin) : `status_changes_enabled` (0.5.0) — coupé, métas et note seulement, sans statut ni mail,
  `order/status` refusé ; `stock_changes_enabled` (0.6.0, 10/11) — coupé, `stock/adjust` refusé
  (`STOCK_CHANGES_DISABLED`), sinon conflit avec BMS qui réécrit le stock la nuit. Permettent d'activer
  le plugin en prod pendant que BMS gère statuts et stock. « État » = réglage enregistré.
- **Un seul colis par commande.** Étiquette refaite = `order/ship` avec `replace: true` : suivi écrasé,
  mail d'expédition renvoyé en rejouant la transition d'origine (Probance), lié au prestataire actuel.
- **Plus aucune méta `bms_*` écrite**, uniquement `_yv_*`. `_yv_tracking_url` = lien complet construit
  par l'app. `carrier_label` garde les libellés d'aujourd'hui : `detectCarrier()` et nos stats les lisent.
- `notify_customer` est obligatoire sur `order/ship` et `order/status`.
- ⚠️ **Les mails clients partent par Probance (API HTTP), pas par `wp_mail`.** Le mode muet bloque aussi
  Probance et Guaranteed Reviews (`youvape_logistique_silent_hosts`), liste liée aux prestataires
  actuels. Il ne bloque ni les points WPLoyalty, ni VosFactures, ni la capture Mollie.
- **Envoi du suivi au site** (16/11/2026, 1re étape en prod) : `services/logistiqueShipService.js`, cron `*/5 7-21`.
  Chaque étiquette **émise après l'allumage** (`app_config.logistique_ship_push`, interrupteur de l'APP dans
  « Action sur WooCommerce ») part en `order/ship`, **toujours `notify_customer: false`** : statuts coupés = 5 métas
  `_yv_*` + note privée, rien d'autre. File sur `shipment_labels.site_ship_status` (NULL, `sent`, `retry`, `error`,
  `skipped` = référence qui n'est pas une commande) ; `shipment_id = label-<id>`, donc un lot renvoyé revient
  `already`. Étiquette refaite = `replace`. Libellé = titre BMS, sauf « Mondial Relay » → « Mondial Relay - Point
  Relais » et « Retrait magasin » → « Store Pickup - Entrepot » (`logistiqueShipRules`, testé). BMS renomme aussi
  certains envois hors de France (DE avec signature → « Expert International ») : **on garde le titre de l'étiquette**,
  qui dit le service acheté (décision Pierre, 18/11/2026 ; vérifié sur 314 commandes, 313 identiques à BMS). **Changer l'adresse
  du site coupe l'envoi** (jamais d'étiquettes de prod vers une copie). Erreurs : puce « Site : erreur » + bouton
  « Renvoyer au site » dans `/expeditions`. Migration `add_shipment_labels_site_ship.sql` AVANT le code.
- Case « Restocker » de l'admin : cochée seulement si la commande n'est pas expédiée, pas un réglage.
- Plugin absent = 404 `rest_no_route` → `installed: false`, affiché comme normal. Un 200 dont le
  corps n'a pas la forme attendue est une erreur ; un 401 du site devient un 502 chez nous (un 401
  déconnecterait l'utilisateur).
- Lire `youvape-logistique/AVANT-DE-MODIFIER.md` §7-8 avant d'ajouter un réglage à l'écran.

### Suivi des colis par les API transporteurs (03/11/2026)

Remplacera Vikings (passage en « Livrée ») à la sortie de BMS. **Ce lot ne fait que suivre** :
aucune écriture sur le site. Cron `7,37 * * * *` → `shipmentTrackingService.runDue` (300 colis
par passage), fréquence par état (`tracking/states.RECHECK_HOURS`), arrêt à « livré » / « revenu
chez nous » ou 45 jours après l'étiquette. Seules les étiquettes de l'app (`shipment_labels`) sont suivies.

- **Sources** (`services/tracking/readers.js`) : La Poste Suivi v2 (`OKAPI_API_KEY`) pour Colissimo +
  Lettre suivie ; **API Chronopost** `trackSkybillV2` (choix Pierre, pas La Poste) pour Chronopost/2Shop ;
  Mondial Relay **WSI2** `WSI2_TracingColisDetaille`, clé privée dans le contrat (`wsi2_private_key`,
  saisie dans `/packing/settings` → Contrats API). L'API Connect de MR ne sait PAS suivre.
- ⚠️ **Mondial Relay n'a aucun code par évènement** : la clé est le libellé, **coupé à 30 caractères**
  (« PRISE EN CHARGE PAR LE TRANSPO »), dates `jj/mm/aa` heure de Paris. Son STAT global ne distingue
  pas un retour d'un colis en route : ne pas s'en servir pour l'état. **« RETOUR DU COLIS » n'est pas
  un retour** (classé « Incident ») : le colis quitte le relais et peut y revenir (1266952) ; seul
  « RETOUR A L'EXPÉDITEUR » le dit reparti vers nous.
- Chronopost : codes complétés par des espaces (`D  `) ; La Poste : numéro inconnu = HTTP 400.
- **Correspondance code → état** : `tracking_status_map`, réglable dans `/packing/settings` → « Suivi des
  colis » (droit `transporteurs`). Code jamais vu = « à classer », sans effet. Changer un classement
  recalcule les colis concernés depuis `shipment_tracking_events`.
- ⚠️ **Un retour est sans retour arrière** : un « livré » APRÈS un évènement de retour = « Revenu chez
  nous ». Chronopost renvoie un colis non retiré et finit par « D Livraison effectuée » au centre de
  retour (1264731). Sans cette règle, une commande jamais reçue passerait « Livrée ».
- Affiché dans `/expeditions` (colonne, filtre, journal + « Actualiser »), `/commandes` (colonne + filtre),
  `/orders/:id` et le badge du SAV (`trackingService.getTrackingStatus` lit l'état enregistré).
- **Non-régression** : `tests/shipmentTracking.test.js` rejoue des réponses réelles
  (`tests/fixtures/tracking/`) et vérifie que la migration classe chaque code reçu.

### Bundles WooCommerce (woosb)

Les produits de type `woosb` (packs) génèrent **deux lignes** dans `order_items` :
1. Le bundle lui-même (ex: Pack 10 Boosters) avec le prix réel
2. Chaque composant (ex: Booster unitaire) avec `line_total = 0.00€` et la quantité incluse

**Conséquence :** quand on compte les unités d'un produit simple, les unités vendues via bundle sont **déjà incluses** (à 0€). Ne jamais additionner les deux.

**Règle :** pour toute question sur les volumes d'un produit, toujours vérifier d'abord si ce produit est composant d'un bundle avec une requête sur un cas concret avant de conclure.

### Colis retiré du bordereau (30/11/2026)

Commande annulée alors que l'étiquette est faite et ne s'annule pas (Mondial Relay n'a pas d'API
d'annulation) : bouton « Ne pas mettre dans le bordereau » dans `/bordereau` (ligne du colis) et
dans le panneau du colis de `/expeditions`. `shipment_labels.deposit_excluded_at/_by/_reason` :
l'étiquette reste **active**, elle ne part plus sur aucun bordereau (`listPending`, et
`insertBordereau` le revérifie), sort du filtre « Pas encore déposé » et porte la puce « Hors
bordereau ». « Remettre dans le bordereau » vide les colonnes. Retrait/remise sous le verrou de
génération. Refusé sur un colis déjà déposé. Migration `add_shipment_labels_deposit_excluded.sql`
AVANT le code. Recherche de l'historique : `findSearchMatches` trouve d'abord les uid dans les
tables brutes (14,6 s → 0,3 s pour un n° de commande), ne jamais remettre les ILIKE sur la CTE.

### Réclamations Chronopost (03/11/2026)

Cron `0 16 * * 1-6` → `chronopostClaimService.run`. Colis du compte Chronopost **principal** sur un
bordereau : Chrono 13 (`01`) et Relais (`86`) dus le **lendemain ouvré**, Express (`17`) à **J+3 ouvrés**
(fériés sautés, samedi seulement avec l'option `-SAMEDI`). **2Shop jamais.** Règles pures dans
`services/claims/chronopostClaims.js` (testées : `tests/chronopostClaims.test.js`).

- **Heure limite** (`deadline`, 10/11/2026) : **toute la journée du jour dû (minuit), pour TOUS**, Chrono 13
  compris — Chronopost ne rembourse pas un Chrono 13 livré après 13 h tant qu'il l'est dans la journée
  (expédié le 2, livré le 3 à 17 h = rien). Seule compte l'heure de l'évènement (rattrapage = même réponse).
- ⚠️ **Jugé le LENDEMAIN du jour dû à 16 h** (`judgeInstant`), jamais le jour même : l'API de suivi Chronopost
  publie des évènements avec retard (constaté). Dû le samedi (option) = jugé le **lundi**. Relecture en direct
  des colis non livrés dont l'heure limite date de moins de 3 jours. Lendemain de férié : réclamé quand même.
- Relais : mis à disposition au relais = livré.
  Domicile : **présenté** suffit (absent, laissé en point de retrait). Aucun scan → **PC**,
  sinon → **RT**. Un colis n'est réclamé **qu'une fois** (`carrier_claims.UNIQUE(label_id)`).
- Fichier au format de la notice du « Service Client en ligne » (en-tête, `;`, CRLF, **UTF-8 sans BOM** — Chronopost lit l'UTF-8, le 1er import en Windows-1252 a donné des « � ») :
  RT sans motif/famille/contenu, PC avec F1 + contenu. Le commentaire **demande toujours le remboursement des
  frais de livraison** (`REFUND_REQUEST`, placé avant le dernier évènement pour survivre à une coupure, 400 car. max). Envoyé à contact@youvape.fr (SMTP, pièce jointe),
  importé **à la main** chez Chronopost ; le compte-rendu collé dans `/expeditions` → Réclamations donne
  les n° de ticket.
- SAV : **toujours une note PRIVÉE, jamais de mail client**. Ticket le plus récent de la commande (hors
  fusionné/spam) ; aucun → créé en « Réclamation automatique » (`réclamation_automatique`, 17/11/2026 — hors de
  l'automatisation « Relance enquête transporteur » de 72 h) ; ticket existant `terminé` ou
  `en_attente_réponse_client` → « Attente réponse transporteur » ; les autres statuts ne bougent pas.
- **La conclusion (indemnisation acceptée OU refusée) ferme le ticket** (17/11/2026) s'il ne contient QUE les
  notes privées « Réclamations transporteur » et aucune description (`rules.isClaimOnlyTicket`) : passé en
  `terminé`, sans mail. Sinon (client, humain, formulaire) et à l'annulation : statut inchangé. Avant, l'automatisation
  SAV « Relance enquête transporteur » (72 h) le passait en « Vérifier enquête » alors que le dossier était clos.
- **Éteint tant que `app_config.chronopost_claims_since` n'existe pas** ; aucune échéance antérieure n'est réclamée.

### Coût de livraison réel d'une commande (04/11/2026)

`orders.shipping_cost_calculated` = **somme de TOUTES les lignes facturées de la commande**,
tous transporteurs (aller + retours Chronopost, Colissimo, Mondial Relay), avoirs déduits —
vue `order_carrier_costs` (`add_order_carrier_costs.sql`), écrite par `services/orderShippingCost.js`.

- Chaque colis porte `carrier_invoice_parcels.cost_ht` = coût complet de la ligne (charges de la
  facture réparties), calculé **côté serveur** quand on applique les tarifs. Formules identiques
  aux écrans d'analyse ; le front n'envoie plus de montant.
- ⚠️ **Ne jamais réécrire le coût d'une commande avec la seule ligne d'une facture** : un retour
  expéditeur facturé le mois suivant écrasait l'aller (1264731 : 2,48 € au lieu de 5,19 €).
- **Rectificative** (`is_rectificative`, en-tête « FACTURATION PRESTATIONS ») : sa ligne **remplace**
  celle de la facture d'origine pour le même n° de suivi, et l'avoir de ce colis est ignoré.
  Sinon les colis refacturés comptent deux fois (176 sur 40852941, avoirs absents de la base).
- **Bouton « Appliquer les tarifs » verrouillé** quand ils sont à jour : il ne se rouvre que si un avoir ou une
  rectificative arrive après le dernier passage (`needsReapply`). Une correction faite directement en base ne
  le rouvre pas : recalculer par `applyInvoices` ou `recomputeOrderShippingCosts.js`.
- **Avoir Chronopost** : montant par ligne calculé par le serveur (`chronopostCreditLines`). Ligne sans
  poids = supplément : ni sûreté ni éco, et pas de carburant sur les pénalités (`FLAT_SUPPL_RE`).
  La somme des lignes retombe sur « TOTAL AVOIR » à quelques centimes d'arrondi près. Un avoir déposé dans la zone
  Facture part dans le parcours des avoirs, aussi accessible depuis l'accueil de `/chronopost`.
- L'**estimation** (`applyShippingCosts`, `applyShippingCostToOrder` à chaque synchro WC) ne touche
  jamais une commande qui a un `cost_ht` (`HAS_REAL_COST_SQL`). Avant, un changement de statut
  effaçait le coût réel.
- Rattrapage complet : `node src/scripts/recomputeOrderShippingCosts.js [--apply]` (simulation
  par défaut, transaction annulée). Passé le 04/11/2026 : 14 022 commandes, +50,7 k€ HT, dont
  ≈ 49 k€ de 7 212 commandes Colissimo qui n'avaient jamais reçu de coût.

### Réclamations de facturation Chronopost (09/11/2026)

Onglet « Email réclamation » d'une facture : les lignes sont cochées par défaut (suppléments à 0 € exclus, écarts de poids sous 1 € décochés), « Générer l'email » produit
le mail des seules lignes cochées (changer une case l'efface), « Enregistrer ma demande » les garde (`carrier_billing_claims`, une demande par facture,
rattachée par son n° pour survivre à un réimport). Suivi : accueil `/chronopost` → « Réclamations facture ».

- **Le résultat n'est jamais stocké** (`services/claims/billingClaimMatch.js`) : recalculé depuis les avoirs
  et rectificatives. Poids : obtenu = avoir − rectificative. « Non acceptée » = un avoir sur cette facture
  daté de la demande ou après, sans cette ligne ; rien de reçu = « En attente ».
- Il faut `carrier_invoice_credits.base_ht/description/has_weight` : **vides sur les avoirs d'avant le
  09/11/2026**, donc ignorés par la comparaison. Réimporter un tel avoir pour qu'il compte.
- **Date d'envoi modifiable** : elle décide de « Non acceptée » pour une demande saisie après coup.
- **Indemnisation** (`is_indemnity`, en-tête « INDEMNISATION DES FRAIS… ») : à l'enregistrement, relie la
  réclamation du colis (`carrier_claims.indemnity_credit_number`) et la passe en « Indemnisée » avec note SAV.
  Sans réclamation dans l'app (faite sur le site Chronopost) : listée dans `/expeditions` → Réclamations →
  Indemnisations. Supprimer l'avoir retire le lien, pas la réponse saisie.

### Contrôle code postal / commune (04/11/2026)

Colissimo facture 3 € HT de « qualité d'annonce » (Problème CP / Commune) une commune absente du
code postal (1257705 : `L&rsquo;Isle-sur-la-Sorgue` passée par BMS). Référence : base La Poste
HEXASMAL figée dans `assets/postcodes/`, rafraîchie par `node src/scripts/updatePostcodes.js`
(un passage par trimestre suffit). Logique : `services/carriers/postcodeCheck.js`.

- `corrige` (faute de frappe, CP recopié dans la ville, nom incomplet) : l'étiquette prend le
  libellé officiel (`shipmentController.shippingCity`), tous transporteurs. La commande n'est pas modifiée.
- `a_choisir` / `cp_inconnu` : tag Picking `cp_ville_incoherents`, à corriger dans « Corriger »
  (communes du CP et bon CP proposés). **Une ville qui existe sous un autre CP n'est jamais
  remplacée** : c'est le CP qui est faux (« 76500 Caudebec-lès-Elbeuf » serait devenu ELBEUF).
- « Adresse vérifiée, garder telle quelle » → `orders.postcode_city_confirmed` (migration
  `add_postcode_city_confirmed.sql`), valable pour CE couple CP/ville seulement.
- Mesuré sur 90 jours (4 155 colis domicile) : 4 014 ok, 113 corrigés, 28 signalés.

### Inventaire par emplacement (04/11/2026)

Troisième type d'inventaire (`inventories.kind = 'location'`), créé au PC (`/inventaire`) ou au PDA.
Pas de liste figée : on scanne n'importe quel emplacement BMS, c'est un **passage**
(`inventory_spot_passes`, une personne à la fois par emplacement, tous dossiers confondus), qui garde
qui l'a validé et quand. Code : `inventorySpotModel.js`, `services/inventorySpotService.js`, `PdaSpot.jsx`.

- **Pas à l'aveugle** : le PDA affiche physique BMS − prélevé non expédié, lu à l'ouverture (file
  `ref_needed`), corrigé en absolu. Pas de recomptage, pas de revue au bureau.
- Produit **à 0** non touché : reste à 0, rien n'est demandé. Produit avec du stock : doit être **vu**
  (scan = vu à la quantité affichée), sinon la validation demande « Quantité 0 » ou « Rangé ailleurs ».
- **Ajouter un produit** : sa quantité devient son stock **TOTAL** (BMS : un emplacement par produit)
  et il est rangé ici. « Rangé ailleurs » change l'emplacement, la quantité n'est pas touchée.
- Produit engagé dans un **inventaire classique ouvert** : lecture seule (revérifié à la validation).
- Validation → file d'envoi : stock **relu à l'envoi**, écart = saisi − (physique − prélevé), puis
  emplacement (`setLocation`, rejouable) et mouvement `adjustment` de l'écart. Mêmes règles que
  `inventoryPushService` (`sending` posé avant l'appel, « VÉRIFIEZ » si réponse incertaine).
- **Mail à contact@** par emplacement, une fois ses envois finis : seulement les produits **tombés à 0**
  et ceux **trouvés alors qu'ils étaient à 0** (`inventoryRules.zeroChange`). Rien d'autre, aucun mail
  s'il n'y en a pas. 5 essais max (`mail_attempts`).

### Commandes « à expédier » : notre règle en simulation à côté de BMS (24/11/2026)

Prépare la sortie de BMS : le Picking reste sur la photo BMS, **notre règle ne pilote rien** et n'écrit
rien (ni site, ni BMS). But : prouver qu'elle enverrait **les mêmes commandes** que BMS.

- Règle (pure, `services/toShipRules.js`, `tests/toShip.test.js`) : statut dans `wc_to_ship_statuses`
  (vide → `wc-processing`), aucune étiquette active, aucun remboursement non lu (`lines_synced_at` NULL),
  au moins un article, payée depuis `app_config.picking_shadow_since`. Articles = `line_item` sans la ligne
  du pack woosb (pack remboursé = composants retirés, `withPackRefunds`), commandé − remboursé, SKU cumulé.
- `toShipShadowService.compareWithPhoto` après chaque photo (`pickingSyncService`) contre la photo **telle que
  le Picking l'affiche** (BMS `processing` seul, plafonnée par les remboursements WC). Écarts
  `picking_shadow_diffs` : `bms_only` = commande **oubliée**, `ours_only` = **en trop**, `lines`. Ne compte
  que s'il dure : **2 photos ET 30 min** (BMS prend une commande ~10 min après le paiement).
- Mails à contact@ **en SMTP seul** (`sendMail({ smtpOnly: true })`), 8h lun-sam, seulement s'il y a quelque
  chose : écarts (une fois chacun) et « à vérifier » = encore à expédier **3 jours** après paiement (une fois
  par commande, `picking_shadow_checks`). Les commandes payées avant la date de début : jamais.
- Pas d'historique des statuts en base : le moment où une commande entre dans une liste ne se prouve que par
  cette marche en parallèle. Lot 2 (à la bascule) : le Picking lit notre liste, onglet « À vérifier ».

### Journal des mouvements de stock (fiche produit, 01/12/2026)

Onglet « Mouvements de stock » de `/products/:id`, **une déclinaison à la fois** (jamais mélangées sur
le parent). Trois colonnes par ligne : **Physique** (baisse au prélèvement), **Réservé** (commandes payées
pas encore prélevées), **Disponible** = physique − réservé. Code : `stockJournalRules.js` (pur, testé :
`tests/stockJournal.test.js`), `stockJournalService.js`, `components/products/StockJournalTab.jsx`.

- `stock_movements` = mouvements physiques. **Avant la coupure de BMS** : recopie de `/v2/stock-movements`
  (cron `1-56/5`, `filters[id][from]`, ⚠️ 200 par page maximum, la pagination par `offset` met 5 s par page).
  `new_qty` de BMS = physique après mouvement, chaîne exacte. **Après la coupure** (`bmsCut.isCut()`) : écrits
  par **`recordMovement()`, point d'entrée UNIQUE** (siteStock.moveOnSite, résultat `applied` seulement). Ne
  jamais l'appeler avant la coupure : doublon avec la recopie BMS. Un seul dernier appel BMS après la coupure
  rattrape les mouvements datés d'avant elle (`app_config.stock_journal_bms_final_read`), puis plus aucun.
- **Après la coupure, le physique baisse au PRÉLÈVEMENT** (Pierre, 01/12/2026) : `syncPicking` relit
  `picking_wave_lines` (scannées + saisies, vagues créées après la coupure, ≤ 5 min de retard) et écrit une
  ligne « Prélèvement » par vague et SKU, avec le picker. Les pièces sont attribuées aux commandes de la vague
  dans son ordre (`allocatePicked`, table `stock_picking_allocations`) et leur réservé tombe au même instant
  (`preleve`). Au packing rien ne bouge : la ligne affiche les commandes étiquetées à la place de la vague.
  Commande retirée de la vague / vague annulée, sans étiquette : « Remis en rayon » + réservé rendu (`remise`).
  À l'étiquette, seul le reste non prélevé sort (« Expédition (sans prélèvement scanné) », vague manuelle sans
  PDA…), une fois par commande (`stock_label_exits`). Ne pas ajouter d'appel `'expedition'` ailleurs.
- Physique des lignes de l'app = dernier physique BMS + leurs qty dans l'ordre des dates, **calculé à la
  lecture** (un prélèvement relu après coup s'insère à sa place). `physical_after` stocké = indicatif.
- **Mouvements parasites jamais chargés** : tout id < 15310996 (installation de BMS, paires forçage +
  expédition avant l'import du stock du 13/10/2025) et la régularisation du 19/11/2026 (`Shipment #` /
  `Force stock to ship` du 19/11 22h au 20/11 + la remise en stock du 20/11). Le physique des mouvements
  pris dans ce trou est corrigé (`prepareBatch`).
- `stock_reservation_events` = le réservé, suivi par NOUS (BMS n'a pas d'historique du réservé) : `payee` quand
  la commande entre dans la liste « à expédier » (`toShipShadowService.computeOurs`, datée du paiement),
  `liberee` quand elle en sort sans étiquette, `expediee` au même instant que sa sortie de stock,
  `expediee_sans_mouvement` si l'étiquette a 24 h sans sortie. La liste se compare à « payée − libérée »,
  jamais au réservé restant (une commande prélevée reste dans la liste jusqu'à l'étiquette).
  Réservé/disponible vides avant `app_config.stock_reserved_since` (posée au premier passage).
- Personnes BMS d'avant l'app : 543 Franck, 544 Elena, 562 Céline, 561 appli PDA BMS ; 523 = l'app (nom dans
  le motif, après « · »).
- Reprise : `node src/scripts/importBmsStockMovements.js --file <ndjson> [--apply]`. Migration
  `add_stock_journal.sql` AVANT le code.

### Bloquer une commande (Picking, fiche commande — 30/10/2026)

- Une commande en vague n'est plus dans les listes du Picking : on la bloque depuis
  **`/orders/:id`** (droit écriture `picking`), bouton affiché si `wc-processing` sans étiquette active.
- **`pickingModel.block` la sort de sa vague** (`removed_at`, `active = false`), avant elle restait
  préparée et expédiée malgré le blocage. Débloquée, elle revient dans « En cours » : nouvelle vague.
- **Le packing refuse l'étiquette** (409 `order_blocked`, `generateForOrder`) : le bon papier peut
  déjà circuler. L'expédition manuelle n'est pas contrôlée, et BMS n'est pas prévenu.
- Les lignes figées du PDA ne bougent pas : ce qui a été prélevé est à remettre en rayon.
- ⚠️ **Commande retirée d'une vague = `removed_at IS NOT NULL`, jamais `NOT active`** : la clôture
  passe toutes les commandes à `active = false`. `getWavePrintData` les écarte, sauf `withRemoved`
  pour les manquants (les lignes figées comptent encore leur part).

### PDA : badge employé et verrouillage (04/11/2026)

- Connexion par badge (`POST /api/auth/badge`, badge → `employees.user_id` → `users`), toujours
  en session PDA (19h30). Badge = identifiant imprimé et devinable : frein sur les échecs
  (`utils/badgeLogin`). Un employé sans compte relié ne peut pas se connecter par badge.
- Verrou après inactivité (`components/pda/pdaIdle`, `PdaLockScreen`, branché dans `PdaLayout`) :
  délai `app_config.pda_idle_minutes` (0 = jamais, défaut 1), réglé dans `/settings` → Gestion
  utilisateurs, lu par `GET /api/users/me/pda-settings`. La page reste montée sous le voile :
  même personne = on reprend, autre personne = rechargement complet sur `/pda`.
- ⚠️ Le lecteur du verrou écoute `keydown` en **capture sur `window` et arrête la touche** : sinon
  le badge scanné partait aussi au lecteur de la page dessous (le Picking l'aurait pris pour un article).
- `PdaSignIn` est dans le socle (via `Login`) : n'y importer ni `pickingUi` ni la caméra en dur.
- **Postes de préparation** (même mécanisme, `StationLock` dans `App.jsx`) : ordinateur marqué par la
  case de `/settings` → Gestion utilisateurs, gardée dans CE navigateur (`yv.station`). Délai
  `station_idle_minutes` (défaut 10). Tous les onglets se verrouillent ensemble (`storage`) ; au
  déverrouillage chacun **reste sur sa page**, seul l'utilisateur change. Connexion sur un poste =
  `device: 'station'` → fermée à 19h30. Bureaux personnels jamais marqués : rien n'y change.
- ⚠️ Pour que le changement de personne soit sûr, **chaque appel vers notre API part avec la session en
  cours** (`main.jsx` remplace un `Bearer` posé à la main s'il diffère du jeton de localStorage), et
  `AuthContext` suit la session des autres onglets : une déconnexion dans un onglet déconnecte les autres.

### Client ayant été malhonnête (fiche client — 02/11/2026)

- Signalé depuis `/customers/:id` (droit `tickets` en écriture), motif libre :
  `customer_dishonest_flags` (retirer = `removed_at`, jamais DELETE).
- Ses commandes **futures** (payées, > 0 €, créées après le signalement) sont reconnues même
  sous un autre compte : même compte > email > téléphone (9 derniers chiffres) > nom et prénom
  (`utils/customerIdentity`). Le nom donne des homonymes : le critère est toujours affiché.
- Picking : **hors des règles tant que le client est signalé**, ticket fermé ou non (choix
  Pierre), vague manuelle possible. Recalculé à chaque lecture (`dishonestCustomerModel.matchOrders`),
  jamais lu depuis `dishonest_orders`.
- **Blocage automatique PAR TÉLÉPHONE, au cas par cas** (09/11/2026) : case sur le bandeau de la fiche
  client (`customer_dishonest_flags.auto_block`, PATCH `/api/customers/:id/dishonest-flag`). Cochée, le
  cron `dishonestOrderService` (*/5) bloque (`pickingModel.blockIfNotBlocked`, sans auteur, ne réécrit
  jamais un blocage manuel) toute commande portant **un de ses téléphones** (`autoBlockMatch`, 9 derniers
  chiffres), quel que soit le compte ou l'email — **seul le téléphone compte** (choix Pierre). Déjà
  étiquetée : pas bloquée. Traitée une seule fois : la débloquer à la main la libère pour de bon.
  Puis **un mail d'alerte à contact@ par passage** (quota Mailgun), retenté 24 h
  (`dishonest_orders.alert_sent_at / alert_error`). Non cochée : rien ne change (hors règles + ticket).
- ⚠️ `activeFlags` lit `auto_block` : la migration `add_dishonest_orders_block_alert.sql` passe AVANT
  le code, sinon Picking, Packing et SAV perdent la reconnaissance des clients signalés.
- ⚠️ **Seules les commandes créées APRÈS le signalement** sont reconnues : celles passées juste avant
  (Mary Obeun, 4 comptes PayPal entre 16h01 et 16h50, signalée à 17h01) se bloquent à la main.
- SAV : `ticket.dishonest` (liste et détail, `matchTickets`) → puce « Client malhonnête » dans la liste,
  bandeau dans le panneau client. Tout ce que le ticket sait compte (compte, email, tél., nom du ticket
  ET de sa commande), sans condition de date.

### Prélèvements au stock du site par Castelnau (EMC → EMC2, 10/11/2026)

La boutique de Castelnau (EMC2, `warehouse_id` 2) prend des produits au stock du site (EMC), juste derrière.
Avant : sortie BMS par PDA « Vente boutique » (toujours Castelnau, ~1 800 pièces/mois, quand on y pense),
jamais d'entrée dans Nextore → stocks négatifs, et ~400 pièces/mois encaissées en **article libre**
(Nextore `13027` « Produit non cree », prix catalogue 100 000 € exprès : le vrai prix est `unit_price`,
jamais `real_unit_price`). Refacturation EMC → EMC2 de fin d'année faite au jugé.

- **Une ligne `boutique_prelevements` = la refacturation**, au **coût d'achat du JOUR** figé
  (`services/costAtDate.js` : PMP FIFO à la date, même calcul que la valeur de stock aux dates passées ; à la date
  du jour il retombe sur `computed_cost`, vérifié le 10/11/2026), plus deux étapes en file (`prelevementPushService`, cron
  `* 7-21`) : `site_status` (sortie du stock du site) et `nx_status` (entrée Nextore `PUT /stocks` en delta).
  Discipline d'`inventoryPushService` : `sending` avant l'appel, « VÉRIFIEZ » si réponse incertaine.
- **Rien ne bloque le vendeur** : le prélèvement s'enregistre toujours ; sans produit caisse, `nx_status = waiting`
  jusqu'au rattachement ou à la création. **Seule exception : la pièce non disponible au site** — l'écran montre le
  stock du site en direct (`siteStock.readSiteStock` : disponible = hors réservé par les commandes internet en cours,
  moins les prélèvements pas encore sortis) et `record` refuse (409) au-delà. Stock illisible (panne BMS) = on laisse passer.
- **Le stock du site passe par `services/siteStock.js` seul** (BMS aujourd'hui, mouvement de sortie
  `miscellaneous`). À la sortie de BMS, ne changer que ce fichier (→ `stock/adjust` de youvape-logistique).
- **Produit caisse** : lien `boutique_site_links` (manuel ou créé par l'app), sinon UN produit Nextore partageant
  un code-barres (`nextore_product_barcodes`, réécrite à chaque synchro catalogue : ne jamais y ranger un lien).
  Rattacher ajoute les codes-barres du site à la fiche Nextore (`PUT /products`, champ `barcode` séparé par `;`) :
  sans eux la caisse ne reconnaît pas le produit au scan → article libre.
- **Création de fiche Nextore** (`POST /products`) : nom du site, prix = `regular_price` (sans remise WDR ni promo,
  décision Maxime), `cost` HT, TVA code `4` (20 %), catégorie choisie, `link_code` = `wp_product_id`. La réponse
  n'étant pas documentée, l'id est relu au catalogue par code-barres.
- **PDA › Produit › « Vente boutique » est SUPPRIMÉ** (10/11/2026, décision Maxime) : un seul geste,
  « Prélèvement boutique » (PDA ou écran), sinon une même pièce pouvait être comptée deux fois. Ne pas le remettre.
  Son historique (`pda_product_log.reason = 'vente_boutique'`) est repris par `scripts/backfillPrelevementsPda.js
  [--apply]` (`origin = 'pda'`, `nx_status = 'skipped'`, coût FIFO du jour du mouvement).
  Règle : **celui qui sort la pièce du stock du site la scanne, une fois** ; la vente en caisse ne touche que le
  stock boutique. L'écran avertit (sans bloquer) si le produit a été prélevé par une AUTRE personne dans les
  2 dernières heures (24 h et tout le monde : l'alerte sonnait à chaque booster).
- **Annuler un prélèvement** (13/11/2026, client qui change d'avis : la pièce retourne au site) : bouton « Annuler »
  de l'historique, `POST …/prelevements/:id/cancel`, règles pures `prelevementRules.cancelPlan`. Étape déjà faite →
  écriture **inverse** en file (`site_undo` = mouvement d'ENTRÉE BMS, `nx_undo` = `PUT /stocks` en delta négatif) ;
  étape pas encore partie (`queued`, `waiting`, erreur nette) → statut `cancelled`, rien n'est envoyé. **Refusé** si
  une étape est en `sending` ou en erreur « VÉRIFIEZ » (on ne sait pas si elle est passée). `cancelled_at` = hors
  refacturation (export) et hors garde-fou « déjà prélevé ». La ligne n'est jamais supprimée. Lignes `origin = 'pda'`
  (reprise) non annulables. Migration `add_boutique_prelevements_cancel.sql` AVANT le code.
  **Seulement si rien n'est vendu en caisse** (`rules.allocateSales`) : chaque vente Nextore du produit caisse consomme
  les prélèvements du plus ancien au plus récent, ceux faits jusqu'à **30 min après** elle (vendeur qui encaisse avant
  de scanner) ; le stock propre de la boutique est ignoré exprès (doute = vendu). Ventes : `nextore_sales` jusqu'au jour
  de la dernière synchro (23h40), **Nextore en direct** ensuite (cache 1 min pour la liste, relu sans cache à
  l'annulation). ⚠️ Un jour sans vente, `GET /sale_items` répond `false`, pas `[]`. Ventes illisibles = pas d'annulation.
  Mesuré le 13/11/2026 : 30 prélèvements sur 32 retrouvent leur vente, en général 1 à 3 min après.
- Écran : `/boutique/castelnau/prelevements` et `/pda/prelevement` (même composant `PrelevementsTab.jsx`), export
  CSV « refacturation » (mois, catégorie, marque, coût, prix site). **Vendeurs de Castelnau = utilisateurs du PDA** :
  les routes acceptent le droit `picking` en plus de `boutique-cast` (`prelevementPerm`, nextoreRoutes).
- Tests : `tests/prelevement.test.js`.

### Transferts de stock site ↔ boutiques (app `/transferts`, 27/11/2026)

Le site donne aux boutiques (surtout Montpellier), les boutiques donnent au site. Droit `transferts`.
Code : `stockTransferModel.js`, `services/transferPushService.js` (cron `* 7-21`), règles pures
`services/transferRules.js` (`tests/stockTransfer.test.js`), `pages/TransfertsApp.jsx`.

- **Brouillon** (rien ne bouge) → **Envoyer** : contrôles d'abord (fiche caisse, conversion, stock libre à
  l'origine, coût connu), un seul problème et rien ne part. Puis le stock **SORT tout de suite** de l'origine
  (file, `sending` posé avant l'appel, « VÉRIFIEZ » si incertain) et une commande « en attente de réception »
  est créée. Le stock **n'ENTRE qu'à la validation de la réception**, là où elle se fait déjà.
- **Site → boutique** : sortie BMS (`siteStock.removeFromSite`) ; commande boutique `source = 'transfert'`,
  fournisseur Nextore **SARL EMC (33342) pour les deux boutiques**, réf. `TRF-<id>`, reçue dans Boutique ›
  Commandes (achat REÇU Nextore). Elle ne se modifie ni ne se supprime dans l'app Boutique.
- **Boutique → site** : sortie Nextore en delta, jugée sur le stock relu (comme le mouvement du PDA boutique) ;
  commande d'achat BMS chez **YouVape Montpelliier (39) / YouVape Castelnau (38)** (décision Pierre), reçue dans
  l'app Réception. **Pas d'envoi partiel** : un produit absent de BMS laisse la commande en erreur, à créer
  dans BMS puis « Réessayer » (sinon la pièce sortie de la boutique ne rentrerait jamais).
- **Coût = TOUJOURS celui du site** (PMP FIFO du jour de l'envoi, `costAtDate`), figé sur la ligne : c'est la
  refacturation (export CSV). La pièce boutique vaut coût site × articles ÷ pièces.
- **Quantités dans l'unité de l'ORIGINE** : articles du site (site → boutique), pièces boutique (boutique → site).
  Résistance « Pack N » au site = N pièces boutique ; une sortie boutique doit tomber sur un nombre entier de packs.
- Pivot = **produit du site** ; fiche caisse comme les prélèvements (`boutique_site_links`, sinon code-barres
  unique). Sans fiche caisse : ligne refusée, à rattacher / créer dans Boutique › Catalogue caisse.
- Écart à la réception = **comme une commande classique** (motifs boutique, réception BMS). Un transfert envoyé
  ne s'annule pas dans l'app (lot 1). La réception se lit sur la commande, jamais recopiée.
- Le Prélèvement boutique de Castelnau reste à part, inchangé.
- Migration `add_stock_transfers.sql` AVANT le code (élargit aussi `boutique_orders_source_check`).

### Boutiques sur le PDA : comptage à plusieurs (23/11/2026)

Section « Boutiques » de l'accueil `/pda` (au-dessus du Diagnostic) : une tuile par boutique,
**ouverte par le seul droit de la boutique** (`boutique-mtp` / `boutique-cast`, jamais `picking`),
`pages/PdaBoutique.jsx` (`/pda/boutique/:shop[/:app]`). Le « Prélèvement boutique » reste une app à part.
Lot 1 = Comptage (`ComptageTab` en mode `pda`) ; lots suivants : Réception, Fiche produit. Pas d'étiquettes.

- **Verrou par PERSONNE** (`nextore_comptage_items.counted_by`, email) : dès sa 1re quantité, un produit
  appartient à qui l'a compté ; les autres le voient grisé « Compté par Franck » et le serveur les refuse
  (409 `LOCKED`, contrôlé dans l'upsert lui-même : deux scans simultanés, un seul gagne). Même règle au PC.
- **Un produit envoyé dans Nextore ne se recompte plus** (409 `ALREADY_PUSHED`). Avant, le recompter changeait
  `counted_qty` sans jamais le renvoyer, en silence.
- PDA : « Envoyer mes produits » = validation partielle **des seuls produits de la personne** (`mine`,
  `onlyBy`) — jamais le produit d'un autre à moitié compté. Validation finale, abandon, liste manuelle : PC.
- **« Libérer »** (PC, `POST …/comptage/:id/release`) : verrou retiré, quantité gardée. L'envoi libère aussi.
- Le PC prévient avant d'envoyer des produits encore en cours chez quelqu'un d'autre.
- Migration `add_nextore_comptage_lock.sql` AVANT le code.

**Lot 2 = Réception** (24/11/2026, `CommandesTab` en mode `pda`, vue en cartes) : le PDA reçoit **et valide**
(motifs compris, choix Pierre). Créer, modifier, supprimer une commande et abandonner TOUTE une réception : PC. Le PDA a **« Abandonner mes lignes »**
(27/11/2026) : les seules lignes de la personne, non envoyées, remises à 0 donc libérées ; la réception continue.
- Le comptage d'une ligne s'envoie en **valeur absolue** : deux appareils sur la même ligne s'écrasaient.
  D'où le même verrou par personne (`boutique_reception_counts.counted_by`, contrôlé dans l'upsert de
  `boutiqueOrderModel.setCount`, 409 `LOCKED`). **Remettre la ligne à 0 la libère** ; « Libérer » au PC
  (`POST …/reception/sessions/:id/counts/:itemId/release`) garde la quantité.
- La validation porte sur toute la réception (un seul achat Nextore) : la fenêtre signale les lignes encore
  en cours chez quelqu'un d'autre, validées avec leur quantité du moment.
- Relecture toutes les 15 s, **jamais pendant une écriture** (`pending`, `writeSeq`) : une relecture partie
  avant une écriture remettrait le compteur en arrière, et l'écriture suivante enverrait ce total faux.
- Migration `add_boutique_reception_count_lock.sql` AVANT le code.
- **« Envoyer mes lignes »** (25/11/2026, `boutiqueOrderModel.sendMine`) : achat reçu Nextore des **seules lignes
  de la personne**, sans motif (référence `-R2`, `-R3`…). Ces lignes deviennent une réception validée à part
  (historique) et restent marquées `sent` dans la réception en cours : **elles ne se recomptent plus** (409
  `ALREADY_SENT`), sinon les pièces déjà en stock entreraient deux fois. Avant, « Valider » envoyait la réception
  entière, lignes des autres comprises, et faisait choisir leurs motifs. « Valider la réception » reste le geste de fin.
- Pendant un envoi partiel, la réception est en `sending` (comptages refusés quelques secondes, 409 `SENDING`)
  et `sending_only_by` dit à qui sont les lignes : un envoi interrompu ne se reprend que pour elles.
  Migration `add_boutique_reception_send_mine.sql` AVANT le code.

**Lot 3 = Produit** (26/11/2026, `PdaProduitBoutique.jsx`, `boutiqueProductPdaModel.js`, routes `…/pda/products/:id`) :
scan ou recherche → fiche de l'onglet Produits + stock **lu en direct** dans Nextore, ventes 30 j / 90 j / 1 an /
total (base de ventes depuis le 01/12/2023), arrivages (nos commandes ouvertes + achats « en attente » Nextore,
comme « En commande » des Besoins), derniers mouvements.
- **Mouvement de stock** : motifs du PDA du site (Ajustement entrée/sortie, Défectueux sortie) + « Pour site » et
  « DLUO » (sortie, 26/11/2026 ; « Pour site » sort la pièce de la boutique, n'entre rien au site), sortie refusée
  au-delà du stock relu en direct. `PUT /stocks` en delta, une ligne `boutique_stock_moves` posée en `sending`
  AVANT l'appel. **Un échec se juge en relisant le stock** : inchangé = `error` (rien n'est passé), avant +
  mouvement = `sent`, autre = `uncertain` (« VÉRIFIEZ dans Nextore », jamais renvoyé seul).
- Migration `add_boutique_stock_moves.sql` AVANT le code.

### Catalogue caisse : produits du site → Nextore (10/11/2026)

`nextoreCatalogSyncService`, cron `20 8-20 * * *`, **éteint tant que `app_config.nextore_autocreate_since`
n'existe pas**. Simulation sans écriture : `run({ dryRun: true, since: 'YYYY-MM-DD' })`. Décisions Maxime :
création à la **1re réception** (pas à la publication), existants **jamais créés seuls** (liste « absent »),
prix **aligné sur `regular_price`** (prix normal, la remise WDR est exclue web).

- Paire (produit du site, fiche caisse) = `boutique_site_links`, sinon UNE fiche par code-barres.
- **Nouveau produit** (1re réception ≥ la date) sans fiche : liste « doublon » si une fiche a un **nom identique**
  (`catalogSyncRules.isSameName` : mêmes mots hors marque et « pod »), « categorie » si la catégorie apprise des paires
  n'est pas sûre (≥ 90 % et ≥ 10 paires), « sans_ean » sans code-barres ; sinon **créé** (`createInNextore`).
  ⚠️ Un score de ressemblance ne suffit PAS pour un doublon : simulation du 10/11, 19 alertes dont 11 fausses
  (« Falcon Mini Strawberry Watermelon » ≠ « Falcon Mini Watermelon »). La règle stricte : 8 alertes, 8 vraies.
- **Catégorie apprise** (`categoryStats` → `rules.pickCategory`) : catégories caisse temporaires jamais apprises
  (`TEMP_NX_CATEGORIES` : Black Friday, Kit Kiwi, Test, Zzzz… — 45 pods en « Black Friday » le 02/12/2026). **Pods
  imposés en POD** (`FORCED_CATEGORIES`, 02/12/2026) sauf nom commençant par « Kit » : l'équipe range les « Kit Pod … »
  en KIT INTEGRE / ACCU, les pods n'atteignaient jamais 90 % (89 %) et aucun n'était créé (Pod Vast 10ml).
- **Codes-barres** du site ajoutés à la fiche liée (jamais retirés) ; un code déjà sur une AUTRE fiche → « ean_conflit ».
  Un code du site sur plusieurs fiches → « ean_multiple » (doublons déjà présents dans Nextore).
- ⚠️ **Alignement des prix COUPÉ depuis le 12/11/2026** (Maxime : plus aucun prix caisse modifié à cause du site ;
  les 282 changements du 10/11 ont tous été annulés, vérifié fiche par fiche dans Nextore). Seules les fiches CRÉÉES
  prennent le prix normal du site. Rallumage : `app_config.nextore_price_sync = 'on'` (ne pas le faire sans lui).
- **Nom des fiches créées** (19/11/2026, `prelevementRules.nextoreName`) : à la façon de l'équipe, MAJUSCULES sans
  accents, « PRODUIT - SOUS-MARQUE (sinon marque) - VARIANTE » ; 50 ml + booster → « PACK … 60ML », e-liquide en taux
  sans contenance → « … 10ML », sel → « … SALT 10ML ». Avant, le nom du site seul (« Pastèque Cerise Extra Frais 50ml ») :
  introuvable en tapant « Bad Bunniz », les 6 fiches ont été recréées à la main le 17/11 avec les mêmes codes-barres.
  La marque n'est jamais retirée du nom (« Gorilla Kong » de Gorilla resterait « KONG »).
- **Sous-catégorie** (27/11/2026, `catalogSyncRules.pickSubcategory`) : envoyée à la création (`subcategory_id`).
  E-LIQUIDES → Salt (sel de nicotine du site), CBD, sinon contenance lue dans le nom (10 / 50 — pack 60 ml compris —
  / 100 / 200 ml) ; AROMES → 10 / 20 / 30 / 60 ml ; BOX/KIT ACCU → 1 accu / 2 accus par l'attribut WC
  `pa_types-de-batteries` (Simple / Double accu) ; CARTOUCHES → PREREMPLIE (catégorie site « Pré-remplies »),
  sinon Vide / Resistance par le nom (« vide », « Ω », « intégrée ») puis `pa_resistances-compatibles` (→ Vide) /
  `pa_valeur-de-resistance` (→ Resistance), rien si illisible (`cartridgeKind`) ; ailleurs rien. « Batterie intégrée » **change la catégorie** en
  BOX/KIT INTEGRE (`refineCategoryName`, jamais box ↔ kit). Avant, aucune : ~850 liquides en « E-LIQUIDES »
  seul. Rattrapage : `scripts/backfillNextoreSubcategories.js [--apply]`.
- **Marque** : champ Nextore `cf1` (texte libre, pas de liste à créer), écrit à la création par `pickBrand`
  (orthographe Nextore reprise). Les 2 166 fiches créées le 10/11 sans marque : `scripts/backfillNextoreBrands.js`.
- **Prix** (quand l'alignement est actif) : `boutique_nx_sync.price_pushed` = dernier prix du site aligné. 1re comparaison avec écart → « prix »
  (Aligner / Garder = `price_locked`) ; ensuite un changement du prix du site est envoyé seul. Résistances au pack exclues.
- Écran Boutique › Catalogue caisse (`CatalogueTab.jsx`), « Rattacher les N » pour les noms identiques (`link-same`).
- ⚠️ `isSameName` exige aussi des **marques compatibles** (marque caisse ou nom caisse ↔ marque/sous-marque du site,
  une lettre d'écart tolérée) et compte les **mots répétés** : relecture du 10/11, 5 fausses paires sur 81
  (Don Cristo / Dotmod, LE M Roykin / Liquideo, Feelin / Feelin 2…).
- **Résistances jamais créées depuis le site** (`isResistance` : « Pack N Résistances… » ou catégorie RESISTANCES) :
  pack sur le site, unité en boutique (décision Maxime, laissées de côté). Les « Pack 10 Coils » et cartouches
  à résistance intégrée, eux, se créent.
- **Étiquettes à refaire** (`boutique_price_labels`) : tout prix changé dans la caisse par `pushPrice` (aligné à la main
  ou auto) ; « faite » cochée séparément par boutique (`done_mtp_at`, `done_cast_at`). Onglet « Étiquettes à refaire ».
  « Ancien prix » (`revertLabel`) remet l'ancien prix en caisse et **fige** le prix (`price_locked`) ; refuse si le prix
  caisse a bougé depuis. Étiquette déjà refaite quelque part → nouvelle ligne `source = 'reverted'`.
- **« Pas le même »** (`prelevementModel.unlink`) défait un rattachement MANUEL : lien supprimé, codes-barres du produit
  retirés de la fiche caisse, état de prix oublié, retour en « absent ». Audit du 10/11 : 4 faux (cartouches Gorilla X
  sur fiches puff, Box sur Kit) défaits ; 5 puffs « sans nicotine » liées aux fiches 20 mg laissées à Maxime.
- **Création en masse** (« Créer tous », `createAllAbsent`) des existants absents restants, le 10/11/2026 : 2 137 fiches.
  `createInNextore({ quiet })` ne relit ni le stock BMS ni le catalogue : `POST /products` renvoie la fiche (id compris),
  rangée directement dans `nextore_products`.
- Tests : `tests/catalogSync.test.js` (cas réels de la simulation).

### Réception fournisseur du site à plusieurs (PDA + PC, 03/12/2026)

PDA › Réception (`/pda/reception`, droit `reception`) et l'écran PC partagent le MÊME comptage
(`components/reception/ReceptionCounting.jsx`, `pda` = cartes). Décisions Pierre : deux personnes peuvent
compter le même produit, **validation au PC seulement**, « Envoyer mes lignes » gardé.

- **Une part par personne** (`reception_count_parts`, réception × ligne × personne), écrite en valeur absolue
  par son seul auteur : deux appareils ne s'écrasent plus (avant, l'écran PC écrasait en silence un autre écran
  ouvert sur la même commande). `reception_counts.units_counted` = total = somme des parts, même transaction.
  L'écran saisit le TOTAL de la ligne (ma part = total − les autres) ; relecture toutes les 15 s, jamais pendant
  une écriture. Le PC peut corriger la part d'un autre (`user_id`).
- **« Envoyer mes lignes »** (`envoyerParts`) : mes pièces non envoyées entrent au stock du site TOUT DE SUITE.
  `reception_stock_moves` posé en `sending` AVANT l'appel, `movementId = rcpt-mv-<id>` : renvoyé à l'identique
  (« already » côté site), `units_received` n'avance qu'au passage en `sent` (`marquerEntre`, une seule fois).
  Une part ne descend jamais sous `units_sent` (409 `ALREADY_SENT`). Sans BMS seulement.
- **Validation (PC)** : envoie le reste par le même chemin, puis motifs / clôture / mail. Manquant et surplus se
  jugent sur ce qui restait **à l'ouverture** de la réception (reçu − envoyé pendant la session), sinon une ligne
  envoyée passerait en surplus. Article ajouté à la réception : attendu = compté, `qty_ordered` aligné.
- Code scanné connu chez nous mais absent du bon → pop-up « Ajouter et compter » (`addLine` avec `count`).
- Emplacement (PDA) : aucun → « Ajouter emplacement » ; stock à 0 → « Emplacement théorique » + « Modifier »
  (même règle que PDA › Produit, `pdaProductModel.setLocation`).
- Une commande garde sa place dans la liste tant qu'une réception y est ouverte (tout envoyé, reste la validation).
- Migration `add_reception_count_parts.sql` AVANT le code (reprend les comptages ouverts).

### Catégorie d'un produit : `categoryMapService` fait autorité (27/11/2026)

`products.category` / `sub_category` = UNE catégorie par produit (parent / terme). yousync prend la
1re **par nom** et ne suit pas les renommages : 1 324 lignes portaient d'anciens noms le 27/11/2026
(rattrapées, sauvegarde `products_category_backup_20261127`). Comme pour les marques, la correction
vit dans le backend (l'agence écrase le plugin).

- Choix (`categoryRules.pickCategory`, testé) : **catégorie principale Yoast**, lue dans le permalien
  (`/produit/<parent>/<terme>/…`) ; sinon le terme le plus profond, Sels avant 10 ml, puis le nom.
  DLUO / promo / prix cassé / Non classé seulement si le produit n'a rien d'autre.
- Cron `40 * * * *` : relit le site (wc/v3, brouillons compris), réécrit `wp_product_category_map`
  et réaligne `products` (déclinaisons = leur parent). À l'ingestion, `applyCategoryMap` remplace la
  valeur de yousync. Simulation : `refreshCategoryMap({ dryRun: true })`.
- Noms **bruts** (« Box &amp; Mods »), comme yousync. **« DLUO » = l'ancien « Non classé »** (id 15,
  slug `non-classe`), catégorie par défaut de WooCommerce : un produit sans catégorie y tombe.
- Un produit peut être dans deux catégories sur le site (sels de nicotine ET 10 ml) : nos stats ne le
  comptent qu'une fois, dans sa principale. Metorik, lui, le compte dans chacune.

### Doutes sur une table/colonne
Introspecter avec `\d+ nom_table` plutôt qu'inventer.

### Modifier le plugin yousync
**Lire `yousync/AVANT-DE-MODIFIER.md` avant toute mise à jour du module.**

`git push` ne met PAS à jour la prod : le plugin tourne sur un hébergement
Plesk séparé déployé par Deployer (`current -> releases/N`) à partir du repo
du site, géré côté agence. Toute modif déposée à la main y est effacée au
déploiement suivant — c'est déjà arrivé (correctif posé le 03/08/2026, effacé
le 05/08).

**Yousync 2.0.0 : polling seul, file dans une table du site, zéro perte.**
En prod depuis le 03/11/2026 (release agence 208). Le backend parle encore v1 et v2
(`rest_no_route` en v2 = il reste en v1) : c'est le retour arrière si l'agence remet la 1.4.2. Ne jamais réintroduire d'expiration, de lecture
suivie d'une réécriture, ni d'ack par (type, id) : c'est ce qui perdait des commandes.

Conserver le correctif marques parent/enfant de `get_product()`, et
`backend/src/services/brandMapService.js`.

**Déclinaison orpheline** (06/11/2026) : après une duplication de produit variable dont les
déclinaisons copiées sont remplacées, les anciennes restent dans WordPress, détachées de leur parent
(fiche illisible, l'API WC plante dessus en 503). Un événement produit en échec n'alerte plus si le
site le confirme : `GET wc/v3/products/<parent>/variations/<id>` → 404 JSON
`woocommerce_rest_product_variation_invalid_id` (`wcSyncService.isOrphanVariation`). La fiche est
alors marquée supprimée et l'événement acquitté. Page HTML, délai, 200 : alerte comme avant.
Nettoyage côté site : WooCommerce → État → Outils → « Supprimer les variations orphelines ».

### Rattrapage des commandes (`orderReconcileService`, 30/10/2026)

Compare le site et notre base toutes les 15 min (3 h) et à 4h40 (5 jours), réimporte et alerte.
Ne dépend pas de BMS, contrairement à `importMissingBmsOrders`, gardé tant que BMS tourne.
Comparer le statut ET la date : une commande peut changer de statut à date identique.
Repli sur `wc/v3/orders` si la route du plugin ne répond pas, **bridé** car elle charge chaque
commande côté site. `orders.post_status` n'est écrit que par la synchro : ne pas changer ça sans
revoir le rattrapage, qui le remettrait à la valeur du site.

### Contrôle financier base ↔ WooCommerce (`financeReconcileService`, 01/12/2026)

Cron `20 5 * * *` : les 30 derniers jours (jusqu'à la veille), commande par commande, comparés à
**WooCommerce Analytics** (`wc-analytics/reports/orders` : présence, statut, total TTC, TVA = TTC − `net_total`
− port HT) et remboursement par remboursement (`wc/v3/refunds`). Écart → `wcOrderImportService.importOrder` +
`refundLinesService.syncOrder(withRefunds)`, alerte mail, trace `app_config.finance_reconcile_last`.
400 réparations par nuit au plus. Constat seul : `run({ repair: false })`.

- Né de la réconciliation du 01/12/2026 : 1 044 commandes du 23-31/07/2025 et 76 du 16-18/02/2026
  absentes, 78 avoirs nov. 2025–févr. 2026 absents, 1 553 commandes aux lignes produit incomplètes
  (août 2025 → mars 2026). `orderReconcileService` ne voyait ni les lignes incomplètes, ni un avoir
  perdu sur une commande à jour, et ne remonte que 5 jours.
- **Metorik n'est plus accessible** : la référence du CA est WC Analytics (`reports/revenue/stats`,
  HT = `total_sales − taxes`). Après rattrapage : écart < 200 €/mois de janv. 2025 à nov. 2026, dû aux
  commandes à cheval sur deux mois (date de paiement).
- Tests : `tests/financeReconcile.test.js` (cas réels).
- **Bandeau de la Déclaration comptable** (`verifyPeriod`, appelé par `POST /financier/comptable`) : totaux comparés
  EN DIRECT à `reports/revenue/stats` ; vert ≤ 200 € HT d'écart, orange si le contrôle de nuit n'a pas couvert la fin
  de la période, rouge au-delà ou si WC ne répond pas. Repris dans le PDF. Ne jamais afficher le chiffre sans lui.

### Frontend : un fichier par écran, bandeau de version par bloc (23/10/2026)

- Chaque écran se déclare dans `App.jsx` par `page('<bloc>', () => import('./pages/…'))`
  (`utils/lazyPage.js`), le **bloc** étant le premier segment de l'adresse (`/pda/picking` → `pda`).
  Le bandeau « nouvelle version » (`VersionWatcher`) ne s'affiche que si le **socle** (main.jsx,
  App.jsx et leurs imports) ou le **bloc affiché** a changé : empreintes calculées au build par
  `frontend/vite-plugin-app-versions.js` et inscrites dans `index.html`. Le build échoue si un
  écran est importé en dur ou si un bloc ne correspond à aucune adresse.
- Le chunk `socle` (`socleChunk`, manualChunks) est indispensable : sans lui, un mot changé dans
  Tableau renommait les 110 fichiers du build.
- ⚠️ **CSS global** : une feuille importée par un seul écran ne se charge plus qu'avec lui.
  `SettingsApp.css` et `PurchasesApp.css` définissent des classes globales (`.btn`, `.tab-button`,
  `.alert`…) : elles sont importées dans `main.jsx`. Une nouvelle feuille globale va au même endroit.

---

## Connexion VPS

- **Alias SSH** : `youvape` (configuré dans `~/.ssh/config`)
- **IP** : 54.37.156.233
- **User** : ubuntu
- **Clé** : `~/.ssh/id_ed25519`

---

## Sécurité

### Authentification des routes API
La plupart des routeurs de données (`stats, customers, products, orders, brands,
categories, analysis, reports, shipping, payment, tariffs, transporteurs,
competitors, chronopost, colissimo, lettre-suivie, mondial-relay`) sont protégés
par `authMiddleware` (JWT) **au point de montage dans `server.js`**
(`app.use('/api/x', authMiddleware, xRoutes)`). Le front attache le token à
**chaque** requête via un intercepteur axios global (`main.jsx`) — donc tout
nouvel appel de lecture est authentifié sans effort. Les appels `fetch()`
(hors axios) doivent poser le header à la main.

**Routeurs volontairement NON couverts par le JWT utilisateur** (ne pas casser) :
- `/api/auth` (login public)
- `/api/client-sav` (a son propre middleware `CLIENT_SAV_SECRET`)
- routeurs déjà auto-authentifiés (`reviews, rewards, emails, users, settings,
  purchases, packing, laposte, preferences, financier, sav`)

**SAV (`/api/sav`)** : n'était PAS protégé avant le 07/10/2026 (3 107 tickets lisibles
sans connexion). Désormais toute route exige le droit `tickets` (lecture ou écriture,
cf. `savRoutes.js`), sauf les webhooks (secrets dédiés) et `/attachments/…` — voulu :
nom en UUID indevinable, lu sans session par des `<img>`, l'espace client WP et les
emails. Les flux SSE (`EventSource`, sans en-tête possible) passent par un jeton de
flux de 2 min (`POST /api/sav/stream-token`, `scope: 'sav-stream'`) ouvert par
`openSavStream` ; `authMiddleware` refuse tout jeton portant un `scope`. Les `fetch`
vers `/api/` reçoivent le jeton par l'intercepteur de `main.jsx`.

**Règle** : tout nouveau routeur exposant des données doit être monté avec
`authMiddleware` dans `server.js`, sauf s'il est appelé par un système externe
(alors : secret dédié).

**Ingestion WooCommerce : polling seul, depuis le 30/10/2026.** `/api/sync`, `/api/woo-sync` et
`/api/webhook` n'existent plus : notre serveur va chercher, le site n'envoie rien. Rien d'extérieur
ne peut écrire dans `orders` ou `products`. Ne pas rouvrir de route d'ingestion.

**Jeton yousync** : dans `app_config.wc_sync_wp_token`, renouvelable depuis `/settings` (admin),
jamais renvoyé au front. Le site n'en garde qu'une empreinte. Voir `yousync/AVANT-DE-MODIFIER.md` §5.

**`app_config` mélange réglages et secrets** (SMTP, Zendesk, La Poste, jetons) : aucune route ne
le renvoie en entier. `/api/settings` est réservé aux admins et limité à une **liste fermée**
(`EXPOSED_SETTINGS`). `/api/reviews/config` et `/api/rewards/config` ne rendent aucun secret
(`api_key_set`, `consumer_secret_set`) ; un champ vide à l'enregistrement conserve la valeur.
Avant le 30/10/2026, tout compte connecté lisait tout et pouvait réécrire `wc_sync_wp_url`.

**Ports** : `3000` et `5432` sont liés à `127.0.0.1` dans `docker-compose.yml` depuis le 30/10/2026.
Docker contourne ufw : un port publié sur `0.0.0.0` est ouvert à Internet, quoi que dise le pare-feu.

**Appels vers le site** : certificat toujours vérifié. Jamais `rejectUnauthorized: false`.
Si le certificat pose problème, on diagnostique, on ne rouvre pas.

**Un 200 n'est pas une preuve** : Cloudflare est devant le site, une page HTML de pare-feu répond
200. Contrôler la forme de toute réponse, comme `yousyncClient`.

## Bugs corrigés — historique

### 2026-10-30 — yousync 2.0.0 : polling seul, droits, zéro perte
**Fichiers** : `yousync/`, `wcSyncService.js`, `yousyncClient.js`, `yousyncTokenService.js`,
`orderReconcileService.js`, `utils/yousyncPayload.js`, `settingsRoutes.js`, `rewardsController.js`,
`reviewsController.js`, `SettingsApp.jsx`, `tests/yousync*`, `tests/orderReconcile.test.js`

- **Droits** : tout compte connecté lisait tout `app_config` et réécrivait n'importe quelle clé.
  Même fuite par `GET /api/reviews/config`. Clés WooCommerce renvoyées par `/api/rewards/*`.
- **Pertes** : `queue.json` lu puis réécrit sans verrou, ack par (type, id) qui effaçait une
  modification arrivée entre-temps, `GET /queue` qui sautait un objet disparu. Mesuré sur 72 h :
  0 commande manquante, 3 statuts faux sur 1059 (1272317 restée `processing` ici).
- **Panne silencieuse** : un 200 sans `success` (page HTML du pare-feu) passait pour une file vide.
- **Écritures à moitié** : `processOrder` en plusieurs requêtes sans transaction.
- **TVA des remboursements** : `processRefund` ignorait `order_tax` envoyé par le plugin (32/32
  NULL sur 30 jours). Écrite depuis ce jour, l'historique n'est pas repris.
- **Non-régression** : `npm test` côté backend, `backend/tests/yousync-plugin/run.sh` pour la
  file du plugin (conteneur PHP jetable, à la main : pas de PHP sur le Mac).

### 2026-09-29 — Commander et réceptionner sans ouvrir BMS (`eaba186` → `34cbef8`)
**Fichiers** : `purchaseOrderModel.js`, `receptionSessionModel.js`, `receptionController.js`,
`orderLifecycleModel.js`, `purchasesController.js`, `CreateOrderPage.jsx`, `ReceptionApp.jsx`,
`OrdersTab.jsx`, `tests/bmsPayload.test.js`

Le cycle complet — commander, recevoir, contrôler la facture — depuis l'app. Les règles
établies sont dans « Commandes d'achat : la sémantique BMS » ci-dessus ; ici les pièges.

- **Un troisième chemin vers une commande**. Il en existait deux (besoins calculés, import
  PDF) et aucun ne convenait pour commander deux références précises. `NeedsTab` V1 ne
  contenait d'ailleurs aucun `axios.post` : il ne savait pas créer de commande.
- **La recherche produits n'est PAS restreinte au fournisseur choisi** (`all_suppliers=1`).
  Restreindre est un bon réflexe pour compléter une commande, un mauvais pour en créer une :
  un produit fraîchement créé n'est rattaché à personne et restait introuvable. Le
  fournisseur **enrichit** les résultats (ses réfs, leurs packs, le dernier tarif retenu),
  il ne filtre plus. Marque et sous-marque sont cherchables — elles vivent sur le **parent
  variable**, d'où les quatre colonnes ajoutées.
- **Le prix boucle la boucle** : il part du dernier tarif **retenu** sur une facture
  contrôlée (`supplier_refs.price_retained_at`), signalé en vert. Ce qui a été réellement
  payé, pas un souvenir.
- **Le champ « Par » est redevenu modifiable le 06/10/2026** (`75f6c2e`). Il était verrouillé
  tant que BMS imposait le conditionnement du catalogue ; depuis la bascule du 30/09/2026
  (associations à `pack_qty = 1`), `buildBmsItems` envoie `quantité × lot` pièces au prix du
  lot ÷ lot, donc le lot choisi ne diverge plus de BMS. Changer le lot garde le **prix de la
  pièce** (le prix saisi est celui du lot). Application groupée quantité/lot/prix aux lignes
  cochées (tout, aucune, par marque).
- **Piège `packChoisi`** : un conditionnement n'était retenu que s'il valait **plus de 1**,
  donc une ligne « par 1 » retombait sur le catalogue — 5 pièces commandées parties en 25.
  `packChoisi` distingue désormais « non fourni » (`null`) de « fourni à 1 ».
- **Réception partielle** : BMS passait la commande en `complete` après 4 pièces sur 40, elle
  **disparaissait** de l'écran de réception et les 36 restantes n'avaient plus aucun moyen
  d'y être enregistrées. Corrigé par `RECEPTION_INCOMPLETE` (notre décompte fait autorité).
- **`esbuild` ne remplace pas ESLint** : il prend une fonction appelée mais non définie pour
  une variable globale. ESLint, configuré dans le projet, a trouvé `supplier_sku` écrit deux
  fois dans le payload (la seconde écrasant la première) et un `handleScan` sans sa
  dépendance `compterCarton` — le scan aurait gardé une **session figée**, le comptage
  cessant d'être enregistré sans que rien ne le signale. **Lancer `npx eslint` sur les
  fichiers touchés**, pas seulement un build.

### 2026-10-02 — Date de réception = dernière modification BMS (`commit 2e59852`)
**Fichiers** : `bmsApiModel.js` (`getReceptionDatesByReference`), `purchaseOrderModel.js` (`syncFromBMS`),
`scripts/backfillReceivedDates.js`

- **Symptôme** : `purchase_orders.received_date` recopiait `updated_at` du bon BMS terminé, qui
  bouge à chaque retouche (S313016 reçue à 12h34, affichée 16h11 après un tarif corrigé ;
  S300761 reçue le 09/07, datée du 26/08).
- **Correctif** : date de la **dernière** réception du journal BMS `/supplier/receptions`
  (clé = référence du PO, + nom du fournisseur pour les quelques références en double).
  Aucune date tant que la commande n'est pas `completed`. Ne jamais revenir à `updated_at`.
- **Rattrapage** appliqué le 02/10/2026 : 880 commandes corrigées. `received_date` date aussi
  les lots FIFO (`computedCostModel`, `stockValuationModel`).

### 2026-09-30 — La synchro BMS effaçait un comptage de réception en cours
**Fichiers** : `purchaseOrderModel.js` (`syncFromBMS`), `cronService.js`, `purchasesController.js`

- **Symptôme** (trouvé à la relecture, pas en production) : une session de réception
  perdait toutes ses lignes, puis refusait de se valider sur « Aucune pièce comptée »,
  sans rien dire de la cause.
- **Cause** : `syncFromBMS` remplace les lignes d'une commande mise à jour
  (`DELETE FROM purchase_order_items` puis `INSERT`), et
  `reception_counts.purchase_order_item_id` est `ON DELETE CASCADE` → le comptage part avec
  les lignes. Le cron tourne `30 9-19 * * 1-5` et une commande en réception est `expected`
  chez BMS, donc toujours dans le périmètre : un comptage commencé à 10h15 était perdu à
  10h30. Exactement ce que la session en base devait empêcher.
- **Correctif** : le remplacement des lignes est sauté quand une `reception_sessions` est en
  `counting`. L'en-tête reste synchronisé (statut, dates, totaux), compté dans `preserved`
  et dit dans les journaux du cron comme dans la réponse de la synchro manuelle.
- **Contrepartie assumée** : pendant un comptage, une ligne ajoutée dans BMS ne remonte plus
  toute seule. C'est « Recharger depuis BMS » qui la reprend — il ajoute et rapproche sans
  jamais supprimer, et le message de la synchro manuelle y renvoie.

### 2026-08-31 — Import fournisseur : des lignes disparaissaient sans un mot
**Fichiers** : `parsers/revoluteParser.js`, `parsers/etastyParser.js`,
`parsers/cigaccessParser.js`, `models/parseAudit.js`, `models/pdfImportModel.js`,
`ImportPdfPage.jsx`, `tests/parsers.test.js`

- **Symptôme** : une ligne de la facture n'arrivait jamais dans la commande. Aucune
  erreur, aucun total incohérent — le contrôle de total retombait sur la **somme des
  lignes parsées**, donc cohérent par construction. Trois cas réels :
  Revolute FA020464 (REF2665, 60,00 € HT), e.tasty FA072725 (54,40 € HT),
  CigAccess FA128317 (160,32 € HT, **et** sa référence recopiée sur la ligne suivante).
- **Causes** : saut de page (le mobilier de page se colle devant le 1er article de la
  page suivante, la référence n'est plus en tête de bloc) ; colonne « Prix de base »
  à `--` chez CigAccess, qui faisait échouer la détection de ligne de prix.
- **Garde-fou universel** : `models/parseAudit.js` → `findUnparsedRows()` relit le
  document à la recherche de la signature `PRIX € QTÉ TOTAL €` **vérifiant
  QTÉ × PRIX = TOTAL** (l'égalité s'auto-valide) et signale en rouge, dans l'écran
  d'import, toute ligne qui n'a produit aucun item. Indépendant du fournisseur : il
  couvre aussi les parseurs jamais testés.
- **Réconciliation de total** : un parseur peut exposer `invoiceProductTotalHT` +
  `invoiceProductTotalIsGross` (total « Total produits » IMPRIMÉ, brut). Sans ce
  second drapeau, pas de comparaison : « Montant HT » inclut parfois port et remises,
  et une alerte qui crie au loup ne protège plus de rien.
- **Non-régression** : `cd backend && npm test` rejoue les 3 factures réelles
  (fixtures = texte brut figé de pdf-parse). **À lancer après toute modif de parseur.**

### 2026-08-20 — Valeur de stock du rapport stats désalignée du catalogue (`commit 9ecb1ed`)
**Fichiers** : `stockValuationModel.js`, `cronService.js`, `ReportsTab.jsx`,
`scripts/checkStockValuation.js`, `scripts/recomputeStockValuationSnapshots.js`

- **Symptôme** : la « Valeur de stock » de `/stats/reports` était très supérieure à celle du
  catalogue à la même date.
- **Causes (3, cumulatives)** :
  1. `units_per_qty` ignoré — `stockValuationModel` était le **seul** consommateur de
     `purchase_order_items` à ne pas l'appliquer : lots FIFO `units_per_qty` fois trop petits ET prix
     **du pack** appliqué à chaque unité (cf. Booster Nicotine 100VG : 22,50 €/u au lieu de 0,23 €).
     Les lots trop petits étaient en plus intégralement consommés par le pointeur de ventes → repli
     sur « prix du dernier lot » = dernier prix de pack.
  2. Statuts de vente en **liste noire** au lieu de la liste blanche des 6 statuts payés → pointeur
     FIFO décalé par les statuts custom (même bug que le 2026-07-29 sur `computedCostModel`).
  3. Périmètre différent du catalogue : tous les produits ayant du stock (brouillons, privés, non
     suivis) au lieu des seuls publiés/suivis.
- **Correctif** : `stockValuationModel` aligné sur le catalogue — même périmètre
  (`STOCK_VALUE_SCOPE`), même coût courant à la date du jour, lots ramenés à l'unité, liste blanche.
  Les dates passées gardent le coût d'époque (PMP FIFO borné à la date), mais avec exactement les
  mêmes entrées que `computedCostModel`.
- **Garde-fou** : le cron de snapshot (23h55) compare rapport et catalogue et alerte par mail au-delà
  d'un centime d'écart. Vérification manuelle : `node src/scripts/checkStockValuation.js`.
- **Rattrapage** : `node src/scripts/recomputeStockValuationSnapshots.js --apply` recalcule les
  snapshots déjà pris avec l'ancienne formule (ils passent en `method = 'recomputed'`, affichés
  « Reconstruit » — leurs quantités redeviennent approximatives).

### 2026-08-14 — Sous-marques vidées par yousync (`commit 2c5b07b`)
Un produit portant à la fois le terme `pwb-brand` parent (« Eliquid France »)
et son enfant (« Fruizee Max ») revenait avec `sub_brand` **vide** : yousync
1.4.0 déduit la marque avec `$brands[0]`, qui est le parent. La sous-marque
était écrasée en base à chaque édition du produit et n'apparaissait nulle part
dans l'app (20 des 24 produits Fruizee Max étaient concernés).

Le correctif plugin (1.4.1) ne tient pas : les déploiements Deployer du site
l'effacent. La correction vit donc dans le backend —
`backend/src/services/brandMapService.js` reconstruit produit →
marque/sous-marque depuis la taxonomie `pwb-brand` via l'API REST WP v2
(`wc/v3` n'expose pas les taxonomies custom), réaligne `products` toutes les
heures et restaure la sous-marque avant chaque upsert produit.

Premier passage : 2159 produits analysés, 77 corrigés, 34 vidés (sous-marques
retirées dans WordPress, valeurs périmées en base).

Voir `yousync/AVANT-DE-MODIFIER.md`.


### 2026-08-11 — Achats : arrivages comptés en packs (`commit b41501d`)
**Fichiers** : `purchaseOrderModel.js`, `productModel.js`, `needsCalculationModel.js`, `productsController.js`, `OrdersTab.jsx`

- **Règle à connaître** : `purchase_order_items` a **deux unités de compte**. Pour les
  fournisseurs « à l'unité » (`parserRegistry.skipsPackQty` : LCA, Highbuy, Levest,
  MG Vape), `qty_ordered` = nombre de **PACKS** et `unit_price` = prix **DU PACK** ;
  ailleurs, `qty_ordered` = unités et `unit_price` = prix unitaire. Dans les deux cas
  `qty_ordered × unit_price` = montant de la ligne (invariant), d'où la survie du bug.
- **Symptôme** : un pack de 10 LCA (BMS PO 118531, `#REF12575-41110` : qty 1 ×
  qty_pack 10 à 8,70 €) apparaissait « 1 pièce en arrivage » au lieu de 10 — les
  6 requêtes d'arrivage sommaient `qty_ordered - qty_received` comme des unités.
- **Correctif** : colonne `purchase_order_items.units_per_qty` = nombre d'unités de
  stock par `qty_ordered` (1 par défaut, `qty_pack` pour les lignes en packs),
  renseignée à la synchro BMS, à la création et à l'édition de commande.
  **Tout calcul de stock doit faire `(qty_ordered - qty_received) × units_per_qty`.**
- **Rattrapage** : jamais via `product_suppliers.pack_qty` (= conditionnement COURANT
  du catalogue, pas celui de la commande passée : les vieilles lignes boosters LCA,
  déjà en unités, deviennent des packs de 200). Utiliser
  `node backend/scripts/backfillUnitsPerQty.js [--all] [--apply]`, qui tranche ligne à
  ligne en comparant la quantité locale à la commande BMS d'origine.
- **Sémantique BMS** : ce qui était écrit ici (« `qty` est un nombre de packs ») décrivait
  ce que BMS **stocke**, pas ce qu'il **accepte** — et confondre les deux a coûté les bugs
  du 29/09/2026. Voir la règle absolue « Commandes d'achat : la sémantique BMS » ci-dessus.

### 2026-07-29 — Sécurité : exposition de données sans authentification (`commit 1bbf603`)
**Fichiers** : `server.js`, `permissionMiddleware.js`, `main.jsx`, `CustomerAutocomplete.jsx`

- **Faille** : ~15 routeurs (dont `customers`, `orders`, `products`, `stats`…)
  n'appliquaient aucun `authMiddleware` → `GET /api/customers/stats-list` renvoyait
  emails clients + historique d'achat **sans token**, en clair sur l'IP publique.
- **Correctif backend** : `authMiddleware` ajouté au montage dans `server.js` (voir
  section Sécurité pour la liste + exclusions).
- **Correctif frontend** : intercepteur axios global (`main.jsx`) attachant le token
  à toutes les requêtes (beaucoup d'appels de lecture ne le posaient pas) ; fix du
  `fetch()` de `CustomerAutocomplete` (SAV) qui ne l'envoyait pas.
- **`permissionMiddleware`** : renvoyait 500 au lieu de 401 quand `req.user` absent.
- **Fait le 30/10/2026** : `/api/sync` + `/api/woo-sync` supprimés (polling seul), plutôt
  que protégés par un secret partagé.


### 2026-07-29 — Stats : paniers abandonnés comptés comme ventes (`commits 9590b14, 5bd7a26`)
**Fichiers** : `productModel.js`, `customerModel.js`, `categoriesController.js`, `ProductsStatsTab.jsx`

- **Cause racine** : filtrage par statut incohérent dans toute l'app stats. Plusieurs requêtes utilisaient une **liste noire incomplète** `NOT IN ('wc-failed','wc-cancelled')`, laissant passer `wc-checkout-draft` (3 546 paniers abandonnés, dont 3 532 rattachés à de vrais clients ≈ 157 k€ fantômes), `wc-pending` et `wc-refunded`.
- **Onglet Produits** (`productModel.getStatsList`, `item_base`) : `qty_sold`/CA/marge gonflés. Ex. Puff Falcon X 60 j = 213 → **148** (Metorik : 144). Corrigé aussi `getVariationsForStats` (détail par variation) et `getStatsCountries` (filtre pays).
- **Onglet Clients** (`customerModel`) : `order_count`/`total_spent`/dates/coût/marge/commandes-par-mois incluaient les paniers abandonnés. Ex. client 20728 : 17 cmd / 619 € → **0 / 0** (toutes ses "commandes" étaient des drafts).
- **Onglet Catégories** (`categoriesController.VALID_ORDER_STATUSES`) : contenait le statut **fantôme `wc-wms_cp_delivered`** et **oubliait `wc-shipped` + `wc-awaiting-delivery`** (sous-comptage).
- **Correctif** : partout, liste blanche des 6 statuts payés (`wc-completed, wc-delivered, wc-processing, wc-awaiting-delivery, wc-shipped, wc-being-delivered`), cohérente avec Financier/Analyse.
- **Règle** : pour toute stat de ventes/CA, **toujours filtrer en liste blanche des 6 statuts payés**, jamais en liste noire (le shop a des statuts custom + `wc-checkout-draft` très volumineux).
- **Exception Financier (01/12/2026)** : `financierController.ACTIVE_STATUSES` ajoute `wc-refunded` aux 6 statuts. Le Financier calcule un CA NET (ventes − avoirs datés `refund_date`) : exclure les commandes remboursées retirait leur montant deux fois et faisait baisser après coup les mois clos. Les stats de ventes sans déduction d'avoirs (Produits, Catégories, Marques…) gardent les 6 statuts.
- **Choix assumé** : la tab Produits reste sur `post_date` (pas `paid_date`) car elle est cross-checkée contre Metorik qui indexe sur la date de commande ; l'écart `paid_date`/`post_date` > 1 j ne concerne que ~0,4 % des commandes.
- **Bonus** : `ProductsStatsTab` préremplissait les dates du sélecteur perso via `toISOString()` (UTC → veille en soirée), remplacé par `localFmt`.

**Audit VPS complémentaire (même jour)** — 3 autres foyers du même bug trouvés et corrigés :
- **Onglet Marques** (`brandsController.VALID_ORDER_STATUSES`, 7 requêtes) : identique à Catégories (statut fantôme `wc-wms_cp_delivered` + oubli `wc-shipped`/`wc-awaiting-delivery`). → 6 statuts payés.
- **Dashboard `statsService`** (KPIs, top produits/clients, CA par pays/catégorie via `statsRoutes`) : liste blanche à 4 statuts, oubliait `wc-shipped` + `wc-being-delivered` (137 cmd / 6 k€ latents). → 6 statuts.
- **Coût PMP FIFO** (`computedCostModel.recalculateAll`) : le "total vendu" consommant les lots FIFO utilisait `NOT IN (cancelled,refunded,failed,on-hold,pending)` sans exclure `wc-checkout-draft` → **2 267 produits/3 631 (62 %)** avaient un total vendu gonflé (25 262 unités fantômes, pire cas +6 437), décalant le pointeur FIFO et faussant `computed_cost` (donc toutes les marges). → 6 statuts payés. Recalcul auto via cron (`5,35 9-19 * * 1-5`).
- **Vérifiés OK** : `stockValuationModel` (exclut bien checkout-draft), `financierController`, `ordersController`/`reportsController` (liste noire complète), `customerResolver` + `reimportIncompleteOrders` (maintenance/identité, sans impact chiffres).

### 2026-05-22 — Besoins achats : alignement ATUM (`commits b85d907 → fb35b10`)
**Fichiers** : `NeedsTab.jsx`, `needsCalculationModel.js`

- **Formule ATUM** : remplacement de `theoreticalSafety = max_order_qty + fifteenDaysSales` par `dailyRate = salesInPeriod / periodDays` → besoin uniquement si `stockWillLast < leadTime + coverage`. Élimine les faux positifs (produits sans ventes récentes).
- **Fenêtre 31 jours** : alignement sur ATUM "Sales last 31 days" (au lieu de 30j). Inclure le jour courant (les commandes du jour sont valides).
- **Migration localStorage** : quand on change une valeur par défaut sauvegardée côté client, toujours prévoir la migration dans `loadSavedFilters()` — sinon les utilisateurs existants gardent l'ancienne valeur.
- **lead_time_days** ajouté au raw data backend pour calcul de la cible.
- **Colonne "Stock j."** ajoutée (jours de stock restants, équivalent ATUM "Stock will last days").
- **Statuts needsCalculationModel** : ajout `wc-awaiting-delivery`, `wc-shipped`, `wc-being-delivered` (x7 requêtes).

---

### 2026-05-22 — Dates temps réel (`commit 968bf4e`)
**Fichiers** : `ProductsStatsTab.jsx`, `NeedsTab.jsx`

- `ProductsStatsTab` utilisait `toISOString()` (UTC) → en heure Paris, donnait **la veille** comme date de fin. Remplacé par formatage local.
- Mode jours et mois : inclure le jour/mois en cours pour des données temps réel.

---

### 2026-05-22 — Statuts fallback incomplets purchases/stats/analysis (`commit fdcaabb`)
**Fichiers** : `productStatsService.js`, `reportsController.js`, `analysisController.js`

- `productStatsService` : ajout `wc-awaiting-delivery`, suppression `wc-wms_cp_delivered` (inexistant en BDD).
- `reportsController` : fallback par défaut `wc-completed + wc-delivered` → 6 statuts valides (x2 occurrences).
- `analysisController` : fallback manquait `wc-shipped` et `wc-being-delivered`.

---

### 2026-05-22 — Statuts incomplets sur toutes les pages (`commit ee8810a`)
**Fichiers** : `productModel.js`, `customerModel.js`, `advancedFilterService.js`, `paymentController.js`

- 28 occurrences de `wc-completed` seul (ou sets incomplets) remplacées par les 6 statuts valides sur l'ensemble du backend.
- Pages corrigées : `/products/:id` (stats, top clients), `/customers` + `/customers/:id` (total_spent, order_count), recherche avancée clients, calcul frais paiement (suppression `wc-pending`).

---

### 2026-05-22 — Ventes 30j catalogue (`commit 5fe9080`)
**Fichier** : `backend/src/models/productModel.js`

- La requête ventes 30j filtraient sur `wc-expediee` (statut inexistant) et omettait `wc-delivered`, `wc-awaiting-delivery`, `wc-shipped`, `wc-being-delivered`. Résultat : 0 ventes affichées pour tous les produits.
- Corrigé avec les 6 statuts valides identiques au reste de l'app.

---

### 2026-05-21 — Export PDF & envoi BMS (`commit 385cce1`)
**Fichiers** : `purchasesController.js`, `purchaseOrderModel.js`, `OrdersTab.jsx`

- **Fix crash export CSV** : `total_amount` retourné par PostgreSQL est une string (type `numeric`). Correction : `parseFloat(order.total_amount).toFixed(2)`.
- **Messages d'erreur** : tous les `catch` du `purchasesController` renvoyaient `'Erreur serveur'` en dur. Corrigé en `error.message || 'Erreur serveur'` pour afficher la vraie cause.
- **Validation avant envoi BMS** : si des articles n'ont pas de `unit_price`, le backend bloque avec un message listant les SKUs concernés au lieu de laisser BMS retourner une 500 opaque.
- **Frontend** : la réponse d'erreur sur l'export est un `Blob` (responseType blob). Ajout d'une lecture `Blob → JSON` pour extraire et afficher le message réel.

> **Règle déployement** : le backend et le frontend sont dans des images Docker — modifier les fichiers sources ne suffit pas. Il faut **rebuilder les images** (`docker compose build`) et relancer les containers.

---

## Sources de vérité
- `docs/DATABASE.md` — schéma des 34 tables
- `docs/ARCHITECTURE.md` — infra, backend, frontend
- `docs/BUSINESS_LOGIC.md` — logique métier
- `.claude/api-routes.md` — routes API
