/** @jsxImportSource hono/jsx */
/**
 * The page frames every screen shares, built from Gambol's layouts: the
 * document head, the auth page (sign-in, code, consent, errors) and the
 * app shell with a top bar (vault picker, account). Pages are rendered to
 * complete HTML strings on the server; they carry no scripts and no
 * inline styles.
 */
import type { Child } from "hono/jsx";
import { Icon, IconSprite, type IconName } from "./icons";

/** The app's name as users see it. */
export const APP_NAME = "Notes";

/** The tagline under the name on the sign-in page. */
export const TAGLINE = "Your Obsidian notes for your AI assistants";

/**
 * Render a page element to a complete HTML document.
 *
 * @param page - a {@link Document} element
 * @returns the HTML, starting with the doctype
 */
export function renderPage(page: Child): string {
  return `<!doctype html>${String(page)}`;
}

/**
 * The whole document: head with Gambol's stylesheets and the icon, the
 * icon sprite and the skip link.
 *
 * @param props - the page title and the body content
 * @returns the html element
 */
export function Document(props: { title: string; children: Child }) {
  return (
    <html lang="en-AU">
      <head>
        <meta charset="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        <title>{`${props.title} – ${APP_NAME}`}</title>
        <link rel="stylesheet" href="/design-system/tokens.css" />
        <link rel="stylesheet" href="/design-system/components.css" />
        <link rel="stylesheet" href="/app.css" />
        <link rel="icon" href="/icon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="/icon-192.png" />
      </head>
      <body>
        <IconSprite />
        <a class="gambol-skip-link" href="#main">
          Skip to content
        </a>
        {props.children}
      </body>
    </html>
  );
}

/**
 * The enlarged brand of the auth pages: mark, name and tagline.
 *
 * @returns the brand block
 */
export function AuthBrand() {
  return (
    <div class="gambol-auth-brand">
      <span class="gambol-brand-mark">
        <Icon name="notebook-pen" />
      </span>
      <h1>{APP_NAME}</h1>
      <p>{TAGLINE}</p>
    </div>
  );
}

/**
 * Gambol's auth page: a centred panel on the canvas.
 *
 * @param props - title and panel content
 * @returns the document
 */
export function AuthPage(props: { title: string; children: Child }) {
  return (
    <Document title={props.title}>
      <main class="gambol-auth" id="main" tabindex={-1}>
        <div class="gambol-auth-panel">{props.children}</div>
      </main>
    </Document>
  );
}

/**
 * Gambol's app shell: a top bar with the brand and a "Sign out" form,
 * over a narrow settings-style page.
 *
 * @param props - title, the session's CSRF token and the page content
 * @returns the document
 */
export function ShellPage(props: {
  title: string;
  csrf: string;
  children: Child;
}) {
  return (
    <Document title={props.title}>
      <div class="gambol-shell">
        <header class="gambol-topbar">
          <a class="gambol-brand" href="/">
            <span class="gambol-brand-mark">
              <Icon name="notebook-pen" />
            </span>
            {APP_NAME}
          </a>
          <div class="gambol-topbar-actions">
            <form class="notes-inline-form" method="post" action="/sign-out">
              <input type="hidden" name="csrf" value={props.csrf} />
              <button class="gambol-btn gambol-btn-quiet" type="submit">
                <Icon name="log-out" />
                Sign out
              </button>
            </form>
          </div>
        </header>
        <main class="gambol-shell-main" id="main" tabindex={-1}>
          <div class="gambol-page gambol-page-narrow">{props.children}</div>
        </main>
      </div>
    </Document>
  );
}

/** The tone of an alert. */
export type AlertTone = "info" | "success" | "warning" | "danger";

const ALERT_ICONS: Record<AlertTone, IconName> = {
  info: "info",
  success: "circle-check",
  warning: "triangle-alert",
  danger: "circle-alert",
};

/**
 * Gambol's inline alert, its tone paired with an icon and words.
 *
 * @param props - tone, optional title, body, actions and live-region role
 *   (default: "alert" for danger, "status" otherwise; null for none)
 * @returns the alert
 */
export function Alert(props: {
  tone: AlertTone;
  title?: string;
  children?: Child;
  actions?: Child;
  role?: "alert" | "status" | null;
}) {
  const role =
    props.role === undefined
      ? props.tone === "danger"
        ? "alert"
        : "status"
      : props.role;
  return (
    <div
      class={`gambol-alert gambol-alert-${props.tone}`}
      role={role ?? undefined}
    >
      <Icon name={ALERT_ICONS[props.tone]} />
      <div class="gambol-alert-body">
        {props.title ? (
          <span class="gambol-alert-title">{props.title}</span>
        ) : null}
        {props.children}
        {props.actions ? (
          <div class="gambol-alert-actions">{props.actions}</div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Render a full error page (auth layout, danger alert): for errors that
 * leave the user nowhere to go, such as an expired connection request or
 * an OAuth request that cannot be redirected.
 *
 * @param title - short statement of what went wrong
 * @param message - what happened and what to do
 * @returns the HTML document
 */
export function renderErrorPage(title: string, message: string): string {
  return renderPage(
    <AuthPage title={title}>
      <AuthBrand />
      <div class="gambol-card">
        <div class="gambol-card-body">
          <Alert tone="danger" title={title}>
            {message}
          </Alert>
        </div>
      </div>
    </AuthPage>,
  );
}
