"""Renders a capture from run-demo.sh into an unnarrated, captioned MP4.

Every terminal line drawn is a line the run printed (ANSI codes stripped);
the commands are typed out at a steady speed, and a wait between two lines
longer than GAP_CAP is cut to it. The captions follow DEMO.md's narration and
are tied to this capture's commands (CAPTIONS, by command number).

  python3 -I concordium/demo/render.py <capture dir> <out.mp4>
  python3 -I concordium/demo/render.py <capture dir> - --frames <dir> <t1,t2,...>

Needs Pillow, ffmpeg with libx264, and the macOS fonts Menlo and Helvetica Neue.
"""
import os, re, subprocess, sys, textwrap
from PIL import Image, ImageDraw, ImageFont

CAP, OUT = sys.argv[1], sys.argv[2]
FRAMES = None
if len(sys.argv) > 3 and sys.argv[3] == "--frames":
    FRAMES = (sys.argv[4], [float(x) for x in sys.argv[5].split(",")])

W, H, FPS = 1920, 1080, 10
MONO = "/System/Library/Fonts/Menlo.ttc"
SANS = "/System/Library/Fonts/HelveticaNeue.ttc"
f_term = ImageFont.truetype(MONO, 19)
f_side = ImageFont.truetype(MONO, 15)
f_head = ImageFont.truetype(SANS, 30)
f_head_b = ImageFont.truetype(SANS, 30, index=1)
f_cap = ImageFont.truetype(SANS, 34)
f_panel = ImageFont.truetype(SANS, 20)
f_title = ImageFont.truetype(SANS, 72, index=1)
f_sub = ImageFont.truetype(SANS, 38)
f_small = ImageFont.truetype(SANS, 26)

BG = (13, 17, 23); PANEL = (22, 27, 34); EDGE = (48, 54, 61)
FG = (230, 237, 243); DIM = (139, 148, 158); CYAN = (121, 192, 255)
GREEN = (63, 185, 80); AMBER = (210, 153, 34); RED = (248, 81, 73); VIOLET = (188, 140, 255)

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
GAP_CAP = 1.2   # the longest wait kept between two lines, seconds
TYPE_CPS = 32   # typing speed
READ_CPS = 15   # caption reading speed

def read_lines(path):
    out = []
    for raw in open(path, encoding="utf-8").read().splitlines():
        t, _, text = raw.partition("\t")
        out.append((float(t), ANSI.sub("", text).rstrip()))
    return out

def fval(name):
    return float(open(os.path.join(CAP, name)).read().strip())

# ---- the captured run -------------------------------------------------------
blocks = []
for name in sorted(os.listdir(CAP)):
    m = re.fullmatch(r"(\d\d)\.cmd", name)
    if not m:
        continue
    i = m.group(1)
    blocks.append({
        "id": i,
        "scene": open(os.path.join(CAP, i + ".scene")).read().strip(),
        "cmd": open(os.path.join(CAP, name)).read().strip(),
        "start": fval(i + ".start"), "end": fval(i + ".end"),
        "lines": read_lines(os.path.join(CAP, i + ".out")),
    })

SERVER_CMDS = {
    "facilitator": "demo facilitator", "seller-1": "demo seller",
    "look-8404": "demo look-alike 8404 pass &", "look-8405": "demo look-alike 8405 own",
    "seller-2": "demo seller 2000000", "seller-3": "demo seller 10000000", "seller-4": "demo seller",
}
bg = []  # (real time, source, text)
for src in SERVER_CMDS:
    p = os.path.join(CAP, "bg-" + src + ".log")
    lines = read_lines(p)
    if lines:
        bg.append((lines[0][0] - 0.001, src, "$ " + SERVER_CMDS[src]))
    bg += [(t, src, x) for t, x in lines]
bg.sort()

# ---- what the captions say (from DEMO.md's narration) -------------------------
SCENES = {
    "1": "Scene 1 of 5 · A look-alike can't get paid",
    "2": "Scene 2 of 5 · The real seller, paid through the guard",
    "3": "Scene 3 of 5 · Above 1 CCD, a person decides",
    "4": "Scene 4 of 5 · Over the limit, refused on chain",
    "4b": "Scene 4 of 5 · An old payment can't buy it again",
    "5": "Scene 5 of 5 · The record",
}
CAPTIONS = {  # per block, in order: the first shows while it runs, the rest after
    "01": ["Two servers on this machine stand in front of the real seller and copy its payment request. The first passes the seller's HTTP 402 on unchanged."],
    "02": ["The second rewrites the resource's URL to its own. Both show the seller's real Agent Card.",
           "The seller's card is anchored in Concordium's Agent Registry by its hash, and lists the one server that sells for agent 1491. Neither look-alike is that server.",
           "So the pay tool refuses before anything is signed: no payment, no claim. Our facilitator logged nothing, and neither look-alike received a payment signature."],
    "03": ["The real seller asks 1 CCD. Up to 1 CCD, the guard contract pays on its own.",
           "Inside the payment, the guard asked the registry that agent 1491 is active and that this is its wallet, then paid it: request 19.",
           "The agent's account holds no CCD. Our facilitator sponsored the fee, then verified and settled the x402 payment by reading it from the chain.",
           "The seller checked the buyer too: agent 1552's card, anchored by hash, names this guard, and the guard's agent signed the claim. It delivered the report."],
    "04": ["The seller now asks 2 CCD. Above the 1 CCD threshold, the guard holds the payment for a person, and the agent gets no report yet."],
    "05": ["The person's tool takes only the request number. It reads the stored payment from the guard and shows who the payee is, from the registry: its name as the owner's own claim, and the identity provider behind the owner's account.",
           "The person types the number back, and the guard pays after checking the registry and its caps again."],
    "06": ["The agent claims the approved payment with its transaction hash: nothing is paid twice, and the seller delivers.",
           "Only the exact stored payment can be approved, and it had to be approved and claimed within the five minutes the seller's 402 allowed."],
    "07": ["The seller asks 10 CCD. The guard's limit is 5 CCD a payment.",
           "The guard refuses it on chain, as request 21: nothing is sent or reserved, and the refusal is in the guard's record."],
    "08": ["The seller is back at 1 CCD. The agent is handed 8 December's payment for the same report at the same price, which matches today's payment request.",
           "A payment buys one request, while that request lasts. The old one is refused before anything is signed, and our facilitator would refuse it too."],
    "09": ["The record: everything the guard did, read back from the chain.",
           "With checks that nothing is missing: every transaction the owner and the agent sent, by their nonces; every request once, in order, 0 to 21 with today's three; and the balance, 27.5 CCD held."],
}

def read_time(text):
    return max(4.0, len(text) / READ_CPS)

# ---- the timeline -----------------------------------------------------------
# Each item: (video time, kind, payload). Kinds: header, clear, type, line, side, caption, card.
tl = []
t = 0.0
INTRO = 9.0
tl.append((t, "card", "intro")); t += INTRO
tl.append((t, "card", None))
setup_caption = ("Four processes run on this machine, each with at most its own role's key: our facilitator "
                 "(it pays the agent's fees and serves x402 /verify and /settle), the seller (agent 1491), two "
                 "look-alike servers, and the agent's pay tool (agent 1552), whose CCD sits in the guard contract <13159,0>.")
tl.append((t, "header", "Setup · four terminals"))
tl.append((t, "caption", setup_caption))
first_start = blocks[0]["start"]
pre = [e for e in bg if e[0] < first_start]
for k, e in enumerate(pre):
    tl.append((t + 1.0 + 0.6 * k, "side", (e[1], e[2])))
t += max(read_time(setup_caption), 1.0 + 0.6 * len(pre) + 1.5)

prev_end = first_start
last_scene = None
for b in blocks:
    caps = CAPTIONS[b["id"]]
    if b["scene"] != last_scene:
        tl.append((t, "header", SCENES[b["scene"]]))
        tl.append((t, "clear", None))
        last_scene = b["scene"]
        t += 0.8
    block_t0 = t
    tl.append((t, "caption", caps[0]))
    # server lines from between the last command and this one (a seller restarted)
    between = [e for e in bg if prev_end < e[0] <= b["start"]]
    for e in between:
        tl.append((t, "side", (e[1], e[2]))); t += 0.5
    if between:
        t += 0.8
    t += 0.6
    cmd = b["cmd"]
    tl.append((t, "type", (cmd, 0.0)))
    t += len(cmd) / TYPE_CPS + 0.4
    tl.append((t, "enter", cmd))
    events = [(lt, "line", x) for lt, x in b["lines"]]
    events += [(e[0], "side", (e[1], e[2])) for e in bg if b["start"] < e[0] <= b["end"] + 0.5]
    events.sort(key=lambda e: e[0])
    last_real = b["start"]
    for lt, kind, payload in events:
        t += min(max(lt - last_real, 0.04), GAP_CAP)
        last_real = max(last_real, lt)
        tl.append((t, kind, payload))
    t = max(t + 1.5, block_t0 + read_time(caps[0]))
    for c in caps[1:]:
        tl.append((t, "caption", c)); t += read_time(c)
    prev_end = b["end"] + 0.5

tl.append((t, "card", "close")); t += 14.0
TOTAL = t
tl.sort(key=lambda e: e[0])

# ---- drawing ----------------------------------------------------------------
def wrap_mono(text, font, width_px, indent=4):
    cw = font.getlength("M")
    cols = max(10, int(width_px // cw))
    if len(text) <= cols:
        return [text]
    lead = len(text) - len(text.lstrip(" "))
    return textwrap.wrap(text, width=cols, subsequent_indent=" " * (lead + indent),
                         break_on_hyphens=False, drop_whitespace=True, replace_whitespace=False) or [text]

def wrap_sans(text, font, width_px):
    words, lines, cur = text.split(" "), [], ""
    for w_ in words:
        trial = (cur + " " + w_).strip()
        if font.getlength(trial) <= width_px:
            cur = trial
        else:
            lines.append(cur); cur = w_
    if cur:
        lines.append(cur)
    return lines

def term_color(line):
    s = line.strip()
    if s.startswith("$ "):
        return CYAN
    if s.startswith("pay: paid") or s.startswith("pay (claiming") or s.startswith("Paid ") or s.startswith("paid:"):
        return GREEN
    if s.startswith("pay: refused") or s.startswith("refused"):
        return RED
    if s.startswith("pay: pending") or s.startswith("pending") or s.startswith("x402-buy:"):
        return AMBER
    if s.startswith("Type ") or s.startswith("**Complete:**"):
        return VIOLET
    if s.startswith("GET "):
        return FG
    return (201, 209, 217)

SIDE_COLOR = {"facilitator": (121, 192, 255), "look-8404": AMBER, "look-8405": AMBER}

TERM = (40, 112, 1300, 860)
SIDE = (1320, 112, 1880, 860)

def panel(d, box, title):
    x0, y0, x1, y1 = box
    d.rounded_rectangle(box, radius=10, fill=PANEL, outline=EDGE, width=2)
    d.rectangle((x0 + 2, y0 + 2, x1 - 2, y0 + 38), fill=(30, 36, 44))
    for k, c in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
        d.ellipse((x0 + 14 + 22 * k, y0 + 13, x0 + 28 + 22 * k, y0 + 27), fill=c)
    d.text((x0 + 90, y0 + 8), title, font=f_panel, fill=DIM)

def draw_card(kind):
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    if kind == "intro":
        d.text((140, 250), "concordium-spend-guard", font=f_title, fill=FG)
        d.text((140, 360), "Spending limits for AI agents on Concordium", font=f_sub, fill=CYAN)
        y = 470
        for line in ["The agent's CCD sits in a guard contract that pays only active agents in the Agent Registry,",
                     "at the wallet the registry holds, within its owner's caps, and asks a person above a threshold."]:
            d.text((140, y), line, font=f_small, fill=FG); y += 40
        y += 40
        for line in ["Recorded live on Concordium testnet, 9 December 2026 · guard <13159,0>",
                     "The commands are DEMO.md's, run by a script; every line they print is the run's own output, with the waits shortened. No narration.",
                     "Made by the build's AI agent (Claude Code) for Carlos Vendrell Felici / Zealynx Security."]:
            d.text((140, y), line, font=f_small, fill=DIM); y += 40
    else:
        d.text((140, 230), "Next, before mainnet", font=f_title, fill=FG)
        y = 360
        for line in ["An independent audit (a Concordium Grants Program request) and a verifiable build.",
                     "The approver's key in a wallet on its own device.",
                     "Concordium's protocol-level locks, when a contract can hold one."]:
            d.text((140, y), "·  " + line, font=f_sub, fill=FG); y += 62
        y += 50
        d.text((140, y), "github.com/vendrell46/concordium-spend-guard", font=f_sub, fill=CYAN); y += 60
        d.text((140, y), "The guard's record on testnet: concordium/record/testnet.md", font=f_small, fill=DIM)
    return im

def draw(state):
    if state["card"]:
        return draw_card(state["card"])
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    d.text((40, 30), "concordium-spend-guard · live on Concordium testnet", font=f_head, fill=DIM)
    hw = f_head_b.getlength(state["header"])
    d.text((W - 40 - hw, 30), state["header"], font=f_head_b, fill=FG)
    panel(d, TERM, "Terminal 4 · the agent's pay tool and the person")
    panel(d, SIDE, "Terminals 1–3 · facilitator, seller, look-alikes")
    # the agent's terminal
    x0, y0, x1, y1 = TERM
    lh = 25
    rows = (y1 - y0 - 56) // lh
    lines = []
    for ln in state["term"]:
        lines += [(w, term_color(ln)) for w in wrap_mono(ln, f_term, x1 - x0 - 36)]
    if state["typing"] is not None:
        cur = "$ " + state["typing"] + "▌"
        lines += [(w, CYAN) for w in wrap_mono(cur, f_term, x1 - x0 - 36)]
    for k, (ln, col) in enumerate(lines[-rows:]):
        d.text((x0 + 18, y0 + 50 + k * lh), ln, font=f_term, fill=col)
    # the servers
    x0, y0, x1, y1 = SIDE
    lh = 20
    rows = (y1 - y0 - 56) // lh
    lines = []
    for src, ln in state["side"]:
        col = CYAN if ln.startswith("$ ") else SIDE_COLOR.get(src, GREEN if "delivered" in ln else (201, 209, 217))
        if src.startswith("seller") and not ln.startswith("$ ") and "delivered" not in ln:
            col = (201, 209, 217)
        lines += [(w, col) for w in wrap_mono(ln, f_side, x1 - x0 - 30)]
    for k, (ln, col) in enumerate(lines[-rows:]):
        d.text((x0 + 15, y0 + 50 + k * lh), ln, font=f_side, fill=col)
    # caption
    if state["caption"]:
        cl = wrap_sans(state["caption"], f_cap, W - 160)
        top = 880 + max(0, (3 - len(cl))) * 22
        d.rounded_rectangle((40, 875, W - 40, 1055), radius=12, fill=(28, 33, 40))
        for k, ln in enumerate(cl[:4]):
            d.text((80, top + 6 + k * 44), ln, font=f_cap, fill=FG)
    return im

state = {"card": None, "header": "", "term": [], "typing": None, "side": [], "caption": ""}
def apply(kind, payload):
    if kind == "card":
        state["card"] = payload
    elif kind == "header":
        state["header"] = payload
    elif kind == "clear":
        state["term"] = []
    elif kind == "caption":
        state["caption"] = payload
    elif kind == "type":
        state["typing"] = ""
        state["_cmd"] = payload[0]
    elif kind == "enter":
        state["term"].append("$ " + payload)
        state["typing"] = None
    elif kind == "line":
        state["term"].append(payload)
    elif kind == "side":
        state["side"].append(payload)

type_start = None
def frame_at(ft, idx):
    global type_start
    while idx < len(tl) and tl[idx][0] <= ft:
        kind, payload = tl[idx][1], tl[idx][2]
        if kind == "type":
            type_start = tl[idx][0]
        apply(kind, payload)
        idx += 1
    if state["typing"] is not None:
        n = int((ft - type_start) * TYPE_CPS)
        state["typing"] = state["_cmd"][:n]
    return idx

def key():
    return repr((state["card"], state["header"], len(state["term"]), state["typing"], len(state["side"]), state["caption"]))

nframes = int(TOTAL * FPS) + 1
print(f"duration {TOTAL:.1f} s, {nframes} frames", file=sys.stderr)
if FRAMES:
    outdir, times = FRAMES
    os.makedirs(outdir, exist_ok=True)
    idx = 0
    for ft in sorted(times):
        idx = frame_at(ft, idx)
        draw(state).save(os.path.join(outdir, f"frame-{ft:06.1f}.png"))
    sys.exit(0)

ff = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                       "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "slow",
                       "-crf", "22", "-tune", "stillimage", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                       "-metadata", "title=concordium-spend-guard: live on Concordium testnet, 9 Dec 2026",
                       OUT], stdin=subprocess.PIPE)
idx, last_key, last_bytes = 0, None, None
for f in range(nframes):
    idx = frame_at(f / FPS, idx)
    k = key()
    if k != last_key:
        last_bytes = draw(state).tobytes()
        last_key = k
    ff.stdin.write(last_bytes)
ff.stdin.close()
sys.exit(ff.wait())
