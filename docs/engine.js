/*
 * Motor del Asistente de incidentes.
 * Corre igual en el navegador (window.IncidentEngine) y en Node (require).
 *
 * Flujo: logs -> métricas por servicio y minuto -> detección de anomalías
 * (z-score robusto con mediana y MAD) -> ventana del incidente -> hipótesis de
 * causa -> impacto en el SLO -> borrador de postmortem.
 *
 * Sin dependencias y sin enviar datos a ningún servicio externo.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.IncidentEngine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MIN = 60000;
  const LEVELS = { DEBUG: "DEBUG", INFO: "INFO", WARN: "WARN", WARNING: "WARN", ERROR: "ERROR", FATAL: "FATAL", CRITICAL: "FATAL" };
  const TEXT_RE = /^(\S+)\s+([A-Za-z]+)\s+(\S+)\s+(.*)$/;

  const DEFAULTS = {
    z: 4,               // umbral del z-score robusto
    minErrors: 3,       // errores mínimos en el minuto para marcar anomalía de errores
    minCount: 3,        // registros mínimos en el minuto para evaluarlo
    rateFloor: 0.05,    // piso del denominador: evita falsas alarmas cuando la línea base es 0
    gap: 3,             // minutos sin anomalía que se toleran dentro de un mismo incidente
    changeLookback: 60, // minutos antes del inicio en que un cambio cuenta como sospechoso
    sloTarget: 0.999,
    sloDays: 30,
    maxLines: 200000,
    maxSpanDays: 14,    // rango máximo de fechas: protege contra fechas mal escritas
  };

  // ---------- utilidades ----------
  const median = (a) => {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const mad = (a, med) => median(a.map((x) => Math.abs(x - med)));
  const percentile = (a, p) => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  };
  const sum = (arr, k) => arr.reduce((n, b) => n + b[k], 0);
  const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const pct = (x, d = 1) => (x * 100).toFixed(d).replace(".", ",") + "%";
  const mins = (ms) => Math.round(ms / MIN);

  // Fechas: ISO 8601 con o sin zona (sin zona se toma como UTC) o epoch en segundos o milisegundos.
  const LOCAL_ISO = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
  function toTime(v) {
    if (typeof v === "string" && /^\d{9,13}$/.test(v.trim())) v = Number(v.trim());
    if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
    if (typeof v !== "string") return NaN;
    const s = v.trim();
    return LOCAL_ISO.test(s) ? Date.parse(s.replace(" ", "T") + "Z") : Date.parse(s);
  }
  const CHANGE_TYPES = new Set(["deploy", "despliegue", "release", "rollback", "job", "cron", "batch", "config"]);
  const ALERT_STATES = { firing: "firing", alarm: "firing", triggered: "firing", resolved: "resolved", ok: "resolved", recovered: "resolved" };
  const alertState = (v) => ALERT_STATES[String(v || "").toLowerCase()] || null;

  // ---------- 1. lectura de logs ----------
  /**
   * Acepta JSON Lines ({"ts","service","level","msg","latency_ms","status","kind"})
   * o texto plano: "<ts> <NIVEL> <servicio> <mensaje>".
   * kind "change" = despliegue, job o cambio de configuración; kind "alert" = alerta.
   */
  function parse(text, opts = {}) {
    const maxLines = opts.maxLines || DEFAULTS.maxLines;
    const lines = String(text).split(/\r?\n/);
    if (lines.length > maxLines) {
      throw new Error(`El archivo tiene ${lines.length} líneas; el máximo es ${maxLines}.`);
    }
    const records = [], changes = [], alerts = [], invalid = [];
    lines.forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("//")) return;
      let o;
      if (line.startsWith("{")) {
        try { o = JSON.parse(line); } catch { invalid.push(i + 1); return; }
        if (!o || typeof o !== "object") { invalid.push(i + 1); return; }
      } else {
        const m = line.match(TEXT_RE);
        if (!m) { invalid.push(i + 1); return; }
        const lvl = m[2].toUpperCase();
        if (!LEVELS[lvl] && lvl !== "CHANGE" && lvl !== "ALERT") { invalid.push(i + 1); return; }
        o = { ts: m[1], service: m[3], msg: m[4] };
        const [w1, ...rest] = m[4].split(/\s+/);
        if (lvl === "CHANGE") {
          o.kind = "change";
          if (CHANGE_TYPES.has(w1.toLowerCase()) && rest.length) { o.type = w1.toLowerCase(); o.msg = rest.join(" "); }
        } else if (lvl === "ALERT") {
          o.kind = "alert";
          if (alertState(w1) && rest.length) { o.state = w1; o.name = rest.join(" "); }
        } else o.level = lvl;
        const lat = m[4].match(/latency[=:]\s*(\d+(?:\.\d+)?)\s*ms/i);
        if (lat) o.latency_ms = +lat[1];
        const st = m[4].match(/status[=:]\s*(\d{3})/i);
        if (st) o.status = +st[1];
      }
      const t = toTime(o.ts ?? o.timestamp ?? o.time);
      if (!Number.isFinite(t)) { invalid.push(i + 1); return; }
      const service = String(o.service ?? o.svc ?? "desconocido");
      const msg = String(o.msg ?? o.message ?? "");
      const kind = String(o.kind ?? "log").toLowerCase();
      if (kind === "change") {
        changes.push({ t, service, type: String(o.type ?? "cambio").toLowerCase(), msg });
        return;
      }
      if (kind === "alert") {
        const state = alertState(o.state) || (/resolv|recover|\bok\b/i.test(msg) ? "resolved" : "firing");
        alerts.push({ t, service, name: String(o.name ?? msg), state });
        return;
      }
      const level = LEVELS[String(o.level ?? "INFO").toUpperCase()] || "INFO";
      const status = o.status != null && Number.isFinite(+o.status) ? +o.status : null;
      const latency = o.latency_ms != null && Number.isFinite(+o.latency_ms) ? +o.latency_ms : null;
      records.push({
        t, service, level, msg, status, latency,
        error: level === "ERROR" || level === "FATAL" || (status != null && status >= 500),
      });
    });
    const byT = (a, b) => a.t - b.t;
    records.sort(byT); changes.sort(byT); alerts.sort(byT);
    return { records, changes, alerts, invalid };
  }

  // ---------- 2. métricas por servicio y minuto ----------
  function buildSeries(records) {
    const t0 = Math.floor(records[0].t / MIN) * MIN;
    const t1 = Math.floor(records[records.length - 1].t / MIN) * MIN;
    const n = (t1 - t0) / MIN + 1;
    const services = [...new Set(records.map((r) => r.service))];
    const raw = Object.create(null);
    for (const s of services) raw[s] = Array.from({ length: n }, () => ({ total: 0, errors: 0, lat: [] }));
    for (const r of records) {
      const b = raw[r.service][(Math.floor(r.t / MIN) * MIN - t0) / MIN];
      b.total++;
      if (r.error) b.errors++;
      if (r.latency != null) b.lat.push(r.latency);
    }
    const series = Object.create(null);
    for (const s of services) {
      series[s] = raw[s].map((b) => ({
        total: b.total, errors: b.errors,
        rate: b.total ? b.errors / b.total : null,
        p95: percentile(b.lat, 0.95),
      }));
    }
    return { t0, n, services, series };
  }

  // ---------- 3. detección de anomalías (z-score robusto) ----------
  /**
   * Para cada servicio compara cada minuto con su comportamiento típico usando la
   * mediana y la MAD (desviación absoluta mediana), que no se dejan arrastrar por el
   * propio incidente como lo haría el promedio. Marca el minuto si la tasa de error
   * o la latencia p95 se alejan más de `z` desviaciones robustas.
   */
  function detect(series, cfg) {
    const out = Object.create(null);
    for (const [s, arr] of Object.entries(series)) {
      const rates = arr.filter((b) => b.total > 0).map((b) => b.rate);
      const rMed = median(rates), rDen = 1.4826 * mad(rates, rMed) + cfg.rateFloor;
      const lats = arr.filter((b) => b.p95 != null).map((b) => b.p95);
      const lMed = median(lats), lDen = 1.4826 * mad(lats, lMed) + Math.max(1, lMed * 0.05);
      out[s] = arr.map((b) => {
        if (b.total < cfg.minCount) return null;
        const zr = b.rate != null ? (b.rate - rMed) / rDen : 0;
        const zl = b.p95 != null && lats.length ? (b.p95 - lMed) / lDen : 0;
        const err = zr >= cfg.z && b.errors >= cfg.minErrors;
        const lat = zl >= cfg.z && b.p95 >= lMed * 2;
        return err || lat ? { z: Math.max(zr, zl), err, lat } : null;
      });
    }
    return out;
  }

  function windows(anom, n, gap) {
    const list = [];
    let cur = null;
    for (let i = 0; i < n; i++) {
      if (!Object.values(anom).some((a) => a[i])) continue;
      if (cur && i - cur.end <= gap + 1) cur.end = i;
      else { cur = { start: i, end: i, count: 0 }; list.push(cur); }
      cur.count++;
    }
    return list.filter((w) => w.count >= 2).sort((a, b) => (b.end - b.start) - (a.end - a.start) || b.count - a.count || a.start - b.start);
  }

  // ---------- 4. patrones de error ----------
  function template(msg) {
    return String(msg)
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>")
      .replace(/\b(?:0x)?(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, "<hex>")
      .replace(/\d+(?:\.\d+)?/g, "<n>")
      .replace(/\s+/g, " ")
      .trim();
  }

  function patterns(records, start, end) {
    const map = new Map();
    for (const r of records) {
      if (!r.error) continue;
      const key = r.service + "\u0000" + template(r.msg);
      if (!map.has(key)) map.set(key, { service: r.service, template: template(r.msg), example: r.msg, count: 0, before: 0 });
      const p = map.get(key);
      if (r.t >= start && r.t < end) p.count++;
      else if (r.t < start) p.before++;
    }
    return [...map.values()]
      .filter((p) => p.count >= 3) // un error suelto no es un patrón
      .map((p) => ({ ...p, isNew: p.before === 0 }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
  }

  // ---------- 5. análisis completo ----------
  function analyze(parsed, opts = {}) {
    const cfg = { ...DEFAULTS, ...opts };
    const { records, changes, alerts } = parsed;
    if (records.length < 10) {
      return { ok: false, reason: "Se necesitan al menos 10 registros de log para analizar." };
    }
    const spanDays = (records[records.length - 1].t - records[0].t) / (1440 * MIN);
    if (spanDays > cfg.maxSpanDays) {
      return {
        ok: false,
        reason: `Los logs abarcan ${Math.round(spanDays)} días (del ${day(records[0].t)} al ${day(records[records.length - 1].t)}); el máximo es ${cfg.maxSpanDays}. Revisa si hay fechas mal escritas o usa un archivo con el incidente y al menos una hora de tráfico normal antes.`,
      };
    }
    const S = buildSeries(records);
    const anomalies = detect(S.series, cfg);
    const W = windows(anomalies, S.n, cfg.gap);
    const ranked = S.services.slice().sort((a, b) => sum(S.series[b], "total") - sum(S.series[a], "total"));
    const entry = opts.entryService && Object.prototype.hasOwnProperty.call(S.series, opts.entryService) ? opts.entryService : ranked[0];
    const base = {
      ok: true, cfg, t0: S.t0, n: S.n, services: ranked, series: S.series, anomalies, entry,
      counts: { records: records.length, changes: changes.length, alerts: alerts.length, invalid: parsed.invalid.length },
      changes, alerts,
    };
    if (!W.length) return { ...base, incident: null, hint: "Si el archivo contiene sólo el periodo del incidente, agrega al menos una hora de tráfico normal antes: el asistente necesita con qué comparar." };

    const w = W[0];
    const start = S.t0 + w.start * MIN, end = S.t0 + (w.end + 1) * MIN;

    const affected = ranked.map((s) => {
      const idx = [];
      for (let i = w.start; i <= w.end; i++) if (anomalies[s][i]) idx.push(i);
      if (!idx.length) return null;
      let errors = 0, total = 0;
      for (let i = w.start; i <= w.end; i++) { errors += S.series[s][i].errors; total += S.series[s][i].total; }
      return {
        service: s, first: S.t0 + idx[0] * MIN, last: S.t0 + (idx[idx.length - 1] + 1) * MIN,
        minutes: idx.length, errors, total,
        signal: [idx.some((i) => anomalies[s][i].err) && "errores", idx.some((i) => anomalies[s][i].lat) && "latencia"].filter(Boolean),
      };
    }).filter(Boolean).sort((a, b) => a.first - b.first || b.minutes - a.minutes);

    // Impacto y SLO sobre el servicio de entrada (el que más tráfico recibe).
    let eErr = 0, eTot = 0;
    for (let i = w.start; i <= w.end; i++) { eErr += S.series[entry][i].errors; eTot += S.series[entry][i].total; }
    const perMin = sum(S.series[entry], "total") / S.n;
    const allowed = perMin * cfg.sloDays * 1440 * (1 - cfg.sloTarget);
    const errorRate = eTot ? eErr / eTot : 0;
    const slo = {
      target: cfg.sloTarget, days: cfg.sloDays, badRequests: eErr, requests: eTot, errorRate,
      budgetUsed: allowed > 0 ? eErr / allowed : null,
      burnRate: errorRate / (1 - cfg.sloTarget),
    };

    const affectedSet = new Set(affected.map((a) => a.service));
    const candidates = alerts.filter((a) => a.state === "firing" && a.t >= start - 5 * MIN && a.t <= end + 30 * MIN);
    const firing = candidates.find((a) => affectedSet.has(a.service)) || candidates[0];
    const resolved = firing && alerts.find((a) => a.state === "resolved" && a.name === firing.name && a.service === firing.service && a.t > firing.t);
    const detection = {
      alert: firing || null,
      mttd: firing ? Math.max(0, firing.t - start) : null,
      resolved: resolved || null,
      duration: end - start,
    };

    const pats = patterns(records, start, end);

    // Hipótesis de causa: cambios recientes y servicio donde empezó la falla.
    const first = affected[0];
    const hyps = [];
    const suspects = changes.filter((c) => c.t <= start + 2 * MIN && c.t >= start - cfg.changeLookback * MIN);
    for (const c of suspects) {
      const lead = Math.max(0, mins(start - c.t));
      let score = 50;
      const evidence = [c.t > start
        ? `${c.msg || c.type} (${c.service}) ocurrió en los primeros minutos de las anomalías.`
        : `${c.msg || c.type} (${c.service}) ocurrió ${lead} min antes del inicio de las anomalías.`];
      if (lead <= 15) score += 20;
      const af = affected.find((a) => a.service === c.service);
      if (af && af === first) { score += 25; evidence.push(`${c.service} fue el primer servicio con anomalías.`); }
      else if (af) { score += 10; evidence.push(`${c.service} también presentó anomalías.`); }
      else {
        evidence.push(`${c.service} no registra errores propios; el primer servicio afectado fue ${first.service}.`);
        if (lead > 15) score -= 20;
      }
      hyps.push({ kind: "change", type: c.type, title: c.msg || `${c.type} en ${c.service}`, service: c.service, t: c.t, score: Math.min(95, score), evidence });
    }
    const dominant = pats.find((p) => p.service === first.service);
    const downstream = affected.slice(1).map((a) => `${a.service} (${hhmm(a.first)})`);
    hyps.push({
      kind: "service", type: "servicio", title: `Falla originada en ${first.service}`, service: first.service, t: first.first,
      score: hyps.some((h) => h.score >= 70) ? 40 : 65,
      evidence: [
        `Primer servicio con anomalías, a las ${hhmm(first.first)} UTC.`,
        dominant ? `Error dominante: “${dominant.example}” (${dominant.count} veces).` : `Anomalía de ${first.signal.join(" y ")}.`,
        downstream.length ? `Después se afectaron: ${downstream.join(", ")}.` : "No se propagó a otros servicios.",
      ],
    });
    hyps.sort((a, b) => b.score - a.score);
    for (const h of hyps) h.confidence = h.score >= 75 ? "Alta" : h.score >= 50 ? "Media" : "Baja";

    // Línea de tiempo.
    const tl = [];
    for (const c of changes) if (c.t >= start - cfg.changeLookback * MIN && c.t <= end + 30 * MIN) tl.push({ t: c.t, kind: "cambio", text: `${c.msg || c.type} (${c.service})` });
    for (const a of alerts) if (a.t >= start - 5 * MIN && a.t <= end + 30 * MIN) tl.push({ t: a.t, kind: "alerta", text: `Alerta ${a.name} ${a.state === "resolved" ? "resuelta" : "disparada"} (${a.service})` });
    for (const a of affected) tl.push({ t: a.first, kind: "anomalía", text: `Empiezan anomalías de ${a.signal.join(" y ")} en ${a.service}` });
    tl.push({ t: end, kind: "recuperación", text: "Fin de las anomalías: métricas de vuelta a lo normal" });
    const ORDER = { cambio: 0, alerta: 1, "anomalía": 2, "recuperación": 3 };
    tl.sort((a, b) => a.t - b.t || ORDER[a.kind] - ORDER[b.kind]);

    // Acciones sugeridas: reglas explícitas y auditables.
    const actions = [];
    const top = hyps[0];
    if (top.kind === "change") {
      if (/deploy|despliegue|release/.test(top.type)) actions.push(`Revisar el cambio «${top.title}» y desplegar con canary y reversión automática cuando suba el burn rate.`);
      else if (/job|cron|batch/.test(top.type)) actions.push(`Programar el job de ${top.service} fuera del horario de carga o limitar su concurrencia; evaluar una réplica de lectura.`);
      else actions.push(`Revisar el cambio «${top.title}» y documentar su plan de reversión.`);
    } else {
      actions.push(`Investigar ${top.service}: no hay un cambio registrado que explique la falla.`);
    }
    if (pats.some((p) => /pool|connection|conexi/i.test(p.template))) actions.push("Alertar por uso del pool de conexiones antes de que se agote.");
    if (pats.some((p) => /timeout|timed out|lock wait/i.test(p.template))) actions.push("Revisar timeouts, reintentos y circuit breakers entre los servicios afectados.");
    if (detection.mttd == null) actions.push(`No se disparó ninguna alerta: crear una alerta por burn rate del SLO en ${entry}.`);
    else if (detection.mttd > 5 * MIN) actions.push(`La alerta tardó ${mins(detection.mttd)} min: alertar por burn rate en dos ventanas para detectar antes.`);

    return {
      ...base,
      incident: { start, end, affected, slo, detection, patterns: pats, hypotheses: hyps, timeline: tl, actions, otherWindows: W.length - 1 },
    };
  }

  // ---------- 6. borrador de postmortem ----------
  function postmortem(res) {
    if (!res.ok) return res.reason;
    const I = res.incident;
    if (!I) return "No se detectaron anomalías en los datos: no hay incidente que documentar.\n\n" + res.hint;
    const top = I.hypotheses[0];
    const sloTxt = pct(I.slo.target, 1);
    const L = [];
    L.push(`# Borrador de postmortem: ${top.title}`);
    L.push("");
    L.push(`Fecha: ${day(I.start)} · Estado: borrador para revisar con el equipo · Formato sin culpables`);
    L.push("");
    if (I.otherWindows > 0) {
      L.push(`> Nota: los datos muestran ${I.otherWindows} periodo(s) anómalo(s) más. Este borrador cubre el más largo; para analizar otro, usa un archivo con ese periodo y al menos una hora de tráfico normal antes.`);
      L.push("");
    }
    L.push("## Resumen");
    L.push(`Entre las ${hhmm(I.start)} y las ${hhmm(I.end)} UTC (${mins(I.detection.duration)} min), ${res.entry} respondió con error el ${pct(I.slo.errorRate)} de las solicitudes. Causa probable: ${top.title} (confianza ${top.confidence.toLowerCase()}).`);
    L.push("");
    L.push("## Impacto");
    L.push(`- Solicitudes con error en ${res.entry}: ${I.slo.badRequests} de ${I.slo.requests} (${pct(I.slo.errorRate)}).`);
    L.push(`- Servicios afectados: ${I.affected.map((a) => a.service).join(", ")}.`);
    if (I.slo.budgetUsed != null) L.push(`- Presupuesto de error consumido (SLO ${sloTxt} a ${I.slo.days} días, estimado): ${pct(I.slo.budgetUsed)}.`);
    L.push(`- Burn rate durante el incidente: ${I.slo.burnRate.toFixed(0)}x.`);
    L.push("");
    L.push("## Línea de tiempo (UTC)");
    L.push("| Hora | Evento |");
    L.push("|---|---|");
    for (const e of I.timeline) L.push(`| ${hhmm(e.t)} | ${e.text.replace(/\|/g, "\\|")} |`);
    L.push("");
    L.push("## Causa probable (hipótesis a confirmar)");
    for (const e of top.evidence) L.push(`- ${e}`);
    L.push("");
    L.push("## Patrones de error");
    L.push("| Servicio | Patrón | Veces | Nuevo |");
    L.push("|---|---|---|---|");
    for (const p of I.patterns) L.push(`| ${p.service} | ${p.template.replace(/\|/g, "\\|")} | ${p.count} | ${p.isNew ? "Sí" : "No"} |`);
    L.push("");
    L.push("## Detección y recuperación");
    L.push(I.detection.mttd == null
      ? "- Detección: no se disparó ninguna alerta durante el incidente."
      : `- Detección: alerta ${I.detection.alert.name} ${mins(I.detection.mttd)} min después del inicio.`);
    L.push(`- Recuperación: ${mins(I.detection.duration)} min desde el inicio de las anomalías.`);
    L.push("");
    L.push("## Acciones sugeridas");
    for (const a of I.actions) L.push(`- [ ] ${a}`);
    L.push("");
    return L.join("\n");
  }

  return { parse, analyze, postmortem, template, DEFAULTS, MIN, _internals: { median, mad, percentile, detect, windows, buildSeries } };
});
