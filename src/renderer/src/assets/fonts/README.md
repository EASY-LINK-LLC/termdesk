# Source Code Pro

Source Code Pro variable upright and italic faces are bundled locally so terminal cell metrics do not depend on installed system fonts. The normal terminal face uses weight 400; ANSI bold uses 700. No font is fetched at runtime.

- Upstream: https://github.com/adobe-fonts/source-code-pro
- Download source: the official `release/WOFF2/VF` directory, 2026-11-15.
- Files: `SourceCodeVF-Upright.woff2`, `SourceCodeVF-Italic.woff2` (unmodified upstream font data).
- License: SIL Open Font License 1.1, copyright Adobe. The full notice is included in `src/renderer/public/licenses/source-code-pro.txt` and copied with the renderer's public assets.

The local CSS family name is `Source Code Pro`. UI text continues to use the platform UI font, independently of terminal size.
