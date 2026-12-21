// ioscap: captures one USB-attached iPhone's screen and writes H.264 to stdout. Owned by ios-stream; see ios/PROTOCOL.md.
//
// Route: CoreMediaIO "screen capture devices" opt-in (the QuickTime route) -> AVFoundation muxed device -> optional
// downscale (VTPixelTransferSession) -> VideoToolbox H.264 (real time, no B-frames).
//
// stdout: records, nothing else. Each record = [u8 kind][u64 BE pts µs][u32 BE length][payload]
//   kind 0 = delta frame, 1 = keyframe (Annex-B, SPS/PPS in front), 2 = config JSON {"codec","width","height"}
//   (always sent before the first keyframe of a new size/codec), 3 = status JSON {"state","message"} (Norwegian message).
//   Kinds 0/1 equal the WebSocket flag byte in PROTOCOL.md, so video.py forwards frames unchanged.
// stdin: 'k' = send a keyframe as soon as possible. EOF or 'q' = exit cleanly. SIGTERM/SIGINT = exit cleanly.
// stderr: logs only.
// Exit codes: 0 clean, 2 iPhone not found, 3 no camera permission, 4 capture setup failed, 5 encoder failed.
//
// Build: swiftc -O ios/capture/*.swift -o ios/bin/ioscap   (CLT only, no Xcode)
import AVFoundation
import CoreMedia
import CoreMediaIO
import Foundation
import VideoToolbox

setvbuf(stderr, nil, _IONBF, 0)
signal(SIGPIPE, SIG_IGN)

func log(_ s: String) { FileHandle.standardError.write(("ioscap: " + s + "\n").data(using: .utf8)!) }

// MARK: - Options

struct Options {
    var udid: String? = nil     // for logs; also tried as a CMIO uniqueID (on macOS 27 it is not equal to it)
    var name: String? = nil     // the iPhone's DeviceName: picks among several iPhones
    var deviceID: String? = nil // a CMIO uniqueID from --list
    var maxSize = 0            // long side in pixels, 0 = native
    var fps = 60               // encode at most this many frames per second
    var bitrate = 6_000_000    // bits per second (average)
    var keyint = 2.0           // seconds between periodic keyframes
    var wait = 15.0            // seconds to wait for the iPhone to show up
    var stats = 0.0            // seconds between stats lines on stderr (0 = off)
    var list = false           // just list capture devices and exit
}

func parseOptions() -> Options {
    var o = Options()
    var it = CommandLine.arguments.dropFirst().makeIterator()
    var inline: String? = nil   // the value of "--opt=value"
    func val(_ name: String) -> String {
        if let v = inline { inline = nil; return v }
        guard let v = it.next() else { log("mangler verdi for \(name)"); exit(64) }
        return v
    }
    while var a = it.next() {
        // "--opt=value" as well as "--opt value" (video.py passes user-controlled values like the name with "=",
        // so a value starting with "-" can never be read as an option)
        inline = nil
        if a.hasPrefix("--"), let eq = a.firstIndex(of: "=") {
            inline = String(a[a.index(after: eq)...])
            a = String(a[..<eq])
        }
        switch a {
        case "--udid": o.udid = val(a)
        case "--name": o.name = val(a)
        case "--device-id": o.deviceID = val(a)
        case "--max-size": o.maxSize = Int(val(a)) ?? 0
        case "--fps": o.fps = max(1, min(120, Int(val(a)) ?? 60))
        case "--bitrate": o.bitrate = max(100_000, Int(val(a)) ?? 6_000_000)
        case "--keyint": o.keyint = max(0.5, Double(val(a)) ?? 2)
        case "--wait": o.wait = max(1, Double(val(a)) ?? 15)
        case "--stats": o.stats = Double(val(a)) ?? 0
        case "--list":
            if inline != nil { log("--list tar ingen verdi"); exit(64) }
            o.list = true
        case "-h", "--help":
            log("usage: ioscap [--udid UDID] [--name DEVICENAME] [--device-id CMIO-UID] [--max-size PX] [--fps N] [--bitrate BPS] [--keyint S] [--wait S] [--stats S] [--list]")
            exit(0)
        default: log("ukjent argument \(a)"); exit(64)
        }
    }
    return o
}

let opts = parseOptions()

// MARK: - Output (stdout records)

let outQueue = DispatchQueue(label: "ioscap.out")

func writeAll(_ d: Data) {
    d.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        var p = raw.baseAddress!
        var left = raw.count
        while left > 0 {
            let n = write(1, p, left)
            if n < 0 {
                if errno == EINTR || errno == EAGAIN { continue }
                exit(0)  // reader is gone (EPIPE): nothing more to do
            }
            p += n
            left -= n
        }
    }
}

func emit(_ kind: UInt8, _ ptsUs: UInt64, _ payload: Data) {
    var hdr = Data(count: 13)
    hdr[0] = kind
    var pts = ptsUs.bigEndian, len = UInt32(payload.count).bigEndian
    hdr.replaceSubrange(1..<9, with: Data(bytes: &pts, count: 8))
    hdr.replaceSubrange(9..<13, with: Data(bytes: &len, count: 4))
    outQueue.async { writeAll(hdr + payload) }
}

func emitJSON(_ kind: UInt8, _ obj: [String: Any?]) {
    let clean = obj.mapValues { $0 ?? NSNull() }
    if let d = try? JSONSerialization.data(withJSONObject: clean, options: [.sortedKeys]) { emit(kind, 0, d) }
}

var lastStatus = ""
/// User-facing problems go to video.py as status records (it forwards them to the browser), and to stderr.
func status(_ state: String, _ message: String?) {
    if state == lastStatus { return }
    lastStatus = state
    log("status \(state)\(message.map { ": " + $0 } ?? "")")
    emitJSON(3, ["state": state, "message": message])
}

func fail(_ code: Int32, _ state: String, _ message: String) -> Never {
    status(state, message)
    outQueue.sync {}
    exit(code)
}

func hostMicros() -> UInt64 { UInt64(max(0, CMClockGetTime(CMClockGetHostTimeClock()).seconds * 1_000_000)) }

// MARK: - Device discovery

func allowScreenCaptureDevices() {
    var prop = CMIOObjectPropertyAddress(
        mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
        mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
        mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
    var allow: UInt32 = 1
    let st = CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &prop, 0, nil,
                                       UInt32(MemoryLayout<UInt32>.size), &allow)
    if st != 0 { log("CMIO screen-capture opt-in failed, status \(st)") }
}

func iosDevices() -> [AVCaptureDevice] {
    AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed, position: .unspecified).devices
        // Only the muxed screen-capture device (modelID "iOS Device", VERIFIED on iPhone 14 / iOS 26.3.1).
        // Never match by name: a camera (e.g. Continuity Camera "Someone's iPhone") must not be picked.
        .filter { $0.modelID == "iOS Device" }
}

func norm(_ s: String) -> String { s.lowercased().filter { $0.isLetter || $0.isNumber } }

func describe(_ ds: [AVCaptureDevice]) -> String {
    ds.isEmpty ? "(ingen)" : ds.map { "\($0.localizedName) uid=\($0.uniqueID) model=\($0.modelID)" }.joined(separator: "; ")
}

/// Picks the capture device for an iPhone. The CMIO uniqueID is NOT the UDID (VERIFIED: it is an unrelated UUID such as
/// EEEBD105-…, not a hash of the UDID or ECID), so: 1) uniqueID equal to `id` (used on re-attach), 2) exactly one device
/// whose name equals `name` (the iPhone's DeviceName, passed by video.py), 3) the only iOS capture device there is.
/// With several iPhones and no unique name, it refuses rather than show the wrong phone.
func pick(_ ds: [AVCaptureDevice], id: String?, name: String?) -> (AVCaptureDevice?, ambiguous: Bool) {
    if let id = id, let m = ds.first(where: { norm($0.uniqueID) == norm(id) }) { return (m, false) }
    if let n = name, !n.isEmpty {
        let byName = ds.filter { $0.localizedName == n }
        if byName.count == 1 { return (byName[0], false) }
    }
    if ds.count == 1 { return (ds[0], false) }
    return (nil, ds.count > 1)
}

/// Pumps the run loop (screen-capture devices appear asynchronously after the opt-in) until a match or timeout.
func findDevice(id: String?, name: String?, timeout: Double) -> AVCaptureDevice? {
    let t0 = Date()
    var lastLogged = ""
    var firstSeen: Date?
    while true {
        let ds = iosDevices()
        let d = describe(ds)
        if d != lastLogged { log("capture devices: \(d)"); lastLogged = d }
        if !ds.isEmpty && firstSeen == nil { firstSeen = Date() }
        let (m, ambiguous) = pick(ds, id: id, name: name)
        // A lone device could be the first of several still appearing: give the others a moment.
        let settled = firstSeen.map { Date().timeIntervalSince($0) > 1.0 } ?? false
        if let m = m, settled || norm(m.uniqueID) == norm(id ?? "") { return m }
        if Date().timeIntervalSince(t0) > timeout {
            if ambiguous { log("several iPhones and no unique name match (--name \(name ?? "-")); refusing to guess") }
            return nil
        }
        RunLoop.current.run(until: Date().addingTimeInterval(0.25))
    }
}

// MARK: - Encoder

/// Converts VideoToolbox's AVCC sample buffers into Annex-B access units. All calls on `capQueue`.
final class Encoder {
    let fps: Int, bitrate: Int, keyint: Double, maxSize: Int
    private var session: VTCompressionSession?
    private var transfer: VTPixelTransferSession?
    private(set) var width = 0, height = 0
    private var srcW = 0, srcH = 0
    private var forceKey = true
    private var lastConfig = ""
    private let lock = NSLock()
    private var pending = 0
    var lowLatency = false
    // stats
    var framesIn = 0, framesOut = 0, bytesOut = 0, dropped = 0, keyframes = 0
    var encodeMicros = 0.0
    var ageIn = 0.0, ageOut = 0.0   // sum of (host clock - pts) µs when a frame reaches encode() / leaves the encoder

    init(fps: Int, bitrate: Int, keyint: Double, maxSize: Int) {
        self.fps = fps; self.bitrate = bitrate; self.keyint = keyint; self.maxSize = maxSize
    }

    func requestKeyframe() { forceKey = true }

    static func target(_ w: Int, _ h: Int, _ maxSize: Int) -> (Int, Int) {
        let long = max(w, h)
        guard maxSize > 0, long > maxSize else { return (w & ~1, h & ~1) }
        let s = Double(maxSize) / Double(long)
        return (max(2, Int((Double(w) * s).rounded()) & ~1), max(2, Int((Double(h) * s).rounded()) & ~1))
    }

    private func set(_ key: CFString, _ value: CFTypeRef) {
        guard let s = session else { return }
        let st = VTSessionSetProperty(s, key: key, value: value)
        if st != noErr { log("VTSessionSetProperty \(key) -> \(st)") }
    }

    private func makeSession(_ w: Int, _ h: Int) -> Bool {
        teardown()
        // Try the low-latency rate controller first (macOS 11.3+, constrained profiles), then the normal real-time one.
        for ll in [true, false] {
            var spec: [CFString: Any] = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true]
            if ll { spec[kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = true }
            var s: VTCompressionSession?
            let st = VTCompressionSessionCreate(allocator: nil, width: Int32(w), height: Int32(h),
                                                codecType: kCMVideoCodecType_H264, encoderSpecification: spec as CFDictionary,
                                                imageBufferAttributes: nil, compressedDataAllocator: nil,
                                                outputCallback: nil, refcon: nil, compressionSessionOut: &s)
            guard st == noErr, let sess = s else { log("VTCompressionSessionCreate(lowLatency=\(ll)) -> \(st)"); continue }
            session = sess
            lowLatency = ll
            set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue)
            set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse)
            let profile = ll ? kVTProfileLevel_H264_ConstrainedHigh_AutoLevel : kVTProfileLevel_H264_High_AutoLevel
            if VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: profile) != noErr {
                set(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel)
            }
            set(kVTCompressionPropertyKey_AverageBitRate, bitrate as CFNumber)
            set(kVTCompressionPropertyKey_ExpectedFrameRate, fps as CFNumber)
            set(kVTCompressionPropertyKey_MaxKeyFrameInterval, Int(Double(fps) * keyint) as CFNumber)
            set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, keyint as CFNumber)
            if !ll {
                // Cap bursts at 1.5x the average over one second (the low-latency controller does its own capping).
                set(kVTCompressionPropertyKey_DataRateLimits, [bitrate * 3 / 16, 1] as CFArray)
                // (not supported by the low-latency controller: -12900)
                if #available(macOS 12.0, *) { set(kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, kCFBooleanTrue) }
            }
            VTCompressionSessionPrepareToEncodeFrames(sess)
            width = w; height = h
            forceKey = true
            log("encoder \(w)x\(h) @\(fps) fps, \(bitrate / 1000) kb/s, keyframe every \(keyint) s, lowLatency=\(ll)")
            return true
        }
        return false
    }

    func teardown() {
        if let s = session { VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: .invalid); VTCompressionSessionInvalidate(s) }
        session = nil
    }

    /// Scale (if needed) and encode one captured frame.
    func encode(_ src: CVPixelBuffer, ptsUs: UInt64) {
        framesIn += 1
        ageIn += Double(hostMicros()) - Double(ptsUs)
        let w = CVPixelBufferGetWidth(src), h = CVPixelBufferGetHeight(src)
        if w != srcW || h != srcH || session == nil {
            srcW = w; srcH = h
            let (tw, th) = Encoder.target(w, h, maxSize)
            log("source \(w)x\(h) -> \(tw)x\(th)")
            if !makeSession(tw, th) { fail(5, "error", "Kunne ikke starte H.264-koderen på Mac-en") }
        }
        guard let sess = session else { return }
        lock.lock(); let p = pending; lock.unlock()
        if p > 2 && !forceKey { dropped += 1; return }  // encoder behind: drop rather than queue latency

        var input = src
        if w != width || h != height {
            if transfer == nil {
                var t: VTPixelTransferSession?
                VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &t)
                transfer = t
            }
            guard let t = transfer, let pool = VTCompressionSessionGetPixelBufferPool(sess) else { return }
            var dst: CVPixelBuffer?
            guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &dst) == kCVReturnSuccess, let d = dst else { dropped += 1; return }
            guard VTPixelTransferSessionTransferImage(t, from: src, to: d) == noErr else { dropped += 1; return }
            input = d
        }

        var props: CFDictionary? = nil
        if forceKey {
            props = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
            forceKey = false
        }
        lock.lock(); pending += 1; lock.unlock()
        let t0 = DispatchTime.now().uptimeNanoseconds
        let pts = CMTime(value: CMTimeValue(ptsUs), timescale: 1_000_000)
        let (cw, ch) = (width, height)
        let st = VTCompressionSessionEncodeFrame(sess, imageBuffer: input, presentationTimeStamp: pts, duration: .invalid,
                                                 frameProperties: props, infoFlagsOut: nil) { [weak self] st, _, sb in
            guard let self = self else { return }
            self.lock.lock(); self.pending -= 1; self.lock.unlock()
            let dt = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1000
            guard st == noErr, let sb = sb, CMSampleBufferDataIsReady(sb) else {
                if st != noErr { log("encode error \(st)") }
                return
            }
            self.output(sb, ptsUs: ptsUs, w: cw, h: ch, encodeUs: dt)
        }
        if st != noErr {
            lock.lock(); pending -= 1; lock.unlock()
            log("VTCompressionSessionEncodeFrame -> \(st)")
            if st == kVTInvalidSessionErr { session = nil }  // rebuilt on the next frame
        }
    }

    /// Runs on VideoToolbox's callback thread. Frames are emitted in order (no reordering).
    private func output(_ sb: CMSampleBuffer, ptsUs: UInt64, w: Int, h: Int, encodeUs: Double) {
        var key = true
        if let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]],
           let a = atts.first, let notSync = a[kCMSampleAttachmentKey_NotSync] as? Bool, notSync { key = false }
        guard let block = CMSampleBufferGetDataBuffer(sb) else { return }
        var au = Data()
        let startCode = Data([0, 0, 0, 1])
        var nalLen: Int32 = 4
        if key, let fmt = CMSampleBufferGetFormatDescription(sb) {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: nil,
                                                               parameterSetSizeOut: nil, parameterSetCountOut: &count,
                                                               nalUnitHeaderLengthOut: &nalLen)
            var codec = ""
            for i in 0..<count {
                var ptr: UnsafePointer<UInt8>?
                var size = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: i, parameterSetPointerOut: &ptr,
                                                                      parameterSetSizeOut: &size, parameterSetCountOut: nil,
                                                                      nalUnitHeaderLengthOut: nil) == noErr, let p = ptr {
                    au.append(startCode); au.append(p, count: size)
                    if i == 0 && size >= 4 { codec = String(format: "avc1.%02x%02x%02x", p[1], p[2], p[3]) }
                }
            }
            let cfg = "\(codec) \(w)x\(h)"
            if cfg != lastConfig {
                lastConfig = cfg
                log("config \(cfg)")
                emitJSON(2, ["codec": codec, "width": w, "height": h])
            }
        }
        var total = 0
        var dataPtr: UnsafeMutablePointer<CChar>?
        guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &total,
                                          dataPointerOut: &dataPtr) == kCMBlockBufferNoErr, let base = dataPtr else { return }
        let hl = Int(nalLen)
        base.withMemoryRebound(to: UInt8.self, capacity: total) { b in
            var off = 0
            while off + hl <= total {
                var n = 0
                for i in 0..<hl { n = (n << 8) | Int(b[off + i]) }
                off += hl
                guard n > 0, off + n <= total else { break }
                au.append(startCode); au.append(b + off, count: n)
                off += n
            }
        }
        framesOut += 1; bytesOut += au.count; encodeMicros += encodeUs
        ageOut += Double(hostMicros()) - Double(ptsUs)
        if key { keyframes += 1 }
        emit(key ? 1 : 0, ptsUs, au)
    }
}

// MARK: - Capture

let capQueue = DispatchQueue(label: "ioscap.capture", qos: .userInteractive)

final class Capture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    let enc: Encoder
    let minInterval: UInt64
    var session: AVCaptureSession?
    var device: AVCaptureDevice?
    var lastEncoded: UInt64 = 0     // pts µs of the last encoded frame
    var lastFrameAt = Date()        // wall time of the last delivered frame
    var lastBuffer: CVPixelBuffer?
    var gotFirst = false
    var capW = 0, capH = 0

    init(enc: Encoder, fps: Int) {
        self.enc = enc
        self.minInterval = UInt64(1_000_000 / Double(fps) * 0.85)
    }

    func start(_ dev: AVCaptureDevice) {
        device = dev
        let s = AVCaptureSession()
        do {
            let input = try AVCaptureDeviceInput(device: dev)
            guard s.canAddInput(input) else { fail(4, "error", "Kunne ikke starte skjermopptak fra iPhonen") }
            s.addInput(input)
        } catch {
            log("input error: \(error)")
            fail(4, "error", "Kunne ikke starte skjermopptak fra iPhonen (\(error.localizedDescription))")
        }
        let out = AVCaptureVideoDataOutput()
        // NV12 straight into the encoder; no BGRA conversion.
        out.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
        out.alwaysDiscardsLateVideoFrames = true
        out.setSampleBufferDelegate(self, queue: capQueue)
        guard s.canAddOutput(out) else { fail(4, "error", "Kunne ikke starte skjermopptak fra iPhonen") }
        s.addOutput(out)
        session = s
        lastFrameAt = Date()
        s.startRunning()
        log("capture session running=\(s.isRunning) device=\(dev.localizedName) uid=\(dev.uniqueID)")
    }

    func stop() {
        session?.stopRunning()
        session = nil
    }

    func captureOutput(_ o: AVCaptureOutput, didOutput sb: CMSampleBuffer, from c: AVCaptureConnection) {
        guard let pb = CMSampleBufferGetImageBuffer(sb) else { return }
        lastFrameAt = Date()
        lastBuffer = pb
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
        if w != capW || h != capH { capW = w; capH = h; log("capture size \(w)x\(h)") }
        if !gotFirst { gotFirst = true; log("first frame \(w)x\(h)") }
        if lastStatus != "" && lastStatus != "ok" { status("ok", nil) }
        let pts = CMSampleBufferGetPresentationTimeStamp(sb)
        let us = pts.isValid ? UInt64(max(0, pts.seconds * 1_000_000)) : hostMicros()
        if lastEncoded != 0 && us > lastEncoded && us - lastEncoded < minInterval { return }  // --fps cap
        lastEncoded = us
        enc.encode(pb, ptsUs: us)
    }

    /// 'k' from stdin. If the screen is static and iOS sends no frames, re-encode the last one so a new viewer gets a picture.
    func keyframeNow() {
        enc.requestKeyframe()
        if let pb = lastBuffer, Date().timeIntervalSince(lastFrameAt) > 0.25 {
            let us = max(hostMicros(), lastEncoded + 1)
            lastEncoded = us
            enc.encode(pb, ptsUs: us)
        }
    }
}

// MARK: - Main

allowScreenCaptureDevices()

if opts.list {
    let ds = findDevice(id: nil, name: nil, timeout: min(opts.wait, 5)) != nil ? iosDevices() : []
    for d in ds { print("\(d.uniqueID)\t\(d.localizedName)\t\(d.modelID)") }
    exit(ds.isEmpty ? 2 : 0)
}

switch AVCaptureDevice.authorizationStatus(for: .video) {
case .authorized: break
case .notDetermined:
    status("permission", "Godkjenn kameratilgang for terminalen på Mac-en (macOS spør nå)")
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    AVCaptureDevice.requestAccess(for: .video) { ok = $0; sem.signal() }
    sem.wait()
    if !ok { fail(3, "error", "macOS nekter kameratilgang. Slå den på for terminalen i Systeminnstillinger › Personvern og sikkerhet › Kamera") }
default:
    fail(3, "error", "macOS nekter kameratilgang. Slå den på for terminalen i Systeminnstillinger › Personvern og sikkerhet › Kamera")
}

log("looking for udid=\(opts.udid ?? "-") name=\(opts.name ?? "-") (up to \(Int(opts.wait)) s)")
guard let dev = findDevice(id: opts.deviceID ?? opts.udid, name: opts.name, timeout: opts.wait) else {
    log("no matching capture device; available: \(describe(iosDevices()))")
    fail(2, "error", "Fant ikke iPhonen som opptaksenhet innen \(Int(opts.wait)) s. Er den koblet til med kabel og låst opp?")
}

let encoder = Encoder(fps: opts.fps, bitrate: opts.bitrate, keyint: opts.keyint, maxSize: opts.maxSize)
let capture = Capture(enc: encoder, fps: opts.fps)
let started = Date()
capture.start(dev)

var shuttingDown = false
func shutdown(_ why: String) -> Never {
    if !shuttingDown {
        shuttingDown = true
        log("exiting: \(why)")
        capture.stop()
        capQueue.sync { encoder.teardown() }
        outQueue.sync {}
    }
    exit(0)
}

// stdin commands
Thread {
    var buf = [UInt8](repeating: 0, count: 64)
    while true {
        let n = read(0, &buf, buf.count)
        if n == 0 { DispatchQueue.main.async { shutdown("stdin closed") }; return }
        if n < 0 { if errno == EINTR { continue }; DispatchQueue.main.async { shutdown("stdin error") }; return }
        for b in buf[0..<n] {
            if b == UInt8(ascii: "k") { capQueue.async { capture.keyframeNow() } }
            if b == UInt8(ascii: "q") { DispatchQueue.main.async { shutdown("quit") } }
        }
    }
}.start()

var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { shutdown(sig == SIGTERM ? "SIGTERM" : "SIGINT") }
    src.resume()
    signalSources.append(src)
}

// The iPhone drops off the bus briefly a few seconds into a capture (USB re-enumeration). Wait for it to come back
// in-process instead of exiting, so video.py doesn't restart us and trigger yet another reset.
var reattaching = false
NotificationCenter.default.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: nil, queue: .main) { n in
    guard let d = n.object as? AVCaptureDevice, d.uniqueID == dev.uniqueID, !reattaching else { return }
    reattaching = true
    log("capture device disconnected after \(String(format: "%.1f", Date().timeIntervalSince(started))) s; waiting for it to return")
    status("reconnecting", "iPhonen ble koblet fra. Venter på at den kommer tilbake …")
    capture.stop()
    DispatchQueue.main.async {
        guard let again = findDevice(id: dev.uniqueID, name: nil, timeout: opts.wait) else {
            fail(2, "error", "iPhonen ble koblet fra og kom ikke tilbake. Sjekk kabelen")
        }
        log("capture device back")
        reattaching = false
        capQueue.async { encoder.requestKeyframe() }
        capture.start(again)
    }
}
NotificationCenter.default.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: nil, queue: .main) { n in
    log("capture runtime error: \(String(describing: n.userInfo?[AVCaptureSessionErrorKey]))")
}

// Watchdog: no frames for a while usually means the screen is off/locked (unverified) or the capture stalled.
Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
    capQueue.async {
        let idle = Date().timeIntervalSince(capture.lastFrameAt)
        if idle > 3 && !reattaching {
            status(capture.gotFirst ? "no-frames" : "starting",
                   capture.gotFirst ? "Ingen nye bilder fra iPhonen. Er skjermen låst eller av?" : "Venter på første bilde fra iPhonen …")
        }
    }
}

if opts.stats > 0 {
    var last = (Date(), 0, 0, 0, 0, 0.0)
    var ru0 = rusage(); getrusage(RUSAGE_SELF, &ru0)
    Timer.scheduledTimer(withTimeInterval: opts.stats, repeats: true) { _ in
        capQueue.async {
            let now = Date()
            let dt = now.timeIntervalSince(last.0)
            var ru = rusage(); getrusage(RUSAGE_SELF, &ru)
            func secs(_ t: timeval) -> Double { Double(t.tv_sec) + Double(t.tv_usec) / 1e6 }
            let cpu = (secs(ru.ru_utime) + secs(ru.ru_stime)) - (secs(ru0.ru_utime) + secs(ru0.ru_stime))
            ru0 = ru
            let e = encoder
            let fo = e.framesOut - last.2, fi = e.framesIn - last.1
            // age = host clock - frame pts (CMClock host time): how old a frame is on arrival / after encoding.
            log(String(format: "stats in=%.1f fps out=%.1f fps %.0f kb/s key=%d dropped=%d enc=%.1f ms age in=%.1f out=%.1f ms cpu=%.1f%% %dx%d",
                       Double(fi) / dt, Double(fo) / dt, Double(e.bytesOut - last.3) * 8 / dt / 1000,
                       e.keyframes - last.4, e.dropped, fo > 0 ? (e.encodeMicros - last.5) / Double(fo) / 1000 : 0,
                       fi > 0 ? e.ageIn / Double(fi) / 1000 : 0, fo > 0 ? e.ageOut / Double(fo) / 1000 : 0,
                       cpu / dt * 100, e.width, e.height))
            e.ageIn = 0; e.ageOut = 0
            last = (now, e.framesIn, e.framesOut, e.bytesOut, e.keyframes, e.encodeMicros)
        }
    }
}

RunLoop.main.run()
