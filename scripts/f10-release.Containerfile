# F10 Code's Linux release build image. Ubuntu 24.04 matches upstream's release runners, so the
# packaged app stays under the glibc ceiling in scripts/linux-glibc.ts.
FROM docker.io/library/ubuntu:24.04

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl git imagemagick libasound2t64 libgbm1 libgtk-3-0t64 libnss3 \
    libsecret-1-dev musl-tools patchelf pkg-config \
    python3 xz-utils \
  && rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
  | tar -xJ -C /usr/local --strip-components=1

ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
    --target x86_64-unknown-linux-musl \
  && chmod -R a+rwX /usr/local/rustup /usr/local/cargo

ARG VITE_PLUS_VERSION PNPM_VERSION
RUN npm install -g "vite-plus@${VITE_PLUS_VERSION}" "pnpm@${PNPM_VERSION}"
