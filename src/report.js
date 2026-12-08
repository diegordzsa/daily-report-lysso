import { pathToFileURL } from 'node:url';
import {
  fetchShopifyOrders, fetchShopifyFunnel, fetchShopifySalesByCountry, getYesterday,
} from './shopify.js';
import { fetchMetaAds, fetchMetaAdsByCountry, fetchAllAdAccountInfo } from './meta.js';
import { hoursSinceDayClose } from './freshness.js';
import { explainHttpError } from './http.js';
import { generateDiagnosis } from './claude.js';
import { sendToSlack, formatReport } from './slack.js';
import {
  STORE_NAME, META_ACCESS_TOKEN,
  SLACK_WEBHOOK_URL, SUBSCRIPTION_FIRST_ORDER_TAG, SUBSCRIPTION_TAG,
  META_ACCOUNT_TIMEZONE, STORE_TIMEZONE, MIN_HOURS_AFTER_CLOSE, MAX_WAIT_MINUTES,
  AD_CURRENCY_CODE, STORE_CURRENCY_CODE,
  ALERT_ON_FAILURE, ATTEMPT_LABEL,
} from './config.js';

// Un aviso de fallo, publicado solo si a este intento le toca avisar. Los
// reintentos del dia comparten el mismo diagnostico, asi que repetirlo en el canal
// no anade informacion: solo entierra el mensaje que si importa.
async function avisar({ emoji, titulo, fecha, cuerpo }) {
  if (!ALERT_ON_FAILURE) {
    console.warn(
      '[Aviso] Suprimido en este intento (ALERT_ON_FAILURE=false). ' +
      'Si el fallo persiste, el respaldo final del dia si avisara.'
    );
    return;
  }
  const intento = ATTEMPT_LABEL ? ` — ${ATTEMPT_LABEL}` : '';
  await sendToSlack(SLACK_WEBHOOK_URL,
    `${emoji} *${STORE_NAME} — ${titulo}${intento}*\n${fecha}\n\n${cuerpo}`);
}

// Meta sigue agregando gasto durante horas despues de que cierra el dia en la
// timezone de la cuenta. Publicar antes de tiempo subestima el spend, lo que
// infla ROAS y MER. Preferimos no publicar a publicar cifras incorrectas.
async function assertMetaDataIsSettled(reportDate) {
  const accounts = await fetchAllAdAccountInfo(META_ACCESS_TOKEN);

  // Con varias cuentas, manda la que cierra el dia MAS TARDE: hasta que esa no
  // consolida, el gasto total esta subestimado.
  let timeZone = null;
  let hours = Infinity;
  for (const acc of accounts) {
    const label = acc.name || `act_${acc.accountId}`;
    const tz = acc.timeZone || META_ACCOUNT_TIMEZONE;
    if (!acc.timeZone) {
      console.warn(`[Freshness] ${label}: usando fallback META_ACCOUNT_TIMEZONE=${tz}`);
    }
    if (tz !== STORE_TIMEZONE) {
      console.warn(
        `[Freshness] La cuenta ${label} (${tz}) y la tienda (${STORE_TIMEZONE}) estan en ` +
        `zonas distintas: "ayer" puede no ser el mismo dia en las dos fuentes.`
      );
    }
    // La moneda de la cuenta decide en que unidad viene el gasto. Si cambia y no se
    // actualiza AD_CURRENCY_CODE, la conversion a moneda de tienda queda muda pero
    // equivocada — asi que se avisa fuerte.
    if (acc.currency && acc.currency !== AD_CURRENCY_CODE) {
      console.error(
        `[Moneda] La cuenta ${label} factura en ${acc.currency} pero AD_CURRENCY_CODE=${AD_CURRENCY_CODE}. ` +
        `Corrige el workflow: el gasto convertido y el MER-ROAS estan mal.`
      );
    }
    acc.label = label;
    acc.zone = tz;
    const h = hoursSinceDayClose(reportDate, tz);
    console.log(`[Freshness] ${label}: ${reportDate} cerro hace ${h.toFixed(2)} h en ${tz}`);
    if (h < hours) { hours = h; timeZone = tz; }
  }

  // Sumar gasto de dos cuentas que facturan en monedas distintas da un numero
  // sin unidad. Mejor no publicar y decir por que.
  const currencies = [...new Set(accounts.map(a => a.currency).filter(Boolean))];
  if (currencies.length > 1) {
    const detalle = accounts.map(a => `${a.name || `act_${a.accountId}`}: ${a.currency ?? '?'}`).join(', ');
    console.error(`[Moneda] Las cuentas de Meta facturan en monedas distintas (${detalle}).`);
    await avisar({
      emoji: ':warning:',
      titulo: 'Reporte Diario NO publicado',
      fecha: reportDate,
      cuerpo:
        `Las cuentas de Meta facturan en monedas distintas (${detalle}) y el reporte ` +
        `solo sabe sumar gasto en una (${AD_CURRENCY_CODE}). Hay que ajustar el codigo ` +
        `antes de sumarlas.`,
    });
    process.exit(1);
  }

  console.log(
    `[Freshness] ${reportDate} cerro hace ${hours.toFixed(2)} h en ${timeZone} ` +
    `(minimo requerido: ${MIN_HOURS_AFTER_CLOSE} h)`
  );

  // Margen: si solo faltan unos minutos, esperar es mejor que abortar. Abortar
  // publica un aviso en el canal (la entrega si avisa) y el reporte acaba saliendo
  // con el respaldo, con su jitter de horas.
  const esperaMs = waitMsToReachMinimum(hours);
  if (esperaMs > 0) {
    const faltanMin = (MIN_HOURS_AFTER_CLOSE - hours) * 60;
    console.log(
      `[Freshness] Faltan ${faltanMin.toFixed(1)} min para el minimo de ${MIN_HOURS_AFTER_CLOSE} h ` +
      `en ${timeZone}: se espera ${(esperaMs / 60000).toFixed(1)} min en vez de abortar ` +
      `(margen MAX_WAIT_MINUTES=${MAX_WAIT_MINUTES}).`
    );
    await new Promise(resolve => setTimeout(resolve, esperaMs));
    hours = hoursSinceDayClose(reportDate, timeZone);
    console.log(`[Freshness] Tras la espera: ${hours.toFixed(2)} h desde el cierre en ${timeZone}.`);
  }

  if (hours >= MIN_HOURS_AFTER_CLOSE) return { timeZone, hours, accounts };

  const reason = hours < 0
    ? `el dia todavia no termina en ${timeZone} (faltan ${(-hours).toFixed(1)} h)`
    : `solo han pasado ${hours.toFixed(1)} h desde el cierre, el minimo es ${MIN_HOURS_AFTER_CLOSE} h`;

  console.error(`Datos de Meta sin consolidar: ${reason}`);
  await avisar({
    emoji: ':hourglass_flowing_sand:',
    titulo: 'Reporte Diario NO publicado',
    fecha: reportDate,
    cuerpo:
      `Meta aun no consolida el gasto: ${reason}.\n` +
      `No se publica el reporte para no dar cifras incorrectas ` +
      `(un gasto subestimado infla ROAS y MER).`,
  });
  process.exit(1);
}

// Cuanto esperar (ms) para llegar al minimo de horas post-cierre. 0 = no esperar:
// o ya se llego, o falta demasiado y toca abortar. Lleva 30 s de colchon para no
// volver a quedarse a un segundo del limite tras la espera.
export function waitMsToReachMinimum(hours, minHours = MIN_HOURS_AFTER_CLOSE, maxWaitMin = MAX_WAIT_MINUTES) {
  const faltanMin = (minHours - hours) * 60;
  if (faltanMin <= 0 || faltanMin > maxWaitMin) return 0;
  return Math.ceil(faltanMin * 60 + 30) * 1000;
}

// Tipo de cambio de la moneda de la cuenta de ads a la moneda de la tienda.
// Devuelve null si no se pudo obtener: es preferible marcar el MER-ROAS como no
// disponible que publicar una division entre dos monedas distintas.
async function fetchAdToStoreRate() {
  if (AD_CURRENCY_CODE === STORE_CURRENCY_CODE) return 1;
  try {
    const res = await fetch(
      `https://api.frankfurter.app/latest?from=${AD_CURRENCY_CODE}&to=${STORE_CURRENCY_CODE}`
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const rate = json.rates?.[STORE_CURRENCY_CODE];
    if (!rate) throw new Error('respuesta sin tipo de cambio');
    console.log(`[FX] ${AD_CURRENCY_CODE}→${STORE_CURRENCY_CODE} rate=${rate}`);
    return rate;
  } catch (err) {
    console.warn(`[FX] No se pudo obtener el tipo de cambio: ${err.message}`);
    return null;
  }
}

async function run() {
  const yesterday = getYesterday();
  const { accounts: adAccounts } = await assertMetaDataIsSettled(yesterday);

  // El embudo de sesiones de Shopify es un extra: si falla (p. ej. el token aun
  // no tiene `read_reports`) el reporte sale igual, con la seccion marcada como
  // no disponible. Pedidos y gasto si son imprescindibles.
  const funnelPromise = fetchShopifyFunnel(yesterday).then(
    data => ({ data, error: null }),
    err => {
      console.warn(`[Shopify] Embudo de conversion no disponible: ${err.message}`);
      return { data: null, error: err.message };
    },
  );

  // Desglose por pais (Espana, Mexico, Chile...): tambien es un extra. Sin ventas
  // por pais no hay seccion; sin gasto por pais la seccion sale sin ROAS.
  const optional = (promise, what) => promise.then(
    data => ({ data, error: null }),
    err => {
      console.warn(`[${what}] no disponible: ${err.message}`);
      return { data: null, error: err.message };
    },
  );
  const salesByCountryPromise = optional(fetchShopifySalesByCountry(yesterday), 'Shopify ventas por pais');
  const adsByCountryPromise = optional(fetchMetaAdsByCountry(META_ACCESS_TOKEN, yesterday), 'Meta gasto por pais');

  let metaData, shopifyData;
  try {
    [metaData, shopifyData] = await Promise.all([
      fetchMetaAds(META_ACCESS_TOKEN, yesterday),
      fetchShopifyOrders(),
    ]);
  } catch (err) {
    console.error('API fetch failed:', err.message);
    // Ya se reintento con backoff dentro de fetchWithRetry: si llegamos aqui, el
    // fallo persiste y hace falta que alguien actue. El mensaje dice que mirar.
    const explanation = explainHttpError(err);
    const attempts = err.attempts > 1 ? ` (tras ${err.attempts} intentos)` : '';
    await avisar({
      emoji: ':warning:',
      titulo: 'Reporte Diario FALLIDO',
      fecha: yesterday,
      cuerpo:
        `No se pudieron obtener datos${attempts}.\n` +
        `Error: ${err.message}` +
        (explanation ? `\n\n:wrench: *Que hacer:* ${explanation}` : ''),
    });
    process.exit(1);
  }

  // Una linea por cuenta con su gasto y las horas que llevaba cerrado su dia al
  // leerlo. Es la muestra para medir la deriva de consolidacion: se cruza contra
  // Ads Manager dias despues (sobre todo EASY_04, que se lee a ~3 h del cierre).
  // En Slack no van las horas: solo aqui.
  for (const acc of adAccounts) {
    const spend = metaData
      .filter(r => String(r.account_id) === String(acc.accountId))
      .reduce((s, r) => s + (Number(r.spend) || 0), 0);
    console.log(
      `[Deriva] ${acc.label} ${yesterday} tz=${acc.zone} ` +
      `h=${hoursSinceDayClose(yesterday, acc.zone).toFixed(2)} ` +
      `spend=${spend.toFixed(2)} ${acc.currency ?? AD_CURRENCY_CODE}`
    );
  }

  console.log(`[Debug] Yesterday: ${yesterday}`);
  console.log(`[Debug] Meta rows: ${metaData.length}, Shopify rows: ${shopifyData.length}`);

  // Cero filas NO es un fallo. Si llegamos aqui es que las dos APIs contestaron
  // 200: `fetchWithRetry` lanza ante cualquier status de error, asi que un token
  // revocado (401), una tienda congelada (402) o un scope que falta (403) habrian
  // salido por el `catch` de arriba con su mensaje. Un cuerpo vacio con 200 es un
  // dato: ese dia no hubo entrega de ads ni pedidos.
  //
  // Antes esto publicaba "verifica que los tokens siguen activos" y salia con
  // exit 1. Del 15 al 17 de agosto de 2026 mando a revisar unas credenciales que
  // estaban perfectas, tres veces al dia: el exit 1 hacia que el guard del
  // backstop no viera ninguna ejecucion correcta y los dos respaldos repitieran el
  // mismo aviso.
  const sinActividad = metaData.length === 0 && shopifyData.length === 0;
  if (sinActividad) {
    console.log(
      'Sin actividad: 0 filas de Meta y 0 pedidos de Shopify, con 200 en las dos. ' +
      'Se publica el reporte en ceros.'
    );
  }

  const adToStoreRate = await fetchAdToStoreRate();
  const funnel = await funnelPromise;
  const [salesByCountry, adsByCountry] = await Promise.all([salesByCountryPromise, adsByCountryPromise]);
  const metrics = calculateMetrics(metaData, shopifyData, adToStoreRate, funnel.data, {
    salesByCountry: salesByCountry.data,
    adsByCountry: adsByCountry.data,
  });
  metrics.storeFunnelError = funnel.error;
  metrics.countrySalesError = salesByCountry.error;
  metrics.countryAdsError = adsByCountry.error;
  if (metrics.countryBreakdown) {
    const cb = metrics.countryBreakdown;
    console.log(`[Debug] Por pais: ${cb.rows.map(r =>
      `${r.country} ${r.netSales.toFixed(2)}/${r.spend.toFixed(2)}`).join(', ')} ` +
      `(suma ventas ${cb.totalSales.toFixed(2)} vs Net Sales ${metrics.shopifyRevenue.toFixed(2)})`);
  }

  const subs = metrics.subscriptions;
  console.log(`[Debug] Orders: ${metrics.shopifyOrders}, Net Sales: ${metrics.shopifyRevenue.toFixed(2)}, ` +
    `subs primeras: ${subs.first.count} (${subs.first.sales.toFixed(2)}), ` +
    `renovaciones: ${subs.recurring.count} (${subs.recurring.sales.toFixed(2)})`);
  console.log(`[Debug] adSpend=${metrics.adSpend.toFixed(2)} ${AD_CURRENCY_CODE}, ` +
    `adSpendStore=${metrics.adSpendStore?.toFixed(2) ?? 'n/d'} ${STORE_CURRENCY_CODE}, ` +
    `merROAS=${metrics.merROAS?.toFixed(2) ?? 'n/d'}`);

  let diagnosis;
  try {
    diagnosis = await generateDiagnosis(metrics, { sinActividad });
  } catch (err) {
    console.error('Claude diagnosis failed:', err.message, err.status ?? '', err.error ?? '');
    diagnosis = 'Diagnostico no disponible — error al generar analisis.';
  }

  const reportText = formatReport({
    date: yesterday,
    metrics,
    diagnosis,
    adAccounts: adAccounts.map(a => ({ name: a.label, timeZone: a.zone })),
    sinActividad,
  });

  try {
    await sendToSlack(SLACK_WEBHOOK_URL, reportText);
    console.log('Report sent to Slack successfully.');
  } catch (err) {
    console.error('Failed to send to Slack:', err.message);
    process.exit(1);
  }
}

function sum(rows, field) {
  return rows.reduce((acc, row) => acc + (Number(row[field]) || 0), 0);
}

// Shopify devuelve los tags como un solo string separado por comas. Se comparan
// tag a tag y sin mayusculas: con un `includes` sobre el string entero,
// "Kaching Subscription" casaba tambien dentro de "Kaching Subscription First
// Order" y cada primer pedido contaba ademas como renovacion.
function tagSet(row) {
  return new Set(String(row.order_tags || '')
    .split(',').map(t => t.trim().toLowerCase()).filter(Boolean));
}

// 'first' = primer pedido de una suscripcion (alta nueva), 'recurring' = cobro de
// renovacion, null = compra normal.
export function classifySubscription(row) {
  const tags = tagSet(row);
  if (tags.has(SUBSCRIPTION_FIRST_ORDER_TAG.toLowerCase())) return 'first';
  if (row.order_source === 'subscription_contract') return 'recurring';
  if (tags.has(SUBSCRIPTION_TAG.toLowerCase())) return 'recurring';
  return null;
}

function summarizeSubscriptions(orderRows) {
  const out = { first: { count: 0, sales: 0 }, recurring: { count: 0, sales: 0 } };
  for (const row of orderRows) {
    const kind = classifySubscription(row);
    if (!kind) continue;
    out[kind].count += 1;
    out[kind].sales += Number(row.order_net_sales) || 0;
  }
  return out;
}

// Un pais con gasto pero sin ventas se muestra igual (es justo el que interesa
// ver), salvo que su gasto sea residual: Meta reparte centimos en paises donde
// nadie apunta (gente de viaje). Esos van juntos en "Otros".
const MIN_SPEND_SHARE_TO_LIST = 0.02;

// Ventas (Shopify, moneda tienda) y gasto (Meta, moneda ads) cruzados por codigo de
// pais ISO. El MER-ROAS de cada pais divide ventas entre gasto convertido a moneda
// de tienda, igual que el MER-ROAS total. null = no hay datos de ventas por pais.
export function buildCountryBreakdown(salesByCountry, adsByCountry, adToStoreRate) {
  if (!salesByCountry) return null;
  const ads = adsByCountry ?? [];
  const totalSales = salesByCountry.reduce((s, r) => s + r.netSales, 0);
  const totalSpend = ads.reduce((s, r) => s + r.spend, 0);

  const byCode = new Map();
  const entry = (country) => {
    if (!byCode.has(country)) {
      byCode.set(country, { country, orders: 0, netSales: 0, spend: 0, purchaseValue: 0 });
    }
    return byCode.get(country);
  };
  for (const r of salesByCountry) {
    const e = entry(r.country);
    e.orders += r.orders;
    e.netSales += r.netSales;
  }
  for (const r of ads) {
    const e = entry(r.country);
    e.spend += r.spend;
    e.purchaseValue += r.purchaseValue;
  }

  const listed = [];
  const otros = { country: 'OTROS', orders: 0, netSales: 0, spend: 0, purchaseValue: 0 };
  for (const e of byCode.values()) {
    const relevant = e.orders > 0 || e.netSales !== 0
      || (totalSpend > 0 && e.spend / totalSpend >= MIN_SPEND_SHARE_TO_LIST);
    if (relevant) {
      listed.push(e);
    } else {
      otros.orders += e.orders;
      otros.netSales += e.netSales;
      otros.spend += e.spend;
      otros.purchaseValue += e.purchaseValue;
    }
  }
  listed.sort((a, b) => b.netSales - a.netSales || b.spend - a.spend);
  if (otros.spend > 0 || otros.netSales !== 0) listed.push(otros);

  const rows = listed.map(e => {
    const spendStore = adToStoreRate == null ? null : e.spend * adToStoreRate;
    return {
      ...e,
      share: totalSales > 0 ? (e.netSales / totalSales) * 100 : 0,
      spendStore,
      // Sin gasto no hay ROAS que calcular (null), no un 0x.
      merROAS: spendStore != null && spendStore > 0 ? e.netSales / spendStore : null,
      metaROAS: e.spend > 0 ? e.purchaseValue / e.spend : null,
    };
  });

  return { rows, totalSales, adsAvailable: adsByCountry != null };
}

// Exportada para poder probar el caso "las dos fuentes vacias" sin tocar las APIs:
// es el que dejo el reporte en rojo tres dias de agosto de 2026.
export function calculateMetrics(
  metaRows, shopifyRows, adToStoreRate, storeFunnel = null,
  { salesByCountry = null, adsByCountry = null } = {},
) {
  // Todo lo que sale de Meta viene en la moneda de la cuenta de ads.
  const adSpend = sum(metaRows, 'spend');
  const impressions = sum(metaRows, 'impressions');
  const clicks = sum(metaRows, 'clicks');
  const linkClicks = sum(metaRows, 'actions_link_click');
  const addToCarts = sum(metaRows, 'actions_offsite_conversion_fb_pixel_add_to_cart');
  const checkoutsInitiated = sum(metaRows, 'actions_offsite_conversion_fb_pixel_initiate_checkout');
  const metaOrders = sum(metaRows, 'actions_offsite_conversion_fb_pixel_purchase');
  const metaAttributedRevenue = sum(metaRows, 'action_values_offsite_conversion_fb_pixel_purchase');

  // Desglose del gasto por cuenta (EASY_02, EASY_04...), en el orden en que
  // llegan. Con una sola cuenta el reporte no lo muestra.
  const spendByAccount = [];
  for (const row of metaRows) {
    const name = row.account_name || 'Meta';
    const entry = spendByAccount.find(e => e.name === name);
    if (entry) entry.spend += Number(row.spend) || 0;
    else spendByAccount.push({ name, spend: Number(row.spend) || 0 });
  }

  // Gasto y revenue atribuido estan los dos en moneda de ads: el ratio es valido
  // sin convertir nada.
  const metaROAS = adSpend > 0 ? metaAttributedRevenue / adSpend : 0;
  const cpo = metaOrders > 0 ? adSpend / metaOrders : 0;
  const ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;
  const addToCartRate = linkClicks > 0 ? (addToCarts / linkClicks) * 100 : 0;
  const checkoutRate = addToCarts > 0 ? (checkoutsInitiated / addToCarts) * 100 : 0;
  const purchaseRate = checkoutsInitiated > 0 ? (metaOrders / checkoutsInitiated) * 100 : 0;

  // Lo que sale de Shopify viene en la moneda de la tienda.
  const shopifyRevenue = sum(shopifyRows, 'order_net_sales');
  const shopifyOrders = sum(shopifyRows, 'order_count');
  const shopifyAOV = shopifyOrders > 0 ? shopifyRevenue / shopifyOrders : 0;

  // El MER-ROAS cruza las dos fuentes, asi que exige misma moneda. Sin tipo de
  // cambio se queda en null y el reporte lo marca como no disponible: un MER
  // calculado con monedas distintas es un numero falso con pinta de correcto.
  const adSpendStore = adToStoreRate == null ? null : adSpend * adToStoreRate;
  const merROAS = adSpendStore == null
    ? null
    : (adSpendStore > 0 ? shopifyRevenue / adSpendStore : 0);

  const orderRows = shopifyRows.filter(r => Number(r.order_count) > 0);
  // Ya van incluidas en Ordenes y Net Sales: esto solo dice cuantas son subs.
  const subscriptions = summarizeSubscriptions(orderRows);

  // Embudo de la tienda, con los mismos porcentajes que muestra Shopify en
  // Analytics: cada paso sobre el TOTAL de sesiones (no sobre el paso anterior).
  // `conversionRate` es el "Conversion rate" de Shopify. null = no disponible.
  const pct = (part, total) => (total > 0 ? (part / total) * 100 : 0);
  const storeFunnelData = storeFunnel && {
    ...storeFunnel,
    cartRate: pct(storeFunnel.cartSessions, storeFunnel.sessions),
    checkoutRate: pct(storeFunnel.checkoutSessions, storeFunnel.sessions),
    conversionRate: pct(storeFunnel.convertedSessions, storeFunnel.sessions),
  };

  return {
    storeFunnel: storeFunnelData,
    countryBreakdown: buildCountryBreakdown(salesByCountry, adsByCountry, adToStoreRate),
    adSpend, adSpendStore, adToStoreRate, spendByAccount,
    impressions, clicks, linkClicks, addToCarts,
    checkoutsInitiated, metaOrders, metaAttributedRevenue,
    metaROAS, merROAS, cpo, ctr, addToCartRate, checkoutRate, purchaseRate,
    shopifyRevenue, shopifyOrders, shopifyAOV,
    subscriptions,
  };
}

// Solo se ejecuta cuando este fichero es el que arranca (`node src/report.js`).
// Importarlo desde un test no debe disparar el reporte ni pegar a ninguna API.
// argv[1] no existe si a Node se le pasa el codigo por `-e`: sin la primera
// comprobacion, importar este modulo desde ahi revienta antes de nada.
const esPuntoDeEntrada = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (esPuntoDeEntrada) {
  run();
}
