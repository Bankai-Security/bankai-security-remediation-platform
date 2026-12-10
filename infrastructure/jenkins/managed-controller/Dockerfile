# Bankai-managed Jenkins controller that Bankai Desktop runs on a PC that has no Jenkins of its own.
# Desktop builds it from a temporary context holding this file, casc.yaml and the bankai-credentials plugin.
FROM jenkins/jenkins:2.580.3-lts-jdk21
ENV JAVA_OPTS="-Djenkins.install.runSetupWizard=false" CASC_JENKINS_CONFIG=/usr/share/jenkins/ref/casc.yaml
# Everything Bankai's pipelines need is baked in, so connecting never depends on the update center.
# timestamper: Bankai's generated Jenkinsfile uses options { timestamps() }.
RUN jenkins-plugin-cli --plugins workflow-aggregator pipeline-model-definition github-branch-source workflow-multibranch \
    cloudbees-folder configuration-as-code credentials timestamper
COPY casc.yaml /usr/share/jenkins/ref/casc.yaml
# The .jpi extension makes Jenkins load the pinned plugin from the image instead of the update center.
COPY bankai-credentials.hpi /usr/share/jenkins/ref/plugins/bankai-credentials.jpi
LABEL security.bankai.managed-controller="1"
