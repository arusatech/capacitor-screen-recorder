import Foundation
import AVFoundation
import CoreMedia
import ReplayKit
import UIKit
import Capacitor

@objc(ScreenRecorderPlugin)
public class ScreenRecorderPlugin: CAPPlugin, CAPBridgedPlugin {

    public let identifier = "ScreenRecorderPlugin"
    public let jsName = "ScreenRecorder"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listSources", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise)
    ]

    private let platform = "ios"
    private let writerQueue = DispatchQueue(label: "ai.annadata.screenrecorder.writer")

    private var state: String = "idle"
    private var assetWriter: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var appAudioInput: AVAssetWriterInput?
    private var micAudioInput: AVAssetWriterInput?
    private var outputURL: URL?
    private var targetWidth: Int = 720
    private var targetHeight: Int = 1280
    private var startedAtMs: Double = 0
    private var pausedAtMs: Double?
    private var accumulatedPausedMs: Double = 0
    private var sessionStarted = false
    private var isPaused = false

    private enum RecorderNativeError: LocalizedError {
        case invalidState(String)
        case writerSetupFailed(String)
        case outputMissing(String)

        var errorDescription: String? {
            switch self {
            case .invalidState(let msg),
                 .writerSetupFailed(let msg),
                 .outputMissing(let msg):
                return msg
            }
        }
    }

    private func computeDurationMs() -> Int {
        do {
            guard state == "recording" || state == "paused" || state == "stopping", startedAtMs > 0 else {
                return 0
            }
            let now = pausedAtMs ?? (Date().timeIntervalSince1970 * 1000.0)
            return max(0, Int(now - startedAtMs - accumulatedPausedMs))
        } catch {
            return 0
        }
    }

    private func emitStateChange(_ next: String) {
        do {
            state = next
            notifyListeners("stateChange", data: [
                "state": next,
                "platform": platform,
                "durationMs": computeDurationMs()
            ])
        } catch {
            CAPLog.print("[ScreenRecorder] Failed to emit stateChange: \(error.localizedDescription)")
        }
    }

    private func emitError(code: String, message: String) {
        do {
            notifyListeners("error", data: [
                "code": code,
                "message": message,
                "platform": platform
            ])
        } catch {
            CAPLog.print("[ScreenRecorder] Failed to emit error event: \(error.localizedDescription)")
        }
    }

    private func resolveDimensions(quality: String) -> (Int, Int) {
        do {
            let bounds = UIScreen.main.nativeBounds
            let nativeW = max(Int(bounds.width), 360)
            let nativeH = max(Int(bounds.height), 360)
            let maxLongEdge: Int
            switch quality {
            case "480p": maxLongEdge = 854
            case "1080p": maxLongEdge = 1920
            case "source": maxLongEdge = max(nativeW, nativeH)
            default: maxLongEdge = 1280
            }
            let currentLong = max(nativeW, nativeH)
            let scale = currentLong > maxLongEdge ? Double(maxLongEdge) / Double(currentLong) : 1.0
            let w = max(320, (Int(Double(nativeW) * scale) / 2) * 2)
            let h = max(320, (Int(Double(nativeH) * scale) / 2) * 2)
            return (w, h)
        } catch {
            return (720, 1280)
        }
    }

    private func configureAssetWriter(
        fileURL: URL,
        width: Int,
        height: Int,
        bitrate: Int,
        includeAppAudio: Bool,
        includeMic: Bool
    ) throws {
        do {
            if FileManager.default.fileExists(atPath: fileURL.path) {
                try FileManager.default.removeItem(at: fileURL)
            }

            let writer = try AVAssetWriter(outputURL: fileURL, fileType: .mp4)
            let videoSettings: [String: Any] = [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: width,
                AVVideoHeightKey: height,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: bitrate,
                    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel
                ]
            ]
            let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
            vInput.expectsMediaDataInRealTime = true
            guard writer.canAdd(vInput) else {
                throw RecorderNativeError.writerSetupFailed("Cannot attach video input to AVAssetWriter")
            }
            writer.add(vInput)

            let audioSettings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVNumberOfChannelsKey: 2,
                AVSampleRateKey: 44_100,
                AVEncoderBitRateKey: 128_000
            ]

            var appIn: AVAssetWriterInput?
            if includeAppAudio {
                let candidate = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
                candidate.expectsMediaDataInRealTime = true
                if writer.canAdd(candidate) {
                    writer.add(candidate)
                    appIn = candidate
                }
            }

            var micIn: AVAssetWriterInput?
            if includeMic {
                let candidate = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
                candidate.expectsMediaDataInRealTime = true
                if writer.canAdd(candidate) {
                    writer.add(candidate)
                    micIn = candidate
                }
            }

            self.assetWriter = writer
            self.videoInput = vInput
            self.appAudioInput = appIn
            self.micAudioInput = micIn
            self.outputURL = fileURL
            self.targetWidth = width
            self.targetHeight = height
            self.sessionStarted = false
        } catch {
            resetWriterState(deleteOutput: true)
            throw error
        }
    }

    private func appendSampleBuffer(_ sampleBuffer: CMSampleBuffer, type: RPSampleBufferType) {
        writerQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                guard !self.isPaused,
                      let writer = self.assetWriter,
                      CMSampleBufferDataIsReady(sampleBuffer) else {
                    return
                }

                if writer.status == .unknown {
                    guard writer.startWriting() else {
                        throw writer.error ?? RecorderNativeError.writerSetupFailed("AVAssetWriter failed to start writing")
                    }
                    let startTime = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
                    writer.startSession(atSourceTime: startTime)
                    self.sessionStarted = true
                }

                guard writer.status == .writing, self.sessionStarted else {
                    return
                }

                switch type {
                case .video:
                    if let input = self.videoInput, input.isReadyForMoreMediaData {
                        input.append(sampleBuffer)
                    }
                case .audioApp:
                    if let input = self.appAudioInput, input.isReadyForMoreMediaData {
                        input.append(sampleBuffer)
                    }
                case .audioMic:
                    if let input = self.micAudioInput, input.isReadyForMoreMediaData {
                        input.append(sampleBuffer)
                    }
                @unknown default:
                    break
                }
            } catch {
                self.emitError(code: "ENCODING_FAILED", message: error.localizedDescription)
            }
        }
    }

    private func resetWriterState(deleteOutput: Bool) {
        do {
            if deleteOutput, let url = outputURL, FileManager.default.fileExists(atPath: url.path) {
                try? FileManager.default.removeItem(at: url)
            }
            assetWriter = nil
            videoInput = nil
            appAudioInput = nil
            micAudioInput = nil
            outputURL = nil
            sessionStarted = false
            isPaused = false
            pausedAtMs = nil
            accumulatedPausedMs = 0
            startedAtMs = 0
        } catch {
            CAPLog.print("[ScreenRecorder] resetWriterState error: \(error.localizedDescription)")
        }
    }

    @objc func isSupported(_ call: CAPPluginCall) {
        do {
            let recorder = RPScreenRecorder.shared()
            call.resolve([
                "supported": recorder.isAvailable,
                "platform": platform,
                "supportsMultiScreenSelection": false,
                "supportsSystemAudio": true,
                "supportsMicrophone": true,
                "supportsPauseResume": true
            ])
        } catch {
            call.reject("Failed to check support: \(error.localizedDescription)", "INTERNAL_ERROR", error)
        }
    }

    @objc override public func checkPermissions(_ call: CAPPluginCall) {
        do {
            let micState: String
            switch AVAudioSession.sharedInstance().recordPermission {
            case .granted: micState = "granted"
            case .denied: micState = "denied"
            default: micState = "prompt"
            }
            call.resolve([
                "screen": "prompt",
                "microphone": micState
            ])
        } catch {
            call.reject("Failed to check permissions: \(error.localizedDescription)", "PERMISSION_DENIED", error)
        }
    }

    @objc override public func requestPermissions(_ call: CAPPluginCall) {
        do {
            let needMic = call.getBool("mic") ?? false
            if !needMic {
                checkPermissions(call)
                return
            }
            AVAudioSession.sharedInstance().requestRecordPermission { granted in
                DispatchQueue.main.async {
                    call.resolve([
                        "screen": "prompt",
                        "microphone": granted ? "granted" : "denied"
                    ])
                }
            }
        } catch {
            call.reject("Failed to request permissions: \(error.localizedDescription)", "PERMISSION_DENIED", error)
        }
    }

    @objc func listSources(_ call: CAPPluginCall) {
        do {
            call.resolve([
                "sources": [],
                "usesNativePicker": true
            ])
        } catch {
            call.reject("Failed to list sources: \(error.localizedDescription)", "INTERNAL_ERROR", error)
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        do {
            guard state == "idle" else {
                call.reject("Recording is already in progress", "ALREADY_RECORDING")
                return
            }

            let recorder = RPScreenRecorder.shared()
            guard recorder.isAvailable else {
                call.reject("ReplayKit screen recorder is unavailable", "UNSUPPORTED")
                return
            }

            let quality = call.getString("quality") ?? "720p"
            let includeAudio = call.getBool("audio") ?? true
            let includeMic = call.getBool("mic") ?? false
            let defaultBitrate: Int = (quality == "480p") ? 1_200_000 : (quality == "1080p" ? 5_000_000 : 2_500_000)
            let bitrate = max(500_000, call.getInt("videoBitsPerSecond") ?? defaultBitrate)
            let (width, height) = resolveDimensions(quality: quality)

            let rawName = call.getString("fileName") ?? "screen_\(Int(Date().timeIntervalSince1970 * 1000))"
            let safeName = rawName.replacingOccurrences(of: "[^a-zA-Z0-9._-]", with: "_", options: .regularExpression)
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("screen_recordings", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let fileURL = dir.appendingPathComponent("\(safeName).mp4")

            try configureAssetWriter(
                fileURL: fileURL,
                width: width,
                height: height,
                bitrate: bitrate,
                includeAppAudio: includeAudio,
                includeMic: includeMic
            )

            recorder.isMicrophoneEnabled = includeMic
            emitStateChange("starting")

            recorder.startCapture(handler: { [weak self] sampleBuffer, bufferType, captureError in
                if let captureError = captureError {
                    self?.emitError(code: "CAPTURE_FAILED", message: captureError.localizedDescription)
                    return
                }
                self?.appendSampleBuffer(sampleBuffer, type: bufferType)
            }, completionHandler: { [weak self] startError in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    do {
                        if let startError = startError {
                            self.resetWriterState(deleteOutput: true)
                            self.emitStateChange("idle")
                            let code = (startError as NSError).code == RPRecordingErrorCode.userDeclined.rawValue
                                ? "USER_CANCELLED"
                                : "CAPTURE_FAILED"
                            self.emitError(code: code, message: startError.localizedDescription)
                            call.reject(startError.localizedDescription, code, startError)
                            return
                        }

                        self.startedAtMs = Date().timeIntervalSince1970 * 1000.0
                        self.emitStateChange("recording")
                        call.resolve([
                            "state": "recording",
                            "startedAt": Int64(self.startedAtMs),
                            "mimeType": "video/mp4",
                            "platform": self.platform
                        ])
                    } catch {
                        self.resetWriterState(deleteOutput: true)
                        self.emitStateChange("idle")
                        call.reject("Start completion failed: \(error.localizedDescription)", "CAPTURE_FAILED", error)
                    }
                }
            })
        } catch {
            resetWriterState(deleteOutput: true)
            emitStateChange("idle")
            emitError(code: "CAPTURE_FAILED", message: error.localizedDescription)
            call.reject("Failed to start screen recording: \(error.localizedDescription)", "CAPTURE_FAILED", error)
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        do {
            guard state == "recording" else {
                call.reject("Cannot pause when not recording", "NOT_RECORDING")
                return
            }
            isPaused = true
            pausedAtMs = Date().timeIntervalSince1970 * 1000.0
            emitStateChange("paused")
            call.resolve([
                "state": "paused",
                "durationMs": computeDurationMs(),
                "platform": platform
            ])
        } catch {
            call.reject("Failed to pause recording: \(error.localizedDescription)", "CAPTURE_FAILED", error)
        }
    }

    @objc func resume(_ call: CAPPluginCall) {
        do {
            guard state == "paused" else {
                call.reject("Cannot resume when not paused", "NOT_RECORDING")
                return
            }
            if let pausedAt = pausedAtMs {
                accumulatedPausedMs += max(0, (Date().timeIntervalSince1970 * 1000.0) - pausedAt)
            }
            pausedAtMs = nil
            isPaused = false
            emitStateChange("recording")
            call.resolve([
                "state": "recording",
                "durationMs": computeDurationMs(),
                "platform": platform
            ])
        } catch {
            call.reject("Failed to resume recording: \(error.localizedDescription)", "CAPTURE_FAILED", error)
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        do {
            guard state == "recording" || state == "paused" else {
                call.reject("No active screen recording to stop", "NOT_RECORDING")
                return
            }

            let durationMs = computeDurationMs()
            let recordedURL = outputURL
            let recordedW = targetWidth
            let recordedH = targetHeight
            emitStateChange("stopping")

            RPScreenRecorder.shared().stopCapture { [weak self] stopError in
                guard let self = self else { return }
                self.writerQueue.async {
                    do {
                        if let stopError = stopError {
                            throw stopError
                        }

                        self.videoInput?.markAsFinished()
                        self.appAudioInput?.markAsFinished()
                        self.micAudioInput?.markAsFinished()

                        guard let writer = self.assetWriter, let finalURL = recordedURL else {
                            throw RecorderNativeError.outputMissing("AssetWriter or output file missing")
                        }

                        writer.finishWriting {
                            DispatchQueue.main.async {
                                do {
                                    if writer.status == .failed {
                                        throw writer.error ?? RecorderNativeError.writerSetupFailed("AVAssetWriter failed to finalize file")
                                    }
                                    let attrs = try FileManager.default.attributesOfItem(atPath: finalURL.path)
                                    let sizeBytes = (attrs[.size] as? NSNumber)?.intValue ?? 0
                                    self.resetWriterState(deleteOutput: false)
                                    self.emitStateChange("idle")
                                    call.resolve([
                                        "filePath": finalURL.path,
                                        "mimeType": "video/mp4",
                                        "durationMs": durationMs,
                                        "sizeBytes": sizeBytes,
                                        "width": recordedW,
                                        "height": recordedH,
                                        "platform": self.platform
                                    ])
                                } catch {
                                    self.resetWriterState(deleteOutput: false)
                                    self.emitStateChange("idle")
                                    self.emitError(code: "ENCODING_FAILED", message: error.localizedDescription)
                                    call.reject("Failed to finalize video: \(error.localizedDescription)", "ENCODING_FAILED", error)
                                }
                            }
                        }
                    } catch {
                        DispatchQueue.main.async {
                            self.resetWriterState(deleteOutput: false)
                            self.emitStateChange("idle")
                            self.emitError(code: "ENCODING_FAILED", message: error.localizedDescription)
                            call.reject("Failed to stop recording: \(error.localizedDescription)", "ENCODING_FAILED", error)
                        }
                    }
                }
            }
        } catch {
            resetWriterState(deleteOutput: false)
            emitStateChange("idle")
            call.reject("Stop threw error: \(error.localizedDescription)", "ENCODING_FAILED", error)
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        do {
            let wasActive = (state == "recording" || state == "paused" || state == "starting")
            if wasActive {
                RPScreenRecorder.shared().stopCapture { _ in }
                assetWriter?.cancelWriting()
            }
            resetWriterState(deleteOutput: true)
            emitStateChange("idle")
            call.resolve(["cancelled": wasActive])
        } catch {
            resetWriterState(deleteOutput: true)
            emitStateChange("idle")
            call.reject("Failed to cancel recording: \(error.localizedDescription)", "INTERNAL_ERROR", error)
        }
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        do {
            call.resolve([
                "state": state,
                "durationMs": computeDurationMs(),
                "platform": platform
            ])
        } catch {
            call.reject("Failed to get status: \(error.localizedDescription)", "INTERNAL_ERROR", error)
        }
    }
}
