# A Spring Boot app for the tab node of Tabernetes: a linux/arm64 image with a
# small Java 25 runtime.
#
#   docker buildx build --platform linux/arm64 -t <name> examples/spring-boot
#
# Any arm64 image of a JRE runs on a tab node. This one is made to be small and
# to start fast: jlink takes only the modules that the app needs, and an AOT
# cache holds the classes of the JDK and of the app as they are after a start.
# On a machine that is not arm64, the last two stages run under QEMU
# (docker run --privileged --rm tonistiigi/binfmt --install arm64).
ARG MAVEN_IMAGE=mirror.gcr.io/library/maven:3-eclipse-temurin-25
ARG JDK_IMAGE=mirror.gcr.io/library/eclipse-temurin:25-jdk
ARG RUNTIME_IMAGE=mirror.gcr.io/library/debian:trixie-slim

FROM --platform=$BUILDPLATFORM ${MAVEN_IMAGE} AS app
WORKDIR /src
COPY pom.xml .
RUN --mount=type=cache,target=/root/.m2 mvn -B -q dependency:go-offline
COPY src src
RUN --mount=type=cache,target=/root/.m2 mvn -B -q package -DskipTests \
  && java -Djarmode=tools -jar target/demo.jar extract --destination /app

FROM ${JDK_IMAGE} AS jre
# The modules that jdeps finds for Spring Boot, plus jdk.management (the GC
# metrics of Micrometer) and jdk.crypto.ec and jdk.zipfs.
RUN jlink \
      --add-modules java.base,java.compiler,java.desktop,java.instrument,java.management,java.naming,java.net.http,java.prefs,java.scripting,java.security.jgss,java.sql,jdk.crypto.ec,jdk.jfr,jdk.management,jdk.unsupported,jdk.zipfs \
      --strip-debug --no-man-pages --no-header-files --compress=zip-6 --output /jre

FROM ${RUNTIME_IMAGE}
ENV JAVA_HOME=/opt/java PATH=/opt/java/bin:$PATH
COPY --from=jre /jre /opt/java
COPY --from=app /app /app
WORKDIR /app
# The CPU of a pod is emulated: the JVM starts with the C1 compiler only (C2
# costs more than it saves in the first minutes) and the serial GC (one CPU).
# The AOT cache comes from a training run that stops after the context refresh.
RUN java -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Dspring.aot.enabled=true \
      -XX:AOTCacheOutput=/app/demo.aot -Dspring.context.exit=onRefresh -jar /app/demo.jar
EXPOSE 8080
ENTRYPOINT ["java", "-XX:TieredStopAtLevel=1", "-XX:+UseSerialGC", "-XX:AOTCache=/app/demo.aot", "-Dspring.aot.enabled=true", "-jar", "/app/demo.jar"]
