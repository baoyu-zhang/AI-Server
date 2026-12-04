"""Python 版快速开始：pip 不需要安装任何第三方包。"""

import os

from ai_server_client import AiClient

client = AiClient(
    base_url=os.environ.get("AI_SERVER_URL", "http://127.0.0.1:3000"),
    api_key=os.environ.get("AI_API_KEY"),
    tenant_id=os.environ.get("AI_TENANT_ID", ""),
    transport="openai",
    webhook_secret=os.environ.get("AI_WEBHOOK_SECRET"),
    sso_secret=os.environ.get("AI_SSO_SECRET"),
)

print("健康检查:", client.health())

for event in client.chat([{"role": "user", "content": "用一句话说明什么是 RAG"}]):
    if event["type"] == "text":
        print(event["delta"], end="")
    elif event["type"] == "usage":
        print("\n用量:", event)

print("\nSSO 票据:", client.sso_ticket("emp-1001", "张三")[:40] + "...")
print("MCP 配置:", client.mcp_env_line(name="our-oa", url="https://oa.example.com/mcp", allow_tools=["queryEmployee"]))
print("Webhook 注册需 session token: client.webhook_register(url, session_token=...)")
