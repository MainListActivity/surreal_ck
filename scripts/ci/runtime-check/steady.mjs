import {createServer} from 'node:http';
import {once} from 'node:events';
const server=createServer(async(req,res)=>{
 const n=req.url.slice(1);
 await new Promise(r=>setTimeout(r,Number(n)%5));
 res.setHeader('Content-Type','application/json');
 res.end(JSON.stringify({id:n,payload:'a'.repeat(1000)}));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const url='http://127.0.0.1:'+server.address().port+'/';
let count=0,errors=0;
const start=performance.now();
let next=0;
while(performance.now()-start<1860000){
 await Promise.all(Array.from({length:5},async()=>{
   const n=String(count++);
   try{const response=await fetch(url+n,{signal:AbortSignal.timeout(5000)});const body=await response.json();if(!response.ok||body.id!==n||body.payload.length!==1000)errors++}catch{errors++}
 }));
 const seconds=(performance.now()-start)/1000;
 if(seconds>=next){console.log(Math.floor(seconds),process.pid,count,errors,process.memoryUsage().rss);next+=30}
 await new Promise(r=>setTimeout(r,240));
}
server.close();
console.log('end',performance.now()-start,count,errors,process.memoryUsage().rss)
if (errors || count < 1) process.exitCode=1;
