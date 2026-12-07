import { defineConfig, type Plugin } from 'vite';

/** OPT-IN (WYSIWYG_CSP=1) strict CSP for the shell. Off by default: srcdoc iframes INHERIT the embedder's CSP, which blocks the injected editor script and the edited document's own scripts/styles. The sandbox attribute is the isolation boundary. */
/** (original note) Strict CSP for the production shell. The edited document lives in a sandboxed srcdoc iframe with its own origin. */
function cspPlugin(): Plugin {
  return {
    name: 'wysiwyg-csp',
    apply: (_c, env) => env.command === 'build' && process.env.WYSIWYG_CSP === '1',
    transformIndexHtml(html) {
      const csp = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "frame-src about: blob: data:",
        "child-src about: blob: data:",
        "connect-src 'self'",
        "base-uri 'none'",
        "object-src 'none'",
        "form-action 'none'",
      ].join('; ');
      return html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`);
    },
  };
}

export default defineConfig({
  plugins: [cspPlugin()],
  build: { target: 'es2022', sourcemap: false },
  server: { port: 5173, strictPort: false },
  preview: { port: 4173 },
});
