#!/usr/bin/python3
"""Local synthetic provider. Retain only the fact that the requested turn started."""
import json
from pathlib import Path
import sys
import time
import uuid

root = Path(__file__).resolve().parent
if "--version" in sys.argv:
    print("codex-cli 0.145.0")
    sys.exit()
models = [{"id":"gpt-5.6-sol","model":"gpt-5.6-sol","displayName":"Fixture","description":"Local fixture",
           "hidden":False,"isDefault":True,"defaultReasoningEffort":"medium",
           "supportedReasoningEfforts":[{"reasoningEffort":"medium","description":"medium"}]}]
thread = str(uuid.uuid4())

def send(value):
    print(json.dumps({"jsonrpc":"2.0", **value}), flush=True)

for line in sys.stdin:
    message=json.loads(line)
    if "id" not in message or "method" not in message: continue
    method=message["method"]
    if method in ("initialize","account/read"):
        (root/method.replace("/","-")).touch(mode=0o600)
    params=message.get("params") or {}
    result={}
    if method == "initialize":
        result={"userAgent":"fixture/0.145.0","codexHome":str(root),"platformFamily":"unix","platformOs":"macos"}
    elif method == "account/read":
        result={"account":{"type":"apiKey"},"requiresOpenaiAuth":False}
    elif method == "model/list":
        result={"data":models,"nextCursor":None}
    elif method in ("skills/list","mcpServerStatus/list"):
        result={"data":[],"nextCursor":None}
    elif method in ("thread/start","thread/resume"):
        thread=params.get("threadId") or thread
        cwd=params.get("cwd") or str(root)
        now=int(time.time())
        result={"thread":{"id":thread,"sessionId":thread,"preview":"","ephemeral":False,"modelProvider":"openai",
                          "createdAt":now,"updatedAt":now,"status":{"type":"idle"},"cwd":cwd,
                          "cliVersion":"0.145.0","source":"vscode","turns":[],"path":None,"gitInfo":None,
                          "name":None,"agentNickname":None,"agentRole":None,"forkedFromId":None,
                          "parentThreadId":None,"canAcceptDirectInput":True,"threadSource":None,"extra":None,
                          "historyMode":"legacy","recencyAt":now},
                "model":"gpt-5.6-sol","modelProvider":"openai","serviceTier":"default","cwd":cwd,
                "runtimeWorkspaceRoots":[cwd],"instructionSources":[],"approvalPolicy":"on-request",
                "approvalsReviewer":"auto_review","sandbox":{"type":"readOnly"},"activePermissionProfile":None,
                "reasoningEffort":"medium","multiAgentMode":"explicitRequestOnly"}
    elif method == "turn/start":
        turn={"id":str(uuid.uuid4()),"items":[],"itemsView":"notLoaded","status":"inProgress","error":None,
              "startedAt":int(time.time()),"completedAt":None,"durationMs":None}
        send({"id":message["id"],"result":{"turn":turn}})
        send({"method":"turn/started","params":{"threadId":thread,"turn":turn}})
        if any("Turnless free desktop check" in str(item.get("text","")) for item in params.get("input",[]) if isinstance(item,dict)):
            (root/"accepted").write_text("accepted\n")
        send({"method":"turn/completed","params":{"threadId":thread,"turn":{**turn,"status":"completed"}}})
        continue
    send({"id":message["id"],"result":result})
