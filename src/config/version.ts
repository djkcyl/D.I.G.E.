/**
 * Public application version from the package manifest.
 * Internal four-part development document identifiers are deliberately separate.
 */
import pkg from "../../package.json";

export const APP_VERSION = pkg.version;
