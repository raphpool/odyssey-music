import SwiftUI
import Track1Core

/// Measures of Figma `338:2493` (file `phudxrQNlzQJafXLma4FyX`, 306.3 x 50, TRA-728). The ticket wins.
enum PlayerNowBarMetrics {
	static let identifier = "player-now-bar"

	static func buttonIdentifier(for provider: ListeningProvider) -> String {
		"player-open-\(provider.rawValue)"
	}

	/// `#FFFFFF` at 15 %. No border and no blur material. Drawn before iOS 26 only: from there the bar
	/// is a capsule of Liquid Glass (`BarSurface`, TRA-797).
	static let fill = Track1Tokens.colorGlassPill
	static let cornerRadius = Track1Tokens.radiusFull
	static let horizontalPadding = Track1Tokens.spacing20
	static let verticalPadding = Track1Tokens.spacing4
	static let blockSpacing = Track1Tokens.spacing16
	/// A floor, not a fixed height: the pill grows with Dynamic Type and centers a title with no artist.
	static let height: CGFloat = 50
	/// Width of the mockup. The bar is as wide as its content; the page centers it.
	static let designWidth: CGFloat = 306.3
	/// `338:2517`, square, no corner radius.
	static let coverSize: CGFloat = 30.881
	static let textSpacing = Track1Tokens.spacing0
	static let titleRole = Track1TextRole.monoBarTitle
	static let titleColor = Track1Tokens.colorTextPrimary
	static let artistRole = Track1TextRole.bodySmall
	static let artistColor = Track1Tokens.colorTextPrimary
	static let logoSize: CGFloat = 17.6
	static let arrowSize: CGFloat = 18.7
	static let arrowColor = Track1Tokens.colorIconPrimary
	static let markSpacing: CGFloat = 4.4
	static let minimumTouchTarget = Track1Tokens.sizeControlMedium

	/// TRA-854 (plan player-audio-preview, D4 and Q8), no Figma node: the excerpt control sits over the cover.
	static let previewToggleIdentifier = "player-preview-toggle"
	/// SF Symbol over the 30.881 pt cover: 14 pt, `colorIconPrimary`, on a `colorGlassPill` veil.
	static let previewGlyphSize: CGFloat = 14
	static let previewVeil = Track1Tokens.colorGlassPill
	static let previewVeilSize: CGFloat = 22

	static var serviceVisualSize: CGSize {
		CGSize(width: logoSize + markSpacing + arrowSize, height: max(logoSize, arrowSize))
	}

	/// How far a touch area reaches past what is drawn, on each side, to make 44 x 44.
	static var touchOutset: CGSize {
		CGSize(
			width: max(0, (minimumTouchTarget - serviceVisualSize.width) / 2),
			height: max(0, (minimumTouchTarget - serviceVisualSize.height) / 2))
	}
}

/// Figma `338:2493`: the bar that stays above the tab bar in the player. It loads no cover, validates no URL
/// (`ListeningActions` did) and opens nothing: it hands the chosen action back. Placing it is the page's job.
struct PlayerNowBar: View {
	private let title: String
	private let artist: String?
	private let cover: Image?
	private let isOpening: Bool
	private let previewState: PreviewPlaybackState?
	private let togglePreview: (() -> Void)?
	private let open: (ListeningAction) -> Void

	/// Apple Music, then Spotify, whatever the order `ListeningActions` returns.
	let buttonActions: [ListeningAction]

	/// `previewState` and `togglePreview` are nil when the node has no excerpt: the cover is then decorative.
	init(
		title: String, artist: String?, cover: Image?, actions: [ListeningAction], isOpening: Bool,
		previewState: PreviewPlaybackState? = nil, togglePreview: (() -> Void)? = nil,
		open: @escaping (ListeningAction) -> Void
	) {
		self.title = title
		self.artist = artist
		self.cover = cover
		self.buttonActions = StreamingBar.ordered(actions)
		self.isOpening = isOpening
		self.previewState = previewState
		self.togglePreview = togglePreview
		self.open = open
	}

	/// nil → the cover is decorative as before. Else the glyph: `.playing` shows `.pause`, `.paused` and
	/// `.ended` show `.play`, and the other states draw no control.
	static func previewGlyph(for state: PreviewPlaybackState?) -> Track1Icon.Glyph? {
		switch state {
		case .playing: .pause
		case .paused, .ended: .play
		case .idle, .loading, .failed, nil: nil
		}
	}

	private typealias PreviewControl = (state: PreviewPlaybackState, glyph: Track1Icon.Glyph, label: String)

	/// What the cover control needs; nil when none is drawn.
	private var previewControl: PreviewControl? {
		guard togglePreview != nil, let state = previewState else { return nil }
		guard let glyph = Self.previewGlyph(for: state) else { return nil }
		guard let label = PreviewPlaybackModel.controlLabel(for: state) else { return nil }
		return (state, glyph, label)
	}

	var showsPreviewControl: Bool { previewControl != nil }

	/// What a tap on the cover does. It is not gated by `isOpening`: only the outgoing links wait for it.
	func activatePreview() {
		togglePreview?()
	}

	/// `nil` for a missing or blank artist: an empty line would still take 18 pt.
	var shownArtist: String? {
		guard let artist, !artist.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
		return artist
	}

	/// While a link opens, a second tap must not open it twice. The excerpt control is not a link: it stays on.
	var buttonsAreDisabled: Bool { isOpening }

	/// The action title ("Écouter sur ..." or "Rechercher sur ...") tells an exact link from a search.
	static func accessibilityLabel(for action: ListeningAction) -> String {
		action.title
	}

	var body: some View {
		HStack(spacing: PlayerNowBarMetrics.blockSpacing) {
			coverView
			textBlock
			ForEach(buttonActions, id: \.provider) { action in
				// Disabled one by one, not as a whole: the bar also holds the excerpt control, which a link that is
				// opening must not freeze.
				PlayerOpenButton(action: action) { open(action) }
					.disabled(buttonsAreDisabled)
			}
		}
		.padding(.horizontal, PlayerNowBarMetrics.horizontalPadding)
		.padding(.vertical, PlayerNowBarMetrics.verticalPadding)
		.frame(minHeight: PlayerNowBarMetrics.height)
		.barBackground(
			.current,
			flatFill: PlayerNowBarMetrics.fill,
			in: RoundedRectangle(cornerRadius: PlayerNowBarMetrics.cornerRadius, style: .continuous)
		)
		.accessibilityElement(children: .contain)
		.accessibilityIdentifier(PlayerNowBarMetrics.identifier)
	}

	@ViewBuilder
	private var coverView: some View {
		if let control = previewControl {
			previewButton(control)
		} else {
			coverImage.accessibilityHidden(true)
		}
	}

	/// The cover is the excerpt's play/pause button: the glyph is laid over it, so the pill measures the same
	/// with or without it. `.plain` keeps the image from being tinted.
	private func previewButton(_ control: PreviewControl) -> some View {
		let (glyph, state, label) = (control.glyph, control.state, control.label)
		let outset = (PlayerNowBarMetrics.minimumTouchTarget - PlayerNowBarMetrics.coverSize) / 2
		let veil = PlayerNowBarMetrics.previewVeilSize
		return Button(action: activatePreview) {
			coverImage
				.overlay {
					Circle().fill(PlayerNowBarMetrics.previewVeil).frame(width: veil, height: veil)
						.overlay { Track1Icon(glyph, tone: .primary, size: PlayerNowBarMetrics.previewGlyphSize) }
				}
				// The `PlayerOpenButton` recipe: pad out to 44 x 44 for the hit area, then take the room back.
				.padding(outset)
				.contentShape(Rectangle())
				.padding(-outset)
		}
		.buttonStyle(.plain)
		.accessibilityLabel(label)
		.accessibilityValue(state.rawValue)
		.accessibilityIdentifier(PlayerNowBarMetrics.previewToggleIdentifier)
	}

	@ViewBuilder
	private var coverImage: some View {
		let side = PlayerNowBarMetrics.coverSize
		if let cover {
			cover.resizable().scaledToFill().frame(width: side, height: side).clipped()
		} else {
			// `Track1Artwork` has three fixed sizes: the smallest (48) is scaled down to the cover, so the bar
			// measures the same with or without an image. It keeps its own corner radius, scaled with it.
			Track1Artwork(
				state: .unavailable, size: .small, shape: .square, fallback: .musicNote, accessibilityLabel: ""
			)
			.scaleEffect(side / Track1Artwork.Size.small.points)
			.frame(width: side, height: side)
		}
	}

	private var textBlock: some View {
		VStack(alignment: .leading, spacing: PlayerNowBarMetrics.textSpacing) {
			// Both lines come from the network: `verbatim` keeps them from being read as a key or Markdown. One
			// line each, cut at the end, so that the buttons never leave the pill.
			Track1Text(title, role: PlayerNowBarMetrics.titleRole, verbatim: true)
				.foregroundStyle(PlayerNowBarMetrics.titleColor)
				.lineLimit(1)
			if let shownArtist {
				Track1Text(shownArtist, role: PlayerNowBarMetrics.artistRole, verbatim: true)
					.foregroundStyle(PlayerNowBarMetrics.artistColor)
					.lineLimit(1)
			}
		}
		.truncationMode(.tail)
		.accessibilityElement(children: .combine)
	}
}

/// One service: its brand mark (never recolored, Figma `169:122`) and the outgoing arrow, drawn at the sizes
/// of the mockup in a button whose touch area is at least 44 x 44.
private struct PlayerOpenButton: View {
	let action: ListeningAction
	let open: () -> Void
	@State private var taps = 0
	@Environment(\.isEnabled) private var isEnabled

	var body: some View {
		let outset = PlayerNowBarMetrics.touchOutset
		Button {
			taps += 1
			open()
		} label: {
			HStack(spacing: PlayerNowBarMetrics.markSpacing) {
				Image(StreamingButton.logoName(for: action.provider))
					.resizable()
					.scaledToFit()
					.frame(width: PlayerNowBarMetrics.logoSize, height: PlayerNowBarMetrics.logoSize)
					.accessibilityHidden(true)
				// The Figma arrow is `arrow-down-right` flipped vertically.
				Track1Icon(
					.arrowDownRight, color: PlayerNowBarMetrics.arrowColor, size: PlayerNowBarMetrics.arrowSize
				)
				.scaleEffect(x: 1, y: -1)
			}
			// Pad out to 44 x 44 for the hit area, then take the room back: the parent lays out what is drawn,
			// so the 16 pt between services and the 50 pt of the pill hold.
			.padding(.horizontal, outset.width)
			.padding(.vertical, outset.height)
			.contentShape(Rectangle())
			.padding(.horizontal, -outset.width)
			.padding(.vertical, -outset.height)
		}
		.buttonStyle(PlayerOpenButtonStyle(isEnabled: isEnabled))
		.sensoryFeedback(.impact(weight: .light), trigger: taps)
		.accessibilityLabel(PlayerNowBar.accessibilityLabel(for: action))
		.accessibilityIdentifier(PlayerNowBarMetrics.buttonIdentifier(for: action.provider))
	}
}

/// Figma draws no Disabled state here: it takes the opacity of the other buttons. A custom style is the only
/// source of it, so that the system never dims the label a second time.
private struct PlayerOpenButtonStyle: ButtonStyle {
	let isEnabled: Bool

	func makeBody(configuration: Configuration) -> some View {
		configuration.label.opacity(isEnabled ? 1 : Track1ButtonColors.disabledOpacity)
	}
}
