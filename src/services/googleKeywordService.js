// بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيم
// src/services/googleKeywordService.js
//
// Lightweight client for Google Keyword Ideas.
// Used by GoogleEditor “Suggest Keywords” button.

let API_BASE = "http://localhost:5000";

try {
  if (
    typeof import.meta !== "undefined" &&
    import.meta &&
    import.meta.env &&
    (import.meta.env.VITE_API_BASE || import.meta.env.VITE_BACKEND_URL)
  ) {
    API_BASE =
      import.meta.env.VITE_API_BASE ||
      import.meta.env.VITE_BACKEND_URL ||
      API_BASE;
  }
} catch {
  // keep default
}

async function httpJson(method, path, body) {
  const url =
    path.startsWith("http://") || path.startsWith("https://")
      ? path
      : API_BASE + path;

  const headers = {
    "Content-Type": "application/json",
  };

  const opts = {
    method,
    headers,
    credentials: "include",
  };

  if (body !== undefined && body !== null) {
    opts.body = JSON.stringify(body);
  }

  console.log(`🌐 [HTTP] ${method} ${url}`, { body });

  const res = await fetch(url, opts);
  let json = {};
  try {
    json = await res.json();
  } catch {
    json = {};
  }

  return { status: res.status, ok: res.ok, data: json };
}

// Compute estimated CPC in account currency from low/high top-of-page bid micros.
// - If both low & high are present → use their midpoint.
// - If only one is present → use that.
// - If none are valid → return null.
function computeEstCpcFromMicros(low, high) {
  const lo = Number(low);
  const hi = Number(high);
  const hasLo = Number.isFinite(lo) && lo > 0;
  const hasHi = Number.isFinite(hi) && hi > 0;

  if (!hasLo && !hasHi) return null;

  const micros = hasLo && hasHi ? (lo + hi) / 2 : hasLo ? lo : hi;
  // micros → units, rounded to 2 decimals
  return Math.round((micros / 1_000_000) * 100) / 100;
}
/**
 * Fetch keyword ideas from backend.
 *
 * @param {Object} params
 * @param {string} params.customerId         - Google Ads customer ID (digits only).
 * @param {string=} params.loginCustomerId   - Optional MCC login customer ID.
 * @param {string=} params.url               - Landing page URL.
 * @param {string[]=} params.productsServices - Seed terms (from Products & Services).
 * @param {string[]=} params.geoTargets      - Country codes, e.g. ["US"].
 * @param {string[]=} params.languages       - Language codes, e.g. ["en"].
 * @param {number=} params.limit             - Max ideas to request.
 */
export async function fetchKeywordIdeas({
  customerId,
  loginCustomerId,
  url,
  productsServices,
  geoTargets,
  languages,
  limit = 20,
}) {
  const payload = {
    customerId,
    url,
    productsServices: Array.isArray(productsServices)
      ? productsServices.filter(Boolean)
      : [],
    geoTargets: Array.isArray(geoTargets) ? geoTargets.filter(Boolean) : [],
    languages: Array.isArray(languages) ? languages.filter(Boolean) : [],
    limit,
  };

  if (loginCustomerId) {
    payload.loginCustomerId = loginCustomerId;
  }

  const { status, data } = await httpJson(
    "POST",
    "/google/keywords/suggest",
    payload
  );

  if (status === 400 && data && data.error === "missing_customer_id") {
    const err = new Error("customer_id_missing");
    err.code = "customer_id_missing";
    throw err;
  }

  if (!data || data.ok !== true) {
    const err = new Error(data?.error || "keyword_suggest_failed");
    err.code = data?.error || "keyword_suggest_failed";
    throw err;
  }

  const items = Array.isArray(data.items) ? data.items : [];

  return items.map((x) => ({
    ...x,
    estCpc: computeEstCpcFromMicros(
      x.low_top_of_page_bid_micros,
      x.high_top_of_page_bid_micros
    ),
  }));
}
