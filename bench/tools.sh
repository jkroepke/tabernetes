#!/bin/bash
# tools.sh <tool...>: runs programs of the image of bench/image with one CPU and prints a line
# "T <name> <value> <unit>" for each number. More is better. tests.mjs says which run together.
t() { echo "T $*"; }
# shellcheck disable=SC2016 # $0 is one of awk
mbs='{n=split($0,a,/[ ,]+/); k=0; for(i=1;i<=n;i++) if(a[i]=="MB/s") v[++k]=a[i-1]} END{print "T " p "-compress",v[1],"MB/s"; print "T " p "-decompress",v[2],"MB/s"}'
for tool; do
  case $tool in
  coremark) t coremark "$(/bench/coremark 0 0 0x66 15000 7 1 2000 | awk '/Iterations\/Sec/{print $3}')" it/s ;;
  sysbench)
    t sysbench-cpu "$(sysbench cpu --time=2 run | awk '/events per/{print $4}')" ev/s
    t sysbench-memory "$(sysbench memory --memory-total-size=1000G --time=2 run | awk -F'[( ]+' '/MiB\/sec/{print $4}')" MiB/s
    ;;
  hash) for c in sha256 md5 aes-128-gcm chacha20-poly1305; do openssl speed -seconds 1 -bytes 16384 -mr -evp $c 2>/dev/null | awk -F: -v c=$c '/^\+F:/{print "T openssl-"c,$NF/1e6,"MB/s"}'; done ;;
  sign) openssl speed -seconds 1 -mr rsa2048 ecdsap256 ed25519 2>/dev/null | awk -F: '/^\+F2:/{n="rsa2048"} /^\+F4:/{n="ecdsa-p" $3} /^\+F6:/{n="ed25519"} /^\+F[246]:/{r=/^\+F2:/; print "T openssl-" n "-sign",$(r?4:NF-1),"/s"; print "T openssl-" n "-verify",$(r?5:NF),"/s"}' ;;
  zstd) zstd -q -b3 -i2 /bench/data 2>&1 | grep MB/s | awk -v p=zstd "$mbs" ;;
  lz4) lz4 -b1 -i1 /bench/data 2>&1 | tr '\r' '\n' | grep 'MB/s.*MB/s' | tail -1 | awk -v p=lz4 "$mbs" ;;
  7zip) 7z b -mmt1 -md18 1 | awk '/^18:/{print "T 7zip-compress",$5,"MIPS"; print "T 7zip-decompress",$10,"MIPS"}' ;;
  luajit) luajit -e 'local t=os.clock() local function f(n) if n<2 then return n end return f(n-1)+f(n-2) end for i=1,8 do f(32) end print("T luajit-fib "..8/(os.clock()-t).." 1/s") t=os.clock() local x=0 for i=1,2e8 do x=x+i%7*0.5 end print("T luajit-loop "..4/(os.clock()-t).." 1/s")' ;;
  sqlite)
    TIMEFORMAT=%U
    u=$({ time sqlite3 :memory: "create table t(a integer primary key,b text,c real); with recursive n(i) as (select 1 union all select i+1 from n where i<150000) insert into t select i,'x'||(i*7919%100003),i*0.5 from n; create index u on t(b); select count(*),sum(c) from t where b like 'x1%'; select count(distinct substr(b,1,4)) from t;" >/dev/null; } 2>&1)
    t sqlite "$(awk -v u="$u" 'BEGIN{print 1/u}')" 1/s
    ;;
  redis)
    redis-server --save '' --appendonly no --daemonize yes >/dev/null
    until redis-cli ping >/dev/null 2>&1; do sleep 0.05; done
    redis-benchmark -q -n 60000 -c 20 -t set,get --csv 2>/dev/null | awk -F'"' '/"(SET|GET)/{print "T redis-"tolower($2),$4,"/s"}'
    ;;
  processes) # fork, exec and wait
    s=$EPOCHREALTIME
    for ((i = 0; i < 1000; i++)); do /usr/bin/true; done
    e=$EPOCHREALTIME
    t processes "$(awk -v us=$((${e/./} - ${s/./})) 'BEGIN{print 1000e6/us}')" /s
    ;;
  pipe) # system calls and copies of the kernel
    s=$EPOCHREALTIME
    dd if=/dev/zero bs=4k count=400000 status=none | dd of=/dev/null bs=4k status=none
    e=$EPOCHREALTIME
    t pipe "$(awk -v us=$((${e/./} - ${s/./})) 'BEGIN{print 400000*4096/us}')" MB/s
    ;;
  stress-*) # a method of stress-ng --cpu, bogo operations per second
    t "$tool" "$(stress-ng --cpu 1 --cpu-method "${tool#stress-}" -t 2 --metrics 2>&1 | awk '/ cpu  /{print $9; exit}')" ops/s
    ;;
  cores) t cores-matrixprod "$(stress-ng --cpu 4 --cpu-method matrixprod -t 10 --metrics 2>&1 | awk '/ cpu  /{print $9; exit}')" ops/s ;;
  python) python3 - <<'PY' ;;
import time
def fannkuch(n):
    p=list(range(n)); c=[0]*n; m=0; r=n
    while True:
        while r!=1: c[r-1]=r; r-=1
        q=p[:]; f=0; k=q[0]
        while k: q[:k+1]=q[k::-1]; f+=1; k=q[0]
        m=max(m,f)
        while True:
            if r==n: return m
            t=p[0]; p[:r]=p[1:r+1]; p[r]=t; c[r]-=1
            if c[r]>0: break
            r+=1
def nbody(n):
    b=[[0.,0.,0.,0.,0.,0.,39.47],[4.84,-1.16,-.10,.6,2.8,-.02,.037],[8.34,4.12,-.4,-1.01,1.8,.008,.011],[12.89,-15.11,-.22,1.08,.86,-.01,.0017]]
    P=[(x,y) for i,x in enumerate(b) for y in b[i+1:]]
    for _ in range(n):
        for x,y in P:
            dx=x[0]-y[0];dy=x[1]-y[1];dz=x[2]-y[2]; d=.01*(dx*dx+dy*dy+dz*dz)**-1.5
            m=y[6]*d; x[3]-=dx*m;x[4]-=dy*m;x[5]-=dz*m; m=x[6]*d; y[3]+=dx*m;y[4]+=dy*m;y[5]+=dz*m
        for x in b: x[0]+=.01*x[3];x[1]+=.01*x[4];x[2]+=.01*x[5]
def strings(n):
    d={}
    for i in range(n): k='k%d'%(i%5000); d[k]=d.get(k,0)+len(k)
    return ','.join(sorted(d))
for f,a in ((fannkuch,8),(nbody,20000),(strings,800000)):
    t=time.perf_counter(); f(a); print('T python-'+f.__name__,1/(time.perf_counter()-t),'1/s',flush=True)
PY
  *)
    echo "tools.sh: no tool $tool" >&2
    exit 2
    ;;
  esac
done
