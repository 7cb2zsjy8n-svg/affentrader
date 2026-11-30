import { logError } from "@/lib/server/logger";
import { HttpError, isSameOriginRequest, readJson } from "@/lib/server/security";
import { alpacaBarsRequest, alpacaSnapshotsRequest, serverAlpacaCredentials } from "@/lib/server/alpaca";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store, private", "Pragma": "no-cache" };
/** Reports only whether deployment credentials exist; never their values. */
export async function GET(request: Request) {
  if (!isSameOriginRequest(request, { allowMissingOrigin: true })) return Response.json({ error: "Same-origin requests only." }, { status: 403, headers });
  return Response.json({ server: serverAlpacaCredentials() !== null }, { headers });
}
export async function POST(request: Request) {
  if (!isSameOriginRequest(request, { allowMissingOrigin: true })) return Response.json({ error: "Same-origin requests only." }, { status: 403, headers });
  try {
    const body = await readJson(request, 8192);
    return Response.json(body.action === "snapshots" ? await alpacaSnapshotsRequest(body) : await alpacaBarsRequest(body), { headers });
  }
  catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) logError("api.alpaca.error", error);
    return Response.json({ error: error instanceof HttpError ? error.message : "IEX history is unavailable." }, { status: error instanceof HttpError ? error.status : 503, headers });
  }
}
