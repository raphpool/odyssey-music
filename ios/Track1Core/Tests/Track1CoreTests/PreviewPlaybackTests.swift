import XCTest

@testable import Track1Core

@MainActor
final class PreviewPlaybackTests: XCTestCase {
	private let url = "https://audio-ssl.itunes.apple.com/a/b.m4a"

	// MARK: - Loading and autoplay

	func testStartLoadsFirstAndWaitsInLoading() async throws {
		let (model, engine, task) = try await Self.started()
		XCTAssertEqual(engine.commands, ["load \(url)"])
		XCTAssertEqual(model.state, .loading)
		await Self.finish(task)
	}

	func testReadyToPlayAutoplaysWhenNothingElseIsPlaying() async throws {
		let (model, engine, task) = try await Self.started()
		engine.emit(.readyToPlay)
		await Self.waitUntil { model.state == .playing }
		XCTAssertEqual(engine.commands, ["load \(url)", "play"])
		await Self.finish(task)
	}

	func testReadyToPlayStaysPausedWhenAnotherAppIsPlaying() async throws {
		let engine = FakePreviewEngine()
		engine.isOtherAudioPlaying = true
		let (model, task) = try await Self.startedWith(engine)
		engine.emit(.readyToPlay)
		await Self.waitUntil { model.state == .paused }
		XCTAssertEqual(engine.commands, ["load \(url)"])
		await Self.finish(task)
	}

	func testReadyToPlayStaysPausedWithoutAutoplay() async throws {
		let (model, engine, task) = try await Self.started(autoplay: false)
		engine.emit(.readyToPlay)
		await Self.waitUntil { model.state == .paused }
		XCTAssertEqual(engine.commands, ["load \(url)"])
		await Self.finish(task)
	}

	// MARK: - End of the excerpt

	func testDidPlayToEndEndsWithoutCommandAndToggleReplays() async throws {
		let (model, engine, task) = try await Self.playing()
		engine.emit(.didPlayToEnd)
		await Self.waitUntil { model.state == .ended }
		XCTAssertEqual(engine.commands, ["load \(url)", "play"])
		model.toggle()
		XCTAssertEqual(model.state, .playing)
		XCTAssertEqual(engine.commands, ["load \(url)", "play", "play"])
		await Self.finish(task)
	}

	// MARK: - toggle

	func testToggleAlternatesBetweenPlayingAndPaused() async throws {
		let (model, engine, task) = try await Self.playing()
		model.toggle()
		XCTAssertEqual(model.state, .paused)
		XCTAssertEqual(engine.commands.last, "pause")
		model.toggle()
		XCTAssertEqual(model.state, .playing)
		XCTAssertEqual(engine.commands, ["load \(url)", "play", "pause", "play"])
		await Self.finish(task)
	}

	func testToggleDoesNothingWhileLoading() async throws {
		let (model, engine, task) = try await Self.started()
		model.toggle()
		XCTAssertEqual(model.state, .loading)
		XCTAssertEqual(engine.commands, ["load \(url)"])
		await Self.finish(task)
	}

	func testToggleDoesNothingBeforeStart() throws {
		let engine = FakePreviewEngine()
		let model = PreviewPlaybackModel(link: try Self.link(), engine: engine)
		model.toggle()
		XCTAssertEqual(model.state, .idle)
		XCTAssertEqual(engine.commands, [])
	}

	// MARK: - Interruption

	func testInterruptionPausesWhilePlaying() async throws {
		let (model, engine, task) = try await Self.playing()
		engine.emit(.interrupted)
		await Self.waitUntil { model.state == .paused }
		XCTAssertEqual(engine.commands, ["load \(url)", "play", "pause"])
		await Self.finish(task)
	}

	func testInterruptionWhileLoadingCancelsTheAutoplay() async throws {
		let (model, engine, task) = try await Self.started()
		engine.emit(.interrupted)
		XCTAssertEqual(model.state, .loading)
		// Events are consumed in order: the interruption is handled before `readyToPlay`, which then pauses
		// instead of playing.
		engine.emit(.readyToPlay)
		await Self.waitUntil { model.state == .paused }
		XCTAssertEqual(engine.commands, ["load \(url)"])
		model.toggle()
		XCTAssertEqual(model.state, .playing)
		XCTAssertEqual(engine.commands, ["load \(url)", "play"])
		await Self.finish(task)
	}

	func testInterruptionWhilePausedSendsNoCommand() async throws {
		let (model, engine, task) = try await Self.paused()
		engine.emit(.interrupted)
		// Events are consumed in order: once the failure is seen, the interruption before it was handled, and
		// it left no `pause` command behind.
		engine.emit(.failed)
		await Self.waitUntil { model.state == .failed }
		XCTAssertEqual(engine.commands, ["load \(url)", "stop"])
		await task.value
	}

	// MARK: - start and cancellation

	func testStartIsOneShot() async throws {
		let (model, engine, task) = try await Self.started()
		await Task { await model.start() }.value
		XCTAssertEqual(engine.commands, ["load \(url)"])
		await Self.finish(task)
	}

	func testCancellingTheStartTaskEndsTheLoop() async throws {
		let (_, _, task) = try await Self.started()
		task.cancel()
		await task.value
	}

	// MARK: - Failure

	func testFailureStopsTheEngineFromEveryState() async throws {
		let setUps: [() async throws -> Started] = [
			{ try await Self.started() }, { try await Self.playing() }, { try await Self.paused() },
			{ try await Self.ended() },
		]
		for setUp in setUps {
			let (model, engine, task) = try await setUp()
			let before = engine.commands
			engine.emit(.failed)
			await Self.waitUntil { model.state == .failed }
			XCTAssertEqual(engine.commands, before + ["stop"])
			await task.value
		}
	}

	func testToggleDoesNothingAfterFailure() async throws {
		let (model, engine, task) = try await Self.started()
		engine.emit(.failed)
		await Self.waitUntil { model.state == .failed }
		model.toggle()
		XCTAssertEqual(model.state, .failed)
		XCTAssertEqual(engine.commands, ["load \(url)", "stop"])
		await task.value
	}

	func testEventsAfterFailureAreNotConsumed() async throws {
		let (model, engine, task) = try await Self.started()
		engine.emit(.failed)
		await Self.waitUntil { model.state == .failed }
		await task.value
		// What is observable from outside: `start()` returned and the stream has no consumer left, so it
		// refuses the event and the model never sees it. The handler is not reachable any other way.
		XCTAssertFalse(engine.emit(.readyToPlay))
		XCTAssertEqual(model.state, .failed)
		XCTAssertEqual(engine.commands, ["load \(url)", "stop"])
	}

	// MARK: - Scene

	func testSceneInactivePausesWhilePlaying() async throws {
		let (model, engine, task) = try await Self.playing()
		model.sceneBecameInactive()
		XCTAssertEqual(model.state, .paused)
		XCTAssertEqual(engine.commands, ["load \(url)", "play", "pause"])
		await Self.finish(task)
	}

	func testSceneInactiveWhileLoadingCancelsTheAutoplay() async throws {
		let (model, engine, task) = try await Self.started()
		model.sceneBecameInactive()
		XCTAssertEqual(model.state, .loading)
		engine.emit(.readyToPlay)
		await Self.waitUntil { model.state == .paused }
		XCTAssertEqual(engine.commands, ["load \(url)"])
		await Self.finish(task)
	}

	func testSceneInactiveWhilePausedChangesNothing() async throws {
		let (model, engine, task) = try await Self.paused()
		model.sceneBecameInactive()
		XCTAssertEqual(model.state, .paused)
		XCTAssertEqual(engine.commands, ["load \(url)"])
		await Self.finish(task)
	}

	// MARK: - stop and cancellation

	func testStopReleasesTheEngineAndEndsTheLoop() async throws {
		let (model, engine, task) = try await Self.playing()
		model.stop()
		XCTAssertEqual(model.state, .idle)
		XCTAssertEqual(engine.commands.last, "stop")
		// The fake never finishes its stream: `start()` must return because of `stop()` alone.
		await task.value
	}

	func testEventsAfterStopAreNotConsumed() async throws {
		let (model, engine, task) = try await Self.started()
		model.stop()
		await task.value
		// What is observable from outside: `start()` returned and the stream has no consumer left, so it
		// refuses the event and the model never sees it. The handler is not reachable any other way.
		XCTAssertFalse(engine.emit(.readyToPlay))
		XCTAssertEqual(model.state, .idle)
		XCTAssertEqual(engine.commands, ["load \(url)", "stop"])
	}

	func testEventsBufferedBeforeStopDoNotReviveTheExcerpt() async throws {
		let (model, engine, task) = try await Self.started()
		// Same main-actor turn: the loop has consumed none of them when `stop()` runs. Whether the cancelled
		// loop still delivers them or drops them, none may play the excerpt or move it out of `.idle`.
		engine.emit(.readyToPlay)
		engine.emit(.failed)
		model.stop()
		await task.value
		XCTAssertEqual(model.state, .idle)
		XCTAssertEqual(engine.commands, ["load \(url)", "stop"])
	}

	func testStopTwiceSendsOneCommand() async throws {
		let (model, engine, task) = try await Self.started()
		model.stop()
		model.stop()
		await task.value
		XCTAssertEqual(engine.commands.filter { $0 == "stop" }.count, 1)
	}

	func testStopAfterFailureDoesNotStopTheEngineAgain() async throws {
		let (model, engine, task) = try await Self.started()
		engine.emit(.failed)
		await Self.waitUntil { model.state == .failed }
		model.stop()
		await task.value
		XCTAssertEqual(engine.commands.filter { $0 == "stop" }.count, 1)
	}

	func testEngineEndingItsStreamStopsTheEngine() async throws {
		let (model, engine, task) = try await Self.playing()
		engine.finishEvents()
		await task.value
		XCTAssertEqual(model.state, .idle)
		XCTAssertEqual(engine.commands, ["load \(url)", "play", "stop"])
	}

	func testCancellingTheStartTaskStopsTheEngine() async throws {
		let (model, engine, task) = try await Self.started()
		task.cancel()
		await task.value
		await Self.waitUntil { engine.commands.last == "stop" }
		XCTAssertEqual(engine.commands, ["load \(url)", "stop"])
		XCTAssertEqual(model.state, .idle)
	}

	// MARK: - Labels

	func testControlLabels() {
		XCTAssertEqual(PreviewPlaybackState.playing.controlLabel, "Mettre l’extrait en pause")
		XCTAssertEqual(PreviewPlaybackState.paused.controlLabel, "Lire l’extrait")
		XCTAssertEqual(PreviewPlaybackState.ended.controlLabel, "Lire l’extrait")
		XCTAssertNil(PreviewPlaybackState.idle.controlLabel)
		XCTAssertNil(PreviewPlaybackState.loading.controlLabel)
		XCTAssertNil(PreviewPlaybackState.failed.controlLabel)
	}

	func testAttributionLabels() throws {
		XCTAssertEqual(PreviewLink.attributionLabel, "Extrait avec l’aimable autorisation d’iTunes")
		XCTAssertEqual(
			try Self.link().attributionAccessibilityLabel,
			"Extrait avec l’aimable autorisation d’iTunes. Écouter Windowlicker sur Apple Music")
	}

	func testModelControlLabelFollowsTheState() {
		let states: [PreviewPlaybackState] = [.idle, .loading, .playing, .paused, .ended, .failed]
		for state in states {
			XCTAssertEqual(PreviewPlaybackModel.controlLabel(for: state), state.controlLabel)
		}
		XCTAssertEqual(PreviewPlaybackModel.controlLabel(for: .playing), "Mettre l’extrait en pause")
	}

	// MARK: - Helpers

	private typealias Model = PreviewPlaybackModel
	private typealias StartTask = Task<Void, Never>
	private typealias Started = (Model, FakePreviewEngine, StartTask)

	/// `PreviewLink` has no memberwise initializer: decode it, as the app does.
	private static func link() throws -> PreviewLink {
		let json = """
			{"url":"https://audio-ssl.itunes.apple.com/a/b.m4a","apple_url":"https://music.apple.com/fr/album/x/1",
			"track_name":"Windowlicker","source":"itunes"}
			"""
		return try JSONDecoder().decode(PreviewLink.self, from: Data(json.utf8))
	}

	private static func startedWith(_ engine: FakePreviewEngine) async throws -> (Model, StartTask) {
		let model = PreviewPlaybackModel(link: try link(), engine: engine)
		return (model, await run(model))
	}

	private static func started(autoplay: Bool = true) async throws -> Started {
		let engine = FakePreviewEngine()
		let model = PreviewPlaybackModel(link: try link(), engine: engine, autoplay: autoplay)
		return (model, engine, await run(model))
	}

	private static func run(_ model: PreviewPlaybackModel) async -> StartTask {
		let task = Task { await model.start() }
		await waitUntil { model.state == .loading }
		return task
	}

	private static func playing() async throws -> Started {
		let fixture = try await Self.started()
		fixture.1.emit(.readyToPlay)
		await waitUntil { fixture.0.state == .playing }
		return fixture
	}

	private static func paused() async throws -> Started {
		let fixture = try await Self.started(autoplay: false)
		fixture.1.emit(.readyToPlay)
		await waitUntil { fixture.0.state == .paused }
		return fixture
	}

	private static func ended() async throws -> Started {
		let fixture = try await Self.playing()
		fixture.1.emit(.didPlayToEnd)
		await waitUntil { fixture.0.state == .ended }
		return fixture
	}

	/// Ends the task that runs `start()` by cancelling it.
	private static func finish(_ task: StartTask) async {
		task.cancel()
		await task.value
	}

	private static func waitUntil(
		_ condition: () async -> Bool, file: StaticString = #filePath, line: UInt = #line
	) async {
		for _ in 0..<400 {
			if await condition() { return }
			try? await Task.sleep(nanoseconds: 5_000_000)
		}
		XCTFail("The awaited condition never became true.", file: file, line: line)
	}
}

/// Records every command and emits engine events on demand. It finishes its stream only on request.
@MainActor
private final class FakePreviewEngine: PreviewEngine {
	var isOtherAudioPlaying = false
	private(set) var commands = [String]()
	let events: AsyncStream<PreviewEngineEvent>
	private let continuation: AsyncStream<PreviewEngineEvent>.Continuation

	init() {
		let pair = AsyncStream.makeStream(of: PreviewEngineEvent.self)
		events = pair.stream
		continuation = pair.continuation
	}

	func finishEvents() {
		continuation.finish()
	}

	/// False once the stream has no consumer left (the loop's task ended or was cancelled).
	@discardableResult
	func emit(_ event: PreviewEngineEvent) -> Bool {
		if case .terminated = continuation.yield(event) { return false }
		return true
	}

	func load(_ url: URL) { commands.append("load \(url.absoluteString)") }
	func play() { commands.append("play") }
	func pause() { commands.append("pause") }
	func stop() { commands.append("stop") }
}
