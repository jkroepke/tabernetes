# Spring Boot on a tab node

A small Spring Boot 4 web app (Tomcat, one `GET /`) on Java 25, as a
`linux/arm64` image that is made to start fast on a tab node.

```shell
docker buildx build --platform linux/arm64 -t jkroepke/tabernetes-demo-spring-boot examples/spring-boot
```

In the terminal of the page:

```shell
kubectl apply -f deployment.yaml
kubectl logs -f deploy/spring-boot
kubectl port-forward deploy/spring-boot 8080:8080 &
wget -qO- localhost:8080
```

## What it takes

- **A Java runtime.** Any arm64 image of a JRE runs on a tab node. This
  one links the modules that the app needs with `jlink` into a runtime of
  its own on top of `debian:trixie-slim`. The image is about 100 MB
  compressed.
- **Time.** The CPU of a pod is emulated, and a JVM spreads its work over a lot
  of code. The app answers HTTP about 25 s after the start when the image is
  already in the browser. Measured on 2026-12-25 in Node.js on a cloud
  machine, with the same image:

  | Setup | HTTP 200 after |
  | --- | --- |
  | C1 only (`-XX:TieredStopAtLevel=1`), serial GC, Spring AOT, no AOT cache | 47 s |
  | and an AOT cache of the JVM (this example) | 25 s |

  The AOT cache holds the classes of the JDK and of the app as they are after a
  start. The JVM writes it in a training run while the image is built
  (`-XX:AOTCacheOutput`), and it saves half of the instructions of a start.
- **Memory.** It runs with the 256 MiB that a pod gets without a memory
  limit.
- **Probes.** The deployment has a startup probe on port 8080 and a
  readiness probe on `/`, so the pod is Ready only when Tomcat answers. A
  port-forward before that gets "connection refused".
- **The image.** A tab node pulls only from Docker Hub (through the
  mirror), so `jkroepke/tabernetes-demo-spring-boot` must be pushed there
  first.
