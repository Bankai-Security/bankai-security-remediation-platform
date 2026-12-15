# Bankai lockfile runner: rebuilds lockfiles for Bankai's fixes with each ecosystem's real package
# manager. Deploy it as its own service with only LOCKFILE_RUNNER_TOKEN set: it must never hold
# Bankai's database, GitHub or AI credentials (see src/server.ts).
FROM node:22-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-trixie-slim
ARG TARGETARCH
ARG GO_VERSION=1.27.5
ARG GO_SHA256_AMD64=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
ARG GO_SHA256_ARM64=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
ARG RUST_VERSION=1.100.1
ARG COMPOSER_VERSION=2.11.4
ARG BUN_VERSION=1.4.5
ARG OSV_VERSION=2.7.1

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git tar gzip xz-utils unzip tini \
      python3 python3-venv ruby bundler php-cli php-xml php-mbstring php-curl php-zip \
 && rm -rf /var/lib/apt/lists/*

# Go
RUN case "$TARGETARCH" in arm64) A=arm64; S=$GO_SHA256_ARM64 ;; *) A=amd64; S=$GO_SHA256_AMD64 ;; esac \
 && curl -fsSLo /tmp/go.tgz "https://go.dev/dl/go${GO_VERSION}.linux-${A}.tar.gz" \
 && echo "$S  /tmp/go.tgz" | sha256sum -c - \
 && tar -C /usr/local -xzf /tmp/go.tgz && rm /tmp/go.tgz

# Rust: a read-only toolchain; jobs get their own CARGO_HOME for registries.
ENV RUSTUP_HOME=/opt/rustup RUSTUP_TOOLCHAIN=${RUST_VERSION}
RUN curl -fsSL https://sh.rustup.rs -o /tmp/rustup.sh \
 && CARGO_HOME=/opt/cargo sh /tmp/rustup.sh -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" \
 && rm /tmp/rustup.sh && chmod -R a+rX /opt/rustup /opt/cargo

# Composer
RUN curl -fsSLo /usr/local/bin/composer "https://getcomposer.org/download/${COMPOSER_VERSION}/composer.phar" \
 && echo "$(curl -fsSL "https://getcomposer.org/download/${COMPOSER_VERSION}/composer.phar.sha256sum" | cut -d' ' -f1)  /usr/local/bin/composer" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/composer

# Bun
RUN case "$TARGETARCH" in arm64) A=aarch64 ;; *) A=x64 ;; esac \
 && curl -fsSLo /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${A}.zip" \
 && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/SHASUMS256.txt" | grep " bun-linux-${A}.zip$" | sed "s# bun-linux-${A}.zip# /tmp/bun.zip#" | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp/bun && mv "/tmp/bun/bun-linux-${A}/bun" /usr/local/bin/bun && rm -rf /tmp/bun /tmp/bun.zip

# osv-scanner reads the versions a fix wrote into a lockfile.
RUN case "$TARGETARCH" in arm64) A=arm64 ;; *) A=amd64 ;; esac \
 && curl -fsSLo /usr/local/bin/osv-scanner "https://github.com/google/osv-scanner/releases/download/v${OSV_VERSION}/osv-scanner_linux_${A}" \
 && chmod 0755 /usr/local/bin/osv-scanner

# Python resolvers
RUN python3 -m venv /opt/pytools \
 && /opt/pytools/bin/pip install --no-cache-dir uv==0.13.15 poetry==2.5.3 pdm==2.29.8 pipenv==2026.13.1 \
 && for tool in uv uvx poetry pdm pipenv; do ln -s "/opt/pytools/bin/$tool" "/usr/local/bin/$tool"; done

RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin runner
ENV PATH=/opt/cargo/bin:/usr/local/go/bin:${PATH} \
    NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY package.json ./
USER 10001:10001
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/v1/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/server.js"]
