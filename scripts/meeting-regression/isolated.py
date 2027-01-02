"""Loopback-only fixture. Real Svelte, Chrome, LiveKit, coturn and audio. No production secrets."""
import base64
import hashlib
import hmac
import os
import time
import uuid
from datetime import datetime, timezone

import jwt

room = str(uuid.uuid4())
members = []
origin = 'http://127.0.0.1:18796'

def prepare(page, side):
    def handle(route):
        path = route.request.url.split('?')[0]
        method = route.request.method
        if path.endswith('/credentials'):
            now = int(time.time())
            user = str(now+600)+':fixture'+side
            password = base64.b64encode(hmac.digest(os.environ['LOCAL_TURN'].encode(), user.encode(), hashlib.sha1)).decode()
            token = jwt.encode(dict(iss='localfixture',sub=side,exp=now+2400,video=dict(room=room,roomJoin=True,canPublish=True,canSubscribe=True)),os.environ['LOCAL_KEY'],algorithm='HS256')
            value = dict(role='host' if side=='A' else 'speaker',token=token,url='ws://127.0.0.1:18780',
                         leaseExpiresAt=(now+100)*1000,ice=dict(ttlSeconds=600,expiresAt=datetime.fromtimestamp(now+600,timezone.utc).isoformat(),
                         iceServers=[dict(urls=['turn:'+os.environ['LOCAL_IP']+':3478?transport=udp'],username=user,credential=password)]))
        elif path.endswith('/rooms'):
            value = dict(id=room,seats=2,topology='sfu',expiresAt=int(time.time()+1200)*1000)
        elif path.endswith('/participants'):
            if method=='POST':
                value=dict(id='B',memberSubject='fixtureB',name='guest',role='speaker',revoked=False)
                members.append(value)
            else:value=members
        elif path.endswith('/availability'):value=dict(enabled=True,maxSeats=8,transcription=False)
        elif path.endswith('/recording'):value=dict(recording=False,interrupted=False,stopped=False,transcribing=False,consentRequired=False)
        elif path.endswith('/transcript'):value=dict(transcribing=False,latest=0,segments=[])
        else:return route.fulfill(status=204)
        route.fulfill(json=value)
    page.context.grant_permissions(['camera','microphone'],origin=origin)
    page.route('**/api/meeting/sfu/**', handle)
    page.goto(origin+'/e2e/private-meeting-harness.html',timeout=90000)
    page.get_by_test_id('private-meeting').wait_for(timeout=60000)

if __name__=='__main__':
    from pathlib import Path
    base=Path('web/e2e')
    config=base/'private-meeting.vite.config.ts'
    data=config.read_text()
    data='\n'.join(line for line in data.splitlines() if 'if (source === "livekit-client")' not in line)
    config.write_text(data.replace('function loadMemberRows() { return []; }','function loadMemberRows() { return [{subject:"fixtureB",display_name:"合成B-isolated"}]; }'))
    harness=base/'private-meeting-harness.ts'
    harness.write_text(harness.read_text().replace('window.WebSocket = FakeTranscriptSocket as never;', ''))
