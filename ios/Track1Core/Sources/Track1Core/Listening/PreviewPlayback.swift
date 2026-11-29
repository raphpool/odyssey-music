import Foundation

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

extension PreviewLink {
	/// "Extrait avec l’aimable autorisation d’iTunes" (plan D5, Q7).
	public static let attributionLabel = "Extrait avec l’aimable autorisation d’iTunes"

	/// "<attributionLabel>. Écouter <trackName> sur Apple Music" — the attribution line's accessibility label.
	public var attributionAccessibilityLabel: String {
		"\(Self.attributionLabel). Écouter \(trackName) sur Apple Music"
	}
}
