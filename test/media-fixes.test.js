"use strict";

// Thumbnails (B13), subtitles (B23, N5) and VR360 file names (B16). The source files, or single functions
// of them, are compiled next to stand-ins for what they call, so these checks run the code. The thumbnail check also
// needs ffmpeg, to make its videos, and the dependency drop in deps/, to link against.
//
//   node test/media-fixes.test.js

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ok, check, skip, finish } = require("./harness");
const sources = require("./sources");

const src = sources.at(process.env.IINA_SOURCE_REF);
const read = (file) => {
  const text = src.read(file);
  if (!text) ok("the sources still have " + file, false);
  return text || "";
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), "media-fixes-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const at = (name, text) => {
  const file = path.join(work, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (text !== undefined) fs.writeFileSync(file, text);
  return file;
};

/** One declaration of a source file, from its signature to its closing brace. */
function declaration(file, signature) {
  const text = read(file);
  const start = text.indexOf(signature);
  let depth = 0;
  for (let i = text.indexOf("{", start); start >= 0 && i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  ok(file + " still has " + signature, false);
  return "";
}

/** Builds with `compiler` and returns what the program prints, or null with a failed check. */
function run(name, compiler, args, programArgs) {
  if (spawnSync("/usr/bin/xcrun", ["-f", compiler]).status !== 0) {
    skip(name, "no " + compiler);
    return null;
  }
  const program = at(name.replace(/\W+/g, "-") + ".run");
  const built = spawnSync("/usr/bin/xcrun", [compiler, ...args, "-o", program], { encoding: "utf8" });
  ok(name + ": compiles", built.status === 0, (built.stderr || "").slice(0, 900));
  if (built.status !== 0) return null;
  const said = spawnSync(program, programArgs || [], { encoding: "utf8", timeout: 30000 });
  ok(name + ": runs to its end", said.status === 0, (said.stderr || String(said.signal)).slice(0, 600));
  return said.status === 0 ? said.stdout.trim() : null;
}

const swift = (name, code, programArgs) =>
  run(name, "swiftc", ["-suppress-warnings", at(name.replace(/\W+/g, "-") + "/main.swift", code)], programArgs);

const PROMISE = `
import Foundation
struct Resolver<T> {
  func fulfill(_ value: T) { print(value) }
  func reject(_ error: Swift.Error) { print("rejected") }
}
struct Promise<T> {
  init(_ body: (Resolver<T>) -> Void) { body(Resolver<T>()) }
}
`;

// ---------------------------------------------------------------------------
// B13: thumbnail times, and files without a frame
// ---------------------------------------------------------------------------

{
  const deps = path.resolve(__dirname, "../deps");
  const ffmpeg = (args) => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]).status === 0;
  if (spawnSync("ffmpeg", ["-version"]).status !== 0 || !fs.existsSync(path.join(deps, "lib"))) {
    skip("thumbnails", "no ffmpeg or no deps/");
  } else {
    // A broadcast-like stream: it starts at 100 s, and its picture one second after its sound.
    const late = at("late.ts");
    ok("the late video is made", ffmpeg(["-itsoffset", "1", "-f", "lavfi", "-i", "testsrc=duration=4:size=160x90:rate=10",
      "-f", "lavfi", "-i", "sine=duration=5", "-c:v", "mpeg2video", "-g", "1", "-c:a", "mp2", "-output_ts_offset", "100", late]));
    // Its index is whole and its frames are cut off.
    const whole = at("whole.mov");
    ok("the empty video is made", ffmpeg(["-f", "lavfi", "-i", "testsrc=duration=2:size=160x90:rate=10", "-c:v", "huffyuv",
      "-pix_fmt", "rgb24", "-movflags", "+faststart", whole]));
    const empty = at("empty.mov", fs.existsSync(whole) ? fs.readFileSync(whole).subarray(0, fs.readFileSync(whole).indexOf("mdat") + 8) : "");

    at("objc/FFmpegController.h", read("iina/FFmpegController.h"));
    at("objc/IINA-Swift.h", `#import <Foundation/Foundation.h>
@interface FFmpegLogger: NSObject
+ (void)debug:(NSString *)message;
+ (void)error:(NSString *)message;
+ (void)warn:(NSString *)message;
@end
`);
    const main = at("objc/main.m", `#import <Cocoa/Cocoa.h>
#import "FFmpegController.h"
#import "IINA-Swift.h"
#import <libavformat/avformat.h>
// Stands in for FFmpeg's probe, to hand the thumbnail code a stream without a start time on demand.
static BOOL forgetStreamStart;
int probe_stream_info(AVFormatContext *context, AVDictionary **options) {
  int result = avformat_find_stream_info(context, options);
  if (forgetStreamStart)
    for (unsigned i = 0; i < context->nb_streams; i++) context->streams[i]->start_time = AV_NOPTS_VALUE;
  return result;
}
@implementation FFmpegLogger
+ (void)debug:(NSString *)message {}
+ (void)error:(NSString *)message {}
+ (void)warn:(NSString *)message {}
@end
@interface Delegate: NSObject <FFmpegControllerDelegate>
@property dispatch_semaphore_t done;
@end
@implementation Delegate
- (void)didUpdateThumbnails:(NSArray<FFThumbnail *> *)thumbnails forFile:(NSString *)file withProgress:(NSInteger)progress {}
- (void)didGenerateThumbnails:(NSArray<FFThumbnail *> *)thumbnails forFile:(NSString *)file succeeded:(BOOL)succeeded {
  printf("%d %lu %.1f %.1f\\n", succeeded, thumbnails.count, thumbnails.count ? thumbnails.firstObject.realTime : -1,
    thumbnails.count ? thumbnails.lastObject.realTime : -1);
  dispatch_semaphore_signal(self.done);
}
@end
int main(int argc, char **argv) {
  @autoreleasepool {
    Delegate *delegate = [Delegate new];
    delegate.done = dispatch_semaphore_create(0);
    FFmpegController *controller = [FFmpegController new];
    controller.delegate = delegate;
    for (int i = 1; i < argc; i++) {
      if (!strcmp(argv[i], "--no-stream-start")) { forgetStreamStart = YES; continue; }
      [controller generateThumbnailForFile:@(argv[i]) thumbWidth:80];
      if (dispatch_semaphore_wait(delegate.done, dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC))) return 1;
    }
  }
  return 0;
}
`);
    const libraries = fs.readdirSync(path.join(deps, "lib")).filter((f) => /^lib(avcodec|avformat|avutil|swscale)\.\d+\.dylib$/.test(f));
    const said = run("thumbnails", "clang", ["-fobjc-arc", "-w", "-I", at("objc"), "-I", path.join(deps, "include"), main,
      at("objc/FFmpegController.m",
        "#define avformat_find_stream_info probe_stream_info\n" + read("iina/FFmpegController.m")), ...libraries.map((f) => path.join(deps, "lib", f)),
      "-Wl,-rpath," + path.join(deps, "lib"), "-framework", "Cocoa", "-framework", "Accelerate", "-framework", "QuartzCore"],
      [late, empty, "--no-stream-start", late]);
    if (said !== null) {
      const [first, second, unknown] = said.split("\n").map((line) => line.split(" "));
      check("a video that starts late has thumbnails", [first[0], Number(first[1]) > 0], ["1", true]);
      check("their times are on the player's timeline", Math.abs(Number(first[2]) - 1) < 0.5 || first[2], true);
      check("a video without a decodable frame is a failure", second.slice(0, 2), ["0", "0"]);
      // Without the fallback every seek lands before the file, on one and the same frame.
      const [, count, from, to] = unknown.map(Number);
      check("a stream without a start time still has thumbnails across the video",
        (count > 1 && Math.abs(from - 1) < 0.5 && to > 3.5 && to < 5.5) || unknown, true);
    }
  }
  const version = read("iina/ThumbnailCache.swift").match(/version: CacheVersion = (\d+)/);
  ok("caches with the old times are not read", version && Number(version[1]) > 3, version && version[0]);
}

// ---------------------------------------------------------------------------
// B23: subtitle names and hashes
// ---------------------------------------------------------------------------

{
  const folder = at("subtitles/keep", "");
  const said = swift("subtitle name", `
import Foundation
enum Utility { static func showAlert(_ key: String, arguments: [String]) {} }
extension Data {
  ${declaration("iina/Extensions.swift", "func saveToFolder")}
}
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
let saved = ["en/sub.srt", "en_sub.srt", "en∕sub.srt", "en⧸∕sub.srt"].map { Data($0.utf8).saveToFolder(folder, filename: "[1]" + $0) }
print(saved.map { $0.flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? "nothing" }.joined(separator: " "))
`, [path.dirname(folder)]);
  if (said !== null) check("subtitle names that look alike are saved apart", said, "en/sub.srt en_sub.srt en∕sub.srt en⧸∕sub.srt");
}

{
  // The words at both ends add up to almost 2^64, so adding the file size goes past it.
  const data = Buffer.alloc(200000);
  data.fill(0xff, 0, 8);
  const movie = at("movie.bin", data);
  const said = swift("subtitle hash", `${PROMISE}
extension Data {
  ${declaration("iina/Extensions.swift", "var chksum64")}
}
enum OpenSub {
  enum Error: Swift.Error { case cannotReadFile(Swift.Error), fileTooSmall(Int) }
  class Fetcher {
    static let minimumFileSize = 131072
    let chunkSize = 65536
    ${declaration("iina/OpenSubSubtitle.swift", "func hash(_ url: URL)")}
  }
}
_ = OpenSub.Fetcher().hash(URL(fileURLWithPath: CommandLine.arguments[1]))
`, [movie]);
  if (said !== null) check("a hash past 64 bits wraps around", said, 'Optional("0000000000030d3f")');
}

// ---------------------------------------------------------------------------
// N5: what the subtitle services are sent
// ---------------------------------------------------------------------------

{
  const movie = at("private folder/movie.mkv", Buffer.alloc(20000));
  const said = swift("shooter request", `${PROMISE}
import CryptoKit
extension Data { var md5: String { Insecure.MD5.hash(data: self).map { String(format: "%02x", $0) }.joined() } }
enum Shooter {
  enum Error: Swift.Error { case cannotReadFile(Swift.Error), fileTooSmall(Int) }
  class Fetcher {
    ${declaration("iina/ShooterSubtitle.swift", "struct FileInfo")}
    static let minimumFileSize = 12288
    let chunkSize = 4096
    ${declaration("iina/ShooterSubtitle.swift", "private func hash(_ url: URL)")}
    func send(_ url: URL) { _ = hash(url) }
  }
}
struct Resolved {}
extension Shooter.Fetcher.FileInfo: CustomStringConvertible { var description: String { dictionary["pathinfo"] as! String } }
Shooter.Fetcher().send(URL(fileURLWithPath: CommandLine.arguments[1]))
`, [movie]);
  if (said !== null) check("Shooter gets the file name and not the path", said, "movie.mkv");
}

{
  const said = swift("download headers", `
import Foundation
struct Resolver<T> {
  func fulfill(_ value: T) {}
  func reject(_ error: Swift.Error) {}
}
struct Promise<T> {
  init(_ body: (Resolver<T>) -> Void) { body(Resolver<T>()) }
}
struct Delay { func then<T>(_ body: () -> Promise<T>) -> Promise<T> { body() } }
func after(seconds: TimeInterval) -> Delay { Delay() }
struct HTTPResult {
  var error: Swift.Error?
  var ok = true
  var text: String?
  var content: Data?
  var statusCode: Int?
}
func onMain(_ handler: @escaping (HTTPResult) -> Void) -> (HTTPResult) -> Void { handler }
enum Just {
  static func get(_ url: URL, headers: [String: String], asyncCompletionHandler: (HTTPResult) -> Void) {
    print(headers.keys.sorted().joined(separator: " "))
  }
}
class Client {
  enum Error: Swift.Error { case callFailed(statusCode: Int?, message: String? = nil), contentMissing(statusCode: Int?) }
  struct Limiter { func delayBeforeCall() -> TimeInterval { 0 } }
  let rateLimiter = Limiter()
  let apiKey = "yek"
  let userAgent = "IINA"
  var token: String? = "secret"
  func logHTTPResult(_ result: HTTPResult) {}
  func formErrorIfHtmlResponse(_ result: HTTPResult) -> Error? { nil }
  ${declaration("iina/OpenSubClient.swift", "private func formHeaders")}
  ${declaration("iina/OpenSubClient.swift", "func downloadFileContents")}
}
_ = Client().downloadFileContents(URL(string: "https://example.com/subtitle")!)
`);
  if (said !== null) check("the download link gets no token and no key", said, "Accept User-Agent");
}

// ---------------------------------------------------------------------------
// B16: VR360 file names
// ---------------------------------------------------------------------------

{
  const detect = require(at("vr360/detect.js", read("bundled-plugins/vr360/src/detect.js")));
  check("a file name keeps what follows # and ?", ["#", "?"].map((mark) => detect.basename("/v/Part " + mark + "2_180x180_3dh_LR.mp4")),
    ["Part #2_180x180_3dh_LR", "Part ?2_180x180_3dh_LR"]);
  check("such a file is still detected", detect.detect({ url: "/v/Part #2_180x180_3dh_LR.mp4", width: 3840, height: 1920 }).auto, true);
  check("a web address loses its query and fragment", detect.basename("HTTPS://host/v/Clip_180x180.mp4?t=a/b#top"), "Clip_180x180");
}

// Force matching leaves no cycle between videos and subtitles, and the preferred subtitles come first
{
  const matcher = "iina/AutoFileMatcher.swift";
  const said = swift("subtitle matching", `import Foundation
struct Preference {
  enum Key { case subAutoLoadIINA, subAutoLoadPriorityString }
  enum IINAAutoLoadAction {
    case disabled, containingName
    func shouldLoadSubsMatchedByIINA() -> Bool { false }
    func shouldLoadSubsContainingVideoName() -> Bool { true }
  }
  static func \`enum\`<T>(for key: Key) -> T { IINAAutoLoadAction.containingName as! T }
  static func string(for key: Key) -> String? { "b, c" }
}
enum ObjcUtils { static func levDistance(_ a: String, and b: String) -> UInt { 0 } }
extension String {
  func countOccurrences(of part: String, in range: Range<Index>?) -> Int { components(separatedBy: part).count - 1 }
}
@propertyWrapper final class Atomic<T> {
  var wrappedValue: T
  init(wrappedValue: T) { self.wrappedValue = wrappedValue }
  var projectedValue: Atomic<T> { self }
  func withLock<R>(_ body: (inout T) throws -> R) rethrows -> R { try body(&wrappedValue) }
}
${declaration("iina/FileGroup.swift", "class FileInfo: Hashable")}
struct Expired: Error {}
final class Info {
  @Atomic var matchedSubs: [String: [URL]] = [:]
  var currentVideosInfo: [FileInfo] = []
}
struct Player { let info = Info() }
final class Matcher {
  let player = Player()
  var mediaFiles: [FileInfo] = [], subtitles: [FileInfo] = [], unmatchedVideos: [FileInfo] = []
  var ticketsLeft = Int.max
  func checkTicket() throws {
    ticketsLeft -= 1
    if ticketsLeft < 0 { throw Expired() }
  }
  func log(_ message: String, level: Level = .debug) {}
  enum Level { case verbose, debug, warning }
${declaration(matcher, "private func forceMatchUnmatchedVideos()")}
${declaration(matcher, "private func matchSubs(withMatchedSeries")}
  func force() throws { try forceMatchUnmatchedVideos() }
  func match() throws { try matchSubs(withMatchedSeries: [:]) }
}
func file(_ name: String) -> FileInfo { FileInfo(URL(fileURLWithPath: "/m/" + name)) }
struct Weak { weak var file: FileInfo? }

// left after force matching: in full, and when the ticket expires halfway
for tickets in [Int.max, 3] {
  var kept: [Weak] = []
  do {
    let matcher = Matcher()
    matcher.ticketsLeft = tickets
    let videos = [file("one.mkv"), file("two.mkv")], subs = [file("x.srt"), file("y.srt")]
    matcher.mediaFiles = videos
    matcher.unmatchedVideos = videos
    matcher.subtitles = subs
    try? matcher.force()
    kept = (videos + subs).map { Weak(file: $0) }
  }
  print(kept.filter { $0.file != nil }.count)
}

let matcher = Matcher()
matcher.mediaFiles = [file("movie.mkv")]
matcher.subtitles = ["movie.a.srt", "movie.b.srt", "movie.c.srt"].map(file)
try! matcher.match()
print(matcher.player.info.matchedSubs["/m/movie.mkv"]!.map(\\.lastPathComponent).joined(separator: " "))
`);
  if (said !== null) check("no file of a force match stays, and subtitles with priority strings come first",
    said.split("\n"), ["0", "0", "movie.b.srt movie.c.srt movie.a.srt"]);
}

finish("MEDIA CHECKS");
