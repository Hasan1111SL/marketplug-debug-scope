// بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيم
// src/components/planner/editors/GoogleEditor.jsx
//
// What’s new in this merged build:
// • Demand Gen SINGLE & CAROUSEL: correct fields in UI, correct save shape.
// • Sanitizer now preserves ad.images[] (Single) and ad.cards[] (Carousel).
// • Removed duplicate “Business Name + Logo” block in Single.
// • Fixed duplicated `const ad = {` in “Add Single (Multi-Asset)”.
// • Logo keeps aspect checks; Single/Carousel images skip aspect checks (no RDA ratio blockers).
// • Persist customer_id/login_customer_id into node.data.google.options.
// • Non-regressive for Search, Display (RDA), Video, Shopping, PMax.

import React, { useState, useEffect, useMemo } from "react";
import { getDefaultAdForChannel, GOOGLE_CHANNELS } from "@/constants/adEnums";
import * as Allowed from "@/services/googleAllowedService";
import { locationSuggest } from "@/services/googleAllowedService";
import SearchAdgroupsEditor from "@/components/planner/editors/google/adgroup/SearchAdgroupsEditor";
import DisplayAdgroupsEditor from "@/components/planner/editors/google/adgroup/DisplayAdgroupsEditor";
import DemandGenAdgroupsEditor from "@/components/planner/editors/google/adgroup/DemandGenAdgroupsEditor";
import GoogleSettingsEditor from "@/components/planner/editors/google/GoogleSettingsEditor";
import GoogleBiddingEditor from "@/components/planner/editors/google/GoogleBiddingEditor";
import GoogleBudgetEditor from "@/components/planner/editors/google/GoogleBudgetEditor";
import {
  normalizeGoogleChannel as normalizeType,
  isSearch,
  isDisplay,
  isDemandGen,
} from "./google/googleChannelUtils";
import { prepareGoogleLaunchPayload } from "./google/googleLaunchHelpers";
import { getMaxAdgroups } from "@/utils/googleRules";
import { usePlannerStore } from "@/store/plannerStore";
import { NODE_OWNERSHIP, isReadOnlyNode as isReadOnlyNodeContract } from "@/constants/ownership";
import { canonicalGooglePlanToLegacyCfg } from "@/lib/googleNormalize";


// Shim safe accessors in case some named exports are absent
const audienceSuggest = (q) =>
  Allowed.audienceSuggest ? Allowed.audienceSuggest(q) : Promise.resolve([]);


const fetchAllowedLanguages = (q) => (
  Allowed.fetchAllowedLanguages
    ? Allowed.fetchAllowedLanguages(q)
    : Promise.resolve([])
);


// ✅ Toast polyfill — browser-only (SSR / Vitest safe)
if (typeof window !== "undefined") {
  if (!window.toast) {
    const toastFn = (msg) => {
      const el = document.createElement("div");
      el.textContent = msg;
      Object.assign(el.style, {
       position: "fixed",
        bottom: "20px",
        right: "20px",
        background: "#76E34D",
        color: "#000",
        padding: "10px 16px",
        borderRadius: "8px",
       fontFamily: "Space Mono, monospace",
    zIndex: 9999,
      boxShadow: "0 0 12px rgba(118, 227, 77, 0.5)",
     });
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 2500);
    };

    toastFn.success = toastFn;
    toastFn.error = (msg) => {
      const el = document.createElement("div");
      el.textContent = msg;
      Object.assign(el.style, {
        position: "fixed",
        bottom: "20px",
        right: "20px",
        background: "#E34329",
        color: "#fff",
        padding: "10px 16px",
        borderRadius: "8px",
        fontFamily: "Space Mono, monospace",
        zIndex: 9999,
        boxShadow: "0 0 12px rgba(227, 67, 41, 0.5)",
      });
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 2500);
    };

    window.toast = toastFn;
  } else {
    // If some other library already set window.toast, ensure helpers exist
    if (typeof window.toast.success !== "function") {
      window.toast.success = (msg) => {
        if (typeof window.toast === "function") window.toast(msg);
        else console.log(msg);
      };
    }
    if (typeof window.toast.error !== "function") {
      window.toast.error = (msg) => {
        if (typeof window.toast === "function") window.toast(msg);
        else console.error(msg);
      };
    }
  }
}

// --- Local, no-op stubs to keep this editor self-contained ---
// --- Local stub to keep this editor self-contained ---
const checkGoogleText = (t) => ({ cleaned: String(t ?? ""), issues: [] });

/* ---------- Config ---------- */
const API_DEFAULT = "http://localhost:5000";
let API_BASE = API_DEFAULT;
try {
  if (typeof import.meta !== "undefined" && import.meta?.env?.VITE_API_BASE) {
    const v = String(import.meta.env.VITE_API_BASE);
    API_BASE = v.replace(/\/+$/, "");
  }
} catch {}

/* ---------- Tiny UI helpers ---------- */
const Tabs = ({ value, onValueChange, children, className }) => (
  <div className={className} data-tabs-value={value}>{children}</div>
);
const TabsList = ({ children, className }) => <div className={className}>{children}</div>;
const TabsTrigger = ({ value, children, onClick }) => (
  <button type="button" className="border px-2 py-1 rounded mr-1" onClick={() => onClick?.(value)}>
    {children}
  </button>
);
const TabsContent = ({ value, current, children, className }) =>
  current === value ? <div className={className || "mt-3"}>{children}</div> : null;

const Label = ({ children }) => <div className="text-xs uppercase tracking-wide opacity-80 mb-1">{children}</div>;
const Row = ({ children }) => <div className="flex gap-3">{children}</div>;
const Col = ({ children, w = "w-full" }) => <div className={w}>{children}</div>;
const Input = (p) => (
  <input
    {...p}
    className={`w-full bg-transparent border border-[#2b2b2b] px-3 py-2 rounded outline-none focus:border-[#76E34D] ${p.className || ""}`}
  />
);

const Select = (p) => (
  <select
    {...p}
    className={`w-full bg-transparent border border-[#2b2b2b] px-3 py-2 rounded outline-none focus:border-[#76E34D] ${p.className || ""}`}
  />
);

const Chip = ({ children }) => <span className="inline-flex items-center gap-2 text-[11px] border px-2 py-1 rounded">{children}</span>;
const SmallBtn = ({ children, disabled, className = "", ...rest }) => (
  <button
    {...rest}
    disabled={!!disabled}
    className={`border px-2 py-1 rounded text-[12px] hover:bg-white/10 ${disabled ? "opacity-40 cursor-not-allowed hover:bg-transparent" : ""} ${className}`}
    type="button"
  >
    {children}
  </button>
);

/* ---------- Allowed lists (provided by runtime) ---------- */
function useAllowed() {
  // Expect shape like:
  // window.MP_GOOGLE.allowed = {
  //   countries: [{ value:"US", label:"United States" }, ...],
  //   languages: [{ value:"en", label:"English" }, ...],
  //   audiences: [{ value:"audience_resource_name", label:"All visitors" }, ...],
  //   brands:    [{ value:"nike", label:"Nike" }, ...]
  // }
  const src = (typeof window !== "undefined" && window.MP_GOOGLE && window.MP_GOOGLE.allowed) || {};
  const toSet = (xs) => new Set((xs || []).map((o) => o?.value).filter(Boolean));
  return {
    countries: Array.isArray(src.countries) ? src.countries : [],
    languages: Array.isArray(src.languages) ? src.languages : [],
    audiences: Array.isArray(src.audiences) ? src.audiences : [],
    brands: Array.isArray(src.brands) ? src.brands : [],
    sets: {
      countries: toSet(src.countries || []),
      languages: toSet(src.languages || []),
      audiences: toSet(src.audiences || []),
      brands: toSet(src.brands || []),
    },
  };
}

/* ---------- Defaults ---------- */
function defaultGoogleConfig() {
  return {
    type: "SEARCH",
    name: "", // Campaign name (shown in Settings tab)
    objective: "SALES",
    status: "PAUSED",
    start_date: null,
    end_date: null,
    budget_mode: "DAILY",
    budget_id: null,
    daily_budget_micros: 10_000_000,
    bidding: {
      strategy: "MAXIMIZE_CLICKS",
      cpc_bid_micros: 800_000,
      cpc_bid_ceiling_micros: null, // MAXIMIZE_CLICKS (optional)
      enable_ceiling: false,        // ⬅️ gate the ceiling with a checkbox
      tcpa_enabled: false,          // ⬅️ Search: optional Target CPA
      target_cpa_micros: null,
      roas_enabled: false,          // ⬅️ Search: optional Target ROAS
      target_roas: null,
    },
    targeting: {
      countries: ["US"],
      languages: ["en"],
      networks: { search: true, partners: true, display_expansion: false },
    },
    // 🔹 AI Max (Campaign)
    aiMaxCampaign: {
      enabled: false,
      textCustomization: true,
      finalUrlExpansion: true,
      urlExclusions: [],
      brandInclusions: [],
      brandExclusions: [], // campaign-level only per matrix
    },
    // 🔹 Google AI — Campaign generator
    aiGenerateCampaign: {
      enabled: false,
      sourceUrl: "",
      uniqueValueProposition: "",
      maxAdGroups: 3,
    },
    shopping: { merchant_id: "", sales_country: "" },
    adgroups: [
      {
        name: "Ad Group 1",
        status: "ENABLED",
        cpc_bid_micros: 800_000,
        keywords: [],
        negatives: [],
        // 🔹 AI Max (AdGroup)
        aiMax: {
          searchTermMatching: true,
          brandInclusions: [],
          urlInclusions: [],
          locationsOfInterest: [],
        },
        // 🔹 Keyword Suggestions helper
        keywordSuggest: {
          enabled: false,
          sourceUrl: "",
          productsServices: [],
        },
        ads: [
          {
            type: "RSA",
            status: "ENABLED",
            final_urls: ["https://example.com"],
            headlines: ["Buy Widgets Online", "Fast Shipping", "Official Store"],
            descriptions: ["Premium widgets.", "Bundle & save."],
            path1: "widgets",
            path2: "sale",
          },
        ],
      },
    ],
    asset_groups: [
      {
        name: "PMax Group 1",
        status: "ENABLED",
        final_url: "https://example.com",
        headlines: ["Great Widgets", "Shop Widgets Today", ""],
        long_headline: "Premium Widgets Delivered Fast",
        descriptions: ["Save on premium widgets.", "Get fast delivery."],
        business_name: "Market Plug",
        images: [],
        videos: [],
        call_to_actions: [],
        ad_schedules: [],
      },
    ],
  };
}

// ----------------------------
// Segment 2C: Import Hydration
// ----------------------------
// Imported nodes (adopt/clone/attach) are hydrated via snapshot into node.data.google.
// Historically, this editor only read node.data.google_legacy, which caused empty editors.
// This adapter allows the editor to boot from normalized snapshot shape safely.
function legacyCfgFromNormalizedGoogle(normalized) {
  if (!normalized || typeof normalized !== "object") return null;

  // Support either:
  //  - normalized = { campaign:{...}, adgroups:[...], assets:{...}, channel:"DISPLAY" }
  //  - normalized = snapshot/seed wrapper = { seed:{ campaign, adgroups, ads, assets }, ... }
  const n = normalized.seed && typeof normalized.seed === "object" ? normalized.seed : normalized;
  const campaign = n.campaign && typeof n.campaign === "object" ? n.campaign : null;
  if (!campaign) return null;

  const base = defaultGoogleConfig();
  const channel = String(n.channel || campaign.channel || normalized.channel || "SEARCH").toUpperCase();

  // Map Google API campaign snapshot fields into editor cfg fields.
  // Keep this additive: if a field is missing, fall back to defaults.
  const cfg = {
    ...base,
    type: normalizeType(channel),
    name: typeof campaign.name === "string" ? campaign.name : base.name,
    status: typeof campaign.status === "string" ? campaign.status : base.status,
    start_date: campaign.start_date ?? campaign.startDate ?? base.start_date,
    end_date: campaign.end_date ?? campaign.endDate ?? base.end_date,
    budget_mode: campaign.budget_mode ?? campaign.budgetMode ?? base.budget_mode,
    budget_id: campaign.budget_id ?? campaign.budgetId ?? base.budget_id,
    daily_budget_micros:
      campaign.daily_budget_micros ??
      campaign.dailyBudgetMicros ??
      base.daily_budget_micros,
    bidding: {
      ...base.bidding,
      // Snapshot field uses bidding_strategy_type (Google enums); editor expects bidding.strategy
      strategy: String(
        campaign.bidding_strategy_type ??
          campaign.biddingStrategyType ??
          base.bidding.strategy
      ).toUpperCase(),
    },
    // Adgroups are already close to editor’s shape. Keep passthrough.
    adgroups: Array.isArray(n.adgroups) ? n.adgroups : base.adgroups,
    // Assets passthrough (PMax / Demand Gen / logos etc)
    assets: n.assets && typeof n.assets === "object" ? n.assets : base.assets,
  };

  return cfg;
}


/* ---------- Asset helpers ---------- */

// RDA-only pre-upload aspect-ratio guard (DG Single/Carousel images skip this)
async function validateRdaImageAspect(file, kind /* 'logo'|'square'|'landscape' */) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) throw new Error("Could not read image dimensions.");
    const ratio = w / h;
    const within = (val, target) => Math.abs(val - target) <= target * 0.02; // ±2%

    if (kind === "logo") {
      if (!within(ratio, 1)) throw new Error("Logo must be ~1:1 (square).");
      if (Math.min(w, h) < 128) throw new Error("Logo minimum size is 128×128.");
    } else if (kind === "square") {
      if (!within(ratio, 1)) throw new Error("Square image must be ~1:1.");
      if (Math.min(w, h) < 600) throw new Error("Square minimum size is ~600×600.");
    } else if (kind === "landscape") {
      if (!within(ratio, 1.91)) throw new Error("Landscape must be ~1.91:1 (e.g., 1200×628).");
      if (w < 1200 || h < 628) throw new Error("Landscape minimum size is ~1200×628.");
    }
    return true;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ---------- Network + Upload ---------- */
async function postWithFallback(formData, preferred, fallbackA, fallbackB) {
  const urls = [preferred, fallbackA, fallbackB]
    .filter(Boolean)
    .map((u) => (u.startsWith("http") ? u : API_BASE + u));

  let lastErr;
  for (const url of urls) {
    try {
      const res = await fetch(url, { method: "POST", body: formData, credentials: "include" });
      if (res.status === 404 || res.status === 405) {
        lastErr = new Error(`HTTP ${res.status} @ ${url}`);
        continue;
      }
      if (!res.ok) throw new Error(await res.text());
      return await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("All upload endpoints failed");
}

async function uploadGoogleImageFile(file, { customerId, loginCustomerId, dryRun = false } = {}) {
  if (!customerId) throw new Error("Customer ID required");

  const fd = new FormData();
  if (customerId) fd.append("customer_id", String(customerId));
  if (loginCustomerId) fd.append("login_customer_id", String(loginCustomerId));
  if (dryRun) fd.append("dry_run", "true");
  fd.append("file", file, file.name || "upload.jpg");

  const json = await postWithFallback(
    fd,
    "/google/assets/upload",
    "/google/upload-asset",
    "/upload-asset"
  );

  const rn =
    json?.resource_name ||
    json?.result?.resource_name ||
    json?.results?.[0]?.resource_name ||
    json?.asset?.resource_name;

  if (!rn) throw new Error(json?.message || json?.error || "Upload failed — no resource_name returned");

  return {
    resource_name: rn,
    preview_url: json?.preview_url || json?.asset?.image_url || null,
  };
}

/* ---------- Small editors ---------- */
function ArrayChipsEditor({ label, items, onChange, min = 0, placeholder = "Add item…", disabled = false }) {
  const [val, setVal] = useState("");
  function add() {
    if (disabled) return;
    const v = val.trim();
    if (!v) return;
    onChange([...(items || []), v]);
    setVal("");
  }
  function remove(i) {
    if (disabled) return;
    const next = (items || []).slice();
    next.splice(i, 1);
    onChange(next);
  }
  return (
    <div>
      {label && <Label>{label}</Label>}
      <div className="flex flex-wrap gap-2 mb-2">
        {(items || []).map((t, i) => (
          <Chip key={i}>
            {t}
            <button onClick={() => remove(i)} aria-label="remove" disabled={disabled} className={disabled ? "opacity-40 cursor-not-allowed" : ""}>
              ×
            </button>
          </Chip>
        ))}
      </div>
      <Row>
        <Col>
          <Input value={val} placeholder={placeholder} onChange={(e) => setVal(e.target.value)} disabled={disabled} />
        </Col>
        <Col w="w-[120px]">
          <SmallBtn onClick={add} disabled={disabled}>Add</SmallBtn>
        </Col>
      </Row>
      {min > 0 && <div className="text-[10px] opacity-60 mt-1">Min {min}</div>}
    </div>
  );
}

/* ---------- Asset cards + dimension reporting ---------- */
function AssetCard({ title, value, onChange, ids, onDims, validateAspect = true, disabled = false }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  // Try to measure whenever we have a measurable URL
  useEffect(() => {
    const url = value?.preview_url || value?.src;
    if (!url) return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const w = Number(img.naturalWidth || img.width || 0);
      const h = Number(img.naturalHeight || img.height || 0);
      if (w > 0 && h > 0) onDims?.({ w, h, ratio: w / h });
    };
    img.onerror = () => onDims?.(null);
    img.src = url;
  }, [value?.preview_url, value?.src, onDims]);

  async function onFile(e) {
    if (disabled) { e.target.value = ""; return; }
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    // For RDA slots we run strict aspect checks; for DG Single/Carousel images we skip.
    if (validateAspect) {
      const t = String(title || "").toLowerCase();
      const kind = t.includes("logo") ? "logo" : t.includes("square") ? "square" : "landscape";
      try {
        await validateRdaImageAspect(file, kind);
      } catch (ax) {
        setErr(ax?.message || "Image does not meet required aspect ratio/size.");
        return;
      }
    }

    setBusy(true);
    setErr("");

    try {
      let cid = ids?.customerId || "";
      let lcid = ids?.loginCustomerId || "";
      if (!cid) {
        const entered = window.prompt("Enter Google Customer ID (numbers only):");
        if (!entered) throw new Error("Customer ID required");
        cid = entered.replace(/[^0-9]/g, "").trim();
        if (ids?.persist) {
          try { ids.persist(cid, lcid); } catch {}
        }
      }

      const res = await uploadGoogleImageFile(file, { customerId: cid, loginCustomerId: lcid });
      const next = { resource_name: res.resource_name, preview_url: res.preview_url || null };
      onChange(next);

      if (next.preview_url) {
        const img = new Image();
        img.onload = () => onDims?.({ w: img.naturalWidth, h: img.naturalHeight, ratio: img.naturalWidth / img.naturalHeight });
        img.onerror = () => onDims?.(null);
        img.src = next.preview_url;
      }
    } catch (ex) {
      setErr(ex?.message || "Upload failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border border-[#2b2b2b] rounded p-3">
      <div className="flex items-center justify-between mb-2">
        <Label>{title}</Label>
        {value?.resource_name ? (
          <div className="text-[10px] opacity-70 break-all max-w-[220px] text-right">{value.resource_name}</div>
        ) : value?.src ? (
          <div className="text-[10px] opacity-70 break-all max-w-[220px] text-right">{value.src}</div>
        ) : (
          <div className="text-[10px] opacity-50">no asset</div>
        )}
      </div>

      <Row>
        <Col>
          <Input
            placeholder="https://... (optional)"
            value={value?.src || ""}
            onChange={(e) => { if (disabled) return; onChange(e.target.value ? { src: e.target.value } : null); }}
            disabled={disabled}
          />
        </Col>
        <Col w="w-[170px]">
          <label className={`border px-2 py-1 rounded inline-flex items-center justify-center w-full text-[12px] ${disabled ? "opacity-40 cursor-not-allowed" : "cursor-pointer"}`}>
            {busy ? "Uploading…" : "Upload…"}
            <input type="file" accept="image/*" onChange={onFile} className="hidden" disabled={disabled} />
          </label>
        </Col>
      </Row>
      {err && <div className="text-xs text-red-500 mt-1">{err}</div>}
      {value?.preview_url ? (
        <div className="mt-2">
          <img src={value.preview_url} alt={title} className="h-20 w-auto rounded border" />
        </div>
      ) : null}
    </div>
  );
}

function ImageTripletEditor({ value = {}, onChange, ids, onDimReport }) {
  const set = (k, v) => onChange({ ...(value || {}), [k]: v || null });

  return (
    <div>
      <Label>Assets</Label>
      <Row>
        <Col>
          <AssetCard title="Logo" value={value?.logo} onChange={(v) => set("logo", v)} ids={ids} onDims={(d) => onDimReport?.("logo", d)} disabled={ids?.readOnly} />
        </Col>
        <Col>
          <AssetCard title="Square" value={value?.square} onChange={(v) => set("square", v)} ids={ids} onDims={(d) => onDimReport?.("square", d)} disabled={ids?.readOnly} />
        </Col>
        <Col>
          <AssetCard title="Landscape" value={value?.landscape} onChange={(v) => set("landscape", v)} ids={ids} onDims={(d) => onDimReport?.("landscape", d)} disabled={ids?.readOnly} />
        </Col>
      </Row>
      <div className="text-[10px] opacity-60 mt-1">
        Ratios expected — Logo: 1:1 • Square: 1:1 • Landscape: ~1.91:1. We’ll block Save if loaded images are off-ratio.
        If we can’t measure (no preview/src), launch may still fail server-side.
      </div>
    </div>
  );
}

/* ---------- Simple list of image uploaders (DG Single) ---------- */
function ImagesListUploader({ label = "Images", items = [], onChange, ids, onDimReport, disabled = false }) {
  const list = Array.isArray(items) ? items : [];

  function setAt(idx, val) {
    const next = [...list];
    next[idx] = val ? { resource_name: val.resource_name, preview_url: val.preview_url || null } : null;
    onChange(next.filter(Boolean));
  }
  function addSlot() {
    if (disabled) return;
    onChange([...(list || []), null].filter(Boolean));
  }
  function removeLast() {
    if (disabled) return;
    const next = [...list];
    next.pop();
    onChange(next.filter(Boolean));
  }
  return (
    <div>
      <Label>{label}</Label>
      <div className="grid grid-cols-3 gap-3">
        {(list.length ? list : [null]).map((it, i) => (
          <AssetCard
            key={i}
            title={`Image ${i + 1}`}
            value={it}
            onChange={(v) => setAt(i, v)}
            ids={ids}
            onDims={(d) => onDimReport?.(i, d)}
            validateAspect={false} // ⛔ do not enforce RDA ratios for DG Single images
            disabled={disabled}
          />
        ))}
      </div>
      <div className="flex gap-2 mt-2">
        <SmallBtn onClick={addSlot} disabled={disabled}>+ Add Image</SmallBtn>
        {list.length > 1 && <SmallBtn onClick={removeLast} disabled={disabled}>− Remove Last</SmallBtn>}
      </div>
    </div>
  );
}


/* ---------- Main Editor ---------- */
const GoogleEditor = ({ nodeId, touchpoint, onClose, onSave }) => {
  const nodeData = touchpoint?.data || {};
  const setNodeDirty = usePlannerStore((s) => s.setNodeDirty);
  const ownership = String(nodeData?.ownership || "mp_created");
  const isAttached = ownership === NODE_OWNERSHIP.EXTERNAL_ATTACHED;
  const readOnly = !!isReadOnlyNodeContract(touchpoint);
  // Phase 0: Attach is view-only; keep existing submit() guard but also harden every editor mutation path.

  // Hydration boot order (REQUIRED):
  // 1) Prefer node.data.google_legacy (UI-source-of-truth)
  // 2) Else if canonical exists -> derive legacy locally via canonical adapter
  // 3) Else fallback to defaults
  const canonicalPlan =
    nodeData?.google && nodeData.google.campaign ? nodeData.google : null;

  const legacyFromNode =
    nodeData?.google_legacy && typeof nodeData.google_legacy === "object"
      ? nodeData.google_legacy
      : null;

  const legacyFromCanonical = canonicalPlan
    ? canonicalGooglePlanToLegacyCfg(canonicalPlan)
    : null;

  // Back-compat: if some older normalized wrapper is present, keep the old adaptor as last resort.
  const legacyFromOldNormalized =
    !legacyFromNode && !legacyFromCanonical
      ? legacyCfgFromNormalizedGoogle(nodeData.google)
      : null;

  const savedCfg = legacyFromNode || legacyFromCanonical || legacyFromOldNormalized || null;
 
  const [cfg, setCfg] = useState(() => {
    const base = defaultGoogleConfig();
    const inferredType = normalizeType(
      savedCfg?.type ||
        savedCfg?.channel ||
        "SEARCH"
    );

    // Legacy/editor cfg: safe to merge defaults
    return {
      ...base,
      ...(savedCfg || {}),
      type: inferredType,
      targeting: {
        ...base.targeting,
        // ❗ Do NOT auto-merge legacy countries if canonical location exists
        ...(savedCfg?.targeting
          ? {
              ...savedCfg.targeting,
              countries:
                nodeData?.google?.location
                  ? base.targeting.countries
                  : savedCfg.targeting.countries,
            }
          : {}),
        networks: {
          ...base.targeting.networks,
          ...(savedCfg?.targeting?.networks || {}),
        },
      },

    };
  });


  // If hydration arrives after the editor mounted (or node switches), refresh cfg.
  // This is safe because attached/imported nodes are view-only anyway.
  useEffect(() => {
    const base = defaultGoogleConfig();
    // Recompute from latest node data (hydration may arrive after mount)
    const canonicalPlanNow =
      nodeData?.google && nodeData.google.campaign ? nodeData.google : null;
    const legacyNow =
      (nodeData?.google_legacy && typeof nodeData.google_legacy === "object")
        ? nodeData.google_legacy
        : (canonicalPlanNow ? canonicalGooglePlanToLegacyCfg(canonicalPlanNow) : null);
    const nextSeed = legacyNow || null;
    const inferredType = normalizeType(nextSeed?.type || nextSeed?.channel || "SEARCH");
    setCfg({
      ...base,
      ...(nextSeed || {}),
      type: inferredType,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [touchpoint?.id, nodeData?.google_legacy, nodeData?.google]);


  const [tab, setTab] = useState("campaign");
  const [errors, setErrors] = useState({});
  const [warnings, setWarnings] = useState([]);

  // IDs (persist to node.google.options on save)
  const initialCustomerId = useMemo(() => {
    const opt = nodeData?.google?.options || {};
    return (opt.customer_id || opt.customerId || "").replace(/[^0-9]/g, "");
  }, [nodeData]);
  const initialLoginCustomerId = useMemo(() => {
    const opt = nodeData?.google?.options || {};
    return (opt.login_customer_id || opt.loginCustomerId || "").replace(/[^0-9]/g, "");
  }, [nodeData]);
  const [customerId, setCustomerId] = useState(initialCustomerId);
  const [loginCustomerId, setLoginCustomerId] = useState(initialLoginCustomerId);

  const ids = useMemo(
    () => ({
      customerId,
      loginCustomerId,
      readOnly,
      persist: (cid, lcid) => {
        setCustomerId((cid || "").replace(/[^0-9]/g, ""));
        setLoginCustomerId((lcid || "").replace(/[^0-9]/g, ""));
      },
    }),
    [customerId, loginCustomerId, readOnly]
  );

  // Track measured aspect ratios per ad (gi/ai/slot)
  const [assetDims, setAssetDims] = useState({});
  const setAdAssetDims = (gi, ai, slot, dims) => {
    setAssetDims((prev) => {
      const key = `g${gi}a${ai}`;
      const next = { ...(prev[key] || {}) };
      next[slot] = dims || null;
      return { ...prev, [key]: next };
    });
  };

  // Allowed lists from runtime (no free text) — subscribe to hydration event
  const allowed = useAllowed();
  const [_, force] = useState(0);
  useEffect(() => {
    const onUpd = () => force((x) => x + 1);
    window.addEventListener("mp:google-allowed-update", onUpd);
    return () => window.removeEventListener("mp:google-allowed-update", onUpd);
  }, []);

  // Best-effort customerId for typeahead (avoid undefined 'google' & duplicate declarations)
  const taCustomerId =
    cfg?.options?.customer_id ||
    nodeData?.google?.options?.customer_id ||
    nodeData?.google?.options?.customerId ||
    customerId ||
    (window?.MP_GOOGLE?.options?.customer_id ?? undefined);

  const setField = (path, val) => {
    if (readOnly) return;
    if (!path) return;
    setCfg((prev) => {
      const next = structuredClone(prev);
      const segs = path.split(".");
      let cur = next;

      // Walk/create nested objects safely (e.g. aiGenerateCampaign.sourceUrl)
      for (let i = 0; i < segs.length - 1; i++) {
        const key = segs[i];
        if (cur[key] == null || typeof cur[key] !== "object") {
          cur[key] = {};
        }
        cur = cur[key];
      }

      cur[segs[segs.length - 1]] = val;
      return next;
    });
  };

  const setNested = setField;


  function addAdGroup() {
    if (readOnly) return;
    setCfg((prev) => {
     const channel = normalizeType(prev.type);
      const currentCount = (prev.adgroups || []).length;
      const max =
        typeof getMaxAdgroups === "function"
          ? getMaxAdgroups(channel)
          : null;

      // Soft UI guard – don't let the user go beyond channel-specific cap
      if (max && currentCount >= max) {
        try {
          const msg = `Max ${max} ad groups allowed for ${channel} campaigns.`;
          if (window.toast?.error) {
            window.toast.error(msg);
          } else {
            console.warn(msg);
          }
        } catch {
          // ignore toast failures
        }
        return prev;
      }

      const defaultAd = getDefaultAdForChannel(channel) || {
        type: "RSA",
        status: "ENABLED",
        final_urls: [""],
        headlines: ["", "", ""],
        descriptions: ["", ""],
        path1: "",
        path2: "",
      };
    return {
      ...prev,
      adgroups: [
        ...(prev.adgroups || []),
          {
            name: `Ad Group ${currentCount + 1}`,
            status: "ENABLED",
            cpc_bid_micros: 800_000,
            keywords: [],
            negatives: [],
            ads: [defaultAd],
          },
        ],
      };
    });
  }
  function removeAdGroup(i) {
    if (readOnly) return;
    setCfg((prev) => {
      const next = structuredClone(prev);
      next.adgroups.splice(i, 1);
      return next;
    });
  }
  function setAdGroup(i, path, val) {
    if (readOnly) return;
    setCfg((prev) => {
      const next = structuredClone(prev);

      // Ensure adgroups array & the specific index exist
      if (!Array.isArray(next.adgroups)) next.adgroups = [];
      if (!next.adgroups[i]) {
        next.adgroups[i] = {
          name: `Ad Group ${i + 1}`,
          status: "ENABLED",
          cpc_bid_micros: 800_000,
          keywords: [],
          negatives: [],
          ads: [],
        };
      }

      const segs = (path && path.split(".")) || [];
      if (!segs.length) return next;

      let cur = next.adgroups[i];

      // Walk/create nested objects safely: e.g. keywordSuggest.sourceUrl
      for (let s = 0; s < segs.length - 1; s++) {
        const key = segs[s];
        if (cur[key] == null || typeof cur[key] !== "object") {
          cur[key] = {};
        }
        cur = cur[key];
      }

      cur[segs[segs.length - 1]] = val;
      return next;
    });
  }


  // (Keyword suggestion state + apply/clear handlers are now
  // encapsulated inside <SearchAdgroupsEditor /> for Search campaigns.)

  function submit() {
    // Segment 2D contract: attached imports are view-only and must not be edited/launched.
    if (isAttached || readOnly) {
      try {
        if (window.toast?.error) window.toast.error("This node is Attached (view-only) and cannot be edited.");
      } catch {}
      return;
    }

    // ✅ Guardrail: Countries must be ISO-2 codes (e.g., "US", "AU")
    // If the UI accidentally injects numeric geo IDs (e.g., "2050"),
    // that will trip validation and keep saving as "draft" forever.
    // We normalize here to keep FE/BE contract stable.
    const cfgForLaunch = (() => {
      const next = structuredClone(cfg);
      const countries = next?.targeting?.countries;
      if (Array.isArray(countries)) {
        next.targeting.countries = countries
          .map((c) => {
            if (!c) return "";
            if (typeof c === "string") return c.trim();
            if (typeof c === "object") return String(c.value || "").trim();
            return "";
          })
          .filter((c) => /^[A-Z]{2}$/i.test(c))
          .map((c) => c.toUpperCase());
      }
      return next;
    })();

    const {
      errorsByField,
      hasBlocking,
      warnings: launchWarnings,
      payload,
      cleanedGoogle,
    } = prepareGoogleLaunchPayload({
      cfg: cfgForLaunch,
      assetDims,
      touchpoint,
      nodeData,
      customerId,
      loginCustomerId,
    });

    setErrors(errorsByField);
    setWarnings(launchWarnings);

    // Always persist the node config on Save, even if incomplete.
    // Launch remains gated elsewhere (launchGate / backend).
    // This prevents the "Missing fields" toast from blocking node saves.


    if (hasBlocking) {
      // ✅ Debug: print exactly what is blocking so we can kill false-positives fast.
      try {
        const keys = Object.keys(errorsByField || {}).filter((k) => !!errorsByField?.[k]);
        console.warn("🟠 [GoogleEditor] blocking fields:", keys, errorsByField);
      } catch {}
      if (errorsByField?.daily_budget_micros || errorsByField?.budget_id) setTab("budget");
      else if (errorsByField?.countries || errorsByField?.languages) setTab("targeting");
      else if (
        errorsByField?.bidding_cpc_bid_micros ||
        errorsByField?.cpc_bid_ceiling_micros ||
        errorsByField?.target_cpa_micros ||
        errorsByField?.target_roas ||
        errorsByField?.ads ||
        errorsByField?.display_rda ||
        errorsByField?.display_aspect_ratio ||
        errorsByField?.video ||
        errorsByField?.shopping_merchant_id ||
        errorsByField?.shopping_sales_country ||
        errorsByField?.demand_gen
      ) {
        setTab("groups");
      } else {
        setTab("campaign");
      }

      // IMPORTANT: This is a *save*, not a launch. So we persist the payload
      // and mark it as incomplete via payload._validation from googleLaunchHelpers.
      // Use info/warn styling but don't block the save.
      try {
        if (window.toast?.info) {
          window.toast.info("⚠️ Saved as draft — missing fields must be fixed before launch.");
        } else if (window.toast?.error) {
          // fallback if the toast lib doesn't support .info
          window.toast.error("⚠️ Saved as draft — missing fields must be fixed before launch.");
        } else {
          console.warn("⚠️ Saved as draft — missing fields must be fixed before launch.");
        }
      } catch {}

    }

    console.log(
      "🟢 [GoogleEditor] normalized google payload:",
      JSON.stringify(cleanedGoogle, null, 2)
    );

    // Segment 3: Never let editor save overwrite entity identifiers / import metadata.
    // `prepareGoogleLaunchPayload()` returns the updated google payload, but we must preserve
    // mp-side mapping fields on node.data (platform_entity_id/entity_map/import/ownership/etc.).
    const safePayload = (() => {
      const prev = nodeData || {};
      const next = payload || {};
      const nextData = next.data || {};
      const prevOptions = prev?.google?.options || {};
      const nextGoogle = nextData.google || cleanedGoogle || prev.google || {};
      const nextOptions = nextGoogle?.options || {};

      return {
        ...next,
        // mp_node_id must never change
        id: touchpoint?.id || next.id,
        data: {
          ...prev,
          ...nextData,
          // hard-preserve immutable mapping fields
          platform_entity_id: prev.platform_entity_id ?? nextData.platform_entity_id ?? null,
          entity_map: prev.entity_map ?? nextData.entity_map ?? null,
          import: prev.import ?? nextData.import ?? null,
          ownership: prev.ownership ?? nextData.ownership,
          platform: prev.platform || nextData.platform || "google",
          platform_key: prev.platform_key || nextData.platform_key || "google",
          platform_label: prev.platform_label || nextData.platform_label || "Google",
          google: {
            ...nextGoogle,
            options: { ...prevOptions, ...nextOptions },
            location: prev?.google?.location || nextGoogle?.location,
          },
        },
      };
    })();

    // Always save (even if incomplete). Incomplete status is stored in payload._validation.
    onSave(safePayload);


    // Segment 2D intent model:
    // A user clicking Save in the editor means "intent to launch" (dirty=true),
    // unless the node is external_attached (blocked above).
    try {
      if (typeof setNodeDirty === "function" && touchpoint?.id) {
        setNodeDirty(touchpoint.id, true);
      }
    } catch {}

    // Only show "ready to launch" if validation passed.
    // If incomplete, we already showed draft toast above.
    if (!hasBlocking) {
      try {
        if (window.toast && typeof window.toast.success === "function") {
          window.toast.success("✅ Google campaign saved — ready to launch!");
        } else if (window?.MP?.notify) {
          window.MP.notify("✅ Google campaign saved — ready to launch!", "success");
        } else {
          console.info("✅ Google campaign saved — ready to launch!");
        }
      } catch (e) {
        console.warn("Toast display failed:", e);
      }
    }
    onClose();
  }

  return (
    <div
      className="fixed top-20 left-20 z-50 bg-[#111213] text-white border-2 border-[#76E34D] rounded-lg p-5 w-[960px] font-mono shadow-xl"
      role="dialog"
      aria-label="Google Campaign Editor"
    >
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-[18px] font-bold">Google Campaign Editor</h2>
        <div className="flex items-center gap-3">
          <button onClick={onClose} className="border px-3 py-1.5 rounded">Cancel</button>
          <button
            onClick={() => submit()}
            disabled={isAttached || readOnly}
            className={`px-4 py-1.5 rounded font-bold ${
              (isAttached || readOnly) ? "bg-[#2b2b2b] text-white/50 cursor-not-allowed" : "bg-[#76E34D] text-black"
            }`}
            title={isAttached ? "Attached nodes are view-only" : "Save"}
          >
            Save
          </button>
        </div>
      </div>

      {(isAttached || readOnly) && (
        <div className="border border-[#E34329] bg-[#2b0a0a] text-[#ff9db4] text-xs rounded p-2 mb-3">
          <span className="font-bold">Attached — View Only</span>. You can view settings, but you cannot edit or launch it.
        </div>
      )}

      <div className="text-xs opacity-70 mb-3">
        API: <span className="opacity-100">{API_BASE}</span> • {customerId ? `CID ${customerId}` : "CID not set (upload will prompt & persist)"}
      </div>


      {/* Warnings (non-blocking) */}
      {warnings.length > 0 && (
        <div className="border border-yellow-700 bg-yellow-950/30 text-yellow-200 text-xs rounded p-2 mb-3">
          <div className="font-bold mb-1">Heads up</div>
          <ul className="list-disc pl-4">
            {warnings.map((w, i) => (<li key={i}>{w}</li>))}
          </ul>
        </div>
      )}

      {/* ---- Google IDs ---- */}
      <div className="border border-[#2b2b2b] rounded p-3 mb-4">
        <Label>Google IDs</Label>
        <div className="flex gap-3">
          <div className="w-1/2">
            <Input
              placeholder="Customer ID (e.g. 2306869844)"
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value.replace(/[^0-9]/g, ""))}
              disabled={readOnly}
            />
          </div>
          <div className="w-1/2">
            <Input
              placeholder="Login (MCC) ID — optional"
              value={loginCustomerId}
              onChange={(e) => setLoginCustomerId(e.target.value.replace(/[^0-9]/g, ""))}
              disabled={readOnly}
            />
          </div>
        </div>
      </div>

      <Tabs value={tab} onValueChange={setTab} className="w-full">
        <TabsList className="w-full grid grid-cols-3 gap-1 mb-4">
          <TabsTrigger value="campaign" onClick={() => setTab("campaign")}>Campaign</TabsTrigger>
          <TabsTrigger value="groups" onClick={() => setTab("groups")}>Groups</TabsTrigger>
          <TabsTrigger value="creatives" onClick={() => setTab("creatives")}>Creatives</TabsTrigger>
        </TabsList>

        {/* CAMPAIGN */}
        <TabsContent value="campaign" current={tab} className="space-y-4">
          <GoogleSettingsEditor
            nodeId={nodeId}
            cfg={cfg}
            setField={setField}
            setNested={setNested}
            errors={errors}
            readOnly={readOnly}
            networks={cfg.targeting?.networks}
            setNetworks={(net) => setNested("targeting.networks", net)}
            // Backwards compatibility: older versions used ai_generate; current default uses aiGenerateCampaign
            cfgAI={cfg.aiGenerateCampaign || cfg.ai_generate}
            setCfgAI={(v) =>
              setNested(cfg.aiGenerateCampaign ? "aiGenerateCampaign" : "ai_generate", v)
            }
          />

          {/* BIDDING MOVED INTO CAMPAIGN */}
          <div className="border border-[#2b2b2b] rounded p-4">
            <div className="text-xs uppercase tracking-wide opacity-70 mb-3">
              Bidding
            </div>
            <GoogleBiddingEditor
              cfg={cfg}
              errors={errors}
              setField={setField}
              readOnly={readOnly}
            />
          </div>

          {/* BUDGET MOVED INTO CAMPAIGN */}
          <div className="border border-[#2b2b2b] rounded p-4">
            <div className="text-xs uppercase tracking-wide opacity-70 mb-3">
              Budget
            </div>
            <GoogleBudgetEditor
              cfg={cfg}
              errors={errors}
              setField={setField}
              readOnly={readOnly}
            />
          </div>


          {/* ------------------- AI Max (Search only — FINAL in hierarchy) ------------------- */}
          {cfg.type === GOOGLE_CHANNELS.SEARCH && (
            <div className="border border-[#2b2b2b] rounded p-4">
              <div className="text-xs uppercase tracking-wide opacity-70 mb-3">
                AI Max
              </div>

              <label className="flex items-center gap-2 text-sm opacity-80">
                <input
                  type="checkbox"
                  checked={
                    cfg?.aiMaxCampaign?.enabled ??
                    cfg?.aiMax?.enabled ??
                    cfg?.ai_max?.enabled ??
                    false
                  }
                  disabled={readOnly}
                  onChange={(e) => {
                    if (readOnly) return;
                    setField("aiMaxCampaign.enabled", e.target.checked);
                  }}
                />
                Enable AI Max (Google AI optimization)
              </label>

              <p className="text-[11px] text-gray-400 mt-2">
                When enabled, Google’s AI will help optimize bids and queries
                for this Search campaign.
              </p>
            </div>
          )}

        </TabsContent>


        {/* GROUPS */}
        <TabsContent value="groups" current={tab} className="space-y-4">
          {/* SEARCH */}
          {isSearch(cfg.type) && (
            <SearchAdgroupsEditor
              cfg={cfg}
              addAdGroup={addAdGroup}
              removeAdGroup={removeAdGroup}
              setAdGroup={setAdGroup}
              customerId={customerId}
              loginCustomerId={loginCustomerId}
              readOnly={readOnly}
            />
          )}

          {/* DISPLAY */}
          {isDisplay(cfg.type) && (
            <DisplayAdgroupsEditor
              cfg={cfg}
              addAdGroup={addAdGroup}
              removeAdGroup={removeAdGroup}
              setAdGroup={setAdGroup}
              customerId={customerId}
              loginCustomerId={loginCustomerId}
              errors={errors}
              ids={ids}
              setAdAssetDims={setAdAssetDims}
              ArrayChipsEditor={(p) => <ArrayChipsEditor {...p} disabled={readOnly} />}
              AssetCard={(p) => <AssetCard {...p} disabled={readOnly} />}
              ImagesListUploader={(p) => <ImagesListUploader {...p} disabled={readOnly} />}
              ImageTripletEditor={ImageTripletEditor}
              createDefaultDisplayAd={() =>
                getDefaultAdForChannel(GOOGLE_CHANNELS.DISPLAY)
              }
              readOnly={readOnly}
            />
          )}

          {/* DEMAND GEN */}
          {isDemandGen(cfg.type) && (
            <DemandGenAdgroupsEditor
              cfg={cfg}
              addAdGroup={addAdGroup}
              removeAdGroup={removeAdGroup}
              setAdGroup={setAdGroup}
              customerId={customerId}
              loginCustomerId={loginCustomerId}
              errors={errors}
              ids={ids}
              setAdAssetDims={setAdAssetDims}
              ArrayChipsEditor={(p) => <ArrayChipsEditor {...p} disabled={readOnly} />}
              AssetCard={(p) => <AssetCard {...p} disabled={readOnly} />}
              ImagesListUploader={(p) => <ImagesListUploader {...p} disabled={readOnly} />}
              ImageTripletEditor={ImageTripletEditor}
              checkGoogleText={checkGoogleText}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
};

export default GoogleEditor;
