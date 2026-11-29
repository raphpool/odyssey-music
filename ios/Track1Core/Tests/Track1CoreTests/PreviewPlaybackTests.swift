import XCTest

@testable import Track1Core

final class PreviewPlaybackTests: XCTestCase {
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

	// MARK: - Helpers

	/// `PreviewLink` has no memberwise initializer: decode it, as the app does.
	private static func link() throws -> PreviewLink {
		let json = """
			{"url":"https://audio-ssl.itunes.apple.com/a/b.m4a","apple_url":"https://music.apple.com/fr/album/x/1",
			"track_name":"Windowlicker","source":"itunes"}
			"""
		return try JSONDecoder().decode(PreviewLink.self, from: Data(json.utf8))
	}
}
