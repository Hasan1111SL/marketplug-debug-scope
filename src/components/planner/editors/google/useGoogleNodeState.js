// بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيم
// src/components/planner/editors/google/useGoogleNodeState.js
//
// Provides all state + writer logic for Google nodes.
// GoogleEditor becomes a pure UI shell that calls this hook.
// Safe, isolated, plannerStore-compatible.

import { useState, useMemo } from "react";
import { usePlannerStore } from "@/store/plannerStore";
import { normalizeGoogleForSchema, sanitizeNormalizedForSchema } from "@/lib/googleNormalize";
import { validateGoogleNode } from "@/utils/googleRules";
import { validateForGate } from "./googleValidation";
import { isReadOnlyNode } from "@/constants/ownership";

// 🔵 Phase 3: No guessing defaults.
// If a node has no hydrated/normalized plan yet, the editor should show "not hydrated"
// rather than inventing budgets/targeting/ads.
const emptyGoogleConfig = () => ({
  // keep minimal shape for UI stability only
  type: undefined,
  channel: undefined,
  adgroups: [],
  asset_groups: [],
});

// --- Clean asset refs (remove preview URLs, keep resource_name) ---
function stripPreviewFields(assets) {
  if (!assets || typeof assets !== "object") return assets;
  const out = { ...assets };
  for (const k of Object.keys(out)) {
    if (out[k] && typeof out[k] === "object") {
      out[k] = {
        resource_name: out[k]?.resource_name || null,
        preview_url: null,
      };
    }
  }
  return out;
}

export function useGoogleNodeState(touchpoint) {
  const updateNode = usePlannerStore((s) => s.updateNode);
  const setNodeDirty = usePlannerStore((s) => s.setNodeDirty);
  const nodeData = touchpoint?.data || {};

  // 🔵 Phase 3: Attached is always read-only at hook level.
  const readOnly = isReadOnlyNode({ data: nodeData });

  // Prefer normalized google (schema version) > legacy
  const existingNormalized =
    nodeData.google && nodeData.google.campaign ? nodeData.google : null;

  const isHydrated =
    !!nodeData?.google?.__hydrated ||
    !!nodeData?.google_normalized ||
    !!existingNormalized;

  const existingLegacy = nodeData.google_legacy || null;

  // 🔵 Phase 3: Hydrated/normalized plan is authoritative over legacy.
  // If neither exists, keep empty config.
  const initialCfg =
    isHydrated
      ? existingNormalized
      : existingLegacy ?? emptyGoogleConfig();

  const isNormalizedPlan = isHydrated;

  const [cfg, setCfg] = useState(() => {
    // If this is an imported normalized plan, keep it in its plan shape.
    // Do NOT default-merge legacy fields over it.
    if (isNormalizedPlan) {
      // 🔵 Phase 3: Hydrated plan is authoritative.
      // Do not infer/search-default channel/type. Preserve what hydrate returned.
      const inferredType = String(
        initialCfg?.type ||
          initialCfg?.channel ||
          initialCfg?.campaign?.channel ||
          initialCfg?.campaign?.advertising_channel_type ||
          ""
      )
        .toUpperCase()
        .trim();

      return {
        ...initialCfg,
        ...(inferredType ? { type: inferredType, channel: inferredType } : {}),
        // ensure arrays exist for editor components (shape only, not data invention)
        adgroups: Array.isArray(initialCfg?.adgroups) ? initialCfg.adgroups : [],
        asset_groups: Array.isArray(initialCfg?.asset_groups) ? initialCfg.asset_groups : [],
      };
    }

    // 🔵 Phase 3: Legacy cfg should NOT be merged with invented defaults.
    // Keep as-is; any missing required fields should surface as validation errors.
    return {
      ...initialCfg,
      ...(initialCfg?.type || initialCfg?.channel
        ? { type: String(initialCfg?.type || initialCfg?.channel).toUpperCase() }
        : {}),
    };
  });


  // Google IDs (CID / MCC)
  const initialCid = useMemo(() => {
    const opt = nodeData?.google?.options || {};
    return (opt.customer_id || opt.customerId || "").replace(/[^0-9]/g, "");
  }, [nodeData]);

  const initialLoginCid = useMemo(() => {
    const opt = nodeData?.google?.options || {};
    return (opt.login_customer_id || opt.loginCustomerId || "").replace(/[^0-9]/g, "");
  }, [nodeData]);

  const [customerId, setCustomerId] = useState(initialCid);
  const [loginCustomerId, setLoginCustomerId] = useState(initialLoginCid);

  // Writers -------------------------------------------------------------

  const setField = (path, val) => {
    if (!path) return;
    if (readOnly) return;
    setCfg((prev) => {
      const next = structuredClone(prev);
      const segs = path.split(".");
      let cur = next;
      for (let i = 0; i < segs.length - 1; i++) {
        if (!cur[segs[i]] || typeof cur[segs[i]] !== "object") cur[segs[i]] = {};
        cur = cur[segs[i]];
      }
      cur[segs[segs.length - 1]] = val;
      return next;
    });
  };

  const setNested = setField;

  function setAdGroup(i, path, val) {
    if (readOnly) return;
    setCfg((prev) => {
      const next = structuredClone(prev);
      if (!Array.isArray(next.adgroups)) next.adgroups = [];
      if (!next.adgroups[i]) {
        next.adgroups[i] = {
          name: `Ad Group ${i + 1}`,
          status: "ENABLED",
          cpc_bid_micros: 800000,
          keywords: [],
          negatives: [],
          ads: [],
          aiMax: {
            // true = let AI Max do Search Term Matching (Phase 2)
            searchTermMatching: true,
          },
        };
      }
      const segs = path.split(".");
      let cur = next.adgroups[i];
      for (let s = 0; s < segs.length - 1; s++) {
        if (!cur[segs[s]] || typeof cur[segs[s]] !== "object") cur[segs[s]] = {};
        cur = cur[segs[s]];
      }
      cur[segs[segs.length - 1]] = val;
      return next;
    });
  }

  function addAdGroup() {
    if (readOnly) return;
    setCfg((prev) => ({
      ...prev,
      adgroups: [
        ...(prev.adgroups || []),
        {
          name: `Ad Group ${((prev.adgroups || []).length || 0) + 1}`,
          status: "ENABLED",
          cpc_bid_micros: 800000,
          keywords: [],
          negatives: [],
          ads: [],
          aiMax: {
            searchTermMatching: true,
          },
        },
      ],
    }));
  }

  function removeAdGroup(i) {
    if (readOnly) return;
    setCfg((prev) => {
      const next = structuredClone(prev);
      next.adgroups.splice(i, 1);
      return next;
    });
  }

  function setAssetGroup(i, path, val) {
    if (readOnly) return;
    setCfg((prev) => {
      const next = structuredClone(prev);
      if (!next.asset_groups[i]) return next;
      const segs = path.split(".");
      let cur = next.asset_groups[i];
      for (let s = 0; s < segs.length - 1; s++) cur = cur[segs[s]];
      cur[segs[segs.length - 1]] = val;
      return next;
    });
  }

  function addAssetGroup() {
    if (readOnly) return;
    setCfg((prev) => ({
      ...prev,
      asset_groups: [
        ...(prev.asset_groups || []),
        {
          name: `PMax Group ${((prev.asset_groups || []).length || 0) + 1}`,
          status: "ENABLED",
          final_url: "",
          headlines: ["", "", ""],
          long_headline: "",
          descriptions: ["", ""],
          business_name: "Market Plug",
          images: [],
          videos: [],
          call_to_actions: [],
          ad_schedules: [],
        },
      ],
    }));
  }

  function removeAssetGroup(i) {
    if (readOnly) return;
    setCfg((prev) => {
      const next = structuredClone(prev);
      next.asset_groups.splice(i, 1);
      return next;
    });
  }

  // Validation + Normalization ------------------------------------------------

  function evaluate(assetDims = {}) {
    const normalized = normalizeGoogleForSchema(cfg);
    const ui = validateForGate(normalized, assetDims, cfg);

    let mergedErrors = { ...(ui.errorsByField || {}) };
    let blocking = !ui.valid;

    try {
      const nodeLike = { data: { google: cfg } };
      const rules = validateGoogleNode(nodeLike);
      if (rules?.errorsByField) mergedErrors = { ...mergedErrors, ...rules.errorsByField };
      if (rules?.valid === false) blocking = true;
    } catch (e) {
      console.warn("validateGoogleNode failed", e);
    }

    return {
      blocking,
      errors: mergedErrors,
      normalized,
    };
  }

  // Save ----------------------------------------------------------------------

  function save(assetDims = {}) {
    if (readOnly) {
      return {
        blocking: true,
        errors: { ownership: "Attached — View Only" },
        finalNode: touchpoint,
      };
    }
    const { blocking, errors, normalized } = evaluate(assetDims);
    const sanitized = sanitizeNormalizedForSchema(normalized);

    // Strip preview URLs from ads
    if (Array.isArray(sanitized.adgroups)) {
      for (const ag of sanitized.adgroups) {
        for (const ad of ag.ads || []) {
          if (ad.assets) ad.assets = stripPreviewFields(ad.assets);
        }
      }
    }

    const validationMeta = {
      updatedAt: Date.now(),
      status: blocking ? "incomplete" : "valid",
      issues: Object.entries(errors).map(([field, msg]) => ({
        field,
        message: Array.isArray(msg) ? msg.join("; ") : String(msg),
        severity: "block",
      })),
    };

    const googlePayload = {
      ...sanitized,
      options: {
        ...(touchpoint?.data?.google?.options || {}),
        customer_id: (customerId || "").replace(/[^0-9]/g, ""),
        ...(loginCustomerId
          ? { login_customer_id: (loginCustomerId || "").replace(/[^0-9]/g, "") }
          : {}),
      },
    };

    const finalNode = {
      ...touchpoint,
      data: {
        ...(touchpoint.data || {}),
        platform: "google",
        platform_key: "google",
        platform_label: touchpoint?.data?.platform_label || "Google",
        // Segment 3: preserve immutable entity identifiers & import metadata
        platform_entity_id: (touchpoint?.data || {}).platform_entity_id || null,
        entity_map: (touchpoint?.data || {}).entity_map || null,
        import: (touchpoint?.data || {}).import || null,
        google: googlePayload,
        // Store legacy only when cfg is legacy-shaped; imported normalized plans don't need duplication.
        google_legacy: existingLegacy ? cfg : touchpoint?.data?.google_legacy || null,
        _validation: validationMeta,
      },
    };

    updateNode(finalNode.id, finalNode);
    // Segment 2D intent model:
    // Saving changes to an adopted/clone/mp_created node means "intent to launch".
    // NOTE: imported nodes start dirty=false after hydration; only user edits set dirty=true.
    const ownership = String(touchpoint?.data?.ownership || "mp_created");
    const canBeDirty = ownership !== "external_attached";

    if (canBeDirty && typeof setNodeDirty === "function") {
      setNodeDirty(finalNode.id, true);
    } else if (canBeDirty) {
      // Safe fallback if store hasn't been patched yet:
      // preserve any existing dirty flag behavior without crashing.
      try {
        finalNode.data.dirty = true;
        updateNode(finalNode.id, finalNode);
      } catch (_) {}
    }

    return { blocking, errors, finalNode };
  }

  // Returned API --------------------------------------------------------------

  return {
    cfg,
    setCfg,
    setField,
    setNested,

    addAdGroup,
    removeAdGroup,
    setAdGroup,

    addAssetGroup,
    removeAssetGroup,
    setAssetGroup,

    customerId,
    setCustomerId,
    loginCustomerId,
    setLoginCustomerId,

    evaluate,
    save,
    readOnly,
  };
}

export default useGoogleNodeState;
