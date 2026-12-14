# Bankai trusted verification agent: the tools Jenkinsfile.verification needs, in one image.
# Run it with the host Docker socket so kind can create sibling review clusters.
ARG BASE=jenkins/inbound-agent:jdk21
FROM ${BASE}
ARG KIND_VERSION=v0.33.0
ARG KUBECTL_VERSION=v1.37.4
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 skopeo ca-certificates curl \
 && (apt-get install -y --no-install-recommends docker-cli || apt-get install -y --no-install-recommends docker.io) \
 && rm -rf /var/lib/apt/lists/*
# kind and kubectl match the image's CPU (amd64 on Intel, arm64 on Apple Silicon); Debian names both as their releases do.
RUN set -eu; arch="$(dpkg --print-architecture)"; \
    case "$arch" in amd64|arm64) ;; *) echo "Unsupported agent architecture: $arch" >&2; exit 1;; esac; \
    curl -fsSLo /usr/local/bin/kind "https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}/kind-linux-${arch}"; \
    curl -fsSL "https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}/kind-linux-${arch}.sha256sum" | awk '{print $1"  /usr/local/bin/kind"}' | sha256sum -c -; \
    curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl"; \
    echo "$(curl -fsSL https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl.sha256)  /usr/local/bin/kubectl" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/kind /usr/local/bin/kubectl
# Bankai Desktop's local setup only: trust its plain-HTTP registry on the private bankai-ci Docker network.
ARG BANKAI_INSECURE_REGISTRY=
RUN if [ -n "$BANKAI_INSECURE_REGISTRY" ]; then mkdir -p /etc/containers/registries.conf.d \
 && printf '[[registry]]\nlocation = "%s"\ninsecure = true\n' "$BANKAI_INSECURE_REGISTRY" > /etc/containers/registries.conf.d/bankai-local.conf; fi
# Tells the verifier it runs beside, not on, the Docker host, so it must reach kind over the kind network.
ENV BANKAI_AGENT_IN_CONTAINER=1
USER root
