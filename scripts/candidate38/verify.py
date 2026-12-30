from pathlib import Path
records={}
for k in 'abc':
 lines=Path('first'+k+'.log').read_text().splitlines()
 assert 'DONE' in lines
 cid=next(l.split()[1] for l in lines if l.startswith('GROUP '))
 want=set()
 for line in lines:
  if line.startswith('GROUPROW '):
   _,mid,text,acks=line.split()
   if text.endswith(k):assert acks=='2'
   row=('group',cid,mid,text)
   want.add(row)
  elif line.startswith('DIRECT '):
   _,other,dcid,mid,text=line.split()
   row=('direct',dcid,mid,text)
   if other==('b' if k=='a' else 'a'):want.add(row)
  else:continue
  assert records.setdefault(text,row)==row
 query=Path('lookup'+k+'.log').read_text().splitlines()
 hits=[tuple(l.split()[1:]) for l in query if l.startswith('HIT ')]
 assert 'SEARCH_DONE' in query and len(hits)==5 and set(hits)==want
 print(k,'2 direct, 3 group matches')
assert len(set(row[2] for row in records.values()))==len(records)==9
print('9 distinct IDs')
