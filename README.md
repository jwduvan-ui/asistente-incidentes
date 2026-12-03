# Asistente de incidentes

Lee los logs de un incidente y entrega, en segundos, qué falló primero, la causa probable, el impacto en el SLO y un borrador del postmortem con evidencia. Funciona en el navegador y en la línea de comandos, sin dependencias y sin enviar datos a terceros.

**Demo:** abre `docs/demo.html` o la página publicada con GitHub Pages. Trae dos incidentes de ejemplo y acepta tus propios logs.

## Problema

Durante un incidente el equipo pierde los primeros minutos buscando en los logs de varios servicios qué falló primero y qué cambió. Después, el postmortem se escribe a mano, tarde y con la línea de tiempo reconstruida de memoria.

## Qué entrega

| Resultado | Cómo se obtiene |
|---|---|
| Ventana del incidente | Minutos en que algún servicio se sale de su comportamiento normal |
| Servicios afectados, en orden | Primer minuto anómalo de cada servicio |
| Causa probable, con confianza y evidencia | Cruza el primer servicio afectado con los cambios (despliegues, jobs, configuración) de la hora previa |
| Impacto en el SLO | Tasa de error del servicio de entrada, presupuesto de error consumido y burn rate |
| Tiempo de detección | Desde el inicio de las anomalías hasta la primera alerta |
| Patrones de error nuevos | Mensajes agrupados en plantillas (números, IDs e IPs reemplazados) y comparados con lo que había antes |
| Acciones sugeridas | Reglas explícitas según la causa y los patrones encontrados |
| Borrador de postmortem | Markdown en formato sin culpables, listo para la wiki |

## Cómo detecta las anomalías

Para cada servicio calcula por minuto la tasa de error y la latencia p95. Compara cada minuto con el comportamiento típico del servicio usando un **z-score robusto**: mediana y MAD (desviación absoluta mediana) en lugar de promedio y desviación estándar. Así un pico no distorsiona la línea base. Un minuto es anómalo si se aleja más de 4 desviaciones robustas y tiene al menos 3 errores; un error aislado no abre un incidente.

Las conclusiones son hipótesis con su evidencia. Una persona las confirma antes de cerrar el postmortem.

## Uso

**En el navegador:** `docs/demo.html` → «Analizar incidente».

**Línea de comandos** (Node.js 18 o superior):

```bash
node cli.js samples/despliegue.jsonl                 # imprime el postmortem
node cli.js mis-logs.jsonl --slo 99.95 --out pm.md   # guarda el borrador
npm test                                              # 32 pruebas
```

## Formato de los logs

JSON Lines, un objeto por línea:

```json
{"ts":"2026-11-28T14:05:00Z","kind":"change","service":"payments-api","type":"deploy","msg":"Despliegue v2.14.0"}
{"ts":"2026-11-28T14:08:12Z","service":"payments-api","level":"ERROR","msg":"DB connection pool exhausted","status":500,"latency_ms":3010}
{"ts":"2026-11-28T14:16:15Z","kind":"alert","service":"checkout","name":"CheckoutErrorRateHigh","state":"firing"}
```

O texto plano: `<fecha> <NIVEL> <servicio> <mensaje>`. `CHANGE` va seguido del tipo (`deploy`, `job`, `config`…) y `ALERT` del estado (`firing`, `resolved`, `ok`). Las fechas pueden ser ISO 8601 o epoch; sin zona horaria se toman como UTC. Las líneas que no se entienden se ignoran y se informan.

## Estructura

```
docs/engine.js      motor de análisis (navegador y Node, sin dependencias)
docs/demo.html      interfaz web
docs/index.html     portafolio
docs/samples.js     ejemplos para la web (generado)
cli.js              línea de comandos
samples/*.jsonl     logs de ejemplo (generados)
scripts/generate-samples.js   generador determinista de los ejemplos
test/engine.test.js           pruebas
```

## Cómo se conecta a la operación

Hoy el asistente analiza logs exportados en un formato común (JSON Lines o texto). En producción, la integración tiene tres piezas y el motor no cambia:

| Pieza | Qué hace | Ejemplo en AWS |
|---|---|---|
| Conectores | Traducen cada fuente al formato común | CloudWatch Logs (logs), pipeline de CI/CD y EventBridge Scheduler (despliegues y jobs), CloudWatch Alarms (alertas) |
| Disparador | Corre el análisis cuando suena una alarma | Regla de EventBridge que invoca una función Lambda con este motor |
| Salida | Publica el borrador donde trabaja el equipo | Canal del incidente en Slack, ticket en Jira o wiki |

Separar el análisis de las fuentes permite cambiar de proveedor de logs sin tocar la lógica.

## Calidad y pruebas

El proyecto tiene 32 pruebas automatizadas, entre ellas:

- Con tráfico normal no inventa incidentes, y un error aislado no abre uno.
- Una reversión hecha después del inicio no se toma como causa.
- El job que causa la falla se identifica aunque ese servicio no registre errores propios.
- Entradas reales difíciles: una fecha mal escrita no agota la memoria, las fechas sin zona horaria se toman como UTC, se aceptan fechas en epoch y una línea sin nivel se reporta en vez de leerse mal.
- Una alerta de otro servicio no falsea el tiempo de detección, y un cambio lejano en un servicio no afectado no se vuelve la causa probable.
- Los ejemplos publicados coinciden con el generador, y la web y la CLI usan el mismo motor.

En la interfaz, el contenido de los logs se muestra siempre como texto. Lo verifiqué cargando un log con HTML y JavaScript maliciosos.

## Próximos pasos

- Leer directamente de CloudWatch Logs o de un bucket S3.
- Correlación con métricas de infraestructura (CPU, conexiones a la base de datos).
- Redacción del resumen con un modelo de lenguaje, manteniendo la evidencia calculada.
