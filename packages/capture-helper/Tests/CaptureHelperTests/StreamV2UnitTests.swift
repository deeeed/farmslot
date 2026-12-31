import AVFoundation
import CoreGraphics
import CoreVideo
import Foundation
import VideoToolbox
import XCTest
@testable import capture_helper

final class StreamV2UnitTests: XCTestCase {
    // MARK: - Framed headers

    func testV2HeaderIsByteExact18ByteGolden() {
        let header = FramedHeader.v2(
            payloadLength: 0x0102_0304,
            flags: [.keyframe, .geometryTrusted],
            windowIndex: 3,
            captureGen: 0xABCD,
            geomGen: 0x0102,
            capturePtsUs: 0x1122_3344_5566_7788
        )
        XCTAssertEqual([UInt8](header), [
            0x01, 0x02, 0x03, 0x04,
            0x05,
            0x03,
            0xAB, 0xCD,
            0x01, 0x02,
            0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88
        ])
        XCTAssertEqual(header.count, FramedHeader.v2Length)

        let discontinuity = FramedHeader.v2(payloadLength: 9, flags: [.discontinuity], windowIndex: 255, captureGen: 0, geomGen: 65535, capturePtsUs: 1)
        XCTAssertEqual([UInt8](discontinuity), [0, 0, 0, 9, 0x02, 0xFF, 0, 0, 0xFF, 0xFF, 0, 0, 0, 0, 0, 0, 0, 1])
    }

    func testV1HeaderStaysByteIdentical() {
        XCTAssertEqual([UInt8](FramedHeader.v1(payloadLength: 0x0A0B_0C0D, keyframe: true, windowIndex: 7)), [0x0A, 0x0B, 0x0C, 0x0D, 0x01, 0x07])
        XCTAssertEqual([UInt8](FramedHeader.v1(payloadLength: 5, keyframe: false, windowIndex: 0)), [0, 0, 0, 5, 0, 0])
    }

    func testHelloLineMatchesContract() throws {
        let line = String(decoding: jsonLineData(StreamProtocol.helloObject()), as: UTF8.self)
        XCTAssertEqual(
            line,
            "{\"capabilities\":[\"per-window-config\",\"idr\",\"nv12\",\"crop-roi\",\"static-reencode\",\"framed-v2\"],\"protocolVersion\":2,\"type\":\"hello\"}\n"
        )
    }

    // MARK: - v2 stdin parsing

    func testParsesAddWithEachSelector() throws {
        let pid = try parseV2Command(#"{"cmd":"add","targetId":"ios:ABC","generation":7,"fps":60,"size":1080,"bitrate":3000000,"cropMode":"content","select":{"pid":4242},"udid":"ABC"}"#).get()
        XCTAssertEqual(pid, .add(V2AddCommand(
            targetId: "ios:ABC",
            generation: 7,
            quality: StreamQuality(fps: 60, size: 1080, bitrate: 3_000_000),
            cropMode: .content,
            select: .pid(4242),
            udid: "ABC"
        )))

        let window = try parseV2Command(#"{"cmd":"add","targetId":"w","generation":65535,"fps":1,"size":64,"bitrate":800000,"cropMode":"none","select":{"windowId":4294967295}}"#).get()
        guard case .add(let add) = window else { return XCTFail("expected add") }
        XCTAssertEqual(add.select, .windowId(UInt32.max))
        XCTAssertEqual(add.generation, 65535)
        XCTAssertNil(add.udid)

        let title = try parseV2Command(#"{"cmd":"add","targetId":"t","generation":0,"fps":15,"size":720,"bitrate":800000,"cropMode":"none","select":{"title":"Chrome","appName":"Google Chrome"}}"#).get()
        guard case .add(let titled) = title else { return XCTFail("expected add") }
        XCTAssertEqual(titled.select, .title("Chrome", appName: "Google Chrome"))
    }

    func testRejectsInvalidAddsWithCorrelationFields() {
        let cases: [(String, String)] = [
            (#"{"cmd":"add","targetId":"x","generation":1,"fps":61,"size":720,"bitrate":800000,"cropMode":"none","select":{"pid":1}}"#, "fps"),
            (#"{"cmd":"add","targetId":"x","generation":1,"fps":30,"size":63,"bitrate":800000,"cropMode":"none","select":{"pid":1}}"#, "size"),
            (#"{"cmd":"add","targetId":"x","generation":1,"fps":30.5,"size":720,"bitrate":800000,"cropMode":"none","select":{"pid":1}}"#, "fps"),
            (#"{"cmd":"add","targetId":"x","generation":1,"fps":true,"size":720,"bitrate":800000,"cropMode":"none","select":{"pid":1}}"#, "fps"),
            (#"{"cmd":"add","targetId":"x","generation":70000,"fps":30,"size":720,"bitrate":800000,"cropMode":"none","select":{"pid":1}}"#, "generation"),
            (#"{"cmd":"add","targetId":"x","generation":1,"fps":30,"size":720,"bitrate":800000,"cropMode":"zoom","select":{"pid":1}}"#, "cropMode"),
            (#"{"cmd":"add","targetId":"x","generation":1,"fps":30,"size":720,"bitrate":800000,"cropMode":"none","select":{"pid":1,"windowId":2}}"#, "exactly one"),
            (#"{"cmd":"add","targetId":"x","generation":1,"fps":30,"size":720,"bitrate":800000,"cropMode":"none","select":{}}"#, "exactly one"),
            (#"{"cmd":"add","targetId":"","generation":1,"fps":30,"size":720,"bitrate":800000,"cropMode":"none","select":{"pid":1}}"#, "targetId")
        ]
        for (line, expected) in cases {
            switch parseV2Command(line) {
            case .success(let command):
                XCTFail("accepted invalid add \(line) as \(command)")
            case .failure(let error):
                XCTAssertEqual(error.cmd, "add", line)
                XCTAssertTrue(error.message.contains(expected), "\(error.message) should mention \(expected)")
            }
        }
        if case .failure(let error) = parseV2Command(#"{"cmd":"add","targetId":"keep","generation":9,"fps":0,"size":720,"bitrate":1,"cropMode":"none","select":{"pid":1}}"#) {
            XCTAssertEqual(error.targetId, "keep")
            XCTAssertEqual(error.generation, 9)
        } else {
            XCTFail("expected failure")
        }
    }

    func testParsesSlotCommandsAndQuit() throws {
        XCTAssertEqual(try parseV2Command(#"{"cmd":"idr","index":3,"generation":12}"#).get(), .idr(index: 3, generation: 12))
        XCTAssertEqual(try parseV2Command(#"{"cmd":"remove","index":255,"generation":0}"#).get(), .remove(index: 255, generation: 0))
        XCTAssertEqual(
            try parseV2Command(#"{"cmd":"reconfigure","index":1,"generation":2,"fps":15,"size":720,"bitrate":800000}"#).get(),
            .reconfigure(index: 1, generation: 2, quality: StreamQuality(fps: 15, size: 720, bitrate: 800_000))
        )
        XCTAssertEqual(try parseV2Command(#"{"cmd":"quit"}"#).get(), .quit)

        for line in [#"{"cmd":"remove","index":256,"generation":1}"#, #"{"cmd":"idr","index":1}"#, #"{"cmd":"reconfigure","index":1,"generation":2,"fps":15,"size":720}"#] {
            guard case .failure(let error) = parseV2Command(line) else { return XCTFail("accepted \(line)") }
            XCTAssertNotNil(error.cmd)
        }
        guard case .failure(let garbage) = parseV2Command("+pid 12") else { return XCTFail("accepted v1 syntax") }
        XCTAssertNil(garbage.cmd)
        guard case .failure(let unknown) = parseV2Command(#"{"cmd":"zoom"}"#) else { return XCTFail("accepted unknown cmd") }
        XCTAssertEqual(unknown.cmd, "zoom")
    }

    func testGenerationCheckedSlotCommands() {
        XCTAssertEqual(checkSlotCommand(currentGeneration: 5, requested: 5), .ok)
        XCTAssertEqual(checkSlotCommand(currentGeneration: 6, requested: 5), .staleGeneration)
        XCTAssertEqual(checkSlotCommand(currentGeneration: nil, requested: 5), .noSlot)
        XCTAssertEqual(SlotCommandCheck.staleGeneration.rejectionReason, "stale_generation")
        XCTAssertEqual(SlotCommandCheck.noSlot.rejectionReason, "no_slot")
        XCTAssertNil(SlotCommandCheck.ok.rejectionReason)
    }

    func testProtocolVersionParsing() {
        let v2 = parseArgs(["capture-helper", "stream", "--framed", "--protocol-version", "2"])
        XCTAssertTrue(v2.isStreamV2)
        XCTAssertTrue(v2.framed)
        let v1 = parseArgs(["capture-helper", "stream", "--framed", "--window-id", "1"])
        XCTAssertFalse(v1.isStreamV2)
        XCTAssertNil(v1.streamProtocolVersion)
    }

    func testLegacyConfigAndHelloDecodeWithoutV2Fields() throws {
        var legacyConfig = try JSONSerialization.jsonObject(with: JSONEncoder().encode(Config())) as! [String: Any]
        legacyConfig.removeValue(forKey: "streamProtocolVersion")
        let decoded = try JSONDecoder().decode(Config.self, from: JSONSerialization.data(withJSONObject: legacyConfig))
        XCTAssertNil(decoded.streamProtocolVersion)

        let hello = try JSONDecoder().decode(BrokerHello.self, from: Data(#"{"protocolVersion":1,"brokerVersion":"0.4.2","brokerPid":1}"#.utf8))
        XCTAssertNil(hello.streamProtocolVersions)
    }

    // MARK: - Encoder profile fallback

    func testProfileFallbackOrderHighMainBaseline() {
        var attempted: [H264Profile] = []
        let main = selectH264Profile { profile in
            attempted.append(profile)
            return profile == .high ? -12900 : noErr
        }
        XCTAssertEqual(main.profile, .main)
        XCTAssertEqual(attempted, [.high, .main])
        XCTAssertEqual(main.rejected.map(\.0), [.high])

        let none = selectH264Profile { _ in -1 }
        XCTAssertNil(none.profile)
        XCTAssertEqual(none.rejected.map(\.0), [.high, .main, .baseline])

        XCTAssertEqual(selectH264Profile { _ in noErr }.profile, .high)
        XCTAssertEqual(EncoderAttempt.preferenceOrder.first, EncoderAttempt(requireHardware: true, lowLatencyRateControl: true))
        XCTAssertNil(EncoderAttempt.preferenceOrder.last?.specification)
    }

    func testRealEncoderReportsEffectiveConfiguration() throws {
        var warnings: [String] = []
        let (session, info) = try makeCompressionSession(
            EncoderSettings(width: 640, height: 360, fps: 60, bitrate: 3_000_000, keyFrameIntervalSeconds: 4),
            warn: { warnings.append($0) }
        )
        defer { VTCompressionSessionInvalidate(session) }
        XCTAssertTrue(H264Profile.allCases.contains(info.profile))
        XCTAssertEqual(info.eventFields["codec"] as? String, "h264")
        XCTAssertEqual(info.eventFields["profile"] as? String, info.profile.rawValue)
    }

    // MARK: - Crop geometry

    func testContentPixelRectConvertsPointsAndEvenAligns() {
        // 2x scale: (10.3, 20.6, 200.2, 433.1) pt -> edges move inward to even pixels.
        let rect = contentPixelRect(
            contentPoints: CGRect(x: 10.3, y: 20.6, width: 200.2, height: 433.1),
            scale: 2,
            windowPixelWidth: 1000,
            windowPixelHeight: 1000
        )
        XCTAssertEqual(rect, PixelRect(x: 22, y: 42, width: 398, height: 864))
        for value in [rect!.x, rect!.y, rect!.width, rect!.height] {
            XCTAssertEqual(value % 2, 0)
        }
        // Clamped to the window.
        XCTAssertEqual(
            contentPixelRect(contentPoints: CGRect(x: -5, y: 0, width: 600, height: 100), scale: 2, windowPixelWidth: 1001, windowPixelHeight: 400),
            PixelRect(x: 0, y: 0, width: 1000, height: 200)
        )
        XCTAssertNil(contentPixelRect(contentPoints: CGRect(x: 0, y: 0, width: 0.4, height: 10), scale: 2, windowPixelWidth: 100, windowPixelHeight: 100))
    }

    func testOutputDimensionsLongEdgeAndEven() {
        XCTAssertEqual(scaledOutputDimensions(sourceWidth: 1179, sourceHeight: 2556, maxLongEdge: 1080).height, 1080)
        let phone = scaledOutputDimensions(sourceWidth: 1179, sourceHeight: 2556, maxLongEdge: 1080)
        XCTAssertEqual(phone.width, 498)
        XCTAssertEqual(scaledOutputDimensions(sourceWidth: 641, sourceHeight: 401, maxLongEdge: 4096).width, 640)
        XCTAssertEqual(scaledOutputDimensions(sourceWidth: 2556, sourceHeight: 1179, maxLongEdge: 1080).width, 1080)
        XCTAssertEqual(scaledOutputDimensions(sourceWidth: 100, sourceHeight: 100, maxLongEdge: 1080).width, 100)
        let legacy = legacyOutputDimensions(pointWidth: 640, pointHeight: 432.5, maxSize: 720)
        XCTAssertEqual(legacy.width, 640)
        XCTAssertEqual(legacy.height, 432)
        XCTAssertEqual(windowPixelSize(pointSize: CGSize(width: 430.5, height: 932), scale: 2).width, 861)

        let geometry = SlotGeometry.make(
            windowPixelWidth: 1000,
            windowPixelHeight: 2000,
            contentPixels: PixelRect(x: 100, y: 200, width: 800, height: 1600),
            maxLongEdge: 800
        )
        XCTAssertEqual(geometry.captureWidth, 1000)
        XCTAssertEqual(geometry.outputWidth, 400)
        XCTAssertEqual(geometry.outputHeight, 800)
        // Core Image uses a bottom-left origin: top margin 200 px of 2000 -> y = 2000 - (200 + 1600).
        XCTAssertEqual(geometry.crop?.sourceRectForCoreImage(bufferWidth: 1000, bufferHeight: 2000), CGRect(x: 100, y: 200, width: 800, height: 1600))
        XCTAssertEqual(geometry.crop?.sourceRectForCoreImage(bufferWidth: 500, bufferHeight: 1000), CGRect(x: 50, y: 100, width: 400, height: 800))
    }

    func testGeometryCarriesTheUntrustedReasonAndAChangedReasonIsAChange() {
        func geometry(_ reason: String?) -> SlotGeometry {
            SlotGeometry.make(windowPixelWidth: 100, windowPixelHeight: 200, contentPixels: nil, maxLongEdge: 200, untrustedReason: reason)
        }
        let denied = geometry("accessibility_not_trusted")
        XCTAssertFalse(denied.trusted)
        XCTAssertEqual(denied.trustFields["geometryTrusted"] as? Bool, false)
        XCTAssertEqual(denied.trustFields["untrustedReason"] as? String, "accessibility_not_trusted")
        // The geometry monitor reports differences only, so another reason must be one.
        XCTAssertNotEqual(denied, geometry("ax_frame_mismatch"))
        XCTAssertTrue(geometry(nil).trusted)
        XCTAssertNil(geometry(nil).trustFields["untrustedReason"])
    }

    func testMissingAccessibilityIsAnOptionalDoctorFailureWithAFix() throws {
        let denied = accessibilityCheck(trusted: false)
        XCTAssertFalse(denied.ok)
        XCTAssertFalse(denied.required)
        XCTAssertEqual(denied.code, "accessibility_not_trusted")
        let remediation = try XCTUnwrap(denied.details["remediation"] as? [String])
        XCTAssertTrue(remediation[0].contains("Privacy & Security > Accessibility"), remediation[0])
        XCTAssertEqual(doctorSummary([denied])["optionalFailureCodes"] as? [String], ["accessibility_not_trusted"])
        XCTAssertEqual(doctorSummary([denied])["requiredFailureCount"] as? Int, 0)
        XCTAssertTrue(accessibilityCheck(trusted: true).ok)
    }

    func testAspectRatioTrustCheckFailsClosed() {
        let window = CGSize(width: 450, height: 950)
        let iphone15 = 2556.0 / 1179.0
        let content = CGRect(x: 20, y: 60, width: 393, height: 852)
        XCTAssertTrue(isContentRectTrusted(contentPoints: content, windowSize: window, expectedAspect: iphone15))
        // >2% aspect mismatch is untrusted.
        XCTAssertFalse(isContentRectTrusted(contentPoints: CGRect(x: 20, y: 60, width: 393, height: 800), windowSize: window, expectedAspect: iphone15))
        // Outside the window is untrusted.
        XCTAssertFalse(isContentRectTrusted(contentPoints: content.offsetBy(dx: 100, dy: 0), windowSize: window, expectedAspect: iphone15))
        // Without a device spec only phone/tablet-like aspects pass.
        XCTAssertTrue(isContentRectTrusted(contentPoints: CGRect(x: 0, y: 0, width: 768, height: 1024), windowSize: CGSize(width: 800, height: 1100), expectedAspect: nil))
        XCTAssertFalse(isContentRectTrusted(contentPoints: CGRect(x: 0, y: 0, width: 800, height: 790), windowSize: CGSize(width: 800, height: 1100), expectedAspect: nil))
        XCTAssertFalse(isContentRectTrusted(contentPoints: CGRect(x: 0, y: 0, width: 30, height: 60), windowSize: window, expectedAspect: nil))
    }

    /// Frames read from a live Device Hub window (Xcode 27.2, iPhone 17, 438x946 pt).
    func testRecordingCropIsInWindowPointsAtBackingResolution() throws {
        // A tiled Device Hub window: 256x514 pt on a 2x display, screen at (18.5, 18.5) 219x477 pt.
        let content = try XCTUnwrap(contentPixelRect(
            contentPoints: CGRect(x: 18, y: 18, width: 219, height: 477), scale: 2, windowPixelWidth: 512, windowPixelHeight: 1028
        ))
        let geometry = SlotGeometry.make(windowPixelWidth: 512, windowPixelHeight: 1028, contentPixels: content, maxLongEdge: 1080)
        XCTAssertEqual([geometry.outputWidth, geometry.outputHeight], [438, 954])
        let rect = try XCTUnwrap(geometry.sourceRect(windowSize: CGSize(width: 256, height: 514)))
        XCTAssertEqual(rect.minX, 18, accuracy: 0.001)
        XCTAssertEqual(rect.minY, 18, accuracy: 0.001)
        XCTAssertEqual(rect.width, 219, accuracy: 0.001)
        XCTAssertEqual(rect.height, 477, accuracy: 0.001)
        XCTAssertNil(SlotGeometry.make(windowPixelWidth: 512, windowPixelHeight: 1028, contentPixels: nil, maxLongEdge: 1080)
            .sourceRect(windowSize: CGSize(width: 256, height: 514)))
    }

    func testRecordingBitRateHasATextFloorAndACeiling() {
        XCTAssertEqual(recordingBitRate(width: 220, height: 514), 2_000_000)
        XCTAssertEqual(recordingBitRate(width: 496, height: 1080), 5_356_800)
        XCTAssertEqual(recordingBitRate(width: 4096, height: 4096), 16_000_000)
    }

    func testRecordCropFlagParsing() {
        XCTAssertNil(parseArgs(["capture-helper", "record", "--window-id", "1"]).recordCropMode)
        XCTAssertEqual(parseArgs(["capture-helper", "record", "--crop", "window"]).recordCropMode, CropMode.none)
        XCTAssertEqual(parseArgs(["capture-helper", "record", "--crop", "content"]).recordCropMode, .content)
    }

    func testDeviceHubContentIsTheScreenGroupOnly() {
        let window = CGSize(width: 438, height: 946)
        let iphone17 = 2622.0 / 1206.0
        let screen = CGRect(x: 33, y: 69, width: 372.5, height: 808.5)
        // Larger than the screen and phone shaped, as a bezel group would be.
        let bezel = ContentCandidate(rect: CGRect(x: 17, y: 53, width: 404, height: 878), subrole: "AXHostingView")
        let labelled = ContentCandidate(rect: CGRect(x: 100, y: 200, width: 100, height: 217), named: true)
        let content = ContentCandidate(rect: screen, subrole: "iOSContentGroup")
        XCTAssertEqual(selectContentRect([bezel, labelled, content], viewer: .deviceHub, windowSize: window, expectedAspect: iphone17), screen)
        // A stopped or connecting device has no screen group: fail closed.
        XCTAssertNil(selectContentRect([bezel, labelled], viewer: .deviceHub, windowSize: window, expectedAspect: iphone17))
        // The screen group of another device type is not trusted.
        XCTAssertNil(selectContentRect([content], viewer: .deviceHub, windowSize: window, expectedAspect: 4.0 / 3.0))
    }

    /// Frames read from live Device Hub windows (Xcode 27.3 "mm-1", Xcode 27.2 "iPhone 18 Pro").
    func testDeviceHubReportsAStoppedDeviceAsMissingScreen() {
        func resolve(_ candidates: [ContentCandidate], _ window: CGSize, aspect: Double? = nil) -> ContentLocateResult {
            resolveContent(candidates, viewer: .deviceHub, windowSize: window, expectedAspect: aspect)
        }
        // Shut down: a phone icon, the device name and a Start button, but no screen group.
        let compact = CGSize(width: 296, height: 620)
        XCTAssertEqual(resolve([
            ContentCandidate(rect: CGRect(origin: .zero, size: compact), subrole: "AXHostingView"),
            ContentCandidate(rect: CGRect(x: 56, y: 175, width: 184, height: 200)),
        ], compact), .untrusted("device_screen_not_found"))
        let full = CGSize(width: 1100, height: 800)
        XCTAssertEqual(resolve([
            ContentCandidate(rect: CGRect(origin: .zero, size: full), subrole: "AXHostingView"),
            ContentCandidate(rect: CGRect(x: 0, y: 0, width: 240, height: 800), subrole: "AXHostingView"),
            ContentCandidate(rect: CGRect(x: 578, y: 243, width: 184, height: 200)),
        ], full), .untrusted("device_screen_not_found"))
        // The same "mm-1" window once booted.
        let screen = CGRect(x: 27.3, y: 65.6, width: 279.4, height: 609.3)
        let booted = [ContentCandidate(rect: screen, subrole: "iOSContentGroup")]
        XCTAssertEqual(resolve(booted, CGSize(width: 334, height: 739)), .located(screen))
        // A screen of the wrong shape is still an aspect mismatch.
        XCTAssertEqual(resolve(booted, CGSize(width: 334, height: 739), aspect: 4.0 / 3.0), .untrusted("content_aspect_mismatch"))
    }

    func testSimulatorContentPrefersTheLabelledDisplayThenTheLargest() {
        let window = CGSize(width: 450, height: 950)
        let large = ContentCandidate(rect: CGRect(x: 20, y: 60, width: 393, height: 852))
        let labelled = ContentCandidate(rect: CGRect(x: 30, y: 70, width: 369, height: 800), named: true)
        let aspect = 2556.0 / 1179.0
        XCTAssertEqual(selectContentRect([labelled, large], viewer: .simulator, windowSize: window, expectedAspect: aspect), labelled.rect)
        XCTAssertEqual(selectContentRect([large], viewer: .simulator, windowSize: window, expectedAspect: aspect), large.rect)
    }

    func testWindowTitleBelongsToExactlyOneDevice() {
        XCTAssertTrue(isWindowTitle("mm-1 – iOS 27.2", ofDevice: "mm-1"))
        XCTAssertTrue(isWindowTitle("mm-1", ofDevice: "mm-1"))
        XCTAssertFalse(isWindowTitle("mm-10 – iOS 27.2", ofDevice: "mm-1"))
        XCTAssertFalse(isWindowTitle("iPhone 17 Pro – iOS 27.2", ofDevice: "iPhone 17"))
        XCTAssertFalse(isWindowTitle("mm-1 - Clone – iOS 27.2", ofDevice: "mm-1"))
        XCTAssertTrue(isWindowTitle("mm-1 - Clone – iOS 27.2", ofDevice: "mm-1 - Clone"))
        XCTAssertFalse(isWindowTitle("old mm-1 – iOS 27.2", ofDevice: "mm-1"))
    }

    func testSimulatorViewerBundleIdentifiers() {
        XCTAssertEqual(SimulatorViewer(rawValue: "com.apple.dt.Devices"), .deviceHub)
        XCTAssertEqual(SimulatorViewer(rawValue: "com.apple.iphonesimulator"), .simulator)
        XCTAssertNil(SimulatorViewer(rawValue: "com.apple.Terminal"))
    }

    // MARK: - Bounded frame queue (Hop 1 backpressure)

    private func frame(_ size: Int, key: Bool, window: UInt8 = 0) -> Data {
        var data = FramedHeader.v2(payloadLength: size - 18, flags: key ? [.keyframe] : [], windowIndex: window, captureGen: 1, geomGen: 0, capturePtsUs: 0)
        data.append(Data(count: size - 18))
        return data
    }

    func testBoundedQueueDropsStaleDeltasAndRecoversOnFlaggedKeyframe() {
        var queue = BoundedFrameQueue(maxBytes: 1000, marksDiscontinuity: true)
        XCTAssertNotNil(queue.enqueue(frame(300, key: true), windowIndex: 0, isKeyframe: true).acceptedSeq)
        XCTAssertNotNil(queue.enqueue(frame(300, key: false), windowIndex: 0, isKeyframe: false).acceptedSeq)
        XCTAssertNotNil(queue.enqueue(frame(300, key: false), windowIndex: 1, isKeyframe: false).acceptedSeq)

        // Overflow: stale deltas evicted (windows 0 and 1), the incoming delta still fits after eviction
        // but window 0 now awaits a keyframe, so it is dropped.
        let overflow = queue.enqueue(frame(300, key: false), windowIndex: 0, isKeyframe: false)
        XCTAssertNil(overflow.acceptedSeq)
        XCTAssertEqual(overflow.keyframeRequests, [0, 1])
        XCTAssertLessThanOrEqual(queue.pendingBytes, 1000)
        XCTAssertEqual(queue.frames.map(\.isKeyframe), [true])

        // Deltas for waiting windows are dropped without new requests.
        let waiting = queue.enqueue(frame(100, key: false), windowIndex: 1, isKeyframe: false)
        XCTAssertNil(waiting.acceptedSeq)
        XCTAssertTrue(waiting.keyframeRequests.isEmpty)

        // The recovery keyframe carries the discontinuity flag; later deltas pass unflagged.
        XCTAssertNotNil(queue.enqueue(frame(200, key: true), windowIndex: 1, isKeyframe: true).acceptedSeq)
        XCTAssertNotNil(queue.enqueue(frame(100, key: false), windowIndex: 1, isKeyframe: false).acceptedSeq)
        let drained = queue.dequeue(upTo: UInt64.max)
        XCTAssertEqual(drained.map { $0[4] }, [0x01, 0x03, 0x00])
        XCTAssertEqual(queue.pendingBytes, 0)
        XCTAssertEqual(queue.droppedFrames, 4)
    }

    func testBoundedQueueNeverExceedsBudgetAndKeepsOrder() {
        var queue = BoundedFrameQueue(maxBytes: BoundedFrameQueue.defaultMaxBytes, marksDiscontinuity: true)
        XCTAssertEqual(queue.maxBytes, 2 * 1024 * 1024)
        var seqs: [UInt64] = []
        for i in 0..<200 {
            let key = i % 30 == 0
            if let seq = queue.enqueue(frame(40_000, key: key), windowIndex: UInt8(i % 2), isKeyframe: key).acceptedSeq {
                seqs.append(seq)
            }
            XCTAssertLessThanOrEqual(queue.pendingBytes, queue.maxBytes)
        }
        XCTAssertGreaterThan(queue.droppedFrames, 0)
        XCTAssertEqual(queue.frames.map(\.seq), queue.frames.map(\.seq).sorted())
        // Partial drain only releases frames up to the given sequence.
        let middle = queue.frames[queue.frames.count / 2].seq
        let firstHalf = queue.dequeue(upTo: middle)
        XCTAssertFalse(firstHalf.isEmpty)
        XCTAssertTrue(queue.frames.allSatisfy { $0.seq > middle })
    }

    func testBoundedQueueAcceptsOversizedLoneKeyframeAndV1HasNoDiscontinuityBit() {
        var queue = BoundedFrameQueue(maxBytes: 100, marksDiscontinuity: false)
        XCTAssertNotNil(queue.enqueue(frame(80, key: false), windowIndex: 0, isKeyframe: false).acceptedSeq)
        let big = queue.enqueue(frame(500, key: true), windowIndex: 0, isKeyframe: true)
        XCTAssertNotNil(big.acceptedSeq)
        XCTAssertEqual(queue.frames.count, 1)
        XCTAssertEqual(queue.dequeue(upTo: big.acceptedSeq!).first?[4], 0x01)
    }

    // MARK: - Stats

    func testPercentileAndStatsInterval() {
        XCTAssertEqual(percentile([5, 1, 3, 2, 4], 95), 5)
        XCTAssertEqual(percentile([5, 1, 3, 2, 4], 50), 3)
        XCTAssertNil(percentile([], 95))
        var stats = StreamStatsAccumulator(windowIndex: 2, intervalSeconds: 10)
        XCTAssertNil(stats.record(cropMs: 1, encodeMs: 4, now: 0))
        XCTAssertNil(stats.record(cropMs: 2, encodeMs: 6, now: 5))
        let event = stats.record(cropMs: 3, encodeMs: 8, now: 10)
        XCTAssertEqual(event?["type"] as? String, "stats")
        XCTAssertEqual(event?["index"] as? Int, 2)
        XCTAssertEqual((event?["cropP95Ms"] as? NSNumber)?.doubleValue, 3)
        XCTAssertEqual((event?["encodeP95Ms"] as? NSNumber)?.doubleValue, 8)
        XCTAssertEqual((event?["fps"] as? NSNumber)?.doubleValue, 0.3)
        XCTAssertEqual(String(decoding: jsonLineData(["v": event!["fps"]!]), as: UTF8.self), "{\"v\":0.3}\n")
    }

    // MARK: - GPU crop (real Core Image work, no mocks)

    func testFrameCropperCropsContentRegionIntoNV12AndReportsCost() throws {
        let width = 1290, height = 2796
        let source = try makeNV12(width: width, height: height) { x, y in
            (x >= 100 && x < 1190 && y >= 300 && y < 2700) ? 200 : 30
        }
        let geometry = SlotGeometry.make(
            windowPixelWidth: width,
            windowPixelHeight: height,
            contentPixels: PixelRect(x: 100, y: 300, width: 1090, height: 2400),
            maxLongEdge: 1080
        )
        let plan = try XCTUnwrap(geometry.crop)
        let cropper = FrameCropper()
        var timings: [Double] = []
        var output: CVPixelBuffer?
        for _ in 0..<30 {
            let start = DispatchTime.now().uptimeNanoseconds
            output = try cropper.crop(source, plan: plan)
            timings.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        }
        let result = try XCTUnwrap(output)
        XCTAssertEqual(CVPixelBufferGetPixelFormatType(result), kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        XCTAssertEqual(CVPixelBufferGetWidth(result), plan.outputWidth)
        XCTAssertEqual(CVPixelBufferGetHeight(result), 1080)
        // Only the bright content region survives the crop (edges may blend by a pixel).
        let mean = lumaMean(result, inset: 4)
        XCTAssertGreaterThan(mean, 190, "crop leaked outside-content pixels (luma mean \(mean))")
        let p95 = percentile(Array(timings.dropFirst(3)), 95) ?? 0
        print("FrameCropper 1290x2796 -> \(plan.outputWidth)x\(plan.outputHeight) p50=\(percentile(timings, 50) ?? 0)ms p95=\(p95)ms")
        XCTAssertLessThan(p95, 100)
    }

    func testRecordingFallsBackToTheFirstProfileThatEncodes() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("probe-\(UUID().uuidString).mp4")
        let refusingHigh: ([String: Any], URL) async -> Bool = { settings, url in
            let compression = settings[AVVideoCompressionPropertiesKey] as? [String: Any]
            guard compression?[AVVideoProfileLevelKey] as? String != H264Profile.high.profileLevel as String else { return false }
            return await encodesRecordingFrame(settings, at: url)
        }
        let fallback = try await encodableRecordingProfile(outputURL: url, width: 320, height: 640, maxFps: 30, encodes: refusingHigh)
        XCTAssertEqual(fallback, .main)
        let preferred = try await encodableRecordingProfile(outputURL: url, width: 320, height: 640, maxFps: 30)
        XCTAssertEqual(preferred, .high)
        // The file format accepts this size; the encoder does not.
        let tooWide = recordingVideoSettings(width: 20_000, height: 64, maxFps: 30, profile: .high)
        let encodesTooWide = await encodesRecordingFrame(tooWide, at: url)
        XCTAssertFalse(encodesTooWide)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testEncoderProbeKeepsADirectoryAtTheOutputPath() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("probe-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let snapshot = directory.appendingPathComponent("frame.png")
        try Data("snapshot".utf8).write(to: snapshot)
        let settings = recordingVideoSettings(width: 320, height: 640, maxFps: 30, profile: .high)
        let encodes = await encodesRecordingFrame(settings, at: directory)
        XCTAssertFalse(encodes)
        do {
            _ = try await encodableRecordingProfile(outputURL: directory, width: 320, height: 640, maxFps: 30)
            XCTFail("a directory is not a recording path")
        } catch {
            XCTAssertTrue("\(error)".contains("cannot create"), "\(error)")
        }
        XCTAssertEqual(try Data(contentsOf: snapshot), Data("snapshot".utf8))
    }

    func testRecordingWaitsForTheDeviceScreenBeforeItStarts() async throws {
        let moved = CGRect(x: 0, y: 0, width: 550, height: 400)
        func start(lookups: [String?]) async throws -> (geometry: SlotGeometry, used: Int, frame: CGRect) {
            var inputs = GeometryInputs(
                scale: 2, cropMode: .content, udid: nil, device: nil, pid: 0, bundleIdentifier: nil,
                windowFrame: CGRect(x: 0, y: 0, width: 100, height: 100)
            )
            var used = 0
            let geometry = try await settledRecordGeometry(
                &inputs, attempts: lookups.count, interval: .zero, windowFrame: { moved }
            ) { _ in
                defer { used += 1 }
                return SlotGeometry.make(
                    windowPixelWidth: 1100, windowPixelHeight: 800, contentPixels: nil, maxLongEdge: 1440,
                    untrustedReason: lookups[used]
                )
            }
            return (geometry, used, inputs.windowFrame)
        }
        let late = try await start(lookups: ["ax_frame_mismatch", "content_aspect_mismatch", nil, nil])
        XCTAssertTrue(late.geometry.trusted)
        XCTAssertEqual(late.used, 3)
        XCTAssertEqual(late.frame, moved)
        let never = try await start(lookups: ["ax_frame_mismatch", "ax_frame_mismatch"])
        XCTAssertEqual(never.geometry.untrustedReason, "ax_frame_mismatch")
        let denied = try await start(lookups: [DoctorCode.accessibilityNotTrusted, nil])
        XCTAssertEqual(denied.used, 1)
    }

    func testResizeReplacesTheCropAtOnce() {
        XCTAssertTrue(shouldApplyRecordCrop(changed: true, trusted: false, resized: true, missedLookups: 1))
        // The same relative crop covers other window points once the size changes.
        XCTAssertTrue(shouldApplyRecordCrop(changed: false, trusted: true, resized: true, missedLookups: 0))
        XCTAssertFalse(shouldApplyRecordCrop(changed: true, trusted: false, resized: false, missedLookups: 1))
        XCTAssertTrue(shouldApplyRecordCrop(changed: true, trusted: false, resized: false, missedLookups: 2))
        XCTAssertFalse(shouldApplyRecordCrop(changed: false, trusted: true, resized: false, missedLookups: 0))
    }

    private func makeNV12(width: Int, height: Int, luma: (Int, Int) -> UInt8) throws -> CVPixelBuffer {
        var buffer: CVPixelBuffer?
        let attrs: [String: Any] = [kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any]]
        XCTAssertEqual(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &buffer), kCVReturnSuccess)
        let pixelBuffer = try XCTUnwrap(buffer)
        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }
        let yRow = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        let y = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)!.assumingMemoryBound(to: UInt8.self)
        for row in 0..<height {
            for col in 0..<width {
                y[row * yRow + col] = luma(col, row)
            }
        }
        let uvRow = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 1)
        memset(CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 1), 128, uvRow * height / 2)
        return pixelBuffer
    }

    private func lumaMean(_ buffer: CVPixelBuffer, inset: Int) -> Double {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        let row = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
        let y = CVPixelBufferGetBaseAddressOfPlane(buffer, 0)!.assumingMemoryBound(to: UInt8.self)
        var sum = 0
        var count = 0
        for r in inset..<(height - inset) {
            for c in inset..<(width - inset) {
                sum += Int(y[r * row + c])
                count += 1
            }
        }
        return Double(sum) / Double(count)
    }
}
