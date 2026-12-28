# WebKitGTK, the engine of Safari on Linux, for `mise run bench --in webkitgtk`. Debian sid, because
# pods need WebKitGTK 2.54 (JavaScript Promise Integration).
#
#   docker run --network host --shm-size 2g <image> <port of the WebDriver>
FROM mirror.gcr.io/library/debian:sid-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends dbus webkitgtk-webdriver xauth xvfb \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s "$(find /usr/lib -name MiniBrowser -type f | head -1)" /usr/local/bin/MiniBrowser
ENTRYPOINT ["sh", "-c", "exec dbus-run-session -- xvfb-run -a WebKitWebDriver --port=\"$0\""]
