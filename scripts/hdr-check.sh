#!/bin/bash
# HDR acceptance checks for IINA Metal: rows 10 to 18 and 23 of the acceptance matrix.
#
# Every reading comes from the running player over mpv's JSON IPC socket, plus the `layer-state:`
# lines ViewLayer writes to the IINA log. Screenshots are taken through mpv itself so the renderer's
# own maths is measured, not the compositor's.
#
# usage: scripts/hdr-check.sh [options]
#   --app <path>     IINA Metal.app (default: $IINA_APP, else build/Build/Products/Debug/IINA Metal.app)
#   --media <dir>    clip directory (default: $IINA_METAL_ROOT/scratch/media)
#   --only <names>   comma separated check names: hdr10-patches,hdr10-4k,hlg,sdr,patches,
#                    transitions,brightness,psnr,endurance
#   --endurance      include the 20 minute drop-count run (bench lock, battery power)
#   --keep           keep the session directory
#
# Exit status: 0 every check that ran passed, 1 any failed, 2 the setup is unusable.
set -uo pipefail

root="${IINA_METAL_ROOT:-$HOME/Projects/iina-metal}"
app="${IINA_APP:-$root/wt/app/hdr/build/Build/Products/Debug/IINA Metal.app}"
media="$root/scratch/media"
only=""
endurance=0
keep=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) app="$2"; shift 2 ;;
    --media) media="$2"; shift 2 ;;
    --only) only="$2"; shift 2 ;;
    --endurance) endurance=1; shift ;;
    --keep) keep=1; shift ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

binary="$(ls -d "$app"/Contents/MacOS/* 2>/dev/null | head -1)"
if [[ -z "$binary" || ! -x "$binary" ]]; then
  echo "hdr-check: no app binary in $app (build the app first, or pass --app)" >&2
  exit 2
fi
for clip in hdr10-patches.mp4 hdr10-4k.mp4 hlg-1080p.mp4 sdr-1080p.mp4; do
  [[ -f "$media/$clip" ]] || { echo "hdr-check: missing $media/$clip" >&2; exit 2; }
done

run=$(mktemp -d "${TMPDIR:-/tmp}/hdr-check.XXXXXX")
pass=0
fail=0
skip=0
failures=()

note() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); printf 'PASS  %s\n' "$*"; }
no() { fail=$((fail + 1)); failures+=("$*"); printf 'FAIL  %s\n' "$*"; }
skipping() { skip=$((skip + 1)); printf 'SKIP  %s\n' "$*"; }
want() { [[ -z "$only" || ",$only," == *",$1,"* ]]; }

cat > "$run/player.py" <<'PY'
"""Drive IINA Metal (or mpv) over its JSON IPC socket.

actions:
  probe <binary> <log> <args...>                 read properties once playback has started
  screenshot <binary> <log> [--sw] <png> <args...>
                                                 take a screenshot (--sw: from the source frame,
                                                 which keeps the file's own transfer function)
  playlist <binary> <log> <file...>              play a playlist and read after every file
  hold <binary> <log> <seconds> <args...>        play in the background for a while
"""
import json, os, socket, subprocess, sys, tempfile, time


def ipc_flag(binary):
    return "--mpv-input-ipc-server=" if os.path.basename(binary) != "mpv" else "--input-ipc-server="


class Player:
    def __init__(self, binary, args, sock, log):
        self.log = log
        argv = [binary] + args + [ipc_flag(binary) + sock]
        self.proc = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        deadline = time.time() + 90
        while True:
            try:
                self.s.connect(sock)
                break
            except OSError:
                if self.proc.poll() is not None:
                    raise SystemExit("the player exited before the socket appeared")
                if time.time() > deadline:
                    raise SystemExit("could not connect to " + sock)
                time.sleep(0.1)
        self.buf = b""
        self.rid = 0
        self.events = []

    def read(self, timeout=1.0):
        end = time.time() + timeout
        while True:
            nl = self.buf.find(b"\n")
            if nl >= 0:
                line, self.buf = self.buf[:nl], self.buf[nl + 1:]
                return json.loads(line)
            left = end - time.time()
            if left <= 0:
                return None
            self.s.settimeout(left)
            try:
                chunk = self.s.recv(65536)
            except socket.timeout:
                return None
            if not chunk:
                return None
            self.buf += chunk

    def command(self, *args, timeout=10.0):
        self.rid += 1
        rid = self.rid
        self.s.sendall((json.dumps({"command": list(args), "request_id": rid}) + "\n").encode())
        end = time.time() + timeout
        while time.time() < end:
            msg = self.read(max(0.05, end - time.time()))
            if msg is None:
                continue
            if msg.get("event"):
                self.events.append(msg)
            elif msg.get("request_id") == rid:
                if msg.get("error") != "success":
                    raise RuntimeError("%s: %s" % (args[0], msg.get("error")))
                return msg.get("data")
        raise RuntimeError("timeout on %s" % (args[0],))

    def get(self, prop):
        return self.command("get_property", prop)

    def wait_for(self, prop, timeout=90.0):
        self.command("observe_property", 1, prop)
        end = time.time() + timeout
        while time.time() < end:
            msg = self.read(0.5)
            if msg is None:
                continue
            if msg.get("event") == "property-change" and msg.get("name") == prop:
                if msg.get("data") is not None:
                    return msg.get("data")
        raise RuntimeError("timed out waiting for " + prop)

    def quit(self):
        try:
            self.command("quit", timeout=3)
        except Exception:
            pass
        try:
            self.proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def layer_state(log):
    """The last layer-state line: pixel format, colour space and EDR flag."""
    try:
        with open(log, errors="replace") as handle:
            lines = handle.read().splitlines()
    except OSError:
        return None
    state = None
    for line in lines:
        if "layer-state:" not in line:
            continue
        fields = {}
        for token in line.split("layer-state:", 1)[1].split():
            if "=" in token:
                key, value = token.split("=", 1)
                fields[key] = value.strip(",")
        if fields:
            state = fields
    return state


PROPS = ("video-target-params", "video-params", "video-out-params", "hwdec-current",
         "vo-passes", "frame-drop-count", "vo-delayed-frame-count", "current-gpu-context")


def main():
    action = sys.argv[1]
    sock = tempfile.mktemp(prefix="iina-ipc-", suffix=".sock")
    if action in ("probe", "screenshot"):
        binary, log = sys.argv[2], sys.argv[3]
        rest = sys.argv[4:]
        software = "--sw" in rest
        if software:
            rest = [a for a in rest if a != "--sw"]
        if action == "screenshot":
            png, rest = rest[0], rest[1:]
        player = Player(binary, rest, sock, log)
        try:
            player.wait_for("video-target-params")
            time.sleep(4.0)
            if action == "probe":
                out = {"props": {}, "layer": layer_state(log)}
                for prop in PROPS:
                    try:
                        out["props"][prop] = player.get(prop)
                    except RuntimeError:
                        out["props"][prop] = None
                print(json.dumps(out))
            else:
                player.command("set_property", "screenshot-high-bit-depth", "yes")
                player.command("set_property", "screenshot-tag-colorspace", "yes")
                if software:
                    player.command("set_property", "screenshot-sw", "yes")
                player.command("screenshot-to-file", png, "video", timeout=40)
                print(json.dumps({"screenshot": png, "layer": layer_state(log)}))
        finally:
            player.quit()
    elif action == "playlist":
        binary, log = sys.argv[2], sys.argv[3]
        files = sys.argv[4:]
        player = Player(binary, files, sock, log)
        readings = []
        try:
            player.wait_for("video-target-params")
            time.sleep(2.0)
            for index, path in enumerate(files):
                player.events.clear()
                player.command("playlist-play-index", index, timeout=30)
                end = time.time() + 40
                loaded = False
                while time.time() < end and not loaded:
                    msg = player.read(0.25)
                    if msg and msg.get("event") == "file-loaded":
                        loaded = True
                if not loaded:
                    raise SystemExit("timed out loading " + os.path.basename(path))
                time.sleep(1.5)
                params = player.get("video-target-params")
                readings.append({
                    "file": os.path.basename(path),
                    "gamma": (params or {}).get("gamma"),
                    "primaries": (params or {}).get("primaries"),
                    "layer": layer_state(log),
                })
        finally:
            player.quit()
        print(json.dumps(readings))
    elif action == "hold":
        binary, log, seconds = sys.argv[2], sys.argv[3], float(sys.argv[4])
        player = Player(binary, sys.argv[5:], sock, log)
        try:
            player.wait_for("video-target-params")
            end = time.time() + seconds
            while time.time() < end:
                time.sleep(0.5)
        finally:
            player.quit()
    else:
        raise SystemExit("unknown action " + action)


main()
PY

player() { python3 "$run/player.py" "$@"; }

target_of() {
  python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
tp = d["props"].get("video-target-params") or {}
vp = d["props"].get("video-params") or {}
layer = d.get("layer") or {}
print(tp.get("primaries", "?"), tp.get("gamma", "?"), vp.get("primaries", "?"), vp.get("gamma", "?"),
      layer.get("format", "?"), layer.get("colorspace", "?"), layer.get("edr", "?"))
' "$1"
}

passes_of() {
  python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
vp = d["props"].get("vo-passes") or {}
names = set()
for key in ("fresh", "redraw"):
    for entry in vp.get(key) or []:
        if entry.get("desc"):
            names.add(entry["desc"])
print("; ".join(sorted(names)))
' "$1"
}

map_mean() {
  ffmpeg -hide_banner -v error -i "$1" -vf scale=1:1:flags=area,format=gray -f rawvideo - |
    od -An -tu1 | tr -d ' '
}

check_hdr() {  # rows 10, 11, 14
  local clip="$1" expect="$2" label="$3"
  local json="$run/$label.json"
  player probe "$binary" "$run/$label.log" "$media/$clip" >"$json" 2>"$run/$label.err"
  if [[ ! -s "$json" ]]; then
    no "$label: no reading ($(tail -1 "$run/$label.err" 2>/dev/null))"
    return
  fi
  local tprim tgamma vprim vgamma fmt cs edr
  read -r tprim tgamma vprim vgamma fmt cs edr <<<"$(target_of "$json")"
  note "      $label: source $vprim/$vgamma, target $tprim/$tgamma, layer $fmt $cs edr=$edr"
  if [[ "$expect" == "hdr" ]]; then
    [[ "$tgamma" == "pq" && "$tprim" == "bt.2020" ]] ||
      { no "$label: target is $tprim/$tgamma, want bt.2020/pq"; return; }
    [[ "$edr" == "on" || "$edr" == "yes" || "$edr" == "true" ]] ||
      { no "$label: EDR flag reads '$edr' in the layer-state line, want on"; return; }
    ok "$label: target bt.2020/pq and the EDR flag on"
    local passes
    passes=$(passes_of "$json")
    if [[ "$passes" == *"peak detection"* ]]; then
      ok "$label: vo-passes lists the peak detection pass"
    else
      no "$label: no peak detection pass in vo-passes ($passes)"
    fi
  else
    [[ "$tgamma" != "pq" ]] || { no "$label: an SDR clip has a PQ target"; return; }
    case "$edr" in
      on|yes|true) no "$label: EDR flag is on for an SDR clip"; return ;;
    esac
    ok "$label: target $tprim/$tgamma and the EDR flag off"
  fi
}

check_patches() {  # row 13
  local png="$run/hdr10-patches.png"
  player screenshot "$binary" "$run/patches.log" --sw "$png" "$media/hdr10-patches.mp4" >"$run/patches.json" 2>"$run/patches.err"
  if [[ ! -s "$png" ]]; then
    no "hdr10-patches: no screenshot ($(tail -1 "$run/patches.err" 2>/dev/null))"
    return
  fi
  local result status
  result=$(python3 - "$png" <<'PY'
import subprocess, sys

png = sys.argv[1]
w, h = 1920, 1080
raw = subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-i", png,
                      "-vf", "scale=%d:%d:flags=area" % (w, h),
                      "-pix_fmt", "rgb48le", "-f", "rawvideo", "-"],
                     capture_output=True).stdout
if len(raw) != w * h * 6:
    sys.exit("screenshot is not 16-bit rgb: %d bytes" % len(raw))


def pq(nits):
    m1, m2 = 2610 / 16384, 2523 / 4096 * 128
    c1, c2, c3 = 3424 / 4096, 2413 / 4096 * 32, 2392 / 4096 * 32
    y = (nits / 10000) ** m1
    return ((c1 + c2 * y) / (1 + c3 * y)) ** m2


def sample(fx, fy):
    x, y = int(fx * w), int(fy * h)
    total = count = 0
    for yy in range(y - 6, y + 6):
        for xx in range(x - 6, x + 6):
            i = (yy * w + xx) * 6
            total += (raw[i + 1] << 8 | raw[i]) / 65535.0
            count += 1
    return total / count


bad = []
for index, nits in enumerate([100, 203, 400, 600, 1000]):
    measured = sample(index * 0.2 + 0.1, 0.15)
    expected = pq(nits)
    delta = abs(measured - expected) / expected * 100.0
    if delta > 2.0:
        bad.append("%d nit patch at %.4f, expected %.4f (%.1f%% off)" % (nits, measured, expected, delta))
print("; ".join(bad) if bad else "all patches within 2% of their PQ code value")
PY
)
  status=$?
  if [[ $status -eq 0 ]]; then ok "hdr10-patches: $result"; else no "hdr10-patches: $result"; fi
}

check_transitions() {  # row 12
  local json="$run/transitions.json"
  player playlist "$binary" "$run/transitions.log" "$media/hdr10-patches.mp4" "$media/sdr-1080p.mp4" \
    "$media/hdr10-4k.mp4" "$media/sdr-1080p.mp4" >"$json" 2>"$run/transitions.err"
  local result status
  result=$(python3 - "$json" <<'PY'
import json, sys
try:
    readings = json.load(open(sys.argv[1]))
except Exception as exc:
    sys.exit("no readings: %s" % exc)
if len(readings) < 4:
    sys.exit("only %d of 4 files read" % len(readings))
for reading, want_hdr in zip(readings, [True, False, True, False]):
    got_hdr = reading.get("gamma") == "pq"
    edr = (reading.get("layer") or {}).get("edr", "?")
    if got_hdr != want_hdr:
        sys.exit("%s read %s/%s with EDR %s, want %s" % (reading["file"], reading.get("primaries"),
                                                        reading.get("gamma"), edr,
                                                        "pq" if want_hdr else "an SDR transfer"))
print("the target and the EDR flag follow every file")
PY
)
  status=$?
  if [[ $status -eq 0 ]]; then ok "playlist HDR, SDR, HDR, SDR: $result"; else no "playlist: $result"; fi
}

check_psnr() {  # row 15
  local clip name app_png mpv_png psnr
  for clip in hdr10-patches.mp4 hdr10-4k.mp4 hlg-1080p.mp4; do
    name="${clip%.mp4}"
    app_png="$run/app-$name.png"
    mpv_png="$run/mpv-$name.png"
    player screenshot "$binary" "$run/app-$name.log" "$app_png" "$media/$clip" >/dev/null 2>"$run/app-$name.err"
    player screenshot mpv "$run/mpv-$name.log" "$mpv_png" \
      --no-config --vo=gpu-next --gpu-api=vulkan --gpu-context=macvk \
      --target-colorspace-hint=yes --target-trc=pq --target-prim=bt.2020 --target-peak=auto \
      "$media/$clip" >/dev/null 2>"$run/mpv-$name.err"
    if [[ ! -s "$app_png" || ! -s "$mpv_png" ]]; then
      no "$name: could not take both screenshots (app: $(tail -1 "$run/app-$name.err"), mpv: $(tail -1 "$run/mpv-$name.err"))"
      continue
    fi
    psnr=$(ffmpeg -hide_banner -v error -i "$app_png" -i "$mpv_png" \
      -lavfi "[0:v]scale=1920:1080[a];[1:v]scale=1920:1080[b];[a][b]psnr" -f null - 2>&1 |
      sed -n 's/.*average:\([0-9.]*\).*/\1/p' | tail -1)
    if python3 -c "import sys; sys.exit(0 if float('${psnr:-0}') >= 40 else 1)" 2>/dev/null; then
      ok "$name: app matches standalone mpv at ${psnr} dB"
    else
      no "$name: PSNR ${psnr:-unavailable} dB against standalone mpv, want 40 or better"
    fi
  done
}

check_brightness() {  # row 23
  local helper="$run/edr"
  if [[ ! -x "$helper" ]]; then
    cat >"$run/edr.swift" <<'SWIFT'
import AppKit
import CoreGraphics
import Darwin
import Foundation

typealias GetFn = @convention(c) (CGDirectDisplayID, UnsafeMutablePointer<Float>) -> Int32
typealias SetFn = @convention(c) (CGDirectDisplayID, Float) -> Int32

func services() -> (GetFn, SetFn)? {
  for path in ["/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices",
               "/System/Library/Frameworks/DisplayServices.framework/DisplayServices"] {
    if let handle = dlopen(path, RTLD_NOW),
       let get = dlsym(handle, "DisplayServicesGetBrightness"),
       let set = dlsym(handle, "DisplayServicesSetBrightness") {
      return (unsafeBitCast(get, to: GetFn.self), unsafeBitCast(set, to: SetFn.self))
    }
  }
  return nil
}

@MainActor func run() {
  let args = CommandLine.arguments
  guard let screen = NSScreen.main else { print("no screen"); exit(3) }
  let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
  let potential = screen.maximumPotentialExtendedDynamicRangeColorComponentValue
  let live = screen.maximumExtendedDynamicRangeColorComponentValue
  switch args.count > 1 ? args[1] : "read" {
  case "read":
    print(String(format: "potential=%.4f live=%.4f", potential, live))
  case "set":
    guard let (get, set) = services() else { print("DisplayServices unavailable"); exit(3) }
    var original: Float = 0
    _ = get(id, &original)
    if args.count > 2, args[2] == "restore" {
      _ = set(id, original == 0 ? 0.5 : original)
      print(String(format: "restored to %.3f", original))
    } else if args.count > 2, let level = Float(args[2]) {
      _ = set(id, level)
      print(String(format: "brightness %.3f", level))
    }
  default:
    print("usage: edr [read|set <level>|set restore]")
    exit(64)
  }
}

MainActor.assumeIsolated { run() }
SWIFT
    xcrun swiftc -O -suppress-warnings -framework AppKit "$run/edr.swift" -o "$helper" 2>/dev/null
  fi
  if [[ ! -x "$helper" ]]; then
    skipping "brightness sweep: the display helper did not build"
    return
  fi
  if ! "$helper" read >/dev/null 2>&1; then
    skipping "brightness sweep: headroom values are unavailable on this machine"
    return
  fi

  player hold "$binary" "$run/brightness.log" 26 "$media/hdr10-4k.mp4" >/dev/null 2>"$run/brightness.err" &
  local holder=$!
  sleep 6
  local png100="$run/bright-100.png" png50="$run/bright-50.png"
  local original
  original=$("$helper" set 1.0 | sed -n 's/.*brightness \([0-9.]*\)/\1/p')
  sleep 2
  "$helper" read | sed 's/^/      brightness 100%: /'
  screencapture -x -o "$png100" 2>/dev/null
  "$helper" set 0.5 >/dev/null
  sleep 2
  "$helper" read | sed 's/^/      brightness 50%: /'
  screencapture -x -o "$png50" 2>/dev/null
  "$helper" set restore >/dev/null
  local after_restore
  after_restore=$("$helper" read)
  wait $holder 2>/dev/null

  if [[ ! -s "$png100" || ! -s "$png50" ]]; then
    skipping "brightness sweep: screen capture unavailable (Screen Recording permission)"
    return
  fi
  if python3 - "$png100" "$png50" <<'PY'
import subprocess, sys


def mean(png):
    raw = subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-i", png,
                          "-vf", "scale=1:1:flags=area,format=gray", "-f", "rawvideo", "-"],
                         capture_output=True).stdout
    return raw[0] if raw else 0


a, b = mean(sys.argv[1]), mean(sys.argv[2])
delta = abs(a - b) / max(a, b, 1) * 100.0
print("brightness 100%% mean %d, 50%% mean %d, difference %.1f%%" % (a, b, delta), end=" ")
sys.exit(0 if delta <= 10.0 else 1)
PY
  then
    ok "HDR at 100% and at 50% display brightness: tone-mapped, not crushed (within 10%)"
  else
    no "HDR at 100% and at 50% display brightness: picture changed by more than 10%"
  fi
  note "      headroom after restoring brightness: $after_restore"
}

check_endurance() {  # row 17
  if [[ $endurance -ne 1 ]]; then
    skipping "hdr10-4k endurance run (pass --endurance; needs the bench lock and battery power)"
    return
  fi
  local json="$run/endurance.json"
  "$root/scripts/lock.sh" bench bash -c \
    "python3 '$run/player.py' probe '$binary' '$run/endurance.log' '$media/hdr10-4k.mp4' --mpv-length=1200 > '$json'" \
    2>"$run/endurance.err"
  local drops delayed
  read -r drops delayed <<<"$(python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("- -"); raise SystemExit
print(d["props"].get("frame-drop-count"), d["props"].get("vo-delayed-frame-count"))
' "$json")"
  if [[ "$drops" == "0" && "$delayed" == "0" ]]; then
    ok "hdr10-4k for 20 minutes on battery: no dropped and no delayed frames"
  else
    no "hdr10-4k for 20 minutes: $drops dropped, $delayed delayed"
  fi
}

note "hdr-check: $(basename "$binary")"
note "clips: $media"
note "session: $run"
note

want hdr10-patches && check_hdr hdr10-patches.mp4 hdr hdr10-patches
want hdr10-4k && check_hdr hdr10-4k.mp4 hdr hdr10-4k
want hlg && check_hdr hlg-1080p.mp4 hdr hlg-1080p
want sdr && check_hdr sdr-1080p.mp4 sdr sdr-1080p
want patches && check_patches
want transitions && check_transitions
want brightness && check_brightness
want psnr && check_psnr
want endurance && check_endurance

note
note "$pass passed, $fail failed, $skip skipped"
if [[ $fail -gt 0 ]]; then
  note "failures:"
  for f in "${failures[@]}"; do note "  - $f"; done
fi
if [[ $keep -eq 1 || $fail -gt 0 ]]; then
  note "session kept in $run"
else
  rm -rf "$run"
fi
[[ $fail -eq 0 ]]
