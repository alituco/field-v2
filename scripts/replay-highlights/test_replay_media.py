from contextlib import redirect_stderr
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from PIL import Image, ImageDraw, ImageFont

import replay_media
import scan


ROOT = "https://customer-example.cloudflarestream.com/game/"
MEDIA = ROOT + "720.m3u8"


class MediaResponse(io.BytesIO):
    status = 200

    def __init__(self, data, length=None, url=None):
        super().__init__(data)
        self.headers = {"Content-Length": str(len(data) if length is None else length)}
        self.url = url

    def geturl(self):
        return self.url


def media_playlist(*contents):
    return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2",
            "#EXT-X-MEDIA-SEQUENCE:0", *contents, "#EXT-X-ENDLIST"]


class CachedMediaTests(unittest.TestCase):
    def test_fragmented_mp4_preserves_order_and_init_map_without_remote_references(self):
        init = "init.mp4?sig=test-signature"
        first = "first.m4s?sig=test-signature"
        second = "second.m4s?sig=test-signature"
        lines = media_playlist('#EXT-X-MAP:URI="' + init + '"',
                               "#EXTINF:1.999,", first, "#EXTINF:2.000,", second)
        latter_started = Event()
        payloads = {ROOT + init: b"mp4-init", ROOT + first: b"first", ROOT + second: b"second"}

        def open_resource(url):
            if url == ROOT + first:
                self.assertTrue(latter_started.wait(3), "Media transfers must be able to overlap")
            elif url == ROOT + second:
                latter_started.set()
            return MediaResponse(payloads[url])

        with TemporaryDirectory() as directory, patch("replay_media.open_media", side_effect=open_resource):
            playlist = replay_media.cached_media(MEDIA, lines, Path(directory))
            output = playlist.read_text()
            self.assertNotIn("https:", output)
            self.assertNotIn("test-signature", output)
            init_line, = [line for line in output.splitlines() if line.startswith("#EXT-X-MAP:")]
            local_init = re.search(r'URI="([^"]+)"', init_line)[1]
            self.assertEqual((playlist.parent / local_init).read_bytes(), b"mp4-init")
            files = [playlist.parent / line for line in output.splitlines() if line and not line.startswith("#")]
            self.assertEqual([file.read_bytes() for file in files], [b"first", b"second"])
            self.assertEqual([line for line in output.splitlines() if line.startswith("#EXTINF")],
                             ["#EXTINF:1.999,", "#EXTINF:2.000,"])
            self.assertTrue(all(file.resolve().is_relative_to(Path(directory).resolve()) for file in files))

    def test_transport_stream_without_init_map(self):
        lines = media_playlist("#EXTINF:2,", "part.ts?token=one", "#EXTINF:2,", "part.ts?token=two")
        payloads = {ROOT + "part.ts?token=one": b"first-ts", ROOT + "part.ts?token=two": b"second-ts"}
        with TemporaryDirectory() as directory, patch("replay_media.open_media", side_effect=lambda url: MediaResponse(payloads[url])):
            playlist = replay_media.cached_media(MEDIA, lines, Path(directory))
            segments = [playlist.parent / line for line in playlist.read_text().splitlines()
                        if line and not line.startswith("#")]
            self.assertEqual([file.read_bytes() for file in segments], [b"first-ts", b"second-ts"])

    def test_byte_ranges_and_key_use_local_resources_and_preserve_byte_offsets(self):
        lines = media_playlist('#EXT-X-KEY:METHOD=AES-128,URI="key?sig=secret"',
                               "#EXTINF:2,", "#EXT-X-BYTERANGE:32@0", "pieces.ts",
                               "#EXTINF:2,", "#EXT-X-BYTERANGE:32@32", "pieces.ts")
        payloads = {ROOT + "key?sig=secret": bytes(range(16)), ROOT + "pieces.ts": bytes(range(64))}
        with TemporaryDirectory() as directory, patch(
            "replay_media.open_media", side_effect=lambda url: MediaResponse(payloads[url])
        ) as fetch:
            playlist = replay_media.cached_media(MEDIA, lines, Path(directory))
            saved = playlist.read_text()
            self.assertNotIn("sig=secret", saved)
            key_line, = [line for line in saved.splitlines() if line.startswith("#EXT-X-KEY:")]
            key_name = re.search(r'URI="([^"]+)"', key_line)[1]
            self.assertEqual((playlist.parent / key_name).read_bytes(), bytes(range(16)))
            self.assertEqual([line for line in saved.splitlines() if line.startswith("#EXT-X-BYTERANGE:")],
                             ["#EXT-X-BYTERANGE:32@0", "#EXT-X-BYTERANGE:32@32"])
            local_parts = [line for line in saved.splitlines() if line and not line.startswith("#")]
            self.assertEqual(len(local_parts), 2)
            self.assertEqual(local_parts[0], local_parts[1])
            self.assertEqual((playlist.parent / local_parts[0]).read_bytes(), bytes(range(64)))
            self.assertCountEqual([call.args[0] for call in fetch.call_args_list], list(payloads))

    def test_unsupported_resource_tags_are_retryable_before_fetch(self):
        lines = media_playlist('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="next.m4s"', "#EXTINF:2,", "part.m4s")
        with TemporaryDirectory() as directory, patch("replay_media.open_media") as fetch:
            with self.assertRaises(replay_media.IncompleteReplay):
                replay_media.cached_media(MEDIA, lines, Path(directory))
            fetch.assert_not_called()

    def test_short_transfer_is_retried_and_partial_bytes_discarded(self):
        lines = media_playlist("#EXTINF:2,", "segment.ts")
        attempts = [MediaResponse(b"bad", 8), MediaResponse(b"complete")]
        with TemporaryDirectory() as directory, patch("replay_media.time.sleep"), patch(
            "replay_media.open_media", side_effect=attempts
        ) as fetch:
            playlist = replay_media.cached_media(MEDIA, lines, Path(directory))
            local, = [line for line in playlist.read_text().splitlines() if line and not line.startswith("#")]
            self.assertEqual((playlist.parent / local).read_bytes(), b"complete")
            self.assertEqual(fetch.call_count, 2)

    def test_exhausted_transfers_never_produce_a_decodable_playlist(self):
        lines = media_playlist("#EXTINF:2,", "segment.ts?sig=private-marker")
        with TemporaryDirectory() as directory, patch("replay_media.time.sleep"), patch(
            "replay_media.open_media", side_effect=lambda _: MediaResponse(b"x", 5)
        ) as fetch:
            with self.assertRaises(replay_media.IncompleteReplay) as error:
                replay_media.cached_media(MEDIA, lines, Path(directory))
            self.assertGreater(fetch.call_count, 1)
            self.assertEqual(list(Path(directory).rglob("*.m3u8")), [])
            self.assertNotIn("private-marker", str(error.exception))

    def test_oversized_segment_is_rejected_even_without_content_length(self):
        lines = media_playlist("#EXTINF:2,", "large.ts")

        def no_length(_):
            response = MediaResponse(b"x" * 33)
            response.headers = {}
            return response

        with TemporaryDirectory() as directory, patch("replay_media.time.sleep"), patch(
            "replay_media.MAX_SEGMENT_BYTES", 32
        ), patch("replay_media.open_media", side_effect=no_length):
            with self.assertRaises(replay_media.IncompleteReplay):
                replay_media.cached_media(MEDIA, lines, Path(directory))
            self.assertEqual(list(Path(directory).rglob("*.m3u8")), [])

    def test_total_bytes_across_segments_are_limited(self):
        lines = media_playlist("#EXTINF:2,", "a.ts", "#EXTINF:2,", "b.ts")
        with TemporaryDirectory() as directory, patch("replay_media.MAX_CACHE_BYTES", 10), patch(
            "replay_media.open_media", side_effect=lambda _: MediaResponse(b"123456")
        ):
            with self.assertRaises(replay_media.IncompleteReplay):
                replay_media.cached_media(MEDIA, lines, Path(directory))
            self.assertFalse(any(Path(directory).glob("*.m3u8")))

    def test_segment_that_is_actually_a_playlist_is_rejected(self):
        lines = media_playlist("#EXTINF:2,", "part.ts")
        nested = b"#EXTM3U\n#EXTINF:2,\nnext.ts\n#EXT-X-ENDLIST\n"
        with TemporaryDirectory() as directory, patch("replay_media.open_media", return_value=MediaResponse(nested)):
            with self.assertRaises(replay_media.IncompleteReplay):
                replay_media.cached_media(MEDIA, lines, Path(directory))
            self.assertFalse(any(Path(directory).glob("*.m3u8")))

    def test_off_provider_segment_or_init_is_rejected_before_download(self):
        for lines in [
            media_playlist("#EXTINF:2,", "https://unrelated.example/segment.ts"),
            media_playlist('#EXT-X-MAP:URI="https://unrelated.example/init.mp4"', "#EXTINF:2,", "part.m4s"),
        ]:
            with self.subTest(lines=lines), TemporaryDirectory() as directory, patch("replay_media.open_media") as fetch:
                with self.assertRaises(ValueError):
                    replay_media.cached_media(MEDIA, lines, Path(directory))
                fetch.assert_not_called()


@unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg is required to generate and decode the test replay")
class CachedReplayIntegrationTests(unittest.TestCase):
    def test_cached_fragmented_mp4_publishes_only_complete_positions(self):
        self.check_scan("fmp4")

    def test_cached_mpeg_ts_publishes_only_complete_positions(self):
        self.check_scan("mpegts")

    def check_scan(self, segment_type):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            font_file = Path(__file__).resolve().parents[2] / "referee/public/fonts/Outfit.ttf"
            font = ImageFont.truetype(str(font_file), 39)
            font.set_variation_by_axes([900])

            def scoreboard(home_score):
                overlay = Image.new("L", (340, 110), 244)
                draw = ImageDraw.Draw(overlay)
                draw.rectangle((170, 0, 339, 109), fill=20)
                draw.text((147, 54), str(home_score), font=font, fill=25, anchor="rs")
                draw.text((193, 54), "0", font=font, fill=196, anchor="ls")
                frame = Image.new("L", (1280, 720), 128)
                frame.paste(overlay, (470, 20))
                return frame.tobytes()

            subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", "gray",
                "-video_size", "1280x720", "-framerate", "1", "-i", "pipe:0", "-an",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "2",
                "-sc_threshold", "0", "-f", "hls", "-hls_list_size", "0", "-hls_time", "2",
                "-hls_segment_type", segment_type, "-hls_playlist_type", "vod", "720.m3u8",
            ], cwd=root, input=scoreboard(0) * 4 + scoreboard(1) * 4, check=True, timeout=20)
            master_url = ROOT + "master.m3u8"
            redirected_master = ROOT + "variants/master.m3u8"
            requested_rendition = ROOT + "variants/720.m3u8"
            segment_root = ROOT + "cdn/media/"
            master = ["#EXTM3U", "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080", "1080.m3u8",
                      "#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720", "720.m3u8"]
            media = (root / "720.m3u8").read_text().splitlines()
            manifests = {master_url: (redirected_master, master), requested_rendition: (segment_root + "720.m3u8", media)}
            official = [{"id": "839735bb-45b6-44ed-b0ba-571b659764ea", "team": "WHITE",
                         "event_type": "GOAL", "goal_id": None, "is_credited": True}]
            events_file = root / "events.json"
            events_file.write_text(json.dumps(official))
            output = root / "positions.json"

            def open_manifest(url):
                final_url, lines = manifests[url]
                return MediaResponse("\n".join(lines).encode(), url=final_url)

            def open_resource(url):
                self.assertTrue(url.startswith(segment_root))
                return MediaResponse((root / Path(urlsplit(url).path).name).read_bytes())

            def run(fetch):
                with patch.dict(os.environ, REPLAY_HLS_URL=master_url), patch.object(
                    sys, "argv", ["scan.py", str(events_file), str(output)]
                ), patch("scan.open_media", side_effect=open_manifest), patch(
                    "replay_media.open_media", side_effect=fetch
                ), patch("replay_media.time.sleep"), redirect_stderr(io.StringIO()):
                    return scan.main()

            self.assertEqual(run(open_resource), 0)
            self.assertEqual(json.loads(output.read_text()), {official[0]["id"]: 4})
            output.unlink()

            middle_segment = [line for line in media if line and not line.startswith("#")][1]

            def fail_one_segment(url):
                if url == segment_root + middle_segment:
                    return MediaResponse(b"x", 100)
                return open_resource(url)

            self.assertEqual(run(fail_one_segment), 1)
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
