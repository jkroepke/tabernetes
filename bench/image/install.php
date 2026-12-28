<?php
// Installs WordPress with SQLite and ten posts, while the image is built.
$zip = new ZipArchive();
if ( true !== $zip->open( '/plugin.zip' ) || ! $zip->extractTo( 'wp-content/plugins' ) ) {
  exit( 1 );
}
copy( 'wp-content/plugins/sqlite-database-integration/db.copy', 'wp-content/db.php' );
define( 'WP_INSTALLING', true );
$_SERVER['HTTP_HOST'] = '127.0.0.1';
require 'wp-config.php';
require 'wp-admin/includes/upgrade.php';
wp_install( 'Benchmark', 'admin', 'admin@example.com', true, '', 'benchmark' );
for ( $i = 1; $i <= 10; $i++ ) {
  $text = str_repeat( "<!-- wp:paragraph -->\n<p>Pods in a browser tab, part $i, with <strong>some</strong> text &amp; markup.</p>\n<!-- /wp:paragraph -->\n", 5 );
  wp_insert_post( array( 'post_title' => "Post $i", 'post_content' => $text, 'post_status' => 'publish', 'post_author' => 1 ), true );
}
if ( '11' !== wp_count_posts()->publish . '' ) {
  exit( 1 );
}
