.PHONY: package-macos package-macos-unsigned

# Build the macOS .app and DMG (ad-hoc signed unless CODESIGN_IDENTITY is set).
package-macos:
	apps/desktop/tool/package_macos.sh

# Explicit alias for the default ad-hoc path (never signs with a real identity).
package-macos-unsigned:
	CODESIGN_IDENTITY=- apps/desktop/tool/package_macos.sh
