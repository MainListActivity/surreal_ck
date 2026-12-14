#!/usr/bin/env python3
"""Small D1 logical snapshot. No plaintext file, no write-token fallback."""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request

MAX = 32 * 1024 * 1024
SCHEMA = """SELECT type,name,tbl_name,sql FROM sqlite_schema
WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND sql IS NOT NULL"""


def check(ok):
    if not ok:
        raise ValueError("snapshot invariant")


def ident(s):
    check(re.fullmatch(r'[a-zA-Z_][a-zA-Z_0-9]*', s))
    return '"' + s + '"'


def compact(x):
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'))


def compound(parts):
    # D1 allows five terms per compound, including inside each nested SELECT.
    while len(parts) > 5:
        parts = ["SELECT * FROM (" + " UNION ALL ".join(parts[i:i+5]) + ")"
                 for i in range(0, len(parts), 5)]
    return " UNION ALL ".join(parts)


def ddl(rows):
    items = sorted((r["type"], r["name"], r["tbl_name"], r["sql"]) for r in rows)
    check(items and all(t in ('index', 'table', 'trigger', 'view') for t, *_ in items))
    check(not any(re.search(r'CREATE\s+VIRTUAL\s+TABLE|\bGENERATED\b', s, re.I)
                  for *_, s in items))
    return items


def snapshot(query):
    schema = ddl(query(SCHEMA))
    tables = [n for t,n,_,_ in schema if t == 'table']
    check(tables)
    statements = ["SELECT 'ddl' k, json_array(type,name,tbl_name,sql) v FROM ("+SCHEMA+")"]
    auto = {n for t,n,_,s in schema if t=='table' and re.search(r'\bAUTOINCREMENT\b',s,re.I)}
    if auto:
        statements.append("SELECT 'seq',json_array(name,seq) FROM sqlite_sequence")
    columns = {}
    # Preflight metadata is never trusted for consistency: include and compare
    # the schema again inside the single statement that returns all payloads.
    metadata = query(compound(["SELECT '"+n+"' t,name,hidden,cid FROM pragma_table_xinfo('"+n+"')"
                               for n in tables if ident(n)]))
    for n in tables:
        cols = sorted((r["cid"],r["name"],r["hidden"]) for r in metadata if r["t"]==n)
        check(cols and all(not h for _,_,h in cols))
        columns[n] = [ident(c) for _,c,_ in cols]
        expr = []
        for c in columns[n]:
            # Hex prevents embedded NUL truncation and SQL literal injection.
            expr.append(f"CASE typeof({c}) WHEN 'text' THEN 't'||hex({c}) WHEN 'blob' THEN 'b'||hex({c}) "
                        f"WHEN 'integer' THEN 'i'||{c} WHEN 'null' THEN 'n' END")
        statements += [f"SELECT 'count',json_array('{n}',count(*)) FROM {ident(n)}",
                       f"SELECT 'row',json_array('{n}',"+','.join(expr)+") FROM "+ident(n)]
    sql = compound(statements)
    check(len(sql.encode()) < 99000)
    counts, seq, captures = {}, {}, []
    lines = []
    seen = dict.fromkeys(tables, 0)
    for row in query(sql):
        key, values = row['k'], json.loads(row['v'])
        if key == 'ddl':
            captures.append(tuple(values))
        elif key in ('count','seq'):
            n,num = values
            target = counts if key == 'count' else seq
            check(n in (tables if key == 'count' else auto) and type(num) is int and num>=0 and n not in target)
            target[n] = num
        else:
            n,*cells = values
            check(key=='row' and n in columns and len(cells)==len(columns[n]))
            literals = []
            for value in cells:
                if value=='n':
                    literals.append('NULL')
                elif re.fullmatch(r'i-?[0-9]+',value):
                    literals.append(value[1:])
                else:
                    check(re.fullmatch(r'[tb](?:[A-F0-9]{2})*',value))
                    blob = "X'"+value[1:]+"'"
                    literals.append(blob if value.startswith('b') else "CAST("+blob+" AS TEXT)")
            lines.append("INSERT INTO "+ident(n)+"("+','.join(columns[n])+") VALUES("+','.join(literals)+");")
            seen[n]+=1
    check(counts==seen and sorted(captures)==schema)
    manifest = {"version":1,"counts":counts,"sequence":seq,
                "schema_sha256":hashlib.sha256(compact(schema).encode()).hexdigest()}
    out = ["-- D1-MANIFEST "+compact(manifest), "PRAGMA defer_foreign_keys=ON;"]
    out += [s+";" for t,_,_,s in schema if t=='table']
    out += [s+";" for t,_,_,s in schema if t=='index']
    out += lines
    for n,v in seq.items():
        out += [f"DELETE FROM sqlite_sequence WHERE name='{n}';",
                f"INSERT INTO sqlite_sequence(name,seq) VALUES('{n}',{v});"]
    out += [s+";" for t,_,_,s in schema if t=='view']
    out += [s+";" for t,_,_,s in schema if t=='trigger']
    check(all(len(l.encode())<99000 for l in out))
    result = ('\n'.join(out)+'\n').encode()
    check(len(result)<=MAX)
    return result


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("redirect")


def query_client(account, database, credential):
    check(re.fullmatch('[0-9a-f]{32}',account) and
          re.fullmatch('[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',database))
    with os.fdopen(os.open(credential,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)) as f:
        st=os.fstat(f.fileno())
        check(stat.S_ISREG(st.st_mode) and st.st_uid==os.geteuid() and not st.st_mode & 0o077)
        token=f.read(4096).strip()
    check(token and not re.search(r'\s',token))
    url=f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{database}/query"
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    usage = {"queries": 0, "rows_read": 0}

    def run(sql):
        check(sql.startswith("SELECT ") and len(sql.encode())<99000)
        req=urllib.request.Request(url,compact({'sql':sql}).encode(),
            {'Authorization':'Bearer '+token,'Content-Type':'application/json','Accept-Encoding':'identity'})
        with client.open(req,timeout=35) as f:
            raw=f.read(MAX+1)
            check(f.status==200 and len(raw)<=MAX and int(f.headers.get('Content-Length',len(raw)))==len(raw))
        data=json.loads(raw)
        check(data['success'] is True and not data.get('errors'))
        result,=data['result']
        check(result['success'] is True and result['meta']['rows_written']==0 and isinstance(result['results'],list))
        rows_read = result['meta'].get('rows_read')
        check(type(rows_read) is int and rows_read >= 0)
        usage["queries"] += 1
        usage["rows_read"] += rows_read
        return result['results']
    run.usage = usage
    return run


def seal(data,recipient,output,age_bin='/usr/bin/age'):
    check(os.path.isabs(age_bin))
    check(re.fullmatch('age1([a-z0-9]{58}|pq1[a-z0-9]{1900,2100})',recipient))
    folder=output.parent
    st=folder.lstat()
    check(stat.S_ISDIR(st.st_mode) and st.st_uid==os.geteuid() and not st.st_mode & 0o077)
    with tempfile.NamedTemporaryFile(dir=folder) as f:
        subprocess.run([age_bin,'-r',recipient],input=data,stdout=f,stderr=subprocess.DEVNULL,
                       check=True,timeout=60,env={'PATH':'/usr/bin:/bin'})
        os.fsync(f.fileno())
        f.seek(0)
        encrypted=f.read()
        check(encrypted.startswith(b'age-encryption.org/v1\n') and len(encrypted)>len(data))
        os.link(f.name,output)
    fd=os.open(folder,os.O_RDONLY|os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return {'stage':'encrypted_local_only','bytes':len(encrypted),
            'sha256':hashlib.sha256(encrypted).hexdigest()}


if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--age-bin',default='/usr/bin/age')
    for name in ('account','database','token-file','recipient','output'):
        p.add_argument('--'+name,required=True)
    args=p.parse_args()
    os.umask(0o077)
    def expired(_signum, _frame):
        raise TimeoutError("deadline")
    signal.signal(signal.SIGALRM, expired)
    signal.alarm(180)
    try:
        start = time.monotonic()
        started_at = dt.datetime.now(dt.timezone.utc)
        read = query_client(args.account,args.database,args.token_file)
        data = snapshot(read)
        receipt = seal(data,args.recipient,Path(args.output),args.age_bin)
        print(compact({**receipt, **read.usage,
                       "started_at": started_at.isoformat(timespec="seconds"),
                       "completed_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
                       "elapsed_ms": round((time.monotonic() - start) * 1000)}))
    except Exception:
        sys.exit("d1_snapshot_failed")
    finally:
        signal.alarm(0)
