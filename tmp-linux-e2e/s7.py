import json, sys, tempfile, time
from pathlib import Path
from harness import *
from functional_diff import first_diff
root = Path(tempfile.mkdtemp(prefix="cosir-s7-"))
llm = FakeLLM(root); b = Backend(Path(sys.argv[1]), root / "data", llm.port); b.start(); api = Api(b)
ws = api.workspace(root / "ws")
hits = 0
for rnd in range(int(sys.argv[2])):
    mirrors = []
    for _ in range(3):
        s = api.session(ws); mirrors.append(Mirror(api, s)); api.send(s, "say:30")
    for mm in mirrors:
        mm.wait(lambda m: m.status() == "completed" and "w29" in json.dumps(m.state["messages"]), 40)
    time.sleep(0.5)
    for mm in mirrors:
        warm = api.cold_state(mm.sid)
        d = first_diff(mm.state["messages"], warm["messages"])
        if d:
            hits += 1
            print(f"round {rnd} session {mm.sid} frames={mm.frames}: {d[:120]}")
            for name, msgs in (("live", mm.state["messages"]), ("warm", warm["messages"])):
                print("   ", name, [(m["role"], [(p["type"], p.get("text", "")[-12:], p.get("status")) for p in m["parts"]]) for m in msgs][-2:])
        mm.close()
print("hits", hits)
b.stop(); llm.stop()
