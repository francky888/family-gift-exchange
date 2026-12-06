#!/usr/bin/env python3
"""One-shot migrate: build room state from seed.js + optional claim restore. Tokens come from seed.js only."""
import json, re, time
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
ROOM = "0413c5fa843b26816ceb6276"
seed_js = (ROOT / "seed.js").read_text()
# Extract GIFT_SEED via node
import subprocess, tempfile, os
js = seed_js + "\nconsole.log(JSON.stringify(globalThis.GIFT_SEED || (typeof window!=='undefined'?window.GIFT_SEED:null) || (typeof globalThis.GIFT_SEED)));\n"
# seed uses window.GIFT_SEED — adapt
seed_js2 = seed_js.replace("window.GIFT_SEED", "globalThis.GIFT_SEED") + "\nprocess.stdout.write(JSON.stringify(globalThis.GIFT_SEED));\n"
open("/tmp/_seed_extract.js","w").write(seed_js2)
seed = json.loads(subprocess.check_output(["node","/tmp/_seed_extract.js"], text=True))
now = int(time.time()*1000)
members=[]
for m in seed["members"]:
    members.append({
        "id": m["id"], "name": m["name"].replace(" Cheung","").strip() if False else m["name"],
        "loginToken": m["loginToken"], "code": m.get("code"), "isAdmin": bool(m.get("isAdmin")),
        "isJoint": bool(m.get("isJoint")), "jointOwnerIds": m.get("jointOwnerIds"),
    })
# normalize names like client firstName
for m in members:
    m["name"] = m["name"].strip()
items=[]
for it in seed["items"]:
    items.append({
        "id": it["id"], "ownerId": it["ownerId"], "ownerName": it["ownerName"],
        "name": it["name"], "notes": it.get("notes") or "", "link": it.get("link") or "",
        "photo": it.get("photo"), "private": bool(it.get("private")),
        "claimedBy": None, "claimedById": None, "claimedAt": None, "sharers": [],
        "createdAt": now, "updatedAt": now,
    })
# Restore known claim from pre-429 dump (Francky claimed jl-3)
for it in items:
    if it["id"]=="jl-3":
        it["claimedBy"]="Francky"; it["claimedById"]="m-francky"; it["claimedAt"]=1796569245666; it["updatedAt"]=1796569245666
    if it["id"] in ("jl-1","jl-2","jl-3"):
        it["photo"]=None
        if it["id"]=="jl-2": it["link"]=""
state={
  "version":4,"seeded":True,
  "admin":{"memberId":"m-francky","name":"Francky","setupAt":now},
  "members":members,"items":items,"updatedAt":now,
  "migratedFrom":"seed.js+claim-restore","migratedNote":"MantleDB HTTP 429; live namespace unread"
}
out = ROOT/"server/data/rooms"/ROOM
(out/"avatars").mkdir(parents=True, exist_ok=True)
(out/"img").mkdir(parents=True, exist_ok=True)
(out/"state.json").write_text(json.dumps(state, ensure_ascii=False, indent=2))
print("wrote", out/"state.json", "members", len(members), "items", len(items))
print("francky_code", next(m["code"] for m in members if m["name"]=="Francky"))
