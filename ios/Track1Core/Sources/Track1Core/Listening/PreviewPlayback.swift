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
@MainActor
@Observable
public final class PreviewPlaybackModel {
	public let link: PreviewLink
	public private(set) var state: PreviewPlaybackState = .idle

	private let engine: any PreviewEngine
	private let autoplay: Bool
	@ObservationIgnored private var hasStarted = false

	public init(link: PreviewLink, engine: any PreviewEngine, autoplay: Bool = true) {
		self.link = link
		self.engine = engine
		self.autoplay = autoplay
	}

	/// load(link.url), then consumes `events` until the task is cancelled.
	public func start() async {
		guard !hasStarted else { return }
		hasStarted = true
		state = .loading
		let events = engine.events
		engine.load(link.url)
		// The loop runs in its own task so cancelling `start()` ends it without relying on the engine finishing
		// its stream.
		let loop = Task { [self] in
			for await event in events {
				handle(event)
			}
		}
		await withTaskCancellationHandler {
			await loop.value
		} onCancel: {
			loop.cancel()
		}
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

	/// Accessibility label of the cover control for `state`; nil when no control is drawn.
	public static func controlLabel(for state: PreviewPlaybackState) -> String? {
		state.controlLabel
	}

	private func handle(_ event: PreviewEngineEvent) {
		switch event {
		case .readyToPlay:
			guard state == .loading else { return }
			if autoplay, !engine.isOtherAudioPlaying {
				engine.play()
				state = .playing
			} else {
				state = .paused
			}
		case .didPlayToEnd:
			if state == .playing { state = .ended }
		case .interrupted:
			guard state == .playing else { return }
			engine.pause()
			state = .paused
		case .failed:
			// Failure handling lands with the next slice (TRA-860).
			break
		}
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
