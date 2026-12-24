/** The two HTML pages of the OAuth flow: the Clockify sign-in form and a plain error. */

export interface SignInPage {
  /** Carried through the form so the POST can be validated exactly like the GET. */
  hidden: Record<string, string>;
  /** Where the visitor goes afterwards, shown so they can tell who is asking. */
  returnsTo: string;
  values: { url?: string; readOnly?: boolean };
  error?: string;
  nonce: string;
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * The email_off comments are for Cloudflare: it would replace any address on the
 * page with a placeholder that only a script can undo, and the policy allows none.
 */
function layout(title: string, nonce: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(title)} — Clockify MCP</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style nonce="${nonce}">
  :root { color-scheme: dark light; --bg:#0e1116; --card:#171d25; --line:#3a4452; --text:#e6e9ee; --muted:#9aa4b2; --accent:#37c2ff; --button:#0b6bc4; --bad:#f0a5a5; }
  @media (prefers-color-scheme: light) {
    :root { --bg:#f5f7f9; --card:#fff; --line:#b9c2cc; --text:#141a21; --muted:#58626e; --accent:#0959a8; --button:#0959a8; --bad:#a32020; }
  }
  * { box-sizing: border-box; }
  body { margin:0; padding:32px 16px; background:var(--bg); color:var(--text); font:16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif; }
  main { max-width:440px; margin:0 auto; padding:28px; background:var(--card); border:1px solid var(--line); border-radius:14px; }
  h1 { margin:0 0 8px; font-size:22px; line-height:1.3; }
  p { margin:0 0 16px; }
  .hint, small { color:var(--muted); font-size:14px; }
  label { display:block; margin:16px 0 0; font-weight:600; }
  small { display:block; font-weight:400; }
  input:not([type=checkbox]) { width:100%; margin-top:6px; padding:10px 12px; font:inherit; font-weight:400; color:var(--text); background:var(--bg); border:1px solid var(--line); border-radius:8px; }
  input:focus-visible, button:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  .check { display:flex; gap:10px; align-items:flex-start; }
  .check input { width:18px; height:18px; margin:3px 0 0; flex:none; }
  button { width:100%; margin:24px 0 16px; padding:12px; font:inherit; font-weight:600; color:#fff; background:var(--button); border:0; border-radius:8px; cursor:pointer; }
  .error { padding:12px; border:1px solid var(--bad); border-radius:8px; color:var(--bad); overflow-wrap:anywhere; }
  .hint:last-child { margin:0; }
  a { color:var(--accent); }
</style>
</head>
<body><main>
<!--email_off-->
${body}
<!--/email_off-->
</main></body>
</html>
`;
}

export function signInPage(page: SignInPage): string {
  const { values } = page;
  const hidden = Object.entries(page.hidden)
    .map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`)
    .join("\n");
  return layout(
    "Connect your Clockify",
    page.nonce,
    `<h1>Connect your Clockify</h1>
<p class="hint">After signing in you return to <b>${escape(page.returnsTo)}</b>, which will be able to use Clockify with this key.</p>
${page.error ? `<p class="error" role="alert">${escape(page.error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden}
<label>API key
<small>In Clockify: Profile settings → API, at the bottom of the page → Generate.</small>
<input name="api_key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>
<label>Clockify address
<small>Leave empty for clockify.me. Only for a regional or self-hosted Clockify.</small>
<input name="url" type="text" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="https://api.clockify.me" value="${escape(values.url ?? "")}"></label>
<label class="check"><input name="read_only" type="checkbox" value="true"${values.readOnly ? " checked" : ""}>
<span>Read only<small>No time can be logged, and nothing changed or deleted.</small></span></label>
<button type="submit">Connect Clockify</button>
</form>
<p class="hint">The key is stored encrypted on this server and deleted after 30 days without use. To cut access at once, generate a new key in Clockify: that disables the old one.</p>`,
  );
}

export function errorPage(message: string, nonce: string): string {
  return layout(
    "Cannot sign in",
    nonce,
    `<h1>Cannot sign in</h1>
<p class="error" role="alert">${escape(message)}</p>
<p class="hint">Remove the connector in your assistant, add it again and retry.</p>`,
  );
}
