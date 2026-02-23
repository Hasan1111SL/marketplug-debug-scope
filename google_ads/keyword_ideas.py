# marketplug-api/google_ads/keyword_ideas.py
# بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيم
from __future__ import annotations

from typing import Any, Dict, List, Optional

from google.ads.googleads.client import GoogleAdsClient
from google.ads.googleads.errors import GoogleAdsException


def _make_client(login_customer_id: Optional[str] = None) -> GoogleAdsClient:
    """
    Create a GoogleAdsClient using google-ads.yaml and optional login CID.
    """
    client = GoogleAdsClient.load_from_storage("google-ads.yaml")
    if login_customer_id:
        client.login_customer_id = str(login_customer_id).replace("-", "")
    return client


def fetch_keyword_ideas(
    customer_id: str,
    login_customer_id: Optional[str] = None,
    url: Optional[str] = None,
    products_services: Optional[List[str]] = None,
    geo_ids: Optional[List[int]] = None,
    language_ids: Optional[List[int]] = None,
    page_size: int = 50,
) -> List[Dict[str, Any]]:
    """
    Call Google KeywordPlanIdeaService and return normalized keyword ideas.

    Args:
        customer_id: Google Ads customer ID (required).
        login_customer_id: Optional MCC login customer ID.
        url: Optional landing-page URL seed.
        products_services: Optional list of keyword seed strings.
        geo_ids: Optional list of geoTargetConstants numeric IDs.
        language_ids: Optional list of languageConstants numeric IDs.
        page_size: Max number of ideas to return.

    Returns:
        List of dicts:
        {
          "text": "...",
          "avg_monthly_searches": int,
          "competition": int | None,
          "competition_index": int,
          "low_top_of_page_bid_micros": int,
          "high_top_of_page_bid_micros": int,
        }
    """
    cid = str(customer_id).replace("-", "")
    client = _make_client(login_customer_id)

    service = client.get_service("KeywordPlanIdeaService")

    # Use the same enum style as the rest of your codebase:
    # e.g. client.enums.KeywordMatchTypeEnum.EXACT
    network_enum = client.enums.KeywordPlanNetworkEnum
    # GOOGLE_SEARCH is safe + supported across versions
    network_value = network_enum.GOOGLE_SEARCH

    request = client.get_type("GenerateKeywordIdeasRequest")
    request.customer_id = cid
    request.keyword_plan_network = network_value

    # Language (single)
    if language_ids:
        lang_id = str(language_ids[0])
        request.language = f"languageConstants/{lang_id}"

    # Geo targets
    if geo_ids:
        for gid in geo_ids:
            request.geo_target_constants.append(f"geoTargetConstants/{int(gid)}")

    # Seeds
    url = (url or "").strip()
    products_services = [
        str(s).strip() for s in (products_services or []) if str(s).strip()
    ]

    if url and products_services:
        request.keyword_and_url_seed.url = url
        request.keyword_and_url_seed.keywords.extend(products_services)
    elif url:
        request.url_seed.url = url
    elif products_services:
        request.keyword_seed.keywords.extend(products_services)
    else:
        raise ValueError("At least one of url or products_services is required")

    ideas_out: List[Dict[str, Any]] = []

    try:
        response = service.generate_keyword_ideas(request=request)
        for idea in response:
            text = getattr(idea, "text", "") or ""
            metrics = getattr(idea, "keyword_idea_metrics", None)

            avg = (
                int(getattr(metrics, "avg_monthly_searches", 0) or 0)
                if metrics
                else 0
            )
            comp = getattr(metrics, "competition", None) if metrics else None
            comp_index = (
                int(getattr(metrics, "competition_index", 0) or 0)
                if metrics
                else 0
            )
            low = (
                int(getattr(metrics, "low_top_of_page_bid_micros", 0) or 0)
                if metrics
                else 0
            )
            high = (
                int(getattr(metrics, "high_top_of_page_bid_micros", 0) or 0)
                if metrics
                else 0
            )

            ideas_out.append(
                {
                    "text": text,
                    "avg_monthly_searches": avg,
                    "competition": int(comp) if comp is not None else None,
                    "competition_index": comp_index,
                    "low_top_of_page_bid_micros": low,
                    "high_top_of_page_bid_micros": high,
                }
            )

            if len(ideas_out) >= page_size:
                break

    except GoogleAdsException as ex:
        # Let the route handle how to surface this to the client
        raise ex
    except Exception as ex:
        raise ex

    return ideas_out
