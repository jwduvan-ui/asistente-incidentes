"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");
const E = require("../docs/engine.js");
const { build } = require("../scripts/generate-samples.js");

const ROOT = path.join(__dirname, "..");
const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
const run = (text, opts) => E.analyze(E.parse(text), opts);

test("lee JSON Lines y texto plano, y reporta las líneas inválidas", () => {
  const p = E.parse([
    '{"ts":"2026-11-28T14:00:00Z","service":"api","level":"ERROR","msg":"boom","status":500,"latency_ms":120}',
    "2026-11-28T14:00:05Z WARN api slow request latency=800ms status=200",
    "2026-11-28T14:00:06Z CHANGE api Despliegue v2",
    "2026-11-28T14:00:07Z ALERT api firing ApiDown",
    "esto no es un log",
    '{"ts":"fecha-mala","service":"api"}',
  ].join("\n"));
  assert.equal(p.records.length, 2);
  assert.equal(p.records[0].error, true);
  assert.equal(p.records[1].latency, 800);
  assert.equal(p.records[1].status, 200);
  assert.equal(p.changes.length, 1);
  assert.equal(p.alerts[0].state, "firing");
  assert.deepEqual(p.invalid, [5, 6]);
});

test("rechaza archivos más grandes que el límite", () => {
  assert.throws(() => E.parse("a\n".repeat(20), { maxLines: 10 }), /máximo es 10/);
});

test("despliegue: ubica el inicio del incidente y señala el despliegue como causa", () => {
  const r = run(build("despliegue"));
  const I = r.incident;
  assert.ok(I, "debe detectar un incidente");
  assert.equal(hhmm(I.start), "14:08");
  assert.ok(I.end >= Date.parse("2026-11-28T14:42:00Z") && I.end <= Date.parse("2026-11-28T14:48:00Z"), hhmm(I.end));
  assert.equal(I.affected[0].service, "payments-api");
  assert.equal(I.hypotheses[0].kind, "change");
  assert.match(I.hypotheses[0].title, /payments-api v2\.14\.0/);
  assert.equal(I.hypotheses[0].confidence, "Alta");
});

test("despliegue: mide el tiempo de detección de la alerta", () => {
  const I = run(build("despliegue")).incident;
  assert.equal(Math.round(I.detection.mttd / E.MIN), 8);
  assert.ok(I.actions.some((a) => /tardó 8 min/.test(a)));
});

test("la reversión posterior al inicio no se toma como causa", () => {
  const I = run(build("despliegue")).incident;
  assert.ok(!I.hypotheses.some((h) => /Reversión/.test(h.title)));
});

test("job nocturno: apunta al job aunque ese servicio no tenga errores, y avisa que no hubo alerta", () => {
  const I = run(build("job-batch")).incident;
  assert.equal(I.affected[0].service, "orders-db");
  assert.equal(I.hypotheses[0].service, "billing-batch");
  assert.equal(I.hypotheses[0].confidence, "Media");
  assert.equal(I.detection.mttd, null);
  assert.ok(I.actions.some((a) => /No se disparó ninguna alerta/.test(a)));
});

test("con tráfico normal no inventa incidentes", () => {
  for (const k of ["despliegue", "job-batch"]) {
    assert.equal(run(build(k, { incident: false })).incident, null, k);
  }
});

test("un error aislado no abre un incidente", () => {
  const lines = [];
  for (let m = 0; m < 30; m++) {
    for (let i = 0; i < 5; i++) {
      const ts = new Date(Date.parse("2026-11-28T10:00:00Z") + m * 60000 + i * 1000).toISOString();
      const err = m === 12 && i === 0;
      lines.push(JSON.stringify({ ts, service: "api", level: err ? "ERROR" : "INFO", msg: err ? "boom" : "ok" }));
    }
  }
  assert.equal(run(lines.join("\n")).incident, null);
});

test("el z-score robusto no se deja arrastrar por los valores extremos", () => {
  const { median, mad } = E._internals;
  const data = [1, 1, 2, 2, 2, 3, 3, 500];
  const mean = data.reduce((a, b) => a + b, 0) / data.length;
  const sd = Math.sqrt(data.reduce((a, b) => a + (b - mean) ** 2, 0) / data.length);
  assert.equal(median(data), 2);
  assert.equal(mad(data, 2), 1);
  assert.ok(sd > 100, "la desviación estándar sí se infla con un solo valor extremo");
});

test("normaliza mensajes en patrones: números, IDs, IPs y hexadecimales", () => {
  assert.equal(
    E.template("timeout after 3000ms for order 1b2c3d4e-0000-4abc-a123-0123456789ab from 10.0.1.5:443 trace deadbeef12"),
    "timeout after <n>ms for order <id> from <ip> trace <hex>"
  );
});

test("detecta patrones de error nuevos en el incidente", () => {
  const I = run(build("despliegue")).incident;
  const pool = I.patterns.find((p) => /connection pool exhausted/.test(p.template));
  assert.ok(pool && pool.isNew && pool.count > 50);
  assert.ok(I.patterns.every((p) => p.count >= 3));
});

test("calcula presupuesto de error y burn rate con el SLO indicado", () => {
  const r = run(build("despliegue"), { sloTarget: 0.999 });
  const s = r.incident.slo;
  assert.ok(Math.abs(s.burnRate - s.errorRate / 0.001) < 1e-9);
  const relaxed = run(build("despliegue"), { sloTarget: 0.99 }).incident.slo;
  assert.ok(relaxed.budgetUsed < s.budgetUsed, "un SLO más laxo consume menos presupuesto");
});

test("el borrador de postmortem trae todas las secciones", () => {
  const md = E.postmortem(run(build("despliegue")));
  for (const h of ["# Borrador de postmortem", "## Resumen", "## Impacto", "## Línea de tiempo", "## Causa probable", "## Patrones de error", "## Detección y recuperación", "## Acciones sugeridas"]) {
    assert.ok(md.includes(h), h);
  }
  assert.match(md, /Formato sin culpables/);
});

test("pocos registros: explica por qué no puede analizar", () => {
  const r = run('{"ts":"2026-11-28T10:00:00Z","service":"api","msg":"ok"}');
  assert.equal(r.ok, false);
  assert.match(r.reason, /al menos 10/);
});

test("la CLI analiza un archivo de ejemplo y guarda el postmortem", () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "asistente-")), "pm.md");
  const p = spawnSync(process.execPath, [path.join(ROOT, "cli.js"), path.join(ROOT, "samples", "job-batch.jsonl"), "--out", out], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
  assert.match(fs.readFileSync(out, "utf8"), /billing-reconciliation/);
});

test("la CLI rechaza un SLO inválido", () => {
  const p = spawnSync(process.execPath, [path.join(ROOT, "cli.js"), path.join(ROOT, "samples", "job-batch.jsonl"), "--slo", "150"], { encoding: "utf8" });
  assert.equal(p.status, 2);
});

test("los ejemplos publicados coinciden con el generador", () => {
  for (const k of ["despliegue", "job-batch"]) {
    assert.equal(fs.readFileSync(path.join(ROOT, "samples", `${k}.jsonl`), "utf8"), build(k), k);
  }
});

// ---------- casos de entrada encontrados en la revisión ----------
function minuteLogs(minutes, isBad, service = "api") {
  const out = [];
  for (let m = 0; m < minutes; m++) {
    for (let i = 0; i < 5; i++) {
      const bad = isBad(m) && i < 4;
      out.push(JSON.stringify({ ts: new Date(Date.parse("2026-11-28T10:00:00Z") + m * 60000 + i * 1000).toISOString(), service, level: bad ? "ERROR" : "INFO", msg: bad ? "boom" : "ok" }));
    }
  }
  return out;
}

test("una línea de texto sin nivel se reporta como inválida en vez de leerse mal", () => {
  const p = E.parse("2026-11-28T10:00:00Z api GET /x 200");
  assert.equal(p.records.length, 0);
  assert.deepEqual(p.invalid, [1]);
});

test("acepta fechas en epoch, en segundos y en milisegundos", () => {
  const p = E.parse('{"ts":1795860000000,"service":"a"}\n{"ts":1795860000,"service":"a"}');
  assert.equal(p.records.length, 2);
  assert.equal(p.records[0].t, p.records[1].t);
});

test("una fecha mal escrita no agota la memoria: se rechaza con un mensaje claro", () => {
  const lines = minuteLogs(20, () => false);
  lines.push('{"ts":"1970-01-01T00:00:00Z","service":"api","msg":"ok"}');
  const r = run(lines.join("\n"));
  assert.equal(r.ok, false);
  assert.match(r.reason, /1970-01-01/);
});

test("con dos incidentes analiza el más largo y avisa que hay otro", () => {
  const r = run(minuteLogs(120, (m) => (m >= 20 && m < 30) || (m >= 80 && m < 84)).join("\n"));
  assert.equal(hhmm(r.incident.start), "10:20");
  assert.equal(r.incident.otherWindows, 1);
  assert.match(E.postmortem(r), /1 periodo\(s\) anómalo\(s\) más/);
});

test("un cambio en los primeros minutos del incidente no se describe como anterior", () => {
  const lines = minuteLogs(60, (m) => m >= 20 && m < 30);
  lines.push('{"ts":"2026-11-28T10:21:00Z","kind":"change","service":"api","type":"deploy","msg":"deploy x"}');
  const h = run(lines.join("\n")).incident.hypotheses[0];
  assert.match(h.evidence[0], /primeros minutos/);
  assert.doesNotMatch(h.evidence[0], /antes del inicio/);
});

// ---------- hallazgos de la revisión de código ----------
const at = (min, sec = 0) => new Date(Date.parse("2026-11-28T10:00:00Z") + min * 60000 + sec * 1000).toISOString();

test("una fecha sin zona horaria se toma como UTC, igual en cualquier equipo", () => {
  const p = E.parse('{"ts":"2026-11-28T14:00:00","service":"a"}\n{"ts":"2026-11-28 14:00:00","service":"a"}\n{"ts":"2026-11-28T14:00:00Z","service":"a"}');
  assert.equal(p.records.length, 3);
  assert.ok(p.records.every((r) => r.t === Date.parse("2026-11-28T14:00:00Z")));
});

test("acepta epoch escrito como texto", () => {
  const p = E.parse('{"ts":"1795860000","service":"a"}\n{"ts":"1795860000000","service":"a"}');
  assert.equal(p.records.length, 2);
  assert.equal(p.records[0].t, Date.parse("2026-11-28T10:00:00Z"));
});

test("nombres de servicio como toString o __proto__ no rompen el análisis", () => {
  const r = run(minuteLogs(60, (m) => m >= 20 && m < 30, "__proto__").join("\n"), { entryService: "toString" });
  assert.equal(r.entry, "__proto__");
  assert.ok(r.incident);
});

test("sin tráfico normal para comparar, explica qué falta en vez de sólo decir que no hay incidente", () => {
  const r = run(minuteLogs(12, (m) => m >= 1).join("\n"));
  assert.equal(r.incident, null);
  assert.match(r.hint, /una hora de tráfico normal/);
});

test("con varios periodos anómalos analiza el más largo en tiempo", () => {
  const spread = new Set([60, 63, 66, 69, 72, 75, 78]); // 7 minutos anómalos en 19 minutos
  const r = run(minuteLogs(120, (m) => (m >= 20 && m < 28) || spread.has(m)).join("\n"));
  assert.equal(hhmm(r.incident.start), "11:00");
});

test("una alerta de otro servicio no falsea el tiempo de detección", () => {
  const lines = minuteLogs(60, (m) => m >= 20 && m < 30);
  lines.push(`{"ts":"${at(18)}","kind":"alert","service":"disco-backup","name":"DiskFull","state":"firing"}`);
  lines.push(`{"ts":"${at(26)}","kind":"alert","service":"api","name":"ApiErrors","state":"firing"}`);
  lines.push(`{"ts":"${at(40)}","kind":"alert","service":"disco-backup","name":"DiskFull","state":"resolved"}`);
  lines.push(`{"ts":"${at(45)}","kind":"alert","service":"api","name":"ApiErrors","state":"ok"}`);
  const d = run(lines.join("\n")).incident.detection;
  assert.equal(d.alert.name, "ApiErrors");
  assert.equal(Math.round(d.mttd / E.MIN), 6);
  assert.equal(d.resolved.name, "ApiErrors");
});

test("un cambio lejano en un servicio no afectado no se vuelve la causa probable", () => {
  const lines = minuteLogs(60, (m) => m >= 55 || (m >= 20 && m < 30));
  lines.push(`{"ts":"${at(-30)}","kind":"change","service":"feature-flags","type":"config","msg":"Flag nuevo-checkout"}`);
  const top = run(lines.join("\n")).incident.hypotheses[0];
  assert.equal(top.kind, "service");
});

test("en texto plano, CHANGE y ALERT conservan el tipo y el estado", () => {
  const p = E.parse([
    "2026-11-28T14:05:00Z CHANGE payments-api deploy Despliegue v2.14.0",
    "2026-11-28T14:16:15Z ALERT checkout firing CheckoutErrorRateHigh",
    "2026-11-28T14:48:15Z ALERT checkout ok CheckoutErrorRateHigh",
  ].join("\n"));
  assert.deepEqual([p.changes[0].type, p.changes[0].msg], ["deploy", "Despliegue v2.14.0"]);
  assert.deepEqual(p.alerts.map((a) => [a.state, a.name]), [["firing", "CheckoutErrorRateHigh"], ["resolved", "CheckoutErrorRateHigh"]]);
});

test("en la línea de tiempo, eventos del mismo minuto salen en orden fijo", () => {
  const lines = minuteLogs(60, (m) => m >= 20 && m < 30);
  lines.push(`{"ts":"${at(20)}","kind":"alert","service":"api","name":"A","state":"firing"}`);
  lines.push(`{"ts":"${at(20)}","kind":"change","service":"api","type":"deploy","msg":"d"}`);
  const kinds = run(lines.join("\n")).incident.timeline.filter((e) => hhmm(e.t) === "10:20").map((e) => e.kind);
  assert.deepEqual(kinds, ["cambio", "alerta", "anomalía"]);
});

test("la CLI rechaza opciones desconocidas o sin valor en vez de tomarlas como archivo", () => {
  const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, "cli.js"), path.join(ROOT, "samples", "job-batch.jsonl"), ...a], { encoding: "utf8" });
  let p = cli("--entry", "api");
  assert.equal(p.status, 2);
  assert.match(p.stderr, /Opción desconocida: --entry/);
  p = cli("--out");
  assert.equal(p.status, 2);
  assert.match(p.stderr, /Falta el valor de --out/);
});
