// md5.cjs: many md5sum in a pod on a node of `join --here` and on the tab
const { openTab } = require("./tab.cjs");
(async()=>{ const tab=await openTab({log: process.env.VERBOSE?console.log:undefined}); 
const nodes = process.env.TABONLY ? ["tab-1"] : ["tab-1","node-1"];
if(!process.env.TABONLY){ await tab.type("join --here\r"); await tab.until("kubectl get node node-1 --no-headers",x=>/ Ready /.test(x.out)); }
for(const n of nodes) await tab.sh(`kubectl run p-${n} --image=busybox --restart=Never --overrides='{"spec":{"nodeName":"${n}"}}' -- sh -c 'head -c 8388608 /dev/urandom > /f; echo go; exec sleep 99999'`);
for(const n of nodes){ await tab.until(`kubectl logs p-${n}`,x=>/go/.test(x.out));
 const t=Date.now(); const r=await tab.sh(`kubectl exec p-${n} -- sh -c 'for i in $(seq ${process.env.N??30}); do md5sum /f; done'`,300000);
 const l=r.out.trim().split("\n").map(x=>x.slice(0,8)); const u=[...new Set(l)]; console.log(n,Date.now()-t,"ms",u.length===1?"same":"DIFFERENT",l.map(x=>u.indexOf(x)).join(" ")); }
await tab.close(); process.exit(0)})().catch(e=>{console.log(e);process.exit(1)})
