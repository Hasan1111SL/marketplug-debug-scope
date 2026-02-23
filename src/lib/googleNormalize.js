// src/lib/googleNormalize.js
// Normalize legacy Google node shape -> schema v1 shape expected by BE/validator.
// Safe, additive, no BE defaults; only FE-side shaping.

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Canonical plan detector (Phase 3)
 * If already canonical, we must PASS THROUGH with no reshaping/defaults.
 *
 * Canonical editor-ready signal:
 *   { campaign: {...}, adgroups: [...] }
 */
function isCanonicalGooglePlan(obj) {
  return (
    isPlainObject(obj) &&
    isPlainObject(obj.campaign) &&
    Array.isArray(obj.adgroups)
  );
}

/**
 * Phase 4 — Canonical (hydrate) -> Legacy cfg adapter
 *
 * Why:
 * - Hydration returns canonical Google plan: { campaign, adgroups, options }
 * - Your GoogleEditor UI largely expects the legacy cfg shape (flat-ish)
 * - This adapter bridges canonical -> legacy so hydration becomes visible in UI
 *
 * Rules:
 * - Pure  non-destructive: never invent defaults, only map what exists.
 * - Flatten text-asset objects like { text: "..." } into "..."
 */
export function canonicalGooglePlanToLegacyCfg(googlePlan) {
  if (!isCanonicalGooglePlan(googlePlan)) return {};

  const plan = googlePlan || {};
  const c = isPlainObject(plan.campaign) ? plan.campaign : {};

  const cfg = {};

  const toStr = (v) => {
    if (typeof v === "string") return v;
    if (v && typeof v === "object" && typeof v.text === "string") return v.text;
    return "";
  };

  const arrToStrs = (arr) =>
    Array.isArray(arr)
      ? arr
          .map(toStr)
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      : [];

  // ---- campaign identity / type ----
  // Legacy UI often uses cfg.type; canonical uses campaign.channel and/or campaign.type.
  if (c.channel != null) cfg.type = String(c.channel).toUpperCase();
  else if (c.type != null) cfg.type = String(c.type).toUpperCase();

  if (c.name != null) cfg.name = c.name;
  if (c.status != null) cfg.status = c.status;
  if (c.start_date != null) cfg.start_date = c.start_date;
  if (c.end_date != null) cfg.end_date = c.end_date;

  if (c.objective != null) cfg.objective = c.objective;

  // ---- budget ----
  // canonical: daily_budget_micros and/or campaign_budget_id/budget_id
  if (c.budget_mode != null) cfg.budget_mode = c.budget_mode;
  if (c.daily_budget_micros != null) cfg.daily_budget_micros = c.daily_budget_micros;
  if (c.campaign_budget_id != null) cfg.budget_id = String(c.campaign_budget_id);
  else if (c.budget_id != null) cfg.budget_id = c.budget_id;

  // ---- bidding ----
  // legacy editor expects cfg.bidding.*
  const bidding = {};
  if (c.bidding_strategy_type != null) bidding.strategy = String(c.bidding_strategy_type).toUpperCase();

  if (c.enable_target_cpa != null) bidding.tcpa_enabled = !!c.enable_target_cpa;
  if (c.target_cpa_micros != null) bidding.target_cpa_micros = c.target_cpa_micros;

  if (c.enable_ceiling != null) bidding.enable_ceiling = !!c.enable_ceiling;
  if (c.cpc_bid_ceiling_micros != null) bidding.cpc_bid_ceiling_micros = c.cpc_bid_ceiling_micros;

  if (c.enable_target_roas != null) bidding.roas_enabled = !!c.enable_target_roas;
  if (c.target_roas != null) bidding.target_roas = c.target_roas;

  if (Object.keys(bidding).length) cfg.bidding = bidding;

  // ---- targeting ----
  // legacy expects cfg.targeting.{countries,languages,networks}
  const tIn = isPlainObject(c.targeting) ? c.targeting : {};
  const targeting = {};

  if (Array.isArray(tIn.countries))
    targeting.countries = tIn.countries.map((x) => String(x));

  if (Array.isArray(tIn.languages))
    targeting.languages = tIn.languages.map((x) => String(x));

  if (isPlainObject(tIn.networks))
    targeting.networks = { ...tIn.networks };

  /* 🔥 FIX: Properly map canonical location into legacy cfg */
  if (isPlainObject(tIn.location)) {
    const loc = tIn.location;
    const locOut = {};
 
    if (loc.mode != null) locOut.mode = loc.mode;
    if (loc.selection != null) locOut.selection = loc.selection;

    if (Array.isArray(loc.include_admin))
      locOut.include_admin = [...loc.include_admin];

    if (Array.isArray(loc.exclude_admin))
      locOut.exclude_admin = [...loc.exclude_admin];

    if (Array.isArray(loc.include_radius))
      locOut.include_radius = [...loc.include_radius];

    if (Object.keys(locOut).length)
      targeting.location = locOut;
  }

  if (Object.keys(targeting).length)
    cfg.targeting = targeting;

  // ---- adgroups ----
  const ags = Array.isArray(plan.adgroups) ? plan.adgroups : [];
  if (ags.length) {
    cfg.adgroups = ags.map((ag) => {
      const aIn = isPlainObject(ag) ? ag : {};
      const out = {};

      if (aIn.name != null) out.name = aIn.name;
      if (aIn.status != null) out.status = aIn.status;
      if (aIn.cpc_bid_micros != null) out.cpc_bid_micros = aIn.cpc_bid_micros;
      if (aIn.id != null) out.id = String(aIn.id);

      const at = isPlainObject(aIn.targeting) ? aIn.targeting : {};
      if (Array.isArray(at.keywords)) out.keywords = [...at.keywords];
      if (Array.isArray(at.negative_keywords)) out.negatives = [...at.negative_keywords];
      if (Array.isArray(at.audiences)) out.audiences = [...at.audiences];
      if (isPlainObject(at.demographics)) out.demographics = { ...at.demographics };

      // Ads: flatten any {text} assets into strings to satisfy legacy editors
      if (Array.isArray(aIn.ads)) {
        out.ads = aIn.ads.map((ad) => {
          const adIn = isPlainObject(ad) ? ad : {};
          const adOut = {};

          if (adIn.type != null) adOut.type = adIn.type;
          if (adIn.status != null) adOut.status = adIn.status;
          if (adIn.business_name != null) adOut.business_name = adIn.business_name;

          if (Array.isArray(adIn.final_urls)) adOut.final_urls = arrToStrs(adIn.final_urls);
          if (Array.isArray(adIn.headlines)) adOut.headlines = arrToStrs(adIn.headlines);
          if (Array.isArray(adIn.descriptions)) adOut.descriptions = arrToStrs(adIn.descriptions);

          if (adIn.long_headline != null) {
            const lh = toStr(adIn.long_headline);
            if (lh) adOut.long_headline = lh;
          }

          if (adIn.path1 != null) adOut.path1 = adIn.path1;
          if (adIn.path2 != null) adOut.path2 = adIn.path2;
          if (adIn.call_to_action != null) adOut.call_to_action = adIn.call_to_action;

          // Assets passthrough if already object-shaped (RDA/DG logo etc.)
          if (isPlainObject(adIn.assets)) adOut.assets = { ...adIn.assets };

          // Demand Gen extra keys (pass-through if present)
          if (Array.isArray(adIn.images)) adOut.images = [...adIn.images];
          if (Array.isArray(adIn.cards)) adOut.cards = [...adIn.cards];
          if (adIn.video_url != null) adOut.video_url = adIn.video_url;
          if (adIn.video_asset_resource_name != null) adOut.video_asset_resource_name = adIn.video_asset_resource_name;
          if (adIn.headline != null) adOut.headline = toStr(adIn.headline) || adIn.headline;
          if (adIn.description != null) adOut.description = toStr(adIn.description) || adIn.description;

          return adOut;
        });
      }

      return out;
    });
  }

  // options passthrough (read_only/source) — editor may use it
  if (isPlainObject(plan.options)) cfg.options = { ...plan.options };

  // Asset groups (PMax) passthrough if present
  if (Array.isArray(plan.asset_groups)) cfg.asset_groups = plan.asset_groups.map((x) => ({ ...(x || {}) }));

  return cfg;
}



function sanitizeString(v) {
  return typeof v === "string" ? v : "";
}
function sanitizeArray(arr, mapper = (x) => x) {
  return Array.isArray(arr) ? arr.map(mapper) : [];
}
function nonEmptyStr(v) {
  return typeof v === "string" && v.trim().length > 0;
}
function truthyStrings(arr) {
  return sanitizeArray(arr, (x) => (typeof x === "string" ? x.trim() : x)).filter(Boolean);
}

function sanitizeDemographics(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const include = truthyStrings(raw.include);
  const exclude = truthyStrings(raw.exclude);
  const out = {};
  if (include.length) out.include = include;
  if (exclude.length) out.exclude = exclude;
  return Object.keys(out).length ? out : undefined;
}
function sanitizeAsset(obj) {
  // Keep only fields the schema/BE accept; drop UI-only like preview_url, width/height, etc.
  if (!obj || typeof obj !== "object") return undefined;
  const out = {};
  if (nonEmptyStr(obj.resource_name)) out.resource_name = String(obj.resource_name);
  if (nonEmptyStr(obj.data_url)) out.data_url = String(obj.data_url);
  if (nonEmptyStr(obj.src)) out.src = String(obj.src); // tolerated in draft; validator will gate in "real"
  return Object.keys(out).length ? out : undefined;
}
function sanitizeImageList(list) {
  // Accept strings (URLs) or objects; return compact array of asset objects
  const items = Array.isArray(list) ? list : [];
  const out = [];
  for (const it of items) {
    if (typeof it === "string" && nonEmptyStr(it)) {
      const s = sanitizeAsset({ src: it });
      if (s) out.push(s);
    } else if (it && typeof it === "object") {
      const s = sanitizeAsset(it);
      if (s) out.push(s);
    }
  }
  return out;
}
function sanitizeAdsAssetsContainer(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const out = {};
  const logo = sanitizeAsset(raw.logo);
  const square = sanitizeAsset(raw.square);
  const landscape = sanitizeAsset(raw.landscape);
  if (logo) out.logo = logo;
  if (square) out.square = square;
  if (landscape) out.landscape = landscape;
  return Object.keys(out).length ? out : undefined;
}

function normalizeTargetingLanguagesForLaunch(rawLanguages) {
  if (!Array.isArray(rawLanguages)) return [];

  const allowed =
    typeof window !== "undefined" &&
    window?.MP_GOOGLE?.allowed &&
    Array.isArray(window.MP_GOOGLE.allowed.languages)
      ? window.MP_GOOGLE.allowed.languages
      : [];

  const byCode = new Map();
  for (const entry of allowed) {
    if (!entry || typeof entry !== "object") continue;
    const code = typeof entry.code === "string" ? entry.code.trim().toLowerCase() : "";
    const languageConstant =
      typeof entry.language_constant === "string" ? entry.language_constant.trim() : "";
    if (code && languageConstant) byCode.set(code, languageConstant);
  }

  const seen = new Set();
  const out = [];

  for (const lang of rawLanguages) {
    let languageConstant = "";

    if (lang && typeof lang === "object" && !Array.isArray(lang)) {
      if (typeof lang.language_constant === "string" && lang.language_constant.trim()) {
        languageConstant = lang.language_constant.trim();
      } else if (typeof lang.code === "string" && lang.code.trim()) {
        languageConstant = byCode.get(lang.code.trim().toLowerCase()) || "";
      }
    } else if (typeof lang === "string" && lang.trim()) {
      languageConstant = byCode.get(lang.trim().toLowerCase()) || "";
    }

    if (!languageConstant || seen.has(languageConstant)) continue;
    seen.add(languageConstant);
    out.push({ language_constant: languageConstant });
  }

  return out;
}


// Audience normalization helper used by planner editors.
// This keeps all audience objects in a single canonical shape so
// FE → BE payloads are predictable even for legacy funnels.
export function normalizeAudience(a) {
  if (!a) return null;

  // Legacy string form (old funnels)
  if (typeof a === "string") {
    return {
      token: a,
      label: a,
      criterionId: null,
      type: "unknown",
      source: "legacy",
    };
  }

  const token = a.token ?? a.value ?? null;

  return {
    token,
    label: a.label ?? token ?? "Unnamed audience",
    criterionId:
      a.criterionId ??
      a.id ??
      null,
    type: a.type ?? "unknown",
    source: a.source ?? "snapshot",
  };
}


/**
 * Segment 2C — Snapshot -> Editor Plan
 * Ensures node.data.google exists and contains .campaign as the “ready” signal.
 *
 * Expected minimum:
 * {
 *   campaign: {...},
 *   adgroups: [...],
 *   ads: [...]
 * }
 */
export function normalizeGoogleSnapshotToPlan(snapshot) {

  const snap = snapshot && typeof snapshot === "object" ? snapshot : {};

  // Accept:
  // - import snapshot payload
  // - { seed: {...} }
  // - editor-ready seed already: { campaign, adgroups, ... } or { google_normalized: {...} }
  const seed = snap.seed && typeof snap.seed === "object" ? snap.seed : null;
  const raw =
    snap.google_normalized ||
    snap?.data?.google_normalized ||
    seed ||
    snap;

  // 🔵 Phase 3: if already canonical, pass-through (no defaults, no invention)
  if (isCanonicalGooglePlan(raw)) {
    return raw;
  }

  const campaign =
    raw.campaign && typeof raw.campaign === "object"
      ? raw.campaign
      : raw?.data?.campaign && typeof raw.data.campaign === "object"
        ? raw.data.campaign
        : {};

  let adgroups = Array.isArray(raw.adgroups)
    ? raw.adgroups
    : Array.isArray(raw?.data?.adgroups)
      ? raw.data.adgroups
      : [];

  const rootAds = Array.isArray(raw.ads)
    ? raw.ads
    : Array.isArray(raw?.data?.ads)
      ? raw.data.ads
      : [];

  // If ads exist at root, merge them into adgroups by ad_group_id (editor expects nested ads).
  if (rootAds.length && adgroups.length) {
    const byAgId = {};
    for (const ad of rootAds) {
      const agid = String(ad?.ad_group_id || ad?.adGroupId || ad?.ad_group || "").trim();
      if (!agid) continue;
      if (!byAgId[agid]) byAgId[agid] = [];
      byAgId[agid].push(ad);
    }

    adgroups = adgroups.map((ag) => {
      if (!ag || typeof ag !== "object") return {};
      const id = String(ag.id || ag.ad_group_id || ag.adGroupId || "").trim();
      // 🔵 Phase 3: do NOT invent fields.
      // If ag.ads exists, keep it. Otherwise, only attach ads if we actually have some.
      if (Array.isArray(ag.ads)) return { ...ag };
      const merged = byAgId[id];
      if (Array.isArray(merged) && merged.length) return { ...ag, ads: merged };
      return { ...ag };
    });
  } else {
    // 🔵 Phase 3: do NOT invent ads: [].
    // Preserve whatever snapshot provided.
    adgroups = adgroups.map((ag) => (ag && typeof ag === "object" ? { ...ag } : {}));
  }

  const plan = {
    campaign: { ...campaign },
    adgroups: adgroups.map((ag) => (ag && typeof ag === "object" ? { ...ag } : {})),
  };

  // Preserve asset_groups if present (PMax / some snapshots)
  if (Array.isArray(raw.asset_groups)) {
    plan.asset_groups = raw.asset_groups.map((x) => (x && typeof x === "object" ? { ...x } : {}));
  } else if (Array.isArray(raw?.data?.asset_groups)) {
    plan.asset_groups = raw.data.asset_groups.map((x) => (x && typeof x === "object" ? { ...x } : {}));
  }

  return plan;
}

/**
 * Segment 3 — SAFETY HELPER
 * Apply a normalized Google plan onto an existing node.data object WITHOUT
 * stripping MP-owned identifiers like `platform_entity_id`, `entity_map`, or `import`.
 *
 * This is additive and optional — but it prevents accidental overwrites when a caller
 * does `node.data = { platform:'google', google: plan }` and loses mapping fields.
 */
export function applyGooglePlanToNodeData(prevNodeData, plan) {
  const prev = prevNodeData && typeof prevNodeData === "object" ? prevNodeData : {};
  const nextPlan = plan && typeof plan === "object" ? plan : {};

  return {
    ...prev,
    platform: prev.platform || "google",
    platform_key: prev.platform_key || "google",
    platform_label: prev.platform_label || "Google",
    // Preserve mapping fields (do NOT invent)
    platform_entity_id: prev.platform_entity_id ?? null,
    entity_map: prev.entity_map ?? null,
    import: prev.import ?? null,
    google: nextPlan,
  };
}

 
export function normalizeGoogleForSchema(legacy) {
  const g = legacy ?? {};
  // 🔵 Phase 3: no silent defaults. If channel is missing, leave undefined and let validator gate.
  const channel = (g.channel || g.type || "").toString().toUpperCase() || undefined;

  // Do not invent adgroups array. Keep as-is.

  // Build "campaign" strictly from fields the UI already has
  const campaign = {};
  // Channel is required in campaign for clarity; mirror top-level channel
  if (channel) campaign.channel = channel;

  // Basic campaign identity
  if (g.name) campaign.name = g.name; // optional; many UIs set this elsewhere
  if (g.status != null) campaign.status = g.status;
  if (g.start_date != null) campaign.start_date = g.start_date;
  if (g.end_date != null) campaign.end_date = g.end_date;

  // Objective from editor / nested campaign → normalized campaign
  // Always ensure campaign.objective is populated so BE + gates see it.
  const rawObjective =
    g.objective != null
      ? g.objective
      : g.campaign && g.campaign.objective != null
      ? g.campaign.objective
      : null;

  if (rawObjective != null) {
    campaign.objective = String(rawObjective).toUpperCase();
  }

  // ✅ Shopping only for SHOPPING channel
  if (channel === "SHOPPING") {
    const s = g.shopping || {};
    // 🔵 Phase 3: no invention — only include fields if present
    const shopping = {};
    if (nonEmptyStr(s.merchant_id)) shopping.merchant_id = String(s.merchant_id);
    if (nonEmptyStr(s.sales_country)) shopping.sales_country = String(s.sales_country);
    if (Object.keys(shopping).length) {
      campaign.shopping = shopping;
    }
  }

  // Budget
  if (g.budget_mode != null) campaign.budget_mode = g.budget_mode;
  if (g.budget_id != null) campaign.budget_id = g.budget_id;
  if (g.daily_budget_micros != null) campaign.daily_budget_micros = g.daily_budget_micros;

  // Bidding
  if (g.bidding && typeof g.bidding === "object") {
    // Always normalize the strategy to Google-style enums (type-safe-ish)
    // 🔵 Phase 3: no silent defaults
    const rawStrategy = g.bidding.strategy;
    const strat = rawStrategy != null ? String(rawStrategy).toUpperCase() : undefined;


    // Optional flags from UI
    const tcpaFlag = Object.prototype.hasOwnProperty.call(g.bidding, "tcpa_enabled")
      ? !!g.bidding.tcpa_enabled
      : null;

    // roasFlag: prefer explicit roas_enabled; fall back to enable_target_roas if you ever write it
    let roasFlag = null;
    if (Object.prototype.hasOwnProperty.call(g.bidding, "roas_enabled")) {
      roasFlag = !!g.bidding.roas_enabled;
    } else if (Object.prototype.hasOwnProperty.call(g.bidding, "enable_target_roas")) {
      roasFlag = !!g.bidding.enable_target_roas;
    }

    // Core strategy type (what BE tests against)
    // SEARCH:
    //   - keep MAXIMIZE_*  MANUAL_CPC as-is
    // DISPLAY:
    // 🔵 Phase 3: no invention — do NOT upgrade/derive strategy types.
    // Use only what the editor/plan explicitly set.
    if (strat) campaign.bidding_strategy_type = strat;
 

    // ✅ Maximize Conversions + optional Target CPA:
    // mirror the checkbox into campaign.enable_target_cpa so BE can see it.
    // NOTE:
    //   - For SEARCH we keep the "optional tCPA" toggle.
    //   - For DISPLAY we still preserve explicit toggle if provided (no derivation).
    if (tcpaFlag !== null) {
      campaign.enable_target_cpa = tcpaFlag;
    }

    // Always forward the numeric value; BE will ignore if enable_target_cpa is false.
    if (g.bidding.target_cpa_micros != null) {
      campaign.target_cpa_micros = g.bidding.target_cpa_micros;
    }

    if (g.bidding.target_roas != null) {
      campaign.target_roas = g.bidding.target_roas;
    }

    // ---- Maximize Clicks: optional CPC ceiling ----
    // UI stores this on cfg.bidding.enable_ceiling + cpc_bid_ceiling_micros
    if (Object.prototype.hasOwnProperty.call(g.bidding, "enable_ceiling")) {
      campaign.enable_ceiling = !!g.bidding.enable_ceiling;
    }
    if (g.bidding.cpc_bid_ceiling_micros != null) {
      campaign.cpc_bid_ceiling_micros = g.bidding.cpc_bid_ceiling_micros;
    }

    // ---- Maximize Conversion Value: optional Target ROAS toggle ----
    // UI uses bidding.roas_enabled as the checkbox.
    // Backend expects campaign.enable_target_roas + campaign.target_roas.
    //
    // Same rule as tCPA:
    //   - SEARCH  : optional toggle (MAXIMIZE_CONVERSION_VALUE  roas_enabled)
    // 🔵 Phase 3: preserve explicit toggles only, regardless of channel.
    if (Object.prototype.hasOwnProperty.call(g.bidding, "roas_enabled")) {
      campaign.enable_target_roas = !!g.bidding.roas_enabled;
    }
    if (Object.prototype.hasOwnProperty.call(g.bidding, "enable_target_roas")) {
      campaign.enable_target_roas = !!g.bidding.enable_target_roas;
    }
  }

  // AI Max (campaign-level)
  if (g.aiMax && typeof g.aiMax === "object") {
    const aiMax = {};
    if (typeof g.aiMax.enabled === "boolean") {
      aiMax.enabled = g.aiMax.enabled;
    }
    if (Object.keys(aiMax).length) {
      campaign.ai_max = aiMax;
    }
  }


  // Targeting (coerce arrays of objects to string codes)
  if (g.targeting && typeof g.targeting === "object") {
    const valOf = (x) =>
      typeof x === "string" ? x : (x?.value ?? x?.code ?? x?.id ?? "").toString();

    const raw = g.targeting || {};
    const countries = sanitizeArray(raw.countries, valOf).map((s) => s.trim().toUpperCase()).filter(Boolean);
    const languages = normalizeTargetingLanguagesForLaunch(raw.languages);

    const networks = (raw.networks && typeof raw.networks === "object")
      ? {
          search: !!raw.networks.search,
          partners: !!raw.networks.partners,
          display_expansion: !!raw.networks.display_expansion,
        }
      : undefined;

    // 🔵 Phase 3: no invention — only set targeting if any real values exist
    const t = {
      ...raw,
      countries,
      languages,
      ...(networks ? { networks } : {}),
    };

    // 🔥 Preserve canonical location object if present
    if (raw.location && typeof raw.location === "object") {
      t.location = raw.location;
    }
    const hasCountries = Array.isArray(countries) && countries.length;
    const hasLanguages = Array.isArray(languages) && languages.length;
    const hasNetworks = !!networks;
    if (hasCountries || hasLanguages || hasNetworks) {
      campaign.targeting = t;
    }
  }


  // ---- Ad Groups (Search/Display/Video/DemandGen/Shopping) ----
  let adgroups = [];
  if (Array.isArray(g.adgroups)) {
    adgroups = g.adgroups.map((ag) => {
      const out = {};
      if (!ag || typeof ag !== "object") return out;

      if (ag.name != null) out.name = ag.name;
      if (ag.status != null) out.status = ag.status;
      if (ag.cpc_bid_micros != null) out.cpc_bid_micros = ag.cpc_bid_micros;
      if (Array.isArray(ag.keywords)) out.keywords = ag.keywords;
      if (Array.isArray(ag.negatives)) out.negatives = ag.negatives;
      if (Array.isArray(ag.audiences)) {
        out.audiences = ag.audiences
          .map(normalizeAudience)
          .filter(Boolean);
      }
      if (ag.audienceMode != null) out.audience_mode = ag.audienceMode;

      // Demography (include/exclude token lists)
      // Accepts current shape from editors: { include: string[], exclude: string[] }
      // and strips non-string / empty entries.
      const demo = sanitizeDemographics(ag.demographics);
      if (demo) {
        out.demographics = demo;
      }


      // AI Max (ad group-level, Search only for now)
      if (ag.aiMax && typeof ag.aiMax === "object") {
        const aiMax = {};
        if (typeof ag.aiMax.searchTermMatching === "boolean") {
          aiMax.search_term_matching = ag.aiMax.searchTermMatching;
        }
        if (Object.keys(aiMax).length) {
          out.ai_max = aiMax;
        }
      }

      const ads = Array.isArray(ag.ads)
        ? ag.ads.map((ad) => {
            if (!ad || typeof ad !== "object") return {};
            const a = {};

            // 🔵 Phase 3: no silent defaults — preserve type only if provided
            if (ad.type) a.type = ad.type;

            if (ad.status != null) a.status = ad.status;

            // Shared fields
            if (Array.isArray(ad.final_urls)) a.final_urls = truthyStrings(ad.final_urls);
            if (Array.isArray(ad.headlines)) a.headlines = truthyStrings(ad.headlines);
            if (Array.isArray(ad.titles) && (!a.headlines || !a.headlines.length)) {
              // Back-compat: old UI label
              a.headlines = truthyStrings(ad.titles);
            }
            if (ad.long_headline != null) a.long_headline = sanitizeString(ad.long_headline);
            if (Array.isArray(ad.descriptions)) a.descriptions = truthyStrings(ad.descriptions);
            if (Array.isArray(ad.descs) && (!a.descriptions || !a.descriptions.length)) {
              a.descriptions = truthyStrings(ad.descs);
            }
            if (ad.path1 != null) a.path1 = ad.path1;
            if (ad.path2 != null) a.path2 = ad.path2;
            if (nonEmptyStr(ad.business_name)) a.business_name = String(ad.business_name);

            // CTA (if present)
            if (ad.call_to_action != null) a.call_to_action = ad.call_to_action;
            else if (ad.cta != null) a.call_to_action = ad.cta;

            // Assets (RDA / DG logo)
            if (ad.assets && typeof ad.assets === "object") {
              const assets = {
                logo: sanitizeAsset(ad.assets.logo),
                square: sanitizeAsset(ad.assets.square),
                landscape: sanitizeAsset(ad.assets.landscape),
              };
              // Drop empty keys to satisfy additionalProperties:false when all undefined
              const clean = {};
              if (assets.logo) clean.logo = assets.logo;
              if (assets.square) clean.square = assets.square;
              if (assets.landscape) clean.landscape = assets.landscape;
              if (Object.keys(clean).length) a.assets = clean;
            }

            // -------- Channel-/Type-specific enrichment (safe, additive) --------
            const upType = String(a.type || "").toUpperCase();

            // DISPLAY (RDA) stays as-is (we already mapped assets above)

            // VIDEO (non-DemandGen) passthrough
            if (channel === "VIDEO" && upType === "VIDEO_IN_STREAM") {
              if (ad.video_url != null) a.video_url = sanitizeString(ad.video_url);
              if (ad.video_asset_resource_name != null)
                a.video_asset_resource_name = sanitizeString(ad.video_asset_resource_name);
            }

            // DEMAND GEN: VIDEO
            if (channel === "DEMAND_GEN" && upType === "DEMAND_GEN_VIDEO") {
              if (ad.video_url != null) a.video_url = sanitizeString(ad.video_url);
              if (ad.video_asset_resource_name != null)
                a.video_asset_resource_name = sanitizeString(ad.video_asset_resource_name);
              // headlines/descriptions/business_name/logo handled above
            }

            // DEMAND GEN: SINGLE (Multi-Asset Image)
            if (channel === "DEMAND_GEN" && upType === "DEMAND_GEN_SINGLE") {
              // Prefer normalized arrays from editor; fallback to legacy keys
              const headlines = a.headlines || truthyStrings(ad.titles);
              if (headlines?.length) a.headlines = headlines;

              const descriptions = a.descriptions || truthyStrings(ad.descs);
              if (descriptions?.length) a.descriptions = descriptions;

              // Images: accept ad.images (objects/strings) or ad.assets.images (array)
              let images = [];
              if (Array.isArray(ad.images)) {
                images = sanitizeImageList(ad.images);
              } else if (Array.isArray(ad.assets?.images)) {
                images = sanitizeImageList(ad.assets.images);
              }
              if (images.length) a.images = images;

              // Business identity is already captured (business_name  assets.logo)
              // Nothing else to add here.
            }

            // DEMAND GEN: CAROUSEL
            if (channel === "DEMAND_GEN" && upType === "DEMAND_GEN_CAROUSEL") {
              // Top-level
              if (!Array.isArray(a.final_urls) || !a.final_urls.length) {
                if (Array.isArray(ad.final_urls)) a.final_urls = truthyStrings(ad.final_urls);
                else if (nonEmptyStr(ad.final_url)) a.final_urls = [String(ad.final_url)];
              }
              if (a.headline == null && nonEmptyStr(ad.headline)) a.headline = String(ad.headline);
              if (a.description == null && nonEmptyStr(ad.description)) a.description = String(ad.description);

              // Cards: image-only; no video fields forwarded
              const rawCards = Array.isArray(ad.cards) ? ad.cards : [];
              const cards = rawCards.map((c) => {
                const card = {};
                if (!c || typeof c !== "object") return card;
                if (nonEmptyStr(c.headline)) card.headline = String(c.headline);
                if (nonEmptyStr(c.final_url)) card.final_url = String(c.final_url);

                // Image may be string URL or object; sanitize to asset object
                let img = c.image;
                if (typeof img === "string" && nonEmptyStr(img)) {
                  card.image = sanitizeAsset({ src: img });
                } else if (img && typeof img === "object") {
                  const s = sanitizeAsset(img);
                  if (s) card.image = s;
                } else if (nonEmptyStr(c.image_url)) {
                  card.image = sanitizeAsset({ src: c.image_url });
                }
                return card;
              });
              a.cards = cards;
            }

            return a;
          })
        : [];

      // 🔵 Phase 3: do not invent ads array if none
      if (Array.isArray(ag.ads)) out.ads = ads;
      return out;
    });
  }

  // PMAX Asset Groups passthrough
  let asset_groups = [];
  if (Array.isArray(g.asset_groups)) {
    asset_groups = g.asset_groups.map((ag) => ({ ...(ag || {}) }));
  }

  // Options passthrough if present
  const options = g.options && typeof g.options === "object" ? { ...g.options } : undefined;

  // Top-level normalized google payload
  // 🔵 Phase 3: do not invent top-level channel if missing
  const normalized = { campaign };
  if (channel) normalized.channel = channel;
  if (Array.isArray(adgroups)) normalized.adgroups = adgroups;
  if (asset_groups.length) normalized.asset_groups = asset_groups;
  if (options) normalized.options = options;

  return normalized;
}

// Schema sanitizer: keep only fields allowed by google_schema v1 and
// normalize DG images/cards into a compact, BE-friendly shape.
export function sanitizeNormalizedForSchema(plan) {
  if (!plan || typeof plan !== "object") return {};

  const allowedTop = new Set(["channel", "campaign", "adgroups", "asset_groups"]);
  const allowedCampaign = new Set([
    "channel",
    "name",
    "status",
    "objective",
    "start_date",
    "end_date",
    "budget_mode",
    "budget_id",
    "daily_budget_micros",
    "bidding_strategy_type",
    "shopping",
    "targeting",
    "target_cpa_micros",
    "target_roas",
    "enable_ceiling",
    "cpc_bid_ceiling_micros",
    "enable_target_roas",
    "enable_target_cpa",
    "ai_max",
  ]);
  const allowedTargeting = new Set([
    "countries",
    "languages",
    "networks",
    "location",
  ]);
  const allowedNetworks = new Set(["search", "partners", "display_expansion"]);
  const allowedAdgroup = new Set([
    "name",
    "status",
    "cpc_bid_micros",
    "keywords",
    "negatives",
    "demographics",
    "audiences",
    "audience_mode",
    "ads",
    "ai_max",
  ]);
  const allowedAd = new Set([
    "type",
    "status",
    "final_urls",
    "headlines",
    "long_headline",
    "descriptions",
    "path1",
    "path2",
    "assets",
    "business_name",
    "video_url",
    "headline",       // DG-Carousel ad-level headline
    "description",    // DG-Carousel ad-level description
    "call_to_action",
    "images",         // DG-Single images[]
    "cards",          // DG-Carousel cards[]
  ]);
  const allowedAssets = new Set(["logo", "square", "landscape"]);
  const allowedAssetObj = new Set(["src", "resource_name", "preview_url"]);

  const out = {};

  // Top-level pruning
  for (const k of Object.keys(plan)) {
    if (allowedTop.has(k)) out[k] = plan[k];
  }

  // Campaign-level pruning
  if (out.campaign && typeof out.campaign === "object") {
    const cIn = out.campaign;
    const cOut = {};
    for (const k of Object.keys(cIn)) {
      if (allowedCampaign.has(k)) cOut[k] = cIn[k];
    }

    // AI Max: keep only enabled:boolean if present
    if (cIn.ai_max && typeof cIn.ai_max === "object") {
      const aIn = cIn.ai_max;
      const aOut = {};
      if (typeof aIn.enabled === "boolean") {
        aOut.enabled = aIn.enabled;
      }
      if (Object.keys(aOut).length) {
        cOut.ai_max = aOut;
      }
    }

    // Targeting: only allowed fields  allowed networks
    if (cOut.targeting && typeof cOut.targeting === "object") {
      const tIn = cOut.targeting;
      const tOut = {};
      for (const k of Object.keys(tIn)) {
        if (allowedTargeting.has(k)) tOut[k] = tIn[k];
      }
      if (tOut.networks && typeof tOut.networks === "object") {
        const nIn = tOut.networks;
        const nOut = {};
        for (const k of Object.keys(nIn)) {
          if (allowedNetworks.has(k)) nOut[k] = nIn[k];
        }
        tOut.networks = nOut;
      }
      cOut.targeting = tOut;
    }

    // Shopping (if present)
    if (cOut.shopping && typeof cOut.shopping === "object") {
      const sIn = cOut.shopping;
      const sOut = {};
      if (sIn.merchant_id != null) sOut.merchant_id = sIn.merchant_id;
      if (sIn.sales_country != null) sOut.sales_country = sIn.sales_country;
      cOut.shopping = sOut;
    }

    out.campaign = cOut;
  }

  // Ad groups  ads pruning
  if (Array.isArray(out.adgroups)) {
    out.adgroups = out.adgroups.map((g) => {
      const gIn = g || {};
      const gOut = {};
      for (const k of Object.keys(gIn)) {
        if (allowedAdgroup.has(k)) gOut[k] = gIn[k];
      }

      // AI Max (ad group-level): keep only search_term_matching:boolean
      if (gIn.ai_max && typeof gIn.ai_max === "object") {
        const aIn = gIn.ai_max;
        const aOut = {};
        if (typeof aIn.search_term_matching === "boolean") {
          aOut.search_term_matching = aIn.search_term_matching;
        }
        if (Object.keys(aOut).length) {
          gOut.ai_max = aOut;
        }
      }

      // Demographics — preserve include/exclude token arrays exactly as FE set them.
      // Do NOT drop the entire object unless both arrays are truly empty.
      if (gOut.demographics && typeof gOut.demographics === "object") {
        const dIn = gOut.demographics;

        const include = Array.isArray(dIn.include)
          ? dIn.include
              .map((s) => (typeof s === "string" ? s.trim() : ""))
              .filter(Boolean)
          : [];

        const exclude = Array.isArray(dIn.exclude)
          ? dIn.exclude
              .map((s) => (typeof s === "string" ? s.trim() : ""))
              .filter(Boolean)
          : [];

        const dOut = {};
        if (include.length) dOut.include = include;
        if (exclude.length) dOut.exclude = exclude;

        // Keep demographics if there is at least one token.
        if (Object.keys(dOut).length) {
          gOut.demographics = dOut;
        } else {
          delete gOut.demographics;
        }
      }

      // 🔵 Phase 3: no invention — do NOT force empty arrays.
      // Keep these only if present from editor/hydration.

      if (Array.isArray(gOut.ads)) {
        gOut.ads = gOut.ads.map((a) => {
          const aIn = a || {};
          const aOut = {};

          for (const k of Object.keys(aIn)) {
            if (allowedAd.has(k)) aOut[k] = aIn[k];
          }

          // Final URLs  text fields
          if (!Array.isArray(aOut.final_urls)) aOut.final_urls = [];
          if (Array.isArray(aOut.headlines)) {
            aOut.headlines = aOut.headlines.filter(
              (s) => typeof s === "string" && s.trim()
            );
          }
          if (Array.isArray(aOut.descriptions)) {
            aOut.descriptions = aOut.descriptions.filter(
              (s) => typeof s === "string" && s.trim()
            );
          }

          // Assets (logo/square/landscape only, with limited fields)
          if (aOut.assets && typeof aOut.assets === "object") {
            const asIn = aOut.assets;
            const asOut = {};
            for (const slot of allowedAssets) {
              const obj = asIn[slot];
              if (obj && typeof obj === "object") {
                const clean = {};
                for (const kk of Object.keys(obj)) {
                  if (allowedAssetObj.has(kk)) clean[kk] = obj[kk];
                }
                if (Object.keys(clean).length) asOut[slot] = clean;
              } else if (typeof obj === "string" && obj.trim()) {
                asOut[slot] = { src: obj.trim() };
              }
            }
            aOut.assets = asOut;
          }

          const upType = String(aOut.type || "").toUpperCase();

          // Demand Gen SINGLE: normalize images[] to resource_name/preview_url
          if (upType === "DEMAND_GEN_SINGLE") {
            const imgs = Array.isArray(aIn.images) ? aIn.images : [];
            aOut.images = imgs
              .map((im) => {
                if (!im || typeof im !== "object") return null;
                const rn = (im.resource_name || "").trim();
                const pv = (im.preview_url || "").trim();
                if (!rn) return null;
                const clean = { resource_name: rn };
                if (pv) clean.preview_url = pv;
                return clean;
              })
              .filter(Boolean);
          }

          // Demand Gen CAROUSEL: cards[] with single image object per card
          if (upType === "DEMAND_GEN_CAROUSEL") {
            const cards = Array.isArray(aIn.cards) ? aIn.cards : [];
            aOut.cards = cards.map((c) => {
              const headline = (c?.headline || "").trim();
              const final_url = (c?.final_url || "").trim();
              let image = null;
              if (c && c.image && typeof c.image === "object") {
                const rn = (c.image.resource_name || "").trim();
                const pv = (c.image.preview_url || "").trim();
                if (rn) {
                  image = { resource_name: rn };
                  if (pv) image.preview_url = pv;
                }
              }
              return { headline, final_url, image };
            });
          }

          return aOut;
        });
      } else if ("ads" in gOut) {
        // If ads existed but wasn't an array, drop it rather than inventing []
        delete gOut.ads;
      }

      return gOut;
    });
  } else if ("adgroups" in out) {
    // If present but invalid, remove rather than inventing []
    delete out.adgroups;
  }

  // asset_groups are passed through as-is (shape controlled by editor)
  return out;
}
