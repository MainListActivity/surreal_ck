"""One ephemeral TURN host. Read only socket ownership and aggregate UDP header lengths."""
import json
import os
import re
import socket
import struct
import subprocess
import sys
import time

def owned(ports):
    data = subprocess.check_output(['ss','-Huanpe'], text=True)
    result = {}
    for line in data.splitlines():
        if '"turnserver"' not in line:
            continue
        port = line.split()[3].rsplit(':',1)[-1]
        identity = re.search(r'ino:(\d+)',line)
        if port.isdigit() and int(port) in ports and identity:
            result[int(port)] = identity[1]
    return result

def sample(ports, seconds=6):
    if len(ports)!=4 or len(set(ports))!=4 or not all(49160<=n<=49349 for n in ports):
        raise ValueError('unknown allocation')
    before = owned(ports)
    if len(before)!=len(ports):
        raise ValueError('missing server allocation')
    # Linux cooked v2 + minimum IPv4 + UDP header. Never request payload.
    filt='ip and udp and ('+' or '.join('port '+str(n) for n in ports)+')'
    start=time.time()
    proc = subprocess.run(['timeout','-s','INT',str(seconds),'tcpdump','-i','any','-y','LINUX_SLL2',
                           '-n','-s','48','-U','-w','-',filt],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    end=time.time()
    if proc.returncode!=124 or owned(ports)!=before:
        raise ValueError('collector error or allocation changed')
    data=proc.stdout
    if len(data)<24 or struct.unpack_from('<I',data,20)[0]!=276:
        raise ValueError('no SLL2')
    counts=[[0,0] for _ in ports]
    index=24
    while index+16<=len(data):
        length=struct.unpack_from('<I',data,index+8)[0]
        index+=16
        packet=data[index:index+length]
        index+=length
        if len(packet)!=48 or packet[20]!=69 or packet[29]!=socket.IPPROTO_UDP:
            continue
        src,dst,n=struct.unpack_from('!HHH',packet,40)
        for direction,port in enumerate((src,dst)):
            if port in ports:
                counts[ports.index(port)][direction]+=max(0,n-8)
    return dict(start=round(start,3),end=round(end,3),allocations=len(before),bytes=counts)

if __name__=='__main__':
    print(json.dumps(sample(json.load(sys.stdin))))
