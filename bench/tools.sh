#!/bin/bash
# tools.sh <tool...>: runs programs and prints a line "T <name> <value> <unit>" for each number. More is better.
# tests.mjs says which run together, and in which image. start-*: no number, only until the server answers.
t() { echo "T $*"; }
# per_second <name> <count> <unit> <command...>: runs the command, which does something <count> times
per_second() {
  local s=$EPOCHREALTIME e
  "${@:4}" || exit 1
  e=$EPOCHREALTIME
  t "$1" "$(awk -v n="$2" -v us=$((${e/./} - ${s/./})) 'BEGIN{print n*1e6/us}')" "$3"
}
# loop <loop-name> <calls>: sets us, the time it took, and did, the calls
loops=(patches rows product dot rays bodies polynomial largest requantize channels left bytes fixed)
loop() {
  local name=${1#loop-} i s e args=()
  for i in "${!loops[@]}"; do [ "${loops[i]}" != "${name%-fz}" ] || break; done
  [[ $name != *-fz ]] || args=(flush)
  s=$EPOCHREALTIME
  /bench/loops "$i" "$2" "${args[@]}" || exit 1
  e=$EPOCHREALTIME us=$((${e/./} - ${s/./})) did=$2
}
warm=
truths() { for ((i = 0; i < 1000; i++)); do /usr/bin/true; done; }
through_pipe() { dd if=/dev/zero bs=4k count=400000 status=none | dd of=/dev/null bs=4k status=none; }
# one client, one connection
pages() { curl -sf -o /dev/null "http://127.0.0.1/?[1-$1]"; }
start_nginx() {
  /docker-entrypoint.sh nginx >/dev/null 2>&1
  until pages 1; do sleep 0.01; done
}
start_redis() {
  docker-entrypoint.sh redis-server --save '' --daemonize yes >/dev/null
  until redis-cli ping >/dev/null 2>&1; do sleep 0.01; done
}
start_postgres() { # over TCP: the server that sets the database up listens only at its socket
  POSTGRES_HOST_AUTH_METHOD=trust docker-entrypoint.sh postgres >/tmp/log 2>&1 &
  until pg_isready -q -h 127.0.0.1 -U postgres; do sleep 0.01; done
}
start_wordpress() {
  docker-entrypoint.sh apache2-foreground >/tmp/log 2>&1 &
  until curl -sf http://127.0.0.1/ | grep -q 'Post 10'; do sleep 0.01; done
}
# shellcheck disable=SC2016 # $0 is one of awk
mbs='{n=split($0,a,/[ ,]+/); k=0; for(i=1;i<=n;i++) if(a[i]=="MB/s") v[++k]=a[i-1]} END{print "T " p "-compress",v[1],"MB/s"; print "T " p "-decompress",v[2],"MB/s"}'
# a server that answers with JSON, and four clients, after a warm-up
# shellcheck disable=SC2016 # JavaScript
node_requests='
const http = require("http"), rows = Array.from({ length: 50 }, (_, id) => ({ id, name: "user " + id, tags: ["a", "b"], score: id * 1.5 }));
const agent = new http.Agent({ keepAlive: true });
const get = (port, i) => new Promise((ok, no) => http.get({ port, agent, path: "/users?page=" + i }, (r) => {
  let s = ""; r.setEncoding("utf8").on("data", (d) => { s += d; }).on("end", () => ok(JSON.parse(s)));
}).on("error", no));
const server = http.createServer((q, r) => {
  const page = Number(new URL(q.url, "http://x").searchParams.get("page"));
  r.setHeader("content-type", "application/json").end(JSON.stringify({ page, rows: rows.filter((u) => u.id % 7 !== page % 7) }));
}).listen(0, async () => {
  const { port } = server.address();
  const some = (n) => Promise.all([0, 1, 2, 3].map(async () => { for (let i = 0; i < n / 4; i++) await get(port, i); }));
  await some(1000);
  const start = performance.now(); await some(4000);
  console.log("T node-requests", 4000 / (performance.now() - start) * 1000, "/s");
  process.exit(0);
});'
for tool; do
  case $tool in
  coremark) t coremark "$(/bench/coremark 0 0 0x66 15000 7 1 2000 | awk '/Iterations\/Sec/{print $3}')" it/s ;;
  sysbench)
    t sysbench-cpu "$(sysbench cpu --time=1 run | awk '/events per/{print $4}')" ev/s
    t sysbench-memory "$(sysbench memory --memory-total-size=1000G --time=1 run | awk -F'[( ]+' '/MiB\/sec/{print $4}')" MiB/s
    ;;
  hash) for c in sha256 aes-128-gcm aes-256-gcm aes-128-cbc chacha20-poly1305; do openssl speed -seconds 1 -bytes 16384 -mr -evp $c 2>/dev/null | awk -F: -v c=$c '/^\+F:/{print "T openssl-"c,$NF/1e6,"MB/s"}'; done ;;
  sign) openssl speed -seconds 1 -mr rsa2048 ecdsap256 ed25519 2>/dev/null | awk -F: '/^\+F2:/{n="rsa2048"} /^\+F4:/{n="ecdsa-p" $3} /^\+F6:/{n="ed25519"} /^\+F[246]:/{r=/^\+F2:/; print "T openssl-" n "-sign",$(r?4:NF-1),"/s"; print "T openssl-" n "-verify",$(r?5:NF),"/s"}' ;;
  zstd) zstd -q -b3 -i1 /bench/data 2>&1 | grep MB/s | awk -v p=zstd "$mbs" ;;
  lz4) lz4 -b1 -i1 /bench/data 2>&1 | tr '\r' '\n' | grep 'MB/s.*MB/s' | tail -1 | awk -v p=lz4 "$mbs" ;;
  7zip) 7z b -mmt1 -md18 1 | awk '/^18:/{print "T 7zip-compress",$5,"MIPS"; print "T 7zip-decompress",$10,"MIPS"}' ;;
  luajit) luajit -e 'local t=os.clock() local function f(n) if n<2 then return n end return f(n-1)+f(n-2) end for i=1,8 do f(32) end print("T luajit-fib "..8/(os.clock()-t).." 1/s") t=os.clock() local x=0 for i=1,2e8 do x=x+i%7*0.5 end print("T luajit-loop "..4/(os.clock()-t).." 1/s")' ;;
  sqlite)
    TIMEFORMAT=%U
    u=$({ time sqlite3 :memory: "create table t(a integer primary key,b text,c real); with recursive n(i) as (select 1 union all select i+1 from n where i<150000) insert into t select i,'x'||(i*7919%100003),i*0.5 from n; create index u on t(b); select count(*),sum(c) from t where b like 'x1%'; select count(distinct substr(b,1,4)) from t;" >/dev/null; } 2>&1)
    t sqlite "$(awk -v u="$u" 'BEGIN{print 1/u}')" 1/s
    ;;
  processes) per_second processes 1000 /s truths ;; # fork, exec and wait
  pipe) per_second pipe 1638.4 MB/s through_pipe ;; # system calls and copies of the kernel
  loop-*)
    # vm/cpu/test/loops.c, thousands of calls per second; -fz: with flush to zero. The JIT compiles a loop some time after it
    # has started, and one that is not compiled is up to 60 times as slow. So all of them run some times before the first counts.
    # Those with flush to zero are last: after them, the others are only half as fast
    same='^loop-[a-z]+$'
    [[ $tool != *-fz ]] || same='^loop-.*-fz$'
    if [ "$warm" != "$same" ]; then
      warm=$same
      for _ in 1 2 3 4; do
        for l; do [[ ! $l =~ $same ]] || loop "$l" 4000; done
      done
    fi
    loop "$tool" 4000
    loop "$tool" $((4000 * 250000 / us + 1))
    t "$tool" "$(awk -v n="$did" -v us="$us" 'BEGIN{print n*1000/us}')" k/s
    ;;
  stress-*) # a method of stress-ng --cpu, bogo operations per second
    t "$tool" "$(stress-ng --cpu 1 --cpu-method "${tool#stress-}" -t 1 --metrics 2>&1 | awk '/ cpu  /{print $9; exit}')" ops/s
    ;;
  cores-matrixprod) t cores-matrixprod "$(stress-ng --cpu 4 --cpu-method matrixprod -t 3 --metrics 2>&1 | awk '/ cpu  /{print $9; exit}')" ops/s ;;
  python-loops) python3 - <<'PY' ;;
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
  start-nginx) start_nginx ;;
  start-redis) start_redis ;;
  start-postgres) start_postgres ;;
  start-wordpress) start_wordpress ;;
  nginx-requests)
    start_nginx
    per_second nginx-requests 4000 /s pages 4000
    ;;
  wordpress-pages) # the first page of a blog with ten posts
    start_wordpress
    per_second wordpress-pages 10 /s pages 10
    ;;
  redis)
    start_redis
    redis-benchmark -q -n 60000 -c 20 -t set,get --csv 2>/dev/null | awk -F'"' '/"(SET|GET)/{print "T redis-"tolower($2),$4,"/s"}'
    ;;
  postgres)
    start_postgres
    export PGHOST=127.0.0.1 PGUSER=postgres
    pgbench -q -i -s 1 >/dev/null 2>&1
    t postgres-read "$(pgbench -n -S -c 4 -T 2 2>/dev/null | awk '/^tps/{print $3}')" tx/s
    t postgres-write "$(pgbench -n -N -c 4 -T 2 2>/dev/null | awk '/^tps/{print $3}')" tx/s
    ;;
  python-compile) # files of the standard library
    f=(/usr/local/lib/python3.14/{argparse,ast,datetime,decimal,inspect,tarfile,typing,zipfile/__init__}.py /usr/local/lib/python3.14/asyncio/*.py)
    per_second python-compile ${#f[@]} files/s python3 -c 'import sys
for f in sys.argv[1:]: compile(open(f).read(), f, "exec")' "${f[@]}"
    ;;
  node-requests) node -e "$node_requests" ;;
  *)
    echo "tools.sh: no tool $tool" >&2
    exit 2
    ;;
  esac
done
