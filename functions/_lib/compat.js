// Adaptateur : les fonctions gardent leur logique d'origine (event -> {statusCode, body}),
// cette aide les branche sur Cloudflare Pages Functions.
// ENV contient les variables/secrets Cloudflare ; elles sont identiques pour toutes les requêtes.
export const ENV = {};

export function wrap(handler) {
  return async ({ request, env }) => {
    Object.assign(ENV, env);
    const method = request.method;
    const body = (method === 'GET' || method === 'HEAD') ? null : await request.text();
    const headers = {};
    request.headers.forEach((v, k) => { headers[k] = v; });
    const event = {
      httpMethod: method,
      headers,
      body,
      queryStringParameters: Object.fromEntries(new URL(request.url).searchParams)
    };

    let res;
    try {
      res = await handler(event);
    } catch (e) {
      console.error('Erreur non gérée', e);
      res = { statusCode: 500, body: JSON.stringify({ ok: false, error: 'Erreur serveur inattendue.' }) };
    }

    const text = res.body ?? '';
    const isJson = /^\s*[\[{]/.test(text);
    return new Response(text, {
      status: res.statusCode || 200,
      headers: {
        'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        ...(res.headers || {})
      }
    });
  };
}
