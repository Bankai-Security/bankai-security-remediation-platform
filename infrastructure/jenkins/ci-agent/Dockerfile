# Bankai pull-request CI agent (label pr-container): repository toolchains plus rootless buildah, so Bankai CI can
# build and publish the PR's container image. Pull-request code is untrusted: never give this agent the Docker socket,
# credentials beyond the registry push, or a release role. Build from infrastructure/jenkins:
#   docker build -f ci-agent/Dockerfile --build-arg BANKAI_IMAGE_REGISTRY=registry.example.com/bankai .
ARG BASE=jenkins/inbound-agent:jdk21
FROM ${BASE}
# Where CI pushes PR images, as host[:port]/path. Each repository's image goes to <registry>/<owner>/<repo>.
ARG BANKAI_IMAGE_REGISTRY=
# A plain-HTTP registry on a private Docker network (Bankai Desktop's local setup only). Leave empty for HTTPS registries.
ARG BANKAI_INSECURE_REGISTRY=
# The CPU PR images target, as linux/amd64 or linux/arm64. Empty builds for the agent's own CPU. Set linux/amd64 on an
# Apple Silicon agent whose images deploy to Intel/AMD servers.
ARG BANKAI_IMAGE_PLATFORM=
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git make unzip python3 python3-venv buildah skopeo netavark uidmap libcap2-bin \
      nodejs npm maven golang-go \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-fund --no-audit corepack && corepack enable
# Rootless buildah for the jenkins user with chroot isolation and the vfs driver. The container needs no added
# capabilities, but Docker's default seccomp profile blocks the user namespaces buildah uses, so run it with
# --security-opt seccomp=unconfined (or a profile that allows unshare/clone with CLONE_NEWUSER). Never --privileged.
# newuidmap/newgidmap carry file capabilities instead of setuid, which is what lets them map the full
# subordinate ID range inside a container (the setuid build drops the privilege the kernel requires there).
RUN echo "jenkins:100000:65536" > /etc/subuid && echo "jenkins:100000:65536" > /etc/subgid \
 && chmod u-s /usr/bin/newuidmap /usr/bin/newgidmap \
 && setcap cap_setuid=ep /usr/bin/newuidmap && setcap cap_setgid=ep /usr/bin/newgidmap \
 && printf '[storage]\ndriver = "vfs"\nrunroot = "/run/containers/storage"\ngraphroot = "/var/lib/containers/storage"\n' > /etc/containers/storage.conf
ENV BUILDAH_ISOLATION=chroot STORAGE_DRIVER=vfs
# `python` and `pip` resolve to a writable virtual environment, so `python -m pip install -r requirements.txt` works.
RUN python3 -m venv /opt/python && chown -R jenkins:jenkins /opt/python
ENV PATH=/opt/python/bin:/usr/local/go/bin:$PATH
COPY build-oci.py /opt/bankai/build-oci.py
# Resolve short image names (FROM maven:3.9) on Docker Hub, as Docker does; buildah refuses them otherwise.
RUN set -eu; mkdir -p /etc/bankai /etc/containers/registries.conf.d; \
    printf 'unqualified-search-registries = ["docker.io"]\n' > /etc/containers/registries.conf.d/00-bankai-search.conf; \
    if [ -n "$BANKAI_IMAGE_REGISTRY" ]; then \
      if [ -n "$BANKAI_IMAGE_PLATFORM" ]; then printf '{"registry": "%s", "platform": "%s"}\n' "$BANKAI_IMAGE_REGISTRY" "$BANKAI_IMAGE_PLATFORM"; \
      else printf '{"registry": "%s"}\n' "$BANKAI_IMAGE_REGISTRY"; fi > /etc/bankai/ci-artifact.json; fi; \
    if [ -n "$BANKAI_INSECURE_REGISTRY" ]; then printf '[[registry]]\nlocation = "%s"\ninsecure = true\n' "$BANKAI_INSECURE_REGISTRY" > /etc/containers/registries.conf.d/bankai-local.conf; fi; \
    chmod -R a+rX /opt/bankai /etc/bankai
USER jenkins
