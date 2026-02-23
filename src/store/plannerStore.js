// بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيم
// src/store/plannerStore.js

//
// Live vs Edit state management for the Planner.
// - Live (touchpoints, connections) = source of truth loaded from backend
// - Edit (draftTouchpoints, draftConnections) = sandbox for changes
//   * Save Draft persists to backend WITHOUT exiting Edit
//   * Launch uses the Draft; on success → applyEdits() promotes Draft → Live
//
// Exposes everything Planner.jsx / FlowCanvas.jsx expect:
//   draftTouchpoints, draftConnections, setDraftTouchpoints, setDraftConnections,
//   selected, setSelected, enterEditMode, exitEditMode, editMode,
//   applyEdits, discardEdits, recordUndo, undoOnce,
//   initializePlanner, saveFunnel, validateForLaunch,
//   lastSavedAt, isDirty, isDraftDirty,
//   ➕ addTouchpoint(newNode), updateTouchpointsWithChanges(changes)
//   ➕ Phase-2 Google helpers: add/update/remove AdGroups & Ads
//
// Notes:
// - Uses funnelService.loadFunnel/saveFunnel and utils/userId for client_id
// - Keeps a resilience autosave in localStorage (never overrides Live on enter)

import { create } from "zustand";
import { NODE_OWNERSHIP, isReadOnlyNode as isReadOnlyNodeContract } from "@/constants/ownership";
import { loadFunnel as apiLoad, saveFunnel as apiSave } from "@/services/funnelService";
import { canonicalGooglePlanToLegacyCfg } from "@/lib/googleNormalize";

// Local draft autosave (resilience only; never override Live when entering Edit)
const LOCAL_DRAFT_KEY = "planner_draft_v1";
// Persisted last launch receipt (visible across reloads)
const LOCAL_LAUNCH_RECEIPT_KEY = "planner_last_launch_receipt_v1";

// ---------- Phase 2.4 helpers ----------
function normalizePlatformKey(platform) {
  const p = String(platform || "").toLowerCase().trim();
  if (p === "google") return "google";
  if (p === "meta") return "meta";
  if (p === "facebook") return "meta";
  return p || "unknown";
}

function ensureNodeDataShell(node) {
  const n = node || {};
  n.data = n.data || {};
  n.data.entity_map = n.data.entity_map || {};
  n.data.ownership = n.data.ownership || NODE_OWNERSHIP.MP_CREATED;
  // Per-node dirty flag (Segment 2C/2D): "intent to launch"
  // NOTE: store-level isDirty is "draft changed"; this is per-node launch intent.
  if (typeof n.data.dirty !== "boolean") n.data.dirty = false;
  return n;
}


/* ===========================================================
   Phase 5 — Canonical Google Location Model
   Deterministic, Google-accurate, no exclude_radius allowed
   =========================================================== */

function defaultGoogleLocation() {
  return {
    mode: "all", // "all" | "specific"
    selection: "all",
    include_admin: [],
    exclude_admin: [],
    include_radius: [],
  };
}

function ensureGoogleCampaignLocation(node) {
  ensureNodeDataShell(node);
  node.data.google = node.data.google || {};

  // Canonical branch
  node.data.google.campaign = node.data.google.campaign || {};
  node.data.google.campaign.targeting =
    node.data.google.campaign.targeting || {};

  // 🔁 Safe migration from legacy path (backward compatible)
  if (
    node.data.google.location &&
    !node.data.google.campaign.targeting.location
  ) {
    node.data.google.campaign.targeting.location = deepClone(
      node.data.google.location
    );
    delete node.data.google.location;
  }

  if (!node.data.google.campaign.targeting.location) {
    node.data.google.campaign.targeting.location = defaultGoogleLocation();
  } else {
    // Prevent shared reference memory leaks
    node.data.google.campaign.targeting.location = deepClone(
      node.data.google.campaign.targeting.location
    );
  }

  const loc = node.data.google.campaign.targeting.location;

  // Keep selection deterministic (same logic you had, but canonical)
  if (!loc.selection) {
    loc.selection = loc.mode === "all" ? "all" : "enter_location";
  }

  return loc;
}


/* ===========================================================
   SAFE GOOGLE LOCATION MUTATORS
   Fixes:
   1) Radius wiping admin
   2) Radius duplicating previous memory
   =========================================================== */

function addRadiusToLocation(location, radiusObj) {
  location.mode = "specific";

  location.include_radius = Array.isArray(location.include_radius)
    ? [...location.include_radius]
    : [];

  location.include_radius.push(radiusObj);
}

function addAdminToLocation(location, adminObj, exclude = false) {
  location.mode = "specific";

  const field = exclude ? "exclude_admin" : "include_admin";

  location[field] = Array.isArray(location[field])
    ? [...location[field]]
    : [];

  location[field].push(adminObj);
}

// ---------- Segment 2D launch selectors (shared contract) ----------
function getNodeOwnership(node) {
  return String(node?.data?.ownership || "").trim();
}
function isNodeDirty(node) {
  return node?.data?.dirty === true;
}
function isLaunchCandidate(node) {
  const ownership = getNodeOwnership(node);
  if (!ownership) return false;
  // external_attached is ALWAYS excluded from launch + validation
  if (ownership === NODE_OWNERSHIP.EXTERNAL_ATTACHED) return false;
  // only dirty nodes represent "intent to launch"
  if (!isNodeDirty(node)) return false;
  // only these ownership states are launchable when dirty
  return (
    ownership === NODE_OWNERSHIP.MP_CREATED ||
    ownership === NODE_OWNERSHIP.CLONE_PENDING_LAUNCH ||
    ownership === NODE_OWNERSHIP.EXTERNAL_ADOPTED
  );
}
function getLaunchCandidates(graph) {
  const nodes = safeArray(graph?.nodes);
  const edges = safeArray(graph?.edges);
  const nodeSet = new Set(nodes.filter(isLaunchCandidate).map((n) => String(n.id)));
  const nodesToLaunch = nodes.filter((n) => nodeSet.has(String(n.id)));
  const edgesToLaunch = edges.filter(
    (e) => nodeSet.has(String(e.source)) && nodeSet.has(String(e.target))
  );
  return { nodesToLaunch, edgesToLaunch };
}

function mutateNodesById(nodes, nodeId, mutator) {
  const list = safeArray(nodes);
  const idx = list.findIndex((x) => String(x?.id) === String(nodeId));
  if (idx === -1) return list;
  const copy = deepClone(list);
  const node = copy[idx];
  mutator(node);
  copy[idx] = node;
  return copy;
}

// ---------- Ownership safety (Phase 0) ----------
function isReadOnlyNode(node) {
  // Wrap the ownership contract helper so store can enforce centrally
  return !!isReadOnlyNodeContract(node);
}

function buildReadOnlyIdSet(nodes) {
  const set = new Set();
  for (const n of safeArray(nodes)) {
    if (isReadOnlyNode(n)) set.add(String(n?.id));
  }
  return set;
}

// ---------- utils ----------
function deepClone(v) {
  return JSON.parse(JSON.stringify(v ?? null));
}
function hash(v) {
  try { return JSON.stringify(v); } catch (_e) { return String(v); }
}
function safeArray(v) {
  return Array.isArray(v) ? v : [];
}

function normalizeEntityIds(ids = {}) {
  const out = {};
  const src = ids && typeof ids === "object" ? ids : {};
  const allowed = [
    "campaign_id",
    "adgroup_id",
    "ad_id",
    "source_campaign_id",
    "platform_entity_id",
  ];
  for (const k of allowed) {
    if (!(k in src)) continue;
    const v = src[k];
    // Never overwrite existing values with null/empty
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (!s) continue;
    out[k] = s;
  }
  return out;
}

function saveLocalDraft(nodes, edges) {
  try { localStorage.setItem(LOCAL_DRAFT_KEY, JSON.stringify({ nodes, edges })); } catch (_e) {}
}

function getNextInsertPositionFrom(nodes) {
  const list = safeArray(nodes);
  if (!list.length) return { x: 140, y: 140 };
  // Place new nodes diagonally down-right to avoid overlapping
  const last = list[list.length - 1];
  const x = (last?.position?.x ?? 140) + 40;
  const y = (last?.position?.y ?? 140) + 40;
  return { x, y };
}

function loadLocalLaunchReceipt() {
  try {
    const raw = localStorage.getItem(LOCAL_LAUNCH_RECEIPT_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_e) {
    return null;
  }
}
function saveLocalLaunchReceipt(receipt) {
  try {
    if (!receipt) {
      localStorage.removeItem(LOCAL_LAUNCH_RECEIPT_KEY);
      return;
    }
    localStorage.setItem(LOCAL_LAUNCH_RECEIPT_KEY, JSON.stringify(receipt));
  } catch (_e) {}
}

// ---------- Drift/Lock extraction helpers (Part 5.1) ----------
function uniqStrings(list) {
  const out = [];
  const seen = new Set();
  for (const v of safeArray(list)) {
    const s = String(v ?? "").trim();
    if (!s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function toWarningStrings(driftArr) {
  // Drift entries can be strings, or objects (field/value deltas), depending on backend.
  // We keep this intentionally human-readable but cheap.
  const warnings = [];
  for (const d of safeArray(driftArr)) {
    if (typeof d === "string") {
      warnings.push(d);
      continue;
    }
    if (d && typeof d === "object") {
      const field = d.field || d.key || d.path || d.name || "";
      const reason = d.reason || d.note || d.type || "";
      const from = d.from ?? d.old ?? d.prev;
      const to = d.to ?? d.new ?? d.next;
      if (field) {
        if (from !== undefined || to !== undefined) {
          warnings.push(`${field}: ${from ?? "?"} → ${to ?? "?"}`);
        } else if (reason) {
          warnings.push(`${field}: ${reason}`);
        } else {
          warnings.push(String(field));
        }
      } else if (reason) {
        warnings.push(String(reason));
      } else {
        try { warnings.push(JSON.stringify(d)); } catch (_e) { warnings.push(String(d)); }
      }
    }
  }
  return uniqStrings(warnings);
}

function extractDriftRowsFromAny(obj) {
  // Supports multiple backend shapes:
  // A) mirror cron: { reconcile: { runs:[{result:{outputs:[{results:[{mp_node_id, locked_fields, drift}]}]}]}}]}}
  // B) launch receipt variants: { outputs:[{results:[...]}] } or { results:[...] }
  if (!obj) return [];

  // direct results array
  if (Array.isArray(obj?.results)) return obj.results;

  // outputs -> results
  if (Array.isArray(obj?.outputs)) {
    const rows = [];
    for (const o of obj.outputs) {
      for (const r of safeArray(o?.results)) rows.push(r);
    }
    return rows;
  }

  // reconcile.runs[].result.outputs[].results[]
  const runs = safeArray(obj?.reconcile?.runs);
  if (runs.length) {
    const rows = [];
    for (const run of runs) {
      const result = run?.result || run;
      for (const o of safeArray(result?.outputs)) {
        for (const r of safeArray(o?.results)) rows.push(r);
      }
    }
    return rows;
  }

  // fallback: sometimes nested under "reconcile" directly
  if (obj?.reconcile) return extractDriftRowsFromAny(obj.reconcile);

  return [];
}

function buildDriftIndexFromReceiptLike(receiptLike) {
  // Returns: { [mp_node_id]: { lockedFields: string[], driftWarnings: string[] } }
  const rows = extractDriftRowsFromAny(receiptLike);
  const idx = {};
  for (const row of safeArray(rows)) {
    const nodeId = String(row?.mp_node_id || row?.mpNodeId || row?.node_id || row?.nodeId || "").trim();
    if (!nodeId) continue;
    const lockedFields = uniqStrings(row?.locked_fields || row?.lockedFields || row?.locks || []);
    const driftWarnings = toWarningStrings(row?.drift || row?.warnings || row?.driftWarnings || []);
    idx[nodeId] = { lockedFields, driftWarnings };
  }
  return idx;
}

function applyDriftIndexToNodes(nodes, driftIndex) {
  if (!driftIndex || typeof driftIndex !== "object") return nodes;
  const list = safeArray(nodes);
  if (!list.length) return list;
  const copy = deepClone(list);
  for (const n of copy) {
    const id = String(n?.id ?? "");
    if (!id) continue;
    const meta = driftIndex[id];
    if (!meta) continue;
    // Per spec: node.lockedFields + node.driftWarnings (root)
    const lockedFields = safeArray(meta.lockedFields);
    const driftWarnings = safeArray(meta.driftWarnings);
    n.lockedFields = lockedFields;
    n.driftWarnings = driftWarnings;

    // ALSO write into node.data so CustomNode / UI can read consistently.
    n.data = n.data || {};
    n.data.lockedFields = lockedFields;
    n.data.driftWarnings = driftWarnings;
  }
  return copy;
}

// ---------- Segment 0.5: Gate snapshot helpers (Server Truth) ----------
function normalizeGateSnapshot(input) {
  // Accept multiple shapes:
  // - { gates: {...} }
  // - { ok:true, gates:{...} }
  // - raw gates object itself
  if (!input) return null;
  if (input.gates && typeof input.gates === "object") return input.gates;
  if (input.features || input.identity || input.enforcement) return input;
  return null;
}

function buildGateReasons(snapshot) {
  const gates = normalizeGateSnapshot(snapshot);
  if (!gates) return null;

  const allowed = Array.isArray(gates?.features?.allowed) ? gates.features.allowed : [];
  const allowSet = new Set(allowed.map((x) => String(x)));

  const accessMode = String(gates?.identity?.access_mode || "unauthenticated");
  const resolvedClientId = gates?.resolution?.resolved_client_id ?? null;
  const enforced = gates?.enforcement?.enabled === true;

  // Minimal + UI-friendly. We can expand later without breaking callers.
  return {
    accessMode,
    resolvedClientId,
    enforced,
    allowedFeatures: allowed,
    isAllowed: (feature) => allowSet.has(String(feature)),
    note: gates?.resolution?.note ?? null,
  };
}



// Minimal validator used by Review (informational; never blocks)
function validateNodes(nodes) {
  const issues = [];
  for (const n of safeArray(nodes)) {
    const missing = [];
    const d = n?.data || {};
    const platform = d.platform || d.platform_key || d.channel || d.provider || "";
    if (!platform) missing.push("platform");
    // Objective / goal (soft requirement)
    if (!d.objective && !d.optimization_goal && !d.fields?.campaign?.objective) {
      missing.push("objective/goal");
    }
    // Budget hint (soft)
    const budget =
      d.budget ??
      d.fields?.adset?.daily_budget ??
      d.fields?.campaign?.daily_budget;
    if (budget == null) {
      missing.push("budget");
    }
    if (missing.length) {
      issues.push({
        id: String(n.id ?? ""),
        platform: String(platform || "unknown"),
        missing,
      });
    }
  }
  return { valid: issues.length === 0, issues };
}

// Apply React Flow-like node changes without importing reactflow into the store
function applyNodeChangesLocal(changes, nodes) {
  const byId = new Map(nodes.map((n) => [String(n.id), { ...n }]));
  let removedIds = new Set();

  for (const ch of changes || []) {
    const id = String(ch.id ?? "");
    if (!id) continue;

    if (ch.type === "remove") {
      byId.delete(id);
      removedIds.add(id);
      continue;
    }

    const cur = byId.get(id);
    if (!cur) continue;

    if (ch.type === "position" && ch.position) {
      // snap to 10px grid (same UX as canvas)
      const x = Math.round(ch.position.x / 10) * 10;
      const y = Math.round(ch.position.y / 10) * 10;
      cur.position = { ...(cur.position || {}), x, y };
      byId.set(id, cur);
    }

    // Other change types (select, dimensions) can be ignored for state
  }

  // If nodes were removed, also clear any symmetric links in data
  if (removedIds.size) {
    for (const [, n] of byId) {
      if (removedIds.has(String(n?.data?.targeted_to))) n.data.targeted_to = null;
      if (removedIds.has(String(n?.data?.targeted_from))) n.data.targeted_from = null;
    }
  }

  return Array.from(byId.values());
}

/* ===========================================================
   Option A: Normalize Google node on creation
   - Called by addTouchpoint when platform === "Google"
   - Produces the same normalized shape the BE/validators expect

   >>> PHASE-3 PATCH: seed per-channel defaults (Search, Display, Video, Shopping, PMax, Demand Gen)
   =========================================================== */
function normalizeGoogleNode(incomingNode = {}) {
  const node = deepClone(incomingNode || {});
  const d = node.data || {};
  const gIn = d.google || d.google_legacy || {};

  // Decide channel (prefer campaign.channel if present)
  const channel =
    (gIn?.campaign?.channel || gIn.channel || gIn.type || "SEARCH").toUpperCase();

  // Base campaign scaffold
  const campaign = {
    channel,
    name: gIn?.campaign?.name || d.label || "Google",
    status: gIn?.campaign?.status || gIn.status || "PAUSED",
    start_date: gIn?.campaign?.start_date ?? null,
    end_date: gIn?.campaign?.end_date ?? null,
    budget_mode: gIn?.campaign?.budget_mode || gIn.budget_mode || "DAILY",
    budget_id: gIn?.campaign?.budget_id ?? gIn.budget_id ?? null,
    daily_budget_micros:
      gIn?.campaign?.daily_budget_micros ??
      gIn.daily_budget_micros ??
      10_000_000, // $10/day default in micros
    bidding_strategy_type:
      gIn?.campaign?.bidding_strategy_type ||
      (channel === "SEARCH" ? "MANUAL_CPC" : (channel === "DEMAND_GEN" ? "MAXIMIZE_CONVERSIONS" : "MAXIMIZE_CLICKS")),
    targeting: {
      countries: safeArray(gIn?.campaign?.targeting?.countries || gIn?.targeting?.countries || ["US"]),
      languages: safeArray(
        gIn?.campaign?.targeting?.languages ||
        gIn?.targeting?.languages ||
        []
      ),
      networks: {
        search: gIn?.campaign?.targeting?.networks?.search ??
                gIn?.targeting?.networks?.search ??
                (channel === "SEARCH"),
        partners: gIn?.campaign?.targeting?.networks?.partners ??
                  gIn?.targeting?.networks?.partners ??
                  true,
        display_expansion:
          gIn?.campaign?.targeting?.networks?.display_expansion ??
          gIn?.targeting?.networks?.display_expansion ??
          (channel !== "SEARCH"),
      },
    },
  };

  // Shopping campaign settings (only when channel = SHOPPING)
  if (channel === "SHOPPING") {
    campaign.shopping = {
      merchant_id: gIn?.campaign?.shopping?.merchant_id || gIn?.shopping?.merchant_id || "",
      sales_country: gIn?.campaign?.shopping?.sales_country || gIn?.shopping?.sales_country || "",
    };
  }

  // Seed per-channel defaults
  let adgroups = [];
  let asset_groups = [];

  if (channel === "SEARCH") {
    adgroups = safeArray(
      gIn?.adgroups?.length ? gIn.adgroups : [
        {
          name: "Ad Group 1",
          status: "ENABLED",
          // For MANUAL_CPC this must be set by user (>0). Defaulting here causes false positives.
          cpc_bid_micros: gIn?.bidding?.cpc_bid_micros ?? null,
          keywords: [],
          negatives: [],
          ads: [
            {
              type: "RSA",
              status: "ENABLED",
              final_urls: [""],
              headlines: ["", "", ""],
              descriptions: ["", ""],
              path1: "",
              path2: "",
            },
          ],
        },
      ]
    );
  } else if (channel === "DISPLAY") {
    adgroups = safeArray(
      gIn?.adgroups?.length ? gIn.adgroups : [
        {
          name: "Ad Group 1",
          status: "ENABLED",
          keywords: [],
          negatives: [],
          ads: [
            {
              type: "RESPONSIVE_DISPLAY_AD",
              status: "ENABLED",
              final_urls: [""],
              headlines: ["", "", ""],
              long_headline: "",
              descriptions: ["", ""],
              assets: { logo: null, square: null, landscape: null },
            },
          ],
        },
      ]
    );
  } else if (channel === "VIDEO") {
    adgroups = safeArray(
      gIn?.adgroups?.length ? gIn.adgroups : [
        {
          name: "Ad Group 1",
          status: "ENABLED",
          keywords: [],
          negatives: [],
          ads: [
            {
              type: "VIDEO_IN_STREAM",
              status: "ENABLED",
              final_urls: [""],
              video_url: "",
              headline: "",
              call_to_action: "",
            },
          ],
        },
      ]
    );
  } else if (channel === "DEMAND_GEN") {
    // Default to a Single (multi-asset) ad; easiest path to get started in UI
    adgroups = safeArray(
      gIn?.adgroups?.length ? gIn.adgroups : [
        {
          name: "Ad Group 1",
          status: "PAUSED",
          keywords: [],
          negatives: [],
          ads: [
            {
              type: "DEMAND_GEN_SINGLE",
              status: "PAUSED",
              final_urls: [""],
              titles: [""],
              descs: [""],
              images: [], // array of { src | resource_name | data_url }
            },
          ],
        },
      ]
    );
  } else if (channel === "SHOPPING") {
    adgroups = safeArray(
      gIn?.adgroups?.length ? gIn.adgroups : [
        {
          name: "Ad Group 1",
          status: "ENABLED",
          keywords: [],
          negatives: [],
          ads: [
            {
              type: "SHOPPING_PRODUCT_AD",
              status: "ENABLED",
              final_urls: [""], // optional; feed can drive landing pages
            },
          ],
        },
      ]
    );
  } else if (channel === "PMAX" || channel === "PERFORMANCE_MAX") {
    // Normalize to PMAX token
    campaign.channel = "PMAX";
    const incoming = Array.isArray(gIn?.asset_groups) ? gIn.asset_groups : [];
    if (incoming.length) {
      asset_groups = incoming.map((ag) => ({
        name: ag.name || "PMax Group 1",
        status: ag.status || "ENABLED",
        final_urls: safeArray(ag.final_urls || (ag.final_url ? [ag.final_url] : [])),
        headlines: safeArray(ag.headlines || ["", "", ""]),
        long_headline: ag.long_headline || "",
        descriptions: safeArray(ag.descriptions || ["", ""]),
        business_name: ag.business_name || "Market Plug",
        images: safeArray(ag.images || []),
        videos: safeArray(ag.videos || []),
        call_to_actions: safeArray(ag.call_to_actions || []),
        ad_schedules: safeArray(ag.ad_schedules || []),
      }));
    } else {
      asset_groups = [
        {
          name: "PMax Group 1",
          status: "ENABLED",
          final_urls: [""],
          headlines: ["", "", ""],
          long_headline: "",
          descriptions: ["", ""],
          business_name: "Market Plug",
          images: [],
          videos: [],
          call_to_actions: [],
          ad_schedules: [],
        },
      ];
    }
  } else {
    // Fallback (unknown channel): keep empty; user will configure via editor
    adgroups = safeArray(gIn?.adgroups || []);
    asset_groups = safeArray(gIn?.asset_groups || []);
  }

  const existingLocation =
    gIn?.location ||
    node?.data?.google?.location ||
    defaultGoogleLocation();

  const normalizedGoogle = {
    channel: campaign.channel,
    campaign,
    adgroups,
    asset_groups,
    options: gIn?.options || {},
    location: existingLocation,
  };

  node.data = {
    ...d,
    label: d.label || "Google",
    platform: "google",
    platform_key: "google",
    platform_label: "Google",
    google: normalizedGoogle,
  };

  // ✅ CRITICAL: enforce ownership/import/dirty defaults for newly created nodes
  // otherwise ownership can be missing and UI will treat the node as read-only.
  ensureNodeDataShell(node);


  // Remove legacy blob to avoid FE/BE confusion
  if (node.data.google_legacy) delete node.data.google_legacy;

  // Ensure required node shell fields exist
  node.type = node.type || "custom";
  node.position = node.position || { x: 0, y: 0 };

  return node;
}

/* ===========================================================
   Phase-2 Google helpers — internal utilities
   =========================================================== */
function ensureNodeGoogle(node) {
  const n = node || {};
  n.data = n.data || {};
  n.data.google = n.data.google || {};
  const g = n.data.google;
  g.adgroups = Array.isArray(g.adgroups) ? g.adgroups : [];
  return g;
}

function mutateDraftNode(nodes, nodeId, mut) {
  const idx = nodes.findIndex((x) => String(x.id) === String(nodeId));
  if (idx === -1) return nodes;

  // 🟢 Phase 0 — Attach safety lock (store-level)
  // Any mutator that goes through mutateDraftNode is considered an "edit".
  // Attached nodes must be immutable (view-only), even if later code is buggy.
  const current = nodes[idx];
  if (current && isReadOnlyNode(current)) {
    return nodes; // hard no-op
  }

  const copy = deepClone(nodes);
  const node = copy[idx];
  mut(node);
  copy[idx] = node;
  return copy;
}

// ---------- store ----------
export const usePlannerStore = create((set, get) => ({
  /* ---------- Live (source of truth) ---------- */
  touchpoints: [],
  connections: [],
  graphVersion: 0, // bump to force ReactFlow remount after Live changes

  /* ---------- Edit (draft) ---------- */
  editMode: false,
  draftTouchpoints: [],
  draftConnections: [],
  draftSnapshotHash: "",   // snapshot taken when Edit started or last successful save
  isDirty: false,          // "has changed since snapshot" quick flag
  lastSavedAt: null,       // epoch ms

  /* ---------- UI selection ---------- */
  selected: null,

  /* ---------- Segment 0.5: Server Truth gates snapshot ---------- */
  gateSnapshot: null,      // raw snapshot as returned by server (or gates object)
  gateReasons: null,       // parsed helper for quick UI checks
  setGateSnapshot: (snapshot) => {
    const gates = normalizeGateSnapshot(snapshot);
    set({ gateSnapshot: gates, gateReasons: buildGateReasons(gates) });
  },


  /* ---------- Launch Receipt (persisted) ---------- */
  lastLaunchReceipt: loadLocalLaunchReceipt(),
  setLastLaunchReceipt: (receipt) => {
    saveLocalLaunchReceipt(receipt || null);
    set({ lastLaunchReceipt: receipt || null });
  },
  clearLastLaunchReceipt: () => {
    saveLocalLaunchReceipt(null);
    set({ lastLaunchReceipt: null });
  },

  /* ---------- Undo (shallow stack for node edits) ---------- */
  _undoStack: [], // array of {nodes, edges}
  recordUndo: () => {
    const nodes = deepClone(get().draftTouchpoints);
    const edges = deepClone(get().draftConnections);
    const stack = get()._undoStack || [];
    // keep last ~20 snapshots
    const next = [...stack, { nodes, edges }].slice(-20);
    set({ _undoStack: next });
  },
  undoOnce: () => {
    const stack = get()._undoStack || [];
    if (!stack.length) return;
    const prev = stack[stack.length - 1];
    const nextStack = stack.slice(0, -1);
    set({
      draftTouchpoints: deepClone(prev.nodes),
      draftConnections: deepClone(prev.edges),
      _undoStack: nextStack,
      isDirty: true,
    });
    saveLocalDraft(prev.nodes, prev.edges);
  },

  /* ========= Lifecycle ========= */

  initializePlanner: async () => {
    try {
      const res = await apiLoad();
      const funnel = (res && res.funnel) || { nodes: [], edges: [] };
      // Re-apply drift/locks from persisted last receipt (if any)
      // so the UI keeps showing "Locked" even after reload.
      const lastReceipt = get().lastLaunchReceipt;
      const driftIdx = lastReceipt ? buildDriftIndexFromReceiptLike(lastReceipt) : null;
      const nodesWithDrift = driftIdx ? applyDriftIndexToNodes(safeArray(funnel.nodes), driftIdx) : safeArray(funnel.nodes);

      set({
        touchpoints: nodesWithDrift,
        connections: safeArray(funnel.edges),
        graphVersion: (get().graphVersion || 0) + 1,
      });
    } catch (e) {
      console.warn("initializePlanner failed, starting empty", e);
      set({
        touchpoints: [],
        connections: [],
        graphVersion: (get().graphVersion || 0) + 1,
      });
    }
  },

  saveFunnel: async (graphOverride) => {
    const graph =
      graphOverride && typeof graphOverride === "object"
        ? graphOverride
        : { nodes: get().draftTouchpoints, edges: get().draftConnections };
    const res = await apiSave(graph);
    return res;
  },
  setSelected: (tp) => set({ selected: tp }),

  /* ===========================================================
     Segment 2D — Selectors exposed for LaunchGate / Planner / Services
     (Additive; does not change existing behavior)
     =========================================================== */
  getNodeOwnership: (node) => getNodeOwnership(node),
  isNodeDirty: (node) => isNodeDirty(node),
  isLaunchCandidate: (node) => isLaunchCandidate(node),
  getLaunchCandidates: (graph) => getLaunchCandidates(graph),
 
  // NOTE: There must be exactly ONE setNodeGooglePlan() definition in this store.
  // The canonical implementation lives under "Phase 2.4 — Hydration helper" below.


  // Phase 2.3 helper: where should an imported node land?
  getNextInsertPosition: () => {
    const nodes = get().editMode ? get().draftTouchpoints : get().touchpoints;
    return getNextInsertPositionFrom(nodes);
  },

  /* ---------- Enter / Exit Edit ---------- */

  /** From Live → Edit (clone Live into Draft) */
  enterEditMode: () => {
    const { editMode, touchpoints, connections } = get();
    if (editMode) return; // already editing; exit is explicit
    const draftNodes = deepClone(touchpoints);
    const draftEdges = deepClone(connections);
    const snapshot = { nodes: draftNodes, edges: draftEdges };
    set({
      editMode: true,
      draftTouchpoints: draftNodes,
      draftConnections: draftEdges,
      draftSnapshotHash: hash(snapshot),
      isDirty: false,
      selected: null,
      _undoStack: [],
    });
    saveLocalDraft(draftNodes, draftEdges);
  },

  /** Return to Live (UI should guard unsaved changes before calling this) */
  exitEditMode: () => {
    set({
      editMode: false,
      draftTouchpoints: [],
      draftConnections: [],
      draftSnapshotHash: "",
      isDirty: false,
      selected: null,
      _undoStack: [],
    });
  },

  /** Explicit revert while staying in Edit: Draft ← Live */
  discardEdits: () => {
    const draftNodes = deepClone(get().touchpoints);
    const draftEdges = deepClone(get().connections);
    const snapshot = { nodes: draftNodes, edges: draftEdges };
    set({
      draftTouchpoints: draftNodes,
      draftConnections: draftEdges,
      draftSnapshotHash: hash(snapshot),
      isDirty: false,
      selected: null,
      _undoStack: [],
    });
    saveLocalDraft(draftNodes, draftEdges);
  },

  /** After successful Launch: promote Draft → Live and leave Edit */
  applyEdits: () => {
    const nodes = deepClone(get().draftTouchpoints);
    const edges = deepClone(get().draftConnections);
    set({
      touchpoints: nodes,
      connections: edges,
      graphVersion: (get().graphVersion || 0) + 1,
      editMode: false,
      draftTouchpoints: [],
      draftConnections: [],
      draftSnapshotHash: "",
      isDirty: false,
      selected: null,
      _undoStack: [],
      lastSavedAt: Date.now(),
    });
  },

  /* ---------- Draft mutation helpers (mark dirty + autosave) ---------- */
  setDraftTouchpoints: (updater) => {
    const prev = safeArray(get().draftTouchpoints);
    const next = typeof updater === "function" ? updater(prev) : safeArray(updater);
    const edges = safeArray(get().draftConnections);
    set({ draftTouchpoints: next, isDirty: true });
    saveLocalDraft(next, edges);
  },

  setDraftConnections: (updater) => {
    const prev = safeArray(get().draftConnections);
    const next = typeof updater === "function" ? updater(prev) : safeArray(updater);
    const nodes = safeArray(get().draftTouchpoints);
    set({ draftConnections: next, isDirty: true });
    saveLocalDraft(nodes, next);
  },

  /* ---------- Canvas-facing helpers ---------- */

  /** Add one node into the Draft (used by FlowCanvas onDrop) */
  addTouchpoint: (newNode) => {
    // If this looks like a Google node (by platform or data.google/legacy), normalize it.
    const platform =
      newNode?.platform ||
      newNode?.data?.platform ||
      newNode?.data?.provider ||
      newNode?.data?.channel;

    let nodeToAdd = deepClone(newNode);

    if (String(platform).toLowerCase() === "google" || nodeToAdd?.data?.google || nodeToAdd?.data?.google_legacy) {
      nodeToAdd = normalizeGoogleNode(nodeToAdd);
    }

    // ✅ Guarantee ownership/import/dirty for every new node (not just imported)
    nodeToAdd = ensureNodeDataShell(nodeToAdd);

    const next = [...safeArray(get().draftTouchpoints), nodeToAdd];
    const edges = safeArray(get().draftConnections);
    set({ draftTouchpoints: next, isDirty: true });
    saveLocalDraft(next, edges);
  },


  /**
   * Phase 2.3 — Add an imported node *without* normalizing.
   * Imported nodes must preserve node.data[platform].external mapping.
   */
  addImportedNode: (nodeSeed) => {
    // IMPORTANT: do not call normalizeGoogleNode here — imported nodes may carry external mappings.
    const nodeToAdd = ensureNodeDataShell(deepClone(nodeSeed));
    // ✅ Must always be "custom" because nodeTypes.jsx only registers { custom: CustomNode }.
    // If a seed arrives with type="google"/"meta", ReactFlow renders default = white rectangle.
    nodeToAdd.type = "custom";
    nodeToAdd.position =
      nodeToAdd.position ||
      getNextInsertPositionFrom(safeArray(get().draftTouchpoints));

    // Guarantee import contract shell exists
    const d = nodeToAdd.data || {};
    d.ownership = d.ownership || NODE_OWNERSHIP.EXTERNAL_ATTACHED;
    d.import = d.import || null;
    if (typeof d.dirty !== "boolean") d.dirty = false;

    // Ensure platform blob exists if provided
    const platformKey =
      normalizePlatformKey(d.platform || nodeToAdd.platform || d.channel || d.provider);
    if (platformKey && platformKey !== "unknown") {
      d[platformKey] = d[platformKey] || {};
      // If import info exists but external mapping missing, ensure external shell
      if (d.import && !d[platformKey].external) {
        d[platformKey].external = {};
      }
    }
    nodeToAdd.data = d;

    const inEdit = !!get().editMode;
    if (inEdit) {
      const next = [...safeArray(get().draftTouchpoints), nodeToAdd];
      const edges = safeArray(get().draftConnections);
      set({ draftTouchpoints: next, isDirty: true });
      saveLocalDraft(next, edges);
      return;
    }

    // Not in edit mode → attach nodes should appear in LIVE immediately.
    const nextLive = [...safeArray(get().touchpoints), nodeToAdd];
    const liveEdges = safeArray(get().connections);
    set({
      touchpoints: nextLive,
      connections: liveEdges,
      graphVersion: (get().graphVersion || 0) + 1,
      lastSavedAt: Date.now(),
    });
 },

  /* ===========================================================
     Phase 2.4 — Ownership + External Mapping helpers
     Goal: plannerStore is the single spine; UI should not hand-roll mutations.
     =========================================================== */


  /**
   * Segment 3 — Entity Map (MP node ↔ Platform IDs)
   *
   * Central helper:
   * setEntityMap(nodeId, platform, ids)
   *
   * Guarantees:
   * - Entity IDs are merged (never lost on edit/hydration)
   * - Import metadata is IMMUTABLE here (this function never mutates node.data.import)
   * - Works in Draft when editMode, otherwise Live
   */
  setEntityMap: (nodeId, platform, ids = {}) => {
    const platformKey = normalizePlatformKey(platform);
    const patch = normalizeEntityIds(ids);
    if (!nodeId || !platformKey || platformKey === "unknown") return;
    if (!Object.keys(patch).length) return;

    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);

      // 1) Canonical entity map location
      node.data.entity_map = node.data.entity_map || {};
      const prev = node.data.entity_map[platformKey] || {};
      node.data.entity_map[platformKey] = { ...prev, ...patch };

      // 2) Mirror into existing legacy/external shells so older code keeps working
      //    (this is additive; does NOT delete anything)
      node.data[platformKey] = node.data[platformKey] || {};
      node.data[platformKey].external = node.data[platformKey].external || {};
      node.data[platformKey].external = {
        ...node.data[platformKey].external,
        ...patch,
      };

      // 3) DO NOT mutate node.data.import here (immutable by design)
      // Launch layer may intentionally replace import semantics separately.
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },

  /**
   * Set node ownership (draft if editMode, else live).
   * ownership should be one of NODE_OWNERSHIP values.
   */
  setNodeOwnership: (nodeId, ownership) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];
    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      // Phase 0: Attached nodes must never change ownership (no lifecycle regression)
      if (isReadOnlyNode(node)) return;
      node.data.ownership = ownership;
      // Segment 2A semantics:
      // switching intent attach↔adopt is non-destructive and should reset "intent to launch"
      node.data.dirty = false;
    });
    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },

  /**
   * Set external mapping under node.data[platform].external
   * externalIds can be { campaign_id, adgroup_id, ad_id, source_campaign_id, ... }
   */
  setNodeExternalMapping: (nodeId, platform, externalIds = {}) => {
    const platformKey = normalizePlatformKey(platform);
    const patch = normalizeEntityIds(externalIds);
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      node.data[platformKey] = node.data[platformKey] || {};
      // Phase 0: If node is read-only, only allow external mapping initialization once.
      // This prevents accidental edits while still allowing import/seed shells to be set up.
      if (isReadOnlyNode(node)) {
        const prev = node.data?.[platformKey]?.external || null;
        const alreadyHasExternal = !!prev && Object.keys(prev).length > 0;
        if (alreadyHasExternal) return;
      }

      // Mirror to legacy external mapping (existing behavior)
      node.data[platformKey].external = {
        ...(node.data[platformKey].external || {}),
        ...(deepClone(externalIds) || {}),
      };

      // Segment 3: also maintain canonical entity_map (never loses IDs)
      if (Object.keys(patch).length) {
        node.data.entity_map = node.data.entity_map || {};
        node.data.entity_map[platformKey] = {
          ...(node.data.entity_map[platformKey] || {}),
          ...patch,
        };
      }
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },


  /**
   * Phase 2.4 — Hydration helper
   * Adopt/Clone: inject an editor-ready google plan into node.data.google
   *
   * Safety rules:
   * - Only mutates Draft if editMode is true (imports happen in Draft)
   * - Keeps existing node.data.google.external (platform ids / source ids)
   * - Forces type="custom" so the node renders correctly
   */
  setNodeGooglePlan: (nodeId, googlePlan, importMeta = null) => {
    const useDraft = !!get().editMode;
    if (!useDraft) {
      // We intentionally do not hydrate Live nodes; hydration is an edit action.
      return;
    }

    const nodes = safeArray(get().draftTouchpoints);
    const edges = safeArray(get().draftConnections);

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      // Phase 0: Prevent editing attached nodes.
      // Exception: allow view-only hydration for attached nodes IF importMeta explicitly says attach.
      const mode = importMeta?.mode || importMeta?.import_mode || null;
      if (isReadOnlyNode(node) && String(mode) !== "attach") return;
      node.type = "custom";

      // Ensure stable platform identity
      const platformKey = normalizePlatformKey(
        node?.data?.platform_key || node?.data?.platform || node?.platform || node?.data?.provider || node?.data?.channel
      );
      if (platformKey === "google") {
        node.data.platform = "google";
        node.data.platform_key = "google";
        node.data.platform_label = node.data.platform_label || "Google";
      }

      // ---- Segment 2C metadata contract (central enforcement) ----
      // platform_entity_id should always be the campaign id if we can infer it
      const inferredCampaignId =
        (googlePlan && googlePlan.campaign && (googlePlan.campaign.id || googlePlan.campaign.campaign_id)) ||
        (importMeta && (importMeta.platform_entity_id || importMeta.campaign_id || importMeta.campaignId)) ||
        node.data.platform_entity_id ||
        null;

      if (inferredCampaignId) node.data.platform_entity_id = String(inferredCampaignId);

      if (importMeta && typeof importMeta === "object") {
        const mode = importMeta.mode || importMeta.import_mode || null;
        const imported_entity_id = importMeta.imported_entity_id || importMeta.entity_id || inferredCampaignId || null;
        node.data.import = { mode, imported_entity_id };
      }

      // Hydration must not imply launch intent
      node.data.dirty = false;

      // Preserve imported external mapping if present
      const prevGoogle = node.data.google || {};
      const preservedExternal = prevGoogle?.external ? deepClone(prevGoogle.external) : null;

      // Replace plan
      node.data.google = deepClone(googlePlan || {});

      // Restore external mapping
      if (preservedExternal) {
        node.data.google.external = preservedExternal;
      }
      // ✅ NEW: also store a legacy adapter for the current editor UI
      // Canonical remains source of truth for launch; legacy is for UI only.
      try {
        node.data.google_legacy = canonicalGooglePlanToLegacyCfg(node.data.google);
      } catch (e) {
        // Never fail hydration if adapter has an edge-case; UI just won't be hydrated
        console.warn("canonicalGooglePlanToLegacyCfg failed", e);
        node.data.google_legacy = node.data.google_legacy || null;
      }


      // Segment 2C: editor readiness markers
      node.data.google_normalized = true;
      node.data.google.__hydrated = true;
      node.data.google.__hydrated_at = Date.now();

      // Segment 2C: hydration should NOT imply intent to launch
      // Dirty is only set when user edits.
      node.data.dirty = false;
    });

    set({ draftTouchpoints: nextNodes, isDirty: true });
    saveLocalDraft(nextNodes, edges);
 },

  /**
   * Phase 3 — Frontend Injection & Display
   * hydrateImportedGoogleNode({ nodeId, googlePlan, importMeta })
   *
   * Contract:
   * - Writes node.data.google (canonical hydrated plan)
   * - Preserves ownership (never overwrites node.data.ownership)
   * - Forces dirty=false (hydration must not imply launch intent)
   * - Locks if attached (explicit flags + existing read-only enforcement)
   *
   * Notes:
   * - Draft-only: imports/hydration occur in Draft; Live nodes are never mutated here
   * - Uses existing setNodeGooglePlan() for the canonical injection logic
   */
  hydrateImportedGoogleNode: ({ nodeId, googlePlan, importMeta } = {}) => {
    if (!nodeId) return;
    if (!googlePlan || typeof googlePlan !== "object") return;

    const useDraft = !!get().editMode;
    if (!useDraft) return;

    const nodes = safeArray(get().draftTouchpoints);
    const target = nodes.find((n) => String(n?.id) === String(nodeId));
    if (!target) return;

    // Ensure we always have a mode for ownership enforcement inside setNodeGooglePlan()
    const ownership = String(target?.data?.ownership || "").trim();
    const inferredMode =
      ownership === NODE_OWNERSHIP.EXTERNAL_ATTACHED ? "attach" :
      (importMeta?.mode || importMeta?.import_mode || null);

    const effectiveImportMeta = {
      ...(importMeta && typeof importMeta === "object" ? importMeta : {}),
      mode: inferredMode,
    };

    // Canonical injection (already:
    // - preserves external mapping
    // - sets platform/platform_entity_id/import
    // - sets dirty=false
    // - blocks edits for attached unless mode === "attach")
    get().setNodeGooglePlan(nodeId, googlePlan, effectiveImportMeta);

    // Post-assert: hydration never implies launch intent.
    // Also mark attached nodes explicitly as locked/read-only for UI convenience.
    const edges = safeArray(get().draftConnections);
    const nextNodes = mutateNodesById(safeArray(get().draftTouchpoints), nodeId, (node) => {
      ensureNodeDataShell(node);
      node.data.dirty = false;

      if (isReadOnlyNode(node)) {
        node.data.locked = true;
        node.data.read_only = true;
      } else {
        // Don't force unlock if caller manages locks elsewhere; just keep clean defaults
        if (typeof node.data.locked !== "boolean") node.data.locked = false;
        if (typeof node.data.read_only !== "boolean") node.data.read_only = false;
      }
    });

    set({ draftTouchpoints: nextNodes, isDirty: true });
    saveLocalDraft(nextNodes, edges);
  },


  /**
   * Segment 2C/2D: per-node dirty flag setter
   * - dirty=true => node must be validated/launched (context aware)
   * - dirty=false => node is informational / already matches external state
   */
  setNodeDirty: (nodeId, dirty) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];
    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      // Phase 0: Read-only nodes must never become dirty (no edits allowed)
      if (isReadOnlyNode(node)) return;
      node.data.dirty = !!dirty;
    });
    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },

  /**
   * Mark a node as clone pending launch and store source_campaign_id mapping.
   * This does NOT create platform entities — it only annotates planner state.
   */
  markNodeClonePending: (nodeId, sourceCampaignId) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      // Ownership → clone pending launch
      node.data.ownership = NODE_OWNERSHIP.CLONE_PENDING_LAUNCH || "clone_pending_launch";

      // Infer platform key from node
      const platformKey = normalizePlatformKey(
        node?.data?.platform || node?.platform || node?.data?.provider || node?.data?.channel
      );
      if (platformKey && platformKey !== "unknown") {
        node.data[platformKey] = node.data[platformKey] || {};
        node.data[platformKey].external = node.data[platformKey].external || {};
        node.data[platformKey].external.source_campaign_id = String(sourceCampaignId || "");

        // Segment 3 canonical map (clone lineage)
        const s = String(sourceCampaignId || "").trim();
        if (s) {
          node.data.entity_map = node.data.entity_map || {};
          node.data.entity_map[platformKey] = {
            ...(node.data.entity_map[platformKey] || {}),
            source_campaign_id: s,
          };
        }
      }
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },

  /* ===========================================================
     Phase 2.4 — Selectors
     =========================================================== */

  /** Returns validator issues array for current graph (draft if editMode) */
  getInvalidNodes: () => {
    const nodes = get().editMode ? get().draftTouchpoints : get().touchpoints;
    return validateNodes(nodes).issues || [];
  },

  /** Returns nodes that have node.data.import present (draft if editMode) */
  getImportedNodes: () => {
    const nodes = get().editMode ? get().draftTouchpoints : get().touchpoints;
    return safeArray(nodes).filter((n) => !!n?.data?.import);
  },

  /** Returns nodes by ownership value */
  getNodesByOwnership: (ownership) => {
    const nodes = get().editMode ? get().draftTouchpoints : get().touchpoints;
    return safeArray(nodes).filter((n) => String(n?.data?.ownership || "") === String(ownership || ""));
  },
  /**
   * Apply a list of React Flow "changes" to the active node list.
   * We support: type: 'position' (snap to grid) and 'remove'.
   * Other types are ignored, which is fine for our Planner needs.
   */
  updateTouchpointsWithChanges: (changes) => {
    const cur = safeArray(get().draftTouchpoints);
    // Phase 0: Prevent moving/resizing/selection changes from mutating read-only nodes.
    const roIds = buildReadOnlyIdSet(cur);
    const filtered = safeArray(changes).filter((c) => {
      const id = String(c?.id ?? "");
      if (!id) return false;
      if (!roIds.has(id)) return true;
      // Read-only nodes: allow ONLY position updates and remove events.
      return c.type === "position" || c.type === "remove";
    });
    const next = applyNodeChangesLocal(filtered, cur);
    const edges = safeArray(get().draftConnections);
    set({ draftTouchpoints: next, isDirty: true });
    saveLocalDraft(next, edges);
  },

  /* ---------- Convenience helpers ---------- */
  removeTouchpoint: (id) => {
    const targetId = String(id ?? "");
    if (!targetId) return;

    const inEdit = !!get().editMode;
    const nodesKey = inEdit ? "draftTouchpoints" : "touchpoints";
    const edgesKey = inEdit ? "draftConnections" : "connections";

    const prevNodes = safeArray(get()[nodesKey]);
    const prevEdges = safeArray(get()[edgesKey]);

    // Phase 0: prevent deleting read-only nodes (attached)
    const targetNode = prevNodes.find((n) => String(n?.id) === targetId);
    if (targetNode && isReadOnlyNode(targetNode)) return;

    // If node doesn't exist, no-op safely
    const exists = prevNodes.some((n) => String(n?.id) === targetId);
    if (!exists) return;

    const nextNodes = prevNodes.filter((n) => String(n?.id) !== targetId);
    const nextEdges = prevEdges.filter(
      (e) => String(e?.source) !== targetId && String(e?.target) !== targetId
    );

    if (inEdit) {
      set({
        draftTouchpoints: nextNodes,
        draftConnections: nextEdges,
        isDirty: true,
      });
      saveLocalDraft(nextNodes, nextEdges);
    } else {
      // Live removal (rare): update live list and bump graphVersion
      set({
        touchpoints: nextNodes,
        connections: nextEdges,
        graphVersion: (get().graphVersion || 0) + 1,
      });
    }
  },

  /**
   * Detach a node from the planner graph (UI-only).
   * - Allowed for EXTERNAL_ATTACHED nodes (and any node) because it does NOT mutate external campaigns.
   * - Removes the node + connected edges from the current graph (draft if editMode, else live).
   * - Does NOT touch backend import records; it only removes from canvas.
   */
  detachTouchpoint: (id) => {
    const targetId = String(id ?? "");
    if (!targetId) return;

    const inEdit = !!get().editMode;
    const nodesKey = inEdit ? "draftTouchpoints" : "touchpoints";
    const edgesKey = inEdit ? "draftConnections" : "connections";

    const prevNodes = safeArray(get()[nodesKey]);
    const prevEdges = safeArray(get()[edgesKey]);

    // If node doesn't exist, no-op safely
    const exists = prevNodes.some((n) => String(n?.id) === targetId);
    if (!exists) return;

    const nextNodes = prevNodes.filter((n) => String(n?.id) !== targetId);
    const nextEdges = prevEdges.filter(
      (e) => String(e?.source) !== targetId && String(e?.target) !== targetId
    );

    if (inEdit) {
      set({
        draftTouchpoints: nextNodes,
        draftConnections: nextEdges,
        isDirty: true,
      });
      saveLocalDraft(nextNodes, nextEdges);
    } else {
      set({
        touchpoints: nextNodes,
        connections: nextEdges,
        graphVersion: (get().graphVersion || 0) + 1,
      });
    }
  },

  /* ---------- Persistence ---------- */
  saveFunnel: async (graphOverride) => {
    const clientId = getUserUUID();
    let nodes, edges;
    if (graphOverride?.nodes) {
      nodes = graphOverride.nodes;
      edges = graphOverride.edges || [];
    } else if (get().editMode) {
      nodes = safeArray(get().draftTouchpoints);
      edges = safeArray(get().draftConnections);
    } else {
      nodes = safeArray(get().touchpoints);
      edges = safeArray(get().connections);
    }
    const payload = { nodes, edges };
    const res = await apiSave(clientId, payload);
    const ok = !!(res && (res.status === "success" || res.ok === true));
    if (ok) {
      if (get().editMode) {
        set({
          draftSnapshotHash: hash(payload),
          isDirty: false,
          lastSavedAt: Date.now(),
        });
        saveLocalDraft(nodes, edges);
      } else {
        set({ lastSavedAt: Date.now() });
      }
      return { ok: true, ts: Date.now(), res };
    }
    return { ok: false, error: (res && (res.error || res.message)) || "Save failed" };
  },

  /* ---------- Dirty checks ---------- */
  isDraftDirty: () => {
    const { draftTouchpoints, draftConnections, draftSnapshotHash } = get();
    const curHash = hash({ nodes: safeArray(draftTouchpoints), edges: safeArray(draftConnections) });
    return curHash !== (draftSnapshotHash || "");
  },

  /* ---------- Review validator (info only) ---------- */
  validateForLaunch: () => {
    const nodes = get().editMode ? get().draftTouchpoints : get().touchpoints;
    return validateNodes(nodes);
  },

  /* ===========================================================
     PHASE-2: Google AdGroups & Ads helpers (additive, non-breaking)
     =========================================================== */


  /* ===========================================================
     PHASE-5: Google Location Helpers (Campaign Level)
     =========================================================== */

  setGoogleLocationMode: (nodeId, mode) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      if (isReadOnlyNode(node)) return;

      const loc = ensureGoogleCampaignLocation(node);
      loc.mode = mode === "specific" ? "specific" : "all";

      if (loc.mode === "all") {
        // Non-destructive: do NOT wipe arrays
        loc.selection = "all";
      } else {
        // Ensure selection is logically valid
        if (!loc.selection || loc.selection === "all") {
          loc.selection = "enter_location";
        }
      }
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },


  setGoogleLocationSelection: (nodeId, selection) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      if (isReadOnlyNode(node)) return;

      const loc = ensureGoogleCampaignLocation(node);

      loc.selection = selection || "all";

      if (selection === "all") {
        loc.mode = "all";
      } else {
        loc.mode = "specific";
      }
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({
        touchpoints: nextNodes,
        graphVersion: (get().graphVersion || 0) + 1,
      });
    }
  },

  addGoogleAdminLocation: (nodeId, adminObj, exclude = false) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      if (isReadOnlyNode(node)) return;

      const loc = ensureGoogleCampaignLocation(node);
      loc.mode = "specific";
      // Adding admin implies "enter location" UX in your current UI model
      if (!loc.selection || loc.selection === "all") loc.selection = "enter_location";

      const listKey = exclude ? "exclude_admin" : "include_admin";
      loc[listKey] = Array.isArray(loc[listKey]) ? loc[listKey] : [];

      // ✅ Dedupe by stable identifier if present
      const keyOf = (x) => {
        if (!x || typeof x !== "object") return String(x ?? "");
        return (
         x.resource_name ||
          x.resourceName ||
          x.geo_target_constant ||
          x.geoTargetConstant ||
        x.id ||
          x.criterion_id ||
        x.criterionId ||
          x.location_id ||
          x.locationId ||
          x.name ||
          ""
        );
      };
      const incomingKey = keyOf(adminObj);
      const exists =
        incomingKey &&
        loc[listKey].some((a) => String(keyOf(a)) === String(incomingKey));

      if (!exists) {
        loc[listKey].push(adminObj);
      }
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },


  removeGoogleAdminLocation: (nodeId, index, type = "include") => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      const loc = ensureGoogleCampaignLocation(node);
      const listKey = type === "exclude" ? "exclude_admin" : "include_admin";
      if (loc[listKey][index]) {
        loc[listKey].splice(index, 1);
      }
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },

  addGoogleRadiusLocation: (nodeId, entry) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      ensureNodeDataShell(node);
      if (isReadOnlyNode(node)) return;

      const loc = ensureGoogleCampaignLocation(node);

      const exists = loc.include_radius.some(
        (r) =>
          r.lat === entry.lat &&
          r.lng === entry.lng &&
          r.radius === entry.radius
      );

      if (!exists) {
        loc.include_radius.push({
          lat: entry.lat,
          lng: entry.lng,
          radius: entry.radius,
          radius_unit: entry.radius_unit || "KILOMETERS",
          display_name: entry.display_name || "",
        });

        console.log("RADIUS_ADDED_TO_NODE", nodeId, loc.include_radius);
      }

      loc.mode = "specific";
      loc.selection = "enter_location";
    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },

  removeGoogleRadiusLocation: (nodeId, index) => {
    const useDraft = !!get().editMode;
    const key = useDraft ? "draftTouchpoints" : "touchpoints";
    const nodes = get()[key];

    const nextNodes = mutateNodesById(nodes, nodeId, (node) => {
      const loc = ensureGoogleCampaignLocation(node);

      if (loc?.include_radius?.[index]) {
        loc.include_radius.splice(index, 1);
      }

      // Do NOT auto-switch mode; let user control radio state

    });

    if (useDraft) {
      set({ draftTouchpoints: nextNodes, isDirty: true });
      saveLocalDraft(nextNodes, get().draftConnections);
    } else {
      set({ touchpoints: nextNodes, graphVersion: (get().graphVersion || 0) + 1 });
    }
  },

  /** Add a Google Ad Group into node.data.google.adgroups[] */
  addGoogleAdGroup: (nodeId, partial = {}) => {
    const prev = get().draftTouchpoints;
    const nodes = mutateDraftNode(prev, nodeId, (node) => {
      const g = ensureNodeGoogle(node);
      const ag = {
        name: partial.name || `Ad Group ${g.adgroups.length + 1}`,
        status: partial.status || "ENABLED",
        cpc_bid_micros: partial.cpc_bid_micros ?? null,

        keywords: Array.isArray(partial.keywords) ? partial.keywords : [],
        negatives: Array.isArray(partial.negatives) ? partial.negatives : [],
        ads: Array.isArray(partial.ads) ? partial.ads : [],

        // 🔹 Demography (optional at creation; editors will update this)
        // Shape is { include?: string[], exclude?: string[] }
        demographics: partial.demographics ? deepClone(partial.demographics) : undefined,

        // 🔹 AI Max defaults per Ad Group (matches defaultGoogleConfig)
        aiMax: {
          searchTermMatching:
            typeof partial?.aiMax?.searchTermMatching === "boolean"
              ? partial.aiMax.searchTermMatching
              : true,
          brandInclusions: Array.isArray(partial?.aiMax?.brandInclusions)
            ? partial.aiMax.brandInclusions
            : [],
          urlInclusions: Array.isArray(partial?.aiMax?.urlInclusions)
            ? partial.aiMax.urlInclusions
            : [],
          locationsOfInterest: Array.isArray(partial?.aiMax?.locationsOfInterest)
            ? partial.aiMax.locationsOfInterest
            : [],
        },

        // 🔹 Keyword Suggestions helper
        keywordSuggest: {
          enabled:
            typeof partial?.keywordSuggest?.enabled === "boolean"
              ? partial.keywordSuggest.enabled
              : false,
          sourceUrl: partial?.keywordSuggest?.sourceUrl || "",
          productsServices: Array.isArray(partial?.keywordSuggest?.productsServices)
            ? partial.keywordSuggest.productsServices
            : [],
        },

        // 🔹 Plain list of suggested tokens we used
        keywordSuggestions: Array.isArray(partial.keywordSuggestions)
          ? partial.keywordSuggestions
          : [],
      };
      g.adgroups.push(ag);
    });
    // No-op guard (covers: missing nodeId, attached node, etc.)
    if (nodes === prev) return;
    set({ draftTouchpoints: nodes, isDirty: true });
    saveLocalDraft(nodes, get().draftConnections);
  },

  /** Patch a Google Ad Group fields */
  updateGoogleAdGroup: (nodeId, index, partial = {}) => {
    const prev = get().draftTouchpoints;
    const nodes = mutateDraftNode(prev, nodeId, (node) => {
      const g = ensureNodeGoogle(node);
      if (!g.adgroups[index]) return;
      g.adgroups[index] = { ...g.adgroups[index], ...deepClone(partial) };
    });
    if (nodes === prev) return;
    set({ draftTouchpoints: nodes, isDirty: true });
    saveLocalDraft(nodes, get().draftConnections);
  },

  /** Remove a Google Ad Group by index */
  removeGoogleAdGroup: (nodeId, index) => {
    const prev = get().draftTouchpoints;
    const nodes = mutateDraftNode(prev, nodeId, (node) => {
      const g = ensureNodeGoogle(node);
      if (!g.adgroups[index]) return;
      g.adgroups.splice(index, 1);
    });
    if (nodes === prev) return;
    set({ draftTouchpoints: nodes, isDirty: true });
    saveLocalDraft(nodes, get().draftConnections);
  },

  /** Add an Ad (RSA by default) into a specific Ad Group */
  addGoogleAd: (nodeId, agIndex, partial = {}) => {
    const prev = get().draftTouchpoints;
    const nodes = mutateDraftNode(prev, nodeId, (node) => {
      const g = ensureNodeGoogle(node);

      // Ensure target Ad Group exists with sane defaults
      g.adgroups[agIndex] = g.adgroups[agIndex] || {
        name: `Ad Group ${agIndex + 1}`,
        status: "ENABLED",
        cpc_bid_micros: null,

        keywords: [],
        negatives: [],
        ads: [],

        aiMax: {
          searchTermMatching: true,
          brandInclusions: [],
          urlInclusions: [],
          locationsOfInterest: [],
        },

        keywordSuggest: {
          enabled: false,
          sourceUrl: "",
          productsServices: [],
        },

        keywordSuggestions: [],
      };

      // Seed fields based on ad type; keep RSA as default
      const type = String(partial.type || "RSA").toUpperCase();
      let ad;

      if (type === "DEMAND_GEN_VIDEO") {
        // QoL seed: make the required DG-Video fields visible immediately
        ad = {
          type: "DEMAND_GEN_VIDEO",
          status: partial.status || "ENABLED",
          final_urls: Array.isArray(partial.final_urls) ? partial.final_urls : [""],
          // Users will paste a YouTube URL here in the editor
          video_url: partial.video_url || "",
          // Basic text seeds; user will replace them
          headlines: Array.isArray(partial.headlines) ? partial.headlines : [""],
          descriptions: Array.isArray(partial.descriptions) ? partial.descriptions : [""],
          call_to_action: partial.call_to_action || "",
          // NEW: seeds to satisfy validator + guide the user
          business_name:
            typeof partial.business_name === "string"
              ? partial.business_name
              : "Market Plug",
          assets: {
            // user will pick/upload the logo in the editor
            logo: partial?.assets?.logo ?? null,
          },
        };
      } else {
        // Existing behavior for other types (RSA default)
        ad = {
          type: partial.type || "RSA",
          status: partial.status || "ENABLED",
          final_urls: Array.isArray(partial.final_urls) ? partial.final_urls : [],
          headlines: Array.isArray(partial.headlines) ? partial.headlines : [],
          descriptions: Array.isArray(partial.descriptions) ? partial.descriptions : [],
          path1: partial.path1 || "",
          path2: partial.path2 || "",
        };
      }

      g.adgroups[agIndex].ads.push(ad);
    });
    if (nodes === prev) return;

    set({ draftTouchpoints: nodes, isDirty: true });
    saveLocalDraft(nodes, get().draftConnections);
  },


  /** Patch fields on an existing Ad */
  updateGoogleAd: (nodeId, agIndex, adIndex, partial = {}) => {
    const prev = get().draftTouchpoints;
    const nodes = mutateDraftNode(prev, nodeId, (node) => {
      const g = ensureNodeGoogle(node);
      const ag = g.adgroups[agIndex];
      if (!ag || !ag.ads[adIndex]) return;
      ag.ads[adIndex] = { ...ag.ads[adIndex], ...deepClone(partial) };
    });
    if (nodes === prev) return;
    set({ draftTouchpoints: nodes, isDirty: true });
    saveLocalDraft(nodes, get().draftConnections);
  },

  /** Remove an Ad from a specific Ad Group */
  removeGoogleAd: (nodeId, agIndex, adIndex) => {
    const prev = get().draftTouchpoints;
    const nodes = mutateDraftNode(prev, nodeId, (node) => {
      const g = ensureNodeGoogle(node);
      const ag = g.adgroups[agIndex];
      if (!ag || !ag.ads[adIndex]) return;
      ag.ads.splice(adIndex, 1);
    });
    if (nodes === prev) return;
    set({ draftTouchpoints: nodes, isDirty: true });
    saveLocalDraft(nodes, get().draftConnections);
  },

}));



// ---- Global event hook: cache launch receipt from anywhere ---------------
// Any caller can: window.dispatchEvent(new CustomEvent("mp:launch-receipt", { detail: receipt }))
if (typeof window !== "undefined") {
  window.addEventListener("mp:launch-receipt", (e) => {
    try {
      const detail = e?.detail ?? null;
      usePlannerStore.getState().setLastLaunchReceipt(detail || null);
    } catch (_e) {}
   });
}

