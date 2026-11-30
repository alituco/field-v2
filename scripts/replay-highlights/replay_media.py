"""Stage one finalized Cloudflare HLS rendition for local scoreboard decoding."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from http.client import HTTPException
import os
from pathlib import Path
import re
from threading import Lock
import time
from urllib.error import HTTPError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


DOWNLOAD_WORKERS = 8
MAX_SEGMENT_BYTES = 64 * 1024**2
MAX_CACHE_BYTES = 8 * 1024**3
MAX_RESOURCES = 65_536
CHUNK_BYTES = 256 * 1024
HEADERS = {"User-Agent": "Mozilla/5.0", "Referer": "https://fieldrush.gg/"}


class IncompleteReplay(RuntimeError):
    """The recording could not be verified and should remain queued for retry."""


def validate_url(url):
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    provider = host == "videodelivery.net" or host.endswith((".cloudflarestream.com", ".videodelivery.net"))
    if (parsed.scheme != "https" or not provider or parsed.port not in (None, 443)
            or parsed.username is not None or parsed.password is not None or "\\" in url
            or any(ch.isspace() for ch in url) or "{$" in url):
        raise ValueError("Expected a Cloudflare playback URL")
    return url


class ProviderRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        validate_url(urljoin(req.full_url, newurl))
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_media(url):
    request = Request(validate_url(url), headers=HEADERS)
    return build_opener(ProviderRedirects()).open(request, timeout=20)


class CacheBudget:
    def __init__(self):
        self.used = 0
        self.lock = Lock()

    def adjust(self, size):
        with self.lock:
            if self.used + size > MAX_CACHE_BYTES:
                raise IncompleteReplay("Replay exceeds media cache capacity")
            self.used += size


def download_media(url, target, budget=None, limit=None):
    """Download atomically, discarding partial responses before retrying."""
    validate_url(url)
    limit = MAX_SEGMENT_BYTES if limit is None else limit
    target = Path(target)
    partial = target.with_suffix(target.suffix + ".part")
    for attempt in range(3):
        size = 0
        try:
            with open_media(url) as response, partial.open("wb") as output:
                if getattr(response, "status", 200) != 200:
                    raise IncompleteReplay("Media response is not a complete resource")
                length = response.headers.get("Content-Length")
                if length is not None and (not length.isdecimal() or int(length) > limit):
                    raise IncompleteReplay("Replay media resource has an invalid size")
                while block := response.read(CHUNK_BYTES):
                    if size == 0 and block.removeprefix(b"\xef\xbb\xbf").lstrip().startswith(b"#EXTM3U"):
                        raise IncompleteReplay("A media resource contains a nested playlist")
                    if size + len(block) > limit:
                        raise IncompleteReplay("Replay media resource exceeds cache limit")
                    if budget is not None:
                        budget.adjust(len(block))
                    size += len(block)
                    output.write(block)
                if not size or (length is not None and size != int(length)):
                    raise OSError("Incomplete media response")
            os.replace(partial, target)
            return size
        except HTTPError as error:
            error.close()
            if error.code not in (408, 429) and not 500 <= error.code < 600:
                raise IncompleteReplay(f"Replay media server returned HTTP {error.code}") from None
        except (OSError, HTTPException):
            pass
        finally:
            if partial.exists():
                partial.unlink()
                if budget is not None:
                    budget.adjust(-size)
        if attempt < 2:
            time.sleep(0.5 * (2 ** attempt))
    raise IncompleteReplay("Replay media download remained incomplete after three attempts") from None


# Cloudflare's standard media playlists use these URI-bearing tags. Keep their
# timing and encryption attributes while replacing the remote URI with a filename.
URI_TAGS = {"#EXT-X-MAP", "#EXT-X-KEY"}
URI_ATTRIBUTE = re.compile(r'(?<=[,:])URI="([^"]+)"(?=,|$)')


def cached_media(playlist_url, lines, directory):
    validate_url(playlist_url)
    directory = Path(directory)
    resources = {}
    rewritten = []
    byte_range = False
    large_resources = set()
    has_init_map = False

    def local_name(reference, suffix):
        if "{$" in reference:
            raise IncompleteReplay("Unresolved HLS variable in replay")
        url = validate_url(urljoin(playlist_url, reference))
        if url not in resources:
            if len(resources) >= MAX_RESOURCES:
                raise IncompleteReplay("Replay exceeds media cache resource limit")
            resources[url] = f"resource-{len(resources):05d}{suffix}"
        return url, resources[url]

    for line in lines:
        if not line:
            continue
        if line.startswith("#"):
            tag = line.split(":", 1)[0]
            if tag in ("#EXT-X-STREAM-INF", "#EXT-X-I-FRAME-STREAM-INF", "#EXT-X-MEDIA", "#EXT-X-DEFINE"):
                raise IncompleteReplay("Expected a resolved media rendition")
            if tag in URI_TAGS:
                matches = list(URI_ATTRIBUTE.finditer(line))
                if len(matches) != 1:
                    if tag == "#EXT-X-KEY" and line == "#EXT-X-KEY:METHOD=NONE":
                        rewritten.append(line)
                        continue
                    raise IncompleteReplay("Invalid media URI attribute")
                match = matches[0]
                remaining = line[:match.start()] + line[match.end():]
                if "URI=" in remaining.upper() or "://" in remaining or "{$" in remaining:
                    raise IncompleteReplay("Unsupported resource reference in media playlist")
                url, name = local_name(match[1], ".mp4" if tag == "#EXT-X-MAP" else ".key")
                line = line[:match.start(1)] + name + line[match.end(1):]
                if tag == "#EXT-X-MAP":
                    has_init_map = True
                    if ",BYTERANGE=" in line:
                        large_resources.add(url)
            elif tag.startswith("#EXT") and ("URI=" in line.upper() or "://" in line or "{$" in line):
                raise IncompleteReplay("Unsupported resource reference in media playlist")
            if tag == "#EXT-X-BYTERANGE":
                byte_range = True
            rewritten.append(line)
        else:
            path = urlsplit(line).path.lower()
            fragmented = path.endswith((".mp4", ".m4s", ".cmfv")) or (has_init_map and not path.endswith(".ts"))
            suffix = ".m4s" if fragmented else ".ts"
            url, name = local_name(line, suffix)
            if byte_range:
                large_resources.add(url)
                byte_range = False
            rewritten.append(name)
    if not resources or byte_range:
        raise IncompleteReplay("Replay playlist is missing media resources")

    start = time.monotonic()
    budget = CacheBudget()
    pool = ThreadPoolExecutor(max_workers=DOWNLOAD_WORKERS)
    try:
        futures = [pool.submit(download_media, url, directory / name, budget,
                               MAX_CACHE_BYTES if url in large_resources else MAX_SEGMENT_BYTES)
                   for url, name in resources.items()]
        for completed, future in enumerate(as_completed(futures), 1):
            future.result()
            if completed % 500 == 0:
                print(f"Downloaded {completed}/{len(resources)} replay resources", flush=True)
    finally:
        pool.shutdown(wait=True, cancel_futures=True)
    manifest = directory / "replay.m3u8"
    manifest.write_text("\n".join(rewritten) + "\n", encoding="utf-8")
    print(f"Cached {len(resources)} replay resources ({budget.used / 1_000_000:.0f} MB) "
          f"in {time.monotonic() - start:.1f}s", flush=True)
    return manifest
