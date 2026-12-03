#!/usr/bin/env node
/*
 * Asistente de incidentes: línea de comandos.
 * Uso: node cli.js <logs.jsonl|logs.txt> [--slo 99.9] [--entrada api-gateway] [--out postmortem.md]
 * Imprime el borrador de postmortem. Código de salida 0 = analizado, 2 = error de entrada.
 */
"use strict";
const fs = require("fs");
const E = require("./docs/engine.js");

function args(argv) {
  const a = { file: null, slo: 99.9, entry: null, out: null, error: null };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) { a.error = `Falta el valor de ${flag}.`; return null; }
    return v;
  };
  for (let i = 0; i < argv.length && !a.error; i++) {
    const v = argv[i];
    if (v === "--slo") { const x = value(i, v); a.slo = Number(x); i++; }
    else if (v === "--entrada") { a.entry = value(i, v); i++; }
    else if (v === "--out") { a.out = value(i, v); i++; }
    else if (v === "-h" || v === "--help") a.help = true;
    else if (v.startsWith("-")) a.error = `Opción desconocida: ${v}. Opciones válidas: --slo, --entrada, --out.`;
    else if (a.file) a.error = `Sobra el argumento «${v}»: indica un solo archivo.`;
    else a.file = v;
  }
  return a;
}

function main(argv) {
  const a = args(argv);
  if (a.error) { console.error(a.error); return 2; }
  if (a.help || !a.file) {
    console.log("Uso: node cli.js <logs.jsonl|logs.txt> [--slo 99.9] [--entrada servicio] [--out postmortem.md]");
    return a.help ? 0 : 2;
  }
  if (!(a.slo > 0 && a.slo < 100)) { console.error("--slo debe estar entre 0 y 100, por ejemplo 99.9"); return 2; }
  let text;
  try { text = fs.readFileSync(a.file, "utf8"); } catch (e) { console.error(`No se pudo leer ${a.file}: ${e.code || e.message}`); return 2; }
  let parsed;
  try { parsed = E.parse(text); } catch (e) { console.error(e.message); return 2; }
  if (parsed.invalid.length) console.error(`Aviso: ${parsed.invalid.length} líneas no se pudieron leer (por ejemplo la ${parsed.invalid[0]}).`);
  const res = E.analyze(parsed, { sloTarget: a.slo / 100, entryService: a.entry });
  if (!res.ok) { console.error(res.reason); return 2; }
  const md = E.postmortem(res);
  if (a.out) { fs.writeFileSync(a.out, md); console.error(`Borrador guardado en ${a.out}`); }
  else console.log(md);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
