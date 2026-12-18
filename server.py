import os
import re
import json
import time
import logging
import base64
import binascii
import hashlib
import uuid
import threading
import hmac
import io
import urllib.request
import urllib.error
import secrets
import psycopg
from psycopg.rows import dict_row
from flask import Flask, request, jsonify, Response, send_file, has_request_context
from flask_cors import CORS
from werkzeug.security import generate_password_hash, check_password_hash
from itsdangerous import URLSafeTimedSerializer, BadSignature

app = Flask(__name__)
CORS(app, max_age=86400)

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("server")

DATABASE_URL = os.getenv("DATABASE_URL")
ADMIN_USERNAME = "admin"
HASH_PREFIXES = ("scrypt:", "pbkdf2:")

# Tajni kljuc za potpisivanje tokena. Najbolje postaviti SECRET_KEY u Renderu.
# Ako ga nema, izvodi se iz DATABASE_URL (tajan je i ne mijenja se pri restartu).
SECRET_KEY = os.getenv("SECRET_KEY", "").strip()
if not SECRET_KEY:
    SECRET_KEY = (hashlib.sha256(("ork-token:" + DATABASE_URL).encode("utf-8")).hexdigest()
                  if DATABASE_URL else secrets.token_hex(32))
TOKEN_MAX_AGE = 90 * 24 * 3600  # 90 dana
token_serializer = URLSafeTimedSerializer(SECRET_KEY, salt="ork-auth")

# OneSignal push obavijesti (postavite u environment varijablama na hostingu)
CLUB_NAME_PUSH = "ORK Rudar Banovići"
ONESIGNAL_APP_ID = os.getenv("ONESIGNAL_APP_ID", "").strip()
ONESIGNAL_API_KEY = os.getenv("ONESIGNAL_API_KEY", "").strip()
SITE_URL = os.getenv("SITE_URL", "https://orkrudarbanovici.github.io/orkrudarbanovici/").strip()  # npr. https://vas-sajt.com (otvara se klikom na notifikaciju)


# Segmenti na koje se pokusava slati (prvi koji vrati id poruke je dovoljan).
# "All" radi na ovoj aplikaciji; "Subscribed Users" vraca "not subscribed", pa je samo rezerva.
PUSH_SEGMENT_TRIES = [["All"], ["Subscribed Users"], ["Total Subscriptions"]]


def send_push_async(heading, message, ttl=259200):
    """Salje push svim pretplacenim korisnicima. Radi u pozadini; greska nikad ne rusi server."""
    if not ONESIGNAL_APP_ID or not ONESIGNAL_API_KEY:
        return

    def _post(body):
        req = urllib.request.Request(
            "https://api.onesignal.com/notifications",
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "Authorization": "Key " + ONESIGNAL_API_KEY,
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, raw

    def _send():
        try:
            base = (SITE_URL.rstrip("/") + "/") if SITE_URL else ""
            body = {
                "app_id": ONESIGNAL_APP_ID,
                "target_channel": "push",
                "headings": {"en": heading[:80]},
                "contents": {"en": message[:200]},
                "priority": 10,
                "ttl": ttl,
            }
            if base:
                body["chrome_web_badge"] = base + "badge-96.png"
            if SITE_URL:
                body["url"] = SITE_URL
            for segments in PUSH_SEGMENT_TRIES:
                body["included_segments"] = segments
                try:
                    status, raw = _post(body)
                except urllib.error.HTTPError as exc:
                    try:
                        detail = exc.read().decode("utf-8", "replace")[:400]
                    except Exception:  # noqa: BLE001
                        detail = ""
                    log.warning("OneSignal push nije poslan (segment %s): HTTP %s %s", segments, exc.code, detail)
                    continue
                try:
                    data = json.loads(raw)
                except ValueError:
                    data = {}
                log.info("OneSignal push (app %s..., segment %s, status %s): %s", ONESIGNAL_APP_ID[:8], segments, status, raw[:400])
                if data.get("id"):
                    return
        except Exception as exc:  # noqa: BLE001
            log.warning("OneSignal push nije poslan: %s", exc)

    threading.Thread(target=_send, daemon=True).start()
SERVER_VERSION = "2026-10-25-attendance"


# ---------------------------------------------------------------------------
# Database helpers
# ---------------------------------------------------------------------------

try:
    from psycopg_pool import ConnectionPool
except ImportError:  # biblioteka nije instalirana -> radi kao prije
    ConnectionPool = None

_pool = None
_pool_failed = False
_pool_lock = threading.Lock()

# Provjera "da li je veza ziva" kosta jedno putovanje do baze. Veza koja je koristena prije par
# sekundi sigurno je ziva, pa je tada preskacemo (stara provjera ostaje za veze koje su dugo mirovale).
_LAST_USED = {}
_RECENT_SECONDS = 20


def _fast_check(conn):
    last = _LAST_USED.get(id(conn))
    if last is not None and (time.monotonic() - last) < _RECENT_SECONDS:
        return
    ConnectionPool.check_connection(conn)


def get_pool():
    """One shared pool of ready database connections (saves 100-500 ms per request)."""
    global _pool, _pool_failed
    if _pool is not None or _pool_failed or ConnectionPool is None:
        return _pool
    with _pool_lock:
        if _pool is None and not _pool_failed:
            try:
                pool = ConnectionPool(
                    DATABASE_URL,
                    min_size=4,
                    max_size=8,
                    kwargs={"row_factory": dict_row, "prepare_threshold": None, "connect_timeout": 10},
                    check=_fast_check,
                    max_idle=240,
                    max_lifetime=1500,
                    open=False,
                )
                pool.open()
                _pool = pool
                log.info("Pool veza s bazom je pokrenut.")
            except Exception as exc:  # noqa: BLE001
                _pool_failed = True
                log.error("Pool veza nije moguc, koristim obicne veze: %s", exc)
    return _pool


class PooledConnection:
    """Looks like a normal connection; close() hands it back to the pool."""

    def __init__(self, pool, conn):
        self._pool = pool
        self._conn = conn

    def cursor(self, *args, **kwargs):
        return self._conn.cursor(*args, **kwargs)

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        if self._conn is not None:
            conn, self._conn = self._conn, None
            _LAST_USED[id(conn)] = time.monotonic()
            self._pool.putconn(conn)


def get_db_connection():
    if not DATABASE_URL:
        raise ValueError("DATABASE_URL nije postavljen u environment varijablama!")
    pool = get_pool()
    if pool is not None:
        raw = pool.getconn(timeout=15)
        # GET/HEAD samo citaju: bez transakcije nema BEGIN i ROLLBACK (po jedno putovanje do baze manje).
        # Upisi (POST/PUT/DELETE) i pozadinski poslovi ostaju u transakciji kao i prije.
        try:
            raw.autocommit = bool(has_request_context() and request.method in ("GET", "HEAD"))
        except Exception:  # noqa: BLE001
            pass
        return PooledConnection(pool, raw)
    # prepare_threshold=None -> works with Supabase pooler (pgbouncer) too
    return psycopg.connect(
        DATABASE_URL,
        row_factory=dict_row,
        prepare_threshold=None,
        connect_timeout=10,
    )


def db_execute(conn, query, params=None):
    with conn.cursor() as cur:
        cur.execute(query, params or ())


def db_fetchall(conn, query, params=None):
    with conn.cursor() as cur:
        cur.execute(query, params or ())
        return cur.fetchall()


def db_fetchone(conn, query, params=None):
    with conn.cursor() as cur:
        cur.execute(query, params or ())
        return cur.fetchone()


def table_columns(conn, table):
    rows = db_fetchall(
        conn,
        """
        SELECT column_name, data_type
        FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = %s
        """,
        (table,)
    )
    return {r["column_name"]: r["data_type"] for r in rows}


def ensure_table(conn, name, create_sql, required):
    """Creates the table. If an OLD version with a different layout already exists
    (created by an earlier server.py), it is renamed to <name>_legacy (nothing is
    deleted) and a fresh table is created. Returns (legacy_name, legacy_columns)."""
    cols = table_columns(conn, name)
    legacy = None
    legacy_cols = {}
    if cols:
        missing = [c for c in required if c not in cols]
        bad_id = "id" in required and cols.get("id") not in ("text", "character varying")
        if missing or bad_id:
            legacy = f"{name}_legacy"
            if table_columns(conn, legacy):
                legacy = f"{name}_legacy_{int(time.time())}"
            legacy_cols = cols
            db_execute(conn, f"ALTER TABLE {name} RENAME TO {legacy}")
            conn.commit()
            log.warning("Tabela %s je imala staru strukturu -> preimenovana u %s", name, legacy)
    db_execute(conn, create_sql)
    conn.commit()
    return legacy, legacy_cols


def try_copy(conn, sql, label):
    """Best-effort copy of old data; a failure never stops the server."""
    try:
        db_execute(conn, sql)
        conn.commit()
        log.info("Preneseni stari podaci: %s", label)
    except Exception as exc:  # noqa: BLE001
        conn.rollback()
        log.warning("Prenos starih podataka (%s) nije uspio: %s", label, exc)


def init_db():
    conn = get_db_connection()
    try:
        # Korisnici (postojeci racuni se cuvaju; samo se dodaju nedostajuce kolone)
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS users (
                username TEXT PRIMARY KEY,
                password TEXT NOT NULL,
                role TEXT DEFAULT 'user',
                profile_image TEXT
            )
        """)
        db_execute(conn, "ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'user'")
        db_execute(conn, "ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_image TEXT")
        db_execute(conn, "ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_v BIGINT DEFAULT 0")
        conn.commit()
        user_cols = table_columns(conn, "users")
        if "avatar" in user_cols:
            try_copy(conn, "UPDATE users SET profile_image = avatar WHERE profile_image IS NULL AND avatar IS NOT NULL", "users.avatar")

        # Obavijesti
        legacy, lcols = ensure_table(conn, "announcements", """
            CREATE TABLE IF NOT EXISTS announcements (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                content TEXT NOT NULL DEFAULT '',
                author TEXT,
                ts BIGINT NOT NULL
            )
        """, ["id", "title", "content", "author", "ts"])
        if legacy and "message" in lcols and "ts" in lcols:
            try_copy(conn, f"""
                INSERT INTO announcements (id, title, content, author, ts)
                SELECT 'legacy_' || id::text, '', COALESCE(message, ''), 'Admin', ts
                FROM {legacy} WHERE message IS NOT NULL
                ON CONFLICT (id) DO NOTHING
            """, "announcements")

        # Chat
        legacy, lcols = ensure_table(conn, "chat_messages", """
            CREATE TABLE IF NOT EXISTS chat_messages (
                id TEXT PRIMARY KEY,
                sender TEXT NOT NULL,
                text TEXT NOT NULL DEFAULT '',
                image TEXT,
                ts BIGINT NOT NULL
            )
        """, ["id", "sender", "text", "ts"])
        db_execute(conn, "ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS image TEXT")
        db_execute(conn, "ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS audio TEXT")
        db_execute(conn, "ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS audio_ms INTEGER")
        db_execute(conn, "ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to TEXT")
        conn.commit()
        if legacy and "username" in lcols and "message" in lcols and "ts" in lcols:
            image_expr = "image" if "image" in lcols else "NULL"
            try_copy(conn, f"""
                INSERT INTO chat_messages (id, sender, text, image, ts)
                SELECT 'legacy_' || id::text, username, COALESCE(message, ''), {image_expr}, ts
                FROM {legacy}
                ON CONFLICT (id) DO NOTHING
            """, "chat")

        # Chat: ko trenutno pise ("... is typing")
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS chat_typing (
                username TEXT PRIMARY KEY,
                ts BIGINT NOT NULL
            )
        """)
        conn.commit()

        # Redovnost: evidencija dolazaka na treninge
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS attendance (
                id TEXT PRIMARY KEY,
                day TEXT NOT NULL,
                label TEXT,
                generation TEXT,
                entries TEXT NOT NULL,
                created_by TEXT,
                ts BIGINT NOT NULL
            )
        """)
        conn.commit()

        # Galerija
        ensure_table(conn, "gallery", """
            CREATE TABLE IF NOT EXISTS gallery (
                id TEXT PRIMARY KEY,
                image TEXT NOT NULL,
                description TEXT,
                author TEXT,
                ts BIGINT NOT NULL,
                likes INTEGER DEFAULT 0,
                dislikes INTEGER DEFAULT 0,
                comments TEXT
            )
        """, ["id", "image", "description", "author", "ts", "likes", "dislikes", "comments"])
        db_execute(conn, "ALTER TABLE gallery ADD COLUMN IF NOT EXISTS reactions TEXT")
        conn.commit()

        # Utakmice (nove tabele; imena club_* ne smetaju starim 'matches' / 'teams')
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS club_matches (
                id TEXT PRIMARY KEY,
                opponent TEXT NOT NULL,
                datetime TEXT NOT NULL,
                location TEXT NOT NULL DEFAULT 'home',
                competition TEXT,
                generation TEXT,
                played BOOLEAN NOT NULL DEFAULT FALSE,
                home_score INTEGER,
                away_score INTEGER,
                details TEXT
            )
        """)
        # Postojece utakmice ostaju netaknute; samo se dodaje nova kolona
        db_execute(conn, "ALTER TABLE club_matches ADD COLUMN IF NOT EXISTS details TEXT")
        # Turnir (naziv turnira kojem utakmica pripada) i prijateljska utakmica
        db_execute(conn, "ALTER TABLE club_matches ADD COLUMN IF NOT EXISTS tournament TEXT")
        db_execute(conn, "ALTER TABLE club_matches ADD COLUMN IF NOT EXISTS friendly BOOLEAN NOT NULL DEFAULT FALSE")
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS club_teams (
                name TEXT PRIMARY KEY,
                badge TEXT
            )
        """)
        # Fotografije igraca (neobavezno; samo na stranici igraca)
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS club_players (
                name_key TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                photo TEXT,
                updated BIGINT NOT NULL DEFAULT 0
            )
        """)
        db_execute(conn, "ALTER TABLE club_players ADD COLUMN IF NOT EXISTS positions TEXT")
        db_execute(conn, "ALTER TABLE club_players ADD COLUMN IF NOT EXISTS generations TEXT")
        # Tabele (slika trenutne tabele po generaciji)
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS club_standings (
                generation TEXT PRIMARY KEY,
                title TEXT,
                image TEXT,
                updated BIGINT NOT NULL DEFAULT 0
            )
        """)
        # Postavke odbrojavanja do sljedeće utakmice (admin bira koja se prikazuje)
        db_execute(conn, """
            CREATE TABLE IF NOT EXISTS club_settings (
                key TEXT PRIMARY KEY,
                value TEXT
            )
        """)
        # Golovi generacije (zabijeni / primljeni) - unosi admin ručno
        db_execute(conn, "ALTER TABLE club_standings ADD COLUMN IF NOT EXISTS goals_for INTEGER")
        db_execute(conn, "ALTER TABLE club_standings ADD COLUMN IF NOT EXISTS goals_against INTEGER")
        conn.commit()
    finally:
        conn.close()


# Baza se priprema pri prvom zahtjevu (ne pri importu), pa aplikacija
# ne pada pri pokretanju ako je baza trenutno nedostupna.
_db_ready = False


def ensure_db():
    global _db_ready
    if not _db_ready:
        init_db()
        _db_ready = True


# Pokusaj odmah pri pokretanju, ali bez rušenja servera ako ne uspije
log.info("Server verzija: %s", SERVER_VERSION)
try:
    ensure_db()
    log.info("Baza spremna.")
except Exception as exc:  # noqa: BLE001
    log.error("Inicijalizacija baze nije uspjela (pokusat cu ponovo): %s", exc)


@app.before_request
def before_request():
    if request.method == "OPTIONS":
        return None
    if request.path in ("/", "/api/health"):
        return None
    try:
        ensure_db()
    except Exception as exc:  # noqa: BLE001
        log.error("Baza nedostupna: %s", exc)
        return jsonify({"ok": False, "error": "Baza podataka trenutno nije dostupna."}), 503
    return None


@app.errorhandler(Exception)
def handle_unexpected_error(exc):
    from werkzeug.exceptions import HTTPException
    if isinstance(exc, HTTPException):
        return jsonify({"ok": False, "error": exc.description}), exc.code
    log.exception("Neocekivana greska u %s %s", request.method, request.path)
    return jsonify({"ok": False, "error": f"Greška na serveru ({type(exc).__name__})."}), 500


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def make_token(username):
    return token_serializer.dumps({"u": username})


def media_key(kind, item):
    """Potpis za jednu sliku ili glasovnu poruku: <img> i <audio> ne mogu slati token.
    Dobiju ga samo prijavljeni, unutar liste koju server vrati."""
    return hmac.new(SECRET_KEY.encode("utf-8"), f"{kind}:{item}".encode("utf-8"), hashlib.sha256).hexdigest()[:32]


def media_allowed(kind, item):
    return hmac.compare_digest(request.args.get("k", "").encode("utf-8"), media_key(kind, item).encode("ascii"))


def request_user():
    """Ime korisnika iz potpisanog tokena. Prazno ako tokena nema, neispravan je ili istekao.
    Imenu koje posalje preglednik se NE vjeruje."""
    kind, _, token = request.headers.get("Authorization", "").partition(" ")
    if kind != "Bearer" or not token:
        return ""
    try:
        data = token_serializer.loads(token.strip(), max_age=TOKEN_MAX_AGE)
    except BadSignature:  # obuhvata i istekao token
        return ""
    return str(data.get("u", "")) if isinstance(data, dict) else ""


def is_admin_request():
    return request_user().lower() == ADMIN_USERNAME


def login_required():
    """Vraca gresku ako korisnik nije prijavljen, inace None."""
    if not request_user():
        return jsonify({"ok": False, "auth": True, "error": "Prijavite se ponovo."}), 401
    return None


def admin_required():
    """Returns an error response if the caller is not admin, otherwise None."""
    denied = login_required()
    if denied:
        return denied
    if not is_admin_request():
        return jsonify({"ok": False, "error": "Admin access required"}), 403
    return None


def to_int_or_none(value):
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def clean_text(value, limit=60):
    return str(value or "").strip()[:limit]


def clean_int(value, low=0, high=999):
    number = to_int_or_none(value)
    if number is None:
        return None
    return max(low, min(high, number))


MATCH_EVENT_TYPES = ("goal", "goal7", "miss7", "yellow", "susp", "red", "timeout", "half2")


def clean_details(raw):
    """Whitelists and limits the match-details object (scorers, timeouts, suspensions)."""
    if not isinstance(raw, dict):
        return None

    def as_list(value, limit=60):
        return value[:limit] if isinstance(value, list) else []

    out = {
        "venue": clean_text(raw.get("venue"), 80),
        "halfClub": clean_int(raw.get("halfClub")),
        "halfOpp": clean_int(raw.get("halfOpp")),
        "timeoutsClub": clean_int(raw.get("timeoutsClub"), 0, 3) or 0,
        "timeoutsOpp": clean_int(raw.get("timeoutsOpp"), 0, 3) or 0,
        "roster": [],
        "scorers": [],
        "suspensions": [],
        "events": [],
    }
    for item in as_list(raw.get("roster"), 80):
        if not isinstance(item, dict):
            continue
        name = clean_text(item.get("name"))
        number = clean_text(item.get("number"), 4)
        if name or number:
            out["roster"].append({
                "side": "opp" if item.get("side") == "opp" else "club",
                "number": number, "name": name,
            })
    for item in as_list(raw.get("scorers")):
        if not isinstance(item, dict):
            continue
        name = clean_text(item.get("name"))
        number = clean_text(item.get("number"), 4)
        goals = clean_int(item.get("goals"), 0, 99) or 0
        if (name or number) and goals > 0:
            out["scorers"].append({
                "side": "opp" if item.get("side") == "opp" else "club",
                "number": number, "name": name, "goals": goals,
            })
    for item in as_list(raw.get("suspensions")):
        if not isinstance(item, dict):
            continue
        name = clean_text(item.get("name"))
        number = clean_text(item.get("number"), 4)
        if name or number:
            out["suspensions"].append({
                "side": "opp" if item.get("side") == "opp" else "club",
                "number": number, "name": name,
                "count": clean_int(item.get("count"), 0, 9) or 0,
                "red": bool(item.get("red")),
            })
    # Tok utakmice: gol, 7m gol, promasen 7m, opomena, iskljucenje, crveni, time-out
    for item in as_list(raw.get("events"), 300):
        if not isinstance(item, dict):
            continue
        etype = clean_text(item.get("type"), 12)
        if etype not in MATCH_EVENT_TYPES:
            continue
        minute = clean_int(item.get("minute"), 0, 90)
        if minute is None:
            continue
        out["events"].append({
            "id": clean_text(item.get("id"), 40) or f"e{len(out['events']) + 1}",
            "minute": minute,
            "half": 2 if (etype == "half2" or clean_int(item.get("half"), 1, 2) == 2) else 1,
            "side": "opp" if item.get("side") == "opp" else "club",
            "type": etype,
            "number": clean_text(item.get("number"), 4),
            "name": clean_text(item.get("name")),
        })
    return out


def normalize_match(item):
    """Turns a match dict from the frontend into a DB row tuple (or None if invalid)."""
    if not isinstance(item, dict):
        return None
    opponent = str(item.get("opponent") or "").strip()
    dt = str(item.get("datetime") or "").strip()
    if not opponent or not dt:
        return None
    match_id = str(item.get("id") or f"m_{int(time.time() * 1000)}")
    location = "away" if item.get("location") == "away" else "home"
    competition = str(item.get("competition") or "").strip() or None
    generation = str(item.get("generation") or "").strip() or None
    details = clean_details(item.get("details")) if "details" in item else None
    details_json = json.dumps(details, ensure_ascii=False) if details is not None else None
    tournament = clean_text(item.get("tournament"), 80) or None
    return (
        match_id,
        opponent,
        dt,
        location,
        competition,
        generation,
        bool(item.get("played")),
        to_int_or_none(item.get("homeScore")),
        to_int_or_none(item.get("awayScore")),
        details_json,
        tournament,
        bool(item.get("friendly")),
    )


UPSERT_MATCH_SQL = """
    INSERT INTO club_matches
        (id, opponent, datetime, location, competition, generation, played, home_score, away_score, details,
         tournament, friendly)
    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
    ON CONFLICT (id) DO UPDATE SET
        opponent = EXCLUDED.opponent,
        datetime = EXCLUDED.datetime,
        location = EXCLUDED.location,
        competition = EXCLUDED.competition,
        generation = EXCLUDED.generation,
        played = EXCLUDED.played,
        home_score = EXCLUDED.home_score,
        away_score = EXCLUDED.away_score,
        details = COALESCE(EXCLUDED.details, club_matches.details),
        tournament = EXCLUDED.tournament,
        friendly = EXCLUDED.friendly
"""


def load_json(raw, default):
    try:
        value = json.loads(raw) if raw else default
    except (TypeError, ValueError):
        return default
    return value if isinstance(value, type(default)) else default


def normalize_comments(raw):
    out = []
    for i, c in enumerate(load_json(raw, [])):
        if not isinstance(c, dict):
            continue
        out.append({
            "id": str(c.get("id") or f"legacy_{i}"),
            "user": str(c.get("user") or "Korisnik"),
            "text": str(c.get("text") or ""),
            "ts": to_int_or_none(c.get("ts")) or 0,
        })
    return out


def reaction_summary(raw, user):
    reactions = load_json(raw, {})
    likes = sum(1 for v in reactions.values() if v == "like")
    dislikes = sum(1 for v in reactions.values() if v == "dislike")
    mine = reactions.get(user.lower(), "") if user else ""
    return likes, dislikes, mine


def user_exists(conn, username):
    if not username:
        return False
    row = db_fetchone(conn, "SELECT username FROM users WHERE LOWER(username) = LOWER(%s)", (username,))
    return bool(row)


def image_response(data_url):
    try:
        header, b64 = data_url.split(",", 1)
        mimetype = header[5:].split(";")[0] or "image/jpeg"
        data = base64.b64decode(b64)
    except (ValueError, binascii.Error):
        return jsonify({"ok": False, "error": "Bad image"}), 500
    resp = Response(data, mimetype=mimetype)
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp


# ---------------------------------------------------------------------------
# Basic / health routes
# ---------------------------------------------------------------------------

@app.route('/', methods=['GET'])
def index():
    return jsonify({"ok": True, "message": "API ready"})


@app.route('/api/health', methods=['GET'])
def health():
    try:
        conn = get_db_connection()
        try:
            db_fetchone(conn, "SELECT 1 AS ok")
            chat_columns = sorted(table_columns(conn, "chat_messages").keys())
        finally:
            conn.close()
        return jsonify({"ok": True, "db": "up", "version": SERVER_VERSION, "chat_columns": chat_columns})
    except Exception as exc:  # noqa: BLE001
        log.error("Health check: baza nedostupna: %s", exc)
        return jsonify({"ok": False, "db": "down", "version": SERVER_VERSION, "error": type(exc).__name__}), 503


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------

@app.route('/api/auth/login', methods=['POST'])
def login():
    data = request.get_json(silent=True) or {}
    username = str(data.get("username", "")).strip()
    password = str(data.get("password", "")).strip()

    if not username or not password:
        return jsonify({"ok": False, "error": "Unesite korisničko ime i lozinku."}), 400

    conn = get_db_connection()
    try:
        user = db_fetchone(
            conn,
            """
            SELECT username, password, role,
                   (profile_image IS NOT NULL AND profile_image <> '') AS has_avatar,
                   COALESCE(avatar_v, 0) AS avatar_v
            FROM users WHERE LOWER(username) = LOWER(%s)
            """,
            (username,)
        )
        ok = False
        if user:
            stored = user["password"] or ""
            if stored.startswith(HASH_PREFIXES):
                ok = check_password_hash(stored, password)
            else:
                # Stara lozinka u obicnom tekstu: provjeri, pa je odmah pretvori u hash
                ok = (stored == password)
                if ok:
                    db_execute(
                        conn,
                        "UPDATE users SET password = %s WHERE LOWER(username) = LOWER(%s)",
                        (generate_password_hash(password), username)
                    )
                    conn.commit()
        if ok:
            return jsonify({
                "ok": True,
                "token": make_token(user["username"]),
                "user": {
                    "username": user["username"],
                    "role": user["role"],
                    "hasAvatar": bool(user["has_avatar"]),
                    "avatarV": user["avatar_v"]
                }
            })
        return jsonify({"ok": False, "error": "Neispravno korisničko ime ili lozinka."}), 401
    finally:
        conn.close()


@app.route('/api/auth/me', methods=['GET'])
def auth_me():
    """Za "Nastavi kao": provjeri sacuvani token i vrati novi (vrijedi jos 90 dana)."""
    denied = login_required()
    if denied:
        return denied
    conn = get_db_connection()
    try:
        user = db_fetchone(
            conn,
            """
            SELECT username, role,
                   (profile_image IS NOT NULL AND profile_image <> '') AS has_avatar,
                   COALESCE(avatar_v, 0) AS avatar_v
            FROM users WHERE LOWER(username) = LOWER(%s)
            """,
            (request_user(),)
        )
    finally:
        conn.close()
    if not user:
        return jsonify({"ok": False, "auth": True, "error": "Račun više ne postoji."}), 401
    return jsonify({
        "ok": True,
        "token": make_token(user["username"]),
        "user": {
            "username": user["username"],
            "role": user["role"],
            "hasAvatar": bool(user["has_avatar"]),
            "avatarV": user["avatar_v"]
        }
    })


@app.route('/api/auth/register', methods=['POST'])
def register():
    data = request.get_json(silent=True) or {}
    username = str(data.get("username", "")).strip()
    password = str(data.get("password", "")).strip()
    profile_image = str(data.get("profileImage", "")).strip()

    if not username or not password:
        return jsonify({"ok": False, "error": "Korisničko ime i lozinka su obavezni."}), 400

    conn = get_db_connection()
    try:
        existing = db_fetchone(conn, "SELECT username FROM users WHERE LOWER(username) = LOWER(%s)", (username,))
        if existing:
            return jsonify({"ok": False, "error": "Korisničko ime je već zauzeto."}), 400

        db_execute(
            conn,
            "INSERT INTO users (username, password, role, profile_image) VALUES (%s, %s, %s, %s)",
            (username, generate_password_hash(password), 'user', profile_image)
        )
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Announcements
# ---------------------------------------------------------------------------

@app.route('/api/announcements', methods=['GET', 'POST'])
def handle_announcements():
    if request.method == 'POST':
        denied = admin_required()
        if denied:
            return denied
    conn = get_db_connection()
    try:
        if request.method == 'POST':
            payload = request.get_json(silent=True) or {}
            item_id = str(payload.get("id") or f"ann_{int(time.time()*1000)}")
            title = str(payload.get("title") or "")
            content = str(payload.get("content") or "")
            author = request_user()
            ts = int(payload.get("ts") or time.time()*1000)

            already = db_fetchone(conn, "SELECT 1 AS x FROM announcements WHERE id = %s", (item_id,))

            db_execute(
                conn,
                """
                INSERT INTO announcements (id, title, content, author, ts)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT (id) DO UPDATE SET
                    title = EXCLUDED.title,
                    content = EXCLUDED.content
                """,
                (item_id, title, content, author, ts)
            )
            conn.commit()
            if not already:
                send_push_async(title or CLUB_NAME_PUSH, content)
            return jsonify({"ok": True})

        rows = db_fetchall(conn, "SELECT id, title, content, author, ts FROM announcements ORDER BY ts DESC")
        return jsonify([dict(r) for r in rows])
    finally:
        conn.close()


@app.route('/api/announcements/<item_id>', methods=['DELETE'])
def delete_announcement(item_id):
    denied = admin_required()
    if denied:
        return denied
    conn = get_db_connection()
    try:
        db_execute(conn, "DELETE FROM announcements WHERE id = %s", (item_id,))
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Gallery
# ---------------------------------------------------------------------------

@app.route('/api/gallery', methods=['GET'])
def get_gallery():
    """Metadata only: images are loaded separately (and cached) via /api/gallery/<id>/image."""
    user = request_user()
    conn = get_db_connection()
    try:
        rows = db_fetchall(
            conn,
            """
            SELECT id, description, author, ts, reactions, comments,
                   (image IS NOT NULL AND image <> '') AS has_image
            FROM gallery
            ORDER BY ts DESC
            """
        )
        result = []
        for r in rows:
            likes, dislikes, mine = reaction_summary(r["reactions"], user)
            result.append({
                "id": r["id"],
                "description": r["description"] or "",
                "author": r["author"] or "Admin",
                "ts": r["ts"],
                "hasImage": bool(r["has_image"]),
                "likes": likes,
                "dislikes": dislikes,
                "myReaction": mine,
                "comments": normalize_comments(r["comments"]),
            })
        return jsonify(result)
    finally:
        conn.close()


@app.route('/api/gallery', methods=['POST'])
def create_gallery_item():
    denied = admin_required()
    if denied:
        return denied
    payload = request.get_json(silent=True) or {}
    item_id = str(payload.get("id") or f"gal_{int(time.time()*1000)}")[:64]
    image = str(payload.get("image") or "")
    description = str(payload.get("description") or "").strip()[:500]
    author = request_user()[:60]
    ts = to_int_or_none(payload.get("ts")) or int(time.time() * 1000)

    if not image.startswith("data:image/") or len(image) > 3_500_000:
        return jsonify({"ok": False, "error": "Invalid or too large image."}), 400

    conn = get_db_connection()
    try:
        db_execute(
            conn,
            """
            INSERT INTO gallery (id, image, description, author, ts, likes, dislikes, comments, reactions)
            VALUES (%s, %s, %s, %s, %s, 0, 0, '[]', '{}')
            ON CONFLICT (id) DO UPDATE SET description = EXCLUDED.description
            """,
            (item_id, image, description, author, ts)
        )
        conn.commit()
        return jsonify({"ok": True, "id": item_id})
    finally:
        conn.close()


@app.route('/api/gallery/<item_id>', methods=['DELETE'])
def delete_gallery_item(item_id):
    denied = admin_required()
    if denied:
        return denied
    conn = get_db_connection()
    try:
        db_execute(conn, "DELETE FROM gallery WHERE id = %s", (item_id,))
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


@app.route('/api/gallery/<item_id>/image', methods=['GET'])
def gallery_image(item_id):
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT image FROM gallery WHERE id = %s", (item_id,))
    finally:
        conn.close()
    if not row or not row["image"]:
        return jsonify({"ok": False, "error": "Not found"}), 404
    return image_response(row["image"])


@app.route('/api/gallery/<item_id>/react', methods=['POST'])
def react_gallery_item(item_id):
    """One reaction per user per image. value: 'like', 'dislike' or '' (remove)."""
    denied = login_required()
    if denied:
        return denied
    user = request_user()
    value = str((request.get_json(silent=True) or {}).get("value") or "")
    conn = get_db_connection()
    try:
        if not user_exists(conn, user):
            return jsonify({"ok": False, "error": "Prijavite se da biste reagovali."}), 403
        row = db_fetchone(conn, "SELECT reactions FROM gallery WHERE id = %s FOR UPDATE", (item_id,))
        if not row:
            return jsonify({"ok": False, "error": "Slika nije pronađena."}), 404
        reactions = load_json(row["reactions"], {})
        if value in ("like", "dislike"):
            reactions[user.lower()] = value
        else:
            reactions.pop(user.lower(), None)
        raw = json.dumps(reactions, ensure_ascii=False)
        db_execute(conn, "UPDATE gallery SET reactions = %s WHERE id = %s", (raw, item_id))
        conn.commit()
        likes, dislikes, mine = reaction_summary(raw, user)
        return jsonify({"ok": True, "likes": likes, "dislikes": dislikes, "myReaction": mine})
    finally:
        conn.close()


@app.route('/api/gallery/<item_id>/comments', methods=['POST'])
def add_gallery_comment(item_id):
    denied = login_required()
    if denied:
        return denied
    user = request_user()
    text = str((request.get_json(silent=True) or {}).get("text") or "").strip()[:300]
    if not text:
        return jsonify({"ok": False, "error": "Komentar ne može biti prazan."}), 400
    conn = get_db_connection()
    try:
        if not user_exists(conn, user):
            return jsonify({"ok": False, "error": "Prijavite se da biste komentarisali."}), 403
        row = db_fetchone(conn, "SELECT comments FROM gallery WHERE id = %s FOR UPDATE", (item_id,))
        if not row:
            return jsonify({"ok": False, "error": "Slika nije pronađena."}), 404
        comments = normalize_comments(row["comments"])
        if len(comments) >= 500:
            return jsonify({"ok": False, "error": "Previše komentara."}), 400
        comment = {
            "id": f"c_{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}",
            "user": user,
            "text": text,
            "ts": int(time.time() * 1000),
        }
        comments.append(comment)
        db_execute(conn, "UPDATE gallery SET comments = %s WHERE id = %s",
                   (json.dumps(comments, ensure_ascii=False), item_id))
        conn.commit()
        return jsonify({"ok": True, "comment": comment})
    finally:
        conn.close()


@app.route('/api/gallery/<item_id>/comments/<comment_id>', methods=['DELETE'])
def delete_gallery_comment(item_id, comment_id):
    denied = login_required()
    if denied:
        return denied
    user = request_user()
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT comments FROM gallery WHERE id = %s FOR UPDATE", (item_id,))
        if not row:
            return jsonify({"ok": False, "error": "Slika nije pronađena."}), 404
        comments = normalize_comments(row["comments"])
        target = next((c for c in comments if c["id"] == comment_id), None)
        if not target:
            return jsonify({"ok": True})
        if not (is_admin_request() or (user and target["user"].lower() == user.lower())):
            return jsonify({"ok": False, "error": "Not allowed"}), 403
        comments = [c for c in comments if c["id"] != comment_id]
        db_execute(conn, "UPDATE gallery SET comments = %s WHERE id = %s",
                   (json.dumps(comments, ensure_ascii=False), item_id))
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


CHAT_SELECT = """
    SELECT c.id, c.sender, c.text, c.ts,
           (c.image IS NOT NULL AND c.image <> '') AS has_image,
           (c.audio IS NOT NULL AND c.audio <> '') AS has_audio,
           c.audio_ms, c.reply_to,
           r.sender AS r_sender, LEFT(r.text, 120) AS r_text,
           (r.image IS NOT NULL AND r.image <> '') AS r_image,
           (r.audio IS NOT NULL AND r.audio <> '') AS r_audio
"""


def chat_json(r):
    reply = None
    if r["reply_to"] and r["r_sender"] is not None:
        if r["r_audio"]:
            kind = "voice"
        elif r["r_image"] and not r["r_text"]:
            kind = "image"
        else:
            kind = "text"
        reply = {"id": r["reply_to"], "sender": r["r_sender"], "text": r["r_text"] or "", "kind": kind}
    return {
        "id": r["id"],
        "k": media_key("chat", r["id"]),
        "sender": r["sender"],
        "text": r["text"],
        "ts": r["ts"],
        "hasImage": bool(r["has_image"]),
        "hasAudio": bool(r["has_audio"]),
        "audioMs": r["audio_ms"] or 0,
        "reply": reply,
    }


@app.route('/api/chat', methods=['GET', 'POST'])
def handle_chat():
    denied = login_required()
    if denied:
        return denied
    conn = get_db_connection()
    try:
        if request.method == 'POST':
            payload = request.get_json(silent=True) or {}
            msg_id = str(payload.get("id") or f"msg_{int(time.time()*1000)}")[:64]
            sender = request_user()[:60]
            text = str(payload.get("text") or "").strip()[:1000]
            image = str(payload.get("image") or "")
            if image and (not image.startswith("data:image/") or len(image) > 3_500_000):
                image = ""
            audio = str(payload.get("audio") or "")
            if audio and (not audio.startswith("data:audio/") or len(audio) > 1_500_000):
                return jsonify({"ok": False, "error": "Glasovna poruka je predugačka."}), 400
            audio_ms = clean_int(payload.get("audioMs"), 0, 120000) if audio else None
            reply_to = str(payload.get("replyTo") or "")[:64] or None
            if not text and not image and not audio:
                return jsonify({"ok": False, "error": "Poruka ne može biti prazna."}), 400

            # Vrijeme postavlja server (satovi korisnika se razlikuju). Ponovni pokusaj ne pravi duplikat.
            now = int(time.time() * 1000)
            db_execute(
                conn,
                """
                INSERT INTO chat_messages (id, sender, text, image, audio, audio_ms, reply_to, ts)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (id) DO NOTHING
                """,
                (msg_id, sender, text, image or None, audio or None, audio_ms, reply_to, now)
            )
            row = db_fetchone(conn, "SELECT ts FROM chat_messages WHERE id = %s", (msg_id,))
            try:
                db_execute(conn, "DELETE FROM chat_typing WHERE LOWER(username) = LOWER(%s)", (sender,))
            except Exception:
                pass
            conn.commit()
            return jsonify({"ok": True, "id": msg_id, "ts": row["ts"] if row else now})

        since = to_int_or_none(request.args.get("since"))
        if since is not None:
            # samo novije poruke (brzo osvjezavanje)
            rows = db_fetchall(
                conn,
                CHAT_SELECT + """
                FROM chat_messages c
                LEFT JOIN chat_messages r ON r.id = c.reply_to
                WHERE c.ts >= %s
                ORDER BY c.ts ASC, c.id ASC
                LIMIT 200
                """,
                (since,)
            )
        else:
            # zadnjih 100 poruka, od starijih prema novijim (slike i zvuk se ne šalju ovdje)
            rows = db_fetchall(
                conn,
                CHAT_SELECT + """
                FROM (
                    SELECT id, sender, text, image, audio, audio_ms, reply_to, ts
                    FROM chat_messages
                    ORDER BY ts DESC
                    LIMIT 100
                ) c
                LEFT JOIN chat_messages r ON r.id = c.reply_to
                ORDER BY c.ts ASC, c.id ASC
                """
            )
        return jsonify([chat_json(r) for r in rows])
    finally:
        conn.close()


# Dnevni podsjetnik: vanjski "cron" servis (npr. cron-job.org) svaki dan u isto vrijeme otvori ovaj link.
# U Renderu postavite CRON_KEY (tajna) i po zelji REMINDER_TEXT.
CRON_KEY = os.getenv("CRON_KEY", "").strip()
REMINDER_TEXT = os.getenv("REMINDER_TEXT", "Provjeri ima li trening danas!").strip() or "Provjeri ima li trening danas!"
_reminder_lock = threading.Lock()
_last_reminder_ts = 0.0


@app.route('/api/cron/daily-reminder', methods=['GET', 'POST'])
def cron_daily_reminder():
    global _last_reminder_ts
    if not CRON_KEY:
        return jsonify({"ok": False, "error": "CRON_KEY nije postavljen na serveru."}), 403
    given = (request.args.get("key") or request.headers.get("X-Cron-Key") or "").strip()
    if not hmac.compare_digest(given.encode("utf-8"), CRON_KEY.encode("utf-8")):
        return jsonify({"ok": False, "error": "Neispravan kljuc."}), 403
    with _reminder_lock:
        now = time.time()
        if now - _last_reminder_ts < 600:  # zastita od dvostrukog slanja (10 min)
            return jsonify({"ok": True, "skipped": True})
        _last_reminder_ts = now
    send_push_async(CLUB_NAME_PUSH, REMINDER_TEXT, ttl=REMINDER_TTL_SECONDS)
    return jsonify({"ok": True, "sent": REMINDER_TEXT})


# ---------------------------------------------------------------------------
# Redovnost (evidencija dolazaka na treninge)
# ---------------------------------------------------------------------------

ATTENDANCE_STATUSES = ("present", "absent", "optional")


def clean_attendance_entries(value):
    if not isinstance(value, list):
        return []
    out = []
    seen = set()
    for item in value[:150]:
        if not isinstance(item, dict):
            continue
        name = clean_text(" ".join(str(item.get("name") or "").split()), 80)
        key = player_key(name)
        if not name or key in seen:
            continue
        seen.add(key)
        status = item.get("status")
        out.append({
            "name": name,
            "status": status if status in ATTENDANCE_STATUSES else "absent",
            "guest": bool(item.get("guest")),
        })
    return out


@app.route('/api/attendance', methods=['GET', 'POST'])
def handle_attendance():
    denied = login_required()
    if denied:
        return denied
    if request.method == 'POST':
        denied = admin_required()
        if denied:
            return denied
    conn = get_db_connection()
    try:
        if request.method == 'POST':
            payload = request.get_json(silent=True) or {}
            day = str(payload.get("day") or "").strip()
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
                return jsonify({"ok": False, "error": "Datum treninga nije ispravan."}), 400
            item_id = clean_text(str(payload.get("id") or f"att_{int(time.time() * 1000)}"), 80)
            label = clean_text(payload.get("label") or "", 60)
            generation = clean_text(payload.get("generation") or "", 30)
            entries = clean_attendance_entries(payload.get("entries"))
            ts = int(payload.get("ts") or time.time() * 1000)
            db_execute(
                conn,
                """
                INSERT INTO attendance (id, day, label, generation, entries, created_by, ts)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (id) DO UPDATE SET
                    day = EXCLUDED.day,
                    label = EXCLUDED.label,
                    generation = EXCLUDED.generation,
                    entries = EXCLUDED.entries
                """,
                (item_id, day, label, generation, json.dumps(entries, ensure_ascii=False), request_user()[:60], ts)
            )
            conn.commit()
            return jsonify({"ok": True, "id": item_id})

        rows = db_fetchall(
            conn,
            "SELECT id, day, label, generation, entries, ts FROM attendance ORDER BY day DESC, ts ASC LIMIT 1500"
        )
        return jsonify([
            {
                "id": r["id"],
                "day": r["day"],
                "label": r["label"] or "",
                "generation": r["generation"] or "",
                "entries": load_json(r["entries"], []),
                "ts": r["ts"],
            }
            for r in rows
        ])
    finally:
        conn.close()


@app.route('/api/attendance/<item_id>', methods=['DELETE'])
def delete_attendance(item_id):
    denied = admin_required()
    if denied:
        return denied
    conn = get_db_connection()
    try:
        db_execute(conn, "DELETE FROM attendance WHERE id = %s", (item_id,))
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


# Ugradjeni dnevni podsjetnik (ne treba vanjski cron ako server stalno radi, npr. uz UptimeRobot).
# U Renderu postavite REMINDER_TIME, npr. 08:00 (vrijeme u Sarajevu). Prazno = iskljuceno.
REMINDER_TIME = os.getenv("REMINDER_TIME", "").strip()
# Podsjetnik vrijedi samo nekoliko sati: ako telefon bude "uspavan", ne stize sutradan kao zastarjela poruka.
REMINDER_TTL_SECONDS = 6 * 3600


def _sarajevo_now():
    from datetime import datetime, timedelta, timezone
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("Europe/Sarajevo"))
    except Exception:  # noqa: BLE001 - rezerva ako nema tzdata: CET/CEST po pravilu EU
        utc = datetime.now(timezone.utc)

        def last_sunday(year, month):
            d = datetime(year, month, 31, 1, 0, tzinfo=timezone.utc)
            return d - timedelta(days=(d.weekday() + 1) % 7)

        offset = 2 if last_sunday(utc.year, 3) <= utc < last_sunday(utc.year, 10) else 1
        return utc + timedelta(hours=offset)


def _reminder_loop():
    try:
        hh, mm = [int(x) for x in REMINDER_TIME.split(":")[:2]]
        if not (0 <= hh < 24 and 0 <= mm < 60):
            raise ValueError("izvan raspona")
    except Exception:  # noqa: BLE001
        log.warning("REMINDER_TIME mora biti u obliku HH:MM (npr. 08:00); podsjetnik nije ukljucen.")
        return
    target = hh * 60 + mm
    log.info("Dnevni podsjetnik ukljucen: svaki dan u %02d:%02d (Sarajevo).", hh, mm)
    done_day = None
    while True:
        try:
            now = _sarajevo_now()
            day = now.strftime("%Y-%m-%d")
            minutes = now.hour * 60 + now.minute
            # salje se samo u prozoru od 2 sata nakon zadanog vremena (nikad prekasno nakon restarta)
            if day != done_day and target <= minutes < target + 120:
                conn = get_db_connection()
                try:
                    db_execute(conn, "CREATE TABLE IF NOT EXISTS reminder_log (day TEXT PRIMARY KEY, ts BIGINT NOT NULL)")
                    row = db_fetchone(
                        conn,
                        "INSERT INTO reminder_log (day, ts) VALUES (%s, %s) ON CONFLICT (day) DO NOTHING RETURNING day",
                        (day, int(time.time() * 1000))
                    )
                    conn.commit()
                finally:
                    conn.close()
                done_day = day
                if row:  # samo jedan proces/instanca uspije upisati dan, pa nema duplih poruka
                    send_push_async(CLUB_NAME_PUSH, REMINDER_TEXT, ttl=REMINDER_TTL_SECONDS)
                    log.info("Dnevni podsjetnik poslan (%s).", day)
        except Exception as exc:  # noqa: BLE001
            log.warning("Dnevni podsjetnik: %s", exc)
        time.sleep(30)


TYPING_TTL_MS = 5000


@app.route('/api/chat/typing', methods=['GET', 'POST'])
def chat_typing():
    """POST: javlja da korisnik pise (ili da je prestao: {"typing": false}).
    GET: vraca imena ostalih korisnika koji pisu u zadnjih nekoliko sekundi."""
    denied = login_required()
    if denied:
        return denied
    me = request_user()
    now = int(time.time() * 1000)
    conn = get_db_connection()
    try:
        if request.method == 'POST':
            payload = request.get_json(silent=True) or {}
            if payload.get("typing", True):
                db_execute(
                    conn,
                    """
                    INSERT INTO chat_typing (username, ts) VALUES (%s, %s)
                    ON CONFLICT (username) DO UPDATE SET ts = EXCLUDED.ts
                    """,
                    (me[:60], now)
                )
                db_execute(conn, "DELETE FROM chat_typing WHERE ts < %s", (now - 60000,))
            else:
                db_execute(conn, "DELETE FROM chat_typing WHERE username = %s", (me[:60],))
            conn.commit()
            return jsonify({"ok": True})

        rows = db_fetchall(
            conn,
            "SELECT username FROM chat_typing WHERE ts >= %s AND LOWER(username) <> LOWER(%s) ORDER BY ts ASC LIMIT 5",
            (now - TYPING_TTL_MS, me)
        )
        return jsonify({"typing": [r["username"] for r in rows]})
    finally:
        conn.close()


@app.route('/api/chat/<msg_id>/audio', methods=['GET'])
def chat_audio(msg_id):
    """Voice message as a real audio file (supports Range requests, needed by Safari/iOS)."""
    if not media_allowed("chat", msg_id):
        return jsonify({"ok": False, "error": "Not allowed"}), 403
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT audio FROM chat_messages WHERE id = %s", (msg_id,))
    finally:
        conn.close()
    if not row or not row["audio"]:
        return jsonify({"ok": False, "error": "Not found"}), 404
    try:
        header, b64 = row["audio"].split(",", 1)
        mimetype = header[5:].split(";")[0] or "audio/webm"
        data = base64.b64decode(b64)
    except (ValueError, binascii.Error):
        return jsonify({"ok": False, "error": "Bad audio"}), 500
    return send_file(io.BytesIO(data), mimetype=mimetype, conditional=True, max_age=31536000)


@app.route('/api/chat/<msg_id>/image', methods=['GET'])
def chat_image(msg_id):
    """Serves a chat image as a real image file so the browser can cache it."""
    if not media_allowed("chat", msg_id):
        return jsonify({"ok": False, "error": "Not allowed"}), 403
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT image FROM chat_messages WHERE id = %s", (msg_id,))
    finally:
        conn.close()
    if not row or not row["image"]:
        return jsonify({"ok": False, "error": "Not found"}), 404
    try:
        header, b64 = row["image"].split(",", 1)
        mimetype = header[5:].split(";")[0] or "image/jpeg"
        data = base64.b64decode(b64)
    except (ValueError, binascii.Error):
        return jsonify({"ok": False, "error": "Bad image"}), 500
    resp = Response(data, mimetype=mimetype)
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp


# ---------------------------------------------------------------------------
# Matches (restored) - used by matches.html
# ---------------------------------------------------------------------------

@app.route('/api/matches', methods=['GET'])
def get_matches():
    conn = get_db_connection()
    try:
        rows = db_fetchall(
            conn,
            """
            SELECT id, opponent, datetime, location, competition, generation,
                   played, home_score, away_score, details, tournament, friendly
            FROM club_matches
            ORDER BY datetime ASC
            """
        )

        def parse_details(raw):
            try:
                return json.loads(raw) if raw else {}
            except (TypeError, ValueError):
                return {}

        return jsonify([
            {
                "id": r["id"],
                "opponent": r["opponent"],
                "datetime": r["datetime"],
                "location": r["location"],
                "competition": r["competition"] or "",
                "generation": r["generation"] or "",
                "played": bool(r["played"]),
                "homeScore": r["home_score"],
                "awayScore": r["away_score"],
                "details": parse_details(r["details"]),
                "tournament": r["tournament"] or "",
                "friendly": bool(r["friendly"]),
            }
            for r in rows
        ])
    finally:
        conn.close()


@app.route('/api/matches', methods=['POST'])
def save_matches():
    """Admin only. Accepts one match (dict) or several (list) and upserts them.
    Nothing is ever deleted here - use DELETE /api/matches/<id> for that."""
    denied = admin_required()
    if denied:
        return denied

    payload = request.get_json(silent=True)
    items = payload if isinstance(payload, list) else [payload]

    rows = [normalize_match(item) for item in items]
    if not rows or any(r is None for r in rows):
        return jsonify({"ok": False, "error": "Each match needs an opponent and a date/time."}), 400

    conn = get_db_connection()
    try:
        for row in rows:
            db_execute(conn, UPSERT_MATCH_SQL, row)
        conn.commit()
        return jsonify({"ok": True, "saved": len(rows)})
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Termini treninga (čita svako, mijenja samo admin)
# ---------------------------------------------------------------------------
@app.route('/api/termini', methods=['GET'])
def get_termini():
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT value FROM club_settings WHERE key = %s", ("termini",))
    finally:
        conn.close()
    # rows = None znači da admin još ništa nije spremio (stranica pokazuje početne termine)
    return jsonify({"rows": (load_json(row["value"], []) or None) if row else None})


@app.route('/api/termini', methods=['POST'])
def set_termini():
    denied = admin_required()
    if denied:
        return denied
    data = (request.get_json(silent=True) or {}).get("rows")
    if not isinstance(data, list) or not 1 <= len(data) <= 14 or not all(isinstance(r, dict) for r in data):
        return jsonify({"ok": False, "error": "Termini nisu ispravni."}), 400
    rows = [{k: clean_text(r.get(k), 200) for k in ("day", "seniors", "youth")} for r in data]
    conn = get_db_connection()
    try:
        db_execute(
            conn,
            """
            INSERT INTO club_settings (key, value) VALUES (%s, %s)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
            """,
            ("termini", json.dumps(rows, ensure_ascii=False))
        )
        conn.commit()
    finally:
        conn.close()
    return jsonify({"ok": True, "rows": rows})


@app.route('/api/countdown', methods=['GET'])
def get_countdown_setting():
    """Koju utakmicu prikazuje odbrojavanje (matchId) ili None = automatski najbliža."""
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT value FROM club_settings WHERE key = %s", ("countdown_match",))
        match_id = (row["value"] if row else None) or None
        return jsonify({"matchId": match_id})
    finally:
        conn.close()


@app.route('/api/countdown', methods=['POST'])
def set_countdown_setting():
    denied = admin_required()
    if denied:
        return denied
    data = request.get_json(silent=True) or {}
    match_id = str(data.get("matchId") or "").strip()[:80]
    conn = get_db_connection()
    try:
        db_execute(
            conn,
            """
            INSERT INTO club_settings (key, value) VALUES (%s, %s)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
            """,
            ("countdown_match", match_id)
        )
        conn.commit()
        return jsonify({"ok": True, "matchId": match_id or None})
    finally:
        conn.close()


@app.route('/api/matches/<match_id>', methods=['DELETE'])
def delete_match(match_id):
    denied = admin_required()
    if denied:
        return denied
    conn = get_db_connection()
    try:
        db_execute(conn, "DELETE FROM club_matches WHERE id = %s", (match_id,))
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Teams / badges (restored) - used by matches.html
# ---------------------------------------------------------------------------

@app.route('/api/teams', methods=['GET'])
def get_teams():
    conn = get_db_connection()
    try:
        if request.args.get("compact"):
            # Samo oznaka verzije grba (kratki hash) umjesto cijele slike: odgovor je mali, a slike se
            # preuzimaju zasebno preko /api/teams/badge i preglednik ih pamti.
            rows = db_fetchall(
                conn,
                """
                SELECT name,
                       CASE WHEN badge IS NULL OR badge = '' THEN NULL
                            ELSE substr(md5(badge), 1, 8) END AS v
                FROM club_teams ORDER BY name ASC
                """
            )
            return jsonify({r["name"]: r["v"] for r in rows})
        # Stari oblik (cijele slike u odgovoru) ostaje za stare verzije sajta koje preglednik jos pamti.
        rows = db_fetchall(conn, "SELECT name, badge FROM club_teams ORDER BY name ASC")
        return jsonify({r["name"]: r["badge"] for r in rows})
    finally:
        conn.close()


_BADGE_CACHE = {}  # (ime, verzija) -> (mimetype, bajtovi); da ista slika ne ide svaki put u bazu


@app.route('/api/teams/badge', methods=['GET'])
def team_badge():
    name = str(request.args.get("name", "")).strip()[:200]
    version = str(request.args.get("v", "")).strip()[:16]
    if not name:
        return jsonify({"ok": False, "error": "Missing name"}), 404

    hit = _BADGE_CACHE.get((name, version)) if version else None
    if hit is None:
        conn = get_db_connection()
        try:
            row = db_fetchone(conn, "SELECT badge FROM club_teams WHERE name = %s", (name,))
        finally:
            conn.close()
        badge = row["badge"] if row else None
        if not badge:
            return jsonify({"ok": False, "error": "No badge"}), 404
        try:
            header, b64 = badge.split(",", 1)
            mimetype = header[5:].split(";")[0] or "image/png"
            data = base64.b64decode(b64)
        except (ValueError, binascii.Error):
            return jsonify({"ok": False, "error": "Bad image"}), 404
        if not data:
            return jsonify({"ok": False, "error": "Bad image"}), 404
        actual = hashlib.md5(badge.encode("utf-8")).hexdigest()[:8]
        if len(_BADGE_CACHE) > 300:
            _BADGE_CACHE.clear()
        _BADGE_CACHE[(name, actual)] = (mimetype, data)
        hit = (mimetype, data)
        immutable = (actual == version)
    else:
        immutable = True

    resp = Response(hit[1], mimetype=hit[0])
    # Ako je klijent trazio staru verziju grba, ne pamtimo trajno
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable" if immutable else "no-cache"
    return resp


@app.route('/api/teams', methods=['POST'])
def save_teams():
    """Admin only. Body: {"Team name": "<badge data URL>", ...}. Upserts only the given teams."""
    denied = admin_required()
    if denied:
        return denied

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"ok": False, "error": "Expected an object of {teamName: badge}."}), 400

    conn = get_db_connection()
    try:
        saved = 0
        for name, badge in payload.items():
            name = str(name).strip()
            if not name:
                continue
            db_execute(
                conn,
                """
                INSERT INTO club_teams (name, badge) VALUES (%s, %s)
                ON CONFLICT (name) DO UPDATE SET badge = EXCLUDED.badge
                """,
                (name, str(badge) if badge else None)
            )
            saved += 1
        conn.commit()
        return jsonify({"ok": True, "saved": saved})
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Users (avatars)
# ---------------------------------------------------------------------------

@app.route('/api/users/<username>', methods=['GET'])
def get_user(username):
    """Small JSON only. The picture itself is served (and cached) by /api/avatar."""
    conn = get_db_connection()
    try:
        row = db_fetchone(
            conn,
            """
            SELECT username,
                   (profile_image IS NOT NULL AND profile_image <> '') AS has_avatar,
                   COALESCE(avatar_v, 0) AS avatar_v
            FROM users WHERE LOWER(username) = LOWER(%s)
            """,
            (username,)
        )
        if not row:
            return jsonify({"ok": False, "error": "User not found"}), 404
        return jsonify({
            "ok": True,
            "username": row["username"],
            "hasAvatar": bool(row["has_avatar"]),
            "avatarV": row["avatar_v"],
        })
    finally:
        conn.close()


@app.route('/api/avatar', methods=['GET'])
def get_avatar():
    name = str(request.args.get("name", "")).strip()
    conn = get_db_connection()
    try:
        row = db_fetchone(
            conn,
            "SELECT profile_image FROM users WHERE LOWER(username) = LOWER(%s)",
            (name,)
        )
    finally:
        conn.close()
    image = row["profile_image"] if row else ""
    if not image or not image.startswith("data:"):
        return jsonify({"ok": False, "error": "Not found"}), 404
    # ?v= se mijenja kad korisnik promijeni sliku, pa preglednik smije dugo pamtiti sliku
    return image_response(image)


@app.route('/api/users/<username>/avatar', methods=['PUT'])
def update_avatar(username):
    denied = login_required()
    if denied:
        return denied
    # Svako smije mijenjati samo svoju sliku
    if request_user().lower() != username.strip().lower():
        return jsonify({"ok": False, "error": "Not allowed"}), 403
    data = request.get_json(silent=True) or {}
    avatar = str(data.get("avatar") or "").strip()
    if avatar and not avatar.startswith("data:image/"):
        return jsonify({"ok": False, "error": "Invalid image"}), 400
    if len(avatar) > 1_500_000:
        return jsonify({"ok": False, "error": "Image is too large."}), 400

    version = int(time.time() * 1000)
    conn = get_db_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE users SET profile_image = %s, avatar_v = %s WHERE LOWER(username) = LOWER(%s)",
                (avatar or None, version, username)
            )
            updated = cur.rowcount
        conn.commit()
        if updated == 0:
            return jsonify({"ok": False, "error": "User not found"}), 404
        return jsonify({"ok": True, "v": version})
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Players: photo (optional), positions and generations (admin only to change)
# ---------------------------------------------------------------------------

def player_key(name):
    return " ".join(str(name or "").split()).lower()


def clean_str_list(value, max_items=8, max_len=40):
    if not isinstance(value, list):
        return []
    out = []
    for item in value[:max_items]:
        text = clean_text(item, max_len)
        if text and text not in out:
            out.append(text)
    return out


STANDINGS_GENERATIONS = ["2010/11", "2012/13", "2014/15", "Mini Rukomet"]


@app.route('/api/standings', methods=['GET'])
def list_standings():
    """Metadata za sve generacije (bez slike); slika se ucitava preko /api/standings/image."""
    conn = get_db_connection()
    try:
        rows = db_fetchall(
            conn,
            "SELECT generation, title, updated, goals_for, goals_against, (image IS NOT NULL AND image <> '') AS has_image FROM club_standings"
        )
    finally:
        conn.close()
    by_gen = {r["generation"]: r for r in rows}
    result = []
    for gen in STANDINGS_GENERATIONS:
        r = by_gen.get(gen)
        result.append({
            "generation": gen,
            "title": (r["title"] or "") if r else "",
            "updated": int(r["updated"]) if r and r["updated"] else 0,
            "hasImage": bool(r and r["has_image"]),
            "goalsFor": r["goals_for"] if r and r["goals_for"] is not None else None,
            "goalsAgainst": r["goals_against"] if r and r["goals_against"] is not None else None,
        })
    return jsonify(result)


@app.route('/api/standings/image', methods=['GET'])
def get_standings_image():
    gen = str(request.args.get("generation") or "").strip()
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT image FROM club_standings WHERE generation = %s", (gen,))
    finally:
        conn.close()
    if not row or not row["image"]:
        return jsonify({"ok": False, "error": "Not found"}), 404
    return image_response(row["image"])


@app.route('/api/standings', methods=['POST'])
def set_standings():
    denied = admin_required()
    if denied:
        return denied
    data = request.get_json(silent=True) or {}
    gen = str(data.get("generation") or "").strip()
    title = clean_text(" ".join(str(data.get("title") or "").split()), 120)
    image = str(data.get("image") or "")
    if gen not in STANDINGS_GENERATIONS:
        return jsonify({"ok": False, "error": "Unknown generation."}), 400
    if image and (not image.startswith("data:image/") or len(image) > 3_500_000):
        return jsonify({"ok": False, "error": "Invalid or too large image."}), 400

    conn = get_db_connection()
    try:
        existing = db_fetchone(conn, "SELECT image FROM club_standings WHERE generation = %s", (gen,))
        has_old = bool(existing and existing["image"])
        if not image and not has_old:
            return jsonify({"ok": False, "error": "Image is required."}), 400
        now = int(time.time() * 1000)
        if image:
            db_execute(
                conn,
                """
                INSERT INTO club_standings (generation, title, image, updated)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (generation) DO UPDATE SET
                    title = EXCLUDED.title,
                    image = EXCLUDED.image,
                    updated = EXCLUDED.updated
                """,
                (gen, title, image, now)
            )
        else:
            # samo naslov (npr. ispravka "nakon 10. kola"); slika ostaje ista
            db_execute(
                conn,
                "UPDATE club_standings SET title = %s WHERE generation = %s",
                (title, gen)
            )
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


@app.route('/api/standings/goals', methods=['POST'])
def set_standings_goals():
    """Admin: ukupno zabijenih i primljenih golova generacije (ne dira sliku tabele)."""
    denied = admin_required()
    if denied:
        return denied
    data = request.get_json(silent=True) or {}
    gen = str(data.get("generation") or "").strip()
    if gen not in STANDINGS_GENERATIONS:
        return jsonify({"ok": False, "error": "Unknown generation."}), 400
    goals_for = clean_int(data.get("goalsFor"), 0, 9999)
    goals_against = clean_int(data.get("goalsAgainst"), 0, 9999)

    conn = get_db_connection()
    try:
        db_execute(
            conn,
            """
            INSERT INTO club_standings (generation, title, image, updated, goals_for, goals_against)
            VALUES (%s, '', NULL, 0, %s, %s)
            ON CONFLICT (generation) DO UPDATE SET
                goals_for = EXCLUDED.goals_for,
                goals_against = EXCLUDED.goals_against
            """,
            (gen, goals_for, goals_against)
        )
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


@app.route('/api/standings', methods=['DELETE'])
def delete_standings():
    denied = admin_required()
    if denied:
        return denied
    gen = str(request.args.get("generation") or "").strip()
    conn = get_db_connection()
    try:
        db_execute(
            conn,
            "UPDATE club_standings SET image = NULL, title = '', updated = 0 WHERE generation = %s",
            (gen,)
        )
        db_execute(
            conn,
            "DELETE FROM club_standings WHERE generation = %s AND goals_for IS NULL AND goals_against IS NULL",
            (gen,)
        )
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


@app.route('/api/players', methods=['GET'])
def list_players():
    """Only metadata (no photo data) so the list stays small and fast."""
    denied = login_required()
    if denied:
        return denied
    conn = get_db_connection()
    try:
        rows = db_fetchall(
            conn,
            """
            SELECT name_key, name, (photo IS NOT NULL AND photo <> '') AS has_photo, updated,
                   positions, generations
            FROM club_players
            """
        )
        return jsonify({
            r["name_key"]: {
                "name": r["name"],
                "k": media_key("player", r["name_key"]),
                "hasPhoto": bool(r["has_photo"]),
                "updated": r["updated"],
                "positions": load_json(r["positions"], []),
                "generations": load_json(r["generations"], []),
            }
            for r in rows
        })
    finally:
        conn.close()


@app.route('/api/players/photo', methods=['GET'])
def get_player_photo():
    key = player_key(request.args.get("name"))
    if not media_allowed("player", key):
        return jsonify({"ok": False, "error": "Not allowed"}), 403
    conn = get_db_connection()
    try:
        row = db_fetchone(conn, "SELECT photo FROM club_players WHERE name_key = %s", (key,))
    finally:
        conn.close()
    if not row or not row["photo"]:
        return jsonify({"ok": False, "error": "Not found"}), 404
    return image_response(row["photo"])


@app.route('/api/players/photo', methods=['POST'])
def set_player_photo():
    denied = admin_required()
    if denied:
        return denied
    data = request.get_json(silent=True) or {}
    name = clean_text(" ".join(str(data.get("name") or "").split()), 80)
    photo = str(data.get("photo") or "")
    if not name:
        return jsonify({"ok": False, "error": "Player name is required."}), 400
    if not photo.startswith("data:image/"):
        return jsonify({"ok": False, "error": "Invalid image."}), 400
    if len(photo) > 2_500_000:
        return jsonify({"ok": False, "error": "Image is too large."}), 400

    conn = get_db_connection()
    try:
        db_execute(
            conn,
            """
            INSERT INTO club_players (name_key, name, photo, updated)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (name_key) DO UPDATE SET
                name = EXCLUDED.name,
                photo = EXCLUDED.photo,
                updated = EXCLUDED.updated
            """,
            (player_key(name), name, photo, int(time.time() * 1000))
        )
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


@app.route('/api/players/photo', methods=['DELETE'])
def delete_player_photo():
    denied = admin_required()
    if denied:
        return denied
    key = player_key(request.args.get("name"))
    conn = get_db_connection()
    try:
        db_execute(
            conn,
            "UPDATE club_players SET photo = NULL, updated = %s WHERE name_key = %s",
            (int(time.time() * 1000), key)
        )
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


@app.route('/api/players/profile', methods=['POST'])
def set_player_profile():
    """Admin: which positions a player plays and for which generations."""
    denied = admin_required()
    if denied:
        return denied
    data = request.get_json(silent=True) or {}
    name = clean_text(" ".join(str(data.get("name") or "").split()), 80)
    if not name:
        return jsonify({"ok": False, "error": "Player name is required."}), 400
    positions = json.dumps(clean_str_list(data.get("positions")), ensure_ascii=False)
    generations = json.dumps(clean_str_list(data.get("generations")), ensure_ascii=False)

    conn = get_db_connection()
    try:
        db_execute(
            conn,
            """
            INSERT INTO club_players (name_key, name, photo, updated, positions, generations)
            VALUES (%s, %s, NULL, 0, %s, %s)
            ON CONFLICT (name_key) DO UPDATE SET
                name = EXCLUDED.name,
                positions = EXCLUDED.positions,
                generations = EXCLUDED.generations
            """,
            (player_key(name), name, positions, generations)
        )
        conn.commit()
        return jsonify({"ok": True})
    finally:
        conn.close()


if REMINDER_TIME:
    threading.Thread(target=_reminder_loop, daemon=True).start()


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    app.run(host='0.0.0.0', port=port)
