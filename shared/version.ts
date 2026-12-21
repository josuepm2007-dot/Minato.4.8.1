/**
 * Fuente única de verdad para la identidad y versión oficial de MINATO.
 * Sincronizada estrictamente con package.json (verificado por tests/versionConsistency.test.ts).
 */
export const MINATO_BRAND_NAME = 'MINATO Beta';
export const MINATO_VERSION = '4.8.0';
export const MINATO_VERSION_TAG = `v${MINATO_VERSION}`;
export const MINATO_RELEASE_LABEL = `${MINATO_BRAND_NAME} · ${MINATO_VERSION_TAG}`;
