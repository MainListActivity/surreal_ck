"""Optional direct test against a locally supplied fork binary (Linux, loopback, memory only)."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

s = importlib.util.spec_from_file_location("plan",Path(__file__).with_name("claims-retention-plan.py"))
p = importlib.util.module_from_spec(s)
s.loader.exec_module(p)

def basic(user,password):
    return "Basic "+base64.b64encode((user+":"+password).encode()).decode()

def integration(binary):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
    base=f"http://127.0.0.1:{port}"
    pw=secrets.token_hex(20)
    viewer=secrets.token_hex(20)
    env={**os.environ,"SURREAL_USER":"fixture","SURREAL_PASS":pw}
    with tempfile.TemporaryDirectory() as d, subprocess.Popen([binary,"start","--bind",f"127.0.0.1:{port}","memory"],
            cwd=d,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL) as proc:
        try:
            http=urllib.request.build_opener(urllib.request.ProxyHandler({}))
            for i in range(100):
                try:
                    with http.open(base+"/health", timeout=.25): break
                except OSError:
                    time.sleep(.1)
            def sql(q):
                req=urllib.request.Request(base+"/sql", q.encode(), headers={"Authorization":basic("fixture",pw),
                    "Accept":"application/json","Content-Type":"text/plain"})
                with http.open(req,timeout=3) as f: out=json.load(f)
                assert all(v["status"]=="OK" for v in out), "fixture query failed"
                return out
            sql(f"""DEFINE NAMESPACE demo; USE NS demo; DEFINE USER audit ON NAMESPACE PASSWORD "{viewer}" ROLES VIEWER;
            DEFINE DATABASE _system; DEFINE DATABASE ws_example COMMENT 'fixture'; USE DB _system;
            DEFINE TABLE workspace SCHEMALESS; DEFINE TABLE quota_subscription_item SCHEMALESS;
            CREATE workspace:sample SET db_name='ws_example',slug='example',status='active',owner_subject='s',
                provisioning_database_marker='fixture',provisioning_database_id=(INFO FOR NS STRUCTURE).databases[WHERE name='ws_example'][0].id,
                hosted_subscription_ended_at=time::now()-31d,hosted_export_handoff_ref='handoff';
            USE DB ws_example; DEFINE TABLE user SCHEMALESS; CREATE user:sen SET kind="human",subject="s"; DEFINE TABLE claim_submission PERMISSIONS NONE; DEFINE TABLE claim_attachment PERMISSIONS NONE;
            DEFINE TABLE claim_upload_intent PERMISSIONS NONE; CREATE claim_submission:s;
            CREATE claim_attachment:a SET submission_id=claim_submission:s, byte_size=11,
               storage_key='claims/ws_example/s/12345678-1234-4234-9234-123456789abc/synthetic.pdf';""")
            r=p.Reader(base+"/sql","demo",basic("audit",viewer))
            assert len(p.run(r,"ws_example","hosted")["objects"])==1
            sql("""USE NS demo DB _system; DEFINE TABLE test_subject SCHEMALESS; DEFINE TABLE ops_invitation SCHEMALESS;
            DEFINE TABLE user_workspace_index SCHEMALESS;
            CREATE ops_invitation:i SET test_kit_managed=true,idempotency_key='test-kit:fixture',idp_user_id='s',
                status='completed',workspace_slug='example',operator_subject='qa',test_kit_purged_at=time::now();
            CREATE test_subject:u SET subject='s',origin='test-kit:qa',purge_in_progress=true;
            CREATE user_workspace_index:member SET workspace=workspace:sample,subject='s';""")
            assert len(p.run(r,"ws_example","test-kit-purge",{"qa"})["objects"])==1
            sql("""USE NS demo DB _system; UPDATE ops_invitation:i SET status='failed',test_kit_purged_at=NONE,
                test_kit_cancellation_token='fixture-only';""")
            assert len(p.run(r,"ws_example","failed-test-kit",{"qa"})["objects"])==1
            sql("""USE NS demo DB ws_example; CREATE user:other SET kind="human",subject="foreign";""")
            try: p.run(r,"ws_example","failed-test-kit",{"qa"})
            except p.Block as e: assert str(e)=="local_membership_unproven"
            else: raise AssertionError("foreign local membership allowed")
            print("hosted=ok manual=ok failed=ok database_auth=namespace_viewer physical_deletes=0")
        finally:
            proc.terminate()
            try: proc.wait(timeout=3)
            except subprocess.TimeoutExpired: proc.kill()

if __name__=="__main__":
    integration(sys.argv[1])
