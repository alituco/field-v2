import { NextRequest, NextResponse } from "next/server";
import { isRefereeContext, requireReferee } from "@/lib/referee-session";
import { resolveFieldEnvironment } from "@/lib/app-environment";

export async function POST(request: NextRequest) {
  const config = resolveFieldEnvironment();
  if (config.environment !== "staging" || config.error) return new NextResponse(null, { status: 404 });
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const platform = request.nextUrl.searchParams.get("platform") ?? "";
  if (!["mac-x64", "mac-arm64", "win-x64"].includes(platform)) return new NextResponse(null, { status: 400 });
  const storage = context.db.storage.from("broadcaster-lab");
  try {
    const { data } = await storage.download("current.json");
    if (!data) throw new Error();
    const file = JSON.parse(await data.text()).manifest[platform];
    if (!/^Fieldrush-Broadcaster-[\d.]+-(?:mac-(?:x64|arm64)\.dmg|win-x64\.exe)$/.test(file.name) ||
        !/^[a-f0-9]{64}$/.test(file.hash) || !Number.isInteger(file.count) || file.count < 1 || file.count > 32) throw new Error();
    const paths = Array.from({ length: file.count }, (_, i) => file.hash + "/" + i);
    const { data: parts, error } = await storage.createSignedUrls(paths, 600);
    if (error || !parts || parts.length !== paths.length) throw new Error();
    const urls = paths.map(path => parts.find(item => item.path === path)?.signedUrl);
    if (urls.some(url => !url)) throw new Error();
    return NextResponse.json({ name: file.name, hash: file.hash, size: file.size, urls },
      { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ error: "This installer is not available yet. Try again after the staging build finishes." }, { status: 503 });
  }
}
