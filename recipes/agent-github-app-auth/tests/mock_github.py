"""Minimal mock of the GitHub REST endpoints used by abos-gh-app.

Verifies RS256 app JWTs against a public key using the openssl CLI, mints
installation tokens and records how many were minted so tests can check
caching and renewal. MOCK_GRANTED_FILE, if it exists, holds the App's granted
permissions as JSON (read on every request) to simulate a reduced App; issue and
pull-request reads then return 403 without the matching permission. The last
token request body is recorded in the state file. Run with: python3 -I mock_github.py PORT PUBKEY APP_ID STATEFILE
"""
import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT, PUBKEY, APP_ID, STATE = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
OWNER = "example-owner"
REPOS = ["repo-one", "repo-two"]
GRANTED = {"metadata": "read", "contents": "write", "issues": "write", "pull_requests": "write"}
TTL = int(os.environ.get("MOCK_TOKEN_TTL", "3600"))
lock = threading.Lock()
tokens = {}
mints = 0
ISSUES = {"repo-one": [], "repo-two": []}
COMMENTS = {"repo-one": [], "repo-two": []}
FAIL_REPO = os.environ.get("MOCK_FAIL_REPO_FILE")
GRANTED_FILE = os.environ.get("MOCK_GRANTED_FILE")
last_req = None


def granted():
    if GRANTED_FILE and os.path.exists(GRANTED_FILE):
        with open(GRANTED_FILE) as f:
            return json.load(f)
    return GRANTED


def save():
    with open(STATE, "w") as f:
        json.dump({"mints": mints, "live": len(tokens), "last_req": last_req}, f)


def b64d(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def verify_jwt(tok):
    try:
        h, p, s = tok.split(".")
        header, payload = json.loads(b64d(h)), json.loads(b64d(p))
    except Exception:
        return "malformed jwt"
    if header.get("alg") != "RS256":
        return "bad alg"
    now = time.time()
    if str(payload.get("iss")) != APP_ID:
        return "bad iss"
    if not (payload["iat"] <= now + 1 and payload["exp"] > now and payload["exp"] - payload["iat"] <= 600):
        return "bad times"
    with tempfile.NamedTemporaryFile(delete=False) as sig:
        sig.write(b64d(s))
    try:
        r = subprocess.run(["openssl", "dgst", "-sha256", "-verify", PUBKEY, "-signature", sig.name],
                           input=f"{h}.{p}".encode(), capture_output=True)
    finally:
        os.unlink(sig.name)
    return None if r.returncode == 0 else "bad signature"


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, obj=None):
        body = b"" if obj is None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def bearer(self):
        a = self.headers.get("Authorization", "")
        return a[7:] if a.startswith("Bearer ") else None

    def app_auth(self):
        err = verify_jwt(self.bearer() or "")
        if err:
            self.send(401, {"message": err})
            return False
        return True

    def inst_auth(self):
        t = tokens.get(self.bearer() or "")
        if not t or t["exp"] < time.time():
            self.send(401, {"message": "Bad credentials"})
            return None
        return t

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/app":
            if self.app_auth():
                self.send(200, {"id": int(APP_ID), "slug": "test-agent-app", "permissions": granted()})
        elif path == "/app/installations":
            if self.app_auth():
                self.send(200, [{"id": 4242, "account": {"login": OWNER}, "repository_selection": "selected",
                                 "suspended_at": None}])
        elif path == "/users/test-agent-app[bot]" or path == "/users/test-agent-app%5Bbot%5D":
            self.send(200, {"id": 9999, "login": "test-agent-app[bot]"})
        elif path == "/installation/repositories":
            t = self.inst_auth()
            if t:
                names = t["repos"] or REPOS
                self.send(200, {"total_count": len(names), "repositories": [{"name": n} for n in names]})
        elif path.startswith(f"/repos/{OWNER}/") and path.split("/")[4:5] in (["issues"], ["pulls"]):
            t = self.inst_auth()
            if not t:
                return
            name = path.split("/")[3]
            need = "issues" if path.split("/")[4] == "issues" else "pull_requests"
            if need not in t["perms"]:
                return self.send(403, {"message": "Resource not accessible by integration"})
            if FAIL_REPO and os.path.exists(FAIL_REPO) and open(FAIL_REPO).read().strip() == name:
                return self.send(500, {"message": "injected failure"})
            q = dict(p.split("=", 1) for p in self.path.split("?", 1)[1].split("&")) if "?" in self.path else {}
            since = q.get("since", "")
            rest = path.split("/")[4:]
            per_page = int(q.get("per_page", "30"))
            if rest == ["issues"]:
                rows = [i for i in ISSUES[name] if i["updated_at"] >= since]
            elif rest == ["issues", "comments"]:
                rows = [c for c in COMMENTS[name] if c["updated_at"] >= since]
            else:
                rows = []
            if rest in (["issues"], ["issues", "comments"]):
                self.send(200, sorted(rows, key=lambda r: r["updated_at"])[:per_page])
            else:
                self.send(200, [])
        elif path.startswith(f"/repos/{OWNER}/"):
            t = self.inst_auth()
            if t:
                name = path.split("/")[3]
                if name in (t["repos"] or REPOS):
                    self.send(200, {"name": name, "full_name": f"{OWNER}/{name}"})
                else:
                    self.send(404, {"message": "Not Found"})
        else:
            self.send(404, {"message": "Not Found"})

    def do_POST(self):
        global mints, last_req
        if self.path.startswith("/_fixture/"):
            n = int(self.headers.get("Content-Length", "0"))
            obj = json.loads(self.rfile.read(n))
            kind, repo = self.path.split("/")[2:4]
            (ISSUES if kind == "issue" else COMMENTS)[repo].append(obj)
            return self.send(201, {})
        if self.path == "/app/installations/4242/access_tokens":
            if not self.app_auth():
                return
            n = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(n) or b"{}")
            with lock:
                last_req = req
                save()
            grant = granted()
            repos = req.get("repositories") or []
            if any(r not in REPOS for r in repos):
                return self.send(422, {"message": "repository not in installation"})
            perms = req.get("permissions") or grant
            for k, v in perms.items():
                if k not in grant or (v == "write" and grant[k] == "read"):
                    return self.send(422, {"message": f"permission {k}:{v} exceeds installation"})
            with lock:
                mints += 1
                tok = f"ghs_mock{mints:04d}"
                exp = int(time.time()) + TTL
                tokens[tok] = {"exp": exp, "repos": repos, "perms": perms}
                save()
            self.send(201, {"token": tok, "expires_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(exp)),
                            "permissions": perms, "repository_selection": "selected",
                            "repositories": [{"name": r} for r in repos]})
        else:
            self.send(404, {"message": "Not Found"})

    def do_DELETE(self):
        if self.path == "/installation/token":
            with lock:
                if tokens.pop(self.bearer() or "", None) is not None:
                    save()
                    return self.send(204)
            self.send(401, {"message": "Bad credentials"})
        else:
            self.send(404, {"message": "Not Found"})


save()
ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
