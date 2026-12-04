"""AI-Server 统一接入 SDK（纯标准库，Python >= 3.9）。

一个客户端覆盖 /v1、/agui、Webhook、MCP、SSO 与租户上下文。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Dict, Generator, Iterable, List, Optional


class AiClientError(Exception):
    def __init__(self, message: str, status: Optional[int] = None, code: Optional[str] = None,
                 retryable: bool = False, details: Any = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.retryable = retryable
        self.details = details


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_ticket(payload: Dict[str, Any], secret: str) -> str:
    body = _b64url(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    mac = _b64url(hmac.new(secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest())
    return f"{body}.{mac}"


def verify_signature(raw_body: bytes, signature: str, secret: str) -> bool:
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, str(signature or ""))


class AiClient:
    def __init__(self, base_url: str = "http://127.0.0.1:3000", api_key: Optional[str] = None,
                 session_token: Optional[str] = None, tenant_id: Optional[str] = None,
                 transport: str = "openai", model: str = "deepseek-chat", timeout: int = 60,
                 webhook_secret: Optional[str] = None, sso_secret: Optional[str] = None,
                 sso_issuer: str = "oa"):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key or os.environ.get("AI_SERVER_API_KEY")
        self.session_token = session_token or os.environ.get("AI_SERVER_SESSION_TOKEN")
        self.tenant_id = tenant_id or os.environ.get("AI_TENANT_ID") or ""
        self.transport = transport
        self.model = model
        self.timeout = timeout
        self.webhook_secret = webhook_secret or os.environ.get("AI_WEBHOOK_SECRET")
        self.sso_secret = sso_secret or os.environ.get("AI_SSO_SECRET")
        self.sso_issuer = sso_issuer
        self._seen_deliveries: Dict[str, float] = {}
        self._seen_ttl = 24 * 60 * 60

    def _url(self, path: str) -> str:
        return self.base_url + (path if path.startswith("/") else "/" + path)

    def _headers(self, auth: bool = True, token: Optional[str] = None) -> Dict[str, str]:
        headers = {"X-Request-Id": str(uuid.uuid4())}
        if auth:
            # token 显式传入时优先（Webhook 管理强制 session，不能让 api_key 抢先）
            bearer = token or self.api_key or self.session_token
            if bearer:
                headers["Authorization"] = "Bearer " + bearer
        if self.tenant_id:
            headers["X-Tenant-Id"] = self.tenant_id
        return headers

    @staticmethod
    def _decode(payload: bytes) -> Dict[str, Any]:
        if not payload:
            return {}
        try:
            return json.loads(payload.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {"message": payload.decode("utf-8", "replace")}

    def _request(self, path: str, method: str = "GET", body: Optional[Dict[str, Any]] = None,
                 auth: bool = True, token: Optional[str] = None) -> Dict[str, Any]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = self._headers(auth, token)
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self._url(path), data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return self._decode(resp.read())
        except urllib.error.HTTPError as exc:
            payload = self._decode(exc.read())
            inner = payload.get("error") if isinstance(payload.get("error"), dict) else {}
            message = inner.get("message") or payload.get("message") or payload.get("error") or f"HTTP {exc.code}"
            code = inner.get("code") or payload.get("code")
            if not code:
                code = {401: "UNAUTHORIZED", 403: "FORBIDDEN", 429: "RATE_LIMITED"}.get(exc.code, "SERVER_ERROR")
            raise AiClientError(str(message), exc.code, str(code), exc.code == 429 or exc.code >= 500, payload) from exc
        except urllib.error.URLError as exc:
            raise AiClientError(f"网络请求失败：{exc.reason}", code="NETWORK_ERROR") from exc

    def _stream_request(self, path: str, body: Dict[str, Any]) -> Iterable[bytes]:
        data = json.dumps(body).encode("utf-8")
        headers = self._headers()
        headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self._url(path), data=data, headers=headers, method="POST")
        try:
            resp = urllib.request.urlopen(req, timeout=self.timeout)
        except urllib.error.HTTPError as exc:
            payload = self._decode(exc.read())
            raise AiClientError(str(payload.get("message") or payload.get("error") or exc), exc.code) from exc
        return resp

    def health(self) -> Dict[str, Any]:
        return self._request("/api/health", auth=False)

    def me(self) -> Dict[str, Any]:
        return self._request("/api/auth/me")

    def models(self) -> Dict[str, Any]:
        return self._request("/api/models")

    def usage(self, limit: Optional[int] = None) -> Dict[str, Any]:
        """用量与配额自查：服务端 /api/usage 接受 API Key，返回 detail/summary/quota/tenantQuota。"""
        path = "/api/usage" + (f"?limit={int(limit)}" if limit and int(limit) > 0 else "")
        return self._request(path)

    def mcp_check(self) -> Dict[str, Any]:
        return self._request("/api/mcp")

    # ---- 长期记忆管理（与 Node SDK client.memory.* 对齐）----
    # memory_user_id：仅 admin 凭据生效，指定记忆归属的终端用户（替终端用户管理记忆池）。
    # 服务端三重校验：非 admin 忽略、目标用户必须存在、非法值回落调用方本人。
    @staticmethod
    def _mu(params: Optional[Dict[str, Any]] = None, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        out = dict(params or {})
        if memory_user_id and isinstance(memory_user_id, str):
            out["memoryUserId"] = memory_user_id
        return out

    @staticmethod
    def _mu_query(memory_user_id: Optional[str]) -> str:
        if memory_user_id and isinstance(memory_user_id, str):
            return "?memoryUserId=" + urllib.parse.quote(memory_user_id, safe="")
        return ""

    def memory_list(self, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """列出当前有效记忆（未被新事实取代的）"""
        return self._request("/api/memory" + self._mu_query(memory_user_id))

    def memory_stats(self, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """记忆统计：分层分布 / 容量 / 衰减档"""
        return self._request("/api/memory/stats" + self._mu_query(memory_user_id))

    def memory_add(self, content: str, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """手动写入一条事实；服务端 judge 自动去重与冲突取代"""
        return self._request("/api/memory", method="POST",
                             body=self._mu({"content": str(content or "").strip()}, memory_user_id))

    def memory_update(self, memory_id: Any, patch: Optional[Dict[str, Any]] = None,
                      memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """修改一条记忆（content / importance / category）"""
        return self._request(f"/api/memory/{urllib.parse.quote(str(memory_id), safe='')}",
                             method="PATCH", body=self._mu(patch or {}, memory_user_id))

    def memory_remove(self, memory_id: Any, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """删除一条记忆（同时清向量索引）"""
        return self._request(f"/api/memory/{urllib.parse.quote(str(memory_id), safe='')}"
                             + self._mu_query(memory_user_id), method="DELETE")

    def memory_clear_all(self, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """一键清空全部记忆（不可逆；服务端自动携带 confirm=yes）。admin 可指定终端用户"""
        query = "confirm=yes"
        if memory_user_id and isinstance(memory_user_id, str):
            query += "&memoryUserId=" + urllib.parse.quote(memory_user_id, safe="")
        return self._request(f"/api/memory/all?{query}", method="DELETE")

    def memory_history(self, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """被取代的历史记忆链"""
        return self._request("/api/memory/history" + self._mu_query(memory_user_id))

    def memory_export(self, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """导出全部记忆，用于换部署迁移"""
        return self._request("/api/memory/export" + self._mu_query(memory_user_id))

    def memory_reindex(self, memory_user_id: Optional[str] = None) -> Dict[str, Any]:
        """重建记忆向量索引（存量补建）"""
        return self._request("/api/memory/reindex", method="POST",
                             body=self._mu({}, memory_user_id))

    @staticmethod
    def _normalize_messages(messages: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
        out = []
        for message in messages:
            content = message.get("content", "")
            if isinstance(content, list):
                content = "".join(
                    part if isinstance(part, str) else str(part.get("text", ""))
                    for part in content
                )
            out.append({"role": message.get("role", "user"), "content": str(content)})
        return out

    @staticmethod
    def _iter_sse(resp: Iterable[bytes]) -> Generator[Dict[str, Any], None, None]:
        data_lines: List[str] = []
        for raw_line in resp:
            line = raw_line.decode("utf-8", "replace").rstrip("\r\n")
            if line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
                continue
            if not line and data_lines:
                data = "\n".join(data_lines)
                data_lines = []
                if data == "[DONE]":
                    return
                try:
                    yield json.loads(data)
                except ValueError:
                    yield {"type": "RAW", "content": data}
        if data_lines:
            data = "\n".join(data_lines)
            if data != "[DONE]":
                try:
                    yield json.loads(data)
                except ValueError:
                    yield {"type": "RAW", "content": data}

    def _agui_normalize(self, msg: Dict[str, Any], tools: Dict[str, Dict[str, str]]) -> Generator[Dict[str, Any], None, None]:
        kind = str(msg.get("type", ""))
        if kind == "TEXT_MESSAGE_CONTENT" and msg.get("delta"):
            yield {"type": "text", "delta": str(msg["delta"])}
        elif kind == "TOOL_CALL_START":
            tools[msg.get("toolCallId", "")] = {"name": msg.get("toolName", ""), "args": ""}
            yield {"type": "tool", "phase": "start", "toolCallId": msg.get("toolCallId"), "name": msg.get("toolName", ""), "args": {}}
        elif kind == "TOOL_CALL_ARGS":
            state = tools.setdefault(msg.get("toolCallId", ""), {"name": "", "args": ""})
            state["args"] += str(msg.get("delta", ""))
        elif kind == "TOOL_CALL_END":
            state = tools.get(msg.get("toolCallId", ""), {"name": "", "args": ""})
            try:
                args = json.loads(state["args"]) if state["args"] else {}
            except ValueError:
                args = {"raw": state["args"]}
            yield {"type": "tool", "phase": "end", "toolCallId": msg.get("toolCallId"), "name": state["name"], "args": args}
        elif kind == "TOOL_CALL_RESULT":
            yield {"type": "tool", "phase": "result", "toolCallId": msg.get("toolCallId"), "result": msg.get("content")}
        elif kind == "STATE_DELTA":
            for op in msg.get("delta") or []:
                if op.get("path") == "/sources/-":
                    value = op.get("value")
                    yield {"type": "sources", "items": value if isinstance(value, list) else [value]}
        elif kind == "CUSTOM":
            name = msg.get("name")
            value = msg.get("value") or {}
            if name == "memory_context":
                yield {"type": "memory", "action": "inject",
                       "injectedIds": value.get("injectedIds") or [], "stats": value.get("stats") or {}}
            elif name == "memory_change":
                yield {"type": "memory", "action": value.get("action") or "change", "items": value.get("items") or []}
            else:
                yield {"type": "notice", "name": name, "value": value}
        elif kind == "RUN_ERROR":
            yield {"type": "error", "code": str(msg.get("code", "INTERNAL_ERROR")), "message": str(msg.get("message", "服务异常"))}
        elif kind == "RUN_FINISHED":
            outcome = msg.get("outcome") or {}
            if outcome.get("type") == "interrupt":
                for item in outcome.get("interrupts") or []:
                    metadata = item.get("metadata") or {}
                    yield {"type": "approval", "id": item.get("id"), "message": item.get("message"),
                           "toolName": metadata.get("toolName", ""), "args": metadata.get("input", {})}
            yield {"type": "done", "threadId": msg.get("threadId"), "runId": msg.get("runId"), "outcome": outcome}

    def chat(self, messages: Iterable[Dict[str, Any]], stream: bool = True, transport: Optional[str] = None,
             session_id: Optional[str] = None, thread_id: Optional[str] = None, model: Optional[str] = None,
             thinking: Optional[bool] = None, resume: Optional[List[Dict[str, Any]]] = None,
             state: Optional[Dict[str, Any]] = None,
             memory_user_id: Optional[str] = None) -> Generator[Dict[str, Any], None, None]:
        transport = transport or self.transport
        normalized = self._normalize_messages(messages)
        if not normalized:
            raise AiClientError("messages 不能为空", code="BAD_REQUEST")

        if transport == "openai":
            body: Dict[str, Any] = {
                "model": model or self.model,
                "messages": normalized,
                "stream": bool(stream),
            }
            if session_id:
                body["x_session_id"] = str(session_id)[:64]
            if thinking is not None:
                body["x_thinking"] = bool(thinking)
            if not stream:
                result = self._request("/v1/chat/completions", "POST", body)
                choice = (result.get("choices") or [{}])[0]
                usage = result.get("usage") or {}
                yield {"type": "text", "delta": str((choice.get("message") or {}).get("content", ""))}
                yield {"type": "usage", "inputTokens": int(usage.get("prompt_tokens", 0)),
                       "outputTokens": int(usage.get("completion_tokens", 0)),
                       "totalTokens": int(usage.get("total_tokens", 0))}
                yield {"type": "done", "id": result.get("id"), "model": result.get("model"),
                       "finishReason": choice.get("finish_reason", "stop")}
                return
            resp = self._stream_request("/v1/chat/completions", body)
            try:
                for chunk in self._iter_sse(resp):
                    if chunk.get("error"):
                        yield {"type": "error", "code": str(chunk["error"].get("code", "STREAM_ERROR")),
                               "message": str(chunk["error"].get("message", chunk["error"]))}
                    usage = chunk.get("usage")
                    if usage and not chunk.get("choices"):
                        yield {"type": "usage", "inputTokens": int(usage.get("prompt_tokens", 0)),
                               "outputTokens": int(usage.get("completion_tokens", 0)),
                               "totalTokens": int(usage.get("total_tokens", 0))}
                    choice = (chunk.get("choices") or [{}])[0]
                    delta = choice.get("delta") or {}
                    if delta.get("content"):
                        yield {"type": "text", "delta": str(delta["content"])}
                    if choice.get("finish_reason"):
                        yield {"type": "done", "id": chunk.get("id"), "model": chunk.get("model"),
                               "finishReason": choice["finish_reason"]}
            finally:
                resp.close()
            return

        if transport == "agui":
            tid = thread_id or "thread-" + uuid.uuid4().hex
            body = {
                "threadId": tid,
                "runId": "run-" + uuid.uuid4().hex,
                "messages": [{"id": f"msg-{i + 1}", "role": m["role"], "content": m["content"]}
                             for i, m in enumerate(normalized)],
                "forwardedProps": {"sessionId": session_id or tid, "model": model or self.model},
                "state": dict(state or {}, sessionId=session_id or tid),
            }
            if thinking is not None:
                body["forwardedProps"]["thinking"] = bool(thinking)
            if memory_user_id:
                body["forwardedProps"]["memoryUserId"] = str(memory_user_id)
            if resume:
                body["resume"] = resume
            resp = self._stream_request("/agui", body)
            tools: Dict[str, Dict[str, str]] = {}
            try:
                for msg in self._iter_sse(resp):
                    yield from self._agui_normalize(msg, tools)
            finally:
                resp.close()
            return

        raise AiClientError(f"未知 transport：{transport}", code="BAD_TRANSPORT")

    def chat_text(self, messages: Iterable[Dict[str, Any]], **kwargs: Any) -> str:
        text = ""
        for event in self.chat(messages, **kwargs):
            if event["type"] == "text":
                text += event["delta"]
            if event["type"] == "error":
                raise AiClientError(event["message"], code=event["code"])
        return text

    def webhook_verify(self, raw_body: bytes, signature: str, secret: Optional[str] = None) -> bool:
        key = secret or self.webhook_secret
        if not key:
            raise AiClientError("缺少 Webhook secret", code="MISSING_SECRET")
        if isinstance(raw_body, str):
            raw_body = raw_body.encode("utf-8")
        return verify_signature(raw_body, signature, key)

    def webhook_handle(self, raw_body: bytes, signature: str, delivery_id: str = "",
                       secret: Optional[str] = None, event_header: str = "") -> Dict[str, Any]:
        if not self.webhook_verify(raw_body, signature, secret):
            raise AiClientError("签名校验失败", 401, "INVALID_SIGNATURE")
        if isinstance(raw_body, str):
            raw_body = raw_body.encode("utf-8")
        payload = json.loads(raw_body.decode("utf-8"))
        did = str(delivery_id or "")
        now = time.time()
        for key, expires in list(self._seen_deliveries.items()):
            if expires <= now:
                del self._seen_deliveries[key]
        duplicate = bool(did and did in self._seen_deliveries)
        if did:
            self._seen_deliveries[did] = now + self._seen_ttl
        return {
            "event": payload.get("event") or event_header,
            "payload": payload.get("payload") or {},
            "timestamp": payload.get("timestamp", 0),
            "deliveryId": did,
            "duplicate": duplicate,
        }

    def webhook_register(self, url: str, events: Optional[List[str]] = None,
                         session_token: Optional[str] = None) -> Dict[str, Any]:
        token = session_token or self.session_token
        if not token:
            raise AiClientError("注册 Webhook 需要 session token，API Key 无权限", 403, "SESSION_REQUIRED")
        req = urllib.request.Request(
            self._url("/api/webhooks"),
            data=json.dumps({"url": url, "events": events or ["run.finished", "approval.pending"]}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + token},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return self._decode(resp.read())

    def _webhook_session(self, session_token: Optional[str] = None) -> str:
        token = session_token or self.session_token
        if not token:
            raise AiClientError("查询 Webhook 需要 session token，API Key 无权限", 403, "SESSION_REQUIRED")
        return token

    def webhook_list(self, session_token: Optional[str] = None) -> Dict[str, Any]:
        return self._request("/api/webhooks", token=self._webhook_session(session_token))

    def webhook_deliveries(self, webhook_id: str, limit: int = 20,
                           session_token: Optional[str] = None) -> Dict[str, Any]:
        """投递记录对账：webhook_id 必须属于当前用户；传 limit 控制条数。"""
        path = "/api/webhooks/" + urllib.parse.quote(str(webhook_id), safe="") + f"/deliveries?limit={int(limit) or 20}"
        return self._request(path, token=self._webhook_session(session_token))

    def sso_ticket(self, sub: str, name: str = "", ttl: int = 120,
                   iss: Optional[str] = None, secret: Optional[str] = None) -> str:
        key = secret or self.sso_secret
        if not key:
            raise AiClientError("签票需要 secret", code="MISSING_SECRET")
        now = int(time.time())
        return sign_ticket({
            "iss": iss or self.sso_issuer,
            "sub": sub,
            "name": name,
            "iat": now,
            "exp": now + ttl,
            "jti": str(uuid.uuid4()),
        }, key)

    def sso_login(self, sub: str, name: str = "", **kwargs: Any) -> Dict[str, Any]:
        ticket = self.sso_ticket(sub, name, **kwargs)
        return self._request("/api/auth/sso", "POST", {"ticket": ticket}, auth=False)

    def sso_verify_logout(self, raw_body: bytes, signature: str, secret: Optional[str] = None) -> Dict[str, Any]:
        if not self.webhook_verify(raw_body, signature, secret):
            raise AiClientError("SSO 登出通知验签失败", 401, "INVALID_SIGNATURE")
        if isinstance(raw_body, str):
            raw_body = raw_body.encode("utf-8")
        payload = json.loads(raw_body.decode("utf-8"))
        if payload.get("event") != "logout":
            raise AiClientError("不是 logout 事件", code="INVALID_EVENT")
        return payload

    def mcp_config(self, name: str = "our-system", transport: str = "http", url: str = "",
                   headers: Optional[Dict[str, str]] = None, allow_tools: Optional[List[str]] = None,
                   require_approval: Any = "auto", enabled: bool = True) -> Dict[str, Any]:
        return {
            "name": name,
            "transport": transport,
            "url": url,
            "headers": headers or {},
            "enabled": enabled,
            "requireApproval": require_approval,
            "allowTools": allow_tools or [],
        }

    def mcp_env_line(self, **kwargs: Any) -> str:
        return "MCP_SERVERS=" + json.dumps([self.mcp_config(**kwargs)], ensure_ascii=False, separators=(",", ":"))


__all__ = ["AiClient", "AiClientError", "sign_ticket", "verify_signature"]
