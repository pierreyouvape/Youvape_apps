<?php
/**
 * Plugin Name: YouVape – catégorie principale dans l'adresse des produits
 * Description: L'adresse d'un produit rangé dans plusieurs catégories suit sa catégorie principale Yoast, et non la catégorie au plus petit identifiant.
 * Version:     1.0.0
 *
 * À placer dans wp-content/mu-plugins/.
 *
 * Pourquoi : WooCommerce construit l'adresse /produit/<parent>/<catégorie>/<produit>/ avec la catégorie
 * au plus petit identifiant (filtre wc_product_post_type_link_product_cat), sans tenir compte de la
 * catégorie principale choisie dans Yoast (Yoast ne le fait que pour les articles). Un sel de nicotine
 * rangé aussi dans « Eliquides 10ml » prendrait donc l'adresse /eliquides-10ml/.
 *
 * Effet : si le produit a une catégorie principale Yoast et qu'il est bien rangé dedans, elle sert
 * pour l'adresse et pour le fil d'Ariane WooCommerce. Sinon, rien ne change. Les produits rangés
 * dans une seule catégorie ne sont pas concernés.
 */

defined( 'ABSPATH' ) || exit;

/**
 * Catégorie principale Yoast du produit, parmi ses catégories ; null si absente ou si le produit n'y est pas rangé.
 *
 * @param int       $post_id Produit.
 * @param WP_Term[] $terms   Catégories du produit.
 */
function yvcp_principale( int $post_id, array $terms ): ?WP_Term {
	$id = (int) get_post_meta( $post_id, '_yoast_wpseo_primary_product_cat', true );
	if ( $id <= 0 ) {
		return null;
	}
	foreach ( $terms as $term ) {
		if ( $term instanceof WP_Term && (int) $term->term_id === $id ) {
			return $term;
		}
	}
	return null;
}

// Adresse du produit.
add_filter(
	'wc_product_post_type_link_product_cat',
	function ( $term, $terms, $post ) {
		if ( ! $post instanceof WP_Post || ! is_array( $terms ) || count( $terms ) < 2 ) {
			return $term;
		}
		return yvcp_principale( (int) $post->ID, $terms ) ?? $term;
	},
	10,
	3
);

// Fil d'Ariane WooCommerce sur la fiche produit (celui de Yoast suit déjà la catégorie principale).
add_filter(
	'woocommerce_breadcrumb_main_term',
	function ( $term, $terms ) {
		if ( ! is_product() || ! is_array( $terms ) || count( $terms ) < 2 ) {
			return $term;
		}
		return yvcp_principale( (int) get_queried_object_id(), $terms ) ?? $term;
	},
	10,
	2
);
