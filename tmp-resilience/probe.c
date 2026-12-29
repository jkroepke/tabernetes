// probe server <port>            TCP and UDP echo
// probe client <name>=<ip>:<port>[,udp,ping,hold,new] ...
// Prints one line per event: <realtime ms> <target> <kind> <what> <detail>
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/ip_icmp.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/epoll.h>
#include <time.h>
#include <unistd.h>
static long long ms(int c){struct timespec t;clock_gettime(c,&t);return t.tv_sec*1000LL+t.tv_nsec/1000000;}
static long long now(void){return ms(CLOCK_MONOTONIC);} 
#define LOG(t,k,...) do{printf("%lld %s %s ",ms(CLOCK_REALTIME),t,k);printf(__VA_ARGS__);printf("\n");fflush(stdout);}while(0)
static void nb(int f){fcntl(f,F_SETFL,O_NONBLOCK);} 
static int server(int port){
  struct sockaddr_in a={.sin_family=AF_INET,.sin_port=htons(port)};int one=1;
  int l=socket(AF_INET,SOCK_STREAM,0),u=socket(AF_INET,SOCK_DGRAM,0);
  setsockopt(l,SOL_SOCKET,SO_REUSEADDR,&one,4);
  if(bind(l,(void*)&a,sizeof a)||bind(u,(void*)&a,sizeof a)||listen(l,128)){perror("bind");return 1;}
  nb(l);nb(u);int e=epoll_create1(0);struct epoll_event ev={.events=EPOLLIN,.data.fd=l};epoll_ctl(e,EPOLL_CTL_ADD,l,&ev);ev.data.fd=u;epoll_ctl(e,EPOLL_CTL_ADD,u,&ev);
  static char b[65536];puts("ready");fflush(stdout);
  for(;;){struct epoll_event r[32];int n=epoll_wait(e,r,32,-1);
    for(int i=0;i<n;i++){int f=r[i].data.fd;
      if(f==l){int c;while((c=accept(l,0,0))>=0){nb(c);setsockopt(c,IPPROTO_TCP,TCP_NODELAY,&one,4);ev.data.fd=c;epoll_ctl(e,EPOLL_CTL_ADD,c,&ev);}}
      else if(f==u){struct sockaddr_in s;socklen_t sl=sizeof s;ssize_t k;while((k=recvfrom(u,b,sizeof b,0,(void*)&s,&sl))>=0){sendto(u,b,k,0,(void*)&s,sl);sl=sizeof s;}}
      else{ssize_t k=read(f,b,sizeof b);if(k>0){if(write(f,b,k)<0&&errno!=EAGAIN)close(f);}else if(k==0||errno!=EAGAIN)close(f);} } }
}
enum{HOLD,NEW,UDP,PING};static const char*K[]={"hold","new","udp","ping"};
struct msg{unsigned seq,magic;long long t;};
struct probe{char*t;int kind;struct sockaddr_in a;int fd;int up;/*connected*/long long began,next,lastok,lastsend;unsigned seq;int bad;long long badsince;unsigned sent,got;long long maxrtt,sumrtt;char part[16];int have;unsigned conns;};
static struct probe P[128];static int np;
static void fail(struct probe*p,const char*why){long long t=now();if(!p->bad){p->bad=1;p->badsince=p->lastok?p->lastok:t;LOG(p->t,K[p->kind],"down %s (last answer %lld ms ago)",why,p->lastok?t-p->lastok:-1);}}
static void ok(struct probe*p,long long sentat){long long t=now(),r=t-sentat;if(p->bad){LOG(p->t,K[p->kind],"up after %lld ms",t-p->badsince);p->bad=0;}else if(!p->lastok)LOG(p->t,K[p->kind],"first %lld ms",r);p->lastok=t;p->got++;p->sumrtt+=r;if(r>p->maxrtt)p->maxrtt=r;}
static unsigned short ck(void*v,int n){unsigned s=0;unsigned short*w=v;for(;n>1;n-=2)s+=*w++;while(s>>16)s=(s&0xffff)+(s>>16);return~s;}
static void con(struct probe*p){int one=1;p->fd=socket(AF_INET,SOCK_STREAM,0);nb(p->fd);setsockopt(p->fd,IPPROTO_TCP,TCP_NODELAY,&one,4);p->up=0;p->have=0;p->began=now();if(connect(p->fd,(void*)&p->a,sizeof p->a)&&errno!=EINPROGRESS){fail(p,strerror(errno));close(p->fd);p->fd=-1;}}
static void shut(struct probe*p,const char*why,int wait){if(p->kind==HOLD&&p->up)LOG(p->t,"hold","broken %s after %lld ms, last answer %lld ms ago",why,now()-p->began,now()-p->lastok);fail(p,why);if(p->fd>=0)close(p->fd);p->fd=-1;p->next=now()+wait;}
int main(int c,char**v){
  signal(SIGPIPE,SIG_IGN);
  if(c>2&&!strcmp(v[1],"server"))return server(atoi(v[2]));
  for(int i=2;i<c;i++){char*t=strdup(v[i]),*e=strchr(t,'=');*e=0;char*ip=e+1,*q=strchr(ip,':');*q=0;int port=atoi(q+1);char*k=strchr(q+1,',');
    for(int kind=0;kind<4;kind++){if(k&&!strstr(k,K[kind]))continue;struct probe*p=&P[np++];p->t=t;p->kind=kind;p->fd=-1;p->a.sin_family=AF_INET;p->a.sin_port=htons(port);inet_pton(AF_INET,ip,&p->a.sin_addr);p->next=now()+np*7;
      if(kind==UDP){p->fd=socket(AF_INET,SOCK_DGRAM,0);connect(p->fd,(void*)&p->a,sizeof p->a);nb(p->fd);} 
      if(kind==PING){p->fd=socket(AF_INET,SOCK_RAW,IPPROTO_ICMP);nb(p->fd);} } }
  int id=c>1&&getenv("ID")?atoi(getenv("ID")):getpid()&0xff;long long stat=now()+5000,last=now();int every=getenv("EVERY")?atoi(getenv("EVERY")):100;
  for(;;){
    long long t=now(),n=t+50;
    if(t-last>1500)LOG("-","self","slept %lld ms",t-last);
    last=t;
    struct pollfd f[128];
    for(int i=0;i<np;i++){struct probe*p=&P[i];
      if(p->next<=t){
        struct msg m={++p->seq,0x70726f62,t};
        if(p->kind==HOLD){ if(p->fd<0)con(p); else if(p->up){ssize_t w=send(p->fd,&m,sizeof m,0);if(w<0&&errno!=EAGAIN)shut(p,strerror(errno),200);else if(w>0)p->sent++;} p->next=p->fd<0?t+300:t+every; }
        else if(p->kind==NEW){ if(p->fd<0){con(p);p->sent++;p->next=t+500;} else p->next=t+20; }
        else if(p->kind==UDP){ if(send(p->fd,&m,sizeof m,0)<0){fail(p,strerror(errno));}p->sent++;p->next=t+every; }
        else { struct{struct icmphdr h;struct msg m;}x={0};x.h.type=8;x.h.un.echo.id=htons(id*256+i);x.h.un.echo.sequence=htons(p->seq);x.m=m;x.h.checksum=ck(&x,sizeof x);if(sendto(p->fd,&x,sizeof x,0,(void*)&p->a,sizeof p->a)<0)fail(p,strerror(errno));p->sent++;p->next=t+every*2; }
      }
      if(p->kind==HOLD&&p->fd>=0&&!p->up&&t-p->began>3000)shut(p,"connect timeout",200);
      if(p->kind==NEW&&p->fd>=0&&t-p->began>2000)shut(p,"timeout",200);
      if(p->kind!=NEW&&p->lastok&&!p->bad&&t-p->lastok>1000)fail(p,"no answer");
      f[i].fd=p->fd;f[i].events=POLLIN|((p->kind<=NEW&&p->fd>=0&&!p->up)?POLLOUT:0);f[i].revents=0;if(p->next<n)n=p->next;
    }
    int w=n-now();poll(f,np,w<1?1:w);t=now();
    for(int i=0;i<np;i++){struct probe*p=&P[i];if(p->fd<0||!f[i].revents)continue;
      if(p->kind<=NEW){
        if(!p->up){int e=0;socklen_t l=4;getsockopt(p->fd,SOL_SOCKET,SO_ERROR,&e,&l);if(e){shut(p,strerror(e),300);continue;}if(!(f[i].revents&POLLOUT))continue;p->up=1;p->conns++;struct msg m={0,0x70726f62,p->kind==NEW?p->began:t};send(p->fd,&m,sizeof m,0);if(p->kind==HOLD&&p->conns>1)LOG(p->t,"hold","connected again in %lld ms",t-p->began);continue;}
        char b[4096];ssize_t k=read(p->fd,b,sizeof b);
        if(k==0){shut(p,"closed",200);continue;} if(k<0){if(errno!=EAGAIN)shut(p,strerror(errno),200);continue;}
        for(ssize_t o=0;o<k;o++){p->part[p->have++]=b[o];if(p->have==16){struct msg m;memcpy(&m,p->part,16);p->have=0;if(m.magic!=0x70726f62){LOG(p->t,K[p->kind],"CORRUPT");continue;}ok(p,m.t);if(p->kind==NEW){close(p->fd);p->fd=-1;p->up=0;p->next=p->began+500;break;}}}
      } else { char b[2048];ssize_t k;while((k=recv(p->fd,b,sizeof b,0))>=0){struct msg m;if(p->kind==UDP){if(k!=16)continue;memcpy(&m,b,16);}else{if(k<20+8+16)continue;struct icmphdr*h=(void*)(b+20);if(h->type!=0||ntohs(h->un.echo.id)!=id*256+i)continue;memcpy(&m,b+28,16);}ok(p,m.t);}
        if(p->kind==UDP&&errno!=EAGAIN)fail(p,strerror(errno)); }
    }
    if(t>stat){stat=t+5000;for(int i=0;i<np;i++){struct probe*p=&P[i];LOG(p->t,K[p->kind],"stat sent %u got %u avg %lld max %lld ms%s",p->sent,p->got,p->got?p->sumrtt/p->got:0,p->maxrtt,p->bad?" DOWN":"");p->sent=p->got=0;p->maxrtt=p->sumrtt=0;}}
  }
}
