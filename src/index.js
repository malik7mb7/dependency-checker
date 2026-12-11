// Library entry point. See index.d.ts for the types.
export { checkPackages, exitCodeFor, DEFAULTS } from "./check.js";
export { parseInstallCommand } from "./commands.js";
export { scanProject } from "./manifests.js";
export { similarPopular, normalizeName, invalidReason, ecosystemOf, ECOSYSTEMS } from "./names.js";
export { DEFAULT_REGISTRIES } from "./registries.js";
export { VERSION } from "./version.js";
