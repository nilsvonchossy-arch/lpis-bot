// Ausgangspunkt für den Exportnamen-Fall: require auf ein Modul, das `…ClickScript` exportiert.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const script = require("../core/lpis/renamed.cjs") as { readonly demoClickScript: string };
export = script.demoClickScript;
