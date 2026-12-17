"""Offline tests for the owner override in abos-gh-app. A local stand-in for the GitHub API; a throwaway key made here (never a real one).
Usage: BROKER=/path/to/abos-gh-app python3 -I test_owner_override.py"""
import json, os, subprocess, tempfile, threading, unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

BROKER = Path(os.environ.get("BROKER", Path(__file__).resolve().parent.parent / "bin/abos-gh-app"))
CALLS = []
INSTALL = {"second-owner": 222}   # owner -> installation id; a test may move an owner to another installation


class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body):
        b = json.dumps(body).encode(); self.send_response(code); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        CALLS.append(("GET", self.path, self.headers.get("Authorization", "")))
        if self.path == "/app": return self.send(200, {"slug": "example-app"})
        if self.path.startswith("/app/installations"):
            return self.send(200, [{"id": 111, "account": {"login": "first-owner"}, "repository_selection": "all", "suspended_at": None},
                                   {"id": INSTALL["second-owner"], "account": {"login": "Second-Owner"}, "repository_selection": "selected", "suspended_at": None},
                                   {"id": 333, "account": {"login": "gone-owner"}, "repository_selection": "all", "suspended_at": "2026-01-01T00:00:00Z"}])
        if self.path.startswith("/users/"): return self.send(200, {"id": 5})
        self.send(404, {"message": "no"})
    def do_POST(self):
        CALLS.append(("POST", self.path, self.headers.get("Authorization", "")))
        n = self.path.split("/")[3]; self.send(201, {"token": f"tok-for-{n}", "expires_at": "2099-01-01T00:00:00Z", "permissions": {}, "repository_selection": "all", "repositories": []})


class Broker(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), H); threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.tmp = tempfile.mkdtemp(prefix="broker-"); cls.key = Path(cls.tmp) / "k.pem"
        subprocess.run(["openssl", "genrsa", "-out", str(cls.key), "2048"], check=True, capture_output=True)

    @classmethod
    def tearDownClass(cls): cls.srv.shutdown()

    def setUp(self):
        CALLS.clear(); self.home = tempfile.mkdtemp(prefix="home-", dir=self.tmp)
        self.base = {"PATH": os.environ["PATH"], "HOME": self.home, "ABOS_HOME": self.home, "ABOS_GH_PROFILE": "codex", "ABOS_GH_API_URL": f"http://127.0.0.1:{self.srv.server_port}", "ABOS_GH_SECRET_BACKEND": "file"}
        r = self.run_b("import-key", str(self.key), "--app-id", "1", "--owner", "first-owner"); self.assertEqual(r.returncode, 0, r.stderr); CALLS.clear()

    def run_b(self, *a, **env): return subprocess.run([str(BROKER), *a], env={**self.base, **env}, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    def token(self, **env): return self.run_b("token", **env)
    def conf(self): return (Path(self.home) / "github-app/codex/config.env").read_text()

    def test_the_default_owner_is_unchanged(self):
        r = self.token(); self.assertEqual((r.returncode, r.stdout), (0, "tok-for-111"), r.stderr); self.assertNotIn(("GET", "/app/installations?per_page=100"), [c[:2] for c in CALLS])

    def test_another_owner_needs_the_allow_list(self):
        r = self.token(ABOS_GH_OWNER="second-owner"); self.assertNotEqual(r.returncode, 0); self.assertIn("not in ALLOWED_OWNERS", r.stderr); self.assertEqual(CALLS, [])
        self.assertEqual(self.run_b("set", "ALLOWED_OWNERS", "some-other-org").returncode, 0)
        r = self.token(ABOS_GH_OWNER="second-owner"); self.assertNotEqual(r.returncode, 0); self.assertEqual(CALLS, [])

    def test_an_allowed_owner_gets_its_own_installation_token_whatever_the_letter_case(self):
        self.run_b("set", "ALLOWED_OWNERS", "second-owner")
        for o in ("second-owner", "Second-Owner"):
            r = self.token(ABOS_GH_OWNER=o); self.assertEqual((r.returncode, r.stdout), (0, "tok-for-222"), r.stderr)
        self.assertEqual(self.token().stdout, "tok-for-111")   # the default owner never gets the other token, nor the reverse (separate cache keys)
        self.assertEqual(self.token(ABOS_GH_OWNER="second-owner").stdout, "tok-for-222")
        self.assertEqual([c for c in CALLS if c[0] == "POST"].count(("POST", "/app/installations/222/access_tokens", [x for x in CALLS if x[1].endswith("222/access_tokens")][0][2])), 1)  # minted once, then cached

    def test_an_owner_moved_to_another_installation_never_gets_the_old_installations_token(self):
        self.run_b("set", "ALLOWED_OWNERS", "second-owner")
        self.assertEqual(self.token(ABOS_GH_OWNER="second-owner").stdout, "tok-for-222"); self.assertEqual(self.token(ABOS_GH_OWNER="second-owner").stdout, "tok-for-222")
        INSTALL["second-owner"] = 444
        try: r = self.token(ABOS_GH_OWNER="second-owner"); self.assertEqual((r.returncode, r.stdout), (0, "tok-for-444"), r.stderr)
        finally: INSTALL["second-owner"] = 222
        self.assertEqual(self.token(ABOS_GH_OWNER="second-owner").stdout, "tok-for-222")   # back on the first: its own cache entry, still valid

    def test_profile_maintenance_is_refused_before_any_write_while_an_owner_is_named(self):
        self.run_b("set", "ALLOWED_OWNERS", "second-owner")
        def state(): return sorted((str(p.relative_to(self.home)), p.read_bytes()) for p in Path(self.home).rglob("*") if p.is_file())
        before = state(); calls = len(CALLS)
        for args in (["import-key", str(self.key), "--app-id", "9", "--owner", "x"], ["discover"], ["set", "ALLOWED_OWNERS", "x"], ["validate"], ["revoke"], ["forget"]):
            for o in ("second-owner", "first-owner"):
                r = self.run_b(*args, ABOS_GH_OWNER=o); self.assertNotEqual(r.returncode, 0, (args, o)); self.assertIn("maintains the profile", r.stderr)
        self.assertEqual(state(), before); self.assertEqual(len(CALLS), calls)

    def test_the_helper_erase_for_one_owner_leaves_the_other_owners_cache_intact(self):
        self.run_b("set", "ALLOWED_OWNERS", "second-owner")
        self.assertEqual(self.token().stdout, "tok-for-111"); self.assertEqual(self.token(ABOS_GH_OWNER="second-owner").stdout, "tok-for-222")
        index = Path(self.home) / "github-app/codex/token-index"; before = index.read_text(); CALLS.clear()
        def erase(path, **env): return subprocess.run([str(BROKER), "git-credential", "erase"], input=f"protocol=https\nhost=github.com\npath={path}\n\n", env={**self.base, **env}, capture_output=True, text=True)
        for owner, path, other in (("second-owner", "second-owner/x.git", None), ("first-owner", "first-owner/x.git", None)):
            erase(path, ABOS_GH_OWNER=owner)                                              # an auth failure for this owner
            self.assertEqual(index.read_text(), before); self.assertEqual([c for c in CALLS if c[0] == "DELETE"], [])
        self.assertEqual(self.token().stdout, "tok-for-111"); self.assertEqual(self.token(ABOS_GH_OWNER="second-owner").stdout, "tok-for-222")
        self.assertEqual([c for c in CALLS if c[0] == "POST"], [])                           # both still served from their caches: nothing was revoked or re-minted
        r = self.run_b("revoke", ABOS_GH_OWNER="second-owner"); self.assertNotEqual(r.returncode, 0)

    def test_a_suspended_or_missing_installation_is_refused(self):
        self.run_b("set", "ALLOWED_OWNERS", "gone-owner,not-installed")
        for o in ("gone-owner", "not-installed"):
            r = self.token(ABOS_GH_OWNER=o); self.assertNotEqual(r.returncode, 0); self.assertIn("not installed", r.stderr); self.assertEqual(r.stdout, "")

    def test_a_bad_owner_name_is_refused(self):
        self.run_b("set", "ALLOWED_OWNERS", "second-owner")
        for o in ("../x", "a b", "second-owner,x", "x;y"): self.assertNotEqual(self.token(ABOS_GH_OWNER=o).returncode, 0, o)

    def test_the_config_is_never_rewritten_under_an_override(self):
        self.run_b("set", "ALLOWED_OWNERS", "second-owner"); before = self.conf()
        r = self.run_b("set", "REQUIRED_REPOS", "x", ABOS_GH_OWNER="second-owner"); self.assertNotEqual(r.returncode, 0); self.assertEqual(self.conf(), before)
        r = self.run_b("discover", ABOS_GH_OWNER="second-owner"); self.assertNotEqual(r.returncode, 0); self.assertEqual(self.conf(), before); self.assertIn("OWNER=first-owner", self.conf())

    def test_git_credentials_follow_the_owner_asked_for_and_no_other(self):
        self.run_b("set", "ALLOWED_OWNERS", "second-owner")
        def cred(path, **env): return subprocess.run([str(BROKER), "git-credential", "get"], input=f"protocol=https\nhost=github.com\npath={path}\n\n", env={**self.base, **env}, capture_output=True, text=True).stdout
        self.assertIn("tok-for-222", cred("second-owner/example-platform.git", ABOS_GH_OWNER="second-owner"))
        self.assertEqual(cred("first-owner/x.git", ABOS_GH_OWNER="second-owner"), "quit=1\n")
        self.assertEqual(cred("second-owner/example-platform.git"), "quit=1\n")
        self.assertIn("tok-for-111", cred("first-owner/x.git"))


if __name__ == "__main__": unittest.main()
