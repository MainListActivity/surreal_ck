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
sql=backup.snapshot(lambda q:[dict(x) for x in db.execute(q)])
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
