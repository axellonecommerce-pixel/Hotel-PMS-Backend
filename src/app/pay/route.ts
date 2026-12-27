import { randomBytes } from "node:crypto";

import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { overRateLimit, rateLimitReached, tooManyRequests } from "@/server/http/rate-limit";
import { loadPayPage, payLinkHash, payPageHtml, validPayLinkSecret } from "@/server/payroll/pay-page";

/**
 * An employee's own pay page: /pay#<secret>. The secret is after "#", so the
 * browser never sends it in an address (it stays out of server logs and
 * Referer headers); the page posts it here and shows what comes back.
 */
export async function GET() {
  const nonce = randomBytes(16).toString("base64");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>My pay</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6f9;--card:#fff;--text:#0f1b2d;--muted:#5b6778;--line:#e3e7ee;--accent:#0b4c8c;--warn:#8a5a00;--warnbg:#fff4dc}
@media (prefers-color-scheme:dark){:root{--bg:#0b1220;--card:#121b2c;--text:#eef2f8;--muted:#9aa6b8;--line:#243046;--accent:#8fc1ff;--warn:#ffd27a;--warnbg:#3a2c0c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:560px;margin:0 auto;padding:20px 16px 40px}h1{font-size:26px;margin:2px 0}h2{font-size:17px;margin:0 0 6px}
.muted{color:var(--muted);font-size:14px;margin:2px 0}.small{font-size:12px;text-align:center;margin-top:20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin-top:14px}
dl{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:12px 0 0}dt{color:var(--muted);font-size:13px}dd{margin:0;font-weight:700;font-size:18px}
.big{background:color-mix(in srgb,var(--accent) 10%,transparent);border-radius:12px;padding:8px}.big dd{color:var(--accent);font-size:24px}
.note{background:var(--warnbg);color:var(--warn);border-radius:10px;padding:8px 10px;font-size:14px;margin:12px 0 0}
.list{list-style:none;margin:8px 0 0;padding:0}.list li{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-top:1px solid var(--line)}
.list li div{display:grid;gap:2px}.list b{white-space:nowrap}
</style></head><body><main id="page" aria-live="polite"><p class="muted">Loading your pay…</p></main>
<script nonce="${nonce}">
const page=document.getElementById("page");const secret=location.hash.slice(1);
const show=(text)=>{page.textContent="";const p=document.createElement("p");p.className="card";p.textContent=text;page.append(p)};
if(!secret)show("This link is not complete. Ask the front desk for your pay page link.");
else fetch("/pay",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({secret}),cache:"no-store",referrerPolicy:"no-referrer"})
.then(async(response)=>{const data=await response.json().catch(()=>({}));if(!response.ok||typeof data.html!=="string")return show(data.error||"This pay page is not available.");page.innerHTML=data.html;if(data.title)document.title=data.title})
.catch(()=>show("Could not load your pay. Check your connection and try again."));
</script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
}

const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };

export async function POST(request: Request) {
  try {
    if (!hasProductionDatabase()) return Response.json({ error: "This pay page is not available." }, { status: 503, headers });
    // Guessing links: 20 wrong ones in 10 minutes blocks that address for the rest of the window.
    if (await rateLimitReached(request, "pay-page-bad-link", 20, 600)) return tooManyRequests(600);
    const body = (await request.json().catch(() => null)) as { secret?: unknown } | null;
    const secret = body?.secret;
    const page = validPayLinkSecret(secret) ? await loadPayPage(productionSql(), secret) : null;
    if (!page) {
      await overRateLimit(request, "pay-page-bad-link", 20, 600);
      return Response.json({ error: "This pay page link was turned off or replaced. Ask the front desk for a new one." }, { status: 404, headers });
    }
    // When she last looked (at most once an hour, so the audit log stays small).
    await productionSql()`update employee_pay_links set last_opened_at=now() where token_hash=${payLinkHash(secret as string)} and revoked_at is null and (last_opened_at is null or last_opened_at < now() - interval '1 hour')`;
    return Response.json({ html: payPageHtml(page), title: `${page.employeeName}'s pay · ${page.propertyName}` }, { headers });
  } catch (error) {
    // Never log the link.
    console.error("Pay page failed", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: "Could not load your pay. Try again in a minute." }, { status: 500, headers });
  }
}
