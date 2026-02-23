# routes/google_oauth.py
# بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيم

import os

# 🔒 Allow HTTP OAuth in development ONLY
if os.getenv("FLASK_ENV") != "production":
    os.environ["OAUTHLIB_INSECURE_TRANSPORT"] = "1"


from flask import Blueprint, redirect, request, jsonify, g
from google_auth_oauthlib.flow import Flow

from core.db import db
from core.models import AdPlatformCredential
from cryptography.fernet import Fernet

bp_google_oauth = Blueprint("google_oauth", __name__)

GOOGLE_SCOPES = [
    "https://www.googleapis.com/auth/adwords"
]

def _get_master_key():
    key = os.getenv("MP_CREDENTIAL_MASTER_KEY")
    if not key:
        raise RuntimeError("Missing MP_CREDENTIAL_MASTER_KEY")
    return key.encode()

def _encrypt(value: str) -> str:
    f = Fernet(_get_master_key())
    return f.encrypt(value.encode()).decode()


# ============================================================
# 1️⃣ START OAUTH
# ============================================================

@bp_google_oauth.get("/google/oauth/start")
def google_oauth_start():
    flow = Flow.from_client_config(
        {
            "web": {
                "client_id": os.getenv("GOOGLE_ADS_CLIENT_ID"),
                "client_secret": os.getenv("GOOGLE_ADS_CLIENT_SECRET"),
                "auth_uri": "https://accounts.google.com/o/oauth2/auth",
                "token_uri": "https://oauth2.googleapis.com/token",
            }
        },
        scopes=GOOGLE_SCOPES,
    )

    flow.redirect_uri = os.getenv("GOOGLE_OAUTH_REDIRECT_URI")

    auth_url, _ = flow.authorization_url(
        access_type="offline",
        prompt="consent",
    )

    return redirect(auth_url)


# ============================================================
# 2️⃣ OAUTH CALLBACK
# ============================================================

@bp_google_oauth.get("/google/oauth/callback")
def google_oauth_callback():
    client_id = getattr(g, "client_id", None)
    if not client_id:
        return jsonify({"error": "unauthorized"}), 401

    flow = Flow.from_client_config(
        {
            "web": {
                "client_id": os.getenv("GOOGLE_ADS_CLIENT_ID"),
                "client_secret": os.getenv("GOOGLE_ADS_CLIENT_SECRET"),
                "auth_uri": "https://accounts.google.com/o/oauth2/auth",
                "token_uri": "https://oauth2.googleapis.com/token",
            }
        },
        scopes=GOOGLE_SCOPES,
    )

    flow.redirect_uri = os.getenv("GOOGLE_OAUTH_REDIRECT_URI")

    flow.fetch_token(authorization_response=request.url)

    credentials = flow.credentials

    refresh_token = credentials.refresh_token

    if not refresh_token:
        return jsonify({"error": "no_refresh_token"}), 400

    encrypted = _encrypt(refresh_token)

    # Upsert credential
    existing = (
        db.session.query(AdPlatformCredential)
        .filter_by(client_id=client_id, platform="google")
        .one_or_none()
    )

    if existing:
        existing.encrypted_refresh_tok = encrypted
        existing.revoked_at = None
    else:
        new_cred = AdPlatformCredential(
            client_id=client_id,
            platform="google",
            encrypted_refresh_tok=encrypted,
        )
        db.session.add(new_cred)

    db.session.commit()

    print(f"✅ Google credential saved for client {client_id}", flush=True)

    frontend = os.getenv("FRONTEND_URL", "http://localhost:5173")
    return redirect(f"{frontend}/dashboard")
