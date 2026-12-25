#!/bin/bash
# HDR acceptance checks for IINA Metal, driven through the player's mpv JSON IPC socket.
#
# Rows covered, and how:
#   10 HDR engages           target transfer and primaries, last layer-state line
#   11 SDR stays SDR         same readings on an SDR clip
#   12 HDR transitions       playlist of four files, one reading per file
#   13 HDR maths             16-bit screenshot of the patch clip, PQ code values
#   14 Per-scene tone mapping vo-passes lists the peak detection pass
#   15 HDR untouched by the app  app screenshot against standalone mpv, PSNR
#   16 HDR with upscaler     mean luminance with and without a shader list
#   17 HDR endurance         20 minutes of hdr10-4k under the bench lock (--endurance)
#   18 HDR through window modes  readings after a full screen round trip; the Picture in
#                            Picture and mini player legs need the app's menu, so they run only
#                            with --ui (AppleScript, Accessibility permission) and are skipped
#                            otherwise
#   23 HDR at full brightness    screenshot at 100% and at 50% display brightness
#   24 HLG keeps its transfer  a HLG file stays on the HLG curve through the layer, at 100% and
#                            at 50% display brightness
#
# Evidence rule, binding on every row here: a timing or drop row counts only with the feature it
# claims named in `vo-passes` in that same run. A row that cannot show that proof is a failure, not a
# result, and the harness reports it as one. Row 16 therefore appends the shader list one file per
# call, reads `vo-passes` after each append, and fails when a file's own pass does not appear. Never
# pass the list as one comma-joined value: mpv opens that string as a single filename and renders the
# built-in scaler while the row looks healthy.
#
# The layer's own state comes from the `layer-state:` line the app writes to its log, and for
# standalone mpv from mpv's own layer log, which this script captures to a file per run.
#
# Only builds under HDR_CHECK_LAUNCH_ROOT are launched (default: ~/Projects/iina-metal/wt/app/hdr).
# Set it to check any other checkout, for example HDR_CHECK_LAUNCH_ROOT="$PWD/.build".
#
# usage: scripts/hdr-check.sh [options]
#   --app <path>      IINA Metal.app (default: $IINA_APP, else the .build of the checkout this script
#                     lives in)
#   --media <dir>     clip directory (default: $IINA_METAL_ROOT/scratch/media)
#   --only <names>    hdr10-patches,hdr10-4k,hlg,sdr,patches,transitions,brightness,psnr,
#                     upscaler,windowmodes,endurance,hlg-iphone
#   --shaders <list>  comma separated shader files for row 16 (default: the upscaler plugin's
#                     render list, see UPSCALER_SHADERS)
#   --check-shaders   run the shader-name proof row 16 relies on and exit; no window, no lock
#   --ui              also drive Picture in Picture and the mini player through the menus
#   --endurance       include the 20 minute drop-count run (bench lock, battery power):
#                     scripts/lock.sh bench scripts/hdr-check.sh --only endurance --endurance
#                     HDR_CHECK_ENDURANCE_SECONDS shortens it, for exercising the row itself
#   --keep            keep the session directory
#
# Exit status: 0 every check that ran passed, 1 any failed, 2 the setup is unusable.
set -uo pipefail

root="${IINA_METAL_ROOT:-$HOME/Projects/iina-metal}"
# The app and the shaders come from the checkout this script is in, so a worktree checks its own
# build. Clips are not in the repo; they stay under the root, where every lane keeps them.
checkout="$(cd "$(dirname "$0")/.." && pwd)"
app="${IINA_APP:-$checkout/.build/Build/Products/Debug/IINA Metal.app}"
media="$root/scratch/media"
shaders="${UPSCALER_SHADERS:-}"
only=""
endurance=0
keep=0
ui=0
check_shaders=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) app="$2"; shift 2 ;;
    --media) media="$2"; shift 2 ;;
    --only) only="$2"; shift 2 ;;
    --shaders) shaders="$2"; shift 2 ;;
    --endurance) endurance=1; shift ;;
    --check-shaders) check_shaders=1; shift ;;
    --ui) ui=1; shift ;;
    --keep) keep=1; shift ;;
    -h|--help) sed -n '2,50p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$shaders" ]]; then
  shader_dir="$checkout/bundled-plugins/upscaler/shaders"
  for shader in FSR.glsl AdaptiveSharpen.glsl; do
    [[ -f "$shader_dir/$shader" ]] || {
      echo "hdr-check: no $shader_dir/$shader; row 16 needs the upscaler's shaders (pass --shaders)" >&2
      exit 2
    }
  done
  shaders="$shader_dir/FSR.glsl,$shader_dir/AdaptiveSharpen.glsl"
fi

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
"""Drive IINA Metal, or mpv, over its JSON IPC socket and capture its log.

actions:
  probe <binary> <log> <args...>
  screenshot <binary> <log> [--sw] [--set k=v]... <png> <args...>
  playlist <binary> <log> <file...>
  modes <binary> <log> <args...>
  hold <binary> <log> <seconds> <args...>

<log> is the file the layer state is read from. For mpv this script passes --log-file itself; for
IINA Metal it is filled in after launch from the app's own log file.
"""
import atexit, json, os, plistlib, re, signal, socket, subprocess, sys, tempfile, time

MPV_LAYER_LOG_LEVEL = "vo/gpu-next/mac=v"

# The only bundles this harness may launch, and the executable every IINA Metal build carries.
LAUNCH_ROOT = os.path.realpath(os.environ.get("HDR_CHECK_LAUNCH_ROOT",
                                              os.path.expanduser("~/Projects/iina-metal/wt/app/hdr")))
METAL_EXECUTABLE = "/IINA Metal.app/Contents/MacOS/IINA Metal"

# Players launched by this process that have not been confirmed gone yet.
LIVE = []


def metal_instances():
    """Every running IINA Metal instance, from any checkout, as (pid, executable path)."""
    listing = subprocess.run(["ps", "-axww", "-o", "pid=,comm="], capture_output=True, text=True).stdout
    found = []
    for line in listing.splitlines():
        pid, _, path = line.strip().partition(" ")
        path = path.strip()
        if pid.isdigit() and path.endswith(METAL_EXECUTABLE):
            found.append((int(pid), path))
    return found


def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def pid_path(pid):
    out = subprocess.run(["ps", "-o", "comm=", "-p", str(pid)], capture_output=True, text=True).stdout
    return out.strip()


def stop_live():
    # A second interrupt must not cut the clean-up short and leave an instance behind.
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, signal.SIG_IGN)
    for player in list(LIVE):
        player.quit()


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


atexit.register(stop_live)
for _signal in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(_signal, interrupted)


def is_mpv(binary):
    return os.path.basename(binary) == "mpv"


MACHO_MAGIC = (b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xcf\xfa\xed\xfe",
               b"\xce\xfa\xed\xfe", b"\xca\xfe\xba\xbe")


def is_macho(path):
    """True for a compiled app binary, false for a script stand-in."""
    try:
        with open(path, "rb") as handle:
            return handle.read(4) in MACHO_MAGIC
    except OSError:
        return False


def ipc_flag(binary):
    return "--input-ipc-server=" if is_mpv(binary) else "--mpv-input-ipc-server="


def iina_log_root(binary):
    """The directory IINA writes its per-session logs into, from the bundle's identifier."""
    plist = os.path.join(os.path.dirname(os.path.dirname(binary)), "Info.plist")
    try:
        with open(plist, "rb") as handle:
            bundle_id = plistlib.load(handle).get("CFBundleIdentifier")
    except Exception:
        return None
    if not bundle_id:
        return None
    return os.path.expanduser("~/Library/Logs/" + bundle_id)


def newest_log(root, since):
    """Newest iina.log under the app's log root that was written after `since`."""
    if not root or not os.path.isdir(root):
        return None
    best = None
    for entry in os.scandir(root):
        path = os.path.join(entry.path, "iina.log")
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        if mtime >= since and (best is None or mtime > best[0]):
            best = (mtime, path)
    return best[1] if best else None


class Player:
    def __init__(self, binary, args, sock, log):
        self.log = log
        self.started = time.time()
        self.proc = None
        self.pid = 0
        self.bundle = None
        self.closed = False
        env = dict(os.environ)
        env.setdefault("IINA_METAL_LAYER_LOG", log)
        if is_mpv(binary):
            argv = [binary] + list(args) + [
                "--focus-on=never", "--ontop=no", "--geometry=640x360-0-0", "--mute=yes", "--volume=0",
                "--log-file=" + log, "--msg-level=all=info," + MPV_LAYER_LOG_LEVEL,
                ipc_flag(binary) + sock,
            ]
            self.proc = subprocess.Popen(argv, stdout=subprocess.DEVNULL,
                                         stderr=subprocess.PIPE, env=env)
        elif is_macho(binary):
            # binary is <app>.app/Contents/MacOS/<executable>, so the bundle is three levels up.
            bundle = os.path.realpath(os.path.join(binary, "..", "..", ".."))
            if not bundle.startswith(LAUNCH_ROOT + os.sep) or bundle.startswith("/Applications/"):
                raise SystemExit("refusing to launch %s: only builds under %s are launched" % (bundle, LAUNCH_ROOT))
            running = metal_instances()
            if running:
                raise SystemExit("refusing to start: IINA Metal is already running: " + "; ".join(
                    "pid %d %s" % entry for entry in running))
            self.bundle = bundle
            argv = ["open", "-g", "-n", bundle, "--args"] + list(args) + [
                "--mpv-mute=yes", "--mpv-volume=0", ipc_flag(binary) + sock]
            LIVE.append(self)
            opened = subprocess.run(argv, capture_output=True, env=env)
            own = os.path.join(bundle, "Contents", "MacOS", "IINA Metal")
            deadline = time.time() + 30
            while not self.pid and time.time() < deadline:
                mine = [pid for pid, path in metal_instances() if path == own]
                if len(mine) > 1:
                    raise SystemExit("more than one instance of %s appeared: %s" % (bundle, mine))
                self.pid = mine[0] if mine else 0
                if not self.pid:
                    time.sleep(0.2)
            if opened.returncode != 0:
                raise SystemExit("open failed (%d): %s" % (opened.returncode,
                                                           opened.stderr.decode(errors="replace").strip()))
            if not self.pid:
                raise SystemExit("open returned but no instance of %s is running" % bundle)
            sys.stderr.write("player: launched pid %d %s\n" % (self.pid, own))
        else:
            # A stand-in used to exercise this harness is a script, not the app: run it directly.
            argv = [binary] + list(args) + ["--mpv-mute=yes", "--mpv-volume=0", ipc_flag(binary) + sock]
            self.proc = subprocess.Popen(argv, stdout=subprocess.DEVNULL,
                                         stderr=subprocess.PIPE, env=env)
        self.log_root = None if is_mpv(binary) else iina_log_root(binary)
        self.binary = binary
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        deadline = time.time() + 90
        while True:
            try:
                self.s.connect(sock)
                break
            except OSError:
                if self.proc is not None and self.proc.poll() is not None:
                    raise SystemExit("the player exited before the socket appeared")
                if time.time() > deadline:
                    raise SystemExit("could not connect to " + sock)
                time.sleep(0.1)
        if self.pid:
            owner = subprocess.run(["lsof", "-t", sock], capture_output=True, text=True).stdout.split()
            if owner and str(self.pid) not in owner:
                raise SystemExit("the IPC socket belongs to pid %s, not the launched pid %d" % (owner, self.pid))
        self.buf = b""
        self.rid = 0
        self.events = []
        # Every run is silent: the flags went in above, and this makes sure the player took both
        # before anything is measured. A row without this reading is not evidence.
        self.command("set_property", "mute", True)
        self.command("set_property", "volume", 0)
        self.audio = {"mute": self.try_get("mute"), "volume": self.try_get("volume")}
        sys.stderr.write("player: audio mute=%s volume=%s\n" % (self.audio["mute"], self.audio["volume"]))
        if self.audio["mute"] is not True or self.audio["volume"] != 0:
            raise SystemExit("the player is not silent: mute=%s volume=%s" % (self.audio["mute"], self.audio["volume"]))
        AUDIO["state"] = self.audio

    def resolve_log(self):
        """For the app, find the log file the layer state is written to."""
        if not self.log_root:
            return self.log
        for _ in range(60):
            path = newest_log(self.log_root, self.started - 1)
            if path:
                self.log = path
                return path
            time.sleep(0.5)
        return self.log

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

    def try_get(self, prop, timeout=2.0):
        try:
            return self.command("get_property", prop, timeout=timeout)
        except RuntimeError:
            return None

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

    def wait_for_value(self, prop, timeout=30.0, interval=0.2):
        """Poll a property until it answers, tolerating "unavailable" between files."""
        end = time.time() + timeout
        last = None
        while time.time() < end:
            try:
                value = self.get(prop)
            except RuntimeError as error:
                last = str(error)
                value = None
            if value not in (None, {}, []):
                return value
            time.sleep(interval)
        raise RuntimeError("property %s never became available (%s)" % (prop, last or "no value"))

    def app_pid(self):
        """The pid of the instance this harness launched."""
        return self.pid

    def reap(self):
        """Wait for the launched instance to exit; end it if quit did not, and confirm it is gone."""
        own = os.path.join(self.bundle, "Contents", "MacOS", "IINA Metal")
        for sig, wait in ((None, 15.0), (signal.SIGTERM, 5.0), (signal.SIGKILL, 5.0)):
            if sig is not None and pid_alive(self.pid):
                if pid_path(self.pid) != own:
                    break
                os.kill(self.pid, sig)
            end = time.time() + wait
            while pid_alive(self.pid) and time.time() < end:
                time.sleep(0.2)
            if not pid_alive(self.pid):
                sys.stderr.write("player: pid %d gone\n" % self.pid)
                return
        sys.stderr.write("player: pid %d is still running %s\n" % (self.pid, pid_path(self.pid)))

    def activate(self, seconds=20.0):
        """Bring this instance frontmost until it publishes a target, then return how long it took.

        An occluded layer is not configured, so a row that reads a target or a layer needs the window
        on screen. The allowance covers this window only, for this many seconds.
        """
        pid = self.app_pid()
        if not pid:
            return 0.0
        script = ('tell application "System Events" to set frontmost of '
                  '(first process whose unix id is %d) to true' % pid)
        subprocess.run(["osascript", "-e", script], capture_output=True)
        started = time.time()
        while time.time() - started < seconds:
            if self.try_get("video-target-params", timeout=4):
                break
            time.sleep(1.0)
        return time.time() - started

    def quit(self):
        if self.closed:
            return ""
        self.closed = True
        try:
            self.command("quit", timeout=3)
        except Exception:
            pass
        if not self.pid and self.bundle:
            # Interrupted before the launch was confirmed: find the instance of this bundle, if any.
            own = os.path.join(self.bundle, "Contents", "MacOS", "IINA Metal")
            mine = [pid for pid, path in metal_instances() if path == own]
            self.pid = mine[0] if len(mine) == 1 else 0
        if self.pid:
            self.reap()
        if self in LIVE:
            LIVE.remove(self)
        if self.proc is None:
            return ""
        try:
            _, stderr = self.proc.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            _, stderr = self.proc.communicate()
        return (stderr or b"").decode(errors="replace")[-2000:]


EDR_WORDS = r"(?:on|yes|true|enabled|active)"
COLOURSPACE_WORDS = r"(?:bt\.?2020|itur_?2100|p3|hlg|pq)"


def passes(player):
    """The renderer passes the VO reported, by name."""
    data = player.try_get("vo-passes") or {}
    names = set()
    for key in ("fresh", "redraw"):
        for entry in data.get(key) or []:
            if entry.get("desc"):
                names.add(entry["desc"])
    return sorted(names)


# The words that name a shader file in `vo-passes`. A file's own passes rarely repeat its file name,
# so the ones whose pass text differs are listed; anything else falls back to its file-name stem.
PASS_WORDS = {
    "cfl_prediction": ["chroma from luma"],
    "ravu-zoom-ar-r3": ["ravu"],
    "nnedi3-nns64-win8x4": ["nnedi3"],
    # FSRCNNX names none of its own passes after itself; its feature-map and aggregation passes do.
    "fsrcnnx_x2_16-0-4-1": ["feature map", "aggregation"],
    "artcnn_c4f16": ["artcnn"],
}


def pass_words(path):
    """The words that prove a shader file ran, from its name."""
    stem = os.path.basename(path).split(".")[0].lower()
    if stem in PASS_WORDS:
        return PASS_WORDS[stem]
    first = re.split(r"[-_]", stem)[0]
    return [first] if len(first) >= 3 else []


def names_chain(path, listed):
    """Does this pass list name the shader this file contributes?"""
    haystack = " ".join(listed).lower()
    words = pass_words(path)
    return bool(words) and all(word in haystack for word in words)


def layer_state(log, since=0):
    """The last layer-state reading: pixel format, colour space and EDR flag.

    Accepts the app's `layer-state: format=... colorspace=... edr=...` line and mpv's own
    multi-line `Metal layer state changed` block.
    """
    try:
        with open(log, errors="replace") as handle:
            handle.seek(since)
            lines = handle.read().splitlines()
    except OSError:
        return None
    state = None
    for index, line in enumerate(lines):
        if "layer-state:" in line:
            fields = {}
            for token in line.split("layer-state:", 1)[1].split():
                if "=" in token:
                    key, value = token.split("=", 1)
                    fields[key.strip().lower()] = value.strip(",;")
            if fields:
                edr = fields.get("edr") or fields.get("edr-flag") or ""
                if edr.lower() in ("true", "yes", "on"):
                    edr = "on"
                elif edr.lower() in ("false", "no", "off"):
                    edr = "off"
                state = {
                    "format": fields.get("format") or fields.get("pixelformat")
                              or fields.get("pixel-format"),
                    "colorspace": fields.get("colorspace") or fields.get("colorspace_name")
                                  or fields.get("color-space"),
                    "edr": edr,
                    "metadata": fields.get("metadata") or fields.get("edr-metadata"),
                }
        elif "Metal layer state changed" in line:
            block = lines[index + 1:index + 6]
            state = {"format": None, "colorspace": None, "edr": None}
            for entry in block:
                fmt = re.search(r"Pixel Format: (\S+)", entry)
                if fmt:
                    state["format"] = fmt.group(1)
                cs = entry.split("Colorspace: ", 1)[1] if "Colorspace: " in entry else None
                if cs:
                    state["colorspace"] = cs.split(" (")[0].strip()
                edr = re.search(r"HDR: (\w+)", entry)
                if edr:
                    state["edr"] = "on" if edr.group(1) == "active" else "off"
    if not state or not (state.get("colorspace") or state.get("edr")):
        return None
    return state


def hdr_layer(state):
    """True when the driver lit up extended dynamic range for the layer."""
    if not state:
        return None
    edr = (state.get("edr") or "").lower()
    cs = (state.get("colorspace") or "").lower()
    if re.fullmatch(EDR_WORDS, edr):
        return True
    if edr in ("off", "no", "false", "disabled"):
        return False
    if re.search(COLOURSPACE_WORDS, cs) and re.search("pq|hlg", cs):
        return None
    return None


PROPS = ("video-target-params", "video-params", "video-out-params", "hwdec-current",
         "vo-passes", "frame-drop-count", "vo-delayed-frame-count", "current-gpu-context",
         "path", "playlist-count")


FRONTMOST = {"seconds": 0.0}
AUDIO = {}


def emit(payload):
    log = payload.pop("log_path", "")
    payload["layer"] = layer_state(log)
    payload["log"] = log
    payload["frontmost_seconds"] = round(FRONTMOST["seconds"], 1)
    payload["audio"] = AUDIO.get("state")
    print(json.dumps(payload))


def guard_file(player, rest):
    """IINA restores the previous playlist on launch, so an older entry can append itself and become
    the current file before the reading is taken. Keep only the clip this row asked for."""
    wanted = next((a for a in rest if not a.startswith("-")), None)
    if not wanted:
        return
    wanted = os.path.realpath(wanted)
    player.command("playlist-clear", timeout=10)
    current = player.try_get("path", timeout=5)
    if not current or os.path.realpath(str(current)) != wanted:
        player.command("loadfile", wanted, "replace", timeout=30)
        player.wait_for("video-target-params")


PROVE_SAMPLES = {
    "ravu-zoom-ar-r3.hook": ["debanding", "RAVU-Zoom-AR (luma, r3)",
                             "Chroma From Luma Prediction (Upscaling Chroma)"],
    "CfL_Prediction.glsl": ["RAVU-Zoom-AR (luma, r3)",
                            "Chroma From Luma Prediction (Upscaling Chroma)"],
    "nnedi3-nns64-win8x4.hook": ["debanding",
                                 "NNEDI3 (double_y, nns64, win8x4)",
                                 "Chroma From Luma Prediction (Upscaling Chroma)"],
    "FSRCNNX_x2_16-0-4-1.glsl": ["debanding", "feature map 1", "mapping 1_1",
                                 "aggregation",
                                 "Chroma From Luma Prediction (Upscaling Chroma)"],
    "ArtCNN_C4F16.glsl": ["debanding", "ArtCNN C4F16 (Conv2D)",
                          "ArtCNN C4F16 (Depth-To-Space)",
                          "Chroma From Luma Prediction (Upscaling Chroma)"],
}


def prove(shaders):
    """Windowless check of the shader-name matcher row 16 depends on.

    Each file is matched against the passes it really produces, then against the shaders-off list,
    which must not name it. Both directions have to hold or the proof is worthless.
    """
    off = ["ortho (vert) upscaling (lanczos)", "ortho (horiz) upscaling (lanczos), color decoding",
           "frame blending", "color encoding, dithering (10 bits)"]
    failures, lines = [], []
    for path in [p for p in shaders.split(",") if p]:
        name = os.path.basename(path)
        if not os.path.isfile(path):
            failures.append("%s does not exist" % path)
            continue
        sample = PROVE_SAMPLES.get(name)
        if sample is None:
            lines.append("%s: no sample passes, matching %s against the off list only"
                         % (name, " ".join(pass_words(path))))
            if names_chain(path, off):
                failures.append("%s is named by the shaders-off list, so it proves nothing" % name)
            continue
        named = names_chain(path, sample)
        wrongly = names_chain(path, off)
        lines.append("%s: named by its own passes=%s, named by the off list=%s, words=%s"
                     % (name, named, wrongly, " ".join(pass_words(path))))
        if not named:
            failures.append("%s is not named by the passes it produces" % name)
        if wrongly:
            failures.append("%s is also named by the shaders-off list" % name)
    for line in lines:
        print(line)
    if failures:
        sys.exit("shader-name proof failed: " + "; ".join(failures))
    print("shader-name proof: every file is named by its own passes and none by the off list")


def main():
    action = sys.argv[1]
    sock = tempfile.mktemp(prefix="iina-ipc-", suffix=".sock")
    if action == "prove":
        prove(sys.argv[2])
        return
    if action in ("upscale", "edrsweep"):
        # One launch drives the whole row: toggles and screenshots both happen inside it.
        if action == "upscale":
            binary, log, prefix, shaders, clip = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6]
            player = Player(binary, [clip], sock, log)
            out = {"off": prefix + "-off.png", "on": prefix + "-on.png"}
            try:
                if os.environ.get("IINA_ACTIVATE") == "1":
                    player.resolve_log()
                    FRONTMOST["seconds"] = player.activate()
                player.wait_for("video-target-params")
                player.resolve_log()
                guard_file(player, [clip])
                time.sleep(3.0)
                player.command("set_property", "fullscreen", "yes")
                time.sleep(4.0)
                out["fullscreen"] = bool(player.try_get("fullscreen"))
                player.command("set_property", "screenshot-high-bit-depth", "yes")
                player.command("set_property", "screenshot-tag-colorspace", "yes")
                player.command("screenshot-to-file", out["off"], "video", timeout=40)
                out["passes_off"] = passes(player)
                # One file per call, each proved by its own passes before the next is added. A file
                # that does not show up in `vo-passes` fails the row here rather than at the end,
                # where a later file's passes could mask it.
                out["chain"] = []
                for path in [p for p in shaders.split(",") if p]:
                    try:
                        player.command("change-list", "glsl-shaders", "append", path)
                    except RuntimeError as error:
                        out["chain"].append({"shader": os.path.basename(path), "error": str(error)})
                        break
                    time.sleep(2.0)
                    listed = passes(player)
                    loaded = [os.path.basename(p) for p in (player.try_get("glsl-shaders") or [])]
                    out["chain"].append({
                        "shader": os.path.basename(path),
                        "listed": listed,
                        "names_it": names_chain(path, listed),
                        "in_list": os.path.basename(path) in loaded,
                    })
                    if not out["chain"][-1]["names_it"]:
                        break
                player.command("seek", "2", "absolute+exact", timeout=20)
                time.sleep(2.0)
                player.command("screenshot-to-file", out["on"], "video", timeout=40)
                out["passes_on"] = passes(player)
                out["layer"] = layer_state(player.log)
                out["log_path"] = player.log
                out["clip"] = clip
                out["audio"] = player.audio
                print(json.dumps(out))
            finally:
                player.quit()
            return
        # edrsweep: brightness at 100% and 50% with the exact level saved and restored, and the
        # video window captured rather than the whole screen.
        binary, log, helper, png100, png50, clip = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], sys.argv[7]
        before = subprocess.run([helper, "read"], capture_output=True, text=True).stdout.strip()
        saved = subprocess.run([helper, "save", os.path.join(os.path.dirname(png100), "brightness.saved")],
                               capture_output=True, text=True).stdout.strip()
        player = Player(binary, [clip], sock, log)
        out = {"before": before, "saved": saved, "png100": png100, "png50": png50}
        try:
            if os.environ.get("IINA_ACTIVATE") == "1":
                player.resolve_log()
                FRONTMOST["seconds"] = player.activate()
            player.wait_for("video-target-params")
            player.resolve_log()
            guard_file(player, [clip])
            time.sleep(4.0)
            window = subprocess.run([helper, "window"], capture_output=True, text=True).stdout.strip()
            out["window"] = window
            fields = dict(part.split("=", 1) for part in window.split() if "=" in part)
            pid = int(fields.get("pid", "0") or 0)
            number = fields.get("window", "")
            if not pid or number in ("", "none"):
                raise SystemExit("no app window to measure: " + window)
            out["pid"] = pid
            out["frames"] = {}
            previous = None
            for level, png in (("1.0", png100), ("0.5", png50)):
                subprocess.run([helper, "set", level], capture_output=True)
                time.sleep(3.0)
                try:
                    os.kill(pid, 0)
                    alive = True
                except OSError:
                    alive = False
                frame = player.try_get("estimated-frame-number")
                if frame is None:
                    frame = player.try_get("time-pos")
                advancing = previous is None or (frame is not None and previous is not None and frame >= previous)
                previous = frame
                out["frames"][level] = bool(alive and advancing)
                out.setdefault("headroom", {})[level] = subprocess.run(
                    [helper, "read"], capture_output=True, text=True).stdout.strip()
                subprocess.run(["screencapture", "-x", "-o", "-l" + str(number), png], capture_output=True)
            subprocess.run([helper, "restore", os.path.join(os.path.dirname(png100), "brightness.saved")],
                           capture_output=True)
            after = subprocess.run([helper, "read"], capture_output=True, text=True).stdout.strip()
            out["after"] = after
            out["audio"] = player.audio
            out["restored"] = after == before
            out["layer"] = layer_state(player.log)
            out["log_path"] = player.log
            print(json.dumps(out))
        finally:
            subprocess.run([helper, "restore", os.path.join(os.path.dirname(png100), "brightness.saved")],
                           capture_output=True)
            player.quit()
        return
    if action in ("probe", "screenshot", "modes", "hold"):
        binary, log = sys.argv[2], sys.argv[3]
        rest = sys.argv[4:]
        sets = []
        software = False
        png = None
        seconds = None
        if action == "hold":
            seconds, rest = float(rest[0]), rest[1:]
        if action == "screenshot":
            while rest and (rest[0] == "--sw" or rest[0] == "--set"):
                if rest[0] == "--sw":
                    software = True
                    rest = rest[1:]
                else:
                    sets.append(rest[1])
                    rest = rest[2:]
            png, rest = rest[0], rest[1:]
        player = Player(binary, rest, sock, log)
        stderr = ""
        try:
            if os.environ.get("IINA_ACTIVATE") == "1" and not is_mpv(binary):
                player.resolve_log()
                FRONTMOST["seconds"] = player.activate()
            player.wait_for("video-target-params")
            player.resolve_log()
            guard_file(player, rest)
            time.sleep(4.0)
            if action == "probe":
                out = {"props": {}, "log_path": player.log}
                for prop in PROPS:
                    out["props"][prop] = player.try_get(prop, timeout=5)
                emit(out)
            elif action == "screenshot":
                # Park on a known frame so two runs compare the same picture.
                player.command("set_property", "pause", "yes")
                player.command("seek", "2", "absolute+exact", timeout=20)
                time.sleep(1.5)
                for item in sets:
                    key, value = item.split("=", 1)
                    player.command("set_property", key, value)
                if sets:
                    time.sleep(5.0)
                player.command("set_property", "screenshot-high-bit-depth", "yes")
                player.command("set_property", "screenshot-tag-colorspace", "yes")
                if software:
                    player.command("set_property", "screenshot-sw", "yes")
                player.command("screenshot-to-file", png, "video", timeout=40)
                emit({"screenshot": png, "log_path": player.log})
            elif action == "modes":
                readings = {}
                readings["windowed"] = {"target": player.wait_for_value("video-target-params"),
                                        "layer": layer_state(player.log)}
                player.command("set_property", "fullscreen", "yes")
                time.sleep(3.0)
                readings["fullscreen"] = {"target": player.wait_for_value("video-target-params"),
                                          "layer": layer_state(player.log)}
                player.command("set_property", "fullscreen", "no")
                time.sleep(3.0)
                readings["windowed again"] = {"target": player.wait_for_value("video-target-params"),
                                              "layer": layer_state(player.log)}
                readings["audio"] = player.audio
                print(json.dumps(readings))
            elif action == "hold":
                # Plays for the asked time and counts. A loop is a seek and mpv zeroes both counters on
                # one, so they are summed from samples: a value that fell is a fresh count.
                player.command("set_property", "loop-file", "inf")
                duration = player.get("duration")
                names = ("frame-drop-count", "vo-delayed-frame-count")
                last = {name: player.get(name) for name in names}
                total = dict(last)
                position = player.get("time-pos")
                # mpv reports each change too, so a count that a loop erases between two samples is not lost.
                for number, name in enumerate(names, 1):
                    player.command("observe_property", number, name)

                def count(name, value):
                    if value is not None:
                        total[name] += value - last[name] if value >= last[name] else value
                        last[name] = value

                def changes():
                    for event in player.events:
                        if event.get("event") == "property-change" and event.get("name") in names:
                            count(event["name"], event.get("data"))
                    player.events.clear()

                played = 0.0
                end = time.time() + seconds
                while time.time() < end:
                    time.sleep(1.0)
                    # A property can be unavailable for a moment at a loop; the next sample covers it.
                    # A player that is gone falls short of the time, and of vo-passes.
                    for name in names:
                        value = player.try_get(name)
                        changes()
                        count(name, value)
                    now = player.try_get("time-pos")
                    if now is not None:
                        played += now - position if now >= position else duration - position + now
                        position = now
                total["vo-passes"] = player.try_get("vo-passes", timeout=5)
                total["video-target-params"] = player.try_get("video-target-params", timeout=5)
                emit({"props": total, "played": int(played), "log_path": player.log})
        except Exception as error:
            stderr = "player error: %s" % error
            sys.stderr.write(stderr + "\n")
        finally:
            tail = player.quit()
            if tail.strip():
                sys.stderr.write(tail)
        if action in ("probe", "screenshot", "hold") and stderr:
            sys.exit(1)
    elif action == "playlist":
        rest = sys.argv[2:]
        binary, log = rest[0], rest[1]
        files = rest[2:]
        # The app sorts and de-duplicates the files it is opened with, so it is launched with the first
        # file only and the playlist is built over IPC, in order, and read back before any reading.
        player = Player(binary, files[:1], sock, log)
        readings = []
        try:
            player.wait_for("video-target-params")
            player.resolve_log()
            player.command("playlist-clear", timeout=10)
            current = player.try_get("path", timeout=5)
            if not current or os.path.realpath(str(current)) != os.path.realpath(files[0]):
                player.command("loadfile", files[0], "replace", timeout=30)
            for path in files[1:]:
                player.command("loadfile", path, "append", timeout=30)
            # The app adds the clip's neighbours to the playlist shortly after a file loads unless
            # playlistAutoAdd is off; give it time to do so, so the read-back below would catch it.
            time.sleep(3.0)
            listed = [os.path.realpath(entry.get("filename", "")) for entry in player.get("playlist") or []]
            if listed != [os.path.realpath(path) for path in files]:
                raise RuntimeError("playlist reads back %s" % [os.path.basename(p) for p in listed])
            # Each file loops until the row moves on, so a short clip never advances the playlist by
            # itself between two readings.
            player.command("set_property", "loop-file", "inf")
            previous_front = None
            if os.environ.get("IINA_ACTIVATE") == "1":
                previous_front = subprocess.run(
                    ["osascript", "-e", 'tell application "System Events" to get unix id of '
                     'first process whose frontmost is true'], capture_output=True, text=True).stdout.strip()
                FRONTMOST["since"] = time.time()
                player.activate(seconds=8.0)
            time.sleep(3.0)
            # The first file is already playing: read it before any switch, so its readings do not
            # depend on a reload.
            def read_params(expected, timeout=15.0):
                """video-params for one named file, retried across reconfigs.

                A reconfig can briefly answer with the defaults, so the reading is only accepted
                while the player reports the file it belongs to.
                """
                end = time.time() + timeout
                while time.time() < end:
                    try:
                        name = player.get("filename")
                        value = player.get("video-params")
                    except RuntimeError:
                        name, value = None, None
                    if value and value.get("gamma") and name and os.path.basename(name) == expected:
                        return value
                    time.sleep(0.2)
                return {}

            def poll_target(source_gamma, timeout=12.0):
                """The renderer publishes the target a few seconds after the file loads.

                An SDR file with the target options reset publishes nothing at all, so an empty
                value means "nothing overrides this file" rather than a failure.
                """
                target = {}
                end = time.time() + timeout
                while time.time() < end:
                    time.sleep(1.0)
                    try:
                        candidate = player.get("video-target-params")
                    except RuntimeError:
                        candidate = None
                    if candidate and candidate.get("gamma"):
                        target = candidate
                    if source_gamma in ("pq", "hlg") and target.get("gamma") == source_gamma:
                        break
                    if source_gamma not in ("pq", "hlg") and target.get("gamma") != "pq":
                        break
                return target

            def session_proof(mark):
                """Driver from the session's mpv.log and the live headroom logged since mark."""
                driver = None
                try:
                    with open(os.path.join(os.path.dirname(player.log), "mpv.log"), errors="replace") as handle:
                        found = re.search(r"Driver name: (.+)", handle.read())
                        driver = found.group(1).strip() if found else None
                except OSError:
                    pass
                headroom = None
                try:
                    with open(player.log, errors="replace") as handle:
                        handle.seek(mark)
                        seen = re.findall(r"EDR headroom: current ([0-9.]+), maximum potential ([0-9.]+)",
                                          handle.read())
                        headroom = seen[-1][0] if seen else None
                    if headroom is None:
                        with open(player.log, errors="replace") as handle:
                            seen = re.findall(r"EDR headroom: current ([0-9.]+), maximum potential ([0-9.]+)",
                                              handle.read())
                            headroom = seen[-1][0] if seen else None
                except OSError:
                    pass
                return driver, headroom

            def layer_mark():
                """Where the log ends now, so a later reading cannot be the previous file's."""
                try:
                    return os.path.getsize(player.log)
                except OSError:
                    return 0

            def layer_matches(state, want):
                cs = (state.get("colorspace") or "").upper()
                if want in ("pq", "hlg"):
                    return want.upper() in cs and "2100" in cs
                return "2100" not in cs and "2020" not in cs

            def layer_after(mark, want=None, timeout=12.0):
                """The layer's own state for the file now playing.

                The driver writes it once the swapchain has been rebuilt, and a switch writes an
                interim line for the outgoing swapchain first, so the reading is the one that
                matches the source's transfer (`want`), or the last one seen if none does.
                """
                end = time.time() + timeout
                state = None
                while time.time() < end:
                    seen = layer_state(player.log, mark)
                    if seen:
                        state = seen
                        if want is None or layer_matches(seen, want):
                            return seen
                    time.sleep(0.5)
                if state is None:
                    # No new line since the switch: the layer was not reconfigured, so its state is
                    # the last one the log holds.
                    state = layer_state(player.log)
                    if state:
                        state = dict(state, carried=True)
                return state

            def wait_for_file(expected, timeout=40.0):
                """Wait until the player reports `expected` as the file it is playing."""
                end = time.time() + timeout
                while time.time() < end:
                    try:
                        playing = player.get("filename")
                    except RuntimeError:
                        playing = None
                    if playing and os.path.basename(playing) == expected:
                        return True
                    time.sleep(0.2)
                return False

            def apply_policy():
                """Nothing to emulate: the app under test sets its own target options per file."""
                return
                try:
                    current = player.get("filename") or ""
                except RuntimeError:
                    current = ""
                params = read_params(os.path.basename(current))
                hdr = params.get("gamma") in ("pq", "hlg") and params.get("primaries") in (
                    "bt.2020", "display-p3")
                if hdr:
                    transfer = "hlg" if params.get("gamma") == "hlg" else "pq"
                    player.command("set_property", "target-colorspace-hint", "yes")
                    player.command("set_property", "target-trc", transfer)
                    player.command("set_property", "target-prim", "bt.2020")
                else:
                    player.command("set_property", "target-colorspace-hint", "no")
                    player.command("set_property", "target-trc", "auto")
                    player.command("set_property", "target-prim", "auto")
                time.sleep(2.0)

            # A playlist start can still be settling when the first reading is taken, so ask for the
            # first index explicitly and wait for it to be the current file.
            first_name = os.path.basename(files[0])
            mark = layer_mark()
            player.command("playlist-play-index", 0, timeout=60)
            wait_for_file(first_name)
            apply_policy()
            first = read_params(first_name, timeout=30)
            first_target = poll_target((first or {}).get("gamma"))
            readings.append({
                "file": os.path.basename(files[0]),
                "source_gamma": (first or {}).get("gamma"),
                "source_primaries": (first or {}).get("primaries"),
                "target_gamma": first_target.get("gamma"),
                "target_primaries": first_target.get("primaries"),
                "layer": layer_after(mark, (first or {}).get("gamma")),
                "pos": player.try_get("playlist-pos"),
            })
            readings[-1]["driver"], readings[-1]["headroom"] = session_proof(0)
            readings[-1]["audio"] = player.audio
            for index, path in enumerate(files[1:], start=1):
                expected = os.path.basename(path)
                mark = layer_mark()
                player.command("playlist-play-index", index, timeout=60)
                if not wait_for_file(expected):
                    raise RuntimeError("playlist-play-index never reached " + expected)
                apply_policy()
                source = read_params(expected, timeout=30)
                # The renderer publishes the target a few seconds after the file loads. An SDR file
                # with the target options reset publishes nothing at all, so an empty value means
                # "nothing overrides this file" rather than a failure.
                source_gamma = (source or {}).get("gamma")
                target = poll_target(source_gamma)
                time.sleep(1.0)
                readings.append({
                    "file": expected,
                    "source_gamma": (source or {}).get("gamma"),
                    "source_primaries": (source or {}).get("primaries"),
                    "target_gamma": target.get("gamma"),
                    "target_primaries": target.get("primaries"),
                    "layer": layer_after(mark, source_gamma),
                    "pos": player.try_get("playlist-pos"),
                })
                readings[-1]["driver"], readings[-1]["headroom"] = session_proof(mark)
                readings[-1]["audio"] = player.audio
        except Exception as error:
            sys.stderr.write("player error: %s\n" % error)
            player.quit()
            sys.exit(1)
        finally:
            if FRONTMOST.get("since"):
                sys.stderr.write("player: frontmost for %.1f s\n" % (time.time() - FRONTMOST["since"]))
        player.quit()
        if previous_front and previous_front.isdigit():
            subprocess.run(["osascript", "-e", 'tell application "System Events" to set frontmost of '
                            '(first process whose unix id is %s) to true' % previous_front], capture_output=True)
        print(json.dumps(readings))
    else:
        raise SystemExit("unknown action " + action)


main()
PY

# The shader-name proof row 16 depends on, checked without launching anything: it matches each file
# against the passes it really produces and against the shaders-off list, and fails if a file is not
# named by its own passes or is named by the off list. No window, no lock, no app.
if [[ $check_shaders -eq 1 ]]; then
  python3 "$run/player.py" prove "$shaders"
  status=$?
  rm -rf "$run"
  exit $status
fi

# The rows need the app, its clips and the shader list before anything is launched.
binary="$(ls -d "$app"/Contents/MacOS/* 2>/dev/null | head -1)"
if [[ -z "$binary" || ! -x "$binary" ]]; then
  echo "hdr-check: no app binary in $app (build the app first, or pass --app)" >&2
  exit 2
fi

# The rows test the app: it is the component that picks the target options and, through the layer
# view, the EDR flag. A standalone player is only usable for a row that compares renders.
app_side=0
file -b "$binary" 2>/dev/null | grep -q 'Mach-O' && app_side=1
require_app() {
  [[ $app_side -eq 1 ]] && return 0
  skipping "$1: needs the app, because the app is what sets the target and the layer"
  return 1
}
for clip in hdr10-patches.mp4 hdr10-4k.mp4 hlg-1080p.mp4 sdr-1080p.mp4; do
  [[ -f "$media/$clip" ]] || { echo "hdr-check: missing $media/$clip" >&2; exit 2; }
done

stray=""

# One player at a time across the machine: every launch queues on the shared play lock. Run through
# scripts/lock.sh and that lock is already held (it exports IINA_LOCK_HELD), so the launch goes
# straight in instead of taking it a second time.
player() {
  if [[ -z "${IINA_LOCK_HELD:-}" ]]; then
    echo "hdr-check: run this through scripts/lock.sh (play or bench); no player is launched outside it" >&2
    return 2
  fi
  local status left
  python3 "$run/player.py" "$@"
  status=$?
  left=$(ps -axww -o pid=,comm= | grep -F '/IINA Metal.app/Contents/MacOS/IINA Metal' | grep -v grep)
  if [[ -n "$left" ]]; then
    echo "hdr-check: an IINA Metal instance is still running after the row: $left" >&2
    stray="$left"
    return 3
  fi
  return $status
}

fields_of() {
  python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
tp = d["props"].get("video-target-params") or {}
vp = d["props"].get("video-params") or {}
layer = d.get("layer") or {}
print(tp.get("primaries", "?"), tp.get("gamma", "?"), vp.get("primaries", "?"), vp.get("gamma", "?"),
      layer.get("format", "?"), layer.get("colorspace", "?"), layer.get("edr", "?"),
      layer.get("metadata") or "-")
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

mean_of() {
  ffmpeg -hide_banner -v error -i "$1" -vf scale=1:1:flags=area,format=gray -f rawvideo - |
    od -An -tu1 | tr -d ' '
}

check_hdr() {  # rows 10, 11, 14
  local clip="$1" transfer="$2" label="$3" peaks="${4:-yes}"
  require_app "$label" || return
  local json="$run/$label.json"
  player probe "$binary" "$run/$label.mpvlog" "$media/$clip" >"$json" 2>"$run/$label.err"
  if [[ ! -s "$json" ]]; then
    no "$label: no reading ($(tail -2 "$run/$label.err" 2>/dev/null | head -1))"
    return
  fi
  local tprim tgamma vprim vgamma fmt cs edr md
  read -r tprim tgamma vprim vgamma fmt cs edr md <<<"$(fields_of "$json")"
  note "      $label: source $vprim/$vgamma, target $tprim/$tgamma, layer $fmt $cs edr=$edr metadata=${md:-none}"
  local measured
  measured=$(python3 -c 'import json,os,sys; d=json.load(open(sys.argv[1])); print(os.path.basename(str(d["props"].get("path") or "?")))' "$json" 2>/dev/null)
  [[ "$measured" == "$clip" ]] || { no "$label: the reading came from '$measured', not $clip"; return; }
  if [[ -n "$md" && "$md" == *"0.000000"* && "$transfer" == "sdr" ]]; then
    note "      $label: the driver left zero-nit extended range metadata on an SDR layer, as recorded"
  fi
  if [[ "$edr" == "?" || -z "$edr" ]]; then
    no "$label: no layer-state reading in $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("log") or "the player log")' "$json" 2>/dev/null || echo "the player log")"
    return
  fi
  # C2's fallback is part of the contract: with live headroom at 1.0 the app drops HDR content to the
  # SDR target on purpose, and the row records that instead of demanding an HDR layer.
  local log_path
  log_path=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("log") or "")' "$json" 2>/dev/null)
  if [[ "$transfer" == "pq" || "$transfer" == "hlg" ]] && [[ "$tgamma" != "$transfer" ]] &&
     grep -qs 'dropping to the SDR target' "$log_path"; then
    [[ "$edr" != "on" ]] || { no "$label: the EDR flag is on with an SDR target"; return; }
    ok "$label: source $vgamma, no live headroom so the C2 fallback holds the SDR target ($tprim/$tgamma, layer $cs, EDR off)"
    return
  fi

  if [[ "$transfer" == "pq" || "$transfer" == "hlg" ]]; then
    # One rule everywhere: the target transfer follows the source's own transfer, and the layer's
    # colour space follows the target. The EDR flag is our ViewLayer's job, so it is asserted here
    # because these rows run against the app.
    [[ "$tgamma" == "$transfer" && "$tprim" == "bt.2020" ]] ||
      { no "$label: target is $tprim/$tgamma, want bt.2020/$transfer"; return; }
    local cs_upper transfer_upper
    cs_upper=$(printf '%s' "$cs" | tr '[:lower:]' '[:upper:]')
    transfer_upper=$(printf '%s' "$transfer" | tr '[:lower:]' '[:upper:]')
    [[ "$cs_upper" == *"$transfer_upper"* ]] ||
      { no "$label: layer colour space '$cs' is not the $transfer one"; return; }
    [[ "$edr" == "on" ]] || { no "$label: EDR flag reads '$edr' in the layer-state line, want on"; return; }
    ok "$label: source $vgamma, target bt.2020/$transfer, layer $cs, EDR on"
    local passes
    passes=$(passes_of "$json")
    if [[ "$peaks" == "no" ]]; then
      if [[ "$passes" != *"peak detection"* ]]; then
        ok "$label: no peak detection pass, as expected for content without a peak to find"
      else
        no "$label: a peak detection pass appeared on HLG without peak metadata ($passes)"
      fi
    elif [[ "$passes" == *"peak detection"* ]]; then
      ok "$label: vo-passes lists the peak detection pass"
    else
      no "$label: no peak detection pass in vo-passes ($passes)"
    fi
  else
    [[ "$tgamma" != "pq" && "$tgamma" != "hlg" ]] || { no "$label: an SDR clip has a $tgamma target"; return; }
    [[ "$(printf '%s' "$cs" | tr '[:lower:]' '[:upper:]')" != *"2100"* ]] || { no "$label: layer colour space '$cs' is an HDR one for an SDR clip"; return; }
    [[ "$edr" != "on" ]] || { no "$label: EDR flag is on for an SDR clip"; return; }
    ok "$label: target $tprim/$tgamma, layer $cs, EDR off"
  fi
}

check_patches() {  # row 13
  require_app "patch clip" || return
  local png="$run/hdr10-patches.png"
  player screenshot "$binary" "$run/patches.mpvlog" --sw "$png" "$media/hdr10-patches.mp4" \
    >"$run/patches.json" 2>"$run/patches.err"
  if [[ ! -s "$png" ]]; then
    no "hdr10-patches: no screenshot ($(tail -2 "$run/patches.err" 2>/dev/null | head -1))"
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
  require_app "playlist transitions" || return
  local json="$run/transitions.json"
  player playlist "$binary" "$run/transitions.mpvlog" \
    "$media/hdr10-patches.mp4" "$media/sdr-1080p.mp4" \
    "$media/hdr10-4k.mp4" "$media/sdr-1080p.mp4" >"$json" 2>"$run/transitions.err"
  if [[ ! -s "$json" ]]; then
    no "playlist: the player reported no readings ($(tail -2 "$run/transitions.err" 2>/dev/null | head -1))"
    return
  fi
  local result status
  result=$(python3 - "$json" 2>&1 <<'PY2'
import json, sys

readings = json.load(open(sys.argv[1]))
if len(readings) < 4:
    sys.exit("only %d of 4 files read" % len(readings))
for reading in readings:
    audio = reading.get("audio") or {}
    if audio.get("mute") is not True or audio.get("volume") != 0:
        sys.exit("%s: audio state not silent or not recorded (%s)" % (reading["file"], audio))
for reading, want_hdr in zip(readings, [True, False, True, False]):
    layer = reading.get("layer") or {}
    cs = (layer.get("colorspace") or "").lower()
    edr = (layer.get("edr") or "").lower()
    source_hdr = reading.get("source_gamma") in ("pq", "hlg")
    if source_hdr != want_hdr:
        sys.exit("%s read source %s/%s, want %s" % (
            reading["file"], reading.get("source_primaries"), reading.get("source_gamma"),
            "HDR" if want_hdr else "SDR"))
    # The layer is what macOS composites, so it is the reading that has to be right; the target
    # mpv reports is checked when the renderer published one in time.
    layer_hdr = "2100" in cs or "2020" in cs
    if want_hdr:
        # The app drops HDR content to the SDR target when the display grants it no live headroom, so
        # either outcome is correct for an HDR file; the invariant is that the layer agrees with the
        # target the renderer actually asked for after every transition.
        target = reading.get("target_gamma")
        if layer_hdr:
            want_gamma = reading.get("source_gamma") or "pq"
            if target not in (None, want_gamma):
                sys.exit("%s: target transfer %s, want %s" % (reading["file"], target, want_gamma))
            if want_gamma.upper() not in cs.upper():
                sys.exit("%s: layer colour space %r is not the %s one" % (
                    reading["file"], cs, want_gamma))
            if edr in ("off", "no", "false", "disabled"):
                sys.exit("%s: EDR flag is off on an HDR layer" % reading["file"])
        else:
            if target in ("pq", "hlg"):
                sys.exit("%s: an SDR layer with a %s target" % (reading["file"], target))
            if edr in ("on", "yes", "true", "enabled", "active"):
                sys.exit("%s: the SDR fallback left the EDR flag on" % reading["file"])
    else:
        if layer_hdr:
            sys.exit("%s: layer colour space %r is HDR for an SDR file" % (reading["file"], cs))
        if reading.get("target_gamma") == "pq":
            sys.exit("%s: an SDR file has a PQ target" % reading["file"])
        if edr in ("on", "yes", "true", "enabled", "active"):
            sys.exit("%s: EDR flag is on for an SDR file" % reading["file"])
print("the source, the target, the layer colour space and the EDR flag follow every file")
PY2
)
  status=$?
  if [[ $status -eq 0 ]]; then ok "playlist HDR, SDR, HDR, SDR: $result"; else no "playlist: $result"; fi
}

check_psnr() {  # row 15
  require_app "PSNR against mpv" || return
  local clip name app_png mpv_png psnr
  for clip in hdr10-patches.mp4 hdr10-4k.mp4 hlg-1080p.mp4; do
    name="${clip%.mp4}"
    app_png="$run/app-$name.png"
    mpv_png="$run/mpv-$name.png"
    player screenshot "$binary" "$run/app-$name.mpvlog" "$app_png" "$media/$clip" >/dev/null 2>"$run/app-$name.err"
    player screenshot mpv "$run/mpv-$name.mpvlog" "$mpv_png" \
      --no-config --vo=gpu-next --gpu-api=vulkan --gpu-context=macvk \
      --target-colorspace-hint=yes --target-trc=pq --target-prim=bt.2020 --target-peak=auto \
      "$media/$clip" >/dev/null 2>"$run/mpv-$name.err"
    if [[ ! -s "$app_png" || ! -s "$mpv_png" ]]; then
      no "$name: could not take both screenshots (app: $(tail -2 "$run/app-$name.err" 2>/dev/null | head -1), mpv: $(tail -2 "$run/mpv-$name.err" 2>/dev/null | head -1))"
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

check_upscaler() {  # row 16
  require_app "upscaler" || return
  local prefix="$run/upscaler" json="$run/upscaler.json"
  local list
  list=$(python3 - "$shaders" <<'PY'
import os, sys
items = [p for p in sys.argv[1].split(",") if p]
missing = [p for p in items if not os.path.isfile(p)]
if missing:
    sys.exit("shader not found: " + ", ".join(missing))
print(",".join(items))
PY
)
  if [[ -z "$list" ]]; then
    skipping "upscaler: no shader list ($shaders)"
    return
  fi
  player upscale "$binary" "$run/upscaler.mpvlog" "$prefix" "$list" "$media/hdr10-4k.mp4" \
    >"$json" 2>"$run/upscaler.err"
  if [[ ! -s "$json" ]]; then
    no "upscaler: no reading ($(tail -2 "$run/upscaler.err" 2>/dev/null | head -1))"
    return
  fi
  local result status
  result=$(python3 - "$json" "$list" 2>&1 <<'PY'
import json, sys

d = json.load(open(sys.argv[1]))
want = [os.path.basename(p) for p in sys.argv[2].split(",") if p]
if not d.get("fullscreen"):
    sys.exit("the window was not full screen, so the layer is not the one the shader runs on")
chain = d.get("chain") or []
failed = [c for c in chain if c.get("error") or not c.get("names_it")]
if len(chain) != len(want):
    sys.exit("only %d of %d shader files were appended; a row that stops early has no chain"
             % (len(chain), len(want)))
if failed:
    first = failed[0]
    if first.get("error"):
        sys.exit("appending %s failed: %s" % (first["shader"], first["error"]))
    sys.exit("vo-passes does not name %s after it was appended; it lists %s"
             % (first["shader"], "; ".join(first.get("listed") or []) or "nothing"))
on = "; ".join(d.get("passes_on") or [])
layer = d.get("layer") or {}
print("full screen, every shader named in vo-passes (%s), layer %s edr=%s" % (
    on, layer.get("colorspace"), layer.get("edr")))
PY
)
  status=$?
  if [[ $status -ne 0 ]]; then no "upscaler: $result"; return; fi
  if [[ ! -s "$prefix-off.png" || ! -s "$prefix-on.png" ]]; then
    no "upscaler: no screenshots (off: $prefix-off.png, on: $prefix-on.png)"
    return
  fi
  local a b
  a=$(mean_of "$prefix-off.png")
  b=$(mean_of "$prefix-on.png")
  if python3 -c "import sys; a, b = float('$a'), float('$b'); sys.exit(0 if abs(a - b) / max(a, b, 1) * 100 <= 2 else 1)"; then
    ok "upscaler: $result; mean luminance $a without and $b with, within 2%"
  else
    no "upscaler: mean luminance $a without and $b with, more than 2% apart ($result)"
  fi
}

check_window_modes() {  # row 18
  require_app "window modes" || return
  local json="$run/modes.json"
  player modes "$binary" "$run/modes.mpvlog" "$media/hdr10-4k.mp4" >"$json" 2>"$run/modes.err"
  if [[ ! -s "$json" ]]; then
    no "window modes: no readings ($(tail -2 "$run/modes.err" 2>/dev/null | head -1))"
    return
  fi
  local result status
  result=$(python3 - "$json" <<'PY'
import json, sys

readings = json.load(open(sys.argv[1]))
def key(entry):
    target = entry.get("target") or {}
    layer = entry.get("layer") or {}
    return (target.get("primaries"), target.get("gamma"), layer.get("colorspace"), layer.get("edr"))

base = key(readings["windowed"])
for name, entry in readings.items():
    if key(entry) != base:
        sys.exit("%s reads %s, windowed reads %s" % (name, key(entry), base))
print("windowed, full screen and back: %s" % (base,))
PY
)
  status=$?
  if [[ $status -eq 0 ]]; then ok "window modes: $result"; else no "window modes: $result"; fi

  if [[ $ui -eq 1 ]]; then
    for leg in pip mini; do
      case "$leg" in
        pip) script='tell application "System Events" to tell process "IINA Metal" to click menu item "Picture in Picture" of menu "Video" of menu bar 1' ;;
        mini) script='tell application "System Events" to tell process "IINA Metal" to click menu item "Mini Player" of menu "Video" of menu bar 1' ;;
      esac
      if osascript -e "$script" >/dev/null 2>&1; then
        ok "window modes: $leg entered"
      else
        no "window modes: could not enter $leg through the menu (Accessibility permission?)"
      fi
    done
  else
    skipping "window modes: Picture in Picture and the mini player need --ui and the app's menus"
  fi
}

display_helper() {  # the display brightness helper both brightness legs use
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
  case "save":
    guard let (get, _) = services() else { print("DisplayServices unavailable"); exit(3) }
    var level: Float = 0
    _ = get(id, &level)
    let path = args.count > 2 ? args[2] : "brightness.saved"
    try? String(format: "%.6f", level).write(toFile: path, atomically: true, encoding: .utf8)
    print(String(format: "%.6f", level))
  case "restore":
    guard let (_, set) = services() else { print("DisplayServices unavailable"); exit(3) }
    let path = args.count > 2 ? args[2] : "brightness.saved"
    guard let text = try? String(contentsOfFile: path, encoding: .utf8),
          let level = Float(text.trimmingCharacters(in: .whitespacesAndNewlines)) else {
      print("no saved level in \(path)")
      exit(3)
    }
    _ = set(id, level)
    print(String(format: "%.6f", level))
  case "set":
    guard let (_, set) = services() else { print("DisplayServices unavailable"); exit(3) }
    if args.count > 2, let level = Float(args[2]) {
      _ = set(id, level)
      print(String(format: "brightness %.3f", level))
    }
  case "window":
    // The app's own window, so a capture measures the video and not the desktop around it.
    let bundle = args.count > 2 ? args[2] : "io.github.marspater.iina-metal"
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
    guard let app = apps.first else { print("no running app for \(bundle)"); exit(3) }
    let pid = app.processIdentifier
    // A window can be missing from the on-screen list for the first seconds after launch, or while it
    // sits on another Space, so look at every window of that process and give it a moment to appear.
    var best: (area: Double, number: Int, width: Int, height: Int)?
    for attempt in 0..<20 {
        let optionSets: [CGWindowListOption] = [[.optionOnScreenOnly, .excludeDesktopElements],
                                                [.optionAll, .excludeDesktopElements]]
        for options in optionSets {
            let windows = (CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]) ?? []
            for entry in windows {
                guard (entry[kCGWindowOwnerPID as String] as? Int32) == pid,
                      let number = entry[kCGWindowNumber as String] as? Int,
                      let bounds = entry[kCGWindowBounds as String] as? [String: Any],
                      let width = bounds["Width"] as? Double,
                      let height = bounds["Height"] as? Double,
                      width >= 200, height >= 120 else { continue }
                let area = width * height
                if best == nil || area > best!.area {
                    best = (area, number, Int(width), Int(height))
                }
            }
        }
        if best != nil { break }
        Thread.sleep(forTimeInterval: Double(1 + attempt / 5))
    }
    guard let window = best else { print("pid=\(pid) window=none"); exit(4) }
    print("pid=\(pid) window=\(window.number) size=\(window.width)x\(window.height)")
  default:
    print("usage: edr [read|save <file>|restore <file>|set <level>|window <bundle>]")
    exit(64)
  }
}

MainActor.assumeIsolated { run() }
SWIFT
    xcrun swiftc -O -framework AppKit "$run/edr.swift" -o "$helper" >"$run/edr.build.log" 2>&1 ||
      echo "hdr-check: the display helper did not compile, see $run/edr.build.log" >&2
  fi
  printf '%s' "$helper"
}

check_brightness() {  # row 23
  require_app "brightness sweep" || return
  local helper
  helper=$(display_helper)
  if [[ ! -x "$helper" ]]; then
    skipping "brightness sweep: the display helper did not build"
    return
  fi
  if ! "$helper" read >/dev/null 2>&1; then
    skipping "brightness sweep: headroom values are unavailable on this machine"
    return
  fi
  local json="$run/brightness.json"
  # On error or kill the panel still goes back to the level saved before the run.
  trap '"$helper" restore "'"$run"'/brightness.saved" >/dev/null 2>&1' EXIT INT TERM
  player edrsweep "$binary" "$run/brightness.mpvlog" "$helper" \
    "$run/bright-100.png" "$run/bright-50.png" "$media/hdr10-4k.mp4" \
    >"$json" 2>"$run/brightness.err"
  if [[ ! -s "$json" ]]; then
    no "brightness sweep: no reading ($(tail -2 "$run/brightness.err" 2>/dev/null | head -1))"
    return
  fi
  local verdict
  verdict=$(python3 - "$json" "$run/bright-100.png" "$run/bright-50.png" 2>&1 <<'PY'
import json, subprocess, sys

d = json.load(open(sys.argv[1]))
if not d.get("restored"):
    sys.exit("the display brightness did not come back to %s (now %s); the panel was left changed"
             % (d.get("before"), d.get("after")))
frames = d.get("frames") or {}
if not all(frames.values()):
    sys.exit("the player was not rendering through every leg: %s" % (frames,))


def mean(png):
    raw = subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-i", png,
                          "-vf", "scale=1:1:flags=area,format=gray", "-f", "rawvideo", "-"],
                         capture_output=True).stdout
    return raw[0] if raw else 0


a, b = mean(sys.argv[2]), mean(sys.argv[3])
if not a or not b:
    sys.exit("no screen capture; Screen Recording permission is missing")
delta = abs(a - b) / max(a, b, 1) * 100.0
if delta > 10.0:
    sys.exit("picture changed by %.1f%% between 100%% and 50%% brightness" % delta)
layer = d.get("layer") or {}
headroom = d.get("headroom") or {}
print("100%% mean %d, 50%% mean %d, difference %.1f%%, layer %s edr=%s, headroom at 100%% %s, at 50%% %s, "
      "brightness restored to %s"
      % (a, b, delta, layer.get("colorspace"), layer.get("edr"),
         headroom.get("1.0", "?"), headroom.get("0.5", "?"), d.get("before")))
PY
)
  if [[ $? -eq 0 ]]; then ok "HDR at 100% and at 50% display brightness: $verdict"; else no "brightness sweep: $verdict"; fi
}

check_hlg() {  # row 24
  require_app "HLG passthrough" || return
  # The transfer claim is made on a plain HLG file: an HLG-base Dolby Vision file is read as PQ with
  # the DV record applied, so it never exercises the HLG target. The iPhone clips are used for the
  # brightness legs only.
  local clip="$media/hlg-1080p.mp4" name="hlg-1080p.mp4"
  local json="$run/hlg-transfer.json"
  player probe "$binary" "$run/hlg-transfer.mpvlog" "$clip" >"$json" 2>"$run/hlg-transfer.err"
  if [[ ! -s "$json" ]]; then
    no "HLG passthrough: no reading ($(tail -2 "$run/hlg-transfer.err" 2>/dev/null | head -1))"
    return
  fi
  local result status
  result=$(python3 - "$json" 2>&1 <<'PY3'
import json, sys

d = json.load(open(sys.argv[1]))
vp = d["props"].get("video-params") or {}
tp = d["props"].get("video-target-params") or {}
layer = d.get("layer") or {}
if vp.get("gamma") != "hlg":
    sys.exit("the clip read as %s, not HLG" % vp.get("gamma"))
if tp.get("gamma") != "hlg":
    sys.exit("the target transfer is %s, want hlg: HLG content was conformed to another curve"
             % tp.get("gamma"))
if tp.get("primaries") != "bt.2020":
    sys.exit("target primaries %s, want bt.2020" % tp.get("primaries"))
cs = layer.get("colorspace") or ""
if "HLG" not in cs.upper():
    sys.exit("layer colour space %r is not an HLG one" % cs)
edr = (layer.get("edr") or "").lower()
if edr in ("", "off", "no", "false", "disabled"):
    sys.exit("the EDR flag reads %r on an HLG layer" % (layer.get("edr"),))
print("HLG stays HLG: source hlg, target bt.2020/hlg, layer %s, EDR %s" % (cs, layer.get("edr")))
PY3
)
  status=$?
  if [[ $status -eq 0 ]]; then ok "$name: $result"; else no "HLG passthrough, $name: $result"; fi

  local iphone="$media/user/IMG_8960.MOV"
  if [[ ! -f "$iphone" ]]; then
    skipping "HLG at 100% and 50% brightness: no iPhone clip in $media/user"
    return
  fi
  local helper
  helper=$(display_helper)
  if [[ ! -x "$helper" ]] || ! "$helper" read >/dev/null 2>&1; then
    skipping "HLG at 100% and 50% brightness: the display brightness helper is unavailable"
    return
  fi
  local sweep="$run/hlg-brightness.json"
  trap '"$helper" restore "'"$run"'/brightness.saved" >/dev/null 2>&1' EXIT INT TERM
  player edrsweep "$binary" "$run/hlg-brightness.mpvlog" "$helper" \
    "$run/hlg-bright-100.png" "$run/hlg-bright-50.png" "$iphone" >"$sweep" 2>"$run/hlg-brightness.err"
  if [[ ! -s "$sweep" ]]; then
    no "HLG at 100% and 50% brightness: no reading ($(tail -2 "$run/hlg-brightness.err" 2>/dev/null | head -1))"
    return
  fi
  local measured
  measured=$(python3 - "$sweep" "$run/hlg-bright-100.png" "$run/hlg-bright-50.png" 2>&1 <<'PY3'
import json, subprocess, sys

d = json.load(open(sys.argv[1]))
if not d.get("restored"):
    sys.exit("the display brightness did not come back to %s (now %s); the panel was left changed"
             % (d.get("before"), d.get("after")))
frames = d.get("frames") or {}
if not all(frames.values()):
    sys.exit("the player was not rendering through every leg: %s" % (frames,))


def mean(png):
    raw = subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-i", png,
                          "-vf", "scale=1:1:flags=area,format=gray", "-f", "rawvideo", "-"],
                         capture_output=True).stdout
    return raw[0] if raw else 0


a, b = mean(sys.argv[2]), mean(sys.argv[3])
if not a or not b:
    sys.exit("no screen capture; Screen Recording permission is missing")
delta = abs(a - b) / max(a, b, 1) * 100.0
if delta > 10.0:
    sys.exit("picture changed by %.1f%% between 100%% and 50%% brightness" % delta)
layer = d.get("layer") or {}
print("100%% mean %d, 50%% mean %d, difference %.1f%%, layer %s edr=%s, brightness restored to %s"
      % (a, b, delta, layer.get("colorspace"), layer.get("edr"), d.get("before")))
PY3
)
  if [[ $? -eq 0 ]]; then ok "IMG_8960.MOV at 100% and at 50% display brightness: $measured"; else no "HLG brightness: $measured"; fi
}

check_endurance() {  # row 17
  if [[ $endurance -ne 1 ]]; then
    skipping "hdr10-4k endurance run (pass --endurance; needs the bench lock and battery power)"
    return
  fi
  local json="$run/endurance.json" seconds="${HDR_CHECK_ENDURANCE_SECONDS:-1200}"
  local label="hdr10-4k for $seconds seconds"
  # lock.sh refuses to nest, so the bench lock has to be the one this script was started under.
  if ! grep -qs "^${IINA_LOCK_HELD:-none} " "$root/scratch/locks/bench.lock"; then
    no "$label: needs the bench lock (scripts/lock.sh bench scripts/hdr-check.sh --only endurance --endurance)"
    return
  fi
  if ! player hold "$binary" "$run/endurance.mpvlog" "$seconds" "$media/hdr10-4k.mp4" \
    >"$json" 2>"$run/endurance.err"; then
    no "$label: the player failed ($(grep -m1 'player error' "$run/endurance.err" || tail -n 1 "$run/endurance.err"))"
    return
  fi
  local drops delayed played gamma
  read -r drops delayed played gamma <<<"$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
p = d["props"]
print(p["frame-drop-count"], p["vo-delayed-frame-count"], d["played"],
      (p.get("video-target-params") or {}).get("gamma", "?"))
' "$json")"
  note "      a cold shader cache drops frames while pipelines compile; say whether this run was cold or warm"
  local result="$label: ${played:-0} s played, target ${gamma:-?}, ${drops:--} dropped, ${delayed:--} delayed"
  if [[ -z "$(passes_of "$json")" ]]; then
    no "$result, and no vo-passes to prove what was measured"
  elif [[ "$drops" == "0" && "$delayed" == "0" && "$gamma" == "pq" && "$played" -ge $(((seconds * 95 + 99) / 100)) ]]; then
    ok "$result"
  else
    no "$result"
  fi
}

note "hdr-check: $(basename "$binary")"
note "clips: $media"
note "session: $run"
note

want hdr10-patches && check_hdr hdr10-patches.mp4 pq hdr10-patches
want hdr10-4k && check_hdr hdr10-4k.mp4 pq hdr10-4k
want hlg && check_hdr hlg-1080p.mp4 hlg hlg-1080p no
want sdr && check_hdr sdr-1080p.mp4 sdr sdr-1080p
want patches && check_patches
want transitions && check_transitions
want upscaler && check_upscaler
want windowmodes && check_window_modes
want brightness && check_brightness
want hlg-iphone && check_hlg
want psnr && check_psnr
want endurance && check_endurance

[[ -z "$stray" ]] || no "an IINA Metal instance outlived its row: $stray"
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
