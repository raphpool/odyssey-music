import AVFoundation
import Foundation
import Track1Core
import XCTest

@testable import Track1

/// Proves the boundary of the real engine, not the playback rules (those are `PreviewPlaybackModel`'s, tested
/// in Track1Core). Nothing here reaches the network: the item factory hands back an item on a local path.
@MainActor
final class AVPreviewEngineTests: XCTestCase {
	/// 2026-11-29: `.ambient` is muted by the silent switch; the excerpt must be audible with it on.
	func testTheSessionPlaysEvenWithTheSilentSwitchOn() {
		XCTAssertEqual(AVPreviewEngine.category, .playback)
	}

	/// The excerpt mixes with the reader's own audio: without `.mixWithOthers`, `.playback` would interrupt it,
	/// and ducking or interrupting spoken audio would lower it.
	func testTheSessionMixesWithOthersAndNeverDucksThem() {
		let options = AVPreviewEngine.options

		XCTAssertEqual(options, .mixWithOthers)
		XCTAssertFalse(options.contains(.duckOthers))
		XCTAssertFalse(options.contains(.interruptSpokenAudioAndMixWithOthers))
	}

	func testARefusedURLEmitsFailedAndNeverBuildsAnItem() async throws {
		let refused = [
			"https://evil.example/a.m4a",
			"http://audio-ssl.itunes.apple.com/a.m4a",
			"https://itunes.apple.com/a.m4a",
			"https://evilmzstatic.com/a.m4a",
			"file:///tmp/a.m4a",
		]
		for value in refused {
			let recorder = ItemRecorder()
			let engine = AVPreviewEngine(itemFactory: { recorder.makeItem($0) })

			engine.load(try XCTUnwrap(URL(string: value)))

			let event = await firstEvent(of: engine.events)
			XCTAssertEqual(event, .failed, value)
			XCTAssertEqual(recorder.urls, [], value)
		}
	}

	func testAnAcceptedURLReachesTheItemFactoryOnce() async throws {
		let recorder = ItemRecorder()
		let engine = AVPreviewEngine(itemFactory: { recorder.makeItem($0) })
		let url = try XCTUnwrap(URL(string: "https://audio-ssl.itunes.apple.com/a/preview.m4a"))

		engine.load(url)
		engine.stop()

		XCTAssertEqual(recorder.urls, [url])
	}

	func testStopTwiceAndCommandsWithoutLoadDoNothing() async {
		let engine = AVPreviewEngine()

		engine.play()
		engine.pause()
		engine.stop()
		engine.stop()

		let received = await events(of: engine.events, during: .milliseconds(200))
		XCTAssertEqual(received, [])
	}

	func testStopTwiceAfterARefusedLoadAddsNoEvent() async throws {
		let engine = AVPreviewEngine()

		engine.load(try XCTUnwrap(URL(string: "https://evil.example/a.m4a")))
		engine.stop()
		engine.stop()

		let received = await events(of: engine.events, during: .milliseconds(200))
		XCTAssertEqual(received, [.failed])
	}
}

#if targetEnvironment(simulator)
	@MainActor
	final class UITestPreviewEngineTests: XCTestCase {
		func testLoadEmitsReadyToPlayAtOnce() async throws {
			let engine = UITestPreviewEngine()

			engine.load(try XCTUnwrap(URL(string: "https://audio-ssl.itunes.apple.com/a/preview.m4a")))

			let event = await firstEvent(of: engine.events)
			XCTAssertEqual(event, .readyToPlay)
		}

		func testNoOtherAudioIsPlayingAndTheCommandsAreSilent() async {
			let engine = UITestPreviewEngine()

			engine.play()
			engine.pause()
			engine.stop()
			engine.stop()

			XCTAssertFalse(engine.isOtherAudioPlaying)
			let received = await events(of: engine.events, during: .milliseconds(200))
			XCTAssertEqual(received, [])
		}

		func testThePreviewEngineIsActiveWithEitherFixtureVariable() {
			XCTAssertNotNil(
				UITestFixtureReaders.previewEngine(environment: ["TRACK1_UI_TEST_FIXTURES_JSON": "{}"]))
			XCTAssertNotNil(
				UITestFixtureReaders.previewEngine(environment: ["TRACK1_PROFILE_CATALOG_JSON": "{}"]))
		}

		func testThePreviewEngineIsNilWithoutFixtureVariable() {
			XCTAssertNil(UITestFixtureReaders.previewEngine(environment: [:]))
			XCTAssertNil(UITestFixtureReaders.previewEngine(environment: ["TRACK1_UNRELATED": "{}"]))
		}
	}
#endif

/// Records the URLs the engine asked an item for, and answers with an item on a local path so that no request
/// leaves the test process.
@MainActor
private final class ItemRecorder {
	private(set) var urls: [URL] = []

	func makeItem(_ url: URL) -> AVPlayerItem {
		urls.append(url)
		return AVPlayerItem(url: URL(fileURLWithPath: "/nonexistent/preview.m4a"))
	}
}

/// The first event of `events`, or nil when none comes within `timeout` (a missing event must fail the
/// assertion, not hang the run).
private func firstEvent(
	of events: AsyncStream<PreviewEngineEvent>, timeout: Duration = .seconds(2)
) async -> PreviewEngineEvent? {
	await withTaskGroup(of: PreviewEngineEvent?.self) { group in
		group.addTask {
			for await event in events { return event }
			return nil
		}
		group.addTask {
			try? await Task.sleep(for: timeout)
			return nil
		}
		let first = await group.next() ?? nil
		group.cancelAll()
		return first
	}
}

/// Every event of `events` that comes within `duration`.
private func events(
	of events: AsyncStream<PreviewEngineEvent>, during duration: Duration
) async -> [PreviewEngineEvent] {
	let collector = Task { () -> [PreviewEngineEvent] in
		var received: [PreviewEngineEvent] = []
		for await event in events { received.append(event) }
		return received
	}
	try? await Task.sleep(for: duration)
	collector.cancel()
	return await collector.value
}
