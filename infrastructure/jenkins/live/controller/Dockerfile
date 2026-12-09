# Throwaway controller for live verification runs. Not for production.
FROM jenkins/jenkins:2.580.3-lts-jdk21
ENV JAVA_OPTS="-Djenkins.install.runSetupWizard=false" CASC_JENKINS_CONFIG=/usr/share/jenkins/ref/casc.yaml
RUN jenkins-plugin-cli --plugins workflow-aggregator pipeline-model-definition github-branch-source workflow-multibranch cloudbees-folder configuration-as-code
COPY casc.yaml /usr/share/jenkins/ref/casc.yaml
