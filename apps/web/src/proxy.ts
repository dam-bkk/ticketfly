// Cloudflare Zero Trust gate (ticketfly.qndev.net, team qninternal).
// Access sits in front; this re-checks its JWT so a request that reaches the
// origin without passing Access (another CF zone pointed at the VM) is refused.
// Off when ACCESS_TEAM is unset (local dev).
import { NextResponse, type NextRequest } from "next/server";

const TEAM = process.env.ACCESS_TEAM; // e.g. "qninternal"
const AUD = process.env.ACCESS_AUD; // optional audience tag of the Access app
const DOMAINS = (process.env.ACCESS_EMAIL_DOMAINS ?? "qnet.net,qigroup.com")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

type Jwk = JsonWebKey & { kid?: string };
let keyCache: { at: number; keys: Map<string, CryptoKey> } | null = null;

async function signingKeys(): Promise<Map<string, CryptoKey>> {
  if (keyCache && Date.now() - keyCache.at < 10 * 60_000) return keyCache.keys;
  const res = await fetch(`https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`, { cache: "no-store" });
  if (!res.ok) throw new Error(`certs ${res.status}`);
  const { keys } = (await res.json()) as { keys: Jwk[] };
  const map = new Map<string, CryptoKey>();
  for (const k of keys) {
    if (!k.kid) continue;
    map.set(
      k.kid,
      await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]),
    );
  }
  keyCache = { at: Date.now(), keys: map };
  return map;
}

function b64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function verify(token: string): Promise<string | null> {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) return null;
  const header = JSON.parse(new TextDecoder().decode(b64url(h))) as { alg?: string; kid?: string };
  if (header.alg !== "RS256" || !header.kid) return null;
  const key = (await signingKeys()).get(header.kid);
  if (!key) return null;
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return null;
  const claims = JSON.parse(new TextDecoder().decode(b64url(p))) as {
    iss?: string; exp?: number; nbf?: number; aud?: string | string[]; email?: string;
  };
  const now = Date.now() / 1000;
  if (claims.iss !== `https://${TEAM}.cloudflareaccess.com`) return null;
  if (!claims.exp || claims.exp < now || (claims.nbf && claims.nbf > now + 60)) return null;
  if (AUD && !([] as string[]).concat(claims.aud ?? []).includes(AUD)) return null;
  const email = claims.email?.toLowerCase() ?? "";
  if (!DOMAINS.some((d) => email.endsWith(`@${d}`))) return null;
  return email;
}

export async function proxy(req: NextRequest) {
  if (!TEAM) return NextResponse.next();
  const token = req.headers.get("cf-access-jwt-assertion") ?? req.cookies.get("CF_Authorization")?.value;
  let email: string | null = null;
  if (token) {
    try {
      email = await verify(token);
    } catch {
      email = null;
    }
  }
  if (!email) {
    return new NextResponse("Sign in through QNET Zero Trust to open this page.", {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
