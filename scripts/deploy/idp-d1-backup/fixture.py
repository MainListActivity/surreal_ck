#!/usr/bin/env python3
"""Generate a synthetic-only restore fixture; never queries Cloudflare."""
import base64, importlib.util, hashlib, json, pathlib, sqlite3, sys, os
p = pathlib.Path(__file__).resolve().with_name("backup.py")
root = pathlib.Path(os.environ["MA_HONO_ROOT"]).resolve(strict=True)
dest = pathlib.Path(sys.argv[1]).resolve(strict=True)
if dest.stat().st_mode & 0o077:
    raise SystemExit("fixture requires a private destination")
os.umask(0o077)
spec=importlib.util.spec_from_file_location("backup",p)
backup=importlib.util.module_from_spec(spec); spec.loader.exec_module(backup)
db=sqlite3.connect(":memory:"); db.row_factory=sqlite3.Row
for f in sorted((root/"drizzle/migrations").glob("*.sql")): db.executescript(f.read_text())
origin="https://o.idp.example.test"
stamp="2026-12-14T00:00:00.000Z"
enc=lambda b:base64.urlsafe_b64encode(b).decode().rstrip('=')
salt=bytes(range(16))
password="synthetic-recovery-smoke-password"
pw="pbkdf2_sha256$100000$"+enc(salt)+"$"+enc(hashlib.pbkdf2_hmac("sha256",password.encode(),salt,100000))
for k,v in dict(admin_bootstrap_password_hash=pw, admin_whitelist="admin@example.test",management_api_token="synthetic-unused",root_domain="idp.example.test").items(): db.execute("INSERT INTO platform_config VALUES (?,?,?)",(k,v,stamp))
db.execute("INSERT INTO tenants VALUES ('tenant-fixture','drill','Drill','active',?,?)",(stamp,stamp))
db.execute("INSERT INTO tenant_issuers VALUES ('issuer-fixture','tenant-fixture','platform_path',?,NULL,1,'verified',?,?,?)",(origin+"/t/drill",stamp,stamp,stamp))
db.execute("INSERT INTO users(id,tenant_id,email,email_verified,username,display_name,status,created_at,updated_at) VALUES ('user-fixture','tenant-fixture','user@example.test',1,'fixture','Fixture','active',?,?)",(stamp,stamp))
db.execute("INSERT INTO user_password_credentials(id,tenant_id,user_id,password_hash,created_at,updated_at) VALUES ('cred-fixture','tenant-fixture','user-fixture',?,?,?)",(pw,stamp,stamp))
db.execute("""INSERT INTO oidc_clients(id,tenant_id,client_id,client_name,application_type,token_endpoint_auth_method,redirect_uris,grant_types,response_types,created_at,updated_at)
VALUES('client-row','tenant-fixture','client-fixture','Fixture','web','none','["https://app.example.test/callback"]','["authorization_code"]','["code"]',?,?)""",(stamp,stamp))
db.execute("""INSERT INTO client_auth_method_policies(client_id,tenant_id,password_enabled,created_at,updated_at)
VALUES('client-row','tenant-fixture',1,?,?)""",(stamp,stamp))
# For the paired offline drill, accept only a synthetic public JWK and a TOTP ciphertext.
# Never take additional SQL, an existing database, or a supplied private signing key.
paired = len(sys.argv) == 3 and sys.argv[2] == "--paired"
if len(sys.argv) != (3 if paired else 2):
    raise SystemExit("invalid synthetic fixture arguments")
if paired:
    pair = json.load(sys.stdin)
    pub, encrypted = pair["publicJwk"], pair["totpEncrypted"]
    if (set(pub) != {"kty", "alg", "kid", "use", "n", "e"}
            or pub["kid"] != "drill-kid" or pub["alg"] != "RS256"
            or not isinstance(encrypted,str) or not 40 < len(encrypted) < 512):
        raise SystemExit("invalid synthetic material metadata")
    db.execute("""INSERT INTO signing_keys
        (id,tenant_id,kid,alg,kty,public_jwk,private_key_ref,status,activated_at,created_at)
        VALUES ('signer-fixture','tenant-fixture','drill-kid','RS256','RSA',?,
        'signing-keys/tenant-fixture/drill-kid.json','active',?,?)""", (json.dumps(pub),stamp,stamp))
    db.execute("""INSERT INTO totp_credentials
        (id,tenant_id,user_id,secret_encrypted,algorithm,digits,period,last_used_window,enrolled_at,created_at)
        VALUES ('totp-fixture','tenant-fixture','user-fixture',?,'SHA1',6,30,0,?,?)""",
        (encrypted,stamp,stamp))
    db.execute("UPDATE client_auth_method_policies SET mfa_required=1 WHERE client_id='client-row'")
sql=backup.snapshot(lambda q:[dict(x) for x in db.execute(q)])
if paired:
    backup.seal(sql, pair["recipient"], dest/"idp-d1-20000101T000000Z.sql.age", pair["age"])
with (dest/"snapshot.sql").open("xb") as f:
    f.write(sql)
statements = []
statement = ""
for line in sql.decode().splitlines(keepends=True):
    if not statement.strip() and line.lstrip().startswith("--"):
        continue
    statement += line
    if sqlite3.complete_statement(statement):
        statements.append(statement.strip())
        statement = ""
if statement.strip():
    raise SystemExit("invalid fixture SQL")
with (dest/"snapshot-statements.json").open("x") as f:
    json.dump(statements, f)
