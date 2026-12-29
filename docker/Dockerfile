FROM ubuntu:24.04
ARG DEBIAN_FRONTEND=noninteractive
ARG UID=1000
ARG GID=1000
ARG EMSDK_VERSION=4.0.7

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential git python3 python3-pip cmake ninja-build \
      ca-certificates xz-utils patch curl \
    && rm -rf /var/lib/apt/lists/*

# ubuntu:24.04 ships a default 'ubuntu' user at 1000; remove it so we can reuse the ids.
RUN (userdel -r ubuntu 2>/dev/null || true) \
    && (getent group ${GID} >/dev/null || groupadd -g ${GID} builder) \
    && useradd -m -u ${UID} -g ${GID} -s /bin/bash builder

RUN git clone --depth 1 https://github.com/emscripten-core/emsdk.git /opt/emsdk \
    && cd /opt/emsdk && ./emsdk install ${EMSDK_VERSION} && ./emsdk activate ${EMSDK_VERSION} \
    && mkdir /opt/emsdk/nodebin && ln -s $(ls -d /opt/emsdk/node/*/bin/node | head -1) /opt/emsdk/nodebin/node \
    && chown -R ${UID}:${GID} /opt/emsdk

ENV EMSDK=/opt/emsdk \
    EMSDK_NODE=/opt/emsdk/nodebin/node \
    MSCZ_IN_DOCKER=1 \
    HOME=/home/builder
ENV PATH=/opt/emsdk:/opt/emsdk/upstream/emscripten:/opt/emsdk/nodebin:${PATH}

USER ${UID}:${GID}
# Pre-warm Emscripten ports cache (lives in /opt/emsdk/upstream/emscripten/cache).
RUN embuilder build zlib freetype harfbuzz
RUN git config --global --add safe.directory '*'

# Headless browser + PDF rasterizer for scripts/compare-pages.sh and web/test/font-check.
# Appended last so the layers above stay cached. Playwright version must match web/package.json.
USER root
ARG PLAYWRIGHT_VERSION=1.49.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils python3-fonttools \
    && export PATH="$(dirname "$(readlink -f /opt/emsdk/nodebin/node)"):$PATH" \
    && mkdir -p /opt/pw && cd /opt/pw && npm install playwright@${PLAYWRIGHT_VERSION} \
    && /opt/pw/node_modules/.bin/playwright install --with-deps chromium \
    && chmod -R a+rX /opt/pw-browsers \
    && rm -rf /var/lib/apt/lists/*
RUN rm -rf /home/builder/.npm /root/.npm    # root's npm run above left a root-owned cache
USER ${UID}:${GID}
WORKDIR /work
CMD ["bash"]
