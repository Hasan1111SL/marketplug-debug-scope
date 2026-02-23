# google_ads/google_routes.py
# بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيم
from __future__ import annotations

from flask import Blueprint, request, jsonify, current_app
import logging
from .google_trace import start as trace_start, stage as trace_stage, done as trace_done
from typing import Any, Dict
"""
Segment 3: entity_map upserts live next to receipts today.
Keep import explicit and future-proof (we may move entity_map later).
"""
from core.receipts import upsert_entity_map as upsert_entity_map


# local
from .google_schema import preflight_validate_google_plan
from .hydrate_campaign import hydrate_google_campaign_plan
from .launch_sequence import launch_google_from_plan

# NOTE: This blueprint includes both production (hydrate) and debug utilities.
bp = Blueprint("google_routes", __name__)
logger = logging.getLogger(__name__)


@bp.post("/google/hydrate")
def google_hydrate_campaign():
    """
    Read-only hydration endpoint (canonical plan builder).

    Contract:
      Input:  { "customer_id": "...", "login_customer_id": "...", "campaign_id": "..." }
      Output: { "ok": true, "google_plan": {campaign,targeting,adgroups,...} }

    Notes:
      - Performs Google Ads API reads only (no mutations).
      - Safe for Attached lifecycle (view-only hydration).
    """
    body: Dict[str, Any] = request.get_json(silent=True, force=True) or {}
    client_id = body.get("client_id")
    customer_id = body.get("customer_id")

    if not client_id:
        return jsonify({"ok": False, "error": "client_id_required"}), 400

    if not customer_id:
        return jsonify({"ok": False, "error": "customer_id_required"}), 400

    login_customer_id = body.get("login_customer_id")
    campaign_id = body.get("campaign_id")

    trace = trace_start({
        "endpoint": "/google/hydrate",
        "client_id": client_id,
        "customer_id": customer_id,
        "campaign_id": campaign_id,
    })

    if not campaign_id or not customer_id:
        trace_done(logger, trace, ok=False, summary={"error": "missing_ids"})
        return jsonify({"ok": False, "error": "missing_customer_id_or_campaign_id"}), 400

    try:
        trace_stage(logger, trace, "hydrate.start", {})
        plan = hydrate_google_campaign_plan(
            customer_id=str(customer_id),
            campaign_id=str(campaign_id),
            login_customer_id=str(login_customer_id) if login_customer_id else None,
        )

        # SEGMENT 3 — ADOPT: persist discovered platform IDs into entity_map
        # This is SAFE and NON-MUTATING (we only record identity, not change Google).
        platform_ids = (
            (plan.get("options") or {}).get("platform_ids") or {}
        )

        mp_node_id = body.get("mp_node_id")
        import_mode = (body.get("import_mode") or "").strip().lower()

        # Segment 3 contract: attach/adopt => entity_map exists immediately
        if (
            import_mode in ("attach", "adopt")
            and client_id
            and mp_node_id
            and platform_ids
            and platform_ids.get("campaign_id")
        ):
            upsert_entity_map(
                client_id=client_id,
                platform="google",
                mp_node_id=mp_node_id,
                import_mode=import_mode,
                campaign_id=platform_ids.get("campaign_id"),
                adgroup_id=(platform_ids.get("adgroup_ids") or [None])[0],
                ad_id=(platform_ids.get("ad_ids") or [None])[0],
                commit=True,
            )

        trace_stage(logger, trace, "hydrate.done", {
            "adgroups": len(plan.get("adgroups", []))
        })
        trace_done(logger, trace, ok=True)

        return jsonify({
            "ok": True,
            "google_plan": plan,
        }), 200

    except Exception as e:
        trace_done(logger, trace, ok=False, summary={"error": str(e)})
        return jsonify({
            "ok": False,
            "error": "hydrate_failed",
            "message": str(e),
        }), 400


@bp.post("/debug/google/preflight")
def debug_preflight():
    plan = request.get_json(silent=True, force=True) or {}
    ok, payload = preflight_validate_google_plan(plan, mode="dry_run")
    return jsonify({"ok": ok, "payload": payload}), (200 if ok else 400)

@bp.post("/debug/google/launch-mock")
def debug_launch_mock():
    plan = request.get_json(silent=True, force=True) or {}
    options = {"mode": "mock", "use_mock": True, "dry_run": False}
    ok, receipt = launch_google_from_plan(plan, options)
    if receipt is None:
        return jsonify({"ok": False, "error": "no_receipt"}), 400
    return jsonify({"ok": ok, "receipt": receipt}), (200 if ok and not bool(receipt.get("error")) else 400)
