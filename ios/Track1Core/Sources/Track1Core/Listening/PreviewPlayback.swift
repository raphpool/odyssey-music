import Foundation
import Observation

public enum PreviewPlaybackState: String, Equatable, Sendable {
	case idle, loading, playing, paused, ended, failed
}

public enum PreviewEngineEvent: Equatable, Sendable {
	case readyToPlay, didPlayToEnd, failed, interrupted
}

/// The audio boundary. Main-actor: AVPlayer callbacks hop to the main actor before emitting.
@MainActor
public protocol PreviewEngine: AnyObject {
	/// Read once, when autoplay is decided (D4).
	var isOtherAudioPlaying: Bool { get }
	var events: AsyncStream<PreviewEngineEvent> { get }
	func load(_ url: URL)
	/// From the current position; after `didPlayToEnd`, from the start.
	func play()
	func pause()
	/// Releases the item and deactivates the session. Idempotent.
	func stop()
}

extension PreviewPlaybackState {
	/// Accessibility label of the cover control (French): "Lire l’extrait" / "Mettre l’extrait en pause"; nil
	/// when no control is drawn.
	public var controlLabel: String? {
		switch self {
		case .playing: "Mettre l’extrait en pause"
		case .paused, .ended: "Lire l’extrait"
		case .idle, .loading, .failed: nil
		}
	}
}

/// Drives one excerpt through a `PreviewEngine`. Pure state machine: every transition is a function of the
/// current state and one input (engine event or view call), so `swift test` proves it without AVFoundation.
///
/// The excerpt never overlaps other sound: it autoplays only if another app is not playing, and the autoplay
/// is cancelled when the scene leaves `.active` or the engine is interrupted while still loading. The reader
/// can always start it with a tap.
@MainActor
@Observable
public final class PreviewPlaybackModel {
	public let link: PreviewLink
	public private(set) var state: PreviewPlaybackState = .idle

	private let engine: any PreviewEngine
	/// Cleared when the scene leaves `.active` while loading: the excerpt must then wait for a tap.
	@ObservationIgnored private var mayAutoplay: Bool
	@ObservationIgnored private var hasStarted = false
	@ObservationIgnored private var isStopped = false
	@ObservationIgnored private var isEngineReleased = false
	@ObservationIgnored private var loop: Task<Void, Never>?

	public init(link: PreviewLink, engine: any PreviewEngine, autoplay: Bool = true) {
		self.link = link
		self.engine = engine
		self.mayAutoplay = autoplay
	}

	/// load(link.url), then consumes `events` until stop(), the task is cancelled or the engine ends its stream.
	public func start() async {
		guard !hasStarted, !isStopped else { return }
		hasStarted = true
		state = .loading
		let events = engine.events
		engine.load(link.url)
		// The loop runs in its own task so `stop()` ends it without relying on the engine finishing its stream.
		let loop = Task { [self] in
			for await event in events {
				handle(event)
			}
		}
		self.loop = loop
		await withTaskCancellationHandler {
			await loop.value
		} onCancel: {
			loop.cancel()
		}
		// The player left (cancellation) or the engine ended its stream: release the engine unless it already
		// failed. A no-op after `stop()`.
		if state != .failed { stop() }
	}

	/// playing → pause(); paused/ended → play(); idle/loading/failed → nothing.
	public func toggle() {
		switch state {
		case .playing:
			engine.pause()
			state = .paused
		case .paused, .ended:
			engine.play()
			state = .playing
		case .idle, .loading, .failed:
			break
		}
	}

	/// Scene left `.active` (D4): playing → pause(); loading → no autoplay on the next readyToPlay; nothing else
	/// changes.
	public func sceneBecameInactive() {
		switch state {
		case .playing:
			engine.pause()
			state = .paused
		case .loading:
			mayAutoplay = false
		case .idle, .paused, .ended, .failed:
			break
		}
	}

	/// View gone: stop() on the engine, state .idle, event loop ends.
	public func stop() {
		guard !isStopped else { return }
		isStopped = true
		loop?.cancel()
		loop = nil
		releaseEngine()
		state = .idle
	}

	/// Accessibility label of the cover control for `state`; nil when no control is drawn.
	public static func controlLabel(for state: PreviewPlaybackState) -> String? {
		state.controlLabel
	}

	private func handle(_ event: PreviewEngineEvent) {
		// After stop() the state is `.idle`: a late `failed` must not turn it into `.failed`.
		guard !isStopped else { return }
		switch event {
		case .readyToPlay:
			guard state == .loading else { return }
			if mayAutoplay, !engine.isOtherAudioPlaying {
				engine.play()
				state = .playing
			} else {
				state = .paused
			}
		case .didPlayToEnd:
			if state == .playing { state = .ended }
		case .interrupted:
			// A call or Siri started while loading: the excerpt must not start over it, a tap still can.
			if state == .loading { mayAutoplay = false }
			guard state == .playing else { return }
			engine.pause()
			state = .paused
		case .failed:
			// Silence on failure: the engine is released and the control disappears.
			loop?.cancel()
			loop = nil
			releaseEngine()
			state = .failed
		}
	}

	/// One `stop()` command per model, whether it comes from a failure, the view or a cancelled task.
	private func releaseEngine() {
		guard !isEngineReleased else { return }
		isEngineReleased = true
		engine.stop()
	}
}

extension PreviewLink {
	/// "Extrait avec l’aimable autorisation d’iTunes" (plan D5, Q7).
	public static let attributionLabel = "Extrait avec l’aimable autorisation d’iTunes"

	/// "<attributionLabel>. Écouter <trackName> sur Apple Music" — the attribution line's accessibility label.
	public var attributionAccessibilityLabel: String {
		"\(Self.attributionLabel). Écouter \(trackName) sur Apple Music"
	}
}
