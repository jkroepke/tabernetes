import sys
p=sys.argv[1]; s=open(p).read()
def r(a,b):
    global s
    assert s.count(a)==1,a
    s=s.replace(a,b)
r('self.addEventListener("fetch", (e) => {\n','self.addEventListener("fetch", (e) => {\n  console.log("fetch " + e.request.destination + " " + new URL(e.request.url).pathname.slice(-40) + " client " + !!e.clientId);\n')
r('    r = await ask(host, msg);','    console.log("ask " + path);\n    r = await ask(host, msg);\n    console.log("answer " + path + " " + r.status + " " + r.error);')
r('  terminals.add(host);\n  return new','  terminals.add(host);\n  console.log("post " + msg.path);\n  return new')
r('  return new Response(content, { status: r.status','  console.log("respond " + path);\n  return new Response(content, { status: r.status')
open(p,'w').write(s)
