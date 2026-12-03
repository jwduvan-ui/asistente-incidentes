#!/usr/bin/env node
/*
 * Genera los logs de ejemplo (sintéticos y deterministas) de dos incidentes:
 *   - despliegue: un despliegue de payments-api agota el pool de conexiones.
 *   - job-batch:  un job nocturno satura la base de datos de pedidos; nadie recibe alerta.
 * Escribe samples/*.jsonl (para la CLI) y docs/samples.js (para la demo web).
 * Uso: node scripts/generate-samples.js
 */
"use strict";
const fs = require("fs");
const path = require("path");

function rng(seed) { // mulberry32
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MIN = 60000;
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Intensidad del incidente en el minuto m: sube en `ramp` min, se mantiene y baja en `ramp` min. */
function intensity(m, from, to, ramp = 3) {
  if (m < from || m >= to + ramp) return 0;
  if (m < from + ramp) return (m - from + 1) / ramp;
  if (m >= to) return 1 - (m - to + 1) / (ramp + 1);
  return 1;
}

function hexId(r) { return Array.from({ length: 8 }, () => "0123456789abcdef"[Math.floor(r() * 16)]).join(""); }
function uuid(r) {
  const h = (n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(r() * 16)]).join("");
  return `${h(8)}-${h(4)}-4${h(3)}-a${h(3)}-${h(12)}`;
}

const SCENARIOS = {
  despliegue: {
    name: "Despliegue defectuoso en pagos",
    seed: 20261128,
    start: Date.parse("2026-11-28T13:30:00Z"),
    minutes: 90,
    services: [
      { name: "api-gateway", perMin: 8, lat: 80, path: "POST /api/checkout" },
      { name: "checkout", perMin: 6, lat: 110, path: "POST /checkout" },
      { name: "payments-api", perMin: 5, lat: 130, path: "POST /payments/charge" },
      { name: "orders-db", perMin: 4, lat: 15, db: true },
    ],
    // minutos relativos al inicio (13:30)
    faults: {
      "payments-api": { from: 38, to: 71, p: 0.85, lat: 3000, level: "ERROR", status: 500, msg: (r) => `DB connection pool exhausted (active=50, max=50) waiting 3000ms for order ${uuid(r)}` },
      "orders-db": { from: 39, to: 70, p: 0.6, lat: 900, level: "ERROR", msg: () => "connection limit reached: 150 connections from payments-api" },
      checkout: { from: 40, to: 71, p: 0.75, lat: 3050, level: "ERROR", status: 504, msg: () => "upstream payments-api timeout after 3000ms" },
      "api-gateway": { from: 41, to: 71, p: 0.6, lat: 3100, level: "ERROR", status: 502, msg: () => "502 Bad Gateway from checkout" },
    },
    changes: [
      { m: 35, service: "payments-api", type: "deploy", msg: "Despliegue de payments-api v2.14.0" },
      { m: 71, service: "payments-api", type: "rollback", msg: "Reversión de payments-api a v2.13.2" },
    ],
    alerts: [
      { m: 46, service: "checkout", name: "CheckoutErrorRateHigh", state: "firing" },
      { m: 78, service: "checkout", name: "CheckoutErrorRateHigh", state: "resolved" },
    ],
  },
  "job-batch": {
    name: "Job nocturno satura la base de datos",
    seed: 20261126,
    start: Date.parse("2026-11-26T01:30:00Z"),
    minutes: 90,
    services: [
      { name: "api-gateway", perMin: 6, lat: 70, path: "GET /api/orders" },
      { name: "orders-service", perMin: 5, lat: 95, path: "GET /orders" },
      { name: "orders-db", perMin: 4, lat: 12, db: true },
      { name: "billing-batch", perMin: 0, lat: 0, batch: true },
    ],
    faults: {
      "orders-db": { from: 33, to: 67, p: 0.55, lat: 4200, level: "ERROR", msg: () => "lock wait timeout exceeded on table invoices after 4200ms" },
      "orders-service": { from: 34, to: 67, p: 0.6, lat: 5000, level: "ERROR", status: 500, msg: () => "query timeout after 5000ms reading invoices" },
      "api-gateway": { from: 35, to: 67, p: 0.5, lat: 5050, level: "ERROR", status: 504, msg: () => "504 Gateway Timeout from orders-service" },
    },
    batchWindow: [30, 68],
    changes: [
      { m: 30, service: "billing-batch", type: "job", msg: "Inicio del job billing-reconciliation" },
      { m: 68, service: "billing-batch", type: "job", msg: "Fin del job billing-reconciliation" },
    ],
    alerts: [],
  },
};

/** Devuelve el texto JSONL del escenario. Con { incident: false } genera sólo tráfico normal. */
function build(key, { incident = true } = {}) {
  const sc = SCENARIOS[key];
  if (!sc) throw new Error(`Escenario desconocido: ${key}`);
  const r = rng(sc.seed);
  const rows = [];
  const push = (o) => rows.push(o);
  for (let m = 0; m < sc.minutes; m++) {
    const t0 = sc.start + m * MIN;
    for (const svc of sc.services) {
      if (svc.batch) {
        if (incident && sc.batchWindow && m >= sc.batchWindow[0] && m < sc.batchWindow[1]) {
          push({ t: t0 + 30000, o: { service: svc.name, level: "INFO", msg: `processed invoice batch ${m - sc.batchWindow[0] + 1}/${sc.batchWindow[1] - sc.batchWindow[0]}` } });
        }
        continue;
      }
      const f = incident ? sc.faults[svc.name] : null;
      const k = f ? intensity(m, f.from, f.to) : 0;
      for (let i = 0; i < svc.perMin; i++) {
        const t = t0 + Math.floor(((i + r()) / svc.perMin) * MIN);
        const bad = k > 0 && r() < f.p * k;
        const latency = Math.round(bad ? f.lat * (0.9 + 0.2 * r()) : svc.lat * (0.7 + 0.6 * r()) * (1 + k * 2));
        let o;
        if (bad) {
          o = { service: svc.name, level: f.level, msg: f.msg(r), latency_ms: latency };
          if (f.status) o.status = f.status;
        } else if (svc.db) {
          o = { service: svc.name, level: "INFO", msg: `query ok rows=${1 + Math.floor(r() * 40)} duration=${latency}ms`, latency_ms: latency };
        } else {
          const roll = r();
          if (roll < 0.006) o = { service: svc.name, level: "ERROR", msg: `idempotency key conflict for request ${uuid(r)}`, status: 500, latency_ms: latency };
          else if (roll < 0.04) o = { service: svc.name, level: "WARN", msg: `card declined for order ${hexId(r)}`, status: 402, latency_ms: latency };
          else o = { service: svc.name, level: "INFO", msg: `${svc.path} status=200`, status: 200, latency_ms: latency };
        }
        push({ t, o });
      }
    }
  }
  if (incident) {
    for (const c of sc.changes) push({ t: sc.start + c.m * MIN, o: { kind: "change", service: c.service, type: c.type, msg: c.msg } });
    for (const a of sc.alerts) push({ t: sc.start + a.m * MIN + 15000, o: { kind: "alert", service: a.service, name: a.name, state: a.state } });
  }
  rows.sort((a, b) => a.t - b.t);
  return rows.map(({ t, o }) => JSON.stringify({ ts: iso(t), ...o })).join("\n") + "\n";
}

module.exports = { build, SCENARIOS };

if (require.main === module) {
  const root = path.join(__dirname, "..");
  const web = {};
  for (const key of Object.keys(SCENARIOS)) {
    const text = build(key);
    fs.writeFileSync(path.join(root, "samples", `${key}.jsonl`), text);
    web[key] = { name: SCENARIOS[key].name, text };
    console.log(`samples/${key}.jsonl: ${text.trim().split("\n").length} líneas`);
  }
  fs.writeFileSync(
    path.join(root, "docs", "samples.js"),
    "// Generado por scripts/generate-samples.js. No editar a mano.\nwindow.SAMPLES = " + JSON.stringify(web) + ";\n"
  );
  console.log("docs/samples.js actualizado");
}
