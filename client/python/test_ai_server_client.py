"""AI-Server Python SDK 测试：python -m unittest -v test_ai_server_client.py"""

import hashlib
import hmac
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from ai_server_client import AiClient, AiClientError, sign_ticket, verify_signature

LAST_HEADERS = {}
LAST_BODY = {}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _json(self, status, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _sse(self, events):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in events:
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode("utf-8"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def _body(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            return {}

    def do_GET(self):
        global LAST_HEADERS
        LAST_HEADERS = dict(self.headers)
        path = urlparse(self.path).path
        if path == "/api/health":
            return self._json(200, {"ok": True, "ready": True, "build": {"version": "1.0.0"}})
        if path == "/api/auth/me":
            return self._json(200, {"ok": True, "user": {"username": "tester", "role": "user"}})
        if path == "/api/models":
            return self._json(200, {"ok": True, "data": [{"id": "deepseek-chat"}]})
        if path == "/api/mcp":
            return self._json(200, {"ok": True, "servers": [], "tools": []})
        if path == "/api/memory":
            return self._json(200, {"ok": True, "data": [{"id": 1, "content": "偏好简洁"}]})
        if path == "/api/memory/stats":
            return self._json(200, {"ok": True, "total": 1, "cap": 50})
        if path == "/api/memory/history":
            return self._json(200, {"ok": True, "data": []})
        if path == "/api/memory/export":
            return self._json(200, {"ok": True, "version": 1, "data": []})
        if path == "/api/unauthorized":
            return self._json(401, {"error": {"message": "未登录", "code": "UNAUTHORIZED"}})
        if path == "/api/usage":
            query = urlparse(self.path).query
            return self._json(200, {
                "ok": True,
                "detail": [{"model": "deepseek-chat", "inputTokens": 10, "outputTokens": 20}],
                "summary": {"totalTokens": 30, "costCNY": 0.01},
                "quota": {"used": 30, "limit": 1000, "remaining": 970},
                "tenantQuota": {"used": 300, "limit": 5000, "remaining": 4700},
                "limit": query.split("limit=")[1] if "limit=" in query else None,
            })
        if path == "/api/webhooks":
            return self._json(200, {"ok": True, "data": [{"id": "wh1", "url": "https://oa.example.com/hooks"}]})
        if path == "/api/webhooks/wh1/deliveries":
            return self._json(200, {"ok": True, "data": []})
        return self._json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        global LAST_HEADERS, LAST_BODY
        LAST_HEADERS = dict(self.headers)
        LAST_BODY = self._body()
        path = urlparse(self.path).path
        if path == "/v1/chat/completions":
            if LAST_BODY.get("stream"):
                return self._sse([
                    {"id": "c1", "model": "deepseek-chat", "choices": [{"delta": {"content": "你"}}]},
                    {"id": "c1", "model": "deepseek-chat", "choices": [{"delta": {"content": "好"}}]},
                    {"id": "c1", "choices": [], "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3}},
                    {"id": "c1", "choices": [{"delta": {}, "finish_reason": "stop"}]},
                ])
            return self._json(200, {
                "id": "c2", "model": "deepseek-chat",
                "choices": [{"message": {"content": "完整回答"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
            })
        if path == "/agui":
            return self._sse([
                {"type": "CUSTOM", "name": "memory_context", "value": {"injectedIds": [7, 8], "stats": {"total": 2}}},
                {"type": "TEXT_MESSAGE_CONTENT", "delta": "收到"},
                {"type": "TOOL_CALL_START", "toolCallId": "tc1", "toolName": "search_kb"},
                {"type": "TOOL_CALL_ARGS", "toolCallId": "tc1", "delta": '{"q":"x"}'},
                {"type": "TOOL_CALL_END", "toolCallId": "tc1"},
                {"type": "STATE_DELTA", "delta": [{"op": "add", "path": "/sources/-", "value": {"title": "手册"}}]},
                {"type": "RUN_FINISHED", "threadId": "t1", "runId": "r1", "outcome": {
                    "type": "interrupt", "interrupts": [{"id": "interrupt:tc2", "metadata": {"toolName": "delete", "input": {"id": 1}}}]}},
            ])
        if path == "/api/auth/sso":
            return self._json(200, {"ok": True, "token": "session-from-ticket", "user": {"username": "sso-oa-emp-1"}})
        if path == "/api/webhooks":
            return self._json(200, {"ok": True, "id": "wh1", "secret": "whsec"})
        if path in ("/api/memory", "/api/memory/reindex"):
            return self._json(200, {"ok": True, "operation": "ADD", "id": 2, **LAST_BODY})
        return self._json(404, {"error": {"message": "not found"}})

    def do_PATCH(self):
        global LAST_BODY
        path = urlparse(self.path).path
        LAST_BODY = self._body()
        if path.startswith("/api/memory/"):
            return self._json(200, {"ok": True, "id": int(path.rsplit("/", 1)[1]), **LAST_BODY})
        return self._json(404, {"error": {"message": "not found"}})

    def do_DELETE(self):
        path = urlparse(self.path).path
        if path.startswith("/api/memory/"):
            return self._json(200, {"ok": True})
        return self._json(404, {"error": {"message": "not found"}})


class TestAiClient(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def client(self, **kwargs):
        return AiClient(base_url=self.base_url, api_key="sk-test", tenant_id="acme", **kwargs)

    def test_auth_headers_and_public_health(self):
        c = self.client()
        self.assertTrue(c.health()["ok"])
        self.assertNotIn("Authorization", LAST_HEADERS)
        c.me()
        self.assertEqual(LAST_HEADERS["Authorization"], "Bearer sk-test")
        self.assertEqual(LAST_HEADERS["X-Tenant-Id"], "acme")

    def test_openai_stream(self):
        events = list(self.client().chat([{"role": "user", "content": "hi"}]))
        self.assertEqual([e["type"] for e in events], ["text", "text", "usage", "done"])
        self.assertEqual("".join(e["delta"] for e in events if e["type"] == "text"), "你好")
        self.assertEqual(next(e for e in events if e["type"] == "usage")["totalTokens"], 3)

    def test_openai_non_stream(self):
        text = self.client().chat_text([{"role": "user", "content": "hi"}], stream=False)
        self.assertEqual(text, "完整回答")

    def test_agui_events(self):
        events = list(self.client(transport="agui").chat([{"role": "user", "content": "查一下"}]))
        types = [e["type"] for e in events]
        self.assertIn("text", types)
        self.assertTrue(any(e["type"] == "tool" and e["phase"] == "end" and e["args"].get("q") == "x" for e in events))
        self.assertTrue(any(e["type"] == "sources" and e["items"][0]["title"] == "手册" for e in events))
        self.assertTrue(any(e["type"] == "approval" and e["id"] == "interrupt:tc2" for e in events))
        self.assertEqual(types[-1], "done")

    def test_webhook_verify_and_dedupe(self):
        c = self.client(webhook_secret="whsec")
        body = json.dumps({"event": "run.finished", "payload": {"threadId": "t1"}}).encode("utf-8")
        sig = "sha256=" + hmac.new(b"whsec", body, hashlib.sha256).hexdigest()
        first = c.webhook_handle(body, sig, "d1")
        second = c.webhook_handle(body, sig, "d1")
        self.assertFalse(first["duplicate"])
        self.assertTrue(second["duplicate"])
        self.assertEqual(first["event"], "run.finished")
        with self.assertRaises(AiClientError):
            c.webhook_handle(body, "sha256=bad", "d2")
        self.assertTrue(verify_signature(body, sig, "whsec"))

    def test_sso_ticket_and_login(self):
        c = self.client(sso_secret="sso-secret-32-bytes-long-value", sso_issuer="oa")
        ticket = c.sso_ticket("emp-1", "张三")
        self.assertEqual(len(ticket.split(".")), 2)
        payload = json.loads(__import__("base64").urlsafe_b64decode(ticket.split(".")[0] + "=="))
        self.assertEqual(payload["sub"], "emp-1")
        result = c.sso_login("emp-1", "张三")
        self.assertEqual(result["token"], "session-from-ticket")

    def test_webhook_register_requires_session(self):
        c = self.client()
        with self.assertRaises(AiClientError) as ctx:
            c.webhook_register("https://oa.example.com/hooks")
        self.assertEqual(ctx.exception.code, "SESSION_REQUIRED")
        result = c.webhook_register("https://oa.example.com/hooks", session_token="session-token")
        self.assertEqual(result["secret"], "whsec")
        self.assertEqual(LAST_HEADERS["Authorization"], "Bearer session-token")

    def test_usage_self_check(self):
        c = self.client()
        r = c.usage(limit=5)
        self.assertEqual(r["summary"]["totalTokens"], 30)
        self.assertEqual(r["quota"]["remaining"], 970)
        self.assertEqual(r["limit"], "5")
        self.assertEqual(LAST_HEADERS["Authorization"], "Bearer sk-test")

    def test_webhook_query_requires_session(self):
        c = self.client()
        with self.assertRaises(AiClientError) as ctx:
            c.webhook_list()
        self.assertEqual(ctx.exception.code, "SESSION_REQUIRED")
        with self.assertRaises(AiClientError):
            c.webhook_deliveries("wh1")
        self.assertEqual(c.webhook_list(session_token="session-token")["ok"], True)
        self.assertEqual(LAST_HEADERS["Authorization"], "Bearer session-token")
        self.assertEqual(c.webhook_deliveries("wh1", limit=3, session_token="session-token")["data"], [])
        self.assertEqual(LAST_HEADERS["Authorization"], "Bearer session-token")

    def test_memory_api_and_event(self):
        c = self.client()
        self.assertEqual(c.memory_list()["data"][0]["content"], "偏好简洁")
        self.assertEqual(c.memory_stats()["cap"], 50)
        self.assertEqual(c.memory_add("只看重稳定性")["operation"], "ADD")
        self.assertEqual(c.memory_update(3, {"importance": 90})["importance"], 90)
        self.assertTrue(c.memory_remove(3)["ok"])
        self.assertTrue(c.memory_history()["ok"])
        self.assertEqual(c.memory_export()["version"], 1)
        self.assertTrue(c.memory_reindex()["ok"])
        events = list(c.chat([{"role": "user", "content": "你好"}], transport="agui", memory_user_id="candidate-1"))
        mem = next(e for e in events if e["type"] == "memory")
        self.assertEqual(mem["action"], "inject")
        self.assertEqual(mem["injectedIds"], [7, 8])
        self.assertEqual(LAST_BODY["forwardedProps"]["memoryUserId"], "candidate-1")

    def test_mcp_env_line(self):
        c = self.client()
        line = c.mcp_env_line(name="our-oa", url="https://oa.example.com/mcp", allow_tools=["queryEmployee"])
        parsed = json.loads(line.split("=", 1)[1])
        self.assertEqual(parsed[0]["name"], "our-oa")
        self.assertEqual(parsed[0]["allowTools"], ["queryEmployee"])

    def test_error_normalized(self):
        with self.assertRaises(AiClientError) as ctx:
            self.client()._request("/api/unauthorized")
        self.assertEqual(ctx.exception.status, 401)
        self.assertEqual(ctx.exception.code, "UNAUTHORIZED")


if __name__ == "__main__":
    unittest.main()
