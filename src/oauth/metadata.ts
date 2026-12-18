/**
 * Discovery documents and challenges for notes-mcp's authorization
 * server and its one protected resource (`/mcp`): RFC 9728 protected
 * resource metadata, RFC 8414 authorization server metadata, the
 * RFC 6750 / RFC 9728 `WWW-Authenticate` challenge, and the redirect URI
 * rule for dynamic registration.
 */
import type { AppConfig } from "../config";
import { ALL_SCOPES } from "../auth/scopes";

/** Longest redirect URI a client may register. */
export const MAX_REDIRECT_URI_LENGTH = 2048;

/** Hosts on which a plain-http redirect URI is allowed (loopback). */
const LOOPBACK_HOSTS: Record<string, true> = {
  localhost: true,
  "127.0.0.1": true,
  "[::1]": true,
};

/** Token and revocation endpoint client authentication methods. */
const CLIENT_AUTH_METHODS = [
  "none",
  "client_secret_basic",
  "client_secret_post",
];

/**
 * @param config - application configuration
 * @returns the RFC 9728 metadata URL for `/mcp`, as named in challenges
 */
export function protectedResourceMetadataUrl(
  config: Pick<AppConfig, "publicOrigin">,
): string {
  return `${config.publicOrigin}/.well-known/oauth-protected-resource/mcp`;
}

/**
 * Build the RFC 9728 protected resource metadata for `/mcp`.
 *
 * @param config - application configuration
 * @returns the metadata document
 */
export function protectedResourceMetadata(config: AppConfig) {
  return {
    resource: config.mcpResource,
    authorization_servers: [config.publicOrigin],
    scopes_supported: [...ALL_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Obsidian notes",
  };
}

/**
 * Build the RFC 8414 authorization server metadata.
 *
 * @param config - application configuration
 * @returns the metadata document
 */
export function authorizationServerMetadata(config: AppConfig) {
  const issuer = config.publicOrigin;
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
    scopes_supported: [...ALL_SCOPES],
    authorization_response_iss_parameter_supported: true,
  };
}

/**
 * Build a `WWW-Authenticate` Bearer challenge from `/mcp`, always
 * pointing clients at the protected resource metadata (RFC 9728 §5.1).
 *
 * @param config - application configuration
 * @param options - the RFC 6750 error (none when no token was presented)
 *   and, for `insufficient_scope`, the scope the request needs
 * @returns the header value
 */
export function bearerChallenge(
  config: Pick<AppConfig, "publicOrigin">,
  options: {
    error?: "invalid_token" | "insufficient_scope";
    scope?: string;
  } = {},
): string {
  const parts: string[] = [];
  if (options.error) parts.push(`error="${options.error}"`);
  if (options.scope) parts.push(`scope="${options.scope}"`);
  parts.push(`resource_metadata="${protectedResourceMetadataUrl(config)}"`);
  return `Bearer ${parts.join(", ")}`;
}

/**
 * Whether a redirect URI may be registered: at most 2048 characters, an
 * absolute `https:` URL, or `http:` on a loopback host (localhost,
 * 127.0.0.1, [::1]); never with a fragment.
 *
 * @param uri - candidate redirect URI
 * @returns true when the URI is acceptable
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri.length > MAX_REDIRECT_URI_LENGTH || uri.includes("#")) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return url.hostname !== "";
  return url.protocol === "http:" && LOOPBACK_HOSTS[url.hostname] === true;
}
