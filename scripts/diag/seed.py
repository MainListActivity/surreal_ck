import base64,os,urllib.request
A="Basic "+base64.b64encode(b"root:root").decode()
def call(path,body,**h):
    r=urllib.request.Request("http://127.0.0.1:18099"+path,data=body,headers={"Authorization":A,"Accept":"application/json",**h})
    try: return urllib.request.urlopen(r,timeout=300).read()
    except urllib.error.HTTPError as e: return b"FAIL"+e.read()[:300]
M=1048576; X=16777216-1000
call("/sql",b"DEFINE NAMESPACE IF NOT EXISTS main;")
for name,sizes in {"adj57":[int(5.7*M)]*6,"max24":[X]*24,"small":[400]*3000}.items():
    call("/sql",f"USE NS main; DEFINE DATABASE {name}; USE DB {name}; DEFINE TABLE t;".encode())
    buf=[]
    for i,n in enumerate(sizes):
        c=base64.b64encode(os.urandom(48)).decode(); buf.append(f"{{ id: t:{i}, v: '{(c*(n//64+1))[:n]}' }}")
        if n>1000 or len(buf)==500:
            o=call("/import",("OPTION IMPORT;\nINSERT ["+",".join(buf)+"];").encode(),**{"surreal-ns":"main","surreal-db":name}); buf=[]
            assert b'"ERR"' not in o and b"FAIL" not in o,(name,i,o[:300])
print("E2E seeded",flush=True)
