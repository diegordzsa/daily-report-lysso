import {
  SHOPIFY_STORE_DOMAIN, SHOPIFY_API_VERSION, SHOPIFY_ACCESS_TOKEN,
  REPORT_DATE, STORE_TIMEZONE,
} from './config.js';
import { yesterdayInZone } from './freshness.js';
import { fetchWithRetry } from './http.js';

// "Ayer" en la timezone de la tienda, no en UTC. Con toISOString() el reporte se
// iba un dia atras en cuanto la hora local pasaba de la UTC (en Madrid, a partir
// de las 22:00 en verano).
export function getYesterday() {
  if (REPORT_DATE) return REPORT_DATE;
  return yesterdayInZone(STORE_TIMEZONE);
}

// La app de Shopify y la tienda estan en organizaciones distintas, asi que el
// grant `client_credentials` no aplica: el token es uno offline obtenido por
// authorization code grant y guardado en SHOPIFY_ACCESS_TOKEN.
export async function fetchShopifyOrders() {
  const accessToken = SHOPIFY_ACCESS_TOKEN;
  if (!accessToken) {
    throw new Error('Falta SHOPIFY_ACCESS_TOKEN (token offline del authorization code grant)');
  }

  const yesterday = getYesterday();
  // Ventana UTC holgada de +-1 dia alrededor del dia local. El recorte fino lo
  // hace el filtro por fecha local de abajo; la ventana solo evita paginar todo
  // el historico. Si se ajustase exacto a 00:00-23:59:59Z se perderian ordenes en
  // tiendas cuya timezone no sea UTC.
  const dayMs = 86400000;
  const minDate = new Date(Date.parse(`${yesterday}T00:00:00Z`) - dayMs).toISOString().slice(0, 10);
  const maxDate = new Date(Date.parse(`${yesterday}T00:00:00Z`) + dayMs).toISOString().slice(0, 10);

  const params = new URLSearchParams({
    status: 'any',
    created_at_min: `${minDate}T00:00:00Z`,
    created_at_max: `${maxDate}T23:59:59Z`,
    limit: '250',
    fields: 'id,created_at,subtotal_price,total_discounts,tags,source_name,line_items',
  });

  const allOrders = [];
  let url = `https://${SHOPIFY_STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/orders.json?${params}`;

  while (url) {
    console.log(`[Shopify] Fetching orders...`);
    const res = await fetchWithRetry(url, {
      headers: { 'X-Shopify-Access-Token': accessToken },
    }, { label: 'Shopify' });

    const json = await res.json();
    allOrders.push(...(json.orders || []));

    const link = res.headers.get('link');
    const next = link?.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : null;
  }

  console.log(`[Shopify] Got ${allOrders.length} total orders`);

  const yesterdayOrders = allOrders.filter(o => o.created_at?.slice(0, 10) === yesterday);
  console.log(`[Shopify] ${yesterdayOrders.length} orders for ${yesterday}`);

  return yesterdayOrders.map(order => ({
    date: yesterday,
    order_count: 1,
    order_net_sales: parseFloat(order.subtotal_price) || 0,
    order_tags: order.tags || '',
    // 'web' en el checkout; 'subscription_contract' en un cobro recurrente.
    order_source: order.source_name || '',
  }));
}

// Embudo de conversion "como en Shopify" (Analytics > Conversion rate breakdown):
// sesiones -> sesiones con anadido al carrito -> sesiones que llegaron al checkout
// -> sesiones que convirtieron. Sale del dataset `sessions` de ShopifyQL, que
// cuenta sesiones de la tienda online, no clicks de Meta: es el embudo de TODO el
// trafico, no solo el pagado.
//
// Requiere el scope `read_reports` (ademas de `read_orders`) y Admin API >= 2025-10.
// ShopifyQL interpreta las fechas en la timezone de la tienda, asi que
// SINCE/UNTIL con el mismo dia da exactamente el "ayer" local que usa el reporte.
export const FUNNEL_SHOPIFYQL = (date) =>
  `FROM sessions SHOW sessions, sessions_with_cart_additions, ` +
  `sessions_that_reached_checkout, sessions_that_completed_checkout ` +
  `SINCE ${date} UNTIL ${date}`;

async function runShopifyQL(shopifyql, { fetchImpl } = {}) {
  const url = `https://${SHOPIFY_STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  const query = `query($q: String!) {
    shopifyqlQuery(query: $q) {
      tableData { columns { name } rows }
      parseErrors
    }
  }`;
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables: { q: shopifyql } }),
  }, { label: 'Shopify', ...(fetchImpl ? { fetchImpl } : {}) });
  return res.json();
}

export async function fetchShopifyFunnel(date = getYesterday(), { fetchImpl } = {}) {
  console.log(`[Shopify] Fetching conversion funnel (ShopifyQL sessions)...`);
  return parseFunnelResponse(await runShopifyQL(FUNNEL_SHOPIFYQL(date), { fetchImpl }));
}

// GraphQL contesta 200 aunque falte el scope: el error viene en `errors` (p. ej.
// ACCESS_DENIED por no tener read_reports). Se convierte en excepcion con un
// mensaje que dice que hacer. Devuelve las filas como objetos {columna: valor}.
function shopifyqlRows(json) {
  if (json.errors?.length) {
    const msg = json.errors.map(e => e.message).join('; ');
    const denied = json.errors.some(e => e.extensions?.code === 'ACCESS_DENIED')
      || /access denied|read_reports/i.test(msg);
    throw new Error(denied
      ? `al token de Shopify le falta el scope read_reports (${msg})`
      : `ShopifyQL: ${msg}`);
  }
  const result = json.data?.shopifyqlQuery;
  if (result?.parseErrors?.length) {
    throw new Error(`ShopifyQL parse error: ${result.parseErrors.join('; ')}`);
  }
  // Las filas vienen como objetos por nombre de columna. Por si alguna version las
  // devuelve como arrays posicionales, se mapean con `columns`.
  const columns = (result?.tableData?.columns ?? []).map(c => c.name);
  return (result?.tableData?.rows ?? []).map(row => (Array.isArray(row)
    ? Object.fromEntries(columns.map((name, i) => [name, row[i]]))
    : row));
}

// Ventas por pais de envio, en moneda de la tienda. Verificado el 2026-12-02 contra
// el 1-dic: `net_sales` por pais de envio (ES 1398.09, CL 514.30, MX 242.71, US
// 100.90) suma exactamente lo mismo que el `subtotal_price` de los pedidos que usa
// el Net Sales del reporte (2256.00 EUR, 30 pedidos). Solo divergiria un dia con
// devoluciones: ShopifyQL las resta en la fecha de la devolucion. Mismo scope que
// el embudo (`read_reports`).
//
// Se agrupa por NOMBRE de pais ("Spain") y se traduce a codigo ISO aqui, porque
// `shipping_country_code` solo existe desde la API 2026-10: con la 2026-07 del
// reporte, el 2-dic la seccion salio "Column Not Found". Si `shipping_country`
// tampoco existiera, se reintenta con `billing_country` (que si esta documentado
// en 2026-07); en Lysso los dos dan practicamente lo mismo.
export const COUNTRY_DIMENSIONS = ['shipping_country', 'billing_country'];

export const SALES_BY_COUNTRY_SHOPIFYQL = (date, dimension = COUNTRY_DIMENSIONS[0]) =>
  `FROM sales SHOW orders, net_sales GROUP BY ${dimension} ` +
  `SINCE ${date} UNTIL ${date}`;

export async function fetchShopifySalesByCountry(date = getYesterday(), { fetchImpl } = {}) {
  for (const [i, dimension] of COUNTRY_DIMENSIONS.entries()) {
    console.log(`[Shopify] Fetching sales by country (ShopifyQL sales, ${dimension})...`);
    try {
      return parseSalesByCountryResponse(
        await runShopifyQL(SALES_BY_COUNTRY_SHOPIFYQL(date, dimension), { fetchImpl }), dimension);
    } catch (err) {
      const last = i === COUNTRY_DIMENSIONS.length - 1;
      if (last || !/parse error/i.test(err.message)) throw err;
      console.warn(`[Shopify] ${dimension} no vale en la API ${SHOPIFY_API_VERSION}: ${err.message}`);
    }
  }
}

// Nombre de pais en ingles (como lo devuelve ShopifyQL) -> codigo ISO de 2 letras,
// para cruzarlo con el `country` de Meta. Se construye una vez con los nombres de
// Intl, que son los mismos CLDR que usa Shopify ("Spain", "Mexico", "Chile").
let countryCodesByName = null;
export function countryCodeFromName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return '??';
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  if (!countryCodesByName) {
    countryCodesByName = new Map();
    const names = new Intl.DisplayNames(['en'], { type: 'region' });
    const A = 65;
    for (let a = 0; a < 26; a++) {
      for (let b = 0; b < 26; b++) {
        const code = String.fromCharCode(A + a, A + b);
        let label;
        try { label = names.of(code); } catch { continue; }
        if (label && label !== code) countryCodesByName.set(label.toLowerCase(), code);
      }
    }
  }
  // Sin equivalencia se devuelve el nombre tal cual: sale en el reporte con sus
  // ventas, solo que sin cruzarse con el gasto de Meta.
  return countryCodesByName.get(raw.toLowerCase()) ?? raw;
}

// [{ country: 'ES', orders, netSales }]. Un pedido sin direccion (p. ej. producto
// digital) viene sin pais y se agrupa como '??'.
export function parseSalesByCountryResponse(json, dimension = COUNTRY_DIMENSIONS[0]) {
  return shopifyqlRows(json).map(row => ({
    country: countryCodeFromName(row[dimension]),
    orders: Number(row.orders) || 0,
    netSales: Number(row.net_sales) || 0,
  }));
}

export function parseFunnelResponse(json) {
  const row = shopifyqlRows(json)[0] ?? {};
  const n = (k) => Number(row[k]) || 0;
  return {
    sessions: n('sessions'),
    cartSessions: n('sessions_with_cart_additions'),
    checkoutSessions: n('sessions_that_reached_checkout'),
    convertedSessions: n('sessions_that_completed_checkout'),
  };
}
