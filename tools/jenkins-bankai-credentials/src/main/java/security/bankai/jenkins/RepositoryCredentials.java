package security.bankai.jenkins;

import com.cloudbees.plugins.credentials.CredentialsScope;
import com.cloudbees.plugins.credentials.common.StandardUsernamePasswordCredentials;
import com.cloudbees.plugins.credentials.impl.BaseStandardCredentials;
import hudson.Extension;
import hudson.util.Secret;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.regex.Pattern;
import net.sf.json.JSONObject;
import org.kohsuke.stapler.DataBoundConstructor;

/** A repository-only enrollment grant; the shared GitHub App key never enters Jenkins. */
public final class RepositoryCredentials extends BaseStandardCredentials implements StandardUsernamePasswordCredentials {
    private static final Pattern SAFE_TOKEN = Pattern.compile("[A-Za-z0-9_.-]{8,2048}");
    private static final long serialVersionUID = 1L;
    private final String brokerUrl;
    private final String controllerUrl;
    private Secret enrollmentSecret;
    private transient Secret cachedToken;
    private transient Instant expiresAt;

    @DataBoundConstructor
    public RepositoryCredentials(CredentialsScope scope, String id, String description, String brokerUrl, String controllerUrl, Secret enrollmentSecret) {
        super(scope, id, description);
        URI uri = URI.create(brokerUrl);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null || !uri.getPath().endsWith("/api/jenkins/repository-token")) {
            throw new IllegalArgumentException("Use the HTTPS Bankai token endpoint");
        }
        URI controller = URI.create(controllerUrl);
        if (controller.getHost() == null || controller.getUserInfo() != null || controller.getQuery() != null
                || controller.getFragment() != null || !"/".equals(controller.getPath())
                || !("https".equals(controller.getScheme()) || ("http".equals(controller.getScheme())
                && ("localhost".equals(controller.getHost()) || "127.0.0.1".equals(controller.getHost()) || "::1".equals(controller.getHost()))))) {
            throw new IllegalArgumentException("Use HTTPS for Jenkins, or a local Desktop controller");
        }
        this.brokerUrl = brokerUrl;
        this.controllerUrl = controller.getScheme() + "://" + controller.getAuthority();
        this.enrollmentSecret = enrollmentSecret;
    }

    public String getBrokerUrl() { return brokerUrl; }
    public String getControllerUrl() { return controllerUrl; }
    public synchronized Secret getEnrollmentSecret() { return null; }
    public synchronized boolean isEnrollmentSecretConfigured() { return enrollmentSecret != null && !enrollmentSecret.getPlainText().isBlank(); }
    public synchronized void setEnrollmentSecret(String value) {
        if (value != null && !value.isBlank()) enrollmentSecret = Secret.fromString(value);
    }
    @Override public String getUsername() { return "x-access-token"; }
    @Override public boolean isUsernameSecret() { return false; }

    @Override public synchronized Secret getPassword() {
        if (enrollmentSecret == null || enrollmentSecret.getPlainText().isBlank()) throw new IllegalStateException("Repository authorization is unavailable");
        if (cachedToken != null && expiresAt != null && Instant.now().plusSeconds(300).isBefore(expiresAt)) return cachedToken;
        try {
            HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10))
                    .followRedirects(HttpClient.Redirect.NEVER).build();
            HttpRequest request = HttpRequest.newBuilder(URI.create(brokerUrl)).timeout(Duration.ofSeconds(20))
                    .header("Authorization", "Bearer " + enrollmentSecret.getPlainText())
                    .header("X-Bankai-Jenkins-Controller", controllerUrl)
                    .header("Accept", "application/json").POST(HttpRequest.BodyPublishers.noBody()).build();
            HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200 || response.body().length() > 8192) {
                cachedToken = null;
                throw new IllegalStateException("Bankai repository authorization unavailable (HTTP " + response.statusCode() + ")");
            }
            JSONObject body = JSONObject.fromObject(response.body());
            String token = body.getString("token");
            Instant expiry = Instant.parse(body.getString("expiresAt"));
            if (!SAFE_TOKEN.matcher(token).matches() || !Instant.now().plusSeconds(60).isBefore(expiry)) {
                throw new IllegalStateException("Invalid Bankai repository token response");
            }
            cachedToken = Secret.fromString(token);
            expiresAt = expiry;
            return cachedToken;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Repository credential refresh interrupted");
        } catch (Exception failure) {
            // Provider bodies and secret values must never enter Jenkins logs.
            throw new IllegalStateException("Could not refresh Bankai repository access; check the repository connection");
        }
    }

    @Extension public static final class DescriptorImpl extends BaseStandardCredentials.BaseStandardCredentialsDescriptor {
        @Override public String getId() { return "bankai-credentials"; }
        @Override public String getDisplayName() { return "Bankai repository access"; }
    }
}
