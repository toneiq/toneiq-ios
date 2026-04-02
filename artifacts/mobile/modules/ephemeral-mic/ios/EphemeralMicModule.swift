import AVFoundation
import ExpoModulesCore

/**
 * EphemeralMicModule — AVAudioEngine-based in-memory PCM microphone capture.
 *
 * Uses AVAudioEngine.inputNode.installTap() to receive raw PCM frames in memory.
 * No files are written at any point. No AVAudioRecorder is used.
 * No AsyncStorage, no disk, no DB — purely ephemeral in-RAM operation.
 *
 * PCM frames are accumulated in [Float] and emitted to JS as base64 every
 * chunkInterval seconds via the "onAudioChunk" event.
 *
 * Permission: AVAudioSession.requestRecordPermission — compatible with all iOS versions.
 * (AVAudioApplication.requestRecordPermission requires iOS 17+ and is not used.)
 *
 * Listener cleanup: listeners are managed by ExpoModulesCore and do not leak.
 * The JS bridge (index.ts) stores subscriptions and removes them on stopCapture().
 */
public class EphemeralMicModule: Module {
  private var audioEngine: AVAudioEngine?
  private var accumulatedSamples: [Float] = []
  private var chunkTimer: Timer?
  private var isCapturing = false
  private var sessionId: String = ""
  private var sequenceNumber: Int = 0
  private let lock = NSLock()

  private let chunkInterval: TimeInterval = 2.0

  public func definition() -> ModuleDefinition {
    Name("EphemeralMic")

    Events("onAudioChunk", "onMeteringUpdate", "onError", "onStatusChange")

    AsyncFunction("requestPermission") { (promise: Promise) in
      AVAudioSession.sharedInstance().requestRecordPermission { granted in
        promise.resolve(granted)
      }
    }

    AsyncFunction("startCapture") { (promise: Promise) in
      guard !self.isCapturing else {
        promise.resolve(false)
        return
      }

      let session = AVAudioSession.sharedInstance()
      do {
        try session.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetooth])
        try session.setActive(true)
      } catch {
        self.sendEvent("onError", ["message": "AVAudioSession setup failed: \(error.localizedDescription)"])
        promise.resolve(false)
        return
      }

      let engine = AVAudioEngine()
      self.audioEngine = engine
      let inputNode = engine.inputNode
      let format = inputNode.outputFormat(forBus: 0)

      self.isCapturing = true
      self.accumulatedSamples = []
      self.sessionId = "\(Int(Date().timeIntervalSince1970 * 1000))"
      self.sequenceNumber = 0

      self.sendEvent("onStatusChange", ["status": "listening"])

      inputNode.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
        guard let self = self, self.isCapturing else { return }
        guard let channelData = buffer.floatChannelData?[0] else { return }
        let frameCount = Int(buffer.frameLength)

        let samples = Array(UnsafeBufferPointer(start: channelData, count: frameCount))

        self.lock.lock()
        self.accumulatedSamples.append(contentsOf: samples)
        self.lock.unlock()

        let rms = sqrt(samples.map { $0 * $0 }.reduce(0, +) / Float(frameCount))
        let db = 20.0 * log10(max(rms, 1e-7))
        self.sendEvent("onMeteringUpdate", ["db": db])
      }

      do {
        try engine.start()
      } catch {
        self.isCapturing = false
        self.audioEngine = nil
        self.sendEvent("onError", ["message": "AVAudioEngine start failed: \(error.localizedDescription)"])
        promise.resolve(false)
        return
      }

      self.sendEvent("onStatusChange", ["status": "streaming"])

      DispatchQueue.main.async {
        self.chunkTimer = Timer.scheduledTimer(
          withTimeInterval: self.chunkInterval,
          repeats: true
        ) { [weak self] _ in
          self?.flushChunk(format: format)
        }
      }

      promise.resolve(true)
    }

    AsyncFunction("stopCapture") { (promise: Promise) in
      self.teardown()
      promise.resolve(true)
    }
  }

  private func flushChunk(format: AVAudioFormat) {
    lock.lock()
    let samples = accumulatedSamples
    accumulatedSamples = []
    lock.unlock()

    guard !samples.isEmpty else { return }

    let sampleRate = format.sampleRate
    let durationMs = Double(samples.count) / sampleRate * 1000.0

    let data = samples.withUnsafeBytes { Data($0) }
    let base64 = data.base64EncodedString()

    sendEvent("onAudioChunk", [
      "sessionId": sessionId,
      "sequenceNumber": sequenceNumber,
      "base64Pcm": base64,
      "sampleRate": Int(sampleRate),
      "channels": Int(format.channelCount),
      "encoding": "pcm_f32le",
      "durationMs": durationMs,
      "timestamp": Int(Date().timeIntervalSince1970 * 1000)
    ])

    sequenceNumber += 1
  }

  private func teardown() {
    chunkTimer?.invalidate()
    chunkTimer = nil
    isCapturing = false

    // Capture sampleRate before stopping the engine, while the format is still valid
    let capturedSampleRate = audioEngine?.inputNode.outputFormat(forBus: 0).sampleRate ?? 44100.0

    if let engine = audioEngine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    audioEngine = nil

    lock.lock()
    let remaining = accumulatedSamples
    accumulatedSamples = []
    lock.unlock()

    // Emit any samples that were accumulated since the last periodic flush
    if !remaining.isEmpty {
      sendEvent("onAudioChunk", [
        "sessionId": sessionId,
        "sequenceNumber": sequenceNumber,
        "base64Pcm": remaining.withUnsafeBytes { Data($0) }.base64EncodedString(),
        "sampleRate": Int(capturedSampleRate),
        "channels": 1,
        "encoding": "pcm_f32le",
        "durationMs": Double(remaining.count) / capturedSampleRate * 1000.0,
        "timestamp": Int(Date().timeIntervalSince1970 * 1000)
      ])
      sequenceNumber += 1
    }

    do {
      try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    } catch {}

    sendEvent("onStatusChange", ["status": "idle"])
  }
}
