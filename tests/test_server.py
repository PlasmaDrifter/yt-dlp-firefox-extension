import http.client
import io
import json
import threading
from pathlib import Path

import pytest

from bridge import server


@pytest.fixture(autouse=True)
def reset_state():
    with server.jobs_lock:
        server.active_jobs.clear()
    with server._CONFIG_CACHE_LOCK:
        server._CONFIG_CACHE = None
    yield
    with server.jobs_lock:
        server.active_jobs.clear()


def test_validate_url_and_title():
    assert server.validate_url("https://example.com/watch?v=1") == "https://example.com/watch?v=1"
    assert server.validate_url("http://example.com/vid.mp4") == "http://example.com/vid.mp4"
    assert server.validate_url("blob:https://youtube.com/123") is None
    assert server.validate_url("javascript:alert(1)") is None
    assert server.validate_url("file:///etc/passwd") is None
    assert server.validate_url("https://example.com/a\nb") is None
    assert server.validate_url("") is None
    assert server.sanitize_title("Test\nTitle\x00Here", "fallback") == "Test Title Here"
    assert server.sanitize_title("   ", "fallback") == "fallback"


def test_host_and_origin_validation():
    assert server.is_allowed_host("127.0.0.1:16800", 16800)
    assert server.is_allowed_host("localhost:16800", 16800)
    assert not server.is_allowed_host("evil.example:16800", 16800)
    assert not server.is_allowed_host(None, 16800)

    assert server.is_allowed_origin(None)
    assert server.is_allowed_origin("moz-extension://1234-5678")
    assert not server.is_allowed_origin("https://evil.example")
    assert not server.is_allowed_origin("http://127.0.0.1:8080")
    assert not server.is_allowed_origin("moz-extension://1234\r\nSet-Cookie: evil=1")
    assert not server.is_allowed_origin("moz-extension://1234\n")
    assert not server.is_allowed_origin("moz-extension://1234/path")


def test_validate_extra_args_allowlist():
    ok = server.validate_extra_args
    assert ok(None) == ([], "")
    assert ok([]) == ([], "")
    assert ok(["--cookies-from-browser", "firefox"]) == (["--cookies-from-browser", "firefox"], "")
    assert ok(["--cookies-from-browser=firefox:default-release"])[0] == [
        "--cookies-from-browser",
        "firefox:default-release",
    ]
    assert ok(["-f", "bv*[height<=1080]+ba/b", "--embed-subs", "--sub-langs", "en.*,-live_chat"])[0] == [
        "-f",
        "bv*[height<=1080]+ba/b",
        "--embed-subs",
        "--sub-langs",
        "en.*,-live_chat",
    ]
    assert ok(["-N", "4", "--limit-rate", "2.5M", "-R", "infinite"])[0] == [
        "-N", "4", "--limit-rate", "2.5M", "-R", "infinite",
    ]

    # Dangerous or unknown options are rejected, including abbreviations and bundling
    for bad in (
        ["--exec", "touch /tmp/pwned"],
        ["--exec-before-download", "x"],
        ["-o", "~/.bashrc"],
        ["--output", "/etc/x"],
        ["-P", "/"],
        ["--paths", "/"],
        ["--config-locations", "/tmp/evil.conf"],
        ["--downloader", "/bin/sh"],
        ["--cookies", "/tmp/c.txt"],
        ["-a", "/etc/passwd"],
        ["--exe", "x"],
        ["-xk"],
        ["-fbest"],
        ["-f=best"],
        ["https://other.example/video"],
    ):
        args, err = ok(bad)
        assert args is None, bad
        assert err

    # Values are checked and can't smuggle in another option
    assert ok(["-f", "--exec=touch /tmp/x"])[0] is None
    assert ok(["--cookies-from-browser", "netscape"])[0] is None
    assert ok(["--limit-rate", "fast"])[0] is None
    assert ok(["--embed-subs=yes"])[0] is None
    assert ok(["-f"])[0] is None
    assert ok(["-f", "best\nX"])[0] is None  # control characters are rejected
    assert ok(["-f", "best\x00"])[0] is None
    assert ok("--embed-subs")[0] is None
    assert ok([1, 2])[0] is None
    assert ok(["--no-mtime"] * (server.MAX_EXTRA_ARGS + 1))[0] is None


def test_config_destination_parsing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cfg_dir = tmp_path / ".config" / "yt-dlp"
    cfg_dir.mkdir(parents=True)
    cfg_file = cfg_dir / "config"
    cfg_file.write_text(
        "# comment\n"
        "-P temp:/tmp/yt-temp\n"
        '-P "home:' + str(tmp_path / "Videos Space") + '" -f best\n',
        encoding="utf-8",
    )
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / ".config"))
    display, expanded = server.resolve_destination_paths()
    assert expanded == str(tmp_path / "Videos Space")
    assert display == "~/Videos Space"


def test_find_ytdlp_checks_local_bin(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    local_bin = tmp_path / ".local" / "bin"
    local_bin.mkdir(parents=True)
    fake_bin = local_bin / "yt-dlp"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_bin.chmod(0o755)

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(server.shutil, "which", lambda _name: None)
    monkeypatch.setattr(server.platform, "system", lambda: "Linux")
    monkeypatch.setattr(server.os.path, "isfile", lambda p: p == str(fake_bin))
    monkeypatch.setattr(server.os, "access", lambda p, m: p == str(fake_bin))

    assert server.find_ytdlp() == str(fake_bin)


def test_monitor_download_parses_progress_postproc_and_error():
    lines = [
        "[download] Destination: /tmp/My Video [abc1234].mp4\n",
        "[download]  42.5% of ~ 100.00MiB at  4.50MiB/s ETA 00:12\n",
        "[download] 100% of 100.00MiB in 00:22 at 4.55MiB/s\n",
        "[VideoRemuxer] Not remuxing video\n",
    ]

    class FakeProc:
        stdout = io.StringIO("".join(lines))
        returncode = 0

        def wait(self):
            return 0

    job_id = "dl-test-1"
    with server.jobs_lock:
        server.active_jobs[job_id] = {
            "id": job_id,
            "url": "https://example.com/v",
            "title": "initial",
            "mode": "default",
            "percent": 0.0,
            "speed": "",
            "eta": "",
            "size": "",
            "status": "starting",
            "error": "",
            "filename": "",
            "proc": None,
            "created_at": 0.0,
            "updated_at": 0.0,
            "finished_at": None,
        }

    server.monitor_download(job_id, FakeProc(), "https://example.com/v", False)  # type: ignore[arg-type]
    job = server.active_jobs[job_id]
    assert job["status"] == "completed"
    assert job["percent"] == 100.0
    assert job["title"] == "My Video"
    assert job["size"] == "100.00MiB"

    class FailProc:
        stdout = io.StringIO("ERROR: Video unavailable\n")
        returncode = 1

        def wait(self):
            return 1

    job_id2 = "dl-test-2"
    with server.jobs_lock:
        server.active_jobs[job_id2] = {
            "id": job_id2,
            "url": "https://example.com/v2",
            "title": "initial",
            "mode": "default",
            "percent": 0.0,
            "speed": "",
            "eta": "",
            "size": "",
            "status": "starting",
            "error": "",
            "filename": "",
            "proc": None,
            "created_at": 0.0,
            "updated_at": 0.0,
            "finished_at": None,
        }

    server.monitor_download(job_id2, FailProc(), "https://example.com/v2", False)  # type: ignore[arg-type]
    assert server.active_jobs[job_id2]["status"] == "error"
    assert server.active_jobs[job_id2]["error"] == "Video unavailable"


def test_http_server_security_and_download_flow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    httpd = server.ReusableServer(("127.0.0.1", 0), server.YtDlpHandler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    monkeypatch.setattr(server, "find_ytdlp", lambda: "/usr/bin/yt-dlp")
    monkeypatch.setattr(server, "resolve_destination_paths", lambda: (str(tmp_path), str(tmp_path)))

    launched_cmds: list[list[str]] = []

    class FakePopen:
        def __init__(self, cmd, **_kwargs):
            launched_cmds.append(cmd)
            self.pid = 99999
            self.stdout = io.StringIO("[download] 100% of 10.00MiB in 00:01 at 10.00MiB/s\n")
            self.returncode = 0

        def poll(self):
            return 0

        def wait(self):
            return 0

    monkeypatch.setattr(server.subprocess, "Popen", FakePopen)

    try:
        # 1. Reject bad Host header
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        conn.request("GET", "/health", headers={"Host": "evil.com"})
        assert conn.getresponse().status == 403
        conn.close()

        # 2. Reject web Origin and CRLF header-splitting Origin
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        conn.request("GET", "/downloads", headers={"Origin": "https://evil.example"})
        assert conn.getresponse().status == 403
        conn.close()

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        conn.request("GET", "/downloads", headers={"Origin": "moz-extension://abc/extra"})
        assert conn.getresponse().status == 403
        conn.close()

        # 3. Reject non-JSON POST (CSRF simple request protection)
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        conn.request(
            "POST",
            "/download",
            body='{"url":"https://example.com/video"}',
            headers={"Content-Type": "text/plain", "Origin": "moz-extension://abc"},
        )
        assert conn.getresponse().status == 415
        conn.close()

        # 4. Valid extension download request uses '--' and mode flags
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        body = json.dumps({"url": "https://example.com/video", "title": "Vid", "mode": "single", "notify": False})
        conn.request(
            "POST",
            "/download",
            body=body,
            headers={"Content-Type": "application/json", "Origin": "moz-extension://abc"},
        )
        resp = conn.getresponse()
        assert resp.status == 200
        payload = json.loads(resp.read().decode("utf-8"))
        assert payload["status"] == "success"
        assert payload["job_id"].startswith("dl-")
        assert launched_cmds == [["/usr/bin/yt-dlp", "--newline", "--no-playlist", "--", "https://example.com/video"]]
        conn.close()

        # 5. Allowed extra args are placed after mode flags and before '--'
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        body = json.dumps(
            {
                "url": "https://example.com/video2",
                "mode": "audio",
                "notify": False,
                "extra_args": ["--cookies-from-browser", "firefox", "--embed-metadata"],
            }
        )
        conn.request(
            "POST",
            "/download",
            body=body,
            headers={"Content-Type": "application/json", "Origin": "moz-extension://abc"},
        )
        assert conn.getresponse().status == 200
        assert launched_cmds[-1] == [
            "/usr/bin/yt-dlp",
            "--newline",
            "-x",
            "--cookies-from-browser",
            "firefox",
            "--embed-metadata",
            "--",
            "https://example.com/video2",
        ]
        conn.close()

        # 6. Disallowed extra args are rejected without launching yt-dlp
        launched_before = len(launched_cmds)
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        body = json.dumps({"url": "https://example.com/video3", "extra_args": ["--exec", "touch /tmp/pwned"]})
        conn.request(
            "POST",
            "/download",
            body=body,
            headers={"Content-Type": "application/json", "Origin": "moz-extension://abc"},
        )
        resp = conn.getresponse()
        assert resp.status == 400
        assert "--exec" in json.loads(resp.read().decode("utf-8"))["error"]
        assert len(launched_cmds) == launched_before
        conn.close()

        # 7. /validate-args answers with the same allowlist and never launches yt-dlp
        for extra, expected_ok in (
            (["--cookies-from-browser", "firefox"], True),
            (["--exec", "touch /tmp/pwned"], False),
        ):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
            conn.request(
                "POST",
                "/validate-args",
                body=json.dumps({"extra_args": extra}),
                headers={"Content-Type": "application/json", "Origin": "moz-extension://abc"},
            )
            resp = conn.getresponse()
            assert resp.status == 200
            result = json.loads(resp.read().decode("utf-8"))
            assert result["ok"] is expected_ok
            if not expected_ok:
                assert "--exec" in result["error"]
            conn.close()
        assert len(launched_cmds) == launched_before
    finally:
        httpd.shutdown()
        httpd.server_close()
