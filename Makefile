.PHONY: package-macos package-macos-unsigned brand-assets

# Build the macOS .app and DMG (ad-hoc signed unless CODESIGN_IDENTITY is set).
# The daemon is universal by default; DAEMON_ARCHS=host builds only the host slice.
package-macos:
	apps/desktop/tool/package_macos.sh

# Explicit alias for the default ad-hoc path (never signs with a real identity).
package-macos-unsigned:
	CODESIGN_IDENTITY=- apps/desktop/tool/package_macos.sh

# Regenerate the checked-in app icon, menu-bar template and DMG background.
# Requires only the macOS SDK (CoreGraphics/CoreText); no new dependencies.
brand-assets:
	swift apps/desktop/tool/generate_brand_assets.swift
