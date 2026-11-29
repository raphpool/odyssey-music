import AVFoundation
import Foundation
import Track1Core

/// The real audio boundary of the excerpt: one `AVPlayer` streaming one validated URL.
///
/// Why the session is `.playback` + `.mixWithOthers`, activated in `play()`: 2026-11-29, product decision
/// (Raphael): the excerpt plays even with the silent switch on. `.ambient` was the first choice, and it is
/// muted by that switch: a tap on the cover then showed "playing" over silence. `.mixWithOthers` keeps the
/// rule that matters: the excerpt mixes with the reader's own music, it never interrupts or ducks it, and
/// it still does not autoplay over another app (`isOtherAudioPlaying`, read by the model). The session is
/// claimed when there is sound, not before (plan D4). No background audio: the app declares no
/// `UIBackgroundModes`, and the model pauses the excerpt when the scene leaves `.active`.
///
/// AVFoundation calls back off the main actor (KVO, notifications). Every callback below is `@Sendable`,
/// reads the plain values it needs, and hops to the main actor before touching the engine; a closure that
/// inherited the main-actor isolation of its creator would trap at the first off-main call under Swift 6.
@MainActor
final class AVPreviewEngine: PreviewEngine {
	static let category: AVAudioSession.Category = .playback
	/// Never `.duckOthers` or `.interruptSpokenAudioAndMixWithOthers`: those lower or stop the reader's audio.
	static let options: AVAudioSession.CategoryOptions = .mixWithOthers

	let events: AsyncStream<PreviewEngineEvent>

	var isOtherAudioPlaying: Bool { AVAudioSession.sharedInstance().isOtherAudioPlaying }

	private let continuation: AsyncStream<PreviewEngineEvent>.Continuation
	private let itemFactory: @MainActor (URL) -> AVPlayerItem
	/// Created by the first accepted `load`, so that a refused URL never touches AVPlayer.
	private var player: AVPlayer?
	private var statusObservation: NSKeyValueObservation?
	private var observers: [any NSObjectProtocol] = []
	/// Bumped whenever the item is released: a callback of a previous item carries an older value and is
	/// dropped.
	private var generation = 0
	private var hasEnded = false
	private var isSessionActive = false

	/// `itemFactory` is the seam the tests use to prove that a refused URL never builds an item.
	init(itemFactory: @escaping @MainActor (URL) -> AVPlayerItem = { AVPlayerItem(url: $0) }) {
		let (events, continuation) = AsyncStream.makeStream(of: PreviewEngineEvent.self)
		self.events = events
		self.continuation = continuation
		self.itemFactory = itemFactory
	}

	/// A URL that `URLValidation.previewAssetURL` rejects emits `.failed` and builds nothing.
	func load(_ url: URL) {
		guard let accepted = URLValidation.previewAssetURL(from: url.absoluteString) else {
			continuation.yield(.failed)
			return
		}
		releaseItem()
		hasEnded = false
		let item = itemFactory(accepted)
		observe(item)
		let player = player ?? AVPlayer()
		// The default for AVPlayer, set anyway: the item must stay current at its end so that `play()` can
		// seek back to the start.
		player.actionAtItemEnd = .pause
		self.player = player
		player.replaceCurrentItem(with: item)
	}

	func play() {
		guard let player, player.currentItem != nil else { return }
		guard activateSession() else {
			// The session refuses to start (a call, Siri, another app holding it): that is an interruption, not
			// a broken excerpt. The model pauses and keeps its control, so a later tap can try again; `.failed`
			// would remove the control for good.
			continuation.yield(.interrupted)
			return
		}
		if hasEnded {
			hasEnded = false
			player.seek(to: .zero)
		}
		player.play()
	}

	func pause() {
		player?.pause()
	}

	func stop() {
		releaseItem()
		player?.pause()
		player?.replaceCurrentItem(with: nil)
		player = nil
		hasEnded = false
		// Only a session this engine activated is deactivated: the first `stop()` of a clip that never played
		// leaves the shared session (and the other apps) alone.
		guard isSessionActive else { return }
		// The flag stays set when deactivation fails (the session can still be draining), so that the next
		// `stop()` tries again. The model has no use for the error itself.
		do {
			try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
			isSessionActive = false
		} catch {
			// Left set on purpose, see above.
		}
	}

	private func activateSession() -> Bool {
		let session = AVAudioSession.sharedInstance()
		do {
			try session.setCategory(Self.category, options: Self.options)
			try session.setActive(true)
			isSessionActive = true
			return true
		} catch {
			return false
		}
	}

	private func observe(_ item: AVPlayerItem) {
		let current = generation
		statusObservation = item.observe(\.status, options: [.new]) { @Sendable [weak self] item, _ in
			let status = item.status
			Task { @MainActor [weak self] in self?.itemStatusChanged(status, generation: current) }
		}
		let center = NotificationCenter.default
		let didPlayToEnd = center.addObserver(
			forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: nil
		) { @Sendable [weak self] _ in
			Task { @MainActor [weak self] in self?.itemDidPlayToEnd(generation: current) }
		}
		let session = AVAudioSession.sharedInstance()
		let interruption = center.addObserver(
			forName: AVAudioSession.interruptionNotification, object: session, queue: nil
		) { @Sendable [weak self] notification in
			let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
			Task { @MainActor [weak self] in self?.sessionInterrupted(rawType: rawType, generation: current) }
		}
		// A stream that dies mid-way (the network drops) does not always flip `status`; without this the cover
		// would keep showing a playing excerpt that makes no sound.
		let didFailToPlayToEnd = center.addObserver(
			forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: nil
		) { @Sendable [weak self] _ in
			Task { @MainActor [weak self] in self?.itemDidFailToPlayToEnd(generation: current) }
		}
		observers = [didPlayToEnd, interruption, didFailToPlayToEnd]
	}

	private func releaseItem() {
		generation += 1
		statusObservation = nil
		for observer in observers { NotificationCenter.default.removeObserver(observer) }
		observers = []
	}

	private func itemStatusChanged(_ status: AVPlayerItem.Status, generation: Int) {
		guard generation == self.generation else { return }
		switch status {
		case .readyToPlay: continuation.yield(.readyToPlay)
		case .failed: continuation.yield(.failed)
		case .unknown: break
		@unknown default: break
		}
	}

	private func itemDidPlayToEnd(generation: Int) {
		guard generation == self.generation else { return }
		hasEnded = true
		continuation.yield(.didPlayToEnd)
	}

	private func itemDidFailToPlayToEnd(generation: Int) {
		guard generation == self.generation else { return }
		continuation.yield(.failed)
	}

	/// Only the start of an interruption is reported: the excerpt never resumes by itself, a tap does.
	private func sessionInterrupted(rawType: UInt?, generation: Int) {
		guard generation == self.generation, rawType == AVAudioSession.InterruptionType.began.rawValue else {
			return
		}
		continuation.yield(.interrupted)
	}
}
