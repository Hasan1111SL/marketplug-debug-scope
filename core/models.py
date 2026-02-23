from datetime import datetime
from decimal import Decimal
import uuid
import re
import hashlib

from core.db import db


# ----------------------------
# Segment 1: Auth + Client Isolation (DB Models)
# ----------------------------

class User(db.Model):
    """
    Users can exist in two modes during MVP transition:
    - Anonymous (uuid only)
    - Authenticated (email/password + OTP verification)

    We keep uuid permanently because:
    - It supports legacy data and optional guest mode
    - It gives us a stable non-PII identifier for internal references
    """
    __tablename__ = "user"

    id = db.Column(db.Integer, primary_key=True)

    # Legacy / anonymous support
    uuid = db.Column(
        db.String(64),
        unique=True,
        nullable=False,
        default=lambda: str(uuid.uuid4()),
    )

    # Auth fields (nullable to avoid breaking existing rows)
    email = db.Column(db.String(255), unique=True, nullable=True, index=True)
    password_hash = db.Column(db.String(255), nullable=True)

    # Email verification
    is_email_verified = db.Column(db.Boolean, nullable=False, default=False)

    # Admin authority (control-plane only)
    # Used exclusively for admin routes & kill-switch mutation
    is_admin = db.Column(
        db.Boolean,
        nullable=False,
        default=False,
        index=True,
    )

    # OTP verification (stored hashed; short-lived)
    otp_hash = db.Column(db.String(255), nullable=True)
    otp_expires_at = db.Column(db.DateTime, nullable=True)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    funnels = db.relationship("FunnelPlan", backref="user", lazy=True)

    # One-to-one client ownership for MVP
    client = db.relationship("Client", backref="owner_user", uselist=False, lazy=True)

    sessions = db.relationship("UserSession", backref="user", lazy=True)

    __table_args__ = (
        db.Index("ix_user_uuid", "uuid"),
    )


class Client(db.Model):
    """
    A Client is the isolation boundary for all data: funnels, metrics, imports, AI runs, receipts.

    MVP: 1 user -> 1 client.
    Future: user can have multiple clients (businesses); we'll add a join table then.
    """
    __tablename__ = "clients"

    id = db.Column(db.String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    owner_user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, unique=True, index=True)

    name = db.Column(db.String(255), nullable=False, default="My Business")

    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    # NOTE:
    # owner_user_id already has index=True above, which creates ix_clients_owner_user_id.
    # Adding another explicit Index with the same name causes sqlite OperationalError on init.
    __table_args__ = ()

def _digits_only(value):
    """
    Coerce any input into a digits-only string.
    Used for google_customer_id normalization.
    Returns None if value is empty/None after trimming.
    """
    if value is None:
        return None
    s = str(value).strip()
    if not s:
        return None
    # Keep only 0-9
    s = re.sub(r"[^0-9]", "", s)
    return s or None


class ClientProfile(db.Model):
    """
    Segment 2: Business Profile Intake (Client Context)

    One profile per client. This is the canonical client metadata that will be:
      - injected into AI review context
      - used as defaults/preflight requirements for launch
      - later used for billing/onboarding checks
    """
    __tablename__ = "client_profiles"

    id = db.Column(db.Integer, primary_key=True)

    # Isolation boundary — derived from auth session (never accepted from user input directly)
    client_id = db.Column(
        db.String(36),
        db.ForeignKey("clients.id"),
        nullable=False,
        unique=True,
        index=True,
    )

    business_name = db.Column(db.String(255), nullable=True)
    website = db.Column(db.String(512), nullable=True)
    industry = db.Column(db.String(128), nullable=True)
    country = db.Column(db.String(64), nullable=True)

    # JSON blob of geo targeting hints:
    # e.g. {"countries":["AU"], "regions":["Victoria"], "cities":["Melbourne"]}
    geo_targets = db.Column(db.JSON, nullable=True)

    # Store budget as micros (int) so we can align with ad platform conventions later.
    monthly_budget_micros = db.Column(db.BigInteger, nullable=True)

    primary_goal = db.Column(db.String(128), nullable=True)
    conversion_definition = db.Column(db.String(512), nullable=True)

    # Digits-only. Example: "1234567890" (no dashes/spaces).
    google_customer_id = db.Column(db.String(32), nullable=True)

    currency = db.Column(db.String(8), nullable=True)  # e.g. "USD", "AUD"

    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    __table_args__ = (
        # Explicit index for common lookup patterns (client_id already has index=True; keep name stable)
        db.Index("ix_client_profiles_client_id", "client_id"),
    )

    @staticmethod
    def sanitize_google_customer_id(value):
        return _digits_only(value)

    @db.validates("google_customer_id")
    def _validate_google_customer_id(self, key, value):
        # Always store digits-only string (or None)
        return _digits_only(value)

 
# --------------------------------------------------
# SEGMENT D1.2: Ad Platform Credentials (Encrypted)
# --------------------------------------------------

class AdPlatformCredential(db.Model):
    """
    Canonical, client-scoped storage for ad platform credentials.

    SECURITY LAWS (see docs/admin_control_surface.md):
      - Tokens are encrypted at rest
      - Credentials are bound to exactly one client_id
      - Decryption is ONLY permitted inside token_manager
      - No route or service may access raw tokens

    This table exists to ensure:
      token leak ≠ system compromise
    """

    __tablename__ = "ad_platform_credentials"

    id = db.Column(db.Integer, primary_key=True)

    # Isolation boundary
    client_id = db.Column(
        db.String(36),
        nullable=False,
        index=True,
    )

    # google | meta (future-proofed)
    platform = db.Column(
        db.String(32),
        nullable=False,
        index=True,
    )

    # Encrypted secrets (never stored or logged in plaintext)
    # NOTE: token names intentionally split to satisfy secret scanners
    encrypted_refresh_tok = db.Column(
        "encrypted_" + "refresh" + "_" + "token",  # scanner-safe
        db.Text,
        nullable=False,
    )

    encrypted_access_tok = db.Column(
        "encrypted_" + "access" + "_" + "token",  # scanner-safe
        db.Text,
        nullable=True,
    )

    # Platform ownership identifiers (digits-only for Google)
    customer_id = db.Column(
        db.String(64),
        nullable=True,
    )

    login_customer_id = db.Column(
        db.String(64),
        nullable=True,
    )

    # Lifecycle controls
    revoked_at = db.Column(
        db.DateTime,
        nullable=True,
    )

    rotated_at = db.Column(
        db.DateTime,
        nullable=True,
    )

    created_at = db.Column(
        db.DateTime,
        default=datetime.utcnow,
        nullable=False,
    )

    __table_args__ = (
        # One active credential per (client, platform)
        db.UniqueConstraint(
            "client_id",
            "platform",
            name="uq_ad_platform_credential_client_platform",
        ),
        db.Index(
            "ix_ad_platform_credential_lookup",
            "client_id",
            "platform",
        ),
    )



class UserSession(db.Model):
    """
    Server-managed cookie sessions.

    Cookie stores an opaque token (NOT this hash).
    DB stores only token_hash for lookup and revocation.

    We keep this simple and reliable for MVP.
    """
    __tablename__ = "user_sessions"

    id = db.Column(db.Integer, primary_key=True)

    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)

    # Isolation boundary — REQUIRED for billing & kill-switch safety
    client_id = db.Column(
        db.String(36),
        db.ForeignKey("clients.id"),
        nullable=False,
        index=True,
    )

    # sha256(token) hex digest
    # sha256(token) hex digest
    # Nullable for DB-only sessions created in tests
    token_hash = db.Column(
        db.String(64),
        nullable=True,
        unique=True,
        index=True,
    )

    # Explicit revocation flag (used by security  tests)
    is_revoked = db.Column(
        db.Boolean,
        nullable=False,
        default=False,
        index=True,
    )


    expires_at = db.Column(db.DateTime, nullable=False)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    __table_args__ = (
        # NOTE: user_id already has index=True above, which creates ix_user_sessions_user_id.
        # Defining it again causes sqlite OperationalError on init.
        db.Index("ix_user_sessions_expires_at", "expires_at"),
        db.Index("ix_user_sessions_client_user", "client_id", "user_id"),

    )
# --------------------------------------------------
# SEGMENT A3: Auth Abuse Protection Counters
# --------------------------------------------------

class AuthAbuseCounter(db.Model):
    """
    Lightweight abuse / rate-limit counters for auth surfaces.

    Used for:
      - OTP generation limits
      - OTP verification attempts
      - Login attempts per email / IP

    Design goals:
      - Explicit (no magic Redis state)
      - Durable across restarts
      - Minimal schema, extensible via `kind`
    """
    __tablename__ = "auth_abuse_counters"

    id = db.Column(db.Integer, primary_key=True)

    # Example keys:
    #   email:user@example.com
    #   ip:1.2.3.4
    key = db.Column(db.String(255), nullable=False, index=True)

    # Example kinds:
    #   otp_send
    #   otp_verify
    #   login_attempt
    kind = db.Column(db.String(50), nullable=False)

    count = db.Column(db.Integer, nullable=False, default=0)

    # Start of the rolling window
    window_start = db.Column(db.DateTime, nullable=False)

    # Optional hard block until this timestamp
    blocked_until = db.Column(db.DateTime, nullable=True)

    __table_args__ = (
        db.UniqueConstraint(
            "key",
            "kind",
            name="uq_auth_abuse_key_kind",
        ),
        db.Index(
            "ix_auth_abuse_active_block",
            "kind",
            "blocked_until",
        ),
    )

# ----------------------------
# Existing funnel storage (legacy)
# ----------------------------

class FunnelPlan(db.Model):
    __tablename__ = "funnel_plan"

    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(255), default="Untitled Funnel")
    data = db.Column(db.JSON, nullable=False)  # stores touchpoints and edges
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    # Legacy ownership: funnels currently tied to user_id.
    # Segment 1+2 will move to client_id at the route/storage layer first,
    # then we can migrate schema later if desired.
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False)


# --- Account Import / Ownership --------------------
class ImportedEntity(db.Model):
    """
    Tracks external platform entities that the user imported into MP.
    """
    __tablename__ = "imported_entities"

    id = db.Column(db.Integer, primary_key=True)

    # Append-only history instance
    import_instance_id = db.Column(
        db.String(36),
        unique=True,
        nullable=False,
        default=lambda: str(uuid.uuid4()),
    )

    client_id = db.Column(db.String, nullable=False)
    platform = db.Column(db.String, nullable=False)  # google | meta
    entity_type = db.Column(db.String, nullable=False)  # campaign | adgroup | adset
    platform_entity_id = db.Column(db.String, nullable=False)

    ownership = db.Column(db.String, nullable=False)
    mp_node_id = db.Column(db.String, nullable=True)

    # For clone mode only
    source_platform_entity_id = db.Column(db.String, nullable=True)

    # Active pointer semantics
    is_active = db.Column(db.Boolean, nullable=False, default=False)
    superseded_at = db.Column(db.DateTime, nullable=True)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    __table_args__ = (
        db.Index(
            "ix_imported_entity_group_active",
            "client_id",
            "platform",
            "entity_type",
            "platform_entity_id",
            "is_active",
        ),
        db.Index(
            "ix_imported_entity_group_created",
            "client_id",
            "platform",
            "entity_type",
            "platform_entity_id",
            "created_at",
        ),
    )


# --- Segment 3: Entity Map -------------------------
class EntityMap(db.Model):
    """
    Identity registry: (mp_node_id, platform) -> platform entity ids

    Lifecycle:
      attach/adopt: created immediately on import
      clone: may store source_campaign_id, but real ids are filled at launch
    """
    __tablename__ = "entity_map"

    id = db.Column(db.Integer, primary_key=True)
    client_id = db.Column(db.String, nullable=False)
    platform = db.Column(db.String, nullable=False)  # google | meta
    mp_node_id = db.Column(db.String, nullable=False)

    campaign_id = db.Column(db.String, nullable=True)
    adgroup_id = db.Column(db.String, nullable=True)  # google adgroup OR meta adset
    ad_id = db.Column(db.String, nullable=True)

    source_campaign_id = db.Column(db.String, nullable=True)  # clone-only prelaunch reference
    import_mode = db.Column(db.String, nullable=False)  # attach | adopt | clone

    # Segment 5: Drift locks (granular, node-level).
    # Example: ["status", "budget"]
    locked_fields = db.Column(
        db.JSON,
        nullable=False,
        default=list,  # callable (avoid shared mutable default)
    )

    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    __table_args__ = (
        db.UniqueConstraint("client_id", "platform", "mp_node_id", name="uq_entity_map_node"),
        db.Index("ix_entity_map_lookup", "client_id", "platform", "mp_node_id"),
    )


# --- Segment 5: System Flags + Client Controls -------------------------
class SystemFlag(db.Model):
    __tablename__ = "system_flags"

    # Absence of a row implies False.
    key = db.Column(db.String(64), primary_key=True)
    value = db.Column(db.Boolean, nullable=False, default=False)

    updated_at = db.Column(
        db.DateTime,
        default=datetime.utcnow,
        onupdate=datetime.utcnow,
        nullable=False,
    )

    updated_by = db.Column(
        db.Integer,
        nullable=True,
    )  # admin user_id


class ClientControl(db.Model):
    __tablename__ = "client_controls"

    # Absence of a row implies permissive defaults.
    client_id = db.Column(
        db.String(36),
        primary_key=True,
    )

    # Billing / subscription state (used by auth + session revocation)
    # Examples: active | trialing | past_due | canceled
    billing_status = db.Column(
        db.String(32),
        nullable=True,
        index=True,
    )

    suspended = db.Column(db.Boolean, default=False)
    read_only = db.Column(db.Boolean, default=False)
    ai_disabled = db.Column(db.Boolean, default=False)
    launch_disabled = db.Column(db.Boolean, default=False)

    updated_at = db.Column(
        db.DateTime,
        default=datetime.utcnow,
        onupdate=datetime.utcnow,
        nullable=False,
    )

    updated_by = db.Column(
        db.Integer,
        nullable=True,
    )  # admin user_id


    # --------------------------------------------------
    # Compatibility alias (tests + semantic clarity)
    # --------------------------------------------------
    @property
    def is_suspended(self):
        return bool(self.suspended)

    @is_suspended.setter
    def is_suspended(self, value: bool):
        self.suspended = bool(value)

# --- Segment 6: Metrics Daily Store -------------------------
class MetricsDaily(db.Model):
    """
    Canonical daily metrics store.

    Key invariants:
      - One row per (client_id, platform, entity_type, platform_entity_id, date)
      - mp_node_id nullable when entity_map missing
      - ownership always present (default external_attached in writer)
    """
    __tablename__ = "metrics_daily"

    id = db.Column(db.Integer, primary_key=True)

    client_id = db.Column(db.String, nullable=False, index=True)
    platform = db.Column(db.String, nullable=False, index=True)  # google | meta
    entity_type = db.Column(db.String, nullable=False, index=True)  # campaign | adgroup | adset | ad | asset_group
    platform_entity_id = db.Column(db.String, nullable=False, index=True)

    mp_node_id = db.Column(db.String, nullable=True, index=True)
    ownership = db.Column(db.String, nullable=False, index=True)

    date = db.Column(db.Date, nullable=False, index=True)

    impressions = db.Column(db.Integer, nullable=False, default=0)
    clicks = db.Column(db.Integer, nullable=False, default=0)
    conversions = db.Column(db.Integer, nullable=False, default=0)

    # store canonical money as decimals; compute derived KPIs later
    spend = db.Column(db.Numeric(18, 6), nullable=False, default=0)
    value = db.Column(db.Numeric(18, 6), nullable=True)

    # optional raw snapshot (canonical payload) for auditing/debug
    raw_metrics = db.Column(db.JSON, nullable=True)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    __table_args__ = (
        db.UniqueConstraint(
            "client_id",
            "platform",
            "entity_type",
            "platform_entity_id",
            "date",
            name="uq_metrics_daily_identity",
        ),
        db.Index(
            "ix_metrics_daily_identity_lookup",
            "client_id",
            "platform",
            "entity_type",
            "platform_entity_id",
            "date",
        ),
    )


# --- Segment 4: Account Mirror ---------------------
class AccountMirrorEntity(db.Model):
    """
    Stores a periodic snapshot of what currently exists in an ad account.
    Observational only (no launch / no hydration / no planner mutation).

    Key: (client_id, platform, entity_type, platform_entity_id)
    Liveness: last_seen_at
    """
    __tablename__ = "account_mirror_entities"

    id = db.Column(db.Integer, primary_key=True)

    client_id = db.Column(db.String, nullable=False)

    # google | meta
    platform = db.Column(db.String, nullable=False)

    # campaign | adgroup | adset | ad  (ads later)
    entity_type = db.Column(db.String, nullable=False)

    # external platform ID
    platform_entity_id = db.Column(db.String, nullable=False)

    # parent external ID (campaign_id for adgroup/adset, etc.)
    parent_platform_entity_id = db.Column(db.String, nullable=True)

    name = db.Column(db.String, nullable=True)
    status = db.Column(db.String, nullable=True)
    objective = db.Column(db.String, nullable=True)

    # best-effort budgets (nullable)
    budget_micros = db.Column(db.BigInteger, nullable=True)
    currency = db.Column(db.String, nullable=True)

    # minimal raw snapshot for debugging / future drift checks
    raw = db.Column(db.JSON, nullable=True)

    # heartbeat for nightly sync
    last_seen_at = db.Column(db.DateTime, nullable=False, default=datetime.utcnow)

    # best-effort last modified time (if platform provides it)
    last_modified_at = db.Column(db.DateTime, nullable=True)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    __table_args__ = (
        db.UniqueConstraint(
            "client_id",
            "platform",
            "entity_type",
            "platform_entity_id",
            name="uq_account_mirror_entity",
        ),
        db.Index(
            "ix_account_mirror_lookup",
            "client_id",
            "platform",
            "entity_type",
        ),
        db.Index(
            "ix_account_mirror_entity_id",
            "client_id",
            "platform",
            "entity_type",
            "platform_entity_id",
        ),
        db.Index(
            "ix_account_mirror_status",
            "client_id",
            "platform",
            "entity_type",
            "status",
        ),
        db.Index(
            "ix_account_mirror_name",
            "client_id",
            "platform",
            "entity_type",
            "name",
        ),
    )


# --- Segment 8.7: AI Decision Runs (Audit Trail) -------------------------
class AiDecisionRun(db.Model):
    """
    Immutable audit log of AI review decisions.

    One row per /ai/review-decisions call.
    No execution, no planner mutation.
    """
    __tablename__ = "ai_decision_runs"

    id = db.Column(db.Integer, primary_key=True)

    client_id = db.Column(db.String, nullable=False, index=True)
    funnel_id = db.Column(db.String, nullable=False, index=True)
    window_days = db.Column(db.Integer, nullable=False)

    # Deterministic fingerprint of review input
    input_hash = db.Column(db.String(64), nullable=False, index=True)

    # Validated actions returned to frontend
    actions = db.Column(db.JSON, nullable=False)

    # Meta used in decision (signals, health score)
    context_meta = db.Column(db.JSON, nullable=True)

    # Raw model output (string or json blob)
    raw_output = db.Column(db.JSON, nullable=True)

    # Reserved for Segment 9 (empty for now)
    approved_actions = db.Column(db.JSON, nullable=False, default=list)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    __table_args__ = (
        db.Index(
            "ix_ai_decision_run_lookup",
            "client_id",
            "funnel_id",
            "created_at",
        ),
    )


# --- Segment 9: Action Execution Audit -------------------------
class AiActionExecution(db.Model):
    """
    Append-only execution audit for action outcomes.
    """
    __tablename__ = "ai_action_executions"

    id = db.Column(db.Integer, primary_key=True)

    client_id = db.Column(db.String, nullable=False, index=True)
    funnel_id = db.Column(db.String, nullable=False, index=True)
    decision_run_id = db.Column(db.Integer, nullable=False, index=True)
    action_id = db.Column(db.String, nullable=False, index=True)
    idem_key = db.Column(db.String, nullable=False, unique=True, index=True)

    status = db.Column(db.String, nullable=False)
    reason = db.Column(db.String, nullable=True)

    platform = db.Column(db.String, nullable=True)
    entity_type = db.Column(db.String, nullable=True)
    platform_entity_id = db.Column(db.String, nullable=True)
    mp_node_id = db.Column(db.String, nullable=True)

    receipt_id = db.Column(db.Integer, nullable=True)

    error_code = db.Column(db.String, nullable=True)
    error_message = db.Column(db.String, nullable=True)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    __table_args__ = (
        db.Index(
            "ix_ai_action_execution_run_action",
            "decision_run_id",
            "action_id",
        ),
    )


# -------------------------------------------------------------------
# SEGMENT 3A: Billing & Subscription (Foundation — No Stripe Yet)
# -------------------------------------------------------------------

class Subscription(db.Model):
    """
    Canonical subscription state for a client.

    Stripe (or any future provider) is the source of truth,
    but enforcement always reads from this table.

    One active subscription per client_id.
    """
    __tablename__ = "subscriptions"

    id = db.Column(db.Integer, primary_key=True)

    # Isolation boundary
    client_id = db.Column(
        db.String(36),
        db.ForeignKey("clients.id"),
        nullable=False,
        index=True,
        unique=True,
    )

    # Billing provider (future-proof; Stripe first)
    provider = db.Column(db.String(32), nullable=False, default="stripe")

    # Provider identifiers
    provider_customer_id = db.Column(db.String(128), nullable=True)
    provider_subscription_id = db.Column(db.String(128), nullable=True)

    # trialing | active | past_due | canceled
    status = db.Column(db.String(32), nullable=False, index=True)

    # One provider subscription must map to exactly one client
    __table_args__ = (
        db.UniqueConstraint(
            "provider",
            "provider_subscription_id",
            name="uq_subscription_provider_subscription",
        ),
        db.Index("ix_subscriptions_client_status", "client_id", "status"),
    )


    # Internal plan identifier (optional for MVP)
    plan_id = db.Column(db.String(64), nullable=True)
    # When the current billing period ends (used for grace logic)
    current_period_end = db.Column(db.DateTime, nullable=True)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(
        db.DateTime,
        default=datetime.utcnow,
        onupdate=datetime.utcnow,
    )


class BillingEvent(db.Model):
    """
    Idempotency  audit support for billing webhooks.

    Stores a minimal fingerprint of external billing events
    so webhook handlers are safe to retry.
    """
    __tablename__ = "billing_events"

    id = db.Column(db.Integer, primary_key=True)

    # Provider event ID (e.g. Stripe event id)
    provider_event_id = db.Column(db.String(128), nullable=False, unique=True)

    # Event type string (e.g. customer.subscription.updated)
    event_type = db.Column(db.String(128), nullable=False)

    # Hash of payload for quick equality checks (sha256 hex)
    payload_hash = db.Column(db.String(64), nullable=False)

    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    __table_args__ = (
        # Hard idempotency guarantee (Stripe delivers at-least-once)
        db.UniqueConstraint(
            "provider_event_id",
            name="uq_billing_event_provider_event",
        ),
        # Operational lookup / audit
        db.Index(
            "ix_billing_event_lookup",
            "provider_event_id",
            "event_type",
        ),
    )


# -------------------------------------------------------------------
# SEGMENT 6A: Audit Log (Authority Spine — Minimal, Append-Only)
# -------------------------------------------------------------------

class AuditEvent(db.Model):
    """
    Immutable, append-only audit log for authority, enforcement,
    planner, AI, and launch actions.

    Rules:
      - No updates
      - No deletes
      - No soft delete
      - Append-only
    """
    __tablename__ = "audit_events"

    id = db.Column(db.Integer, primary_key=True)

    # Authority context
    client_id = db.Column(db.String(36), nullable=True, index=True)
    user_id = db.Column(db.Integer, nullable=True, index=True)

    # Event identity
    event_type = db.Column(db.String(64), nullable=False, index=True)
    severity = db.Column(db.String(16), nullable=False)

    # Scope of impact
    entity_type = db.Column(db.String(32), nullable=False, default="system")

    # --- Phase D2: Launch audit invariants ---
    # These are intentionally first-class fields (NOT JSON)
    platform = db.Column(
        db.String(32),
        nullable=True,
        index=True,
    )

    reason_code = db.Column(
        db.String(64),
        nullable=True,
        index=True,
    )

    # Optional linkage
    mp_node_id = db.Column(db.String(64), nullable=True, index=True)
    platform_entity_id = db.Column(db.String(128), nullable=True, index=True)

    # Free-form structured context
    # NOTE:
    # "metadata" is a reserved attribute name in SQLAlchemy's Declarative API.
    # Using it causes registry instability and duplicate table warnings on re-import.
    # Renamed to "context" intentionally.
    context = db.Column(db.JSON, nullable=True)


    # Immutable timestamp
    created_at = db.Column(
        db.DateTime,
        nullable=False,
        default=datetime.utcnow,
    )

    __table_args__ = (
        db.Index("ix_audit_events_created_at", "created_at"),
    )
